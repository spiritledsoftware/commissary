// The browser toolkit's interactive sessions (#213, ADR 0039) in the Tools part over RPC, on a fake provider's browsers
// (test/support/fake-sessions.ts): a client opens a session and drives it across separate stateless calls; a session is
// its org's, member's and principal's only; it closes when asked, after ten idle minutes (its object's alarm, driven by
// TestClock) and when the provider ends its browser, and then answers that it is closed; the provider's refusal at its
// account's limit is a clear tool error; and a password field's value is in neither a snapshot nor a screenshot.
import { env } from "cloudflare:test";
import { describe, expect, it } from "vite-plus/test";
import type { Schema } from "effect";
import { controlPlaneStub } from "@commissary/state";
import { browserSessionStub } from "../src/browser/session-object.ts";
import { MASK } from "../src/browser/session.ts";
import { fakeBrowsers } from "./support/fake-sessions.ts";

const POLICY = { ownHosts: [], localDevelopment: false };

const ALICE = { member: "m-alice", admin: false };

const BOB = { member: "m-bob", admin: false };

/** Alice's principal on the API host: her API key. */
const ALICES_KEY = "key:k-alice";

/** An org whose deployment has the browser, with the browser toolkit granted to all. */
const org = async (namespace = env.BROWSER_CONTROL_PLANE) => {
  const name = crypto.randomUUID();
  const stub = controlPlaneStub(namespace.getByName(name));

  const written = await stub.tools().writeGrant(
    {
      revision: 0,
      value: { subject: { kind: "everyone" }, toolkit: "browser", tools: { kind: "all" } },
    },
    "test",
  );

  if (!written.ok) throw new Error(written.message);

  return { name, stub };
};

type Org = Awaited<ReturnType<typeof org>>;

interface Caller {
  readonly viewer: typeof ALICE;
  readonly principal: string | undefined;
}

const alice: Caller = { viewer: ALICE, principal: ALICES_KEY };

/** The result of a call of the tool `name`, as `caller`. */
const call = async (
  plane: Org,
  caller: Caller,
  name: string,
  args: Schema.JsonObject = {},
): Promise<Schema.JsonObject> => {
  const outcome = await plane.stub
    .tools()
    .callTool(caller.viewer, { name, arguments: args, principalId: caller.principal }, POLICY);

  if (outcome.outcome !== "result") throw new Error(`the call came to ${outcome.outcome}`);

  return outcome.result;
};

/** The text of a result's contents. */
const textOf = (result: Schema.JsonObject): string =>
  // SAFETY: the session tools answer text contents, but for the screenshot's image.
  (result["content"] as ReadonlyArray<{ readonly text?: string }>)
    .map((content) => content.text ?? "")
    .join("\n");

/** Opens a session as `caller`; its id. */
const open = async (plane: Org, caller: Caller = alice, args: Schema.JsonObject = {}) => {
  const result = await call(plane, caller, "browser_open", args);
  const id = /Browser session (bs_[0-9a-f]{32}) is open/.exec(textOf(result))?.[1];

  if (id === undefined) throw new Error(`no session opened: ${textOf(result)}`);

  return id;
};

/** What a call answers with a session id that is not the caller's. */
const unknown = (session: string) => ({
  content: [
    { type: "text", text: `Unknown browser session ${session}. Open one with browser_open.` },
  ],
  isError: true,
});

