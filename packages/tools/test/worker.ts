// The test Worker's entry (vitest.config.ts, project `tools`): test-only ControlPlanes, `@commissary/state`'s org-wide
// base composed with the Tools part (`composeControlPlane`), the Platform registry, SessionState, BrowserSession, and
// SandboxSession on real SQLite storage.
import { env } from "cloudflare:workers";
import type { Clock } from "effect";
import { BillingPart } from "@commissary/billing/state";
import { COMPUTER_MARKER } from "@commissary/core";
import { composeControlPlane, controlPlaneStub } from "@commissary/state";
import type { ToolsControlPlaneStub } from "../src/env.ts";
import { browserRun } from "../src/browser/browser-run.ts";
import { type BrowserSessionEnv, browserSessions } from "../src/browser/session-object.ts";
import { builtInProviders, ToolsPart } from "../src/state.ts";
import { fakeBrowserRun } from "./support/fake-browser.ts";
import { FakeComputerSandboxSession } from "./support/fake-computer.ts";
import type { SandboxSessionEnv } from "../src/sandbox/cloudflare/session.ts";
import { FakeBrowserSession } from "./support/fake-session-object.ts";
import { cloudManagedApps } from "./support/managed-apps.ts";

export { Platform, SessionState } from "@commissary/state";

export class BrowserSession extends FakeBrowserSession {
  static clock: Clock.Clock | undefined;

  constructor(ctx: DurableObjectState, sessionEnv: BrowserSessionEnv) {
    super(ctx, sessionEnv);

    if (BrowserSession.clock !== undefined) this.useClock(BrowserSession.clock);
  }

  protected override controlPlane(org: string): ToolsControlPlaneStub {
    return controlPlaneStub(env.BROWSER_CONTROL_PLANE.getByName(org));
  }
}

export { SandboxEgress, WorkspaceProxy, WorkspaceServiceProxy } from "../src/state.ts";

export class SandboxSession extends FakeComputerSandboxSession {
  static clock: Clock.Clock | undefined;

  constructor(ctx: DurableObjectState, sessionEnv: SandboxSessionEnv) {
    super(ctx, sessionEnv);

    if (SandboxSession.clock !== undefined) this.useClock(SandboxSession.clock);
  }

  protected override controlPlane(org: string): ToolsControlPlaneStub {
    return controlPlaneStub(env.COMPUTER_SANDBOX_CONTROL_PLANE.getByName(org));
  }
}

/**
 * The key whose value `true` makes a ControlPlane with a Billing part count what plans count of its Tools part (#241),
 * as on Commissary Cloud: tool calls, browser and computer time, and plan ceilings.
 */
export const PLANS_ON = "test:plans";

const billingParts = new WeakMap<DurableObjectState, BillingPart>();

const billingPartOf = (ctx: DurableObjectState): BillingPart => {
  const part = new BillingPart(ctx);

  billingParts.set(ctx, part);

  return part;
};

const plansOf = (ctx: DurableObjectState) => () =>
  ctx.storage.kv.get(PLANS_ON) === true ? billingParts.get(ctx) : undefined;

export class ControlPlane extends composeControlPlane({
  billing: (ctx) => billingPartOf(ctx),
  tools: (ctx, _env, core) => new ToolsPart(ctx, core, {}, { plans: plansOf(ctx) }),
}) {}

/** Commissary Cloud's ControlPlane, with a managed OAuth app for the catalog service `acme` (#207). */
export class CloudControlPlane extends composeControlPlane({
  tools: (ctx, _env, core) => new ToolsPart(ctx, core, {}, { managedApps: cloudManagedApps }),
}) {}

export class BrowserControlPlane extends composeControlPlane({
  billing: (ctx) => billingPartOf(ctx),
  tools: (ctx, env: Cloudflare.Env, core) =>
    new ToolsPart(
      ctx,
      core,
      {
        browser: browserRun(fakeBrowserRun()),
        browserSessions: browserSessions(env.BROWSER_SESSIONS),
      },
      { plans: plansOf(ctx) },
    ),
}) {}

/** A deployment's built-in toolkits from its bindings, without Browser Run: the sandbox toolkit only. */
export class SandboxControlPlane extends composeControlPlane({
  tools: (ctx, env: Cloudflare.Env, core) => new ToolsPart(ctx, core, builtInProviders(env)),
}) {}

/** A deployment that attached the sandbox's computer: the marker the deploy binds beside it (#223). */
export class ComputerSandboxControlPlane extends composeControlPlane({
  billing: (ctx) => billingPartOf(ctx),
  tools: (ctx, env: Cloudflare.Env, core) =>
    new ToolsPart(ctx, core, builtInProviders({ ...env, ...COMPUTER_MARKER }), {
      plans: plansOf(ctx),
    }),
}) {}

export default {
  fetch: () => new Response("Tools' test Worker serves no requests", { status: 404 }),
} satisfies ExportedHandler;
