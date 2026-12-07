// Core Responses WebSocket invariants (workerd): upstream WS framing & pinned continuation, lost-socket 1012
// & unknown-id 409 recovery, client disconnect cleanup, pre-first-frame & bootstrap-buffered failover,
// HTTP transcript fallback, and local compaction over WS. (Per-turn re-auth is in ws-turn-reauthorization.test.ts.)
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { get, type Json } from "@commissary/json";
import type { Config } from "../src/config/schema.ts";
import { unsealCompaction } from "../src/executor/helps/compaction.ts";
import type { CredentialSnapshot } from "../src/executor/picker.ts";
import { codexSessionStore } from "../src/executor/websocket/session.ts";
import { codexModels, oauthCredential, providerKeyCredential } from "./support/codex.ts";
import {
  loadConfig,
  makePipeline,
  sseResponse,
  type UpstreamResponder,
} from "./support/pipeline.ts";
import {
  connectClient,
  eventually,
  mockUpstream,
  scripted,
  type MockUpstreamOptions,
} from "./support/websocket.ts";
import { xaiPicker, type XaiPickerLog } from "./support/xai.ts";

const created = {
  type: "response.created",
  response: { id: "resp_1", model: "gpt-5.4", status: "in_progress" },
};

const done = (id = "resp_1", output: Json[] = []) => ({
  type: "response.done",
  response: {
    id,
    status: "completed",
    model: "gpt-5.4",
    output,
    usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
  },
});

const MESSAGE_ITEM = {
  id: "msg_1",
  type: "message",
  role: "assistant",
  content: [{ type: "output_text", text: "Hi" }],
};

const userMsg = (text: string) => ({
  type: "message",
  role: "user",
  content: [{ type: "input_text", text }],
});

let config: Config;

beforeAll(async () => {
  config = await loadConfig("requests: {}");
});

const wsCredential = (overrides: Partial<CredentialSnapshot> = {}) =>
  oauthCredential({ attributes: { plan_type: "plus", websockets: "true" }, ...overrides });

const secondCredential = () =>
  wsCredential({
    id: "codex-oauth-2",
    metadata: { access_token: "access-token-2", account_id: "acct_2" },
  });

const setup = (
  credentials: ReadonlyArray<CredentialSnapshot>,
  upstream: MockUpstreamOptions = {},
  respond: UpstreamResponder = () => sseResponse([]),
  configOverride: Config = config,
) => {
  const log: XaiPickerLog = { picks: [], reports: [] };
  const mock = mockUpstream(upstream);

  const p = makePipeline({
    config: configOverride,
    respond,
    credentialPicker: xaiPicker(credentials, log),
    modelProviders: codexModels,
    websocketConnector: mock.layer,
  });

  afterAll(p.dispose);

  const connect = async (headers: Record<string, string> = {}) =>
    connectClient(await p.call("/v1/responses", { headers: { upgrade: "websocket", ...headers } }));

  return { ...p, log, mock, connect };
};

