// Billing routes security, RBAC, and financial transitions (src/routes.ts): billing cap admission, checkout/portal
// ownership and state guards, downgrade usage flush & cancel rollback, platform-admin-only unbilled/ceilings, and
// 404 when self-hosted or unconfigured.
import { env } from "cloudflare:workers";
import { Context, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { describe, expect, it } from "vite-plus/test";
import type { AccessIdentity, Principal } from "@commissary/auth";
import { AccessPrincipal } from "@commissary/auth";
import { BillingView } from "@commissary/contract/billing";
import { CurrentOrg, newOrgId, type OrgId } from "@commissary/core";
import { controlPlaneOf, platformOf } from "@commissary/state";
import { type BillingBindings, BillingEnv } from "../src/api.ts";
import { BillingRoutes } from "../src/management.ts";
import type { BillingProvider } from "../src/provider.ts";
import {
  BillingProviders,
  fakeBillingProvider,
  FREE_USAGE,
  seedRequestsUsed,
  setPlan,
} from "./testing.ts";

const { handler } = HttpRouter.toWebHandler(BillingRoutes, { disableLogger: true });

const OWNER: Principal = { kind: "user", email: "owner@acme.test", sub: "owner" };

const identity = (org: OrgId, principal: Principal, platformAdmin: boolean): AccessIdentity => ({
  principal,
  principalId: "user:owner@acme.test",
  callerScope: "scope",
  org,
  platformAdmin,
  role: "owner",
});

interface Call {
  readonly method?: string;
  readonly path?: string;
  readonly body?: unknown;
  readonly org?: OrgId;
  readonly bindings?: BillingBindings;
  readonly provider?: BillingProvider | undefined;
  readonly principal?: Principal;
  readonly platformAdmin?: boolean;
}

const call = async (options: Call = {}): Promise<Response> => {
  const org = options.org ?? newOrgId();
  const bindings = options.bindings ?? env;

  const base = Context.make(BillingEnv, bindings).pipe(
    Context.add(CurrentOrg, org),
    Context.add(
      AccessPrincipal,
      identity(org, options.principal ?? OWNER, options.platformAdmin ?? false),
    ),
  );

  const context =
    "provider" in options ? Context.add(base, BillingProviders, () => options.provider) : base;

  const init: RequestInit = { method: options.method ?? "GET" };

  if (options.body !== undefined) init.body = JSON.stringify(options.body);

  return await handler(
    new Request(`https://app.example.com/v9/management${options.path ?? "/billing"}`, init),
    context,
  );
};

const registeredOrg = async () => {
  const id = newOrgId();
  const slug = `acme-${crypto.randomUUID().slice(0, 8)}`;

  await platformOf(env).createOrg({ slug, name: "Acme", id }, Date.now());

  return { id, slug };
};

const view = async (response: Response) =>
  Schema.decodeUnknownSync(BillingView)(await response.json());

const activate = async (org: OrgId, subscriptionId = "sub_1", customerId = "cus_1") =>
  await controlPlaneOf(env, org)
    .billing()
    .applySubscription({
      status: "active",
      subscriptionId,
      customerId,
      changedAt: Date.now() - 1000,
    });

describe("billing routes", () => {
  it("applies PATCH /billing cap changes directly to admission and rejects invalid caps", async () => {
    const org = newOrgId();

    const admitted = async () => (await controlPlaneOf(env, org).billing().admit(Date.now())).ok;

    await activate(org);
    await seedRequestsUsed(env, org, Date.now(), FREE_USAGE.requests + 10_000_000);
    expect(await admitted()).toBe(false);

    const raised = await call({
      method: "PATCH",
      org,
      provider: fakeBillingProvider().provider,
      body: { billing_cap: 120.5 },
    });

    expect(raised.status).toBe(200);
    expect((await view(raised)).billing_cap).toBe(120.5);
    expect(await admitted()).toBe(true);

    await call({
      method: "PATCH",
      org,
      provider: fakeBillingProvider().provider,
      body: { billing_cap: null },
    });
    expect(await admitted()).toBe(true);

    expect(
      (
        await call({
          method: "PATCH",
          org,
          provider: fakeBillingProvider().provider,
          body: { billing_cap: -1 },
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await call({
          method: "PATCH",
          org,
          provider: fakeBillingProvider().provider,
          body: { billing_cap: 10.005 },
        })
      ).status,
    ).toBe(422);
  });

  it("enforces checkout and portal guards (single customer, no service tokens, no duplicate payg)", async () => {
    const { id } = await registeredOrg();
    const fake = fakeBillingProvider();

    expect(
      (await call({ method: "POST", path: "/billing/portal", org: id, provider: fake.provider }))
        .status,
    ).toBe(409);

    const first = await call({
      method: "POST",
      path: "/billing/checkout",
      org: id,
      provider: fake.provider,
    });

    expect(first.status).toBe(200);
    expect(await controlPlaneOf(env, id).billing().plan()).toBe("free");

    await call({ method: "POST", path: "/billing/checkout", org: id, provider: fake.provider });
    expect(fake.calls.filter((made) => made.call === "createCustomer")).toHaveLength(1);

    const byToken = await call({
      method: "POST",
      path: "/billing/checkout",
      org: id,
      provider: fake.provider,
      principal: { kind: "service", commonName: "ci" },
    });

    expect(byToken.status).toBe(403);

    await activate(id);
    expect(
      (await call({ method: "POST", path: "/billing/checkout", org: id, provider: fake.provider }))
        .status,
    ).toBe(409);
    expect(
      (await call({ method: "POST", path: "/billing/portal", org: id, provider: fake.provider }))
        .status,
    ).toBe(200);
  });

  it("flushes owed usage before cancelling on downgrade and keeps payg when cancellation fails", async () => {
    const org = newOrgId();
    const fake = fakeBillingProvider();

    await activate(org);
    await seedRequestsUsed(env, org, Date.now(), FREE_USAGE.requests + 42);

    fake.failing.add("cancelSubscription");
    expect(
      (
        await call({
          method: "POST",
          path: "/billing/plan",
          body: { plan: "free" },
          org,
          provider: fake.provider,
        })
      ).status,
    ).toBe(502);
    expect(await controlPlaneOf(env, org).billing().plan()).toBe("payg");

    fake.failing.delete("cancelSubscription");

    const ok = await call({
      method: "POST",
      path: "/billing/plan",
      body: { plan: "free" },
      org,
      provider: fake.provider,
    });

    expect(ok.status).toBe(200);
    expect((await view(ok)).plan).toBe("free");
    expect(fake.total("requests")).toBe(42);
    expect(
      (
        await call({
          method: "POST",
          path: "/billing/plan",
          body: { plan: "payg" },
          org,
          provider: fake.provider,
        })
      ).status,
    ).toBe(400);
  });

  it("restricts unbilled and ceilings to platform admins and blocks checkout/plan on unbilled orgs", async () => {
    const { id } = await registeredOrg();
    const fake = fakeBillingProvider();

    expect(
      (
        await call({
          method: "PUT",
          path: "/billing/unbilled",
          body: { unbilled: true },
          org: id,
          provider: undefined,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call({
          method: "PATCH",
          path: "/billing/ceilings",
          body: { request_rate: 1200 },
          org: id,
          provider: undefined,
        })
      ).status,
    ).toBe(403);

    const admin = { platformAdmin: true, provider: undefined, org: id } as const;

    expect(
      (await call({ ...admin, method: "PUT", path: "/billing/unbilled", body: { unbilled: true } }))
        .status,
    ).toBe(200);

    // Owners see unbilled status but never admin-only ceilings, and cannot start checkout or switch to Free.
    const ownerView = await view(await call({ org: id, provider: undefined }));

    expect(ownerView).toEqual(expect.objectContaining({ plan: "payg", unbilled: true }));
    expect(ownerView.ceilings).toBeUndefined();

    for (const path of ["/billing/checkout", "/billing/plan"])
      expect(
        (
          await call({
            method: "POST",
            path,
            body: { plan: "free" },
            org: id,
            provider: fake.provider,
          })
        ).status,
      ).toBe(409);

    await setPlan(env, id, "payg");

    const raised = await call({
      ...admin,
      method: "PATCH",
      path: "/billing/ceilings",
      body: { request_rate: 1200, browser_sessions: 10 },
    });

    expect((await view(raised)).ceilings?.request_rate).toEqual({ plan: 600, raised: 1200 });
  });

  it("answers 404 on a self-hosted deployment and on Polar routes when Polar is unconfigured", async () => {
    const selfHosted = { ...env, COMMISSARY_MODE: undefined };
    const noPolar = { ...env, POLAR_ACCESS_TOKEN: undefined };

    for (const [method, path, body] of [
      ["GET", "/billing", undefined],
      ["PATCH", "/billing", { billing_cap: 10 }],
      ["PUT", "/billing/unbilled", { unbilled: true }],
      ["PATCH", "/billing/ceilings", { request_rate: 1200 }],
      ["POST", "/billing/checkout", undefined],
      ["POST", "/billing/portal", undefined],
      ["POST", "/billing/plan", { plan: "free" }],
    ] as const)
      expect(
        (await call({ method, path, body, bindings: selfHosted, platformAdmin: true })).status,
        `${method} ${path}`,
      ).toBe(404);

    for (const path of ["/billing/checkout", "/billing/portal", "/billing/plan"])
      expect(
        (await call({ method: "POST", path, body: { plan: "free" }, bindings: noPolar })).status,
      ).toBe(404);
  });
});
