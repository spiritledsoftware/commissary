// Billing ControlPlane part invariants on real SQLite storage: Free limits & refund floor, billing cap,
// Polar subscription state machine & stale-event rejection, idempotent meter batches, unbilled orgs,
// browser/computer hours & billing-cap minute checks, and raised-ceiling windowing.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";
import { newOrgId } from "@commissary/core";
import { controlPlaneOf } from "@commissary/state";
import { FREE_USAGE, seedRequestsUsed, setPlan } from "./testing.ts";

const MID_MARCH = Date.UTC(2026, 2, 15, 12);

const FIRST_OF_APRIL = Date.UTC(2026, 3, 1);

const HOUR_MS = 3_600_000;

/** Requests above free usage that Pay as you go bills $50 for ($0.50 per 100,000). */
const FIFTY_DOLLARS_OF_REQUESTS = 10_000_000;

const billingOf = (org = newOrgId()) => ({ org, part: controlPlaneOf(env, org).billing() });

const change = (
  status: "active" | "past_due" | "ended",
  changedAt: number,
  subscriptionId = "sub_1",
) => ({ status, subscriptionId, customerId: "cus_1", changedAt });

describe("Free usage and billing cap", () => {
  it("enforces Free's 25k monthly limit without counting refusals, rolls over on UTC 1st, floors refunds at 0, and stops on downgrade", async () => {
    const { org, part } = billingOf();

    const first = await part.admit(MID_MARCH);

    if (!first.ok) throw new Error("expected ok");
    await part.refund(first.monthStart);
    await part.refund(first.monthStart);
    expect((await part.usage(MID_MARCH)).used.requests).toBe(0);

    await seedRequestsUsed(env, org, MID_MARCH, FREE_USAGE.requests - 1);
    expect((await part.admit(MID_MARCH)).ok).toBe(true);
    expect((await part.admit(MID_MARCH)).ok).toBe(false);
    expect((await part.usage(MID_MARCH)).used.requests).toBe(FREE_USAGE.requests);

    // Month boundary rollover preserves prior month's counter.
    expect((await part.admit(FIRST_OF_APRIL - 1)).ok).toBe(false);
    expect((await part.admit(FIRST_OF_APRIL)).ok).toBe(true);
    expect((await part.usage(MID_MARCH)).used.requests).toBe(FREE_USAGE.requests);
    expect((await part.usage(FIRST_OF_APRIL)).used.requests).toBe(1);

    // Downgrading PAYG -> Free while over free usage stops immediately.
    const downgraded = billingOf();
    await setPlan(env, downgraded.org, "payg");
    await seedRequestsUsed(env, downgraded.org, MID_MARCH, FREE_USAGE.requests + 10);
    await setPlan(env, downgraded.org, "free");
    expect((await downgraded.part.admit(MID_MARCH)).ok).toBe(false);
  });

  it("enforces the Pay-as-you-go billing cap exactly, never blocks free usage at $0 cap, applies cap changes immediately, and exempts unbilled orgs", async () => {
    const { org, part } = billingOf();

    await setPlan(env, org, "payg");
    await seedRequestsUsed(
      env,
      org,
      MID_MARCH,
      FREE_USAGE.requests + FIFTY_DOLLARS_OF_REQUESTS - 1,
    );

    expect((await part.admit(MID_MARCH)).ok).toBe(true);
    expect((await part.usage(MID_MARCH)).bill).toBe(50);

    const refused = await part.admit(MID_MARCH);
    expect(refused.ok).toBe(false);
    expect((await part.admit(FIRST_OF_APRIL)).ok).toBe(true);

    // Raising or removing the cap takes effect immediately.
    await part.setBillingCap(50.5);
    expect((await part.admit(MID_MARCH)).ok).toBe(true);
    await part.setBillingCap(null);
    await seedRequestsUsed(
      env,
      org,
      MID_MARCH,
      FREE_USAGE.requests + 5 * FIFTY_DOLLARS_OF_REQUESTS,
    );
    expect((await part.admit(MID_MARCH)).ok).toBe(true);

    // $0 cap still allows free usage, refuses the first billed request.
    const zeroCap = billingOf();
    await setPlan(env, zeroCap.org, "payg");
    await zeroCap.part.setBillingCap(0);
    await seedRequestsUsed(env, zeroCap.org, MID_MARCH, FREE_USAGE.requests - 1);
    expect((await zeroCap.part.admit(MID_MARCH)).ok).toBe(true);
    expect((await zeroCap.part.admit(MID_MARCH)).ok).toBe(false);

    // Unbilled orgs ignore the cap.
    const unbilled = billingOf();
    await unbilled.part.setUnbilled(true);
    await seedRequestsUsed(
      env,
      unbilled.org,
      MID_MARCH,
      FREE_USAGE.requests + FIFTY_DOLLARS_OF_REQUESTS,
    );
    expect((await unbilled.part.admit(MID_MARCH)).ok).toBe(true);
  });
});

