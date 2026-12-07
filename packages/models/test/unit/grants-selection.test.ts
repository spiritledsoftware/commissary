// Grants in selection (ADR 0023): security invariants ensuring a member's reach filters shared credentials and
// upstream models before aliases, prefixes, pins, affinity and retries, answering refusals as unknown model.
import { describe, expect, it } from "vite-plus/test";
import { planRetry } from "../../src/credentials/selection/retry.ts";
import { ALL_MODELS } from "../../src/grants/grant.ts";
import {
  Harness,
  NOW,
  cooling,
  cred,
  defaultSettings,
  entry,
  state,
} from "../support/credentials.ts";
import {
  allCredentials,
  credential,
  everyone,
  grant,
  member,
  provider,
  reachFor,
  team,
} from "../support/grants.ts";

const SONNET = "claude-sonnet-4-5";

const OPUS = "claude-opus-4-1";

const claude = (id: string, overrides: Parameters<typeof cred>[1] = {}) =>
  cred(id, { provider: "claude", ...overrides });

const as = (
  h: Harness,
  holder: Parameters<typeof reachFor>[1],
  ...grants: Parameters<typeof reachFor>[0]
) => {
  h.reach = reachFor(grants, holder);

  return h;
};

const ask = (model: string, extra = {}) => ({ providers: ["claude"], model, ...extra });

describe("grant scoping and silent refusal", () => {
  const alice = { member: "alice", teams: [] };
  const subA = entry(claude("sub-a"));
  const sonnetOnA = grant(member("alice"), credential("sub-a"), ["claude-sonnet-*"]);

  it("enforces credential, provider and union grants, ignoring thinking suffixes and hiding grant existence", () => {
    const h = as(new Harness(), alice, sonnetOnA);

    expect(h.id([subA], ask(`${SONNET}(high)`))).toBe("sub-a");
    expect(h.id([subA], ask(SONNET.toUpperCase()))).toBe("sub-a");

    const refused = h.select([subA], ask(`${OPUS}(high)`));
    expect(refused.ok).toBe(false);

    if (!refused.ok) {
      expect(refused.failure).toMatchObject({ code: "model_not_found", httpStatus: 400 });
      expect(refused.failure.body).not.toContain("grant");
    }

    // Provider grant does not leak across providers.
    const byProvider = as(
      new Harness(),
      alice,
      grant(member("alice"), provider("claude"), [ALL_MODELS]),
    );

    expect(byProvider.id([subA], ask(OPUS))).toBe("sub-a");
    expect(
      byProvider.id([entry(cred("gem"))], { providers: ["gemini"], model: "gemini-pro" }),
    ).toBe("failure:model_not_found");

    // A member with no grants gets nothing.
    expect(as(new Harness(), { member: "bob", teams: [] }, sonnetOnA).id([subA], ask(SONNET))).toBe(
      "failure:model_not_found",
    );
  });

  it("enforces team, everyone and no-member boundaries without matching literal 'undefined'", () => {
    const pool = [subA];
    const teamGrant = grant(team("t-1"), credential("sub-a"), [ALL_MODELS]);

    expect(
      as(new Harness(), { member: "carol", teams: ["t-1"] }, teamGrant).id(pool, ask(SONNET)),
    ).toBe("sub-a");
    expect(
      as(new Harness(), { member: "dave", teams: ["t-2"] }, teamGrant).id(pool, ask(SONNET)),
    ).toBe("failure:model_not_found");

    const anon = as(
      new Harness(),
      { teams: [] },
      grant(member("undefined"), allCredentials, [ALL_MODELS]),
      grant(everyone, credential("sub-a"), ["claude-sonnet-*"]),
    );

    expect(anon.id(pool, ask(SONNET))).toBe("sub-a");
    expect(anon.id(pool, ask(OPUS))).toBe("failure:model_not_found");
  });
});

