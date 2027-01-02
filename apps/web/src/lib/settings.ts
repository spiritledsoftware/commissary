// The Settings page's model: which setting lives in which section, the form's inputs for a value and back, the
// client-side checks that mirror the server's (`packages/models/src/management/settings.ts`), the patch a section's draft
// becomes, and the rebase of a draft onto a newer view. Pure: no DOM, tested in test/settings.test.ts.
//
// A section's draft is a delta: the inputs the operator touched, by dotted config path. Everything else shows the
// view. A save sends only the leaves that differ from the view, `null` for a value equal to the default (the entry is
// removed and the default applies), with the revision of each of those settings (every setting is a config entry of
// its own, ADR 0025). When one of them changed meanwhile (409), the same delta is re-applied to a fresh read once,
// unless a field it changes moved on the server; then the page lists those fields.
import { Effect, Predicate, Schema } from "effect";
import { ManagementError } from "@commissary/contract/errors";
import { SensitivePatternRule, SensitiveWordsReplace } from "@commissary/contract/provider-keys";
import {
  type DisableImageGeneration,
  isTosPauseOff,
  type SaveSettings,
  type SettingsPatch as SettingsPatchType,
  SettingsPatch,
  type SettingsValues,
  type SettingsView,
} from "@commissary/contract/settings";

// ---------------------------------------------------------------------------------------------------------------
// Fields

/** A `sensitive-patterns-replace` rule: an RE2 pattern and its replacement (missing = empty). */
export type PatternRule = SensitivePatternRule;

/**
 * A settings leaf as the contract carries it: text, a number, a flag, an unset tri-state, a list of text, a mapping
 * of text to text (`sensitive-words-replace`), or a list of pattern rules (`sensitive-patterns-replace`).
 */
export type SettingValue =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<string>
  | Readonly<Record<string, string>>
  | ReadonlyArray<PatternRule>;

export type SectionId =
  | "routing"
  | "retries"
  | "requests"
  | "images"
  | "providers"
  | "catalogs"
  | "refresh";

/**
 * How a value is edited: `bool` a checkbox; `tristate` a checkbox over an unset Go pointer; `int` whole numbers ≥ 0;
 * `duration` a Go duration > 0; `bootstrap` a duration, whole seconds or 0 for unlimited; `pause` a Go duration > 0,
 * or empty or an off keyword for none; `text` trimmed text; `model` a `gpt-` model or empty; `timezone` an IANA zone,
 * `Local` or empty; `words` one entry per line; `replacements` and `patterns` one `target => replacement` rule per line
 * (split at the first `=>`); `choice` (one of the copy's options) and `images` radio lists; `catalog` and `cooldown` a
 * radio list with a text field.
 */
export type FieldKind =
  | "bool"
  | "tristate"
  | "int"
  | "duration"
  | "bootstrap"
  | "pause"
  | "text"
  | "model"
  | "timezone"
  | "words"
  | "replacements"
  | "patterns"
  | "choice"
  | "images"
  | "catalog"
  | "cooldown";

export interface FieldSpec {
  /** Dotted config path: the field's identity in drafts, patches and the server's `path`. */
  readonly path: string;
  readonly section: SectionId;
  readonly kind: FieldKind;
  /** What the field is called where the page lists it (conflicts, problems). */
  readonly label: string;
  /** `tristate`: what an unset value means. */
  readonly unset?: boolean;
}

const field = (
  section: SectionId,
  path: string,
  kind: FieldKind,
  label: string,
  unset?: boolean,
): FieldSpec => ({ path, section, kind, label, ...(unset === undefined ? {} : { unset }) });

