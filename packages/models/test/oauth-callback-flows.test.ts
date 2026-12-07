// Core OAuth authorization-code callback & security invariants: PKCE S256 server-side verifier, state/provider
// validation, replay & expiry rejection, cancel race & busy-lease serialization, re-login org-scoped merge,
// and secret-scrubbing error handling (Claude & Codex).
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vite-plus/test";
import { asString, type JsonObject } from "@commissary/json";
import { CALLBACK_WINDOW_MS } from "../src/oauth/service.ts";
import { SESSION_TTL_MS } from "../src/oauth/session-store.ts";
import {
  begin,
  iso,
  jwt,
  makeOAuth,
  onlyFile,
  query,
  routes,
  s256,
  startClock,
  statusOf,
  T0,
} from "./support/oauth.ts";

const CLAUDE_TOKEN = "POST https://platform.claude.com/v1/oauth/token";

const CLAUDE_PROFILE = "GET https://api.anthropic.com/api/oauth/profile";

const CLAUDE_ROLES = "GET https://api.anthropic.com/api/oauth/claude_cli/roles";

const claudeUpstream = () =>
  routes({
    [CLAUDE_TOKEN]: {
      body: {
        access_token: "sk-ant-oat-access",
        refresh_token: "sk-ant-ort-refresh",
        expires_in: 28800,
        token_type: "Bearer",
      },
    },
    [CLAUDE_PROFILE]: {
      body: {
        account: { uuid: "acc-uuid-1", email: "me@x.com" },
        organization: { uuid: "org-uuid-1", name: "My Org" },
      },
    },
    [CLAUDE_ROLES]: { body: { roles: [] } },
  });

