/**
 * Package-internal primitives shared by Durable Object stub proxies (`control-plane-stub.ts`, `code-update-retry.ts`,
 * `dev-state-bridge.ts`) and `ControlPlane` part RPC dispatch (`control-plane.ts`, `compose.ts`).
 */
import type { ControlPlanePart } from "./control-plane.ts";

/** Members of a Durable Object stub that are the runtime's own (never RPC methods or ControlPlane parts). */
export const STUB_OWN_MEMBERS: ReadonlySet<string> = new Set(["id", "name", "fetch", "connect"]);

/**
 * Whether `key` names a member every object has (`toString`, `valueOf`, `constructor`, …) or `toJSON`, which
 * serializers look up: the runtime's own, never an RPC method (`JSON.stringify` or a log would otherwise send a call).
 */
export const isObjectMember = (key: string): boolean => key in Object.prototype || key === "toJSON";

/** An opaque argument or result of a Durable Object RPC call: passed untouched and never read by stub proxies. */
export interface RpcArgument {
  readonly opaque?: never;
}

/**
 * What a wrapped stub walks: the runtime's stub, a pipelined RPC promise, or a member of one. The runtime answers every
 * property of a stub or an RPC promise with another, and a call of a member with an RPC promise.
 */
export interface StubRemote {
  readonly [member: string | symbol]: StubRemote | undefined;
  (...args: RpcArgument[]): StubRemote | undefined;
}

/**
 * A value of the runtime a stub proxy reads members of: anything but `null` and `undefined`. Only that is checked: a
 * stub answers every member read with an RPC member, and calling one that is no function throws, as it would unwrapped.
 */
export const isStubRemote = <V>(value: V): value is V & StubRemote =>
  value !== null && value !== undefined;

/**
 * Reads an own runtime member (`fetch`, `id`, `name`, `toString`, …) from `value`, keeping `value` as the receiver for
 * methods while leaving `constructor` unbound so `constructor.name` stays intact for runtime stub checks.
 */
export const ownMember = (value: StubRemote, key: string | symbol): StubRemote | undefined => {
  const member = value[key];

  if (key === "constructor") return member;

  return typeof member === "function" ? member.bind(value) : member;
};

/** Lifecycle methods the org-wide base calls inside the ControlPlane object only; never reachable over RPC. */
export const INTERNAL_PART_METHODS: ReadonlySet<string> = new Set<keyof ControlPlanePart>([
  "sealPlaintext",
  "alarm",
  "wipe",
  "memberLeft",
  "teamDeleted",
  "teamMembersChanged",
  "apiKeysDeleted",
  "privateCredentialsChanged",
  "spendCredentials",
]);
