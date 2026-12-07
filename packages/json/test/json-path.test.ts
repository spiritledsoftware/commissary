import { describe, expect, it } from "vite-plus/test";
import {
  asBool,
  asFloat,
  asInt,
  asString,
  del,
  escapePathKey,
  get,
  type Json,
  type JsonObject,
  JsonPathError,
  set,
  setRaw,
} from "../src/index.ts";
import fixtures from "./fixtures/json-path.json";

// Golden cases generated from the real tidwall/gjson + sjson by `go run ./tools/fixturegen/jsonpath`.

const parse = (text: string): Json => JSON.parse(text) as Json;

describe("gjson parity (golden fixtures)", () => {
  for (const [index, c] of fixtures.get.entries()) {
    it(`get #${index} ${JSON.stringify(c.path)}`, () => {
      const root = parse(c.json);
      const result = get(root, c.path);
      expect(result !== undefined, "exists").toBe(c.exists);

      if (c.exists) {
        expect(result).toEqual(parse(c.raw ?? ""));
        expect(asString(result)).toBe(c.string);
        expect(asInt(result)).toBe(c.int);
        expect(asFloat(result)).toBe(c.float);
        expect(asBool(result)).toBe(c.bool);
      }
    });
  }
});

describe("sjson parity (golden fixtures)", () => {
  for (const [index, c] of fixtures.set.entries()) {
    it(`${c.kind} #${index} ${JSON.stringify(c.json)} ${JSON.stringify(c.path)}`, () => {
      const root = c.json === "" ? undefined : parse(c.json);

      const run = (): Json | undefined => {
        if (c.kind === "delete") return del(root, c.path);

        if (c.kind === "raw") return setRaw(root, c.path, JSON.stringify(c.value));

        return set(root, c.path, c.value as Json);
      };

      if (c.error) {
        expect(run).toThrow(JsonPathError);

        return;
      }

      const out = run();
      expect(JSON.stringify(out)).toBe(JSON.stringify(parse(c.out ?? "")));
    });
  }
});

describe("path engine edge cases", () => {
  it("treats __proto__ as plain data and never reads inherited properties", () => {
    const root = set({}, "__proto__.x", 1) as Record<string, Json>;
    expect(Object.getPrototypeOf(root)).toBe(Object.prototype);
    expect(Object.keys(root)).toEqual(["__proto__"]);
    expect(get(root, "__proto__.x")).toBe(1);
    expect(({} as Record<string, unknown>).x).toBeUndefined();

    const plain = parse('{"a":{}}');

    for (const name of ["toString", "constructor", "hasOwnProperty", "__proto__"]) {
      expect(get(plain, name)).toBeUndefined();
      expect(get(plain, `a.${name}`)).toBeUndefined();
    }
  });

  it("rejects complex set paths, invalid raw JSON, and huge array indices", () => {
    expect(() => set({}, "a.#", 1)).toThrow(JsonPathError);
    expect(() => set({}, "", 1)).toThrow(JsonPathError);
    expect(() => setRaw({}, "a", "{not json")).toThrow(JsonPathError);
    expect(() => set([], "99999999999", 1)).toThrow(JsonPathError);
  });

  it("escapePathKey round-trips metacharacters and resolves unusual keys literally", () => {
    for (const key of ["a.b", "x*y", "q?", "#hash", "p|q", "at@", "back\\slash"]) {
      const escaped = escapePathKey(key);
      const root = set({}, `outer.${escaped}`, 7);
      expect(root).toEqual({ outer: { [key]: 7 } });
      expect(get(root, `outer.${escaped}`)).toBe(7);
    }

    const root = parse('{"":{"x":5},"ab":1,"ac":{"x":2}}');
    expect(get(root, ".x")).toBe(5);
    expect(get(root, "a*.x")).toBe(2);
  });

  it("does not enumerate sibling keys on a plain key segment", () => {
    const properties: JsonObject = {};

    for (let i = 0; i < 2000; i += 1) properties[`p${i}`] = { type: "string" };
    let enumerations = 0;

    const proxy = new Proxy(properties, {
      ownKeys: (target) => {
        enumerations += 1;

        return Reflect.ownKeys(target);
      },
    });

    expect(get({ properties: proxy }, "properties.p1999.type")).toBe("string");
    expect(get({ properties: proxy }, "properties.missing")).toBeUndefined();
    expect(enumerations).toBe(0);
  });
});
