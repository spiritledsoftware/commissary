// Request-rate ceiling invariants (`limitClientRate`): plan binding selection, plan-cache TTL,
// raised-ceiling ControlPlane counting, self-hosted no-op, and fail-open / Free-fallback behavior.
import { env } from "cloudflare:workers";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { newOrgId } from "@commissary/core";
import { controlPlaneOf } from "@commissary/state";
import {
  type BillingBindings,
  BillingEnv,
  limitClientRate,
  type RateLimiter,
  REQUEST_RATE_CEILING,
} from "../src/api.ts";
import { setPlan } from "./testing.ts";

const limiter = (allowed: number) => {
  const keys: string[] = [];

  const limit: RateLimiter = {
    limit: async ({ key }) => {
      keys.push(key);

      return { success: keys.length <= allowed };
    },
  };

  return { limit, keys };
};

const bindings = (limits: Partial<BillingBindings>): BillingBindings => ({ ...env, ...limits });

describe("limitClientRate", () => {
  it.effect(
    "routes Free vs Pay-as-you-go orgs to their respective bindings and caches plan lookup for 30s",
    () =>
      Effect.gen(function* () {
        const free = newOrgId();
        const paying = newOrgId();
        const onFree = limiter(1);
        const onPayg = limiter(2);

        yield* Effect.promise(() => setPlan(env, paying, "payg"));

        const run = (org: typeof free) =>
          limitClientRate(org).pipe(
            Effect.provideService(
              BillingEnv,
              bindings({ FREE_RATE_LIMIT: onFree.limit, PAYG_RATE_LIMIT: onPayg.limit }),
            ),
          );

        yield* run(free);
        yield* run(paying);
        yield* run(paying);
        assert.deepStrictEqual(onFree.keys, [free]);
        assert.deepStrictEqual(onPayg.keys, [paying, paying]);
        assert.strictEqual((yield* Effect.flip(run(free)))._tag, "RateLimitedError");
        assert.strictEqual((yield* Effect.flip(run(paying)))._tag, "RateLimitedError");

        // Plan change in another isolate takes effect only after the 30s cache TTL.
        const upgraded = newOrgId();
        const f2 = limiter(10);
        const p2 = limiter(10);

        const runUpgraded = limitClientRate(upgraded).pipe(
          Effect.provideService(
            BillingEnv,
            bindings({ FREE_RATE_LIMIT: f2.limit, PAYG_RATE_LIMIT: p2.limit }),
          ),
        );

        yield* runUpgraded;
        yield* Effect.promise(
          async () => await controlPlaneOf(env, upgraded).billing().setPlan("payg"),
        );
        yield* runUpgraded;
        assert.deepStrictEqual([f2.keys.length, p2.keys.length], [2, 0]);

        yield* TestClock.adjust("31 seconds");
        yield* runUpgraded;
        assert.deepStrictEqual([f2.keys.length, p2.keys.length], [2, 1]);
      }),
  );

  it.effect(
    "enforces raised ceilings via ControlPlane bypassing the binding and resets next minute",
    () =>
      Effect.gen(function* () {
        const raised = newOrgId();
        const onPayg = limiter(REQUEST_RATE_CEILING.payg);

        yield* TestClock.setTime(Date.UTC(2026, 2, 15, 12));
        yield* Effect.promise(async () => {
          await setPlan(env, raised, "payg");
          await controlPlaneOf(env, raised).billing().raiseCeilings({ requestRate: 650 });
        });

        const attempt = limitClientRate(raised).pipe(
          Effect.provideService(
            BillingEnv,
            bindings({ FREE_RATE_LIMIT: limiter(0).limit, PAYG_RATE_LIMIT: onPayg.limit }),
          ),
          Effect.as(true),
          Effect.catchTag("RateLimitedError", () => Effect.succeed(false)),
        );

        const results = yield* Effect.forEach(Array.from({ length: 651 }), () => attempt, {
          concurrency: 50,
        });

        assert.strictEqual(results.filter(Boolean).length, 650);
        assert.deepStrictEqual(onPayg.keys, []);

        yield* TestClock.adjust("60 seconds");
        assert.strictEqual(yield* attempt, true);
      }),
  );

  it.effect(
    "is a no-op on self-hosted/unbound stages, fails open on binding errors, and falls back to Free when ControlPlane is unreachable",
    () =>
      Effect.gen(function* () {
        const refusing = limiter(0);

        yield* limitClientRate(newOrgId()).pipe(
          Effect.provideService(
            BillingEnv,
            bindings({ COMMISSARY_MODE: undefined, FREE_RATE_LIMIT: refusing.limit }),
          ),
        );
        assert.deepStrictEqual(refusing.keys, []);

        const failing: RateLimiter = { limit: () => Promise.reject(new Error("down")) };
        yield* limitClientRate(newOrgId()).pipe(
          Effect.provideService(BillingEnv, bindings({ FREE_RATE_LIMIT: failing })),
        );

        const onFree = limiter(10);
        const org = newOrgId();

        yield* limitClientRate(org).pipe(
          Effect.provideService(
            BillingEnv,
            bindings({
              FREE_RATE_LIMIT: onFree.limit,
              PAYG_RATE_LIMIT: limiter(0).limit,
              CONTROL_PLANE: {
                getByName: () => {
                  throw new Error("control plane down");
                },
                // SAFETY: only `getByName` is called, and it fails.
              } as unknown as BillingBindings["CONTROL_PLANE"],
            }),
          ),
        );
        assert.deepStrictEqual(onFree.keys, [org]);
      }),
  );
});
