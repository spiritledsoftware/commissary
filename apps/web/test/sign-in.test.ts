import { describe, expect, it } from "vite-plus/test";
import { safeNextPath } from "../src/lib/sign-in.ts";

describe("safeNextPath", () => {
  it("keeps a path of this origin, with its query", () => {
    expect(safeNextPath("/o/acme/accounts")).toBe("/o/acme/accounts");
    expect(safeNextPath("/usage?range=7d")).toBe("/usage?range=7d");
  });

  it("rejects cross-origin, protocol-relative, control-char, javascript: and sign-in loop redirects", () => {
    for (const next of [
      null,
      undefined,
      "",
      "accounts",
      "//evil.example",
      "/\\evil.example",
      "https://evil.example/",
      "javascript:alert(1)",
      "/a\nb",
      "/sign-in",
      "/sign-in?next=/x",
    ])
      expect(safeNextPath(next)).toBe("/");
  });
});
