/**
 * The ControlPlane a Worker binds (`CONTROL_PLANE`, one object per org): the org-wide base ({@link OrgControlPlane})
 * composed with the areas' parts (#134 "How an area's ControlPlane part works", #148). The Worker lists its areas
 * explicitly, `export class ControlPlane extends composeControlPlane({ models: (ctx, env, core) => new ModelsPart(ctx,
 * env, core) }) {}`; there is no registry.
 *
 * Each area part is an ordinary internal class (not an `RpcTarget`) constructed once per object and invoked through
 * {@link OrgControlPlane.invokePart}, a single plain-data RPC call (`rpcCallCount: 1`). {@link controlPlaneStub} (and
 * `controlPlaneOf`) wraps a stub in a lightweight client-side Proxy so callers keep typed `stub.models().pick(…)` /
 * `stub.tools().x(…)` / `stub.billing().x(…)` ergonomics without ever returning or retaining an `RpcTarget` stub across
 * the Durable Object RPC boundary.
 */
import {
  CONTROL_PLANE_PARTS,
  type ControlPlanePart,
  type ControlPlaneParts,
  OrgControlPlane,
  type OrgCore,
  type PartFactories,
  type PartRpcValue,
  type StateControlPlane,
} from "./control-plane.ts";
import type { StateObjectEnv } from "./env.ts";

/** How the composed ControlPlane constructs an area's part (`new ModelsPart(ctx, env, core)`). */
export type PartMaker<E> = (ctx: DurableObjectState, env: E, core: OrgCore) => ControlPlanePart;

/** The makers of the areas' parts, by name. */
export type PartMakers<E> = Readonly<Record<string, PartMaker<E>>>;

/** The parts `M` makes, by name. */
export type PartsOf<M extends PartMakers<never>> = { readonly [K in keyof M]: ReturnType<M[K]> };

/** The composed ControlPlane class, constructed by the runtime with the Worker's `env` (`E`: what the parts read). */
export type ComposedControlPlane<P extends ControlPlaneParts, E> = new (
  ctx: DurableObjectState,
  env: E,
) => OrgControlPlane<P>;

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

/** Reaches an area part inside a ControlPlane Durable Object (`runInDurableObject`); never callable over RPC. */
export const inObjectPart = <P extends ControlPlaneParts, K extends keyof P>(
  plane: OrgControlPlane<P>,
  name: K,
): P[K] => plane[CONTROL_PLANE_PARTS][name];

/** What the base sets on each instance (`DurableObject`'s `ctx` and `env`, its own fields): a part's name would collide. */
const INSTANCE_MEMBERS: ReadonlySet<string> = new Set(["ctx", "env", "parts", "started"]);

/**
 * The org-wide base with the parts `makers` construct. Each maker gets the Worker's `env` as its part's view (`E`);
 * the class is constructed with an `env` that is also {@link StateObjectEnv}. A name the base already answers (one of
 * its methods or fields, `alarm`, `env`, `invokePart`, …) is refused: the part would hide it, or be hidden.
 */
export const composeControlPlane = <E, M extends PartMakers<E>>(
  makers: M & PartMakers<E>,
): ComposedControlPlane<PartsOf<M>, StateObjectEnv & E> => {
  const names = Object.keys(makers);

  for (const name of names)
    if (name in OrgControlPlane.prototype || INSTANCE_MEMBERS.has(name))
      throw new Error(
        `a ControlPlane part cannot be named "${name}": the base has a member of that name`,
      );

  class ControlPlane extends OrgControlPlane<PartsOf<M>> {
    constructor(ctx: DurableObjectState, env: StateObjectEnv & E) {
      super(ctx, env, factories(makers, ctx, env));
    }
  }

  return ControlPlane;
};

/** The base's factories: each makes its part with the object's state and `env`. */
const factories = <E, M extends PartMakers<E>>(
  makers: M,
  ctx: DurableObjectState,
  env: E,
): PartFactories<PartsOf<M>> => {
  const made: Partial<Record<string, (core: OrgCore) => ControlPlanePart>> = {};

  for (const [name, make] of Object.entries<PartMaker<E>>(makers))
    made[name] = (core) => make(ctx, env, core);

  // SAFETY: `made` holds one factory for each name of `makers`, making that name's part.
  return made as PartFactories<PartsOf<M>>;
};

// --- client-side stub wrapper (plain-data `invokePart` dispatch) -------------------------------------------------

/** Members of a Durable Object stub that are the runtime's own (never ControlPlane parts). */
const STUB_OWN_MEMBERS: ReadonlySet<string> = new Set(["id", "name", "fetch", "connect"]);

/** Members every JS object has (`toString`, `valueOf`, …) or `toJSON`, which serializers look up. */
const isObjectMember = (key: string): boolean => key in Object.prototype || key === "toJSON";

/** A runtime Durable Object stub viewed for forwarding own and base RPC members (`code-update-retry.ts` style). */
interface StubRemote {
  readonly [member: string | symbol]: StubRemote | undefined;
  (...args: PartRpcValue[]): StubRemote | undefined;
}

/** A ControlPlane stub exposing plain-data `invokePart`. */
interface PartInvoker {
  invokePart(
    part: string,
    method: string,
    args: ReadonlyArray<PartRpcValue>,
  ): PartRpcValue | Promise<PartRpcValue | undefined> | undefined;
}

const isStubRemote = <S>(stub: S): stub is S & StubRemote => stub !== null && stub !== undefined;

const hasInvokePart = (stub: StubRemote): stub is StubRemote & PartInvoker =>
  typeof stub["invokePart"] === "function";

/** Maps each wrapped proxy back to its underlying runtime stub (for test eviction helpers and idempotency). */
const rawStubs = new WeakMap<DurableObjectStub, DurableObjectStub>();

/** Returns the underlying runtime stub if `stub` was wrapped by {@link controlPlaneStub}, else `stub` itself. */
export const unwrapControlPlaneStub = <T extends Rpc.DurableObjectBranded>(
  stub: ControlPlaneStub<T> | DurableObjectStub<T>,
): DurableObjectStub<T> => {
  const raw = rawStubs.get(stub);

  // SAFETY: `rawStubs` only maps a wrapped `ControlPlaneStub<T>` back to its underlying `DurableObjectStub<T>`.
  return raw === undefined ? stub : (raw as DurableObjectStub<T>);
};

/** Reads an own runtime member (`fetch`, `id`, `name`, `toString`, …) without disturbing `constructor.name`. */
const readOwnMember = (target: StubRemote, key: string | symbol): StubRemote | undefined => {
  const value = target[key];

  if (key === "constructor") return value;

  return typeof value === "function" ? value.bind(target) : value;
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
        return readOwnMember(stub, key);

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
