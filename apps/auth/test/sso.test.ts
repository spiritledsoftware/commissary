// Org SSO on the auth host: OIDC/SAML sign-in, replay protection, cross-domain/removed-member refusal, and SSO enforcement.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { resetStandingCaches } from "@commissary/auth";
import { type IdpSettings, serviceProviderOf } from "@commissary/auth/sso";
import type { OrgId } from "@commissary/core";
import { controlPlaneOf, platformOf } from "@commissary/state";
import {
  OIDC_CLIENT_ID,
  OIDC_CLIENT_SECRET,
  OIDC_ISSUER,
  oidcIssuer,
  oidcState,
  SAML_CERTIFICATE,
  SAML_ENTITY_ID,
  SAML_SSO_URL,
  samlAnswer,
} from "./identity-providers.ts";
import {
  addMember,
  APP_ORIGIN,
  AUTH_ORIGIN,
  call,
  clearPeople,
  cookiesOf,
  finishSignIn,
  fromApp,
  GOOD_TURNSTILE,
  installFakes,
  membersOf,
  orgOwnedBy,
  orgsOf,
  restoreFetch,
  sessionOf,
  signIn,
  startSignIn,
  upstreams,
} from "./support.ts";

beforeAll(async () => {
  await installFakes();
  const fakes = globalThis.fetch;

  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);

    return (await oidcIssuer(request)) ?? (await fakes(request));
  };
});

afterAll(restoreFetch);

beforeEach(async () => {
  await clearPeople();
  resetStandingCaches();
  upstreams.unexpected = [];
  oidcState.tokenRequests = [];
});

const OIDC: IdpSettings = {
  kind: "oidc",
  issuer: OIDC_ISSUER,
  clientId: OIDC_CLIENT_ID,
  clientSecret: OIDC_CLIENT_SECRET,
  authorizationEndpoint: `${OIDC_ISSUER}/authorize`,
  tokenEndpoint: `${OIDC_ISSUER}/token`,
  jwksEndpoint: `${OIDC_ISSUER}/jwks`,
};

const verifyDomain = async (org: OrgId, domain: string): Promise<void> => {
  const plane = controlPlaneOf(env, org);
  expect((await plane.addSsoDomain(domain, Date.now())).ok).toBe(true);
  expect((await platformOf(env).claimSsoDomain(domain, org)).ok).toBe(true);
  expect((await plane.markSsoDomainVerified(domain, Date.now())).ok).toBe(true);
};

const setProvider = async (org: OrgId, settings: IdpSettings, by: string): Promise<void> => {
  expect((await controlPlaneOf(env, org).setSsoProvider(settings, by, Date.now())).ok).toBe(true);
};

const oidcOrg = async (slug: string, domain: string): Promise<OrgId> => {
  const owner = `owner-${slug}@example.com`;
  const org = await orgOwnedBy(slug, owner);
  await verifyDomain(org, domain);
  await setProvider(org, OIDC, owner);

  return org;
};

const startSso = (email: string) =>
  call("/api/auth/sign-in/sso", {
    method: "POST",
    headers: fromApp({ "x-captcha-response": GOOD_TURNSTILE }),
    body: JSON.stringify({ email }),
  });

const oidcSignIn = async (email: string, issuedEmail = email): Promise<Response> => {
  const start = await startSso(email);
  expect(start.status).toBe(200);
  const { url } = await start.json<{ url: string }>();
  const authorize = new URL(url);
  oidcState.email = issuedEmail;
  const callback = new URL(authorize.searchParams.get("redirect_uri") ?? "");

  return await call(
    `${callback.pathname}?code=code-1&state=${encodeURIComponent(authorize.searchParams.get("state") ?? "")}`,
    { headers: { cookie: cookiesOf(start), "sec-fetch-site": "cross-site" } },
  );
};

const refusal = (response: Response, page = "/sign-in"): string | null => {
  expect(response.status).toBe(302);
  expect(cookiesOf(response)).not.toContain("session_token");
  const location = new URL(response.headers.get("location") ?? "", AUTH_ORIGIN);
  expect(`${location.origin}${location.pathname}`).toBe(`${APP_ORIGIN}${page}`);

  return location.searchParams.get("error");
};

