// Auth Worker RPC (`SignInService`): session lookup, session/domain termination, and account deletion.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { resetStandingCaches } from "@commissary/auth";
import {
  clearPeople,
  installFakes,
  restoreFetch,
  rpc,
  SESSION_COOKIE,
  sessionOf,
  signIn,
  upstreams,
} from "./support.ts";

beforeAll(installFakes);

afterAll(restoreFetch);

beforeEach(async () => {
  await clearPeople();
  resetStandingCaches();
  upstreams.unexpected = [];
});

const rowsOf = async (email: string) => {
  const count = async (sql: string) =>
    (await env.SIGN_IN.prepare(sql).bind(email).first<{ n: number }>())?.n;

  const ofUser = `"userId" IN (SELECT id FROM "user" WHERE email = ?)`;

  return {
    users: await count(`SELECT count(*) AS n FROM "user" WHERE email = ?`),
    sessions: await count(`SELECT count(*) AS n FROM "session" WHERE ${ofUser}`),
    accounts: await count(`SELECT count(*) AS n FROM "account" WHERE ${ofUser}`),
  };
};

describe("SignInService RPC", () => {
  it("resolves live sessions and rejects empty or forged cookies", async () => {
    const cookie = await signIn({ email: "Ada@Example.com" });

    expect(await sessionOf(cookie)).toEqual({
      userId: expect.any(String),
      email: "ada@example.com",
    });
    expect(await sessionOf("")).toBeNull();
    expect(await sessionOf(`${SESSION_COOKIE}=forged`)).toBeNull();
  });

  it("ends sessions for named users without touching others or deleting accounts", async () => {
    const first = await signIn({ email: "mallory@example.com" });
    const second = await signIn({ email: "mallory@example.com" });
    const other = await signIn({ email: "bob@example.com" });

    expect(await rpc.endSessions(["Mallory@example.com"])).toBe(2);
    expect(await sessionOf(first)).toBeNull();
    expect(await sessionOf(second)).toBeNull();
    expect(await sessionOf(other)).toMatchObject({ email: "bob@example.com" });
    expect(await rowsOf("mallory@example.com")).toEqual({ users: 1, sessions: 0, accounts: 1 });
  });

  it("ends sessions strictly for the target domain", async () => {
    const worker = await signIn({ email: "ada@acme.test" });
    const outsider = await signIn({ email: "ada@acme.test.example.com" });

    expect(await rpc.endDomainSessions("acme.test")).toBe(1);
    expect(await sessionOf(worker)).toBeNull();
    expect(await sessionOf(outsider)).toMatchObject({ email: "ada@acme.test.example.com" });
  });

  it("deletes a sign-in account along with its sessions and linked accounts", async () => {
    const cookie = await signIn({ email: "gus@example.com" });

    expect(await rpc.deleteSignInAccount("Gus@example.com")).toBe(1);
    expect(await rowsOf("gus@example.com")).toEqual({ users: 0, sessions: 0, accounts: 0 });
    expect(await sessionOf(cookie)).toBeNull();
    expect(await rpc.deleteSignInAccount("gus@example.com")).toBe(0);
  });
});
