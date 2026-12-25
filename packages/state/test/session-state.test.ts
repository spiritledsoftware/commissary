// SessionState Durable Object invariants: compare-and-swap generations (monotonic across expiry & self-wipe),
// sliding TTL, bounded eviction, total-character bound, atomic counters, chunked large UTF-8 values, alarm sweep,
// and SQLite storage reclamation/pruning.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vite-plus/test";
import { MIN_TTL_MS, SqliteStateTable, StateEngine } from "../src/index.ts";
import { alarmOf, seedSessionStateTables, tablesOf } from "./testing.ts";

const T0 = Date.now();

const HOUR = 3_600_000;

const stubFor = () => env.SESSION_STATE.getByName(`do-${crypto.randomUUID()}`);

const dbSizeOf = (stub: DurableObjectStub<import("../src/index.ts").SessionState>) =>
  runInDurableObject(stub, (_instance, state) => state.storage.sql.databaseSize);

describe("SessionState Durable Object", () => {
  it("enforces compare-and-swap generations and never reuses a generation across expiry or self-wipe", async () => {
    const stub = stubFor();

    const [first] = await stub.run(
      [{ op: "put", key: "k", value: "a", ttlMs: 10_000, ifGeneration: 0 }],
      T0,
    );

    const g1 = first?.status === "ok" ? first.generation : -1;
    expect(g1).toBeGreaterThan(0);

    // Concurrent absent-only write conflicts and returns winner's state.
    expect(
      await stub.run([{ op: "put", key: "k", value: "b", ttlMs: 10_000, ifGeneration: 0 }], T0),
    ).toEqual([{ status: "conflict", generation: g1, value: "a" }]);

    const [second] = await stub.run(
      [{ op: "put", key: "k", value: "c", ttlMs: 10_000, ifGeneration: g1 }],
      T0,
    );

    const g2 = second?.status === "ok" ? second.generation : -1;
    expect(g2).toBeGreaterThan(g1);

    // Stale generation conflicts on write and delete.
    expect(await stub.run([{ op: "delete", key: "k", ifGeneration: g1 }], T0)).toEqual([
      { status: "conflict", generation: g2, value: "c" },
    ]);

    // After expiry, stale generation conflicts as absent (generation 0), and a fresh write gets a higher generation.
    expect(
      await stub.run(
        [{ op: "put", key: "k", value: "d", ttlMs: MIN_TTL_MS, ifGeneration: g2 }],
        T0 + 20_000,
      ),
    ).toEqual([{ status: "conflict", generation: 0 }]);

    const [third] = await stub.run(
      [{ op: "put", key: "k", value: "d", ttlMs: MIN_TTL_MS, ifGeneration: 0 }],
      T0 + 20_000,
    );

    const g3 = third?.status === "ok" ? third.generation : -1;
    expect(g3).toBeGreaterThan(g2);

    // After alarm sweep empties the DO, generation still stays strictly monotonic.
    await runInDurableObject(stub, (instance) => instance.sweep(T0 + 20_000 + 2 * MIN_TTL_MS));

    const [fourth] = await stub.run(
      [{ op: "put", key: "k", value: "e", ttlMs: MIN_TTL_MS }],
      T0 + 20_000 + 2 * MIN_TTL_MS,
    );

    expect(fourth?.status === "ok" ? fourth.generation : 0).toBeGreaterThan(g3);
    expect(
      (
        await stub.run(
          [{ op: "put", key: "k", value: "f", ttlMs: MIN_TTL_MS, ifGeneration: g3 }],
          T0 + 20_000 + 2 * MIN_TTL_MS,
        )
      )[0]?.status,
    ).toBe("conflict");
  });

  it("slides expiry on extendTtlMs without changing generation, bounds entries (expired first, then oldest), and increments atomically", async () => {
    const stub = stubFor();

    const [put] = await stub.run([{ op: "put", key: "k", value: "v", ttlMs: 10_000 }], T0);
    const generation = put?.status === "ok" ? put.generation : -1;

    expect(await stub.run([{ op: "get", key: "k", extendTtlMs: 10_000 }], T0 + 8_000)).toEqual([
      { status: "ok", generation, value: "v" },
    ]);
    expect((await stub.run([{ op: "get", key: "k" }], T0 + 17_999))[0]).toMatchObject({
      generation,
      value: "v",
    });
    expect(await stub.run([{ op: "get", key: "k" }], T0 + 18_000)).toEqual([
      { status: "ok", generation: 0 },
    ]);

    // Bounded eviction: expired entries are purged before live ones, then oldest live entry.
    const bounded = stubFor();
    await bounded.run(
      [
        { op: "put", key: "live", value: "l", ttlMs: HOUR, maxEntries: 2 },
        { op: "put", key: "short", value: "s", ttlMs: MIN_TTL_MS, maxEntries: 2 },
      ],
      T0,
    );
    await bounded.run(
      [{ op: "put", key: "new", value: "n", ttlMs: HOUR, maxEntries: 2 }],
      T0 + 2 * MIN_TTL_MS,
    );
    expect((await bounded.run([{ op: "get", key: "live" }], T0 + 2 * MIN_TTL_MS))[0]).toMatchObject(
      { value: "l" },
    );

    await bounded.run(
      [{ op: "put", key: "newest", value: "x", ttlMs: HOUR, maxEntries: 2 }],
      T0 + 2 * MIN_TTL_MS + 1,
    );
    expect((await bounded.run([{ op: "get", key: "live" }], T0 + 2 * MIN_TTL_MS + 2))[0]).toEqual({
      status: "ok",
      generation: 0,
    });

    // Atomic incr resets after expiry.
    expect(
      await stub.run(
        [
          { op: "incr", key: "c", ttlMs: 10_000 },
          { op: "incr", key: "c", ttlMs: 10_000 },
        ],
        T0,
      ),
    ).toMatchObject([{ value: "1" }, { value: "2" }]);
    expect(
      (await stub.run([{ op: "incr", key: "c", ttlMs: 10_000 }], T0 + 20_000))[0],
    ).toMatchObject({ value: "1" });
  });

  it("chunks large UTF-8 values cleanly across rows, arms alarms at earliest expiry, and sweeps empty storage", async () => {
    const stub = stubFor();
    const big = "😀".repeat(350_000) + "tail";

    await stub.run([{ op: "put", key: "big", value: big, ttlMs: 60_000 }], T0);
    await stub.run([{ op: "put", key: "late", value: "l", ttlMs: HOUR }], T0);

    const [read] = await stub.run([{ op: "get", key: "big" }], T0);
    expect(read?.status === "ok" && read.value === big).toBe(true);

    // Overwriting with a shorter value leaves no stale chunks.
    await stub.run([{ op: "put", key: "big", value: "small", ttlMs: 60_000 }], T0);
    expect((await stub.run([{ op: "get", key: "big" }], T0))[0]).toMatchObject({ value: "small" });

    expect(await alarmOf(stub)).toBe(T0 + 60_000);

    // First sweep removes expired key and re-arms for the remaining live key; second clears storage & alarm.
    await runInDurableObject(stub, (instance) => instance.sweep(T0 + 61_000));
    expect(await alarmOf(stub)).toBe(T0 + HOUR);
    expect((await stub.run([{ op: "get", key: "late" }], T0 + 61_000))[0]).toMatchObject({
      value: "l",
    });

    await runInDurableObject(stub, (instance) => instance.sweep(T0 + 2 * HOUR));
    expect(await alarmOf(stub)).toBeNull();
    expect(await stub.run([{ op: "get", key: "late" }], T0 + 2 * HOUR)).toEqual([
      { status: "ok", generation: 0 },
    ]);
  });

  it("allocates no SQLite tables, pages, or alarm on cache-miss reads, deletes, or rejected writes", async () => {
    const stub = stubFor();
    const emptySize = await dbSizeOf(stub);

    expect(await stub.run([{ op: "get", key: "missing" }], T0)).toEqual([
      { status: "ok", generation: 0 },
    ]);
    expect(await stub.run([{ op: "delete", key: "missing" }], T0)).toEqual([
      { status: "ok", generation: 0 },
    ]);
    expect(
      await stub.run([{ op: "put", key: "k", value: "v", ttlMs: HOUR, ifGeneration: 999 }], T0),
    ).toEqual([{ status: "conflict", generation: 0 }]);
    expect(await stub.run([{ op: "put", key: "", value: "v", ttlMs: HOUR }], T0)).toEqual([
      { status: "rejected", reason: "invalid" },
    ]);

    expect(await tablesOf(stub)).toEqual([]);
    expect(await dbSizeOf(stub)).toBe(emptySize);
    expect(await alarmOf(stub)).toBeNull();
  });

  it("reclaims SQLite tables and pages on sweep(), wipe(), delete, and lazy expiry", async () => {
    const swept = stubFor();
    const emptySize = await dbSizeOf(swept);
    await swept.run([{ op: "put", key: "k", value: "v", ttlMs: 60_000 }], T0);
    expect(await tablesOf(swept)).toEqual(["session_state_chunks", "session_state_entries"]);
    expect(await dbSizeOf(swept)).toBeGreaterThan(emptySize);

    await runInDurableObject(swept, (instance) => instance.sweep(T0 + 61_000));
    expect(await tablesOf(swept)).toEqual([]);
    expect(await dbSizeOf(swept)).toBe(emptySize);
    expect(await alarmOf(swept)).toBeNull();

    const wiped = stubFor();
    await wiped.run([{ op: "put", key: "k", value: "v", ttlMs: HOUR }], T0);
    await wiped.wipe();
    expect(await tablesOf(wiped)).toEqual([]);
    expect(await dbSizeOf(wiped)).toBe(emptySize);

    const deleted = stubFor();
    await deleted.run([{ op: "put", key: "k", value: "v", ttlMs: HOUR }], T0);
    await deleted.run([{ op: "delete", key: "k" }], T0 + 1);
    expect(await tablesOf(deleted)).toEqual([]);
    expect(await dbSizeOf(deleted)).toBe(emptySize);

    const expired = stubFor();
    await expired.run([{ op: "put", key: "k", value: "v", ttlMs: 10_000 }], T0);
    expect(await expired.run([{ op: "get", key: "k" }], T0 + 10_000)).toEqual([
      { status: "ok", generation: 0 },
    ]);
    expect(await tablesOf(expired)).toEqual([]);
    expect(await dbSizeOf(expired)).toBe(emptySize);
    expect(await alarmOf(expired)).toBeNull();
  });

  it("prunes legacy empty tables, migrates legacy live tables on write, and self-heals a missing alarm on read", async () => {
    const zombie = stubFor();
    const emptySize = await dbSizeOf(zombie);
    await runInDurableObject(zombie, (_instance, state) => {
      seedSessionStateTables(state.storage.sql);
    });

    const outcome = await zombie.prune(T0);
    expect(outcome.deleted).toBe(true);
    expect(outcome.nextExpiry).toBeNull();
    expect(outcome.bytesBefore).toBeGreaterThan(emptySize);
    expect(await tablesOf(zombie)).toEqual([]);
    expect(await dbSizeOf(zombie)).toBe(emptySize);

    const legacyLive = stubFor();
    await runInDurableObject(legacyLive, (_instance, state) => {
      seedSessionStateTables(state.storage.sql, {
        row: { key: "old", value: "123456", expiresAt: T0 + HOUR },
      });
    });

    const kept = await legacyLive.prune(T0 + 1_000);
    expect(kept).toMatchObject({ deleted: false, nextExpiry: T0 + HOUR });
    expect(await alarmOf(legacyLive)).toBe(T0 + HOUR);

    await runInDurableObject(legacyLive, (_instance, state) => {
      new StateEngine(new SqliteStateTable(state.storage.sql), 0, 10).run(
        [{ op: "put", key: "new", value: "abcdef", ttlMs: HOUR }],
        T0 + 2_000,
      );
    });
    expect((await legacyLive.run([{ op: "get", key: "old" }], T0 + 2_000))[0]).toEqual({
      status: "ok",
      generation: 0,
    });
    expect((await legacyLive.run([{ op: "get", key: "new" }], T0 + 2_000))[0]).toMatchObject({
      value: "abcdef",
    });

    const healed = stubFor();
    await runInDurableObject(healed, (_instance, state) => {
      seedSessionStateTables(state.storage.sql, {
        withSize: true,
        row: { key: "k", value: "v", expiresAt: T0 + HOUR },
      });
    });
    expect(await alarmOf(healed)).toBeNull();
    expect((await healed.run([{ op: "get", key: "k" }], T0 + 1_000))[0]).toMatchObject({
      value: "v",
    });
    expect(await alarmOf(healed)).toBe(T0 + HOUR);
  });

  it("slides expiry via direct UPDATE without PRAGMA table_info or redundant SELECTs on get/put", async () => {
    interface RecordedQuery {
      readonly query: string;
      readonly cursor: SqlStorageCursor<Record<string, SqlStorageValue>>;
    }

    const traceSql = (sql: SqlStorage) => {
      const queries: RecordedQuery[] = [];

      const wrapped: SqlStorage = {
        get databaseSize() {
          return sql.databaseSize;
        },
        Cursor: sql.Cursor,
        Statement: sql.Statement,
        exec<T extends Record<string, SqlStorageValue>>(
          query: string,
          ...bindings: unknown[]
        ): SqlStorageCursor<T> {
          const cursor = sql.exec<T>(query, ...bindings);
          queries.push({ query, cursor });

          return cursor;
        },
      };

      const reset = () => {
        queries.length = 0;
      };

      const summarize = () => ({
        total: queries.length,
        pragmas: queries.filter((entry) => entry.query.startsWith("PRAGMA table_info")).length,
        entrySelects: queries.filter((entry) =>
          entry.query.startsWith(
            "SELECT generation, expires_at, chunks FROM session_state_entries",
          ),
        ).length,
        updates: queries.filter((entry) =>
          entry.query.startsWith("UPDATE session_state_entries SET expires_at = ?"),
        ).length,
        rowsRead: queries.reduce((sum, entry) => sum + entry.cursor.rowsRead, 0),
        rowsWritten: queries.reduce((sum, entry) => sum + entry.cursor.rowsWritten, 0),
      });

      return { sql: wrapped, reset, summarize };
    };

    // 1. Cold-woken current schema: sliding get and overwrite put.
    const currentStub = stubFor();

    const currentMetrics = await runInDurableObject(currentStub, (_instance, state) => {
      seedSessionStateTables(state.storage.sql, {
        withSize: true,
        row: { key: "k", value: "v1", expiresAt: T0 + HOUR },
      });

      const traced = traceSql(state.storage.sql);
      const table = new SqliteStateTable(traced.sql);
      const engine = new StateEngine(table);

      traced.reset();
      const getResult = engine.run([{ op: "get", key: "k", extendTtlMs: HOUR }], T0 + 5_000);
      const getStats = traced.summarize();
      const expiryAfterGet = engine.nextExpiry();

      // Warm put (overwrite existing key) — first put migrates/verifies #hasSizeColumn, second is warm.
      engine.run([{ op: "put", key: "k", value: "v2", ttlMs: HOUR }], T0 + 6_000);
      traced.reset();
      const putResult = engine.run([{ op: "put", key: "k", value: "v3", ttlMs: HOUR }], T0 + 7_000);
      const putStats = traced.summarize();

      return { getResult, getStats, expiryAfterGet, putResult, putStats };
    });

    // 2. Cold-woken legacy pre-`size` schema: sliding get skips PRAGMA/ALTER/redundant SELECT.
    const legacyStub = stubFor();

    const legacyMetrics = await runInDurableObject(legacyStub, (_instance, state) => {
      seedSessionStateTables(state.storage.sql, {
        withSize: false,
        row: { key: "k", value: "legacy", expiresAt: T0 + HOUR },
      });

      const traced = traceSql(state.storage.sql);
      const table = new SqliteStateTable(traced.sql);
      const engine = new StateEngine(table);

      traced.reset();
      const getResult = engine.run([{ op: "get", key: "k", extendTtlMs: HOUR }], T0 + 5_000);
      const getStats = traced.summarize();
      const expiryAfterGet = engine.nextExpiry();

      return { getResult, getStats, expiryAfterGet };
    });

    expect(currentMetrics.getResult).toEqual([{ status: "ok", generation: 1, value: "v1" }]);
    expect(currentMetrics.expiryAfterGet).toBe(T0 + 5_000 + HOUR);
    expect(currentMetrics.getStats).toEqual({
      total: 3,
      pragmas: 0,
      entrySelects: 1,
      updates: 1,
      rowsRead: 3,
      rowsWritten: 1,
    });

    expect(currentMetrics.putResult[0]).toMatchObject({ status: "ok" });
    expect(currentMetrics.putStats).toEqual({
      total: 6,
      pragmas: 0,
      entrySelects: 1,
      updates: 0,
      rowsRead: 5,
      rowsWritten: 4,
    });

    expect(legacyMetrics.getResult).toEqual([{ status: "ok", generation: 1, value: "legacy" }]);
    expect(legacyMetrics.expiryAfterGet).toBe(T0 + 5_000 + HOUR);
    expect(legacyMetrics.getStats).toEqual({
      total: 3,
      pragmas: 0,
      entrySelects: 1,
      updates: 1,
      rowsRead: 3,
      rowsWritten: 1,
    });
  });
});
