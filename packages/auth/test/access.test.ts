// Cloudflare Access JWT verification, JWKS caching/rotation, and dev-bypass refusal invariants (ADR 0022).
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";
import {
  type AccessJwks,
  devBypass,
  devBypassEmail,
  JWKS_REFRESH_COOLDOWN_MS,
  verifyAccessJwt,
} from "../src/index.ts";
import {
  AUD,
  fakeJwksLayer,
  type FakeJwks,
  ISSUER,
  JWKS_URL,
  makeFakeJwks,
  makeKey,
  serviceClaims,
  signToken,
  type TestKey,
  userClaims,
} from "./testing.ts";

const NOW_MS = 1_700_000_000_000;

const NOW = NOW_MS / 1000;

const config = { issuer: ISSUER, jwksUrl: JWKS_URL, audiences: [AUD] };

const keyA = await makeKey("kid-a");

const keyB = await makeKey("kid-b");

const withJwks = <A, E>(
  state: FakeJwks,
  body: Effect.Effect<A, E, AccessJwks>,
): Effect.Effect<A, E> =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW_MS);

    return yield* body.pipe(Effect.provide(fakeJwksLayer(state)));
  });

const token = (key: TestKey, overrides: Partial<Parameters<typeof signToken>[0]> = {}) =>
  Effect.promise(() =>
    signToken({ key, now: NOW, claims: userClaims("alice@example.com"), ...overrides }),
  );

describe("verifyAccessJwt", () => {
  it.effect("accepts valid user, service, and multi-audience tokens within clock skew", () =>
    withJwks(
      makeFakeJwks([keyA]),
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* verifyAccessJwt(yield* token(keyA), config), {
          kind: "user",
          email: "alice@example.com",
          sub: "sub-alice@example.com",
        });

        const svc = yield* token(keyA, { claims: serviceClaims("abc123.access") });
        assert.deepStrictEqual(yield* verifyAccessJwt(svc, config), {
          kind: "service",
          commonName: "abc123.access",
        });

        const multiAud = yield* token(keyA, { audience: ["other", "aud-tag-2"] });
        assert.strictEqual(
          (yield* verifyAccessJwt(multiAud, { ...config, audiences: [AUD, "aud-tag-2"] })).kind,
          "user",
        );

        // Inside 30s skew on exp and nbf.
        assert.strictEqual(
          (yield* verifyAccessJwt(yield* token(keyA, { now: NOW - 3610 }), config)).kind,
          "user",
        );
        assert.strictEqual(
          (yield* verifyAccessJwt(yield* token(keyA, { notBefore: NOW + 10 }), config)).kind,
          "user",
        );
      }),
    ),
  );

  it.effect(
    "rejects wrong aud/iss, expired/future nbf, forged signatures, alg:none, malformed, and anonymous tokens",
    () =>
      withJwks(
        makeFakeJwks([keyA]),
        Effect.gen(function* () {
          const invalid = [
            yield* token(keyA, { audience: "nope" }),
            yield* token(keyA, { issuer: "https://evil.cloudflareaccess.com" }),
            yield* token(keyA, { now: NOW - 3720 }),
            yield* token(keyA, { notBefore: NOW + 300 }),
            yield* token(keyB, { kid: "kid-a" }),
            yield* token(keyA, { claims: {} }),
            "",
            "not-a-jwt",
            "eyJhbGciOiJub25lIn0.e30.",
          ];

          for (const bad of invalid)
            assert.strictEqual(
              (yield* Effect.flip(verifyAccessJwt(bad, config)))._tag,
              "UnauthorizedError",
            );
        }),
      ),
  );

  it.effect(
    "refetches JWKS on unknown kid respecting cooldown, fails closed on initial error, and serves cached keys if refresh fails",
    () => {
      const state = makeFakeJwks([keyA]);
      state.fail = true;

      return withJwks(
        state,
        Effect.gen(function* () {
          // Initial fetch failure fails closed with InternalError.
          assert.strictEqual(
            (yield* Effect.flip(verifyAccessJwt(yield* token(keyA), config)))._tag,
            "InternalError",
          );
          state.fail = false;
          yield* verifyAccessJwt(yield* token(keyA), config);
          assert.strictEqual(state.fetches, 2);

          // Rotation: unknown kid is refused during cooldown without refetching, then accepted after cooldown.
          state.keys = [keyA.jwk, keyB.jwk];
          assert.strictEqual(
            (yield* Effect.flip(verifyAccessJwt(yield* token(keyB), config)))._tag,
            "UnauthorizedError",
          );
          assert.strictEqual(state.fetches, 2);

          yield* TestClock.adjust(JWKS_REFRESH_COOLDOWN_MS + 1);
          assert.strictEqual(
            (yield* verifyAccessJwt(yield* token(keyB, { now: NOW + 31 }), config)).kind,
            "user",
          );
          assert.strictEqual(state.fetches, 3);

          // Stale-while-error: cached key keeps working when scheduled refresh fails.
          state.fail = true;
          yield* TestClock.adjust(11 * 60_000);
          assert.strictEqual(
            (yield* verifyAccessJwt(yield* token(keyA, { now: NOW + 691 }), config)).kind,
            "user",
          );
          assert.strictEqual(state.fetches, 4);
        }),
      );
    },
  );
});

describe("devBypass", () => {
  it("is active on loopback only and refused whenever Access is configured", () => {
    expect(devBypassEmail({ ACCESS_DEV_BYPASS: "true" }, "http://localhost:8787/v1")).toBe(
      "dev@localhost",
    );
    expect(devBypassEmail({ ACCESS_DEV_BYPASS: "me@x.com" }, "http://127.0.0.1:8787/")).toBe(
      "me@x.com",
    );
    expect(
      devBypassEmail({ ACCESS_DEV_BYPASS: "true" }, "https://localhost.evil.com/v1"),
    ).toBeUndefined();
    expect(
      devBypassEmail({ ACCESS_DEV_BYPASS: "true" }, "https://proxy.example.com/v1"),
    ).toBeUndefined();

    // Never active once Access is configured.
    expect(
      devBypass(
        { ACCESS_DEV_BYPASS: "true", ACCESS_TEAM_DOMAIN: "team", ACCESS_AUD: "" },
        "http://localhost:8787/v1",
      )?._tag,
    ).toBe("Refused");
    expect(
      devBypass({ ACCESS_DEV_BYPASS: "1", ACCESS_AUD: "aud" }, "http://127.0.0.1/")?._tag,
    ).toBe("Refused");
  });
});
