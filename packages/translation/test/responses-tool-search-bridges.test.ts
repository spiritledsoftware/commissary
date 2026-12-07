// Client-executed Responses `tool_search` bridges on providers without native tool search (Go:
// internal/translator/gemini/openai/responses/gemini_openai-responses_tool_search_test.go,
// internal/translator/openai/openai/responses/openai_openai-responses_tool_search_test.go; upstream 77fd91e8, 8c9a7851).
import { describe, expect, it } from "vite-plus/test";
import { asString, get, type Json, tryParseJson } from "@commissary/json";
import { builtinTranslators } from "../src/translator/builtin.ts";
import { makeTranslationState } from "../src/translator/registry.ts";
import { jsonArray as array, parseJson as parse, sseDataEvents } from "./support/json.ts";

const toProvider = (provider: string, model: string, body: Json, stream = true): Json =>
  builtinTranslators.translateRequest("openai-response", provider, {
    format: "openai-response",
    model,
    stream,
    body,
  }).body;

const ctx = (model: string, originalRequest: Json) => ({
  model,
  originalRequest,
  translatedRequest: undefined,
  state: makeTranslationState(),
});

const streamEvents = (provider: string, model: string, req: Json, frames: string[]): Json[] => {
  const responseContext = ctx(model, req);

  return frames
    .flatMap((frame) =>
      builtinTranslators.translateStream("openai-response", provider, responseContext, frame),
    )
    .flatMap(sseDataEvents);
};

const nonStream = (provider: string, model: string, req: Json, body: string): Json | undefined =>
  tryParseJson(
    builtinTranslators.translateNonStream("openai-response", provider, ctx(model, req), body) ?? "",
  );

const GEMINI = "gemini-3.8-flash-high";

const SEARCH = `{"type":"tool_search","execution":"client","description":"Search deferred.","parameters":{"type":"object","properties":{"query":{"type":"string"},"limit":{"type":"integer"}},"required":["query"]}}`;

const chatChunk = (delta: string, finish: string | null = null): string =>
  `data: {"id":"r1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":${delta},"finish_reason":${JSON.stringify(finish)}}]}`;

