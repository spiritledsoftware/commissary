// Optimistic-concurrency rebase for org settings (src/lib/settings.ts): rebasing a draft onto a newer server
// view and re-applying non-conflicting saves after a 409 without clobbering moved fields.
import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Predicate, Schema } from "effect";
import { ManagementError } from "@commissary/contract/errors";
import {
  type SaveSettings,
  SettingsValues,
  type SettingsView,
} from "@commissary/contract/settings";
import {
  durationReading,
  type Edits,
  type FieldSpec,
  rebaseDraft,
  saveDraft,
} from "../src/lib/settings.ts";

const DEFAULTS: SettingsValues = {
  routing: {
    strategy: "round-robin",
    "session-affinity": false,
    "session-affinity-ttl": "1h",
    "session-affinity-subagents": true,
    "force-model-prefix": false,
    retry: { "request-retry": 0, "max-retry-credentials": 0, "max-retry-interval": 0 },
    cooldown: {
      "disable-cooling": false,
      "transient-error-cooldown-seconds": 0,
    },
  },
  requests: {
    "passthrough-headers": false,
    "nonstream-keepalive-interval": 0,
    streaming: { "keepalive-seconds": 0, "bootstrap-retries": 0 },
  },
  upstream: {
    codex: {
      "response-steering": false,
      "disable-codex-cloaking": false,
      "stream-bootstrap-buffering": false,
      "stream-bootstrap-timeout": "0",
      "orphan-delegation-compatibility": false,
      "model-level-cooling": false,
    },
    claude: {
      "model-level-cooling": false,
      "tool-search": false,
      "server-side-fallback": false,
      "disable-claude-cloak-mode": false,
      "cloak-level": "full",
      "disable-cloaking-model-list": false,
      "header-defaults": {
        "user-agent": "",
        "package-version": "",
        "runtime-version": "",
        os: "",
        arch: "",
        timeout: "",
        timezone: "",
        "stabilize-device-profile": null,
        "native-entrypoints": [],
      },
    },
    xai: { "inject-x-search": false },
    opencode: { "disable-cloaking": false },
  },
  client: {
    codex: {
      "enable-apply-patch": false,
      "optimize-multi-agent-v2": false,
      "web-search-result-cache": { enabled: false },
    },
  },
  oauth: {
    "auth-auto-refresh-workers": 0,
    providers: {
      codex: { "header-defaults": { "user-agent": "", "beta-features": "" } },
      antigravity: {
        "sensitive-words": [],
        "sensitive-words-replace": {},
        "sensitive-patterns-replace": [],
        "antigravity-credits": false,
        "signature-cache-enabled": null,
        "signature-bypass-strict": null,
        "tos-pause-window": "",
      },
      devin: {
        "sensitive-words": [],
        "sensitive-words-replace": {},
        "sensitive-patterns-replace": [],
      },
      claude: { "oauth-include-create-api-key": true },
    },
  },
  multimedia: {
    "disable-image-generation": false,
    "gpt-image-2-base-model": "",
    "video-result-auth-cache-ttl": "3h",
  },
  models: { catalog: "" },
};

const decodeValues = Schema.decodeUnknownSync(SettingsValues);

/** The defaults with the values at the given dotted paths replaced. */
const values = (...writes: ReadonlyArray<readonly [string, unknown]>): SettingsValues => {
  const copy: unknown = structuredClone(DEFAULTS);

  for (const [path, value] of writes) {
    const keys = path.split(".");
    let node = copy;

    for (const key of keys.slice(0, -1)) node = Predicate.hasProperty(node, key) ? node[key] : {};

    if (Predicate.isObject(node)) Reflect.set(node, keys.at(-1) ?? "", value);
  }

  return decodeValues(copy);
};

const view = (overrides: Partial<SettingsView> = {}): SettingsView => ({
  version: 7,
  revisions: {},
  updated_at: "2026-10-11T11:00:00Z",
  values: DEFAULTS,
  defaults: DEFAULTS,
  payload: { default: 0, "default-raw": 0, override: 0, "override-raw": 0, replace: 0, filter: 0 },
  prefixed_credentials: 0,
  request_scoped_errors: {},
  ...overrides,
});

