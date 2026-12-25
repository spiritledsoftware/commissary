/**
 * Claude session date pin: the `currentDate` of a cloaked session, kept byte-stable for 7 days.
 *
 * Go source: internal/runtime/executor/helps/claude_diagnostics.go (`PinClaudeSessionDate` with a positive retention,
 * `LookupClaudeSessionDatePin`), claude_executor_cloaking.go (`resolveClaudeSessionPinnedDate`). The date sits in the
 * first user message, so a re-anchored date changes the prefix of the whole conversation: Anthropic drops every earlier
 * signed thinking block (`prefix_binding_mismatch`) and the prompt cache misses (CLIProxyAPI #6682). The pin therefore
 * survives a credential switch and an idle gap, which the 1 h continuity entry (keyed by credential) cannot.
 *
 * Differences from Go (ARCHITECTURE.md, "Claude provider"):
 *  - The key is the org, the caller scope and the session, never the credential. Go keys it by session alone, which is
 *    safe on one tenant only: here a member who knows another member's session id could anchor its date.
 *  - The retention is 7 days, with no `session-date-pin-days` setting (the store caps TTLs at 7 days, so a knob could
 *    only shorten the pin or turn it off, and "off" is the bug).
 *  - The 7-day expiry is extended at most once a day instead of on every request: an anchored pin is immutable for its
 *    lifetime, so the default request backend keeps a bounded per-isolate `OrgCache` (keyed by `(org, addressName)`)
 *    until `stored.refreshedAt + 24h` (leaving >6 days before `SessionState` expiry). Warm turns hit isolate memory
 *    with 0 `SessionState` RPCs, and a refresh write happens about once a day per active session.
 */
import { Clock, Effect } from "effect";
import { makeOrgCache, type OrgId } from "@commissary/core";
import { isJsonObject, tryParseJson } from "@commissary/json";
import {
  addressName,
  type BackendResolver,
  bestEffort,
  fixedBackend,
  keepValue,
  makeMemoryBackend,
  optionalRequestOrg,
  putValue,
  resolveBackend,
  type SessionAddress,
  updateEntry,
} from "@commissary/state";

/** The `SessionState` store of Claude session date pins (also referenced by org-isolation tests). */
export const CLAUDE_DATE_PIN_STORE = "claude-date-pin";

const ENTRY_KEY = "date";

/** How long a pin outlives its last refresh (the store's longest TTL). */
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** A pin refreshed less than this long ago is not written again. */
const REFRESH_MS = 24 * 60 * 60 * 1000;

/** Bounded per-isolate pin cache capacity (fixed 48-byte `addressName` keys + short date strings => <1 MiB). */
const MAX_CACHED_PINS = 4096;

export interface DatePinStore {
  /**
   * The session's pinned date. The first request of a session anchors `candidate` (an earlier or concurrent anchor
   * wins); a stored pin is always returned, whatever `candidate` is. A backend failure returns `candidate`.
   */
  readonly resolve: (
    callerScope: string,
    sessionId: string,
    candidate: string,
  ) => Effect.Effect<string>;
}

export interface DatePinStoreOptions {
  /**
   * Enable the bounded per-isolate `OrgCache`. Defaults to `true` when `backend` is omitted (the default request
   * backend) and `false` when a custom `backend` is passed so test/custom backends are never bypassed unexpectedly.
   */
  readonly cache?: boolean;
}

interface Pin {
  readonly date: string;
  /** When the 7-day expiry was last extended (epoch milliseconds). */
  readonly refreshedAt: number;
}

/** Shared per-isolate cache for the default request backend, keyed by `(org, addressName(address))`. */
const isolatePinCache = makeOrgCache<Pin>(MAX_CACHED_PINS);

const isFresh = (pin: Pin, at: number): boolean =>
  at >= pin.refreshedAt && at - pin.refreshedAt < REFRESH_MS;

const parsePin = (text: string | undefined): Pin | undefined => {
  if (text === undefined) return undefined;
  const parsed = tryParseJson(text);

  if (!isJsonObject(parsed)) return undefined;
  const { date, refreshedAt } = parsed;

  return typeof date === "string" && date !== "" && typeof refreshedAt === "number"
    ? { date, refreshedAt }
    : undefined;
};

