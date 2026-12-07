// Auth gate security invariants (`authenticateClient`, `reauthorizeClient`, `authenticateManagement`,
// `authenticateManagementKey`) on self-hosted Access and Commissary Cloud.
import { assert, describe, it } from "@effect/vitest";
import { CurrentOrg, GLOBAL_ORG, OrgSlug } from "@commissary/core";
import { Context, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { beforeEach } from "vite-plus/test";
import {
  type AccessJwks,
  AuthConfig,
  type AuthBindings,
  type AuthDirectory,
  authenticateClient,
  authenticateManagement,
  authenticateManagementKey,
  NOT_SIGNED_IN,
  reauthorizeClient,
  resetApiKeyCaches,
  resetManagementKeyCache,
  resetStandingCaches,
  type SignedInPerson,
  SignInSessions,
  SUSPENDED,
} from "../src/index.ts";
import {
  AUD,
  fakeJwksLayer,
  makeFakeJwks,
  makeKey,
  type MemoryDirectory,
  memoryDirectory,
  serviceClaims,
  signToken,
  userClaims,
} from "./testing.ts";

const NOW_MS = 1_700_000_000_000;

const key = await makeKey("kid-a");

const SELF_HOSTED: AuthBindings = {
  ACCESS_TEAM_DOMAIN: "team",
  ACCESS_AUD: AUD,
  PLATFORM_ADMIN_EMAILS: "admin@example.com",
  PLATFORM_ADMIN_SERVICE_TOKENS: "admin.access",
  ACCESS_DEV_BYPASS: "",
};

const CLOUD: AuthBindings = { ...SELF_HOSTED, COMMISSARY_MODE: "cloud" };

const CLIENT_URL = "https://commissary.test/v1/models";

const MANAGEMENT_URL = "https://commissary.test/v9/management/config";

const bearer = (text: string) => ({ authorization: `Bearer ${text}` });

const sessions = (people: Record<string, SignedInPerson>) =>
  SignInSessions.of({ person: (cookie) => Effect.succeed(people[cookie]) });

const run = <A, E>(
  directory: MemoryDirectory,
  body: Effect.Effect<A, E, AuthConfig | AuthDirectory | CurrentOrg | AccessJwks | SignInSessions>,
  config: AuthBindings = SELF_HOSTED,
  people: Record<string, SignedInPerson> = {},
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW_MS);

    return yield* body.pipe(
      Effect.provideContext(
        Context.make(AuthConfig, config).pipe(
          Context.add(CurrentOrg, GLOBAL_ORG),
          Context.add(SignInSessions, sessions(people)),
        ),
      ),
      Effect.provide(Layer.merge(directory.layer, fakeJwksLayer(makeFakeJwks([key])))),
    );
  });

const signedIn = (claims: Record<string, unknown>) =>
  Effect.promise(async () => ({
    "cf-access-jwt-assertion": await signToken({ key, now: NOW_MS / 1000, claims }),
  }));

const staffed = () => {
  const directory = memoryDirectory();

  directory.addOrg("default", GLOBAL_ORG);
  const acme = directory.addOrg("acme");

  directory.addMember(acme, "carol@example.com", "admin");
  directory.addMember(acme, "dan@example.com", "member");

  return { directory, acme };
};

const route = (needs: "platform" | "member" | "admin" | "owner", slug?: string) => ({
  needs,
  slug: slug === undefined ? undefined : OrgSlug.make(slug),
});

beforeEach(() => {
  resetApiKeyCaches();
  resetManagementKeyCache();
  resetStandingCaches();
});

