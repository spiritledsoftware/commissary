// ModelRegistry version-gated refresh & Antigravity hints 5-min isolate cache (COM-04):
// - Unchanged state >5 s apart performs 1 lightweight `readModelRegistryInputs` RPC (down from 3), 0 Antigravity KV
//   reads (down from A), and 0 `buildSnapshot` rebuilds (same `RegistrySnapshot` & `ModelRegistryIndex` instance).
// - Mutating a grant, credential, config, or cooldown failure bumps `#registryVersion` immediately and rebuilds on
//   the next >5 s snapshot (preserving the exact 5 s auth/grant revocation freshness SLA).
// - `loadAntigravityHints` caches per `(org, credentialId)` for 5 min and invalidates locally when
//   `refreshAntigravityModels` writes updated hints.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "@effect/vitest";
import { CurrentOrg, GLOBAL_ORG } from "@commissary/core";
import { Effect } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { FULL_ACCESS } from "../src/credentials/ownership.ts";
import {
  ANTIGRAVITY_HINTS_CACHE_TTL_MS,
  antigravityModelsName,
  invalidateAntigravityHints,
  loadAntigravityHints,
  refreshAntigravityModels,
} from "../src/executor/antigravity/models.ts";
import { orgKvOf } from "../src/kv.ts";
import { ModelRegistryLive } from "../src/registry/live.ts";
import { ModelRegistry, SNAPSHOT_TTL_MS } from "../src/registry/service.ts";
import { requestContext } from "./support/context.ts";
import { claudeFile, controlPlane, resetControlPlane } from "./support/control-plane.ts";

const T0 = Date.UTC(2026, 6, 1, 12, 0, 0);

const ANTIGRAVITY_ID = "ag-account.json";

const CLAUDE_ID = "claude-account.json";

const antigravityFile = () => ({
  type: "antigravity",
  email: "ag@example.com",
  access_token: "ag-access-token",
  refresh_token: "ag-refresh-token",
  project_id: "ag-project",
  expired: "2999-01-01T00:00:00Z",
});

const noopCtx = (): ExecutionContext =>
  // SAFETY: tests only exercise the request path; detached work is not awaited here.
  ({ waitUntil: () => {}, passThroughOnException: () => {} }) as unknown as ExecutionContext;

interface SpyCounters {
  readonly rpcs: string[];
  readonly antigravityKvGets: string[];
  readonly reset: () => void;
}

