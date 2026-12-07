// Sandbox computer container egress & SSRF enforcement (#223): outbound container traffic goes through
// `WorkspaceProxy` -> `SandboxSession.fetch` -> `SandboxEgress`, enforcing session network allowlists and outbound guard.
import { env, runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { Schema } from "effect";
import type { SandboxNetwork } from "@commissary/contract/tools";
import { controlPlaneStub } from "@commissary/state";
import { fakeContainerOf, LAUNCH_STOPPED, realContainerOrgs } from "./support/fake-container.ts";

const POLICY = { ownHosts: ["app.example.com"], localDevelopment: false };

const ADMIN = { member: "m-admin", admin: true };

const ALICE = { member: "m-alice", admin: false };

type Viewer = typeof ALICE;

const withComputer = () => {
  const org = crypto.randomUUID();

  return { org, stub: controlPlaneStub(env.COMPUTER_SANDBOX_CONTROL_PLANE.getByName(org)) };
};

type Stub = ReturnType<typeof withComputer>["stub"];

const grantEveryone = async (stub: Stub) => {
  const written = await stub.tools().writeGrant(
    {
      revision: 0,
      value: { subject: { kind: "everyone" }, toolkit: "sandbox", tools: { kind: "all" } },
    },
    "test",
  );

  if (!written.ok) throw new Error(written.message);
};

const call = async (stub: Stub, viewer: Viewer, name: string, args: Schema.JsonObject) => {
  const outcome = await stub
    .tools()
    .callTool(
      viewer,
      { name, arguments: args, principalId: `user:${viewer.member}@example.com` },
      POLICY,
    );

  if (outcome.outcome !== "result") throw new Error(`the call came to ${outcome.outcome}`);

  return outcome.result;
};

const textOf = (result: Schema.JsonObject): string => {
  const [first] = result["content"] as ReadonlyArray<{ text: string }>;

  return first?.text ?? "";
};

const revisionOf = async (stub: Stub) =>
  (await stub.tools().listToolkits(ADMIN)).toolkits.find((toolkit) => toolkit.id === "sandbox")
    ?.revision ?? 0;

const allow = async (stub: Stub, change: { network?: SandboxNetwork; computer?: boolean }) => {
  const updated = await stub
    .tools()
    .updateToolkit(ADMIN, "sandbox", await revisionOf(stub), change, "admin", POLICY);

  if (!updated.ok) throw new Error(updated.message);

  return updated.value;
};

const open = async (stub: Stub, args: Schema.JsonObject = { computer: true }) => {
  const result = await call(stub, ALICE, "sandbox_open", args);

  expect([result["isError"], textOf(result)]).toEqual([undefined, expect.any(String)]);

  return (result["structuredContent"] as { session: string }).session;
};

const bash = async (stub: Stub, session: string, command: string) =>
  await call(stub, ALICE, "sandbox_bash", { session, command });

describe("computer container egress and SSRF enforcement", () => {
  const reached: Array<string> = [];
  const realFetch = globalThis.fetch;

  beforeAll(() => {
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);

      reached.push(request.url);

      return new Response(`hello from ${new URL(request.url).hostname}`);
    };
  });

  afterAll(() => {
    globalThis.fetch = realFetch;
  });

  const computerOf = async (network: SandboxNetwork) => {
    const { org, stub } = withComputer();

    realContainerOrgs.add(org);
    await grantEveryone(stub);
    await allow(stub, { network: { kind: "open" }, computer: true });
    const session = await open(stub, { computer: true, network });
    const launched = await bash(stub, session, "node --version");

    expect([launched["isError"], textOf(launched)]).toEqual([
      true,
      expect.stringContaining(LAUNCH_STOPPED),
    ]);

    const object = env.SANDBOX_SESSION.getByName(`${org}:${session}`);

    return async (url: string) =>
      await runInDurableObject(object, async (_instance, state) => {
        const outbound = fakeContainerOf(state.id.toString()).outbound;

        if (outbound === undefined) throw new Error("the computer has no outbound intercept");

        return await outbound.fetch(url).then(
          async (response) => ({ status: response.status, body: await response.text() }),
          (error: Error) => ({ refused: error.message }),
        );
      });
  };

  it("reaches a host the session's network allows, and no other", async () => {
    const send = await computerOf({ kind: "hosts", hosts: ["allowed.example.com"] });

    expect(await send("https://allowed.example.com/data")).toEqual({
      status: 200,
      body: "hello from allowed.example.com",
    });
    expect(reached).toContain("https://allowed.example.com/data");

    expect(await send("https://other.example.org/")).toEqual({
      refused: expect.stringContaining("the sandbox's network does not allow other.example.org"),
    });
    expect(reached).not.toContain("https://other.example.org/");
  });

  it("never reaches what the outbound guard refuses, even on the open internet", async () => {
    const send = await computerOf({ kind: "open" });

    expect(await send("https://public.example.com/")).toMatchObject({ status: 200 });

    for (const url of [
      "https://10.0.0.1/",
      "https://169.254.169.254/latest/meta-data",
      "http://public.example.com/",
      "https://app.example.com/v9/management/me",
    ]) {
      expect([url, await send(url)]).toEqual([
        url,
        { refused: expect.stringContaining("Commissary only reaches public HTTPS addresses") },
      ]);
      expect(reached).not.toContain(url);
    }
  });
});
