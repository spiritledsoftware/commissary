// Core Claude pipeline invariants (workerd): provider-key & OAuth Messages/streaming, truncated-stream failure
// detection, OpenAI-to-Claude tool translation, Claude Code cloaking + tool alias round-trip, payload rules
// applied last with CCH xxh64 signing, upstream error classification, and count_tokens (upstream vs local).
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { JsonObject } from "@commissary/json";
import type { Config } from "../src/config/schema.ts";
import { normalizeCchInput, serializeAndSign } from "../src/executor/claude/signing.ts";
import { xxh64 } from "../src/executor/claude/xxhash64.ts";
import { oauthPipeline, type Harness } from "./support/claude-oauth.ts";
import {
  jsonResponse,
  loadConfig,
  makePipeline,
  postJson,
  sseResponse,
} from "./support/pipeline.ts";

const API_KEY_YAML = `
api-keys:
  claude:
    - keys: [{ api-key: sk-ant-api03-test }]
      models: [{ name: claude-sonnet-4-5, alias: sonnet }]
`;

const OAUTH_RULE_YAML = `
requests:
  payload:
    override:
      - models: [{ name: "claude-sonnet-4-5", protocol: claude }]
        params:
          temperature: 0.3
          metadata.marker: from-payload-rule
          system.0.text: "x-anthropic-billing-header: cc_version=2.1.321.rul; cc_entrypoint=cli; cch=00000;"
`;

const message = (extra: JsonObject = {}): JsonObject => ({
  id: "msg_01",
  type: "message",
  role: "assistant",
  model: "claude-sonnet-4-5",
  content: [{ type: "text", text: "hello" }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: {
    input_tokens: 11,
    output_tokens: 3,
    cache_read_input_tokens: 2,
    cache_creation_input_tokens: 1,
  },
  ...extra,
});

const sse = (events: ReadonlyArray<JsonObject>): string[] =>
  events.map((event) => `event: ${event.type as string}\ndata: ${JSON.stringify(event)}\n\n`);

const streamEvents = (toolName?: string): JsonObject[] => [
  {
    type: "message_start",
    message: {
      id: "msg_01",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-5",
      content: [],
      usage: { input_tokens: 11, output_tokens: 1 },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } },
  { type: "content_block_stop", index: 0 },
  ...(toolName === undefined
    ? []
    : ([
        {
          type: "content_block_start",
          index: 1,
          content_block: { type: "tool_use", id: "toolu_1", name: toolName, input: {} },
        },
        {
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: '{"city":"Paris"}' },
        },
        { type: "content_block_stop", index: 1 },
      ] as JsonObject[])),
  {
    type: "message_delta",
    delta: { stop_reason: toolName === undefined ? "end_turn" : "tool_use", stop_sequence: null },
    usage: { output_tokens: 7 },
  },
  { type: "message_stop" },
];

let providerKeyConfig: Config;

let oauthRuleConfig: Config;

beforeAll(async () => {
  providerKeyConfig = await loadConfig(API_KEY_YAML);
  oauthRuleConfig = await loadConfig(OAUTH_RULE_YAML);
});

const lastBody = (harness: Harness, index = 0): JsonObject =>
  JSON.parse(harness.pipeline.calls[index]!.body) as JsonObject;

const computeCch = (text: string): string => {
  const unsigned = text.replace(/cch=[0-9a-f]{5};/, "cch=00000;");

  return (
    xxh64(new TextEncoder().encode(normalizeCchInput(unsigned)), 0x4d659218e32a3268n) & 0xfffffn
  )
    .toString(16)
    .padStart(5, "0");
};

const oauthReq = (model = "claude-sonnet-4-5") =>
  postJson({
    model,
    max_tokens: 32,
    temperature: 0.9,
    system: [{ type: "text", text: "Caller system prompt" }],
    messages: [{ role: "user", content: "Hello there, Claude" }],
    tools: [
      { name: "get_weather", description: "w", input_schema: { type: "object", properties: {} } },
    ],
  });

