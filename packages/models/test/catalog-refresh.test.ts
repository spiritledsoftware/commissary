// Conditional GET (ETag / Last-Modified -> 304 Not Modified) and 12 h cron age gate for `refreshNow` (COM-18).
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { ModelsEnv } from "../src/env.ts";
import { deploymentKvOf } from "../src/kv.ts";
import { embeddedModelsDev } from "../src/registry/catalog.ts";
import {
  CATALOG_KEYS,
  CatalogStore,
  readRefreshStatus,
  writeRefreshStatus,
} from "../src/registry/catalog-store.ts";
import { trimModelsDev } from "../src/registry/models-dev.ts";
import { CRON_REFRESH_MIN_AGE_MS, MODELS_DEV_URL, refreshNow } from "../src/registry/refresh.ts";

const T0 = Date.UTC(2026, 6, 1, 0, 0, 0);

const CATALOG_JSON = JSON.stringify(embeddedModelsDev());

const ETAG = '"models-dev-v1"';

const LAST_MODIFIED = "Wed, 01 Jul 2026 00:00:00 GMT";

interface RecordedRequest {
  readonly url: string;
  readonly ifNoneMatch: string | undefined;
  readonly ifModifiedSince: string | undefined;
}

const makeHttpClient = (respond: (req: RecordedRequest) => Response) => {
  const requests: Array<RecordedRequest> = [];

  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      const record: RecordedRequest = {
        url: url.toString(),
        ifNoneMatch: request.headers["if-none-match"],
        ifModifiedSince: request.headers["if-modified-since"],
      };

      requests.push(record);

      return HttpClientResponse.fromWeb(request, respond(record));
    }),
  );

  return { client, requests };
};

beforeEach(async () => {
  const kv = deploymentKvOf(env);
  await kv.delete(CATALOG_KEYS.modelsDev);
  await kv.delete(CATALOG_KEYS.status);
});

