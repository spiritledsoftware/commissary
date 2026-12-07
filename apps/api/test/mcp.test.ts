// MCP endpoint (/mcp) security & enforcement on the API Worker: gate (401 Bearer challenge, Origin 403, 405), tool call wiring & reach isolation, API key toolScope (including revoked key in cache window), and sandbox session key isolation.
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";
import type { ToolScope } from "@commissary/contract/api-keys";
import { newOrgId, type OrgId } from "@commissary/core";
import { controlPlaneOf, platformOf } from "@commissary/state";
import { fakeMcpServer, type FakeMcpOptions, serveFakeMcpServers } from "@commissary/tools/testing";
import { addMember, issueKey, type TestMember } from "./support/client.ts";

serveFakeMcpServers();

const LOCAL = "http://localhost";

const POLICY = { ownHosts: [], localDevelopment: false };

interface RpcMessage {
  readonly jsonrpc: "2.0";
  readonly id?: number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

const upstream = (options: FakeMcpOptions = {}) =>
  fakeMcpServer(`https://mcp-${crypto.randomUUID().slice(0, 8)}.example.com/mcp`, options);

const viewer = (member: TestMember, admin = false) => ({ member: member.id, admin });

const toolsOf = (org: OrgId) => controlPlaneOf(env, org).tools();

const addToolkit = async (
  org: OrgId,
  by: TestMember,
  admin: boolean,
  input: Parameters<ReturnType<typeof toolsOf>["addToolkit"]>[1],
): Promise<string> => {
  const added = await toolsOf(org).addToolkit(viewer(by, admin), input, "test", POLICY);

  if (!added.ok) throw new Error(added.message);

  return added.value.id;
};

const staffedOrg = async (prefix: string) => {
  const slug = `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
  const org = newOrgId();
  await controlPlaneOf(env, org).setMembershipSettings({
    privateCredentials: true,
    privateToolkits: true,
  });
  const created = await platformOf(env).createOrg({ slug, name: slug, id: org }, Date.now());

  if (!created.ok) throw new Error(created.message);

  return {
    org,
    slug,
    admin: await addMember(org, `admin-${slug}@example.com`, "admin"),
    alice: await addMember(org, `alice-${slug}@example.com`, "member"),
    bob: await addMember(org, `bob-${slug}@example.com`, "member"),
  };
};

const clientOf = async (org: OrgId, member: TestMember, toolScope?: ToolScope) => {
  const { id, key } = await issueKey(org, member, "laptop", undefined, toolScope);

  return {
    id,
    key,
    send: async (body: RpcMessage, headers: Record<string, string> = {}, path = "/mcp") => {
      const response = await exports.default.fetch(
        new Request(`${LOCAL}${path}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${key}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...headers,
          },
          body: JSON.stringify(body),
        }),
      );

      const text = await response.text();

      return {
        status: response.status,
        headers: response.headers,
        body: text === "" ? undefined : (JSON.parse(text) as Record<string, unknown>),
      };
    },
  };
};

const modern = (id: number, method: string, params: Record<string, unknown> = {}) => ({
  body: {
    jsonrpc: "2.0" as const,
    id,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  },
  headers: {
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
    ...(typeof params["name"] === "string" ? { "mcp-name": params["name"] } : {}),
  },
});

const toolsIn = (answer: { body: Record<string, unknown> | undefined }) => {
  // SAFETY: read from a test's answer; one without a list fails below.
  const result = answer.body?.["result"] as { tools?: ReadonlyArray<{ name: string }> } | undefined;

  if (result?.tools === undefined) throw new Error(`no tool list: ${JSON.stringify(answer.body)}`);

  return result.tools;
};

const resultOf = (answer: { body: Record<string, unknown> | undefined }) =>
  answer.body?.["result"] as Record<string, unknown> | undefined;

