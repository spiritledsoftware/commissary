// The Tools part of the ControlPlane (#196) over RPC, against fake MCP servers served in workerd: toolkits, their tool
// lists with full names, classes and stable ids, the rules that keep full names unique (ADR 0037), overrides keyed by
// stable id, the cron refresh and what goes when a member leaves, an upstream session ages or the org is deleted.
import { env } from "cloudflare:test";
import { type Duration, Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vite-plus/test";
import { controlPlaneStub } from "@commissary/state";
import { inObjectPart, runInControlPlane } from "@commissary/state/testing";
import type { AddToolkitInput } from "../src/control-plane-part.ts";
import { TOOLS_TABLES } from "../src/toolkits/store.ts";
import { fakeMcpServer, serveFakeMcpServers } from "./support/mcp-server.ts";

serveFakeMcpServers();

const POLICY = { ownHosts: [], localDevelopment: false };

const ADMIN = { member: "m-admin", admin: true };

const ALICE = { member: "m-alice", admin: false };

const BOB = { member: "m-bob", admin: false };

/** Who a shared credential is connected for (there is no default tool grant, #198). */
const EVERYONE = { kind: "everyone" as const };

/** A new org's ControlPlane, with private credentials and private toolkits on (a new org has them off). */
const plane = async () => {
  const stub = controlPlaneStub(env.CONTROL_PLANE.getByName(crypto.randomUUID()));

  await stub.setMembershipSettings({ privateCredentials: true, privateToolkits: true });

  return stub;
};

/** Same as {@link plane}, with its Tools part driven by a `TestClock`. */
const planeWithClock = async () => {
  const stub = await plane();
  const clock = await Effect.runPromise(Effect.scoped(TestClock.make()));

  await Effect.runPromise(clock.setTime(Date.now()));
  await runInControlPlane(stub, (instance) => inObjectPart(instance, "tools").useClock(clock));

  return {
    stub,
    clock: {
      adjust: (duration: Duration.Input) => Effect.runPromise(clock.adjust(duration)),
      now: () => clock.currentTimeMillisUnsafe(),
    },
  };
};

/** A unique origin per server, so tests never share one. */
const origin = () => `https://mcp-${crypto.randomUUID().slice(0, 8)}.example.com`;

const orgToolkit = (source: string, name: string, extra: Partial<AddToolkitInput> = {}) => ({
  source,
  name,
  private: false,
  accepts: "shared" as const,
  credential: { kind: "none" as const, subject: EVERYONE },
  ...extra,
});

const privateToolkit = (source: string, name: string) => ({
  source,
  name,
  private: true,
  accepts: "private" as const,
  credential: { kind: "none" as const },
});

type Stub = Awaited<ReturnType<typeof plane>>;

const add = async (stub: Stub, viewer: typeof ADMIN, input: AddToolkitInput) => {
  const added = await stub.tools().addToolkit(viewer, input, "test", POLICY);

  if (!added.ok) throw new Error(`add failed: ${added.message}`);

  return added.value;
};

const toolsOf = async (stub: Stub, viewer: typeof ADMIN, id: string) => {
  const listed = await stub.tools().listTools(viewer, id);

  if (!listed.ok) throw new Error(`list failed: ${listed.message}`);

  return listed.value.tools;
};

/** The names a member is served, the flat list of the MCP endpoint (#197). */
const served = async (stub: Stub, member: string | undefined) =>
  (await stub.tools().servedTools({ member, admin: false })).map((tool) => tool.name);

describe("an org toolkit from a remote MCP server", () => {
  it("lists its tools with full names, classes and stable ids, signed in with a shared bearer token", async () => {
    const server = fakeMcpServer(`${origin()}/mcp`, {
      authorized: (request) => request.headers.get("authorization") === "Bearer secret-token",
      tools: [
        { name: "Create-Issue", description: "Opens an issue" },
        { name: "list.issues", annotations: { readOnlyHint: true } },
        { name: "delete_repo", annotations: { readOnlyHint: false, destructiveHint: true } },
      ],
    });

    const stub = await plane();

    const toolkit = await add(
      stub,
      ADMIN,
      orgToolkit(server.url, "github", {
        credential: { kind: "bearer", token: "secret-token", subject: EVERYONE },
      }),
    );

    expect(toolkit.tool_list).toMatchObject({ tools: 3 });
    expect(toolkit.tool_list.error).toBeUndefined();
    expect(toolkit.credentials.shared).toMatchObject({ kind: "bearer", active: true });

    const tools = await toolsOf(stub, ADMIN, toolkit.id);

    expect(
      tools.map(({ id, name, upstream_name, class: toolClass }) => ({
        id,
        name,
        upstream_name,
        toolClass,
      })),
    ).toEqual([
      {
        id: `${toolkit.id}:Create-Issue`,
        name: "github_create_issue",
        upstream_name: "Create-Issue",
        toolClass: "write",
      },
      {
        id: `${toolkit.id}:list.issues`,
        name: "github_list_issues",
        upstream_name: "list.issues",
        toolClass: "read",
      },
      {
        id: `${toolkit.id}:delete_repo`,
        name: "github_delete_repo",
        upstream_name: "delete_repo",
        toolClass: "write",
      },
    ]);
    expect(tools[0]).toMatchObject({
      description: "Opens an issue",
      input_schema: { type: "object" },
    });
    expect(server.requests.map((request) => request.rpc ?? request.method)).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
      "DELETE",
    ]);
  });
});

