// What Commissary Cloud's plans count of Tools, and limit (#241, ADR 0042), over the real Billing part in the same
// ControlPlane object (`PLANS_ON`, test/worker.ts): each tool call counts once with requests, whatever its toolkit and
// outcome, and a call refused before any work does not; browser time and computer time count toward browser and
// computer hours, from calls and from sessions' alarms; a Free org out of browser hours still makes tool calls; the
// Free plan has no computer, so a command that would run on one is refused while just-bash's run; and the ceilings on
// concurrent browser sessions and computers refuse opening one more. The part and the sessions' objects read one
// TestClock.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";
import { Effect, type Schema } from "effect";
import { TestClock } from "effect/testing";
import { controlPlaneStub } from "@commissary/state";
import { inObjectPart, runInControlPlane } from "@commissary/state/testing";
import { COMPUTER_IDLE_MS } from "../src/sandbox/cloudflare/computer.ts";
import { testClockStart } from "./support/clock.ts";
import { migrateUsageDb } from "./support/usage-db.ts";
import { PLANS_ON } from "./worker.ts";
import type {
  BrowserSession as TestBrowserSession,
  SandboxSession as TestSandboxSession,
} from "./worker.ts";

beforeAll(async () => {
  await migrateUsageDb();
});

const POLICY = { ownHosts: [], localDevelopment: false };

const OWNER = { role: "owner" as const, sensitive: false };

const MINUTE = 60_000;

/** A command just-bash lacks (`git`), which the session runs on the computer. */
const ON_COMPUTER = "git status";

const sessionClass = async (): Promise<typeof TestBrowserSession> =>
  await runInDurableObject(
    env.BROWSER_SESSIONS.getByName(`test:${crypto.randomUUID()}`),
    // SAFETY: the test Worker binds `BROWSER_SESSIONS` to its own `BrowserSession` (test/worker.ts).
    (instance) => instance.constructor as typeof TestBrowserSession,
  );

const computerSessionClass = async (): Promise<typeof TestSandboxSession> =>
  await runInDurableObject(
    env.SANDBOX_SESSION.getByName(`test:${crypto.randomUUID()}`),
    // SAFETY: the test Worker binds `SANDBOX_SESSION` to its own `SandboxSession` (test/worker.ts).
    (instance) => instance.constructor as typeof TestSandboxSession,
  );

afterEach(async () => {
  (await sessionClass()).clock = undefined;
  (await computerSessionClass()).clock = undefined;
});

type Plane = typeof env.BROWSER_CONTROL_PLANE | typeof env.COMPUTER_SANDBOX_CONTROL_PLANE;

/**
 * An org of `namespace` with plans on, whose `toolkit` everyone may use, with an admin and alice, who calls with an API
 * key of hers; on `plan`. Its part and the sessions' objects read one `TestClock`.
 */