export const FIELDS: ReadonlyArray<FieldSpec> = [
  field("routing", "routing.strategy", "choice", "Strategy"),
  field("routing", "routing.session-affinity", "bool", "Session affinity"),
  field("routing", "routing.session-affinity-ttl", "duration", "Session binding"),
  field("routing", "routing.session-affinity-subagents", "bool", "Subagents"),
  field("routing", "routing.force-model-prefix", "bool", "Model prefixes"),

  field("retries", "routing.retry.request-retry", "int", "Retry rounds"),
  field("retries", "routing.retry.max-retry-credentials", "int", "Credentials per round"),
  field("retries", "routing.retry.max-retry-interval", "int", "Longest wait for a cooldown"),
  field("retries", "routing.cooldown.disable-cooling", "bool", "Cooldowns"),
  field(
    "retries",
    "routing.cooldown.transient-error-cooldown-seconds",
    "cooldown",
    "After a provider error",
  ),
  field("retries", "upstream.claude.model-level-cooling", "bool", "Per-model cooldown, Claude"),
  field("retries", "upstream.codex.model-level-cooling", "bool", "Per-model cooldown, Codex"),

  field("requests", "requests.passthrough-headers", "bool", "Response headers"),
  field("requests", "requests.nonstream-keepalive-interval", "int", "Keep-alive, whole responses"),
  field("requests", "requests.streaming.keepalive-seconds", "int", "Keep-alive, streams"),
  field("requests", "requests.streaming.bootstrap-retries", "int", "Retries before the first byte"),

  field("images", "multimedia.disable-image-generation", "images", "Image generation"),
  field("images", "multimedia.gpt-image-2-base-model", "model", "Image tool model"),
  field("images", "multimedia.video-result-auth-cache-ttl", "duration", "Video ownership"),

  field("providers", "upstream.claude.disable-claude-cloak-mode", "bool", "Claude cloaking"),
  field("providers", "upstream.claude.cloak-level", "choice", "Claude cloak level"),
  field("providers", "upstream.claude.tool-search", "bool", "Claude tool search"),
  field("providers", "upstream.claude.server-side-fallback", "bool", "Claude server-side fallback"),
  field(
    "providers",
    "oauth.providers.claude.oauth-include-create-api-key",
    "bool",
    "Claude login scope",
  ),
  field("providers", "upstream.claude.disable-cloaking-model-list", "bool", "Claude model list"),
  field("providers", "upstream.claude.header-defaults.user-agent", "text", "Claude User-Agent"),
  field(
    "providers",
    "upstream.claude.header-defaults.package-version",
    "text",
    "Claude package version",
  ),
  field(
    "providers",
    "upstream.claude.header-defaults.runtime-version",
    "text",
    "Claude runtime version",
  ),
  field("providers", "upstream.claude.header-defaults.os", "text", "Claude OS"),
  field("providers", "upstream.claude.header-defaults.arch", "text", "Claude architecture"),
  field("providers", "upstream.claude.header-defaults.timeout", "text", "Claude timeout"),
  field("providers", "upstream.claude.header-defaults.timezone", "timezone", "Claude time zone"),
  field(
    "providers",
    "upstream.claude.header-defaults.stabilize-device-profile",
    "tristate",
    "Claude device profile",
    false,
  ),
  field(
    "providers",
    "upstream.claude.header-defaults.native-entrypoints",
    "words",
    "Claude native entrypoints",
  ),
  field("providers", "upstream.codex.disable-codex-cloaking", "bool", "Codex cloaking"),
  field("providers", "upstream.codex.stream-bootstrap-buffering", "bool", "Codex stream start"),
  field("providers", "upstream.codex.stream-bootstrap-timeout", "bootstrap", "Codex hold limit"),
  field(
    "providers",
    "upstream.codex.orphan-delegation-compatibility",
    "bool",
    "Codex orphan delegation",
  ),
  field("providers", "upstream.codex.response-steering", "bool", "Codex response steering"),
  field(
    "providers",
    "oauth.providers.codex.header-defaults.user-agent",
    "text",
    "Codex account User-Agent",
  ),
  field(
    "providers",
    "oauth.providers.codex.header-defaults.beta-features",
    "text",
    "Codex account beta features",
  ),
  field("providers", "client.codex.enable-apply-patch", "bool", "Codex apply_patch"),
  field(
    "providers",
    "client.codex.web-search-result-cache.enabled",
    "bool",
    "Web search result cache",
  ),
  field("providers", "client.codex.optimize-multi-agent-v2", "bool", "Codex multi-agent v2"),
  field("providers", "upstream.xai.inject-x-search", "bool", "xAI search"),
  field("providers", "upstream.opencode.disable-cloaking", "bool", "OpenCode Zen cloaking"),
  field(
    "providers",
    "oauth.providers.antigravity.sensitive-words",
    "words",
    "Antigravity sensitive words",
  ),
  field(
    "providers",
    "oauth.providers.antigravity.sensitive-words-replace",
    "replacements",
    "Antigravity word replacements",
  ),
  field(
    "providers",
    "oauth.providers.antigravity.sensitive-patterns-replace",
    "patterns",
    "Antigravity pattern replacements",
  ),
  field(
    "providers",
    "oauth.providers.antigravity.antigravity-credits",
    "bool",
    "Antigravity credits",
  ),
  field(
    "providers",
    "oauth.providers.antigravity.signature-cache-enabled",
    "tristate",
    "Antigravity signature cache",
    true,
  ),
  field(
    "providers",
    "oauth.providers.antigravity.signature-bypass-strict",
    "tristate",
    "Antigravity strict signatures",
    false,
  ),
  field(
    "providers",
    "oauth.providers.antigravity.tos-pause-window",
    "pause",
    "Antigravity pause after a TOS violation",
  ),
  field("providers", "oauth.providers.devin.sensitive-words", "words", "Devin sensitive words"),
  field(
    "providers",
    "oauth.providers.devin.sensitive-words-replace",
    "replacements",
    "Devin word replacements",
  ),
  field(
    "providers",
    "oauth.providers.devin.sensitive-patterns-replace",
    "patterns",
    "Devin pattern replacements",
  ),

  field("catalogs", "models.catalog", "catalog", "Model catalog"),

  field("refresh", "oauth.auth-auto-refresh-workers", "int", "Refresh concurrency"),
];

