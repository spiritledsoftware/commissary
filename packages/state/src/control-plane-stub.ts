/**
 * Client-side stub wrapper for a composed ControlPlane Durable Object (`controlPlaneOf` / `controlPlaneStub`).
 *
 * Each area part is an ordinary internal class (not an `RpcTarget`) invoked through {@link OrgControlPlane.invokePart},
 * a single plain-data RPC call (`rpcCallCount: 1`). {@link controlPlaneStub} wraps a Durable Object stub in a
 * lightweight client-side Proxy so callers keep typed `stub.models().pick(…)` / `stub.tools().x(…)` /
 * `stub.billing().x(…)` ergonomics without returning or retaining an `RpcTarget` stub across the RPC boundary.
 */
import {
  CONTROL_PLANE_PARTS,
  type ControlPlanePart,
  OrgControlPlane,
  type PartRpcValue,
  type StateControlPlane,
} from "./control-plane.ts";
import {
  isObjectMember,
  isStubRemote,
  ownMember,
  STUB_OWN_MEMBERS,
  type StubRemote,
} from "./stub-proxy.ts";

/**
 * An area's view of an org's ControlPlane carrying parts `P` (plain-data RPC via `invokePart`). Each area's env view
 * (`ModelsControlPlane`, `ToolsControlPlane`, `BillingControlPlane`) extends this so `ControlPlaneStub` exposes typed
 * `stub.<part>().<method>(…)` accessors while raw `DurableObjectStub`s never expose `RpcTarget` part methods.
 */
export interface ControlPlaneWithParts<P> extends Rpc.DurableObjectBranded {
  readonly [CONTROL_PLANE_PARTS]: P;
  invokePart(
    part: string,
    method: string,
    args: ReadonlyArray<PartRpcValue>,
  ): PartRpcValue | Promise<PartRpcValue | undefined> | undefined;
}

/** A single area part as the client-side stub wrapper sees it: each method sends one plain-data `invokePart` call. */
export type PartProxy<Part> = {
  readonly [M in Exclude<keyof Part, keyof ControlPlanePart>]: Part[M] extends (
    ...args: infer A
  ) => infer R
    ? (...args: A) => Promise<Awaited<R>>
    : never;
};

/** The synchronous part accessors on a wrapped ControlPlane stub: `stub.models().x(…)`. */
export type PartAccessors<P> = {
  readonly [K in keyof P as string extends K ? never : K]: () => PartProxy<P[K]>;
};

declare const CONTROL_PLANE_STUB_TARGET: unique symbol;

/** Carries the original Durable Object type `T` across a wrapped stub so test helpers recover `T`. */
interface ControlPlaneStubBrand<T extends Rpc.DurableObjectBranded> {
  readonly [CONTROL_PLANE_STUB_TARGET]?: T;
}

/** A wrapped ControlPlane stub with typed part accessors (`stub.models().x(…)`). */
export type ControlPlaneStub<T extends Rpc.DurableObjectBranded = StateControlPlane> =
  DurableObjectStub<T> &
    ControlPlaneStubBrand<T> &
    (T extends { readonly [CONTROL_PLANE_PARTS]: infer P } ? PartAccessors<P> : {});

/** A ControlPlane stub exposing plain-data `invokePart`. */
interface PartInvoker {
  invokePart(
    part: string,
    method: string,
    args: ReadonlyArray<PartRpcValue>,
  ): PartRpcValue | Promise<PartRpcValue | undefined> | undefined;
}

const hasInvokePart = (stub: StubRemote): stub is StubRemote & PartInvoker =>
  typeof stub["invokePart"] === "function";

/** Maps each wrapped proxy back to its underlying runtime stub (for test eviction helpers and idempotency). */
const rawStubs = new WeakMap<DurableObjectStub, DurableObjectStub>();

/**
 * Returns the underlying runtime stub if `stub` was wrapped by {@link controlPlaneStub}, else `stub` itself.
 * Package-internal: used by `@commissary/state/testing` (`evictControlPlane`, `runInControlPlane`).
 */
