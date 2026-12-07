// Local $ref inlining, expansion DoS budgets, sibling conjunctions, and allOf array resolution in Gemini / Antigravity
// schema cleaners (Go: internal/util/gemini_schema_test.go; upstream c558d320, 29150a22, b2fda98e).
import { describe, expect, it } from "vite-plus/test";
import { get, type Json, type JsonObject } from "@commissary/json";
import { inlineLocalRefs, inlineLocalRefsForClean } from "../src/translator/common/schema-refs.ts";
import {
  cleanJsonSchemaForAntigravity,
  cleanJsonSchemaForAntigravityTool,
  cleanJsonSchemaForGemini,
  cleanJsonSchemaForGeminiJsonSchema,
} from "../src/translator/gemini/util/json-schema.ts";

const GEMINI_CLEANERS: ReadonlyArray<readonly [string, (schema: Json) => Json]> = [
  ["gemini", cleanJsonSchemaForGemini],
  ["geminiJSONSchema", cleanJsonSchemaForGeminiJsonSchema],
];

const size = (value: Json): number => JSON.stringify(value).length;

const exists = (value: Json, path: string): boolean => get(value, path) !== undefined;

const ref = (name: string): JsonObject => ({ $ref: `#/$defs/${name}` });

const person: JsonObject = {
  type: "object",
  properties: { name: { type: "string" } },
  required: ["name"],
};

/** Each `Di` is an object with two properties referencing `Di-1` (`D0` a leaf): expanded in full that is 2^13 leaves. */
const diamond = (): Json => {
  const defs: JsonObject = {
    leaf0: { type: "string", description: "leaf leaf leaf leaf leaf leaf leaf leaf leaf leaf" },
  };

  for (let i = 0; i < 13; i++) {
    const target = i === 0 ? "leaf0" : `D${i - 1}`;
    defs[`D${i}`] = { type: "object", properties: { a: ref(target), b: ref(target) } };
  }

  return { type: "object", properties: { leaf: ref("D12") }, $defs: defs };
};

