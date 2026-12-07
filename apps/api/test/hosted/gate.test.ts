// Commissary Cloud gate on the API Worker: API keys only (no session/Access tokens), and suspended person/org refusal.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { resetStandingCaches } from "@commissary/auth";
import { platformOf } from "@commissary/state";
import { resetUsageDb } from "@commissary/models/testing";
import { call, keyedOrg, models } from "./support.ts";

beforeEach(async () => {
  await resetUsageDb();
  resetStandingCaches();
});

const ORG_LIMIT = 3;

describe("Cloud client API gate", () => {
  it("accepts only API keys and rejects session cookies or Access credentials", async () => {
    expect((await call("/v1/models")).status).toBe(401);

    const { key } = await keyedOrg("ada@example.com");

    for (const headers of [
      { cookie: "__Secure-better-auth.session_token=session.signature" },
      { "cf-access-jwt-assertion": "eyJhbGciOiJSUzI1NiJ9.e30.c2ln" },
      { "cf-access-client-id": "admin-token.access", "cf-access-client-secret": "secret" },
    ])
      expect((await call("/v1/models", { headers })).status).toBe(401);

    expect((await models(key)).status).toBe(200);
  });

  it("refuses API keys of a suspended person or suspended org with 403 until lifted", async () => {
    const person = await keyedOrg("mallory@example.com");
    await platformOf(env).updatePerson(
      "mallory@example.com",
      { suspended: true },
      Date.now(),
      ORG_LIMIT,
    );
    resetStandingCaches();
    expect((await models(person.key)).status).toBe(403);

    await platformOf(env).updatePerson(
      "mallory@example.com",
      { suspended: false },
      Date.now(),
      ORG_LIMIT,
    );
    resetStandingCaches();
    expect((await models(person.key)).status).toBe(200);

    const org = await keyedOrg("owner@example.com");
    expect((await platformOf(env).setOrgSuspended(org.slug, true, Date.now())).ok).toBe(true);
    resetStandingCaches();
    expect((await models(org.key)).status).toBe(403);

    expect((await platformOf(env).setOrgSuspended(org.slug, false, Date.now())).ok).toBe(true);
    resetStandingCaches();
    expect((await models(org.key)).status).toBe(200);
  });
});
