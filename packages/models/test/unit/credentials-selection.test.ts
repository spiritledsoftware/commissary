// Core credential selection invariants (Go: sdk/cliproxy/auth/selector_test.go, selector_guardian_affinity_test.go):
// fill-first/round-robin/weighted strategies, priority tiers, cooldown availability/pick failures, and affinity.
import { describe, expect, it } from "vite-plus/test";
import { isBlockedForModel } from "../../src/credentials/selection/availability.ts";
import {
  Harness,
  NOW,
  cooling,
  cred,
  defaultSettings,
  entry,
  state,
} from "../support/credentials.ts";

const wrr = () => new Harness({ ...defaultSettings, strategy: "weighted-round-robin" });

const fillFirst = () => new Harness({ ...defaultSettings, strategy: "fill-first" });

const affinity = (subagents = true) =>
  new Harness({ ...defaultSettings, sessionAffinity: true, sessionAffinitySubagents: subagents });

const entries = (...ids: string[]) => ids.map((id) => entry(cred(id)));

const weighted = (id: string, weight: number, extra = {}) => entry(cred(id, { weight, ...extra }));

const session = (id: string, extra = {}) => ({ session: { id, ...extra } });

const codex = (id: string) => entry(cred(id, { provider: "codex" }));

const review = (callerScope: string, providers = ["codex"]) => ({
  providers,
  model: "codex-auto-review",
  session: { id: "rev", parentId: "main", isGuardian: true, callerScope },
});

describe("strategies, priority tiers and filtering", () => {
  it("picks lowest ID for fill-first, cycles round-robin across thinking suffixes, and unions providers", () => {
    expect(fillFirst().ids(entries("b", "a", "c"), 3)).toEqual(["a", "a", "a"]);

    const rr = new Harness();
    const pool = entries("a", "b", "c");
    expect(["m(low)", "m(high)", "m", "m(8192)"].map((model) => rr.id(pool, { model }))).toEqual([
      "a",
      "b",
      "c",
      "a",
    ]);

    const multi = [
      entry(cred("a", { provider: "claude" })),
      entry(cred("b")),
      entry(cred("c", { provider: "codex" })),
    ];

    expect(new Harness().ids(multi, 4, { providers: ["gemini", "claude"] })).toEqual([
      "a",
      "b",
      "a",
      "b",
    ]);
  });

  it("prefers highest available priority tier, falls back on cooldown, and respects tried/pinned/disabled", () => {
    const tiered = [
      entry(cred("low", { priority: 0 })),
      entry(cred("h1", { priority: 10 })),
      entry(cred("h2", { priority: 10 })),
    ];

    expect(new Harness().ids(tiered, 4)).toEqual(["h1", "h2", "h1", "h2"]);

    const cooled = [
      entry(
        cred("high", { priority: 10 }),
        state({ modelStates: { model: cooling(NOW + 60_000, true) } }),
      ),
      entry(cred("low", { priority: 0 })),
    ];

    expect(fillFirst().id(cooled)).toBe("low");

    const h = new Harness();
    const pool = [entry(cred("off", { disabled: true })), entry(cred("a")), entry(cred("b"))];
    expect(h.id(pool, { tried: ["a"] })).toBe("b");
    expect(h.id(pool, { tried: ["a", "b"] })).toBe("failure:auth_not_found");
    expect(h.ids(pool, 3, { pinnedAuthId: "b" })).toEqual(["b", "b", "b"]);
    expect(h.id(pool, { providers: [] })).toBe("failure:provider_not_found");
  });

  it("distributes weighted round-robin, skips non-positive weights, rebalances and resets on weight change", () => {
    expect(
      wrr().counts(
        [weighted("a", 5), weighted("b", 3), weighted("c", 2), weighted("zero", 0)],
        100,
      ),
    ).toEqual({
      a: 50,
      b: 30,
      c: 20,
    });
    expect(wrr().id([weighted("a", 0)])).toBe("failure:auth_not_found");
    expect(
      wrr().counts([weighted("a", 5, { disabled: true }), weighted("b", 3), weighted("c", 2)], 100),
    ).toEqual({ b: 60, c: 40 });

    const reset = wrr();
    reset.ids([weighted("a", 1_000_000), weighted("b", 1)], 100);
    expect(reset.counts([weighted("a", 1), weighted("b", 1)], 20)).toEqual({ a: 10, b: 10 });
  });
});

