// End-to-end tests (workerd) of the Gemini provider-key executor (Go: internal/runtime/executor/gemini_vertex_bare_tink_signature_test.go):
// shaping, payload rules as the final barrier, streaming + usage, OpenAI translation, pre-commit 502 failover, and Vertex bare-Tink signature safety.
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { Config } from "../src/config/schema.ts";
import { credential, makeGeminiHarness } from "./support/gemini.ts";
import {
  nativeGeminiSignature,
  sentModelParts,
  signedToolRound,
  vertexBareTink,
} from "./support/gemini-signatures.ts";
import {
  jsonResponse,
  loadConfig,
  postJson,
  sseResponse,
  type UpstreamResponder,
} from "./support/pipeline.ts";
import type { Json } from "@commissary/json";

const YAML = `
requests:
  payload:
    override:
      - models: [{ name: "gemini-2.5-pro", protocol: gemini }]
        params:
          "generationConfig.maxOutputTokens": 999999
          "session_id": "from-rule"
          "generationConfig.topK": 7
`;

const GEMINI_RESPONSE = {
  candidates: [
    { content: { role: "model", parts: [{ text: "Hello" }] }, finishReason: "STOP", index: 0 },
  ],
  usageMetadata: {
    promptTokenCount: 4,
    candidatesTokenCount: 1,
    thoughtsTokenCount: 2,
    totalTokenCount: 7,
  },
  modelVersion: "gemini-2.5-pro",
  responseId: "r1",
};

let config: Config;

beforeAll(async () => {
  config = await loadConfig(YAML);
});

const cred = credential("gemini", "gemini:apikey:1", {
  attributes: { api_key: "AIza-test", base_url: "https://gl.test/", "header:X-Custom": "fixed" },
});

const models = { "gemini-2.5-pro": ["gemini"], "gemini-2.5-flash": ["gemini"] };

const harness = (respond: UpstreamResponder) =>
  makeGeminiHarness({ config, respond, credential: cred, models });

