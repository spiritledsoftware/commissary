/**
 * Model records of the registry.
 *
 * Go source: internal/registry/model_registry.go (`ModelInfo`, `ThinkingSupport`, `ModelConfig`, `NativeCapabilities`,
 * `cloneModelInfo`). `ModelInfo` is the camelCase counterpart of the Go struct and structurally satisfies
 * `ThinkingModelInfo` (`@commissary/translation/thinking`), so it can be handed to the thinking pipeline as is.
 *
 * Go zero values mean "absent" for every optional field (`omitempty`, `> 0` checks), so consumers test truthiness
 * instead of `=== undefined`.
 */
import type { DisableType } from "@commissary/translation/thinking";

export interface ThinkingSupport {
  readonly min?: number;
  readonly max?: number;
  readonly zeroAllowed?: boolean;
  readonly dynamicAllowed?: boolean;
  /** Claude `thinking.type` that turns thinking off; absent means `disabled` (`between_tools` on claude-sonnet-5-5). */
  readonly disableType?: DisableType;
  readonly levels?: readonly string[];
}

export interface NativeCapabilities {
  /** Tri-state like the Go `*bool`: `undefined`/`null` = unknown. */
  readonly webSearch?: boolean | null;
}

export interface ModelInfo {
  readonly id: string;
  /** Upstream model id when `id` is an alias or carries a prefix (Go `MetadataModelID`, runtime only). */
  readonly metadataModelId?: string;
  /**
   * The provider-qualified model behind a published route (`copilot/gpt-6-sol`, `devin/swe-2`), kept by its aliases and
   * prefixed copies (Go `SourceModelID`, runtime only): exclusions and OAuth settings also match it.
   */
  readonly sourceModelId?: string;
  /** Thinking support was configured explicitly (runtime only). */
  readonly explicitThinking?: boolean;
  readonly explicitInputModalities?: boolean;
  readonly object: string;
  readonly created: number;
  readonly ownedBy: string;
  readonly type: string;
  readonly displayName?: string;
  readonly name?: string;
  readonly version?: string;
  readonly description?: string;
  readonly inputTokenLimit?: number;
  readonly outputTokenLimit?: number;
  readonly supportedGenerationMethods?: readonly string[];
  readonly contextLength?: number;
  /** Runtime only (`oauth.settings.max-context-length`, `models[].max-context-length`). */
  readonly maxContextLength?: number;
  readonly maxCompletionTokens?: number;
  readonly supportedParameters?: readonly string[];
  readonly supportedInputModalities?: readonly string[];
  readonly supportedOutputModalities?: readonly string[];
  readonly supportsWebSearch?: boolean;
  /** Understands Responses `configuration_update` input items (catalog `support_configuration_update`). */
  readonly supportConfigurationUpdate?: boolean;
  readonly nativeCapabilities?: NativeCapabilities;
  readonly thinking?: ThinkingSupport;
  readonly config?: { readonly overrideHeader?: Readonly<Record<string, string>> };
  /** Defined through config `models[]`: thinking is applied without validation (runtime only). */
  readonly userDefined?: boolean;
  readonly isCompat?: boolean;
}

/** Deep copy (registry records are shared between registrations, so derived records are always copies). */
export const cloneModelInfo = (model: ModelInfo): ModelInfo => structuredClone(model);
