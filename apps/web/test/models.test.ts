// Optimistic-concurrency rebase for channel model rules (src/lib/models.ts): re-applying rule edits to the
// latest config after a 409 without clobbering concurrent changes.
import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { ManagementError } from "@commissary/contract/errors";
import type { RoutingModels } from "@commissary/contract/routing";
import { planRuleChange, type RuleWrite, saveRuleChange } from "../src/lib/models.ts";

const NOW = Date.parse("2026-10-11T12:00:00Z");

const view = (overrides: Partial<RoutingModels> = {}): RoutingModels => ({
  observed_at: new Date(NOW).toISOString(),
  config_version: 5,
  revisions: { aliases: { claude: 5 }, exclusions: { claude: 2 } },
  force_model_prefix: false,
  channels: [{ channel: "claude", accounts: 2 }],
  aliases: {},
  excluded: {},
  models: [],
  ...overrides,
});

describe("planRuleChange", () => {
  const opus = { name: "claude-opus-4-5", alias: "opus" };
  const sonnet = { name: "claude-sonnet-4-5", alias: "sonnet", fork: true };

  it("re-applies to a newer list: done already is nothing to do, the same entry changed is a conflict", () => {
    // Someone else added the same alias: nothing to do.
    expect(
      planRuleChange(view({ aliases: { claude: [opus] } }), {
        rule: "aliases",
        channel: "claude",
        op: "add",
        entry: opus,
      }),
    ).toEqual({ kind: "none" });
    // The alias now names another model.
    expect(
      planRuleChange(view({ aliases: { claude: [{ ...opus, name: "claude-opus-4-1" }] } }), {
        rule: "aliases",
        channel: "claude",
        op: "add",
        entry: opus,
      }),
    ).toEqual({ kind: "conflict" });
    // Removed already.
    expect(
      planRuleChange(view(), { rule: "aliases", channel: "claude", op: "remove", entry: opus }),
    ).toEqual({ kind: "none" });
    // Edited meanwhile.
    expect(
      planRuleChange(view({ aliases: { claude: [{ ...opus, fork: true }] } }), {
        rule: "aliases",
        channel: "claude",
        op: "remove",
        entry: opus,
      }),
    ).toEqual({ kind: "conflict" });
    expect(
      planRuleChange(view({ aliases: { claude: [{ ...opus, fork: true }] } }), {
        rule: "aliases",
        channel: "claude",
        op: "replace",
        from: opus,
        to: { ...opus, alias: "big" },
      }),
    ).toEqual({ kind: "conflict" });
    // The new alias was taken meanwhile by another entry.
    expect(
      planRuleChange(view({ aliases: { claude: [opus, { name: "x", alias: "big" }] } }), {
        rule: "aliases",
        channel: "claude",
        op: "replace",
        from: opus,
        to: { ...opus, alias: "big" },
      }),
    ).toEqual({ kind: "conflict" });
    // Another edit elsewhere in the list is kept.
    expect(
      planRuleChange(view({ aliases: { claude: [opus, sonnet] } }), {
        rule: "aliases",
        channel: "claude",
        op: "remove",
        entry: opus,
      }),
    ).toEqual({ kind: "write", write: { kind: "put-aliases", channel: "claude", body: [sonnet] } });
    expect(
      planRuleChange(view(), { rule: "excluded", channel: "claude", op: "remove", pattern: "x" }),
    ).toEqual({ kind: "none" });
  });
});

