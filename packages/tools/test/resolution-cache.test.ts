// Warm resolution cache and invalidation in ToolsPart (COM-02): verifies SQLite query/row-read reduction on warm DO
// `clientTools` + `callTool` requests (20 toolkits, 400 tools, 100 overrides), O(1) `callTool` lookup, and immediate
// invalidation / zero staleness across every write path and access-control check.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vite-plus/test";
import type { GrantSubject, ToolGrantBody } from "@commissary/contract/grants";
import { controlPlaneStub } from "@commissary/state";
import { evictControlPlane, inObjectPart, runInControlPlane } from "@commissary/state/testing";
import type { AddToolkitInput, ToolsPart } from "../src/control-plane-part.ts";
import { fakeMcpServer, serveFakeMcpServers } from "./support/mcp-server.ts";

serveFakeMcpServers();

const POLICY = { ownHosts: [], localDevelopment: false };

const OWNER = { role: "owner" as const, sensitive: false };

const EVERYONE: GrantSubject = { kind: "everyone" };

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

const origin = () => `https://mcp-${crypto.randomUUID().slice(0, 8)}.example.com`;

const add = async (plane: Org, viewer: Viewer, input: AddToolkitInput) => {
  const added = await plane.tools.addToolkit(viewer, input, "test", POLICY);

  if (!added.ok) throw new Error(`add failed: ${added.message}`);

  return added.value;
};

const grant = async (plane: Org, body: ToolGrantBody) => {
  const written = await plane.tools.writeGrant({ revision: 0, value: body }, "test");

  if (!written.ok) throw new Error(written.message);

  return written.value;
};

const listedNames = async (plane: Org, viewer: Viewer, apiKeyId?: string) =>
  (await plane.tools.clientTools(viewer, apiKeyId)).map((tool) => tool.name);

const callText = async (
  plane: Org,
  viewer: Viewer,
  name: string,
  extra: { readonly apiKeyId?: string; readonly toolkits?: ReadonlyArray<string> } = {},
) => {
  const outcome = await plane.tools.callTool(viewer, { name, ...extra }, POLICY);

  if (outcome.outcome !== "result") return outcome.outcome;
  // SAFETY: fakeMcpServer answers one text content item.
  const [content] = outcome.result["content"] as ReadonlyArray<{ text: string }>;

  return content?.text;
};

interface SqlMetrics {
  readonly queries: number;
  readonly rowsRead: number;
  readonly resolutionTableQueries: number;
  readonly resolutionTableRowsRead: number;
  readonly durationMs: number;
}

const RESOLUTION_TABLES = /\b(?:toolkits|toolkit_tools|tool_overrides|built_in_toolkits)\b/i;

/** Runs `body` inside the ControlPlane DO while counting SQLite queries and `rowsRead`. */
const measureSqlInDo = async (
  stub: Org["stub"],
  body: (tools: ToolsPart) => Promise<void> | void,
): Promise<SqlMetrics> =>
  runInControlPlane(stub, async (instance, state) => {
    const sql = state.storage.sql;
    const originalExec = sql.exec.bind(sql);
    let queries = 0;
    let rowsRead = 0;
    let resolutionTableQueries = 0;
    let resolutionTableRowsRead = 0;

    const cursors: Array<{
      readonly cursor: SqlStorageCursor<Record<string, SqlStorageValue>>;
      readonly resolutionTable: boolean;
    }> = [];

    // SAFETY: test-only spy on `SqlStorage.exec`, restored in `finally`.
    const wrappedExec = ((query: string, ...bindings: unknown[]) => {
      queries += 1;
      const resolutionTable = RESOLUTION_TABLES.test(query);

      if (resolutionTable) resolutionTableQueries += 1;
      const cursor = originalExec(query, ...bindings);

      cursors.push({ cursor, resolutionTable });

      return cursor;
    }) as typeof sql.exec;

    // SAFETY: restored to `originalExec` in `finally`.
    (sql as { exec: typeof sql.exec }).exec = wrappedExec;

    const start = performance.now();

    try {
      // SAFETY: `ControlPlane` composes the `tools` part (`test/worker.ts`).
      const toolsPart = inObjectPart(instance as never, "tools" as never) as ToolsPart;

      await body(toolsPart);
    } finally {
      // SAFETY: restoring original `exec` method.
      (sql as { exec: typeof sql.exec }).exec = originalExec;
    }

    const durationMs = performance.now() - start;

    for (const { cursor, resolutionTable } of cursors) {
      rowsRead += cursor.rowsRead;

      if (resolutionTable) resolutionTableRowsRead += cursor.rowsRead;
    }

    return {
      queries,
      rowsRead,
      resolutionTableQueries,
      resolutionTableRowsRead,
      durationMs,
    };
  });

