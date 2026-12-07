// Bundled toolkit catalog integrity & managed OAuth secret-binding guard (#207, ADR 0036).
import { describe, expect, it } from "vite-plus/test";
import { type Additions, additionsOf, bundledAdditions } from "../../src/catalog/additions.ts";
import { buildCatalog, embeddedCatalog } from "../../src/catalog/catalog.ts";
import { managedAppsOf } from "../../src/catalog/managed-apps.ts";

const NO_ADDITIONS: Additions = {
  featured: [],
  services: [],
  corrections: [],
  managed_apps: {},
  tool_overrides: {},
};

describe("bundled toolkit catalog integrity", () => {
  it("decodes cleanly and resolves every featured service, correction, managed app, override, and addition", () => {
    const additions = bundledAdditions();
    const catalog = embeddedCatalog();

    const sources = (service: string) =>
      catalog.service(service)?.sources.map((source) => source.id) ?? [];

    expect(catalog.services.length).toBeGreaterThan(1000);

    for (const id of additions.featured) expect(catalog.service(id), id).toBeDefined();

    for (const { service, source } of additions.corrections)
      expect(sources(service), `${service}/${source}`).toContain(source);

    for (const service of Object.keys(additions.managed_apps))
      expect(catalog.service(service), service).toBeDefined();

    for (const key of Object.keys(additions.tool_overrides)) {
      const [service = "", source = ""] = key.split("/");

      expect(sources(service), key).toContain(source);
    }

    const bare = buildCatalog({ version: 1, data: [] }, additions, {});

    for (const service of additions.services) {
      expect(catalog.service(service.id), service.id).toBeDefined();
      expect(service.name, service.id).toBeDefined();
      expect(service.domain, service.id).toBeDefined();
      expect(bare.forDomain(service.domain ?? "")?.id, service.id).toBe(service.id);
    }
  });
});

describe("managed OAuth app secret bindings", () => {
  const additions = additionsOf({
    ...NO_ADDITIONS,
    managed_apps: {
      acme: {
        client_id: "cloud-acme",
        authorize_url: "https://acme.example.com/authorize",
        token_url: "https://acme.example.com/token",
        scopes: ["read"],
        secret: "TOOLKIT_OAUTH_ACME",
      },
    },
  });

  it("are available only on Commissary Cloud when the secret is bound and never match prototype keys", () => {
    const secret = { TOOLKIT_OAUTH_ACME: "acme-secret" };

    expect(
      managedAppsOf({ COMMISSARY_MODE: undefined, ...secret }, additions).app("acme", "t1"),
    ).toBeUndefined();
    expect(
      managedAppsOf({ COMMISSARY_MODE: "self-hosted", ...secret }, additions).app("acme", "t1"),
    ).toBeUndefined();
    const empty = { COMMISSARY_MODE: "cloud", TOOLKIT_OAUTH_ACME: "" };

    expect(managedAppsOf(empty, additions).app("acme", "t1")).toBeUndefined();

    const cloud = managedAppsOf({ COMMISSARY_MODE: "cloud", ...secret }, additions);

    expect(cloud.app("acme", "t1")).toMatchObject({
      toolkitId: "t1",
      clientId: "cloud-acme",
      clientSecret: "acme-secret",
    });
    expect(cloud.app("toString", "t1")).toBeUndefined();
    expect([cloud.has("acme"), cloud.has("toString")]).toEqual([true, false]);
  });

  it("refuse any secret binding outside TOOLKIT_OAUTH_*", () => {
    expect(() =>
      additionsOf({
        ...NO_ADDITIONS,
        managed_apps: {
          acme: {
            client_id: "x",
            authorize_url: "https://acme.example.com/authorize",
            token_url: "https://acme.example.com/token",
            secret: "SECRETS_KEY",
          },
        },
      }),
    ).toThrow();
  });
});
