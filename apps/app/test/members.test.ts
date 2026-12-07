// An org's members, teams and service tokens through the management API (ADR 0022, the permission matrix of
// docs/ACCESS.md): who may reach which route, who may grant which role, auto-join, membership in several orgs, ADR
// 0006's rule per org, and that a removed member is refused on the next request. Through the router with the real
// ControlPlanes and a Platform registry of its own; every test works in an org of its own.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import {
  ADMIN,
  claudeFile,
  isolatedPlatform,
  jsonInit,
  makeHarness,
  serviceToken,
  token,
} from "./support/management.ts";
import { OrgId } from "@commissary/core";
import { insertUsageRecord, resetUsageDb, sampleRecord } from "@commissary/models/testing";

const registry = isolatedPlatform();

const harness = makeHarness(undefined, registry.bindings);

afterAll(harness.dispose);

beforeAll(async () => {
  await resetUsageDb();
});

type Payload = Parameters<typeof jsonInit>[1];

interface Auth {
  readonly auth: string;
}

interface MemberBody {
  readonly id: string;
  readonly email: string;
  readonly role: string;
  readonly teams: ReadonlyArray<string>;
}

const as = async (email: string): Promise<Auth> => ({ auth: await token(email) });

const asToken = async (clientId: string): Promise<Auth> => ({ auth: await serviceToken(clientId) });

const asAdmin = () => as(ADMIN);

