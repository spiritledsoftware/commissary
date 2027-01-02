// RefreshManager core invariants: alarm scheduling, concurrent dedupe, 401 rotation, three-way merge &
// re-login/delete races, transient/invalid_grant backoff, terminal revocation, 429 gating, and Vertex caching.
import { beforeAll, describe, expect, it } from "vite-plus/test";
import type { JsonObject } from "@commissary/json";
import type { RefreshResult } from "../src/credentials/refresh/index.ts";
import type { PickResult } from "../src/credentials/selection/types.ts";
import {
  makeFixture,
  T0,
  type Fixture,
  type MockHandler,
  type MockReply,
} from "./support/refresh.ts";
import { makeServiceAccount, type TestServiceAccount } from "./support/vertex.ts";

const MIN = 60_000;

const HOUR = 60 * MIN;

const iso = (ms: number) => new Date(ms).toISOString();

const CLAUDE_TOKEN = "https://platform.claude.com/v1/oauth/token";

const CLAUDE_PROFILE = "https://api.anthropic.com/api/oauth/profile";

const claudeFile = (extra: JsonObject = {}): JsonObject => ({
  type: "claude",
  email: "me@x.com",
  access_token: "at-1",
  refresh_token: "rt-1",
  expired: iso(T0 + HOUR),
  ...extra,
});

const claudeServer = (log: string[] = []): MockHandler => {
  let issued = 1;

  return (request) => {
    if (request.url === CLAUDE_PROFILE) return { status: 403, body: "no" };
    log.push(String(request.json().refresh_token));
    issued += 1;

    return {
      body: { access_token: `at-${issued}`, refresh_token: `rt-${issued}`, expires_in: 8 * 3600 },
    };
  };
};

const ok = (result: RefreshResult) => {
  if (!result.ok) throw new Error(`expected success, got ${result.error.code}`);

  return result;
};

const bad = (result: RefreshResult) => {
  if (result.ok) throw new Error("expected failure");

  return result;
};

const stored = (fixture: Fixture, id: string) => fixture.store.get(id)?.metadata ?? {};

const tokenCalls = (fixture: Fixture) =>
  fixture.http.requests.filter((request) => request.url === CLAUDE_TOKEN);

const gate = () => {
  let open!: () => void;

  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });

  return { promise, open };
};

const failing =
  (reply: MockReply): MockHandler =>
  (request) =>
    request.url === CLAUDE_PROFILE ? { status: 403 } : reply;

const makeGated = (extra: JsonObject = { prefix: "old" }, log: string[] = []) => {
  const entered = gate();
  const release = gate();
  const inner = claudeServer(log);

  const fixture = makeFixture(async (request) => {
    if (request.url === CLAUDE_TOKEN) {
      entered.open();
      await release.promise;
    }

    return inner(request);
  });

  fixture.add("claude-a.json", claudeFile(extra));

  return { fixture, entered, release, log };
};

