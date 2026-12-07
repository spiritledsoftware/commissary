// Spend ledger & period-boundary invariants (issue #71, #199): limit stacking, private vs shared credential
// accounting, toolkit credentials, latest-resetting refusal selection, and DST/midnight-skipping period rollover.
import { describe, expect, it } from "vite-plus/test";
import { periodBounds, type SpendCaller, SpendLedger } from "../src/spend/index.ts";
import { limit, MemorySpendBook, USD } from "./support/spend.ts";

const at = (iso: string): number => Date.parse(iso);

const ledgerOf = (book: MemorySpendBook, teams: Record<string, ReadonlyArray<string>> = {}) =>
  new SpendLedger(book, (member) => teams[member] ?? []);

const spend = (
  ledger: SpendLedger,
  caller: SpendCaller,
  micros: number,
  now: number,
  credential: {
    readonly id: string;
    readonly shared: boolean;
    readonly kind?: "credential" | "toolkit_credential";
  } = {
    id: "cred-a",
    shared: true,
  },
) => ledger.charge(ledger.scopes(caller, credential), micros, now);

describe("SpendLedger", () => {
  it("stacks member, team, org, key, and credential limits and returns the latest-resetting blocker", () => {
    const book = new MemorySpendBook(
      [
        limit("member", "m1", "day", 2 * USD),
        limit("member", "m1", "month", 2 * USD),
        limit("team", "t1", "day", 3 * USD),
        limit("org", "", "month", 10 * USD),
        limit("credential", "cred-a", "day", 1 * USD),
        limit("key", "k1", "day", 10 * USD, "admin"),
        limit("key", "k1", "day", 1 * USD, "member"),
      ],
      { timeZone: "America/New_York", weekStart: "monday" },
    );

    const ledger = ledgerOf(book, { m1: ["t1"], m2: ["t1"] });
    const noon = at("2026-03-10T16:00:00Z");

    // 1 USD on cred-a exhausts both cred-a and member's k1 limit (tighter than admin's 10 USD).
    spend(ledger, { memberId: "m1", apiKeyId: "k1" }, 1 * USD, noon);
    expect(ledger.gate({ memberId: "m1", apiKeyId: "k1" }, noon)?.refuse?.kind).toBe("key");
    expect(ledger.gate({ memberId: "m2" }, noon)?.credentials.get("cred-a")).toEqual({
      kind: "credential",
      period: "day",
      resetsAt: at("2026-03-11T04:00:00Z"),
    });

    // Another 1 USD on m1 exhausts both day and month member limits; month resets later so it wins.
    spend(ledger, { memberId: "m1" }, 1 * USD, noon, { id: "cred-b", shared: true });
    expect(ledger.gate({ memberId: "m1" }, noon)?.sharedBlocked).toEqual({
      kind: "member",
      period: "month",
      resetsAt: at("2026-04-01T04:00:00Z"),
    });

    // Team t1 reaches 3 USD via m2, blocking m2 even though m2 has no member limit.
    spend(ledger, { memberId: "m2" }, 1 * USD, noon, { id: "cred-b", shared: true });
    expect(ledger.gate({ memberId: "m2" }, noon)?.sharedBlocked?.kind).toBe("team");
    expect(ledger.gate({ memberId: "m2" }, at("2026-03-11T04:00:00Z"))).toBeUndefined();
  });

  it("charges private credentials only to API key limits (never member/team/org) and ignores non-positive charges", () => {
    const book = new MemorySpendBook([
      limit("member", "m1", "day", 1 * USD),
      limit("team", "t1", "day", 1 * USD),
      limit("org", "", "day", 1 * USD),
      limit("key", "k1", "day", 2 * USD),
    ]);

    const ledger = ledgerOf(book, { m1: ["t1"] });
    const now = at("2026-03-10T12:00:00Z");
    const caller = { memberId: "m1", apiKeyId: "k1" };

    spend(ledger, caller, 0, now);
    spend(ledger, caller, -5 * USD, now);
    expect(ledger.gate(caller, now)).toBeUndefined();

    // Private credential traffic hits key limit only.
    spend(ledger, caller, 2 * USD, now, { id: "mine", shared: false });
    const gate = ledger.gate(caller, now);
    expect(gate?.refuse?.kind).toBe("key");
    expect(gate?.sharedBlocked).toBeUndefined();
    expect(ledger.gate({ memberId: "m1" }, now)).toBeUndefined();
  });

  it("enforces toolkit_credential limits separately from model credentials and exempts private toolkits from member limits", () => {
    const book = new MemorySpendBook([
      limit("toolkit_credential", "kit-1", "day", 1 * USD),
      limit("member", "m1", "month", 2 * USD),
      limit("key", "k1", "day", 1 * USD),
    ]);

    const ledger = ledgerOf(book);
    const now = at("2026-03-10T12:00:00Z");
    const kit1 = { id: "kit-1", shared: true, kind: "toolkit_credential" } as const;
    const kit2 = { id: "kit-2", shared: true, kind: "toolkit_credential" } as const;
    const mine = { id: "kit-1", shared: false, kind: "toolkit_credential" } as const;

    spend(ledger, { memberId: "m1" }, 1 * USD, now, kit1);
    expect(ledger.refusal({ memberId: "m1" }, kit1, now)?.kind).toBe("toolkit_credential");
    expect(ledger.refusal({ memberId: "m1" }, kit2, now)).toBeUndefined();

    spend(ledger, { memberId: "m1" }, 1 * USD, now, kit2);
    expect(ledger.refusal({ memberId: "m1" }, kit2, now)?.kind).toBe("member");
    // Private toolkit is unaffected by exhausted member limit, but still blocked by its own key limit.
    expect(ledger.refusal({ memberId: "m1", apiKeyId: "k1" }, mine, now)).toBeUndefined();
    spend(ledger, { memberId: "m1", apiKeyId: "k1" }, 1 * USD, now, mine);
    expect(ledger.refusal({ memberId: "m1", apiKeyId: "k1" }, mine, now)?.kind).toBe("key");
  });
});

