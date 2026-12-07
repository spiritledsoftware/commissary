// Spend limits in the real ControlPlane Durable Object: pick/report enforcement, viewer authorization & visibility,
// auth_index credential addressing, private-credential key billing, and member/team cleanup.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";
import type { Viewer } from "@commissary/auth";
import { OrgId } from "@commissary/core";
import { controlPlaneOf } from "@commissary/state";
import type { NewSpendLimit, SpendEntry } from "@commissary/state/spend";
import { USD } from "@commissary/state/testing";
import { FULL_ACCESS } from "../src/credentials/ownership.ts";
import { orgAuthIndexer } from "../src/management/auth-index.ts";
import { claudeFile } from "./support/control-plane.ts";

const OWNER = { role: "owner", sensitive: true } as const;

const REQUEST = { providers: ["claude"], model: "claude-sonnet-4-5" };

const freshOrg = async () => {
  const org = OrgId.make(`spend-${crypto.randomUUID().slice(0, 8)}`);
  const stub = controlPlaneOf(env, org);

  const member = async (email: string, role: "admin" | "member" = "member") => {
    const added = await stub.addMember({ email, role }, OWNER, "test");

    if (!added.ok) throw new Error(added.message);

    return added.value;
  };

  const admin = await member("admin@example.com", "admin");
  const alice = await member("alice@example.com");
  const bob = await member("bob@example.com");

  const key = async (owner: { readonly id: string }, name: string) => {
    const made = await stub.createApiKey({ memberId: owner.id, name }, Date.now());

    if (!made.ok) throw new Error(made.message);

    return made.value.record;
  };

  const create = async (viewer: Viewer, input: NewSpendLimit): Promise<SpendEntry> => {
    const made = await stub.createSpendLimit(viewer, input, "test@example.com");

    if (!made.ok) throw new Error(`${made.error}: ${made.message}`);

    return made.value;
  };

  const shared = async (name: string) => {
    expect(
      (await stub.models().importAuthFile(name, JSON.stringify(claudeFile()), {}, FULL_ACCESS)).ok,
    ).toBe(true);
  };

  return {
    org,
    stub,
    alice,
    bob,
    adminViewer: { member: admin.id, admin: true } as Viewer,
    aliceViewer: { member: alice.id, admin: false } as Viewer,
    bobViewer: { member: bob.id, admin: false } as Viewer,
    key,
    create,
    shared,
  };
};

