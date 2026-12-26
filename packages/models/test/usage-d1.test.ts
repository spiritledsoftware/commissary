// Core D1 usage persistence invariants: waitUntil sink & error tolerance, idempotent writes without failure bodies,
// export queue exactly-once pop, keyset pagination + org/member/private isolation, tool-call & session separation,
// and org-scoped retention & deletion purge.
import { it as effectIt } from "@effect/vitest";
import { env } from "cloudflare:workers";
import { Effect, Layer, Logger, References } from "effect";
import { TestClock } from "effect/testing";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { WorkerExecutionContext, GLOBAL_ORG, OrgId } from "@commissary/core";
import { platformOf } from "@commissary/state";
import { insertSessionRecord, insertToolCallRecord } from "@commissary/tools/testing";
import { scheduledTasks } from "../src/scheduled-tasks.ts";
import {
  deleteOrgUsage,
  insertUsageRecord,
  listUsageRecords,
  popUsageQueue,
  pruneUsageRecords,
  resolveAuthIds,
  rowToPayload,
  summarizeUsage,
  type UsageRow,
  unpricedModels,
} from "../src/usage/d1.ts";
import { D1UsageSink } from "../src/usage/d1-sink.ts";
import { UsagePricing } from "../src/usage/pricing-service.ts";
import { pruneExpiredUsage } from "../src/usage/retention.ts";
import { UsageSink } from "../src/usage/sink.ts";
import { authIndexOf } from "./support/auth-index.ts";
import { envContext } from "./support/context.ts";
import { resetUsageDb, sampleRecord } from "./support/usage.ts";

const sink = D1UsageSink.pipe(Layer.provide(UsagePricing.none));

let db: D1Database;

beforeEach(async () => {
  db = await resetUsageDb();
});

const rows = async () =>
  (
    await db
      .prepare("SELECT * FROM usage_records ORDER BY requested_at, org_id, request_id")
      .all<UsageRow>()
  ).results;

const explain = async (sql: string, params: ReadonlyArray<unknown> = []): Promise<string[]> =>
  (
    await db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .bind(...params)
      .all<{ readonly detail: string }>()
  ).results.map((row) => row.detail);

describe("D1 usage sink & writes", () => {
  effectIt.effect(
    "persists via ctx.waitUntil, swallows D1 errors with warning, and writes failures idempotently without body",
    () =>
      Effect.gen(function* () {
        const pending: Array<Promise<unknown>> = [];

        // SAFETY: minimal ExecutionContext stub for waitUntil scheduling.
        const ctx = {
          waitUntil: (promise: Promise<unknown>) => void pending.push(promise),
        } as unknown as ExecutionContext;

        const record = sampleRecord({ stream: true, ttftMs: 40, reasoningEffort: "high" });

        yield* Effect.gen(function* () {
          yield* (yield* UsageSink).publish(record);
        }).pipe(
          Effect.provide(sink),
          Effect.provideContext(envContext(env)),
          Effect.provideService(WorkerExecutionContext, ctx),
        );

        yield* Effect.promise(() => Promise.all(pending));
        expect((yield* Effect.promise(rows))[0]).toMatchObject({
          request_id: record.requestId,
          stream: 1,
          ttft_ms: 40,
          acct_input_tokens: 100,
          acct_cache_read_tokens: 40,
        });

        const warnings: Array<{ message: unknown; annotations: Record<string, unknown> }> = [];

        const capture = Logger.layer([
          Logger.make((options) => {
            warnings.push({
              message: options.message,
              annotations: { ...options.fiber.getRef(References.CurrentLogAnnotations) },
            });
          }),
        ]);

        // SAFETY: stubbed D1 binding that always rejects to verify non-fatal logging.
        const broken = {
          ...env,
          USAGE: {
            prepare: () => ({ bind: () => ({ run: () => Promise.reject(new Error("D1 down")) }) }),
          },
        } as unknown as Cloudflare.Env;

        yield* Effect.gen(function* () {
          yield* (yield* UsageSink).publish(sampleRecord({ requestId: "broken-write" }));
        }).pipe(
          Effect.provide(Layer.merge(sink, capture)),
          Effect.provideContext(envContext(broken)),
          Effect.provideService(WorkerExecutionContext, ctx),
        );
        yield* Effect.promise(() => Promise.all(pending));
        expect(warnings).toEqual([
          {
            message: ["usage record write failed"],
            annotations: { requestId: "broken-write", error: "D1 down" },
          },
        ]);

        const failed = sampleRecord({
          requestId: "fail-1",
          failed: true,
          fail: { statusCode: 429, type: "rate_limit_error", code: "insufficient_quota" },
        });

        yield* Effect.promise(() => insertUsageRecord(db, failed));
        yield* Effect.promise(() => insertUsageRecord(db, failed));
        const stored = (yield* Effect.promise(rows)).filter((r) => r.request_id === "fail-1");
        expect(stored).toHaveLength(1);
        expect(stored[0]).toMatchObject({
          failed: 1,
          fail_status: 429,
          fail_type: "rate_limit_error",
          fail_code: "insufficient_quota",
          fail_body: null,
        });
        expect(rowToPayload(stored[0]!, authIndexOf).fail).toEqual({
          status_code: 429,
          type: "rate_limit_error",
          code: "insufficient_quota",
        });
      }),
  );
});

