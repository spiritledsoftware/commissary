// Org boundary invariants not covered by the per-store cross-org suite (org-isolation.test.ts):
// cooldown isolation, public OAuth callback org routing, global-only shared catalog, and fail-closed CurrentOrg.
import { env } from "cloudflare:workers";
import { Effect, Layer } from "effect";
import { afterAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { CurrentOrg, GLOBAL_ORG, OrgId } from "@commissary/core";
import { controlPlaneOf, resolveBackend } from "@commissary/state";
import { makeHarness, resetOrgControlPlane } from "./support/management.ts";
import { type EnvServices, envContext } from "../src/worker-env.ts";
import {
  ConfigReader,
  ConfigSource,
  ConfigStoreError,
  makeControlPlanePicker,
} from "@commissary/models/testing";

const ACME = OrgId.make(`acme-${crypto.randomUUID().slice(0, 8)}`);

const global = makeHarness(undefined, {}, GLOBAL_ORG);

const acme = makeHarness(undefined, {}, ACME);

afterAll(async () => {
  await global.dispose();
  await acme.dispose();
});

beforeEach(async () => {
  await resetOrgControlPlane(GLOBAL_ORG);
  await resetOrgControlPlane(ACME);
});

const importYaml = (yaml: string) => ({
  method: "POST",
  headers: { "content-type": "application/yaml" },
  body: yaml,
});

const inOrg =
  (org: OrgId) =>
  <A, E>(effect: Effect.Effect<A, E, EnvServices | CurrentOrg>) =>
    Effect.runPromise(
      effect.pipe(Effect.provideContext(envContext(env)), Effect.provideService(CurrentOrg, org)),
    );

describe("cooldowns", () => {
  const CONFIG = `
api-keys:
  openai-compatibility:
    - name: oc
      base-url: https://oc.example/v1
      models: [{ name: up-1, alias: shared }]
      keys: [{ api-key: key-oc }]
`;

  const picker = makeControlPlanePicker((workerEnv, org) =>
    controlPlaneOf(workerEnv, org).models(),
  );

  const request = { providers: ["openai-compatible-oc"], model: "shared", callerScope: "s" };

  it("a cooldown in one org leaves the same credential of another org usable", async () => {
    await controlPlaneOf(env, ACME).models().importConfig(CONFIG, "test");
    await controlPlaneOf(env, GLOBAL_ORG).models().importConfig(CONFIG, "test");

    const picked = await inOrg(ACME)(picker.pick(request));
    await inOrg(ACME)(
      picker.report(picked.lease, {
        success: false,
        httpStatus: 429,
        error: { message: "q", retryable: true, httpStatus: 429 },
        retryAfterMs: 60_000,
        model: picked.route.stateModel,
      }),
    );

    const cooled = await inOrg(ACME)(Effect.flip(picker.pick(request)));
    expect(cooled).toMatchObject({ status: 429, code: "model_cooldown" });
    expect((await inOrg(GLOBAL_ORG)(picker.pick(request))).credential.provider).toBe(
      "openai-compatible-oc",
    );
  });
});

describe("OAuth logins", () => {
  it("routes public callbacks to the ControlPlane of the org that started the login and refuses forged states", async () => {
    const start = async (harness: typeof global) => {
      const reply = await harness.json("/v9/management/oauth/auth-url?provider=claude");
      expect(reply.status).toBe(200);

      // SAFETY: a 200 auth-url reply holds `{ state: string }`.
      return (reply.body as { readonly state: string }).state;
    };

    const statusIn = async (harness: typeof global, state: string) =>
      (await harness.json(`/v9/management/oauth/status?state=${state}`)).body;

    const inGlobal = await start(global);
    const inAcme = await start(acme);
    expect(inAcme).toMatch(new RegExp(`^org\\.${ACME}\\.[A-Za-z0-9_-]{43}$`));

    const callback = await global.call(`/anthropic/callback?error=access_denied&state=${inAcme}`, {
      auth: false,
    });

    expect(callback.status).toBe(200);
    expect(await statusIn(acme, inAcme)).toMatchObject({ status: "error" });
    expect(await statusIn(global, inGlobal)).toEqual({ status: "wait" });

    const bare = inAcme.slice(`org.${ACME}.`.length);

    for (const state of [bare, `org.Not_An_Org.${bare}`, `org.global.${inGlobal}`]) {
      const rejected = await global.call(`/anthropic/callback?code=c&state=${state}`, {
        auth: false,
      });

      expect(rejected.status, state).toBe(400);
    }
  });
});

describe("the shared model catalog", () => {
  it("only global's config sets its source; another org refuses the setting", async () => {
    const refused = await acme.json(
      "/v9/management/settings/import",
      importYaml("models:\n  catalog: embed\n"),
    );

    expect(refused.status).toBe(422);

    const accepted = await global.json(
      "/v9/management/settings/import",
      importYaml("models:\n  catalog: embed\n"),
    );

    expect(accepted.status).toBe(200);
  });
});

describe("fail closed", () => {
  it("a request without its org fails instead of falling back to global", async () => {
    const exit = await Effect.runPromiseExit(
      resolveBackend().pipe(Effect.provideContext(envContext(env))),
    );

    expect(exit._tag).toBe("Failure");
  });

  it("another org's config read fails while global's config cannot be read", async () => {
    const failing = Layer.succeed(
      ConfigSource,
      ConfigSource.of({
        fetch: () =>
          Effect.gen(function* () {
            const org = yield* CurrentOrg;

            return org === GLOBAL_ORG
              ? yield* new ConfigStoreError({ message: "unreachable" })
              : { version: 1, document: "{}", unchanged: false, updatedAt: 0 };
          }),
      }),
    );

    const read = await Effect.runPromiseExit(
      ConfigReader.use((reader) => reader.get).pipe(
        Effect.provide(ConfigReader.layer().pipe(Layer.provide(failing))),
        Effect.provideContext(envContext(env)),
        Effect.provideService(CurrentOrg, ACME),
      ),
    );

    expect(read._tag).toBe("Failure");
  });
});
