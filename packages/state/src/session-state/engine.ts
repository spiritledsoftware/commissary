/**
 * Entry semantics of one `SessionState` instance: expiry, compare-and-swap generations and the entry bound.
 *
 * The engine is synchronous and runs over a tiny {@link StateTable}: SQLite inside the Durable Object
 * (`sqlite-table.ts`) and a `Map` for the in-process fallback and the unit tests (`MemoryStateTable`).
 * Expiry is lazy (an expired entry reads as absent and is dropped on contact); the Durable Object additionally
 * sweeps from an alarm so abandoned sessions free their storage.
 */
import {
  DEFAULT_MAX_ENTRIES,
  MAX_INSTANCE_CHARS,
  MAX_TTL_MS,
  MAX_VALUE_CHARS,
  MIN_TTL_MS,
  type StateOp,
  type StateResult,
} from "./protocol.ts";

export interface StateRow {
  readonly value: string;
  readonly generation: number;
  /** Absolute expiry in epoch milliseconds. */
  readonly expiresAt: number;
}

export interface TableStats {
  readonly count: number;
  readonly totalChars: number;
}

export interface StateTable {
  get(key: string): StateRow | undefined;
  put(key: string, row: StateRow): void;
  /** Updates `expiresAt` of an existing entry in place without touching its value or generation. */
  updateExpiry(key: string, expiresAt: number): void;
  delete(key: string): void;
  count(): number;
  /** Entry count and total stored UTF-16 units in one read. */
  stats(): TableStats;
  /** Removes every entry that expired at or before `now`. */
  purgeExpired(now: number): void;
  /** Removes the `count` entries with the lowest generations (the oldest writes). */
  evictOldest(count: number): void;
  /** Removes the oldest writes until total UTF-16 units is at most `maxChars` (always keeping the newest entry). */
  evictToChars(maxChars: number): void;
  /** Earliest expiry of any entry. */
  nextExpiry(): number | undefined;
  /** Highest generation in the table (0 when empty). */
  maxGeneration(): number;
}

export class MemoryStateTable implements StateTable {
  readonly rows = new Map<string, StateRow>();
  get(key: string): StateRow | undefined {
    return this.rows.get(key);
  }
  put(key: string, row: StateRow): void {
    this.rows.set(key, row);
  }
  updateExpiry(key: string, expiresAt: number): void {
    const row = this.rows.get(key);

    if (row !== undefined) this.rows.set(key, { ...row, expiresAt });
  }
  delete(key: string): void {
    this.rows.delete(key);
  }
  count(): number {
    return this.rows.size;
  }
  stats(): TableStats {
    let totalChars = 0;

    for (const row of this.rows.values()) totalChars += row.value.length;

    return { count: this.rows.size, totalChars };
  }
  purgeExpired(now: number): void {
    for (const [key, row] of this.rows) if (row.expiresAt <= now) this.rows.delete(key);
  }
  evictOldest(count: number): void {
    const oldest = [...this.rows.entries()]
      .toSorted((a, b) => a[1].generation - b[1].generation)
      .slice(0, count);

    for (const [key] of oldest) this.rows.delete(key);
  }
  evictToChars(maxChars: number): void {
    let total = this.stats().totalChars;

    if (total <= maxChars || this.rows.size <= 1) return;

    const ordered = [...this.rows.entries()].toSorted((a, b) => a[1].generation - b[1].generation);
    const maxDrops = ordered.length - 1;

    for (let index = 0; index < maxDrops && total > maxChars; index++) {
      const entry = ordered[index];

      if (entry === undefined) break;
      this.rows.delete(entry[0]);
      total -= entry[1].value.length;
    }
  }
  nextExpiry(): number | undefined {
    let next: number | undefined;

    for (const row of this.rows.values())
      if (next === undefined || row.expiresAt < next) next = row.expiresAt;

    return next;
  }
  maxGeneration(): number {
    let max = 0;

    for (const row of this.rows.values()) if (row.generation > max) max = row.generation;

    return max;
  }
}

const clampTtl = (ttlMs: number): number =>
  Number.isFinite(ttlMs)
    ? Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, Math.trunc(ttlMs)))
    : MIN_TTL_MS;

export class StateEngine {
  readonly #table: StateTable;
  readonly #maxTotalChars: number;
  #last: number;

  constructor(
    table: StateTable,
    initialLastGeneration = 0,
    maxTotalChars: number = MAX_INSTANCE_CHARS,
  ) {
    this.#table = table;
    this.#maxTotalChars = Number.isFinite(maxTotalChars)
      ? Math.min(MAX_INSTANCE_CHARS, Math.max(1, Math.trunc(maxTotalChars)))
      : MAX_INSTANCE_CHARS;
    this.#last = Math.max(initialLastGeneration, table.maxGeneration());
  }

