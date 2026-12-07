/**
 * The ControlPlane a Worker binds (`CONTROL_PLANE`, one object per org): the org-wide base ({@link OrgControlPlane})
 * composed with the areas' parts (#134 "How an area's ControlPlane part works", #148). The Worker lists its areas
 * explicitly, `export class ControlPlane extends composeControlPlane({ models: (ctx, env, core) => new ModelsPart(ctx,
 * env, core) }) {}`; there is no registry.
 *
 * Each area part is an ordinary internal class (not an `RpcTarget`) constructed once per object and invoked through
 * {@link OrgControlPlane.invokePart}, a single plain-data RPC call (`rpcCallCount: 1`). Client stubs wrap the object
 * via `controlPlaneStub` / `controlPlaneOf` (`control-plane-stub.ts`) so callers keep typed `stub.models().pick(…)` /
 * `stub.tools().x(…)` / `stub.billing().x(…)` ergonomics without returning or retaining an `RpcTarget` stub across the
 * Durable Object RPC boundary.
 */
import { RpcTarget } from "cloudflare:workers";
import {
  CONTROL_PLANE_PARTS,
  type ControlPlanePart,
  type ControlPlaneParts,
  OrgControlPlane,
  type OrgCore,
  type PartFactories,
  type PartRpcValue,
} from "./control-plane.ts";
import type { StateObjectEnv } from "./env.ts";
import { INTERNAL_PART_METHODS } from "./stub-proxy.ts";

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

/** What the base sets on each instance (`DurableObject`'s `ctx` and `env`, its own fields): a part's name would collide. */
const INSTANCE_MEMBERS: ReadonlySet<string> = new Set(["ctx", "env", "parts", "started"]);

/** Owning ControlPlane and part name for a temporary legacy `RpcTarget` wrapper (expand-then-contract bridge). */
const legacyBindings = new WeakMap<
  RpcTarget,
  { readonly plane: OrgControlPlane<ControlPlaneParts>; readonly name: string }
>();

/** Cached legacy `RpcTarget` subclasses per part prototype (expand-then-contract bridge for older deployed callers). */
const legacyTargetClasses = new WeakMap<object, new () => RpcTarget>();

/**
 * Wraps a plain internal part in a temporary `RpcTarget` subclass whose methods forward to `plane.invokePart(...)`.
 * Used only by older deployed caller Workers that still invoke `stub.<part>().<method>(…)` directly during the
 * expand-then-contract rolling deploy window (`docs/DEVELOPMENT.md`, "State RPC: expand, then contract").
 */
const legacyTargetFor = (
  plane: OrgControlPlane<ControlPlaneParts>,
  name: string,
  part: ControlPlanePart,
): RpcTarget => {
  const proto = Reflect.getPrototypeOf(part);

  if (proto === null) throw new Error(`ControlPlane part "${name}" has no prototype`);

  let Target = legacyTargetClasses.get(proto);

  if (Target === undefined) {
    class LegacyPartRpcTarget extends RpcTarget {}

    const seen = new Set<string>(INTERNAL_PART_METHODS);
    let current: object | null = proto;

    while (current !== null && current !== Object.prototype) {
      for (const key of Object.getOwnPropertyNames(current)) {
        if (seen.has(key) || key in Object.prototype) continue;
        seen.add(key);

        const descriptor = Object.getOwnPropertyDescriptor(current, key);

        if (typeof descriptor?.value !== "function") continue;

        Object.defineProperty(LegacyPartRpcTarget.prototype, key, {
          configurable: true,
          value(this: RpcTarget, ...args: PartRpcValue[]) {
            const binding = legacyBindings.get(this);

            if (binding === undefined)
              throw new Error(`legacy ControlPlane part "${name}" is unbound`);

            return binding.plane.invokePart(binding.name, key, args);
          },
        });
      }

      current = Reflect.getPrototypeOf(current);
    }

    Target = LegacyPartRpcTarget;
    legacyTargetClasses.set(proto, Target);
  }

  const wrapper = new Target();

  legacyBindings.set(wrapper, { plane, name });

  return wrapper;
};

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

  // Expand-then-contract bridge (docs/DEVELOPMENT.md, "State RPC: expand, then contract"): keep the legacy
  // `ControlPlane.prototype[name]` RpcTarget accessor for one release so older deployed caller Workers still work
  // while `State` deploys ahead of them (ADR 0030). Omitted from the TypeScript type so new callers only reach parts
  // through `controlPlaneOf` / `controlPlaneStub` -> plain-data `invokePart`. Remove in the follow-up release.
  for (const name of names) {
    Object.defineProperty(ControlPlane.prototype, name, {
      configurable: true,
      value(this: OrgControlPlane<PartsOf<M>>): RpcTarget {
        const part = this[CONTROL_PLANE_PARTS][name];

        if (part === undefined) throw new TypeError(`unknown ControlPlane part "${name}"`);

        return legacyTargetFor(this, name, part);
      },
    });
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
