/**
 * `@commissary/translation/testing`: the fixtures and helpers translation shares with its dependants' tests (the
 * Worker's executor and pipeline tests). Only test files may import it (lint rule, docs/DEVELOPMENT.md "Tests").
 */
export { structuralBody } from "./support/structural.ts";

export { catalogLookup } from "./support/thinking.ts";

export { itTranslatorFixture, type TranslatorFixtureCase } from "./support/translator-fixtures.ts";
