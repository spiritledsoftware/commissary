// Core cooldown, backoff, monotonic deadline, lockout and error-classification invariants (Go:
// sdk/cliproxy/auth/conductor_{cooldown_monotonic,quota_clock,subsecond_cooldown,cloudflare_520,cooling_precedence,issue7017}_test.go,
// cooldown_backoff_test.go, connection_lifecycle_cooldown_test.go).
import { describe, expect, it } from "vite-plus/test";
import {
  isCloudflareChallengeError,
  isProviderSpecificRequestError,
  isRequestFault,
  shouldSkipCredentialCooldown,
} from "../../src/credentials/cooldown/classify.ts";
import {
  type CooldownSettings,
  DEFAULT_COOLDOWN_SETTINGS,
  markResult,
} from "../../src/credentials/cooldown/mark-result.ts";
import { type CredentialState, emptyState } from "../../src/credentials/model.ts";
import { isBlockedForModel } from "../../src/credentials/selection/availability.ts";
import type { ReportResult } from "../../src/credentials/selection/types.ts";
import { cred, NOW } from "../support/credentials.ts";

const MIN = 60_000;

const HOUR = 60 * MIN;

const credential = cred("auth", { provider: "claude" });

type MarkOpts = {
  now?: number;
  settings?: CooldownSettings;
  metadata?: { readonly disable_cooling?: boolean };
  dispatch?: {
    readonly seq: number;
    readonly marks: { readonly credential: number; readonly models: ReadonlyMap<string, number> };
  };
};

const mark = (state: CredentialState, model: string, result: ReportResult, opts: MarkOpts = {}) =>
  markResult({
    credential: { provider: "claude", metadata: opts.metadata ?? {} },
    state,
    now: opts.now ?? NOW,
    model,
    result,
    settings: opts.settings ?? DEFAULT_COOLDOWN_SETTINGS,
    dispatch: opts.dispatch,
  });

const fail = (
  httpStatus: number,
  message = "failure",
  extra: Partial<ReportResult> = {},
): ReportResult => ({
  success: false,
  httpStatus,
  error: { message, retryable: false, httpStatus },
  ...extra,
});

const blocked = (state: CredentialState, model: string, now: number) =>
  isBlockedForModel(credential, state, model, now).blocked;

describe("quota backoff ladder, deadlines and transient rate limits", () => {
  it("escalates 429 backoff at most once per window, enforces 10 s Retry-After floor, and separates transient limits", () => {
    let auth = mark(emptyState(), "", fail(429, "quota"));
    expect(auth.quota).toMatchObject({
      exceeded: true,
      backoffLevel: 1,
      nextRecoverAt: NOW + 1000,
    });
    auth = mark(auth, "", fail(429, "quota"), { now: NOW + 100 });
    expect(auth.quota.backoffLevel).toBe(1);
    auth = mark(auth, "", fail(429, "quota"), { now: NOW + 2000 });
    expect(auth.quota).toMatchObject({ backoffLevel: 2, nextRecoverAt: NOW + 4000 });

    const hinted = mark(emptyState(), "m", fail(429, "q", { retryAfterMs: HOUR }));
    expect(hinted.modelStates.m?.quota.nextRecoverAt).toBe(NOW + HOUR);
    const floored = mark(emptyState(), "m", fail(429, "q", { retryAfterMs: 500 }));
    expect(floored.modelStates.m?.nextRetryAfter).toBe(NOW + 10_000);

    const transient = (retryAfterMs: number): ReportResult =>
      fail(429, "at capacity", {
        retryAfterMs,
        error: {
          code: "transient_rate_limit",
          message: "at capacity",
          retryable: false,
          httpStatus: 429,
        },
      });

    const t = mark(emptyState(), "m", transient(256_000));
    expect(t.modelStates.m).toMatchObject({ nextRetryAfter: NOW + 256_000, unavailable: true });
    expect(t.modelStates.m?.quota).toMatchObject({ exceeded: false, backoffLevel: 0 });
    expect(blocked(t, "other", NOW + 1000)).toBe(false);
    expect(mark(emptyState(), "m", transient(0)).modelStates.m?.nextRetryAfter).toBe(0);
    // Live genuine quota deadline outlasts a shorter transient rate limit.
    expect(
      mark(hinted, "m", transient(5000), { now: NOW + 1000 }).modelStates.m?.nextRetryAfter,
    ).toBe(NOW + HOUR);
  });
});

