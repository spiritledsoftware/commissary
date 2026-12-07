// Platform-admin SessionState prune route (`POST /v9/management/platform/session-state/prune`) and backfill CLI
// runner (`tools/prune-session-state.ts`): enforces platform-admin auth, validates hex DO IDs and batch size, deletes
// expired/empty instances without recreating tables, preserves active sessions, and covers pagination, headers,
// redirect handling, canary cap, and retries.
import { env, runInDurableObject } from "cloudflare:test";
import { seedSessionStateTables, tablesOf } from "@commissary/state/testing";
import { afterAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { MAX_PRUNE_BATCH } from "../src/management/session-state-routes.ts";
import { pruneSessionState } from "../../../tools/prune-session-state.ts";
import {
  controlPlane,
  jsonInit,
  makeHarness,
  resetControlPlane,
  SERVICE_ADMIN,
  SERVICE_ADMIN_BINDINGS,
  serviceToken,
  token,
} from "./support/management.ts";

const harness = makeHarness(undefined, SERVICE_ADMIN_BINDINGS);

afterAll(harness.dispose);

const ROUTE = "/v9/management/platform/session-state/prune";

const CAROL = "carol@example.com";

beforeEach(async () => {
  await resetControlPlane();
});

const seedLegacyState = (
  id: DurableObjectId,
  row?: { readonly key: string; readonly value: string; readonly expiresAt: number },
) =>
  runInDurableObject(env.SESSION_STATE.get(id), (_instance, state) => {
    seedSessionStateTables(state.storage.sql, row === undefined ? {} : { row });
  });

describe("POST /v9/management/platform/session-state/prune", () => {
  it("refuses org admins who are not platform admins", async () => {
    await controlPlane().addMember(
      { email: CAROL, role: "admin" },
      { role: "owner", sensitive: true },
      "test",
    );

    const reply = await harness.json(ROUTE, {
      ...jsonInit("POST", { ids: [] }),
      auth: await token(CAROL),
    });

    expect(reply.status).toBe(403);
    expect(reply.body).toMatchObject({ error: "platform_admin_required" });
  });

  it("validates batch shape, hex IDs, excess properties, and batch limit", async () => {
    const badHex = await harness.json(ROUTE, jsonInit("POST", { ids: ["not-a-hex-id"] }));
    expect(badHex.status).toBe(422);

    const excess = await harness.json(ROUTE, jsonInit("POST", { ids: [], extra: true }));
    expect(excess.status).toBe(422);

    const tooMany = await harness.json(
      ROUTE,
      jsonInit("POST", {
        ids: Array.from({ length: MAX_PRUNE_BATCH + 1 }, (_, index) =>
          index.toString(16).padStart(64, "0"),
        ),
      }),
    );

    expect(tooMany.status).toBe(422);

    const empty = await harness.json(ROUTE, jsonInit("POST", { ids: [] }));
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({
      checked: 0,
      deleted: 0,
      active: 0,
      failed: 0,
      bytes_reclaimed: 0,
      failed_ids: [],
    });
  });

  it("deletes expired and legacy-empty instances while preserving active ones (including via service token)", async () => {
    const now = Date.now();
    const hour = 3_600_000;

    // 1. Expired instance seeded directly in SQLite (avoids arming a DO alarm in the past).
    const expiredId = env.SESSION_STATE.idFromName(`prune-expired-${crypto.randomUUID()}`);
    await seedLegacyState(expiredId, { key: "k", value: "stale", expiresAt: now - 60_000 });

    // 2. Legacy zombie instance (empty tables, no rows, no alarm).
    const zombieId = env.SESSION_STATE.idFromName(`prune-zombie-${crypto.randomUUID()}`);
    await seedLegacyState(zombieId);

    // 3. Active instance with a live entry.
    const liveId = env.SESSION_STATE.idFromName(`prune-live-${crypto.randomUUID()}`);
    await env.SESSION_STATE.get(liveId).run(
      [{ op: "put", key: "k", value: "alive", ttlMs: hour }],
      now,
    );

    // Duplicate expiredId in input to verify deduplication.
    const reply = await harness.json(ROUTE, {
      ...jsonInit("POST", {
        ids: [expiredId.toString(), expiredId.toString(), zombieId.toString(), liveId.toString()],
      }),
      auth: await serviceToken(SERVICE_ADMIN),
    });

    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({
      checked: 3,
      deleted: 2,
      active: 1,
      failed: 0,
      failed_ids: [],
    });
    expect((reply.body as { bytes_reclaimed: number }).bytes_reclaimed).toBeGreaterThan(0);

    expect(await tablesOf(env.SESSION_STATE.get(expiredId))).toEqual([]);
    expect(await tablesOf(env.SESSION_STATE.get(zombieId))).toEqual([]);
    expect(await tablesOf(env.SESSION_STATE.get(liveId))).toEqual([
      "session_state_chunks",
      "session_state_entries",
    ]);
    expect(
      (await env.SESSION_STATE.get(liveId).run([{ op: "get", key: "k" }], now))[0],
    ).toMatchObject({ value: "alive" });
  });
});

const hexId = (n: number) => n.toString(16).padStart(64, "0");

describe("tools/prune-session-state runner", () => {
  it("paginates through nullable final cursor, retries 429/5xx, and drives the prune endpoint", async () => {
    const now = Date.now();
    const zombieId = env.SESSION_STATE.idFromName(`cli-zombie-${crypto.randomUUID()}`);
    await seedLegacyState(zombieId);

    const liveId = env.SESSION_STATE.idFromName(`cli-live-${crypto.randomUUID()}`);
    await env.SESSION_STATE.get(liveId).run(
      [{ op: "put", key: "k", value: "keep", ttlMs: 3_600_000 }],
      now,
    );

    const auth = await serviceToken(SERVICE_ADMIN);
    let listCalls = 0;
    let pruneCalls = 0;
    const seenHeaders: Headers[] = [];
    const seenRedirects: Array<RequestInit["redirect"]> = [];
    const sleeps: number[] = [];

    const summary = await pruneSessionState({
      accountId: "acct",
      namespaceId: "ns",
      cfToken: "cf-tok",
      dryRun: false,
      baseUrl: "https://commissary.test",
      accessJwt: "jwt-from-cloudflared",
      batchSize: 1,
      concurrency: 1,
      log: () => {},
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
      fetchImpl: async (url, init) => {
        if (url.startsWith("https://api.cloudflare.com/")) {
          listCalls++;

          if (listCalls === 1) {
            return new Response("rate limited", {
              status: 429,
              headers: { "retry-after": "1" },
            });
          }

          if (listCalls === 2) {
            return Response.json({
              success: true,
              result: [
                { id: zombieId.toString(), hasStoredData: true },
                { id: hexId(99), hasStoredData: false },
              ],
              result_info: { cursor: "page-2" },
            });
          }

          expect(url).toContain("cursor=page-2");

          // Cloudflare returns JSON `null` for `cursor` on the final page.
          return Response.json({
            success: true,
            result: [{ id: liveId.toString(), hasStoredData: true }],
            result_info: { cursor: null },
          });
        }

        pruneCalls++;
        seenHeaders.push(new Headers(init?.headers));
        seenRedirects.push(init?.redirect);

        if (pruneCalls === 1) return new Response("unavailable", { status: 503 });

        return await harness.call(ROUTE, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: init?.body ?? null,
          auth,
        });
      },
    });

    expect(summary).toMatchObject({
      pages: 2,
      listed: 3,
      withStoredData: 2,
      checked: 2,
      deleted: 1,
      active: 1,
      failed: 0,
    });
    expect(summary.nextCursor).toBeUndefined();
    expect(sleeps).toEqual([1000, 500]);
    expect(seenHeaders[0]?.get("cf-access-token")).toBe("jwt-from-cloudflared");
    expect(seenHeaders[0]?.get("Cf-Access-Jwt-Assertion")).toBeNull();
    expect(seenRedirects.every((mode) => mode === "manual")).toBe(true);
    expect(await tablesOf(env.SESSION_STATE.get(zombieId))).toEqual([]);
    expect(await tablesOf(env.SESSION_STATE.get(liveId))).toEqual([
      "session_state_chunks",
      "session_state_entries",
    ]);
  });

  it("respects Cloudflare's minimum limit=10 and emits an exact cursor when not truncated", async () => {
    const requestedLimits: string[] = [];

    const exact = await pruneSessionState({
      accountId: "acct",
      namespaceId: "ns",
      cfToken: "cf-tok",
      dryRun: true,
      baseUrl: "",
      maxObjects: 12,
      log: () => {},
      fetchImpl: async (url) => {
        const parsed = new URL(url);
        requestedLimits.push(parsed.searchParams.get("limit") ?? "");

        return Response.json({
          success: true,
          result: Array.from({ length: 12 }, (_, index) => ({
            id: hexId(index + 1),
            hasStoredData: true,
          })),
          result_info: { cursor: "exact-next-cursor" },
        });
      },
    });

    expect(requestedLimits).toEqual(["12"]);
    expect(exact).toMatchObject({
      pages: 1,
      listed: 12,
      withStoredData: 12,
      checked: 0,
      nextCursor: "exact-next-cursor",
    });

    // When maxObjects < 10, limit is floored at 10 (Cloudflare minimum) and nextCursor is omitted on truncation.
    const smallLimits: string[] = [];

    const truncated = await pruneSessionState({
      accountId: "acct",
      namespaceId: "ns",
      cfToken: "cf-tok",
      dryRun: true,
      baseUrl: "",
      maxObjects: 2,
      log: () => {},
      fetchImpl: async (url) => {
        const parsed = new URL(url);
        smallLimits.push(parsed.searchParams.get("limit") ?? "");

        return Response.json({
          success: true,
          result: Array.from({ length: 10 }, (_, index) => ({
            id: hexId(index + 1),
            hasStoredData: true,
          })),
          result_info: { cursor: "would-skip-8-objects" },
        });
      },
    });

    expect(smallLimits).toEqual(["10"]);
    expect(truncated).toMatchObject({
      pages: 1,
      listed: 10,
      withStoredData: 2,
      checked: 0,
    });
    expect(truncated.nextCursor).toBeUndefined();
  });

  it("retries thrown network errors, logs failed IDs, and fails cleanly on a 302 Access redirect", async () => {
    const failedTarget = hexId(42);
    const logs: string[] = [];
    const sleeps: number[] = [];
    let attempts = 0;

    const partial = await pruneSessionState({
      accountId: "acct",
      namespaceId: "ns",
      cfToken: "cf-tok",
      dryRun: false,
      baseUrl: "https://commissary.test",
      accessClientId: "cid.access",
      accessClientSecret: "secret",
      log: (line) => {
        logs.push(line);
      },
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
      fetchImpl: async (url) => {
        if (url.startsWith("https://api.cloudflare.com/")) {
          attempts++;

          if (attempts === 1) throw new TypeError("socket reset");

          return Response.json({
            success: true,
            result: [{ id: failedTarget, hasStoredData: true }],
            result_info: { cursor: null },
          });
        }

        return Response.json({
          checked: 1,
          deleted: 0,
          active: 0,
          failed: 1,
          bytes_reclaimed: 0,
          failed_ids: [failedTarget],
        });
      },
    });

    expect(sleeps).toEqual([500]);
    expect(partial.failed).toBe(1);
    expect(partial.failedIds).toEqual([failedTarget]);
    expect(logs.some((line) => line.includes(failedTarget))).toBe(true);

    let sentHeaders: Headers | undefined;

    await expect(
      pruneSessionState({
        accountId: "acct",
        namespaceId: "ns",
        cfToken: "cf-tok",
        dryRun: false,
        baseUrl: "https://commissary.test",
        accessClientId: "cid.access",
        accessClientSecret: "secret",
        log: () => {},
        fetchImpl: async (url, init) => {
          if (url.startsWith("https://api.cloudflare.com/")) {
            return Response.json({
              success: true,
              result: [{ id: hexId(1), hasStoredData: true }],
              result_info: { cursor: null },
            });
          }

          sentHeaders = new Headers(init?.headers);

          return new Response(null, {
            status: 302,
            headers: { Location: "https://team.cloudflareaccess.com/cdn-cgi/access/login" },
          });
        },
      }),
    ).rejects.toThrow("Prune endpoint failed (302)");

    expect(sentHeaders?.get("CF-Access-Client-Id")).toBe("cid.access");
    expect(sentHeaders?.get("CF-Access-Client-Secret")).toBe("secret");
  });
});
