// Client request metering invariants (`countRequest`, `uncountRequest`): Free/billing-cap refusal,
// isolate refusal cache TTLs (30s plan limit, 5s billing cap), self-hosted no-op, and fail-open behavior.
import { env } from "cloudflare:workers";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { CurrentOrg, newOrgId, type OrgId } from "@commissary/core";
import { controlPlaneOf } from "@commissary/state";
import {
  type BillingBindings,
  BillingEnv,
  countRequest,
  PlanLimitReached,
  uncountRequest,
} from "../src/api.ts";
import {
  FREE_USAGE,
  requestsUsed,
  resetBillingCaches,
  seedRequestsUsed,
  setPlan,
} from "./testing.ts";

const MID_MARCH = Date.UTC(2026, 2, 15, 12);

const FIRST_OF_APRIL = Date.UTC(2026, 3, 1);

const SELF_HOSTED: BillingBindings = { ...env, COMMISSARY_MODE: undefined };

const asOrg = <A, E>(
  org: OrgId,
  effect: Effect.Effect<A, E, BillingEnv | CurrentOrg>,
  bindings: BillingBindings = env,
) =>
  effect.pipe(Effect.provideService(BillingEnv, bindings), Effect.provideService(CurrentOrg, org));

describe("countRequest", () => {
  it.effect(
    "counts and uncounts requests, refuses past Free limit without counting, and resets on the 1st of next month",
    () =>
      Effect.gen(function* () {
        const org = newOrgId();

        yield* TestClock.setTime(MID_MARCH);

        const counted = yield* asOrg(org, countRequest);
        assert.deepStrictEqual(counted, { monthStart: Date.UTC(2026, 2, 1) });
        assert.strictEqual(yield* Effect.promise(() => requestsUsed(env, org, MID_MARCH)), 1);

        yield* asOrg(org, uncountRequest(counted));
        assert.strictEqual(yield* Effect.promise(() => requestsUsed(env, org, MID_MARCH)), 0);

        yield* Effect.promise(() => seedRequestsUsed(env, org, MID_MARCH, FREE_USAGE.requests));
        const refused = yield* Effect.flip(asOrg(org, countRequest));
        assert.instanceOf(refused, PlanLimitReached);
        assert.strictEqual(refused.retryAfterSeconds, (FIRST_OF_APRIL - MID_MARCH) / 1000);
        assert.strictEqual(
          yield* Effect.promise(() => requestsUsed(env, org, MID_MARCH)),
          FREE_USAGE.requests,
        );

        yield* TestClock.setTime(FIRST_OF_APRIL - 1);
        assert.instanceOf(yield* Effect.flip(asOrg(org, countRequest)), PlanLimitReached);

        yield* TestClock.setTime(FIRST_OF_APRIL);
        assert.deepStrictEqual(yield* asOrg(org, countRequest), { monthStart: FIRST_OF_APRIL });
      }),
  );

  it.effect("caches plan refusals for 30s and billing-cap refusals for 5s", () =>
    Effect.gen(function* () {
      const freeOrg = newOrgId();
      yield* Effect.promise(() => seedRequestsUsed(env, freeOrg, MID_MARCH, FREE_USAGE.requests));
      yield* TestClock.setTime(MID_MARCH);
      assert.instanceOf(yield* Effect.flip(asOrg(freeOrg, countRequest)), PlanLimitReached);

      // Plan upgraded in another isolate: cached refusal holds until >30s TTL.
      yield* Effect.promise(
        async () => await controlPlaneOf(env, freeOrg).billing().setPlan("payg"),
      );
      assert.instanceOf(yield* Effect.flip(asOrg(freeOrg, countRequest)), PlanLimitReached);
      yield* TestClock.adjust("31 seconds");
      assert.isDefined(yield* asOrg(freeOrg, countRequest));

      // Billing cap refusal clears after exactly 5s so raising the cap resumes promptly.
      const paygOrg = newOrgId();
      yield* Effect.promise(() => setPlan(env, paygOrg, "payg"));
      yield* Effect.promise(() =>
        seedRequestsUsed(env, paygOrg, MID_MARCH, FREE_USAGE.requests + 10_000_000),
      );
      assert.instanceOf(yield* Effect.flip(asOrg(paygOrg, countRequest)), PlanLimitReached);

      yield* Effect.promise(
        async () => await controlPlaneOf(env, paygOrg).billing().setBillingCap(null),
      );
      yield* TestClock.adjust("4999 millis");
      assert.instanceOf(yield* Effect.flip(asOrg(paygOrg, countRequest)), PlanLimitReached);
      yield* TestClock.adjust("1 millis");
      assert.isDefined(yield* asOrg(paygOrg, countRequest));
      resetBillingCaches();
    }),
  );

  it.effect(
    "is a no-op on self-hosted deployments and fails open if ControlPlane is unreachable",
    () =>
      Effect.gen(function* () {
        const org = newOrgId();
        yield* Effect.promise(() => seedRequestsUsed(env, org, MID_MARCH, FREE_USAGE.requests * 2));
        yield* TestClock.setTime(MID_MARCH);

        assert.isUndefined(yield* asOrg(org, countRequest, SELF_HOSTED));
        assert.strictEqual(
          yield* Effect.promise(() => requestsUsed(env, org, MID_MARCH)),
          FREE_USAGE.requests * 2,
        );

        const broken: BillingBindings = {
          ...env,
          CONTROL_PLANE: {
            getByName: () => {
              throw new Error("control plane down");
            },
            // SAFETY: only `getByName` is called, and it fails.
          } as unknown as BillingBindings["CONTROL_PLANE"],
        };

        assert.isUndefined(yield* asOrg(newOrgId(), countRequest, broken));
      }),
  );
});