describe("monotonic deadlines and credential-scoped lockouts", () => {
  it("never shortens longer model/sibling deadlines, preserves credential_quota across successes, and stamps lockouts", () => {
    let state = mark(emptyState(), "model-b", fail(404, "not found"));
    state = mark(
      state,
      "model-a",
      fail(429, "shared", { retryAfterMs: 5 * MIN, credentialScoped: true }),
    );
    expect(state.quota).toMatchObject({ reason: "credential_quota", nextRecoverAt: NOW + 5 * MIN });
    expect(state.modelStates["model-b"]?.nextRetryAfter).toBe(NOW + 12 * HOUR);
    expect(blocked(state, "model-a", NOW + 6 * MIN)).toBe(false);
    expect(blocked(state, "model-b", NOW + 6 * MIN)).toBe(true);
    expect(
      blocked(mark(state, "model-a", { success: true }, { now: NOW + 1000 }), "x", NOW + 2000),
    ).toBe(true);

    // Shorter failure keeps longer model deadline; lockout uses its own cooldown and respects dispatch stamps.
    expect(
      mark(mark(emptyState(), "m", fail(401)), "m", fail(500)).modelStates.m?.nextRetryAfter,
    ).toBe(NOW + 30 * MIN);
    const quota = mark(emptyState(), "m", fail(429, "quota", { retryAfterMs: 5 * HOUR }));
    const locked = mark(quota, "m", fail(403, "denied", { credentialScoped: true }));
    expect(locked.modelStates.m?.nextRetryAfter).toBe(NOW + 5 * HOUR);
    expect(locked.credentialRetryAfter).toBe(NOW + 30 * MIN);

    const marks = { credential: 5, models: new Map<string, number>() };
    const lock = mark(emptyState(), "m", fail(403, "denied", { credentialScoped: true }));
    expect(
      mark(lock, "m", { success: true }, { now: NOW + 1000, dispatch: { seq: 5, marks } })
        .credentialRetryAfter,
    ).toBe(NOW + 30 * MIN);
    expect(
      mark(lock, "m", { success: true }, { now: NOW + 1000, dispatch: { seq: 6, marks } })
        .credentialRetryAfter,
    ).toBeUndefined();
  });
});

