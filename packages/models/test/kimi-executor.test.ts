// Kimi Claude Messages stateful thinking-replay invariants: caching signed thinking across turns, clearing on upstream
// 400, model-family sharing and caller-scope isolation.
import { describe, expect, it } from "vite-plus/test";
import { makeKimiExecutor } from "../src/executor/kimi/executor.ts";
import { makeKimiReplayStore } from "../src/executor/kimi/replay.ts";
import type { Json } from "@commissary/json";
import { credential, execute, harness, json, options, runFail } from "./support/executor-run.ts";

const kimiCredential = () =>
  credential("kimi", {
    attributes: { base_url: "https://api.kimi.com/coding", domain: "kimi.com" },
    metadata: { access_token: "kimi-token", device_id: "device-1" },
  });

const anthropicMessage = (content: Json[], model = "kimi-for-coding") => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model,
  content,
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 9, output_tokens: 3 },
});

const claudeOptions = (callerScope?: string) =>
  options({
    stream: false,
    sourceFormat: "claude",
    headers: new Headers({ "x-claude-code-session-id": "sess-1" }),
    metadata: {
      ...options().metadata,
      requestPath: "/v1/messages",
      ...(callerScope === undefined ? {} : { callerScope }),
    },
  });

const thinkingContent: Json[] = [
  { type: "thinking", thinking: "plan", signature: "sig-abc" },
  { type: "tool_use", id: "toolu_1", name: "Read", input: { path: "a" } },
];

const followUp = {
  model: "kimi-k2.8",
  max_tokens: 64,
  messages: [
    { role: "user", content: "hi" },
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { path: "a" } }],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] },
  ],
};

const secondMessageTypes = (text: string | undefined): string[] => {
  const parsed = JSON.parse(text ?? "{}") as {
    messages: Array<{ content: Array<{ type: string }> }>;
  };

  return (parsed.messages[1]?.content ?? []).map((part) => part.type);
};

describe("Kimi thinking replay", () => {
  it("caches signed thinking next to tool_use, restores it, and clears on upstream 400", async () => {
    const executor = makeKimiExecutor({ replay: makeKimiReplayStore() });
    let reply: unknown = anthropicMessage(thinkingContent);
    const h = await harness(kimiCredential(), () => new Response(JSON.stringify(reply)));

    await execute(
      executor,
      h,
      {
        model: "kimi-k2.8",
        payload: json({ ...followUp, messages: followUp.messages.slice(0, 1) }),
      },
      claudeOptions(),
    );

    reply = anthropicMessage([{ type: "text", text: "done" }]);
    await execute(executor, h, { model: "kimi-k2.8", payload: json(followUp) }, claudeOptions());
    expect(secondMessageTypes(h.calls[1]?.text)).toEqual(["thinking", "tool_use"]);

    // An upstream 400 after a replay clears the cached entry.
    const failing = await harness(
      kimiCredential(),
      () => new Response('{"error":"bad"}', { status: 400 }),
    );

    await runFail(
      executor.execute(
        failing.context,
        { model: "kimi-k2.8", payload: json(followUp) },
        claudeOptions(),
      ),
      failing.layers,
    );

    const again = await harness(
      kimiCredential(),
      () => new Response(JSON.stringify(anthropicMessage([{ type: "text", text: "x" }]))),
    );

    await execute(
      executor,
      again,
      { model: "kimi-k2.8", payload: json(followUp) },
      claudeOptions(),
    );
    expect(secondMessageTypes(again.calls[0]?.text)).toEqual(["tool_use"]);
  });

  it("shares cached thinking across k3.1-pro variants only", async () => {
    const executor = makeKimiExecutor({ replay: makeKimiReplayStore() });
    let reply: unknown = anthropicMessage(thinkingContent);
    const h = await harness(kimiCredential(), () => new Response(JSON.stringify(reply)));

    await execute(
      executor,
      h,
      {
        model: "kimi-k3.1-pro",
        payload: json({ ...followUp, messages: followUp.messages.slice(0, 1) }),
      },
      claudeOptions(),
    );
    reply = anthropicMessage([{ type: "text", text: "done" }]);

    for (const model of ["kimi-k3", "kimi-k2.8"]) {
      const before = h.calls.length;
      await execute(executor, h, { model, payload: json(followUp) }, claudeOptions());
      expect(secondMessageTypes(h.calls[before]?.text)).toEqual(["tool_use"]);
    }

    const before = h.calls.length;
    await execute(
      executor,
      h,
      { model: "kimi-k3.1-pro-highspeed", payload: json(followUp) },
      claudeOptions(),
    );
    expect(secondMessageTypes(h.calls[before]?.text)).toEqual(["thinking", "tool_use"]);
  });

  it("isolates replay per caller scope", async () => {
    const executor = makeKimiExecutor({ replay: makeKimiReplayStore() });

    const h = await harness(
      kimiCredential(),
      () => new Response(JSON.stringify(anthropicMessage(thinkingContent))),
    );

    await execute(
      executor,
      h,
      {
        model: "kimi-k2.8",
        payload: json({ ...followUp, messages: followUp.messages.slice(0, 1) }),
      },
      claudeOptions(),
    );

    const other = await harness(
      kimiCredential(),
      () => new Response(JSON.stringify(anthropicMessage([{ type: "text", text: "x" }]))),
    );

    await execute(
      executor,
      other,
      { model: "kimi-k2.8", payload: json(followUp) },
      claudeOptions("someone-else"),
    );
    expect(secondMessageTypes(other.calls[0]?.text)).toEqual(["tool_use"]);
  });
});
