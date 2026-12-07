// `@commissary/state/testing`: helpers for workerd tests (`@cloudflare/vitest-plugin`) of a Durable Object on real
// SQLite storage, for state's tests and its dependants' (docs/DEVELOPMENT.md, "Tests"). Test files only.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { type ControlPlaneStub, unwrapControlPlaneStub } from "../src/control-plane-stub.ts";
import {
  CONTROL_PLANE_PARTS,
  type ControlPlaneParts,
  type OrgControlPlane,
  type PartRpcResult,
  type PartRpcValue,
} from "../src/control-plane.ts";

/**
 * The tables of the ControlPlane's org-wide base, as the ControlPlane named them before it was split into the base and
 * the areas' parts (#148): an area's tables come on top.
 */
export const ORG_WIDE_TABLES: ReadonlyArray<string> = [
  "api_key_settings",
  "api_keys",
  "management_keys",
  "members",
  "membership",
  "org_data_key",
  "removed_principals",
  "service_tokens",
  "session_instances",
  "spend_counters",
  "spend_limits",
  "spend_settings",
  "sso_domains",
  "sso_provider",
  "team_members",
  "teams",
];

/** The tables of a Durable Object's storage that are its own (not SQLite's or the runtime's), by name. */
const ownTables = (sql: SqlStorage): string[] =>
  sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name",
    )
    .toArray()
    .map((row) => row.name);

/** The object's own tables (not SQLite's or the runtime's), by name. */
export const tablesOf = <O extends Rpc.DurableObjectBranded>(
  stub: DurableObjectStub<O>,
): Promise<string[]> =>
  runInDurableObject(stub, (_instance, state) => ownTables(state.storage.sql));

/** Every row of every table of the object, as JSON text (what browsing its storage shows). */
export const storedText = <O extends Rpc.DurableObjectBranded>(
  stub: DurableObjectStub<O>,
): Promise<string> =>
  runInDurableObject(stub, (_instance, state) =>
    JSON.stringify(
      Object.fromEntries(
        ownTables(state.storage.sql).map((table) => [
          table,
          state.storage.sql.exec(`SELECT * FROM "${table}"`).toArray(),
        ]),
      ),
    ),
  );

/** The object's alarm (epoch ms), `null` when none is set. */
export const alarmOf = <O extends Rpc.DurableObjectBranded>(
  stub: DurableObjectStub<O>,
): Promise<number | null> =>
  runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());

/** Seeds `SessionState`'s SQLite tables (legacy schema without `size` by default) directly, for migration/prune tests. */
export const seedSessionStateTables = (
  sql: SqlStorage,
  options: {
    readonly withSize?: boolean;
    readonly row?: {
      readonly key: string;
      readonly value: string;
      readonly expiresAt: number;
    };
  } = {},
): void => {
  const withSize = options.withSize === true;
  const sizeCol = withSize ? ", size INTEGER NOT NULL DEFAULT 0" : "";
  sql.exec(
    `CREATE TABLE session_state_entries (
       key TEXT PRIMARY KEY,
       generation INTEGER NOT NULL,
       expires_at INTEGER NOT NULL,
       chunks INTEGER NOT NULL${sizeCol}
     )`,
  );
  sql.exec(
    `CREATE TABLE session_state_chunks (
       key TEXT NOT NULL,
       seq INTEGER NOT NULL,
       data TEXT NOT NULL,
       PRIMARY KEY (key, seq)
     ) WITHOUT ROWID`,
  );

  if (options.row !== undefined) {
    if (withSize) {
      sql.exec(
        "INSERT INTO session_state_entries (key, generation, expires_at, chunks, size) VALUES (?, 1, ?, 1, ?)",
        options.row.key,
        options.row.expiresAt,
        options.row.value.length,
      );
    } else {
      sql.exec(
        "INSERT INTO session_state_entries (key, generation, expires_at, chunks) VALUES (?, 1, ?, 1)",
        options.row.key,
        options.row.expiresAt,
      );
    }

    sql.exec(
      "INSERT INTO session_state_chunks (key, seq, data) VALUES (?, 0, ?)",
      options.row.key,
      options.row.value,
    );
  }
};