const planOrg = async (
  namespace: Plane,
  toolkit: "browser" | "sandbox",
  plan: "free" | "payg" = "free",
) => {
  const name = crypto.randomUUID();
  const stub = controlPlaneStub(namespace.getByName(name));

  const member = async (email: string, role: string) => {
    const added = await stub.addMember({ email, role }, OWNER, "test");

    if (!added.ok) throw new Error(added.message);

    return { member: added.value.id, admin: role !== "member" };
  };

  const admin = await member("admin@example.com", "admin");
  const alice = await member("alice@example.com", "member");
  const key = await stub.createApiKey({ memberId: alice.member, name: "alice's" }, Date.now());

  if (!key.ok) throw new Error(key.message);
  const keyId = key.value.record.id;
  const clock = await Effect.runPromise(Effect.scoped(TestClock.make()));

  await Effect.runPromise(clock.setTime(testClockStart()));
  await runInControlPlane(stub, (instance, state) => {
    inObjectPart(instance, "tools").useClock(clock);
    state.storage.kv.put(PLANS_ON, true);
  });
  (await sessionClass()).clock = clock;
  (await computerSessionClass()).clock = clock;

  const written = await stub.tools().writeGrant(
    {
      revision: 0,
      value: { subject: { kind: "everyone" }, toolkit, tools: { kind: "all" } },
    },
    "test",
  );

  if (!written.ok) throw new Error(written.message);

  if (toolkit === "sandbox") {
    const toolkits = (await stub.tools().listToolkits(admin)).toolkits;
    const revision = toolkits.find((entry) => entry.id === "sandbox")?.revision ?? 1;

    const allowed = await stub
      .tools()
      .updateToolkit(admin, "sandbox", revision, { computer: true }, "t", POLICY);

    if (!allowed.ok) throw new Error(allowed.message);
  }

  const billing = () => stub.billing();

  if (plan === "payg") await billing().setPlan("payg");

  const plane = {
    stub,
    name,
    admin,
    alice,
    principal: `key:${keyId}`,
    advance: (millis: number) => Effect.runPromise(clock.adjust(millis)),
    now: () => Effect.runPromise(clock.currentTimeMillis),
    /** What the org used this month, per unit. */
    used: async () =>
      (await billing().usage(await Effect.runPromise(clock.currentTimeMillis))).used,
    /** Sets what the org used of `unit` this month, as a month of use would have. */
    seed: async (unit: "requests" | "browserHours" | "computerHours", amount: number) => {
      const now = await Effect.runPromise(clock.currentTimeMillis);
      const start = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1);

      await runInDurableObject(stub, (_instance, state) => {
        state.storage.sql.exec(
          `INSERT INTO billing_usage (month_start, unit, amount) VALUES (?, ?, ?)
           ON CONFLICT (month_start, unit) DO UPDATE SET amount = excluded.amount`,
          start,
          unit,
          amount,
        );
      });
    },
    /** A call by alice through her API key, which understands the plan's outcome. */
    call: (tool: string, args: Schema.JsonObject = {}) =>
      stub.tools().callTool(
        alice,
        {
          name: tool,
          arguments: args,
          principalId: `key:${keyId}`,
          apiKeyId: keyId,
          planOutcomes: true,
        },
        POLICY,
      ),
  };

  return plane;
};

type Org = Awaited<ReturnType<typeof planOrg>>;

const browserOrg = (plan: "free" | "payg" = "free") =>
  planOrg(env.BROWSER_CONTROL_PLANE, "browser", plan);

const computerOrg = (plan: "free" | "payg" = "free") =>
  planOrg(env.COMPUTER_SANDBOX_CONTROL_PLANE, "sandbox", plan);

const PAGE = { url: "https://example.com/" };

const textOf = (result: Schema.JsonObject): string =>
  // SAFETY: the tools answer text contents.
  (result["content"] as ReadonlyArray<{ readonly text?: string }>)
    .map((content) => content.text ?? "")
    .join("\n");

/** Opens a browser session as alice, answering the whole outcome. */
const openBrowser = (org: Org) => org.call("browser_open");

const sessionIdOf = (outcome: Awaited<ReturnType<Org["call"]>>): string => {
  if (outcome.outcome !== "result") throw new Error(`the call came to ${outcome.outcome}`);

  const id = /Browser session (bs_[0-9a-f]{32}) is open/.exec(textOf(outcome.result))?.[1];

  if (id === undefined) throw new Error(`no session opened: ${textOf(outcome.result)}`);

  return id;
};

describe("tool calls", () => {
  it("are refused when a Free org used up its 25,000 requests and tool calls, and then count nothing", async () => {
    const org = await browserOrg();

    // 20,000 requests and 4,999 tool calls: one more tool call uses up the free usage.
    await org.seed("requests", 25_000 - 1);

    expect(await org.call("browser_profile_list")).toMatchObject({ outcome: "result" });
    expect((await org.used()).requests).toBe(25_000);

    const refused = await org.call("browser_profile_list");

    expect(refused).toMatchObject({
      outcome: "plan_limited",
      refusal: { limit: "requests", allowed: 25_000, pastDue: false },
    });
    expect((await org.used()).requests).toBe(25_000);
  });

  it("are refused on Pay as you go once the billing cap is reached", async () => {
    const org = await browserOrg("payg");

    await org.stub.billing().setBillingCap(0);
    await org.seed("requests", 25_000);

    expect(await org.call("browser_profile_list")).toMatchObject({
      outcome: "plan_limited",
      refusal: { limit: "billing_cap", allowed: 0 },
    });
  });
});

