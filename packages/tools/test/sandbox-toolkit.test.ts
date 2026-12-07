// The built-in sandbox toolkit (#222, ADR 0041, ADR 0044) in the Tools part over RPC, with Cloudflare's sandbox behind
// it: real `SandboxSession` objects whose just-bash runs in Dynamic Workers of the test `LOADER`. A granted member opens
// a session and works in it across separate calls; it is theirs alone, closes on `sandbox_close` or after a day idle;
// the ControlPlane keeps the org's open sessions, so a member's leaving and the org's deletion delete theirs at once;
// its network stays within the org's ceiling, and every request it makes goes through the egress entrypoint, which also
// applies the outbound guard (also on a redirect; and `git` has no way out of its own).
import { env } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { Schema } from "effect";
import type { SandboxNetwork } from "@commissary/contract/tools";
import { controlPlaneStub } from "@commissary/state";
import { migrateUsageDb } from "./support/usage-db.ts";

const POLICY = { ownHosts: ["app.example.com"], localDevelopment: false };

const ADMIN = { member: "m-admin", admin: true };

const ALICE = { member: "m-alice", admin: false };

const BOB = { member: "m-bob", admin: false };

type Viewer = typeof ALICE;

const withSandbox = () =>
  controlPlaneStub(env.SANDBOX_CONTROL_PLANE.getByName(crypto.randomUUID()));

type Stub = ReturnType<typeof withSandbox>;

// A session's close writes a usage record of its computer time (#224), even of none.
beforeAll(async () => {
  await migrateUsageDb();
});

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

/** A call's result as the endpoint gets it, or what else it came to. */
const call = async (
  stub: Stub,
  viewer: Viewer,
  name: string,
  args: Schema.JsonObject,
  principalId = `user:${viewer.member}@example.com`,
) => {
  const outcome = await stub
    .tools()
    .callTool(viewer, { name, arguments: args, principalId }, POLICY);

  if (outcome.outcome !== "result") throw new Error(`the call came to ${outcome.outcome}`);

  return outcome.result;
};

const textOf = (result: Schema.JsonObject): string => {
  const [first] = result["content"] as ReadonlyArray<{ text: string }>;

  return first?.text ?? "";
};

const open = async (stub: Stub, viewer: Viewer, network?: SandboxNetwork, principal?: string) => {
  const result = await call(
    stub,
    viewer,
    "sandbox_open",
    network === undefined ? {} : { network },
    principal,
  );

  expect(result["isError"]).toBeUndefined();

  return (result["structuredContent"] as { session: string }).session;
};

const setCeiling = async (stub: Stub, network: SandboxNetwork) => {
  const { toolkits } = await stub.tools().listToolkits(ADMIN);
  const revision = toolkits.find((toolkit) => toolkit.id === "sandbox")?.revision ?? 0;

  const updated = await stub
    .tools()
    .updateToolkit(ADMIN, "sandbox", revision, { network }, "admin", POLICY);

  if (!updated.ok) throw new Error(updated.message);

  return updated.value;
};