describe("periodBounds DST and timezone boundaries", () => {
  it("handles 23h spring-forward, 25h fall-back, midnight-skipping DST (Havana), and non-UTC month/week boundaries contiguously", () => {
    const spring = periodBounds("day", at("2026-03-08T16:00:00Z"), "America/New_York", "monday");
    expect(spring).toEqual({ start: at("2026-03-08T05:00:00Z"), end: at("2026-03-09T04:00:00Z") });
    expect(spring.end - spring.start).toBe(23 * 3_600_000);

    const fall = periodBounds("day", at("2026-11-01T12:00:00Z"), "America/New_York", "monday");
    expect(fall).toEqual({ start: at("2026-11-01T04:00:00Z"), end: at("2026-11-02T05:00:00Z") });
    expect(fall.end - fall.start).toBe(25 * 3_600_000);

    // Havana 2025-03-09 skips 00:00 CST -> 01:00 CDT; next day starts exactly where this day ends.
    const havana = periodBounds("day", at("2025-03-09T12:00:00Z"), "America/Havana", "monday");
    expect(havana).toEqual({ start: at("2025-03-09T05:00:00Z"), end: at("2025-03-10T04:00:00Z") });
    expect(periodBounds("day", havana.end, "America/Havana", "monday").start).toBe(havana.end);

    // Non-UTC month rollover (Tokyo UTC+9) and week over DST.
    expect(periodBounds("month", at("2026-01-31T14:59:59Z"), "Asia/Tokyo", "monday")).toEqual({
      start: at("2025-12-31T15:00:00Z"),
      end: at("2026-01-31T15:00:00Z"),
    });
    expect(periodBounds("week", at("2026-03-08T16:00:00Z"), "America/New_York", "monday")).toEqual({
      start: at("2026-03-02T05:00:00Z"),
      end: at("2026-03-09T04:00:00Z"),
    });
  });
});