describe("unique full names", () => {
  it("checks the full name, so github_rest + create_issue and github + rest_create_issue cannot both have it", async () => {
    const github = fakeMcpServer(`${origin()}/mcp`, { tools: [{ name: "rest_create_issue" }] });
    const rest = fakeMcpServer(`${origin()}/mcp`, { tools: [{ name: "create_issue" }] });
    const stub = await plane();
    const first = await add(stub, ADMIN, orgToolkit(github.url, "github"));
    const second = await add(stub, ADMIN, orgToolkit(rest.url, "github_rest"));

    expect(await toolsOf(stub, ADMIN, first.id)).toMatchObject([
      { name: "github_rest_create_issue", flags: { clash: false } },
    ]);
    expect(await toolsOf(stub, ADMIN, second.id)).toMatchObject([
      { name: "github_rest_create_issue", flags: { clash: true } },
    ]);
    expect(await served(stub, undefined)).toEqual(["github_rest_create_issue"]);
    expect((await stub.tools().servedTools({ admin: true }))[0]?.id).toBe(
      `${first.id}:rest_create_issue`,
    );

    // Renaming the hidden tool resolves the clash.
    const renamed = await stub
      .tools()
      .setOverride(ADMIN, second.id, 0, { tool: "create_issue", name: "new_issue" }, "test");

    expect(renamed).toMatchObject({
      ok: true,
      value: { name: "github_rest_new_issue", flags: { renamed: true, clash: false } },
    });
    expect(await served(stub, undefined)).toEqual([
      "github_rest_create_issue",
      "github_rest_new_issue",
    ]);
  });

  it("lets a member's private toolkit win over an org toolkit added later with its name, for that member only", async () => {
    const mine = fakeMcpServer(`${origin()}/mcp`, { tools: [{ name: "search" }] });

    const org = fakeMcpServer(`${origin()}/mcp`, {
      tools: [{ name: "search" }, { name: "fetch" }],
    });

    const stub = await plane();
    const personal = await add(stub, ALICE, privateToolkit(mine.url, "docs"));
    const shared = await add(stub, ADMIN, orgToolkit(org.url, "docs"));

    expect(await served(stub, ALICE.member)).toEqual(["docs_search"]);
    expect((await stub.tools().servedTools(ALICE)).map((tool) => tool.toolkit_id)).toEqual([
      personal.id,
    ]);
    expect(await served(stub, BOB.member)).toEqual(["docs_search", "docs_fetch"]);

    const alice = (await stub.tools().listToolkits(ALICE)).toolkits;

    expect(alice.find((toolkit) => toolkit.id === personal.id)).toMatchObject({
      rename_suggested: true,
    });
    expect(alice.find((toolkit) => toolkit.id === shared.id)).toMatchObject({ shadowed: true });

    const bob = (await stub.tools().listToolkits(BOB)).toolkits;

    expect(bob.map((toolkit) => toolkit.id)).toEqual([shared.id]);
    expect(bob[0]?.shadowed).toBeUndefined();
  });
});