describe("D1 usage queries, isolation & export queue", () => {
  it("paginates newest-first with org/private isolation, pops export queue once, and resolves auth_index", async () => {
    const acme = OrgId.make("acme");
    const base = 1_700_000_000_000;

    await insertUsageRecord(
      db,
      sampleRecord({ requestId: "a", requestedAt: base, memberId: "m1" }),
    );
    await insertUsageRecord(
      db,
      sampleRecord({ requestId: "b", requestedAt: base + 1000, memberId: "m2" }),
    );
    await insertUsageRecord(
      db,
      sampleRecord({
        requestId: "priv-m1",
        requestedAt: base + 2000,
        memberId: "m1",
        private: true,
      }),
    );
    await insertUsageRecord(
      db,
      sampleRecord({ requestId: "other-org", requestedAt: base + 3000, orgId: acme }),
    );

    const page1 = await listUsageRecords(db, GLOBAL_ORG, { limit: 1 }, authIndexOf);
    expect(page1.rows.map((r) => r.request_id)).toEqual(["b"]);

    const page2 = await listUsageRecords(
      db,
      GLOBAL_ORG,
      { limit: 2, before: page1.nextBefore! },
      authIndexOf,
    );

    expect(page2.rows.map((r) => r.request_id)).toEqual(["a"]);
    expect(page2.nextBefore).toBeUndefined();

    expect(
      (await listUsageRecords(db, GLOBAL_ORG, { privateOf: "m1" }, authIndexOf)).rows.map(
        (r) => r.request_id,
      ),
    ).toEqual(["priv-m1", "b", "a"]);
    expect(
      (await listUsageRecords(db, GLOBAL_ORG, { privateOf: "m2" }, authIndexOf)).rows.map(
        (r) => r.request_id,
      ),
    ).toEqual(["b", "a"]);

    expect((await popUsageQueue(db, GLOBAL_ORG, 10, 9000)).map((r) => r.request_id)).toEqual([
      "a",
      "b",
    ]);
    expect(await popUsageQueue(db, GLOBAL_ORG, 10, 9500)).toEqual([]);

    // SAFETY: stubbed D1 that throws if touched on the live fast path.
    const noDb = {
      prepare: () => {
        throw new Error("D1 must not be read");
      },
    } as unknown as D1Database;

    await insertUsageRecord(db, sampleRecord({ requestId: "gone", authId: "gone.json" }));
    expect(
      await resolveAuthIds(
        noDb,
        GLOBAL_ORG,
        { authIndex: authIndexOf("live.json"), liveAuthId: "live.json" },
        authIndexOf,
      ),
    ).toEqual(["live.json"]);
    expect(
      await resolveAuthIds(db, GLOBAL_ORG, { authIndex: authIndexOf("gone.json") }, authIndexOf),
    ).toEqual(["gone.json"]);
  });

  it("separates tool calls from model reads/queue and counts session cost/time without incrementing requests", async () => {
    const acme = OrgId.make("acme-tools");
    await insertUsageRecord(
      db,
      sampleRecord({
        requestId: "m1",
        requestedAt: 1000,
        orgId: acme,
        model: "mystery",
        cost: { micros: 0, unpriced: true },
      }),
    );

    const toolBase = {
      orgId: acme,
      principalId: "key:k1",
      memberId: "alice",
      toolkitId: "tk_a",
      toolId: "tk_a:search",
      outcome: "success" as const,
      latencyMs: 7,
      requestBytes: 12,
      responseBytes: 34,
      approval: "none" as const,
    };

    await insertToolCallRecord(db, {
      ...toolBase,
      requestId: "t1",
      credential: "shared",
      private: false,
      requestedAt: 1500,
      costMicros: 1_000,
    });
    await insertToolCallRecord(db, {
      ...toolBase,
      requestId: "t-priv",
      credential: "private",
      private: true,
      requestedAt: 1700,
      costMicros: 500,
    });
    await insertSessionRecord(db, {
      sessionId: `bs_${"0".repeat(32)}`,
      orgId: acme,
      principalId: "key:k1",
      memberId: undefined,
      toolkitId: "tk_a",
      openedAt: 1600,
      browserMs: 90_000,
      costMicros: 2_250,
    });

    expect(
      (await listUsageRecords(db, acme, {}, authIndexOf)).rows.map((r) => r.request_id),
    ).toEqual(["m1"]);
    expect((await popUsageQueue(db, acme, 10, 9000)).map((r) => r.request_id)).toEqual(["m1"]);
    expect((await unpricedModels(db, acme, {}, authIndexOf)).map((m) => m.model)).toEqual([
      "mystery",
    ]);

    const toolSummary = await summarizeUsage(
      db,
      acme,
      { groupBy: "toolkit", area: "tools" },
      authIndexOf,
    );

    expect(toolSummary.totals).toMatchObject({
      requests: 1,
      cost_micros: 3_250,
      browser_ms: 90_000,
    });
    expect(
      (await listUsageRecords(db, acme, { area: "tools", privateOf: "alice" }, authIndexOf)).rows
        .map((r) => r.request_id)
        .includes("t-priv"),
    ).toBe(true);
  });
});

