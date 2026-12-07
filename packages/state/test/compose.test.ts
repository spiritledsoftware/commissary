// ControlPlane composition invariants (`composeControlPlane`): plain-data part RPC (`invokePart`), shared alarm
// multiplexing across parts & restarts, cascading org wipe, and cascading spend cleanup on member/team/key removal.
import { evictDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vite-plus/test";
import { OrgId } from "@commissary/core";
import { controlPlaneOf } from "../src/index.ts";
import {
  alarmOf,
  evictControlPlane,
  inObjectPart,
  runInControlPlane,
  tablesOf,
  USD,
} from "./testing.ts";

const OWNER = { role: "owner", sensitive: true } as const;

const HOUR_MS = 60 * 60_000;

const freshOrg = () => OrgId.make(`compose-${crypto.randomUUID().slice(0, 8)}`);

const fresh = () => controlPlaneOf(env, freshOrg());

describe("composed ControlPlane", () => {
  it("leaves no dangling RPC stub after part calls so evictDurableObject finishes immediately without manual disposal", async () => {
    const org = freshOrg();
    const raw = env.CONTROL_PLANE.getByName(org);
    const stub = controlPlaneOf(env, org);

    expect(await stub.dummy().add("no-leak")).toBe(1);
    // Holding the part accessor across calls or calling directly never opens a remote RpcTarget stub.
    const part = stub.dummy();
    expect(await part.addLater("still-no-leak")).toBe(2);
    await evictDurableObject(raw);

    expect(await stub.dummy().list()).toEqual(["no-leak", "still-no-leak"]);
  });

  it("refuses unknown parts and internal ControlPlanePart lifecycle methods over invokePart", async () => {
    const stub = fresh();
    const settled = async <T>(call: PromiseLike<T>): Promise<T> => await call;

    await expect(settled(stub.invokePart("missing", "add", []))).rejects.toThrow(
      'unknown ControlPlane part "missing"',
    );

    for (const internal of ["alarm", "wipe", "sealPlaintext", "memberLeft", "constructor"])
      await expect(settled(stub.invokePart("dummy", internal, []))).rejects.toThrow(
        `dummy.${internal} is not a ControlPlane part RPC method`,
      );
  });

  it("answers legacy direct part RPC calls during the expand-then-contract rollout", async () => {
    const org = freshOrg();
    const raw = env.CONTROL_PLANE.getByName(org);
    const stub = controlPlaneOf(env, org);

    interface LegacyRawStub {
      dummy(): Promise<Disposable & { add(value: string): Promise<number> }>;
    }

    // SAFETY: simulates an older deployed caller invoking the temporary expand-then-contract `ControlPlane.prototype.dummy`
    // RpcTarget accessor directly over RPC before the caller rolls over to `invokePart`.
    const legacy = raw as unknown as LegacyRawStub;

    {
      using part = await legacy.dummy();
      expect(await part.add("from-old-caller")).toBe(1);
    }

    await evictDurableObject(raw);
    expect(await stub.dummy().list()).toEqual(["from-old-caller"]);
  });

  it("cascades spend limits and counters on API key, team, and member removal without touching others", async () => {
    const stub = fresh();
    const admin = { admin: true } as const;
    const team = await stub.createTeam("eng");
    const a = await stub.addMember({ email: "a@example.com", role: "member" }, OWNER, "test");
    const b = await stub.addMember({ email: "b@example.com", role: "member" }, OWNER, "test");

    if (!team.ok || !a.ok || !b.ok) throw new Error("setup failed");
    await stub.addTeamMember(team.value.id, b.value.id);

    const key = await stub.createApiKey({ memberId: b.value.id, name: "ci" }, Date.now());

    if (!key.ok) throw new Error("key failed");

    for (const { kind, subject } of [
      { kind: "member", subject: a.value.id },
      { kind: "member", subject: b.value.id },
      { kind: "team", subject: team.value.id },
      { kind: "key", subject: key.value.record.id },
      { kind: "org", subject: "" },
    ] as const)
      await stub.createSpendLimit(
        admin,
        { kind, subject, period: "day", amountMicros: 10 * USD },
        "test",
      );

    await stub.dummy().chargeSpend({ memberId: a.value.id }, USD);
    await stub.dummy().chargeSpend({ memberId: b.value.id, apiKeyId: key.value.record.id }, USD);

    await stub.revokeApiKey(key.value.record.id, Date.now());
    await stub.deleteTeam(team.value.id);
    await stub.removeMember(a.value.id, OWNER);

    const expected = ["org:", `member:${b.value.id}`].toSorted();

    expect(
      (await stub.spendOverview(admin)).entries
        .map((entry) => `${entry.kind}:${entry.subject}`)
        .toSorted(),
    ).toEqual(expected);

    const counted = await runInControlPlane(stub, (_plane, state) =>
      state.storage.sql
        .exec<{ kind: string; subject: string }>(
          "SELECT DISTINCT subject_kind AS kind, subject_id AS subject FROM spend_counters",
        )
        .toArray()
        .map((row) => `${row.kind}:${row.subject}`)
        .toSorted(),
    );

    expect(counted).toEqual(expected);
  });

  it("wipes every part's tables and all org storage on wipeOrg", async () => {
    const stub = fresh();

    await stub.dummy().add("gone");
    await runInControlPlane(stub, async (plane) => {
      const wipes = [
        vi.spyOn(inObjectPart(plane, "dummy"), "wipe"),
        vi.spyOn(inObjectPart(plane, "other"), "wipe"),
      ];

      await plane.wipeOrg();

      for (const wipe of wipes) expect(wipe).toHaveBeenCalledOnce();
    });

    expect(await tablesOf(stub)).toEqual([]);
  });

  it("multiplexes one alarm across parts: runs only due parts, re-arms earliest next, and wakes all parts after eviction", async () => {
    const stub = fresh();
    const due = Date.now() - 1;
    const later = Date.now() + HOUR_MS;

    await stub.other().wakeAt(later);
    await stub.dummy().wakeAt(due);
    await runDurableObjectAlarm(stub);

    expect(await stub.dummy().ran()).toEqual([due]);
    expect(await stub.other().calls()).toEqual(["sealPlaintext"]);
    expect(await alarmOf(stub)).toBe(later);

    // After eviction, parts' in-memory next-wake cache is gone, so all parts are woken and the next alarm is preserved.
    const evicted = fresh();

    await evicted.dummy().wakeAt(later);
    await evictControlPlane(evicted);
    expect(await runDurableObjectAlarm(evicted)).toBe(true);
    expect(await evicted.dummy().calls()).toEqual(["sealPlaintext", "alarm"]);
    expect(await evicted.other().calls()).toEqual(["sealPlaintext", "alarm"]);
    expect(await alarmOf(evicted)).toBe(later);
  });
});