const makeSpiedEnv = () => {
  const rpcs: string[] = [];
  const antigravityKvGets: string[] = [];

  const CONTROL_PLANE: typeof env.CONTROL_PLANE = {
    newUniqueId: (options) => env.CONTROL_PLANE.newUniqueId(options),
    idFromName: (name) => env.CONTROL_PLANE.idFromName(name),
    idFromString: (id) => env.CONTROL_PLANE.idFromString(id),
    get: (id, options) => env.CONTROL_PLANE.get(id, options),
    jurisdiction: (j) => env.CONTROL_PLANE.jurisdiction(j),
    getByName: (name) => {
      const stub = env.CONTROL_PLANE.getByName(name);

      return new Proxy(stub, {
        get(stubTarget, stubProp) {
          if (stubProp === "invokePart") {
            return (
              part: string,
              method: string,
              args: Parameters<typeof stubTarget.invokePart>[2],
            ) => {
              if (part === "models") rpcs.push(method);

              return stubTarget.invokePart(part, method, args);
            };
          }

          // SAFETY: forwards every other property and RPC method directly to the underlying Durable Object stub.
          return stubTarget[stubProp as keyof typeof stubTarget];
        },
      });
    },
  };

  const CACHE: typeof env.CACHE = new Proxy(env.CACHE, {
    get(target, prop) {
      if (prop === "get") {
        return (key: string) => {
          if (key.includes("ag:models:")) antigravityKvGets.push(key);

          return target.get(key);
        };
      }

      // SAFETY: forwards every other KV method directly to the underlying binding.
      const value = target[prop as keyof typeof target];

      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  return {
    env: { ...env, CONTROL_PLANE, CACHE },
    counters: {
      rpcs,
      antigravityKvGets,
      reset: () => {
        rpcs.length = 0;
        antigravityKvGets.length = 0;
      },
    } satisfies SpyCounters,
  };
};

beforeEach(async () => {
  await resetControlPlane();
  invalidateAntigravityHints(GLOBAL_ORG);
  await orgKvOf(env, GLOBAL_ORG).delete(antigravityModelsName(ANTIGRAVITY_ID));
});

describe("ModelRegistry version-gated refresh", () => {
  it.effect(
    "reuses cached RegistrySnapshot >5 s apart with 1 RPC, 0 Antigravity KV reads, and 0 rebuilds when unchanged",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(T0);

        const plane = controlPlane();
        const kv = orgKvOf(env, GLOBAL_ORG);

        yield* Effect.promise(() =>
          plane.models().upsertCredential(CLAUDE_ID, claudeFile(), { mergeExisting: false }),
        );
        yield* Effect.promise(() =>
          plane
            .models()
            .upsertCredential(ANTIGRAVITY_ID, antigravityFile(), { mergeExisting: false }),
        );
        yield* Effect.promise(() =>
          kv.put(
            antigravityModelsName(ANTIGRAVITY_ID),
            JSON.stringify({
              hints: { modelIds: ["gemini-2.5-pro"], webSearchModelIds: [] },
              fetchedAt: T0,
            }),
          ),
        );

        const { env: spiedEnv, counters } = makeSpiedEnv();
        const ctx = requestContext(spiedEnv, noopCtx());

        yield* Effect.gen(function* () {
          const registry = yield* ModelRegistry;

          // Cold snapshot: warms ConfigReader + reads combined inputs + loads Antigravity hints.
          const first = yield* registry.snapshot;

          expect(counters.rpcs).toEqual(["getConfig", "readModelRegistryInputs"]);
          expect(counters.antigravityKvGets).toEqual([antigravityModelsName(ANTIGRAVITY_ID)]);
          expect(first.now).toBe(T0);

          // Within 5 s TTL: 0 RPCs, 0 KV reads, exact same snapshot.
          counters.reset();
          yield* TestClock.setTime(T0 + 2_000);
          const withinTtl = yield* registry.snapshot;

          expect(withinTtl).toBe(first);
          expect(counters.rpcs).toEqual([]);
          expect(counters.antigravityKvGets).toEqual([]);

          // >5 s later with unchanged state: 1 lightweight RPC, 0 KV reads, 0 rebuilds.
          counters.reset();
          const t2 = T0 + SNAPSHOT_TTL_MS + 1;
          yield* TestClock.setTime(t2);
          const second = yield* registry.snapshot;

          expect(second).toBe(first);
          expect(second.index).toBe(first.index);
          expect(second.now).toBe(t2);
          expect(counters.rpcs).toEqual(["readModelRegistryInputs"]);
          expect(counters.antigravityKvGets).toEqual([]);

          // A steady-state healthy `report({ success: true })` must not bust `#registryVersion`.
          const picked = yield* Effect.promise(() =>
            plane.models().pick({
              providers: ["claude"],
              model: "claude-sonnet-4-5",
              tried: [],
            }),
          );

          expect(picked.ok).toBe(true);

          if (picked.ok) {
            const reported = yield* Effect.promise(() =>
              plane.models().report(picked.lease, { success: true }),
            );

            expect(reported).toEqual({ ok: true, applied: true });
          }

          counters.reset();
          const t3 = t2 + SNAPSHOT_TTL_MS + 1;
          yield* TestClock.setTime(t3);
          const third = yield* registry.snapshot;

          expect(third).toBe(first);
          expect(third.now).toBe(t3);
          expect(counters.rpcs).toEqual(["readModelRegistryInputs"]);
          expect(counters.antigravityKvGets).toEqual([]);
        }).pipe(Effect.provide(ModelRegistryLive), Effect.provideContext(ctx));
      }),
  );

  it.effect(
    "bumps #registryVersion and rebuilds within 5 s on grant, credential, config, and cooldown mutations",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(T0);

        const plane = controlPlane();
        const kv = orgKvOf(env, GLOBAL_ORG);

        yield* Effect.promise(() =>
          plane.models().upsertCredential(CLAUDE_ID, claudeFile(), { mergeExisting: false }),
        );
        yield* Effect.promise(() =>
          plane
            .models()
            .upsertCredential(ANTIGRAVITY_ID, antigravityFile(), { mergeExisting: false }),
        );
        yield* Effect.promise(() =>
          kv.put(
            antigravityModelsName(ANTIGRAVITY_ID),
            JSON.stringify({
              hints: { modelIds: ["gemini-2.5-pro"], webSearchModelIds: [] },
              fetchedAt: T0,
            }),
          ),
        );

        const { env: spiedEnv, counters } = makeSpiedEnv();
        const ctx = requestContext(spiedEnv, noopCtx());

        yield* Effect.gen(function* () {
          const registry = yield* ModelRegistry;
          const initial = yield* registry.snapshot;

          expect(initial.visibleTo(undefined).availableModels().length).toBeGreaterThan(0);

          // 1. Grant revocation: delete the default everyone/* grant -> immediate version bump & rebuild at >5 s.
          const currentGrants = yield* Effect.promise(() => plane.models().grantEntries());
          const defaultGrant = currentGrants.grants[0];

          expect(defaultGrant).toBeDefined();

          const deleted = yield* Effect.promise(() =>
            plane
              .models()
              .writeGrant(
                { id: defaultGrant!.id, revision: defaultGrant!.revision, value: null },
                "admin",
              ),
          );

          expect(deleted.ok).toBe(true);

          counters.reset();
          let clock = T0 + SNAPSHOT_TTL_MS + 1;
          yield* TestClock.setTime(clock);
          const afterGrantRevoke = yield* registry.snapshot;

          expect(afterGrantRevoke).not.toBe(initial);
          expect(afterGrantRevoke.index).not.toBe(initial.index);
          expect(afterGrantRevoke.visibleTo(undefined).availableModels()).toEqual([]);
          // Config did not change -> 1 RPC only (no `getConfig`) and 0 Antigravity KV reads (5-min cache hit).
          expect(counters.rpcs).toEqual(["readModelRegistryInputs"]);
          expect(counters.antigravityKvGets).toEqual([]);

          // Restore everyone/* grant so models are visible again for credential/config checks.
          const restored = yield* Effect.promise(() =>
            plane.models().writeGrant(
              {
                revision: 0,
                value: {
                  subject: { kind: "everyone" },
                  scope: { kind: "all" },
                  models: ["*"],
                },
              },
              "admin",
            ),
          );

          expect(restored.ok).toBe(true);

          clock += SNAPSHOT_TTL_MS + 1;
          yield* TestClock.setTime(clock);
          const afterGrantRestore = yield* registry.snapshot;

          expect(afterGrantRestore).not.toBe(afterGrantRevoke);
          expect(afterGrantRestore.modelsForCredential(CLAUDE_ID).length).toBeGreaterThan(0);

          // 2. Credential mutation: disable Claude credential -> rebuilds at >5 s.
          const disabled = yield* Effect.promise(() =>
            plane.models().setCredentialDisabled(CLAUDE_ID, true, FULL_ACCESS),
          );

          expect(disabled.ok).toBe(true);

          counters.reset();
          clock += SNAPSHOT_TTL_MS + 1;
          yield* TestClock.setTime(clock);
          const afterCredDisable = yield* registry.snapshot;

          expect(afterCredDisable).not.toBe(afterGrantRestore);
          expect(afterCredDisable.modelsForCredential(CLAUDE_ID)).toEqual([]);
          expect(counters.rpcs).toEqual(["readModelRegistryInputs"]);
          expect(counters.antigravityKvGets).toEqual([]);

          // Re-enable Claude credential for config mutation test.
          expect(
            (yield* Effect.promise(() =>
              plane.models().setCredentialDisabled(CLAUDE_ID, false, FULL_ACCESS),
            )).ok,
          ).toBe(true);

          clock += SNAPSHOT_TTL_MS + 1;
          yield* TestClock.setTime(clock);
          const afterCredEnable = yield* registry.snapshot;

          expect(afterCredEnable.modelsForCredential(CLAUDE_ID).length).toBeGreaterThan(0);

          // 3. Config mutation: exclude all claude-opus-* models -> bumps configVersion & rebuilds at >5 s.
          const configEntries = yield* Effect.promise(() => plane.models().configEntries());

          const ruleWrite = yield* Effect.promise(() =>
            plane
              .models()
              .writeChannelRule(
                "exclusions",
                "claude",
                configEntries.revisions.exclusions.claude ?? 0,
                ["claude-opus-*"],
                "admin",
              ),
          );

          expect(ruleWrite.ok).toBe(true);

          counters.reset();
          clock += SNAPSHOT_TTL_MS + 1;
          yield* TestClock.setTime(clock);
          const afterConfig = yield* registry.snapshot;

          expect(afterConfig).not.toBe(afterCredEnable);
          expect(afterConfig.configVersion).toBeGreaterThan(afterCredEnable.configVersion);
          expect(
            afterConfig
              .modelsForCredential(CLAUDE_ID)
              .some((model) => model.id.startsWith("claude-opus-")),
          ).toBe(false);
          expect(counters.rpcs).toEqual(["readModelRegistryInputs", "getConfig"]);
          expect(counters.antigravityKvGets).toEqual([]);

          // 4. Cooldown failure: reporting a 429 quota error bumps `#registryVersion` and rebuilds at >5 s.
          const pickedForFailure = yield* Effect.promise(() =>
            plane.models().pick({
              providers: ["claude"],
              model: "claude-sonnet-4-5",
              tried: [],
            }),
          );

          expect(pickedForFailure.ok).toBe(true);

          if (pickedForFailure.ok) {
            const reported = yield* Effect.promise(() =>
              plane.models().report(pickedForFailure.lease, {
                success: false,
                httpStatus: 429,
                error: { httpStatus: 429, message: "rate limited", retryable: true },
              }),
            );

            expect(reported).toEqual({ ok: true, applied: true });
          }

          counters.reset();
          clock += SNAPSHOT_TTL_MS + 1;
          yield* TestClock.setTime(clock);
          const afterCooldown = yield* registry.snapshot;

          expect(afterCooldown).not.toBe(afterConfig);
          expect(counters.rpcs).toEqual(["readModelRegistryInputs"]);
          expect(counters.antigravityKvGets).toEqual([]);
        }).pipe(Effect.provide(ModelRegistryLive), Effect.provideContext(ctx));
      }),
  );
});