describe("D1 retention & org purge", () => {
  const day = 86_400_000;

  effectIt.effect(
    "prunes expired records per org retention policy and deletes an org cleanly without touching others",
    () =>
      Effect.gen(function* () {
        const monthOrg = OrgId.make(`ret-${crypto.randomUUID().slice(0, 8)}`);
        const foreverOrg = OrgId.make(`ret-${crypto.randomUUID().slice(0, 8)}`);
        const registry = platformOf(env);

        expect(
          (yield* Effect.promise(
            async () =>
              await registry.createOrg({ slug: monthOrg, name: monthOrg, id: monthOrg }, 1),
          )).ok,
        ).toBe(true);
        expect(
          (yield* Effect.promise(
            async () =>
              await registry.createOrg({ slug: foreverOrg, name: foreverOrg, id: foreverOrg }, 1),
          )).ok,
        ).toBe(true);
        yield* Effect.promise(async () => await registry.setUsageRetention(monthOrg, 30));
        yield* Effect.promise(async () => await registry.setUsageRetention(foreverOrg, null));

        const now = 1000 * day;
        yield* Effect.promise(() =>
          insertUsageRecord(
            db,
            sampleRecord({ requestId: "old", orgId: monthOrg, requestedAt: now - 31 * day }),
          ),
        );
        yield* Effect.promise(() =>
          insertUsageRecord(
            db,
            sampleRecord({ requestId: "recent", orgId: monthOrg, requestedAt: now - 29 * day }),
          ),
        );
        yield* Effect.promise(() =>
          insertUsageRecord(
            db,
            sampleRecord({ requestId: "forever", orgId: foreverOrg, requestedAt: now - 500 * day }),
          ),
        );

        yield* TestClock.setTime(now);
        const pruned = yield* pruneExpiredUsage.pipe(Effect.provideContext(envContext(env)));

        expect(pruned).toBe(1);
        expect((yield* Effect.promise(rows)).map((r) => r.request_id).toSorted()).toEqual([
          "forever",
          "recent",
        ]);
        expect(scheduledTasks.find((task) => task.name === "usage-retention")?.scope).toBe(
          "deployment",
        );
        expect(yield* Effect.promise(() => pruneUsageRecords(db, monthOrg, now))).toBe(1);
        expect(yield* Effect.promise(() => deleteOrgUsage(db, foreverOrg))).toMatchObject({
          removed: 1,
          complete: true,
        });
        expect(yield* Effect.promise(rows)).toEqual([]);
      }),
  );
});

