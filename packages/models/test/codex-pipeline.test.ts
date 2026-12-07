// End-to-end tests (workerd) of the Codex pipeline: non-stream and streamed /v1/responses, Chat Completions
// translation, payload rules as the final mutation, credential-scoped usage-limit failover, and compaction capsules.
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { Config } from "../src/config/schema.ts";
import { codexModels, fixedPicker, oauthCredential, type PickerLog } from "./support/codex.ts";
import {
  jsonResponse,
  loadConfig,
  makePipeline,
  postJson,
  sseResponse,
  type UpstreamResponder,
} from "./support/pipeline.ts";
import type { CredentialSnapshot } from "../src/executor/picker.ts";
import { get, type Json, tryParseJson } from "@commissary/json";
import { sealCompaction } from "../src/executor/helps/compaction.ts";

const YAML = `
requests:
  payload:
    override:
      - models: [{ name: "gpt-5.4", protocol: codex }]
        params:
          "store": true
          "parallel_tool_calls": false
          "metadata.via": "payload-rule"
          "input.0.id": "msg_${"x".repeat(100)}"
    filter:
      - models: [{ name: "gpt-5.4", protocol: codex }]
        params: ["service_tier"]
`;

const created = (model = "gpt-5.4") => ({
  type: "response.created",
  response: {
    id: "resp_1",
    object: "response",
    created_at: 1767225600,
    model,
    status: "in_progress",
  },
});

