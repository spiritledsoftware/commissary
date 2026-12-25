/**
 * Built-in translator registrations (Go: internal/translator/init.go imports every pair's `init.go`).
 * Provider slices add their pairs here.
 */
import { registerAntigravityTranslators } from "./antigravity/register.ts";
import { registerClaudeTranslators } from "./claude/register.ts";
import { type Format, Formats } from "./formats.ts";
import { registerGeminiTranslators } from "./gemini/register.ts";
import {
  convertOpenAIRequestToOpenAI,
  openAIToOpenAIResponse,
} from "./openai/openai/chat-completions.ts";
import { registerInteractionsTranslators } from "./interactions/register.ts";
import { registerOpenAICompatTranslators } from "./openai/register.ts";
import {
  type RequestEnvelope,
  type RequestEnvelopeTransform,
  type RequestTransform,
  type ResponseContext,
  type ResponseTransform,
  type SummaryHooks,
  type TranslateRequestOptions,
  TranslatorRegistry,
} from "./registry.ts";
import { registerCodexTranslators, registerStandardResponsesRequests } from "./codex/register.ts";
import { convertClaudeRequestToCodexWithCompat } from "./codex/claude/request.ts";
import { convertOpenAIRequestToClaudeWithCompat } from "./claude/openai/chat-completions/request.ts";
import { convertOpenAIResponsesRequestToClaudeWithCompat } from "./claude/openai/responses/request.ts";
import { convertClaudeRequestToGeminiWithCompat } from "./gemini/claude/request.ts";
import { convertClaudeRequestToInteractionsWithCompat } from "./interactions/claude/request.ts";
import { convertClaudeRequestToOpenAIWithCompat } from "./openai/claude/request.ts";

/**
 * The `is-compat` request variants Go selects in `helps.translateRequestWithAPIKeyModelCompatibilityForExecutor`
 * (assistant thinking blocks survive for compatibility endpoints). Pairs without an entry use the normal transform.
 */
const registerCompatRequests = (registry: TranslatorRegistry): TranslatorRegistry =>
  registry
    .registerCompatRequest(Formats.Claude, Formats.Codex, convertClaudeRequestToCodexWithCompat)
    .registerCompatRequest(Formats.Claude, Formats.Gemini, convertClaudeRequestToGeminiWithCompat)
    .registerCompatRequest(
      Formats.Claude,
      Formats.Interactions,
      convertClaudeRequestToInteractionsWithCompat,
    )
    .registerCompatRequest(Formats.Claude, Formats.OpenAI, convertClaudeRequestToOpenAIWithCompat)
    .registerCompatRequest(Formats.OpenAI, Formats.Claude, convertOpenAIRequestToClaudeWithCompat)
    .registerCompatRequest(
      Formats.OpenAIResponse,
      Formats.Claude,
      convertOpenAIResponsesRequestToClaudeWithCompat,
    );

/** Registers every built-in pair on `registry`. */
export const registerBuiltinTranslators = (registry: TranslatorRegistry): TranslatorRegistry => {
  registry.register(
    Formats.OpenAI,
    Formats.OpenAI,
    convertOpenAIRequestToOpenAI,
    openAIToOpenAIResponse,
  );
  registerCodexTranslators(registry);
  registerClaudeTranslators(registry);
  registerGeminiTranslators(registry);
  registerInteractionsTranslators(registry);
  registerOpenAICompatTranslators(registry);
  registerAntigravityTranslators(registry);
  registerCompatRequests(registry);

  return registry;
};

/**
 * A `TranslatorRegistry` populated on its first method call instead of at module evaluation, so Worker startup pays
 * zero registration cost even when bundled into a single chunk (#426).
 */
class LazyTranslatorRegistry extends TranslatorRegistry {
  #initialized = false;
  readonly #populate: (registry: TranslatorRegistry) => void;

  constructor(populate: (registry: TranslatorRegistry) => void) {
    super();
    this.#populate = populate;
  }

  #ensureInitialized(): void {
    if (this.#initialized) return;
    this.#initialized = true;
    this.#populate(this);
  }

  override register(
    client: Format,
    provider: Format,
    request: RequestTransform | undefined,
    response: ResponseTransform,
  ): this {
    this.#ensureInitialized();

    return super.register(client, provider, request, response);
  }

  override registerCompatRequest(
    client: Format,
    provider: Format,
    request: RequestTransform,
  ): this {
    this.#ensureInitialized();

    return super.registerCompatRequest(client, provider, request);
  }

  override registerRequestEnvelope(
    client: Format,
    provider: Format,
    request: RequestEnvelopeTransform,
  ): this {
    this.#ensureInitialized();

    return super.registerRequestEnvelope(client, provider, request);
  }

  override unregister(client: Format, provider: Format): this {
    this.#ensureInitialized();

    return super.unregister(client, provider);
  }

  override hasCompatRequestTransformer(client: Format, provider: Format): boolean {
    this.#ensureInitialized();

    return super.hasCompatRequestTransformer(client, provider);
  }

  override hasRequestTransformer(client: Format, provider: Format): boolean {
    this.#ensureInitialized();

    return super.hasRequestTransformer(client, provider);
  }

  override hasResponseTransformer(client: Format, provider: Format): boolean {
    this.#ensureInitialized();

    return super.hasResponseTransformer(client, provider);
  }

  override hasStreamResponseTransformer(client: Format, provider: Format): boolean {
    this.#ensureInitialized();

    return super.hasStreamResponseTransformer(client, provider);
  }

  override hasNonStreamResponseTransformer(client: Format, provider: Format): boolean {
    this.#ensureInitialized();

    return super.hasNonStreamResponseTransformer(client, provider);
  }

  override translateRequest(
    client: Format,
    provider: Format,
    envelope: RequestEnvelope,
    hooks?: SummaryHooks,
    options?: TranslateRequestOptions,
  ): RequestEnvelope {
    this.#ensureInitialized();

    return super.translateRequest(client, provider, envelope, hooks, options);
  }

  override translateStream(
    client: Format,
    provider: Format,
    context: ResponseContext,
    line: string,
  ): ReadonlyArray<string> {
    this.#ensureInitialized();

    return super.translateStream(client, provider, context, line);
  }

  override translateNonStream(
    client: Format,
    provider: Format,
    context: ResponseContext,
    body: string,
  ): string | undefined {
    this.#ensureInitialized();

    return super.translateNonStream(client, provider, context, body);
  }

  override translateTokenCount(
    client: Format,
    provider: Format,
    count: number,
    rawJson: string,
  ): string {
    this.#ensureInitialized();

    return super.translateTokenCount(client, provider, count, rawJson);
  }
}

/** Process-wide registry populated lazily with the built-in translators on first use. */
export const builtinTranslators: TranslatorRegistry = new LazyTranslatorRegistry(
  registerBuiltinTranslators,
);

/**
 * The built-in translators with OpenAI and Claude clients converted to standard Responses rather than the Codex wire
 * (no default `reasoning.effort`, `include` or `store`; `temperature` and `top_p` pass through). Only the GitHub
 * Copilot executor's Responses route uses it (Go: helps/copilot_translation.go, `CopilotTranslationRegistry`).
 */
export const standardResponsesTranslators: TranslatorRegistry = new LazyTranslatorRegistry(
  (registry) => {
    registerBuiltinTranslators(registry);
    registerStandardResponsesRequests(registry);
  },
);
