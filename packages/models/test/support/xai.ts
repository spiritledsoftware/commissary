// Fixed test picker that serves credentials in order while honouring `excludedIds` and `pinnedId`.
import { Effect, Layer } from "effect";
import { ConfigReader } from "../../src/config/reader.ts";
import { ExecutionError } from "../../src/executor/errors.ts";
import {
  type AttemptResult,
  CredentialPicker,
  type CredentialSnapshot,
  type PickResult,
} from "../../src/executor/picker.ts";

export interface XaiPickerLog {
  readonly picks: Array<{
    readonly model: string;
    readonly pinnedId: string | undefined;
    readonly excluded: ReadonlyArray<string>;
  }>;
  readonly reports: Array<{
    readonly leaseId: string;
    readonly credentialId: string;
    readonly result: AttemptResult;
  }>;
  /** `hasAlternative` calls: what was excluded and how many attempts had been reported by then. */
  readonly probes?: Array<{ readonly excluded: ReadonlyArray<string>; readonly reported: number }>;
}

/** Serves `credentials` in order, honouring `excludedIds` and `pinnedId`. */
export const xaiPicker = (
  credentials: ReadonlyArray<CredentialSnapshot>,
  log: XaiPickerLog = { picks: [], reports: [] },
  /** `retryAfterMs`: the recovery time `planRetry` knows (the conductor turns it into a trusted `Retry-After`). */
  options: { readonly retryAfterMs?: number } = {},
): Layer.Layer<CredentialPicker, never, ConfigReader> =>
  Layer.succeed(
    CredentialPicker,
    CredentialPicker.of({
      pick: (request) =>
        Effect.suspend(() => {
          log.picks.push({
            model: request.model,
            pinnedId: request.pinnedId,
            excluded: [...(request.excludedIds ?? [])],
          });

          const credential = credentials.find(
            (candidate) =>
              !(request.excludedIds ?? []).includes(candidate.id) &&
              (request.pinnedId === undefined || candidate.id === request.pinnedId),
          );

          if (credential === undefined) {
            return Effect.fail(
              new ExecutionError({
                status: 503,
                code: "auth_not_found",
                message: "no auth available",
              }),
            );
          }

          const leaseId = `lease-${log.picks.length}`;

          return Effect.succeed({
            credential,
            leaseId,
            route: {
              requestedModel: request.model,
              routeModel: request.model,
              upstreamModels: [request.model],
              originalAlias: request.model,
              forceMapping: false,
              stateModel: request.model,
              pooled: false,
            },
            lease: {
              id: leaseId,
              credentialId: credential.id,
              credentialVersion: 1,
              provider: credential.provider,
              model: request.model,
              issuedAt: 0,
            },
          } satisfies PickResult);
        }),
      report: (lease, result) =>
        Effect.sync(
          () =>
            void log.reports.push({ leaseId: lease.id, credentialId: lease.credentialId, result }),
        ),
      planRetry: () =>
        Effect.succeed(
          options.retryAfterMs === undefined
            ? { retry: false }
            : { retry: false, retryAfterMs: options.retryAfterMs },
        ),
      hasAlternative: (request) =>
        Effect.sync(() => {
          log.probes?.push({
            excluded: [...(request.excludedIds ?? [])],
            reported: log.reports.length,
          });

          return credentials.some(
            (candidate) => !(request.excludedIds ?? []).includes(candidate.id),
          );
        }),
    }),
  );
