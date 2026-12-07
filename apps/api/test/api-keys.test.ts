// Client API authentication & isolation boundary on the API Worker: API key header forms, refusals, cross-org & private-credential isolation, path-bypass protection, access_clients toggle, and cache TTL.
import { env } from "cloudflare:workers";
import { assert, it as effectIt } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { TestClock } from "effect/testing";
import { afterAll, describe, expect, it } from "vite-plus/test";
import {
  type AccessJwks,
  AccessPrincipal,
  authenticateClient,
  mintApiKey,
  parseApiKey,
  VERIFIED_KEY_TTL_MS,
} from "@commissary/auth";
import { type CurrentOrg, GLOBAL_ORG } from "@commissary/core";
import { controlPlaneOf } from "@commissary/state";
import { fakeJwksLayer, makeFakeJwks, makeKey } from "@commissary/auth/testing";
import { claudeFile } from "@commissary/models/testing";
import {
  ADMIN,
  isolatedPlatform,
  issueKey,
  makeClientHarness,
  serviceToken,
  staffedOrg as staffedOrgIn,
  token,
} from "./support/client.ts";
import { type EnvServices, requestContext } from "../src/worker-env.ts";

interface Seen {
  readonly principal_id: string;
  readonly org: string;
  readonly member_id?: string;
}

const whoami = Effect.gen(function* () {
  const identity = yield* AccessPrincipal;

  return HttpServerResponse.text(
    JSON.stringify({
      principal_id: identity.principalId,
      org: identity.org,
      member_id: identity.memberId,
    }),
    { contentType: "application/json" },
  );
});

const pickForCaller = Effect.gen(function* () {
  const identity = yield* AccessPrincipal;

  const picked = yield* Effect.promise(async () => {
    const answer = await controlPlaneOf(env, identity.org)
      .models()
      .pick({
        providers: ["claude"],
        model: "claude-sonnet-4-5",
        ...(identity.memberId === undefined ? {} : { memberId: identity.memberId }),
      });

    return answer.ok ? { credential: answer.credential.id } : { refused: true };
  });

  return HttpServerResponse.text(JSON.stringify(picked), { contentType: "application/json" });
});

const ClientApiRoutes = Layer.mergeAll(
  HttpRouter.add("POST", "/v1/chat/completions", pickForCaller),
  HttpRouter.add("GET", "/v1/models", whoami),
  HttpRouter.add("POST", "/v1/messages", whoami),
  HttpRouter.add("GET", "/v1beta/models", whoami),
);

const registry = isolatedPlatform();

const accessKey = await makeKey("api-keys-kid");

const harness = makeClientHarness(ClientApiRoutes, registry.bindings);

afterAll(harness.dispose);

const staffedOrg = (prefix: string, privateCredentials = false) =>
  staffedOrgIn(registry, prefix, privateCredentials);

const clientApi = async (path: string, headers: Record<string, string>, method = "GET") =>
  await harness.json(path, { method, headers, auth: false });

