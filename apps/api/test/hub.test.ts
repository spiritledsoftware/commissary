// Hub API (/v0/management*) security boundaries on the API Worker: management-key-only gate (no dev bypass, no CORS, foreign Origin 403), issuer visibility, token redaction, no-redirect relay, and cross-org/disabled isolation.
import { env, exports } from "cloudflare:workers";
import { Effect } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { AuthDirectory, syncOrgIndex } from "@commissary/auth";
import { newOrgId } from "@commissary/core";
import { controlPlaneOf, platformOf, stateAuthDirectory } from "@commissary/state";
import { addMember, issueKey, type TestMember } from "./support/client.ts";

const ORIGIN = "https://commissary.test";

const CODEX_USAGE = "https://chatgpt.com/backend-api/wham/usage";

const CODEX_TOKEN = "codex-secret-access-token";

const CLAUDE_TOKEN = "sk-ant-oat-alice-secret";

type Upstream = (request: Request) => Response | Promise<Response>;

const ANSWER: Upstream = () => Response.json({ plan_type: "pro" });

let upstream: Upstream = ANSWER;

const upstreamCalls: Array<{ readonly url: string; readonly headers: Headers }> = [];

const realFetch = globalThis.fetch;

beforeAll(() => {
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    upstreamCalls.push({ url: request.url, headers: request.headers });

    return await upstream(request);
  };
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

beforeEach(() => {
  upstreamCalls.length = 0;
  upstream = ANSWER;
});

const hub = (
  path: string,
  key: string | undefined,
  init: RequestInit & { readonly origin?: string } = {},
) => {
  const headers = new Headers(init.headers);

  if (key !== undefined) headers.set("authorization", `Bearer ${key}`);

  return exports.default.fetch(
    new Request(`${init.origin ?? ORIGIN}/v0/management${path}`, { ...init, headers }),
  );
};

const post = (path: string, key: string | undefined, body: Record<string, unknown>) =>
  hub(path, key, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const files = async (key: string): Promise<ReadonlyArray<{ id: string; auth_index: string }>> => {
  const response = await hub("/auth-files", key);
  expect(response.status).toBe(200);

  return (await response.json<{ files: Array<{ id: string; auth_index: string }> }>()).files;
};

const indexOf = async (key: string, id: string): Promise<string> => {
  const found = (await files(key)).find((file) => file.id === id);

  if (found === undefined) throw new Error(`${id} is not listed`);

  return found.auth_index;
};

const seededOrg = async () => {
  const slug = `hub-${crypto.randomUUID().slice(0, 8)}`;
  const org = newOrgId();
  const created = await platformOf(env).createOrg({ slug, name: slug, id: org }, Date.now());

  if (!created.ok) throw new Error(created.message);

  const stub = controlPlaneOf(env, org);
  await stub.setMembershipSettings({ privateCredentials: true });

  const admin = await addMember(org, `admin-${slug}@example.com`, "admin");
  const alice = await addMember(org, `alice-${slug}@example.com`, "member");
  const bob = await addMember(org, `bob-${slug}@example.com`, "member");

  await Effect.runPromise(
    syncOrgIndex(org).pipe(Effect.provideService(AuthDirectory, stateAuthDirectory(env))),
  );

  const models = stub.models();
  const asAdmin = { member: admin.id, admin: true };

  await models.importAuthFile(
    "codex.json",
    JSON.stringify({
      type: "codex",
      email: "team@x.com",
      access_token: CODEX_TOKEN,
      refresh_token: "codex-secret-refresh",
      account_id: "acct-1",
      expired: "2999-01-01T00:00:00Z",
    }),
    {},
    asAdmin,
  );
  await models.importAuthFile(
    "alice.json",
    JSON.stringify({
      type: "claude",
      email: "alice@x.com",
      access_token: CLAUDE_TOKEN,
      refresh_token: "alice-secret-refresh",
      expired: "2999-01-01T00:00:00Z",
    }),
    {},
    { member: alice.id, admin: false },
  );

  const managementKey = async (role: "member" | "admin" | "owner", issuer?: TestMember) => {
    const issued = await stub.createManagementKey(
      {
        name: "t3",
        role,
        createdBy: "test",
        ...(issuer === undefined ? {} : { ownerEmail: issuer.email }),
      },
      Date.now(),
    );

    if (!issued.ok) throw new Error(issued.message);

    return { id: issued.value.record.id, key: issued.value.key };
  };

  return { org, stub, admin, alice, bob, managementKey };
};

let shared: Awaited<ReturnType<typeof seededOrg>>;

let adminKey: string;

let aliceKey: string;

beforeAll(async () => {
  shared = await seededOrg();
  adminKey = (await shared.managementKey("admin", shared.admin)).key;
  aliceKey = (await shared.managementKey("member", shared.alice)).key;
});

describe("hub API security & relay", () => {
  it("lists only accounts the key's issuer may manage and never leaks secrets", async () => {
    const adminFiles = await files(adminKey);
    const aliceFiles = await files(aliceKey);
    const bobAdminKey = (await shared.managementKey("admin", shared.bob)).key;

    expect(adminFiles.map((f) => f.id)).toEqual(["codex.json"]);
    expect(aliceFiles.map((f) => f.id)).toEqual(["alice.json"]);
    expect(await files(bobAdminKey)).toEqual([]);
    expect(JSON.stringify([...adminFiles, ...aliceFiles])).not.toContain("secret");
  });

  it("relays allowlisted calls with server headers, redacts tokens, and does not follow redirects", async () => {
    const authIndex = await indexOf(adminKey, "codex.json");

    upstream = () =>
      new Response(`{"error":"bad ${CODEX_TOKEN}"}`, {
        status: 401,
        headers: { "set-cookie": "upstream=1" },
      });

    const response = await post("/api-call", adminKey, {
      auth_index: authIndex,
      method: "GET",
      url: CODEX_USAGE,
      header: { "X-Evil": "1" },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(upstreamCalls[0]?.headers.get("x-evil")).toBeNull();
    expect(upstreamCalls[0]?.headers.get("authorization")).toBe(`Bearer ${CODEX_TOKEN}`);
    expect(await response.text()).not.toContain(CODEX_TOKEN);

    upstream = () =>
      new Response(null, { status: 302, headers: { location: "https://evil.com/steal" } });

    const redirect = await post("/api-call", adminKey, {
      auth_index: authIndex,
      method: "GET",
      url: CODEX_USAGE,
    });

    expect(await redirect.json()).toEqual({ status_code: 302, body: "" });
  });

  it("blocks off-list URLs, another member's account, and another org's account", async () => {
    const other = await seededOrg();
    const otherKey = (await other.managementKey("admin", other.admin)).key;
    const codexIndex = await indexOf(adminKey, "codex.json");
    const aliceIndex = await indexOf(aliceKey, "alice.json");

    expect(
      (
        await post("/api-call", adminKey, {
          auth_index: codexIndex,
          method: "GET",
          url: "https://evil.com/backend-api/wham/usage",
        })
      ).status,
    ).toBe(400);

    for (const [key, authIndex, url] of [
      [adminKey, aliceIndex, "https://api.anthropic.com/api/oauth/usage"],
      [otherKey, codexIndex, CODEX_USAGE],
    ] as const) {
      expect(
        (await post("/api-call", key, { auth_index: authIndex, method: "GET", url })).status,
      ).toBe(404);
    }

    expect(upstreamCalls).toHaveLength(0);
  });

  it("enforces management-key-only auth, issuer standing, no dev bypass, no CORS, and foreign Origin 403", async () => {
    const apiKey = (await issueKey(shared.org, shared.alice)).key;

    expect((await hub("/auth-files", undefined)).status).toBe(401);
    expect((await hub("/auth-files", apiKey)).status).toBe(401);
    expect((await hub("/auth-files", undefined, { origin: "http://localhost" })).status).toBe(401);
    expect((await hub("/nope", undefined)).status).toBe(401);

    const revoked = await shared.managementKey("admin", shared.admin);
    await shared.stub.revokeManagementKey(revoked.id);
    expect((await hub("/auth-files", revoked.key)).status).toBe(401);

    const leaving = await addMember(
      shared.org,
      `leaving-${crypto.randomUUID()}@example.com`,
      "admin",
    );

    const leftKey = (await shared.managementKey("admin", leaving)).key;
    expect((await hub("/auth-files", leftKey)).status).toBe(200);
    await shared.stub.removeMember(leaving.id, { role: "owner", sensitive: true });
    expect((await hub("/auth-files", leftKey)).status).toBe(403);

    const ok = await hub("/auth-files", adminKey);

    for (const name of ok.headers.keys()) expect(name.startsWith("access-control-")).toBe(false);

    const foreign = await hub("/auth-files", adminKey, {
      headers: { origin: "https://evil.example.com" },
    });

    expect(foreign.status).toBe(403);
  });
});
