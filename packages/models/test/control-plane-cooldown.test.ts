// Cooldown persistence across Durable Object evictions and ControlPlane picker RPC adapter (Workers pool).
import { FULL_ACCESS } from "../src/credentials/ownership.ts";
import { env } from "cloudflare:workers";
import { Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { controlPlaneStub } from "@commissary/state";
import { evictControlPlane } from "@commissary/state/testing";
import { makeControlPlanePicker } from "../src/executor/control-plane-picker.ts";
import type { PickResult } from "../src/credentials/selection/types.ts";
import { CurrentOrg, GLOBAL_ORG } from "@commissary/core";
import { type EnvServices, envContext } from "./support/context.ts";

const plane = (name: string = crypto.randomUUID()) =>
  controlPlaneStub(env.CONTROL_PLANE.getByName(name));

const claudeFile = () => ({
  type: "claude",
  email: "me@x.com",
  access_token: "sk-ant-oat-secret-access",
  refresh_token: "secret-refresh",
  expired: "2999-01-01T00:00:00Z",
});

const picked = (result: PickResult) => {
  if (!result.ok) throw new Error(`pick failed: ${result.failure.code}`);

  return result;
};

const fail = (httpStatus: number, extra: Record<string, unknown> = {}) => ({
  success: false as const,
  httpStatus,
  error: { message: `status ${httpStatus}`, retryable: false, httpStatus },
  ...extra,
});

describe("ControlPlane cooldown persistence (Workers pool)", () => {
  it("keeps credential and model-level cooldowns across Durable Object evictions", async () => {
    const name = crypto.randomUUID();
    const stub = plane(name);

    const part = stub.models();
    await part.importConfig("routing: { cooldown: { save-cooldown-status: false } }", "test");
    await part.importAuthFile("claude-a.json", claudeFile(), {}, FULL_ACCESS);
    const first = picked(await part.pick({ providers: ["claude"], model: "claude-sonnet-4-5" }));
    await part.report(first.lease, fail(429, { retryAfterMs: 90_000 }));
    await evictControlPlane(stub);

    const blocked = await plane(name)
      .models()
      .pick({ providers: ["claude"], model: "claude-sonnet-4-5" });

    expect(blocked).toMatchObject({
      ok: false,
      failure: { code: "model_cooldown", httpStatus: 429 },
    });
    // Another model on the same credential stays available.
    expect(
      (
        await plane(name)
          .models()
          .pick({ providers: ["claude"], model: "claude-opus-4-1" })
      ).ok,
    ).toBe(true);

    // A credential-scoped 429 blocks every model across evictions.
    const credName = crypto.randomUUID();
    const credStub = plane(credName);
    const credPart = credStub.models();
    await credPart.importAuthFile("claude-a.json", claudeFile(), {}, FULL_ACCESS);

    const credFirst = picked(
      await credPart.pick({ providers: ["claude"], model: "claude-sonnet-4-5" }),
    );

    await credPart.report(
      credFirst.lease,
      fail(429, { retryAfterMs: 60_000, credentialScoped: true }),
    );
    await evictControlPlane(credStub);
    expect(
      await plane(credName)
        .models()
        .pick({ providers: ["claude"], model: "claude-opus-4-1" }),
    ).toMatchObject({
      ok: false,
      failure: { code: "model_cooldown" },
    });
  });

  it("maps alias-pool picks, model_cooldown failures and planRetry through the picker RPC adapter", async () => {
    const name = crypto.randomUUID();
    const stub = plane(name);
    await stub.models().importConfig(
      `
api-keys:
  openai-compatibility:
    - name: oc
      base-url: https://oc.example/v1
      models: [{ name: up-1, alias: shared }, { name: up-2, alias: shared }]
      keys: [{ api-key: key-oc }]
`,
      "test",
    );

    const picker = makeControlPlanePicker((workerEnv) =>
      controlPlaneStub(workerEnv.CONTROL_PLANE.getByName(name)).models(),
    );

    const run = <A, E>(effect: Effect.Effect<A, E, EnvServices | CurrentOrg>) =>
      Effect.runPromise(
        effect.pipe(
          Effect.provideContext(envContext(env)),
          Effect.provideService(CurrentOrg, GLOBAL_ORG),
        ),
      );

    const first = await run(
      picker.pick({ providers: ["openai-compatible-oc"], model: "shared", callerScope: "s" }),
    );

    expect(first.route.pooled).toBe(true);

    await run(
      picker.report(first.lease, { ...fail(429, { retryAfterMs: 60_000 }), model: "up-1" }),
    );

    const next = await run(
      picker.pick({ providers: ["openai-compatible-oc"], model: "shared", callerScope: "s" }),
    );

    expect(next.route.upstreamModels).toEqual(["up-2"]);

    await run(picker.report(next.lease, { ...fail(429, { retryAfterMs: 60_000 }), model: "up-2" }));

    const error = await run(
      Effect.flip(
        picker.pick({ providers: ["openai-compatible-oc"], model: "shared", callerScope: "s" }),
      ),
    );

    expect(error).toMatchObject({ status: 429, code: "model_cooldown" });
    expect(error.safeHeaders?.["retry-after"]).toBeDefined();

    const plan = await run(
      picker.planRetry({
        providers: ["openai-compatible-oc"],
        model: "shared",
        round: 0,
        requestRetry: 1,
        status: 429,
        maxWaitMs: 0,
      }),
    );

    expect(plan.retry).toBe(false);
  });
});
