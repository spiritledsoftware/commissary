// Execution conductor core invariants (Go: sdk/cliproxy/auth/conductor_{retry_round,execution_quota,request_scoped_errors,stream_*}_test.go):
// failover & cooldown backoff, retry rounds/caps, TestClock cooldown waits, request-scoped rules, stream bootstrap/abort,
// 401 refresh, spend limits & private-vs-shared selection, and free usage metering.
import { assert, beforeEach, describe, it } from "@effect/vitest";
import { Context, Effect, Exit, Fiber, Layer, Scope, Stream } from "effect";
import type { HttpServerRequest } from "effect/http";
import { TestClock } from "effect/testing";
import { type AccessIdentity, AccessPrincipal } from "@commissary/auth";
import { type BillingBindings, BillingEnv } from "@commissary/billing/api";
import { resetBillingCaches } from "@commissary/billing/testing";
import { fakeControlPlaneStub, limit, MemorySpendBook, USD } from "@commissary/state/testing";
import type { ConfigReader } from "../src/config/reader.ts";
import { ExecutionError } from "../src/executor/errors.ts";
import { CredentialRefresher } from "../src/executor/helps/credential-refresh.ts";
import type { RefreshResult } from "../src/credentials/refresh/index.ts";
import { ExecutorRegistry } from "../src/executor/registry.ts";
import type { ProviderExecutor } from "../src/executor/types.ts";
import { Thinking } from "../src/executor/thinking.ts";
import { executeNonStream, executeStream } from "../src/handlers/execute.ts";
import { ModelCapabilities } from "../src/handlers/model-capabilities.ts";
import { ModelProviders } from "../src/handlers/model-providers.ts";
import { Formats } from "@commissary/translation/formats";
import { asString } from "@commissary/json";
import type { UsageCost } from "../src/usage/pricing.ts";
import type { UsageRecord } from "../src/usage/record.ts";
import { UsageSink } from "../src/usage/sink.ts";
import type { PoolOptions } from "../src/credentials/pool.ts";
import { periodBounds, SpendLedger } from "@commissary/state/spend";
import {
  jsonResponse,
  mockHttpClient,
  sseResponse,
  staticConfigReader,
  type UpstreamCall,
} from "./support/pipeline.ts";
import { makePool, poolPickerLayer, type PoolHarness } from "./support/pool.ts";
import { CurrentOrg, GLOBAL_ORG } from "@commissary/core";
import { envContext } from "./support/context.ts";

const identity = {
  principal: { kind: "user", email: "dev@example.com", sub: "sub" },
  principalId: "user:dev@example.com",
  callerScope: "scope-1",
  org: GLOBAL_ORG,
  platformAdmin: false,
} as const;

const fakeRequest = (headers: Record<string, string> = {}) =>
  // SAFETY: Only url, method and headers are read by the conductor.
  ({
    url: "/v1/chat/completions",
    method: "POST",
    headers,
  }) as unknown as HttpServerRequest.HttpServerRequest;

const group = (name: string, extra = "", models = "{ name: m }") => `
    - name: ${name}
      base-url: https://${name}.example/v1
      ${extra}
      models: [${models}]
      keys: [{ api-key: key-${name} }]`;

const config = (groups: string, extra = "") => `
${extra}
api-keys:
  openai-compatibility:${groups}
`;

const CHAT_OK = {
  id: "c1",
  object: "chat.completion",
  created: 1,
  model: "upstream-model",
  choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
};

const keyOf = (call: UpstreamCall): string =>
  (call.headers["authorization"] ?? "").replace("Bearer key-", "");

const upstreamError = (
  status: number,
  body = "upstream failure",
  headers: Record<string, string> = {},
) => new Response(body, { status, headers });

interface Run {
  readonly harness: PoolHarness;
  readonly calls: Array<UpstreamCall>;
  readonly records: Array<UsageRecord>;
  readonly exec: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E>;
}