const BY_PATH: ReadonlyMap<string, FieldSpec> = new Map(FIELDS.map((spec) => [spec.path, spec]));

export const fieldSpec = (path: string): FieldSpec | undefined => BY_PATH.get(path);

export const sectionFields = (section: SectionId): ReadonlyArray<FieldSpec> =>
  FIELDS.filter((spec) => spec.section === section);

/** The form control's id for a field (also where a server problem about it is shown). */
export const fieldId = (path: string): string => `setting-${path.replaceAll(".", "-")}`;

/** The field a server `path` is about: the field itself, or the one whose value contains it (a list entry). */
export const fieldOfPath = (path: string | undefined): FieldSpec | undefined => {
  if (path === undefined) return undefined;

  return FIELDS.filter(
    (spec) =>
      path === spec.path || path.startsWith(`${spec.path}.`) || path.startsWith(`${spec.path}[`),
  ).toSorted((a, b) => b.path.length - a.path.length)[0];
};

const isPatternRule = Schema.is(SensitivePatternRule);

const isStringMap = Schema.is(SensitiveWordsReplace);

/** The value at a dotted path of the settings values (`undefined` when there is none). */
export const valueAt = (values: SettingsValues, path: string): SettingValue | undefined => {
  let node: unknown = values;

  for (const key of path.split(".")) {
    if (Array.isArray(node) || !Predicate.hasProperty(node, key)) return undefined;
    node = node[key];
  }

  // The structured leaves decode by the kind of their field.
  switch (fieldSpec(path)?.kind) {
    case "patterns":
      return Array.isArray(node) ? node.filter(isPatternRule) : undefined;
    case "replacements":
      return isStringMap(node) ? node : undefined;
    default:
      break;
  }

  if (Array.isArray(node))
    return node.filter((entry): entry is string => typeof entry === "string");

  return typeof node === "string" ||
    typeof node === "number" ||
    typeof node === "boolean" ||
    node === null
    ? node
    : undefined;
};

// ---------------------------------------------------------------------------------------------------------------
// Inputs

/** A radio choice with the text beside it (the catalog's URL, the cooldown's seconds). */
export interface Choice {
  readonly choice: string;
  readonly text: string;
}

/** What a form control holds: text, a checkbox, or a choice with text. */
export type Input = string | boolean | Choice;

const isChoice = (input: Input): input is Choice => typeof input === "object";

const asText = (input: Input): string => (typeof input === "string" ? input : "");

const strings = (value: SettingValue | undefined): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];

const stringMap = (value: SettingValue | undefined): Readonly<Record<string, string>> =>
  isStringMap(value) ? value : {};

const patternRules = (value: SettingValue | undefined): ReadonlyArray<PatternRule> =>
  Array.isArray(value) ? value.filter(isPatternRule) : [];

