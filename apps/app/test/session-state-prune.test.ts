// Platform-admin SessionState prune route (`POST /v9/management/platform/session-state/prune`):
// enforces platform-admin auth, validates hex DO IDs and batch size, deletes expired/empty instances without
// recreating tables, and preserves active sessions with live entries.
import { env, runInDurableObject } from "cloudflare:test";
import { afterAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { MAX_PRUNE_BATCH } from "../src/management/session-state-routes.ts";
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

const userTables = (id: DurableObjectId) =>
  runInDurableObject(env.SESSION_STATE.get(id), (_instance, state) =>
    state.storage.sql
      .exec<{ [column: string]: SqlStorageValue; name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'session_state_%' ORDER BY name",
      )
      .toArray()
      .map((row) => row.name),
  );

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

    // 1. Expired instance (written in the past, expired before now).
    const expiredId = env.SESSION_STATE.idFromName(`prune-expired-${crypto.randomUUID()}`);
    await env.SESSION_STATE.get(expiredId).run(
      [{ op: "put", key: "k", value: "stale", ttlMs: 1_000 }],
      now - 60_000,
    );

    // 2. Legacy zombie instance (empty tables, no rows, no alarm).
    const zombieId = env.SESSION_STATE.idFromName(`prune-zombie-${crypto.randomUUID()}`);
    await runInDurableObject(env.SESSION_STATE.get(zombieId), (_instance, state) => {
      state.storage.sql.exec(
        `CREATE TABLE session_state_entries (
           key TEXT PRIMARY KEY,
           generation INTEGER NOT NULL,
           expires_at INTEGER NOT NULL,
           chunks INTEGER NOT NULL
         )`,
      );
      state.storage.sql.exec(
        `CREATE TABLE session_state_chunks (
           key TEXT NOT NULL,
           seq INTEGER NOT NULL,
           data TEXT NOT NULL,
           PRIMARY KEY (key, seq)
         ) WITHOUT ROWID`,
      );
    });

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

    expect(await userTables(expiredId)).toEqual([]);
    expect(await userTables(zombieId)).toEqual([]);
    expect(await userTables(liveId)).toEqual(["session_state_chunks", "session_state_entries"]);
    expect(
      (await env.SESSION_STATE.get(liveId).run([{ op: "get", key: "k" }], now))[0],
    ).toMatchObject({ value: "alive" });
  });
});