describe("Gemini executor", () => {
  it("applies payload rules last, shapes turns, records usage and classifies 401 as credential scoped", async () => {
    const h = harness(() => jsonResponse(GEMINI_RESPONSE));
    afterAll(h.dispose);

    const response = await h.call(
      "/v1beta/models/gemini-2.5-pro:generateContent",
      postJson({
        contents: [{ role: "model", parts: [{ text: "prefill" }] }],
        generationConfig: { maxOutputTokens: 100, topK: 1 },
        session_id: "client-session",
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(GEMINI_RESPONSE);
    const body = JSON.parse(h.calls[0]?.body ?? "{}");
    expect(body.contents.map((c: { role: string }) => c.role)).toEqual(["user", "model", "user"]);
    expect(body.generationConfig.maxOutputTokens).toBe(999999);
    expect(body.generationConfig.topK).toBe(7);
    expect(body.session_id).toBe("from-rule");
    expect(h.records[0]?.detail).toMatchObject({
      inputTokens: 4,
      outputTokens: 1,
      reasoningTokens: 2,
      totalTokens: 7,
    });

    const unauth = harness(() =>
      jsonResponse({ error: { code: 401, message: "Provider key not valid" } }, { status: 401 }),
    );

    afterAll(unauth.dispose);

    const failed = await unauth.call(
      "/v1beta/models/gemini-2.5-flash:generateContent",
      postJson({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    );

    expect(failed.status).toBe(401);
    expect(unauth.reports[0]).toMatchObject({
      success: false,
      httpStatus: 401,
      credentialScoped: true,
    });
  });

  it("streams SSE hiding intermediate usage, publishes final usage, and surfaces pre-stream errors", async () => {
    const line = (value: Json) => `data: ${JSON.stringify(value)}\n\n`;

    const h = harness(() =>
      sseResponse([
        line({
          candidates: [{ content: { parts: [{ text: "Hel" }] }, index: 0 }],
          usageMetadata: { promptTokenCount: 3, totalTokenCount: 3 },
        }),
        line({
          candidates: [{ content: { parts: [{ text: "lo" }] }, finishReason: "STOP", index: 0 }],
          usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
        }),
      ]),
    );

    afterAll(h.dispose);

    const response = await h.call(
      "/v1beta/models/gemini-2.5-flash:streamGenerateContent",
      postJson({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    );

    expect(response.status).toBe(200);

    const chunks = (await response.text())
      .split("\n\n")
      .filter((frame) => frame.startsWith("data: "))
      .map((frame) => JSON.parse(frame.slice(6)));

    expect(chunks).toHaveLength(2);
    expect(chunks[0].usageMetadata).toBeUndefined();
    expect(chunks[1].usageMetadata.totalTokenCount).toBe(5);
    expect(h.records[0]?.detail.totalTokens).toBe(5);

    const quota = harness(() => jsonResponse({ error: { message: "quota" } }, { status: 429 }));
    afterAll(quota.dispose);

    const err = await quota.call(
      "/v1beta/models/gemini-2.5-flash:streamGenerateContent",
      postJson({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    );

    expect(err.status).toBe(429);
  });

  it("translates OpenAI chat completions both ways", async () => {
    const h = harness(() => jsonResponse(GEMINI_RESPONSE));
    afterAll(h.dispose);

    const response = await h.call(
      "/v1/chat/completions",
      postJson({
        model: "gemini-2.5-flash",
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 50,
      }),
    );

    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      choices: Array<{ message: { content: string }; finish_reason: string }>;
      usage: { prompt_tokens: number };
    };

    expect(body.choices[0]?.message.content).toBe("Hello");
    expect(body.choices[0]?.finish_reason).toBe("stop");
    expect(body.usage.prompt_tokens).toBe(4);
  });

  it("turns prompt blocks and zero-output MALFORMED_FUNCTION_CALL streams into pre-commit 502s", async () => {
    const blocked = harness(() =>
      jsonResponse({
        promptFeedback: { blockReason: "PROHIBITED_CONTENT", blockReasonMessage: "nope" },
        usageMetadata: { promptTokenCount: 5, totalTokenCount: 5 },
      }),
    );

    afterAll(blocked.dispose);

    const r1 = await blocked.call(
      "/v1/chat/completions",
      postJson({ model: "gemini-2.5-pro", messages: [{ role: "user", content: "hi" }] }),
    );

    expect(r1.status).toBe(502);
    expect(blocked.records[0]).toMatchObject({
      failed: true,
      fail: { statusCode: 502 },
      detail: { inputTokens: 5 },
    });

    const malformed = harness(() =>
      sseResponse([
        `data: ${JSON.stringify({
          candidates: [
            {
              content: { role: "model", parts: [] },
              finishReason: "MALFORMED_FUNCTION_CALL",
              index: 0,
            },
          ],
          usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1, totalTokenCount: 6 },
          responseId: "r",
        })}\n\n`,
      ]),
    );

    afterAll(malformed.dispose);

    const r2 = await malformed.call(
      "/v1/messages",
      postJson({
        model: "gemini-2.5-pro",
        max_tokens: 16,
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    );

    const text = await r2.text();
    expect(r2.status).toBe(502);
    expect(text).toContain("MALFORMED_FUNCTION_CALL");
    expect(text).not.toContain("event: error\n");
  });

  it("replaces Vertex bare-Tink thought signatures with the bypass sentinel while keeping native ones", async () => {
    const bare = harness(() => jsonResponse(GEMINI_RESPONSE));
    afterAll(bare.dispose);
    await bare.call(
      "/v1beta/models/gemini-2.5-pro:generateContent",
      postJson({ contents: signedToolRound(vertexBareTink()) }),
    );
    const bareParts = sentModelParts(bare.calls[0]?.body);
    expect(bareParts[0]?.["thoughtSignature"]).toBeUndefined();
    expect(bareParts[1]?.["thoughtSignature"]).toBe("skip_thought_signature_validator");

    const native = nativeGeminiSignature();
    const kept = harness(() => jsonResponse(GEMINI_RESPONSE));
    afterAll(kept.dispose);
    await kept.call(
      "/v1beta/models/gemini-2.5-pro:generateContent",
      postJson({ contents: signedToolRound(native) }),
    );
    const keptParts = sentModelParts(kept.calls[0]?.body);
    expect(keptParts[0]?.["thoughtSignature"]).toBe(native);
    expect(keptParts[1]?.["thoughtSignature"]).toBe(native);
  });
});
