/**
 * `ModelRegistry` service: the registry as the pipeline and the listing routes see it.
 *
 * It combines three inputs: the model sources of all credentials (ControlPlane `listModelSources`), the config
 * (`ConfigReader`) and the catalogs (`CatalogStore`: KV copy refreshed by cron, embedded fallback), and exposes an
 * immutable `RegistrySnapshot` of the current org that is cached per isolate and org for a few seconds.
 *
 * Pipeline usage (slice #5): `snapshot.providersForModel(model)` is `util.GetProviderName`, and
 * `snapshot.lookupModelInfo` has the `ModelInfoLookup` shape the thinking pipeline expects
 * (`applyThinking({ lookupModelInfo })`).
 */
import { Clock, Context, Effect, Layer, Ref, Result, Schema } from "effect";
import { ConfigReader } from "../config/reader.ts";
import type { ConfigStoreError } from "../config/errors.ts";
import type { Config } from "../config/schema.ts";
import { withDeploymentSettings } from "../config/store.ts";
import { CurrentOrg, GLOBAL_ORG, type OrgId } from "@commissary/core";
import { ALLOW_ALL, type Reach, reachFromTable } from "../grants/reach.ts";
import type { GrantTable } from "../grants/grant.ts";
import { projectModel } from "./availability.ts";
import { sourceTakesNativeToolSearch } from "./native-tool-search.ts";
import { assembleCredentialModels } from "./credential-models.ts";
import { type GrantFilter, grantFilter } from "./grant-filter.ts";
import { CATALOG_CACHE_TTL_MS, CatalogStore } from "./catalog-store.ts";
import { usesEmbeddedCatalog } from "./catalog-source.ts";
import { loadAntigravityHints, withAntigravityHints } from "../executor/antigravity/models.ts";
import type { ModelCatalogs } from "./catalog.ts";
import type { ModelInfo } from "./model-info.ts";
import { type ClientRegistration, ModelRegistryIndex } from "./registry.ts";
import type { ModelSource } from "./source.ts";
import { ModelsEnv, currentModelsControlPlane } from "../env.ts";
import { orgKvOf } from "../kv.ts";