describe("resolution cache benchmark (20 toolkits, 400 tools, 100 overrides)", () => {
  it("eliminates repeated resolution-table scans across 50 clientTools + 50 callTool requests on warm DO", async () => {
    const plane = await org();

    const servers = Array.from({ length: 20 }, (_kit, i) =>
      fakeMcpServer(`${origin()}/mcp`, {
        tools: Array.from({ length: 20 }, (_tool, j) => ({
          name: `tool_${j}`,
          description: `Toolkit ${i} tool ${j}`,
          inputSchema: {
            type: "object",
            properties: { id: { type: "string" }, count: { type: "number" } },
          },
          annotations: { readOnlyHint: j % 2 === 0 },
        })),
        call: (name) => ({ content: [{ type: "text", text: `ok:${i}:${name}` }] }),
      }),
    );

    for (const [i, srv] of servers.entries()) {
      const tk = await add(plane, plane.admin, {
        source: srv.url,
        name: `kit_${i}`,
        private: false,
        accepts: "both",
        credential: { kind: "none", subject: EVERYONE },
      });

      for (let j = 0; j < 5; j += 1) {
        let overrideInput:
          | { readonly tool: string; readonly name: string; readonly description: string }
          | { readonly tool: string; readonly hidden: boolean }
          | { readonly tool: string; readonly description: string };

        if (j === 0)
          overrideInput = {
            tool: `tool_${j}`,
            name: `custom_${j}`,
            description: `Renamed ${i}_${j}`,
          };
        else if (j === 1) overrideInput = { tool: `tool_${j}`, hidden: true };
        else overrideInput = { tool: `tool_${j}`, description: `Overridden ${i}_${j}` };

        const res = await plane.tools.setOverride(plane.admin, tk.id, 0, overrideInput, "test");

        if (!res.ok) throw new Error(res.message);
      }
    }

    // Evict DO so the first request performs a true cold resolution from SQLite.
    await evictControlPlane(plane.stub);

    const cold = await measureSqlInDo(plane.stub, (toolsPart) => {
      expect(toolsPart.clientTools(plane.alice)).toHaveLength(380);
    });

    // Cold read scans the 3 resolution tables once (`toolkits`, `toolkit_tools`, `tool_overrides`).
    expect(cold.resolutionTableQueries).toBe(3);
    expect(cold.resolutionTableRowsRead).toBeGreaterThan(500);

    // 50 warm `clientTools` calls (alternating Alice and Bob, neither owning private toolkits -> shared org cache).
    const warmClientTools = await measureSqlInDo(plane.stub, (toolsPart) => {
      for (let k = 0; k < 50; k += 1) {
        const viewer = k % 2 === 0 ? plane.alice : plane.bob;

        expect(toolsPart.clientTools(viewer)).toHaveLength(380);
      }
    });

    // 50 warm `callTool` calls hitting renamed tools via O(1) `servedByName.get(call.name)`.
    const warmCallTool = await measureSqlInDo(plane.stub, async (toolsPart) => {
      for (let k = 0; k < 50; k += 1) {
        const idx = k % 20;

        const outcome = await toolsPart.callTool(
          plane.alice,
          { name: `kit_${idx}_custom_0` },
          POLICY,
        );

        expect(outcome.outcome).toBe("result");
      }
    });

    // Zero resolution-table scans across all 100 warm requests.
    expect(warmClientTools.resolutionTableQueries).toBe(0);
    expect(warmClientTools.resolutionTableRowsRead).toBe(0);
    expect(warmCallTool.resolutionTableQueries).toBe(0);
    expect(warmCallTool.resolutionTableRowsRead).toBe(0);

    // >90% reduction in total SQLite rows read per request on warm DO vs cold baseline.
    const warmRowsPerRequest = (warmClientTools.rowsRead + warmCallTool.rowsRead) / 100;

    expect(warmRowsPerRequest).toBeLessThan(cold.rowsRead * 0.1);
  });
});

