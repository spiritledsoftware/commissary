// The shared management contract (packages/contract) against the real handlers: the panel's generated client
// calls each management route group through the Access gate and must decode what they answer.
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { env } from "cloudflare:workers";
import { afterAll, beforeEach } from "vite-plus/test";
import { ManagementApi, scopedApiUrl } from "@commissary/contract/api";
import { ManagementError } from "@commissary/contract/errors";
import { UsageGroupBy } from "@commissary/contract/usage";
import {
  claudeFile,
  controlPlane,
  type Harness,
  isolatedPlatform,
  makeHarness,
  resetControlPlane,
} from "./support/management.ts";
import {
  CATALOG_KEYS,
  documentText,
  FULL_ACCESS,
  GROUP_BY,
  insertUsageRecord,
  type MockHandler,
  resetUsageDb,
  sampleRecord,
} from "@commissary/models/testing";

const harness = makeHarness();

let probeReply: MockHandler = () => ({ status: 599 });

const probing = makeHarness((request) => probeReply(request));

const withoutUsage = makeHarness(undefined, { USAGE: undefined as unknown as D1Database });

const orgsHarness = makeHarness(undefined, isolatedPlatform().bindings);

afterAll(async () => {
  await harness.dispose();
  await withoutUsage.dispose();
  await probing.dispose();
  await orgsHarness.dispose();
});

const fetchVia =
  (target: Harness): typeof fetch =>
  async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    return await target.call(`${url.pathname}${url.search}`, {
      method: request.method,
      headers: request.headers,
      ...(request.body === null ? {} : { body: await request.text() }),
    });
  };

const client = HttpApiClient.make(ManagementApi, { baseUrl: "https://commissary.test" });

const through = (target: Harness) =>
  Effect.provide(
    Layer.mergeAll(FetchHttpClient.layer, Layer.succeed(FetchHttpClient.Fetch, fetchVia(target))),
  );

beforeEach(async () => {
  await resetControlPlane();
  await resetUsageDb();
});

const seed = (name: string, extra: Record<string, unknown> = {}) =>
  Effect.promise(async () => {
    await controlPlane()
      .models()
      .importAuthFile(name, JSON.stringify(claudeFile(extra)), {}, FULL_ACCESS);
  });

