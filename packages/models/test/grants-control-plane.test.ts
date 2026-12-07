// Grants in the real ControlPlane (ADR 0023): optimistic revision conflicts, pick enforcement & revocation,
// team membership tracking, and cascading cleanup when a member or team leaves.
import { describe, expect, it } from "vite-plus/test";
import { OrgId } from "@commissary/core";
import { claudeFile, controlPlane } from "./support/control-plane.ts";
import { FULL_ACCESS } from "../src/credentials/ownership.ts";
import { type GrantValue } from "../src/grants/grant.ts";

const OWNER = { role: "owner", sensitive: true } as const;

type Stub = ReturnType<typeof controlPlane>;

const SONNET = "claude-sonnet-4-5";

const OPUS = "claude-opus-4-1";

const newOrg = async () => {
  const stub = controlPlane(OrgId.make(`gcp-${crypto.randomUUID().slice(0, 8)}`));

  await stub
    .models()
    .importAuthFile("sub-a.json", claudeFile({ email: "a@example.com" }), {}, FULL_ACCESS);

  const person = async (name: string) => {
    const added = await stub.addMember(
      { email: `${name}@example.com`, role: "member" },
      OWNER,
      "t",
    );

    if (!added.ok) throw new Error(added.message);

    return added.value.id;
  };

  const [initial] = (await stub.models().grantEntries()).grants;
  await stub
    .models()
    .writeGrant({ id: initial?.id ?? "", revision: initial?.revision ?? 0, value: null }, "t");

  return { stub, alice: await person("alice"), bob: await person("bob") };
};

const grantOf = (
  subject: GrantValue["subject"],
  models: string[],
  scope: GrantValue["scope"] = { kind: "all" },
): GrantValue => ({ subject, scope, models });

const creates = async (stub: Stub, value: GrantValue) => {
  const written = await stub.models().writeGrant({ revision: 0, value }, "admin-1");

  if (!written.ok) throw new Error(written.message);

  return written;
};

const serves = async (stub: Stub, member: string | undefined, model: string) =>
  (
    await stub.models().pick({
      providers: ["claude"],
      model,
      ...(member === undefined ? {} : { memberId: member }),
    })
  ).ok;

describe("ControlPlane grants", () => {
  it("refuses stale revisions, duplicate grants, and references to unknown subjects", async () => {
    const { stub, alice } = await newOrg();
    const created = await creates(stub, grantOf({ kind: "member", id: alice }, ["a"]));

    expect(
      await stub.models().writeGrant(
        {
          id: created.id,
          revision: created.revision + 5,
          value: grantOf({ kind: "member", id: alice }, ["b"]),
        },
        "admin-1",
      ),
    ).toMatchObject({ ok: false, error: "conflict" });

    expect(
      await stub
        .models()
        .writeGrant(
          { revision: 0, value: grantOf({ kind: "member", id: alice }, ["c"]) },
          "admin-1",
        ),
    ).toMatchObject({ ok: false, error: "conflict" });

    expect(
      await stub
        .models()
        .writeGrant({ revision: 0, value: grantOf({ kind: "member", id: "nobody" }, ["*"]) }, "t"),
    ).toMatchObject({ ok: false, error: "invalid" });
  });

  it("enforces member grants on picks immediately, returns model_not_found when denied, and revokes on delete", async () => {
    const { stub, alice, bob } = await newOrg();

    const denied = await stub
      .models()
      .pick({ providers: ["claude"], model: OPUS, memberId: alice });

    expect(denied).toMatchObject({
      ok: false,
      failure: { code: "model_not_found", httpStatus: 400 },
    });

    const created = await creates(
      stub,
      grantOf({ kind: "member", id: alice }, ["claude-sonnet-*"], {
        kind: "credential",
        id: "sub-a.json",
      }),
    );

    expect(await serves(stub, alice, SONNET)).toBe(true);
    expect(await serves(stub, alice, OPUS)).toBe(false);
    expect(await serves(stub, bob, SONNET)).toBe(false);
    expect(await serves(stub, undefined, SONNET)).toBe(false);

    await stub
      .models()
      .writeGrant({ id: created.id, revision: created.revision, value: null }, "t");
    expect(await serves(stub, alice, SONNET)).toBe(false);
  });

  it("follows team membership changes and drops grants when a member or team is removed", async () => {
    const { stub, alice, bob } = await newOrg();
    const teamResult = await stub.createTeam("platform");

    if (!teamResult.ok) throw new Error(teamResult.message);
    const team = teamResult.value.id;

    await creates(stub, grantOf({ kind: "team", id: team }, ["*"]));
    expect(await serves(stub, alice, SONNET)).toBe(false);

    await stub.addTeamMember(team, alice);
    expect(await serves(stub, alice, SONNET)).toBe(true);
    expect(await serves(stub, bob, SONNET)).toBe(false);

    await stub.removeTeamMember(team, alice);
    expect(await serves(stub, alice, SONNET)).toBe(false);

    await creates(stub, grantOf({ kind: "member", id: alice }, ["*"]));
    expect((await stub.removeMember(alice, OWNER)).ok).toBe(true);
    expect((await stub.deleteTeam(team)).ok).toBe(true);
    expect((await stub.models().grantEntries()).grants).toEqual([]);
  });
});
