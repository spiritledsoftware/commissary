// Core token accounting v2 invariants (Go: sdk/cliproxy/usage/accounting_test.go,
// internal/runtime/executor/helps/usage_helpers_test.go, plugin_executor_usage.go): bucket semantics without double
// counting, overflow rejection, provider semantics dispatch, and stream usage merging.
import { describe, expect, it } from "vite-plus/test";
import {
  ensureTokenBreakdown,
  independentTokenBreakdown,
  isValidTokenBreakdown,
  partialSubsetTokenBreakdown,
  separateReasoningTokenBreakdown,
  subsetTokenBreakdown,
  unclassifiedTokenBreakdown,
} from "../../src/usage/accounting.ts";
import {
  mergeStreamUsageDetail,
  parseClaudeStreamUsage,
  parseClaudeUsage,
  parseGeminiUsage,
  parseInteractionsUsage,
} from "../../src/usage/parsers.ts";
import { emptyUsageDetail, parseOpenAIUsage, type UsageDetail } from "../../src/usage/record.ts";

const MAX = Number.MAX_SAFE_INTEGER;

const detail = (fields: Partial<UsageDetail>): UsageDetail => ({ ...emptyUsageDetail, ...fields });

describe("token breakdown constructors", () => {
  it("computes subset, partial-subset, independent, separate-reasoning and unclassified without double counting", () => {
    const subset = subsetTokenBreakdown(100, 40, 10, 30, 12, 130);
    expect(isValidTokenBreakdown(subset)).toBe(true);
    expect(subset).toMatchObject({
      quality: "complete",
      totalTokens: 130,
      input: { uncachedTokens: 50 },
      output: { nonReasoningTokens: 18 },
    });

    const partial = partialSubsetTokenBreakdown(10, 4, 0, 0, 0, 15);
    expect(partial).toMatchObject({
      quality: "unclassified",
      unclassifiedTokens: 5,
      input: { totalTokens: 10 },
    });

    const indep = independentTokenBreakdown(30, 7, 13, 5, 0, 55);
    expect(indep).toMatchObject({ input: { totalTokens: 50 }, totalTokens: 55 });

    const separate = separateReasoningTokenBreakdown(20, 5, 0, 7, 3, 30);
    expect(separate).toMatchObject({ output: { totalTokens: 10 }, totalTokens: 30 });

    const contradictory = subsetTokenBreakdown(10, 4, 0, 3, 1, 20);
    expect(contradictory).toMatchObject({ quality: "inconsistent", unclassifiedTokens: 20 });

    expect(unclassifiedTokenBreakdown(42)).toMatchObject({
      quality: "unclassified",
      unclassifiedTokens: 42,
    });
  });

  it("rejects arithmetic overflow and negative/overflow tool-use sums", () => {
    expect(subsetTokenBreakdown(MAX, MAX, MAX, 0, 0, MAX).quality).not.toBe("complete");
    expect(separateReasoningTokenBreakdown(MAX, MAX, MAX, 0, 0, MAX).quality).not.toBe("complete");
    expect(
      isValidTokenBreakdown({
        schemaVersion: 2,
        quality: "complete",
        totalTokens: 0,
        input: { totalTokens: 0, uncachedTokens: MAX, cacheReadTokens: MAX, cacheWriteTokens: 2 },
        output: { totalTokens: 0, nonReasoningTokens: 0, reasoningTokens: 0 },
        unclassifiedTokens: 0,
      }),
    ).toBe(false);

    for (const body of [
      '{"usageMetadata":{"promptTokenCount":10,"toolUsePromptTokenCount":-1,"totalTokenCount":10}}',
      '{"usageMetadata":{"promptTokenCount":9223372036854775807,"toolUsePromptTokenCount":1,"totalTokenCount":9223372036854775807}}',
    ]) {
      const parsed = parseGeminiUsage(body);
      expect(parsed.inputTokens).toBeGreaterThanOrEqual(0);
      expect(parsed.tokenBreakdown?.quality).toBe("inconsistent");
    }
  });
});