describe("management contract", () => {
  it.effect("spend: decodes overview, create, update, conflict and remove", () =>
    Effect.gen(function* () {
      const api = yield* client;
      const empty = yield* api.spend.overview();
      assert.strictEqual(empty.limits.length, 0);

      const created = yield* api.spend.create({
        payload: { kind: "org", subject: "", period: "month", amount_micros: 50_000_000 },
      });

      assert.strictEqual(created.remaining_micros, 50_000_000);

      const updated = yield* api.spend.update({
        params: { id: created.id },
        headers: { "if-match": "1" },
        payload: { amount_micros: 75_000_000 },
      });

      assert.strictEqual(updated.revision, 2);

      const stale = yield* Effect.flip(
        api.spend.update({
          params: { id: created.id },
          headers: { "if-match": "1" },
          payload: { amount_micros: 1 },
        }),
      );

      assert.instanceOf(stale, ManagementError);
      assert.strictEqual(stale.error, "conflict");

      yield* api.spend.remove({ params: { id: created.id }, headers: { "if-match": "2" } });
      assert.strictEqual((yield* api.spend.overview()).limits.length, 0);
    }).pipe(through(harness)),
  );

  it.effect(
    "credentials: decodes upload, list, setDisabled, patchFields, resetCooldown, models and remove",
    () =>
      Effect.gen(function* () {
        const api = yield* client;

        yield* api.credentials.upload({
          query: { name: "up.json" },
          payload: JSON.stringify(claudeFile({ email: "up@x.com" })),
        });

        const listed = (yield* api.credentials.list()).files;
        assert.strictEqual(listed.length, 1);
        const entry = listed[0]!;
        assert.strictEqual(entry.name, "up.json");

        const off = yield* api.credentials.setDisabled({
          payload: { name: "up.json", disabled: true },
        });

        assert.strictEqual(off.disabled, true);

        yield* api.credentials.patchFields({
          payload: { name: "up.json", priority: 5, note: "primary" },
        });
        const patched = (yield* api.credentials.list()).files[0];
        assert.strictEqual(patched?.priority, 5);

        const reset = yield* api.credentials.resetCooldown({
          payload: { auth_index: entry.auth_index },
        });

        assert.strictEqual(reset.status, "ok");

        const { models } = yield* api.credentials.models({ query: { name: "up.json" } });
        assert.isArray(models);

        yield* api.credentials.remove({ query: { name: "up.json" } });
        assert.strictEqual((yield* api.credentials.list()).files.length, 0);

        const missing = yield* Effect.flip(api.credentials.remove({ query: { name: "up.json" } }));
        assert.instanceOf(missing, ManagementError);
        assert.strictEqual(missing.error, "auth file not found");
      }).pipe(through(harness)),
  );

  it.effect("usage: decodes summary, series, records, unpriced and ManagementError", () =>
    Effect.gen(function* () {
      yield* Effect.promise(async () => {
        const db = await resetUsageDb();
        await insertUsageRecord(
          db,
          sampleRecord({ requestId: "p", cost: { micros: 2_500, unpriced: false } }),
        );
        await insertUsageRecord(
          db,
          sampleRecord({
            requestId: "u",
            requestedAt: 1_700_000_001_000,
            model: "mystery",
            failed: true,
            cost: { micros: 0, unpriced: true },
          }),
        );
      });

      const api = yield* client;
      const since = 1_600_000_000_000;

      for (const groupBy of UsageGroupBy.literals) {
        const summary = yield* api.usage.summary({
          query: { group_by: groupBy, since, area: "all" },
        });

        assert.strictEqual(summary.totals.requests, 2);
      }

      const series = yield* api.usage.series({
        query: { since: 1_700_000_000_000 - 3_600_000, until: 1_700_000_000_000 + 3_600_000 },
      });

      assert.strictEqual(series.series[0]?.points[0]?.cost_micros, 2_500);

      const page = yield* api.usage.records({ query: { limit: 1 } });
      assert.strictEqual(page.records[0]?.request_id, "u");
      assert.isDefined(page.next_before);

      const unpriced = yield* api.usage.unpriced({ query: { since } });
      assert.strictEqual(unpriced.models[0]?.model, "mystery");
    }).pipe(through(harness)),
  );

  it("usage group keys match D1 summary", () => {
    assert.deepStrictEqual([...UsageGroupBy.literals], [...GROUP_BY]);
  });

  it.effect("decodes error bodies into ManagementError", () =>
    Effect.gen(function* () {
      const api = yield* client;
      const error = yield* Effect.flip(api.usage.summary({ query: {} }));
      assert.instanceOf(error, ManagementError);
      assert.strictEqual(error.error, "usage store unavailable");
    }).pipe(through(withoutUsage)),
  );

  it.effect("catalogs: decodes model catalog and toolkit catalog", () =>
    Effect.gen(function* () {
      probeReply = () => ({ status: 200, body: documentText() });
      yield* Effect.promise(() => env.CACHE.delete(CATALOG_KEYS.modelsDev));
      yield* Effect.promise(() => env.CACHE.delete(CATALOG_KEYS.status));

      const api = yield* client;
      const before = yield* api.catalog.status();
      assert.isFalse(before.stored);

      const refreshed = yield* api.catalog.refresh();
      assert.strictEqual(refreshed.status, "updated");

      const page = yield* api.toolkitCatalog.list({ query: { q: "linear", limit: 5 } });
      assert.include(
        page.services.map((service) => service.id),
        "linear",
      );

      const linear = yield* api.toolkitCatalog.service({ params: { id: "linear" } });
      assert.strictEqual(linear.domain, "linear.app");

      const lookup = yield* api.toolkitCatalog.lookup({ params: { domain: "linear.app" } });
      assert.strictEqual(lookup.service.id, "linear");
    }).pipe(through(probing)),
  );

  it.effect("routing: decodes models, aliases, exclusions and revision conflicts", () =>
    Effect.gen(function* () {
      yield* seed("claude-a.json");
      const api = yield* client;

      const saved = yield* api.routing.putAliases({
        params: { channel: "claude" },
        headers: { "if-match": "0" },
        payload: [{ name: "claude-sonnet-4-6", alias: "s46" }],
      });

      assert.strictEqual(saved.status, "ok");
      const after = yield* api.routing.models();
      assert.isDefined(after.models.find((model) => model.id === "s46"));

      const stale = yield* Effect.flip(
        api.routing.putAliases({
          params: { channel: "claude" },
          headers: { "if-match": "0" },
          payload: [{ name: "claude-opus-4-6", alias: "lost" }],
        }),
      );

      assert.instanceOf(stale, ManagementError);
      assert.strictEqual(stale.error, "conflict");

      const excluded = yield* api.routing.putExclusions({
        params: { channel: "claude" },
        headers: { "if-match": "0" },
        payload: ["claude-opus-*"],
      });

      yield* api.routing.deleteExclusions({
        params: { channel: "claude" },
        headers: { "if-match": `W/"${excluded.revision}"` },
      });
      assert.deepStrictEqual((yield* api.routing.models()).excluded, {});
    }).pipe(through(harness)),
  );

  it.effect("oauth: decodes start, status, cancel and callback errors", () =>
    Effect.gen(function* () {
      const api = yield* client;
      const started = yield* api.oauth.start({ query: { provider: "claude" } });
      assert.strictEqual(started.status, "ok");

      assert.deepStrictEqual(yield* api.oauth.status({ query: { state: started.state } }), {
        status: "wait",
      });
      assert.deepStrictEqual(yield* api.oauth.cancel({ query: { state: started.state } }), {
        status: "ok",
        cancelled: true,
      });

      const bad = yield* Effect.flip(
        api.oauth.callback({ payload: { provider: "claude", redirect_url: "http://" } }),
      );

      assert.instanceOf(bad, ManagementError);
      assert.strictEqual(bad.error, "invalid redirect_url");
    }).pipe(through(harness)),
  );

  it.effect(
    "providerKeys: lists redacted secrets, writes/deletes groups, and probes without echoing secrets",
    () =>
      Effect.gen(function* () {
        const SECRET = "sk-ant-AAAA1111";

        yield* Effect.promise(async () => {
          await controlPlane()
            .models()
            .importConfig(
              JSON.stringify({
                "api-keys": {
                  claude: [
                    {
                      name: "main",
                      "base-url": "https://api.anthropic.com",
                      headers: { "X-Api-Key": "hdr-secret-9876", "X-Team": "blue" },
                      keys: [{ "api-key": SECRET }],
                    },
                  ],
                },
              }),
              "test",
            );
        });

        const api = yield* client;
        const list = yield* api.providerKeys.list();
        const claude = list.families.claude[0]!;

        assert.strictEqual(claude.group.keys[0]?.key_preview, "[redacted]…1111");
        assert.notInclude(JSON.stringify(list), SECRET);
        assert.notInclude(JSON.stringify(list), "hdr-secret-9876");

        // Probe decodes models and never echoes secrets on upstream refusal.
        probeReply = () => ({
          body: { data: [{ id: "claude-sonnet", display_name: "Claude Sonnet" }] },
        });

        const ok = yield* api.providerKeys.probe({
          payload: { auth_index: claude.group.keys[0]!.auth_index! },
        });

        assert.strictEqual(ok.ok, true);
        assert.strictEqual(ok.models?.[0]?.id, "claude-sonnet");

        probeReply = () => ({ status: 401, body: { error: `invalid key ${SECRET}` } });

        const refused = yield* api.providerKeys.probe({
          payload: { auth_index: claude.group.keys[0]!.auth_index! },
        });

        assert.strictEqual(refused.ok, false);
        assert.notInclude(JSON.stringify(refused), SECRET);

        // Update and delete group.
        const updated = yield* api.providerKeys.putGroup({
          payload: {
            family: "claude",
            id: claude.id,
            revision: claude.revision,
            group: {
              "base-url": "https://api.anthropic.com",
              keys: [{ auth_index: claude.group.keys[0]!.auth_index!, priority: 5 }],
            },
          },
        });

        assert.isAbove(updated.revision, claude.revision);
        yield* api.providerKeys.deleteGroup({
          payload: { family: "claude", id: claude.id, revision: updated.revision },
        });
        assert.strictEqual((yield* api.providerKeys.list()).families.claude.length, 0);
      }).pipe(through(probing)),
  );

  it.effect("orgs: decodes me, list, create, rename and org-scoped client", () =>
    Effect.gen(function* () {
      const api = yield* client;
      const me = yield* api.orgs.me();
      assert.isTrue(me.platform_admin);

      const created = yield* api.orgs.create({
        payload: { slug: "contract-org", name: "Contract" },
      });

      assert.strictEqual(created.slug, "contract-org");

      const renamed = yield* api.orgs.update({
        params: { slug: "contract-org" },
        payload: { slug: "renamed-org", name: "Renamed" },
      });

      assert.strictEqual(renamed.id, created.id);

      const scoped = HttpApiClient.make(ManagementApi, {
        baseUrl: "https://commissary.test",
        transformClient: HttpClient.mapRequest(
          HttpClientRequest.updateUrl((url) => scopedApiUrl(url, "renamed-org")),
        ),
      });

      assert.deepStrictEqual((yield* (yield* scoped).credentials.list()).files, []);
    }).pipe(through(orgsHarness)),
  );

  it.effect("settings: decodes get, save, conflict and YAML import without leaking secrets", () =>
    Effect.gen(function* () {
      const api = yield* client;
      const view = yield* api.settings.get();

      const saved = yield* api.settings.save({
        payload: {
          revisions: view.revisions,
          patch: { routing: { strategy: "fill-first" } },
        },
      });

      assert.strictEqual((yield* api.settings.get()).values.routing.strategy, "fill-first");
      assert.isDefined(saved.revisions["routing.strategy"]);

      const stale = yield* Effect.flip(
        api.settings.save({
          payload: { revisions: view.revisions, patch: { routing: { strategy: "round-robin" } } },
        }),
      );

      assert.instanceOf(stale, ManagementError);
      assert.strictEqual(stale.error, "conflict");

      const imported = yield* api.settings.importConfig({
        payload:
          "routing:\n  strategy: fill-first\naccess:\n  api-keys: [client-key]\n" +
          "claude-api-key:\n  - api-key: sk-ant-contract-secret-4242\n",
      });

      assert.deepStrictEqual(imported.not_applied, ["access.api-keys"]);
      assert.notInclude(JSON.stringify(yield* api.settings.get()), "secret");
    }).pipe(through(harness)),
  );

  it("exposes no whole-config write, token-disclosing route, or GET /config* on ManagementApi", () => {
    const endpoints = Object.values(ManagementApi.groups).flatMap((group) =>
      Object.values(group.endpoints),
    );

    assert.isNotEmpty(endpoints);
    assert.deepStrictEqual(
      endpoints
        .filter((e) => e.method !== "GET" && /^\/(config|settings\/config)($|[./])/.test(e.path))
        .map((e) => e.path),
      [],
    );
    assert.deepStrictEqual(
      endpoints
        .filter((e) => /^\/(requests\/api-call|credentials\/download)/.test(e.path))
        .map((e) => e.path),
      [],
    );
    assert.deepStrictEqual(
      endpoints
        .filter((e) => e.method === "GET" && /^\/config($|[./])/.test(e.path))
        .map((e) => e.path),
      [],
    );
  });
});