/** Between a rule's target and its replacement. */
const ARROW = "=>";

/** A rule as a line: `target => replacement`, or `target =>` when the replacement deletes the match. */
const ruleLine = (target: string, replacement: string): string =>
  replacement === "" ? `${target} ${ARROW}` : `${target} ${ARROW} ${replacement}`;

/**
 * A rule line split at its first `=>`, both sides trimmed: so a target or pattern cannot hold `=>`, and a replacement
 * keeps no surrounding space. A line without `=>` deletes what it names.
 */
const splitRule = (line: string): readonly [target: string, replacement: string] => {
  const arrow = line.indexOf(ARROW);

  if (arrow < 0) return [line.trim(), ""];

  return [line.slice(0, arrow).trim(), line.slice(arrow + ARROW.length).trim()];
};

const ruleLines = (text: string): ReadonlyArray<readonly [string, string]> =>
  text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map(splitRule);

/** The form's input for a stored value. */
export const inputOf = (spec: FieldSpec, value: SettingValue | undefined): Input => {
  switch (spec.kind) {
    case "bool":
      return value === true;
    case "tristate":
      return typeof value === "boolean" ? value : (spec.unset ?? false);
    case "int":
      return typeof value === "number" ? String(value) : "0";
    case "words":
      return strings(value).join("\n");
    case "replacements":
      return Object.entries(stringMap(value))
        .map(([target, replacement]) => ruleLine(target, replacement))
        .join("\n");
    case "patterns":
      return patternRules(value)
        .map((rule) => ruleLine(rule.pattern, rule.replacement ?? ""))
        .join("\n");
    case "images":
      return typeof value === "string" ? value : String(value === true);
    case "catalog": {
      const text = typeof value === "string" ? value : "";

      if (text === "") return { choice: "official", text: "" };

      return text === "embed" || text === "disabled"
        ? { choice: text, text: "" }
        : { choice: "custom", text };
    }

    case "cooldown": {
      const seconds = typeof value === "number" ? value : 0;

      if (seconds === 0) return { choice: "default", text: "" };

      return seconds < 0
        ? { choice: "off", text: "" }
        : { choice: "custom", text: String(seconds) };
    }

    default:
      return typeof value === "string" ? value : "";
  }
};

// ---------------------------------------------------------------------------------------------------------------
// Checks (mirroring packages/models/src/management/settings.ts)

const UNITS = new Map<string, number>([
  ["ns", 1e-6],
  ["us", 1e-3],
  ["µs", 1e-3],
  ["μs", 1e-3],
  ["ms", 1],
  ["s", 1000],
  ["m", 60_000],
  ["h", 3_600_000],
]);

/** Go `time.ParseDuration` in milliseconds (`1h30m`, `1.5s`, `0`); `undefined` when invalid (packages/models/src/config/accessors.ts). */
export const parseGoDuration = (input: string): number | undefined => {
  const text = input.trim();

  if (text === "0" || text === "+0" || text === "-0") return 0;

  if (!/^([+-]?)((?:\d+\.?\d*|\.\d+)[a-zµμ]+)+$/.test(text)) return undefined;
  const sign = text.startsWith("-") ? -1 : 1;
  let total = 0;

  for (const part of text.replace(/^[+-]/, "").matchAll(/(\d+\.?\d*|\.\d+)([a-zµμ]+)/g)) {
    const [, amount = "", unitName = ""] = part;
    const unit = UNITS.get(unitName);

    if (unit === undefined) return undefined;
    total += Number.parseFloat(amount) * unit;
  }

  return sign * total;
};

const BOOTSTRAP_UNLIMITED = new Set(["", "0", "none", "unlimited", "disabled", "off", "never"]);

const isTimezone = (zone: string): boolean => {
  if (zone === "" || zone === "Local") return true;

  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone !== "";
  } catch {
    return false;
  }
};

const isHttpUrl = (text: string): boolean => {
  try {
    const url = new URL(text);

    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname !== "";
  } catch {
    return false;
  }
};

const lines = (text: string): ReadonlyArray<string> =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

export type Parsed =
  | { readonly ok: true; readonly value: SettingValue }
  | { readonly ok: false; readonly error: string };

const ok = (value: SettingValue): Parsed => ({ ok: true, value });

