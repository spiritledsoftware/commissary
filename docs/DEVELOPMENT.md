# Development guide

Developer notes for the TypeScript/Effect Worker. User-facing docs: [`README.md`](../README.md).
Design decisions: [`ARCHITECTURE.md`](ARCHITECTURE.md) (module layout, runtime topology, per-subsystem behaviour and
where it differs from Go).

The Go server ([router-for-me/CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)) is a reference, not the
authority (ADR 0019). It is not part of this repository: `pnpm install` (the `prepare` script, skipped when `CI` is set) clones it into
`.repos/CLIProxyAPI` as a read-only reference, and fast-forwards it at every later install (pnpm runs `prepare` each time);
`pnpm run repos:sync` (`tools/sync-reference-repos.sh`, a fast-forward of upstream `main`) refreshes it alone.
Go paths cited in code and docs (`internal/...`, `sdk/...`) are relative to that checkout.

## Requirements

- pnpm (the version in `package.json`'s `packageManager`, pinned again in `mise.toml`) and Node.js 22.22.3+ or
  24.11.1+ (`engines`: Alchemy's CLI needs them on Node.js; CI uses the version in `.node-version`). pnpm installs
  the dependencies and runs the scripts; Vite+ (`vite-plus`, a dependency: `pnpm exec vp`) is the toolchain, and
  everything runs on Node.js, alchemy included (ADR 0049). A global `vp` (viteplus.dev) works too: it hands over to
  the project's own.
- Go (only for `tools/fixturegen`) and the reference checkout above.

## Commands

Run from the repository root. `typecheck`, `test` and `build` run each package's script of that name through Vite
Task (`vp run`), which caches `typecheck` and `build`: run again with no change, a task replays its logs (and `build`
its output) instead of running. See "Workspace and tasks" below.

| Script                        | Purpose                                                                                                                                                                                                                                                                     |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm install`                | Install dependencies and clone/update the Go reference checkout (`.repos/`)                                                                                                                                                                                                 |
| `pnpm run repos:sync`         | Clone or fast-forward the reference repositories in `.repos/` (`tools/sync-reference-repos.sh`)                                                                                                                                                                             |
| `pnpm run dev`                | Builds the panel, then `alchemy dev`: the app (:1337), API (:1339) and state (:1338) Workers, and the auth Worker (:1340) with `COMMISSARY_MODE=cloud`, in workerd with emulated DO/KV/D1, hot reload (`ALCHEMY_STATE=local` avoids a Cloudflare login)                     |
| `pnpm run build`              | Build the control panel (`apps/web`) into `apps/web/dist/` (the Worker's assets, served at `/`)                                                                                                                                                                             |
| `pnpm --dir apps/web run dev` | Vite dev server for the panel on :5173 with hot reload, forwarding `/v9` to `pnpm run dev` (`COMMISSARY_DEV_URL`, default :1337) and `/api` to the auth Worker (`COMMISSARY_AUTH_DEV_URL`, default :1340)                                                                   |
| `pnpm run typecheck`          | `tsrs`, with the Effect diagnostics, over every program: each package's `typecheck` (Worker, panel, packages) and the root's deploy code (`typecheck:root`, `tsconfig.infra.json`)                                                                                          |
| `pnpm run lint`               | `vp lint` over the whole repository (type-aware rules through the tsrs bundled with Vite+, anti-slop and boundaries rules) + `vp fmt --check` + `tools/check-computerd.sh`                                                                                                  |
| `pnpm run format`             | `vp fmt`                                                                                                                                                                                                                                                                    |
| `pnpm run test`               | Each package's `vp test run`: the Worker's inside the Workers runtime (`@cloudflare/vitest-plugin`), the panel's and the packages' in Node.js; arguments go to every run (`pnpm run test --shard=1/3`)                                                                      |
| `pnpm run smoke`              | Builds the panel, boots `alchemy dev` with local state, waits for the Workers' ready lines, checks a few routes of each and an API key's journey across them, stops it (bundle + startup check); `COMMISSARY_MODE=cloud` runs Commissary Cloud with the auth Worker instead |
| `pnpm run plan`               | `alchemy plan`: preview infrastructure changes (needs a Cloudflare profile)                                                                                                                                                                                                 |
| `pnpm run deploy`             | `alchemy deploy`                                                                                                                                                                                                                                                            |
| `pnpm run destroy`            | `alchemy destroy`: delete every resource of a stage                                                                                                                                                                                                                         |
| `pnpm run logs`               | `alchemy logs` (`--tail`)                                                                                                                                                                                                                                                   |
| `pnpm run ci:setup`           | Deploy `stacks/github.ts`: CI's Cloudflare token, check service token and GitHub environments (`docs/DEPLOY.md`)                                                                                                                                                            |
| `pnpm run catalog:sync`       | Regenerate the bundled models.dev snapshot `packages/models/src/registry/catalog/models-dev.json` (`tools/sync-models-dev-catalog.ts [url\|file]`); the catalog additions are edited by hand                                                                                |
| `pnpm run toolkits:sync`      | Regenerate the bundled integrations.sh snapshot and its credentials in `packages/tools/src/catalog/` (`tools/sync-integrations-sh-catalog.ts [url\|file] [--fresh] [--no-credentials]`); the toolkit catalog additions are edited by hand                                   |

## Infrastructure

`alchemy.run.ts` is the composition root of the deployed resources (`stacks/github.ts`, a separate stack, holds CI's
credentials) (Alchemy v2, Effect-based); `infra/settings.ts` reads
the deploy settings (`.env`), `infra/access.ts` provisions Cloudflare Access. There is no Wrangler configuration. It
declares three Workers (ADR 0030): `State` (`apps/state`), which defines the Durable Objects and has no routes,
`Commissary` (`apps/app`), the app Worker, and `Api` (`apps/api`), the API Worker, which both bind them by the state
Worker's script name, and on Commissary Cloud a fourth, `Auth` (`apps/auth`), the auth Worker, which binds them too,
with the `SignIn` database. When you add a binding or variable, change three places together for each Worker that reads
it: its `env` in `alchemy.run.ts`, its `Env` interface (`apps/app/src/env.d.ts`, `apps/api/src/env.d.ts`,
`apps/auth/src/env.d.ts`), and its test bindings (`apps/app/vitest.config.ts`, `apps/api/vitest.config.ts`,
`apps/auth/vitest.config.ts`, which mirror the deployed Workers: compatibility
settings, Durable Objects, `*.bin` Data modules). One that `@commissary/state`'s Durable Object classes read also goes into
`StateObjectEnv` (`packages/state/src/env.ts`), the state Worker's `env` in `alchemy.run.ts` and
`apps/state/src/env.d.ts`, and the state test Worker's bindings (`packages/state/vitest.config.ts`;
its `test/env.d.ts` follows `StateObjectEnv`); one the Models part reads, into `ModelsPartEnv` and the state Worker's
`env` the same way. The app's and the API's test Workers run those classes too, so they bind them as well; one that only
the classes read (the secrets keys) is declared for their tests in `apps/app/test/env.d.ts` and `apps/api/test/env.d.ts`,
not in the Workers' `Env`. One Models reads also goes into `ModelsBindings` (`packages/models/src/env.ts`)
and the Models test Worker's bindings (`packages/models/vitest.config.ts`; its `test/env.d.ts` follows `ModelsBindings`,
`StateObjectEnv` and `AuthBindings`); one Billing reads, into `BillingBindings` (`packages/billing/src/env.ts`) and the
Billing test Worker's (`packages/billing/vitest.config.ts`, `test/env.d.ts`), and in each Worker that serves a surface
Billing guards (`apps/api` today) in its `src/env.d.ts` and `vitest.config.ts`. Tools reads `CONTROL_PLANE`, `PLATFORM`,
`APP_DOMAIN` and `USAGE` (`ToolsBindings`, `packages/tools/src/env.ts`); one it comes to read goes there and
into `packages/tools/vitest.config.ts` the same way. Its ControlPlane part reads the optional `BROWSER` (Browser Run,
#212) from the state Worker's env (`ToolsPartEnv`, which `apps/state/src/env.d.ts` includes), as the Models part reads
`ModelsPartEnv`; the app Worker binds it too, for `/me` only (`AppBindings`). No test config binds it: the Tools test
Worker hands its part a fake (`packages/tools/test/worker.ts`), and an app test that needs it passes one
(`fakeBrowserRun`). The part and the sandbox's `SandboxSession` objects also read `LOADER` (the Worker Loader) and
`SANDBOX_SESSION` (#222), which every state Worker binds; Miniflare runs both, so the Tools, app and API test configs
bind them (`workerLoaders`, a Durable Object namespace) and their test Workers export `SandboxSession`,
`SandboxEgress` and `WorkspaceServiceProxy` beside the ControlPlane.

Under `pnpm run dev` with `COMMISSARY_MODE=cloud`, Commissary Cloud's OAuth server for MCP clients (#200) is on, with its KV
namespace emulated: its issuer is the app Worker (`http://localhost:1337`) and its resource the API Worker's `/mcp`
(`http://localhost:1339/mcp`), so an MCP client on the same machine can sign in against them (the consent page's
`__Host-` cookie is `Secure`, which browsers accept on `localhost`).

**Known limitation: `alchemy dev` has no browser.** Browser Run's `quickAction()` has no local emulation
(its remote mode would need a Cloudflare login), so `alchemy.run.ts` binds `BROWSER` on deployed stages only, whatever
`COMMISSARY_BROWSER` says: under `pnpm run dev` and `pnpm run smoke` there is no browser toolkit, and `/me` reports no browser
binding. Its behaviour is covered by the Tools tests over a fake binding; trying it for real takes a deployed stage (a
PR preview).

`tools/workers/worker-configuration.d.ts` holds the Workers runtime types for the compatibility date and flags in
`alchemy.run.ts`, shared by every program that runs in workerd (`apps/app`, `apps/api`, `packages/state`, `packages/models`, `packages/billing`, `packages/tools`; each declares its own
`Env`). Regenerate it when those change (Wrangler is used only as a type generator here):

```bash
printf '{"name":"t","main":"apps/app/src/index.ts","compatibility_date":"2026-08-01","compatibility_flags":["nodejs_compat","global_fetch_strictly_public"]}' > /tmp/rt.json
pnpm dlx wrangler@4 types --include-env=false -c /tmp/rt.json tools/workers/worker-configuration.d.ts
```

then restore the three-line header comment. Durable Object classes are SQLite-backed; Alchemy derives their class migrations from the
`DurableObject` bindings (renaming a class needs `className`/`transferredFrom`, see the Alchemy docs). The state
Worker's bindings carry `transferredFrom: "Commissary"`, which moved the namespaces out of the app Worker
(`docs/DEPLOY.md`, "The Workers"); it does nothing once a stage has moved, and stays.

Under `alchemy dev` the state Worker runs its dev entry (`apps/state/src/dev.ts`: its classes plus the dev-only
`DevStateBridge` entrypoint), and the app, API and auth Workers run theirs (`src/dev.ts`), which bind no Durable
Objects; `alchemy.run.ts` picks them on the dev flag only, so a deploy never does. The local dev registry reaches another
Worker's Durable Object by its hex id (alchemy's and miniflare's registry proxy: `getActor(…, ctx.id.toString())`,
[cloudflare/workerd#7286](https://github.com/cloudflare/workerd/issues/7286)), which drops `ctx.id.name`, the name a
ControlPlane learns its org from. So each dev entry replaces the state namespaces of its `env` with bridged ones
(`devBridgedEnv`, `@commissary/state/dev-state-bridge`) whose stubs record each call chain and send it, with the
object's name, over a service binding (`DEV_STATE_BRIDGE`) to the state Worker's `DevStateBridge`, which replays it on
a real stub of its own objects. Service-binding RPC to a named entrypoint keeps working through the dev registry, so
every Worker sees the state Worker's one copy of each object. No dev entry, nor the bridge, is in a deployed bundle.
`pnpm run smoke` waits for each Worker's ready line. Deployed, Cloudflare sets `ctx.id.name` for an object reached by
`getByName` (Durable Object ID docs), so the preview deploy is where the script-name bindings are checked. Locally the
panel names its own origin as the client API's address; the API Worker answers on :1339.

With `COMMISSARY_MODE=cloud` (in the shell or `.env`) `pnpm run dev` runs Commissary Cloud: the auth Worker (`apps/auth`)
starts too, on :1340, with a local `SignIn` database, Turnstile's always-passing test keys unless `TURNSTILE_*` are set,
and the app Worker on :1337 as its app origin (a host-only `localhost` session cookie spans the ports). Sign-in with
GitHub or Google needs an OAuth app of your own whose callback is `http://localhost:1340/api/auth/callback/github` (or
`/google`) in `SIGN_IN_*`. `COMMISSARY_MODE=cloud pnpm run smoke` checks it (CI's `smoke (alchemy dev, Commissary Cloud)`),
and the panel's dev server forwards `/api` to the auth Worker (`COMMISSARY_AUTH_DEV_URL`).

### State RPC: expand, then contract

The state Worker deploys before its callers (ADR 0030), and while a deploy rolls out an old caller can meet a new
ControlPlane, SessionState or Platform, or the other way round. So a change to their RPC (methods, arguments, results,
a part's methods) is made in steps, one release apart:

1. **Expand**: add the new method or field next to the old one; the state Worker answers both, and a new field is
   optional for the old caller.
2. **Switch** the callers to it.
3. **Contract**: remove the old method or field a release later, once no deployed caller uses it.

A method that is only added, with no change to an existing method's arguments or results, may ship in the same release as
its first caller: the state Worker deploys first, so no caller meets a ControlPlane without it.

A new kind of result goes the same way: an old caller that meets a value it does not know may fail on it. So the new
caller asks for the new values with a flag, and the state Worker answers a call without it in the old values: the
Tools part's `callTool` returns the approval outcomes only to a call with `approvalOutcomes: true` (#201), and an API
Worker from before them gets a call that waits for approval as `failed`. A browser session's object answers a call
with its browser time only when the call passes its metering (#214, an optional last argument), and the bare tool result
to a Tools part from before; the part takes such a bare answer from an object from before as one that used no browser
time (`session-object.ts`). A sandbox session's object does the same with its computer time (#224, `SessionMetering`,
an optional last argument of each call, `cloudflare/session.ts`): its answers only add `computerTime`, a call without
metering meters nothing. Its new method `stopForLimit` may meet an object from before it, whose call fails: the part
takes any failure of it as "no computer stopped" (`Effect.orElseSucceed`, answering `false`, in
`ToolsPart.#stopComputer`), which is what such an object, metering nothing, would answer. The object's reports of
computer time no call charged (`ToolsPart.sandboxComputerTime`, from its alarm) are tried again until they go through,
so one that meets a part from before is only late. The plans' counting of Tools (#241) is expand-only in the same
way: a call refused by a plan is answered `plan_limited` only to a call with `planOutcomes: true` (`failed` to one from
before); the sessions' reports (`browserSessionClosed`, `sandboxComputerTime`) take the time's milliseconds as a new
optional last argument, which an object from before does not send (that time is then not counted); and a sandbox
session's `ComputerTime` may carry `runsUntil`, which a part from before ignores and an object from before leaves out (its
computer then reads as not running, so counts toward no ceiling).

A deploy of the state Worker resets its Durable Objects, and the calls in flight fail with "Durable Object reset because
its code was updated." The app and the API Worker retry such a call once, on a new stub (`retryOnCodeUpdate`,
`packages/state/src/code-update-retry.ts`, applied to the `env` in each `src/index.ts`); a call cut off by the reset
may have stored its writes before, so it may run twice. ControlPlane part calls (`controlPlaneOf(env, org).models().x()`)
dispatch as single plain-data `invokePart` RPC calls (no `RpcTarget` stub crosses the boundary), so every part call is
retried on a fresh stub; for the expand-then-contract rollout, `composeControlPlane` temporarily keeps a legacy
`ControlPlane.prototype[name]` `RpcTarget` shim (invisible to TypeScript, removed in the follow-up release) so older
caller Workers keep answering while `State` deploys ahead of them. So a `callTool`
retried after a reset may count once more toward the plan's free usage (#241) than the call made: the count and the work
are not one atomic step across the reset, as a Spend charge is not either.

## Layout

`ARCHITECTURE.md` ("Layout" plus one section per subsystem) is the map. The repository is a pnpm workspace
(`packages` in `pnpm-workspace.yaml`): Workers and the panel in `apps/`, libraries in `packages/`, under the scope `@commissary/*`.

- `apps/app` (`@commissary/app`): the app Worker (`Commissary`): panel and the management API; it binds the state Worker's Durable Objects and, on Commissary Cloud, the auth Worker. `src/access` (the gate middleware over `@commissary/auth`),
  `src/http` (router, the client API's 404, plain 404s),
  `src/management` (the org-wide management routes, panel serving, path zones, the role table, org addressing),
  `src/hosted` and `src/sso` (Commissary Cloud's sign-in page, the auth Worker's RPC and single sign-on), `src/platform`
  (org deletion), `src/dev.ts` (its `alchemy dev` entry over the bridge, "Infrastructure");
  `test/` (workerd tests through its router or `fetch`; `test/worker.ts` is the test Worker, with a fake auth Worker,
  `FakeSignIn`). It mounts Models explicitly, through
  `@commissary/models/api` and `/management` only ("Lint and format", `boundaries`), and Tools likewise
  through its `/api` and `/management`.
- `apps/api` (`@commissary/api`): the API Worker (`Api`, ADR 0030): the client API of every area and the cron jobs; it
  binds the state Worker's Durable Objects. `src/http` (router, the client gate, CORS, hosts: a 404 for every other
  path, `/healthz`), `src/scheduled.ts` (the cron runner), `src/dev.ts` (its `alchemy dev` entry over the bridge,
  "Infrastructure"); `test/` (workerd tests through the client API's router or `fetch`, two projects: self-hosted and
  Cloud; `test/worker.ts` is the test Worker). It mounts Models through `@commissary/models/api` only, and Tools (its
  cron task) through `@commissary/tools/api`.
- `apps/state` (`@commissary/state-worker`): the state Worker (ADR 0030). `src/index.ts` exports the ControlPlane
  (`src/control-plane.ts`: `@commissary/state`'s org-wide base composed with `@commissary/models/state`'s,
  `@commissary/billing/state`'s, and `@commissary/tools/state`'s parts), SessionState, Platform and `@commissary/tools/state`'s BrowserSession, and answers
  every request 404; `src/env.d.ts` declares what the classes read; `src/dev.ts` adds the dev-only bridge
  ("Infrastructure"). No tests of its own: the app's, the API's and the auth Worker's test Workers run its classes.
- `apps/auth` (`@commissary/auth-worker`): the auth Worker (`Auth`, ADR 0030), Commissary Cloud only: Better Auth on the
  auth host and its `SignIn` database, and the `SignInService` RPC the app Worker calls. `src/http` (router, CORS for the
  app origin, the sign-in routes, `/healthz`), `src/sign-in` (Better Auth, sessions and the RPC's D1 work, the SSO
  plugin's adapter, Turnstile), `src/dev.ts` (its `alchemy dev` entry over the bridge); `test/` (workerd tests, one
  project `hosted`; `test/worker.ts` exports the entry and the state Worker's classes).
- `packages/models` (`@commissary/models`): the Models area (#134, #151). `handlers` (inbound protocols and the shared
  execution pipeline), `executor` (one directory per provider, the `Thinking` service, `translateRequestForExecutor`
  with the Codex rewrites), `credentials` (credential pool, selection, token refresh), `registry` (model catalogs and
  `/models`), `config` (with the payload rules), `oauth`, `quota`, `usage` (D1 usage records), `grants`,
  `signature` (the `CACHE` KV store of signatures), `session-routing`, `management` (its management routes), the
  ControlPlane part, the client-API HTTP helpers, the request trace, its cron tasks and its org-deletion step. Three
  entry points and no root export: `./api` (the API Worker's: client API routes, request trace, cron tasks,
  `ModelsEnv`), `./management` (the app Worker's: management routes, OAuth callbacks, role-table entries, org-deletion
  step, its section of the org export) and `./state` (the state Worker's: `ModelsPart`); `./testing` holds what the
  Worker's tests need of it. Two more exports serve Node.js code at the root, not the Workers: `./auth-index-key` (the
  `auth_index` key constants, for `alchemy.run.ts`) and `./models-dev` (the models.dev trim, for
  `tools/sync-models-dev-catalog.ts`); the root lists the package as a dev dependency for them. It reads its bindings
  through `ModelsEnv`, its ControlPlane part's through `ModelsPartEnv`, and may import `@commissary/state`, `auth`,
  `translation`, `json`, `contract`, `core`, `effect`, `fzstd`, `yaml` and the runtime modules
  `tools/oxlint/boundaries` lists: nothing from `apps/`.
- `packages/billing` (`@commissary/billing`): Commissary Cloud's billing area (ADR 0042, #236), shaped like Models: plans
  (`free`, `payg`), free usage counted per org per calendar month in UTC (requests, tool calls, browser hours, computer
  hours; Tools counts the last three through `PlanMeter`, #241), the Free plan's stop (`429 plan_limit_reached`),
  the request-rate ceiling per plan, `GET /billing`, its ControlPlane part (`BillingPart`) and its org-deletion step. It
  does nothing on a self-hosted Commissary. Entry points `./api` (what the API Worker and the areas that count call:
  `limitClientRate`, `countRequest`, `uncountRequest`, `BillingEnv`), `./management` (the app Worker's: the route, the
  org-deletion step), `./state` (the state Worker's: `BillingPart`) and `./testing`; `./plan` (the constants) serves
  `alchemy.run.ts`, not the Workers. It may import `@commissary/state`, `auth`, `contract`, `core`, `effect` and the
  runtime modules `tools/oxlint/boundaries` lists, and no other area; Models and Tools import its `./api` only. Its tests run in
  workerd against `packages/billing/test/worker.ts`, a test-only ControlPlane (state's base composed with its part).
- `packages/tools` (`@commissary/tools`): the Tools area (#196): toolkits built from remote MCP servers, their
  credentials, tool lists and prices. `toolkits` (names, the store, resolving the tools a caller sees, credential
  secrets, prices, the bounds of input schemas derived from documents), `usage` (the usage record of a tool call), `mcp`
  (a minimal Streamable HTTP MCP client, behind the outbound guard), `openapi` (OpenAPI documents read into tool lists,
  and the requests their tools make), `graphql` (GraphQL schemas, introspected or uploaded, read into tool lists, and
  the requests their tools make), `http` (the HTTP-call path API-calling kinds share), `management` (its management
  routes, role-table entries, its section of the org export), the ControlPlane part, its cron task (refreshing tool
  lists) and its org-deletion step. Three entry points like Models': `./api` (the API Worker's: cron tasks, `ToolsEnv`),
  `./management` (the app Worker's) and `./state` (the state Worker's: `ToolsPart` and the browser sessions' Durable
  Object, `BrowserSession`, and the sandbox's `SandboxSession`, `SandboxEgress` and `WorkspaceServiceProxy`);
  `./testing` serves fake MCP servers to the Worker's tests (`fakeMcpServer`, `serveFakeMcpServers`), a fake Browser Run
  binding (`fakeBrowserRun`) and the browser sessions' object over a fake provider's browsers (`FakeBrowserSession`,
  `browserSessionStub`), and holds Tools' usage writer (`insertToolCallRecord`), with which other tests seed tool calls'
  records. `browser` holds the browser toolkit (#212) and its sessions (#213), `sandbox` the sandbox toolkit (#222),
  `catalog` the toolkit catalog (#207); one more export serves Node.js code, `./integrations-sh` (the integrations.sh
  trim, for `tools/sync-integrations-sh-catalog.ts`). It reads its bindings through `ToolsEnv` (`CONTROL_PLANE`,
  `PLATFORM`, `APP_DOMAIN`, `USAGE`, the usage database its tool calls' records go into, and `CACHE`, where the toolkit
  catalog's refreshed registry is kept) and may import `@commissary/state`, `auth`, `contract`, `core`, `effect` and the runtime
  modules `tools/oxlint/boundaries` lists, and `@commissary/billing`'s `./api` only (`PlanMeter`, which counts tool
  calls, browser and computer time on Commissary Cloud, and `planRefusalText`); nothing from `apps/` or Models. The MCP
  endpoint reads `BillingEnv` too, to word a plan's refusal (the API Worker's context provides it).
- `apps/web` (`@commissary/web`): the control panel (below).
- `packages/auth` (`@commissary/auth`): request-side authentication (#132). The principal and `AccessPrincipal`, roles,
  Access JWT verification, the cross-site checks, API and management keys (their text and the per-isolate caches of
  verified keys), admission and `syncOrgIndex`, Commissary Cloud's suspension checks and rate limit, and the two gates
  behind the entry points `authenticateClient` and `authenticateManagement`; `./sso` holds the pure parts of single sign-on,
  `./testing` the Access test helpers and an in-memory `AuthDirectory`. It reads `AuthConfig` and reaches state through
  its `AuthDirectory` service (the adapter: `@commissary/state`'s `auth-directory.ts`), never through bindings or the
  stores; the Worker passes in what its routes say (path zones, role table, org addressing: `src/management/zones.ts`,
  `policy.ts`, `org-address.ts`). It also holds the ownership rules the areas share (`ownership.ts`: `Scope`,
  `FULL_ACCESS`, `accessTo`, beside `Viewer`), which Models and Tools both apply. It may import `@commissary/core`, `@commissary/contract`, `effect` and `jose` only.
- `packages/contract` (`@commissary/contract`): the management API contract, shared by the Worker and the panel.
- `packages/core` (`@commissary/core`): the foundation without bindings, for code that two or more packages or apps
  need (today auth, state, Models and the Worker import it). `src/org.ts` (the org model: `OrgId`, `newOrgId`, `OrgSlug`, `GLOBAL_ORG`,
  `DEFAULT_ORG_SLUG`, `CurrentOrg`, org-scoped names), `src/errors.ts` (the shared tagged errors), `src/hash.ts`
  (`sha256Hex`), `src/logging.ts` (`redactHeaders`), `src/observability/` (`causeSummary`, the Workers Logs logger),
  `src/http/management.ts` (the management replies and the text, query and `If-Match` readers, `handled`),
  `src/http/route-services.ts` and `src/execution-context.ts` (`WorkerExecutionContext` over a structural
  `InvocationContext`, so core needs no Workers types, and `holdInvocation`), `src/area.ts` (what an area hands the
  Workers: `ScheduledTask`, `OrgDeletionStep`), all behind the one export `.`. It may
  import `effect` and `node:crypto` only: no bindings, no Workers APIs, no other workspace package. The per-request
  context (`requestContext`, `src/worker-env.ts`) stays in the Worker, which provides its env views; the ControlPlane
  stubs (`controlPlaneOf`, `controlPlane`) and the JSON body readers `bodyJson`/`bodyObject` (they return
  `@commissary/json` values) are `@commissary/state`.
- `packages/state` (`@commissary/state`): the org-wide state on Durable Objects (#134, #149). The ControlPlane's org-wide
  base (`src/control-plane.ts`) and its stores (`src/members`, `src/api-keys`, `src/management-keys`, `src/sso`,
  `src/secrets`, the `SessionState` instances), `composeControlPlane` (`src/compose.ts`: the base with the areas' parts,
  plain internal classes invoked via `invokePart`) and its client stub proxy (`src/control-plane-stub.ts`:
  `controlPlaneStub` / `controlPlaneOf`, `stub.models().x()`), the Platform registry (`src/platform`), the
  general-purpose lease store (`src/lease.ts`), `SessionState` (`src/session-state`: class, client, protocol, engine),
  the stub helpers (`controlPlaneOf`, `controlPlaneStub`, `platformOf`, `currentControlPlane`, the management routes' `controlPlane` and
  body readers), the retry on a code-update reset (`retryOnCodeUpdate`) and the one `AuthDirectory` adapter, all behind the one export `.`; `./spend` holds
  Spend limits (`src/spend`: model, calendar, store, ledger, the `SpendService` the base owns; pure, so Node.js tests
  import it too); `./testing` holds the workerd test helpers
  (`tablesOf`, `storedText`, `alarmOf`, `evictControlPlane`, `runInControlPlane`, `inObjectPart`, `fakeControlPlaneStub`, `ORG_WIDE_TABLES`, and the in-memory Spend book `MemorySpendBook`
  with `limit` and `USD`). It reads its bindings through `StateEnv` and its
  classes' settings from `StateObjectEnv`, and may import `@commissary/auth`, `@commissary/core`,
  `@commissary/contract`, `@commissary/json` and `effect` only: nothing from an area's code or `apps/`.
- `packages/json` (`@commissary/json`): the gjson/sjson path engine over parsed JSON, the `Json` types, `isValidJson`,
  `compactJson` and `stableStringify`. Depends on nothing.
- `packages/translation` (`@commissary/translation`): pure sync translation. `src/translator` (the `TranslatorRegistry`
  and one directory per format pair), `src/thinking`, `src/signature`, `src/tokenizer` and `src/sse.ts` are internal
  modules behind the exports `.` (the registry, the built-in translators, the model lookup, the summary hooks and the
  translator helpers the executors reuse), `./thinking`, `./signature`, `./tokenizer`, `./formats`, `./sse` and
  `./testing`. It may import `effect`, `@commissary/json` and `node:crypto` only: no Workers APIs, no other workspace
  package. Executors install the attempt's model lookup and signature cache around each synchronous translator call
  (`withModelInfoLookup`, `withSignatureContext`); the `CACHE` KV store of signatures is Models'
  (`packages/models/src/signature/store.ts`).
- The root stays the deploy root: `alchemy.run.ts`, `infra/`, `migrations/` (D1 schema), `stacks/`, `tools/` (with
  `tools/fixturegen`, Go programs that emit golden fixtures, see below), `go.work`, `.repos/`, `docs/` and the lint,
  format and commit configs.

## Workspace and tasks

Internal packages are source-only: `package.json` `exports` point at TypeScript in `src/` (`./*` → `./src/*.ts` for
the contract, named entry points for the others; `./testing` at `test/testing.ts`, "Tests" below), there is no build step, and whatever imports a package compiles it
(Alchemy's bundler, Vite, Vitest). Import a module by its subpath, e.g. `@commissary/contract/api` or
`@commissary/translation/thinking`. `apps/app` imports nothing from `apps/web` and only the state Worker's classes
from `apps/state` (types in `src/`, the classes in its test and dev entries), `apps/api` only the classes' types (and
the classes in its test entry), `apps/web` imports only
`@commissary/contract` from the workspace, and packages import nothing from `apps/` (lint rule). Versions that several packages share (`effect`, `tsrs`, `vitest`, …)
are pinned once in `pnpm-workspace.yaml`'s `catalog`, named `catalog:` in each package's `package.json` so
they cannot drift apart (two copies of `effect` in one bundle break its services).

The root `package.json` runs the tasks with Vite Task (`vp run`, ADR 0049): `typecheck` runs each package's script of
that name (`vp run -r --parallel --concurrency-limit 10 --cache typecheck`) and then the root's `typecheck:root` (the deploy code), `build`
each package's `build` (the panel's only), and `test` each package's `test` (`tools/test.sh`, "Tests" below). `lint`
is no task: one `vp lint` and one `vp fmt --check` over the repository, and the computerd version check. The packages
depend on each other's sources, not on build output, so no task waits for another package's (`--parallel`).

`typecheck` and `build` are cached. Vite Task records the files a task reads (and the files it writes, which a cache
hit restores) and runs it again when one of them changes, so a change in `packages/contract` re-runs the
`typecheck` of every package that imports it, and a change to a root file a package reads (`tools/vitest/`,
`tools/workers/`, `infra/bundle.ts`, `migrations/`, …) re-runs that package's; no task lists its inputs. A cached task
runs in a cleaned environment (`PATH`, `HOME`, `CI` and a few more), which is
why `test` is not cached: its runs read `COMMISSARY_TEST_*` ("Tests" below). The cache is local
(`node_modules/.vite/task-cache`, one per git worktree); there is no remote cache. `vp run --no-cache <task>` ignores
it, `vp cache clean` empties it, and `vp run -v` or `vp run --last-details` says why each task ran.

## Model catalog

Every provider's models come from models.dev plus the catalog additions (ADR 0020; `docs/ARCHITECTURE.md`, "Model registry
and `/models` endpoints"). Three things are checked in under `packages/models/src/registry/catalog/`:

- `models-dev.json`: the trimmed models.dev snapshot a fresh deploy starts from. `pnpm run catalog:sync` regenerates it from
  `https://models.dev/api.json` (or a URL or saved file given as argument); syncing a trimmed file rewrites it unchanged.
  A deployed Worker refreshes its own copy every 3 hours and from the Models page ("Refresh catalog").
- `additions.json`: what models.dev lacks (models it does not list, facts such as `thinking.dynamicAllowed`, Codex plans,
  `include`/`exclude` patterns). Edited by hand; the format and precedence ("an addition only fills gaps") are in the header
  of `packages/models/src/registry/catalog-additions.ts`. A wrong value for a model models.dev lists is fixed at models.dev, not overridden here.
- `codex_client_models.json`: the Codex client catalog, kept in its own format.

`packages/models/test/unit/catalog-build.test.ts` checks the trim, the build, the additions' rules and that every id the Go server served is
still served.

## Toolkit catalog

The toolkit catalog (#207; `docs/ARCHITECTURE.md`, "Toolkit catalog") comes from integrations.sh plus the toolkit catalog
additions. Three files are checked in under `packages/tools/src/catalog/`:

- `integrations-sh.json`: integrations.sh's index (`https://integrations.sh/api.json`) trimmed to the MCP servers, OpenAPI
  documents and GraphQL endpoints Commissary can build, the snapshot a fresh deploy starts from. `pnpm run toolkits:sync`
  regenerates it (or from a URL or saved file given as argument); syncing a trimmed file rewrites it unchanged. A deployed
  Worker refreshes its own copy every 3 hours. The formatter leaves it alone (`fmt.ignorePatterns` in `vite.config.ts`).
- `integrations-sh-credentials.json`: how each of those sources signs in, by its slug, from its domain's v3 document
  (`https://integrations.sh/api/<domain>/surface`), which the same command fetches for every kept domain (≈2,000; four at
  a time, retried on `429` and `5xx`, a few minutes). The documents are cached under `node_modules/.cache/integrations-sh/`,
  so a run that stops resumes; `--fresh` fetches them all again, `--no-credentials` skips them (the snapshot only). A
  domain whose document cannot be fetched keeps what the file had for it. One source per line; the formatter leaves it
  alone too.
- `additions.json`: featured services, what integrations.sh lacks (Google's Discovery documents), corrections, managed
  OAuth apps and tool overrides. Edited by hand; the format and precedence are in the header of
  `packages/tools/src/catalog/additions.ts`. Unlike a model catalog addition, a correction wins over integrations.sh: give
  its `reason`, and offer it upstream (an issue or pull request of `UsefulSoftwareCo/integrations`) named in `upstream`.

`packages/tools/test/unit/toolkit-catalog.test.ts` checks the trim, the services, search, the credential mapping, the
additions' rules and that everything the bundled additions name exists in the bundled catalog.

## Control panel (`apps/web`)

React 19 + Vite, Effect Atom (`effect/reactivity`, `@effect/atom-react`) for server state and TanStack Router (code-based
routes in `apps/web/src/router.tsx`). It calls the management API through the shared Effect `HttpApi` contract in
`packages/contract` (imported as `@commissary/contract/*`; the contract imports `effect` only, so it stays browser-safe,
and its own `tsconfig.json` checks it with neither DOM nor Workers types). `apps/web/tsconfig.app.json` type-checks the
panel with DOM types, `tsconfig.node.json` the Vite and Vitest configs and the tests. The tests (`apps/web/test/`)
cover the DOM-free modules of `src/lib` and run in Node.js, in UTC. Design context: `PRODUCT.md` and `.impeccable/`.

Local loop: `pnpm run dev` in one terminal, `pnpm --dir apps/web run dev` in another, open http://localhost:5173 (the
dev Access bypass applies). The build output in `apps/web/dist/` is gitignored; `pnpm run dev` and `pnpm run smoke` build it
first, CI before smoke and deploy. A new top-level page needs its path segment in `PANEL_SECTIONS`
(`apps/app/src/management/zones.ts`) so the Worker serves `index.html` for it.

## Tests

Every package and app keeps its tests in `test/` (no `*.test.ts` in `src/`) with its own `vitest.config.ts`. A test
lives in the lowest package that holds all the code it exercises; a test that goes through a Worker's router or `fetch`
stays with that Worker.

- **Runtime.** A package tests in plain Node.js unless the code under test needs a binding or a Durable Object. The
  app and the API Worker's tests run in workerd (`@cloudflare/vitest-plugin`, two projects each: self-hosted and Cloud)
  against their test Workers, `apps/app/test/worker.ts` and `apps/api/test/worker.ts`, which re-export the Worker's
  handler and the state Worker's Durable Objects so they run in one isolate with no auxiliary Worker (#135); the auth
  Worker's (`apps/auth/test/worker.ts`, one project, `hosted`) likewise. The app Worker's Cloud tests bind a fake of the
  auth Worker (`FakeSignIn`, reached over RPC through `ctx.exports`), whose sessions they start themselves; Better
  Auth's own flows are tested in `apps/auth`. A request to the app's test Worker with the header `x-test-api-worker`
  goes to the API Worker's handler (`@commissary/api`, a dev dependency of the app) with the same bindings, as zone
  routes send the client API there on a stage with one host: the one test that follows an MCP client from the app host's
  OAuth server to `/mcp` (`test/hosted/mcp-oauth.test.ts`, #200) uses it. It is the only flow that crosses both Workers. A test that goes through the client API's
  router or `fetch` is the API Worker's; one that needs an org, member or API key there sets it up straight through the
  Durable Objects (`apps/api/test/support/client.ts`), since the management routes that make them are the app Worker's.
  So do
  `@commissary/state`'s (one project, `state`: a test Worker of its own, `packages/state/test/worker.ts`, exports the
  ControlPlane's base composed with two dummy area parts, the Platform registry and SessionState, on real SQLite
  storage; its bindings are declared in `test/env.d.ts`); `@commissary/models` has two projects (#135): `models-unit`
  runs `test/unit/` in Node.js (the tests whose modules reach no binding and no `cloudflare:*` module), `models` the
  rest in workerd against `packages/models/test/worker.ts`, a test-only ControlPlane (state's base composed with the
  Models part by `composeControlPlane`, as a Worker composes it) with the Platform registry and SessionState, its
  `CACHE` and `USAGE` and the bindings `test/env.d.ts` declares. `@commissary/billing` has one workerd project
  (`billing`): its test Worker, `packages/billing/test/worker.ts`, is a test-only ControlPlane (state's base composed
  with the Billing part) with the Platform registry and SessionState, on real SQLite storage; the bindings are in
  `test/env.d.ts`, and the rate-limit bindings are not bound in `vitest.config.ts` (tests inject their own). Models' client API harnesses put the routes behind
  `@commissary/auth`'s client gate (`test/support/client-gate.ts`), not the Worker's. The panel's and the other
  packages' tests run in Node.js. A test that restarts a ControlPlane uses `evictControlPlane(stub)` from
  `@commissary/state/testing` (unwrapping the client-side `controlPlaneStub` proxy for workerd's `evictDurableObject`;
  no part-stub disposal is needed since area parts are not `RpcTarget`s). `@commissary/tools` has two projects the same way:
  `tools-unit` (`test/unit/`, Node.js) and `tools` (workerd, `packages/tools/test/worker.ts`: state's base composed
  with the Tools part only, and three more ControlPlanes whose browser toolkit runs on a fake Browser Run binding or a
  fake second browser provider, or that gains the fake binding when a test restarts it, the browser sessions'
  object over a fake provider's browsers, `test/support/fake-sessions.ts`, and two whose sandbox toolkit runs on real
  sandbox sessions or a fake second sandbox provider). Its upstreams are fakes the tests serve by
  replacing the isolate's `fetch`, which the ControlPlane in the same isolate calls: one routing `fetch` hands each
  request to the fake of its origin (`test/support/fake-fetch.ts`, `serveFakeServers`; the Worker's tests install it as
  `serveFakeMcpServers` from `@commissary/tools/testing`), fake MCP servers (`fakeMcpServer`) and fake HTTP servers for
  OpenAPI toolkits' documents and calls and GraphQL toolkits' endpoints (`test/support/http-server.ts`,
  `fakeHttpServer`, which records each request with its body; a fake GraphQL endpoint runs the introspection query it
  is sent with graphql-js's `graphqlSync`).
- **Package config.** A workerd package's `vitest.config.ts` uses `cloudflareTest` with its test Worker, the deployed
  Worker's compatibility settings and the bindings its env view names; its tsconfig adds the shared Workers runtime
  types and `@cloudflare/vitest-plugin/types`. A Node.js package's `vitest.config.ts` is
  `defineConfig(nodePackageTests("<name>"))` from
  `tools/vitest/node-package.ts`: one project named after the package over `test/**/*.test.ts`, and the `binModules`
  Vite plugin, which loads `*.bin` imports as the `ArrayBuffer` a Workers `Data` module gives (the Worker bundles them
  with that module rule, so binary assets behave the same in both runtimes). It sets `passWithNoTests`: CI's shards
  reach every package, and a package with fewer test files than shards gets none in some. The package's tsconfig
  includes `src`, `test` and `vitest.config.ts` with Node.js types but no Workers types.
- **Shared helpers.** A package whose fixtures or helpers its dependants' tests need exports them as `./testing`
  (`test/testing.ts`), e.g. `@commissary/translation/testing` (the thinking and token fixtures, the structural JSON
  comparison, the golden translator harness), `@commissary/state/testing` (a Durable Object's tables, rows and alarm,
  the ControlPlane's org-wide tables, `evictControlPlane`, `runInControlPlane`, `inObjectPart`, `fakeControlPlaneStub`), `@commissary/models/testing` (the pipeline harness, the recording
  `HttpClient`, the ControlPlane and usage helpers, and the constants and modules the Worker's tests seed Models
  with) or `@commissary/billing/testing` (an org's plan and month's count set and read through the part, the free
  usage and ceiling constants, `resetBillingCaches`, `startPayAsYouGo`, a billing provider that answers from memory
  (`fakeBillingProvider`) and `BillingProviders` to provide it, and the test Worker's Polar settings `TEST_POLAR`). There is no test-utils package. Lint allows `@commissary/*/testing`
  imports only in `test/` folders.
- **Fixtures** sit in the `test/fixtures/` of the package whose tests read them (below). A dependant reads them through
  `./testing`, never by a relative path into another package.
- **Runs.** `pnpm run test` (`tools/test.sh`) runs every package's `test` script (`vp test run`) through `vp run`,
  uncached (a cached task runs without the budget's variables below, "Workspace and tasks"). `pnpm run test --shard=N/3`
  (CI's three jobs) shards every package's run; one package: `pnpm --dir <package dir> exec vp test run [file]`.
- **Local test budget.** An unbudgeted run (10 packages at once, each Vitest with its default of one worker per core
  less one, and many of the workers a workerd process, a Miniflare each, `@cloudflare/vitest-plugin`) starts dozens of
  heavy processes. Locally `pnpm run test` runs `vp run`
  with `--concurrency-limit $COMMISSARY_TEST_PACKAGES` (default 2), and every `vitest.config.ts` sets `test.maxWorkers` to
  `testWorkers()` (`tools/vitest/test-workers.ts`; the Node.js packages through `nodePackageTests`): `COMMISSARY_TEST_WORKERS`
  if set, else the cores divided by `COMMISSARY_TEST_PACKAGES` (at least 1), so packages at once × workers each stays
  near the core count (8 cores: 2 × 4). With `CI` set (GitHub Actions) 10 packages test at once and `testWorkers()`
  is `undefined`, so Vitest keeps its own. Tune it on the command line, e.g. `COMMISSARY_TEST_PACKAGES=1 pnpm run test` for the
  lightest run (one package, all cores) or `COMMISSARY_TEST_WORKERS=1 pnpm run test`. A package run on its own
  (`pnpm --dir <package dir> run test`, or `vp test run` there) takes the budget as if two packages ran. Vitest's own `VITEST_MAX_WORKERS`, if set, beats the config. A new `vitest.config.ts` sets `maxWorkers: testWorkers()` too.
- **Cross-org suite** (ADR 0044). `apps/app/test/org-isolation.test.ts` writes the same names (credential, key, session
  and model names) in three orgs (two made through the management API, and `global`) and checks that each store shows
  every org only its own: KV (`OrgKv`, the signature store, video bindings, Antigravity state and entitlements),
  SessionState, the per-isolate caches (signatures, Antigravity state, `ConfigReader` and registry snapshots, the
  auth Worker's standings), D1 usage through
  every query the management API exposes (records, summary, series, unpriced models, the export queue, private records,
  the credential filter), and the ControlPlane addressed by org slug (also after a rename) and by API key prefix.
  **Each new store (tool calls, approvals, runs, sandbox and browser sessions, profiles) adds one `storeCase(...)` line
  to `STORES` in that file** (`write` and `read` of one name, `test/support/org-isolation.ts`), in the same PR that
  adds the store.
- **Counts.** Tests move with the code they cover, none are dropped: a PR that moves tests lists the counts per project
  before and after.

## Golden fixtures (`tools/fixturegen`)

The generators run the real Go code of the reference checkout and write the `test/fixtures/` of the package whose tests
read them (`-out` defaults): `packages/json` (`jsonpath`), `packages/translation` (`thinking`, `signature`, `tokens`
and its rank files, `translator`) and `packages/models` (the others, and the translator cases with an executor context,
`translator-executor.json`). They form their own Go module (`tools/fixturegen/go.mod`, module path under the server's so they
may import its `internal/` packages) tied to `.repos/CLIProxyAPI` by a `replace` and the root `go.work`. Run them from the
repository root, e.g. `go run ./tools/fixturegen/translator` (use `TZ=UTC` for the translator). The model catalogs are no
longer generated from Go (ADR 0020): `…/registry` only records the listing fixtures, and `packages/models/test/fixtures/go-catalog-served.json`
(the ids Go served when the catalog moved to models.dev) is pinned, it does not follow the reference checkout.

The reference checkout follows upstream `main`, so regenerating after `pnpm run repos:sync` shows what changed upstream: a
fixture diff is a change to consider (port the Go change and commit the new fixtures, or keep Commissary's behaviour and
leave the fixture as it is), not noise to commit blindly. Some
fixtures contain generated ids or timestamps that differ on every run; the tests mask those.

`tools/fixturegen/session/testdata/throwaway-rsa-2048.pem` is a public throwaway RSA test key: the Vertex service-account
cases need a fixed key so the fixture stays deterministic (`upstream-drift.yml` diffs regenerated fixtures). It is tied
to no real account and must never be used for anything real. The key appears in full in
`packages/models/test/fixtures/session.json`, so `.github/secret_scanning.yml` excludes both files from GitHub secret
scanning; exclude them from any other scanner too. The TypeScript tests generate their own keys at runtime
(`packages/models/test/support/vertex.ts`).

`tools/fixturegen/UPSTREAM_COMMIT` records the reference commit the committed fixtures were generated from (the last
ported upstream state). `tools/upstream-drift.sh` syncs the reference, regenerates every fixture, runs the tests on
them and reports the upstream commits since that commit and the test files that fail; the weekly
`.github/workflows/upstream-drift.yml` keeps one `upstream-drift` issue with that report. After porting, set
`UPSTREAM_COMMIT` to the reference commit you ported up to and commit the regenerated fixtures.

### Porting from a pinned commit

A port split into tickets that land in parallel must generate every fixture from the same upstream commit, but each
`pnpm install` fast-forwards the shared reference checkout. A port starts by creating `tools/fixturegen/PORT_TARGET`,
which records the **port target**: the upstream commit the port ports up to and regenerates from. `UPSTREAM_COMMIT`
stays at the last ported state until the port's last ticket regenerates every generator at the target, sets
`UPSTREAM_COMMIT` to it and deletes `PORT_TARGET`. `tools/regen-fixtures.sh` regenerates from `PORT_TARGET` when it
exists, else from `UPSTREAM_COMMIT`:

```sh
tools/regen-fixtures.sh translator thinking   # the named generators (directories of tools/fixturegen)
tools/regen-fixtures.sh                       # all of them
tools/regen-fixtures.sh --commit <sha> devin  # another commit
```

It runs the generators against a detached worktree of the reference clone at that commit, kept under
`${XDG_CACHE_HOME:-~/.cache}/commissary/reference` (`COMMISSARY_REFERENCE_CACHE` moves it) and reused by every worktree,
through a throwaway `go.work`: the shared checkout's HEAD, branch and files never move, and it may fetch the commit into
the clone when it is missing. The generators run on Linux, as in CI: Go's Devin executor writes `runtime.GOOS` into its
requests and Commissary sends `linux`, so on macOS the script runs them in a `golang` container at `go.work`'s Go
version (Docker, e.g. OrbStack). Delete a cached worktree with `git -C .repos/CLIProxyAPI worktree remove <path>`.
`tools/upstream-drift.sh` still regenerates from the synced checkout.

**A ticket commits only the fixture files it owns.** A generator writes all its files at once (the translator writes one
file per format pair, plus `translator-executor.json`), so after regenerating, commit the files the ticket names and
restore the rest (`git checkout -- <path>`); a ticket that needs a file another ticket owns stops and says so. Two runs
at the same commit can differ: the tests mask the generated ids, timestamps and local ports, and the Go map order of the
model listings in `registry.json`. One known case orders its events by Go map iteration: the final item-closing
events of `stream: interleaved patch and function calls` (`translator/openai-response-claude-apply-patch.json`). The
translator harness (`packages/translation/test/support/translator-fixtures.ts`, `UNORDERED_ITEM_DONE_CASES`) compares
those events in `output_index` order, with their sequence numbers renumbered, so either order passes.

## Git hooks

`pnpm install` enables the Git hooks in `.vite-hooks/` (the `prepare` script runs `vp config`, which installs Vite+'s
dispatcher in `.vite-hooks/_` and points `core.hooksPath` at it):

- `pre-commit`: `vp staged` (the `staged` block of `vite.config.ts`) formats staged files with `vp fmt` and lints staged
  scripts with `vp lint --quiet` (errors only), one after the other. The Effect diagnostics are not part of lint (ADR 0047), so an Effect error such as `floatingEffect`
  surfaces at `pre-push` or in CI, not at commit.
- `commit-msg`: commitlint with `@commitlint/config-conventional` (`feat:`, `fix:`, `chore:`, `docs:`, `refactor:`,
  `style:`, `test:`, `ci:`, …; header and body lines up to 100 characters).
- `pre-push`: `tools/pre-push.sh`, targeted checks on what the pushed branch changes since its merge base with the
  default branch: `vp fmt --check` and `vp lint --quiet` on its changed files, and the typecheck of each package they
  belong to, deleted files included (plus `typecheck:root` when the deploy code changes). It reads the working tree, so
  a pushed commit other than the checked-out HEAD is left to CI. Several agents share a machine, so nothing at push is
  repo-wide: CI runs the full typecheck, lint, tests and smoke test on every pull request.

Skip them once with `git commit --no-verify` / `git push --no-verify`, or for a whole shell with `VP_GIT_HOOKS=0`
(`vp hooks disable` turns them off in one clone).

## CI and deployment

`.github/workflows/ci.yml` runs typecheck, lint, actionlint and zizmor, the tests in three shards, and the smoke test;
then deploys a preview per pull request and production from `main`. Setup and behaviour: [DEPLOY.md](DEPLOY.md).
A documentation-only change (Markdown files anywhere, everything under `docs/`) skips all of it (`tools/ci-changes.sh`):
the required checks still pass, so run `pnpm run format` before committing Markdown (the pre-commit hook does).
Actions are pinned by commit SHA (Dependabot updates them weekly, `.github/dependabot.yml`), jobs get only the
permissions they need, and deploy jobs use no dependency cache.

`.github/workflows/linear-project.yml` (`linear project`) runs for each new GitHub issue: Linear's GitHub Issues sync
copies it into the Linear team SPI but into no project, and the workflow puts the copy into the project Commissary
(`tools/linear-project.sh`; docs/agents/issue-tracker.md). It reads the repository secret `LINEAR_API_KEY`
([DEPLOY.md](DEPLOY.md)); dispatch it with an issue number to retry one.

## Lint and format

`pnpm run lint` runs `vp lint` (Oxlint), `vp fmt --check` (Oxfmt) and `tools/check-computerd.sh` (the computer image's
computerd and `@cloudflare/computer` name one version, ADR 0041). Both take their settings from the root
`vite.config.ts` (`lint` and `fmt`, ADR 0049), over the whole repository. Oxlint is type-aware (`lint.options.typeAware`).
Its backend is tsrs's `tsrs-lint`, from the `tsrs` Vite+ depends on (ADR 0051), so the type-aware rules run on the same
TypeScript as the typecheck: `vp lint`, `vp staged` and the `vp lint --lsp` language server all run it. Vite+ sets
`OXLINT_TSGOLINT_PATH` to it only when unset, so leave the variable unset. Oxlint leaves TypeScript's own errors to `pnpm run typecheck`
(`lint.options.typeCheck: false`, so `vp check` is not this repository's check either: tsrs is the one TypeScript gate, ADR 0046). On top of its own rules it runs:

- **anti-slop** (vendored in `tools/oxlint/anti-slop/`, provenance in its `UPSTREAM.md`): the copy belongs to this
  repository; edit its rules there.
- **boundaries** (`tools/oxlint/boundaries/`, ours): `boundaries/models-imports`, `boundaries/billing-imports`
  and `boundaries/tools-imports` keep `@commissary/models`, `@commissary/billing` and
  `@commissary/tools` behind their entry points (#151, #196; another package's sources import Billing's `./api` only, none import Models or Tools; Models' tests use `@commissary/tools/testing` (`insertToolCallRecord`) through a dev dependency). An area's
  sources import only their own files, the dependencies its `package.json` declares and the runtime modules the rule
  lists; the apps import it only as `@commissary/<area>/api`, `/management` and `/state` (their tests also `/testing`),
  never its other exports or one of its files by a relative path. `boundaries/org-scoped-kv` (ADR 0044, #250) keeps org data out of raw KV: a source file of a package or an app
  (not `test/`) may not read the `CACHE` binding, name the `KVNamespace` type or use the Cache API, except the helpers
  (`packages/core/src/kv.ts`, `packages/models/src/kv.ts`, `packages/tools/src/kv.ts`; the `env.ts` and `env.d.ts` declarations may name the type).
  Org data in KV goes through an `OrgKv` (`orgKvOf(env, org)`), deployment-wide names through a `DeploymentKv`
  (`deploymentKvOf(env)`, names from `deploymentKey`); a new area that adds a binding of its own adds its helper file
  to the rule's list. Per-isolate caches of org data are an `OrgCache` by convention, which lint does not check.

The **Effect diagnostics** (`@effect/tsgo`) are not part of lint; they come from `pnpm run typecheck` (ADR 0047). The
`prepare` script (`effect-tsgo patch --no-typescript --tsrs`) patches the installed tsrs after every install, and the
plugin settings in `tsconfig.base.json` hold the severities: the rule defaults (`@effect/tsgo`'s recommended preset) plus
`anyUnknownInErrorContext` and `unsafeEffectTypeAssertion` as errors and `strictEffectProvide` as a warning. Effect
errors fail the typecheck. Warnings, such as `unstableApiUsage` (the HTTP stack is `effect/unstable/http`), and
suggestions are printed but do not fail it. `@effect/tsgo` patches only the tsrs versions it lists, so upgrade it with
tsrs.

Rules downgraded to warnings on purpose (reported, not failing): `anti-slop-effect/no-service-constructor-imports` (flags every `make*` function),
`anti-slop/no-runtime-typeof` (the translators walk arbitrary JSON like Go's gjson; `typeof` is the parse step) and
`anti-slop/no-conditional-empty-object-spread` (the `...(x === undefined ? {} : { x })` idiom required by
`exactOptionalPropertyTypes`). In `test/` folders the type-assertion and
dictionary-type rules are off (fake bindings and loose fixtures).

`no-restricted-imports` enforces the workspace boundaries: `@commissary/*/testing` only in `test/` folders, nothing
from `apps/` in `packages/` (so the org-wide ControlPlane in `@commissary/state` imports nothing from Models code).

Errors fail lint; warnings are reported but do not. Fix findings rather than silencing them: no disable comments. A type
assertion that cannot be removed carries a `// SAFETY: <invariant>` comment on the line(s) before it.

## Conventions

- Per-request Cloudflare `env` / `ctx` are passed as the `Context` argument of the web handler
  (`handler(request, requestContext(env, ctx))`); code reads the view of its package (`yield* AuthConfig`,
  `StateEnv`, `ModelsEnv`, `BillingEnv`, `ToolsEnv`, or `AppEnv` for code that stays in the app Worker, `apps/app/src/worker-env.ts`; the API
  Worker's own code reads `ApiBindings`, `apps/api/src/worker-env.ts`, and the auth Worker's `AuthWorkerEnv`,
  `apps/auth/src/worker-env.ts`), never the global `Env`. Never capture them in a layer.
- Add routes as `HttpRouter.add(...)` layers and merge them into the Worker's router (`apps/app/src/http/app.ts` for the
  panel and the management API, `apps/api/src/http/app.ts` for the client API, `apps/auth/src/http/app.ts` for the
  auth host); an area's routes reach it through the
  area's entry points (Models: the client API `ClientApiLayer` of `@commissary/models/api`, which the API Worker mounts,
  the management routes of `@commissary/models/management`, which the app Worker's `management/routes.ts` mounts;
  Tools: the MCP endpoint's `ClientApiLayer` of `@commissary/tools/api`, mounted next to Models', and its management
  routes of `@commissary/tools/management`).
- Never log tokens, API keys, JWTs or bodies; use `redactHeaders` when headers must be logged.
- No wall-clock sleeps in tests; use Effect `TestClock` or injected clocks.
- The Workers' tests live in `apps/app/test/*.test.ts`, `apps/api/test/*.test.ts` and `apps/auth/test/*.test.ts` and run in workerd ("Tests"
  above); Models' live in
  `packages/models/test/`. Use `@effect/vitest`
  (`it.effect`) for Effect code and `exports.default.fetch(...)` (`cloudflare:workers`) for end-to-end Worker requests.
- `alchemy.run.ts` gives a Worker a `workers.dev` URL on previews only, so Cloudflare Access cannot be bypassed (a
  preview's app Worker enrolls into its Access application; no Access application protects the API Worker: on a single host, the bypass application takes its paths out of
  the app host's).

## Dependency notes

- pnpm's settings (ADR 0049) are in `pnpm-workspace.yaml`, which says in comments why each is there:
  - `overrides`: `xpath` at one version (samlify, through Better Auth's SSO plugin, pulls three copies, and one keeps
    the auth Worker's bundle smaller); `just-bash` at the version `@cloudflare/computer` bundled into the worker-shell
    modules a sandbox session's shell runs, which the computer's fallback rule also parses with (#222, #223,
    `packages/tools/src/sandbox/cloudflare/fallback.ts`; `test/unit/sandbox-fallback.test.ts` fails when they differ):
    both are pinned exactly and move together, by hand, after `packages/tools/test/sandbox-toolkit.test.ts` passes;
    `vite` and `vitest` at the catalog's (Vite+'s, below), with `peerDependencyRules` letting the packages that peer on
    Vite take Vite+'s core.
  - `patchedDependencies`: `patches/@alchemy.run__cloudflare@<version>.patch` (a Container application attached to an
    existing Durable Object class; it patches both `lib/`, which Node.js loads, and `src/`, which Bun's `bun` export
    condition would). `pnpm install` fails on a patch that no longer applies after an upgrade: drop it if upstream fixed
    the problem, else port it (`pnpm patch @alchemy.run/cloudflare@<version>` starts a new one).
  - `allowBuilds`: the packages whose install scripts run. `esbuild` and `workerd` fetch their platform binaries.
    Blocked on purpose: `@mongodb-js/zstd` and `node-liblzma` (native compressors just-bash may use in Node.js; the
    sandbox's shell runs in a Dynamic Worker without them). `effect-tsgo patch` (the `prepare` script, ADR 0047) runs
    no install script: it moves the installed tsrs binary aside and copies the patched one in its place, a new file, so
    the copy in pnpm's store, which other checkouts link to, is never written.
  - `minimumReleaseAge`: a release is installed a day after it is published, against packages hijacked and
    republished.
- Vite+ (`vite-plus`, ADR 0049) bundles Vite, Vitest, Oxlint and Oxfmt; the catalog pins it exactly, with `vite` as its
  core (`npm:@voidzero-dev/vite-plus-core@<version>`, which Dependabot does
  not move). Vite+ 1.7 depends on Vitest 5.1.0, which the workerd tests do not pass yet (see
  `@cloudflare/vitest-plugin` below), so `pnpm-workspace.yaml`'s `overrides` hold `vitest` and the `@vitest/*` packages
  at 5.0.5 under it (ADR 0051). Drop those overrides, move the catalog's `vitest` to the one Vite+ depends on, and drop
  Dependabot's `ignore` entry for `vitest` (`.github/dependabot.yml`) once the workerd tests pass on it. Test files import `vite-plus/test` (Vitest's API), and `vite-plus/lint/plugins`
  replaces `@oxlint/plugins` in the lint plugins (`vite-plus/prefer-vite-plus-imports` reports the old imports).
- TypeScript 7.1 through tsrs (`tsrs`, a Rust port of TypeScript 7 that takes `tsc`'s flags; ADR 0046), pinned exactly
  in the catalog: its version names the TypeScript release it ports (`0.25.0-ts7.1.0-beta` ports 7.1.0-beta), so an
  upgrade is a deliberate edit. `@effect/tsgo`, which patches only the tsrs versions it lists, moves with it in the
  same Dependabot group. Vite+ depends on a tsrs of its own (`7.1.0-beta.tsrs2` in 1.7) for oxlint's type-aware
  backend ("Lint and format", ADR 0051): keep both on the same TypeScript release. Each program has its own tsconfig extending `tsconfig.base.json`: `apps/app/tsconfig.json`
  (app Worker, workerd types), `apps/api/tsconfig.json` (API Worker, workerd types), `apps/auth/tsconfig.json` (auth Worker, workerd types), `apps/state/tsconfig.json` (state Worker, workerd types), `apps/web/tsconfig.app.json` (panel, DOM types) and `tsconfig.node.json` (its Node.js side),
  `packages/contract/tsconfig.json` (no runtime types), `packages/auth`, `packages/core`, `packages/json` and `packages/translation` (Node.js types,
  no Workers types), `packages/state`, `packages/billing`, `packages/models` and `packages/tools` (workerd types, with the Node.js tests of `test/unit/`
  checked in the same program) and the root's `tsconfig.infra.json` (deploy code, Node.js types). tsrs only checks (`noEmit`); `vp run` caches it. The installed tsrs is Effect-patched, so it also reports the Effect diagnostics ("Lint and format", ADR 0047). The `typescript` package is no longer a dependency of the
  repository; it is still installed for commitlint's config loader, which declares it as a peer.
- `@cloudflare/vitest-plugin` (successor of `@cloudflare/vitest-pool-workers`) is used because it supports vitest 5,
  which `@effect/vitest@4` requires. Vitest is held at 5.0.x (the catalog's `vitest` and the `@vitest/*` overrides): under 5.1 with the plugin, work a
  test schedules (a forked fiber's start, a timer) does not run while the test awaits RPC to the test Worker's own
  Durable Objects, which breaks tests that let a forked task go on meanwhile (`packages/billing/test/scheduled.test.ts`),
  and two more fail on 5.1 alone (`apps/app/test/management-batch.test.ts`: an alarm set past 2189;
  `packages/tools/test/browser-handoff.test.ts`: an `AsyncLocalStorage`-bound call outside its request). Move it (above) once those pass on the new version; they still failed on Vitest 5.1.0 with `@cloudflare/vitest-plugin` 1.8.4. The workerd projects
  also turn Vitest's file-system module cache off (`tools/vitest/workerd.ts`).
- `alchemy` (2.0.0 beta, pinned) needs `@effect/platform-node` for its CLI, which runs on Node.js (it hands itself to
  Bun only when Bun launched it); `@distilled.cloud/cloudflare` is pinned to
  the version `@alchemy.run/cloudflare` uses (the Access settings step calls the Cloudflare API with Alchemy's
  credentials). Alchemy's Cloudflare and GitHub providers are packages of their own, `@alchemy.run/cloudflare` and
  `@alchemy.run/github`, pinned to `alchemy`'s version and moved with it.
