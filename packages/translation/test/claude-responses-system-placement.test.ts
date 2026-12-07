// Responses -> Claude: mid-session system/developer items kept in place preserve prompt-cache prefix invariance and
// tool_use/tool_result adjacency (Go: internal/translator/claude/openai/responses/claude_openai-responses_system_placement_test.go;
// upstream 27762819, 43806c86).
import { describe, expect, it } from "vite-plus/test";
import { get, type Json, type JsonObject } from "@commissary/json";
import { convertOpenAIResponsesRequestToClaude } from "../src/translator/claude/openai/responses/request.ts";

const IN_PLACE = { topLevelSystemItems: false };

const convert = (body: string, options?: { topLevelSystemItems?: boolean }): JsonObject =>
  convertOpenAIResponsesRequestToClaude(
    "claude-opus-5",
    JSON.parse(body) as Json,
    false,
    options,
  ) as JsonObject;

const roles = (out: JsonObject): string[] =>
  (out.messages as JsonObject[]).map((message) => message.role as string);

const systemTexts = (out: JsonObject): string[] =>
  ((out.system ?? []) as JsonObject[]).map((block) =>
    typeof block.text === "string" ? block.text : "",
  );

const text = (role: string, value: string, type = "input_text"): string =>
  `{"type":"message","role":"${role}","content":[{"type":"${type}","text":"${value}"}]}`;

const turn = (items: string[]): string => `{"model":"claude-opus-5","input":[${items.join(",")}]}`;

describe("mid-session system items kept in place", () => {
  const TURN_TWO = [
    text("developer", "base instructions"),
    text("user", "first request"),
    `{"type":"function_call","call_id":"call_1","name":"shell","arguments":"{}"}`,
    `{"type":"function_call_output","call_id":"call_1","output":"ok"}`,
    text("assistant", "first answer", "output_text"),
    text("developer", "<time_context>2026-11-06</time_context>"),
    text("user", "second request"),
  ];

  const TURN_THREE = [
    ...TURN_TWO,
    text("assistant", "second answer", "output_text"),
    text("developer", "<skills>changed</skills>"),
    text("user", "third request"),
  ];

  it("keeps top-level system and prior messages prefix-identical across turns", () => {
    const two = convert(turn(TURN_TWO), IN_PLACE);
    const three = convert(turn(TURN_THREE), IN_PLACE);

    expect(three.system).toEqual(two.system);
    const twoMessages = two.messages as Json[];
    const threeMessages = three.messages as Json[];
    expect(threeMessages.length).toBeGreaterThan(twoMessages.length);
    expect(threeMessages.slice(0, twoMessages.length)).toEqual(twoMessages);
    expect(roles(three)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
      "system",
      "assistant",
      "user",
      "system",
    ]);
    expect(systemTexts(three)).toEqual(["base instructions"]);
  });

  it("never separates a tool_use from its tool_result", () => {
    const out = convert(
      `{"input":[${[
        text("user", "run it"),
        `{"type":"function_call","call_id":"call_1","name":"shell","arguments":"{}"}`,
        text("developer", "prefix approved"),
        `{"type":"function_call_output","call_id":"call_1","output":"done"}`,
        text("assistant", "finished", "output_text"),
        text("user", "thanks"),
      ].join(",")}]}`,
      IN_PLACE,
    );

    expect(roles(out)).toEqual(["user", "assistant", "user", "system", "assistant", "user"]);
    expect(get(out, "messages.2.content.0.type")).toBe("tool_result");
    expect(out).not.toHaveProperty("system");
  });

  it("keeps leading, non-text and trailing developer items top-level while keeping in-place ones in messages", () => {
    const out = convert(
      `{"input":[${[
        text("developer", "leading"),
        text("user", "hello"),
        `{"type":"message","role":"developer","content":[{"type":"input_text","text":"see image"},{"type":"input_image","image_url":"https://example.com/a.png"}]}`,
        text("assistant", "answer", "output_text"),
        text("developer", "trailing"),
      ].join(",")}]}`,
      IN_PLACE,
    );

    expect(roles(out)).not.toContain("system");
    expect((out.system as JsonObject[]).map((block) => block.type)).toEqual([
      "text",
      "text",
      "input_image",
      "text",
    ]);
  });
});