describe("RefreshManager", () => {
  it("arms earliest due alarm, refreshes only due credentials on alarm, and dedupes concurrent callers", async () => {
    const alarmLog: string[] = [];
    const scheduled = makeFixture(claudeServer(alarmLog));
    scheduled.add("due.json", claudeFile({ refresh_token: "rt-due", expired: iso(T0 + 3 * HOUR) }));
    scheduled.add(
      "later.json",
      claudeFile({ refresh_token: "rt-later", expired: iso(T0 + 9 * HOUR) }),
    );
    scheduled.add("vertex.json", { type: "vertex", service_account: {}, project_id: "p" });

    expect(await scheduled.manager.rearm()).toBe(T0);
    expect(await scheduled.manager.onAlarm()).toEqual({ attempted: 1, succeeded: 1, failed: 0 });
    expect(alarmLog).toEqual(["rt-due"]);
    expect(scheduled.alarm.at).toBe(T0 + 4 * HOUR);

    const { fixture, entered, release, log } = makeGated({ expired: iso(T0 + HOUR) });

    const callers = [
      fixture.manager.runDue(),
      ...Array.from({ length: 5 }, () =>
        fixture.manager.refreshNow("claude-a.json", { rejectedAccessToken: "at-1" }),
      ),
      fixture.manager.refreshNow("claude-a.json"),
    ];

    await entered.promise;
    await Promise.resolve();
    release.open();
    const results = await Promise.all(callers);

    expect(log).toEqual(["rt-1"]);
    expect(tokenCalls(fixture)).toHaveLength(1);

    for (const result of results.slice(1) as RefreshResult[])
      expect(ok(result).credential.metadata).toMatchObject({
        access_token: "at-2",
        refresh_token: "rt-2",
      });

    expect(
      ok(await fixture.manager.refreshNow("claude-a.json", { rejectedAccessToken: "at-1" }))
        .refreshed,
    ).toBe(false);
    ok(await fixture.manager.refreshNow("claude-a.json", { rejectedAccessToken: "at-2" }));
    expect(log).toEqual(["rt-1", "rt-2"]);
  });

  it("preserves concurrent metadata edits (3-way merge), yields to re-login, and detects removal", async () => {
    const edited = makeGated();
    const pendingEdit = edited.fixture.manager.refreshNow("claude-a.json");
    await edited.entered.promise;
    edited.fixture.pool.commitRefresh("claude-a.json", {
      metadata: { ...stored(edited.fixture, "claude-a.json"), prefix: "team", disabled: true },
    });
    edited.release.open();
    ok(await pendingEdit);
    expect(stored(edited.fixture, "claude-a.json")).toMatchObject({
      access_token: "at-2",
      prefix: "team",
      disabled: true,
    });

    const relogin = makeGated();
    const pendingRelogin = relogin.fixture.manager.refreshNow("claude-a.json");
    await relogin.entered.promise;
    relogin.fixture.pool.upsert(
      "claude-a.json",
      claudeFile({ access_token: "fresh-login", refresh_token: "rt-login" }),
      { mergeExisting: true },
    );
    relogin.release.open();
    expect(ok(await pendingRelogin).refreshed).toBe(false);
    expect(stored(relogin.fixture, "claude-a.json")).toMatchObject({ access_token: "fresh-login" });

    const removed = makeGated();
    const pendingRemove = removed.fixture.manager.refreshNow("claude-a.json");
    await removed.entered.promise;
    removed.fixture.pool.remove("claude-a.json");
    removed.release.open();
    expect(bad(await pendingRemove).error.code).toBe("not_found");
  });

  it("backs off on transient/invalid_grant errors, gates 429 by Retry-After, and marks revoked tokens terminal", async () => {
    const transient = makeFixture(failing({ status: 500, body: "boom" }));
    transient.add("expired.json", claudeFile({ expired: iso(T0 - MIN) }));
    transient.add("valid.json", claudeFile({ expired: iso(T0 + 3 * HOUR) }));
    bad(await transient.manager.refreshNow("expired.json"));
    bad(await transient.manager.refreshNow("valid.json"));
    expect(transient.pool.refreshTarget("expired.json")?.state).toMatchObject({
      unavailable: true,
      nextRefreshAfter: T0 + 5 * MIN,
    });
    expect(transient.pool.refreshTarget("valid.json")?.state.unavailable).toBe(false);

    let grantFail = true;
    const inner = claudeServer();

    const exp = makeFixture((request) =>
      grantFail && request.url === CLAUDE_TOKEN
        ? { status: 400, body: '{"error":"invalid_grant"}' }
        : inner(request),
    );

    exp.add("claude-a.json", claudeFile({ expired: iso(T0 - MIN) }));
    const delays: number[] = [];

    for (let i = 0; i < 3; i++) {
      await exp.manager.refreshNow("claude-a.json");
      const next = exp.pool.refreshTarget("claude-a.json")?.state.nextRefreshAfter ?? 0;
      delays.push((next - exp.clock.now) / MIN);
      exp.clock.now = next;
    }

    expect(delays).toEqual([1, 2, 4]);
    grantFail = false;
    ok(await exp.manager.refreshNow("claude-a.json"));
    expect(exp.pool.refreshTarget("claude-a.json")?.state.refreshFailures).toBe(0);

    // Claude 429 blocks further refresh calls for Retry-After without hitting upstream.
    const rateLimited = makeFixture(
      failing({ status: 429, body: "slow", headers: { "retry-after": "30" } }),
    );

    rateLimited.add("claude-a.json", claudeFile({ expired: iso(T0 - MIN) }));
    expect(bad(await rateLimited.manager.refreshNow("claude-a.json")).error.retryAfterMs).toBe(
      30_000,
    );
    rateLimited.clock.now = T0 + 10_000;
    expect(bad(await rateLimited.manager.refreshNow("claude-a.json")).error.retryAfterMs).toBe(
      20_000,
    );
    expect(tokenCalls(rateLimited)).toHaveLength(1);

    // Rejected token + invalid_grant is terminal until re-login.
    const revoked = makeFixture(failing({ status: 400, body: '{"error":"invalid_grant"}' }));
    revoked.add("claude-a.json", claudeFile());

    const result = bad(
      await revoked.manager.refreshNow("claude-a.json", { rejectedAccessToken: "at-1" }),
    );

    expect(result.terminal).toBe(true);
    expect(result.error.code).toBe("unauthorized");
    expect(revoked.alarm.at).toBeUndefined();
    const calls = revoked.http.requests.length;
    expect(bad(await revoked.manager.refreshNow("claude-a.json")).error.code).toBe("unauthorized");
    expect(revoked.http.requests.length).toBe(calls);
    revoked.pool.upsert(
      "claude-a.json",
      claudeFile({ access_token: "new", refresh_token: "rt-new" }),
      {
        mergeExisting: true,
      },
    );
    expect(revoked.pool.refreshTarget("claude-a.json")?.state.unavailable).toBe(false);
  });

  describe("on-demand Vertex token minting", () => {
    let sa: TestServiceAccount;

    beforeAll(async () => {
      sa = await makeServiceAccount();
    });

    it("dedupes concurrent mints, caches in memory until exp - 60s, and exposes cached token in pick", async () => {
      let minted = 0;
      const entered = gate();
      const release = gate();

      const vertex = makeFixture(async () => {
        minted += 1;

        if (minted === 1) {
          entered.open();
          await release.promise;
        }

        return { body: { access_token: `ya29.${minted}`, expires_in: 3600 } };
      });

      vertex.add("vertex-a.json", {
        type: "vertex",
        project_id: "proj-1",
        email: "sa@proj-1.iam.gserviceaccount.com",
        service_account: sa.account(sa.pem.pkcs1),
      });

      const pending = Array.from({ length: 4 }, () => vertex.manager.ensureFresh("vertex-a.json"));
      await entered.promise;
      await Promise.resolve();
      release.open();
      const results = await Promise.all(pending);

      expect(minted).toBe(1);
      expect(results.every((r) => ok(r).credential.metadata.access_token === "ya29.1")).toBe(true);
      expect(stored(vertex, "vertex-a.json")).not.toHaveProperty("access_token");

      const pick: PickResult = vertex.pool.pick({ providers: ["vertex"], model: "gemini-2.5-pro" });

      if (!pick.ok) throw new Error(pick.failure.code);
      expect(pick.credential.metadata.access_token).toBe("ya29.1");

      vertex.clock.now = T0 + HOUR - 60_000;
      expect(
        ok(await vertex.manager.ensureFresh("vertex-a.json")).credential.metadata.access_token,
      ).toBe("ya29.2");
    });

    it("does not join or overwrite a Vertex mint when the credential is replaced in flight", async () => {
      let minted = 0;
      const firstEntered = gate();
      const firstRelease = gate();

      const vertex = makeFixture(async () => {
        minted += 1;
        const n = minted;

        if (n === 1) {
          firstEntered.open();
          await firstRelease.promise;
        }

        return { body: { access_token: `ya29.${n}`, expires_in: 3600 } };
      });

      const cred = (email: string) => ({
        type: "vertex",
        project_id: "proj-1",
        email,
        service_account: { ...sa.account(sa.pem.pkcs1), client_email: email },
      });

      vertex.add("vertex-a.json", cred("sa1@proj-1.iam.gserviceaccount.com"));

      const firstMint = vertex.manager.ensureFresh("vertex-a.json");
      await firstEntered.promise;

      // Replace the credential while mint #1 is still in flight.
      vertex.clock.now = T0 + 1_000;
      vertex.pool.upsert("vertex-a.json", cred("sa2@proj-1.iam.gserviceaccount.com"), {
        mergeExisting: false,
      });

      // Second caller must start a fresh mint for the replacement instead of joining mint #1.
      const secondResult = ok(await vertex.manager.ensureFresh("vertex-a.json"));
      expect(secondResult.credential.metadata.access_token).toBe("ya29.2");
      expect(minted).toBe(2);

      // Releasing stale mint #1 afterwards must not overwrite the cache entry for the replacement.
      firstRelease.open();
      expect(ok(await firstMint).credential.metadata.access_token).toBe("ya29.1");

      const cached = ok(await vertex.manager.ensureFresh("vertex-a.json"));
      expect(cached.refreshed).toBe(false);
      expect(cached.credential.metadata.access_token).toBe("ya29.2");
      expect(minted).toBe(2);
    });
  });
});
