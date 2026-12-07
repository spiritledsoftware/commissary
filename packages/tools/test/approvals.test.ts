// Approval rules and pending approvals (#201, ADR 0038) in the Tools part over RPC, against fake MCP servers served in
// workerd: the toolkit-wide write rule and marks on single tools make calls wait, on shared and private credentials
// alike; the caller approves on a form, or an approver in the panel, after which the identical call goes through once
// within the hour; the caller never approves their own call under a team or list rule; and the arguments, sealed at
// rest, are gone after the decision and with the approval after the hour. `TestClock` drives the hour.
import { env } from "cloudflare:test";
import { type Duration, Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vite-plus/test";
import type { ApprovalRules } from "@commissary/contract/approvals";
import { controlPlaneStub } from "@commissary/state";
import { inObjectPart, runInControlPlane } from "@commissary/state/testing";
import type { FormAction, ToolCall } from "../src/control-plane-part.ts";
import { fakeMcpServer, serveFakeMcpServers } from "./support/mcp-server.ts";

serveFakeMcpServers();

const POLICY = { ownHosts: [], localDevelopment: false };

const OWNER = { role: "owner" as const, sensitive: false };

/** A new org's ControlPlane with an org admin, alice, bob and carol, private credentials and toolkits on. */
const org = async () => {
  const stub = controlPlaneStub(env.CONTROL_PLANE.getByName(crypto.randomUUID()));

  await stub.setMembershipSettings({ privateCredentials: true, privateToolkits: true });

  const member = async (name: string, role: string) => {
    const added = await stub.addMember({ email: `${name}@example.com`, role }, OWNER, "test");

    if (!added.ok) throw new Error(added.message);

    return { member: added.value.id, admin: role !== "member" };
  };

  return {
    stub,
    get tools() {
      return stub.tools();
    },
    admin: await member("admin", "admin"),
    alice: await member("alice", "member"),
    bob: await member("bob", "member"),
    carol: await member("carol", "member"),
  };
};

type Org = Awaited<ReturnType<typeof org>>;

type Viewer = Org["alice"];

const GITHUB_TOOLS = [
  { name: "create_issue" },
  { name: "list_issues", annotations: { readOnlyHint: true } },
  { name: "delete_repo" },
];

/** A fake server whose calls answer `called <tool> <arguments>`. */
const server = () =>
  fakeMcpServer(`https://mcp-${crypto.randomUUID().slice(0, 8)}.example.com/mcp`, {
    tools: GITHUB_TOOLS,
    call: (name, args) => ({
      content: [{ type: "text", text: `called ${name} ${JSON.stringify(args ?? {})}` }],
    }),
  });

/** An org toolkit `github` that takes both credentials, its shared one granted to everyone. */
const orgToolkit = async (plane: Org) => {
  const upstream = server();

  const added = await plane.tools.addToolkit(
    plane.admin,
    {
      source: upstream.url,
      name: "github",
      private: false,
      accepts: "both",
      credential: { kind: "bearer", token: "shared", subject: { kind: "everyone" } },
    },
    "test",
    POLICY,
  );

  if (!added.ok) throw new Error(added.message);

  return { upstream, id: added.value.id, revision: added.value.revision };
};

/** Sets a toolkit's approval rules as `viewer`; answers the new revision or the refusal's code. */
const setRules = async (
  plane: Org,
  viewer: Viewer,
  toolkit: string,
  rules: ApprovalRules | null,
): Promise<number | string> => {
  const current = (await plane.tools.listToolkits(viewer)).toolkits.find(
    (found) => found.id === toolkit,
  );

  const updated = await plane.tools.updateToolkit(
    viewer,
    toolkit,
    current?.revision ?? 0,
    { approval_rules: rules },
    "test",
    POLICY,
  );

  return updated.ok ? updated.value.revision : updated.error;
};

/**
 * What a call came to: the text a result answered, or the outcome (`pending`, `not_approved`, `approve`, ...). The call
 * understands the approval outcomes, as the MCP endpoint's does, unless `extra` says otherwise.
 */
const call = async (
  plane: Org,
  viewer: Viewer,
  name: string,
  args: Record<string, string> = {},
  extra: Partial<ToolCall> = {},
) => {
  const outcome = await plane.tools.callTool(
    viewer,
    {
      name,
      arguments: args,
      principalId: `user:${viewer.member}`,
      approvalOutcomes: true,
      ...extra,
    },
    POLICY,
  );

  if (outcome.outcome !== "result") return outcome;
  // SAFETY: the fake answers one text content (`server`).
  const [content] = outcome.result["content"] as ReadonlyArray<{ text: string }>;

  return { outcome: "result" as const, text: content?.text, usage: outcome.usage };
};

/** The id of the pending approval a call answered with. */
const pendingId = (outcome: Awaited<ReturnType<typeof call>>): string => {
  if (outcome.outcome !== "pending") throw new Error(`the call came to ${outcome.outcome}`);

  return outcome.approval.id;
};

/** The stored row of an approval, as SQLite holds it. */
const row = async (plane: Org, id: string) =>
  runInControlPlane(
    plane.stub,
    (_instance, state) =>
      state.storage.sql
        .exec<{
          arguments: string | null;
          status: string;
        }>(`SELECT arguments, status FROM tool_approvals WHERE id = ?`, id)
        .toArray()[0],
  );

/** A `TestClock` at the real time, which the org's Tools part reads the time from from now on; `adjust` moves it. */
const testClock = async (plane: Org) => {
  const clock = await Effect.runPromise(Effect.scoped(TestClock.make()));

  await Effect.runPromise(clock.setTime(Date.now()));
  await runInControlPlane(plane.stub, (instance) =>
    inObjectPart(instance, "tools").useClock(clock),
  );

  return { adjust: (duration: Duration.Input) => Effect.runPromise(clock.adjust(duration)) };
};

describe("approval rules", () => {
  it("the write rule makes write tools wait and lets read tools through", async () => {
    const plane = await org();
    const { id, upstream } = await orgToolkit(plane);

    expect(await setRules(plane, plane.admin, id, { writes: {} })).toBeTypeOf("number");

    expect(await call(plane, plane.alice, "github_list_issues")).toMatchObject({
      outcome: "result",
      usage: { approval: "none" },
    });
    expect(await call(plane, plane.alice, "github_create_issue")).toMatchObject({
      outcome: "pending",
      approval: { approver: { kind: "caller" } },
      usage: { approval: "pending", credential: "shared" },
    });
    expect(
      upstream.requests
        .filter((request) => request.rpc === "tools/call")
        .map((r) => r.params?.["name"]),
    ).toEqual(["list_issues"]);
  });
});

describe("a caller who is the approver, on a form", () => {
  /** The form a call of `github_create_issue` with `args` is answered with, as `viewer`: its `requestState`. */
  const asked = async (plane: Org, viewer: Viewer, args: Record<string, string>) => {
    const outcome = await call(plane, viewer, "github_create_issue", args, { approvalForm: {} });

    if (outcome.outcome !== "approve") throw new Error(`the call came to ${outcome.outcome}`);

    return outcome.requestState;
  };

  /** The call made again with the answer `answer` and the form's `requestState`. */
  const answered = (
    plane: Org,
    viewer: Viewer,
    args: Record<string, string>,
    answer: FormAction,
    requestState?: string,
  ) => call(plane, viewer, "github_create_issue", args, { approvalForm: { answer, requestState } });

  const formOrg = async () => {
    const plane = await org();
    const toolkit = await orgToolkit(plane);

    await setRules(plane, plane.admin, toolkit.id, { writes: {} });

    return { plane, toolkit };
  };

  /** The tool calls the upstream got. */
  const upstreamCalls = (toolkit: Awaited<ReturnType<typeof orgToolkit>>) =>
    toolkit.upstream.requests.filter((request) => request.rpc === "tools/call");

  it("goes through once for the matching caller and arguments, and rejects forged, mismatched, replayed or expired answers", async () => {
    const { plane, toolkit } = await formOrg();
    const clock = await testClock(plane);
    const state = await asked(plane, plane.alice, { title: "a" });
    const [id] = state.split(":");

    // Forged state, different arguments, or another caller are rejected without executing.
    for (const forged of [
      undefined,
      `${id}:enc:forged`,
      `ap_other:${state.slice(state.indexOf(":") + 1)}`,
    ])
      expect((await answered(plane, plane.alice, { title: "a" }, "accept", forged)).outcome).toBe(
        "approve",
      );

    expect((await answered(plane, plane.alice, { title: "b" }, "accept", state)).outcome).toBe(
      "approve",
    );
    expect((await answered(plane, plane.bob, { title: "a" }, "accept", state)).outcome).toBe(
      "approve",
    );
    expect(upstreamCalls(toolkit)).toEqual([]);

    // Valid accept executes once; replay asks anew.
    expect(await answered(plane, plane.alice, { title: "a" }, "accept", state)).toMatchObject({
      outcome: "result",
      text: 'called create_issue {"title":"a"}',
      usage: { approval: "approved_elicitation" },
    });
    expect((await answered(plane, plane.alice, { title: "a" }, "accept", state)).outcome).toBe(
      "approve",
    );

    // Expired form state is rejected.
    const late = await asked(plane, plane.alice, { title: "late" });

    await clock.adjust("1 hour");
    expect((await answered(plane, plane.alice, { title: "late" }, "accept", late)).outcome).toBe(
      "approve",
    );
    expect(upstreamCalls(toolkit)).toHaveLength(1);
  });
});

describe("a pending approval", () => {
  /** An org whose `github` write tools wait for the team `ops` (alice and bob). */
  const teamOrg = async () => {
    const plane = await org();
    const toolkit = await orgToolkit(plane);
    const team = await plane.stub.createTeam("ops");

    if (!team.ok) throw new Error(team.message);
    await plane.stub.addTeamMember(team.value.id, plane.alice.member);
    await plane.stub.addTeamMember(team.value.id, plane.bob.member);

    await setRules(plane, plane.admin, toolkit.id, {
      writes: { approver: { kind: "team", id: team.value.id } },
    });

    return { plane, toolkit, team: team.value.id };
  };

  it("lets the identical call through once after an eligible approver approves it, and nothing else", async () => {
    const { plane, toolkit } = await teamOrg();
    const args = { title: "deploy" };
    const id = pendingId(await call(plane, plane.alice, "github_create_issue", args));

    // The same call again, before a decision: the same approval.
    expect(pendingId(await call(plane, plane.alice, "github_create_issue", args))).toBe(id);

    const approved = await plane.tools.decideApproval(plane.bob, id, "approve", "user:bob");

    expect(approved).toMatchObject({ ok: true, value: { status: "approved", can_decide: false } });

    // Other arguments, or another member's identical call, are other calls.
    expect(
      pendingId(await call(plane, plane.alice, "github_create_issue", { title: "other" })),
    ).not.toBe(id);
    expect(pendingId(await call(plane, plane.carol, "github_create_issue", args))).not.toBe(id);

    expect(await call(plane, plane.alice, "github_create_issue", args)).toMatchObject({
      outcome: "result",
      text: 'called create_issue {"title":"deploy"}',
      usage: { approval: "approved_panel" },
    });

    // A third call asks anew.
    const third = pendingId(await call(plane, plane.alice, "github_create_issue", args));

    expect(third).not.toBe(id);
    expect(
      toolkit.upstream.requests.filter((request) => request.rpc === "tools/call"),
    ).toHaveLength(1);
    expect(await plane.tools.getApproval(plane.alice, id)).toMatchObject({
      ok: true,
      value: { status: "used" },
    });
  });

  it("is gone after the original hour, approved or not: approving starts no new hour, and the call waits anew", async () => {
    const { plane, toolkit } = await teamOrg();
    const clock = await testClock(plane);
    const args = { title: "late" };
    const id = pendingId(await call(plane, plane.alice, "github_create_issue", args));

    await clock.adjust("30 minutes");
    expect(await plane.tools.decideApproval(plane.bob, id, "approve", "user:bob")).toMatchObject({
      ok: true,
    });
    // Half an hour after the approval: the hour from the call is over.
    await clock.adjust("30 minutes");

    const repeated = await call(plane, plane.alice, "github_create_issue", args);

    expect(repeated).toMatchObject({ outcome: "pending", usage: { approval: "pending" } });
    expect(pendingId(repeated)).not.toBe(id);
    expect(toolkit.upstream.requests.filter((request) => request.rpc === "tools/call")).toEqual([]);
  });

  it("is never decided by its caller under a team or list rule, even as a member of that set", async () => {
    const { plane, toolkit } = await teamOrg();
    const id = pendingId(await call(plane, plane.alice, "github_create_issue", { secret: "x" }));

    expect(
      await plane.tools.decideApproval(plane.alice, id, "approve", "user:alice"),
    ).toMatchObject({ ok: false, error: "forbidden" });

    // The caller sees it without its arguments; an approver with them; anyone else not at all.
    const own = await plane.tools.getApproval(plane.alice, id);

    expect(own).toMatchObject({ ok: true, value: { can_decide: false } });
    expect(own.ok && own.value.arguments).toBeFalsy();
    expect(await plane.tools.getApproval(plane.bob, id)).toMatchObject({
      ok: true,
      value: {
        can_decide: true,
        arguments: { secret: "x" },
        approver: { kind: "team", name: "ops" },
      },
    });
    expect(await plane.tools.getApproval(plane.carol, id)).toMatchObject({
      ok: false,
      error: "not_found",
    });
    expect(await plane.tools.getApproval(plane.admin, id)).toMatchObject({
      ok: false,
      error: "not_found",
    });

    // The pending list: what bob may decide, and alice's own (without arguments).
    expect((await plane.tools.listApprovals(plane.bob)).approvals.map((a) => a.id)).toEqual([id]);
    expect((await plane.tools.listApprovals(plane.alice)).approvals.map((a) => a.id)).toEqual([id]);

    // A list that names the caller: the others decide. (The team's approval goes with its rule.)
    await setRules(plane, plane.admin, toolkit.id, {
      writes: { approver: { kind: "members", ids: [plane.alice.member, plane.carol.member] } },
    });
    const listed = pendingId(await call(plane, plane.alice, "github_delete_repo"));

    expect(
      await plane.tools.decideApproval(plane.alice, listed, "approve", "user:alice"),
    ).toMatchObject({ ok: false, error: "forbidden" });
    expect(
      await plane.tools.decideApproval(plane.carol, listed, "approve", "user:carol"),
    ).toMatchObject({ ok: true });
    expect((await plane.tools.listApprovals(plane.bob)).approvals).toEqual([]);
  });

  it("keeps its arguments sealed, deletes them on the decision, and is deleted when the hour is over", async () => {
    const { plane } = await teamOrg();
    const marker = `marker-${crypto.randomUUID()}`;
    const decided = pendingId(await call(plane, plane.alice, "github_create_issue", { marker }));
    const lapsed = pendingId(await call(plane, plane.alice, "github_delete_repo", { marker }));

    const sealed = await row(plane, decided);

    expect(sealed?.arguments).toMatch(/^enc:/);
    expect(sealed?.arguments).not.toContain(marker);

    await plane.tools.decideApproval(plane.bob, decided, "deny", "user:bob");
    expect(await row(plane, decided)).toMatchObject({ arguments: null, status: "denied" });
    expect((await row(plane, lapsed))?.arguments).not.toBeNull();

    // The part's alarm at the hour's end deletes both, arguments and all.
    const viewed = await plane.tools.getApproval(plane.bob, lapsed);

    if (!viewed.ok) throw new Error(viewed.message);
    const expiresAt = Date.parse(viewed.value.expires_at);

    const next = await runInControlPlane(plane.stub, (instance) =>
      inObjectPart(instance, "tools").alarm(expiresAt),
    );

    expect(await row(plane, lapsed)).toBeUndefined();
    expect(await row(plane, decided)).toBeUndefined();
    expect(next ?? Number.POSITIVE_INFINITY).toBeGreaterThan(expiresAt);
  });

  it("deletes the approvals of a removed rule, which restoring it does not bring back", async () => {
    const { plane, toolkit } = await teamOrg();
    const rules = (await plane.tools.listToolkits(plane.admin)).toolkits[0]?.approval_rules ?? null;
    const args = { title: "x" };
    const id = pendingId(await call(plane, plane.alice, "github_create_issue", args));

    await plane.tools.decideApproval(plane.bob, id, "approve", "user:bob");
    await setRules(plane, plane.admin, toolkit.id, null);
    expect(await row(plane, id)).toBeUndefined();

    await setRules(plane, plane.admin, toolkit.id, rules);

    const repeated = await call(plane, plane.alice, "github_create_issue", args);

    expect(repeated.outcome).toBe("pending");
    expect(pendingId(repeated)).not.toBe(id);
    expect(toolkit.upstream.requests.filter((request) => request.rpc === "tools/call")).toEqual([]);
  });
});