describe("the sandbox toolkit", () => {
  it("lets a granted member open a session, write a file, run ls and cat, edit it and close it, call by call", async () => {
    const stub = withSandbox();

    await grantEveryone(stub);
    const session = await open(stub, ALICE);

    expect(session).toMatch(/^sbx_[0-9a-f]{32}$/);
    expect(
      textOf(
        await call(stub, ALICE, "sandbox_write", {
          session,
          path: "notes.txt",
          content: "hello\nworld\n",
        }),
      ),
    ).toBe("Successfully wrote 12 bytes to /workspace/notes.txt");

    const listed = await call(stub, ALICE, "sandbox_bash", { session, command: "ls" });

    expect(listed["structuredContent"]).toMatchObject({ exit_code: 0, stdout: "notes.txt\n" });

    const shown = await call(stub, ALICE, "sandbox_bash", { session, command: "cat notes.txt" });

    expect(textOf(shown)).toBe("hello\nworld\n");

    expect(
      textOf(
        await call(stub, ALICE, "sandbox_edit", {
          session,
          path: "/workspace/notes.txt",
          edits: [{ oldText: "world", newText: "sandbox" }],
        }),
      ),
    ).toBe("Successfully replaced 1 block(s) in /workspace/notes.txt.");
    expect(textOf(await call(stub, ALICE, "sandbox_read", { session, path: "notes.txt" }))).toBe(
      "hello\nsandbox\n",
    );
    expect(textOf(await call(stub, ALICE, "sandbox_list", { session }))).toBe("notes.txt");

    const failed = await call(stub, ALICE, "sandbox_bash", { session, command: "cat missing.txt" });

    expect(failed["isError"]).toBe(true);
    expect(textOf(failed)).toContain("Command exited with code 1");

    expect(textOf(await call(stub, ALICE, "sandbox_close", { session }))).toBe(
      `Closed sandbox session ${session}; its files are deleted.`,
    );

    const after = await call(stub, ALICE, "sandbox_read", { session, path: "notes.txt" });

    expect([after["isError"], textOf(after)]).toEqual([
      true,
      `The sandbox session ${session} is closed, and its files are gone. Open a new one with sandbox_open.`,
    ]);
  });

  it("is its principal's alone: another member, another API key and another org answer an unknown session", async () => {
    const stub = withSandbox();

    await grantEveryone(stub);
    const session = await open(stub, ALICE);

    await call(stub, ALICE, "sandbox_write", { session, path: "secret.txt", content: "alice's" });

    const unknown = `Unknown sandbox session ${session}. Open one with sandbox_open.`;

    for (const [viewer, principal] of [
      [BOB, "user:m-bob@example.com"],
      // Alice's own API key is a principal of its own.
      [ALICE, "key:alice-laptop"],
    ] as const) {
      for (const [tool, args] of [
        ["sandbox_read", { session, path: "secret.txt" }],
        ["sandbox_bash", { session, command: "cat secret.txt" }],
        ["sandbox_write", { session, path: "secret.txt", content: "taken" }],
        ["sandbox_list", { session }],
        ["sandbox_close", { session }],
      ] as const) {
        const result = await call(stub, viewer, tool, args, principal);

        expect([tool, result["isError"], textOf(result)]).toEqual([tool, true, unknown]);
      }
    }

    // The same id in another org names another, empty object.
    const other = withSandbox();

    await grantEveryone(other);
    const elsewhere = await call(other, ALICE, "sandbox_read", { session, path: "secret.txt" });

    expect(textOf(elsewhere)).toBe(unknown);
    // A made-up id is just as unknown.
    expect(textOf(await call(stub, ALICE, "sandbox_list", { session: "sbx_nope" }))).toBe(
      "Unknown sandbox session sbx_nope. Open one with sandbox_open.",
    );
    // And Alice still has her file.
    expect(textOf(await call(stub, ALICE, "sandbox_read", { session, path: "secret.txt" }))).toBe(
      "alice's",
    );
  });
});

/** A `curl` of `url` in `session`, as Alice. */
const curl = async (stub: Stub, session: string, url: string) =>
  await call(stub, ALICE, "sandbox_bash", { session, command: `curl -sS ${url}` });