describe("Spend limits in ControlPlane", () => {
  it("charges reported cost against the limit and refuses with 429 once reached without cooling other members", async () => {
    const { stub, adminViewer, alice, bob, create, shared } = await freshOrg();
    await shared("claude-a.json");
    await create(adminViewer, {
      kind: "member",
      subject: alice.id,
      period: "day",
      amountMicros: 3 * USD,
    });

    const first = await stub.models().pick({ ...REQUEST, memberId: alice.id });

    if (!first.ok) throw new Error(first.failure.code);
    expect(first.lease.spend).toEqual([{ kind: "member", subject: alice.id }]);
    await stub
      .models()
      .report(first.lease, { success: true, httpStatus: 200, costMicros: 3 * USD });

    expect((await stub.spendOverview(adminViewer)).entries.map((e) => e.spentMicros)).toEqual([
      3 * USD,
    ]);
    expect(await stub.models().pick({ ...REQUEST, memberId: alice.id })).toMatchObject({
      ok: false,
      failure: { code: "spend_limit_reached", httpStatus: 429, retryable: false },
    });
    expect((await stub.models().pick({ ...REQUEST, memberId: bob.id })).ok).toBe(true);
  });

  it("enforces member write restrictions, revision conflicts, and scoped visibility", async () => {
    const { stub, adminViewer, aliceViewer, bobViewer, alice, bob, key, create } = await freshOrg();
    const aliceKey = await key(alice, "laptop");
    const bobKey = await key(bob, "ci");
    const team = await stub.createTeam("Platform");

    if (!team.ok) throw new Error(team.message);
    await stub.addTeamMember(team.value.id, alice.id);

    const adminLimit = await create(adminViewer, {
      kind: "key",
      subject: aliceKey.id,
      period: "day",
      amountMicros: 10 * USD,
    });

    const own = await create(aliceViewer, {
      kind: "key",
      subject: aliceKey.id,
      period: "day",
      amountMicros: 4 * USD,
    });

    expect(await stub.updateSpendLimit(aliceViewer, own.id, 1, 11 * USD, "a")).toMatchObject({
      ok: false,
      error: "exceeds_admin_limit",
    });
    expect(
      await stub.createSpendLimit(
        aliceViewer,
        { kind: "key", subject: bobKey.id, period: "day", amountMicros: USD },
        "a",
      ),
    ).toMatchObject({ ok: false, error: "forbidden" });
    expect(await stub.updateSpendLimit(aliceViewer, adminLimit.id, 1, 99 * USD, "a")).toMatchObject(
      {
        ok: false,
        error: "forbidden",
      },
    );
    expect(await stub.updateSpendLimit(aliceViewer, own.id, 1, 3 * USD, "a")).toMatchObject({
      ok: true,
      value: { amountMicros: 3 * USD, revision: 2 },
    });
    expect(await stub.updateSpendLimit(aliceViewer, own.id, 1, USD, "a")).toMatchObject({
      ok: false,
      error: "conflict",
    });
    expect(await stub.removeSpendLimit(bobViewer, own.id, 2)).toMatchObject({
      ok: false,
      error: "forbidden",
    });
    expect(await stub.removeSpendLimit(aliceViewer, own.id, 2)).toMatchObject({ ok: true });

    // Visibility: alice sees only org/own-team/own-key limits, never bob's.
    await create(adminViewer, {
      kind: "org",
      subject: "",
      period: "month",
      amountMicros: 100 * USD,
    });
    await create(adminViewer, {
      kind: "team",
      subject: team.value.id,
      period: "week",
      amountMicros: 30 * USD,
    });
    await create(adminViewer, {
      kind: "member",
      subject: bob.id,
      period: "day",
      amountMicros: 5 * USD,
    });
    expect((await stub.spendOverview(aliceViewer)).entries.map((e) => e.kind)).toEqual([
      "org",
      "team",
      "key",
    ]);
    expect((await stub.spendOverview(adminViewer)).entries).toHaveLength(4);
  });

  it("addresses credentials by auth_index, enforces key limits on private credentials, and cleans up removed subjects", async () => {
    const { org, stub, adminViewer, alice, bob, key, create, shared } = await freshOrg();
    await shared("claude-a.json");
    const [credential] = await stub.models().listCredentials(FULL_ACCESS);
    const authIndex = orgAuthIndexer(env, org)(credential?.id ?? "");

    await create(adminViewer, {
      kind: "credential",
      subject: authIndex,
      period: "day",
      amountMicros: 0,
    });
    expect(JSON.stringify(await stub.spendOverview(adminViewer))).not.toContain("claude-a.json");
    expect(
      await stub.createSpendLimit(
        adminViewer,
        { kind: "credential", subject: "claude-a.json", period: "week", amountMicros: 1 },
        "a",
      ),
    ).toMatchObject({ ok: false, error: "subject_not_found" });
    expect((await stub.models().pick({ ...REQUEST, memberId: alice.id })).ok).toBe(false);

    const aliceKey = await key(alice, "laptop");
    await stub.setMembershipSettings({ privateCredentials: true });
    await stub
      .models()
      .importAuthFile(
        "claude-private.json",
        JSON.stringify(claudeFile()),
        { private: true },
        { member: alice.id, admin: false },
      );
    await create(adminViewer, {
      kind: "member",
      subject: alice.id,
      period: "day",
      amountMicros: 0,
    });
    await create(adminViewer, {
      kind: "key",
      subject: aliceKey.id,
      period: "day",
      amountMicros: 2 * USD,
    });

    const picked = await stub
      .models()
      .pick({ ...REQUEST, memberId: alice.id, apiKeyId: aliceKey.id });

    if (!picked.ok) throw new Error(picked.failure.code);
    expect(picked.lease.spend).toEqual([{ kind: "key", subject: aliceKey.id }]);
    await stub
      .models()
      .report(picked.lease, { success: true, httpStatus: 200, costMicros: 2 * USD });
    expect(
      await stub.models().pick({ ...REQUEST, memberId: alice.id, apiKeyId: aliceKey.id }),
    ).toMatchObject({ ok: false, failure: { code: "spend_limit_reached", httpStatus: 429 } });
    expect((await stub.models().pick({ ...REQUEST, memberId: alice.id })).ok).toBe(true);

    const team = await stub.createTeam("Platform");

    if (!team.ok) throw new Error(team.message);
    await create(adminViewer, {
      kind: "member",
      subject: bob.id,
      period: "day",
      amountMicros: USD,
    });
    await create(adminViewer, {
      kind: "team",
      subject: team.value.id,
      period: "day",
      amountMicros: USD,
    });
    expect((await stub.removeMember(alice.id, OWNER)).ok).toBe(true);
    expect((await stub.deleteTeam(team.value.id)).ok).toBe(true);
    expect((await stub.spendOverview(adminViewer)).entries.map((e) => e.kind)).toEqual([
      "member",
      "credential",
    ]);
  });
});
