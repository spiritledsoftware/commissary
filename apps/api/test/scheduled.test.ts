// API Worker cron runner: task/org isolation and fallback to global when the Platform registry is unreachable.
import { env } from "cloudflare:workers";
import { Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { CurrentOrg, GLOBAL_ORG, OrgId, type ScheduledTask } from "@commissary/core";
import { ModelsEnv } from "@commissary/models/api";
import { runScheduledTasks, type ScheduledServices } from "../src/scheduled.ts";

const ctx = {} as unknown as ExecutionContext;

describe("scheduled task runner", () => {
  it("runs deployment tasks once, org tasks per org, and isolates failures and defects", async () => {
    const log: string[] = [];
    const acme = OrgId.make("acme");
    const other = OrgId.make("other");

    const tasks: ScheduledTask<ScheduledServices>[] = [
      { name: "deploy", scope: "deployment", run: Effect.sync(() => void log.push("deploy")) },
      { name: "boom", scope: "deployment", run: Effect.fail(new Error("boom")) },
      { name: "defect", scope: "deployment", run: Effect.die("defect") },
      {
        name: "per-org",
        scope: "org",
        run: Effect.gen(function* () {
          const org = yield* CurrentOrg;

          if (org === acme) return yield* Effect.fail(new Error("acme down"));
          log.push(`per-org:${org}`);
        }),
      },
      {
        name: "after",
        scope: "org",
        run: Effect.gen(function* () {
          const bindings = yield* ModelsEnv;
          log.push(`after:${yield* CurrentOrg}:${bindings === env}`);
        }),
      },
    ];

    await runScheduledTasks(tasks, env, ctx, [acme, other]);
    expect(log).toEqual(["deploy", "per-org:other", "after:acme:true", "after:other:true"]);
  });

  it("falls back to global when the Platform registry is unreachable", async () => {
    const log: string[] = [];

    const down = {
      ...env,
      PLATFORM: {
        getByName: () => ({
          listOrgs: async () => {
            throw new Error("down");
          },
        }),
      },
    } as unknown as Env;

    const tasks: ScheduledTask<ScheduledServices>[] = [
      { name: "shared", scope: "deployment", run: Effect.sync(() => void log.push("shared")) },
      {
        name: "per-org",
        scope: "org",
        run: Effect.gen(function* () {
          log.push(`per-org:${yield* CurrentOrg}`);
        }),
      },
    ];

    await runScheduledTasks(tasks, down, ctx);
    expect(log).toEqual(["shared", `per-org:${GLOBAL_ORG}`]);
  });
});