describe("overrides", () => {
  it("survive a toolkit rename and a refresh, keyed by stable id", async () => {
    const server = fakeMcpServer(`${origin()}/mcp`, {
      tools: [
        { name: "read_page", annotations: { readOnlyHint: true } },
        { name: "click" },
        { name: "secret_admin" },
      ],
    });

    const stub = await plane();
    const toolkit = await add(stub, ADMIN, orgToolkit(server.url, "browser"));

    const writes = [
      await stub
        .tools()
        .setOverride(
          ADMIN,
          toolkit.id,
          0,
          { tool: "read_page", class: "write", name: "page" },
          "test",
        ),
      await stub
        .tools()
        .setOverride(ADMIN, toolkit.id, 0, { tool: "click", description: "Clicks" }, "test"),
      await stub
        .tools()
        .setOverride(ADMIN, toolkit.id, 0, { tool: "secret_admin", hidden: true }, "test"),
    ];

    expect(writes.every((write) => write.ok)).toBe(true);

    const renamed = await stub
      .tools()
      .updateToolkit(ADMIN, toolkit.id, toolkit.revision, { name: "web" }, "test", POLICY);

    expect(renamed).toMatchObject({
      ok: true,
      value: { name: "web", revision: toolkit.revision + 1 },
    });
    await stub.tools().refreshToolList(ADMIN, toolkit.id, POLICY);

    const tools = await toolsOf(stub, ADMIN, toolkit.id);

    expect(
      tools.map((tool) => ({
        name: tool.name,
        class: tool.class,
        description: tool.description,
        hidden: tool.flags.hidden,
      })),
    ).toEqual([
      { name: "web_page", class: "write", description: undefined, hidden: false },
      { name: "web_click", class: "write", description: "Clicks", hidden: false },
      { name: "web_secret_admin", class: "write", description: undefined, hidden: true },
    ]);
    expect(await served(stub, undefined)).toEqual(["web_page", "web_click"]);
  });
});

/** The upstream sessions the ControlPlane keeps, as rows. */
const keptSessions = (stub: Stub) =>
  runInControlPlane(stub, (_instance, state) =>
    state.storage.sql
      .exec<{ protocol_version: string; session_id: string; opened_at: number }>(
        `SELECT protocol_version, session_id, opened_at FROM toolkit_sessions`,
      )
      .toArray(),
  );

describe("an upstream session", () => {
  it("is opened again, once, when the server changed eras since the last call", async () => {
    const server = fakeMcpServer(`${origin()}/mcp`, { tools: [{ name: "t" }] });
    const stub = await plane();
    await add(stub, ALICE, privateToolkit(server.url, "mine"));

    const call = async () =>
      (await stub.tools().callTool(ALICE, { name: "mine_t" }, POLICY)).outcome;

    expect(await call()).toBe("result");
    expect((await keptSessions(stub)).map((row) => row.protocol_version)).toEqual(["2025-06-18"]);

    // The 2025 session is refused (`400`): a stateless call follows, and its revision is kept.
    server.stateless = true;
    expect(await call()).toBe("result");
    expect((await keptSessions(stub)).map((row) => row.protocol_version)).toEqual(["2026-07-28"]);

    // And back: the stateless call is refused (`400`, no session), and a new handshake opens one.
    server.stateless = false;
    expect(await call()).toBe("result");

    expect(await keptSessions(stub)).toEqual([
      expect.objectContaining({ protocol_version: "2025-06-18", session_id: "fake-session-3" }),
    ]);
  });
});