describe("browser hours", () => {
  it("refuse a Free org's browser use past 1 hour, while its other tool calls go on", async () => {
    const org = await browserOrg();

    await org.seed("browserHours", 1);

    expect(await org.call("browser_markdown", PAGE)).toMatchObject({
      outcome: "plan_limited",
      refusal: { limit: "browser_hours", allowed: 1 },
    });
    expect(await openBrowser(org)).toMatchObject({
      outcome: "plan_limited",
      refusal: { limit: "browser_hours" },
    });
    // A tool that reaches no browser is a tool call like any other.
    expect(await org.call("browser_profile_list")).toMatchObject({ outcome: "result" });
    expect(await org.used()).toMatchObject({ requests: 1, browserHours: 1 });
  });

  it("count a session's time from its calls and from its close", async () => {
    const org = await browserOrg();
    const id = sessionIdOf(await openBrowser(org));

    await org.advance(30 * MINUTE);
    expect(await org.call("browser_snapshot", { sessionId: id })).toMatchObject({
      outcome: "result",
    });
    await org.advance(15 * MINUTE);
    expect(await org.call("browser_close", { sessionId: id })).toMatchObject({
      outcome: "result",
    });

    expect((await org.used()).browserHours).toBeCloseTo(0.75, 6);
  });

  it("close the session a call over the limit names", async () => {
    const org = await browserOrg();
    const id = sessionIdOf(await openBrowser(org));

    await org.seed("browserHours", 1);

    expect(await org.call("browser_snapshot", { sessionId: id })).toMatchObject({
      outcome: "plan_limited",
      sessionClosed: true,
    });
  });
});

describe("the ceiling on concurrent browser sessions", () => {
  it("refuses a Free org's second session, and lets it open one again once it closes the first", async () => {
    const org = await browserOrg();
    const first = sessionIdOf(await openBrowser(org));

    expect(await openBrowser(org)).toMatchObject({
      outcome: "plan_limited",
      refusal: { limit: "browserSessions", allowed: 1, pastDue: false },
    });
    // The refusal made no tool call.
    expect((await org.used()).requests).toBe(1);

    await org.call("browser_close", { sessionId: first });
    expect(await openBrowser(org)).toMatchObject({ outcome: "result" });
  });
});

describe("the computer", () => {
  const open = async (org: Org) => {
    const opened = await org.call("sandbox_open", { computer: true });

    if (opened.outcome !== "result") throw new Error(`the call came to ${opened.outcome}`);

    // SAFETY: `sandbox_open` answers the session in its structured content.
    return (opened.result["structuredContent"] as { session: string }).session;
  };

  const bash = (org: Org, session: string, command: string) =>
    org.call("sandbox_bash", { session, command });

  it("is unavailable on Free: a command that needs it is refused, and just-bash keeps working", async () => {
    const org = await computerOrg();
    const session = await open(org);

    expect(await bash(org, session, ON_COMPUTER)).toMatchObject({
      outcome: "plan_limited",
      refusal: { limit: "computer_hours", allowed: 0 },
    });
    expect(await bash(org, session, "echo hello")).toMatchObject({
      outcome: "result",
      result: { structuredContent: { exit_code: 0, stdout: "hello\n" } },
    });

    // `sandbox_open` and `sandbox_bash` counted; the refused command was taken back.
    expect((await org.used()).requests).toBe(2);
    expect((await org.used()).computerHours).toBe(0);
  });

  it("counts a Pay-as-you-go org's computer time, from the command that starts it to its idle minutes' end", async () => {
    const org = await computerOrg("payg");
    const session = await open(org);

    expect(await bash(org, session, ON_COMPUTER)).toMatchObject({ outcome: "result" });
    await org.advance(5 * MINUTE);
    expect(await org.call("sandbox_list", { session, path: "." })).toMatchObject({
      outcome: "result",
    });

    expect((await org.used()).computerHours).toBeGreaterThan(0);
    expect((await org.used()).computerHours).toBeCloseTo(5 / 60, 4);
  });

  it("refuses a Pay-as-you-go org's fourth computer, and frees one when its idle minutes end", async () => {
    const org = await computerOrg("payg");
    const sessions: string[] = [];

    for (let started = 0; started < 3; started += 1) {
      const session = await open(org);

      sessions.push(session);
      expect(await bash(org, session, ON_COMPUTER)).toMatchObject({ outcome: "result" });
    }

    const fourth = await open(org);

    expect(await bash(org, fourth, ON_COMPUTER)).toMatchObject({
      outcome: "plan_limited",
      refusal: { limit: "computers", allowed: 3 },
    });
    // Another command of a session whose computer runs is not another computer.
    expect(await bash(org, sessions[0] ?? "", ON_COMPUTER)).toMatchObject({ outcome: "result" });
    // just-bash is not a computer.
    expect(await bash(org, fourth, "echo hello")).toMatchObject({ outcome: "result" });

    await org.advance(COMPUTER_IDLE_MS + MINUTE);

    // A call of each session answers where its computer stands: stopped by its idle minutes.
    for (const session of sessions) {
      await org.call("sandbox_list", { session, path: "." });
    }

    expect(await bash(org, fourth, ON_COMPUTER)).toMatchObject({ outcome: "result" });
  });
});

