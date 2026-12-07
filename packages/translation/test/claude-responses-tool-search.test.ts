// Codex client-executed `tool_search` on Claude (Go: internal/translator/claude/openai/responses/
// claude_openai-responses_tool_search_test.go, ..._tool_search_disabled_test.go, internal/runtime/executor/helps/
// responses_tool_search_test.go; upstream 58c0f6a2, a68ad134, aeec5e97, 8eed08ef, 97ba1e89, 48ad3487).
import { describe, expect, it } from "vite-plus/test";
import { asString, get, type Json } from "@commissary/json";
import { builtinTranslators } from "../src/translator/builtin.ts";
import { makeTranslationState } from "../src/translator/registry.ts";
import {
  jsonArray as array,
  parseJson as parse,
  sseDataEvents as dataEvents,
} from "./support/json.ts";

const ANCHOR = "tool_search_deferred_anchor";

const EXEC = `{"type":"function","name":"exec_command","parameters":{"type":"object","properties":{"cmd":{"type":"string"}},"required":["cmd"]}}`;

const SEARCH = `{"type":"tool_search","execution":"client","description":"# Tool discovery","parameters":{"type":"object","properties":{"query":{"type":"string"},"limit":{"type":"number"}},"required":["query"]}}`;

const DEFERRED = `{"type":"function","name":"lookup_order","defer_loading":true,"cache_control":{"type":"ephemeral"},"parameters":{"type":"object","properties":{"id":{"type":"string"}},"required":["id"]}}`;

const CAL_NS = `{"type":"namespace","name":"mcp__codex_apps__","tools":[{"type":"function","name":"calendar_create_event","defer_loading":true,"parameters":{"type":"object","properties":{"title":{"type":"string"}},"required":["title"]}}]}`;

const USER = `{"type":"message","role":"user","content":[{"type":"input_text","text":"create event"}]}`;

const pair = (id: string, toolsJson: string): string =>
  `{"type":"tool_search_call","call_id":"${id}","status":"completed","execution":"client","arguments":{"query":"cal","limit":8}},{"type":"tool_search_output","call_id":"${id}","status":"completed","execution":"client","tools":[${toolsJson}]}`;

const req = (inputJson: string, toolsJson = `${EXEC},${SEARCH},${DEFERRED}`): Json =>
  parse(
    `{"model":"claude-sonnet-4-5","instructions":"Codex","input":[${inputJson}],"tools":[${toolsJson}],"stream":true}`,
  );

const toClaude = (body: Json, nativeToolSearch: boolean): Json =>
  builtinTranslators.translateRequest(
    "openai-response",
    "claude",
    { format: "openai-response", model: "claude-sonnet-4-5", stream: true, body },
    undefined,
    { nativeToolSearch },
  ).body;

const toolNames = (out: Json): string[] =>
  array(get(out, "tools")).map((t) => asString(get(t, "name")));

const toolNamed = (out: Json, name: string): Json | undefined =>
  array(get(out, "tools")).find((t) => get(t, "name") === name);

const streamClaude = (originalRequest: Json, lines: string[]): Json[] => {
  const ctx = {
    model: "claude-test",
    originalRequest,
    translatedRequest: undefined,
    state: makeTranslationState(),
    nativeToolSearch: true,
  };

  return lines
    .flatMap((line) => builtinTranslators.translateStream("openai-response", "claude", ctx, line))
    .flatMap(dataEvents);
};

