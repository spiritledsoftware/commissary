// Claude client -> Codex: mid-conversation `tool_addition` and deferred-tool discovery (Go:
// internal/translator/codex/claude/codex_claude_{request,response}_test.go; upstream 12d97cfe, 374056f2).
import { describe, expect, it } from "vite-plus/test";
import { asString, get, type Json } from "@commissary/json";
import { builtinTranslators } from "../src/translator/builtin.ts";
import { makeTranslationState } from "../src/translator/registry.ts";
import { jsonArray as array, parseJson as parse } from "./support/json.ts";

const inputItems = (out: Json): Json[] => array(get(out, "input"));

const additionNames = (item: Json | undefined): string[] =>
  array(get(item, "tools")).map((tool) => asString(get(tool, "name")));

const toCodex = (body: Json, model = "gpt-6-astra"): Json =>
  builtinTranslators.translateRequest("claude", "codex", {
    format: "claude",
    model,
    stream: false,
    body,
  }).body;

const def = (name: string): string =>
  `{"name":"${name}","defer_loading":true,"input_schema":{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{}}}`;

const discovery = (refs: string[], id = "ts1"): string =>
  `{"role":"assistant","content":[{"type":"tool_use","id":"${id}","name":"ToolSearch","input":{"query":"q"}}]},{"role":"user","content":[{"type":"tool_result","tool_use_id":"${id}","content":[${refs.map((r) => `{"type":"tool_reference","tool_name":"${r}"}`).join(",")}]}]}`;

describe("Claude -> Codex: tool_addition and deferred discovery", () => {
  it("withholds deferred tools, preserves adjacency, and keeps prefixes byte-identical across discoveries", () => {
    const out = toCodex(
      parse(
        `{"model":"gpt-6.1-sol","tools":[{"name":"Read","input_schema":{"type":"object"}},${def("deferred_lookup")}],"messages":[{"role":"user","content":"Start"},{"role":"system","content":[{"type":"text","text":"rem"},{"type":"tool_addition","tool":{"type":"tool_definition","definition":{"name":"SubagentHandback","input_schema":{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object"}}}},{"type":"tool_addition","tool":{"type":"tool_reference","name":"deferred_lookup"}}]},{"role":"assistant","content":[{"type":"tool_use","id":"c1","name":"Read","input":{}}]},{"role":"user","content":[{"type":"tool_result","tool_use_id":"c1","content":"ok"}]}]}`,
      ),
      "gpt-6.1-sol",
    );

    expect(array(get(out, "tools")).map((t) => get(t, "name"))).toEqual(["Read"]);
    const items = inputItems(out);
    expect(items.map((item) => get(item, "type"))).toEqual([
      "message",
      "message",
      "additional_tools",
      "function_call",
      "function_call_output",
    ]);
    expect(additionNames(items[2])).toEqual(["SubagentHandback", "deferred_lookup"]);
    expect(get(items[2], "tools.0.parameters.$schema")).toBeUndefined();

    const tools = `{"name":"ToolSearch","input_schema":{"type":"object"}},${def("WebSearch")},${def("WebFetch")}`;
    const t1 = toCodex(parse(`{"tools":[${tools}],"messages":[{"role":"user","content":"go"}]}`));

    const t2 = toCodex(
      parse(
        `{"tools":[${tools}],"messages":[{"role":"user","content":"go"},${discovery(["WebSearch", "WebFetch", "WebSearch"])}]}`,
      ),
    );

    const t3 = toCodex(
      parse(
        `{"tools":[${tools}],"messages":[{"role":"user","content":"go"},${discovery(["WebSearch", "WebFetch", "WebSearch"])},${discovery(["WebFetch"], "ts2")}]}`,
      ),
    );

    expect(JSON.stringify(get(t2, "tools"))).toBe(JSON.stringify(get(t1, "tools")));
    expect(JSON.stringify(inputItems(t2).slice(0, 1))).toBe(JSON.stringify(inputItems(t1)));
    expect(JSON.stringify(inputItems(t3).slice(0, inputItems(t2).length))).toBe(
      JSON.stringify(inputItems(t2)),
    );
    expect(
      inputItems(t3)
        .filter((i) => get(i, "type") === "additional_tools")
        .map(additionNames),
    ).toEqual([["WebSearch", "WebFetch"]]);
  });

  it("keeps colliding long MCP short names stable across deferred discovery and restores them in responses", () => {
    const eager =
      "mcp__alpha_very_long_server_name_for_testing__deliver_final_subagent_handback_report";

    const deferred =
      "mcp__bravo_very_long_server_name_for_testing__deliver_final_subagent_handback_report";

    const search = `{"name":"ToolSearch","input_schema":{"type":"object"}}`;
    const eagerTool = `{"name":"${eager}","input_schema":{"type":"object"}}`;

    const before = toCodex(
      parse(`{"tools":[${search},${eagerTool}],"messages":[{"role":"user","content":"go"}]}`),
    );

    const original = parse(
      `{"tools":[${search},${def(deferred)},${eagerTool}],"messages":[{"role":"user","content":"go"},${discovery([deferred], "ts1")},{"role":"assistant","content":[{"type":"tool_use","id":"m1","name":"${deferred}","input":{}}]},{"role":"user","content":[{"type":"tool_result","tool_use_id":"m1","content":"done"}]}]}`,
    );

    const after = toCodex(original);
    expect(JSON.stringify(get(after, "tools"))).toBe(JSON.stringify(get(before, "tools")));

    const eagerShort = asString(get(after, "tools.1.name"));

    const deferredShort = asString(
      get(
        inputItems(after).find((i) => get(i, "type") === "additional_tools"),
        "tools.0.name",
      ),
    );

    expect(deferredShort.length).toBeLessThanOrEqual(64);
    expect(deferredShort.endsWith("_1")).toBe(true);
    expect(
      get(
        inputItems(after).find((i) => get(i, "call_id") === "m1"),
        "name",
      ),
    ).toBe(deferredShort);

    const ctx = {
      model: "gpt-6-astra",
      originalRequest: original,
      translatedRequest: after,
      state: makeTranslationState(),
    };

    expect(
      builtinTranslators
        .translateStream(
          "claude",
          "codex",
          ctx,
          `data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc1","call_id":"c1","name":${JSON.stringify(deferredShort)},"arguments":""}}`,
        )
        .join(""),
    ).toContain(`"name":"${deferred}"`);

    const nonStreamBody = parse(
      builtinTranslators.translateNonStream(
        "claude",
        "codex",
        { ...ctx, state: makeTranslationState() },
        `{"type":"response.completed","response":{"id":"r1","model":"gpt-6-astra","status":"completed","output":[{"type":"function_call","id":"fc1","call_id":"c1","name":${JSON.stringify(deferredShort)},"arguments":"{}"},{"type":"function_call","id":"fc2","call_id":"c2","name":${JSON.stringify(eagerShort)},"arguments":"{}"}],"usage":{"input_tokens":1,"output_tokens":1}}}`,
      ) ?? "",
    );

    expect([get(nonStreamBody, "content.0.name"), get(nonStreamBody, "content.1.name")]).toEqual([
      deferred,
      eager,
    ]);
  });
});
