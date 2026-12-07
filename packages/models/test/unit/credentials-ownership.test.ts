// Private credential selection and retry isolation: private credentials serve only their owner, never other
// members, anonymous requests, pinned ids, or retry counts for non-owners.
import { describe, expect, it } from "vite-plus/test";
import { planRetry } from "../../src/credentials/selection/retry.ts";
import { ALLOW_ALL } from "../../src/grants/reach.ts";
import { Harness, NOW, cred, defaultSettings, entry } from "../support/credentials.ts";

const pool = () => [
  entry(cred("shared-a")),
  entry(cred("mine", { owner: "member-1" })),
  entry(cred("theirs", { owner: "member-2" })),
];

const baseQuery = {
  providers: ["gemini"],
  model: "model",
  round: 0,
  requestRetry: 3,
  status: 503,
  maxWaitMs: 0,
} as const;

const plan = (memberId?: string) =>
  planRetry({
    credentials: [entry(cred("theirs", { owner: "member-2" }))],
    query: memberId === undefined ? baseQuery : { ...baseQuery, memberId },
    routing: { ...defaultSettings, knownPrefixes: new Set() },
    reach: ALLOW_ALL,
    coolingDisabled: () => false,
    strategy: "round-robin",
    now: NOW,
  });

describe("private credential ownership in selection and retries", () => {
  it("serves private credentials only to their owner and blocks cross-member pins and anonymous access", () => {
    const fill = new Harness({ ...defaultSettings, strategy: "fill-first" });
    expect(fill.ids(pool(), 2, { memberId: "member-1" })).toEqual(["mine", "mine"]);
    expect(fill.ids(pool(), 2, { memberId: "member-2" })).toEqual(["shared-a", "shared-a"]);

    const rr = new Harness();
    expect([...new Set(rr.ids(pool(), 6, { memberId: "member-2" }))].toSorted()).toEqual([
      "shared-a",
      "theirs",
    ]);
    expect([...new Set(rr.ids(pool(), 6))]).toEqual(["shared-a"]);
    expect(rr.id(pool(), { memberId: "member-1", pinnedAuthId: "theirs" })).toBe(
      "failure:auth_not_found",
    );
    expect(rr.id([entry(cred("theirs", { owner: "member-2" }))], { memberId: "member-1" })).toBe(
      "failure:auth_not_found",
    );
  });

  it("counts a private credential in retry planning only for its owner", () => {
    expect(plan("member-2")).toEqual({ retry: true, waitMs: 0 });
    expect(plan("member-1")).toEqual({ retry: false });
    expect(plan(undefined)).toEqual({ retry: false });
  });
});
