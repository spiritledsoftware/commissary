// ExecutorRegistry invariants: lazy dynamic loading per provider, case-insensitive lookup, per-key caching &
// concurrent coalescing, unknown provider -> undefined, and System One format refusal on non-System-One executors.
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { EntryOnlyFormats } from "@commissary/translation/formats";
import { makeExecutorRegistry, SYSTEM_ONE_EXECUTORS } from "../src/executor/registry.ts";
import { Thinking } from "../src/executor/thinking.ts";
import type { ExecutionContext, ExecutorOptions } from "../src/executor/types.ts";

const SYSTEM_ONE_OPTIONS: ExecutorOptions = {
  stream: false,
  alt: "",
  headers: new Headers(),
  query: new URLSearchParams(),
  originalRequest: undefined,
  sourceFormat: EntryOnlyFormats.SystemOne,
  metadata: {
    requestPath: "/v1/systemone",
    requestedModel: "claude-sonnet-4-5",
    serviceTier: "auto",
    generate: true,
    callerScope: "test",
  },
};

describe("makeExecutorRegistry", () => {
  it.effect("loads fixed and openai-compatible executors lazily and caches by normalized key", () =>
    Effect.gen(function* () {
      const registry = makeExecutorRegistry();

      assert.isUndefined(yield* registry.get("unknown-provider"));

      const [first, second] = yield* Effect.all(
        [registry.get("  Claude "), registry.get("claude")],
        { concurrency: "unbounded" },
      );

      assert.isDefined(first);
      assert.strictEqual(first, second);
      assert.strictEqual(first.identifier, "claude");

      const cached = yield* registry.get("CLAUDE");
      assert.strictEqual(cached, first);

      const compat = yield* registry.get("openai-compatible-custom");
      assert.isDefined(compat);
      assert.strictEqual(compat.identifier, "openai-compatible-custom");
      assert.strictEqual(yield* registry.get("openai-compatible-custom"), compat);

      const typesafe = yield* registry.get("typesafe");
      assert.isDefined(typesafe);
      assert.isTrue(SYSTEM_ONE_EXECUTORS.has("typesafe"));
    }),
  );

  it.effect("refuses systemone requests on non-System-One executors with 501", () =>
    Effect.gen(function* () {
      const registry = makeExecutorRegistry();
      const claude = yield* registry.get("claude");
      assert.isDefined(claude);

      const err = yield* Effect.flip(
        claude.execute(
          { credential: { kind: "oauth" } } as unknown as ExecutionContext,
          { model: "claude-sonnet-4-5", payload: {} },
          SYSTEM_ONE_OPTIONS,
        ),
      ).pipe(Effect.provide(Layer.mergeAll(FetchHttpClient.layer, Thinking.noop)));

      assert.strictEqual(err.status, 501);
    }),
  );
});
