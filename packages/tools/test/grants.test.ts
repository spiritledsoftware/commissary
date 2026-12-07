// Tool grants (#198, ADR 0038) in the Tools part over RPC, against fake MCP servers served in workerd: a toolkit's shared
// credential reaches nobody until a grant gives it, grants give all, read or named tools and add up, connecting a shared
// credential names who may use it, a private credential needs no grant and wins, and the org's private toolkits setting
// decides whether private toolkits are added and served.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vite-plus/test";
import type { GrantSubject, ToolGrantBody } from "@commissary/contract/grants";
import { controlPlaneStub } from "@commissary/state";
import type { AddToolkitInput } from "../src/control-plane-part.ts";
import { fakeMcpServer, serveFakeMcpServers } from "./support/mcp-server.ts";

serveFakeMcpServers();

const POLICY = { ownHosts: [], localDevelopment: false };

const OWNER = { role: "owner" as const, sensitive: false };

const EVERYONE: GrantSubject = { kind: "everyone" };

/** A new org's ControlPlane with an org admin and two plain members, private credentials and toolkits on. */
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
  };
};

type Org = Awaited<ReturnType<typeof org>>;

type Viewer = { readonly member: string | undefined; readonly admin: boolean };

const memberOf = (viewer: Org["alice"]): GrantSubject => ({ kind: "member", id: viewer.member });

/** A fake server at an origin of its own, whose calls answer `<token>:<tool>` (the token of the credential called with). */
const server = (tools: ReadonlyArray<{ name: string; annotations?: Record<string, unknown> }>) =>
  fakeMcpServer(`https://mcp-${crypto.randomUUID().slice(0, 8)}.example.com/mcp`, {
    tools,
    call: (name, _args, request) => ({
      content: [{ type: "text", text: `${request.headers.get("authorization") ?? ""}:${name}` }],
    }),
  });

const GITHUB_TOOLS = [
  { name: "create_issue" },
  { name: "list_issues", annotations: { readOnlyHint: true } },
  { name: "delete_repo" },
];

/** An org toolkit with a shared bearer credential, granted to `subject` when connected. */
const sharedToolkit = async (
  { tools, admin }: Org,
  name: string,
  subject: GrantSubject | undefined,
  extra: Partial<AddToolkitInput> = {},
) => {
  const upstream = server(GITHUB_TOOLS);

  const added = await tools.addToolkit(
    admin,
    {
      source: upstream.url,
      name,
      private: false,
      accepts: "shared",
      credential: {
        kind: "bearer",
        token: `${name}-shared`,
        ...(subject === undefined ? {} : { subject }),
      },
      ...extra,
    },
    "test",
    POLICY,
  );

  if (!added.ok) throw new Error(added.message);

  return { upstream, id: added.value.id };
};

/** The full names `viewer` is listed by Commissary's MCP endpoint. */
const listed = async ({ tools }: Org, viewer: Viewer) =>
  (await tools.clientTools(viewer)).map((tool) => tool.name);

/** What calling `name` as `viewer` came to: `unknown`, `connect`, `failed` or the text the fake answered. */
const call = async ({ tools }: Org, viewer: Viewer, name: string) => {
  const outcome = await tools.callTool(viewer, { name }, POLICY);

  if (outcome.outcome !== "result") return outcome.outcome;
  // SAFETY: the fake answers one text content (`server`).
  const [content] = outcome.result["content"] as ReadonlyArray<{ text: string }>;

  return content?.text;
};

const grant = async ({ tools }: Org, body: ToolGrantBody) => {
  const written = await tools.writeGrant({ revision: 0, value: body }, "test");

  if (!written.ok) throw new Error(written.message);

  return written.value;
};

describe("a toolkit's shared credential", () => {
  it("reaches nobody until a grant gives it, and its tools then answer as unknown ones", async () => {
    const plane = await org();
    const { upstream, id } = await sharedToolkit(plane, "github", memberOf(plane.admin));

    // Granted to the org admin only: alice neither sees nor calls the tools.
    expect(await listed(plane, plane.alice)).toEqual([]);
    expect(await call(plane, plane.alice, "github_create_issue")).toBe("unknown");
    expect(await call(plane, plane.alice, "github_no_such_tool")).toBe("unknown");
    expect(upstream.requests.filter((request) => request.rpc === "tools/call")).toEqual([]);

    expect(await listed(plane, plane.admin)).toEqual([
      "github_create_issue",
      "github_delete_repo",
      "github_list_issues",
    ]);

    await grant(plane, { subject: EVERYONE, toolkit: id, tools: { kind: "all" } });

    expect(await listed(plane, plane.alice)).toHaveLength(3);
    expect(await call(plane, plane.alice, "github_create_issue")).toBe(
      "Bearer github-shared:create_issue",
    );
  });
});

