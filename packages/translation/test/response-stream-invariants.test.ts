// High-value streaming response translation invariants not covered by the Go golden fixtures.
import { asInt, asString, get, type Json, type JsonObject } from "@commissary/json";
import { describe, expect, it } from "vite-plus/test";
import { builtinTranslators } from "../src/translator/builtin.ts";
import { makeTranslationState, type ResponseContext } from "../src/translator/registry.ts";
import { sseDataEvents } from "./support/json.ts";

const sseLine = (payload: Json): string => `data: ${JSON.stringify(payload)}`;

const collectEvents = (
  from: "openai-response" | "claude",
  to: "openai" | "antigravity",
  ctx: ResponseContext,
  lines: readonly string[],
): Json[] =>
  lines.flatMap((line) =>
    builtinTranslators.translateStream(from, to, ctx, line).flatMap(sseDataEvents),
  );

const responsesContext = (): ResponseContext => ({
  model: "gpt-4o",
  originalRequest: { model: "gpt-4o", input: "hi", stream: true },
  translatedRequest: { model: "gpt-4o", messages: [{ role: "user", content: "hi" }] },
  state: makeTranslationState(),
});

const antigravityContext = (): ResponseContext => ({
  model: "gemini-2.5-pro",
  originalRequest: { model: "gemini-2.5-pro", messages: [{ role: "user", content: "hi" }] },
  translatedRequest: { model: "gemini-2.5-pro" },
  state: makeTranslationState(),
});

const antigravityChunk = (parts: readonly Json[], finishReason?: string): string => {
  const candidate: JsonObject = { content: { role: "model", parts: [...parts] } };

  if (finishReason !== undefined) candidate.finishReason = finishReason;

  return JSON.stringify({
    response: {
      responseId: "resp_ag_1",
      modelVersion: "gemini-2.5-pro",
      candidates: [candidate],
    },
  });
};

const blockSequence = (events: readonly Json[]) =>
  events.flatMap((event) =>
    get(event, "type") === "content_block_start"
      ? [{ index: asInt(get(event, "index")), type: asString(get(event, "content_block.type")) }]
      : [],
  );

const signatureDeltas = (events: readonly Json[]) =>
  events.flatMap((event) =>
    get(event, "type") === "content_block_delta" && get(event, "delta.type") === "signature_delta"
      ? [{ index: asInt(get(event, "index")), signature: asString(get(event, "delta.signature")) }]
      : [],
  );

describe("OpenAI Chat -> Responses streaming usage on first chunk", () => {
  it("preserves usage metrics parsed from a single-chunk response", () => {
    const events = collectEvents("openai-response", "openai", responsesContext(), [
      sseLine({
        id: "chatcmpl_1",
        object: "chat.completion.chunk",
        created: 1700000000,
        choices: [
          { index: 0, delta: { role: "assistant", content: "hello" }, finish_reason: "stop" },
        ],
        usage: {
          prompt_tokens: 120,
          prompt_tokens_details: { cached_tokens: 40 },
          completion_tokens: 35,
          completion_tokens_details: { reasoning_tokens: 12 },
          total_tokens: 155,
        },
      }),
      "data: [DONE]",
    ]);

    const completed = events.find((event) => get(event, "type") === "response.completed");
    expect(completed).toBeDefined();
    expect(get(completed, "response.usage")).toEqual({
      input_tokens: 120,
      input_tokens_details: { cached_tokens: 40 },
      output_tokens: 35,
      output_tokens_details: { reasoning_tokens: 12 },
      total_tokens: 155,
    });
  });

  it("retains first-chunk prompt usage when later chunks omit usage", () => {
    const events = collectEvents("openai-response", "openai", responsesContext(), [
      sseLine({
        id: "chatcmpl_2",
        object: "chat.completion.chunk",
        created: 1700000001,
        choices: [
          { index: 0, delta: { role: "assistant", content: "part 1 " }, finish_reason: null },
        ],
        usage: {
          prompt_tokens: 80,
          prompt_tokens_details: { cached_tokens: 20 },
        },
      }),
      sseLine({
        id: "chatcmpl_2",
        object: "chat.completion.chunk",
        created: 1700000001,
        choices: [{ index: 0, delta: { content: "part 2" }, finish_reason: "stop" }],
      }),
      "data: [DONE]",
    ]);

    const completed = events.find((event) => get(event, "type") === "response.completed");
    expect(completed).toBeDefined();
    expect(get(completed, "response.usage")).toEqual({
      input_tokens: 80,
      input_tokens_details: { cached_tokens: 20 },
      output_tokens: 0,
      total_tokens: 80,
    });
  });
});

describe("Antigravity -> Claude continuation tool_use deferred signature", () => {
  it("flushes a continuation tool_use signature before closing into a text block", () => {
    const events = collectEvents("claude", "antigravity", antigravityContext(), [
      antigravityChunk(
        [
          { functionCall: { id: "call_1", name: "read_file", args: { path: "a.ts" } } },
          { functionCall: { args: { line: 1 } }, thoughtSignature: "sig-before-text" },
          { text: "Finished reading." },
        ],
        "STOP",
      ),
      "[DONE]",
    ]);

    expect(blockSequence(events)).toEqual([
      { index: 0, type: "tool_use" },
      { index: 1, type: "thinking" },
      { index: 2, type: "text" },
    ]);
    expect(signatureDeltas(events)).toEqual([
      {
        index: 1,
        signature: `cpa-gemini-carrier-v1:previous:function:${btoa("sig-before-text").replace(/=+$/, "")}`,
      },
    ]);
  });

  it("flushes a continuation tool_use signature before closing into a thinking block", () => {
    const events = collectEvents("claude", "antigravity", antigravityContext(), [
      antigravityChunk(
        [
          { functionCall: { id: "call_2", name: "read_file", args: { path: "b.ts" } } },
          { functionCall: { args: { line: 2 } }, thoughtSignature: "sig-before-thinking" },
          { thought: true, text: "Inspecting next step" },
        ],
        "STOP",
      ),
      "[DONE]",
    ]);

    expect(blockSequence(events)).toEqual([
      { index: 0, type: "tool_use" },
      { index: 1, type: "thinking" },
      { index: 2, type: "thinking" },
    ]);
    expect(signatureDeltas(events)).toEqual([
      {
        index: 1,
        signature: `cpa-gemini-carrier-v1:previous:function:${btoa("sig-before-thinking").replace(/=+$/, "")}`,
      },
    ]);
  });
});