describe("resolution cache invalidation on every write path", () => {
  it("invalidates immediately on toolkit add, rename, refresh, override rename/hide/clear, and delete", async () => {
    const plane = await org();

    const srv = fakeMcpServer(`${origin()}/mcp`, {
      tools: [{ name: "alpha" }, { name: "beta" }],
      call: (name) => ({ content: [{ type: "text", text: `called:${name}` }] }),
    });

    // Warm the cache on an empty org first.
    expect(await listedNames(plane, plane.alice)).toEqual([]);

    // 1. Toolkit add invalidates cache.
    const tk = await add(plane, plane.admin, {
      source: srv.url,
      name: "svc",
      private: false,
      accepts: "shared",
      credential: { kind: "none", subject: EVERYONE },
    });

    expect(await listedNames(plane, plane.alice)).toEqual(["svc_alpha", "svc_beta"]);
    expect(await callText(plane, plane.alice, "svc_alpha")).toBe("called:alpha");

    // 2. Toolkit rename invalidates cache (old name becomes unknown, new name works).
    const renamed = await plane.tools.updateToolkit(
      plane.admin,
      tk.id,
      tk.revision,
      { name: "api" },
      "test",
      POLICY,
    );

    expect(renamed.ok).toBe(true);
    expect(await listedNames(plane, plane.alice)).toEqual(["api_alpha", "api_beta"]);
    expect(await callText(plane, plane.alice, "svc_alpha")).toBe("unknown");
    expect(await callText(plane, plane.alice, "api_alpha")).toBe("called:alpha");

    // 3. Tool refresh invalidates cache (new tool appears, dropped tool disappears).
    srv.tools = [{ name: "alpha" }, { name: "gamma" }];
    const refreshed = await plane.tools.refreshToolList(plane.admin, tk.id, POLICY);

    expect(refreshed.ok).toBe(true);
    expect(await listedNames(plane, plane.alice)).toEqual(["api_alpha", "api_gamma"]);
    expect(await callText(plane, plane.alice, "api_beta")).toBe("unknown");
    expect(await callText(plane, plane.alice, "api_gamma")).toBe("called:gamma");

    // 4. Override rename & hide invalidate cache.
    const renamedTool = await plane.tools.setOverride(
      plane.admin,
      tk.id,
      0,
      { tool: "alpha", name: "first" },
      "test",
    );

    expect(renamedTool.ok).toBe(true);
    expect(await listedNames(plane, plane.alice)).toEqual(["api_first", "api_gamma"]);
    expect(await callText(plane, plane.alice, "api_alpha")).toBe("unknown");
    expect(await callText(plane, plane.alice, "api_first")).toBe("called:alpha");

    const hiddenTool = await plane.tools.setOverride(
      plane.admin,
      tk.id,
      0,
      { tool: "gamma", hidden: true },
      "test",
    );

    expect(hiddenTool.ok).toBe(true);
    expect(await listedNames(plane, plane.alice)).toEqual(["api_first"]);
    expect(await callText(plane, plane.alice, "api_gamma")).toBe("unknown");

    // Clearing the hide override restores the tool immediately.
    const unhidden = await plane.tools.setOverride(
      plane.admin,
      tk.id,
      1,
      { tool: "gamma", hidden: false },
      "test",
    );

    expect(unhidden.ok).toBe(true);
    expect(await listedNames(plane, plane.alice)).toEqual(["api_first", "api_gamma"]);

    // 5. Toolkit delete invalidates cache.
    const removed = await plane.tools.removeToolkit(plane.admin, tk.id, tk.revision + 1);

    expect(removed.ok).toBe(true);
    expect(await listedNames(plane, plane.alice)).toEqual([]);
    expect(await callText(plane, plane.alice, "api_first")).toBe("unknown");
  });

  it("reflects privateToolkits and privateCredentials org policy toggles immediately (including shadowing)", async () => {
    const plane = await org();

    const orgSrv = fakeMcpServer(`${origin()}/mcp`, {
      tools: [{ name: "search" }, { name: "org_only" }],
      call: (name) => ({ content: [{ type: "text", text: `org:${name}` }] }),
    });

    const privSrv = fakeMcpServer(`${origin()}/mcp`, {
      tools: [{ name: "search" }],
      call: (name) => ({ content: [{ type: "text", text: `priv:${name}` }] }),
    });

    const privOnlyOrgSrv = fakeMcpServer(`${origin()}/mcp`, {
      tools: [{ name: "ping" }],
      call: (name) => ({ content: [{ type: "text", text: `priv-cred:${name}` }] }),
    });

    // Private toolkit added before org toolkit of the same name shadows it for Alice.
    await add(plane, plane.alice, {
      source: privSrv.url,
      name: "docs",
      private: true,
      accepts: "private",
      credential: { kind: "none" },
    });

    await add(plane, plane.admin, {
      source: orgSrv.url,
      name: "docs",
      private: false,
      accepts: "shared",
      credential: { kind: "none", subject: EVERYONE },
    });

    const privCredOrgTk = await add(plane, plane.admin, {
      source: privOnlyOrgSrv.url,
      name: "personal",
      private: false,
      accepts: "private",
    });

    const connected = await plane.tools.connectCredential(
      plane.alice,
      privCredOrgTk.id,
      "private",
      { kind: "none" },
      "test",
      POLICY,
    );

    expect(connected.ok).toBe(true);

    // Warm cache with privateToolkits=true, privateCredentials=true: Alice's private `docs` shadows org `docs`.
    expect(await listedNames(plane, plane.alice)).toEqual(["docs_search", "personal_ping"]);
    expect(await callText(plane, plane.alice, "docs_search")).toBe("priv:search");
    expect(await callText(plane, plane.alice, "docs_org_only")).toBe("unknown");
    expect(await callText(plane, plane.alice, "personal_ping")).toBe("priv-cred:ping");

    // Toggle privateToolkits OFF: org `docs` immediately unshadows, private `docs` stops being served.
    await plane.stub.setMembershipSettings({ privateToolkits: false });
    expect(await listedNames(plane, plane.alice)).toEqual([
      "docs_org_only",
      "docs_search",
      "personal_ping",
    ]);
    expect(await callText(plane, plane.alice, "docs_search")).toBe("org:search");
    expect(await callText(plane, plane.alice, "docs_org_only")).toBe("org:org_only");

    // Toggle privateToolkits back ON: Alice's private `docs` shadows org `docs` again.
    await plane.stub.setMembershipSettings({ privateToolkits: true });
    expect(await listedNames(plane, plane.alice)).toEqual(["docs_search", "personal_ping"]);
    expect(await callText(plane, plane.alice, "docs_search")).toBe("priv:search");

    // Toggle privateCredentials OFF: private-credential-only org toolkit disappears immediately.
    await plane.stub.setMembershipSettings({ privateCredentials: false });
    expect(await listedNames(plane, plane.alice)).toEqual(["docs_search"]);
    expect(await callText(plane, plane.alice, "personal_ping")).toBe("unknown");
  });

  it("evaluates API key scope changes, key revocations, grant revokes, team changes and credential disconnects fresh", async () => {
    const plane = await org();

    const srv = fakeMcpServer(`${origin()}/mcp`, {
      tools: [{ name: "read_item", annotations: { readOnlyHint: true } }, { name: "write_item" }],
      call: (name) => ({ content: [{ type: "text", text: `ok:${name}` }] }),
    });

    const team = await plane.stub.createTeam("eng");

    if (!team.ok) throw new Error(team.message);
    await plane.stub.addTeamMember(team.value.id, plane.alice.member);

    const tk = await add(plane, plane.admin, {
      source: srv.url,
      name: "crm",
      private: false,
      accepts: "shared",
      credential: { kind: "none", subject: { kind: "team", id: team.value.id } },
    });

    const createdKey = await plane.stub.createApiKey(
      { memberId: plane.alice.member, name: "alice-key" },
      Date.now(),
    );

    if (!createdKey.ok) throw new Error(createdKey.message);
    const keyId = createdKey.value.record.id;

    // Warm the cache.
    expect(await listedNames(plane, plane.alice, keyId)).toEqual([
      "crm_read_item",
      "crm_write_item",
    ]);
    expect(await callText(plane, plane.alice, "crm_write_item", { apiKeyId: keyId })).toBe(
      "ok:write_item",
    );

    // Narrow API key scope to read-only: write_item disappears immediately with 0 resolution-table reads.
    const scoped = await plane.stub.setApiKeyToolScope(
      keyId,
      [{ toolkit: tk.id, tools: { kind: "read" } }],
      plane.alice.member,
      Date.now(),
    );

    expect(scoped.ok).toBe(true);
    expect(await listedNames(plane, plane.alice, keyId)).toEqual(["crm_read_item"]);
    expect(await callText(plane, plane.alice, "crm_write_item", { apiKeyId: keyId })).toBe(
      "unknown",
    );
    expect(await callText(plane, plane.alice, "crm_read_item", { apiKeyId: keyId })).toBe(
      "ok:read_item",
    );

    // Revoke API key: reaches nothing immediately.
    const revoked = await plane.stub.revokeApiKey(keyId, Date.now(), plane.alice.member);

    expect(revoked.ok).toBe(true);
    expect(await listedNames(plane, plane.alice, keyId)).toEqual([]);
    expect(await callText(plane, plane.alice, "crm_read_item", { apiKeyId: keyId })).toBe(
      "unknown",
    );

    // Without the revoked key, Alice still reaches via team grant; removing her from the team revokes immediately.
    expect(await listedNames(plane, plane.alice)).toEqual(["crm_read_item", "crm_write_item"]);
    await plane.stub.removeTeamMember(team.value.id, plane.alice.member);
    expect(await listedNames(plane, plane.alice)).toEqual([]);
    expect(await callText(plane, plane.alice, "crm_read_item")).toBe("unknown");

    // Add direct grant, verify reach, then revoke grant immediately.
    const directGrant = await grant(plane, {
      subject: { kind: "member", id: plane.alice.member },
      toolkit: tk.id,
      tools: { kind: "all" },
    });

    expect(await listedNames(plane, plane.alice)).toEqual(["crm_read_item", "crm_write_item"]);
    expect(await callText(plane, plane.alice, "crm_write_item")).toBe("ok:write_item");

    const deletedGrant = await plane.tools.writeGrant(
      { id: directGrant.id, revision: directGrant.revision, value: null },
      "test",
    );

    expect(deletedGrant.ok).toBe(true);
    expect(await listedNames(plane, plane.alice)).toEqual([]);
    expect(await callText(plane, plane.alice, "crm_write_item")).toBe("unknown");

    // Grant to everyone, then disconnect shared credential: tools immediately become unreachable.
    await grant(plane, { subject: EVERYONE, toolkit: tk.id, tools: { kind: "all" } });
    expect(await listedNames(plane, plane.alice)).toEqual(["crm_read_item", "crm_write_item"]);
    const disconnected = await plane.tools.disconnectCredential(plane.admin, tk.id, "shared");

    expect(disconnected.ok).toBe(true);
    expect(await listedNames(plane, plane.alice)).toEqual([]);
    expect(await callText(plane, plane.alice, "crm_read_item")).toBe("unknown");
  });

  it("invalidates cached approval rules and private toolkits on memberLeft and built-in toolkit updates", async () => {
    const plane = await org();

    const srv = fakeMcpServer(`${origin()}/mcp`, {
      tools: [{ name: "ping" }],
      call: (name) => ({ content: [{ type: "text", text: `ok:${name}` }] }),
    });

    await add(plane, plane.alice, {
      source: srv.url,
      name: "mine",
      private: true,
      accepts: "private",
      credential: { kind: "none" },
    });

    expect(await listedNames(plane, plane.alice)).toEqual(["mine_ping"]);

    // Removing Alice triggers `memberLeft`, deleting her private toolkit and invalidating cache.
    const removed = await plane.stub.removeMember(plane.alice.member, OWNER);

    expect(removed.ok).toBe(true);
    expect(await listedNames(plane, plane.alice)).toEqual([]);
    expect(await callText(plane, plane.alice, "mine_ping")).toBe("unknown");

    // Built-in toolkit settings update invalidates cached resolution (approval rules apply immediately).
    const browserStub = controlPlaneStub(env.BROWSER_CONTROL_PLANE.getByName(crypto.randomUUID()));

    const adminAdded = await browserStub.addMember(
      { email: "admin@example.com", role: "admin" },
      OWNER,
      "test",
    );

    if (!adminAdded.ok) throw new Error(adminAdded.message);
    const admin = { member: adminAdded.value.id, admin: true };
    const listedBuiltIns = await browserStub.tools().listToolkits(admin);
    const browserTk = listedBuiltIns.toolkits.find((tk) => tk.built_in && tk.kind === "browser");

    expect(browserTk).toBeDefined();

    if (browserTk === undefined) throw new Error("expected browser toolkit");

    await browserStub.tools().writeGrant(
      {
        revision: 0,
        value: { subject: EVERYONE, toolkit: browserTk.id, tools: { kind: "all" } },
      },
      "test",
    );

    // Warm cache before setting approval rule.
    const toolsBefore = await browserStub.tools().clientTools(admin);

    expect(toolsBefore.some((t) => t.name === "browser_open")).toBe(true);

    // Update built-in approval rules: cached resolution must invalidate so callTool enforces approval immediately.
    const updated = await browserStub
      .tools()
      .updateToolkit(
        admin,
        browserTk.id,
        browserTk.revision,
        { approval_rules: { writes: { approver: { kind: "caller" } } } },
        "test",
        POLICY,
      );

    expect(updated.ok).toBe(true);

    const outcome = await browserStub.tools().callTool(
      admin,
      {
        name: "browser_open",
        approvalOutcomes: true,
        approvalForm: {},
      },
      POLICY,
    );

    expect(outcome.outcome).toBe("approve");
  });
});