describe("loadAntigravityHints 5-minute per-isolate cache", () => {
  it.effect(
    "caches hints for 5 min and invalidates locally when refreshAntigravityModels writes",
    () =>
      Effect.gen(function* () {
        const plane = controlPlane();
        const { env: spiedEnv, counters } = makeSpiedEnv();
        const kv = orgKvOf(spiedEnv, GLOBAL_ORG);

        yield* Effect.promise(() =>
          plane
            .models()
            .upsertCredential(ANTIGRAVITY_ID, antigravityFile(), { mergeExisting: false }),
        );
        yield* Effect.promise(() =>
          kv.put(
            antigravityModelsName(ANTIGRAVITY_ID),
            JSON.stringify({
              hints: { modelIds: ["gemini-2.5-pro"], webSearchModelIds: [] },
              fetchedAt: T0,
            }),
          ),
        );

        // First load misses cache -> 1 KV read.
        const first = yield* Effect.promise(() => loadAntigravityHints(kv, [ANTIGRAVITY_ID], T0));

        expect(first.get(ANTIGRAVITY_ID)?.modelIds).toEqual(["gemini-2.5-pro"]);
        expect(counters.antigravityKvGets).toHaveLength(1);

        // Within 5 min TTL -> 0 KV reads, returns same cached hints object.
        const within = yield* Effect.promise(() =>
          loadAntigravityHints(kv, [ANTIGRAVITY_ID], T0 + ANTIGRAVITY_HINTS_CACHE_TTL_MS - 1),
        );

        expect(within.get(ANTIGRAVITY_ID)).toBe(first.get(ANTIGRAVITY_ID));
        expect(counters.antigravityKvGets).toHaveLength(1);

        // At 5 min TTL -> re-reads KV (1 additional KV read) and keeps object identity when text is unchanged.
        const revalidated = yield* Effect.promise(() =>
          loadAntigravityHints(kv, [ANTIGRAVITY_ID], T0 + ANTIGRAVITY_HINTS_CACHE_TTL_MS),
        );

        expect(revalidated.get(ANTIGRAVITY_ID)).toBe(first.get(ANTIGRAVITY_ID));
        expect(counters.antigravityKvGets).toHaveLength(2);

        // Run cron `refreshAntigravityModels` returning updated hints -> writes KV and invalidates local cache.
        const fakeHttp = HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  models: {
                    "gemini-2.5-flash": { model: "MODEL_GEMINI_2_5_FLASH" },
                  },
                  webSearchModelIds: [],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            ),
          ),
        );

        const cronResults = yield* refreshAntigravityModels.pipe(
          Effect.provideService(HttpClient.HttpClient, fakeHttp),
          Effect.provideContext(requestContext(spiedEnv, noopCtx())),
          Effect.provideService(CurrentOrg, GLOBAL_ORG),
        );

        expect(cronResults).toEqual([{ id: ANTIGRAVITY_ID, status: "success" }]);

        // Immediate reload within the 5-min window sees the fresh hints (cache was invalidated by cron write).
        const beforeGets = counters.antigravityKvGets.length;

        const afterCron = yield* Effect.promise(() =>
          loadAntigravityHints(kv, [ANTIGRAVITY_ID], T0 + ANTIGRAVITY_HINTS_CACHE_TTL_MS + 1_000),
        );

        expect(counters.antigravityKvGets.length).toBe(beforeGets + 1);
        expect(afterCron.get(ANTIGRAVITY_ID)?.modelIds).toEqual(["gemini-2.5-flash"]);
      }),
  );
});