describe("rebase", () => {
  const before = DEFAULTS;

  it("keeps a draft whose fields did not move, and takes the new values elsewhere", () => {
    const after = values(["routing.strategy", "fill-first"]);

    const edits: Edits = {
      "routing.session-affinity": true,
      // Touched, but not a change: the field shows the new value.
      "routing.strategy": "round-robin",
    };

    expect(rebaseDraft(edits, before, after)).toEqual({
      edits: { "routing.session-affinity": true },
      moved: [],
    });
  });

  it("lists the changed fields that moved on the server", () => {
    const after = values(["routing.session-affinity-ttl", "2h"]);

    const rebased = rebaseDraft({ "routing.session-affinity-ttl": "30m" }, before, after);

    expect(rebased.edits).toEqual({ "routing.session-affinity-ttl": "30m" });
    expect(rebased.moved.map((entry) => entry.path)).toEqual(["routing.session-affinity-ttl"]);
  });

  it("drops a change the server now holds (the section's own save)", () => {
    const after = values(["routing.session-affinity-ttl", "30m"]);

    expect(rebaseDraft({ "routing.session-affinity-ttl": "30m" }, before, after)).toEqual({
      edits: {},
      moved: [],
    });
  });
});

describe("saving", () => {
  const io = (latest: SettingsView, answers: ReadonlyArray<"ok" | "conflict">) => {
    const calls: SaveSettings[] = [];
    let turn = 0;

    return {
      calls,
      io: {
        read: Effect.succeed(latest),
        write: (save: SaveSettings) => {
          calls.push(save);
          const answer = answers[turn++] ?? "ok";

          return answer === "ok"
            ? Effect.succeed({ version: 7 + calls.length })
            : Effect.fail(new ManagementError({ error: "conflict" }));
        },
      },
    };
  };

  it.effect("writes the delta with the revision of each setting it changes", () =>
    Effect.gen(function* () {
      const base = view({ revisions: { "routing.strategy": 2, "routing.session-affinity": 5 } });
      const { calls, io: fake } = io(base, ["ok"]);
      const outcome = yield* saveDraft({ "routing.strategy": "fill-first" }, base, fake);

      expect(outcome).toEqual({ kind: "saved", version: 8 });
      expect(calls).toEqual([
        { revisions: { "routing.strategy": 2 }, patch: { routing: { strategy: "fill-first" } } },
      ]);
    }),
  );

  it.effect("is unchanged when the draft changes nothing", () =>
    Effect.gen(function* () {
      const { calls, io: fake } = io(view(), []);

      expect(yield* saveDraft({ "routing.strategy": "round-robin" }, view(), fake)).toEqual({
        kind: "unchanged",
      });
      expect(calls).toEqual([]);
    }),
  );

  it.effect("re-reads after a 409 and re-applies the delta once with the fresh revisions", () =>
    Effect.gen(function* () {
      const latest = view({
        version: 9,
        revisions: { "routing.strategy": 6, "routing.session-affinity": 1 },
        values: values(["routing.session-affinity", true]),
      });

      const { calls, io: fake } = io(latest, ["conflict", "ok"]);

      const outcome = yield* saveDraft(
        { "routing.strategy": "fill-first" },
        view({ revisions: { "routing.strategy": 2 } }),
        fake,
      );

      expect(outcome).toEqual({ kind: "saved", version: 9 });
      expect(calls.map((call) => call.revisions)).toEqual([
        { "routing.strategy": 2 },
        { "routing.strategy": 6 },
      ]);
      expect(calls[1]?.patch).toEqual({ routing: { strategy: "fill-first" } });
    }),
  );

  it.effect("stops when a changed field moved meanwhile, and fails on a second 409", () =>
    Effect.gen(function* () {
      const latest = view({
        version: 9,
        values: values(["routing.strategy", "weighted-round-robin"]),
      });

      const moved = io(latest, ["conflict"]);
      const outcome = yield* saveDraft({ "routing.strategy": "fill-first" }, view(), moved.io);

      expect(outcome.kind).toBe("moved");
      expect(outcome.kind === "moved" ? outcome.fields.map((entry) => entry.path) : []).toEqual([
        "routing.strategy",
      ]);
      // The fresh view comes back with the outcome.
      expect(outcome.kind === "moved" ? outcome.view : undefined).toBe(latest);
      expect(moved.calls).toHaveLength(1);

      const twice = io(view({ version: 9 }), ["conflict", "conflict"]);

      const exit = yield* Effect.exit(
        saveDraft({ "routing.strategy": "fill-first" }, view(), twice.io),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(twice.calls).toHaveLength(2);
    }),
  );
});

describe("durationReading", () => {
  const spec = (kind: FieldSpec["kind"]): FieldSpec => ({
    path: "x",
    section: "providers",
    kind,
    label: "Duration",
  });

  it("rejects negative durations instead of spelling them as zero", () => {
    expect(durationReading(spec("bootstrap"), "-5s")).toBeUndefined();
    expect(durationReading(spec("bootstrap"), "-0.1s")).toBeUndefined();
    expect(durationReading(spec("duration"), "-5s")).toBeUndefined();
    expect(durationReading(spec("bootstrap"), "5s")).toBe("= 5 seconds");
    expect(durationReading(spec("bootstrap"), "0")).toBe("= no limit");
    expect(durationReading(spec("bootstrap"), "")).toBe("= no limit");
  });
});
