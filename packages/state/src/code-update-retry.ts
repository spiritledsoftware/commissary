/**
 * Callers of the state Worker retry once on a code-update reset (ADR 0030, #128). Deploying the state Worker restarts
 * its Durable Objects, and a call in flight at that moment fails with "Durable Object reset because its code was
 * updated." (in-memory state only: what the object had stored stays). {@link retryOnCodeUpdate} wraps a Worker's state
 * bindings so that every call through them is sent once more, on a new stub, when it fails that way; any other failure,
 * and a second reset, reaches the caller unchanged.
 *
 * A wrapped stub behaves as the runtime's: a call is sent when it is made, and a ControlPlane part call
 * (`controlPlaneOf(env, org).models().pick(…)`) sends one `invokePart` RPC call (plain data, no `RpcTarget` stub).
 * The retry replays the call (or any chained RPC call) on a new stub, which the wrapped stub then keeps for its later
 * calls, because a stub that threw may stay broken (Cloudflare's "Error handling" guide). A stub's `id`, `name`,
 * `fetch` and `connect` and the members every object has (`toString`, `toJSON`, …) are the runtime's own, never
 * retried: a request body is read once.
 *
 * Limits: the replay sends the same arguments again, so an argument that can be sent once only (a stream) fails the
 * retry. A call the reset cut off may already have stored what it wrote, and the retry sends it again all the same:
 * resets happen only while the state Worker deploys, and #128 chose one retry over failing every call in flight.
 */
import type { StateBindings } from "./env.ts";
import {
  isObjectMember,
  isStubRemote,
  ownMember,
  type RpcArgument,
  STUB_OWN_MEMBERS,
  type StubRemote,
} from "./stub-proxy.ts";

/** The runtime's message for a call that a deploy of the Durable Object's code cut off. */
const CODE_UPDATE_RESET = "reset because its code was updated";

/** Whether `cause` is the failure of a call that a deploy of the Durable Object's code cut off. */
export const isCodeUpdateReset = (cause: unknown): boolean =>
  cause instanceof Error && cause.message.includes(CODE_UPDATE_RESET);

/** What the proxy of a step stands for: a member that may be called, or the result of a call. */
type RemoteCall = (...args: RpcArgument[]) => void;

/** `stub` as a {@link StubRemote}, whose members are read and called. */
const remote = <V>(stub: V): V & StubRemote => {
  if (isStubRemote(stub)) return stub;

  throw new TypeError("a Durable Object namespace returned no stub");
};

/** How a step of a chain is reached again on a new stub. */
type Replay = (stub: StubRemote) => StubRemote | undefined;

/**
 * A step of a call chain: what it reached on the first stub and how to reach it again on another. A member
 * (`stub.verifyApiKey`, `stub.invokePart`) also names the step it is a member of, which a call of it keeps as its
 * receiver. A member is read only when it is awaited itself: a call reads it from its receiver.
 */
interface Step {
  readonly value: () => StubRemote | undefined;
  readonly replay: Replay;
  readonly member?: { readonly of: Step; readonly key: string };
}

/**
 * Calls `receiver`'s member `key` (or `receiver` itself) as the caller wrote it, so the receiver stays the call's
 * `this`; calling a missing member throws. (`Function.prototype.call` would not do: an RPC member answers `call` with
 * an RPC method of that name.)
 */
const invoke = (
  receiver: StubRemote | undefined,
  key: string | undefined,
  args: RpcArgument[],
): StubRemote => {
  const result = key === undefined ? receiver?.(...args) : receiver?.[key]?.(...args);

  if (result === undefined) throw new TypeError(`${key ?? "the value"} is not an RPC method`);

  return result;
};

/** The call of `step` with `args`: sent now on the first stub, and how to send it again on another. */
const called = (step: Step, args: RpcArgument[]): Step => {
  const { member } = step;

  // A member is called on what it is a member of, as the caller wrote it; anything else is called itself.
  const receiver = member === undefined ? step : member.of;

  const send = (stub?: StubRemote) =>
    invoke(stub === undefined ? receiver.value() : receiver.replay(stub), member?.key, args);

  const result = send();

  return { value: () => result, replay: send };
};

/** The member `key` of `step`. */
const memberOf = (step: Step, key: string): Step => ({
  value: () => step.value()?.[key],
  replay: (stub) => step.replay(stub)?.[key],
  member: { of: step, key },
});

/**
 * What `step` reached, settled: its value, or, when that failed with a code-update reset, the same chain replayed once
 * on a new stub.
 */