describe("status table, overrides, guards and classification", () => {
  it("applies status durations, Cloudflare 403 vs 520, disable_cooling precedence, and force_cooldown", () => {
    for (const [status, ms] of [
      [401, 30 * MIN],
      [404, 12 * HOUR],
      [500, MIN],
      [520, MIN],
    ] as const)
      expect(mark(emptyState(), "m", fail(status)).modelStates.m?.nextRetryAfter).toBe(NOW + ms);

    const cf = "<html>Just a moment... Cloudflare challenge-platform</html>";
    expect(isCloudflareChallengeError({ status: 403, message: cf })).toBe(true);
    expect(isCloudflareChallengeError({ status: 520, message: cf })).toBe(false);
    expect(mark(emptyState(), "m", fail(403, cf)).modelStates.m?.nextRetryAfter).toBe(NOW + 10_000);

    const globalOff = { disableCooling: true, transientErrorCooldownSeconds: 0 };
    const noCool = { disable_cooling: true };
    expect(
      mark(emptyState(), "m", fail(429), { settings: globalOff }).modelStates.m?.nextRetryAfter,
    ).toBe(0);
    expect(
      mark(emptyState(), "m", fail(429), {
        settings: globalOff,
        metadata: { disable_cooling: false },
      }).modelStates.m?.nextRetryAfter,
    ).toBe(NOW + 1000);

    const forced = fail(429, "stop", {
      retryAfterMs: HOUR,
      error: { code: "force_cooldown", message: "stop", retryable: false, httpStatus: 429 },
    });

    let state = mark(emptyState(), "m", forced, { metadata: noCool });
    state = mark(state, "m", fail(500), { metadata: noCool, now: NOW + MIN });
    expect(blocked(state, "m", NOW + 30 * MIN)).toBe(true);
    state = mark(state, "m", fail(500), { metadata: noCool, now: NOW + HOUR + 1 });
    expect(blocked(state, "m", NOW + HOUR + 2)).toBe(false);
  });

  it("skips non-cooling failures, redacts secrets, and guards stale successes and terminal credentials", () => {
    for (const result of [
      fail(400, "bad", { requestScoped: true }),
      {
        success: false,
        error: { code: "connection_lifecycle", message: "canceled", retryable: false },
      },
      { success: false, error: { code: "transient_transport", message: "reset", retryable: true } },
      fail(500, "x", { availabilityNeutral: true }),
    ] satisfies ReportResult[]) {
      expect(mark(emptyState(), "m", result)).toMatchObject({
        failed: 1,
        unavailable: false,
        modelStates: {},
      });
    }

    let state = mark(emptyState(), "Claude-Sonnet", fail(500, "Bearer secret_token_123456789"));
    expect(JSON.stringify(state)).not.toContain("secret_token_123456789");

    const marks = { credential: 0, models: new Map([["claude-sonnet", 5]]) };

    const stale = mark(
      state,
      "claude-sonnet",
      { success: true },
      { now: NOW + 1000, dispatch: { seq: 5, marks } },
    );

    expect(blocked(stale, "claude-sonnet(high)", NOW + 2000)).toBe(true);
    state = mark(
      stale,
      "claude-sonnet",
      { success: true },
      { now: NOW + 2000, dispatch: { seq: 6, marks } },
    );
    expect(blocked(state, "CLAUDE-SONNET", NOW + 3000)).toBe(false);

    const terminal: CredentialState = {
      ...emptyState(),
      status: "error",
      unavailable: true,
      lastError: { message: "unauthorized", retryable: false, httpStatus: 401 },
    };

    expect(mark(terminal, "m", { success: true }).unavailable).toBe(true);
  });

  it("classifies request faults, provider-specific 400s, model_not_found and Anthropic credit-balance 400", () => {
    const credit =
      '{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}';

    expect(isRequestFault(400, "bad")).toBe(true);
    expect(isRequestFault(500, '{"error":{"code":"context_length_exceeded"}}')).toBe(true);
    expect(isRequestFault(429, '{"error":{"code":"invalid_request_error"}}')).toBe(false);
    expect(isRequestFault(404, '{"error":{"code":"model_not_found"}}')).toBe(false);

    expect(isRequestFault(400, credit)).toBe(false);
    expect(mark(emptyState(), "m", fail(400, credit)).modelStates.m?.nextRetryAfter).toBe(
      NOW + 30 * MIN,
    );
    expect(mark(emptyState(), "", fail(400, credit)).statusMessage).toBe("payment_required");

    expect(shouldSkipCredentialCooldown({ status: 400, message: "bad" })).toBe(true);
    expect(
      shouldSkipCredentialCooldown({ status: 400, message: "bad", code: "force_cooldown" }),
    ).toBe(false);
    expect(isProviderSpecificRequestError({ status: 400, message: "bad" })).toBe(true);
    expect(
      isProviderSpecificRequestError({ status: 400, message: "bad", code: "request_scoped" }),
    ).toBe(false);
  });
});
