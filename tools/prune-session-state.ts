#!/usr/bin/env node
/**
 * Backfill-prunes stale/orphaned `SessionState` Durable Objects in a deployed Commissary stage.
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
 *   DO_NAMESPACE_ID=50a5e11e265e4f4da70f63cf737a0113 \
 *   COMMISSARY_BASE_URL=https://commissary.example.com \
 *   CF_ACCESS_CLIENT_ID=… \
 *   CF_ACCESS_CLIENT_SECRET=… \
 *   node tools/prune-session-state.ts [--dry-run] [--batch-size 50] [--concurrency 4] [--max-objects N] [--cursor C]
 *
 * Alternatively, pass `CF_ACCESS_JWT` (from `cloudflared access token`) instead of `CF_ACCESS_CLIENT_ID`/`SECRET`.
 */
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
      cursor: Schema.optional(Schema.String),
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

const PAGE_LIMIT = 1000;

const MAX_RETRIES = 4;

const sleep = (ms: number): Promise<void> =>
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
  const parsed = Number.parseInt(raw, 10);

  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max)
    throw new Error(`${name} must be an integer between 1 and ${max}`);

  return parsed;
};

const fetchWithRetry = async (url: string, init: RequestInit): Promise<Response> => {
  let attempt = 0;

  for (;;) {
    attempt++;
    const response = await fetch(url, init);

    if (response.status !== 429 && response.status < 500) return response;

    if (attempt >= MAX_RETRIES) return response;

    const retryAfter = Number.parseFloat(response.headers.get("retry-after") ?? "");

    const delayMs =
      Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(30_000, Math.ceil(retryAfter * 1000))
        : Math.min(10_000, 500 * 2 ** (attempt - 1));

    await response.body?.cancel();
    await sleep(delayMs);
  }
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
      "  CF_ACCESS_JWT                                Alternative: platform-admin Access JWT",
      "",
    ].join("\n"),
  );
};

interface PageResult {
  readonly objects: ReadonlyArray<CfObjectEntry>;
  readonly nextCursor?: string;
}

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

  const baseUrl = (values["base-url"] ?? process.env["COMMISSARY_BASE_URL"] ?? "")
    .trim()
    .replace(/\/+$/, "");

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

  const listPage = async (cursor: string | undefined): Promise<PageResult> => {
    const params = new URLSearchParams({ limit: String(PAGE_LIMIT) });

    if (cursor !== undefined && cursor !== "") params.set("cursor", cursor);

    const url = `${CF_API_BASE}/accounts/${encodeURIComponent(accountId)}/workers/durable_objects/namespaces/${encodeURIComponent(namespaceId)}/objects?${params.toString()}`;

    const response = await fetchWithRetry(url, {
      headers: {
        Authorization: `Bearer ${cfToken}`,
        Accept: "application/json",
      },
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Cloudflare API list failed (${response.status}): ${text.slice(0, 400)}`);
    }

    const parsed = decodeCfList(await response.json());

    if (Option.isNone(parsed) || !parsed.value.success || parsed.value.result === undefined) {
      throw new Error("Cloudflare API returned an unexpected Durable Objects list payload");
    }

    const nextCursor = parsed.value.result_info?.cursor;

    if (nextCursor !== undefined && nextCursor !== "")
      return { objects: parsed.value.result, nextCursor };

    return { objects: parsed.value.result };
  };

  const pruneBatch = async (ids: ReadonlyArray<string>): Promise<PruneReply> => {
    const headers = new Headers({
      "Content-Type": "application/json",
      Accept: "application/json",
    });

    if (accessJwt !== "") {
      headers.set("Cf-Access-Jwt-Assertion", accessJwt);
    } else {
      headers.set("CF-Access-Client-Id", accessClientId);
      headers.set("CF-Access-Client-Secret", accessClientSecret);
    }

    const response = await fetchWithRetry(`${baseUrl}/v9/management/platform/session-state/prune`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ids }),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Prune endpoint failed (${response.status}): ${text.slice(0, 400)}`);
    }

    const parsed = decodePruneReply(await response.json());

    if (Option.isNone(parsed)) throw new Error("Prune endpoint returned an unexpected JSON shape");

    return parsed.value;
  };

  let cursor = values.cursor;
  let pages = 0;
  let totalListed = 0;
  let totalWithStoredData = 0;
  let totalChecked = 0;
  let totalDeleted = 0;
  let totalActive = 0;
  let totalFailed = 0;
  let totalBytesReclaimed = 0;

  for (;;) {
    const page = await listPage(cursor);
    pages++;
    totalListed += page.objects.length;

    let storedIds = page.objects.filter((entry) => entry.hasStoredData).map((entry) => entry.id);
    const remainingCap = maxObjects - totalWithStoredData;

    if (storedIds.length > remainingCap) storedIds = storedIds.slice(0, remainingCap);
    totalWithStoredData += storedIds.length;

    if (!dryRun && storedIds.length > 0) {
      const batches = chunk(storedIds, batchSize);
      const replies = await runWithConcurrency(batches, concurrency, pruneBatch);

      for (const reply of replies) {
        totalChecked += reply.checked;
        totalDeleted += reply.deleted;
        totalActive += reply.active;
        totalFailed += reply.failed;
        totalBytesReclaimed += reply.bytes_reclaimed;
      }
    }

    const mib = (totalBytesReclaimed / (1024 * 1024)).toFixed(2);

    process.stdout.write(
      `page=${pages} listed=${totalListed} stored=${totalWithStoredData}` +
        (dryRun
          ? ""
          : ` checked=${totalChecked} deleted=${totalDeleted} active=${totalActive} failed=${totalFailed} reclaimed=${mib}MiB`) +
        (page.nextCursor === undefined ? "" : ` nextCursor=${page.nextCursor}`) +
        "\n",
    );

    if (
      page.nextCursor === undefined ||
      page.objects.length === 0 ||
      totalWithStoredData >= maxObjects
    )
      break;
    cursor = page.nextCursor;
  }

  const finalMiB = (totalBytesReclaimed / (1024 * 1024)).toFixed(2);

  process.stdout.write(
    `done (${dryRun ? "dry-run" : "prune"}): pages=${pages} listed=${totalListed} withStoredData=${totalWithStoredData}` +
      (dryRun
        ? "\n"
        : ` checked=${totalChecked} deleted=${totalDeleted} active=${totalActive} failed=${totalFailed} bytesReclaimed=${totalBytesReclaimed} (${finalMiB} MiB)\n`),
  );

  if (totalFailed > 0) process.exitCode = 1;
};

await main();
