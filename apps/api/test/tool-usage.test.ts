// Tool call usage recording & Spend limit enforcement through the API Worker's /mcp endpoint.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { newOrgId, type OrgId } from "@commissary/core";
import { resetUsageDb } from "@commissary/models/testing";
import { controlPlaneOf, platformOf } from "@commissary/state";
import { fakeMcpServer, serveFakeMcpServers } from "@commissary/tools/testing";
import worker from "../src/index.ts";
import { addMember, issueKey, type TestMember } from "./support/client.ts";

serveFakeMcpServers();

beforeAll(async () => {
  await resetUsageDb();
});

const POLICY = { ownHosts: [], localDevelopment: false };

const viewer = (member: TestMember, admin = false) => ({ member: member.id, admin });

const planeOf = (org: OrgId) => controlPlaneOf(env, org);

const staffedOrg = async (prefix: string) => {
  const org = newOrgId();
  const slug = `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
  const created = await platformOf(env).createOrg({ slug, name: slug, id: org }, Date.now());

  if (!created.ok) throw new Error(created.message);

  return {
    org,
    admin: await addMember(org, `admin-${prefix}@example.com`, "admin"),
    alice: await addMember(org, `alice-${prefix}@example.com`, "member"),
    bob: await addMember(org, `bob-${prefix}@example.com`, "member"),
  };
};

const clientOf = async (org: OrgId, member: TestMember) => {
  const { key } = await issueKey(org, member);

  return async (name: string, args?: Record<string, unknown>) => {
    const ctx = createExecutionContext();

    const request = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, ...(args === undefined ? {} : { arguments: args }) },
      }),
    });

    // SAFETY: the default export reads no `cf` property of the request; workerd's own requests carry them.
    const incoming = request as Request<unknown, IncomingRequestCfProperties>;
    const response = await worker.fetch(incoming, env, ctx);
    const body: Record<string, unknown> = await response.json();
    await waitOnExecutionContext(ctx);

    if (body["error"] !== undefined) throw new Error(JSON.stringify(body["error"]));

    // SAFETY: read from a test's answer; a call answers a result or an error.
    return body["result"] as Record<string, unknown> | undefined;
  };
};

const toolRows = async (org: OrgId) =>
  (
    await env.USAGE.prepare(
      `SELECT * FROM usage_records WHERE org_id = ? AND area = 'tools' ORDER BY requested_at, rowid`,
    )
      .bind(org)
      .all()
  ).results;

const textOf = (result: Record<string, unknown> | undefined): string =>
  // SAFETY: a tool result's content, as the endpoint answers it.
  ((result?.["content"] as ReadonlyArray<{ readonly text?: string }> | undefined) ?? [])
    .map((part) => part.text ?? "")
    .join("");

describe("MCP tool usage & Spend limits", () => {
  it("records tool outcomes without storing argument or result text", async () => {
    const marker = `secret-${crypto.randomUUID()}`;

    const server = fakeMcpServer(`https://mcp-${crypto.randomUUID().slice(0, 8)}.example.com/mcp`, {
      tools: [{ name: "echo" }, { name: "down" }],
      call: (name) =>
        name === "down"
          ? new Response("unavailable", { status: 503 })
          : { content: [{ type: "text", text: `echo ${marker}` }] },
    });

    const { org, admin, alice } = await staffedOrg("records");

    const added = await planeOf(org)
      .tools()
      .addToolkit(
        viewer(admin, true),
        {
          source: server.url,
          name: "kit",
          private: false,
          accepts: "shared",
          credential: { kind: "none", subject: { kind: "everyone" } },
        },
        "test",
        POLICY,
      );

    if (!added.ok) throw new Error(added.message);

    const call = await clientOf(org, alice);
    expect(textOf(await call("kit_echo", { query: marker }))).toContain(marker);
    await call("kit_down", { query: marker });

    const rows = await toolRows(org);
    expect(rows.map((r) => [r["tool_id"], r["tool_outcome"], r["failed"]])).toEqual([
      [`${added.value.id}:echo`, "success", 0],
      [`${added.value.id}:down`, "upstream_failure", 1],
    ]);
    expect(JSON.stringify(rows)).not.toContain(marker);
  });

  it("enforces Spend limits before upstream for priced tools while allowing free tools and charging on success", async () => {
    const server = fakeMcpServer(`https://mcp-${crypto.randomUUID().slice(0, 8)}.example.com/mcp`, {
      tools: [{ name: "paid" }, { name: "free" }],
      call: () => ({ content: [{ type: "text", text: "ok" }] }),
    });

    const { org, admin, alice, bob } = await staffedOrg("spend");
    const tools = planeOf(org).tools();

    const added = await tools.addToolkit(
      viewer(admin, true),
      {
        source: server.url,
        name: "billing",
        private: false,
        accepts: "shared",
        credential: { kind: "none", subject: { kind: "everyone" } },
      },
      "test",
      POLICY,
    );

    if (!added.ok) throw new Error(added.message);

    await tools.updateToolkit(
      viewer(admin, true),
      added.value.id,
      added.value.revision,
      { price_micros: 1_000 },
      "t",
      POLICY,
    );
    await tools.setOverride(
      viewer(admin, true),
      added.value.id,
      0,
      { tool: "free", price_micros: 0 },
      "t",
    );

    const made = await controlPlaneOf(env, org).createSpendLimit(
      viewer(admin, true),
      { kind: "member", subject: alice.id, period: "day", amountMicros: 1_000 },
      "t",
    );

    expect(made.ok).toBe(true);

    const aliceCall = await clientOf(org, alice);
    const bobCall = await clientOf(org, bob);
    const upstreamCalls = () => server.requests.filter((r) => r.rpc === "tools/call").length;

    expect(textOf(await aliceCall("billing_paid"))).toBe("ok");
    const refused = await aliceCall("billing_paid");
    expect(refused?.["isError"]).toBe(true);
    expect(upstreamCalls()).toBe(1);

    // Free tool still passes, and another member is unaffected.
    expect(textOf(await aliceCall("billing_free"))).toBe("ok");
    expect(textOf(await bobCall("billing_paid"))).toBe("ok");
    expect(upstreamCalls()).toBe(3);

    expect((await toolRows(org)).map((r) => [r["tool_outcome"], r["cost_micros"]])).toEqual([
      ["success", 1_000],
      ["refused", 0],
      ["success", 0],
      ["success", 1_000],
    ]);
  });
});
