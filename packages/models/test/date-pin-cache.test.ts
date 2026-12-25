// Bounded org-scoped isolate cache for immutable Claude session date pins (`date-pin.ts`):
// proves 50-turn DO RPC reduction (50 -> 1 anchored, -98%; 51 -> 2 brand-new, -96.1%), strict `stored.refreshedAt`
// TTL expiry, backward-clock safety, zero caching on CAS exhaustion / rejected / SessionStateError fallback,
// default-backend-only gating, bounded capacity, and cross-org isolation + org-deletion invalidation.
import { env } from "cloudflare:workers";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { CurrentOrg, GLOBAL_ORG, OrgId } from "@commissary/core";
import {
  fixedBackend,
  makeMemoryBackend,
  type SessionStateBackend,
  SessionStateError,
  StateEnv,
  type StateResult,
} from "@commissary/state";
import {
  invalidateDatePinOrg,
  makeMemoryDatePinStore,
  makeSessionStateDatePinStore,
  resetDatePinCache,
} from "../src/executor/claude/date-pin.ts";
import { envContext } from "./support/context.ts";

const HOUR_MS = 60 * 60 * 1000;

const DAY_MS = 24 * HOUR_MS;

const ORG_A = OrgId.make("org-date-pin-a");

const ORG_B = OrgId.make("org-date-pin-b");

afterEach(() => {
  resetDatePinCache();
});

const countingSessionStateEnv = () => {
  let doRuns = 0;

  const SESSION_STATE: typeof env.SESSION_STATE = {
    newUniqueId: (options) => env.SESSION_STATE.newUniqueId(options),
    idFromName: (name) => env.SESSION_STATE.idFromName(name),
    idFromString: (id) => env.SESSION_STATE.idFromString(id),
    get: (id, options) => env.SESSION_STATE.get(id, options),
    jurisdiction: (j) => env.SESSION_STATE.jurisdiction(j),
    getByName: (name) => {
      const stub = env.SESSION_STATE.getByName(name);

      return new Proxy(stub, {
        get(stubTarget, stubProp) {
          if (stubProp === "run") {
            return (...args: Parameters<typeof stubTarget.run>) => {
              doRuns += 1;

              return stubTarget.run(...args);
            };
          }

          return stubTarget[stubProp as keyof typeof stubTarget];
        },
      });
    },
  };

  return {
    env: { ...env, SESSION_STATE },
    doRuns: () => doRuns,
    resetRuns: () => {
      doRuns = 0;
    },
  };
};

const countingBackend = (inner: SessionStateBackend) => {
  let calls = 0;

  const backend: SessionStateBackend = {
    run: (address, ops) => {
      calls += 1;

      return inner.run(address, ops);
    },
  };

  return {
    backend,
    calls: () => calls,
    reset: () => {
      calls = 0;
    },
  };
};

const runInOrg = <A, E>(
  bindings: typeof env,
  org: OrgId,
  effect: Effect.Effect<A, E>,
): Promise<A> =>
  Effect.runPromise(
    effect.pipe(
      Effect.provideContext(envContext(bindings)),
      Effect.provideService(CurrentOrg, org),
    ),
  );

const withStateEnvOnly = <A>(effect: Effect.Effect<A>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provideService(StateEnv, env)));