describe("Polar subscription state machine", () => {
  it("handles active -> past_due (Free limits) -> active -> ended, rejects stale timestamps, and ignores events for superseded or ended subscriptions", async () => {
    const { org, part } = billingOf();

    expect(await part.applySubscription(change("active", MID_MARCH, "sub_1"))).toBe(true);
    expect(await part.applySubscription(change("active", MID_MARCH, "sub_1"))).toBe(false);

    await seedRequestsUsed(env, org, MID_MARCH, FREE_USAGE.requests);
    expect(await part.applySubscription(change("past_due", MID_MARCH + 1, "sub_1"))).toBe(true);
    expect(await part.plan()).toBe("payg");
    expect(await part.limitsPlan()).toBe("free");
    expect((await part.admit(MID_MARCH)).ok).toBe(false);

    // Unbilled overrides past_due limit hold.
    await part.setUnbilled(true);
    expect(await part.limitsPlan()).toBe("payg");
    await part.setUnbilled(false);

    expect(await part.applySubscription(change("active", MID_MARCH + 2, "sub_1"))).toBe(true);
    expect((await part.admit(MID_MARCH)).ok).toBe(true);

    // Owner ends immediately; stale active and later past_due for the ended sub are ignored,
    // while reactivating the same sub re-enables it.
    expect(await part.endSubscription(MID_MARCH + 10)).toBe("sub_1");
    expect(await part.plan()).toBe("free");
    expect(await part.applySubscription(change("active", MID_MARCH + 5, "sub_1"))).toBe(false);
    expect(await part.applySubscription(change("past_due", MID_MARCH + 20, "sub_1"))).toBe(false);

    // New subscription replaces old; late `ended` for old subscription is ignored.
    expect(await part.applySubscription(change("active", MID_MARCH + 30, "sub_2"))).toBe(true);
    expect(await part.applySubscription(change("ended", MID_MARCH + 40, "sub_1"))).toBe(false);
    expect(await part.plan()).toBe("payg");
  });
});

describe("Idempotent meter batches", () => {
  it("bills only delta above free usage, returns identical batch/externalIds across retries, and flushes owed usage on end without billing post-end or unbilled usage", async () => {
    const { org, part } = billingOf();

    await part.applySubscription(change("active", MID_MARCH));
    await seedRequestsUsed(env, org, MID_MARCH, FREE_USAGE.requests - 1);
    expect(await part.meterBatch(MID_MARCH)).toBeNull();

    // Retry returns the exact same batch & externalId even if new usage arrives while in flight.
    await seedRequestsUsed(env, org, MID_MARCH, FREE_USAGE.requests + 7);
    const pending = await part.meterBatch(MID_MARCH);
    await seedRequestsUsed(env, org, MID_MARCH, FREE_USAGE.requests + 9);
    expect(await part.meterBatch(MID_MARCH)).toEqual(pending);

    await part.meterBatchSent("wrong-batch-id");
    expect(await part.meterBatch(MID_MARCH)).toEqual(pending);

    await part.meterBatchSent(pending?.id ?? "");
    const delta = await part.meterBatch(MID_MARCH);
    expect(delta?.events.map((event) => event.amount)).toEqual([2]);
    await part.meterBatchSent(delta?.id ?? "");

    // Ending subscription freezes owed usage (40) and ignores post-end usage even after resubscribing.
    await seedRequestsUsed(env, org, MID_MARCH, FREE_USAGE.requests + 49);
    await part.applySubscription(change("ended", MID_MARCH + 1));
    await seedRequestsUsed(env, org, MID_MARCH, FREE_USAGE.requests + 60);

    const owed = await part.meterBatch(FIRST_OF_APRIL);
    expect(owed?.events).toEqual([expect.objectContaining({ unit: "requests", amount: 40 })]);
    await part.meterBatchSent(owed?.id ?? "");
    expect(await part.meterBatch(FIRST_OF_APRIL)).toBeNull();

    await part.applySubscription(change("active", FIRST_OF_APRIL, "sub_2"));
    expect(await part.meterBatch(FIRST_OF_APRIL)).toBeNull();

    // Unbilled flushes pre-unbilled owed usage only and bills nothing accrued while marked.
    const marked = billingOf();
    await marked.part.applySubscription(change("active", MID_MARCH));
    await seedRequestsUsed(env, marked.org, MID_MARCH, FREE_USAGE.requests + 40);
    await marked.part.setUnbilled(true);
    await seedRequestsUsed(env, marked.org, MID_MARCH, FREE_USAGE.requests + 90);

    const preUnbilled = await marked.part.meterBatch(MID_MARCH);
    expect(preUnbilled?.events).toEqual([
      expect.objectContaining({ unit: "requests", amount: 40 }),
    ]);
    await marked.part.meterBatchSent(preUnbilled?.id ?? "");

    await marked.part.setUnbilled(false);
    expect(await marked.part.meterBatch(MID_MARCH)).toBeNull();
    await seedRequestsUsed(env, marked.org, MID_MARCH, FREE_USAGE.requests + 93);
    expect((await marked.part.meterBatch(MID_MARCH))?.events).toEqual([
      expect.objectContaining({ unit: "requests", amount: 3 }),
    ]);
  });
});