describe("Claude native tool search", () => {
  it("withholds deferred tools behind a prefix-stable anchor, replays tool_reference blocks, and strips cleanly when off", () => {
    const turn1 = toClaude(req(USER), true);
    expect(toolNames(turn1)).toEqual(["exec_command", "tool_search", ANCHOR]);
    expect(get(toolNamed(turn1, ANCHOR), "defer_loading")).toBe(true);

    const turn2 = toClaude(req(`${USER},${pair("s1", `${CAL_NS},${DEFERRED}`)}`), true);
    expect(toolNames(turn2)).toEqual([
      "exec_command",
      "tool_search",
      ANCHOR,
      "mcp__codex_apps__calendar_create_event",
      "lookup_order",
    ]);
    expect(array(get(turn2, "tools")).slice(0, 3)).toEqual(array(get(turn1, "tools")));
    expect(get(toolNamed(turn2, "lookup_order"), "defer_loading")).toBe(true);
    expect(get(toolNamed(turn2, "lookup_order"), "cache_control")).toBeUndefined();
    expect(get(turn2, "messages.2.content.0.content")).toEqual([
      { type: "tool_reference", tool_name: "mcp__codex_apps__calendar_create_event" },
      { type: "tool_reference", tool_name: "lookup_order" },
    ]);
    expect(JSON.stringify(turn2)).not.toContain("tool_search_tool_result");

    // Flag off equals stripped request and keeps deferred tools declared.
    const off = toClaude(req(`${USER},${pair("s1", CAL_NS)}`), false);
    expect(off).toEqual(toClaude(req(USER), false));
    expect(toolNames(off)).toEqual(["exec_command", "lookup_order"]);
    expect(JSON.stringify(off)).not.toContain("defer_loading");
  });

  it("preserves user tool_search collisions, maps streamed search calls without arg deltas, and marks truncated calls incomplete", () => {
    const collidingRequest = req(
      USER,
      `{"type":"function","name":"tool_search","description":"User.","parameters":{"type":"object","properties":{"x":{"type":"string"}}}},${SEARCH},${DEFERRED}`,
    );

    const collidingOut = toClaude(collidingRequest, true);
    expect(toolNames(collidingOut)).toEqual(["tool_search", "lookup_order"]);
    expect(JSON.stringify(collidingOut)).not.toContain(ANCHOR);

    const streamEvents = streamClaude(req(`${USER},${pair("s1", CAL_NS)}`), [
      `data: {"type":"message_start","message":{"id":"m1","usage":{"input_tokens":1,"output_tokens":0}}}`,
      `data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_s","name":"tool_search","input":{}}}`,
      `data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"query\\":\\"cal\\",\\"limit\\":8}"}}`,
      `data: {"type":"content_block_stop","index":0}`,
      `data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_c","name":"mcp__codex_apps__calendar_create_event","input":{}}}`,
      `data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"title\\":\\"S\\"}"}}`,
      `data: {"type":"content_block_stop","index":1}`,
      `data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}`,
      `data: {"type":"message_stop"}`,
    ]);

    expect(
      streamEvents.filter(
        (event) =>
          asString(get(event, "type")).startsWith("response.function_call_arguments") &&
          get(event, "output_index") === 0,
      ),
    ).toEqual([]);

    const done = streamEvents.flatMap((event) =>
      get(event, "type") === "response.output_item.done" ? [get(event, "item")] : [],
    );

    expect([get(done[0], "type"), get(done[0], "id"), get(done[0], "arguments")]).toEqual([
      "tool_search_call",
      "tsc_toolu_s",
      { query: "cal", limit: 8 },
    ]);
    expect([get(done[1], "name"), get(done[1], "namespace")]).toEqual([
      "calendar_create_event",
      "mcp__codex_apps__",
    ]);

    const truncatedEvents = streamClaude(req(USER), [
      `data: {"type":"message_start","message":{"id":"mt","usage":{"input_tokens":1,"output_tokens":0}}}`,
      `data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_s","name":"tool_search","input":{}}}`,
      `data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"query\\":\\"cal"}}`,
      `data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":1}}`,
      `data: {"type":"message_stop"}`,
    ]);

    expect(
      get(
        truncatedEvents.findLast((event) => get(event, "type") === "response.output_item.done"),
        "item.status",
      ),
    ).toBe("incomplete");
  });
});