const fail = (error: string): Parsed => ({ ok: false, error });

/** A value as an error names it: “EST”. */
const quoted = (text: string): string => `“${text}”`;

const IMAGE_MODES = new Map<string, DisableImageGeneration>([
  ["false", false],
  ["true", true],
  ["chat", "chat"],
  ["passthrough", "passthrough"],
]);

/**
 * The value an input stands for, normalised as the server stores it (trimmed), or what is
 * wrong with it. The server refuses a value it would rewrite, so the page sends the stored form.
 */
export const parseInput = (spec: FieldSpec, input: Input): Parsed => {
  switch (spec.kind) {
    case "bool":
    case "tristate":
      return typeof input === "boolean" ? ok(input) : fail("Choose on or off.");
    case "int": {
      const text = asText(input).trim();

      if (text === "") return fail("Enter a number.");

      if (!/^\d+$/.test(text)) return fail(`${quoted(text)} is not a whole number of 0 or more.`);

      return ok(Number(text));
    }

    case "duration": {
      const text = asText(input).trim();
      const ms = parseGoDuration(text);

      if (text === "") return fail("Enter a duration.");

      if (ms === undefined) return fail(`${quoted(text)} is not a duration.`);

      return ms > 0 ? ok(text) : fail(`${quoted(text)} is zero; it must be longer than that.`);
    }

    case "pause": {
      const text = asText(input).trim();

      if (isTosPauseOff(text)) return ok(text);
      const ms = parseGoDuration(text);

      return ms !== undefined && ms > 0
        ? ok(text)
        : fail(`${quoted(text)} is not a duration greater than zero or off.`);
    }

    case "bootstrap": {
      const text = asText(input).trim();

      const valid =
        BOOTSTRAP_UNLIMITED.has(text.toLowerCase()) ||
        (parseGoDuration(text) ?? -1) >= 0 ||
        /^\d+$/.test(text);

      if (!valid) return fail(`${quoted(text)} is not a duration or whole seconds.`);

      return ok(text === "" ? "0" : text);
    }

    case "model": {
      const text = asText(input).trim();

      return text === "" || text.toLowerCase().startsWith("gpt-")
        ? ok(text)
        : fail(`${quoted(text)} does not start with gpt-.`);
    }

    case "timezone": {
      const text = asText(input).trim();

      return isTimezone(text) ? ok(text) : fail(`${quoted(text)} is not an IANA time zone.`);
    }

    case "words":
      return ok(lines(asText(input)));
    case "replacements": {
      const out: Record<string, string> = {};

      for (const [target, replacement] of ruleLines(asText(input))) {
        if (target === "") return fail("A rule has no word before =>.");

        if (Object.hasOwn(out, target)) return fail(`${quoted(target)} is listed twice.`);
        out[target] = replacement;
      }

      return ok(out);
    }

    case "patterns": {
      const rules = ruleLines(asText(input));

      if (rules.some(([pattern]) => pattern === ""))
        return fail("A rule has no pattern before =>.");

      return ok(rules.map(([pattern, replacement]) => ({ pattern, replacement })));
    }

    case "choice":
      return ok(asText(input));
    case "images": {
      const mode = IMAGE_MODES.get(asText(input));

      return mode === undefined ? fail("Choose how image generation works.") : ok(mode);
    }

    case "catalog": {
      if (!isChoice(input)) return fail("Choose a source.");

      if (input.choice === "official") return ok("");

      if (input.choice === "embed" || input.choice === "disabled") return ok(input.choice);
      const url = input.text.trim();

      if (url === "") return fail("Enter the catalog's address.");

      return isHttpUrl(url) ? ok(url) : fail(`${quoted(url)} is not an http(s) address.`);
    }

    case "cooldown": {
      if (!isChoice(input)) return fail("Choose a cooldown.");

      if (input.choice === "default") return ok(0);

      if (input.choice === "off") return ok(-1);
      const text = input.text.trim();

      return /^\d+$/.test(text) && Number(text) > 0
        ? ok(Number(text))
        : fail(
            text === "" ? "Enter the seconds." : `${quoted(text)} is not a whole number above 0.`,
          );
    }

    default:
      return ok(asText(input).trim());
  }
};