describe("Browser/computer hours and raised ceilings", () => {
  it("enforces Free browser/computer limits, PAYG cap minute-boundary, $0.15/hr metering, and monotonic raised-rate windows", async () => {
    const free = billingOf();

    expect(await free.part.limitOf("computerHours", MID_MARCH)).toMatchObject({
      limit: "computer_hours",
      allowed: 0,
    });
    await free.part.addTime("browserHours", HOUR_MS, MID_MARCH);
    expect(await free.part.limitOf("browserHours", MID_MARCH)).toMatchObject({
      limit: "browser_hours",
      allowed: 1,
    });
    expect(await free.part.limitOf("browserHours", FIRST_OF_APRIL)).toBeUndefined();

    // PAYG $1 cap: 6h39m ($0.9975) passes, +1m hits cap for computer while free browser hour still passes.
    const payg = billingOf();
    await setPlan(env, payg.org, "payg");
    await payg.part.setCustomer("cus_1");
    await payg.part.setBillingCap(1);
    await payg.part.addTime("computerHours", (6 * 60 + 39) * 60_000, MID_MARCH);
    expect(await payg.part.limitOf("computerHours", MID_MARCH)).toBeUndefined();
    await payg.part.addTime("computerHours", 60_000, MID_MARCH);
    expect(await payg.part.limitOf("computerHours", MID_MARCH)).toMatchObject({
      limit: "billing_cap",
      allowed: 1,
    });
    expect(await payg.part.limitOf("browserHours", MID_MARCH)).toBeUndefined();

    // $0.15/hr above free usage (1 browser hour free, 0 computer hours free).
    await payg.part.addTime("browserHours", 3 * HOUR_MS, FIRST_OF_APRIL);
    await payg.part.addTime("computerHours", 2 * HOUR_MS, FIRST_OF_APRIL);
    expect((await payg.part.usage(FIRST_OF_APRIL)).bill).toBeCloseTo(0.6, 9);
    const batch = await payg.part.meterBatch(FIRST_OF_APRIL);
    expect(
      batch?.events
        .filter((event) => event.monthStart === FIRST_OF_APRIL)
        .map(({ unit, amount }) => ({ unit, amount })),
    ).toEqual([
      { unit: "browserHours", amount: 2 },
      { unit: "computerHours", amount: 2 },
    ]);

    // Raised ceiling never lowers plan's, and a stale-clock request never resets the current rate window.
    await free.part.raiseCeilings({ requestRate: 70 });

    for (let sent = 0; sent < 70; sent += 1)
      expect(await free.part.admitRate(MID_MARCH)).toBe(true);
    expect(await free.part.admitRate(MID_MARCH - 60_000)).toBe(false);
    expect(await free.part.admitRate(MID_MARCH + 59_999)).toBe(false);
    expect(await free.part.admitRate(MID_MARCH + 60_000)).toBe(true);

    await setPlan(env, free.org, "payg");
    expect((await free.part.ceilings()).requestRate).toBe(600);
  });
});
