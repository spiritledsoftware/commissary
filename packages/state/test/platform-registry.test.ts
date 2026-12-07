// Platform registry security & isolation invariants: global org protection, cascading org deletion,
// service-token exclusivity, and single sign-on domain ownership.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";
import { GLOBAL_ORG } from "@commissary/core";

const fresh = () => env.PLATFORM.getByName(`registry-${crypto.randomUUID()}`);

const NOW = 1_700_000_000_000;

const twoOrgs = async () => {
  const platform = fresh();
  const acme = await platform.createOrg({ slug: "acme", name: "Acme" }, NOW);
  const beta = await platform.createOrg({ slug: "beta", name: "Beta" }, NOW + 1);

  if (!acme.ok || !beta.ok) throw new Error("setup");

  return { platform, acme: acme.org, beta: beta.org };
};

describe("Platform registry isolation invariants", () => {
  it("keeps service-token ownership exclusive to its org and reports conflicts", async () => {
    const { platform, acme, beta } = await twoOrgs();

    await platform.replaceOrgIndex(acme.id, { emails: [], serviceTokens: ["shared.access"] });

    expect(
      await platform.replaceOrgIndex(beta.id, { emails: [], serviceTokens: ["shared.access"] }),
    ).toEqual({ ok: true, members: 0, serviceTokens: 0, conflicts: ["shared.access"] });
    expect((await platform.orgOfServiceToken("shared.access"))?.id).toBe(acme.id);
  });

  it("refuses to delete global, and deleting an org removes its index rows and SSO domains without touching other orgs", async () => {
    const { platform, acme, beta } = await twoOrgs();

    expect(await platform.deleteOrg(GLOBAL_ORG)).toMatchObject({ ok: false, error: "global" });

    await platform.replaceOrgIndex(acme.id, {
      emails: ["alice@example.com", "bob@example.com"],
      serviceTokens: ["acme.access"],
    });
    await platform.replaceOrgIndex(beta.id, {
      emails: ["alice@example.com"],
      serviceTokens: ["beta.access"],
    });
    await platform.claimSsoDomain("acme.com", acme.id);
    await platform.claimSsoDomain("beta.com", beta.id);

    expect(await platform.deleteOrg(acme.id)).toEqual({ ok: true });
    expect(await platform.getOrgBySlug("acme")).toBeUndefined();
    expect(await platform.orgOfServiceToken("acme.access")).toBeUndefined();
    expect(await platform.ssoDomain("acme.com")).toBeUndefined();
    expect(await platform.orgsOfEmail("bob@example.com")).toEqual([]);
    expect((await platform.orgsOfEmail("alice@example.com")).map((org) => org.slug)).toEqual([
      "beta",
    ]);
    expect((await platform.orgOfServiceToken("beta.access"))?.id).toBe(beta.id);
    expect((await platform.ssoDomain("beta.com"))?.org).toBe(beta.id);
  });

  it("grants a verified SSO domain to one org only and restricts release and requireSso to the holder", async () => {
    const { platform, acme, beta } = await twoOrgs();

    expect(await platform.claimSsoDomain("acme.com", acme.id)).toEqual({ ok: true });
    expect(await platform.claimSsoDomain("acme.com", beta.id)).toMatchObject({
      ok: false,
      error: "domain_taken",
    });

    // Non-holder cannot toggle requireSso or release the domain.
    expect(await platform.setSsoDomainRequired("acme.com", beta.id, true)).toBe(false);
    await platform.releaseSsoDomain("acme.com", beta.id);
    expect((await platform.ssoDomain("acme.com"))?.org).toBe(acme.id);

    expect(await platform.setSsoDomainRequired("acme.com", acme.id, true)).toBe(true);
    expect(await platform.ssoDomain("acme.com")).toEqual({ org: acme.id, requireSso: true });

    await platform.releaseSsoDomain("acme.com", acme.id);
    expect(await platform.ssoDomain("acme.com")).toBeUndefined();
    expect(await platform.claimSsoDomain("acme.com", beta.id)).toEqual({ ok: true });
  });
});
