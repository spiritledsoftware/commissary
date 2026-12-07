// Model routing per credential (Go: sdk/cliproxy/auth/{oauth_model_alias,conductor_models}.go,
// sdk/cliproxy/service_models.go): prefix isolation, exclusions behind aliases, OAuth alias precedence, and alias pools.
import { describe, expect, it } from "vite-plus/test";
import {
  resolveModelRoute,
  rotateRoute,
  type RoutingContext,
} from "../../src/credentials/selection/routing.ts";
import { Harness, cred, defaultSettings, entry } from "../support/credentials.ts";

const context = (overrides: Partial<RoutingContext> = {}): RoutingContext => ({
  forceModelPrefix: false,
  oauthModelAlias: {},
  knownPrefixes: new Set(),
  ...overrides,
});

describe("prefixes and exclusions", () => {
  it("strips prefixes, hides bare names under force-model-prefix, and isolates namespaces", () => {
    const prefixed = cred("a", { prefix: "team" });
    const ctx = context({ forceModelPrefix: true, knownPrefixes: new Set(["team"]) });

    expect(resolveModelRoute(prefixed, "team/gpt-5", ctx)).toMatchObject({
      routeModel: "gpt-5",
      upstreamModel: "gpt-5",
    });
    expect(resolveModelRoute(prefixed, "gpt-5", ctx)).toBeUndefined();
    expect(resolveModelRoute(cred("plain"), "team/gpt-5", ctx)).toBeUndefined();
    expect(resolveModelRoute(cred("plain"), "openai/gpt-4", ctx)?.upstreamModel).toBe(
      "openai/gpt-4",
    );

    const h = new Harness({ ...defaultSettings, forceModelPrefix: true });

    const pool = [
      entry(cred("a", { prefix: "team" })),
      entry(cred("b")),
      entry(cred("c", { prefix: "other" })),
    ];

    expect(h.ids(pool, 3, { model: "team/m" })).toEqual(["a", "a", "a"]);
    expect(h.id(pool, { model: "m" })).toBe("b");
  });

  it("excludes wildcard matches and upstream targets behind an alias", () => {
    const excluded = cred("a", {
      provider: "claude",
      excludedModels: ["gpt-*"],
      modelAliases: [{ name: "gpt-5", alias: "fast" }],
    });

    expect(resolveModelRoute(excluded, "GPT-5(high)", context())).toBeUndefined();
    expect(resolveModelRoute(excluded, "fast", context())).toBeUndefined();
    expect(resolveModelRoute(excluded, "o3", context())).toBeDefined();
  });
});

describe("OAuth aliases", () => {
  const global = { claude: [{ name: "claude-sonnet-4-5", alias: "sonnet" }] };

  it("preserves thinking suffixes, lets target suffix and per-account aliases win, and skips apikey channels", () => {
    const oauth = cred("a", { provider: "claude" });
    const route = resolveModelRoute(oauth, "Sonnet(8192)", context({ oauthModelAlias: global }));

    expect(route).toMatchObject({
      upstreamModel: "claude-sonnet-4-5(8192)",
      selectionModel: "claude-sonnet-4-5(8192)",
      forceMapping: false,
    });

    const targetSuffix = context({
      oauthModelAlias: { claude: [{ name: "m(1000)", alias: "fast" }] },
    });

    expect(resolveModelRoute(oauth, "fast(8192)", targetSuffix)?.upstreamModel).toBe("m(1000)");

    const account = cred("b", {
      provider: "claude",
      modelAliases: [{ name: "mine", alias: "sonnet" }],
    });

    expect(
      resolveModelRoute(account, "sonnet", context({ oauthModelAlias: global }))?.upstreamModel,
    ).toBe("mine");

    const apikey = cred("k", { provider: "claude", authKind: "apikey" });
    expect(
      resolveModelRoute(apikey, "sonnet", context({ oauthModelAlias: global }))?.upstreamModel,
    ).toBe("sonnet");
  });

  it("reports originalAlias under force-mapping and maps case-only aliases", () => {
    const oauth = cred("a", { provider: "claude" });

    const forced = context({
      oauthModelAlias: {
        claude: [
          { name: "minimax-m3.1-flash", alias: "MiniMax-M3.1-Flash", "force-mapping": true },
        ],
      },
    });

    expect(resolveModelRoute(oauth, "MiniMax-M3.1-Flash(high)", forced)).toMatchObject({
      upstreamModel: "minimax-m3.1-flash(high)",
      forceMapping: true,
      originalAlias: "MiniMax-M3.1-Flash",
    });
  });
});

describe("provider-key model lists and alias pools", () => {
  const compat = cred("k", {
    provider: "openai-compatible-x",
    authKind: "apikey",
    models: [
      { name: "gpt-4o", alias: "smart", "force-mapping": true },
      { name: "gpt-4o-mini", alias: "smart" },
      { name: "b-*" },
    ],
    excludedModels: ["b-*"],
  });

  it("restricts models to the configured list, applies exclusions and rotates alias pools", () => {
    expect(resolveModelRoute(compat, "other", context())).toBeUndefined();
    expect(resolveModelRoute(compat, "b-1", context())).toBeUndefined();

    const route = resolveModelRoute(compat, "smart(high)", context())!;
    expect(route.upstreamModels).toEqual(["gpt-4o(high)", "gpt-4o-mini(high)"]);
    expect(route).toMatchObject({ forceMapping: true, originalAlias: "smart" });
    expect(rotateRoute(route, 1).upstreamModel).toBe("gpt-4o-mini(high)");
    expect(rotateRoute(route, 2)).toBe(route);
  });
});