/** Creates an org of its own for a test (as the platform admin) and answers with its slug. */
const newOrg = async (prefix: string): Promise<string> => {
  const slug = `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
  const created = await harness.json("/v9/management/orgs", jsonInit("POST", { slug, name: slug }));

  expect(created.status).toBe(201);

  return slug;
};

const api = (slug: string, path: string) => `/v9/management/orgs/${slug}${path}`;

const send = async (
  slug: string,
  path: string,
  who: Auth,
  method = "GET",
  body?: Payload,
): Promise<{ status: number; body: unknown }> =>
  await harness.json(api(slug, path), {
    ...(body === undefined ? { method } : jsonInit(method, body)),
    ...who,
  });

/** The status of a request whose body is not JSON (or not needed). */
const statusOf = async (slug: string, path: string, who: Auth, method = "GET"): Promise<number> =>
  (await harness.call(api(slug, path), { method, ...who })).status;

const errorOf = (reply: { body: unknown }) => (reply.body as { error?: string }).error;

/** Adds `email` with `role` as the platform admin, who is an owner of every org. */
const addMember = async (slug: string, email: string, role: string): Promise<MemberBody> => {
  const reply = await send(slug, "/members", await asAdmin(), "POST", { email, role });

  expect(reply.status).toBe(201);

  return reply.body as MemberBody;
};

const members = async (slug: string): Promise<ReadonlyArray<MemberBody>> =>
  ((await send(slug, "/members", await asAdmin())).body as { members: ReadonlyArray<MemberBody> })
    .members;

/** An org with an owner, an admin and a plain member. */
const staffedOrg = async (prefix: string) => {
  const slug = await newOrg(prefix);
  const owner = await addMember(slug, `owner-${slug}@example.com`, "owner");
  const admin = await addMember(slug, `admin-${slug}@example.com`, "admin");
  const member = await addMember(slug, `member-${slug}@example.com`, "member");

  return {
    slug,
    owner: { ...owner, ...(await as(owner.email)) },
    admin: { ...admin, ...(await as(admin.email)) },
    member: { ...member, ...(await as(member.email)) },
  };
};

const USAGE = "/observability/usage/records";

/** A service token's Client ID of its own for a test. */
const clientId = (slug: string, name: string) => `${name}-${slug}.access`;

describe("the permission matrix", () => {
  it("lets a plain member read usage and use the panel's pages, and nothing an admin manages", async () => {
    const { slug, member } = await staffedOrg("matrix-member");

    expect((await send(slug, USAGE, member)).status).toBe(200);
    expect((await send(slug, "/observability/usage/summary", member)).status).toBe(200);
    expect((await harness.call(`/orgs/${slug}/usage`, member)).status).not.toBe(403);

    for (const [method, path] of [
      ["GET", "/settings"],
      ["GET", "/members"],
      ["GET", "/teams"],
      ["GET", "/service-tokens"],
      ["DELETE", USAGE],
    ] as const)
      expect(await statusOf(slug, path, member, method), `${method} ${path}`).toBe(403);

    expect((await send(slug, "/members", member, "POST", { email: "x@example.com" })).status).toBe(
      403,
    );
  });

  it("lets an admin manage plain members and teams, but not roles or who may join", async () => {
    const { slug, admin, member, owner } = await staffedOrg("matrix-admin");

    expect((await send(slug, "/members", admin)).status).toBe(200);
    expect(await statusOf(slug, "/settings", admin)).toBe(200);

    const added = await send(slug, "/members", admin, "POST", { email: "new@example.com" });

    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({ email: "new@example.com", role: "member", teams: [] });

    for (const role of ["admin", "owner"]) {
      const refused = await send(slug, "/members", admin, "POST", {
        email: `${role}-try@example.com`,
        role,
      });

      expect(refused.status, role).toBe(403);
      expect(errorOf(refused)).toBe("owner_required");
    }

    const promote = await send(slug, `/members/${member.id}`, admin, "PATCH", { role: "admin" });

    expect(promote.status).toBe(403);
    expect(errorOf(promote)).toBe("owner_required");

    // An admin removes plain members, not other admins or owners.
    expect((await send(slug, `/members/${owner.id}`, admin, "DELETE")).status).toBe(403);
    expect((await send(slug, `/members/${member.id}`, admin, "DELETE")).status).toBe(200);

    const autoJoin = await send(slug, "/membership", admin, "PATCH", { auto_join: true });

    expect(autoJoin.status).toBe(403);
    expect(errorOf(autoJoin)).toBe("owner_required");

    const team = await send(slug, "/teams", admin, "POST", { name: "Platform" });

    expect(team.status).toBe(201);
  });

  it("lets an owner grant and change every role, but keeps one owner", async () => {
    const { slug, owner, member } = await staffedOrg("matrix-owner");

    const promoted = await send(slug, `/members/${member.id}`, owner, "PATCH", { role: "admin" });

    expect(promoted.status).toBe(200);
    expect(promoted.body).toMatchObject({ id: member.id, role: "admin" });

    expect(
      (await send(slug, "/members", owner, "POST", { email: "co@example.com", role: "owner" }))
        .status,
    ).toBe(201);

    const settings = await send(slug, "/membership", owner, "PATCH", { auto_join: true });

    expect(settings).toMatchObject({ status: 200, body: { auto_join: true } });

    // A lone owner cannot step down.
    const solo = await newOrg("matrix-solo");
    const only = await addMember(solo, "solo@example.com", "owner");
    await addMember(solo, "other@example.com", "member");

    const demote = await send(solo, `/members/${only.id}`, await as(only.email), "PATCH", {
      role: "admin",
    });

    expect(demote.status).toBe(409);
    expect(errorOf(demote)).toBe("last_owner");
  });
});

describe("auto-join and removal", () => {
  it("keeps strangers out when off, joins as member when on, and keeps removed members out", async () => {
    const slug = await newOrg("join");
    const email = `joiner-${slug}@example.com`;
    const joiner = await as(email);

    expect((await send(slug, USAGE, joiner)).status).toBe(403);

    await send(slug, "/membership", await asAdmin(), "PATCH", { auto_join: true });
    expect((await send(slug, USAGE, joiner)).status).toBe(200);
    expect((await send(slug, "/members", joiner)).status).toBe(403);

    const added = (await members(slug)).find((member) => member.email === email);
    expect((await send(slug, `/members/${added?.id}`, await asAdmin(), "DELETE")).status).toBe(200);

    // Removed member stays out even with auto-join on, until explicitly re-added.
    expect((await send(slug, USAGE, joiner)).status).toBe(403);
    await addMember(slug, email, "member");
    expect((await send(slug, USAGE, joiner)).status).toBe(200);
  });
});

describe("cross-org isolation", () => {
  it("gives per-org roles and blocks an org admin from another org's routes or members", async () => {
    const mine = await staffedOrg("cross-mine");
    const theirs = await staffedOrg("cross-theirs");

    expect((await send(theirs.slug, "/members", mine.owner)).status).toBe(403);
    expect(await statusOf(theirs.slug, "/settings", mine.admin)).toBe(403);
    expect(
      (await send(theirs.slug, `/members/${theirs.member.id}`, mine.owner, "DELETE")).status,
    ).toBe(403);
    expect(
      (await send(mine.slug, `/members/${theirs.member.id}`, mine.owner, "DELETE")).status,
    ).toBe(404);
    expect((await members(theirs.slug)).map((member) => member.id)).toContain(theirs.member.id);
  });
});

describe("service tokens", () => {
  it("enforce ADR 0006 role-granting rules and single-org exclusivity", async () => {
    const { slug, owner, admin } = await staffedOrg("tokens");
    const other = await newOrg("tokens-other");
    const ownerToken = clientId(slug, "owner");
    const adminToken = clientId(slug, "admin");
    const ciToken = clientId(slug, "ci");

    // A person who is an org owner grants plain member only (ADR 0006).
    const refused = await send(slug, "/service-tokens", owner, "POST", {
      client_id: adminToken,
      role: "admin",
    });

    expect([refused.status, errorOf(refused)]).toEqual([403, "service_token_owner_required"]);

    // An admin registers plain member tokens; a platform admin grants owner tokens.
    expect(
      (await send(slug, "/service-tokens", admin, "POST", { client_id: ciToken })).status,
    ).toBe(201);
    expect(
      (
        await send(slug, "/service-tokens", await asAdmin(), "POST", {
          client_id: ownerToken,
          role: "owner",
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await send(slug, "/service-tokens", await asToken(ownerToken), "POST", {
          client_id: adminToken,
          role: "admin",
        })
      ).status,
    ).toBe(201);

    expect(await statusOf(slug, "/settings", await asToken(ownerToken))).toBe(200);
    expect(await statusOf(slug, "/settings", await asToken(ciToken))).toBe(403);

    // A service token belongs to one org only.
    const taken = await send(other, "/service-tokens", await asAdmin(), "POST", {
      client_id: ciToken,
    });

    expect([taken.status, errorOf(taken)]).toEqual([409, "service_token_taken"]);
    expect((await send(other, USAGE, await asToken(ciToken))).status).toBe(403);
  });
});

describe("usage by member", () => {
  /** The id of the org with `slug` (usage records name the org by id). */
  const orgIdOf = async (slug: string): Promise<OrgId> => {
    const { orgs } = (await harness.json("/v9/management/orgs")).body as {
      orgs: ReadonlyArray<{ id: string; slug: string }>;
    };

    return OrgId.make(orgs.find((org) => org.slug === slug)?.id ?? slug);
  };

  const requestIds = (reply: { body: unknown }) =>
    (reply.body as { records: ReadonlyArray<{ request_id: string }> }).records
      .map((record) => record.request_id)
      .toSorted();

  it("shows a plain member only their own requests, and lets an admin filter by member and team", async () => {
    const { slug, admin, member } = await staffedOrg("usage-member");
    const orgId = await orgIdOf(slug);

    for (const [requestId, who] of [
      ["member-1", member],
      ["admin-1", admin],
    ] as const)
      await insertUsageRecord(
        env.USAGE,
        sampleRecord({ requestId, orgId, principalId: `user:${who.email}`, memberId: who.id }),
      );

    // From before members: the member's Access principal, no member id.
    await insertUsageRecord(
      env.USAGE,
      sampleRecord({ requestId: "member-old", orgId, principalId: `user:${member.email}` }),
    );

    expect(requestIds(await send(slug, USAGE, member))).toEqual(["member-1", "member-old"]);
    // Whatever a member asks for, they see only their own.
    expect(requestIds(await send(slug, `${USAGE}?member=${admin.id}`, member))).toEqual([]);

    const summary = await send(slug, "/observability/usage/summary?group_by=member", member);

    expect(summary.body).toMatchObject({ totals: { requests: 2 } });

    expect(requestIds(await send(slug, USAGE, admin))).toEqual([
      "admin-1",
      "member-1",
      "member-old",
    ]);
    expect(requestIds(await send(slug, `${USAGE}?member=${member.id}`, admin))).toEqual([
      "member-1",
    ]);

    const team = (await send(slug, "/teams", admin, "POST", { name: "Admins" })).body as {
      id: string;
    };

    await send(slug, `/teams/${team.id}/members`, admin, "POST", { member_id: admin.id });

    expect(requestIds(await send(slug, `${USAGE}?team=${team.id}`, admin))).toEqual(["admin-1"]);
    expect(errorOf(await send(slug, `${USAGE}?team=team-unknown`, admin))).toBe("team_not_found");

    const grouped = await send(slug, "/observability/usage/summary?group_by=member", admin);

    const keys = (grouped.body as { groups: ReadonlyArray<{ key: string }> }).groups
      .map((group) => group.key)
      .toSorted();

    expect(keys).toEqual(["", admin.id, member.id].toSorted());
  });
});

describe("downloading a credential (ADR 0006's rule per org)", () => {
  it("answers a service token that is an org owner and a platform admin, nobody else", async () => {
    const { slug, owner, admin } = await staffedOrg("download");
    const ownerToken = `owner-${slug}.access`;
    const adminToken = `admin-${slug}.access`;
    const platform = await asAdmin();
    const name = "claude-download.json";

    expect(
      (await send(slug, `/credentials?name=${name}`, platform, "POST", claudeFile())).status,
    ).toBe(200);

    await send(slug, "/service-tokens", platform, "POST", { client_id: ownerToken, role: "owner" });
    await send(slug, "/service-tokens", platform, "POST", { client_id: adminToken, role: "admin" });

    const path = `/credentials/download?name=${name}`;

    for (const who of [owner, admin, await asToken(adminToken)]) {
      const refused = await send(slug, path, who);

      expect(refused.status).toBe(403);
      expect(errorOf(refused)).toBe("download_requires_service_token");
    }

    for (const who of [await asToken(ownerToken), platform]) {
      const file = await send(slug, path, who);

      expect(file.status).toBe(200);
      expect(file.body).toMatchObject({ access_token: "sk-ant-oat-secret-access" });
    }
  });
});
