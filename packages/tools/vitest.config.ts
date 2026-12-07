// Tools' tests, two projects like Models': `tools-unit` runs the pure tests (`test/unit/`) in Node.js; `tools` runs the rest
// in workerd (@cloudflare/vitest-plugin) against the test Worker (test/worker.ts).
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";
import { nodePackageTests } from "../../tools/vitest/node-package.ts";
import { testWorkerOptions } from "../../tools/vitest/test-workers.ts";
import { workerdTestOptions } from "../../tools/vitest/workerd.ts";

const unit = nodePackageTests("tools-unit");

export default defineConfig({
  test: {
    ...testWorkerOptions(),
    passWithNoTests: true,
    projects: [
      {
        ...unit,
        test: { ...unit.test, include: ["test/unit/**/*.test.ts"] },
      },
      {
        plugins: [
          cloudflareTest({
            main: "./test/worker.ts",
            miniflare: {
              compatibilityDate: "2026-08-01",
              compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
              durableObjects: {
                CONTROL_PLANE: { className: "ControlPlane", useSQLite: true },
                CLOUD_CONTROL_PLANE: { className: "CloudControlPlane", useSQLite: true },
                BROWSER_CONTROL_PLANE: { className: "BrowserControlPlane", useSQLite: true },
                BROWSER_SESSIONS: { className: "BrowserSession", useSQLite: true },
                SANDBOX_CONTROL_PLANE: { className: "SandboxControlPlane", useSQLite: true },
                COMPUTER_SANDBOX_CONTROL_PLANE: {
                  className: "ComputerSandboxControlPlane",
                  useSQLite: true,
                },
                SANDBOX_SESSION: { className: "SandboxSession", useSQLite: true },
                SESSION_STATE: { className: "SessionState", useSQLite: true },
                PLATFORM: { className: "Platform", useSQLite: true },
              },
              d1Databases: ["USAGE"],
              kvNamespaces: ["OAUTH_KV", "CACHE"],
              workerLoaders: { LOADER: {} },
              bindings: {
                ACCESS_TEAM_DOMAIN: "",
                ACCESS_AUD: "",
                PLATFORM_ADMIN_EMAILS: "",
                PLATFORM_ADMIN_SERVICE_TOKENS: "",
                APP_DOMAIN: "app.example.com",
                API_DOMAIN: "api.example.com",
                SECRETS_KEY: "commissary-test-secrets-key-0123456789abcdef0123456789abcdef012345",
                COMPUTER: "off",
                COMPUTER_INSTANCE: "standard-1",
              },
            },
          }),
        ],
        test: {
          name: "tools",
          ...workerdTestOptions,
          include: ["test/**/*.test.ts"],
          exclude: ["test/unit/**"],
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
    ],
  },
});
