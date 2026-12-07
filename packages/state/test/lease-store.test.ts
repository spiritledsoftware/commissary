// LeaseStore concurrency & token invariants on real Durable Object SQLite storage.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { assert, describe, expect, it } from "vite-plus/test";
import { LEASE_TTL_MS, LeaseStore } from "../src/index.ts";

const onFreshStorage = (body: (sql: SqlStorage) => void): Promise<void> =>
  runInDurableObject(env.CONTROL_PLANE.getByName(crypto.randomUUID()), (_instance, state) =>
    body(state.storage.sql),
  );

describe("LeaseStore", () => {
  it("enforces exclusive ownership, token-gated renewal/release, and TTL abandonment takeover", async () => {
    const clock = { now: 5_000_000 };

    await onFreshStorage((sql) => {
      const store = new LeaseStore(sql, () => clock.now);
      const taken = store.take("quota_sweep", "panel");

      assert(taken.ok);

      // Renewing extends ownership past a single TTL; wrong tokens cannot renew or release.
      for (let step = 0; step < 3; step += 1) {
        clock.now += LEASE_TTL_MS - 1_000;
        expect(store.renew(taken.lease.token)).toBe(true);
        expect(store.take("quota_sweep", "cron").ok).toBe(false);
      }

      expect(store.renew("someone-else")).toBe(false);
      store.release("someone-else");
      expect(store.current("quota_sweep")?.token).toBe(taken.lease.token);

      // Past TTL without renewal: abandoned and taken over; old token can no longer renew or release.
      clock.now += LEASE_TTL_MS;
      const next = store.take("quota_sweep", "cron");

      assert(next.ok);
      expect(store.renew(taken.lease.token)).toBe(false);
      store.release(taken.lease.token);
      expect(store.current("quota_sweep")?.token).toBe(next.lease.token);

      store.release(next.lease.token);
      expect(store.current("quota_sweep")).toBeUndefined();
    });
  });

  it("isolates leases by name and rejects invalid SQL identifier names", async () => {
    await onFreshStorage((sql) => {
      const store = new LeaseStore(sql);
      const sweep = store.take("quota_sweep", "cron");
      const refresh = store.take("catalog_refresh", "panel");

      assert(sweep.ok);
      assert(refresh.ok);

      store.release(sweep.lease.token);
      expect(store.current("quota_sweep")).toBeUndefined();
      expect(store.current("catalog_refresh")?.token).toBe(refresh.lease.token);
      expect(store.renew(sweep.lease.token)).toBe(false);
      expect(store.renew(refresh.lease.token)).toBe(true);

      for (const name of ["", "Quota", "x; DROP TABLE y", "1lease"])
        expect(() => store.take(name, "cron")).toThrow(/lease name/);
    });
  });
});
