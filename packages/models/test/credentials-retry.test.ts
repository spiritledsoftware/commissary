// Pool retry planning, alias-pool per-model cooldowns, and weighted credit lifecycle (Go:
// sdk/cliproxy/auth/conductor_{subsecond_cooldown,pool_cooldown,issue7017}_test.go, openai_compat_pool_test.go,
// issue_7431_regression_test.go).
import { describe, expect, it } from "vite-plus/test";
import type { PickResult } from "../src/credentials/selection/types.ts";
import type { CredentialPool } from "../src/credentials/pool.ts";
import { makePool } from "./support/pool.ts";

const group = (name: string, extra = "", model = "{ name: m }") => `
    - name: ${name}
      base-url: https://${name}.example/v1
      ${extra}
      models: [${model}]
      keys: [{ api-key: key-${name} }]`;

const config = (groups: string, extra = "") => `
${extra}
api-keys:
  openai-compatibility:${groups}
`;

const providers = (names: string[]) => names.map((name) => `openai-compatible-${name}`);

const ok = (result: PickResult) => {
  if (!result.ok) throw new Error(`pick failed: ${result.failure.code}`);

  return result;
};

describe("planRetry", () => {
  const retryQuery = (extra: Record<string, unknown> = {}) => ({
    providers: providers(["a"]),
    model: "m",
    round: 0,
    requestRetry: 2,
    status: 500,
    attempted: [] as string[],
    maxWaitMs: 0,
    ...extra,
  });

  it("enforces the 10 s floor on attempted quota 429s, skips it on transient capacity 429s, and caps by maxWaitMs", async () => {
    const { pool, clock } = await makePool(config(group("a")));
    const picked = ok(pool.pick({ providers: providers(["a"]), model: "m" }));
    pool.report(picked.lease, {
      success: false,
      httpStatus: 429,
      error: { message: "slow down", retryable: true, httpStatus: 429 },
      retryAfterMs: 12_000,
    });

    const query = retryQuery({ status: 429, attempted: [picked.credential.id], maxWaitMs: 60_000 });
    expect(pool.planRetry(query)).toEqual({ retry: true, waitMs: 12_000 });
    expect(pool.planRetry({ ...query, maxWaitMs: 5_000 })).toEqual({
      retry: false,
      retryAfterMs: 12_000,
      poolCooldownMs: 12_000,
    });
    // Remaining < 10 s: floor applies to attempted quota 429.
    clock.advance(11_000);
    expect(pool.planRetry(query)).toEqual({ retry: true, waitMs: 10_000 });

    // Transient capacity 429 with explicit 0 hint retries immediately without the 10 s floor.
    const { pool: transientPool } = await makePool(config(group("a")));
    const tPicked = ok(transientPool.pick({ providers: providers(["a"]), model: "m" }));
    transientPool.report(tPicked.lease, {
      success: false,
      httpStatus: 429,
      error: { code: "transient_rate_limit", message: "busy", retryable: false, httpStatus: 429 },
      retryAfterMs: 0,
    });
    expect(
      transientPool.planRetry(
        retryQuery({ status: 429, attempted: [tPicked.credential.id], maxWaitMs: 60_000 }),
      ),
    ).toEqual({ retry: true, waitMs: 0 });
  });

  it("reports the earliest recovery across blocked candidates on terminal 429 and ignores zero-weight under weighted", async () => {
    const { pool } = await makePool(config(group("a") + group("b")));

    const fail = (name: string, retryAfterMs: number) => {
      const p = ok(pool.pick({ providers: providers([name]), model: "m" }));
      pool.report(p.lease, {
        success: false,
        httpStatus: 429,
        error: { message: "q", retryable: true, httpStatus: 429 },
        retryAfterMs,
      });

      return p.credential.id;
    };

    const a = fail("a", 95 * 60_000);
    const b = fail("b", 180 * 60_000);
    expect(
      pool.planRetry({
        providers: providers(["a", "b"]),
        model: "m",
        round: 3,
        requestRetry: 0,
        status: 429,
        attempted: [a, b],
        maxWaitMs: 0,
      }),
    ).toEqual({ retry: false, poolCooldownMs: 95 * 60_000 });

    const zeroB = `
    - name: b
      base-url: https://b.example/v1
      models: [{ name: m }]
      keys: [{ api-key: key-b, weight: 0 }]`;

    const { pool: weighted } = await makePool(
      config(group("a") + zeroB, "routing:\n  strategy: weighted-round-robin\n"),
    );

    const p = ok(weighted.pick({ providers: providers(["a"]), model: "m" }));
    weighted.report(p.lease, {
      success: false,
      httpStatus: 429,
      error: { message: "q", retryable: true, httpStatus: 429 },
      retryAfterMs: 600_000,
    });
    expect(
      weighted.planRetry({
        providers: providers(["a", "b"]),
        model: "m",
        round: 0,
        requestRetry: 0,
        status: 429,
        maxWaitMs: 0,
        poolOnly: true,
      }),
    ).toEqual({ retry: false, poolCooldownMs: 600_000 });
  });
});

describe("alias pools", () => {
  it("rotates upstream models and skips cooling ones until recovery", async () => {
    const { pool, clock } = await makePool(
      config(`
    - name: p
      base-url: https://p.example/v1
      models:
        - { name: up-1, alias: shared }
        - { name: up-2, alias: shared }
      keys: [{ api-key: key-p }]`),
    );

    const first = ok(pool.pick({ providers: providers(["p"]), model: "shared" }));
    expect(first.route.pooled).toBe(true);
    pool.report(first.lease, {
      success: false,
      httpStatus: 429,
      error: { message: "q", retryable: true, httpStatus: 429 },
      retryAfterMs: 60_000,
      model: "up-1",
    });

    expect(
      ok(pool.pick({ providers: providers(["p"]), model: "shared" })).route.upstreamModels,
    ).toEqual(["up-2"]);

    pool.report(first.lease, {
      success: false,
      httpStatus: 429,
      error: { message: "q", retryable: true, httpStatus: 429 },
      retryAfterMs: 30_000,
      model: "up-2",
    });
    expect(pool.pick({ providers: providers(["p"]), model: "shared" })).toMatchObject({
      ok: false,
      failure: { code: "model_cooldown" },
    });

    clock.advance(31_000);
    expect(
      ok(pool.pick({ providers: providers(["p"]), model: "shared" })).route.upstreamModels,
    ).toEqual(["up-2"]);
  });
});

describe("weighted credits across credential lifecycle", () => {
  const file = (token: string, weight: number) => ({
    type: "claude",
    email: "x@example.com",
    access_token: token,
    weight,
  });

  const third = async (between: (pool: CredentialPool) => void) => {
    const { pool } = await makePool("routing:\n  strategy: weighted-round-robin\n");
    pool.upsert("claude-a.json", file("ta", 3), { mergeExisting: false });
    pool.upsert("claude-b.json", file("tb", 1), { mergeExisting: false });

    const pick = () =>
      ok(pool.pick({ providers: ["claude"], model: "claude-sonnet-4-5" })).credential.id;

    expect([pick(), pick()]).toEqual(["claude-a.json", "claude-a.json"]);
    between(pool);

    return pick();
  };

  it("keeps credit across token refresh and resets credit on remove-then-add", async () => {
    expect(
      await third((pool) => pool.commitRefresh("claude-b.json", { metadata: file("tb-2", 1) })),
    ).toBe("claude-b.json");
    expect(
      await third((pool) => {
        pool.remove("claude-b.json");
        pool.upsert("claude-b.json", file("tb", 1), { mergeExisting: false });
      }),
    ).toBe("claude-a.json");
  });
});
