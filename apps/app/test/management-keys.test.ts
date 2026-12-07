// Management keys (ADR 0026, issue #72) on a self-hosted Commissary: the key text, issuing, listing and revoking them, and
// the gate on the management API: a key works there with its role in its org only, never downloads a credential,
// never gives a key or a service token a role, never reaches another org, and is refused once revoked. That the API
// Worker's gate refuses it on the client API is tested in apps/api/test/api-keys.test.ts.
import { afterAll, describe, expect, it } from "vite-plus/test";
import { GLOBAL_ORG } from "@commissary/core";
import { ADMIN, isolatedPlatform, jsonInit, makeHarness, token } from "./support/management.ts";

const registry = isolatedPlatform();

const harness = makeHarness(undefined, registry.bindings, GLOBAL_ORG);

afterAll(harness.dispose);

interface Created {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly prefix: string;
  readonly created_by: string;
  readonly key: string;
}

const api = (slug: string, path: string) => `/v9/management/orgs/${slug}${path}`;

/** A request signed in through Access as `email`. */
const asPerson = async (email: string, path: string, init: RequestInit = {}) =>
  await harness.json(path, { ...init, auth: await token(email) });

/** A request with a management key only. */
const withKey = async (key: string, path: string, init: RequestInit = {}) =>
  await harness.json(path, {
    ...init,
    headers: { ...Object.fromEntries(new Headers(init.headers)), authorization: `Bearer ${key}` },
    auth: false,
  });

/** An org of its own with an admin and a plain member. */
const staffedOrg = async (prefix: string) => {
  const slug = `${prefix}-${crypto.randomUUID().slice(0, 8)}`;

  const created = await asPerson(
    ADMIN,
    "/v9/management/orgs",
    jsonInit("POST", { slug, name: slug }),
  );

  expect(created.status).toBe(201);
  const admin = `admin-${slug}@example.com`;
  const member = `member-${slug}@example.com`;

  for (const [email, role] of [
    [admin, "admin"],
    [member, "member"],
  ] as const) {
    const added = await asPerson(ADMIN, api(slug, "/members"), jsonInit("POST", { email, role }));

    expect(added.status).toBe(201);
  }

  return { slug, admin, member };
};

const issue = async (slug: string, email: string, name: string, role: string) => {
  const reply = await asPerson(
    email,
    api(slug, "/management-keys"),
    jsonInit("POST", { name, role }),
  );

  expect(reply.status).toBe(201);

  // SAFETY: a 201 answers a `CreatedManagementKey` (@commissary/contract/management-keys).
  return reply.body as Created;
};

const errorOf = (reply: { readonly body: unknown }) =>
  // SAFETY: management errors answer `{error}` (@commissary/contract/errors).
  (reply.body as { error?: string }).error;

describe("issuing and role ceilings", () => {
  it("shows a key once, enforces role ceilings on issue and revoke, and refuses plain members", async () => {
    const { slug, admin, member } = await staffedOrg("roles");
    const created = await issue(slug, admin, "deploy", "admin");

    const listed = await asPerson(admin, api(slug, "/management-keys"));
    expect(listed.status).toBe(200);
    expect(JSON.stringify(listed.body)).not.toContain(created.key);

    expect(
      (
        await asPerson(
          member,
          api(slug, "/management-keys"),
          jsonInit("POST", { name: "x", role: "member" }),
        )
      ).status,
    ).toBe(403);

    const tooHigh = await asPerson(
      admin,
      api(slug, "/management-keys"),
      jsonInit("POST", { name: "x", role: "owner" }),
    );

    expect([tooHigh.status, errorOf(tooHigh)]).toEqual([403, "role_too_high"]);

    // Nor does an org admin revoke an owner key; a platform admin/owner does.
    const owners = await issue(slug, ADMIN, "owners", "owner");
    const path = api(slug, `/management-keys/${owners.id}`);
    expect([
      (await asPerson(admin, path, { method: "DELETE" })).status,
      errorOf(await asPerson(admin, path, { method: "DELETE" })),
    ]).toEqual([403, "role_too_high"]);
    expect((await asPerson(ADMIN, path, { method: "DELETE" })).status).toBe(200);
  });
});

describe("the gate on the management API", () => {
  it("lets an admin key manage the org's credentials but never download one", async () => {
    const { slug, admin } = await staffedOrg("manage");
    const { key } = await issue(slug, admin, "ci", "admin");

    const uploaded = await withKey(
      key,
      api(slug, "/credentials?name=claude-ci.json"),
      jsonInit("POST", {
        type: "claude",
        access_token: "sk-ant-oat-test",
        email: "ci@example.com",
      }),
    );

    expect(uploaded.status).toBe(200);
    expect((await withKey(key, api(slug, "/credentials"))).status).toBe(200);

    // The unscoped address means the key's org.
    expect((await withKey(key, "/v9/management/members")).status).toBe(200);

    const download = await withKey(key, api(slug, "/credentials/download?name=claude-ci.json"));

    expect([download.status, errorOf(download)]).toEqual([403, "download_requires_service_token"]);
  });

  it("never gives a key or a service token a role", async () => {
    const { slug, admin } = await staffedOrg("grant");
    const { key } = await issue(slug, admin, "ci", "admin");

    const issued = await withKey(
      key,
      api(slug, "/management-keys"),
      jsonInit("POST", { name: "y", role: "member" }),
    );

    expect([issued.status, errorOf(issued)]).toEqual([403, "management_key_forbidden"]);

    const registered = await withKey(
      key,
      api(slug, "/service-tokens"),
      jsonInit("POST", { client_id: `ci-${slug}.access`, name: "ci", role: "member" }),
    );

    expect([registered.status, errorOf(registered)]).toEqual([403, "management_key_forbidden"]);
  });

  it("holds a member key to member routes", async () => {
    const { slug, admin } = await staffedOrg("member-key");
    const { key } = await issue(slug, admin, "reader", "member");

    expect((await withKey(key, api(slug, "/api-keys"))).status).toBe(200);
    expect((await withKey(key, api(slug, "/members"))).status).toBe(403);
  });

  it("never reaches another org", async () => {
    const first = await staffedOrg("first");
    const second = await staffedOrg("second");
    const { key } = await issue(first.slug, first.admin, "ci", "admin");

    expect((await withKey(key, api(second.slug, "/members"))).status).toBe(403);
    expect((await withKey(key, api("no-such-org", "/members"))).status).toBe(403);
  });

  it("refuses a revoked, unknown or malformed key", async () => {
    const { slug, admin } = await staffedOrg("revoked");
    const created = await issue(slug, admin, "ci", "admin");

    expect((await withKey(created.key, api(slug, "/members"))).status).toBe(200);

    await asPerson(admin, api(slug, `/management-keys/${created.id}`), { method: "DELETE" });

    for (const key of [created.key, `${created.key.slice(0, -4)}AAAA`, "cmsm_nonsense"]) {
      const reply = await withKey(key, api(slug, "/members"));

      expect([reply.status, reply.body]).toEqual([401, { error: "Invalid API key" }]);
    }
  });
});