  /** Highest generation allocated or observed so far (survives an empty->deleteAll->repopulate cycle). */
  lastGeneration(): number {
    return this.#last;
  }

  /**
   * Generations are time-based (`max(last + 1, now)`), so a generation is never reused even after the instance
   * emptied itself and started again from scratch (no ABA on stale compare-and-swap tokens).
   */
  #nextGeneration(now: number): number {
    this.#last = Math.max(this.#last + 1, Math.trunc(now));

    return this.#last;
  }

  #live(key: string, now: number): StateRow | undefined {
    const row = this.#table.get(key);

    if (row === undefined) return undefined;

    if (row.expiresAt <= now) {
      this.#table.delete(key);

      return undefined;
    }

    return row;
  }

  /** Executes the operations in order; results are positional. */
  run(ops: ReadonlyArray<StateOp>, now: number): StateResult[] {
    return ops.map((op) => this.#apply(op, now));
  }

  #apply(op: StateOp, now: number): StateResult {
    if (typeof op.key !== "string" || op.key === "")
      return { status: "rejected", reason: "invalid" };
    const current = this.#live(op.key, now);
    const currentGeneration = current?.generation ?? 0;

    switch (op.op) {
      case "get": {
        if (current === undefined) return { status: "ok", generation: 0 };

        if (op.extendTtlMs !== undefined) {
          const expiresAt = Math.max(current.expiresAt, now + clampTtl(op.extendTtlMs));

          if (expiresAt !== current.expiresAt) this.#table.updateExpiry(op.key, expiresAt);
        }

        return { status: "ok", generation: current.generation, value: current.value };
      }

      case "put": {
        if (typeof op.value !== "string") return { status: "rejected", reason: "invalid" };

        if (op.value.length > MAX_VALUE_CHARS) return { status: "rejected", reason: "too_large" };

        if (op.ifGeneration !== undefined && op.ifGeneration !== currentGeneration) {
          return current === undefined
            ? { status: "conflict", generation: 0 }
            : { status: "conflict", generation: current.generation, value: current.value };
        }

        const generation = this.#nextGeneration(now);
        this.#table.put(op.key, {
          value: op.value,
          generation,
          expiresAt: now + clampTtl(op.ttlMs),
        });
        this.#enforceBound(op.maxEntries ?? DEFAULT_MAX_ENTRIES, now);

        return { status: "ok", generation };
      }

      case "incr": {
        const count = Number.parseInt(current?.value ?? "0", 10);
        const next = (Number.isSafeInteger(count) && count >= 0 ? count : 0) + 1;
        const generation = this.#nextGeneration(now);
        this.#table.put(op.key, {
          value: String(next),
          generation,
          expiresAt: now + clampTtl(op.ttlMs),
        });
        this.#enforceBound(op.maxEntries ?? DEFAULT_MAX_ENTRIES, now);

        return { status: "ok", generation, value: String(next) };
      }

      case "delete": {
        if (op.ifGeneration !== undefined && op.ifGeneration !== currentGeneration) {
          return current === undefined
            ? { status: "conflict", generation: 0 }
            : { status: "conflict", generation: current.generation, value: current.value };
        }

        if (current !== undefined) this.#table.delete(op.key);

        return { status: "ok", generation: 0 };
      }
    }
  }

  /** Drops expired entries first, then the oldest writes; the entry written last always has the highest generation. */
  #enforceBound(maxEntries: number, now: number): void {
    const entryLimit = Math.max(1, Math.trunc(maxEntries));
    const current = this.#table.stats();

    if (current.count <= entryLimit && current.totalChars <= this.#maxTotalChars) return;
    this.#table.purgeExpired(now);
    const afterPurge = this.#table.stats();
    const overflow = afterPurge.count - entryLimit;

    if (overflow > 0) this.#table.evictOldest(overflow);

    if (
      overflow > 0
        ? this.#table.stats().totalChars > this.#maxTotalChars
        : afterPurge.totalChars > this.#maxTotalChars
    )
      this.#table.evictToChars(this.#maxTotalChars);
  }

  /** Alarm work: drops expired entries; returns the next expiry (undefined when the instance is empty). */
  sweep(now: number): number | undefined {
    this.#table.purgeExpired(now);

    return this.#table.nextExpiry();
  }

  nextExpiry(): number | undefined {
    return this.#table.nextExpiry();
  }

  size(): number {
    return this.#table.count();
  }
}