describe("aliases, prefixes and pins cannot bypass grants", () => {
  const alice = { member: "alice", teams: [] };
  const sonnetOnly = grant(member("alice"), allCredentials, ["claude-sonnet-*"]);

  it("checks the upstream model behind credential aliases, oauth aliases and lookalike alias names", () => {
    const aliased = entry(
      claude("keyed", {
        authKind: "apikey",
        source: "config",
        models: [{ name: OPUS, alias: "smart" }],
      }),
    );

    expect(as(new Harness(), alice, sonnetOnly).id([aliased], ask("smart"))).toBe(
      "failure:model_not_found",
    );

    const h = as(
      new Harness({
        ...defaultSettings,
        oauthModelAlias: {
          claude: [
            { name: OPUS, alias: "claude-sonnet-lookalike" },
            { name: SONNET, alias: "fast" },
          ],
        },
      }),
      alice,
      sonnetOnly,
    );

    expect(h.id([entry(claude("sub-a"))], ask("claude-sonnet-lookalike"))).toBe(
      "failure:model_not_found",
    );
    const fast = h.select([entry(claude("sub-a"))], ask("fast"));
    expect(fast.ok && fast.route.upstreamModel).toBe(SONNET);
  });

  it("filters ungranted members out of an alias pool and tracks cooldown only on granted members", () => {
    const h = as(new Harness(), alice, sonnetOnly);

    const pooled = (coolingSonnet: boolean) =>
      entry(
        claude("pool", {
          authKind: "apikey",
          source: "config",
          models: [
            { name: OPUS, alias: "any" },
            { name: SONNET, alias: "any" },
          ],
        }),
        coolingSonnet ? state({ modelStates: { [SONNET]: cooling(NOW + 60_000, true) } }) : state(),
      );

    const ok = h.select([pooled(false)], ask("any"));
    expect(ok.ok && ok.route.upstreamModels).toEqual([SONNET]);
    expect(h.id([pooled(true)], ask("any"))).toBe("failure:model_cooldown");
  });

  it("refuses ungranted prefixed and pinned credentials", () => {
    const work = entry(claude("work", { prefix: "work", authKind: "apikey", source: "config" }));
    const plain = entry(claude("plain"));
    const h = as(new Harness(), alice, grant(member("alice"), credential("plain"), [ALL_MODELS]));

    expect(h.id([work, plain], ask(`work/${SONNET}`))).toBe("failure:model_not_found");
    expect(h.id([work, plain], ask(SONNET, { pinnedAuthId: "work" }))).toBe(
      "failure:model_not_found",
    );
    expect(h.id([work, plain], ask(SONNET, { pinnedAuthId: "plain" }))).toBe("plain");
  });
});

describe("private credentials, revocation and retry planning", () => {
  const alice = { member: "alice", teams: [] };

  it("exempts private credentials without exposing ungranted shared ones", () => {
    const h = as(new Harness(), alice);
    const pool = [entry(claude("mine", { owner: "alice" })), entry(claude("shared"))];

    expect(h.ids(pool, 3, ask(OPUS, { memberId: "alice" }))).toEqual(["mine", "mine", "mine"]);
    expect(h.id(pool, ask(OPUS, { memberId: "bob" }))).toBe("failure:model_not_found");
  });

  it("rebinds or fails an active session once its credential loses its grant", () => {
    const h = as(
      new Harness({ ...defaultSettings, sessionAffinity: true }),
      alice,
      grant(member("alice"), allCredentials, [ALL_MODELS]),
    );

    const pool = [entry(claude("sub-a")), entry(claude("sub-b"))];
    const first = h.id(pool, ask(SONNET, { session: { id: "s-1" } }));
    const other = first === "sub-a" ? "sub-b" : "sub-a";

    as(h, alice, grant(member("alice"), credential(other), [ALL_MODELS]));
    expect(h.id(pool, ask(SONNET, { session: { id: "s-1" } }))).toBe(other);

    as(h, alice);
    expect(h.id(pool, ask(SONNET, { session: { id: "s-1" } }))).toBe("failure:model_not_found");
  });

  it("counts only granted credentials during retry planning", () => {
    const plan = (...grants: Parameters<typeof reachFor>[0]) =>
      planRetry({
        credentials: [entry(claude("sub-a")), entry(claude("sub-b"))],
        query: {
          providers: ["claude"],
          model: SONNET,
          round: 0,
          requestRetry: 3,
          status: 503,
          maxWaitMs: 0,
          memberId: "alice",
        },
        routing: { ...defaultSettings, knownPrefixes: new Set() },
        reach: reachFor(grants, alice),
        coolingDisabled: () => false,
        strategy: "round-robin",
        now: NOW,
      });

    expect(plan(grant(member("alice"), credential("sub-a"), [SONNET]))).toEqual({
      retry: true,
      waitMs: 0,
    });
    expect(plan(grant(member("alice"), credential("sub-a"), [OPUS]))).toEqual({ retry: false });
  });
});
