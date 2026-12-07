// The test Worker's bindings (vitest.config.ts) as `env` from `cloudflare:workers` types them: what state's Durable
// Object classes read (`StateObjectEnv`), with the namespaces typed through the test Worker's classes (test/worker.ts).
interface __ToolsTestEnv extends Omit<
  import("@commissary/state").StateObjectEnv,
  keyof import("@commissary/state").StateBindings
> {
  CONTROL_PLANE: DurableObjectNamespace<import("./worker.ts").ControlPlane>;
  CLOUD_CONTROL_PLANE: DurableObjectNamespace<import("./worker.ts").CloudControlPlane>;
  BROWSER_CONTROL_PLANE: DurableObjectNamespace<import("./worker.ts").BrowserControlPlane>;
  BROWSER_SESSIONS: DurableObjectNamespace<import("./worker.ts").BrowserSession>;
  SANDBOX_CONTROL_PLANE: DurableObjectNamespace<import("./worker.ts").SandboxControlPlane>;
  COMPUTER_SANDBOX_CONTROL_PLANE: DurableObjectNamespace<
    import("./worker.ts").ComputerSandboxControlPlane
  >;
  SANDBOX_SESSION: DurableObjectNamespace<import("./worker.ts").SandboxSession>;
  LOADER: WorkerLoader;
  COMPUTER: string;
  COMPUTER_INSTANCE: string;
  PLATFORM: DurableObjectNamespace<import("./worker.ts").Platform>;
  SESSION_STATE: DurableObjectNamespace<import("./worker.ts").SessionState>;
  USAGE: D1Database;
  OAUTH_KV: KVNamespace;
  CACHE: KVNamespace;
}

declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import("./worker.ts");
    durableNamespaces:
      | "ControlPlane"
      | "CloudControlPlane"
      | "BrowserControlPlane"
      | "BrowserSession"
      | "SandboxControlPlane"
      | "ComputerSandboxControlPlane"
      | "SandboxSession"
      | "SessionState"
      | "Platform";
  }

  interface Env extends __ToolsTestEnv {}
}