export const unwrapControlPlaneStub = <T extends Rpc.DurableObjectBranded>(
  stub: ControlPlaneStub<T> | DurableObjectStub<T>,
): DurableObjectStub<T> => {
  const raw = rawStubs.get(stub);

  // SAFETY: `rawStubs` only maps a wrapped `ControlPlaneStub<T>` back to its underlying `DurableObjectStub<T>`.
  return raw === undefined ? stub : (raw as DurableObjectStub<T>);
};

/** Calls a direct `OrgControlPlane` RPC method keeping `target` as receiver (safe on raw, retrying, and dev-bridged stubs). */
const callBaseMember = (target: StubRemote, key: string, args: PartRpcValue[]) => {
  if (typeof target[key] !== "function") throw new TypeError(`${key} is not an RPC method`);

  return target[key](...args);
};

/** Dispatches a part method through `target.invokePart(part, method, args)` with `target` as receiver. */
const invokePartOn = (target: StubRemote, part: string, method: string, args: PartRpcValue[]) => {
  if (!hasInvokePart(target)) throw new TypeError("ControlPlane stub does not support invokePart");

  return target.invokePart(part, method, args);
};

/** Local client-side proxy representing one ControlPlane area part. */
interface LocalPartProxy {
  readonly [method: string]: (
    ...args: PartRpcValue[]
  ) => PartRpcValue | Promise<PartRpcValue | undefined> | undefined;
}

/** Lightweight local Proxy for one area part: each method call sends a single `invokePart` RPC call. */
const makePartProxy = (target: StubRemote, part: string): LocalPartProxy => {
  const empty: LocalPartProxy = {};

  return new Proxy(empty, {
    get: (_partTarget, method) => {
      if (method === "then" || typeof method === "symbol" || isObjectMember(method))
        return undefined;

      return (...args: PartRpcValue[]) => invokePartOn(target, part, method, args);
    },
  });
};

/**
 * Wraps a `ControlPlane` Durable Object stub so `stub.<part>().<method>(…)` dispatches through a single plain-data
 * `invokePart(part, method, args)` RPC call with no `RpcTarget` stub created or retained on the Durable Object.
 * Idempotent: an already-wrapped stub is returned unchanged.
 */
export const controlPlaneStub = <T extends Rpc.DurableObjectBranded>(
  stub: ControlPlaneStub<T> | DurableObjectStub<T>,
): ControlPlaneStub<T> => {
  if (rawStubs.has(stub)) {
    // SAFETY: `rawStubs` only tracks proxies already returned by `controlPlaneStub`.
    return stub as ControlPlaneStub<T>;
  }

  if (!isStubRemote(stub)) throw new TypeError("expected a ControlPlane stub");

  const partProxies = new Map<string, LocalPartProxy>();

  const getPart = (name: string): LocalPartProxy => {
    let proxy = partProxies.get(name);

    if (proxy === undefined) {
      proxy = makePartProxy(stub, name);
      partProxies.set(name, proxy);
    }

    return proxy;
  };

  const wrapped: DurableObjectStub = new Proxy(stub, {
    get: (_target, key) => {
      if (key === "then") return undefined;

      if (key === "parts")
        throw new TypeError("ControlPlane.parts is internal; reach a part through stub.<part>()");

      if (typeof key === "symbol" || STUB_OWN_MEMBERS.has(key) || isObjectMember(key))
        return ownMember(stub, key);

      if (key in OrgControlPlane.prototype)
        return (...args: PartRpcValue[]) => callBaseMember(stub, key, args);

      return () => getPart(key);
    },
  });

  rawStubs.set(wrapped, stub);

  // SAFETY: `wrapped` forwards all `DurableObjectStub<T>` members to `stub` and answers every part name with a local
  // proxy dispatching through `stub.invokePart`.
  return wrapped as ControlPlaneStub<T>;
};
