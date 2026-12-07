/**
 * SQLite-backed {@link StateTable} of the `SessionState` Durable Object.
 *
 * Values are split into chunks of 256 Ki UTF-16 units: a SQLite row (and a Durable Object storage value) is limited to
 * 2 MiB while the Go caches allow up to 16 MiB per entry.
 *
 * The schema is created lazily on the first write (`put`), never in the constructor: a read-only cache miss on an
 * unpopulated Durable Object executes no DDL and allocates no SQLite storage, and `SessionState` never re-creates
 * tables after `deleteAll()`.
 */
import type { StateRow, StateTable, TableStats } from "./engine.ts";

const CHUNK_UNITS = 256 * 1024;

interface EntryRow {
  [column: string]: SqlStorageValue;
  generation: number;
  expires_at: number;
  chunks: number;
}

interface ChunkRow {
  [column: string]: SqlStorageValue;
  data: string;
}

export class SqliteStateTable implements StateTable {
  readonly #sql: SqlStorage;
  #schemaReady: boolean;
  /** Whether `session_state_entries` already carries the `size` column (migrated lazily on first write for legacy DOs). */
  #hasSizeColumn: boolean;

  constructor(sql: SqlStorage) {
    this.#sql = sql;
    this.#schemaReady =
      sql.databaseSize > 0 &&
      sql
        .exec<{ [column: string]: SqlStorageValue; name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_state_entries'",
        )
        .toArray().length > 0;
    this.#hasSizeColumn = false;
  }

  /** True when the SQLite tables already exist on disk (populated instance, or an unpruned legacy empty instance). */
  hasTables(): boolean {
    return this.#schemaReady;
  }

