// End-to-end tests of the production API Worker: ControlPlane picker + registry + D1 usage sink, stream cancellation under waitUntil, and zstd bomb protection.
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { GLOBAL_ORG } from "@commissary/core";
import { controlPlaneOf } from "@commissary/state";
import worker from "../src/index.ts";
import { FULL_ACCESS, resetUsageDb, zstdRleBomb } from "@commissary/models/testing";

type Upstream = (request: Request) => Response | Promise<Response>;

let upstream: Upstream = () => new Response("no upstream", { status: 599 });

const upstreamCalls: string[] = [];

const realFetch = globalThis.fetch;

const YAML = `
api-keys:
  openai-compatibility:
    - name: Mock
      base-url: https://upstream.test/v1
      models:
        - name: upstream-model
          alias: alias-model
      keys:
        - api-key: sk-e2e-1
`;

const COMPLETION = {
  id: "chatcmpl-1",
  object: "chat.completion",
  created: 1700000000,
  model: "upstream-model",
  choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
};

const chunk = (content: string) =>
  `data: ${JSON.stringify({
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 1700000000,
    model: "upstream-model",
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  })}\n\n`;

interface UsageRow {
  readonly model: string;
  readonly alias: string;
  readonly principal_id: string;
  readonly stream: number;
  readonly failed: number;
  readonly fail_status: number | null;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly total_tokens: number;
}

const usageRows = async (): Promise<UsageRow[]> =>
  (await env.USAGE.prepare("SELECT * FROM usage_records ORDER BY requested_at").all<UsageRow>())
    .results;

const CONFIG_KEY_ID = "openai-compatibility:mock:";

const controlPlane = () => controlPlaneOf(env, GLOBAL_ORG);

const reportedCounts = async () => {
  const entry = (await controlPlane().models().listCredentials(FULL_ACCESS)).find((summary) =>
    summary.id.startsWith(CONFIG_KEY_ID),
  );

  return { success: entry?.success ?? 0, failed: entry?.failed ?? 0 };
};

const chatRequest = (body: Record<string, unknown>) =>
  new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "alias-model",
      messages: [{ role: "user", content: "hi" }],
      ...body,
    }),
  });

const openStream = (maxChunks = 5_000) => {
  const state = { cancelled: false, produced: 0 };
  const encoder = new TextEncoder();

  const response = new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (state.produced >= maxChunks) {
          controller.close();

          return;
        }

        controller.enqueue(
          encoder.encode(chunk(state.produced === 0 ? "partial" : `more-${state.produced}`)),
        );
        state.produced++;
      },
      cancel() {
        state.cancelled = true;
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );

  return { state, response };
};

const readFirstFrameAndCancel = async (response: Response): Promise<string> => {
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let text = "";

  while (!text.includes("partial")) {
    const { value, done } = await reader.read();

    if (done) break;
    text += decoder.decode(value, { stream: true });
  }

  await reader.cancel();

  return text;
};

beforeAll(async () => {
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    upstreamCalls.push(`${request.method} ${request.url}`);

    return await upstream(request);
  };

  expect((await controlPlane().models().importConfig(YAML, "test")).ok).toBe(true);
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

beforeEach(async () => {
  upstreamCalls.length = 0;
  await resetUsageDb();
});

describe("production Worker end to end", () => {
  it("serves a chat completion through the ControlPlane picker, registry and D1 usage sink", async () => {
    let upstreamBody: Record<string, unknown> = {};
    let upstreamAuth = "";
    upstream = async (request) => {
      upstreamBody = (await request.json()) as Record<string, unknown>;
      upstreamAuth = request.headers.get("authorization") ?? "";

      return Response.json(COMPLETION);
    };

    const before = await reportedCounts();
    const response = await exports.default.fetch(chatRequest({}));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { choices: Array<{ message: { content: string } }> };
    expect(body.choices[0]?.message.content).toBe("hello");
    expect(upstreamCalls).toEqual(["POST https://upstream.test/v1/chat/completions"]);
    expect(upstreamBody["model"]).toBe("upstream-model");
    expect(upstreamAuth).toBe("Bearer sk-e2e-1");

    await vi.waitFor(
      async () => {
        const rows = await usageRows();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          model: "upstream-model",
          alias: "alias-model",
          principal_id: "user:dev@localhost",
          stream: 0,
          failed: 0,
          input_tokens: 5,
          output_tokens: 2,
          total_tokens: 7,
        });
      },
      { timeout: 10_000, interval: 20 },
    );
    expect(await reportedCounts()).toEqual({ success: before.success + 1, failed: before.failed });
  });

  it("records usage and cancels upstream when the client aborts a stream (under waitUntil)", async () => {
    const stream = openStream();
    upstream = () => stream.response;
    const before = await reportedCounts();
    const pending: Array<Promise<unknown>> = [];

    const ctx = {
      waitUntil: (promise: Promise<unknown>) => void pending.push(promise),
      passThroughOnException: () => undefined,
      props: {},
    } as unknown as ExecutionContext;

    const request = chatRequest({ stream: true }) as Request<unknown, IncomingRequestCfProperties>;
    const response = await worker.fetch(request, env, ctx);
    expect(response.status).toBe(200);
    expect(await readFirstFrameAndCancel(response)).toContain("partial");

    let settled = 0;

    while (settled < pending.length) {
      const batch = pending.slice(settled);
      settled = pending.length;
      await Promise.allSettled(batch);
    }

    const rows = await usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      model: "upstream-model",
      stream: 1,
      failed: 1,
      fail_status: 499,
    });
    expect(await reportedCounts()).toEqual({ success: before.success, failed: before.failed + 1 });
    expect(stream.state.cancelled).toBe(true);
  });

  it("answers 413 for zstd bodies that decompress beyond the limit", async () => {
    upstream = () => Response.json(COMPLETION);

    const response = await exports.default.fetch(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", "content-encoding": "zstd" },
        body: zstdRleBomb(33 * 1024 * 1024),
      }),
    );

    expect(response.status).toBe(413);
    expect(upstreamCalls).toEqual([]);
  });
});
