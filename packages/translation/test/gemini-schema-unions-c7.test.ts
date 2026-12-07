// Multi-branch anyOf/oneOf unions in Gemini / Antigravity schema cleaning (Go: internal/util/gemini_schema_test.go;
// upstream a0fd8448, 5efe9758).
import { describe, expect, it } from "vite-plus/test";
import { asString, get, type Json } from "@commissary/json";
import {
  cleanJsonSchemaForAntigravity,
  cleanJsonSchemaForAntigravityClaudeTool,
  cleanJsonSchemaForAntigravityResponse,
  cleanJsonSchemaForAntigravityTool,
  cleanJsonSchemaForGemini,
  cleanJsonSchemaForGeminiJsonSchema,
} from "../src/translator/gemini/util/json-schema.ts";

type Cleaner = (schema: Json) => Json;

const antigravityTool: Cleaner = (schema) => cleanJsonSchemaForAntigravityTool(schema, false);

const antigravityClaudeTool: Cleaner = (schema) =>
  cleanJsonSchemaForAntigravityClaudeTool(schema, false);

const PRESERVING: ReadonlyArray<readonly [string, Cleaner]> = [
  ["Antigravity", cleanJsonSchemaForAntigravity],
  ["AntigravityTool", antigravityTool],
  ["AntigravityResponse", cleanJsonSchemaForAntigravityResponse],
  ["Gemini", cleanJsonSchemaForGemini],
  ["GeminiJSONSchema", cleanJsonSchemaForGeminiJsonSchema],
];

const branches = (value: Json, path: string): number => {
  const union = get(value, path);

  return Array.isArray(union) ? union.length : 0;
};

const image: Json = {
  type: "object",
  properties: { image: { type: "string" } },
  required: ["image"],
};

const audio: Json = {
  type: "object",
  properties: { audio: { type: "string" } },
  required: ["audio"],
};

const itemSchema = (union: Json): Json => ({
  type: "object",
  properties: { item: union },
  required: ["item"],
});

describe("Gemini / Antigravity schema unions", () => {
  const multiUnion = itemSchema({ anyOf: [{ type: "string" }, image, audio] });

  it.each(PRESERVING)("%s preserves multi-branch anyOf idempotently", (_name, clean) => {
    const got = clean(multiUnion);
    expect(got).toEqual(multiUnion);
    expect(clean(got)).toEqual(got);
  });

  it("normalizes oneOf to anyOf on native carriers and preserves oneOf on GeminiJSONSchema", () => {
    const oneOfInput = itemSchema({ oneOf: [{ type: "string" }, image, audio] });

    const native = cleanJsonSchemaForGemini(oneOfInput);
    expect(get(native, "properties.item.oneOf")).toBeUndefined();
    expect(branches(native, "properties.item.anyOf")).toBe(3);

    expect(branches(cleanJsonSchemaForGeminiJsonSchema(oneOfInput), "properties.item.oneOf")).toBe(
      3,
    );
  });

  it("unwraps nullable multi-branch and nested nullable unions idempotently", () => {
    const nullable = itemSchema({ anyOf: [{ type: "string" }, image, audio, { type: "null" }] });

    const ag = cleanJsonSchemaForAntigravity(nullable);
    expect(branches(ag, "properties.item.anyOf")).toBe(3);
    expect(get(ag, "properties.item.nullable")).toBe(true);

    const jsonSchema = cleanJsonSchemaForGeminiJsonSchema(nullable);
    expect(branches(jsonSchema, "properties.item.anyOf")).toBe(3);
    expect(get(jsonSchema, "properties.item.nullable")).toBeUndefined();
    expect(asString(get(jsonSchema, "properties.item.description"))).toContain("(nullable)");

    const nested: Json = {
      type: "object",
      properties: {
        item: { anyOf: [{ type: "null" }, { anyOf: [{ type: "string" }, { type: "integer" }] }] },
      },
    };

    const once = cleanJsonSchemaForAntigravity(nested);
    expect(once).toEqual({
      type: "object",
      properties: {
        item: {
          anyOf: [{ type: "string" }, { type: "integer" }],
          nullable: true,
          description: "(nullable)",
        },
      },
    });
    expect(cleanJsonSchemaForAntigravity(once)).toEqual(once);
  });

  it("materializes required-only union branches from parent properties", () => {
    const parentProperties = { image: { type: "string" }, audio: { type: "string" } };

    expect(
      cleanJsonSchemaForAntigravity({
        type: "object",
        properties: parentProperties,
        anyOf: [{ required: ["image"] }, { required: ["audio"] }],
      }),
    ).toEqual({
      type: "object",
      properties: parentProperties,
      anyOf: [image, audio],
    });
  });

  it("flattens multi-branch and nullable unions stably on the Antigravity Claude tool cleaner", () => {
    const flattened = antigravityClaudeTool(multiUnion);
    const item = get(flattened, "properties.item");

    expect(get(item ?? null, "anyOf")).toBeUndefined();
    expect(get(item ?? null, "oneOf")).toBeUndefined();
    expect(get(item ?? null, "type")).toBe("object");
    expect(asString(get(item ?? null, "description"))).toContain("Accepts:");
    // Stable across the translator -> executor cleaning chain.
    expect(antigravityClaudeTool(cleanJsonSchemaForAntigravity(multiUnion))).toEqual(flattened);
    expect(antigravityClaudeTool(flattened)).toEqual(flattened);

    const nullableUnion: Json = {
      type: "object",
      properties: {
        value: { anyOf: [{ type: "string" }, { type: "integer" }, { type: "null" }] },
      },
    };

    const chained = antigravityClaudeTool(cleanJsonSchemaForAntigravity(nullableUnion));
    expect(get(chained, "properties.value.nullable")).toBe(true);
    expect(get(chained, "properties.value.type")).toBe("string");
    expect(get(chained, "properties.value.anyOf")).toBeUndefined();
    expect(antigravityClaudeTool(chained)).toEqual(chained);
  });

  it("collapses null-only unions to type null in every cleaner", () => {
    const input: Json = {
      type: "object",
      properties: { value: { anyOf: [false, { type: "null" }], description: "Null only" } },
    };

    for (const [name, clean] of [
      ...PRESERVING,
      ["AntigravityClaudeTool", antigravityClaudeTool],
    ] as const) {
      expect(get(clean(input), "properties.value.type"), name).toBe("null");
    }
  });
});
