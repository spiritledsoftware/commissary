/**
 * The ControlPlane stubs of an org (ADR 0021): an org's state lives in its own ControlPlane Durable Object, named by the
 * org id. The pure org model (`OrgId`, `GLOBAL_ORG`, `CurrentOrg`, org-scoped names) is `@commissary/core`.
 *
 * {@link controlPlaneOf} is the only place that turns an org into a ControlPlane stub.
 */
import type { OrgId } from "@commissary/core";
import { type ControlPlaneStub, controlPlaneStub } from "./control-plane-stub.ts";

/**
 * The ControlPlane of `org`: its Durable Object is named by the org id and wrapped with {@link controlPlaneStub} so
 * area part calls (`stub.models().x()`, `stub.tools().x()`, `stub.billing().x()`) dispatch through a single plain-data
 * `invokePart` RPC call. The stub has the type of the caller's view of `CONTROL_PLANE` (`StateEnv`, `ModelsEnv`, …).
 */
export const controlPlaneOf = <T extends Rpc.DurableObjectBranded>(
  env: { readonly CONTROL_PLANE: DurableObjectNamespace<T> },
  org: OrgId,
): ControlPlaneStub<T> => controlPlaneStub(env.CONTROL_PLANE.getByName(org));
