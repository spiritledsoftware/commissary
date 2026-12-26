// Pure unit tests for `resolveTools` (packages/tools/src/toolkits/resolve.ts): verifies pre-grouped O(T + K)
// resolution preserves exact toolkit/tool order, override matching, missing-tool overrides, private-toolkit shadowing,
// and clash precedence (renamed > firstSeen > createdAt > id > position).
import { describe, expect, it } from "vite-plus/test";
import { isServed, resolveTools } from "../../src/toolkits/resolve.ts";
import type { StoredTool, ToolOverride } from "../../src/toolkits/store.ts";
import type { StoredToolkit } from "../../src/toolkits/toolkit.ts";

const toolkit = (id: string, name: string, extra: Partial<StoredToolkit> = {}): StoredToolkit => ({
  id,
  kind: "mcp",
  builtIn: false,
  name,
  source: `https://${name}.example.com/mcp`,
  baseUrl: undefined,
  uploaded: false,
  owner: undefined,
  accepts: "shared",
  revision: 1,
  createdAt: 1_000,
  createdBy: "admin",
  updatedAt: 1_000,
  updatedBy: "admin",
  listBuiltAt: 1_000,
  listError: undefined,
  priceMicros: undefined,
  approvalRules: undefined,
  credentialSettings: undefined,
  catalog: undefined,
  specPatch: undefined,
  ...extra,
});

const tool = (
  toolkitId: string,
  upstreamName: string,
  position: number,
  extra: Partial<StoredTool> = {},
): StoredTool => ({
  toolkitId,
  upstreamName,
  description: `${toolkitId}:${upstreamName}`,
  inputSchema: { type: "object" },
  annotations: undefined,
  firstSeen: 1,
  position,
  operation: undefined,
  graphql: undefined,
  ...extra,
});

const override = (
  toolkitId: string,
  upstreamName: string,
  extra: Partial<ToolOverride> = {},
): ToolOverride => ({
  toolkitId,
  upstreamName,
  hidden: false,
  name: undefined,
  description: undefined,
  toolClass: undefined,
  priceMicros: undefined,
  shown: false,
  revision: 1,
  updatedAt: 2_000,
  updatedBy: "admin",
  ...extra,
});

describe("resolveTools", () => {
  it("groups tools and overrides per toolkit while preserving ordering, missing overrides, shadowing and clashes", () => {
    const tkOrg = toolkit("tk-org", "docs", { createdAt: 100 });
    const tkPrivate = toolkit("tk-priv", "docs", { owner: "m-alice", createdAt: 200 });
    const tkA = toolkit("tk-a", "github", { createdAt: 100 });
    const tkB = toolkit("tk-b", "github_rest", { createdAt: 200 });

    const tools = [
      tool("tk-org", "search", 0),
      tool("tk-org", "fetch", 1),
      tool("tk-priv", "search", 0),
      tool("tk-a", "rest_create_issue", 0, { firstSeen: 2 }),
      tool("tk-b", "create_issue", 0, { firstSeen: 1 }),
    ];

    const overrides = [
      override("tk-a", "rest_create_issue", { name: "rest_create_issue" }),
      override("tk-b", "gone_tool", { description: "stale override" }),
    ];

    const alice = resolveTools({
      toolkits: [tkOrg, tkPrivate, tkA, tkB],
      tools,
      overrides,
      member: "m-alice",
    });

    // Private toolkit `docs` shadows org toolkit `docs` for Alice.
    expect([...alice.shadowed]).toEqual(["tk-org"]);
    expect([...alice.renameSuggested]).toEqual(["tk-priv"]);

    // Renamed tool in tk-a beats earlier firstSeen tool in tk-b on full name `github_rest_create_issue`.
    const served = alice.tools.filter(isServed);

    expect(served.map((entry) => [entry.toolkit.id, entry.name])).toEqual([
      ["tk-priv", "docs_search"],
      ["tk-a", "github_rest_create_issue"],
    ]);

    const clashed = alice.tools.find(
      (entry) => entry.toolkit.id === "tk-b" && entry.upstreamName === "create_issue",
    );

    expect(clashed?.clash).toBe(true);

    // Missing override appears after listed tools.
    const last = alice.tools.at(-1);

    expect(last).toMatchObject({
      toolkit: { id: "tk-b" },
      upstreamName: "gone_tool",
      missing: true,
    });
  });

  it("resolves 20 toolkits, 400 tools and 100 overrides accurately", () => {
    const toolkits = Array.from({ length: 20 }, (_, i) =>
      toolkit(`tk-${i}`, `kit_${i}`, { createdAt: 1_000 + i }),
    );

    const tools = toolkits.flatMap((tk) =>
      Array.from({ length: 20 }, (_, j) => tool(tk.id, `tool_${j}`, j)),
    );

    const overrides = toolkits.flatMap((tk) => [
      override(tk.id, "tool_0", { name: "custom_0" }),
      override(tk.id, "tool_1", { hidden: true }),
      override(tk.id, "tool_2", { description: "desc" }),
      override(tk.id, "tool_3", { toolClass: "read" }),
      override(tk.id, "missing_tool", { description: "missing" }),
    ]);

    const res = resolveTools({ toolkits, tools, overrides, member: undefined });

    expect(res.tools).toHaveLength(420); // 400 listed + 20 missing overrides
    expect(res.tools.filter(isServed)).toHaveLength(380); // 400 - 20 hidden
    expect(res.tools.filter((entry) => entry.missing)).toHaveLength(20);
    expect(res.tools.filter((entry) => entry.renamed)).toHaveLength(20);
  });
});