const completed = (
  output: Json[] = [],
  usage: Json = { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
) => ({
  type: "response.completed",
  response: {
    id: "resp_1",
    status: "completed",
    created_at: 1767225600,
    model: "gpt-5.4",
    output,
    usage,
  },
});

const frame = (event: Json): string => {
  const type = (event as { type: string }).type;

  return `event: ${type}\ndata: ${JSON.stringify(event)}\n\n`;
};

const MESSAGE_ITEM = {
  id: "msg_1",
  type: "message",
  status: "completed",
  role: "assistant",
  content: [{ type: "output_text", text: "Hello!", annotations: [] }],
};

const TEXT_STREAM = [
  frame(created()),
  frame({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, delta: "Hel" }),
  frame({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, delta: "lo!" }),
  frame({ type: "response.output_item.done", output_index: 0, item: MESSAGE_ITEM }),
  frame(completed()),
];

let config: Config;

let plainConfig: Config;

beforeAll(async () => {
  config = await loadConfig(YAML);
  plainConfig = await loadConfig("requests: {}");
});

const pipeline = (
  respond: UpstreamResponder,
  options: {
    readonly config?: Config;
    readonly credentials?: ReadonlyArray<CredentialSnapshot>;
  } = {},
) => {
  const log: PickerLog = { picks: [], reports: [] };

  const p = makePipeline({
    config: options.config ?? plainConfig,
    respond,
    credentialPicker: fixedPicker(options.credentials ?? [oauthCredential()], log),
    modelProviders: codexModels,
  });

  afterAll(p.dispose);

  return { ...p, log };
};

describe("Codex pipeline", () => {
  it("shapes OAuth /v1/responses, unwraps completed output, and translates Chat Completions", async () => {
    const p = pipeline(() => sseResponse([...TEXT_STREAM]));

    const response = await p.call(
      "/v1/responses",
      postJson(
        {
          model: "gpt-5.4(high)",
          instructions: "Be brief",
          input: "Say hi",
          stream: false,
          service_tier: "fast",
        },
        { "Session-Id": "sess-7" },
      ),
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as { id: string; output: unknown[] };
    expect(body.id).toBe("resp_1");
    expect(body.output).toEqual([MESSAGE_ITEM]);

    const call = p.calls[0]!;
    expect(call.url).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(call.headers["chatgpt-account-id"]).toBe("acct_123");
    expect(call.headers["session-id"]).toBe("sess-7");
    expect(JSON.parse(call.body)).toMatchObject({
      model: "gpt-5.4",
      stream: true,
      store: false,
      reasoning: { effort: "high" },
      service_tier: "priority",
    });
    expect(p.records[0]?.detail.inputTokens).toBe(10);

    const chat = await p.call(
      "/v1/chat/completions",
      postJson({
        model: "gpt-5.4",
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: "hi" },
        ],
      }),
    );

    expect(chat.status).toBe(200);

    const chatBody = (await chat.json()) as {
      choices: Array<{ message: { content: string }; finish_reason: string }>;
    };

    expect(chatBody.choices[0]?.message.content).toBe("Hello!");
    expect(chatBody.choices[0]?.finish_reason).toBe("stop");
  });

  it("applies payload rules as the final mutation after built-in shaping and id sanitising", async () => {
    const p = pipeline(() => sseResponse(TEXT_STREAM), { config });

    const response = await p.call(
      "/v1/responses",
      postJson({
        model: "gpt-5.4",
        input: [{ type: "message", role: "user", id: "msg_user", content: "hi" }],
        service_tier: "fast",
      }),
    );

    expect(response.status).toBe(200);

    const body = JSON.parse(p.calls[0]!.body) as Record<string, unknown> & {
      input: Array<{ id: string }>;
    };

    expect(body["store"]).toBe(true);
    expect(body["parallel_tool_calls"]).toBe(false);
    expect(body["metadata"]).toEqual({ via: "payload-rule" });
    expect(body.input[0]?.id).toBe(`msg_${"x".repeat(100)}`);
    expect("service_tier" in body).toBe(false);
    expect(p.calls[0]!.headers["x-codex-routing-hint"]).toBe("model=gpt-5.4");
  });

  it("streams split SSE frames, fails empty streams with 502, and reports truncated streams as 408", async () => {
    const joined = TEXT_STREAM.join("");

    const streamed = pipeline(() =>
      sseResponse([joined.slice(0, 37), joined.slice(37, 400), joined.slice(400)]),
    );

    const ok = await streamed.call(
      "/v1/responses",
      postJson({ model: "gpt-5.4", input: "hi", stream: true }),
    );

    expect(ok.status).toBe(200);
    const text = await ok.text();
    expect(text).toContain("event: response.completed");
    expect(text).not.toContain("[DONE]");
    expect(streamed.records[0]?.failed).toBe(false);

    const empty = pipeline(() => sseResponse([]));

    const r502 = await empty.call(
      "/v1/responses",
      postJson({ model: "gpt-5.4", input: "hi", stream: true }),
    );

    expect(r502.status).toBe(502);

    const truncated = pipeline(() =>
      sseResponse([frame(created()), frame({ type: "response.output_text.delta", delta: "x" })]),
    );

    const r408 = await truncated.call(
      "/v1/responses",
      postJson({ model: "gpt-5.4", input: "hi", stream: true }),
    );

    expect(await r408.text()).toContain("stream disconnected before completion");
    expect(truncated.log.reports[0]?.result).toMatchObject({
      success: false,
      httpStatus: 408,
      error: { code: "request_scoped" },
    });
  });

  it("maps usage_limit_reached to credential-scoped 429 and fails over to the next credential", async () => {
    const p = pipeline(
      (call) =>
        call.headers["authorization"] === "Bearer access-token-1"
          ? jsonResponse(
              { error: { type: "usage_limit_reached", resets_in_seconds: 3600 } },
              { status: 429 },
            )
          : sseResponse(TEXT_STREAM),
      {
        credentials: [
          oauthCredential(),
          oauthCredential({
            id: "codex-oauth-2",
            metadata: { access_token: "access-token-2", account_id: "acct_2" },
          }),
        ],
      },
    );

    const response = await p.call("/v1/responses", postJson({ model: "gpt-5.4", input: "hi" }));
    expect(response.status).toBe(200);
    expect(p.calls.map((call) => call.headers["chatgpt-account-id"])).toEqual([
      "acct_123",
      "acct_2",
    ]);
    expect(p.log.reports[0]?.result).toMatchObject({
      success: false,
      httpStatus: 429,
      credentialScoped: true,
    });
    expect(p.log.reports[1]?.result.success).toBe(true);
  });

  it("expands CPA compaction capsules keeping native items verbatim, and rejects corrupt capsules with 400", async () => {
    const nativeItem = { type: "compaction", id: "cmp_native", encrypted_content: "gAAAA-native" };

    const userMessage = {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "continue" }],
    };

    const p = pipeline(() => sseResponse(TEXT_STREAM));

    const ok = await p.call(
      "/v1/responses",
      postJson({
        model: "gpt-5.4",
        stream: false,
        input: [
          {
            type: "compaction",
            id: "cmp_ag_compact_1",
            encrypted_content: await sealCompaction("earlier work", "claude-sonnet-4-5"),
          },
          nativeItem,
          userMessage,
        ],
      }),
    );

    expect(ok.status).toBe(200);
    expect(p.calls[0]!.body).not.toContain("cpa-ag-compact-v1:");
    const input = get(tryParseJson(p.calls[0]!.body), "input") as Json[];
    expect(input[0]).toEqual({
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: "Context summary from previous turns:\nearlier work" }],
    });
    expect(input[1]).toEqual(nativeItem);

    const bad = pipeline(() => sseResponse(TEXT_STREAM));

    const r400 = await bad.call(
      "/v1/responses",
      postJson({
        model: "gpt-5.4",
        stream: false,
        input: [
          {
            type: "compaction",
            id: "cmp_ag_compact_9",
            encrypted_content: "cpa-ag-compact-v1:AAAA",
          },
          userMessage,
        ],
      }),
    );

    expect(r400.status).toBe(400);
    expect(await r400.text()).toContain("invalid compaction capsule");
    expect(bad.calls).toHaveLength(0);
  });
});
