// Stored secrets (`@commissary/state`'s `secrets/`): the raw rows of a ControlPlane and its data key wrapped under
// another secrets key, reached through storage and a restart (`evictControlPlane`).
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { ControlPlane } from "../worker.ts";
import type { OrgId } from "@commissary/core";
import { type ControlPlaneStub, openDataKey, type SecretsKeys } from "@commissary/state";
import { evictControlPlane } from "@commissary/state/testing";

type Stub = ControlPlaneStub<ControlPlane> | DurableObjectStub<ControlPlane>;

/** A secrets key nobody configured: the data key does not open under it. */
export const UNRELATED_SECRETS_KEY =
  "commissary-test-unrelated-secrets-key-0123456789abcdef012345678901";

/** The data key of `org`'s ControlPlane, opened from its storage under `keys` (the test bindings by default). */
const openStored = (state: DurableObjectState, org: OrgId, keys: SecretsKeys) =>
  openDataKey({
    sql: state.storage.sql,
    transaction: (body) => state.storage.transactionSync(body),
    org,
    keys: () => keys,
    sealStored: () => {
      throw new Error("the ControlPlane has no data key yet");
    },
  });

/** Restarts the ControlPlane: the next call constructs it again from its storage. */
export const restart = async (stub: Stub): Promise<void> => {
  await evictControlPlane(stub);
};

/** The stored (wrapped) data key of the ControlPlane. */
export const wrappedDataKey = (stub: Stub): Promise<string | undefined> =>
  runInDurableObject(
    stub,
    (_instance, state) =>
      state.storage.sql
        .exec<{ wrapped: string }>("SELECT wrapped FROM org_data_key WHERE id = 1")
        .toArray()[0]?.wrapped,
  );

/**
 * Wraps the ControlPlane's data key under `secret` instead of the test key, as a stage whose secrets key was `secret`
 * left it, and answers the wrapped key it stored; the ControlPlane restarts.
 */
export const wrapDataKeyUnder = async (stub: Stub, org: OrgId, secret: string): Promise<string> => {
  const wrapped = await runInDurableObject(stub, async (_instance, state) => {
    // A rotation from the test key to `secret` (`openDataKey` wraps it again under the current key).
    await openStored(state, org, { current: secret, previous: env.SECRETS_KEY });

    return state.storage.sql
      .exec<{ wrapped: string }>("SELECT wrapped FROM org_data_key WHERE id = 1")
      .one().wrapped;
  });

  await restart(stub);

  return wrapped;
};