const callsTo = (server: ReturnType<typeof upstream>) =>
  server.requests
    .filter((request) => request.rpc === "tools/call")
    .map((request) => ({
      name: request.params?.["name"],
      authorization: request.headers.get("authorization"),
    }));

const toolkitsOrg = async (prefix: string) => {
  const staff = await staffedOrg(prefix);

  const linear = upstream({
    tools: [
      { name: "list_issues", annotations: { readOnlyHint: true } },
      { name: "Create.Issue", annotations: { destructiveHint: true, readOnlyHint: false } },
      { name: "delete_issue" },
    ],
  });

  const stripe = upstream({ tools: [{ name: "refund" }] });
  const notes = upstream({ tools: [{ name: "add_note" }] });

  const linearId = await addToolkit(staff.org, staff.admin, true, {
    source: linear.url,
    name: "linear",
    private: false,
    accepts: "both",
    credential: {
      kind: "bearer",
      token: "linear-shared-token",
      subject: { kind: "member", id: staff.admin.id },
    },
  });

  const stripeId = await addToolkit(staff.org, staff.admin, true, {
    source: stripe.url,
    name: "stripe",
    private: false,
    accepts: "shared",
    credential: { kind: "none", subject: { kind: "member", id: staff.admin.id } },
  });

  const notesId = await addToolkit(staff.org, staff.alice, false, {
    source: notes.url,
    name: "notes",
    private: true,
    accepts: "private",
    credential: { kind: "bearer", token: "alice-notes-token" },
  });

  return { ...staff, linear, stripe, notes, linearId, stripeId, notesId };
};

