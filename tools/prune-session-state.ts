#!/usr/bin/env node
/**
 * Backfill-prunes stale/orphaned `SessionState` Durable Objects in a deployed self-hosted Commissary stage.
 *
 * Enumerates Durable Object IDs in the `SessionState` namespace via the Cloudflare REST API
 * (`GET /accounts/:accountId/workers/durable_objects/namespaces/:namespaceId/objects`), filters to objects with
 * `hasStoredData: true`, and sends batches of hex IDs to `POST /v9/management/platform/session-state/prune` on the
 * Commissary app Worker. That endpoint calls `SessionState.prune(now)` on each instance, which only deletes expired
 * or already-empty objects (`deleteAlarm()` + `deleteAll()` without recreating tables) and preserves live sessions.
 *
 * Usage:
 *   CLOUDFLARE_API_TOKEN=… \
 *   CLOUDFLARE_ACCOUNT_ID=… \
 *   DO_NAMESPACE_ID=… \
 *   COMMISSARY_BASE_URL=https://commissary.example.com \
 *   CF_ACCESS_CLIENT_ID=… \
 *   CF_ACCESS_CLIENT_SECRET=… \
 *   node tools/prune-session-state.ts [--dry-run] [--batch-size 50] [--concurrency 4] [--max-objects N] [--cursor C]
 *
 * Alternatively, pass `CF_ACCESS_JWT` (from `cloudflared access token -app=https://<app host>`, sent in
 * `cf-access-token` per `docs/ACCESS.md`) instead of `CF_ACCESS_CLIENT_ID`/`SECRET`.
 */
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Option, Schema } from "effect";

const CfObjectEntry = Schema.Struct({
  id: Schema.String,
  hasStoredData: Schema.Boolean,
});

