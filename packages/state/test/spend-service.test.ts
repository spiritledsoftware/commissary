// SpendService authority invariants: a plain member may write only limits on their own API keys, and a viewer with no
// member id must not match a member-source API key limit whose key is absent from the directory (#543).
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";
import { OrgId } from "@commissary/core";
import { SpendService, SpendStore, type SpendDirectory } from "../src/spend/index.ts";

const USD = 1_000_000;

const directory: SpendDirectory = {
  members: () => [
    { id: "m1", email: "m1@example.com", teams: [] },
    { id: "m2", email: "m2@example.com", teams: [] },
  ],
  teams: () => [],
  teamsOf: () => [],
  keys: () => [{ id: "key-1", memberId: "m1", name: "Laptop", prefix: "sk-1" }],
  credentials: () => [],
};

const withService = async (body: (service: SpendService, store: SpendStore) => void) => {
  const org = OrgId.make(`spend-service-${crypto.randomUUID().slice(0, 8)}`);

  await runInDurableObject(env.CONTROL_PLANE.getByName(org), async (_instance, state) => {
    const store = new SpendStore(state.storage.sql, () => 1_000);
    const service = new SpendService(store, directory, () => 1_000);

    body(service, store);
  });
};

describe("SpendService", () => {
  it("refuses a non-admin viewer without a member id a gone member-key limit", async () => {
    await withService((service, store) => {
      const created = store.create(
        {
          kind: "key",
          subject: "gone-key",
          period: "day",
          amountMicros: 5 * USD,
          source: "member",
        },
        "m1",
      );

      if (!created.ok) throw new Error(created.message);
      const viewer = { admin: false };

      expect(
        service.update(viewer, created.value.id, created.value.revision, 2 * USD, "x"),
      ).toMatchObject({ ok: false, error: "forbidden" });
      expect(service.remove(viewer, created.value.id, created.value.revision)).toMatchObject({
        ok: false,
        error: "forbidden",
      });
    });
  });

  it("lets a member write their own key limit and refuses another member's", async () => {
    await withService((service, store) => {
      const created = store.create(
        {
          kind: "key",
          subject: "key-1",
          period: "day",
          amountMicros: 5 * USD,
          source: "member",
        },
        "m1",
      );

      if (!created.ok) throw new Error(created.message);
      expect(
        service.update({ admin: false, member: "m2" }, created.value.id, 1, 2 * USD, "x"),
      ).toMatchObject({ ok: false, error: "forbidden" });
      expect(
        service.update({ admin: false, member: "m1" }, created.value.id, 1, 2 * USD, "x"),
      ).toMatchObject({ ok: true });
      expect(service.remove({ admin: false, member: "m1" }, created.value.id, 2)).toMatchObject({
        ok: true,
      });
    });
  });
});
