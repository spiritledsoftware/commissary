// Model grants through the production API Worker: granted models succeed, ungranted models answer indistinguishable from unknown models, and /v1/models hides ungranted models.
import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { GLOBAL_ORG } from "@commissary/core";
import { controlPlaneOf } from "@commissary/state";
import { claudeFile, FULL_ACCESS, unknownModelBody } from "@commissary/models/testing";
import { makeWebHandler } from "../src/http/app.ts";
import { requestContext } from "../src/worker-env.ts";

let SONNET = "";

let OPUS = "";

const realFetch = globalThis.fetch;

const upstreamModels: string[] = [];

const stub = () => controlPlaneOf(env, GLOBAL_ORG);

const stream = (model: string): Response => {
  const events: ReadonlyArray<Record<string, unknown>> = [
    {
      type: "message_start",
      message: {
        id: "msg_01",
        type: "message",
        role: "assistant",
        model,
        content: [],
        usage: { input_tokens: 3, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ];

  return new Response(
    events
      .map((event) => `event: ${String(event["type"])}\ndata: ${JSON.stringify(event)}\n\n`)
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
};

let send = async (request: Request): Promise<Response> => await exports.default.fetch(request);

let disposeFresh = async (): Promise<void> => {};

const freshIsolate = () => {
  const { handler, dispose } = makeWebHandler();
  disposeFresh = dispose;
  send = async (request) => await handler(request, requestContext(env, createExecutionContext()));
};

const chat = (model: string) =>
  send(
    new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
    }),
  );

const listed = async (): Promise<ReadonlyArray<string>> => {
  const response = await send(new Request("http://localhost/v1/models"));
  expect(response.status).toBe(200);
  // SAFETY: the OpenAI model list shape.
  const body = (await response.json()) as { data: ReadonlyArray<{ id: string }> };

  return body.data.map((model) => model.id);
};

beforeAll(async () => {
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);

    if (!request.url.includes("anthropic.com")) return await realFetch(input, init);
    // SAFETY: the Claude executor posts a JSON object.
    const body = (await request.json()) as { model?: string };
    upstreamModels.push(body.model ?? "");

    return stream(body.model ?? "");
  };

  await stub().models().importAuthFile("sub-a.json", claudeFile(), {}, FULL_ACCESS);
  const ids = await listed();
  SONNET = ids.find((id) => id.startsWith("claude-sonnet-")) ?? "";
  OPUS = ids.find((id) => id.startsWith("claude-opus-")) ?? "";
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await disposeFresh();
});

describe("grants through the production request path", () => {
  it("enforces grants on chat completions and model listing without leaking ungranted models", async () => {
    expect([SONNET, OPUS]).not.toContain("");

    for (const grant of (await stub().models().grantEntries()).grants) {
      await stub()
        .models()
        .writeGrant({ id: grant.id, revision: grant.revision, value: null }, "test");
    }

    const written = await stub()
      .models()
      .writeGrant(
        {
          revision: 0,
          value: { subject: { kind: "everyone" }, scope: { kind: "all" }, models: [SONNET] },
        },
        "test",
      );

    expect(written.ok).toBe(true);
    freshIsolate();
    upstreamModels.length = 0;

    const granted = await chat(SONNET);
    expect(granted.status).toBe(200);
    await granted.text();
    expect(upstreamModels).toEqual([SONNET]);

    const refused = await chat(OPUS);
    const unknown = await chat("claude-no-such-model");
    expect(refused.status).toBe(400);
    expect(unknown.status).toBe(400);
    expect(await refused.text()).toBe(unknownModelBody(OPUS));
    expect(await unknown.text()).toBe(unknownModelBody("claude-no-such-model"));
    expect(upstreamModels).toEqual([SONNET]);

    const ids = await listed();
    expect(ids).toContain(SONNET);
    expect(ids).not.toContain(OPUS);
  });
});
