// SpendStore SQLite invariants: optimistic-concurrency revisions, member-vs-admin cap ceiling,
// period-scoped counter rollover, shared counter refcounting, and calendar-change counter reset.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";
import { OrgId } from "@commissary/core";
import { type SpendResult, SpendStore } from "../src/spend/index.ts";
import { USD } from "./support/spend.ts";

const withStore = async (body: (store: SpendStore) => void | Promise<void>) => {
  const org = OrgId.make(`spend-${crypto.randomUUID().slice(0, 8)}`);
  let tick = 1_000;

  await runInDurableObject(env.CONTROL_PLANE.getByName(org), async (_instance, state) => {
    await body(new SpendStore(state.storage.sql, () => (tick += 1)));
  });
};

const value = <A>(result: SpendResult<A>): A => {
  if (!result.ok) throw new Error(`expected ok: ${result.message}`);

  return result.value;
};

const KEY = { kind: "key", subject: "key-1", period: "day" } as const;

describe("SpendStore", () => {
  it("enforces revision concurrency, uniqueness per (subject, period, source), and caps member limits at the admin limit", async () => {
    await withStore((store) => {
      const admin = value(store.create({ ...KEY, amountMicros: 10 * USD, source: "admin" }, "a"));

      // Duplicate (subject, period, source) conflicts.
      expect(store.create({ ...KEY, amountMicros: 2 * USD, source: "admin" }, "a")).toMatchObject({
        ok: false,
        error: "conflict",
      });

      // Member limit cannot exceed admin limit on create or update.
      expect(store.create({ ...KEY, amountMicros: 11 * USD, source: "member" }, "m")).toMatchObject(
        { ok: false, error: "exceeds_admin_limit" },
      );

      const member = value(store.create({ ...KEY, amountMicros: 5 * USD, source: "member" }, "m"));
      expect(store.update(member.id, 1, 10 * USD + 1, "m")).toMatchObject({
        ok: false,
        error: "exceeds_admin_limit",
      });

      // Optimistic concurrency via revision on update and remove.
      const updated = value(store.update(admin.id, 1, 12 * USD, "a2"));
      expect(updated.revision).toBe(2);
      expect(store.update(admin.id, 1, 9 * USD, "stale")).toMatchObject({
        ok: false,
        error: "conflict",
      });
      expect(store.remove(admin.id, 1)).toMatchObject({ ok: false, error: "conflict" });
    });
  });

  it("accumulates counters per period, drops superseded periods for that scope only, and shares counters across admin/member limits", async () => {
    await withStore((store) => {
      const scope = { kind: "member", subject: "m1" } as const;

      store.charge(scope, "day", 100, 3);
      store.charge(scope, "day", 100, 4);
      store.charge(scope, "week", 100, 9);
      store.charge({ kind: "member", subject: "m2" }, "day", 100, 1);
      expect(store.spent(scope, "day", 100)).toBe(7);

      // Next day's charge drops yesterday's counter for m1/day only.
      store.charge(scope, "day", 200, 2);
      expect(store.spent(scope, "day", 200)).toBe(2);
      expect(store.spent(scope, "day", 100)).toBe(0);
      expect(store.spent(scope, "week", 100)).toBe(9);
      expect(store.spent({ kind: "member", subject: "m2" }, "day", 100)).toBe(1);

      // Shared counter between admin and member key limits survives removing one, drops on removing the last.
      const admin = value(store.create({ ...KEY, amountMicros: 10 * USD, source: "admin" }, "a"));
      const member = value(store.create({ ...KEY, amountMicros: 5 * USD, source: "member" }, "m"));

      store.charge({ kind: "key", subject: "key-1" }, "day", 0, 3 * USD);
      value(store.remove(member.id, 1));
      expect(store.spent({ kind: "key", subject: "key-1" }, "day", 0)).toBe(3 * USD);
      value(store.remove(admin.id, 1));
      expect(store.spent({ kind: "key", subject: "key-1" }, "day", 0)).toBe(0);
    });
  });

  it("wipes counters on calendar change so reverting never resurrects old spend, and forgets removed subjects", async () => {
    await withStore((store) => {
      const key = { kind: "key", subject: "key-1" } as const;

      value(store.create({ ...KEY, amountMicros: 10 * USD, source: "admin" }, "a"));
      value(
        store.create(
          { kind: "org", subject: "", period: "day", amountMicros: USD, source: "admin" },
          "a",
        ),
      );
      store.charge(key, "day", 1_000, 7);

      // Writing the same calendar keeps counters; changing resets them permanently.
      value(store.setSettings({ timeZone: "UTC", weekStart: "monday" }));
      expect(store.spent(key, "day", 1_000)).toBe(7);

      value(store.setSettings({ timeZone: "Asia/Tokyo" }));
      expect(store.spent(key, "day", 1_000)).toBe(0);

      store.charge(key, "day", 500, 3);
      value(store.setSettings({ timeZone: "UTC" }));
      expect(store.spent(key, "day", 500)).toBe(0);
      expect(store.spent(key, "day", 1_000)).toBe(0);

      // `forget` deletes limits and counters of the removed subject while leaving others intact.
      store.charge(key, "day", 0, 5);
      store.forget("key", "key-1");
      expect(store.limits().map((entry) => entry.kind)).toEqual(["org"]);
      expect(store.spent(key, "day", 0)).toBe(0);
    });
  });
});