describe("OAuth callback flows & security invariants", () => {
  it.effect(
    "completes Claude PKCE S256 flow keeping verifier server-side, writes credential, and wipes session secrets",
    () =>
      Effect.gen(function* () {
        yield* startClock;
        const h = makeOAuth(claudeUpstream());
        const started = yield* begin(h, "claude");
        const parts = query(started.url);

        expect(started.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(parts).toMatchObject({ code_challenge_method: "S256", state: started.state });

        const verifier = asString(h.table.get(started.state)?.data.code_verifier);
        expect(verifier).toHaveLength(128);
        expect(parts.code_challenge).toBe(yield* Effect.promise(() => s256(verifier)));
        expect(JSON.stringify(started)).not.toContain(verifier);

        const result = yield* h.run(
          h.service.callback({
            provider: "claude",
            state: started.state,
            code: "the-code#ignored-fragment",
            error: "",
          }),
        );

        assert.deepStrictEqual(result, { ok: true, outcome: "completed" });
        expect(h.requests[0]?.json()).toMatchObject({
          grant_type: "authorization_code",
          code: "the-code",
          code_verifier: verifier,
          state: started.state,
        });

        const { name, file } = onlyFile(h);
        expect(name).toBe("claude-4a1c555d-me@x.com.json");
        expect(file).toMatchObject({
          access_token: "sk-ant-oat-access",
          refresh_token: "sk-ant-ort-refresh",
          organization_uuid: "org-uuid-1",
          expired: iso(T0 + 28800_000),
        });
        expect(h.table.get(started.state)?.data).toEqual({});
      }),
  );

  it.effect(
    "rejects unknown/malformed state, missing code, provider mismatch, replays, and expired sessions",
    () =>
      Effect.gen(function* () {
        yield* startClock;
        const h = makeOAuth(claudeUpstream());
        const started = yield* begin(h, "claude");

        const call = (input: { provider?: string; state: string; code: string }) =>
          h.run(h.service.callback({ error: "", ...input }));

        expect(yield* call({ state: "f".repeat(32), code: "c" })).toMatchObject({
          ok: false,
          status: 404,
        });
        expect(yield* call({ state: "../etc", code: "c" })).toMatchObject({
          ok: false,
          status: 400,
        });
        expect(yield* call({ state: started.state, code: "" })).toMatchObject({
          ok: false,
          status: 400,
        });
        expect(yield* call({ state: started.state, code: "c", provider: "codex" })).toMatchObject({
          ok: false,
          status: 400,
          error: "provider does not match state",
        });
        expect(h.requests).toHaveLength(0);

        assert.deepStrictEqual(
          yield* call({ state: started.state, code: "c", provider: "anthropic" }),
          { ok: true, outcome: "completed" },
        );
        expect(yield* call({ state: started.state, code: "c" })).toMatchObject({
          ok: false,
          status: 409,
          error: "oauth flow is already completed",
        });

        // Callback window (5m) -> 409; session TTL (30m) -> 404.
        const late = yield* begin(h, "claude");
        yield* TestClock.adjust(CALLBACK_WINDOW_MS + 1);
        expect(yield* call({ state: late.state, code: "c" })).toMatchObject({
          ok: false,
          status: 409,
        });
        yield* TestClock.adjust(SESSION_TTL_MS + 1);
        expect(yield* call({ state: late.state, code: "c" })).toMatchObject({
          ok: false,
          status: 404,
        });
      }),
  );

  it.effect(
    "enforces busy-lease serialization, cancel race safety, and scrubbed token errors",
    () =>
      Effect.gen(function* () {
        yield* startClock;

        const busy = makeOAuth(claudeUpstream());
        const busyStart = yield* begin(busy, "claude");
        const session = busy.table.get(busyStart.state);

        if (session === undefined) throw new Error("missing session");
        busy.table.put({ ...session, busyUntil: T0 + 60_000 });
        expect(
          yield* busy.run(busy.service.callback({ state: busyStart.state, code: "c", error: "" })),
        ).toMatchObject({ ok: false, status: 409 });
        expect(busy.requests).toHaveLength(0);

        let cancelNow: (() => void) | undefined;

        const racing = makeOAuth((request) => {
          if (request.url.includes("/oauth/token")) cancelNow?.();

          return claudeUpstream()(request);
        });

        const raceStart = yield* begin(racing, "claude");
        cancelNow = () => racing.table.delete(raceStart.state);
        assert.deepStrictEqual(
          yield* racing.run(
            racing.service.callback({ state: raceStart.state, code: "c", error: "" }),
          ),
          { ok: true, outcome: "cancelled" },
        );
        expect(racing.files.size).toBe(0);

        const failing = makeOAuth(
          routes({
            [CLAUDE_TOKEN]: {
              status: 400,
              body: { error: "invalid_grant", secret: "s3cr3t-body" },
            },
          }),
        );

        const failStart = yield* begin(failing, "claude");
        assert.deepStrictEqual(
          yield* failing.run(
            failing.service.callback({ state: failStart.state, code: "bad", error: "" }),
          ),
          { ok: true, outcome: "failed" },
        );

        const status = yield* statusOf(failing, failStart.state);
        expect(status).toEqual({
          status: "error",
          error: "Failed to exchange authorization code for tokens",
        });
        expect(JSON.stringify(status)).not.toContain("s3cr3t-body");
        expect(failing.files.size).toBe(0);
      }),
  );

  it.effect(
    "merges same-org re-logins without touching another org and completes Codex PKCE with scrubbed errors",
    () =>
      Effect.gen(function* () {
        yield* startClock;

        const sameOrg: JsonObject = {
          type: "claude",
          email: "me@x.com",
          account_uuid: "acc-uuid-1",
          organization_uuid: "org-uuid-1",
          access_token: "old",
          priority: 7,
          disabled: true,
        };

        const h = makeOAuth(claudeUpstream(), { "claude-me@x.com.json": sameOrg });
        const first = yield* begin(h, "claude");
        yield* h.run(h.service.callback({ state: first.state, code: "c", error: "" }));
        expect(h.removed).toEqual(["claude-me@x.com.json"]);
        expect(h.files.get("claude-4a1c555d-me@x.com.json")).toMatchObject({
          access_token: "sk-ant-oat-access",
          priority: 7,
          disabled: true,
        });

        const otherOrg = makeOAuth(claudeUpstream(), {
          "claude-me@x.com.json": { ...sameOrg, organization_uuid: "another-org" },
        });

        const second = yield* begin(otherOrg, "claude");
        yield* otherOrg.run(
          otherOrg.service.callback({ state: second.state, code: "c", error: "" }),
        );
        expect(otherOrg.removed).toEqual([]);
        expect(otherOrg.files.size).toBe(2);

        const TOKEN = "POST https://auth.openai.com/oauth/token";

        const idToken = jwt({
          email: "dev@x.com",
          "https://api.openai.com/auth": {
            chatgpt_account_id: "acct-123",
            chatgpt_plan_type: "Plus",
          },
        });

        const codex = makeOAuth(
          routes({
            [TOKEN]: {
              body: {
                access_token: "codex-at",
                refresh_token: "codex-rt",
                id_token: idToken,
                expires_in: 3600,
              },
            },
          }),
        );

        const started = yield* begin(codex, "codex");
        const verifier = asString(codex.table.get(started.state)?.data.code_verifier);
        expect(query(started.url).code_challenge).toBe(yield* Effect.promise(() => s256(verifier)));
        yield* codex.run(
          codex.service.callback({
            provider: "codex",
            state: started.state,
            code: "abc",
            error: "",
          }),
        );
        expect(onlyFile(codex).name).toBe("codex-3abf465e-dev@x.com-plus.json");

        const badCodex = makeOAuth(
          routes({
            [TOKEN]: { status: 400, body: { error: "invalid_grant for the-pasted-code" } },
          }),
        );

        const badStart = yield* begin(badCodex, "codex");
        yield* badCodex.run(
          badCodex.service.callback({ state: badStart.state, code: "the-pasted-code", error: "" }),
        );
        const status = yield* statusOf(badCodex, badStart.state);
        expect(status.status).toBe("error");

        if (status.status === "error") expect(status.error).not.toContain("the-pasted-code");
      }),
  );
});