describe("tool grants", () => {
  it("of all, read and named tools each give exactly their tools, and a member's add up", async () => {
    const plane = await org();
    const github = await sharedToolkit(plane, "github", memberOf(plane.admin));
    const linear = await sharedToolkit(plane, "linear", memberOf(plane.admin));
    const team = await plane.stub.createTeam("ops");

    if (!team.ok) throw new Error(team.message);
    await plane.stub.addTeamMember(team.value.id, plane.alice.member);

    await grant(plane, { subject: EVERYONE, toolkit: github.id, tools: { kind: "read" } });

    await grant(plane, {
      subject: { kind: "member", id: plane.bob.member },
      toolkit: github.id,
      tools: { kind: "named", ids: [`${github.id}:delete_repo`] },
    });

    await grant(plane, {
      subject: { kind: "team", id: team.value.id },
      toolkit: linear.id,
      tools: { kind: "all" },
    });

    expect(await listed(plane, plane.alice)).toEqual([
      "github_list_issues",
      "linear_create_issue",
      "linear_delete_repo",
      "linear_list_issues",
    ]);

    expect(await listed(plane, plane.bob)).toEqual(["github_delete_repo", "github_list_issues"]);
    expect(await call(plane, plane.bob, "github_delete_repo")).toBe(
      "Bearer github-shared:delete_repo",
    );
    expect(await call(plane, plane.bob, "github_create_issue")).toBe("unknown");

    // Leaving the team takes what only its grant gave.
    await plane.stub.removeTeamMember(team.value.id, plane.alice.member);
    expect(await listed(plane, plane.alice)).toEqual(["github_list_issues"]);
  });

  it("for everyone reach a caller without a member (a service token), and no other grant does", async () => {
    const plane = await org();
    const github = await sharedToolkit(plane, "github", memberOf(plane.admin));
    const linear = await sharedToolkit(plane, "linear", memberOf(plane.admin));
    const token = { member: undefined, admin: false };

    await grant(plane, { subject: EVERYONE, toolkit: github.id, tools: { kind: "read" } });
    await grant(plane, {
      subject: memberOf(plane.bob),
      toolkit: linear.id,
      tools: { kind: "all" },
    });

    expect(await listed(plane, token)).toEqual(["github_list_issues"]);
    expect(await call(plane, token, "github_list_issues")).toBe("Bearer github-shared:list_issues");
    expect(await call(plane, token, "linear_create_issue")).toBe("unknown");
  });
});

describe("a private credential on an org toolkit", () => {
  it("needs no grant, and wins over the shared one a grant gives", async () => {
    const plane = await org();
    const github = await sharedToolkit(plane, "github", EVERYONE, { accepts: "both" });

    const connected = await plane.tools.connectCredential(
      plane.alice,
      github.id,
      "private",
      { kind: "bearer", token: "alice-own" },
      "test",
      POLICY,
    );

    if (!connected.ok) throw new Error(connected.message);

    expect(await call(plane, plane.alice, "github_create_issue")).toBe(
      "Bearer alice-own:create_issue",
    );
    expect(await call(plane, plane.bob, "github_create_issue")).toBe(
      "Bearer github-shared:create_issue",
    );

    // Without the grant, bob is asked to connect his own; alice keeps hers.
    const [everyone] = (await plane.tools.listGrants()).grants;

    await plane.tools.writeGrant({ id: everyone?.id, revision: 1, value: null }, "test");

    expect(await call(plane, plane.bob, "github_create_issue")).toBe("connect");
    expect(await call(plane, plane.alice, "github_create_issue")).toBe(
      "Bearer alice-own:create_issue",
    );
  });
});

describe("the private toolkits setting", () => {
  it("stops serving private toolkits while off and does not let them shadow an org toolkit", async () => {
    const plane = await org();

    const personal = await plane.tools.addToolkit(
      plane.alice,
      {
        source: server([{ name: "mine" }]).url,
        name: "docs",
        private: true,
        accepts: "private",
        credential: { kind: "none" },
      },
      "test",
      POLICY,
    );

    if (!personal.ok) throw new Error(personal.message);
    await sharedToolkit(plane, "docs", EVERYONE);

    expect(await listed(plane, plane.alice)).toEqual(["docs_mine"]);

    await plane.stub.setMembershipSettings({ privateToolkits: false });

    expect(await listed(plane, plane.alice)).toEqual([
      "docs_create_issue",
      "docs_delete_repo",
      "docs_list_issues",
    ]);
    expect(await call(plane, plane.alice, "docs_mine")).toBe("unknown");
  });
});

describe("an upstream session on a shared credential", () => {
  it("is each member's own, so what a stateful upstream keeps never carries from one member to another", async () => {
    const plane = await org();

    const upstream = fakeMcpServer(
      `https://mcp-${crypto.randomUUID().slice(0, 8)}.example.com/mcp`,
      {
        tools: [{ name: "whoami" }],
        call: (_name, _args, request) => ({
          content: [{ type: "text", text: request.headers.get("mcp-session-id") ?? "" }],
        }),
      },
    );

    const added = await plane.tools.addToolkit(
      plane.admin,
      {
        source: upstream.url,
        name: "stateful",
        private: false,
        accepts: "shared",
        credential: { kind: "none", subject: EVERYONE },
      },
      "test",
      POLICY,
    );

    if (!added.ok) throw new Error(added.message);

    const alice = await call(plane, plane.alice, "stateful_whoami");
    const bob = await call(plane, plane.bob, "stateful_whoami");

    expect(alice).not.toBe("");
    expect(bob).not.toBe("");
    expect(bob).not.toBe(alice);
    // Each member's next call goes on in their own session.
    expect(await call(plane, plane.alice, "stateful_whoami")).toBe(alice);
    expect(await call(plane, plane.bob, "stateful_whoami")).toBe(bob);
  });
});
