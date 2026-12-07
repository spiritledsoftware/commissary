/**
 * `POST /v9/management/platform/session-state/prune`: platform-admin maintenance route that safely sweeps a batch of
 * `SessionState` Durable Object IDs (`SessionState.prune`).
 *
 * Only expired or already-empty instances are deleted (`deleteAlarm()` + `deleteAll()`); instances that still hold live
 * unexpired entries are preserved and have their expiry alarm verified. Paired with `tools/prune-session-state.ts` for
 * backfill-pruning orphaned objects enumerated via the Cloudflare Durable Objects API.
 */
import { Clock, Effect, Option, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { AccessPrincipal } from "@commissary/auth";
import { handled, jsonReply, replyError } from "@commissary/core";
import { bodyObject, StateEnv } from "@commissary/state";

const BASE = "/v9/management/platform/session-state";

/** Most Durable Object IDs accepted in one prune request (keeps well below Worker subrequest limits). */
export const MAX_PRUNE_BATCH = 100;

const PRUNE_CONCURRENCY = 20;

const HexObjectId = Schema.String.pipe(Schema.check(Schema.isPattern(/^[0-9a-f]{64}$/)));

const PruneBody = Schema.Struct({
  ids: Schema.Array(HexObjectId).pipe(Schema.check(Schema.isMaxLength(MAX_PRUNE_BATCH))),
});

const decodePruneBody = Schema.decodeUnknownOption(PruneBody);

const prune = Effect.gen(function* () {
  const identity = yield* AccessPrincipal;

  if (!identity.platformAdmin)
    return yield* replyError(403, "platform_admin_required", {
      message: "only a platform admin can prune SessionState instances",
    });

  const raw = yield* bodyObject;
  const decoded = decodePruneBody(raw, { onExcessProperty: "error" });

  if (Option.isNone(decoded))
    return yield* replyError(422, "invalid_body", {
      message: `ids must be an array of at most ${MAX_PRUNE_BATCH} 64-character lowercase hex Durable Object IDs`,
    });

  const uniqueIds = [...new Set(decoded.value.ids)];

  const state = yield* StateEnv;
  const now = yield* Clock.currentTimeMillis;

  let deleted = 0;
  let active = 0;
  let bytesReclaimed = 0;
  const failedIds: string[] = [];

  if (uniqueIds.length > 0) {
    yield* Effect.forEach(
      uniqueIds,
      (id) =>
        Effect.tryPromise({
          try: async () => {
            const objectId = state.SESSION_STATE.idFromString(id);

            return await state.SESSION_STATE.get(objectId).prune(now);
          },
          catch: (cause) => ({
            id,
            reason: cause instanceof Error ? cause.message : String(cause),
          }),
        }).pipe(
          Effect.matchEffect({
            onSuccess: (outcome) =>
              Effect.sync(() => {
                if (outcome.deleted) {
                  deleted++;
                  bytesReclaimed += outcome.bytesBefore;
                } else {
                  active++;
                }
              }),
            onFailure: ({ id: failedId, reason }) =>
              Effect.logWarning(`session-state prune failed for ${failedId}: ${reason}`).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    failedIds.push(failedId);
                  }),
                ),
              ),
          }),
        ),
      { concurrency: PRUNE_CONCURRENCY, discard: true },
    );
  }

  return jsonReply(200, {
    checked: uniqueIds.length,
    deleted,
    active,
    failed: failedIds.length,
    bytes_reclaimed: bytesReclaimed,
    failed_ids: failedIds,
  });
});

export const sessionStateRoutes = [HttpRouter.route("POST", `${BASE}/prune`, handled(prune))];
