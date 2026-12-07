// Cross-site request forgery and cross-site WebSocket hijacking protections of the Access gate (packages/auth/src/csrf.ts, with the Worker's routes in src/access/csrf.ts):
// the pure decision table, then the production Worker through `exports.default.fetch` (dev bypass on localhost, see
// vitest.config.ts) for the panel and management writes. The client API's are the API Worker's
// (apps/api/test/access-csrf.test.ts).
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { crossSiteRejection } from "../src/access/csrf.ts";
import { resetControlPlane } from "./support/management.ts";

const ORIGIN = "https://proxy.example.com";

type Zone = "protected" | "management";

const check = (
  method: string,
  path: string,
  headers: Record<string, string> = {},
  zone: Zone = "protected",
) => crossSiteRejection(method, headers, `${ORIGIN}${path}`, zone)?.status;

const write = (method: string, path: string, headers: Record<string, string>) =>
  check(method, path, headers, "management");

describe("crossSiteRejection", () => {
  it("lets non-browser and same-origin requests through", () => {
    expect(
      check("POST", "/v1/chat/completions", { "content-type": "application/json" }),
    ).toBeUndefined();
    expect(check("GET", "/v1/responses", { upgrade: "websocket", origin: ORIGIN })).toBeUndefined();
    expect(
      write("POST", "/v9/management/provider-keys/probe", {
        origin: ORIGIN,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      }),
    ).toBeUndefined();
    expect(
      write("POST", "/v9/management/settings/import", { "content-type": "application/yaml" }),
    ).toBeUndefined();
  });

  it("refuses cross-site writes, WebSocket upgrades, and non-document management reads", () => {
    for (const zone of ["protected", "management"] as const) {
      const path =
        zone === "protected" ? "/v1/chat/completions" : "/v9/management/provider-keys/probe";

      const json = { "content-type": "application/json" };

      expect(check("POST", path, { ...json, origin: "https://evil.test" }, zone)).toBe(403);
      expect(check("POST", path, { ...json, origin: "null" }, zone)).toBe(403);
      expect(
        check("POST", path, { ...json, origin: "https://proxy.example.com.evil.test" }, zone),
      ).toBe(403);
      expect(check("POST", path, { ...json, "sec-fetch-site": "cross-site" }, zone)).toBe(403);
      expect(check("POST", path, { ...json, "sec-fetch-site": "same-site" }, zone)).toBe(403);
    }

    // Cross-origin WebSocket upgrades are refused.
    const upgrade = { upgrade: "websocket", connection: "Upgrade" };
    expect(check("GET", "/v1/responses", { ...upgrade, origin: "https://evil.test" })).toBe(403);
    expect(check("GET", "/v1/responses", { ...upgrade, origin: "null" })).toBe(403);

    // Cross-site management reads are refused except top-level document navigations to panel pages.
    const link = {
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
    };

    expect(write("GET", "/accounts", link)).toBeUndefined();
    expect(write("GET", "/o/acme/accounts", link)).toBeUndefined();
    expect(write("GET", "/accounts", { ...link, "sec-fetch-dest": "iframe" })).toBe(403);
    expect(write("GET", "/v9/management/settings", link)).toBe(403);
    expect(write("GET", "/v9/management/orgs/acme/config", link)).toBe(403);
    expect(write("GET", "/assets/index.js", link)).toBe(403);
    expect(write("POST", "/accounts", link)).toBe(403);
    expect(
      write("GET", "/v9/management/observability/usage/queue", {
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "no-cors",
        "sec-fetch-dest": "image",
      }),
    ).toBe(403);
  });

  it("requires JSON (multipart for uploads, YAML for config import) on management writes", () => {
    expect(
      write("POST", "/v9/management/provider-keys/probe", { "content-type": "text/plain" }),
    ).toBe(415);
    expect(
      write("POST", "/v9/management/provider-keys/probe", {
        "content-type": "application/x-www-form-urlencoded",
      }),
    ).toBe(415);
    expect(
      write("POST", "/v9/management/credentials", {
        "content-type": "multipart/form-data; boundary=x",
      }),
    ).toBeUndefined();
    expect(
      write("POST", "/v9/management/settings/import", { "content-type": "text/yaml" }),
    ).toBeUndefined();
    expect(write("PATCH", "/v9/management/settings", { "content-type": "application/yaml" })).toBe(
      415,
    );
    expect(write("POST", "/v9/management/provider-keys/probe", { "content-length": "12" })).toBe(
      415,
    );
    expect(write("DELETE", "/v9/management/credentials", {})).toBeUndefined();
  });
});

// --- production Worker ----------------------------------------------------------------------------------------------

const LOCAL = "http://localhost";

const worker = (path: string, init: RequestInit = {}) =>
  exports.default.fetch(new Request(`${LOCAL}${path}`, init));

const errorOf = async (response: Response) => ((await response.json()) as { error: unknown }).error;

describe("Worker entry point: cross-site protections", () => {
  beforeEach(async () => {
    await resetControlPlane();
  });

  it("serves same-origin JSON and curl-style clients without Origin", async () => {
    const panelHeaders = {
      origin: LOCAL,
      "sec-fetch-site": "same-origin",
      "sec-fetch-mode": "cors",
    };

    const config = await worker("/v9/management/settings", { headers: panelHeaders });
    expect(config.status).toBe(200);
    expect(config.headers.get("access-control-allow-origin")).toBeNull();
    await config.body?.cancel();

    const patch = await worker("/v9/management/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ revisions: {}, patch: { routing: { strategy: "fill-first" } } }),
    });

    expect(patch.status).toBe(200);
    await patch.body?.cancel();
  });

  it("refuses forged management writes from other sites before they reach a handler", async () => {
    const forged = await worker("/v9/management/settings", {
      method: "PATCH",
      headers: {
        origin: "https://evil.test",
        "sec-fetch-site": "cross-site",
        "content-type": "text/plain",
      },
      body: JSON.stringify({ access: { "admin-emails": ["evil@evil.test"] } }),
    });

    expect(forged.status).toBe(403);
    expect(await errorOf(forged)).toBe("Cross-site request rejected");
    expect(forged.headers.get("access-control-allow-origin")).toBeNull();

    const upload = new FormData();
    upload.append("file", new File(['{"type":"claude","access_token":"x"}'], "claude-evil.json"));

    const forgedUpload = await worker("/v9/management/credentials", {
      method: "POST",
      headers: { origin: "https://evil.test" },
      body: upload,
    });

    expect(forgedUpload.status).toBe(403);
    await forgedUpload.body?.cancel();
    const list = await worker("/v9/management/credentials");
    expect(JSON.stringify(await list.json())).not.toContain("claude-evil");

    // Simple (preflight-free) content types are refused even without browser headers.
    const simple = await worker("/v9/management/settings", {
      method: "PATCH",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "routing=x",
    });

    expect(simple.status).toBe(415);
    await simple.body?.cancel();

    // Cross-origin preflights get no CORS grant, so browsers never send the real request.
    const preflight = await worker("/v9/management/settings", {
      method: "OPTIONS",
      headers: { origin: "https://evil.test", "access-control-request-method": "POST" },
    });

    expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
  });
});