/** A value as two equal values spell it: a mapping by sorted key. */
const canonical = (value: SettingValue | undefined): string | undefined =>
  JSON.stringify(
    isStringMap(value) ? Object.entries(value).toSorted(([x], [y]) => x.localeCompare(y)) : value,
  );

const jsonSame = (a: SettingValue | undefined, b: SettingValue | undefined): boolean =>
  canonical(a) === canonical(b);

/** Whether two values of a field have the same effect (an unset tri-state is its documented default). */
export const sameValue = (
  spec: FieldSpec,
  a: SettingValue | undefined,
  b: SettingValue | undefined,
): boolean => {
  if (spec.kind === "tristate")
    return (typeof a === "boolean" ? a : spec.unset) === (typeof b === "boolean" ? b : spec.unset);

  // Every negative transient cooldown turns it off.
  if (spec.kind === "cooldown" && typeof a === "number" && typeof b === "number" && a < 0 && b < 0)
    return true;

  // A rule without a replacement deletes, like an empty one.
  if (spec.kind === "patterns") {
    const rules = (value: SettingValue | undefined) =>
      patternRules(value).map((rule) => ({
        pattern: rule.pattern,
        replacement: rule.replacement ?? "",
      }));

    return jsonSame(rules(a), rules(b));
  }

  return jsonSame(a, b);
};

// ---------------------------------------------------------------------------------------------------------------
// Drafts

/** A section's draft: the inputs the operator touched, by field path. */
export type Edits = Readonly<Record<string, Input>>;

/** The input a field shows: the draft's, else the view's value. */
export const shownInput = (spec: FieldSpec, edits: Edits, values: SettingsValues): Input =>
  edits[spec.path] ?? inputOf(spec, valueAt(values, spec.path));

const isChange = (spec: FieldSpec, input: Input, values: SettingsValues): boolean => {
  const parsed = parseInput(spec, input);

  return !parsed.ok || !sameValue(spec, parsed.value, valueAt(values, spec.path));
};

/** A field whose draft input differs from the view, with its parsed value (an invalid input counts as a change). */
interface DraftChange {
  readonly spec: FieldSpec;
  readonly parsed: Parsed;
}

const draftChanges = (edits: Edits, values: SettingsValues): ReadonlyArray<DraftChange> =>
  FIELDS.flatMap((spec) => {
    const input = edits[spec.path];

    if (input === undefined) return [];
    const parsed = parseInput(spec, input);

    return parsed.ok && sameValue(spec, parsed.value, valueAt(values, spec.path))
      ? []
      : [{ spec, parsed }];
  });

/** The fields whose input differs from the view (an invalid input counts as a change). */
export const changedFields = (edits: Edits, values: SettingsValues): ReadonlyArray<FieldSpec> =>
  draftChanges(edits, values).map(({ spec }) => spec);

/** What is wrong with the draft's changed inputs, by field path. */
export const draftErrors = (
  edits: Edits,
  values: SettingsValues,
): Readonly<Record<string, string>> =>
  Object.fromEntries(
    draftChanges(edits, values).flatMap(({ spec, parsed }) =>
      parsed.ok ? [] : [[spec.path, parsed.error] as const],
    ),
  );

/** Whether a field's shown value is its default (an invalid input is not). */
export const isDefault = (
  spec: FieldSpec,
  edits: Edits,
  values: SettingsValues,
  defaults: SettingsValues,
): boolean => {
  const parsed = parseInput(spec, shownInput(spec, edits, values));

  return parsed.ok && sameValue(spec, parsed.value, valueAt(defaults, spec.path));
};

/** A patch under construction: nested sections down to leaf writes. */
interface PatchTree {
  [key: string]: SettingValue | PatchTree;
}

const isTree = (node: SettingValue | PatchTree | undefined): node is PatchTree =>
  typeof node === "object" && node !== null && !Array.isArray(node);

const setAt = (tree: PatchTree, path: ReadonlyArray<string>, value: SettingValue): void => {
  const [head, ...rest] = path;

  if (head === undefined) return;

  if (rest.length === 0) {
    tree[head] = value;

    return;
  }

  const child = tree[head];
  const next: PatchTree = isTree(child) ? { ...child } : {};

  setAt(next, rest, value);
  tree[head] = next;
};

const decodePatch = Schema.decodeUnknownSync(SettingsPatch);

