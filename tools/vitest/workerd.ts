/**
 * Options every workerd project (`@cloudflare/vitest-plugin`) spreads into its `test`.
 *
 * `fsModuleCache: false`: Vitest 5.0.5 caches transformed modules on disk by default (5.0.3 did not) and hands
 * each fresh worker a snapshot of the modules its files import (`fetchWarmModules`); `@cloudflare/vitest-plugin` (1.6)
 * inlines every cached module's code into that one reply, which over a Worker's import graph exceeds workerd's
 * WebSocket message size, so workerd closes the runner's socket (1009, "Message is too large") and every file after a
 * worker's first fails with "Worker exited unexpectedly". Without the cache, the snapshot is empty and each module is
 * fetched on its own. Drop this once the plugin sends the snapshot in parts.
 *
 * `deps.optimizer.ssr`: Without pre-bundling, workerd fetches every `node_modules` file (`effect` alone is 313 files,
 * `kysely` 255, `graphql` 171, `yaml` 73, `jose` 46) one by one through its module fallback on every test file run.
 * Pre-bundling the heavy external packages collapses hundreds of serial module fetches into a handful of cached chunks
 * under `node_modules/.vite/vitest/<hash>/deps_ssr/`. `@effect/vitest` is bundled alongside `effect` so tests never
 * load two copies of `effect`.
 *
 * Imports Node.js builtins only: this file sits outside every package (node-package.ts explains why that matters).
 */
import { existsSync } from "node:fs";
import { builtinModules } from "node:module";
import { join } from "node:path";

/**
 * Heavy external dependencies to pre-bundle for workerd tests. Each entry lists resolution candidates in priority
 * order (direct dependency first, then workspace transitive chains) so each package only optimizes what it depends on.
 */
const SHARED_OPTIMIZED_DEPS: ReadonlyArray<ReadonlyArray<string>> = [
  ["effect"],
  ["effect/http"],
  ["effect/http-api"],
  ["effect/testing"],
  ["@effect/vitest"],
  ["jose", "@commissary/auth > jose"],
  ["yaml", "@commissary/models > yaml", "@commissary/state-worker > @commissary/models > yaml"],
  [
    "graphql",
    "@commissary/tools > graphql",
    "@commissary/state-worker > @commissary/tools > graphql",
  ],
  [
    "@scalar/openapi-upgrader",
    "@commissary/tools > @scalar/openapi-upgrader",
    "@commissary/state-worker > @commissary/tools > @scalar/openapi-upgrader",
  ],
  ["better-auth"],
  ["@better-auth/core"],
  ["@better-auth/sso"],
  ["better-auth > kysely"],
  ["better-auth > zod"],
];

/** Extracts the npm package name from a specifier or `parent > child` chain's root segment. */
const rootPackageName = (specifier: string): string => {
  const first = specifier.split(" > ", 1)[0]?.trim() ?? specifier;
  const parts = first.split("/");

  return first.startsWith("@") ? `${parts[0] ?? ""}/${parts[1] ?? ""}` : (parts[0] ?? "");
};

/** Picks the first candidate per dependency group whose root package is installed under `cwd/node_modules`. */
const resolveOptimizedDeps = (
  extraInclude: ReadonlyArray<string> = [],
  cwd: string = process.cwd(),
): Array<string> => {
  const resolved: Array<string> = [];

  for (const candidates of SHARED_OPTIMIZED_DEPS) {
    for (const candidate of candidates) {
      if (existsSync(join(cwd, "node_modules", rootPackageName(candidate)))) {
        resolved.push(candidate);
        break;
      }
    }
  }

  for (const extra of extraInclude) {
    if (!resolved.includes(extra)) {
      resolved.push(extra);
    }
  }

  return resolved;
};

const EXTERNAL_MODULES: Array<string | RegExp> = [
  ...builtinModules,
  /^node:/,
  /^cloudflare:/,
  "vitest",
  /^vitest\//,
];

/** Builds the shared workerd Vitest `test` options, with optional extra packages to pre-bundle. */
export const createWorkerdTestOptions = (extraInclude: ReadonlyArray<string> = []) => ({
  fsModuleCache: false as const,
  isolate: false as const,
  deps: {
    optimizer: {
      ssr: {
        enabled: true,
        include: resolveOptimizedDeps(extraInclude),
        rolldownOptions: {
          external: [...EXTERNAL_MODULES],
        },
      },
    },
  },
});

export const workerdTestOptions = createWorkerdTestOptions();

// `vp run` starts a package's `test` script in the package's directory but hands it the `PWD` of the directory it was
// started in, and workerd warns of the mismatch on every start ("PWD environment variable doesn't match current
// directory"). The workerd processes Miniflare starts inherit this process's environment: give them the right one.
process.env["PWD"] = process.cwd();