describe("Responses WebSocket (Codex)", () => {
  it("frames upstream turns, rebuilds output on response.completed, and pins continuations to one socket", async () => {
    const s = setup([wsCredential()], {
      onConnection: scripted((_frame, index, send) => {
        const id = `resp_${index + 1}`;
        send({ type: "response.created", response: { id } });
        send({ type: "response.output_item.done", output_index: 0, item: MESSAGE_ITEM });
        send(done(id));
      }),
    });

    const client = await s.connect();
    client.send({ type: "response.create", model: "gpt-5.4", input: [userMsg("one")] });
    const first = await client.until("response.completed");
    expect((first["response"] as { output: unknown[] }).output).toEqual([MESSAGE_ITEM]);

    client.send({
      type: "response.create",
      previous_response_id: "resp_1",
      input: [userMsg("two")],
    });
    const second = await client.until("response.completed");
    expect((second["response"] as { id: string }).id).toBe("resp_2");

    expect(s.mock.dials).toHaveLength(1);
    expect(s.mock.dials[0]?.url).toBe("wss://chatgpt.com/backend-api/codex/responses");
    expect(s.log.picks.map((pick) => pick.pinnedId)).toEqual([undefined, "codex-oauth-1"]);
    expect(s.log.reports.map((report) => report.result.success)).toEqual([true, true]);
    client.close();
  });

  it("closes 1012 on lost continuation socket, answers unknown previous_response_id 409, and cleans up on client disconnect", async () => {
    const s = setup([wsCredential()], {
      onConnection: scripted((_frame, _i, send) => send(done("resp_1"))),
    });

    const unknown = await s.connect();
    unknown.send({
      type: "response.create",
      previous_response_id: "resp_x",
      model: "gpt-5.4",
      input: [],
    });
    expect(await unknown.nextJson()).toMatchObject({
      type: "error",
      status: 409,
      error: { code: "previous_response_not_found" },
    });
    unknown.close();

    const lost = await s.connect();
    lost.send({ type: "response.create", model: "gpt-5.4", input: [] });
    await lost.until("response.completed");

    for (const id of codexSessionStore.ids()) {
      const session = codexSessionStore.peek(id);

      if (session?.socket !== undefined)
        await Effect.runPromise(codexSessionStore.invalidate(session));
    }

    lost.send({ type: "response.create", previous_response_id: "resp_1", input: [] });
    expect(await lost.closed).toEqual({ code: 1012, reason: "upstream requires HTTP replay" });

    const hung = setup([wsCredential()], {
      onConnection: scripted((_frame, _i, send) => send(created)),
    });

    const mid = await hung.connect();
    mid.send({ type: "response.create", model: "gpt-5.4", input: [] });
    await mid.until("response.created");
    mid.close();
    await expect.poll(() => hung.mock.connections[0]?.closed !== undefined).toBe(true);
    await expect.poll(() => hung.log.reports.length).toBe(1);
    expect(hung.log.reports[0]?.result.success).toBe(false);
  });

  it("fails over pre-first-frame errors, refuses replay after first frame (closing 1011), and supports bootstrap buffering", async () => {
    const quota = {
      type: "error",
      status: 429,
      error: { type: "usage_limit_reached", message: "limit", resets_in_seconds: 60 },
    };

    const failover = setup([wsCredential(), secondCredential()], {
      onConnection: scripted((_frame, index, send, connection) => {
        const first = connection.headers["authorization"] === "Bearer access-token-1";

        if (first && index === 1) return send(quota);
        send(created);
        send(done(first ? "resp_1" : "resp_2"));
      }),
    });

    const c1 = await failover.connect();
    c1.send({ type: "response.create", model: "gpt-5.4", input: [] });
    await c1.until("response.completed");
    c1.send({ type: "response.create", model: "gpt-5.4", input: [] });
    expect(await c1.until("response.completed")).toMatchObject({ response: { id: "resp_2" } });
    expect(failover.log.picks.at(-1)?.excluded).toContain("codex-oauth-1");
    c1.close();

    const noReplay = setup([wsCredential(), secondCredential()], {
      onConnection: scripted((_frame, index, send) => {
        send(created);

        if (index === 1) return send(quota);
        send(done("resp_1"));
      }),
    });

    const c2 = await noReplay.connect();
    c2.send({ type: "response.create", model: "gpt-5.4", input: [] });
    await c2.until("response.completed");
    c2.send({ type: "response.create", model: "gpt-5.4", input: [] });
    expect(await c2.until("error")).toMatchObject({ status: 429 });
    expect((await c2.closed).code).toBe(1011);
    expect(noReplay.mock.dials).toHaveLength(1);

    const buffering = await loadConfig(
      "upstream:\n  codex:\n    stream-bootstrap-buffering: true\n",
    );

    let attempts = 0;

    const buffered = setup(
      [wsCredential(), secondCredential()],
      {
        onConnection: scripted((_frame, _i, send) => {
          attempts += 1;
          send(created);

          if (attempts === 1) {
            send({
              type: "response.failed",
              response: { id: "resp_1", error: { code: "server_is_overloaded", message: "busy" } },
            });
          } else {
            send(done("resp_2"));
          }
        }),
      },
      () => sseResponse([]),
      buffering,
    );

    const c3 = await buffered.connect();
    c3.send({ type: "response.create", model: "gpt-5.4", input: [userMsg("hi")] });
    expect(await c3.until("response.completed")).toMatchObject({ response: { id: "resp_2" } });
    expect(buffered.log.reports.map((r) => r.result.success)).toEqual([false, true]);
    c3.close();
  });

  it("falls back to HTTP with local transcript replay and compacts locally over HTTP on is-compat credentials", async () => {
    const bodies: Array<Record<string, unknown>> = [];

    const http = setup([oauthCredential()], {}, (call) => {
      bodies.push(JSON.parse(call.body) as Record<string, unknown>);
      const id = `resp_${bodies.length}`;

      return sseResponse(
        [
          { type: "response.created", response: { id, model: "gpt-5.4", status: "in_progress" } },
          { type: "response.output_item.done", output_index: 0, item: MESSAGE_ITEM },
          {
            type: "response.completed",
            response: { id, status: "completed", model: "gpt-5.4", output: [] },
          },
        ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`),
      );
    });

    const httpClient = await http.connect();
    httpClient.send({
      type: "response.create",
      model: "gpt-5.4",
      instructions: "sys",
      input: [userMsg("one")],
    });
    await httpClient.until("response.completed");
    httpClient.send({ type: "response.append", input: [userMsg("two")] });
    await httpClient.until("response.completed");
    expect(http.mock.dials).toHaveLength(0);
    expect((bodies[1] as { input: unknown[] }).input).toHaveLength(3);
    httpClient.close();

    const compatConfig = await loadConfig(`
api-keys:
  codex:
    - base-url: https://codex.example.test/v1
      keys: [{ api-key: sk-codex-1, models: [{ name: gpt-5.4, is-compat: true }] }]
`);

    const compat = setup(
      [
        providerKeyCredential({
          attributes: {
            api_key: "sk-codex-1",
            base_url: "https://codex.example.test/v1",
            websockets: "true",
          },
        }),
      ],
      {
        onConnection: scripted((_frame, index, send) => {
          const id = index === 0 ? "resp_1" : "resp_3";
          send({ type: "response.created", response: { id, status: "in_progress" } });
          send(done(id, [MESSAGE_ITEM]));
        }),
      },
      () =>
        sseResponse([
          `data: ${JSON.stringify({ type: "response.created", response: { id: "resp_s", status: "in_progress" } })}\n\n`,
          `data: ${JSON.stringify({
            type: "response.output_item.done",
            output_index: 0,
            item: {
              id: "msg_s",
              type: "message",
              status: "completed",
              role: "assistant",
              content: [{ type: "output_text", text: "the summary" }],
            },
          })}\n\n`,
          `data: ${JSON.stringify({ type: "response.completed", response: { id: "resp_s", status: "completed", model: "gpt-5.4", output: [] } })}\n\n`,
        ]),
      compatConfig,
    );

    const c = await compat.connect();
    c.send({ type: "response.create", model: "gpt-5.4", input: [userMsg("secret history")] });
    await c.until("response.completed");

    c.send({
      type: "response.create",
      model: "gpt-5.4",
      input: [
        userMsg("secret history"),
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] },
        { type: "compaction_trigger" },
      ],
    });

    const compacted = (await c.until("response.completed"))["response"] as {
      id: string;
      output: Array<Record<string, string>>;
    };

    expect(await unsealCompaction(compacted.output[0]?.["encrypted_content"] ?? "")).toBe(
      "the summary",
    );
    await eventually(() => compat.mock.connections[0]?.closed !== undefined);

    c.send({
      type: "response.create",
      model: "gpt-5.4",
      previous_response_id: compacted.id,
      input: [userMsg("next")],
    });
    await c.until("response.completed");
    expect(compat.mock.dials).toHaveLength(2);

    const nextFrame = JSON.parse(compat.mock.connections[1]?.received[0] ?? "{}") as Record<
      string,
      Json
    >;

    expect(get(nextFrame, "input.0.content.0.text")).toBe(
      "Context summary from previous turns:\nthe summary",
    );
    expect(JSON.stringify(nextFrame)).not.toContain("secret history");
    c.close();
  });
});
