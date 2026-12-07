// Org management routes (ADR 0021): platform-admin-only org creation/renaming, slug isolation,
// retention-period authorization, and non-member access boundaries.
import { afterAll, beforeEach, describe, expect, it } from "vite-plus/test";
import type { SettingsView } from "@commissary/contract/settings";
import { GLOBAL_ORG } from "@commissary/core";
import {
  controlPlane,
  isolatedPlatform,
  jsonInit,
  makeHarness,
  resetControlPlane,
  serviceToken,
  token,
} from "./support/management.ts";

const registry = isolatedPlatform();

const harness = makeHarness(undefined, registry.bindings);

afterAll(harness.dispose);

const CAROL = "carol@example.com";

const asCarol = async () => ({ auth: await token(CAROL) });

beforeEach(async () => {
  await resetControlPlane();
});

interface OrgBody {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly usage_retention_days: number | null;
}

type Payload = Parameters<typeof jsonInit>[1];

const create = (body: Payload) => harness.json("/v9/management/orgs", jsonInit("POST", body));

const patch = (slug: string, body: Payload) =>
  harness.json(`/v9/management/orgs/${slug}`, jsonInit("PATCH", body));

const seedCarol = async () => {
  const added = await controlPlane().addMember(
    { email: CAROL, role: "admin" },
    { role: "owner", sensitive: true },
    "test",
  );

  expect(added.ok || added.error === "member_exists").toBe(true);
};

describe("org lifecycle and slug routing", () => {
  it("creates, lists, keeps slugs unique, and renames orgs while keeping id", async () => {
    const made = await create({ slug: "before", name: "Before" });
    expect(made.status).toBe(201);
    // SAFETY: a 201 org creation answers an OrgBody.
    const created = made.body as OrgBody;
    expect(created.id).toMatch(/^org-[0-9a-f]{16}$/);

    // Duplicate slugs (and default) are refused.
    expect((await create({ slug: "before", name: "Dup" })).status).toBe(409);
    expect((await create({ slug: "default", name: "Dup" })).status).toBe(409);

    const renamed = await patch("before", { slug: "after", name: "After" });
    expect(renamed.status).toBe(200);
    expect(renamed.body).toMatchObject({ id: created.id, slug: "after", name: "After" });

    // Old address is gone, new address reaches the same org.
    expect((await harness.json("/v9/management/orgs/before/settings")).status).toBe(404);
    expect((await harness.json("/v9/management/orgs/after/settings")).status).toBe(200);
  });

  it("sets usage retention for one org only, gated to org admins", async () => {
    await seedCarol();
    await create({ slug: "ret-guard", name: "Guard" });
    const dave = await token("dave@example.com");
    const carol = await token(CAROL);

    expect((await harness.json("/v9/management/org", { auth: dave })).status).toBe(403);
    expect(
      (
        await harness.json("/v9/management/orgs/ret-guard/org", {
          ...jsonInit("PATCH", { usage_retention_days: 5 }),
          auth: carol,
        })
      ).status,
    ).toBe(403);

    const updated = await harness.json("/v9/management/org", {
      ...jsonInit("PATCH", { usage_retention_days: 365 }),
      auth: carol,
    });

    expect(updated).toMatchObject({
      status: 200,
      body: { id: GLOBAL_ORG, usage_retention_days: 365 },
    });
    await harness.json("/v9/management/org", {
      ...jsonInit("PATCH", { usage_retention_days: null }),
      auth: carol,
    });
  });
});

describe("platform-admin and cross-org boundaries", () => {
  it("restricts org list/create/rename to platform admins, not global org admins", async () => {
    await seedCarol();
    const carol = await asCarol();

    expect((await harness.json("/v9/management/settings", carol)).status).toBe(200);

    const forbidden = { status: 403, body: { error: "platform_admin_required" } };
    expect(await harness.json("/v9/management/orgs", carol)).toMatchObject(forbidden);
    expect(
      await harness.json("/v9/management/orgs", {
        ...jsonInit("POST", { slug: "carol-org", name: "Carol" }),
        ...carol,
      }),
    ).toMatchObject(forbidden);
    expect(
      await harness.json("/v9/management/orgs/default", {
        ...jsonInit("PATCH", { name: "Mine" }),
        ...carol,
      }),
    ).toMatchObject(forbidden);
    expect((await harness.json("/v9/management/orgs", { auth: false })).status).toBe(401);
  });

  it("lets a platform-admin service token create orgs", async () => {
    const service = makeHarness(undefined, {
      ...registry.bindings,
      PLATFORM_ADMIN_SERVICE_TOKENS: "ops.access",
    });

    try {
      const reply = await service.json("/v9/management/orgs", {
        ...jsonInit("POST", { slug: "from-service", name: "From a token" }),
        auth: await serviceToken("ops.access"),
      });

      expect(reply.status).toBe(201);
    } finally {
      await service.dispose();
    }
  });

  it("answers 403 to non-members for existing or unknown orgs, and 404 to platform admins for unknown orgs", async () => {
    await seedCarol();
    await create({ slug: "scoped-closed", name: "Closed" });
    const carol = await asCarol();

    expect((await harness.json("/v9/management/orgs/default/settings", carol)).status).toBe(200);
    expect((await harness.json("/v9/management/orgs/scoped-closed/settings", carol)).status).toBe(
      403,
    );
    expect((await harness.json("/v9/management/orgs/ghost/settings", carol)).status).toBe(403);
    expect((await harness.json("/v9/management/orgs/ghost/settings")).status).toBe(404);
  });

  it("enforces cross-site and content-type rules on org-scoped writes", async () => {
    await create({ slug: "scoped-csrf", name: "Csrf" });

    const forged = await harness.json("/v9/management/orgs/scoped-csrf/settings/import", {
      method: "POST",
      headers: { origin: "https://evil.test", "content-type": "application/yaml" },
      body: "routing:\n  strategy: fill-first\n",
    });

    expect(forged.status).toBe(403);
    // SAFETY: GET /settings answers SettingsView.
    expect(
      ((await harness.json("/v9/management/orgs/scoped-csrf/settings")).body as SettingsView).values
        .routing.strategy,
    ).toBe("round-robin");

    const wrongType = await harness.json("/v9/management/orgs/scoped-csrf/settings/import", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "routing:\n  strategy: fill-first\n",
    });

    expect(wrongType.status).toBe(415);
  });
});