  #ensureSchema(): void {
    if (!this.#schemaReady) {
      this.#sql.exec(
        `CREATE TABLE IF NOT EXISTS session_state_entries (
           key TEXT PRIMARY KEY,
           generation INTEGER NOT NULL,
           expires_at INTEGER NOT NULL,
           chunks INTEGER NOT NULL,
           size INTEGER NOT NULL DEFAULT 0
         )`,
      );
      this.#sql.exec(
        "CREATE INDEX IF NOT EXISTS session_state_entries_generation ON session_state_entries (generation)",
      );
      this.#sql.exec(
        "CREATE INDEX IF NOT EXISTS session_state_entries_expiry ON session_state_entries (expires_at)",
      );
      this.#sql.exec(
        `CREATE TABLE IF NOT EXISTS session_state_chunks (
           key TEXT NOT NULL,
           seq INTEGER NOT NULL,
           data TEXT NOT NULL,
           PRIMARY KEY (key, seq)
         ) WITHOUT ROWID`,
      );
      this.#schemaReady = true;
      this.#hasSizeColumn = true;

      return;
    }

    if (this.#hasSizeColumn) return;

    const columns = this.#sql
      .exec<{ [column: string]: SqlStorageValue; name: string }>(
        "PRAGMA table_info(session_state_entries)",
      )
      .toArray();

    if (!columns.some((column) => column.name === "size")) {
      this.#sql.exec(
        "ALTER TABLE session_state_entries ADD COLUMN size INTEGER NOT NULL DEFAULT 0",
      );
      this.#sql.exec(
        `UPDATE session_state_entries
         SET size = COALESCE(
           (SELECT SUM(LENGTH(data)) FROM session_state_chunks WHERE session_state_chunks.key = session_state_entries.key),
           0
         )`,
      );
    }

    this.#hasSizeColumn = true;
  }

  get(key: string): StateRow | undefined {
    if (!this.#schemaReady) return undefined;

    const entry = this.#sql
      .exec<EntryRow>(
        "SELECT generation, expires_at, chunks FROM session_state_entries WHERE key = ?",
        key,
      )
      .toArray()[0];

    if (entry === undefined) return undefined;

    const chunks = this.#sql
      .exec<ChunkRow>("SELECT data FROM session_state_chunks WHERE key = ? ORDER BY seq", key)
      .toArray();

    return {
      value: chunks.map((chunk) => chunk.data).join(""),
      generation: entry.generation,
      expiresAt: entry.expires_at,
    };
  }

  put(key: string, row: StateRow): void {
    this.#ensureSchema();

    const existing = this.#sql
      .exec<EntryRow>(
        "SELECT generation, expires_at, chunks FROM session_state_entries WHERE key = ?",
        key,
      )
      .toArray()[0];

    // The value only changes with a new generation: a sliding expiry update keeps the chunks.
    if (existing === undefined || existing.generation !== row.generation) {
      this.#sql.exec("DELETE FROM session_state_chunks WHERE key = ?", key);
      let seq = 0;

      for (let offset = 0; offset === 0 || offset < row.value.length; offset += CHUNK_UNITS) {
        this.#sql.exec(
          "INSERT INTO session_state_chunks (key, seq, data) VALUES (?, ?, ?)",
          key,
          seq++,
          row.value.slice(offset, offset + CHUNK_UNITS),
        );
      }

      this.#sql.exec(
        "INSERT OR REPLACE INTO session_state_entries (key, generation, expires_at, chunks, size) VALUES (?, ?, ?, ?, ?)",
        key,
        row.generation,
        row.expiresAt,
        seq,
        row.value.length,
      );

      return;
    }

    this.#sql.exec(
      "UPDATE session_state_entries SET expires_at = ? WHERE key = ?",
      row.expiresAt,
      key,
    );
  }

  delete(key: string): void {
    if (!this.#schemaReady) return;
    this.#sql.exec("DELETE FROM session_state_chunks WHERE key = ?", key);
    this.#sql.exec("DELETE FROM session_state_entries WHERE key = ?", key);
  }

  count(): number {
    if (!this.#schemaReady) return 0;

    return this.#sql
      .exec<{ [column: string]: SqlStorageValue; n: number }>(
        "SELECT COUNT(*) AS n FROM session_state_entries",
      )
      .one().n;
  }

  stats(): TableStats {
    if (!this.#schemaReady) return { count: 0, totalChars: 0 };

    if (!this.#hasSizeColumn) {
      const count = this.count();

      const totalChars = this.#sql
        .exec<{ [column: string]: SqlStorageValue; total: number }>(
          "SELECT COALESCE(SUM(LENGTH(data)), 0) AS total FROM session_state_chunks",
        )
        .one().total;

      return { count, totalChars };
    }

    const row = this.#sql
      .exec<{ [column: string]: SqlStorageValue; n: number; total: number }>(
        "SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS total FROM session_state_entries",
      )
      .one();

    return { count: row.n, totalChars: row.total };
  }

  purgeExpired(now: number): void {
    if (!this.#schemaReady) return;
    this.#sql.exec(
      "DELETE FROM session_state_chunks WHERE key IN (SELECT key FROM session_state_entries WHERE expires_at <= ?)",
      now,
    );
    this.#sql.exec("DELETE FROM session_state_entries WHERE expires_at <= ?", now);
  }

  evictOldest(count: number): void {
    if (!this.#schemaReady || count <= 0) return;
    const oldest = "SELECT key FROM session_state_entries ORDER BY generation LIMIT ?";
    this.#sql.exec(`DELETE FROM session_state_chunks WHERE key IN (${oldest})`, count);
    this.#sql.exec(`DELETE FROM session_state_entries WHERE key IN (${oldest})`, count);
  }

  evictToChars(maxChars: number): void {
    if (!this.#schemaReady) return;
    this.#ensureSchema();

    const rows = this.#sql
      .exec<{ [column: string]: SqlStorageValue; size: number }>(
        "SELECT size FROM session_state_entries ORDER BY generation",
      )
      .toArray();

    if (rows.length <= 1) return;

    let total = 0;

    for (const row of rows) total += row.size;

    if (total <= maxChars) return;

    let drop = 0;
    const maxDrops = rows.length - 1;

    while (drop < maxDrops && total > maxChars) {
      total -= rows[drop]?.size ?? 0;
      drop++;
    }

    if (drop > 0) this.evictOldest(drop);
  }

  nextExpiry(): number | undefined {
    if (!this.#schemaReady) return undefined;

    const row = this.#sql
      .exec<{ [column: string]: SqlStorageValue; next: number | null }>(
        "SELECT MIN(expires_at) AS next FROM session_state_entries",
      )
      .one();

    return row.next ?? undefined;
  }

  maxGeneration(): number {
    if (!this.#schemaReady) return 0;

    const row = this.#sql
      .exec<{ [column: string]: SqlStorageValue; max: number | null }>(
        "SELECT MAX(generation) AS max FROM session_state_entries",
      )
      .one();

    return row.max ?? 0;
  }
}
