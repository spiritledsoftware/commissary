// API keys (ADR 0022, issue #67) on the app Worker: the management routes that issue, list and revoke keys, that the
// management routes never take a key, and the org's `access_clients` setting. Through the router with the real
// ControlPlanes and a Platform registry of its own. The gate on the client API, where keys are used, is the API
// Worker's (apps/api/test/api-keys.test.ts).
import { afterAll, describe, expect, it } from "vite-plus/test";
import { GLOBAL_ORG, OrgId } from "@commissary/core";
import { fakeMcpServer, serveFakeMcpServers } from "@commissary/tools/testing";
import { ADMIN, isolatedPlatform, jsonInit, makeHarness, token } from "./support/management.ts";

serveFakeMcpServers();

const registry = isolatedPlatform();

const harness = makeHarness(undefined, registry.bindings, GLOBAL_ORG);

afterAll(harness.dispose);

interface Auth {
  readonly auth: string;
}

interface KeyBody {
  readonly id: string;
  readonly name: string;
  readonly prefix: string;
  readonly member_id: string;
  readonly member_email?: string;
  readonly mine: boolean;
  readonly last_used_at?: string;
  readonly revoked_at?: string;
  readonly key?: string;
}

const as = async (email: string): Promise<Auth> => ({ auth: await token(email) });

const api = (slug: string, path: string) => `/v9/management/orgs/${slug}${path}`;

const send = async (
  slug: string,
  path: string,
  who: Auth,
  method = "GET",
  body?: Parameters<typeof jsonInit>[1],
) =>
  await harness.json(api(slug, path), {
    ...(body === undefined ? { method } : jsonInit(method, body)),
    ...who,
  });

const errorOf = (reply: { body: unknown }) => (reply.body as { error?: string }).error;

/** An org of its own with an admin and two plain members; answers its id and slug and how to act as each. */
const staffedOrg = async (prefix: string, privateCredentials = false) => {
  const slug = `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
  const admin = await as(ADMIN);

  const created = await harness.json(
    "/v9/management/orgs",
    jsonInit("POST", { slug, name: slug, private_credentials: privateCredentials }),
  );

  expect(created.status).toBe(201);
  const org = OrgId.make((created.body as { id: string }).id);

  const add = async (email: string, role: string) => {
    const reply = await send(slug, "/members", admin, "POST", { email, role });

    expect(reply.status).toBe(201);

    return { id: (reply.body as { id: string }).id, email, ...(await as(email)) };
  };

  return {
    org,
    slug,
    platformAdmin: admin,
    admin: await add(`admin-${slug}@example.com`, "admin"),
    alice: await add(`alice-${slug}@example.com`, "member"),
    bob: await add(`bob-${slug}@example.com`, "member"),
  };
};

/** Creates a key as `who` and answers the creation's body (with the whole key). */
const createKey = async (slug: string, who: Auth, name = "laptop"): Promise<KeyBody> => {
  const reply = await send(slug, "/api-keys", who, "POST", { name });

  expect(reply.status).toBe(201);

  return reply.body as KeyBody;
};

const wholeKey = (created: KeyBody): string => {
  if (created.key === undefined) throw new Error("the creation did not answer the key");

  return created.key;
};

describe("issuing keys", () => {
  it("shows a new key once and lists it by its prefix only, and refuses non-members", async () => {
    const { org, slug, alice, platformAdmin } = await staffedOrg("issue");
    const created = await createKey(slug, alice, "  laptop  ");

    expect(wholeKey(created).startsWith(`cms_${org}_${created.id}_`)).toBe(true);
    expect(created).toMatchObject({ name: "laptop", member_id: alice.id, mine: true });

    const listed = await send(slug, "/api-keys", alice);
    expect(listed.status).toBe(200);
    expect(JSON.stringify(listed.body)).not.toContain(wholeKey(created));

    const outsider = await send(slug, "/api-keys", platformAdmin, "POST", { name: "admin" });
    expect([outsider.status, errorOf(outsider)]).toEqual([403, "member_required"]);
  });

  it("lets members list and revoke their own keys, and org admins every key", async () => {
    const { slug, admin, alice, bob } = await staffedOrg("issue-scope");
    const alices = await createKey(slug, alice);
    const bobs = await createKey(slug, bob);

    const aliceSees = (await send(slug, "/api-keys", alice)).body as { keys: Array<KeyBody> };
    expect(aliceSees.keys.map((key) => key.id)).toEqual([alices.id]);

    const adminSees = (await send(slug, "/api-keys", admin)).body as { keys: Array<KeyBody> };
    expect(new Set(adminSees.keys.map((key) => key.id))).toEqual(new Set([alices.id, bobs.id]));

    // Another member's key is not there for a plain member.
    expect([
      (await send(slug, `/api-keys/${bobs.id}`, alice, "DELETE")).status,
      errorOf(await send(slug, `/api-keys/${bobs.id}`, alice, "DELETE")),
    ]).toEqual([404, "api_key_not_found"]);

    expect((await send(slug, `/api-keys/${alices.id}`, alice, "DELETE")).status).toBe(200);
    expect((await send(slug, `/api-keys/${bobs.id}`, admin, "DELETE")).status).toBe(200);
    expect((await send(slug, "/api-keys", admin)).body).toEqual({ keys: [] });
  });
});

describe("a key's tool scope", () => {
  it("is set on creation, updated by its member only, and rejects cross-toolkit ids", async () => {
    const { slug, admin, alice, bob } = await staffedOrg("scope-set");

    const upstream = fakeMcpServer(
      `https://mcp-${crypto.randomUUID().slice(0, 8)}.example.com/mcp`,
      {
        tools: [
          { name: "create_issue" },
          { name: "list_issues", annotations: { readOnlyHint: true } },
        ],
      },
    );

    const added = await send(slug, "/toolkits", admin, "POST", {
      source: upstream.url,
      name: "github",
      accepts: "shared",
      credential: { kind: "none", subject: { kind: "everyone" } },
    });

    expect(added.status).toBe(201);
    const toolkit = (added.body as { id: string }).id;
    const read = [{ toolkit, tools: { kind: "read" } }];

    const created = await send(slug, "/api-keys", alice, "POST", {
      name: "reader",
      tool_scope: read,
    });

    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: "reader", tool_scope: read, tool_count: 1 });
    const { id } = created.body as { id: string };

    expect(errorOf(await send(slug, `/api-keys/${id}`, bob, "PATCH", { tool_scope: [] }))).toBe(
      "api_key_not_found",
    );
    expect(
      (await send(slug, `/api-keys/${id}`, alice, "PATCH", { tool_scope: null })).body,
    ).toMatchObject({ id, tool_count: 2 });

    const refused = await send(slug, "/api-keys", alice, "POST", {
      name: "bad",
      tool_scope: [{ toolkit, tools: { kind: "named", ids: ["tk_other:create_issue"] } }],
    });

    expect([refused.status, errorOf(refused)]).toEqual([422, "invalid_tool_scope"]);
  });
});

describe("API keys on the management API", () => {
  it("never takes a key on the management routes", async () => {
    const { slug, alice } = await staffedOrg("gate-management");
    const key = wholeKey(await createKey(slug, alice));

    for (const headers of [{ authorization: `Bearer ${key}` }, { "x-api-key": key }]) {
      const reply = await harness.json(api(slug, "/api-keys"), { headers, auth: false });

      expect([reply.status, reply.body]).toEqual([401, { error: "Missing API key" }]);
    }
  });
});