/**
 * Evicts a ControlPlane Durable Object (accepts either a raw stub or a stub wrapped by `controlPlaneOf` /
 * `controlPlaneStub`, unwrapping the runtime `Fetcher` that workerd's `evictDurableObject` requires).
 */
export const evictControlPlane = <O extends Rpc.DurableObjectBranded>(
  stub: ControlPlaneStub<O> | DurableObjectStub<O>,
): Promise<void> => evictDurableObject(unwrapControlPlaneStub(stub));

/**
 * Runs `callback` inside the ControlPlane Durable Object pointed to by `stub`, recovering its concrete class type `O`
 * even when `stub` was wrapped by `controlPlaneOf` / `controlPlaneStub`.
 */
export const runInControlPlane = <O extends Rpc.DurableObjectBranded, R>(
  stub: ControlPlaneStub<O> | DurableObjectStub<O>,
  callback: (instance: O, state: DurableObjectState) => R | Promise<R>,
): Promise<R> => runInDurableObject(unwrapControlPlaneStub(stub), callback);

/** Reaches an area part inside a ControlPlane Durable Object (`runInControlPlane`); test-only, never over RPC. */
export const inObjectPart = <P extends ControlPlaneParts, K extends keyof P>(
  plane: OrgControlPlane<P>,
  name: K,
): P[K] => plane[CONTROL_PLANE_PARTS][name];

/** Any value returned by a fake ControlPlane part method in tests. */
type FakePartReturn =
  | object
  | string
  | number
  | boolean
  | bigint
  | symbol
  | null
  | undefined
  | void;

/** A fake ControlPlane part passed to {@link fakeControlPlaneStub}: any in-memory part object. */
export interface FakeControlPlanePart {
  readonly [method: string]: ((...args: never[]) => FakePartReturn) | undefined;
}

/** A fake ControlPlane part indexed by method name for in-memory `invokePart` dispatch in tests. */
interface FakePartDispatch {
  readonly [method: string]: ((...args: PartRpcValue[]) => PartRpcResult) | undefined;
}

/**
 * Views a fake part object by string method name for runtime dispatch in tests.
 *
 * SAFETY: every fake part passed to `fakeControlPlaneStub` is an object whose methods are checked with
 * `typeof member === "function"` before invocation.
 */
const isFakePartDispatch = (part: FakeControlPlanePart | undefined): part is FakePartDispatch =>
  part !== undefined;

/**
 * Builds a minimal fake ControlPlane stub whose `invokePart` dispatches to plain in-memory `parts`, optionally merged
 * with base `OrgControlPlane` stub methods (`base`). For tests that mock `env.CONTROL_PLANE.getByName(...)`.
 */
export const fakeControlPlaneStub = <
  P extends Readonly<Record<string, FakeControlPlanePart>>,
  B extends FakeControlPlanePart = Record<string, never>,
>(
  parts: P,
  base?: B,
): B & {
  invokePart(part: string, method: string, args: ReadonlyArray<PartRpcValue>): PartRpcResult;
} => ({
  // SAFETY: `base` defaults to an empty object when omitted; `invokePart` is added on top.
  ...(base as B),
  invokePart: (part, method, args) => {
    const target = parts[part];

    if (!isFakePartDispatch(target) || typeof target[method] !== "function")
      throw new TypeError(`${part}.${method} is not a ControlPlane part RPC method`);

    return target[method](...args);
  },
});

/** An in-memory Spend book, limits and the micro-USD in a dollar, for tests of the Spend ledger and its callers. */
export { limit, MemorySpendBook, USD } from "./support/spend.ts";
