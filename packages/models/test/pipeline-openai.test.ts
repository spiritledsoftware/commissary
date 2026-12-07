// Core OpenAI-compatible pipeline invariants (workerd): alias resolution, credential auth, payload rules as
// final mutation (overriding executor & thinking hooks), SSE streaming + pre/mid-stream error handling.
import { Effect, Layer } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { set } from "@commissary/json";
import { noopSummaryHooks } from "@commissary/translation";
import type { Config } from "../src/config/schema.ts";
import { Thinking } from "../src/executor/thinking.ts";
import {
  jsonResponse,
  loadConfig,
  makePipeline,
  postJson,
  sseResponse,
  type UpstreamResponder,
} from "./support/pipeline.ts";

const YAML = `
api-keys:
  openai-compatibility:
    - name: Mock
      base-url: https://upstream.test/v1/
      prefix: team
      headers:
        X-Custom: fixed
        X-Forward: $X-Client-Trace
      models:
        - name: upstream-model
          alias: alias-model
      keys:
        - api-key: sk-test-1
requests:
  payload:
    override:
      - models: [{ name: "upstream-model", protocol: openai }]
        params: { "metadata.via": "payload-rule", "reasoning_effort": "low", "max_tokens": 3 }
`;

const COMPLETION = {
  id: "chatcmpl-1",
  object: "chat.completion",
  created: 1700000000,
  model: "upstream-model",
  choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
};

const chunk = (content: string | undefined, finish: string | null = null) =>
  JSON.stringify({
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 1700000000,
    model: "upstream-model",
    choices: [{ index: 0, delta: content === undefined ? {} : { content }, finish_reason: finish }],
  });

let config: Config;

beforeAll(async () => {
  config = await loadConfig(YAML);
});

const pipeline = (respond: UpstreamResponder, thinking?: Layer.Layer<Thinking>) =>
  makePipeline(thinking === undefined ? { config, respond } : { config, respond, thinking });

describe("OpenAI-compatible pipeline", () => {
  it("resolves alias, forwards auth/headers, applies payload rules last over thinking, and records usage without secrets", async () => {
    const thinking = Layer.succeed(
      Thinking,
      Thinking.of({
        apply: (request) => Effect.succeed(set(request.body, "reasoning_effort", "high")),
        summary: noopSummaryHooks,
      }),
    );

    const p = pipeline(() => jsonResponse(COMPLETION), thinking);
    afterAll(p.dispose);

    const response = await p.call(
      "/v1/chat/completions",
      postJson(
        { model: "team/alias-model", messages: [{ role: "user", content: "hi" }], max_tokens: 99 },
        { "X-Client-Trace": "trace-1" },
      ),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(COMPLETION);

    const call = p.calls[0]!;
    expect(call.url).toBe("https://upstream.test/v1/chat/completions");
    expect(call.headers["authorization"]).toBe("Bearer sk-test-1");
    expect(call.headers["x-custom"]).toBe("fixed");
    expect(call.headers["x-forward"]).toBe("trace-1");
    expect(JSON.parse(call.body)).toEqual({
      model: "upstream-model",
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 3,
      reasoning_effort: "low",
      metadata: { via: "payload-rule" },
    });

    expect(p.records[0]).toMatchObject({
      provider: "openai-compatible-mock",
      model: "upstream-model",
      alias: "team/alias-model",
      failed: false,
      detail: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
    });
    expect(JSON.stringify(p.records[0])).not.toContain("sk-test-1");
  });

  it("streams SSE chunks ending with [DONE], returns HTTP status on pre-stream failure, and emits mid-stream errors", async () => {
    const ok = pipeline(() =>
      sseResponse([
        `: comment\ndata: ${chunk("Hel")}\n\n`,
        `data: ${chunk("lo")}\r\n\r\ndata: ${chunk(undefined, "stop")}\n\n`,
        'data: [DONE]\n\ndata: {"trailing":true}\n\n',
      ]),
    );

    afterAll(ok.dispose);

    const streamRes = await ok.call(
      "/v1/chat/completions",
      postJson({ model: "alias-model", messages: [], stream: true }),
    );

    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get("content-type")).toBe("text/event-stream");
    expect(await streamRes.text()).toBe(
      `data: ${chunk("Hel")}\n\ndata: ${chunk("lo")}\n\ndata: ${chunk(undefined, "stop")}\n\ndata: [DONE]\n\n`,
    );
    expect(ok.records[0]).toMatchObject({ stream: true, failed: false });

    const preStream = pipeline(() =>
      jsonResponse(
        { error: { message: "slow down", type: "rate_limit_error" } },
        { status: 429, headers: { "retry-after": "7" } },
      ),
    );

    afterAll(preStream.dispose);

    const denied = await preStream.call(
      "/v1/chat/completions",
      postJson({ model: "alias-model", messages: [], stream: true }),
    );

    expect(denied.status).toBe(429);
    expect(denied.headers.get("retry-after")).toBeNull();
    expect(preStream.records[0]).toMatchObject({ failed: true, fail: { statusCode: 429 } });

    const midStream = pipeline(() =>
      sseResponse([
        `data: ${chunk("partial")}\n\n`,
        'event: error\ndata: {"message":"boom","code":"overloaded"}\n\n',
      ]),
    );

    afterAll(midStream.dispose);

    const broken = await midStream.call(
      "/v1/chat/completions",
      postJson({ model: "alias-model", messages: [], stream: true }),
    );

    expect(broken.status).toBe(200);
    expect(await broken.text()).toBe(
      `data: ${chunk("partial")}\n\ndata: {"message":"boom","code":"overloaded"}\n\n`,
    );
    expect(midStream.records[0]).toMatchObject({ failed: true, fail: { statusCode: 502 } });
  });
});
