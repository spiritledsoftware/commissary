// Browser profile grant subject keys (src/lib/browser-profiles.ts): parsing a form key back to the subject it names.
import { describe, expect, it } from "vite-plus/test";
import { subjectKey, subjectOfKey } from "../src/lib/browser-profiles.ts";

describe("subjectOfKey", () => {
  it("round-trips valid subject keys and rejects colon-less strings", () => {
    expect(subjectOfKey("everyone")).toEqual({ kind: "everyone" });
    expect(subjectOfKey("team:t1")).toEqual({ kind: "team", id: "t1" });
    expect(subjectOfKey("member:m1")).toEqual({ kind: "member", id: "m1" });
    expect(subjectOfKey(subjectKey({ kind: "member", id: "m1" }))).toEqual({
      kind: "member",
      id: "m1",
    });

    // Previously these lost their last character in the kind slice and parsed as a subject.
    expect(subjectOfKey("teamX")).toBeUndefined();
    expect(subjectOfKey("memberX")).toBeUndefined();
    expect(subjectOfKey("team")).toBeUndefined();
    expect(subjectOfKey("member")).toBeUndefined();
    expect(subjectOfKey("team:")).toBeUndefined();
    expect(subjectOfKey("other:x")).toBeUndefined();
    expect(subjectOfKey("")).toBeUndefined();
  });
});