const settle = async (
  step: Step,
  fresh: () => StubRemote,
  replayed: (value: StubRemote | undefined) => void,
): Promise<StubRemote | undefined> => {
  try {
    // The runtime's RPC answer is a thenable though StubRemote does not type it as one; await needs a Promise.
    return await Promise.resolve(step.value());
  } catch (cause) {
    if (!isCodeUpdateReset(cause)) throw cause;

    const value = step.replay(fresh());

    replayed(value);

    return await Promise.resolve(value);
  }
};

/** The proxy of a step past the stub: a member or a call result, which is a promise and whose members are steps. */
const proxyOf = (step: Step, fresh: () => StubRemote): RemoteCall => {
  let settled: Promise<StubRemote | undefined> | undefined;

  // The replayed chain, once a reset made the step send it again: what its own members (`Symbol.dispose`) are read of.
  let replay: StubRemote | undefined;

  const settledOnce = (): Promise<StubRemote | undefined> =>
    (settled ??= settle(step, fresh, (value) => {
      replay = value;
    }));

  // The step's runtime value for the members that are not RPC: the replayed one once there is one.
  const runtimeMember = (key: string | symbol) => {
    const value = replay ?? step.value();

    return value && ownMember(value, key);
  };

  const handler: ProxyHandler<RemoteCall> = {
    get: (_target, key) => {
      switch (key) {
        case "then":
          return (
            onFulfilled?: (value: StubRemote | undefined) => StubRemote,
            onRejected?: (cause: unknown) => StubRemote,
          ) => settledOnce().then(onFulfilled, onRejected);
        case "catch":
          return (onRejected?: (cause: unknown) => StubRemote) => settledOnce().catch(onRejected);
        case "finally":
          return (onFinally?: () => void) => settledOnce().finally(onFinally);
        default:
          return typeof key === "symbol" || isObjectMember(key)
            ? runtimeMember(key)
            : proxyOf(memberOf(step, key), fresh);
      }
    },
    apply: (_target, _receiver, args: RpcArgument[]) => proxyOf(called(step, args), fresh),
  };

  // Never called itself: a function, of this proxy's own, only so that the proxy can be called (`handler.apply`).
  const target: RemoteCall = () => {};

  return new Proxy(target, handler);
};

/** A stub from `connect` whose RPC calls are retried once on a code-update reset ({@link retryOnCodeUpdate}). */
const retryingStub = <T extends Rpc.DurableObjectBranded | undefined>(
  connect: () => DurableObjectStub<T>,
): DurableObjectStub<T> => {
  const stub = connect();

  // The stub calls go to: the first one, then the one each replay connected, since a stub that threw may stay broken.
  let current: StubRemote = remote(stub);

  const fresh = (): StubRemote => (current = remote(connect()));

  const root: Step = { value: () => current, replay: (next) => next };

  return new Proxy(stub, {
    get: (_target, key) =>
      // The stub is no promise, and answers its own members; every other member is an RPC method.
      key === "then"
        ? undefined
        : typeof key === "symbol" || STUB_OWN_MEMBERS.has(key) || isObjectMember(key)
          ? ownMember(current, key)
          : proxyOf(memberOf(root, key), fresh),
  });
};

/** `namespace`, its stubs retrying each RPC call once on a code-update reset. */
export const retryingNamespace = <T extends Rpc.DurableObjectBranded | undefined>(
  namespace: DurableObjectNamespace<T>,
): DurableObjectNamespace<T> => ({
  newUniqueId: (options) => namespace.newUniqueId(options),
  idFromName: (name) => namespace.idFromName(name),
  idFromString: (id) => namespace.idFromString(id),
  get: (id, options) => retryingStub(() => namespace.get(id, options)),
  getByName: (name, options) => retryingStub(() => namespace.getByName(name, options)),
  jurisdiction: (jurisdiction) => retryingNamespace(namespace.jurisdiction(jurisdiction)),
});

const wrapped = new WeakMap<StateBindings, StateBindings>();

/**
 * `env` with the state Worker's namespaces (`CONTROL_PLANE`, `PLATFORM`, `SESSION_STATE`) wrapped so that each RPC call
 * is retried once on a code-update reset; the same copy for the same `env`, so caches keyed by `env` keep working. A
 * caller Worker's entry applies it to the `env` of every invocation.
 */
export const retryOnCodeUpdate = <E extends StateBindings>(env: E): E => {
  const known = wrapped.get(env);

  if (known !== undefined) {
    // SAFETY: `wrapped` maps an `env` only to the copy below made of that same `env`, which has its type.
    return known as E;
  }

  const copy: E = {
    ...env,
    CONTROL_PLANE: retryingNamespace(env.CONTROL_PLANE),
    PLATFORM: retryingNamespace(env.PLATFORM),
    SESSION_STATE: retryingNamespace(env.SESSION_STATE),
  };

  wrapped.set(env, copy);

  return copy;
};