describe("org SSO", () => {
  it("signs in through OIDC with PKCE and admits the user as a member without a Personal org", async () => {
    const org = await oidcOrg("oidc-org", "oidc-corp.com");
    const callback = await oidcSignIn("olga@oidc-corp.com");

    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe(`${APP_ORIGIN}/`);
    expect(await sessionOf(cookiesOf(callback))).toMatchObject({ email: "olga@oidc-corp.com" });
    expect(await orgsOf("olga@oidc-corp.com")).toEqual(["oidc-org"]);
    expect(await membersOf(org)).toContainEqual(
      expect.objectContaining({ email: "olga@oidc-corp.com", role: "member" }),
    );
    expect(oidcState.tokenRequests[0]?.get("code_verifier")).toBeTruthy();
  });

  it("signs in through SAML and blocks replayed SAML assertions", async () => {
    const owner = "owner-saml-org@example.com";
    const org = await orgOwnedBy("saml-org", owner);

    await verifyDomain(org, "saml-corp.com");
    await setProvider(
      org,
      {
        kind: "saml",
        entryPoint: SAML_SSO_URL,
        idpEntityId: SAML_ENTITY_ID,
        certificate: SAML_CERTIFICATE,
      },
      owner,
    );

    const sp = serviceProviderOf(AUTH_ORIGIN, org);
    const start = await startSso("sam@saml-corp.com");
    expect(start.status).toBe(200);
    const { url } = await start.json<{ url: string }>();

    const answer = await samlAnswer(
      url,
      { entityId: sp.samlEntityId, acsUrl: sp.samlAcsUrl },
      "sam@saml-corp.com",
    );

    const post = () =>
      call(new URL(sp.samlAcsUrl).pathname, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: new URL(SAML_SSO_URL).origin,
          "sec-fetch-site": "cross-site",
        },
        body: new URLSearchParams(answer).toString(),
      });

    const acs = await post();
    expect(acs.status).toBe(302);
    expect(await sessionOf(cookiesOf(acs))).toMatchObject({ email: "sam@saml-corp.com" });
    expect(refusal(await post(), "/")).toBe("invalid_saml_response");
  });

  it("refuses an IdP assertion for an email outside the org's verified domain", async () => {
    await oidcOrg("narrow-org", "narrow.com");

    const response = await oidcSignIn("eve@narrow.com", "eve@elsewhere.com");
    expect(refusal(response)).toBe("sso_domain_unverified");
  });

  it("does not re-admit a removed member until an admin adds them back", async () => {
    const org = await oidcOrg("removal-org", "removal.com");
    expect((await oidcSignIn("rita@removal.com")).status).toBe(302);

    const rita = (await membersOf(org)).find((member) => member.email === "rita@removal.com");
    expect(
      (
        await controlPlaneOf(env, org).removeMember(rita?.id ?? "", {
          role: "owner",
          sensitive: true,
        })
      ).ok,
    ).toBe(true);

    resetStandingCaches();
    expect(refusal(await oidcSignIn("rita@removal.com"))).toBe("sso_removed");

    await addMember(org, "rita@removal.com", "member");
    expect(cookiesOf(await oidcSignIn("rita@removal.com"))).toContain("session_token");
  });

  it("blocks social sign-in when SSO is required for the domain while keeping SSO working", async () => {
    const org = await oidcOrg("strict-org", "strict.com");

    expect(await signIn({ email: "gina@strict.com" })).toContain("session_token");

    expect((await controlPlaneOf(env, org).setSsoDomainRequired("strict.com", true)).ok).toBe(true);
    expect(await platformOf(env).setSsoDomainRequired("strict.com", org, true)).toBe(true);

    upstreams.person = { email: "gina@strict.com" };
    expect(refusal(await finishSignIn(await startSignIn()))).toBe("sso_required");
    expect(await signIn({ email: "gina@example.com" })).toContain("session_token");
    expect((await oidcSignIn("gina@strict.com")).headers.get("location")).toBe(`${APP_ORIGIN}/`);
  });
});