describe("what goes", () => {
  it("the org's deletion drops every table of the part", async () => {
    const server = fakeMcpServer(`${origin()}/mcp`, { tools: [{ name: "t" }] });
    const stub = await plane();
    const toolkit = await add(stub, ADMIN, orgToolkit(server.url, "kit"));
    await stub.tools().setOverride(ADMIN, toolkit.id, 0, { tool: "t", hidden: true }, "test");

    const tables = () =>
      runInControlPlane(stub, (_instance, state) =>
        state.storage.sql
          .exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table'`)
          .toArray()
          .map((row) => row.name),
      );

    expect(
      (await tables())
        .filter((name) => (TOOLS_TABLES as ReadonlyArray<string>).includes(name))
        .toSorted(),
    ).toEqual(TOOLS_TABLES.toSorted());

    await stub.wipeOrg();

    expect(
      (await tables()).filter((name) => (TOOLS_TABLES as ReadonlyArray<string>).includes(name)),
    ).toEqual([]);
  });
});

describe("cron tool list refresh", () => {
  it("skips toolkits built less than 24 h ago, rebuilds after 24 h, and keeps manual refresh immediate", async () => {
    const serverA = fakeMcpServer(`${origin()}/mcp`, { tools: [{ name: "t1" }] });
    const serverB = fakeMcpServer(`${origin()}/mcp`, { tools: [{ name: "b1" }] });
    const { stub, clock } = await planeWithClock();

    const alpha = await add(stub, ADMIN, orgToolkit(serverA.url, "alpha"));
    const beta = await add(stub, ALICE, privateToolkit(serverB.url, "beta"));

    const totalChanges = () =>
      runInControlPlane(
        stub,
        (_instance, state) =>
          state.storage.sql.exec<{ n: number }>(`SELECT total_changes() AS n`).one().n,
      );

    // Advance 24 h from initial add so cron run 1 is due for both toolkits.
    await clock.adjust("24 hours");
    serverA.tools = [{ name: "t1" }, { name: "t2" }];

    const run1 = await stub.tools().refreshToolLists(POLICY);

    expect(run1).toEqual({ built: 2, failed: 0, skipped: 0 });
    expect((await toolsOf(stub, ADMIN, alpha.id)).map((tool) => tool.upstream_name)).toEqual([
      "t1",
      "t2",
    ]);

    const fetchesAfterRun1 = { a: serverA.requests.length, b: serverB.requests.length };
    const changesAfterRun1 = await totalChanges();

    // Cron run 2 three hours later skips both: 0 upstream fetches and 0 DB deletes/inserts.
    await clock.adjust("3 hours");
    serverA.tools = [{ name: "t1" }, { name: "t2" }, { name: "t3" }];

    const run2 = await stub.tools().refreshToolLists(POLICY);

    expect(run2).toEqual({ built: 0, failed: 0, skipped: 2 });
    expect(serverA.requests.length).toBe(fetchesAfterRun1.a);
    expect(serverB.requests.length).toBe(fetchesAfterRun1.b);
    expect(await totalChanges()).toBe(changesAfterRun1);

    // Manual refresh bypasses the 24 h cron gate and rebuilds immediately.
    const manual = await stub.tools().refreshToolList(ADMIN, alpha.id, POLICY);

    expect(manual.ok).toBe(true);
    expect(serverA.requests.length).toBeGreaterThan(fetchesAfterRun1.a);
    expect(serverB.requests.length).toBe(fetchesAfterRun1.b);
    expect((await toolsOf(stub, ADMIN, alpha.id)).map((tool) => tool.upstream_name)).toEqual([
      "t1",
      "t2",
      "t3",
    ]);

    // 21 h later: beta is 24 h past run 1 (rebuilds), alpha is 21 h past manual refresh (skips).
    await clock.adjust("21 hours");
    serverB.tools = [{ name: "b1" }, { name: "b2" }];

    const run3 = await stub.tools().refreshToolLists(POLICY);

    expect(run3).toEqual({ built: 1, failed: 0, skipped: 1 });
    expect((await toolsOf(stub, ALICE, beta.id)).map((tool) => tool.upstream_name)).toEqual([
      "b1",
      "b2",
    ]);

    // 3 h later: alpha is now 24 h past its manual refresh (rebuilds), beta is 3 h past run 3 (skips).
    await clock.adjust("3 hours");

    const run4 = await stub.tools().refreshToolLists(POLICY);

    expect(run4).toEqual({ built: 1, failed: 0, skipped: 1 });
  });
});