describe("Responses client tool_search bridges", () => {
  it("Gemini: hides deferred tools, replays search pairs, maps shim calls without arg deltas, and restores namespaces", () => {
    const req = parse(
      `{"model":"${GEMINI}","stream":true,"tools":[{"type":"function","name":"exec_command","parameters":{"type":"object","properties":{}}},${SEARCH},{"type":"function","name":"spawn_agent","defer_loading":true,"parameters":{"type":"object","properties":{}}}],"input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"Find"}]},{"type":"tool_search_call","execution":"client","call_id":"s1","status":"completed","arguments":{"query":"fix","limit":1}},{"type":"tool_search_output","execution":"client","call_id":"s1","status":"completed","tools":[{"type":"namespace","name":"fixture_tools","tools":[{"type":"function","name":"ping","defer_loading":true,"parameters":{"type":"object","properties":{}}}]}]},{"type":"function_call","call_id":"cp","name":"ping","namespace":"fixture_tools","arguments":"{}"},{"type":"function_call_output","call_id":"cp","output":"pong"}]}`,
    );

    const out = toProvider("gemini", GEMINI, req);
    expect(array(get(out, "tools.0.functionDeclarations")).map((d) => get(d, "name"))).toEqual([
      "exec_command",
      "tool_search",
      "fixture_tools__ping",
    ]);
    expect(get(out, "contents.1.parts.0.functionCall.name")).toBe("tool_search");
    expect(
      get(
        tryParseJson(asString(get(out, "contents.2.parts.0.functionResponse.response.result"))),
        "tools",
      ),
    ).toEqual(["fixture_tools__ping"]);

    const streamed = streamEvents("gemini", GEMINI, req, [
      `data: {"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"name":"tool_search","args":{"query":"fix","limit":2}}},{"functionCall":{"name":"fixture_tools__ping","args":{}}}]},"finishReason":"STOP"}],"responseId":"r1"}`,
      "data: [DONE]",
    ]);

    expect(
      streamed.filter(
        (e) =>
          get(e, "type") === "response.function_call_arguments.delta" &&
          get(e, "output_index") === 0,
      ),
    ).toEqual([]);

    const done = streamed
      .filter((e) => get(e, "type") === "response.output_item.done")
      .map((e) => get(e, "item"));

    expect(get(done[0], "type")).toBe("tool_search_call");
    expect(get(done[0], "id")).toBe(`tsc_${asString(get(done[0], "call_id"))}`);
    expect(get(done[0], "arguments")).toEqual({ query: "fix", limit: 2 });
    expect([get(done[1], "name"), get(done[1], "namespace")]).toEqual(["ping", "fixture_tools"]);
  });

  it("Chat Completions: bridges client search, disambiguates collisions, and flags truncated calls", () => {
    const req = parse(
      `{"model":"chat-test","stream":true,"tools":[{"type":"function","name":"exec_command","parameters":{"type":"object","properties":{}}},${SEARCH}],"input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"cal"}]},{"type":"tool_search_call","call_id":"ts1","execution":"client","arguments":{"query":"cal"}},{"type":"tool_search_output","call_id":"ts1","execution":"client","status":"completed","tools":[{"type":"namespace","name":"mcp__demo__cal","tools":[{"type":"function","name":"_list","defer_loading":true,"parameters":{"type":"object"}}]}]}]}`,
    );

    const out = toProvider("openai", "chat-test", req);
    expect(array(get(out, "tools")).map((t) => get(t, "function.name"))).toEqual([
      "exec_command",
      "tool_search",
      "mcp__demo__cal___list",
    ]);

    const streamed = streamEvents("openai", "m", req, [
      chatChunk(
        '{"role":"assistant","tool_calls":[{"index":0,"id":"cs","type":"function","function":{"name":"tool_search","arguments":""}}]}',
      ),
      chatChunk(
        '{"tool_calls":[{"index":0,"function":{"arguments":"{\\"query\\":\\"cal\\"}"}}]}',
        "tool_calls",
      ),
      "data: [DONE]",
    ]);

    expect(
      streamed.some((e) => asString(get(e, "type")).startsWith("response.function_call_arguments")),
    ).toBe(false);

    const done = get(
      streamed.find((event) => get(event, "type") === "response.output_item.done"),
      "item",
    );

    expect([get(done, "type"), get(done, "call_id"), get(done, "arguments")]).toEqual([
      "tool_search_call",
      "cs",
      { query: "cal" },
    ]);

    const collidingRequest = parse(
      `{"model":"chat-test","tools":[{"type":"function","name":"tool_search","parameters":{"type":"object","properties":{"q":{"type":"string"}}}},{"type":"tool_search","execution":"client"}],"input":[{"type":"message","role":"user","content":"hi"}],"tool_choice":{"type":"tool_search"}}`,
    );

    expect(
      get(toProvider("openai", "chat-test", collidingRequest, false), "tool_choice.function.name"),
    ).toBe("tool_search_1");

    const truncatedResponse = nonStream(
      "openai",
      "m",
      collidingRequest,
      `{"id":"r3","object":"chat.completion","created":1,"model":"m","choices":[{"index":0,"finish_reason":"tool_calls","message":{"role":"assistant","content":null,"tool_calls":[{"id":"u","type":"function","function":{"name":"tool_search","arguments":"{\\"q\\":\\"x\\"}"}},{"id":"t","type":"function","function":{"name":"tool_search_1","arguments":"{\\"query\\":"}}]}}]}`,
    );

    expect([
      get(truncatedResponse, "output.0.type"),
      get(truncatedResponse, "output.1.status"),
    ]).toEqual(["function_call", "incomplete"]);
  });
});