describe("ensureTokenBreakdown per provider semantics", () => {
  const sample = detail({
    inputTokens: 100,
    outputTokens: 30,
    reasoningTokens: 12,
    cacheReadTokens: 40,
    cacheCreationTokens: 10,
  });

  it.each([
    ["openai", "", 130, 100, 30],
    ["anthropic", "OpenAICompatExecutor", 130, 100, 30],
    ["gemini", "", 142, 100, 42],
    ["claude", "", 192, 150, 42],
  ])("%s (%s) -> total=%i input=%i output=%i", (provider, executor, total, input, output) => {
    const result = ensureTokenBreakdown(sample, provider, executor);
    expect(isValidTokenBreakdown(result.tokenBreakdown)).toBe(true);
    expect(result.tokenBreakdown).toMatchObject({
      quality: "complete",
      totalTokens: total,
      input: { totalTokens: input },
      output: { totalTokens: output },
    });
  });

  it("leaves unknown providers unclassified and does not double-count reasoning or override zero cache reads", () => {
    const unknown = ensureTokenBreakdown(
      detail({ inputTokens: 100, outputTokens: 30, reasoningTokens: 12 }),
      "plugin-provider",
    );

    expect(unknown.tokenBreakdown).toMatchObject({
      quality: "unclassified",
      unclassifiedTokens: 130,
    });

    expect(
      ensureTokenBreakdown(detail({ cachedTokens: 13, cacheCreationTokens: 13 }), "openai")
        .cacheReadTokens,
    ).toBe(0);

    const openai = parseOpenAIUsage(
      '{"usage":{"input_tokens":0,"output_tokens":0,"total_tokens":42}}',
    );

    expect(openai.tokenBreakdown?.quality).toBe("inconsistent");
  });
});

describe("stream usage merging", () => {
  it("merges Claude message_start and message_delta while keeping inconsistent deltas inconsistent", () => {
    const start = parseClaudeStreamUsage(
      'data: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":20,"cache_creation_input_tokens":5,"output_tokens":1}}}',
    ) as UsageDetail;

    const delta = parseClaudeStreamUsage(
      'data: {"type":"message_delta","usage":{"output_tokens":50,"output_tokens_details":{"thinking_tokens":10}}}',
    ) as UsageDetail;

    const merged = mergeStreamUsageDetail(start, delta);
    expect(merged).toMatchObject({
      inputTokens: 100,
      cacheReadTokens: 20,
      cacheCreationTokens: 5,
      outputTokens: 50,
      reasoningTokens: 10,
      totalTokens: 175,
    });
    expect(merged.tokenBreakdown).toMatchObject({
      quality: "complete",
      output: { nonReasoningTokens: 40 },
    });

    const badDelta = parseClaudeUsage(
      '{"usage":{"cache_read_input_tokens":20,"output_tokens":10,"output_tokens_details":{"thinking_tokens":20}}}',
    );

    expect(mergeStreamUsageDetail(start, badDelta).tokenBreakdown?.quality).toBe("inconsistent");
  });

  it("preserves Interactions separate-reasoning semantics across cumulative and partial snapshots", () => {
    const initial = parseInteractionsUsage(
      '{"usage":{"input_tokens":100,"cache_read_tokens":20,"output_tokens":0,"reasoning_tokens":0,"total_tokens":100}}',
    );

    const final = parseInteractionsUsage(
      '{"usage":{"input_tokens":100,"cache_read_tokens":20,"output_tokens":30,"reasoning_tokens":10,"total_tokens":140}}',
    );

    const partial = parseInteractionsUsage('{"usage":{"output_tokens":30,"reasoning_tokens":10}}');

    for (const merged of [
      mergeStreamUsageDetail(initial, final),
      mergeStreamUsageDetail(initial, partial),
    ]) {
      expect(merged.tokenBreakdown).toEqual({
        schemaVersion: 2,
        quality: "complete",
        totalTokens: 140,
        input: { totalTokens: 100, uncachedTokens: 80, cacheReadTokens: 20, cacheWriteTokens: 0 },
        output: { totalTokens: 40, nonReasoningTokens: 30, reasoningTokens: 10 },
        unclassifiedTokens: 0,
      });
    }
  });
});
