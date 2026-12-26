// Golden translator fixtures generated from the Go registry by `go run ./tools/fixturegen/translator`.
// Every file under test/fixtures/translator is picked up automatically; provider slices only add corpus files. The
// executor-rewrite cases are Models' (packages/models/test/unit/translator-executor-fixtures.test.ts).
import { describe, expect, it } from "vite-plus/test";
import { builtinTranslators, standardResponsesTranslators } from "../src/translator/builtin.ts";
import { Formats } from "../src/translator/formats.ts";
import { setModelInfoLookup } from "../src/translator/model-info.ts";
import { TranslatorRegistry } from "../src/translator/registry.ts";
import { summaryHooks } from "../src/translator/summary-hooks.ts";
import { catalogLookup } from "./support/thinking.ts";
import { itTranslatorFixture, type TranslatorFixtureCase } from "./support/translator-fixtures.ts";

// Translators that consult the model registry (e.g. Claude adaptive thinking) use the Go static catalog.
setModelInfoLookup(catalogLookup);

const files = import.meta.glob<{ default: ReadonlyArray<TranslatorFixtureCase> }>(
  "./fixtures/translator/*.json",
  {
    eager: true,
  },
);

describe("translator golden fixtures", () => {
  for (const [file, module] of Object.entries(files)) {
    describe(file.replace("./fixtures/translator/", ""), () => {
      for (const c of module.default) {
        itTranslatorFixture(c, (fixture, envelope) =>
          builtinTranslators.translateRequest(fixture.from, fixture.to, envelope, summaryHooks),
        );
      }
    });
  }

  it("populates builtin and standard-responses registries lazily with the TranslatorRegistry API", () => {
    expect(builtinTranslators).toBeInstanceOf(TranslatorRegistry);
    expect(standardResponsesTranslators).toBeInstanceOf(TranslatorRegistry);
    expect(builtinTranslators.hasRequestTransformer(Formats.OpenAI, Formats.Claude)).toBe(true);
    expect(standardResponsesTranslators.hasRequestTransformer(Formats.OpenAI, Formats.Codex)).toBe(
      true,
    );
    expect(standardResponsesTranslators.hasRequestTransformer(Formats.Claude, Formats.Codex)).toBe(
      true,
    );
    expect(
      standardResponsesTranslators.hasCompatRequestTransformer(Formats.Claude, Formats.Codex),
    ).toBe(true);
  });
});
