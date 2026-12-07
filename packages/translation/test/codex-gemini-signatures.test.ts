// Reasoning signature preservation & cross-family leak prevention across Codex <-> Gemini streams (Go:
// internal/translator/codex/gemini/codex_gemini_{request,response}_test.go; upstream 88ac14f3, a4660260, 674dbe8f, a68c7d8e).
import { asString, get, isJsonArray, type Json, tryParseJson } from "@commissary/json";
import { describe, expect, it } from "vite-plus/test";
import { makeTranslationState, type ResponseContext } from "../src/translator/registry.ts";
import {
  fernetReasoningSignature,
  metaSignature,
  routerSuffixed,
} from "./support/reasoning-signatures.ts";
import { convertGeminiRequestToCodex } from "../src/translator/codex/gemini/request.ts";
import {
  convertCodexResponseToGemini,
  convertCodexResponseToGeminiNonStream,
} from "../src/translator/codex/gemini/response.ts";

const META = metaSignature(1024);

const GPT = fernetReasoningSignature();

const carrier = (raw: string): string => btoa(`cpa-codex-gemini-carrier-v1:${raw}`);

const context = (model: string): ResponseContext => ({
  model,
  originalRequest: undefined,
  translatedRequest: undefined,
  state: makeTranslationState(),
});

const partsOf = (chunk: string): Json[] => {
  const parts = get(tryParseJson(chunk), "candidates.0.content.parts");

  return isJsonArray(parts) ? parts : [];
};

const stream = (ctx: ResponseContext, events: ReadonlyArray<Json>): string[] =>
  events.flatMap((event) => [
    ...convertCodexResponseToGemini(ctx, `data: ${JSON.stringify(event)}`),
  ]);

const reasoningDone = (signature: string, summary: ReadonlyArray<string> = [], id = ""): Json => ({
  type: "response.output_item.done",
  item: {
    ...(id === "" ? {} : { id }),
    type: "reasoning",
    encrypted_content: signature,
    summary: summary.map((text) => ({ type: "summary_text", text })),
  },
});

const modelTurn = (thoughtSignature: string): Json => ({
  contents: [
    {
      role: "model",
      parts: [
        { thought: true, text: "internal reasoning", thoughtSignature },
        { text: "visible answer" },
      ],
    },
    { role: "user", parts: [{ text: "continue" }] },
  ],
});

const reasoningItems = (out: Json): Json[] => {
  const input = get(out, "input");

  return isJsonArray(input) ? input.filter((item) => get(item, "type") === "reasoning") : [];
};

describe("Gemini -> Codex signature isolation & replay", () => {
  const ROUTED_META = routerSuffixed(META);

  it.each([
    ["gpt cache prefixed", "gpt-5.1-codex", `gpt#${GPT}`, GPT],
    ["carrier wrapped meta to muse", "muse-spark-1.3", carrier(META), META],
    ["carrier wrapped meta blocked for gpt", "gpt-5.1-codex", carrier(META), undefined],
    ["carrier wrapped routed meta to muse", "meta/muse-wonder", carrier(ROUTED_META), ROUTED_META],
    [
      "carrier wrapped routed meta blocked for gpt",
      "gpt-5.1-codex",
      carrier(ROUTED_META),
      undefined,
    ],
    ["unclaimed opaque signature dropped", "codex-test", "opaque-provider-state", undefined],
  ])("%s", (_name, model, echoed, expected) => {
    const items = reasoningItems(convertGeminiRequestToCodex(model, modelTurn(echoed), false));

    expect(items.length === 0 ? undefined : asString(get(items[0], "encrypted_content"))).toBe(
      expected,
    );
  });

  it("round-trips a summary and signature through an unmapped deployment alias without duplicating", () => {
    const geminiOut = tryParseJson(
      convertCodexResponseToGeminiNonStream(
        context("muse-spark-1.3"),
        JSON.stringify({
          type: "response.completed",
          response: {
            id: "resp_1",
            model: "muse-spark-1.3",
            created_at: 1,
            usage: { input_tokens: 1, output_tokens: 2 },
            output: [
              {
                type: "reasoning",
                encrypted_content: META,
                summary: [
                  { type: "summary_text", text: "step A" },
                  { type: "summary_text", text: "step B" },
                ],
              },
              { type: "message", content: [{ type: "output_text", text: "final answer" }] },
            ],
          },
        }),
      ),
    );

    const replay = convertGeminiRequestToCodex(
      "deployment-alias",
      {
        model: "muse-spark-1.3",
        contents: [
          { role: "user", parts: [{ text: "hi" }] },
          { role: "model", parts: get(geminiOut, "candidates.0.content.parts") ?? [] },
          { role: "user", parts: [{ text: "next" }] },
        ],
      },
      false,
    );

    expect(reasoningItems(replay)).toEqual([
      {
        type: "reasoning",
        encrypted_content: META,
        summary: [
          { type: "summary_text", text: "step A" },
          { type: "summary_text", text: "step B" },
        ],
      },
    ]);
  });
});