describe("availability and pick failures", () => {
  const credential = cred("a");

  it("enforces lazy expiry, canonical thinking-suffix matching, credential_quota and token expiry", () => {
    expect(isBlockedForModel(credential, state({ unavailable: true }), "", NOW).blocked).toBe(true);
    expect(
      isBlockedForModel(credential, state({ unavailable: true, nextRetryAfter: NOW - 1 }), "", NOW)
        .blocked,
    ).toBe(false);

    const next = NOW + 60_000;
    const suffixed = state({ modelStates: { "claude-sonnet(8192)": cooling(next) } });
    const base = state({ modelStates: { "claude-sonnet": cooling(next) } });
    expect(isBlockedForModel(credential, suffixed, "claude-sonnet", NOW).blocked).toBe(true);
    expect(isBlockedForModel(credential, base, "claude-sonnet(16000)", NOW).blocked).toBe(true);

    const cq = state({
      quota: { exceeded: true, reason: "credential_quota", nextRecoverAt: next, backoffLevel: 0 },
    });

    expect(isBlockedForModel(credential, cq, "m", NOW)).toMatchObject({
      blocked: true,
      reason: "cooldown",
    });

    const expired = cred("e", {
      metadata: { access_token: "tok", expired: new Date(NOW - 1000).toISOString() },
    });

    const fresh = cred("f", {
      metadata: { access_token: "tok", expired: new Date(NOW + 60_000).toISOString() },
    });

    expect(isBlockedForModel(expired, state(), "m", NOW).blocked).toBe(true);
    expect(isBlockedForModel(fresh, state({ rejectedAccessToken: "tok" }), "m", NOW).blocked).toBe(
      true,
    );
  });

  it("reports 429 model_cooldown (provider only when single) and 503 vs terminal auth_unavailable", () => {
    const next = NOW + 60_000;
    const cs = state({ modelStates: { m: cooling(next, true) } });

    const single = fillFirst().select([entry(cred("a"), cs)], { model: "m" });
    expect(!single.ok && single.failure).toMatchObject({
      code: "model_cooldown",
      httpStatus: 429,
      retryAfterSeconds: 60,
    });
    expect(!single.ok && JSON.parse(single.failure.body ?? "{}").error).toMatchObject({
      provider: "gemini",
    });

    const mixed = fillFirst().select(
      [entry(cred("a"), cs), entry(cred("b", { provider: "claude" }), cs)],
      { model: "m", providers: ["gemini", "claude"] },
    );

    expect(!mixed.ok && JSON.parse(mixed.failure.body ?? "{}").error).not.toHaveProperty(
      "provider",
    );

    const retryable = new Harness().select([
      entry(cred("a"), state({ unavailable: true, nextRetryAfter: next })),
    ]);

    expect(!retryable.ok && retryable.failure).toMatchObject({
      code: "auth_unavailable",
      httpStatus: 503,
    });
    const terminal = new Harness().select([entry(cred("a"), state({ unavailable: true }))]);
    expect(!terminal.ok && terminal.failure).toMatchObject({
      code: "auth_unavailable",
      retryable: false,
    });
  });
});

describe("session, fork and guardian affinity", () => {
  it("stays sticky, isolates callerScope, fails over cleanly, outranks priority and refreshes TTL", () => {
    const h = affinity();
    const pool = entries("a", "b", "c");
    const first = h.id(pool, session("s1"));
    expect(h.ids(pool, 3, session("s1"))).toEqual([first, first, first]);

    expect(h.id(entries("a", "b"), session("shared", { callerScope: "alice" }))).not.toBe(
      h.id(entries("a", "b"), session("shared", { callerScope: "bob" })),
    );

    const without = pool.filter((item) => item.credential.id !== first);
    const second = h.id(without, session("s1"));
    expect(second).not.toBe(first);
    expect(h.id(pool, session("s1"))).toBe(second);

    h.now += 59_000;
    expect(h.id(pool, session("s1"))).toBe(second);
    const low = entry(cred("low", { priority: 0 }));
    const high = entry(cred("high", { priority: 10 }));
    expect(h.id([low], session("prio"))).toBe("low");
    expect(h.id([low, high], session("prio"))).toBe("low");
  });

  it("inherits parent bindings for forks, gated subagents, and guardian reviews within caller/provider scope", () => {
    const pool = entries("a", "b", "c");
    const on = affinity(true);
    const parent = on.id(pool, session("p"));
    expect(on.id(pool, session("fork", { parentId: "p", isFork: true }))).toBe(parent);
    expect(on.id(pool, session("p:agent:1", { parentId: "p" }))).toBe(parent);

    const off = affinity(false);
    const pOff = off.id(pool, session("p"));
    expect(off.id(pool, session("fork", { parentId: "p", isFork: true }))).toBe(pOff);
    expect(off.id(pool, session("p:agent:1", { parentId: "p" }))).not.toBe(pOff);

    const g = affinity(true);
    g.id([codex("auth-b")], {
      providers: ["codex"],
      model: "gpt-6.1-sol",
      session: { id: "main", callerScope: "alice" },
    });

    expect(g.id([codex("auth-a"), codex("auth-b")], review("alice"))).toBe("auth-b");
    expect(g.id([codex("auth-a"), codex("auth-b")], review("bob"))).toBe("auth-a");
    expect(g.id([entry(cred("auth-a", { provider: "claude" }))], review("alice", ["claude"]))).toBe(
      "auth-a",
    );
  });
});
