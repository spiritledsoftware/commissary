/**
 * Provider key -> executor lookup.
 *
 * Go source: sdk/cliproxy/service.go (executor registration per provider; one OpenAI-compatible executor per
 * `openai-compatibility` entry, keyed by `util.OpenAICompatibleProviderKey`). Provider slices register their
 * executors in {@link makeExecutorRegistry}.
 */
import { Context, Effect, Layer } from "effect";
import { withProviderKeyScope } from "./helps/oauth-scope.ts";
import { OPENCODE_GO, OPENCODE_ZEN } from "./opencode/providers.ts";
import { SUBQ, TYPESAFE } from "./systemone/providers.ts";
import { EntryOnlyFormats } from "@commissary/translation/formats";
import { type ExecutionError, notImplemented } from "./errors.ts";
import type { ExecutorOptions, ProviderExecutor } from "./types.ts";

export class ExecutorRegistry extends Context.Service<
  ExecutorRegistry,
  {
    /** The executor for a credential's provider key, if any (loaded lazily on first use). */
    readonly get: (provider: string) => Effect.Effect<ProviderExecutor | undefined>;
  }
>()("commissary/executor/ExecutorRegistry") {
  static readonly layer = Layer.sync(ExecutorRegistry, () =>
    ExecutorRegistry.of(makeExecutorRegistry()),
  );
}

const isOpenAICompatProvider = (provider: string): boolean =>
  provider === "openai-compatibility" || provider.startsWith("openai-compatible-");

/**
 * Fixed provider keys -> dynamic executor loaders (one chunk per provider slice so cold Worker startup does not
 * compile or evaluate unused provider executors; #426).
 */
const FIXED_EXECUTOR_LOADERS = new Map<string, () => Promise<ProviderExecutor>>([
  [
    "antigravity",
    async () => (await import("./antigravity/executor.ts")).makeAntigravityExecutor(),
  ],
  ["codex", async () => (await import("./codex/executor.ts")).makeCodexExecutor()],
  ["xai", async () => (await import("./xai/executor.ts")).makeXaiExecutor()],
  ["claude", async () => (await import("./claude/executor.ts")).makeClaudeExecutor()],
  ["gemini", async () => (await import("./gemini/index.ts")).makeGeminiExecutor()],
  [
    "gemini-interactions",
    async () => (await import("./gemini/index.ts")).makeGeminiInteractionsExecutor(),
  ],
  ["vertex", async () => (await import("./gemini/index.ts")).makeVertexExecutor()],
  ["devin", async () => (await import("./devin/executor.ts")).makeDevinExecutor()],
  ["copilot", async () => (await import("./copilot/executor.ts")).makeCopilotExecutor()],
  ["meta", async () => (await import("./meta/executor.ts")).makeMetaExecutor()],
  ["kimi", async () => (await import("./kimi/executor.ts")).makeKimiExecutor()],
  ["kimi-ai", async () => (await import("./kimi/executor.ts")).makeKimiExecutor()],
  [
    OPENCODE_ZEN,
    async () => (await import("./opencode/executor.ts")).makeOpenCodeExecutor(OPENCODE_ZEN),
  ],
  [
    OPENCODE_GO,
    async () => (await import("./opencode/executor.ts")).makeOpenCodeExecutor(OPENCODE_GO),
  ],
  [
    TYPESAFE,
    async () => {
      const [{ makeSystemOneExecutor }, { SYSTEM_ONE_SPECS }] = await Promise.all([
        import("./systemone/executor.ts"),
        import("./systemone/specs.ts"),
      ]);

      return makeSystemOneExecutor(SYSTEM_ONE_SPECS[TYPESAFE]);
    },
  ],
  [
    SUBQ,
    async () => {
      const [{ makeSystemOneExecutor }, { SYSTEM_ONE_SPECS }] = await Promise.all([
        import("./systemone/executor.ts"),
        import("./systemone/specs.ts"),
      ]);

      return makeSystemOneExecutor(SYSTEM_ONE_SPECS[SUBQ]);
    },
  ],
]);

const loadOpenAICompatExecutor = async (key: string): Promise<ProviderExecutor> =>
  (await import("./openai-compat/executor.ts")).makeOpenAICompatExecutor(key);

/**
 * Provider keys whose executor serves System One requests (ADR 0032): TypeSafe, SubQ and OpenCode Zen (its `systemone`
 * protocol). Every other executor refuses the `systemone` source format (501) before doing anything, whatever the
 * model guard let through.
 */
export const SYSTEM_ONE_EXECUTORS: ReadonlySet<string> = new Set([TYPESAFE, SUBQ, OPENCODE_ZEN]);

/** `executor` with `systemone` requests refused (501, request-scoped). */
const withoutSystemOne = (executor: ProviderExecutor): ProviderExecutor => {
  const guarded = <A, E, R>(
    options: ExecutorOptions,
    run: () => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | ExecutionError, R> =>
    options.sourceFormat === EntryOnlyFormats.SystemOne
      ? Effect.fail(notImplemented(`${executor.identifier} does not serve System One requests`))
      : run();

  return {
    identifier: executor.identifier,
    execute: (context, request, options) =>
      guarded(options, () => executor.execute(context, request, options)),
    executeStream: (context, request, options) =>
      guarded(options, () => executor.executeStream(context, request, options)),
    countTokens: (context, request, options) =>
      guarded(options, () => executor.countTokens(context, request, options)),
  };
};

export const makeExecutorRegistry = () => {
  const cache = new Map<string, ProviderExecutor>();
  const pending = new Map<string, Promise<ProviderExecutor>>();

  const load = (
    key: string,
    loader: () => Promise<ProviderExecutor>,
  ): Promise<ProviderExecutor> => {
    const inFlight = pending.get(key);

    if (inFlight !== undefined) return inFlight;

    const promise = loader()
      .then((base) => {
        const executor = SYSTEM_ONE_EXECUTORS.has(key) ? base : withoutSystemOne(base);
        // `ForAPIKey` (oauth_scope_executor.go): provider-key credentials see the config without OAuth-only settings.
        const scoped = withProviderKeyScope(key, executor);
        cache.set(key, scoped);
        pending.delete(key);

        return scoped;
      })
      .catch((error) => {
        pending.delete(key);

        throw error;
      });

    pending.set(key, promise);

    return promise;
  };

  return {
    get: (provider: string): Effect.Effect<ProviderExecutor | undefined> =>
      Effect.suspend(() => {
        const key = provider.trim().toLowerCase();
        const cached = cache.get(key);

        if (cached !== undefined) return Effect.succeed(cached);
        const fixed = FIXED_EXECUTOR_LOADERS.get(key);

        if (fixed === undefined && !isOpenAICompatProvider(key)) return Effect.succeed(undefined);

        return Effect.promise(() => load(key, fixed ?? (() => loadOpenAICompatExecutor(key))));
      }),
  };
};
