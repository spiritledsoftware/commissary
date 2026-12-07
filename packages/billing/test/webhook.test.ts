// `POST /webhooks/polar` security & replay invariants: Standard Webhooks HMAC-SHA256 verification,
// tampered-body and stale-timestamp refusal, out-of-order replay idempotency, and plan/past-due transitions.
import { createHmac } from "node:crypto";
import { env } from "cloudflare:workers";
import { Context } from "effect";
import { HttpRouter } from "effect/http";
import { describe, expect, it } from "vite-plus/test";
import { newOrgId, type OrgId } from "@commissary/core";
import { controlPlaneOf, platformOf } from "@commissary/state";
import { type BillingBindings, BillingEnv } from "../src/api.ts";
import { BillingWebhookRoutes } from "../src/management.ts";
import { FREE_USAGE, seedRequestsUsed, TEST_POLAR } from "./testing.ts";

const { handler } = HttpRouter.toWebHandler(BillingWebhookRoutes, { disableLogger: true });

let delivery = 0;

const webhook = (
  type: string,
  org: string,
  fields: Record<string, unknown> = {},
  options: {
    readonly secret?: string;
    readonly signed?: boolean;
    readonly atMs?: number;
  } = {},
) => {
  const body = JSON.stringify({
    type,
    timestamp: new Date().toISOString(),
    data: {
      id: "sub_1",
      status: "active",
      cancel_at_period_end: false,
      created_at: "2026-01-01T00:00:00Z",
      modified_at: new Date(Date.now() - 60_000).toISOString(),
      product_id: TEST_POLAR.productId,
      customer_id: "cus_1",
      customer: { id: "cus_1", external_id: org },
      ...fields,
    },
  });

  const id = `msg_${(delivery += 1)}`;
  const timestamp = String(Math.floor((options.atMs ?? Date.now()) / 1000));

  const signature = createHmac("sha256", options.secret ?? TEST_POLAR.webhookSecret)
    .update(`${id}.${timestamp}.${body}`)
    .digest("base64");

  return {
    body,
    headers:
      options.signed === false
        ? {}
        : {
            "webhook-id": id,
            "webhook-timestamp": timestamp,
            "webhook-signature": `v1,${signature}`,
          },
  };
};

const deliver = async (
  sent: { readonly body: string; readonly headers: Record<string, string> },
  bindings: BillingBindings = env,
) =>
  await handler(
    new Request("https://app.example.com/webhooks/polar", {
      method: "POST",
      headers: { "content-type": "application/json", ...sent.headers },
      body: sent.body,
    }),
    Context.make(BillingEnv, bindings),
  );

const registeredOrg = async (): Promise<OrgId> => {
  const id = newOrgId();

  await platformOf(env).createOrg(
    { slug: `org-${crypto.randomUUID().slice(0, 8)}`, name: "Org", id },
    Date.now(),
  );

  return id;
};

const partOf = (org: OrgId) => controlPlaneOf(env, org).billing();

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

describe("POST /webhooks/polar", () => {
  it("refuses unsigned, wrongly signed, tampered-body, and stale-timestamp webhooks with 401 and mutates nothing", async () => {
    const org = await registeredOrg();
    const valid = webhook("subscription.active", org);

    const refused = [
      webhook("subscription.active", org, {}, { signed: false }),
      webhook("subscription.active", org, {}, { secret: "not-polar" }),
      { ...valid, body: valid.body.replace("sub_1", "sub_2") },
      webhook("subscription.active", org, {}, { atMs: Date.now() - 10 * 60_000 }),
    ];

    for (const sent of refused) expect((await deliver(sent)).status).toBe(401);
    expect(await partOf(org).plan()).toBe("free");
  });

  it("applies verified active -> past_due -> active -> revoked transitions and ignores stale replays", async () => {
    const org = await registeredOrg();
    const active = webhook("subscription.active", org, { modified_at: minutesAgo(10) });

    expect((await deliver(active)).status).toBe(200);
    expect(await partOf(org).plan()).toBe("payg");

    // Past due holds the org to Free limits until active again.
    await seedRequestsUsed(env, org, Date.now(), FREE_USAGE.requests);
    await deliver(
      webhook("subscription.past_due", org, { status: "past_due", modified_at: minutesAgo(5) }),
    );
    expect(await partOf(org).plan()).toBe("payg");
    expect((await partOf(org).admit(Date.now())).ok).toBe(false);

    await deliver(webhook("subscription.active", org, { modified_at: minutesAgo(3) }));
    expect((await partOf(org).admit(Date.now())).ok).toBe(true);

    // Revoked moves to Free; replaying an older active webhook does not revert it.
    await deliver(
      webhook("subscription.revoked", org, { status: "canceled", modified_at: minutesAgo(1) }),
    );
    expect((await deliver(active)).status).toBe(200);
    expect(await partOf(org).plan()).toBe("free");
  });

  it("returns 404 without the webhook secret or on self-hosted deployments", async () => {
    const org = await registeredOrg();

    for (const bindings of [
      { ...env, POLAR_WEBHOOK_SECRET: undefined },
      { ...env, COMMISSARY_MODE: undefined },
    ])
      expect((await deliver(webhook("subscription.active", org), bindings)).status).toBe(404);
  });
});
