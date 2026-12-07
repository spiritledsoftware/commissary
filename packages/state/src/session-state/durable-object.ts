/**
 * `SessionState` Durable Object: generic TTL + compare-and-swap key/value store for replay and continuity state.
 *
 * New in the Workers port (the Go server keeps these caches in process memory or the Home KV). One instance per
 * (store, scope, session) address, `SESSION_STATE.getByName(addressName(...))`; the Worker talks to it through
 * {@link SessionState.run} (see `client.ts`). Expired entries read as absent immediately; an alarm deletes them
 * (and the whole instance storage once nothing is left) so abandoned sessions cost nothing.
 *
 * SQLite tables are created lazily on the first write (never in the constructor, and never re-created after
 * `deleteAll()`), so cache-miss reads allocate no storage and swept/emptied/wiped instances stay truly empty for
 * Cloudflare to reclaim.
 *
 * An instance of an org other than `global` registers itself with the org's ControlPlane (`instances.ts`)
 * while it holds entries, so that deleting the org can wipe it ({@link SessionState.wipe}, ADR 0027).
 */
import { DurableObject } from "cloudflare:workers";
import { GLOBAL_ORG, orgOfScopedName } from "@commissary/core";
import type { StateObjectEnv } from "../env.ts";
import { controlPlaneOf } from "../org.ts";
import { StateEngine } from "./engine.ts";
import { MAX_TTL_MS, type SessionPruneResult, type StateOp, type StateResult } from "./protocol.ts";
import { SqliteStateTable } from "./sqlite-table.ts";

/** An op that creates an entry or moves its expiry later: the instance may hold entries for longer than it did. */
const movesExpiry = (op: StateOp): boolean =>
  op.op === "put" || op.op === "incr" || (op.op === "get" && op.extendTtlMs !== undefined);

export class SessionState extends DurableObject<StateObjectEnv> {
  #table: SqliteStateTable | undefined;
  #engine: StateEngine | undefined;
  #armedAt: number | undefined;
  /** Highest generation allocated in this isolate so an empty->deleteAll->put cycle at the same `now` never reuses one. */
  #lastGeneration = 0;
  /** Until when the org's ControlPlane knows this instance (epoch ms), in this object's memory only. */
  #registeredUntil = 0;
  /** Serializes local SQLite/alarm/deleteAll work so `sweep`/`wipe` never interleave with `run`. */
  #queue: Promise<unknown> = Promise.resolve();

  #getEngine() {
    if (this.#table === undefined || this.#engine === undefined) {
      this.#table = new SqliteStateTable(this.ctx.storage.sql);
      this.#engine = new StateEngine(this.#table, this.#lastGeneration);
    }

    return { table: this.#table, engine: this.#engine };
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(work, work);
    this.#queue = next.then(
      () => undefined,
      () => undefined,
    );

    return next;
  }

  /**
   * Executes `ops` atomically and in order. `now` is the caller's clock (Effect `Clock`, so tests control it);
   * results are positional.
   */
  async run(ops: StateOp[], now: number = Date.now()): Promise<StateResult[]> {
    const { results, shouldRegister } = await this.#serial(async () => {
      const { table, engine } = this.#getEngine();
      const hadTables = table.hasTables();
      let batchResults: StateResult[];

      try {
        batchResults = this.ctx.storage.transactionSync(() => engine.run(ops, now));
      } catch (error) {
        this.#table = undefined;
        this.#engine = undefined;
        throw error;
      }

      this.#lastGeneration = Math.max(this.#lastGeneration, engine.lastGeneration());
      const next = engine.nextExpiry();

      if (next === undefined) {
        // If tables existed (or were just emptied by `delete`/lazy expiry), drop the database and alarm immediately
        // without recreating tables; on a clean cache miss, nothing was written to storage at all.
        if (hadTables || table.hasTables()) await this.#destroyStorage();

        return { results: batchResults, shouldRegister: false };
      }

      await this.#ensureAlarm(
        next,
        ops.some((op) => op.op === "put" || op.op === "incr"),
      );

      return { results: batchResults, shouldRegister: ops.some(movesExpiry) };
    });

    if (shouldRegister) await this.#register(now);

    return results;
  }

  /**
   * Deletes everything this instance holds, at once (the org it belongs to was deleted, ADR 0027): its entries, its
   * alarm and its tables, leaving storage empty so Cloudflare reclaims the object.
   */
  async wipe(): Promise<void> {
    await this.#serial(async () => {
      await this.#destroyStorage();
    });
  }

  /**
   * Tells the org's ControlPlane that this instance holds entries, so deleting the org finds it. At most every half of
   * the longest time an entry lives; best effort, since an instance that is missed still deletes itself when its entries
   * expire.
   */
  async #register(now: number): Promise<void> {
    const org = orgOfScopedName(this.ctx.id.name ?? "");

    if (
      org === undefined ||
      org === GLOBAL_ORG ||
      this.ctx.id.name === undefined ||
      this.#registeredUntil - now > MAX_TTL_MS / 2
    )
      return;

    try {
      const until = now + MAX_TTL_MS;

      await controlPlaneOf(this.env, org).registerSessionInstance(this.ctx.id.name, now, until);
      this.#registeredUntil = until;
    } catch {
      // The next write tries again.
    }
  }

  /**
   * Drops expired entries and re-arms the alarm; an empty instance deletes its alarm and storage without recreating
   * SQLite tables. Safe to call on live or orphaned instances (live unexpired entries are preserved).
   */
  async prune(now: number = Date.now()): Promise<SessionPruneResult> {
    return await this.#serial(async () => {
      const bytesBefore = this.ctx.storage.sql.databaseSize;
      const { table, engine } = this.#getEngine();
      let next: number | undefined;

      if (table.hasTables()) {
        try {
          next = this.ctx.storage.transactionSync(() => engine.sweep(now));
        } catch (error) {
          this.#table = undefined;
          this.#engine = undefined;
          throw error;
        }
      }

      this.#armedAt = undefined;

      if (next === undefined) {
        await this.#destroyStorage();

        return { deleted: true, remaining: 0, nextExpiry: null, bytesBefore };
      }

      const remaining = engine.size();
      await this.#ensureAlarm(next, true);

      return { deleted: false, remaining, nextExpiry: next, bytesBefore };
    });
  }

  /** Drops expired entries and re-arms the alarm; an empty instance deletes its storage. */
  async sweep(now: number = Date.now()): Promise<void> {
    await this.prune(now);
  }

  override async alarm(): Promise<void> {
    await this.sweep(Date.now());
  }

  async #destroyStorage(): Promise<void> {
    this.#lastGeneration = Math.max(this.#lastGeneration, this.#engine?.lastGeneration() ?? 0);
    this.#table = undefined;
    this.#engine = undefined;
    this.#armedAt = undefined;
    this.#registeredUntil = 0;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  async #ensureAlarm(next: number, wroteExpiry: boolean): Promise<void> {
    if (this.#armedAt === undefined) {
      const existing = await this.ctx.storage.getAlarm();

      if (existing !== null) this.#armedAt = existing;
    }

    if (
      wroteExpiry ? next !== this.#armedAt : this.#armedAt === undefined || this.#armedAt > next
    ) {
      await this.ctx.storage.setAlarm(next);
      this.#armedAt = next;
    }
  }
}