interface SetupOptions {
  readonly refresher?:
    | Layer.Layer<CredentialRefresher>
    | ((harness: PoolHarness) => Layer.Layer<CredentialRefresher>);
  readonly executors?: Layer.Layer<ExecutorRegistry>;
  readonly providers?: Layer.Layer<ModelProviders, never, ConfigReader>;
  readonly prepare?: (harness: PoolHarness) => void;
  readonly spend?: PoolOptions["spend"];
  readonly privateConfigs?: Readonly<Record<string, string>>;
  readonly identity?: AccessIdentity;
  readonly cost?: (record: UsageRecord) => UsageCost | undefined;
  readonly billing?: BillingBindings;
}

const setup = (
  yaml: string,
  respond: (call: UpstreamCall, index: number) => Response | Promise<Response>,
  options: SetupOptions = {},
): Effect.Effect<Run> =>
  Effect.gen(function* () {
    const harness = yield* Effect.promise(
      async () =>
        await makePool(yaml, {
          ...(options.spend === undefined ? {} : { spend: options.spend }),
          ...(options.privateConfigs === undefined
            ? {}
            : { privateConfigs: options.privateConfigs }),
        }),
    );

    options.prepare?.(harness);

    const refresher =
      typeof options.refresher === "function"
        ? options.refresher(harness)
        : (options.refresher ?? CredentialRefresher.none);

    const calls: Array<UpstreamCall> = [];
    const records: Array<UsageRecord> = [];

    const layer = Layer.mergeAll(
      poolPickerLayer(harness.pool),
      options.providers ?? ModelProviders.configLayer,
      ModelCapabilities.configLayer,
      options.executors ?? ExecutorRegistry.layer,
      refresher,
      UsageSink.memory(records, options.cost),
      mockHttpClient(calls, (call) => respond(call, calls.length - 1)),
      Thinking.live,
    ).pipe(Layer.provideMerge(staticConfigReader(harness.config)));

    const exec = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      // SAFETY: The layer provides every service the conductor needs.
      effect.pipe(
        Effect.provide(layer),
        Effect.provideService(AccessPrincipal, options.identity ?? identity),
        Effect.provideContext(
          options.billing === undefined
            ? envContext({} as Cloudflare.Env)
            : Context.add(envContext({} as Cloudflare.Env), BillingEnv, options.billing),
        ),
        Effect.provideService(CurrentOrg, GLOBAL_ORG),
      ) as unknown as Effect.Effect<A, E>;

    return { harness, calls, records, exec };
  });

const chatInput = (
  model = "m",
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) => ({
  entryProtocol: Formats.OpenAI,
  model,
  body: { model, messages: [{ role: "user", content: "hello" }], ...extra },
  alt: "",
  request: fakeRequest(headers),
});

const failure = <A>(effect: Effect.Effect<A, ExecutionError>) => Effect.flip(effect);

