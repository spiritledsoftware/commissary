// Org-scoped KV and cache isolation invariants (ADR 0044).
import { describe, expect, it } from "vite-plus/test";
import { GLOBAL_ORG, type KvBinding, makeOrgCache, OrgId, orgKv } from "../src/index.ts";

const fakeKv = () => {
  const data = new Map<string, string>();

  const binding: KvBinding = {
    get: async (key) => data.get(key) ?? null,
    put: async (key, value) => {
      data.set(key, value);
    },
    delete: async (key) => {
      data.delete(key);
    },
    list: async ({ prefix = "", limit = 1000 }) => {
      const names = [...data.keys()].filter((name) => name.startsWith(prefix));

      return {
        keys: names.slice(0, limit).map((name) => ({ name })),
        list_complete: names.length <= limit,
      };
    },
  };

  return { data, binding };
};

const acme = OrgId.make("acme");

const beta = OrgId.make("beta");

describe("orgKv", () => {
  it("isolates org namespaces, pages deletion per org, and blocks global from reading org.-prefixed keys", async () => {
    const { data, binding } = fakeKv();

    data.set("registry/models-dev.json", "catalog");
    await orgKv(binding, GLOBAL_ORG).put("k", "global");

    for (let i = 0; i < 4; i += 1) await orgKv(binding, acme).put(`k${i}`, "acme");
    await orgKv(binding, beta).put("k0", "beta");

    // Global cannot reach another org's entry via an `org.` prefix.
    const global = orgKv(binding, GLOBAL_ORG);
    await expect(global.get("org.acme.k0")).rejects.toThrow("org.");
    await expect(global.put("org.acme.k0", "hijack")).rejects.toThrow("org.");
    await expect(global.delete("org.acme.k0")).rejects.toThrow("org.");

    // Paged deletion removes only acme's entries and never touches global or beta.
    expect(await orgKv(binding, acme).deletePage(3)).toEqual({ deleted: 3, complete: false });
    expect(await orgKv(binding, acme).deletePage(3)).toEqual({ deleted: 1, complete: true });
    expect(await orgKv(binding, GLOBAL_ORG).deletePage(3)).toEqual({ deleted: 0, complete: true });
    expect([...data.keys()].toSorted()).toEqual(["k", "org.beta.k0", "registry/models-dev.json"]);
  });
});

describe("makeOrgCache", () => {
  it("prevents global keys resembling org prefixes from colliding with org entries, and evicts oldest at capacity", () => {
    const cache = makeOrgCache<string>(2);

    cache.set(GLOBAL_ORG, "org.acme.x", "global");
    expect(cache.get(acme, "x")).toBeUndefined();

    cache.set(acme, "x", "acme");
    expect(cache.get(GLOBAL_ORG, "org.acme.x")).toBe("global");
    expect(cache.size).toBe(2);

    cache.set(beta, "y", "beta");
    expect(cache.get(GLOBAL_ORG, "org.acme.x")).toBeUndefined();
    expect(cache.size).toBe(2);
  });
});