describe("client API key gate", () => {
  it("accepts API keys across supported header forms and resolves org & member", async () => {
    const { org, alice } = await staffedOrg("gate-forms");
    const created = await issueKey(org, alice);
    const { key } = created;

    const forms: ReadonlyArray<readonly [string, string, Record<string, string>]> = [
      ["GET", "/v1/models", { authorization: `Bearer ${key}` }],
      ["POST", "/v1/messages", { "x-api-key": key }],
      ["GET", "/v1beta/models", { "x-goog-api-key": key }],
      ["GET", `/v1beta/models?key=${encodeURIComponent(key)}`, {}],
      ["GET", "/v1/models", { authorization: "Bearer sk-dummy", "x-api-key": key }],
    ];

    for (const [method, path, headers] of forms) {
      const reply = await clientApi(path, headers, method);
      expect(reply.status, `${method} ${path}`).toBe(200);
      expect(reply.body).toMatchObject({
        principal_id: `key:${created.id}`,
        org,
        member_id: alice.id,
      });
    }
  });

  it("isolates private credentials to the key's member", async () => {
    const { org, alice, bob } = await staffedOrg("gate-private", true);

    const uploaded = await controlPlaneOf(env, org)
      .models()
      .importAuthFile(
        "alice.json",
        claudeFile(),
        { private: true },
        { member: alice.id, admin: false },
      );

    expect(uploaded.ok).toBe(true);

    const pickedWith = async (key: { readonly key: string }) =>
      (await clientApi("/v1/chat/completions", { authorization: `Bearer ${key.key}` }, "POST"))
        .body;

    expect(await pickedWith(await issueKey(org, alice))).toEqual({ credential: "alice.json" });
    expect(await pickedWith(await issueKey(org, bob))).toEqual({ refused: true });
  });

  it("refuses wrong-org, unknown, tampered, revoked, expired, and management keys with 401", async () => {
    const { org, admin, alice } = await staffedOrg("gate-refusals");
    const other = await staffedOrg("gate-refusals-other");
    const { key } = await issueKey(org, alice);
    const parsed = parseApiKey(key);

    if (parsed === undefined) throw new Error("issued key failed to parse");

    const secret = key.slice(`cms_${org}_${parsed.keyId}_`.length);
    const flipped = `${secret.slice(0, -1)}${secret.endsWith("A") ? "B" : "A"}`;

    const revoked = await issueKey(org, alice, "revoked");
    expect((await controlPlaneOf(env, org).revokeApiKey(revoked.id, Date.now(), alice.id)).ok).toBe(
      true,
    );

    const now = Date.now();

    const expired = await controlPlaneOf(env, org).createApiKey(
      { memberId: alice.id, name: "expired", expiresAt: now - 1000 },
      now - 2000,
    );

    if (!expired.ok) throw new Error(expired.message);

    const mgmt = await controlPlaneOf(env, org).createManagementKey(
      { name: "ci", role: "admin", createdBy: admin.id },
      now,
    );

    if (!mgmt.ok) throw new Error(mgmt.message);

    const refused = {
      "wrong org": `cms_${other.org}_${parsed.keyId}_${secret}`,
      "unknown key": mintApiKey(org).key,
      "wrong secret": `cms_${org}_${parsed.keyId}_${flipped}`,
      revoked: revoked.key,
      expired: expired.value.key,
      malformed: "cms_definitely-not-a-key",
    };

    for (const [why, presented] of Object.entries(refused)) {
      const reply = await clientApi("/v1/models", { authorization: `Bearer ${presented}` });
      expect([reply.status, reply.body], why).toEqual([401, { error: "Invalid API key" }]);
    }

    expect(
      (await clientApi("/v1/models", { authorization: `Bearer ${mgmt.value.key}` })).status,
    ).toBe(401);

    // A revoked key is not rescued by an Access JWT sent alongside it.
    const withJwt = await harness.json("/v1/models", {
      headers: { authorization: `Bearer ${revoked.key}` },
      auth: await token(alice.email),
    });

    expect(withJwt.status).toBe(401);
    expect(await clientApi("/v1/models", {})).toMatchObject({
      status: 401,
      body: { error: "Missing API key" },
    });
  });

  it("blocks alternative path spellings from bypassing the gate", async () => {
    for (const path of [
      "//v1/models",
      "/%76%31/models",
      "/V1/models",
      "/./v1/models",
      "/a/../v1/models",
    ]) {
      const response = await harness.call(path, { auth: false });
      expect([401, 404], path).toContain(response.status);
      expect(await response.text()).not.toContain("principal_id");
    }
  });

  it("honors global access_clients setting for Access sign-ins", async () => {
    const jwt = await token("client@example.com");

    const allowed = await clientApi("/v1/models", {
      "cf-access-token": jwt,
      authorization: "Bearer sk-dummy",
    });

    expect(allowed.status).toBe(200);
    expect((allowed.body as Seen).principal_id).toBe("user:client@example.com");

    await controlPlaneOf(env, GLOBAL_ORG).setMembershipSettings({ accessClients: false });

    try {
      expect((await clientApi("/v1/models", { "cf-access-token": jwt })).status).toBe(401);
      expect((await harness.json("/v1/models", { auth: await token(ADMIN) })).status).toBe(401);
      expect(
        (await harness.json("/v1/models", { auth: await serviceToken("bot.access") })).status,
      ).toBe(401);
    } finally {
      await controlPlaneOf(env, GLOBAL_ORG).setMembershipSettings({ accessClients: true });
    }
  });
});

describe("verified-key cache TTL", () => {
  const NOW_MS = 1_800_000_000_000;

  const context = requestContext(
    { ...env, ...registry.bindings, ACCESS_TEAM_DOMAIN: "team", ACCESS_AUD: "unused" },
    // SAFETY: authenticating a key never calls the execution context's methods.
    {} as unknown as ExecutionContext,
  );

  const run = <A, E>(body: Effect.Effect<A, E, EnvServices | AccessJwks | CurrentOrg>) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);

      return yield* body.pipe(
        Effect.provide(fakeJwksLayer(makeFakeJwks([accessKey]))),
        Effect.provideContext(context),
      );
    });

  effectIt.effect(
    "stops trusting a key revoked in another isolate once VERIFIED_KEY_TTL_MS elapses",
    () =>
      run(
        Effect.gen(function* () {
          const { org, alice } = yield* Effect.promise(() => staffedOrg("cache-ttl"));
          const created = yield* Effect.promise(() => issueKey(org, alice));
          const headers = { authorization: `Bearer ${created.key}` };
          const url = "https://commissary.test/v1/models";

          assert.strictEqual((yield* authenticateClient(headers, url)).org, org);

          yield* Effect.promise(async () => {
            await controlPlaneOf(env, org).revokeApiKey(created.id, NOW_MS, alice.id);
          });

          yield* TestClock.adjust(VERIFIED_KEY_TTL_MS - 1);
          assert.strictEqual((yield* authenticateClient(headers, url)).org, org);

          yield* TestClock.adjust(1);
          const refused = yield* Effect.flip(authenticateClient(headers, url));
          assert.strictEqual(refused._tag, "UnauthorizedError");
          assert.isAtMost(VERIFIED_KEY_TTL_MS, 60_000);
        }),
      ),
  );
});