describe("model catalog refresh ETag / 304 and cron age gate", () => {
  it.effect("sends conditional headers on repeat refresh and parses 0 bytes on 304", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      let trimCalls = 0;
      let bytesParsed = 0;

      const spyTrim: typeof trimModelsDev = (text) => {
        trimCalls += 1;
        bytesParsed += text.length;

        return trimModelsDev(text);
      };

      const { client, requests } = makeHttpClient((req) => {
        if (req.ifNoneMatch === ETAG)
          // Omit Last-Modified on 304 to verify the stored validator is preserved.
          return new Response(null, { status: 304, headers: { etag: ETAG } });

        return new Response(CATALOG_JSON, {
          status: 200,
          headers: {
            "content-type": "application/json",
            etag: ETAG,
            "last-modified": LAST_MODIFIED,
          },
        });
      });

      const run = (trigger: "cron" | "panel") =>
        refreshNow("", trigger, spyTrim).pipe(
          Effect.provide(CatalogStore.layer),
          Effect.provideService(ModelsEnv, env),
          Effect.provideService(HttpClient.HttpClient, client),
        );

      const first = yield* run("cron");
      expect(first.status).toBe("updated");
      expect(first.source).toBe(MODELS_DEV_URL);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.ifNoneMatch).toBeUndefined();
      expect(requests[0]?.ifModifiedSince).toBeUndefined();
      expect(trimCalls).toBe(1);
      expect(bytesParsed).toBe(CATALOG_JSON.length);

      const statusAfterFirst = yield* Effect.promise(() => readRefreshStatus(deploymentKvOf(env)));
      expect(statusAfterFirst).toEqual({
        attemptedAt: T0,
        status: "updated",
        refreshedAt: T0,
        etag: ETAG,
        lastModified: LAST_MODIFIED,
      });

      // Advance past the 12 h cron gate and refresh again -> 304 Not Modified.
      const t2 = T0 + CRON_REFRESH_MIN_AGE_MS;
      yield* TestClock.setTime(t2);
      trimCalls = 0;
      bytesParsed = 0;

      const second = yield* run("cron");
      expect(second).toEqual({ status: "unchanged", source: MODELS_DEV_URL });
      expect(requests).toHaveLength(2);
      expect(requests[1]?.ifNoneMatch).toBe(ETAG);
      expect(requests[1]?.ifModifiedSince).toBe(LAST_MODIFIED);
      expect(trimCalls).toBe(0);
      expect(bytesParsed).toBe(0);

      const statusAfter304 = yield* Effect.promise(() => readRefreshStatus(deploymentKvOf(env)));
      expect(statusAfter304).toEqual({
        attemptedAt: t2,
        status: "unchanged",
        refreshedAt: t2,
        etag: ETAG,
        lastModified: LAST_MODIFIED,
      });
    }),
  );

  it.effect(
    "skips cron fetches within 12 h of refreshedAt while manual panel refresh checks immediately",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(T0);
        let trimCalls = 0;

        const spyTrim: typeof trimModelsDev = (text) => {
          trimCalls += 1;

          return trimModelsDev(text);
        };

        const { client, requests } = makeHttpClient((req) =>
          req.ifNoneMatch === ETAG
            ? new Response(null, { status: 304, headers: { etag: ETAG } })
            : new Response(CATALOG_JSON, {
                status: 200,
                headers: { etag: ETAG, "last-modified": LAST_MODIFIED },
              }),
        );

        const run = (trigger: "cron" | "panel") =>
          refreshNow("", trigger, spyTrim).pipe(
            Effect.provide(CatalogStore.layer),
            Effect.provideService(ModelsEnv, env),
            Effect.provideService(HttpClient.HttpClient, client),
          );

        // Seed at T0.
        expect((yield* run("cron")).status).toBe("updated");
        expect(requests).toHaveLength(1);
        expect(trimCalls).toBe(1);

        // Cron runs at +3 h, +6 h, +9 h: all skipped (0 fetches, 0 parses).
        for (const hours of [3, 6, 9]) {
          yield* TestClock.setTime(T0 + hours * 60 * 60_000);
          const skipped = yield* run("cron");
          expect(skipped).toEqual({ status: "skipped", source: MODELS_DEV_URL });
        }

        expect(requests).toHaveLength(1);
        expect(trimCalls).toBe(1);

        // Manual panel refresh at +9 h still checks upstream immediately with conditional headers.
        const panel = yield* run("panel");
        expect(panel).toEqual({ status: "unchanged", source: MODELS_DEV_URL });
        expect(requests).toHaveLength(2);
        expect(requests[1]?.ifNoneMatch).toBe(ETAG);
        expect(requests[1]?.ifModifiedSince).toBe(LAST_MODIFIED);
        expect(trimCalls).toBe(1);

        // Next cron at +12 h (3 h after panel refresh) is within 12 h of the panel's refreshedAt -> skipped.
        yield* TestClock.setTime(T0 + 12 * 60 * 60_000);
        expect((yield* run("cron")).status).toBe("skipped");
        expect(requests).toHaveLength(2);

        // Once 12 h passes after the panel refresh (+21 h), cron resumes conditional GET.
        yield* TestClock.setTime(T0 + 21 * 60 * 60_000);
        expect((yield* run("cron")).status).toBe("unchanged");
        expect(requests).toHaveLength(3);
        expect(trimCalls).toBe(1);
      }),
  );

  it.effect(
    "reads legacy status records without validators and skips conditional headers when no catalog is stored",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(T0);
        const kv = deploymentKvOf(env);

        // Legacy record without etag / last_modified and no stored catalog in KV.
        yield* Effect.promise(() =>
          kv.put(
            CATALOG_KEYS.status,
            JSON.stringify({ attempted_at: T0, status: "updated", refreshed_at: T0 }),
          ),
        );
        const legacy = yield* Effect.promise(() => readRefreshStatus(kv));
        expect(legacy).toEqual({ attemptedAt: T0, status: "updated", refreshedAt: T0 });

        // Even with etag + fresh refreshedAt in status, missing CATALOG_KEYS.modelsDev must fetch without conditional headers.
        yield* Effect.promise(() =>
          writeRefreshStatus(kv, {
            attemptedAt: T0,
            status: "updated",
            refreshedAt: T0,
            etag: ETAG,
            lastModified: LAST_MODIFIED,
          }),
        );

        const { client, requests } = makeHttpClient(
          () =>
            new Response(CATALOG_JSON, {
              status: 200,
              headers: { etag: '"fresh-v2"' },
            }),
        );

        yield* TestClock.setTime(T0 + 60_000);

        const outcome = yield* refreshNow("", "cron").pipe(
          Effect.provide(CatalogStore.layer),
          Effect.provideService(ModelsEnv, env),
          Effect.provideService(HttpClient.HttpClient, client),
        );

        expect(outcome.status).toBe("updated");
        expect(requests).toHaveLength(1);
        expect(requests[0]?.ifNoneMatch).toBeUndefined();
        expect(requests[0]?.ifModifiedSince).toBeUndefined();
      }),
  );
});