describe("calls that end a use", () => {
  it("are never refused by the plan: a browser close, and a sandbox close, go through uncounted", async () => {
    const browser = await browserOrg();
    const id = sessionIdOf(await openBrowser(browser));

    await browser.seed("requests", 25_000);
    await browser.seed("browserHours", 1);

    expect(await browser.call("browser_profile_list")).toMatchObject({
      outcome: "plan_limited",
      refusal: { limit: "requests" },
    });
    expect(await browser.call("browser_close", { sessionId: id })).toMatchObject({
      outcome: "result",
    });
    expect((await browser.used()).requests).toBe(25_000);
    expect(await openBrowser(browser)).toMatchObject({ outcome: "plan_limited" });

    const computer = await computerOrg();
    const opened = await computer.call("sandbox_open", { computer: false });

    if (opened.outcome !== "result") throw new Error(`the call came to ${opened.outcome}`);
    // SAFETY: `sandbox_open` answers the session in its structured content.
    const session = (opened.result["structuredContent"] as { session: string }).session;

    await computer.seed("requests", 25_000);
    expect(await computer.call("sandbox_list", { session, path: "." })).toMatchObject({
      outcome: "plan_limited",
    });
    expect(await computer.call("sandbox_close", { session })).toMatchObject({
      outcome: "result",
    });
    expect((await computer.used()).requests).toBe(25_000);
  });
});

describe("calls made at once", () => {
  it("do not both open the last browser session the ceiling leaves", async () => {
    const org = await browserOrg();
    const outcomes = await Promise.all([openBrowser(org), openBrowser(org)]);

    expect(outcomes.filter((outcome) => outcome.outcome === "result")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.outcome === "plan_limited")).toHaveLength(1);
    expect((await org.used()).requests).toBe(1);
  });

  it("do not start more computers than the ceiling allows", async () => {
    const org = await computerOrg("payg");
    const sessions: string[] = [];

    for (let opened = 0; opened < 4; opened += 1) {
      const result = await org.call("sandbox_open", { computer: true });

      if (result.outcome !== "result") throw new Error(`the call came to ${result.outcome}`);
      // SAFETY: `sandbox_open` answers the session in its structured content.
      sessions.push((result.result["structuredContent"] as { session: string }).session);
    }

    const outcomes = await Promise.all(
      sessions.map((session) => org.call("sandbox_bash", { session, command: ON_COMPUTER })),
    );

    expect(outcomes.filter((outcome) => outcome.outcome === "result")).toHaveLength(3);
    expect(outcomes).toContainEqual(
      expect.objectContaining({
        outcome: "plan_limited",
        refusal: expect.objectContaining({ limit: "computers" }),
      }),
    );
  });
});