const chunk = (content: string) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: "upstream", choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`;

const collect = (run: Run) =>
  run.exec(
    Effect.scoped(
      executeStream(chatInput("m", { stream: true })).pipe(
        Effect.flatMap((output) =>
          Stream.runCollect(output.chunks).pipe(Effect.map((chunks) => [...chunks])),
        ),
      ),
    ),
  );

describe("failover, retry budget, and cooldown waits", () => {
  it.effect("moves to the next credential after a 5xx and cools the failed one down", () =>
    Effect.gen(function* () {
      const run = yield* setup(config(group("a") + group("b")), (call) =>
        keyOf(call) === "a" ? upstreamError(500) : jsonResponse(CHAT_OK),
      );

      const result = yield* run.exec(executeNonStream(chatInput()));
      assert.include(result.payload, "chat.completion");
      yield* run.exec(executeNonStream(chatInput()));
      assert.deepStrictEqual(run.calls.map(keyOf), ["a", "b", "b"]);
    }),
  );

  it.effect(
    "fails over a 400 across providers without cooling, but stops on same-provider 400",
    () =>
      Effect.gen(function* () {
        const cross = yield* setup(config(group("a") + group("b")), (call) =>
          keyOf(call) === "a" ? upstreamError(400, "extra inputs") : jsonResponse(CHAT_OK),
        );

        yield* cross.exec(executeNonStream(chatInput()));
        assert.deepStrictEqual(cross.calls.map(keyOf), ["a", "b"]);
        assert.strictEqual(
          cross.harness.pool.list().find((item) => item.label === "a")?.unavailable,
          false,
        );

        const same = yield* setup(
          config(`
    - name: a
      base-url: https://a.example/v1
      models: [{ name: m }]
      keys: [{ api-key: key-a1 }, { api-key: key-a2 }]`),
          () => upstreamError(400, "bad input"),
        );

        const err = yield* failure(same.exec(executeNonStream(chatInput())));
        assert.strictEqual(err.status, 400);
        assert.strictEqual(same.calls.length, 1);
      }),
  );

  it.effect("reports a client abort as a lifecycle failure without cooling the credential", () =>
    Effect.gen(function* () {
      const run = yield* setup(config(group("a")), () => new Promise<Response>(() => {}));
      const fiber = yield* Effect.forkChild(run.exec(executeNonStream(chatInput())));
      yield* TestClock.adjust(10);
      assert.strictEqual(run.calls.length, 1);
      yield* Fiber.interrupt(fiber);
      const credential = run.harness.pool.list()[0];
      assert.strictEqual(credential?.failed, 1);
      assert.strictEqual(credential?.unavailable, false);
    }),
  );

  it.effect("enforces per-credential request-retry budgets and max-retry-credentials cap", () =>
    Effect.gen(function* () {
      const off = "disable-cooling: true";

      const yaml = config(
        group("a", `request-retry: 1\n      ${off}`) +
          group("b", `request-retry: 1\n      ${off}`) +
          group("c", `request-retry: 1\n      ${off}`) +
          group("d", `request-retry: 2\n      ${off}`),
        "routing:\n  retry:\n    request-retry: 2\n    max-retry-credentials: 3",
      );

      const run = yield* setup(yaml, () => upstreamError(500));
      yield* failure(run.exec(executeNonStream(chatInput())));
      const order = run.calls.map(keyOf);
      assert.strictEqual(order.length, 7);
      assert.strictEqual(order.at(-1), "d");
    }),
  );

  it.effect(
    "waits for cooldown recovery (TestClock) or answers 429 when over max-retry-interval",
    () =>
      Effect.gen(function* () {
        const waiting = config(
          group("a"),
          "routing:\n  retry:\n    request-retry: 1\n    max-retry-interval: 30",
        );

        const run = yield* setup(waiting, (_call, index) =>
          index === 0
            ? upstreamError(429, "slow down", { "retry-after": "12" })
            : jsonResponse(CHAT_OK),
        );

        const fiber = yield* Effect.forkChild(run.exec(executeNonStream(chatInput())));
        yield* TestClock.adjust(5000);
        run.harness.clock.advance(5000);
        assert.strictEqual(run.calls.length, 1);
        assert.isUndefined(fiber.pollUnsafe());
        run.harness.clock.advance(10_000);
        yield* TestClock.adjust(10_000);
        assert.include((yield* Fiber.join(fiber)).payload, "chat.completion");
        assert.strictEqual(run.calls.length, 2);

        const capped = yield* setup(
          config(group("a"), "routing:\n  retry:\n    request-retry: 1\n    max-retry-interval: 5"),
          () => upstreamError(429, "quota", { "retry-after": "90" }),
        );

        const err = yield* failure(capped.exec(executeNonStream(chatInput())));
        assert.strictEqual(err.status, 429);
        assert.strictEqual(err.safeHeaders?.["retry-after"], "90");
      }),
  );

  it.effect("honours request-scoped error rules (continue, stop, stop-and-cooldown)", () =>
    Effect.gen(function* () {
      const rule = (action: string) =>
        `request-scoped-errors:\n        - { status: 400, match: ["context window"], action: ${action} }`;

      const respond = (call: UpstreamCall) =>
        keyOf(call) === "a"
          ? upstreamError(400, "context window too large")
          : jsonResponse(CHAT_OK);

      const cont = yield* setup(config(group("a", rule("continue")) + group("b")), respond);
      yield* cont.exec(executeNonStream(chatInput()));
      assert.deepStrictEqual(cont.calls.map(keyOf), ["a", "b"]);
      assert.strictEqual(
        cont.harness.pool.list().find((item) => item.label === "a")?.unavailable,
        false,
      );

      const cool = yield* setup(config(group("a", rule("stop-and-cooldown"))), respond);
      yield* failure(cool.exec(executeNonStream(chatInput())));
      const next = yield* failure(cool.exec(executeNonStream(chatInput())));
      assert.strictEqual(next.code, "auth_unavailable");
      assert.strictEqual(cool.calls.length, 1);
    }),
  );

  it.effect("respects excludedIds during Antigravity credits fallback rounds", () =>
    Effect.gen(function* () {
      const seen: Array<{ readonly id: string; readonly credits: boolean }> = [];

      const execute: ProviderExecutor["execute"] = (context, _request, options) =>
        Effect.suspend(() => {
          const credits = options.metadata.antigravityCredits === true;
          seen.push({ id: context.credential.id, credits });

          return credits
            ? Effect.succeed({ payload: '{"ok":true}', headers: new Headers() })
            : Effect.fail(
                new ExecutionError({
                  status: 429,
                  code: "quota_exhausted",
                  message: "quota exhausted",
                }),
              );
        });

      const executor: ProviderExecutor = {
        identifier: "antigravity",
        execute,
        executeStream: () => Effect.fail(new ExecutionError({ status: 501, message: "unused" })),
        countTokens: execute,
      };

      const agAuth = (email: string) => ({
        type: "antigravity",
        email,
        access_token: `at-${email}`,
        refresh_token: `rt-${email}`,
        project_id: "proj-1",
        expired: "2999-01-01T00:00:00Z",
      });

      const run = yield* setup(
        "oauth:\n  providers:\n    antigravity:\n      antigravity-credits: true\n",
        () => jsonResponse({}),
        {
          providers: Layer.succeed(
            ModelProviders,
            ModelProviders.of({
              providersFor: () => Effect.succeed(["antigravity"]),
              firstAvailableModel: Effect.succeed(undefined),
            }),
          ),
          executors: Layer.succeed(
            ExecutorRegistry,
            ExecutorRegistry.of({ get: () => Effect.succeed(executor) }),
          ),
          prepare: (h) => {
            h.pool.upsert("ag-a.json", agAuth("a@x.com"), { mergeExisting: false });
            h.pool.upsert("ag-b.json", agAuth("b@x.com"), { mergeExisting: false });
          },
        },
      );

      const output = yield* run.exec(
        executeNonStream({
          ...chatInput("claude-sonnet-4-6"),
          excludedIds: ["ag-a.json"],
        }),
      );

      assert.strictEqual(output.credentialId, "ag-b.json");
      assert.deepStrictEqual(seen, [
        { id: "ag-b.json", credits: false },
        { id: "ag-b.json", credits: true },
      ]);
    }),
  );
});

describe("streaming and abort release", () => {
  it.effect(
    "fails over before the first byte, stops after first byte, and releases early close without cooling",
    () =>
      Effect.gen(function* () {
        const failover = yield* setup(config(group("a") + group("b") + group("c")), (call) => {
          if (keyOf(call) === "a") return upstreamError(503);

          if (keyOf(call) === "b") return sseResponse([": keep-alive\n\n"]);

          return sseResponse([chunk("hi"), "data: [DONE]\n\n"]);
        });

        const chunks = yield* collect(failover);
        assert.isTrue(chunks.some((text) => text.includes('"content":"hi"')));
        assert.deepStrictEqual(failover.calls.map(keyOf), ["a", "b", "c"]);

        const midstream = yield* setup(config(group("a") + group("b")), () =>
          sseResponse([chunk("part"), '{"error":{"message":"midstream"}}\n']),
        );

        assert.isTrue(Exit.isFailure(yield* Effect.exit(collect(midstream))));
        assert.strictEqual(midstream.calls.length, 1);

        const early = yield* setup(config(group("a")), () =>
          sseResponse([chunk("one"), chunk("two"), "data: [DONE]\n\n"]),
        );

        yield* early.exec(
          Effect.gen(function* () {
            const scope = yield* Scope.make();

            const output = yield* executeStream(chatInput("m", { stream: true })).pipe(
              Scope.provide(scope),
            );

            yield* Stream.take(output.chunks, 1).pipe(Stream.runDrain, Scope.provide(scope));
            yield* Scope.close(scope, Exit.void);
          }),
        );
        assert.strictEqual(early.harness.pool.list()[0]?.unavailable, false);
      }),
  );
});

describe("401 credential refresh", () => {
  const AUTH_FILE = {
    type: "claude",
    email: "a@x.com",
    access_token: "old",
    refresh_token: "r",
    expired: "2999-01-01T00:00:00Z",
  };

  const providers = Layer.succeed(
    ModelProviders,
    ModelProviders.of({
      providersFor: () => Effect.succeed(["claude"]),
      firstAvailableModel: Effect.succeed(undefined),
    }),
  );

  const tokenExecutor = (seen: string[]): Layer.Layer<ExecutorRegistry> => {
    const execute: ProviderExecutor["execute"] = (context) =>
      Effect.suspend(() => {
        const token = asString(context.credential.metadata["access_token"]);
        seen.push(token);

        return token === "old"
          ? Effect.fail(new ExecutionError({ status: 401, message: "token expired" }))
          : Effect.succeed({ payload: '{"ok":true}', headers: new Headers() });
      });

    const executor: ProviderExecutor = {
      identifier: "claude",
      execute,
      executeStream: () => Effect.fail(new ExecutionError({ status: 501, message: "unsupported" })),
      countTokens: execute,
    };

    return Layer.succeed(
      ExecutorRegistry,
      ExecutorRegistry.of({ get: () => Effect.succeed(executor) }),
    );
  };

  it.effect(
    "refreshes once after 401 and retries on the new version, or cools on refresh failure",
    () =>
      Effect.gen(function* () {
        const seen: string[] = [];

        const refresher = (harness: PoolHarness) =>
          Layer.succeed(
            CredentialRefresher,
            CredentialRefresher.of({
              refreshNow: (): Effect.Effect<RefreshResult> =>
                Effect.sync(() => {
                  harness.pool.upsert(
                    "claude-a.json",
                    { ...AUTH_FILE, access_token: "new" },
                    { mergeExisting: false },
                  );
                  const picked = harness.pool.pick({ providers: ["claude"], model: "m" });

                  if (!picked.ok) throw new Error("pick failed");

                  return { ok: true, refreshed: true, credential: picked.credential };
                }),
              ensureFresh: () => Effect.die("unused"),
            }),
          );

        const run = yield* setup("", () => jsonResponse({}), {
          providers,
          executors: tokenExecutor(seen),
          refresher,
          prepare: (h) => h.pool.upsert("claude-a.json", AUTH_FILE, { mergeExisting: false }),
        });

        assert.strictEqual(
          (yield* run.exec(executeNonStream(chatInput("claude-x")))).payload,
          '{"ok":true}',
        );
        assert.deepStrictEqual(seen, ["old", "new"]);
        assert.strictEqual(run.harness.pool.list()[0]?.credentialVersion, 2);

        const failed = yield* setup("", () => jsonResponse({}), {
          providers,
          executors: tokenExecutor([]),
          refresher: Layer.succeed(
            CredentialRefresher,
            CredentialRefresher.of({
              refreshNow: () =>
                Effect.succeed({
                  ok: false,
                  error: { code: "unauthorized", message: "invalid_grant", httpStatus: 400 },
                  terminal: true,
                }),
              ensureFresh: () => Effect.die("unused"),
            }),
          ),
          prepare: (h) => h.pool.upsert("claude-a.json", AUTH_FILE, { mergeExisting: false }),
        });

        const err = yield* failure(failed.exec(executeNonStream(chatInput("claude-x"))));
        assert.strictEqual(err.terminalAuth, true);
        assert.strictEqual(failed.harness.pool.list()[0]?.unavailable, true);
      }),
  );
});

describe("spend limits, private credentials, and free usage metering", () => {
  beforeEach(resetBillingCaches);

  const asKey = (memberId: string, keyId: string): AccessIdentity => ({
    ...identity,
    principal: { kind: "key", keyId, memberId, email: "dev@example.com" },
    principalId: `key:${keyId}`,
    memberId,
    role: "member",
  });

  const costing =
    (micros: number) =>
    (record: UsageRecord): UsageCost | undefined =>
      record.failed ? undefined : { micros, unpriced: false };

  const spentToday = (book: MemorySpendBook, run: Run, kind: "member" | "key", subject: string) =>
    book.spent(
      { kind, subject },
      "day",
      periodBounds("day", run.harness.clock.now(), "UTC", "monday").start,
    );

  it.effect(
    "enforces member spend limits without cooling and routes private credentials toward key limit only",
    () =>
      Effect.gen(function* () {
        const book = new MemorySpendBook([limit("member", "m1", "day", 5 * USD)]);

        const run = yield* setup(config(group("a")), () => jsonResponse(CHAT_OK), {
          spend: new SpendLedger(book, () => []),
          identity: { ...identity, memberId: "m1", role: "member" },
          cost: costing(3 * USD),
        });

        yield* run.exec(executeNonStream(chatInput()));
        yield* run.exec(executeNonStream(chatInput()));
        const err = yield* failure(run.exec(executeNonStream(chatInput())));
        assert.strictEqual(err.status, 429);
        assert.strictEqual(err.code, "spend_limit_reached");
        assert.strictEqual(run.calls.length, 2);
        assert.strictEqual(run.harness.pool.list()[0]?.unavailable, false);

        // Private credential serves when member is at limit and charges only the API key's limit.
        const privBook = new MemorySpendBook([
          limit("member", "m1", "day", 0),
          limit("key", "k1", "day", 10 * USD),
        ]);

        const priv = yield* setup(config(group("a")), () => jsonResponse(CHAT_OK), {
          spend: new SpendLedger(privBook, () => []),
          privateConfigs: { m1: config(group("a").replace("key-a", "key-mine")) },
          identity: asKey("m1", "k1"),
          cost: costing(2 * USD),
        });

        yield* priv.exec(executeNonStream(chatInput()));
        assert.deepStrictEqual(priv.calls.map(keyOf), ["mine"]);
        assert.strictEqual(spentToday(privBook, priv, "member", "m1"), 0);
        assert.strictEqual(spentToday(privBook, priv, "key", "k1"), 2 * USD);
      }),
  );

  it.effect(
    "meters free usage once across retries, skips spend-limit refusals, and refuses at plan limit",
    () =>
      Effect.gen(function* () {
        const state = { admits: 0, refunds: 0 };
        const limitRef = { value: Number.POSITIVE_INFINITY };

        const part = {
          admit: async () =>
            state.admits - state.refunds >= limitRef.value
              ? {
                  ok: false,
                  limit: { limit: "requests", allowed: limitRef.value, resetsAt: 3_600_000 },
                }
              : { ok: true, monthStart: ((state.admits += 1), 0) },
          refund: async () => {
            state.refunds += 1;
          },
        };

        const billing = {
          COMMISSARY_MODE: "cloud",
          CONTROL_PLANE: { getByName: () => fakeControlPlaneStub({ billing: part }) },
          PLATFORM: { getByName: () => ({ getOrgById: async () => ({ slug: "acme" }) }) },
          APP_DOMAIN: "app.example.com",
          // SAFETY: Fake answers only what Billing calls.
        } as unknown as BillingBindings;

        const failover = yield* setup(
          config(group("a") + group("b")),
          (call) => (keyOf(call) === "a" ? upstreamError(500) : jsonResponse(CHAT_OK)),
          { billing },
        );

        yield* failover.exec(executeNonStream(chatInput()));
        assert.strictEqual(state.admits - state.refunds, 1);

        const refusedBySpend = yield* setup(config(group("a")), () => jsonResponse(CHAT_OK), {
          billing,
          spend: new SpendLedger(new MemorySpendBook([limit("member", "m1", "day", 0)]), () => []),
          identity: { ...identity, memberId: "m1", role: "member" },
        });

        const spendErr = yield* failure(refusedBySpend.exec(executeNonStream(chatInput())));
        assert.strictEqual(spendErr.code, "spend_limit_reached");
        assert.strictEqual(state.admits - state.refunds, 1);

        limitRef.value = 1;
        const planErr = yield* failure(failover.exec(executeNonStream(chatInput())));
        assert.strictEqual(planErr.status, 429);
        assert.strictEqual(planErr.code, "plan_limit_reached");
        assert.strictEqual(planErr.safeHeaders?.["retry-after"], "3600");
      }),
  );
});
