// Bundled model catalog integrity guard (ADR 0020): verifies the checked-in `models-dev.json` + `additions.json`
// build cleanly and preserve every model id and pinned runtime field in `test/fixtures/go-catalog-served.json`.
import { describe, expect, it } from "vite-plus/test";
import goServed from "../fixtures/go-catalog-served.json";
import { rawModelsDevThinking, SECTIONS, SOURCES } from "../../src/registry/catalog-build.ts";
import type { Section } from "../../src/registry/catalog-build.ts";
import { embeddedCatalogs, embeddedModelsDev, sectionModels } from "../../src/registry/catalog.ts";
import type { ModelInfo } from "../../src/registry/model-info.ts";
import type { ModelsDevModel } from "../../src/registry/models-dev.ts";
import { MODELS_DEV_PROVIDERS } from "../../src/registry/models-dev.ts";

type Pinned = {
  readonly id: string;
  readonly thinking?: NonNullable<ModelInfo["thinking"]>;
  readonly supportsWebSearch?: boolean;
  readonly supportConfigurationUpdate?: boolean;
  readonly nativeCapabilities?: { readonly webSearch?: boolean };
  readonly overrideHeader?: Record<string, string>;
  readonly supportedGenerationMethods?: ReadonlyArray<string>;
};

const THINKING_FIELDS = ["min", "max", "zeroAllowed", "dynamicAllowed", "levels"] as const;

const NOT_IN_GO: ReadonlySet<Section> = new Set(["typesafe", "subq", "opencode-zen", "copilot"]);

const CORRECTED_SINCE_PIN: ReadonlySet<string> = new Set([
  "claude/claude-fable-5 thinking.min",
  "claude/claude-fable-5 thinking.max",
  "claude/claude-fable-5 thinking.zeroAllowed",
  "claude/claude-fable-5 thinking.dynamicAllowed",
  "claude/claude-fable-5-1 thinking.min",
  "claude/claude-fable-5-1 thinking.max",
  "claude/claude-fable-5-1 thinking.zeroAllowed",
  "claude/claude-fable-5-1 thinking.dynamicAllowed",
  "claude/claude-opus-5-5 thinking.zeroAllowed",
]);

const modelsDevEntry = (section: Section, id: string): ModelsDevModel | undefined => {
  const doc = embeddedModelsDev();

  if (section.startsWith("codex-")) return doc.openai.models[id];
  const spec = SOURCES[section as keyof typeof SOURCES];

  if (spec === undefined) return undefined;
  const mapId = "mapId" in spec ? spec.mapId : (value: string) => value;

  return Object.values(doc[spec.source].models).find((model) => mapId(model.id) === id);
};

describe("bundled model catalog integrity", () => {
  const served = goServed as Record<string, ReadonlyArray<Pinned>>;
  const catalogs = embeddedCatalogs();
  const goSections = SECTIONS.filter((section) => !NOT_IN_GO.has(section));

  it("includes every provider models.dev supplies and serves every pinned Go model id", () => {
    expect(Object.keys(embeddedModelsDev()).toSorted()).toEqual(
      [...MODELS_DEV_PROVIDERS].toSorted(),
    );

    for (const section of goSections) {
      const have = new Set(sectionModels(catalogs, section).map((model) => model.id));
      const missing = (served[section] ?? []).map((m) => m.id).filter((id) => !have.has(id));

      expect(served[section]?.length, section).toBeGreaterThan(0);
      expect(missing, section).toEqual([]);
    }
  });

  it("preserves every pinned runtime field unless models.dev defines its own value", () => {
    const differences: string[] = [];

    for (const section of goSections) {
      const have = new Map(sectionModels(catalogs, section).map((model) => [model.id, model]));

      for (const pinned of served[section] ?? []) {
        const model = have.get(pinned.id);

        if (model === undefined) continue;
        const entry = modelsDevEntry(section, pinned.id);
        const own = entry === undefined ? {} : rawModelsDevThinking(entry).thinking;

        for (const field of entry?.reasoning === false ? [] : THINKING_FIELDS) {
          if (own[field] !== undefined) continue;

          if (CORRECTED_SINCE_PIN.has(`${section}/${pinned.id} thinking.${field}`)) continue;
          const want = JSON.stringify(pinned.thinking?.[field]);
          const got = JSON.stringify(model.thinking?.[field]);

          if (want !== got)
            differences.push(`${section}/${pinned.id} thinking.${field}: Go ${want}, now ${got}`);
        }

        const flat = {
          supportsWebSearch: [pinned.supportsWebSearch, model.supportsWebSearch],
          supportConfigurationUpdate: [
            pinned.supportConfigurationUpdate,
            model.supportConfigurationUpdate,
          ],
          webSearch: [pinned.nativeCapabilities?.webSearch, model.nativeCapabilities?.webSearch],
          overrideHeader: [pinned.overrideHeader, model.config?.overrideHeader],
          supportedGenerationMethods: [
            pinned.supportedGenerationMethods,
            model.supportedGenerationMethods,
          ],
        };

        for (const [field, [want, got]] of Object.entries(flat))
          if (want !== undefined && JSON.stringify(want) !== JSON.stringify(got))
            differences.push(
              `${section}/${pinned.id} ${field}: Go ${JSON.stringify(want)}, now ${JSON.stringify(got)}`,
            );
      }
    }

    expect(differences).toEqual([]);
  });
});
