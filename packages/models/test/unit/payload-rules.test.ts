// Payload rules parity (89 Go golden fixtures) plus TS-side invariants (Headers instances, non-aliasing,
// sourceModels candidates, and RE2 syntax rejections).
import { Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { exists, get, type Json } from "@commissary/json";
import {
  applyPayloadRules,
  type DisableImageGenerationMode,
  matchModelPattern,
  PayloadConfig,
  type PayloadRequest,
  type PayloadRulesConfig,
  payloadModelCandidates,
  resolvePayloadRulePaths,
} from "../../src/config/payload/index.ts";
import { compileGoRegex, replaceAllGo } from "../../src/config/payload/re2.ts";
import fixtures from "../fixtures/payload-rules.json";

const decodePayload = Schema.decodeUnknownSync(PayloadConfig);

const makeConfig = (
  payload: Json,
  disable: DisableImageGenerationMode = false,
): PayloadRulesConfig => ({
  requests: { payload: decodePayload(payload) },
  multimedia: { "disable-image-generation": disable },
});

const apply = (payload: Json, request: PayloadRequest, body: Json): Json =>
  applyPayloadRules(makeConfig(payload), request, body).payload;

// Golden cases generated from helps.ApplyPayloadConfigWithTrackedPathsForExecutor by
// `go run ./tools/fixturegen/payload` (default/override/raw/filter/replace/disable-image-generation).
describe("payload rules parity (golden fixtures)", () => {
  for (const c of fixtures) {
    it(c.name, () => {
      const v8 = c.config as {
        requests: { payload: Json };
        multimedia?: { "disable-image-generation": DisableImageGenerationMode };
      };

      const config = makeConfig(
        v8.requests.payload,
        v8.multimedia?.["disable-image-generation"] ?? false,
      );

      const request: PayloadRequest =
        c.original === undefined
          ? { ...c.request }
          : { ...c.request, original: structuredClone(c.original) };

      const result = applyPayloadRules(config, request, structuredClone(c.payload));
      expect(result.payload).toEqual(c.out);
      expect([...result.touched].toSorted()).toEqual(c.touched);
    });
  }
});

describe("payload rules TS invariants", () => {
  it("handles Headers instances, multi-valued records, no-op without config, and non-aliasing", () => {
    const rule = {
      override: [
        {
          models: [{ name: "gpt-*", protocol: "openai", headers: { "X-Tier": "a-*-b" } }],
          params: { "meta.ok": true },
        },
      ],
    };

    const hit = apply(
      rule,
      { model: "gpt-5", protocol: "openai", headers: new Headers({ "X-Tier": "a-1-b" }) },
      {},
    );

    const miss = apply(
      rule,
      { model: "gpt-5", protocol: "openai", headers: new Headers({ "X-Tier": "a-1" }) },
      {},
    );

    const multi = apply(
      rule,
      { model: "gpt-5", protocol: "openai", headers: { "x-tier": ["x", "a-2-b"] } },
      {},
    );

    expect(get(hit, "meta.ok")).toBe(true);
    expect(exists(miss, "meta.ok")).toBe(false);
    expect(get(multi, "meta.ok")).toBe(true);

    const body: Json = { a: 1 };
    expect(applyPayloadRules(undefined, { model: "m", protocol: "x" }, body).payload).toBe(body);

    const config = makeConfig({
      override: [
        { models: [{ name: "*" }], params: { shared: { list: [1] } } },
        { models: [{ name: "*" }], params: { "shared.list.-1": 2 } },
      ],
    });

    const original: Json = { a: 1 };
    const first = applyPayloadRules(config, { model: "m", protocol: "x", original }, {}).payload;
    expect(original).toEqual({ a: 1 });
    expect(applyPayloadRules(config, { model: "m", protocol: "x", original }, {}).payload).toEqual(
      first,
    );
  });

  it("matches model wildcards/sourceModels, expands query paths, and enforces RE2 bounds", () => {
    expect(matchModelPattern("gemini-*-pro", "gemini-2.5-pro")).toBe(true);
    expect(matchModelPattern("a?c", "abc")).toBe(false);
    expect(
      payloadModelCandidates("g-low", "alias(8192)", ["g-high", "G-LOW", "g-low", " "]),
    ).toEqual(["g-low", "alias", "alias(8192)", "g-high", "G-LOW"]);

    const rules = { override: [{ models: [{ name: "g-high" }], params: { hit: true } }] };
    expect(
      apply(
        rules,
        { model: "g-low", requestedModel: "alias", sourceModels: ["g-high"], protocol: "x" },
        {},
      ),
    ).toEqual({ hit: true });

    const items: Json = { items: [{ k: "a" }, { k: "b" }, { k: "a" }] };
    expect(resolvePayloadRulePaths(items, 'items.#(k=="a")#.x')).toEqual([
      "items.0.x",
      "items.2.x",
    ]);

    const re = compileGoRegex("(?U)a+");
    expect(re && replaceAllGo(re, "aaa", "#")).toBe("###");

    for (const bad of ["", "(", "a(?=b)", "(?<!a)b", "(a)\\1", "a{1001}", "[[:nope:]]"])
      expect(compileGoRegex(bad)).toBeUndefined();
  });
});