describe("MCP endpoint gate & enforcement", () => {
  it("enforces 401 Bearer challenge, foreign Origin 403, and 405 on GET/DELETE", async () => {
    const unauth = await exports.default.fetch(
      new Request(`${LOCAL}/mcp`, {
        method: "POST",
        headers: {
          authorization: "Bearer cms_not-a-key",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
    );

    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toBe("Bearer");
    await unauth.body?.cancel();

    const { org, alice } = await staffedOrg("mcp-gate");
    const client = await clientOf(org, alice);
    expect(
      (
        await client.send(
          { jsonrpc: "2.0", id: 1, method: "tools/list" },
          { origin: "https://evil.example.com" },
        )
      ).status,
    ).toBe(403);

    for (const method of ["GET", "DELETE"]) {
      const response = await exports.default.fetch(
        new Request(`${LOCAL}/mcp`, {
          method,
          headers: { authorization: `Bearer ${client.key}` },
        }),
      );

      expect(response.status, method).toBe(405);
      await response.body?.cancel();
    }
  });

  it("routes tool calls on the member's private credential and hides unreached/hidden tools as unknown", async () => {
    const { org, admin, alice, bob, linear, stripe, linearId } = await toolkitsOrg("mcp-e2e");

    const connected = await toolsOf(org).connectCredential(
      viewer(alice),
      linearId,
      "private",
      { kind: "bearer", token: "alice-linear-token" },
      "test",
      POLICY,
    );

    expect(connected.ok).toBe(true);
    expect(
      (
        await toolsOf(org).setOverride(
          viewer(admin, true),
          linearId,
          0,
          { tool: "delete_issue", hidden: true },
          "test",
        )
      ).ok,
    ).toBe(true);

    const aliceClient = await clientOf(org, alice);

    const call = modern(1, "tools/call", {
      name: "linear_create_issue",
      arguments: { title: "Hi" },
    });

    expect(resultOf(await aliceClient.send(call.body, call.headers))).toMatchObject({
      resultType: "complete",
    });
    expect(callsTo(linear)).toEqual([
      { name: "Create.Issue", authorization: "Bearer alice-linear-token" },
    ]);

    // Hidden tool, ungranted shared toolkit, and another member's private toolkit all return Unknown tool (-32602).
    const hiddenCall = modern(2, "tools/call", { name: "linear_delete_issue", arguments: {} });
    expect((await aliceClient.send(hiddenCall.body, hiddenCall.headers)).body?.["error"]).toEqual({
      code: -32602,
      message: "Unknown tool: linear_delete_issue",
    });

    const stripeCall = modern(3, "tools/call", { name: "stripe_refund", arguments: {} });
    expect((await aliceClient.send(stripeCall.body, stripeCall.headers)).body?.["error"]).toEqual({
      code: -32602,
      message: "Unknown tool: stripe_refund",
    });

    const bobClient = await clientOf(org, bob);
    const notesCall = modern(4, "tools/call", { name: "notes_add_note", arguments: {} });
    expect((await bobClient.send(notesCall.body, notesCall.headers)).body?.["error"]).toEqual({
      code: -32602,
      message: "Unknown tool: notes_add_note",
    });
    expect(callsTo(stripe)).toEqual([]);
  });

  it("enforces API key toolScope and gives a revoked key in the cache window zero tools", async () => {
    const { org, admin, linearId, linear, stripe } = await toolkitsOrg("mcp-scope");
    const client = await clientOf(org, admin, [{ toolkit: linearId, tools: { kind: "read" } }]);
    const list = modern(1, "tools/list");

    expect(toolsIn(await client.send(list.body, list.headers)).map((t) => t.name)).toEqual([
      "linear_list_issues",
    ]);

    const blocked = modern(2, "tools/call", { name: "stripe_refund", arguments: {} });
    expect((await client.send(blocked.body, blocked.headers)).body?.["error"]).toEqual({
      code: -32602,
      message: "Unknown tool: stripe_refund",
    });
    expect(callsTo(stripe)).toEqual([]);

    // Revoke without clearing the verified-key cache: must never fall back to member reach.
    expect((await controlPlaneOf(env, org).revokeApiKey(client.id, Date.now())).ok).toBe(true);
    const afterList = await client.send(list.body, list.headers);

    if (afterList.status === 200) expect(toolsIn(afterList)).toEqual([]);
    else expect(afterList.status).toBe(401);

    const afterCall = modern(3, "tools/call", { name: "linear_list_issues", arguments: {} });
    const refused = await client.send(afterCall.body, afterCall.headers);

    if (refused.status === 200)
      expect(refused.body?.["error"]).toEqual({
        code: -32602,
        message: "Unknown tool: linear_list_issues",
      });
    else expect(refused.status).toBe(401);
    expect(callsTo(linear)).toEqual([]);
  });

  it("isolates sandbox sessions to the API key that opened them", async () => {
    const { org, alice, bob } = await staffedOrg("mcp-sandbox");

    const granted = await toolsOf(org).writeGrant(
      {
        revision: 0,
        value: { subject: { kind: "everyone" }, toolkit: "sandbox", tools: { kind: "all" } },
      },
      "test",
    );

    expect(granted.ok).toBe(true);

    const laptop = await clientOf(org, alice);
    const phone = await clientOf(org, alice);
    const bobs = await clientOf(org, bob);

    const run = async (
      client: Awaited<ReturnType<typeof clientOf>>,
      name: string,
      args: Record<string, unknown>,
    ) => {
      const sent = modern(1, "tools/call", { name, arguments: args });

      return resultOf(await client.send(sent.body, sent.headers));
    };

    const opened = await run(laptop, "sandbox_open", {});
    const session = (opened?.["structuredContent"] as { session: string } | undefined)?.session;
    expect(session).toMatch(/^sbx_[0-9a-f]{32}$/);

    await run(laptop, "sandbox_write", { session, path: "a.txt", content: "secret" });

    for (const other of [phone, bobs]) {
      expect(await run(other, "sandbox_read", { session, path: "a.txt" })).toMatchObject({
        isError: true,
      });
    }

    expect(await run(laptop, "sandbox_read", { session, path: "a.txt" })).toMatchObject({
      content: [{ type: "text", text: "secret" }],
    });
  });
});