describe("authenticateClient and reauthorizeClient", () => {
  it.effect(
    "authenticates API keys in their org, caches verification, and refuses missing/revoked keys and disabled Access sign-ins",
    () => {
      const { directory, acme } = staffed();
      const valid = directory.issueApiKey(acme, "dan@example.com");
      const revoked = directory.issueApiKey(acme, "dan@example.com");

      directory.revokeKey(acme, revoked);
      directory.addMember(GLOBAL_ORG, "erin@example.com", "member");

      return run(
        directory,
        Effect.gen(function* () {
          const identity = yield* authenticateClient({ "x-api-key": valid }, CLIENT_URL);
          assert.strictEqual(identity.org, acme);
          assert.strictEqual(identity.principal.kind, "key");
          assert.isFalse(identity.platformAdmin);

          yield* authenticateClient(bearer(valid), CLIENT_URL);
          assert.strictEqual(directory.calls.filter((call) => call === "verifyApiKey").length, 1);

          assert.strictEqual(
            (yield* Effect.flip(authenticateClient({ "x-api-key": revoked }, CLIENT_URL)))._tag,
            "UnauthorizedError",
          );
          assert.strictEqual(
            (yield* Effect.flip(authenticateClient({}, CLIENT_URL)))._tag,
            "UnauthorizedError",
          );

          // Access sign-in is rejected until the org enables `accessClients`.
          const erin = yield* signedIn(userClaims("erin@example.com"));
          assert.strictEqual(
            (yield* Effect.flip(authenticateClient(erin, CLIENT_URL)))._tag,
            "UnauthorizedError",
          );

          directory.setOrg(GLOBAL_ORG, { accessClients: true });
          assert.strictEqual(
            (yield* authenticateClient(erin, CLIENT_URL)).principalId,
            "user:erin@example.com",
          );
        }),
      );
    },
  );

  it.effect(
    "reauthorization enforces Access token expiry, org/member revocation, and revoked API keys past cache TTL",
    () => {
      const { directory, acme } = staffed();
      const apiKey = directory.issueApiKey(acme, "dan@example.com");

      directory.addMember(GLOBAL_ORG, "erin@example.com", "member");
      directory.setOrg(GLOBAL_ORG, { accessClients: true });

      return run(
        directory,
        Effect.gen(function* () {
          const erin = yield* signedIn(userClaims("erin@example.com"));
          const upgraded = yield* authenticateClient(erin, CLIENT_URL);

          // Disabling accessClients or removing member blocks reauth.
          directory.setOrg(GLOBAL_ORG, { accessClients: false });
          assert.strictEqual(
            (yield* Effect.flip(reauthorizeClient(erin, CLIENT_URL, upgraded)))._tag,
            "UnauthorizedError",
          );
          directory.setOrg(GLOBAL_ORG, { accessClients: true });
          directory.removeMember(GLOBAL_ORG, "erin@example.com");
          assert.strictEqual(
            (yield* Effect.flip(reauthorizeClient(erin, CLIENT_URL, upgraded)))._tag,
            "ForbiddenError",
          );

          // Expiry boundary.
          directory.addMember(GLOBAL_ORG, "erin@example.com", "member");
          yield* TestClock.setTime(NOW_MS + 3_600_000 - 1000);
          yield* reauthorizeClient(erin, CLIENT_URL, upgraded);
          yield* TestClock.setTime(NOW_MS + 3_600_000);
          assert.strictEqual(
            (yield* Effect.flip(reauthorizeClient(erin, CLIENT_URL, upgraded)))._tag,
            "UnauthorizedError",
          );

          // Revoked API key is rejected once cache expires.
          yield* TestClock.setTime(NOW_MS);
          const keyIdentity = yield* authenticateClient({ "x-api-key": apiKey }, CLIENT_URL);
          directory.revokeKey(acme, apiKey);
          yield* TestClock.setTime(NOW_MS + 10 * 60_000);
          assert.strictEqual(
            (yield* Effect.flip(
              reauthorizeClient({ "x-api-key": apiKey }, CLIENT_URL, keyIdentity),
            ))._tag,
            "UnauthorizedError",
          );
        }),
      );
    },
  );
});