describe("Codex -> Gemini streaming signature buffering", () => {
  it("holds a signature across empty text deltas and attaches it to the first visible part", () => {
    const ctx = context("muse-spark-1.3");

    expect(stream(ctx, [reasoningDone(META)])).toEqual([]);
    const empty = stream(ctx, [{ type: "response.output_text.delta", delta: "" }]);
    const text = stream(ctx, [{ type: "response.output_text.delta", delta: "visible" }]);

    expect(partsOf(empty[0] ?? "")[0]).toEqual({ text: "" });
    expect(partsOf(text[0] ?? "")[0]).toEqual({ text: "visible", thoughtSignature: carrier(META) });
  });

  it("deduplicates repeated reasoning done events and attaches pending signature to the first queued tool call", () => {
    const ctx = context("muse-spark-1.3");
    const doneEvent = reasoningDone(META, ["thought"], "rs_1");

    expect(stream(ctx, [doneEvent])).toHaveLength(1);
    expect(stream(ctx, [doneEvent])).toEqual([]);

    const outputs = stream(ctx, [
      {
        type: "response.output_item.done",
        item: { type: "function_call", call_id: "call_a", name: "alpha", arguments: "{}" },
      },
      {
        type: "response.output_item.done",
        item: { type: "function_call", call_id: "call_b", name: "beta", arguments: "{}" },
      },
      { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } },
    ]);

    const calls = outputs
      .flatMap(partsOf)
      .filter((part) => get(part, "functionCall") !== undefined);

    expect(calls.map((part) => get(part, "functionCall.name"))).toEqual(["alpha", "beta"]);
    expect(get(calls[0], "thoughtSignature")).toBe(carrier(META));
    expect(get(calls[1], "thoughtSignature")).toBeUndefined();
  });

  it("keeps consecutive reasoning items apart across stream -> replay and flushes an unmatched signature on completion", () => {
    const ctx = context("muse-spark-1.3");
    const second = routerSuffixed(META, 62);

    const parts = stream(ctx, [
      { type: "response.reasoning_summary_text.delta", item_id: "rs_1", delta: "first" },
      reasoningDone(META, ["first"], "rs_1"),
      { type: "response.reasoning_summary_text.delta", item_id: "rs_2", delta: "second" },
      reasoningDone(second, ["second"], "rs_2"),
      { type: "response.output_text.delta", delta: "answer" },
    ]).flatMap(partsOf);

    const replay = convertGeminiRequestToCodex(
      "muse-spark-1.3",
      {
        contents: [
          { role: "user", parts: [{ text: "q" }] },
          { role: "model", parts },
          { role: "user", parts: [{ text: "next" }] },
        ],
      },
      false,
    );

    expect(get(replay, "input.1.summary.0.text")).toBe("first");
    expect(get(replay, "input.2.summary.0.text")).toBe("second");

    const unmatched = stream(context("muse-spark-1.3"), [
      reasoningDone(META),
      { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } },
    ]);

    expect(partsOf(unmatched.at(-1) ?? "")).toEqual([
      { thought: true, text: "", thoughtSignature: carrier(META) },
    ]);
  });
});
