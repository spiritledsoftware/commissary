// Spend limits in the credential pool: request-level 429 + local-midnight DST reset, stacked member/team/org
// scopes, shared-credential limit failover + retry planning, and private-credential bypass.
import { describe, expect, it } from "vite-plus/test";
import type { PickResult, ReportResult } from "../src/credentials/selection/types.ts";
import { SpendLedger } from "@commissary/state/spend";
import { makePool, TestNow } from "./support/pool.ts";
import { limit, MemorySpendBook, USD } from "@commissary/state/testing";

const config = (...names: ReadonlyArray<string>) => `
api-keys:
  openai-compatibility:${names
    .map(
      (name) => `
    - name: ${name}
      base-url: https://${name}.example/v1
      models: [{ name: m }]
      keys: [{ api-key: key-${name} }]`,
    )
    .join("")}
`;

const idOf = (harness: Awaited<ReturnType<typeof makePool>>, label: string): string => {
  const found = harness.pool.list().find((credential) => credential.label === label);

  if (found === undefined) throw new Error(`no credential labelled ${label}`);

  return found.id;
};

const at = (iso: string): number => Date.parse(iso);

const request = {
  providers: ["openai-compatible-a", "openai-compatible-b", "openai-compatible-p"],
  model: "m",
};

const success = (costMicros: number): ReportResult => ({
  success: true,
  httpStatus: 200,
  costMicros,
});

const picked = (result: PickResult) => {
  if (!result.ok) throw new Error(`pick failed: ${result.failure.code}`);

  return result;
};

const ledgerOf = (book: MemorySpendBook, teams: Record<string, ReadonlyArray<string>> = {}) =>
  new SpendLedger(book, (member) => teams[member] ?? []);

describe("Spend limits in the credential pool", () => {
  it("refuses with 429 + Retry-After without cooling credentials and resets at local midnight across DST", async () => {
    const book = new MemorySpendBook([limit("member", "m1", "day", 5 * USD)], {
      timeZone: "America/New_York",
    });

    // 2026-03-08 in New York is 23h long: 05:00Z (EST) to 04:00Z next day (EDT).
    const clock = new TestNow(at("2026-03-08T16:00:00Z"));
    const h = await makePool(config("a"), { clock, spend: ledgerOf(book) });
    const first = picked(h.pool.pick({ ...request, memberId: "m1" }));
    expect(first.lease.spend).toEqual([{ kind: "member", subject: "m1" }]);
    h.pool.report(first.lease, success(5 * USD));

    const refused = h.pool.pick({ ...request, memberId: "m1" });
    expect(refused).toMatchObject({
      ok: false,
      failure: {
        code: "spend_limit_reached",
        httpStatus: 429,
        retryable: false,
        retryAfterSeconds: 12 * 3600,
      },
    });
    expect(h.pool.list().every((c) => !c.unavailable && c.failed === 0)).toBe(true);
    expect(h.pool.pick({ ...request, memberId: "m2" }).ok).toBe(true);

    clock.value = at("2026-03-09T03:59:59Z");
    expect(h.pool.pick({ ...request, memberId: "m1" }).ok).toBe(false);
    clock.value = at("2026-03-09T04:00:00Z");
    expect(h.pool.pick({ ...request, memberId: "m1" }).ok).toBe(true);
  });

  it("stacks member, team, and org limits", async () => {
    const book = new MemorySpendBook([
      limit("member", "m1", "day", 10 * USD),
      limit("team", "t1", "day", 3 * USD),
      limit("org", "", "day", 4 * USD),
    ]);

    const h = await makePool(config("a"), {
      spend: ledgerOf(book, { m1: ["t1"], m2: ["t1"], m3: [] }),
    });

    h.pool.report(picked(h.pool.pick({ ...request, memberId: "m1" })).lease, success(2 * USD));
    h.pool.report(picked(h.pool.pick({ ...request, memberId: "m2" })).lease, success(1 * USD));

    // Team t1 exhausted (m1, m2 refused); m3 still served until org limit hits.
    expect(h.pool.pick({ ...request, memberId: "m1" })).toMatchObject({
      ok: false,
      failure: { code: "spend_limit_reached" },
    });
    expect(h.pool.pick({ ...request, memberId: "m2" }).ok).toBe(false);

    h.pool.report(picked(h.pool.pick({ ...request, memberId: "m3" })).lease, success(1 * USD));
    expect(h.pool.pick({ ...request, memberId: "m3" })).toMatchObject({
      ok: false,
      failure: { code: "spend_limit_reached" },
    });
  });

  it("skips a spent shared credential to failover, returns 503 + non-retrying plan when all are spent", async () => {
    const probe = await makePool(config("a", "b"));

    const book = new MemorySpendBook([
      limit("credential", idOf(probe, "a"), "day", 1 * USD),
      limit("credential", idOf(probe, "b"), "day", 1 * USD),
    ]);

    const clock = new TestNow(at("2026-03-10T12:00:00Z"));
    const h = await makePool(config("a", "b"), { clock, spend: ledgerOf(book) });

    const first = picked(h.pool.pick({ ...request, memberId: "m1" }));
    h.pool.report(first.lease, success(1 * USD));
    const second = picked(h.pool.pick({ ...request, memberId: "m1" }));
    expect(second.credential.id).not.toBe(first.credential.id);
    h.pool.report(second.lease, success(1 * USD));

    expect(h.pool.pick({ ...request, memberId: "m1" })).toMatchObject({
      ok: false,
      failure: { code: "auth_unavailable", httpStatus: 503, retryAfterSeconds: 12 * 3600 },
    });
    expect(
      h.pool.planRetry({
        providers: request.providers,
        model: "m",
        round: 0,
        requestRetry: 3,
        status: 503,
        maxWaitMs: 30_000,
        memberId: "m1",
      }),
    ).toEqual({ retry: false, retryAfterMs: 12 * 3_600_000 });

    clock.value = at("2026-03-11T00:00:00Z");
    expect(h.pool.pick({ ...request, memberId: "m1" }).ok).toBe(true);
  });

  it("blocks shared credentials at a member limit while allowing private credentials (charged to key only)", async () => {
    const book = new MemorySpendBook([
      limit("member", "m1", "day", 1 * USD),
      limit("key", "k1", "day", 10 * USD),
    ]);

    const clock = new TestNow(at("2026-03-10T12:00:00Z"));

    const h = await makePool(config("a"), {
      clock,
      spend: ledgerOf(book),
      privateConfigs: { m1: config("p") },
    });

    const caller = { ...request, memberId: "m1", apiKeyId: "k1" };
    h.pool.report(
      picked(h.pool.pick({ ...caller, pinnedAuthId: idOf(h, "a") })).lease,
      success(1 * USD),
    );

    const next = picked(h.pool.pick(caller));
    expect(next.credential.owner).toBe("m1");
    expect(next.lease.spend).toEqual([{ kind: "key", subject: "k1" }]);
    h.pool.report(next.lease, success(4 * USD));

    const day = at("2026-03-10T00:00:00Z");
    expect(book.spent({ kind: "member", subject: "m1" }, "day", day)).toBe(1 * USD);
    expect(book.spent({ kind: "key", subject: "k1" }, "day", day)).toBe(5 * USD);
    expect(h.pool.pick({ ...request, memberId: "m1", pinnedAuthId: idOf(h, "a") })).toMatchObject({
      ok: false,
      failure: { code: "spend_limit_reached" },
    });
  });
});