describe("local $ref inlining and expansion budgets", () => {
  it.each(GEMINI_CLEANERS)(
    "%s expands $defs and #/properties/… refs and removes $defs",
    (_name, clean) => {
      const got = clean({
        type: "object",
        properties: {
          person: ref("Person"),
          billing: { type: "object", properties: { zip: { type: "string" } } },
          shipping: { $ref: "#/properties/billing" },
        },
        required: ["person"],
        $defs: { Person: person },
      });

      expect(get(got, "properties.person.properties.name.type")).toBe("string");
      expect(get(got, "properties.shipping.properties.zip.type")).toBe("string");
      expect(exists(got, "$defs")).toBe(false);
      expect(JSON.stringify(got)).not.toContain("See: Person");
    },
  );

  it("bounds exponentially fanning shared definitions and thousands of references", () => {
    const gotDiamond = cleanJsonSchemaForGeminiJsonSchema(diamond());
    expect(size(gotDiamond)).toBeLessThan(512 * 1024);
    expect(exists(gotDiamond, "properties.leaf.properties.a.properties.a")).toBe(true);
    expect(exists(gotDiamond, "$defs")).toBe(false);

    const properties: JsonObject = {};

    for (let i = 0; i < 2000; i++) properties[`p${i}`] = ref("S");

    const gotFanout = cleanJsonSchemaForGeminiJsonSchema({
      type: "object",
      properties,
      $defs: { S: { type: "string", description: "x".repeat(512) } },
    });

    expect(size(gotFanout)).toBeLessThan(512 * 1024);
  });

  it("unused definitions do not exhaust the budget and degraded refs skip large descriptions", () => {
    const defs: JsonObject = {
      leaf0: { type: "string", description: "leaf leaf leaf leaf leaf leaf leaf leaf leaf leaf" },
      Person: person,
    };

    for (let i = 0; i < 13; i++) {
      const target = i === 0 ? "leaf0" : `D${i - 1}`;
      defs[`D${i}`] = { type: "object", properties: { a: ref(target), b: ref(target) } };
    }

    const gotUnused = cleanJsonSchemaForGeminiJsonSchema({
      type: "object",
      properties: { person: ref("Person") },
      required: ["person"],
      $defs: defs,
    });

    expect(get(gotUnused, "properties.person.properties.name.type")).toBe("string");
    expect(exists(gotUnused, "$defs")).toBe(false);

    const properties: JsonObject = {};

    for (let i = 0; i < 200; i++) properties[`p${i}`] = ref("Big");

    const gotBig = cleanJsonSchemaForGeminiJsonSchema({
      type: "object",
      properties,
      $defs: {
        Big: {
          type: "object",
          description: "x".repeat(32 * 1024),
          properties: { name: { type: "string" } },
        },
      },
    });

    expect(size(gotBig)).toBeLessThan(512 * 1024);
    expect(get(gotBig, "properties.p0.properties.name.type")).toBe("string");
    expect(exists(gotBig, "properties.p199")).toBe(true);
  });

  it("still resolves sibling refs when the target is too large and strips intermediate $defs", () => {
    const gotSibling = cleanJsonSchemaForGeminiJsonSchema({
      type: "object",
      properties: { a: { ...ref("Big"), properties: { x: ref("S") } } },
      $defs: {
        Big: { type: "object", description: "x".repeat(280 * 1024) },
        S: { type: "string" },
      },
    });

    expect(get(gotSibling, "properties.a.properties.x.type")).toBe("string");
    expect(JSON.stringify(gotSibling)).not.toContain('"$ref"');

    const heavy: JsonObject = {
      type: "object",
      properties: { name: { type: "string" } },
      $defs: { Unused: { type: "string", description: "x".repeat(280 * 1024) } },
    };

    const intermediate = inlineLocalRefsForClean({
      type: "object",
      properties: { p0: ref("Person"), p1: ref("Person") },
      $defs: { Person: heavy },
    });

    expect(size(intermediate)).toBeLessThan(64 * 1024);
    expect(exists(intermediate, "$defs")).toBe(false);
    expect(exists(intermediate, "properties.p0.$defs")).toBe(false);
    expect(get(intermediate, "properties.p1.properties.name.type")).toBe("string");
  });

  it("keeps colliding $ref siblings conjunctive via allOf instead of overwriting constraints", () => {
    const got = cleanJsonSchemaForGeminiJsonSchema({
      $defs: {
        A: { type: "string", minLength: 5 },
        Closed: {
          type: "object",
          properties: { a: { type: "string" } },
          additionalProperties: false,
        },
      },
      type: "object",
      properties: {
        text: { $ref: "#/$defs/A", minLength: 1 },
        obj: {
          $ref: "#/$defs/Closed",
          properties: { b: { type: "string" } },
          additionalProperties: false,
        },
      },
    });

    expect(get(got, "properties.text.allOf.0.minLength")).toBe(5);
    expect(get(got, "properties.text.minLength")).toBe(1);
    expect(get(got, "properties.obj.allOf.0.properties")).toEqual({ a: { type: "string" } });
    expect(get(got, "properties.obj.allOf.0.additionalProperties")).toBe(false);
    expect(get(got, "properties.obj.properties")).toEqual({ b: { type: "string" } });
    expect(get(got, "properties.obj.additionalProperties")).toBe(false);
  });

  it("leaves literal $ref in defaults and properties named $ref or const untouched", () => {
    const inlined = inlineLocalRefs({
      type: "object",
      properties: { a: { type: "object", default: { $ref: "#/$defs/Person" } } },
      $defs: { Person: { type: "object", properties: { name: { type: "string" } } } },
    });

    expect(get(inlined, "properties.a.default.$ref")).toBe("#/$defs/Person");
    expect(exists(inlined, "properties.a.default.properties")).toBe(false);

    const got = cleanJsonSchemaForGeminiJsonSchema({
      type: "object",
      properties: { $ref: { type: "string" }, const: { type: "string" } },
    });

    expect(get(got, "properties")).toEqual({ $ref: { type: "string" }, const: { type: "string" } });
    expect(exists(got, "enum")).toBe(false);
  });

  it("defers array placeholder items until $ref and allOf branches resolve", () => {
    const input: Json = {
      type: "object",
      properties: {
        ids: { type: ["array", "null"], allOf: [ref("Ids")] },
        empty: { type: "array", allOf: [{ description: "x" }] },
      },
      $defs: { Ids: { type: "array", items: { type: "integer" } } },
    };

    for (const [clean, preservesNullable] of [
      [cleanJsonSchemaForAntigravity, true],
      [(s: Json) => cleanJsonSchemaForAntigravityTool(s, false), true],
      [cleanJsonSchemaForGemini, false],
    ] as const) {
      const got = clean(input);
      expect(get(got, "properties.ids.type")).toBe("array");
      expect(get(got, "properties.ids.items.type")).toBe("integer");

      if (preservesNullable) expect(get(got, "properties.ids.nullable")).toBe(true);
      expect(get(got, "properties.empty.items.type")).toBe("string");
      expect(clean(got)).toEqual(got);
    }
  });
});
