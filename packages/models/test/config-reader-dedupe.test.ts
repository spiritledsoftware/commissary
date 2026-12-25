// Shared ControlPlane ConfigReader deduplication: `ClientApiLayer` (`ProtocolRoutes` + `ModelRoutesLive`) and
// `ScheduledTaskLayer` all reference the same static `ConfigReader.controlPlane` layer so Effect's `MemoMap` builds
// one cache instance per isolate instead of doubling `getConfig` ControlPlane RPCs.
import { env } from "cloudflare:workers";
import { Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { fakeJwksLayer, makeFakeJwks } from "@commissary/auth/testing";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { ClientApiLayer, ScheduledTaskLayer } from "../src/api.ts";
import { ConfigReader } from "../src/config/reader.ts";
import { ModelRegistryLive } from "../src/registry/live.ts";
import { ModelRegistry } from "../src/registry/service.ts";
import { behindClientGate } from "./support/client-gate.ts";
import { requestContext } from "./support/context.ts";
import { resetControlPlane } from "./support/control-plane.ts";

beforeEach(async () => {
  await resetControlPlane();
});

const countingControlPlaneEnv = () => {
  let getConfigCalls = 0;

  const CONTROL_PLANE: typeof env.CONTROL_PLANE = {
    newUniqueId: (options) => env.CONTROL_PLANE.newUniqueId(options),
    idFromName: (name) => env.CONTROL_PLANE.idFromName(name),
    idFromString: (id) => env.CONTROL_PLANE.idFromString(id),
    get: (id, options) => env.CONTROL_PLANE.get(id, options),
    jurisdiction: (j) => env.CONTROL_PLANE.jurisdiction(j),
    getByName: (name) => {
      const stub = env.CONTROL_PLANE.getByName(name);

      return new Proxy(stub, {
        get(stubTarget, stubProp) {
          if (stubProp === "invokePart") {
            return (
              part: string,
              method: string,
              args: Parameters<typeof stubTarget.invokePart>[2],
            ) => {
              if (part === "models" && method === "getConfig") getConfigCalls += 1;

              return stubTarget.invokePart(part, method, args);
            };
          }

          // SAFETY: forwards every other property and RPC method directly to the underlying Durable Object stub.
          return stubTarget[stubProp as keyof typeof stubTarget];
        },
      });
    },
  };

  return {
    env: { ...env, CONTROL_PLANE },
    getConfigCalls: () => getConfigCalls,
  };
};

const noopCtx = (): ExecutionContext => {
  // SAFETY: tests only exercise the request path; detached work is not awaited here.
  return { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
};

describe("ConfigReader.controlPlane layer deduplication", () => {
  it("invokes getConfig once across ModelRoutesLive and ProtocolRoutes within the 5 s TTL", async () => {
    const { env: countedEnv, getConfigCalls } = countingControlPlaneEnv();

    const { handler, dispose } = HttpRouter.toWebHandler(
      behindClientGate(ClientApiLayer, fakeJwksLayer(makeFakeJwks([]))),
      { disableLogger: true },
    );

    try {
      const ctx = requestContext(countedEnv, noopCtx());

      const modelsResponse = await handler(new Request("http://localhost/v1/models"), ctx);

      expect(modelsResponse.status).toBe(200);
      expect(getConfigCalls()).toBe(1);

      const chatResponse = await handler(
        new Request("http://localhost/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "unknown-dedupe-check-model",
            messages: [{ role: "user", content: "hi" }],
          }),
        }),
        ctx,
      );

      // Protocol route runs through `makeClientApiRoutes` (`ConfigReader.controlPlane`) and rejects the unknown model
      // without issuing a second `getConfig` RPC.
      expect(chatResponse.status).toBe(400);
      expect(getConfigCalls()).toBe(1);
    } finally {
      await dispose();
    }
  });

  it("shares one ConfigReader cache across ModelRegistryLive, ConfigReader.controlPlane, and ScheduledTaskLayer", async () => {
    const { env: countedEnv, getConfigCalls } = countingControlPlaneEnv();

    const combined = Layer.mergeAll(
      ModelRegistryLive,
      ConfigReader.controlPlane,
      ScheduledTaskLayer,
    );

    await Effect.gen(function* () {
      const reader = yield* ConfigReader;
      const registry = yield* ModelRegistry;

      yield* reader.get;
      yield* registry.snapshot;
    }).pipe(
      Effect.provide(combined),
      Effect.provideContext(requestContext(countedEnv, noopCtx())),
      Effect.runPromise,
    );

    expect(getConfigCalls()).toBe(1);
  });
});