describe("saveRuleChange", () => {
  const opus = { name: "claude-opus-4-5", alias: "opus" };
  const sonnet = { name: "claude-sonnet-4-5", alias: "sonnet" };
  const change = { rule: "aliases", channel: "claude", op: "add", entry: sonnet } as const;

  /** The revision of the entry a write touches in `latest` (what the server compares `If-Match` with). */
  const current = (latest: RoutingModels, write: RuleWrite): number => {
    const aliases = write.kind === "put-aliases" || write.kind === "delete-aliases";

    return (aliases ? latest.revisions.aliases : latest.revisions.exclusions)[write.channel] ?? 0;
  };

  /** A fake server: refuses writes whose revision is not the entry's in `latest`, answers reads with `latest`. */
  const server = (latest: RoutingModels, refuseAll = false) => {
    const writes: Array<readonly [RuleWrite, number]> = [];

    return {
      writes,
      io: {
        read: Effect.succeed(latest),
        write: (write: RuleWrite, revision: number) => {
          writes.push([write, revision]);

          return refuseAll || revision !== current(latest, write)
            ? Effect.fail(new ManagementError({ error: "conflict" }))
            : Effect.succeed({ status: "ok" as const, version: 100, revision: revision + 1 });
        },
      },
    };
  };

  it.effect("saves against the page's view with the channel's alias revision", () =>
    Effect.gen(function* () {
      const base = view({ aliases: { claude: [opus] } });
      const fake = server(base);

      expect(yield* saveRuleChange(change, base, fake.io)).toBe("saved");
      expect(fake.writes).toEqual([
        [{ kind: "put-aliases", channel: "claude", body: [opus, sonnet] }, 5],
      ]);
    }),
  );

  it.effect(
    "sends the exclusion revision for an exclusion edit, and 0 for a channel without rules",
    () =>
      Effect.gen(function* () {
        const base = view({ excluded: { claude: ["claude-3*"] } });
        const fake = server(base);

        yield* saveRuleChange(
          { rule: "excluded", channel: "claude", op: "add", pattern: "claude-2*" },
          base,
          fake.io,
        );

        yield* saveRuleChange(
          { rule: "excluded", channel: "codex", op: "add", pattern: "gpt-3*" },
          base,
          fake.io,
        );

        yield* saveRuleChange(
          { rule: "aliases", channel: "codex", op: "add", entry: opus },
          base,
          fake.io,
        );

        expect(fake.writes).toEqual([
          [{ kind: "put-excluded", channel: "claude", body: ["claude-3*", "claude-2*"] }, 2],
          [{ kind: "put-excluded", channel: "codex", body: ["gpt-3*"] }, 0],
          [{ kind: "put-aliases", channel: "codex", body: [opus] }, 0],
        ]);
      }),
  );

  it.effect(
    "re-reads after a 409 and applies the same change to the latest list and revision",
    () =>
      Effect.gen(function* () {
        const base = view({ aliases: { claude: [opus] } });
        const other = { name: "claude-haiku-4-5", alias: "haiku" };

        const fake = server(
          view({
            revisions: { aliases: { claude: 9 }, exclusions: {} },
            aliases: { claude: [opus, other] },
          }),
        );

        expect(yield* saveRuleChange(change, base, fake.io)).toBe("saved");
        expect(fake.writes.map(([write, revision]) => [write, revision])).toEqual([
          [{ kind: "put-aliases", channel: "claude", body: [opus, sonnet] }, 5],
          [{ kind: "put-aliases", channel: "claude", body: [opus, other, sonnet] }, 9],
        ]);
      }),
  );

  it.effect(
    "fails with conflict when the same entry changed meanwhile, without writing again",
    () =>
      Effect.gen(function* () {
        const base = view({ aliases: { claude: [opus] } });

        const fake = server(
          view({
            revisions: { aliases: { claude: 9 }, exclusions: {} },
            aliases: { claude: [{ ...sonnet, fork: true }] },
          }),
        );

        const exit = yield* Effect.exit(saveRuleChange(change, base, fake.io));

        expect(exit).toStrictEqual(Exit.fail(new ManagementError({ error: "conflict" })));
        expect(fake.writes).toHaveLength(1);
      }),
  );

  it.effect("retries only once", () =>
    Effect.gen(function* () {
      const base = view({ aliases: { claude: [opus] } });

      const fake = server(
        view({
          revisions: { aliases: { claude: 9 }, exclusions: {} },
          aliases: { claude: [opus] },
        }),
        true,
      );

      const exit = yield* Effect.exit(saveRuleChange(change, base, fake.io));

      expect(Exit.isFailure(exit)).toBe(true);
      expect(fake.writes).toHaveLength(2);
    }),
  );

  it.effect("treats a list another edit already deleted as deleted", () =>
    Effect.gen(function* () {
      const base = view({ excluded: { claude: ["claude-3*"] } });

      const io = {
        read: Effect.succeed(base),
        write: () => Effect.fail(new ManagementError({ error: "not_found" })),
      };

      expect(
        yield* saveRuleChange(
          { rule: "excluded", channel: "claude", op: "remove", pattern: "claude-3*" },
          base,
          io,
        ),
      ).toBe("saved");
    }),
  );

  it.effect("does nothing when the list already holds the change", () =>
    Effect.gen(function* () {
      const base = view({ aliases: { claude: [opus, sonnet] } });
      const fake = server(base);

      expect(yield* saveRuleChange(change, base, fake.io)).toBe("unchanged");
      expect(fake.writes).toEqual([]);
    }),
  );
});