describe("D1 usage schema indexes & query plans", () => {
  it("retains only the 5 org-scoped secondary indexes and keeps core read/delete queries indexed", async () => {
    const indexes = (
      await db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'usage_records' AND name NOT LIKE 'sqlite_autoindex_%' ORDER BY name",
        )
        .all<{ readonly name: string }>()
    ).results.map((row) => row.name);

    expect(indexes).toEqual([
      "usage_records_org",
      "usage_records_org_area",
      "usage_records_org_member",
      "usage_records_org_unexported_models",
      "usage_records_org_unpriced",
    ]);

    const plans = {
      listByOrgArea: await explain(
        "SELECT * FROM usage_records WHERE org_id = ?1 AND area = ?2 ORDER BY requested_at DESC, request_id DESC LIMIT 101",
        [GLOBAL_ORG, "models"],
      ),
      listByOrgModel: await explain(
        "SELECT * FROM usage_records WHERE org_id = ?1 AND area = ?2 AND model = ?3 AND requested_at >= ?4 ORDER BY requested_at DESC, request_id DESC LIMIT 101",
        [GLOBAL_ORG, "models", "gpt-5", 1_700_000_000_000],
      ),
      listByOrgAuth: await explain(
        "SELECT DISTINCT auth_id FROM usage_records WHERE org_id = ?1 AND area = ?2",
        [GLOBAL_ORG, "models"],
      ),
      listByOrgMember: await explain(
        "SELECT * FROM usage_records WHERE org_id = ?1 AND member_id = ?2 ORDER BY requested_at DESC, request_id DESC LIMIT 101",
        [GLOBAL_ORG, "m1"],
      ),
      popQueue: await explain(
        "SELECT * FROM usage_records WHERE org_id = ?1 AND exported_at IS NULL AND area = 'models' ORDER BY requested_at ASC, request_id ASC LIMIT 10",
        [GLOBAL_ORG],
      ),
      unpriced: await explain(
        "SELECT provider, model, COUNT(*) AS requests FROM usage_records WHERE org_id = ?1 AND area = ?2 AND unpriced = 1 GROUP BY provider, model",
        [GLOBAL_ORG, "models"],
      ),
      prune: await explain(
        "SELECT request_id FROM usage_records WHERE org_id = ?1 AND requested_at < ?2 ORDER BY requested_at ASC LIMIT 5000",
        [GLOBAL_ORG, 1_700_000_000_000],
      ),
      deleteOrg: await explain(
        "SELECT request_id FROM usage_records WHERE org_id = ?1 LIMIT 5000",
        [GLOBAL_ORG],
      ),
    };

    for (const [name, details] of Object.entries(plans)) {
      const joined = details.join(" | ");
      expect(joined, `${name} should use an org-scoped index`).toMatch(
        /USING (?:COVERING )?INDEX usage_records_org/,
      );
      expect(joined, `${name} must not full-scan usage_records`).not.toMatch(
        /\bSCAN usage_records\b/,
      );
    }
  });
});
