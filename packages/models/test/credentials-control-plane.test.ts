// ControlPlane credential SQLite/DO invariants: redaction on list vs pick snapshot, eviction persistence,
// concurrent pick serialization, credentialVersion bump / stale report discard, and expired OAuth exclusion.
import { FULL_ACCESS } from "../src/credentials/ownership.ts";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";
import { controlPlaneStub } from "@commissary/state";
import { evictControlPlane } from "@commissary/state/testing";
import type { PickResult } from "../src/credentials/selection/types.ts";

const plane = (name: string = crypto.randomUUID()) =>
  controlPlaneStub(env.CONTROL_PLANE.getByName(name));

const claudeFile = (extra: Record<string, unknown> = {}) => ({
  type: "claude",
  email: "me@x.com",
  access_token: "sk-ant-oat-secret-access",
  refresh_token: "secret-refresh",
  expired: "2999-01-01T00:00:00Z",
  ...extra,
});

const picked = (result: PickResult) => {
  if (!result.ok) throw new Error(`pick failed: ${result.failure.code}`);

  return result;
};

describe("ControlPlane credentials (Workers pool)", () => {
  it("lists auth files redacted while pick returns the full snapshot", async () => {
    const stub = plane();
    await stub
      .models()
      .importAuthFile(
        "claude-a.json",
        JSON.stringify(claudeFile({ prefix: "team", headers: { "X-Org": "o1" } })),
        {},
        FULL_ACCESS,
      );

    const list = await stub.models().listCredentials(FULL_ACCESS);
    expect(list).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain("secret-access");
    expect(JSON.stringify(list)).not.toContain("secret-refresh");

    const result = picked(
      await stub.models().pick({ providers: ["claude"], model: "team/claude-sonnet-4-5" }),
    );

    expect(result.credential.metadata).toMatchObject({
      access_token: "sk-ant-oat-secret-access",
      refresh_token: "secret-refresh",
    });
    expect(result.lease).toMatchObject({ credentialId: "claude-a.json", credentialVersion: 1 });
  });

  it("persists credentials, redacted failure state, and cooldowns across Durable Object evictions", async () => {
    const name = crypto.randomUUID();
    const stub = plane(name);

    const part = stub.models();
    await part.importAuthFile("claude-a.json", claudeFile(), {}, FULL_ACCESS);
    await part.importAuthFile("claude-b.json", claudeFile({ email: "b@x.com" }), {}, FULL_ACCESS);
    await part.setCredentialDisabled("claude-b.json", true, FULL_ACCESS);

    const result = picked(await part.pick({ providers: ["claude"], model: "claude-sonnet-4-5" }));

    await part.report(result.lease, {
      success: false,
      httpStatus: 500,
      error: { message: "boom Bearer abcdefghijklmnop", retryable: true, httpStatus: 500 },
    });
    await evictControlPlane(stub);
    const fresh = plane(name);
    const list = await fresh.models().listCredentials(FULL_ACCESS);
    expect(list.map((item) => [item.id, item.disabled])).toEqual([
      ["claude-a.json", false],
      ["claude-b.json", true],
    ]);
    expect(JSON.stringify(list[0]?.lastError)).not.toContain("abcdefghijklmnop");
    expect(
      (await fresh.models().pick({ providers: ["claude"], model: "claude-sonnet-4-5" })).ok,
    ).toBe(false);
    expect(
      picked(await fresh.models().pick({ providers: ["claude"], model: "claude-opus-4-5" }))
        .credential.id,
    ).toBe("claude-a.json");
  });

  it("serialises concurrent picks with no duplicate leases and even rotation", async () => {
    const stub = plane();

    for (const id of ["a", "b", "c"])
      await stub
        .models()
        .importAuthFile(`claude-${id}.json`, claudeFile({ email: `${id}@x.com` }), {}, FULL_ACCESS);

    const results = await Promise.all(
      Array.from({ length: 30 }, () =>
        stub.models().pick({ providers: ["claude"], model: "claude-sonnet-4-5" }),
      ),
    );

    const ok = results.map(picked);
    const counts: Record<string, number> = {};

    for (const item of ok) counts[item.credential.id] = (counts[item.credential.id] ?? 0) + 1;
    expect(counts).toEqual({ "claude-a.json": 10, "claude-b.json": 10, "claude-c.json": 10 });
    expect(new Set(ok.map((item) => item.lease.id)).size).toBe(30);
  });

  it("bumps credentialVersion on token updates, discards stale reports, and excludes expired OAuth tokens", async () => {
    const stub = plane();
    await stub
      .models()
      .importAuthFile(
        "claude-a.json",
        claudeFile({ prefix: "team", note: "keep" }),
        {},
        FULL_ACCESS,
      );
    const before = picked(await stub.models().pick({ providers: ["claude"], model: "m" }));

    const relogin = await stub.models().upsertCredential("claude-a.json", {
      type: "claude",
      access_token: "new-token",
      refresh_token: "new-r",
    });

    expect(relogin).toMatchObject({ ok: true, credentialVersion: 2, credentialsChanged: true });

    const after = picked(await stub.models().pick({ providers: ["claude"], model: "team/m" }));
    expect(after.credential.metadata).toMatchObject({ access_token: "new-token", note: "keep" });

    // Stale lease from version 1 is ignored; version 2 applies.
    expect(await stub.models().report(before.lease, { success: false, httpStatus: 401 })).toEqual({
      ok: true,
      applied: false,
    });
    expect(await stub.models().report(after.lease, { success: true })).toEqual({
      ok: true,
      applied: true,
    });
    expect((await stub.models().listCredentials(FULL_ACCESS))[0]).toMatchObject({
      success: 1,
      failed: 0,
    });

    // Expired OAuth tokens are never selected.
    const expStub = plane();
    await expStub
      .models()
      .importAuthFile(
        "claude-old.json",
        claudeFile({ expired: "2001-01-01T00:00:00Z" }),
        {},
        FULL_ACCESS,
      );
    expect(await expStub.models().pick({ providers: ["claude"], model: "m" })).toMatchObject({
      ok: false,
      failure: { code: "auth_unavailable" },
    });
  });

  it("binds session affinity per caller scope and releases it on credential failure", async () => {
    const stub = plane();
    await stub.models().importConfig("routing: { session-affinity: true }", "test");

    for (const id of ["a", "b"])
      await stub
        .models()
        .importAuthFile(`claude-${id}.json`, claudeFile({ email: `${id}@x.com` }), {}, FULL_ACCESS);

    const req = (callerScope: string) => ({
      providers: ["claude"],
      model: "claude-sonnet-4-5",
      session: { id: "session-1", callerScope },
    });

    const first = picked(await stub.models().pick(req("alice")));
    expect(picked(await stub.models().pick(req("alice"))).credential.id).toBe(first.credential.id);
    expect(picked(await stub.models().pick(req("bob"))).credential.id).not.toBe(
      first.credential.id,
    );

    await stub.models().report(first.lease, { success: false, httpStatus: 503 });
    expect(picked(await stub.models().pick(req("alice"))).credential.id).not.toBe(
      first.credential.id,
    );
  });
});