describe("Claude date-pin isolate cache", () => {
  it("cuts 50 consecutive turns on an anchored session from 50 SessionState DO RPCs to 1 (-98%)", async () => {
    const counted = countingSessionStateEnv();
    let now = 1_700_000_000_000;
    const sessionId = `anchored-${crypto.randomUUID()}`;

    // Seed the session in the real SessionState DO as if an earlier isolate anchored it.
    const seeder = makeSessionStateDatePinStore(undefined, () => now, { cache: false });

    expect(
      await runInOrg(counted.env, ORG_A, seeder.resolve("caller-1", sessionId, "2026-01-10")),
    ).toBe("2026-01-10");

    // Baseline (uncached): 50 consecutive turns issue 50 SessionState DO RPCs.
    counted.resetRuns();

    for (let turn = 0; turn < 50; turn += 1) {
      now += 1000;

      const date = await runInOrg(
        counted.env,
        ORG_A,
        seeder.resolve("caller-1", sessionId, `2026-01-${11 + (turn % 10)}`),
      );

      expect(date).toBe("2026-01-10");
    }

    expect(counted.doRuns()).toBe(50);

    // Cached (default backend): 50 consecutive turns issue 1 SessionState DO RPC (-98%).
    const cached = makeSessionStateDatePinStore(undefined, () => now);
    counted.resetRuns();

    for (let turn = 0; turn < 50; turn += 1) {
      now += 1000;

      const date = await runInOrg(
        counted.env,
        ORG_A,
        cached.resolve("caller-1", sessionId, `2026-02-${10 + (turn % 10)}`),
      );

      expect(date).toBe("2026-01-10");
    }

    expect(counted.doRuns()).toBe(1);

    // Brand-new session: 50 consecutive turns issue 2 DO RPCs (initial get + put) vs 51 uncached (-96.1%).
    const freshSessionId = `fresh-${crypto.randomUUID()}`;
    counted.resetRuns();

    for (let turn = 0; turn < 50; turn += 1) {
      now += 1000;

      const date = await runInOrg(
        counted.env,
        ORG_A,
        cached.resolve("caller-1", freshSessionId, `2026-03-${10 + (turn % 10)}`),
      );

      expect(date).toBe("2026-03-10");
    }

    expect(counted.doRuns()).toBe(2);
  });

  it("expires cache using stored.refreshedAt (not cache-insertion time) and re-reads on backward clock", async () => {
    let now = 10_000_000;
    const raw = makeMemoryBackend(() => now);
    const uncached = makeSessionStateDatePinStore(fixedBackend(raw), () => now);
    const counted = countingBackend(raw);

    const cached = makeSessionStateDatePinStore(fixedBackend(counted.backend), () => now, {
      cache: true,
    });

    // Anchor at T0 via another isolate (uncached here).
    expect(await Effect.runPromise(uncached.resolve("caller", "sess-ttl", "2026-04-01"))).toBe(
      "2026-04-01",
    );

    // First read by this isolate at T0 + 23h hits SessionState (`keepValue`) and caches `refreshedAt = T0`.
    now = 10_000_000 + 23 * HOUR_MS;
    expect(await Effect.runPromise(cached.resolve("caller", "sess-ttl", "2026-04-02"))).toBe(
      "2026-04-01",
    );
    expect(counted.calls()).toBe(1);

    // At T0 + 23h59m, still < 24h since stored.refreshedAt -> cache hit (0 extra RPCs).
    now = 10_000_000 + 23 * HOUR_MS + 59 * 60 * 1000;
    expect(await Effect.runPromise(cached.resolve("caller", "sess-ttl", "2026-04-02"))).toBe(
      "2026-04-01",
    );
    expect(counted.calls()).toBe(1);

    // Backward clock (`at < stored.refreshedAt`): must NOT trust cache -> misses and hits SessionState.
    now = 10_000_000 - 1000;
    expect(await Effect.runPromise(cached.resolve("caller", "sess-ttl", "2026-04-02"))).toBe(
      "2026-04-01",
    );
    expect(counted.calls()).toBe(2);

    // At T0 + 24h: `at - stored.refreshedAt >= 24h` -> cache miss, re-reads and refreshes TTL (get + put = 2 RPCs).
    now = 10_000_000 + DAY_MS;
    expect(await Effect.runPromise(cached.resolve("caller", "sess-ttl", "2026-04-03"))).toBe(
      "2026-04-01",
    );
    expect(counted.calls()).toBe(4);

    // At T0 + 25h: fresh under refreshed `refreshedAt = T0 + 24h` -> cache hit (0 extra RPCs).
    now = 10_000_000 + 25 * HOUR_MS;
    expect(await Effect.runPromise(cached.resolve("caller", "sess-ttl", "2026-04-04"))).toBe(
      "2026-04-01",
    );
    expect(counted.calls()).toBe(4);
  });

  it("never caches on CAS exhaustion, rejected writes, or SessionStateError fallback", async () => {
    let now = 5_000_000;

    // 1. CAS exhaustion on first anchor (`{ applied: false, generation: 0 }`).
    let exhaust = true;
    let casCalls = 0;

    const casInner = makeMemoryBackend(() => now);

    const casBackend: SessionStateBackend = {
      run: (address, ops) => {
        casCalls += 1;

        if (!exhaust) return casInner.run(address, ops);

        const results: StateResult[] = ops.map((op): StateResult =>
          op.op === "get" ? { status: "ok", generation: 0 } : { status: "conflict", generation: 0 },
        );

        return Effect.succeed(results);
      },
    };

    const casStore = makeSessionStateDatePinStore(fixedBackend(casBackend), () => now, {
      cache: true,
    });

    // Exhausts all 5 CAS retries (1 get + 5 puts = 6 calls), returns candidate, must NOT cache it.
    expect(await Effect.runPromise(casStore.resolve("caller", "sess-cas", "2026-05-01"))).toBe(
      "2026-05-01",
    );
    expect(casCalls).toBe(6);

    // Once backend recovers, the next call misses cache, hits SessionState, and anchors the real date.
    exhaust = false;
    expect(await Effect.runPromise(casStore.resolve("caller", "sess-cas", "2026-05-02"))).toBe(
      "2026-05-02",
    );
    expect(casCalls).toBe(8);

    // Subsequent call now hits cache with the persisted pin.
    expect(await Effect.runPromise(casStore.resolve("caller", "sess-cas", "2026-05-03"))).toBe(
      "2026-05-02",
    );
    expect(casCalls).toBe(8);

    // 2. CAS exhaustion on 24h refresh must not cache the unpersisted refresh timestamp.
    now += DAY_MS;
    let refreshExhaust = true;
    let refreshCalls = 0;

    const refreshBackend: SessionStateBackend = {
      run: (address, ops) => {
        refreshCalls += 1;

        if (refreshExhaust && ops[0]?.op === "put") {
          return Effect.succeed([
            {
              status: "conflict",
              generation: 2,
              value: JSON.stringify({ date: "2026-05-02", refreshedAt: 5_000_000 }),
            },
          ]);
        }

        return casInner.run(address, ops);
      },
    };

    const refreshStore = makeSessionStateDatePinStore(fixedBackend(refreshBackend), () => now, {
      cache: true,
    });

    expect(await Effect.runPromise(refreshStore.resolve("caller", "sess-cas", "2026-05-04"))).toBe(
      "2026-05-02",
    );
    expect(refreshCalls).toBe(6);

    // Still uncached after failed refresh: recovering backend is called to complete the refresh.
    refreshExhaust = false;
    expect(await Effect.runPromise(refreshStore.resolve("caller", "sess-cas", "2026-05-05"))).toBe(
      "2026-05-02",
    );
    expect(refreshCalls).toBe(8);

    // 3. Rejected write (`{ status: "rejected" }`) must not cache.
    let rejectPut = true;
    let rejectCalls = 0;
    const rejectInner = makeMemoryBackend(() => now);

    const rejectBackend: SessionStateBackend = {
      run: (address, ops) => {
        rejectCalls += 1;

        if (rejectPut && ops[0]?.op === "put") {
          const rejected: ReadonlyArray<StateResult> = [
            { status: "rejected", reason: "too_large" },
          ];

          return Effect.succeed(rejected);
        }

        return rejectInner.run(address, ops);
      },
    };

    const rejectStore = makeSessionStateDatePinStore(fixedBackend(rejectBackend), () => now, {
      cache: true,
    });

    expect(await Effect.runPromise(rejectStore.resolve("caller", "sess-rej", "2026-06-01"))).toBe(
      "2026-06-01",
    );
    expect(rejectCalls).toBe(2);
    rejectPut = false;
    expect(await Effect.runPromise(rejectStore.resolve("caller", "sess-rej", "2026-06-02"))).toBe(
      "2026-06-02",
    );
    expect(rejectCalls).toBe(4);

    // 4. `SessionStateError` fallback (`bestEffort`) must not cache.
    let fail = true;
    let errorCalls = 0;
    const errorInner = makeMemoryBackend(() => now);

    const errorBackend: SessionStateBackend = {
      run: (address, ops) => {
        errorCalls += 1;

        if (fail) return Effect.fail(new SessionStateError({ message: "DO unavailable" }));

        return errorInner.run(address, ops);
      },
    };

    const errorStore = makeSessionStateDatePinStore(fixedBackend(errorBackend), () => now, {
      cache: true,
    });

    expect(await Effect.runPromise(errorStore.resolve("caller", "sess-err", "2026-07-01"))).toBe(
      "2026-07-01",
    );
    expect(errorCalls).toBe(1);
    fail = false;
    expect(await Effect.runPromise(errorStore.resolve("caller", "sess-err", "2026-07-02"))).toBe(
      "2026-07-02",
    );
    expect(errorCalls).toBe(3);
  });

  it("gates caching on the default backend so custom and memory backends stay pure without CurrentOrg", async () => {
    let now = 2_000_000;
    const counted = countingBackend(makeMemoryBackend(() => now));
    const customStore = makeSessionStateDatePinStore(fixedBackend(counted.backend), () => now);
    const memoryStore = makeMemoryDatePinStore(() => now);

    // Provide `StateEnv` WITHOUT `CurrentOrg`: must NOT call `optionalRequestOrg` (which would die).
    expect(await withStateEnvOnly(customStore.resolve("caller", "sess-custom", "2026-08-01"))).toBe(
      "2026-08-01",
    );
    expect(await withStateEnvOnly(customStore.resolve("caller", "sess-custom", "2026-08-02"))).toBe(
      "2026-08-01",
    );
    // Custom backend was NOT bypassed: get+put (2) + get (1) = 3 calls.
    expect(counted.calls()).toBe(3);

    expect(await withStateEnvOnly(memoryStore.resolve("caller", "sess-mem", "2026-08-03"))).toBe(
      "2026-08-03",
    );
    expect(await withStateEnvOnly(memoryStore.resolve("caller", "sess-mem", "2026-08-04"))).toBe(
      "2026-08-03",
    );
  });

  it("isolates identical (callerScope, sessionId) across orgs and invalidates per org", async () => {
    const counted = countingSessionStateEnv();
    const now = 3_000_000;
    const sessionId = `iso-${crypto.randomUUID()}`;
    const store = makeSessionStateDatePinStore(undefined, () => now);

    expect(
      await runInOrg(counted.env, ORG_A, store.resolve("same-caller", sessionId, "2026-09-01")),
    ).toBe("2026-09-01");
    expect(
      await runInOrg(counted.env, ORG_B, store.resolve("same-caller", sessionId, "2026-09-02")),
    ).toBe("2026-09-02");
    expect(
      await runInOrg(
        counted.env,
        GLOBAL_ORG,
        store.resolve("same-caller", sessionId, "2026-09-03"),
      ),
    ).toBe("2026-09-03");

    // Warm reads hit each org's own cached entry with 0 DO RPCs.
    counted.resetRuns();
    expect(
      await runInOrg(counted.env, ORG_A, store.resolve("same-caller", sessionId, "2026-09-99")),
    ).toBe("2026-09-01");
    expect(
      await runInOrg(counted.env, ORG_B, store.resolve("same-caller", sessionId, "2026-09-99")),
    ).toBe("2026-09-02");
    expect(
      await runInOrg(
        counted.env,
        GLOBAL_ORG,
        store.resolve("same-caller", sessionId, "2026-09-99"),
      ),
    ).toBe("2026-09-03");
    expect(counted.doRuns()).toBe(0);

    // Invalidating ORG_A drops only ORG_A from isolate cache; ORG_B stays warm.
    invalidateDatePinOrg(ORG_A);
    expect(
      await runInOrg(counted.env, ORG_B, store.resolve("same-caller", sessionId, "2026-09-99")),
    ).toBe("2026-09-02");
    expect(counted.doRuns()).toBe(0);

    expect(
      await runInOrg(counted.env, ORG_A, store.resolve("same-caller", sessionId, "2026-09-99")),
    ).toBe("2026-09-01");
    expect(counted.doRuns()).toBe(1);
  });

  it("evicts the oldest entry past the 4096-entry bound", async () => {
    const now = 4_000_000;
    const counted = countingBackend(makeMemoryBackend(() => now));

    const store = makeSessionStateDatePinStore(fixedBackend(counted.backend), () => now, {
      cache: true,
    });

    // Populate 4097 distinct sessions (evicts session-0).
    for (let i = 0; i < 4097; i += 1) {
      expect(await Effect.runPromise(store.resolve("caller", `bound-${i}`, "2026-10-01"))).toBe(
        "2026-10-01",
      );
    }

    counted.reset();
    // Latest entry is still cached (0 calls).
    expect(await Effect.runPromise(store.resolve("caller", "bound-4096", "2026-10-02"))).toBe(
      "2026-10-01",
    );
    expect(counted.calls()).toBe(0);

    // Oldest entry (bound-0) was evicted -> misses cache and hits backend (1 get).
    expect(await Effect.runPromise(store.resolve("caller", "bound-0", "2026-10-02"))).toBe(
      "2026-10-01",
    );
    expect(counted.calls()).toBe(1);
  });
});