describe("authenticateManagement", () => {
  it.effect(
    "enforces role hierarchy, org isolation, platform-admin elevation, and hides unknown slugs from non-admins",
    () => {
      const { directory, acme } = staffed();

      return run(
        directory,
        Effect.gen(function* () {
          const dan = yield* signedIn(userClaims("dan@example.com"));
          const carol = yield* signedIn(userClaims("Carol@Example.com"));
          const admin = yield* signedIn(userClaims("admin@example.com"));
          const service = yield* signedIn(serviceClaims("admin.access"));

          assert.strictEqual(
            (yield* authenticateManagement(dan, MANAGEMENT_URL, route("member", "acme"))).org,
            acme,
          );
          assert.strictEqual(
            (yield* Effect.flip(
              authenticateManagement(dan, MANAGEMENT_URL, route("admin", "acme")),
            ))._tag,
            "ForbiddenError",
          );
          assert.strictEqual(
            (yield* authenticateManagement(carol, MANAGEMENT_URL, route("admin", "acme"))).role,
            "admin",
          );
          // Not a member of `global` (unscoped route).
          assert.strictEqual(
            (yield* Effect.flip(authenticateManagement(carol, MANAGEMENT_URL, route("member"))))
              ._tag,
            "ForbiddenError",
          );

          // Platform admins are owners everywhere and see 404 on unknown slugs; non-admins see 403 (no enumeration).
          const elevated = yield* authenticateManagement(
            admin,
            MANAGEMENT_URL,
            route("owner", "acme"),
          );

          assert.strictEqual(elevated.role, "owner");
          assert.isTrue(elevated.platformAdmin);
          assert.isTrue(
            (yield* authenticateManagement(service, MANAGEMENT_URL, route("owner"))).platformAdmin,
          );
          assert.strictEqual(
            (yield* Effect.flip(
              authenticateManagement(admin, MANAGEMENT_URL, route("admin", "nobody")),
            ))._tag,
            "NotFoundError",
          );
          assert.strictEqual(
            (yield* Effect.flip(
              authenticateManagement(dan, MANAGEMENT_URL, route("admin", "nobody")),
            ))._tag,
            "ForbiddenError",
          );
        }),
      );
    },
  );

  it.effect(
    "scopes management keys to their org and role, and fails closed when admission is unreachable (except platform admins)",
    () => {
      const { directory, acme } = staffed();
      const mkey = bearer(directory.issueManagementKey(acme, "deploy", "admin"));

      return run(
        directory,
        Effect.gen(function* () {
          assert.strictEqual(
            (yield* authenticateManagement(mkey, MANAGEMENT_URL, route("admin", "acme"))).org,
            acme,
          );
          assert.strictEqual(
            (yield* Effect.flip(authenticateManagement(mkey, MANAGEMENT_URL, route("owner"))))._tag,
            "ForbiddenError",
          );
          assert.strictEqual(
            (yield* Effect.flip(
              authenticateManagement(mkey, MANAGEMENT_URL, route("admin", "default")),
            ))._tag,
            "ForbiddenError",
          );

          // Fail closed on admission outage for normal users; platform admin still passes.
          directory.failing.add("admit");
          const dan = yield* signedIn(userClaims("dan@example.com"));
          const admin = yield* signedIn(userClaims("admin@example.com"));

          assert.strictEqual(
            (yield* Effect.flip(authenticateManagement(dan, MANAGEMENT_URL, route("member"))))._tag,
            "InternalError",
          );
          assert.isTrue(
            (yield* authenticateManagement(admin, MANAGEMENT_URL, route("admin"))).platformAdmin,
          );
        }),
      );
    },
  );
});