const CfListResponse = Schema.Struct({
  success: Schema.Boolean,
  result: Schema.optional(Schema.Array(CfObjectEntry)),
  result_info: Schema.optional(
    Schema.Struct({
      cursor: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
});

const PruneReply = Schema.Struct({
  checked: Schema.Finite,
  deleted: Schema.Finite,
  active: Schema.Finite,
  failed: Schema.Finite,
  bytes_reclaimed: Schema.Finite,
  failed_ids: Schema.Array(Schema.String),
});

type CfObjectEntry = typeof CfObjectEntry.Type;

type PruneReply = typeof PruneReply.Type;

const decodeCfList = Schema.decodeUnknownOption(CfListResponse);

const decodePruneReply = Schema.decodeUnknownOption(PruneReply);

const CF_API_BASE = "https://api.cloudflare.com/client/v4";

/** Cloudflare's Durable Objects list endpoint enforces `10 <= limit <= 10000`. */
const MIN_PAGE_LIMIT = 10;

const PAGE_LIMIT = 1000;

const MAX_RETRIES = 4;

const DIGITS_ONLY = /^\d+$/;

const formatMiB = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(2);

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const positiveInt = (
  raw: string | undefined,
  fallback: number,
  max: number,
  name: string,
): number => {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();

  if (!DIGITS_ONLY.test(trimmed))
    throw new Error(`${name} must be an integer between 1 and ${max}`);
  const parsed = Number.parseInt(trimmed, 10);

  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max)
    throw new Error(`${name} must be an integer between 1 and ${max}`);

  return parsed;
};

const chunk = <T>(items: ReadonlyArray<T>, size: number): ReadonlyArray<ReadonlyArray<T>> => {
  const out: ReadonlyArray<T>[] = [];

  for (let index = 0; index < items.length; index += size)
    out.push(items.slice(index, index + size));

  return out;
};

const runWithConcurrency = async <T, R>(
  items: ReadonlyArray<T>,
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> => {
  const results: R[] = [];
  let nextIndex = 0;

  const runner = async (): Promise<void> => {
    for (;;) {
      const current = nextIndex++;

      if (current >= items.length) return;
      const item = items[current];

      if (item !== undefined) results.push(await worker(item));
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => runner()));

  return results;
};

export interface PruneSweepOptions {
  readonly accountId: string;
  readonly namespaceId: string;
  readonly cfToken: string;
  readonly dryRun: boolean;
  readonly baseUrl: string;
  readonly accessClientId?: string;
  readonly accessClientSecret?: string;
  readonly accessJwt?: string;
  readonly batchSize?: number;
  readonly concurrency?: number;
  readonly maxObjects?: number;
  readonly cursor?: string | undefined;
  readonly fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  readonly sleepImpl?: (ms: number) => Promise<void>;
  readonly log?: (line: string) => void;
}

export interface PruneSweepSummary {
  readonly pages: number;
  readonly listed: number;
  readonly withStoredData: number;
  readonly checked: number;
  readonly deleted: number;
  readonly active: number;
  readonly failed: number;
  readonly failedIds: ReadonlyArray<string>;
  readonly bytesReclaimed: number;
  readonly nextCursor?: string;
}

interface PageResult {
  readonly objects: ReadonlyArray<CfObjectEntry>;
  readonly nextCursor?: string;
}

export const pruneSessionState = async (options: PruneSweepOptions): Promise<PruneSweepSummary> => {
  const fetchFn = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const sleepFn = options.sleepImpl ?? defaultSleep;
  const log = options.log ?? ((line) => process.stdout.write(`${line}\n`));

  const batchSize = options.batchSize ?? 50;
  const concurrency = options.concurrency ?? 4;
  const maxObjects = options.maxObjects ?? Number.POSITIVE_INFINITY;
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const accessJwt = (options.accessJwt ?? "").trim();
  const accessClientId = (options.accessClientId ?? "").trim();
  const accessClientSecret = (options.accessClientSecret ?? "").trim();

  const fetchWithRetry = async (url: string, init: RequestInit): Promise<Response> => {
    let attempt = 0;

    for (;;) {
      attempt++;
      let response: Response;

      try {
        response = await fetchFn(url, init);
      } catch (error) {
        if (attempt >= MAX_RETRIES) throw error;
        await sleepFn(Math.min(10_000, 500 * 2 ** (attempt - 1)));
        continue;
      }

      if (response.status !== 429 && response.status < 500) return response;

      if (attempt >= MAX_RETRIES) return response;

      const retryAfter = Number.parseFloat(response.headers.get("retry-after") ?? "");

      const delayMs =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(30_000, Math.ceil(retryAfter * 1000))
          : Math.min(10_000, 500 * 2 ** (attempt - 1));

      await response.body?.cancel();
      await sleepFn(delayMs);
    }
  };

  const listPage = async (cursor: string | undefined, limit: number): Promise<PageResult> => {
    const params = new URLSearchParams({ limit: String(limit) });

    if (cursor !== undefined && cursor !== "") params.set("cursor", cursor);

    const url = `${CF_API_BASE}/accounts/${encodeURIComponent(options.accountId)}/workers/durable_objects/namespaces/${encodeURIComponent(options.namespaceId)}/objects?${params.toString()}`;

    const response = await fetchWithRetry(url, {
      headers: {
        Authorization: `Bearer ${options.cfToken}`,
        Accept: "application/json",
      },
    });

    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Cloudflare API list failed (${response.status})`);
    }

    const parsed = decodeCfList(await response.json());

    if (Option.isNone(parsed) || !parsed.value.success || parsed.value.result === undefined) {
      throw new Error("Cloudflare API returned an unexpected Durable Objects list payload");
    }

    const nextCursor = parsed.value.result_info?.cursor;

    if (nextCursor !== undefined && nextCursor !== null && nextCursor !== "")
      return { objects: parsed.value.result, nextCursor };

    return { objects: parsed.value.result };
  };

  const pruneBatch = async (ids: ReadonlyArray<string>): Promise<PruneReply> => {
    const headers = new Headers({
      "Content-Type": "application/json",
      Accept: "application/json",
    });

    if (accessJwt !== "") {
      headers.set("cf-access-token", accessJwt);
    } else {
      headers.set("CF-Access-Client-Id", accessClientId);
      headers.set("CF-Access-Client-Secret", accessClientSecret);
    }

    const response = await fetchWithRetry(`${baseUrl}/v9/management/platform/session-state/prune`, {
      method: "POST",
      headers,
      redirect: "manual",
      body: JSON.stringify({ ids }),
    });

    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Prune endpoint failed (${response.status})`);
    }

    const parsed = decodePruneReply(await response.json());

    if (Option.isNone(parsed)) throw new Error("Prune endpoint returned an unexpected JSON shape");

    return parsed.value;
  };

  let cursor = options.cursor;
  let pages = 0;
  let listed = 0;
  let withStoredData = 0;
  let checked = 0;
  let deleted = 0;
  let active = 0;
  let failed = 0;
  const failedIds: string[] = [];
  let bytesReclaimed = 0;
  let lastNextCursor: string | undefined;

  for (;;) {
    const remainingCap = maxObjects - withStoredData;

    if (remainingCap <= 0) break;

    // Cloudflare rejects `limit < 10`. Cap above that minimum to the remaining `--max-objects` budget; if a final
    // page still exceeds `remainingCap` (only possible when `remainingCap < 10`), trim `storedIds` and omit
    // `nextCursor` so resuming never skips unprocessed entries on that page.
    const pageLimit = Number.isFinite(remainingCap)
      ? Math.min(PAGE_LIMIT, Math.max(MIN_PAGE_LIMIT, Math.trunc(remainingCap)))
      : PAGE_LIMIT;

    const page = await listPage(cursor, pageLimit);
    pages++;
    listed += page.objects.length;

    const allStoredIds: string[] = [];

    for (const entry of page.objects) {
      if (entry.hasStoredData) allStoredIds.push(entry.id);
    }

    const truncatedPage = allStoredIds.length > remainingCap;
    const storedIds = truncatedPage ? allStoredIds.slice(0, remainingCap) : allStoredIds;
    withStoredData += storedIds.length;

    if (!options.dryRun && storedIds.length > 0) {
      const batches = chunk(storedIds, batchSize);
      const replies = await runWithConcurrency(batches, concurrency, pruneBatch);

      for (const reply of replies) {
        checked += reply.checked;
        deleted += reply.deleted;
        active += reply.active;
        failed += reply.failed;
        bytesReclaimed += reply.bytes_reclaimed;

        for (const id of reply.failed_ids) failedIds.push(id);
      }
    }

    lastNextCursor = truncatedPage ? undefined : page.nextCursor;

    log(
      `page=${pages} listed=${listed} stored=${withStoredData}` +
        (options.dryRun
          ? ""
          : ` checked=${checked} deleted=${deleted} active=${active} failed=${failed} reclaimed=${formatMiB(bytesReclaimed)}MiB`) +
        (lastNextCursor === undefined ? "" : ` nextCursor=${lastNextCursor}`),
    );

    if (
      truncatedPage ||
      page.nextCursor === undefined ||
      page.objects.length === 0 ||
      withStoredData >= maxObjects
    )
      break;
    cursor = page.nextCursor;
  }

  log(
    `done (${options.dryRun ? "dry-run" : "prune"}): pages=${pages} listed=${listed} withStoredData=${withStoredData}` +
      (options.dryRun
        ? ""
        : ` checked=${checked} deleted=${deleted} active=${active} failed=${failed} bytesReclaimed=${bytesReclaimed} (${formatMiB(bytesReclaimed)} MiB)`),
  );

  if (failedIds.length > 0) log(`failedIds (${failedIds.length}): ${failedIds.join(",")}`);

  const summary: PruneSweepSummary = {
    pages,
    listed,
    withStoredData,
    checked,
    deleted,
    active,
    failed,
    failedIds,
    bytesReclaimed,
  };

  return lastNextCursor === undefined ? summary : { ...summary, nextCursor: lastNextCursor };
};

const printHelp = (): void => {
  process.stdout.write(
    [
      "Usage: node tools/prune-session-state.ts [options]",
      "",
      "Options:",
      "  --dry-run            List and count objects without pruning",
      "  --account-id <id>    Cloudflare account ID (or CLOUDFLARE_ACCOUNT_ID)",
      "  --namespace-id <id>  Durable Object namespace ID (or DO_NAMESPACE_ID)",
      "  --base-url <url>     Commissary app Worker base URL (or COMMISSARY_BASE_URL)",
      "  --batch-size <n>     IDs per prune request, 1..100 (default: 50)",
      "  --concurrency <n>    Concurrent prune requests per page, 1..10 (default: 4)",
      "  --max-objects <n>    Stop after processing N stored objects (optional canary cap)",
      "  --cursor <cursor>    Resume pagination from a previous cursor",
      "",
      "Environment:",
      "  CLOUDFLARE_API_TOKEN                         Required (Workers Scripts: Read)",
      "  CF_ACCESS_CLIENT_ID + CF_ACCESS_CLIENT_SECRET  Platform-admin Access service token",
      "  CF_ACCESS_JWT                                Alternative: cloudflared access token (cf-access-token)",
      "",
    ].join("\n"),
  );
};

const main = async (): Promise<void> => {
  const { values } = parseArgs({
    options: {
      "dry-run": { type: "boolean", default: false },
      "account-id": { type: "string" },
      "namespace-id": { type: "string" },
      "base-url": { type: "string" },
      "batch-size": { type: "string" },
      concurrency: { type: "string" },
      "max-objects": { type: "string" },
      cursor: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    printHelp();

    return;
  }

  const dryRun = values["dry-run"];
  const accountId = (values["account-id"] ?? process.env["CLOUDFLARE_ACCOUNT_ID"] ?? "").trim();
  const namespaceId = (values["namespace-id"] ?? process.env["DO_NAMESPACE_ID"] ?? "").trim();
  const baseUrl = (values["base-url"] ?? process.env["COMMISSARY_BASE_URL"] ?? "").trim();
  const cfToken = (process.env["CLOUDFLARE_API_TOKEN"] ?? "").trim();
  const accessClientId = (process.env["CF_ACCESS_CLIENT_ID"] ?? "").trim();
  const accessClientSecret = (process.env["CF_ACCESS_CLIENT_SECRET"] ?? "").trim();
  const accessJwt = (process.env["CF_ACCESS_JWT"] ?? "").trim();

  const batchSize = positiveInt(values["batch-size"], 50, 100, "--batch-size");
  const concurrency = positiveInt(values.concurrency, 4, 10, "--concurrency");

  const maxObjects =
    values["max-objects"] === undefined
      ? Number.POSITIVE_INFINITY
      : positiveInt(values["max-objects"], 0, 10_000_000, "--max-objects");

  if (cfToken === "") throw new Error("CLOUDFLARE_API_TOKEN is required");

  if (accountId === "") throw new Error("--account-id or CLOUDFLARE_ACCOUNT_ID is required");

  if (namespaceId === "") throw new Error("--namespace-id or DO_NAMESPACE_ID is required");

  if (!dryRun) {
    if (baseUrl === "") throw new Error("--base-url or COMMISSARY_BASE_URL is required");

    if (accessJwt === "" && (accessClientId === "" || accessClientSecret === "")) {
      throw new Error(
        "CF_ACCESS_CLIENT_ID + CF_ACCESS_CLIENT_SECRET or CF_ACCESS_JWT is required when not running --dry-run",
      );
    }
  }

  const summary = await pruneSessionState({
    accountId,
    namespaceId,
    cfToken,
    dryRun,
    baseUrl,
    accessClientId,
    accessClientSecret,
    accessJwt,
    batchSize,
    concurrency,
    maxObjects,
    cursor: values.cursor,
  });

  if (summary.failed > 0) process.exitCode = 1;
};

const isDirectEntry =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectEntry) await main();
