// Core pricing math invariants (src/usage/pricing.ts, ADR 0024): Claude/OpenAI/Gemini bucket pricing,
// long-context tier switching, cache-rate fallback, override scoping, and unpriced vs zero-priced models.
import { describe, expect, it } from "vite-plus/test";
import { trimModelsDev } from "../../src/registry/models-dev.ts";
import { ensureTokenBreakdown } from "../../src/usage/accounting.ts";
import { parseClaudeUsage, parseGeminiUsage } from "../../src/usage/parsers.ts";
import { costOf, findPrice, type PriceOverride, priceOfCost } from "../../src/usage/pricing.ts";
import { parseOpenAIUsage, type UsageDetail } from "../../src/usage/record.ts";
import { documentText, mdModel } from "../support/models-dev.ts";

const catalog = (() => {
  const result = trimModelsDev(
    documentText({
      anthropic: {
        "claude-sonnet-4-5": mdModel("claude-sonnet-4-5", {
          cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
        }),
      },
      openai: {
        "gpt-5": mdModel("gpt-5", { cost: { input: 1.25, output: 10, cache_read: 0.125 } }),
      },
      google: {
        "gemini-2.5-pro": mdModel("gemini-2.5-pro", {
          cost: {
            input: 1.25,
            output: 10,
            cache_read: 0.125,
            tiers: [
              {
                input: 2.5,
                output: 15,
                cache_read: 0.25,
                tier: { type: "context", size: 200_000 },
              },
            ],
          },
        }),
        "gemini-unpriced": { id: "gemini-unpriced" },
      },
    }),
  );

  if (!result.ok) throw new Error(result.error);

  return result.value;
})();

const breakdownOf = (detail: UsageDetail, provider: string) => {
  const ensured = ensureTokenBreakdown(detail, provider, provider);

  if (ensured.tokenBreakdown === undefined) throw new Error("no breakdown");

  return ensured.tokenBreakdown;
};

const sources = (overrides: ReadonlyArray<PriceOverride> = []) => ({
  docs: [catalog],
  overrides,
});

describe("token cost calculation", () => {
  it("prices Claude independent cache buckets and resolves dated model ids", () => {
    const detail = parseClaudeUsage(
      JSON.stringify({
        usage: {
          input_tokens: 1000,
          cache_read_input_tokens: 2000,
          cache_creation_input_tokens: 500,
          output_tokens: 800,
        },
      }),
    );

    const price = findPrice(sources(), "claude", "claude-sonnet-4-5-20250929");

    // 1000 * 3 + 2000 * 0.3 + 500 * 3.75 + 800 * 15 micro-dollars.
    expect(costOf(price, breakdownOf(detail, "claude"))).toEqual({
      micros: 3000 + 600 + 1875 + 12000,
      unpriced: false,
    });
  });

  it("prices OpenAI subset cache/reasoning and Gemini separate thoughts without double counting", () => {
    const openai = parseOpenAIUsage(
      JSON.stringify({
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 300,
          total_tokens: 1300,
          prompt_tokens_details: { cached_tokens: 400 },
          completion_tokens_details: { reasoning_tokens: 100 },
        },
      }),
    );

    // 600 * 1.25 + 400 * 0.125 + (200 + 100) * 10
    expect(costOf(findPrice(sources(), "codex", "gpt-5"), breakdownOf(openai, "codex"))).toEqual({
      micros: 750 + 50 + 3000,
      unpriced: false,
    });

    const gemini = parseGeminiUsage(
      JSON.stringify({
        usageMetadata: {
          promptTokenCount: 1000,
          cachedContentTokenCount: 200,
          candidatesTokenCount: 100,
          thoughtsTokenCount: 50,
        },
      }),
    );

    // 800 * 1.25 + 200 * 0.125 + (100 + 50) * 10
    expect(
      costOf(findPrice(sources(), "gemini", "gemini-2.5-pro"), breakdownOf(gemini, "gemini")),
    ).toEqual({ micros: 1000 + 25 + 1500, unpriced: false });
  });

  it("switches to the long-context tier when input exceeds the threshold", () => {
    const detail = parseGeminiUsage(
      JSON.stringify({
        usageMetadata: {
          promptTokenCount: 300_000,
          cachedContentTokenCount: 100_000,
          candidatesTokenCount: 1000,
        },
      }),
    );

    // 200000 * 2.5 + 100000 * 0.25 + 1000 * 15
    expect(
      costOf(findPrice(sources(), "gemini", "gemini-2.5-pro"), breakdownOf(detail, "gemini")),
    ).toEqual({ micros: 500_000 + 25_000 + 15_000, unpriced: false });
  });

  it("falls back to input rate when cache rate is absent, rounds once, and costs total-only at 0", () => {
    const price = priceOfCost({ input: 0.3, output: 1 });

    const detail = parseOpenAIUsage(
      JSON.stringify({
        usage: {
          prompt_tokens: 11,
          completion_tokens: 1,
          total_tokens: 12,
          prompt_tokens_details: { cached_tokens: 5 },
        },
      }),
    );

    // 11 * 0.3 + 1 * 1 = 4.3 -> 4
    expect(costOf(price, breakdownOf(detail, "codex")).micros).toBe(4);

    const totalOnly = parseOpenAIUsage(JSON.stringify({ usage: { total_tokens: 500 } }));
    expect(costOf(price, breakdownOf(totalOnly, "codex"))).toEqual({ micros: 0, unpriced: false });
  });
});

describe("price overrides and unpriced models", () => {
  const breakdown = breakdownOf(
    parseClaudeUsage(JSON.stringify({ usage: { input_tokens: 1000, output_tokens: 1000 } })),
    "claude",
  );

  it("scopes overrides to their provider and distinguishes zero price from unpriced", () => {
    const override: PriceOverride = {
      id: "price-1",
      provider: "Claude",
      model: "Claude-Sonnet-4-5",
      input: 1,
      output: 2,
    };

    expect(
      costOf(findPrice(sources([override]), "claude", "claude-sonnet-4-5"), breakdown),
    ).toEqual({ micros: 3000, unpriced: false });
    expect(findPrice(sources([override]), "opencode-zen", "claude-sonnet-4-5")).toBeUndefined();

    expect(costOf(findPrice(sources(), "gemini", "gemini-unpriced"), breakdown)).toEqual({
      micros: 0,
      unpriced: true,
    });
    expect(costOf(priceOfCost({ input: 0, output: 0 }), breakdown)).toEqual({
      micros: 0,
      unpriced: false,
    });
  });
});