describe("browser sessions", () => {
  it("no tool runs JavaScript in the page: none takes a script, a function or an expression", async () => {
    const plane = await org();
    const tools = await plane.stub.tools().clientTools(ALICE);

    for (const tool of tools) {
      expect(tool.name).not.toMatch(/evaluate|script|run_code|javascript/i);

      // SAFETY: an input schema's `properties` is an object of JSON schemas.
      const properties = (tool.inputSchema?.["properties"] ?? {}) as Record<
        string,
        Schema.JsonObject
      >;

      for (const [name, property] of Object.entries(properties)) {
        if (!/script|function|expression|code|js/i.test(name)) continue;
        // Only the Quick Actions' switch of the page's own script, a boolean.
        expect([name, property["type"]]).toEqual(["javaScriptEnabled", "boolean"]);
      }
    }
  });

  it("are opened, navigated, snapshotted, typed into, clicked and closed across separate calls", async () => {
    const plane = await org();
    const id = await open(plane);

    expect(
      textOf(
        await call(plane, alice, "browser_navigate", {
          sessionId: id,
          url: "https://example.com/login",
        }),
      ),
    ).toBe("- Page URL: https://example.com/login\n- Page Title: Sign in");

    const before = textOf(await call(plane, alice, "browser_snapshot", { sessionId: id }));

    expect(before).toContain('- textbox "Username" [ref=e2]');
    expect(before).toContain('- button "Sign in" [ref=e4]');

    await call(plane, alice, "browser_type", { sessionId: id, ref: "e2", text: "alice" });
    await call(plane, alice, "browser_type", { sessionId: id, ref: "e3", text: "hunter2" });

    const typed = textOf(await call(plane, alice, "browser_snapshot", { sessionId: id }));

    expect(typed).toContain('- textbox "Username" [ref=e2]: alice');
    expect(typed).toContain(
      `- textbox "Password" [ref=e3]:\n  - /placeholder: Your password\n  - text: ${MASK}`,
    );
    expect(typed).not.toContain("hunter2");

    const clicked = textOf(await call(plane, alice, "browser_click", { sessionId: id, ref: "e4" }));

    expect(clicked).toBe(
      "- Page URL: https://example.com/welcome?user=alice\n- Page Title: Welcome",
    );
    expect(textOf(await call(plane, alice, "browser_snapshot", { sessionId: id }))).toContain(
      '- heading "Welcome, alice"',
    );

    expect(await call(plane, alice, "browser_close", { sessionId: id })).toEqual({
      content: [{ type: "text", text: `Browser session ${id} is closed.` }],
    });
    expect(fakeBrowsers.isOpen(fakeBrowsers.opened.at(-1) ?? "")).toBe(false);

    expect(await call(plane, alice, "browser_snapshot", { sessionId: id })).toEqual({
      content: [
        {
          type: "text",
          text: `Browser session ${id} is closed (it was closed). Open a new one with browser_open.`,
        },
      ],
      isError: true,
    });
  });

  it("never show a password field's value in a screenshot", async () => {
    const plane = await org();
    const id = await open(plane, alice, { url: "https://example.com/login" });

    await call(plane, alice, "browser_type", { sessionId: id, ref: "e2", text: "alice" });
    await call(plane, alice, "browser_type", { sessionId: id, ref: "e3", text: "hunter2" });

    const shot = await call(plane, alice, "browser_take_screenshot", { sessionId: id });

    expect(shot).toMatchObject({ content: [{ type: "image", mimeType: "image/png" }] });
    // SAFETY: a screenshot is one image content.
    const [image] = shot["content"] as ReadonlyArray<{ readonly data: string }>;
    const painted = atob(image?.data ?? "");

    expect(painted).toContain("Username: alice");
    expect(painted).not.toContain("hunter2");
  });

  it("mask the fields a handoff filled once told to, with the fields the browser gives no ref and the URLs' queries", async () => {
    const plane = await org();
    const id = await open(plane, alice, { url: "https://example.com/code" });

    await call(plane, alice, "browser_type", { sessionId: id, ref: "e1", text: "908172" });

    // Nothing on the page is masked yet: it is shown as it is.
    const unmasked = textOf(await call(plane, alice, "browser_snapshot", { sessionId: id }));

    expect(unmasked).toContain('- textbox "One-time code" [ref=e1]: 908172');
    expect(unmasked).toContain('- textbox "PIN": 4321');

    const session = browserSessionStub(env.BROWSER_SESSIONS, plane.name, id);
    const owner = { org: plane.name, member: ALICE.member, principal: ALICES_KEY };

    expect(await session.maskFields({ ...owner, member: BOB.member }, ['[name="otp"]'])).toBe(
      false,
    );
    // CSS only: a selector of another engine is refused.
    expect(await session.maskFields(owner, ["xpath=//input"])).toBe(false);
    expect(await session.maskFields(owner, ['[name="otp"]'])).toBe(true);

    const masked = textOf(await call(plane, alice, "browser_snapshot", { sessionId: id }));

    expect(masked).toContain(`- textbox "One-time code" [ref=e1]: ${MASK}`);
    expect(masked).toContain(`- textbox "PIN": ${MASK}`);
    expect(masked).not.toContain("908172");
    expect(masked).not.toContain("4321");

    const shot = await call(plane, alice, "browser_take_screenshot", { sessionId: id });
    // SAFETY: a screenshot is one image content.
    const [image] = shot["content"] as ReadonlyArray<{ readonly data: string }>;

    expect(atob(image?.data ?? "")).not.toContain("908172");

    // A form sent with GET carries its fields in the next address: once a handoff marked fields, queries are masked.
    expect(
      textOf(
        await call(plane, alice, "browser_navigate", {
          sessionId: id,
          url: "https://example.com/welcome?user=alice&otp=908172",
        }),
      ),
    ).toBe(
      `- Page URL: https://example.com/welcome?user=${MASK}&otp=${MASK}\n- Page Title: Welcome`,
    );
    expect(textOf(await call(plane, alice, "browser_tab_list", { sessionId: id }))).toBe(
      `- 0: Welcome (https://example.com/welcome?user=${MASK}&otp=${MASK}) [current]`,
    );
  });

  it("wait for CSS selectors only, refusing those that could probe a field's value", async () => {
    const plane = await org();
    const id = await open(plane, alice, { url: "https://example.com/login" });

    await call(plane, alice, "browser_type", { sessionId: id, ref: "e3", text: "hunter2" });

    for (const selector of [
      '[value^="a"]',
      '[name="password"][VALUE^="h"]',
      "form:has([value*=hunter])",
      'input[name="password"]',
      "textarea[placeholder]",
      "xpath=//input",
      "//input[@type='password']",
      'internal:attr=[name="password"]',
      "text=hunter2",
      "css=h1",
      "h1 >> input",
      "[v\\61lue^=a]",
      "[val/**/ue^=a]",
    ])
      expect(
        await call(plane, alice, "browser_wait_for", { sessionId: id, selector, timeout: 10 }),
        selector,
      ).toMatchObject({
        isError: true,
        content: [{ text: expect.stringMatching(/^Invalid arguments: /) }],
      });

    expect(
      await call(plane, alice, "browser_wait_for", { sessionId: id, selector: "h1", timeout: 10 }),
    ).not.toHaveProperty("isError");
  });

  it("answer another member, another API key of the same member and another org as an id that does not exist", async () => {
    const plane = await org();
    const id = await open(plane);
    const never = `bs_${"0".repeat(32)}`;

    expect(await call(plane, alice, "browser_snapshot", { sessionId: never })).toEqual(
      unknown(never),
    );
    expect(await call(plane, alice, "browser_snapshot", { sessionId: "not-a-session" })).toEqual(
      unknown("not-a-session"),
    );
    expect(
      await call(plane, { viewer: BOB, principal: ALICES_KEY }, "browser_snapshot", {
        sessionId: id,
      }),
    ).toEqual(unknown(id));
    expect(
      await call(plane, { viewer: ALICE, principal: "key:k-alice-other" }, "browser_close", {
        sessionId: id,
      }),
    ).toEqual(unknown(id));
    expect(
      await call(
        plane,
        { viewer: ALICE, principal: "user:alice@example.com" },
        "browser_snapshot",
        {
          sessionId: id,
        },
      ),
    ).toEqual(unknown(id));

    const other = await org();

    expect(await call(other, alice, "browser_snapshot", { sessionId: id })).toEqual(unknown(id));

    // The owner's session is untouched by them all.
    expect(await call(plane, alice, "browser_snapshot", { sessionId: id })).not.toHaveProperty(
      "isError",
    );
  });
});