describe("the sandbox's network", () => {
  const reached: Array<string> = [];
  const realFetch = globalThis.fetch;

  // The egress entrypoint runs in this isolate: what it forwards reaches this fake internet.
  beforeAll(() => {
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);

      reached.push(request.url);
      const url = new URL(request.url);

      // An allowed host that sends the sandbox elsewhere.
      if (url.hostname === "redirect.example.com")
        return new Response(null, {
          status: 302,
          headers: {
            location:
              url.pathname === "/private" ? "https://10.0.0.1/" : "https://other.example.org/",
          },
        });

      return new Response(`hello from ${url.hostname}`);
    };
  });

  afterAll(() => {
    globalThis.fetch = realFetch;
  });

  it("is none by default: a curl from the sandbox fails", async () => {
    const stub = withSandbox();

    await grantEveryone(stub);
    const session = await open(stub, ALICE);
    const result = await curl(stub, session, "https://example.com/");

    expect(result["isError"]).toBe(true);
    expect(textOf(result)).toContain("the sandbox has no network");
    expect(reached).not.toContain("https://example.com/");
  });

  it("reaches only the hosts it allows, within the org's ceiling, and refuses a network above it", async () => {
    const stub = withSandbox();

    await grantEveryone(stub);

    // The ceiling is none until an org admin widens it.
    const refused = await call(stub, ALICE, "sandbox_open", {
      network: { kind: "hosts", hosts: ["allowed.example.com"] },
    });

    expect([refused["isError"], textOf(refused)]).toEqual([
      true,
      "The org does not allow that network: a sandbox may have at most no network.",
    ]);

    const view = await setCeiling(stub, {
      kind: "hosts",
      hosts: ["*.example.com", "Other.Example.org."],
      presets: ["package_registries"],
    });

    expect(view.network).toEqual({
      kind: "hosts",
      hosts: ["*.example.com", "other.example.org"],
      presets: ["package_registries"],
    });

    for (const network of [
      { kind: "open" },
      { kind: "hosts", hosts: ["elsewhere.example.net"] },
      { kind: "hosts", hosts: ["*.org"] },
    ] as const) {
      const above = await call(stub, ALICE, "sandbox_open", { network });

      expect(textOf(above)).toContain("The org does not allow that network");
    }

    const session = await open(stub, ALICE, { kind: "hosts", hosts: ["allowed.example.com"] });
    const allowed = await curl(stub, session, "https://allowed.example.com/data");

    expect(allowed["structuredContent"]).toMatchObject({
      exit_code: 0,
      stdout: "hello from allowed.example.com",
    });
    expect(reached).toContain("https://allowed.example.com/data");

    const other = await curl(stub, session, "https://other.example.org/");

    expect(other["isError"]).toBe(true);
    expect(textOf(other)).toContain("the sandbox's network does not allow other.example.org");
    expect(reached).not.toContain("https://other.example.org/");
  });

  it("refuses what the outbound guard refuses, even when open", async () => {
    const stub = withSandbox();

    await grantEveryone(stub);
    await setCeiling(stub, { kind: "open" });
    const session = await open(stub, ALICE, { kind: "open" });

    expect(
      (await curl(stub, session, "https://public.example.com/"))["structuredContent"],
    ).toMatchObject({ exit_code: 0, stdout: "hello from public.example.com" });

    for (const url of [
      "https://10.0.0.1/",
      "https://169.254.169.254/latest/meta-data",
      "http://public.example.com/",
      "https://app.example.com/v9/management/me",
    ]) {
      const result = await curl(stub, session, url);

      expect([url, result["isError"]]).toEqual([url, true]);
      expect(textOf(result)).toContain("Commissary only reaches public HTTPS addresses");
      expect(reached).not.toContain(url);
    }
  });

  it("checks every hop of a redirect: one to an address it may not reach fails without reaching it", async () => {
    const stub = withSandbox();

    await grantEveryone(stub);
    await setCeiling(stub, { kind: "hosts", hosts: ["redirect.example.com"] });
    const session = await open(stub, ALICE, { kind: "hosts", hosts: ["redirect.example.com"] });

    for (const [path, refusal] of [
      ["/private", "the sandbox's network does not allow 10.0.0.1"],
      ["/away", "the sandbox's network does not allow other.example.org"],
    ] as const) {
      const result = await call(stub, ALICE, "sandbox_bash", {
        session,
        command: `curl -sS -L https://redirect.example.com${path}`,
      });

      expect([path, result["isError"]]).toEqual([path, true]);
      expect(textOf(result)).toContain(refusal);
      expect(reached).toContain(`https://redirect.example.com${path}`);
    }

    expect(reached).not.toContain("https://10.0.0.1/");
    expect(reached).not.toContain("https://other.example.org/");
  });

  it("has no way out but the egress point: git does not fetch, even from a host the network allows", async () => {
    const stub = withSandbox();

    await grantEveryone(stub);
    await setCeiling(stub, { kind: "hosts", hosts: ["allowed.example.com"] });
    const session = await open(stub, ALICE, { kind: "hosts", hosts: ["allowed.example.com"] });

    const cloned = await call(stub, ALICE, "sandbox_bash", {
      session,
      command: "git clone https://allowed.example.com/x",
    });

    expect(cloned["isError"]).toBe(true);
    expect(reached.filter((url) => url.startsWith("https://allowed.example.com/x"))).toEqual([]);
  });
});