describe("Claude provider key pipeline", () => {
  it("forwards native Messages non-stream and stream with x-api-key and records usage without secrets", async () => {
    const p = makePipeline({ config: providerKeyConfig, respond: () => jsonResponse(message()) });
    afterAll(p.dispose);

    const response = await p.call(
      "/v1/messages",
      postJson(
        {
          model: "sonnet",
          max_tokens: 64,
          system: "be brief",
          messages: [{ role: "user", content: "hi" }],
        },
        { "anthropic-beta": "my-custom-beta" },
      ),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(message());
    expect(p.calls[0]!.url).toBe("https://api.anthropic.com/v1/messages?beta=true");
    expect(p.calls[0]!.headers["x-api-key"]).toBe("sk-ant-api03-test");
    expect(p.calls[0]!.headers["authorization"]).toBeUndefined();
    expect(p.records[0]).toMatchObject({
      provider: "claude",
      model: "claude-sonnet-4-5",
      failed: false,
      detail: { inputTokens: 11, outputTokens: 3, cacheReadTokens: 2, cacheCreationTokens: 1 },
    });
    expect(JSON.stringify(p.records[0])).not.toContain("sk-ant-api03-test");

    const streamed = makePipeline({
      config: providerKeyConfig,
      respond: () => sseResponse(sse(streamEvents())),
    });

    afterAll(streamed.dispose);

    const sseRes = await streamed.call(
      "/v1/messages",
      postJson({
        model: "sonnet",
        max_tokens: 8,
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    );

    expect(sseRes.status).toBe(200);
    expect(await sseRes.text()).toBe(sse(streamEvents()).join(""));
    expect(streamed.records[0]).toMatchObject({
      stream: true,
      failed: false,
      detail: { outputTokens: 7 },
    });
  });

  it("marks truncated streams (EOF before message_stop) and mid-stream error events as 502 failures", async () => {
    const streamReq = postJson({
      model: "sonnet",
      max_tokens: 8,
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    });

    const eof = makePipeline({
      config: providerKeyConfig,
      respond: () => sseResponse(sse(streamEvents()).slice(0, -1)),
    });

    afterAll(eof.dispose);
    await (await eof.call("/v1/messages", streamReq)).text();
    expect(eof.records[0]).toMatchObject({ failed: true, fail: { statusCode: 502 } });

    const errored = makePipeline({
      config: providerKeyConfig,
      respond: () =>
        sseResponse([
          ...sse(streamEvents()).slice(0, 3),
          ...sse([{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }]),
          ...sse(streamEvents()).slice(3),
        ]),
    });

    afterAll(errored.dispose);
    const text = await (await errored.call("/v1/messages", streamReq)).text();
    expect(errored.records[0]).toMatchObject({ failed: true, fail: { statusCode: 502 } });
    expect(text).not.toContain('"text":"lo"');
  });

  it("translates OpenAI chat completions with tool calls and routes count_tokens (upstream vs local gateway)", async () => {
    const p = makePipeline({
      config: providerKeyConfig,
      respond: () => sseResponse(sse(streamEvents("get_weather"))),
    });

    afterAll(p.dispose);

    const chatRes = await p.call(
      "/v1/chat/completions",
      postJson({
        model: "sonnet",
        max_tokens: 50,
        messages: [{ role: "user", content: "weather?" }],
        tools: [
          { type: "function", function: { name: "get_weather", parameters: { type: "object" } } },
        ],
      }),
    );

    expect(chatRes.status).toBe(200);
    expect(await chatRes.json()).toMatchObject({
      object: "chat.completion",
      choices: [
        {
          message: {
            content: "Hello",
            tool_calls: [
              { id: "toolu_1", function: { name: "get_weather", arguments: '{"city":"Paris"}' } },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    });

    const upstreamCount = makePipeline({
      config: providerKeyConfig,
      respond: () => jsonResponse({ input_tokens: 42 }),
    });

    afterAll(upstreamCount.dispose);

    const countRes = await upstreamCount.call(
      "/v1/messages/count_tokens",
      postJson({
        model: "sonnet",
        messages: [{ role: "user", content: "hi" }],
        metadata: { user_id: "u" },
      }),
    );

    expect(await countRes.json()).toEqual({ input_tokens: 42 });
    expect(JSON.parse(upstreamCount.calls[0]!.body)).not.toHaveProperty("metadata");
  });
});

describe("Claude OAuth pipeline (cloaking, CCH signing & error classification)", () => {
  it("cloaks OAuth requests, aliases tools, and restores original tool names in streamed responses", async () => {
    const h = oauthPipeline(() => jsonResponse(message()), await loadConfig(""));
    afterAll(h.pipeline.dispose);
    expect((await h.pipeline.call("/v1/messages", oauthReq("claude-opus-4-8"))).status).toBe(200);

    const call = h.pipeline.calls[0]!;
    expect(call.headers["authorization"]).toBe("Bearer sk-ant-oat01-secret");
    expect(call.headers["x-api-key"]).toBeUndefined();

    const body = lastBody(h);
    const system = body.system as JsonObject[];
    expect(system[0]?.text).toMatch(/^x-anthropic-billing-header:.*cch=[0-9a-f]{5};/);
    expect(system[1]?.text).toBe("You are Claude Code, Anthropic's official CLI for Claude.");
    expect((body.messages as JsonObject[]).map((m) => m.role)).toEqual(["user", "system"]);
    const alias = (body.tools as JsonObject[])[0]?.name as string;
    expect(alias).toMatch(/^mcp__[a-z]+_[a-z]+__[a-z]+_get_weather$/);
    expect(JSON.stringify(h.pipeline.records[0])).not.toContain("sk-ant-oat01-secret");

    const streamed = oauthPipeline(
      () => sseResponse(sse(streamEvents(alias))),
      await loadConfig(""),
    );

    afterAll(streamed.pipeline.dispose);
    const reqBody = JSON.parse(oauthReq().body as string) as JsonObject;

    const text = await (
      await streamed.pipeline.call("/v1/messages", postJson({ ...reqBody, stream: true }))
    ).text();

    expect(text).toContain('"name":"get_weather"');
    expect(text).not.toContain(alias);
  });

  it("applies payload rules last and recomputes the CCH xxh64 signature over the final body", async () => {
    const h = oauthPipeline(() => jsonResponse(message()), oauthRuleConfig);
    afterAll(h.pipeline.dispose);
    await h.pipeline.call("/v1/messages", oauthReq());

    const call = h.pipeline.calls[0]!;
    const body = JSON.parse(call.body) as JsonObject;
    expect(body.temperature).toBe(0.3);
    expect((body.metadata as JsonObject).marker).toBe("from-payload-rule");

    const cch = /cch=([0-9a-f]{5});/.exec(call.body)![1]!;
    expect(cch).not.toBe("00000");
    expect(cch).toBe(computeCch(call.body));

    // Claude Code 2.1.220 parity (Go: claude_signing_test.go): trailing consecutive excluded dispatch
    // members intentionally keep the preceding comma in the hash view, while the wire body stays valid JSON.
    expect(normalizeCchInput('{"keep":1,"max_tokens":1,"fallbacks":[]}')).toBe('{"keep":1,}');

    const vector = JSON.parse(
      '{"model":"model-a","messages":[{"role":"user","content":[{"type":"text","text":"x"}]}],"system":[{"type":"text","text":"x-anthropic-billing-header: cc_version=2.1.220.test; cc_entrypoint=sdk-cli; cch=00000;"},{"type":"text","text":"system-x"}],"tools":[],"metadata":{"user_id":"meta-x","max_tokens":999,"fallbacks":[{"model":"fallback-model"}]},"max_tokens":1,"thinking":{"type":"adaptive","display":"omitted"},"context_management":{"edits":[{"type":"clear_thinking_20251015","keep":"all"}]},"output_config":{"effort":"high"},"stream":true}',
    ) as JsonObject;

    const signed = serializeAndSign(vector, true);
    expect(() => JSON.parse(signed)).not.toThrow();
    expect(/cch=([0-9a-f]{5});/.exec(signed)?.[1]).toBe("4589b");
  });

  it("classifies 401 and unified 429 reset headers as credential-scoped with retryAfterMs", async () => {
    const unauthorized = oauthPipeline(
      () => jsonResponse({ error: { message: "bad token" } }, { status: 401 }),
      await loadConfig(""),
    );

    afterAll(unauthorized.pipeline.dispose);
    expect((await unauthorized.pipeline.call("/v1/messages", oauthReq())).status).toBe(401);
    expect(unauthorized.reports[0]).toMatchObject({ success: false, httpStatus: 401 });

    const limited = oauthPipeline(
      () =>
        jsonResponse(
          { type: "error", error: { type: "rate_limit_error", message: "limit" } },
          {
            status: 429,
            headers: {
              "anthropic-ratelimit-unified-5h-status": "rejected",
              "anthropic-ratelimit-unified-5h-reset": String(Math.floor(Date.now() / 1000) + 3600),
            },
          },
        ),
      await loadConfig(""),
    );

    afterAll(limited.pipeline.dispose);
    expect((await limited.pipeline.call("/v1/messages", oauthReq())).status).toBe(429);
    expect(limited.reports[0]).toMatchObject({
      success: false,
      httpStatus: 429,
      credentialScoped: true,
    });
    expect((limited.reports[0] as { retryAfterMs?: number }).retryAfterMs).toBeGreaterThan(
      3_599_000,
    );
  });
});