/** Drops every cached date pin of `org` in this isolate (called during org deletion). */
export const invalidateDatePinOrg = (org: OrgId): void => {
  isolatePinCache.deleteWhere((entryOrg) => entryOrg === org);
};

/** Clears the default isolate date-pin cache, for tests (`isolate: false`). */
export const resetDatePinCache = (): void => {
  isolatePinCache.clear();
};

/** Reads the default isolate cache without writing to `SessionState`, for cross-org isolation tests. */
export const peekDatePinCache = (
  callerScope: string,
  sessionId: string,
  now?: () => number,
): Effect.Effect<string | undefined> => {
  const session = sessionId.trim();

  if (session === "") return Effect.succeed(undefined);
  const address: SessionAddress = { store: CLAUDE_DATE_PIN_STORE, scope: callerScope, session };

  return Effect.gen(function* () {
    const at = now === undefined ? yield* Clock.currentTimeMillis : now();
    const org = yield* optionalRequestOrg;
    const cached = isolatePinCache.get(org, addressName(address));

    return cached !== undefined && isFresh(cached, at) ? cached.date : undefined;
  });
};

/** Store over the `SessionState` backend of the current request (Durable Object, or the per-isolate fallback). */
export const makeSessionStateDatePinStore = (
  backend?: BackendResolver,
  now?: () => number,
  options?: DatePinStoreOptions,
): DatePinStore => {
  const resolver = backend ?? resolveBackend();
  const useCache = options?.cache ?? backend === undefined;

  const cache = !useCache
    ? undefined
    : backend === undefined
      ? isolatePinCache
      : makeOrgCache<Pin>(MAX_CACHED_PINS);

  return {
    resolve: (callerScope, sessionId, candidate) => {
      const session = sessionId.trim();

      if (session === "" || candidate === "") return Effect.succeed(candidate);

      const address: SessionAddress = {
        store: CLAUDE_DATE_PIN_STORE,
        scope: callerScope,
        session,
      };

      return Effect.gen(function* () {
        const at = now === undefined ? yield* Clock.currentTimeMillis : now();
        const org = cache === undefined ? undefined : yield* optionalRequestOrg;
        const key = cache === undefined ? undefined : addressName(address);

        if (cache !== undefined && org !== undefined && key !== undefined) {
          const cached = cache.get(org, key);

          if (cached !== undefined && isFresh(cached, at)) return cached.date;
        }

        return yield* bestEffort(
          "claude date pin",
          candidate,
          Effect.gen(function* () {
            const state = yield* resolver;
            let pinned = candidate;
            let confirmed: Pin | undefined;
            let written: Pin | undefined;
            let kept = false;

            const outcome = yield* updateEntry(
              state,
              address,
              ENTRY_KEY,
              // No `slideTtl`: a read does not move the expiry, so a fresh pin costs one round trip and no write.
              { ttlMs: RETENTION_MS, maxEntries: 1 },
              (current) => {
                const stored = parsePin(current);

                // First anchor; a concurrent first request that wins the compare-and-swap hands over its pin instead.
                if (stored === undefined) {
                  confirmed = undefined;
                  written = { date: candidate, refreshedAt: at };
                  kept = false;
                  pinned = candidate;

                  return putValue(JSON.stringify(written));
                }

                confirmed = stored;
                pinned = stored.date;

                if (at - stored.refreshedAt < REFRESH_MS) {
                  written = undefined;
                  kept = true;

                  return keepValue;
                }

                written = { date: stored.date, refreshedAt: at };
                kept = false;

                return putValue(JSON.stringify(written));
              },
            );

            if (cache !== undefined && org !== undefined && key !== undefined) {
              const toCache = outcome.applied ? written : kept ? confirmed : undefined;

              if (outcome.generation > 0 && toCache !== undefined && isFresh(toCache, at))
                cache.set(org, key, toCache);
            }

            return pinned;
          }),
        );
      });
    },
  };
};

/** In-memory store for tests (`now` is injectable). */
export const makeMemoryDatePinStore = (now?: () => number): DatePinStore =>
  makeSessionStateDatePinStore(fixedBackend(makeMemoryBackend(now)), now);