/** A patch of leaf writes by dotted path (`null` removes the key). */
export const patchOf = (
  writes: ReadonlyArray<readonly [string, SettingValue]>,
): SettingsPatchType => {
  const tree: PatchTree = {};

  for (const [path, value] of writes) setAt(tree, path.split("."), value);

  return decodePatch(tree);
};

/** Each changed leaf of a draft, `null` when it goes back to the default; `undefined` when an input is invalid. */
const draftWrites = (
  edits: Edits,
  view: Pick<SettingsView, "values" | "defaults">,
): ReadonlyArray<readonly [string, SettingValue]> | undefined => {
  const writes: Array<readonly [string, SettingValue]> = [];

  for (const { spec, parsed } of draftChanges(edits, view.values)) {
    if (!parsed.ok) return undefined;
    const fallback = valueAt(view.defaults, spec.path);

    writes.push([spec.path, sameValue(spec, parsed.value, fallback) ? null : parsed.value]);
  }

  return writes;
};

/**
 * The patch a draft becomes against `view`: each changed leaf, `null` when it goes back to the default. `undefined`
 * when nothing changed or an input is invalid (`draftErrors` says what).
 */
export const draftPatch = (
  edits: Edits,
  view: Pick<SettingsView, "values" | "defaults">,
): SettingsPatchType | undefined => {
  const writes = draftWrites(edits, view);

  return writes === undefined || writes.length === 0 ? undefined : patchOf(writes);
};

/**
 * The save a draft becomes against `view`: its patch and, for every setting the patch changes, the revision `view`
 * holds (0 for a setting that is not stored). `undefined` when nothing changed or an input is invalid.
 */
export const draftSave = (edits: Edits, view: SettingsView): SaveSettings | undefined => {
  const writes = draftWrites(edits, view);

  if (writes === undefined || writes.length === 0) return undefined;

  return {
    revisions: Object.fromEntries(writes.map(([path]) => [path, view.revisions[path] ?? 0])),
    patch: patchOf(writes),
  };
};

export interface Rebased {
  readonly edits: Edits;
  /** Fields this draft changes that also changed on the server (to something else). */
  readonly moved: ReadonlyArray<FieldSpec>;
}

/**
 * Moves a draft from the values it was made on (`before`) to newer ones (`after`). An input the server now holds is
 * dropped, as is an untouched one (the field shows the new value); a change whose field the server changed to
 * something else stays in the draft and is listed in `moved`.
 */
export const rebaseDraft = (
  edits: Edits,
  before: SettingsValues,
  after: SettingsValues,
): Rebased => {
  const kept: Record<string, Input> = {};
  const moved: FieldSpec[] = [];

  for (const [path, input] of Object.entries(edits)) {
    const spec = fieldSpec(path);

    if (spec === undefined) continue;
    const parsed = parseInput(spec, input);
    const now = valueAt(after, path);

    if (parsed.ok && sameValue(spec, parsed.value, now)) continue;

    if (!isChange(spec, input, before)) continue;
    kept[path] = input;

    if (!sameValue(spec, valueAt(before, path), now)) moved.push(spec);
  }

  return { edits: kept, moved };
};

// ---------------------------------------------------------------------------------------------------------------
// Saving

/** How a section save reads the latest view and sends one write. */
export interface SettingsIo<E, R> {
  readonly read: Effect.Effect<SettingsView, E, R>;
  readonly write: (save: SaveSettings) => Effect.Effect<{ readonly version: number }, E, R>;
}

export type SaveOutcome =
  | { readonly kind: "saved"; readonly version: number }
  | { readonly kind: "unchanged" }
  /** Settings this draft changes changed meanwhile, to other values: nothing was written. */
  | {
      readonly kind: "moved";
      readonly fields: ReadonlyArray<FieldSpec>;
      readonly view: SettingsView;
    };

const isConflict = <E>(error: E | ManagementError): boolean =>
  error instanceof ManagementError && error.error === "conflict";

/**
 * Saves a section's draft against the view it was made on, naming the revision of each setting it changes. On 409
 * (one of those settings changed first) it re-reads the view and, when none of the draft's fields moved there,
 * re-applies the same delta once with the fresh revisions; a second 409 fails with `conflict`.
 */