/** The ControlPlane could not provide the credential model sources. */
export class ModelRegistryError extends Schema.TaggedError<ModelRegistryError>()(
  "ModelRegistryError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/** How long an isolate reuses a built snapshot (credential or catalog edits show up within this time). */
export const SNAPSHOT_TTL_MS = 5_000;

export class RegistrySnapshot {
  #now: number;

  constructor(
    readonly index: ModelRegistryIndex,
    readonly catalogs: ModelCatalogs,
    readonly config: Config,
    now: number,
    /** The enriched credential model sources the index was built from (id order); `routingView` re-assembles them. */
    readonly sources: ReadonlyArray<ModelSource> = [],
    /** Version of `config` in the ControlPlane (0 = defaults, or unknown when built outside the service). */
    readonly configVersion: number = 0,
    /**
     * The org's grants and teams (ADR 0023) as of this snapshot; `visibleTo` computes each member's reach from them.
     * Absent only in a registry built without grants (tests): every member then reaches every model.
     */
    readonly grants?: GrantTable,
    /** Set on a member's view when their reach is restricted: the models it left out are not in `index`. */
    readonly grantFilter?: GrantFilter,
  ) {
    this.#now = now;
  }

  get now(): number {
    return this.#now;
  }

  /** Updates the observation timestamp without rebuilding the index (used when ControlPlane state is unchanged). */
  touch = (now: number): void => {
    this.#now = now;

    for (const view of this.#memberViews.values()) view.touch(now);
  };

  /** `util.GetProviderName`: providers of an exact model id, retrying the lower-cased id. */
  providersForModel = (modelId: string): string[] => {
    if (modelId === "") return [];
    const exact = this.index.providersForModel(modelId);

    if (exact.length > 0 || modelId.toLowerCase() === modelId) return exact;

    return this.index.providersForModel(modelId.toLowerCase());
  };

  /** `registry.LookupModelInfo(modelID, provider)`: registry first, then the static catalogs. */
  lookupModelInfo = (modelId: string, provider: string): ModelInfo | undefined =>
    this.index.lookupModelInfo(this.catalogs, modelId, provider);

  /** `registry.ModelOverrideHeaders`: `config.override_header` of the catalog entry (forces upstream headers). */
  modelOverrideHeaders = (modelId: string, provider = ""): Record<string, string> | undefined => {
    const headers = this.lookupModelInfo(modelId, provider)?.config?.overrideHeader;
    const out: Record<string, string> = {};

    for (const [key, value] of Object.entries(headers ?? {}))
      if (key.trim() !== "") out[key.trim()] = value;

    return Object.keys(out).length === 0 ? undefined : out;
  };

  /** `GetResponsesWebSearchCapability`: tri-state over every route serving the public model. */
  responsesWebSearchCapability = (modelId: string): boolean | undefined =>
    this.index.responsesWebSearchCapability(modelId);

  /** Whether the catalog may advertise `tool_search` for the model: native tool search on every credential serving it. */
  nativeToolSearchCapability = (modelId: string): boolean =>
    this.index.nativeToolSearchCapability(modelId);

  readonly #memberViews = new Map<string, RegistrySnapshot>();

  /**
   * The registry as one caller may use it: a private credential's models belong to its owner (ADR 0023), and a shared
   * credential's models to the members its grants name (ADR 0023), so every other caller, an org admin included, gets
   * the registry without them. The snapshot itself knows every model; `undefined` is a caller without a member, which
   * only the grants for everyone name. A view is built once per snapshot and member, and a snapshot is built from one
   * version of the grants, so a view is never older than its grants.
   */
  visibleTo = (memberId: string | undefined): RegistrySnapshot => {
    const reach: Reach =
      this.grants === undefined ? ALLOW_ALL : reachFromTable(this.grants, memberId);

    if (reach.unrestricted && !this.sources.some((source) => source.owner !== undefined))
      return this;
    const key = memberId ?? "";
    const cached = this.#memberViews.get(key);

    if (cached !== undefined) return cached;

    const view = buildSnapshot({
      sources: this.sources.filter(
        (source) => source.owner === undefined || source.owner === memberId,
      ),
      config: this.config,
      catalogs: this.catalogs,
      now: this.now,
      configVersion: this.configVersion,
      reach,
      ...(this.grants === undefined ? {} : { grants: this.grants }),
    });

    this.#memberViews.set(key, view);

    return view;
  };

  /** Models with at least one usable credential, sorted by id (`GetAvailableModelInfos`). */
  availableModels = (): ModelInfo[] => this.index.availableModels(this.now);

  /** `ResolveAutoModel`: the newest available model for `auto`. */
  firstAvailableModel = (): string | undefined => this.index.firstAvailableModel(this.now);

  /** The models one credential serves (prefix/alias/exclusion rules applied). */
  modelsForCredential = (credentialId: string): ModelInfo[] =>
    this.index.modelsForClient(credentialId);

  /** `ClientSupportsModel`. */
  credentialSupportsModel = (credentialId: string, modelId: string): boolean =>
    this.index.clientSupportsModel(credentialId, modelId);
}

/** Pure construction of a snapshot; credentials are registered in id order so "last registered wins" is stable. */
export const buildSnapshot = (input: {
  readonly sources: ReadonlyArray<ModelSource>;
  readonly config: Config;
  readonly catalogs: ModelCatalogs;
  readonly now: number;
  readonly configVersion?: number;
  /** The org's grants and teams; without them every member reaches every model. */
  readonly grants?: GrantTable;
  /** The reach a member's view is built under (`visibleTo`); unrestricted by default. */
  readonly reach?: Reach;
}): RegistrySnapshot => {
  const { config, catalogs, now } = input;
  const nowSeconds = Math.floor(now / 1000);
  const clients: ClientRegistration[] = [];
  const sources = input.sources.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const filter = grantFilter(input.reach ?? ALLOW_ALL, config, sources);

  for (const source of sources) {
    const assembled = assembleCredentialModels(source, {
      config,
      catalogs,
      nowSeconds,
      grants: filter,
    });

    if (assembled === undefined) continue;
    clients.push({
      id: source.id,
      provider: assembled.provider,
      models: assembled.models,
      projection: (model) => projectModel(source, model, now),
      nativeToolSearch: (model) => sourceTakesNativeToolSearch(config, source, model),
    });
  }

  return new RegistrySnapshot(
    new ModelRegistryIndex(clients, now),
    catalogs,
    config,
    now,
    sources,
    input.configVersion ?? 0,
    input.grants,
    filter,
  );
};

const fromPlane = <A>(what: string, read: () => Promise<A>) =>
  Effect.tryPromise({
    try: read,
    catch: (cause) =>
      new ModelRegistryError({
        message: `failed to read ${what} from ControlPlane`,
        cause,
      }),
  });

/**
 * Earliest future epoch ms at which a timed cooldown or quota projection on `sources` expires (`Infinity` when none is
 * pending). Reusing a cached `RegistrySnapshot` past this instant would keep showing an expired cooldown as active.
 */
const nextProjectionChangeAt = (sources: ReadonlyArray<ModelSource>, now: number): number => {
  let earliest = Number.POSITIVE_INFINITY;

  const consider = (deadline: number): void => {
    if (deadline > now && deadline < earliest) earliest = deadline;
  };

  for (const { state } of sources) {
    consider(state.nextRetryAfter);
    consider(state.quota.nextRecoverAt);

    for (const modelState of Object.values(state.modelStates)) {
      consider(modelState.nextRetryAfter);
      consider(modelState.quota.nextRecoverAt);
    }
  }

  return earliest;
};

interface CachedSnapshot {
  readonly snapshot: RegistrySnapshot;
  readonly registryVersion: number;
  readonly nextProjectionChangeAt: number;
  /** Epoch ms when `global` deployment settings (`models.catalog`) were last checked for non-global orgs. */
  readonly deploymentCheckedAt: number;
}

export class ModelRegistry extends Context.Service<
  ModelRegistry,
  {
    /** Current registry snapshot (cached for {@link SNAPSHOT_TTL_MS}). */
    readonly snapshot: Effect.Effect<
      RegistrySnapshot,
      ModelRegistryError | ConfigStoreError,
      ModelsEnv | CurrentOrg
    >;
    /**
     * A snapshot built right now from a freshly read config (the config reader's cache is dropped first), stored in
     * the cache. Unlike `snapshot` there is no stale fallback: a failure is reported. For admin views that must show an
     * edit made a moment ago.
     */
    readonly fresh: Effect.Effect<
      RegistrySnapshot,
      ModelRegistryError | ConfigStoreError,
      ModelsEnv | CurrentOrg
    >;
  }
>()("commissary/registry/ModelRegistry") {
  /** Needs `ConfigReader` and `CatalogStore`. */
  static readonly layer = Layer.effect(
    ModelRegistry,
    Effect.gen(function* () {
      const configReader = yield* ConfigReader;
      const catalogStore = yield* CatalogStore;
      // Snapshots per org: each org has its own credentials and config.
      const cache = yield* Ref.make<ReadonlyMap<OrgId, CachedSnapshot>>(new Map());

      const store = (org: OrgId, entry: CachedSnapshot) =>
        Ref.update(cache, (all) => new Map(all).set(org, entry));

      const refresh = (cached: CachedSnapshot | undefined) =>
        Effect.gen(function* () {
          const env = yield* ModelsEnv;
          const org = yield* CurrentOrg;
          const plane = yield* currentModelsControlPlane;

          // Cold start (or `fresh`): read config (warming `ConfigReader`) and registry inputs in parallel.
          if (cached === undefined) {
            const [{ config, version }, inputs] = yield* Effect.all(
              [
                configReader.get,
                fromPlane(
                  "model registry inputs",
                  async () => await plane.models().readModelRegistryInputs(undefined),
                ),
              ],
              { concurrency: "unbounded" },
            );

            if (inputs.unchanged) {
              return yield* new ModelRegistryError({
                message: "ControlPlane returned unchanged inputs without a prior version",
              });
            }

            const catalogs = yield* catalogStore.load(usesEmbeddedCatalog(config.models.catalog));
            const now = yield* Clock.currentTimeMillis;

            // Antigravity credentials serve the entitlements of their last `fetchAvailableModels` probe (KV).
            const enriched = yield* Effect.promise(() =>
              withAntigravityHints(orgKvOf(env, org), inputs.sources, now),
            );

            const built = buildSnapshot({
              sources: enriched,
              config,
              catalogs,
              now,
              configVersion: version,
              grants: inputs.grants,
            });

            return {
              snapshot: built,
              registryVersion: inputs.version,
              nextProjectionChangeAt: nextProjectionChangeAt(enriched, now),
              deploymentCheckedAt: now,
            } satisfies CachedSnapshot;
          }

          // Warm refresh (>5 s): check ControlPlane's monotonic `#registryVersion` in one lightweight RPC.
          const inputs = yield* fromPlane(
            "model registry inputs",
            async () => await plane.models().readModelRegistryInputs(cached.registryVersion),
          );

          if (inputs.unchanged) {
            let config = cached.snapshot.config;
            let deploymentCheckedAt = cached.deploymentCheckedAt;
            const checkNow = yield* Clock.currentTimeMillis;

            // Non-global orgs inherit `models.catalog` from `global`; re-check it at the catalog's 60 s cadence.
            if (org !== GLOBAL_ORG && checkNow - deploymentCheckedAt >= CATALOG_CACHE_TTL_MS) {
              const deployment = yield* configReader.get.pipe(
                Effect.provideService(CurrentOrg, GLOBAL_ORG),
              );

              config = withDeploymentSettings(config, deployment.config);
              deploymentCheckedAt = checkNow;
            }

            const catalogs = yield* catalogStore.load(usesEmbeddedCatalog(config.models.catalog));
            const now = yield* Clock.currentTimeMillis;

            // Check Antigravity hints only when the org has Antigravity credentials (hits 5-min in-memory cache).
            const antigravityIds = cached.snapshot.sources.flatMap((source) =>
              source.provider.trim().toLowerCase() === "antigravity" ? [source.id] : [],
            );

            let sources = cached.snapshot.sources;
            let hintsChanged = false;

            if (antigravityIds.length > 0) {
              const hints = yield* Effect.promise(() =>
                loadAntigravityHints(orgKvOf(env, org), antigravityIds, now),
              );

              for (const source of sources) {
                if (
                  source.provider.trim().toLowerCase() === "antigravity" &&
                  hints.get(source.id) !== source.antigravityHints
                ) {
                  hintsChanged = true;
                  break;
                }
              }

              if (hintsChanged) {
                sources = sources.map((source) => {
                  if (source.provider.trim().toLowerCase() !== "antigravity") return source;
                  const found = hints.get(source.id);

                  if (found === source.antigravityHints) return source;
                  const { antigravityHints: _old, ...base } = source;

                  return found === undefined ? base : { ...base, antigravityHints: found };
                });
              }
            }

            if (
              !hintsChanged &&
              config === cached.snapshot.config &&
              catalogs === cached.snapshot.catalogs &&
              now < cached.nextProjectionChangeAt
            ) {
              cached.snapshot.touch(now);

              return { ...cached, deploymentCheckedAt } satisfies CachedSnapshot;
            }

            const rebuilt = buildSnapshot({
              sources,
              config,
              catalogs,
              now,
              configVersion: cached.snapshot.configVersion,
              ...(cached.snapshot.grants === undefined ? {} : { grants: cached.snapshot.grants }),
            });

            return {
              snapshot: rebuilt,
              registryVersion: inputs.version,
              nextProjectionChangeAt: nextProjectionChangeAt(sources, now),
              deploymentCheckedAt,
            } satisfies CachedSnapshot;
          }

          // ControlPlane state changed: only re-fetch `Config` when `configVersion` actually moved.
          let config = cached.snapshot.config;
          let configVersion = cached.snapshot.configVersion;
          let deploymentCheckedAt = cached.deploymentCheckedAt;

          if (inputs.configVersion !== cached.snapshot.configVersion) {
            yield* configReader.invalidate;
            const latest = yield* configReader.get;
            config = latest.config;
            configVersion = latest.version;
            deploymentCheckedAt = yield* Clock.currentTimeMillis;
          }

          const catalogs = yield* catalogStore.load(usesEmbeddedCatalog(config.models.catalog));
          const now = yield* Clock.currentTimeMillis;

          const enriched = yield* Effect.promise(() =>
            withAntigravityHints(orgKvOf(env, org), inputs.sources, now),
          );

          const built = buildSnapshot({
            sources: enriched,
            config,
            catalogs,
            now,
            configVersion,
            grants: inputs.grants,
          });

          return {
            snapshot: built,
            registryVersion: inputs.version,
            nextProjectionChangeAt: nextProjectionChangeAt(enriched, now),
            deploymentCheckedAt,
          } satisfies CachedSnapshot;
        });

      const snapshot = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const org = yield* CurrentOrg;
        const cached = (yield* Ref.get(cache)).get(org);

        if (cached !== undefined && now - cached.snapshot.now < SNAPSHOT_TTL_MS)
          return cached.snapshot;
        const built = yield* refresh(cached).pipe(Effect.result);

        if (Result.isSuccess(built)) {
          yield* store(org, built.success);

          return built.success.snapshot;
        }

        // Stale-if-error, like the config reader: keep serving the previous registry while the DO is unreachable.
        if (cached !== undefined) {
          yield* Effect.logWarning(
            `model registry refresh failed, serving the previous snapshot: ${built.failure.message}`,
          );

          return cached.snapshot;
        }

        return yield* built.failure;
      });

      const fresh = Effect.gen(function* () {
        yield* configReader.invalidate;
        const built = yield* refresh(undefined);
        yield* store(yield* CurrentOrg, built);

        return built.snapshot;
      });

      return ModelRegistry.of({ snapshot, fresh });
    }),
  );
}
