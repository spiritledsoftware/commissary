# AGENTS.md

Commissary: one Cloudflare Workers service for an org's models, tools and browser. TypeScript + Effect v4 (`effect@4.1.2`), a pnpm workspace on Vite+; apps: `apps/app`, `apps/api`, `apps/state`, `apps/auth`, `apps/web`; packages: `auth`, `billing`, `contract`, `core`, `json`, `models`, `state`, `tools`, `translation` (only Models, Billing and Tools are gated by `boundaries/*-imports` lint rules). `apps/web` design: `DESIGN.md`, `PRODUCT.md`, `.impeccable/`. Layout and per-subsystem behaviour: `docs/ARCHITECTURE.md` ("Layout", "Runtime topology"); commands, env bindings, tests, deploy and lint: `docs/DEVELOPMENT.md`.

## Commands

- pnpm installs; Vite+ (`vp`) is the toolchain: `vp run`, `vp test` (Vitest), `vp lint` (Oxlint), `vp fmt` (Oxfmt), `vp build`, `vp staged` (ADR 0049). `typecheck` is `tsrs` with the Effect diagnostics (ADRs 0046, 0047). Use `pnpm run <script>`, `pnpm exec <bin>`, one package: `pnpm --dir <package dir> run <script>`. Vite+ docs: `node_modules/vite-plus/docs/`.
- Targeted checks: `pnpm --dir <package dir> exec vp test run <file>`, `pnpm --dir <package dir> run typecheck`, `pnpm exec vp fmt --check <files>`, `pnpm exec vp lint <files>`. Leave `OXLINT_TSGOLINT_PATH` unset (ADR 0051).
- `typecheck`/`build` cache in `node_modules/.vite/task-cache` (`vp cache clean` empties it). Packages are source-only (`exports` point at `src/*.ts`, plus `./testing`).
- Never run `pnpm run deploy`/`pnpm run destroy` (Alchemy) against a real account unless asked (`docs/DEPLOY.md`). Commits follow Conventional Commits; Vite+ hooks (`.vite-hooks/`, `vp config` in `prepare`) run `vp staged` on commit and `tools/pre-push.sh` on push — fix failures, don't bypass.
- Run `pnpm install` in a new worktree before checks or hooks so `.repos/` links to the main checkout's clones.

## Go reference

- The Go server is a reference, not the authority (ADR 0019), in read-only `.repos/CLIProxyAPI` (Go `internal/...`, `sdk/...` paths relative to it; `pnpm run repos:sync` refreshes it). `tools/fixturegen` builds golden fixtures; a fixture diff after an update is a change to consider, not one to port. `docs/ARCHITECTURE.md` "Management API and control panel (`src/management/`)" covers the upstream management-panel reference (`Cli-Proxy-API-Management-Center`); adapt ideas, not a design.

## Learning more about Effect

This repository uses the Effect Typescript library.

Before writing any Effect code, first read `node_modules/effect/AGENTS.md` **completely**, and follow the links in the file when required.

If you need to learn more about particular Effect apis and concepts that the guide doesn't cover, search through the source code in `node_modules/effect/src`. Effect v4 APIs differ from Effect 3.

## Conventions

- Alchemy v2 (`alchemy.run.ts`, `infra/`), no Wrangler config; new-binding touch list: `docs/DEVELOPMENT.md` ("Infrastructure"). Per-request `env`/`ctx` are the web handler's `Context` (`requestContext` in each Worker's `src/worker-env.ts`); layers stay free. Read your env view (`AuthConfig`, `StateEnv`, `ModelsEnv`, `BillingEnv`, `ToolsEnv`, `AppEnv`, `ApiBindings`, `AuthWorkerEnv`; `StateObjectEnv` in DO classes), never global `Env`. Managed OAuth secrets (`TOOLKIT_OAUTH_<NAME>`) bind only on the `State` Worker's `cloud` stage (`docs/DEPLOY.md`, "Managed OAuth apps").
- **Test discipline ("when in doubt, throw it out"):** test high-value invariants only — security, auth, SSRF/CSRF, multi-tenant isolation, billing/spend/metering math, stateful DO/D1/KV persistence and failover, API contracts, golden-fixture parity. Prove each once at the lowest layer; skip tests that restate types, check UI copy, or duplicate another layer. `docs/DEVELOPMENT.md` ("Tests").
- Org data in Workers KV goes through `OrgKv` (`orgKvOf(env, org)`), deployment-wide through `DeploymentKv`, never raw `CACHE` (lint `boundaries/org-scoped-kv`, ADR 0044); a new org store adds one `storeCase` to `apps/app/test/org-isolation.test.ts`.
- Translators/thinking/payload rules are pure sync functions over parsed JSON; cite the Go source path at the top of each module that copies Go; payload rules stay the final mutation before upstream requests.
- Lint (`docs/DEVELOPMENT.md` "Lint and format") must have zero errors; fix findings instead of silencing them. An unavoidable type assertion gets `// SAFETY: <invariant>`. Redact tokens/API keys/JWTs (`redactHeaders`); drive time in tests with `TestClock`; justify every `any`.
- A difference from Go is an ordinary design decision (ADR 0019): note it in `docs/ARCHITECTURE.md`; cite a Go source path only where the code actually copies Go.

## Agent skills

### Issue tracker

Linear team SPI, project Commissary, id `3893adf0-19a5-4074-977d-432548a64480` (always name it by id); GitHub Issues are public intake, synced one-way. Reach Linear via Executor's Linear app, else `linear` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: root `GLOSSARY.md` + `docs/adr/`, created lazily. See `docs/agents/domain.md`.