export const saveDraft = <E, R>(
  edits: Edits,
  base: SettingsView,
  io: SettingsIo<E, R>,
): Effect.Effect<SaveOutcome, E | ManagementError, R> => {
  const attempt = (draft: Edits, view: SettingsView) => {
    const save = draftSave(draft, view);

    if (save === undefined) return Effect.succeed<SaveOutcome>({ kind: "unchanged" });

    return io
      .write(save)
      .pipe(Effect.map((saved): SaveOutcome => ({ kind: "saved", version: saved.version })));
  };

  return attempt(edits, base).pipe(
    Effect.catchIf(isConflict, () =>
      Effect.flatMap(io.read, (latest) => {
        const rebased = rebaseDraft(edits, base.values, latest.values);

        if (rebased.moved.length > 0)
          return Effect.succeed<SaveOutcome>({
            kind: "moved",
            fields: rebased.moved,
            view: latest,
          });

        return attempt(rebased.edits, latest);
      }),
    ),
  );
};

/** What a failed save tells the operator, for the problems that are not about one field. */
export const saveProblem = (error: string | undefined, message: string): string => {
  switch (error) {
    case "conflict":
      return "These settings changed elsewhere while saving. Reload to see the current settings; your edits stay in the form until you do.";
    default:
      return message;
  }
};

// ---------------------------------------------------------------------------------------------------------------
// Readings

const unit = (count: number, one: string): string => `${count} ${one}${count === 1 ? "" : "s"}`;

/** A duration spelled out: 5_400_000 → "1 hour 30 minutes"; the two largest units, rounded down. */
export const spellDuration = (ms: number): string => {
  const parts: string[] = [];
  let rest = Math.round(ms);

  for (const [size, name] of [
    [86_400_000, "day"],
    [3_600_000, "hour"],
    [60_000, "minute"],
    [1000, "second"],
    [1, "millisecond"],
  ] as const) {
    const count = Math.floor(rest / size);

    if (count > 0) parts.push(unit(count, name));
    rest -= count * size;
  }

  return parts.length === 0 ? "0 seconds" : parts.slice(0, 2).join(" ");
};

/** The live reading beside a duration input ("= 1 hour 30 minutes"), or `undefined` when it does not parse. */
export const durationReading = (spec: FieldSpec, input: Input): string | undefined => {
  const text = asText(input).trim();

  if (spec.kind === "pause" && isTosPauseOff(text)) return "= no pause";

  if (spec.kind === "bootstrap") {
    if (BOOTSTRAP_UNLIMITED.has(text.toLowerCase())) return "= no limit";

    if (/^\d+$/.test(text)) return `= ${spellDuration(Number(text) * 1000)}`;
  }

  const ms = parseGoDuration(text);

  if (
    ms === undefined ||
    ms < 0 ||
    ((spec.kind === "duration" || spec.kind === "pause") && ms === 0)
  )
    return undefined;

  return ms === 0 ? "= no limit" : `= ${spellDuration(ms)}`;
};

const IMAGE_NAMES = new Map([
  ["false", "on"],
  ["true", "off everywhere"],
  ["chat", "off in chat"],
  ["passthrough", "passed through"],
]);

const CHOICE_NAMES = new Map([
  ["official", "official"],
  ["embed", "embedded copy"],
  ["disabled", "off"],
  ["default", "60 s"],
  ["off", "off"],
]);

/** A stored value in a few words, for the list of fields that changed elsewhere. */
export const valueText = (spec: FieldSpec, value: SettingValue | undefined): string => {
  const input = inputOf(spec, value);

  if (typeof input === "boolean") return input ? "on" : "off";

  if (isChoice(input)) {
    if (input.choice !== "custom") return CHOICE_NAMES.get(input.choice) ?? input.choice;

    return spec.kind === "cooldown" ? `${input.text} s` : input.text;
  }

  if (spec.kind === "images") return IMAGE_NAMES.get(input) ?? input;

  if (spec.kind === "words") {
    const entries = lines(input);

    return entries.length === 0 ? "none" : entries.join(", ");
  }

  if (spec.kind === "replacements" || spec.kind === "patterns") {
    const count = ruleLines(input).length;

    return count === 0 ? "none" : unit(count, "rule");
  }

  return input === "" ? "empty" : input;
};