describe("authenticateManagementKey (hub API)", () => {
  it.effect(
    "caps key role at its issuer's current role, refuses departed issuers, and rejects non-mkey credentials and dev bypass",
    () => {
      const { directory, acme } = staffed();
      const demoted = directory.issueManagementKey(acme, "t3", "admin", "dan@example.com");
      const apiKey = directory.issueApiKey(acme, "dan@example.com");
      const revoked = directory.issueManagementKey(acme, "old", "admin");

      directory.revokeKey(acme, revoked);

      return run(
        directory,
        Effect.gen(function* () {
          // dan is a plain member, so an admin key he issued is capped to member.
          const capped = yield* authenticateManagementKey(bearer(demoted), "member");
          assert.strictEqual(capped.role, "member");
          assert.strictEqual(
            (yield* Effect.flip(authenticateManagementKey(bearer(demoted), "admin")))._tag,
            "ForbiddenError",
          );

          // Once issuer leaves org, the key is rejected.
          directory.removeMember(acme, "dan@example.com");
          assert.strictEqual(
            (yield* Effect.flip(authenticateManagementKey(bearer(demoted), "member")))._tag,
            "ForbiddenError",
          );

          // Rejects Access JWT, cookies, API keys, revoked mkeys, and dev bypass.
          const access = yield* signedIn(userClaims("admin@example.com"));

          for (const headers of [
            {},
            access,
            { cookie: "session" },
            bearer(apiKey),
            bearer(access["cf-access-jwt-assertion"]),
            bearer(revoked),
          ])
            assert.strictEqual(
              (yield* Effect.flip(authenticateManagementKey(headers, "member")))._tag,
              "UnauthorizedError",
            );
        }),
        { ...SELF_HOSTED, ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "", ACCESS_DEV_BYPASS: "true" },
      );
    },
  );
});

describe("Commissary Cloud standing and session gates", () => {
  it.effect(
    "rejects Access JWTs on Cloud, authenticates sessions, and blocks suspended users and suspended orgs across all gates",
    () => {
      const { directory, acme } = staffed();
      const danApi = directory.issueApiKey(acme, "dan@example.com");
      const carolApi = directory.issueApiKey(acme, "carol@example.com");
      const carolMkey = directory.issueManagementKey(acme, "t3", "admin", "carol@example.com");
      const danMkey = directory.issueManagementKey(acme, "t3", "member", "dan@example.com");

      directory.suspendPerson("carol@example.com");

      const people = {
        "session=dan": { userId: "u-dan", email: "dan@example.com" },
        "session=carol": { userId: "u-carol", email: "carol@example.com" },
      };

      return run(
        directory,
        Effect.gen(function* () {
          const access = yield* signedIn(userClaims("admin@example.com"));

          // Access JWTs are never accepted on Cloud (client or management).
          assert.strictEqual(
            (yield* Effect.flip(authenticateClient(access, CLIENT_URL)))._tag,
            "UnauthorizedError",
          );
          assert.strictEqual(
            (yield* Effect.flip(authenticateManagement(access, MANAGEMENT_URL, route("platform"))))
              .message,
            NOT_SIGNED_IN,
          );

          // Valid session & API key pass; suspended user fails across client, management, and hub API.
          assert.strictEqual(
            (yield* authenticateManagement(
              { cookie: "session=dan" },
              MANAGEMENT_URL,
              route("member", "acme"),
            )).org,
            acme,
          );
          assert.strictEqual(
            (yield* authenticateClient({ "x-api-key": danApi }, CLIENT_URL)).org,
            acme,
          );

          assert.strictEqual(
            (yield* Effect.flip(authenticateClient({ "x-api-key": carolApi }, CLIENT_URL))).message,
            SUSPENDED,
          );
          assert.strictEqual(
            (yield* Effect.flip(
              authenticateManagement(
                { cookie: "session=carol" },
                MANAGEMENT_URL,
                route("member", "acme"),
              ),
            )).message,
            SUSPENDED,
          );
          assert.strictEqual(
            (yield* Effect.flip(authenticateManagementKey(bearer(carolMkey), "member"))).message,
            SUSPENDED,
          );

          // Suspending the org blocks active members' management keys too.
          resetStandingCaches();
          directory.setOrg(acme, { suspended: true });
          assert.strictEqual(
            (yield* Effect.flip(authenticateManagementKey(bearer(danMkey), "member"))).message,
            SUSPENDED,
          );
        }),
        CLOUD,
        people,
      );
    },
  );
});
