// The hub API's relayed calls (src/hub/calls.ts, ADR 0052): strict URL allowlist and server-rebuilt bodies so callers
// cannot turn the hub relay into an SSRF primitive or spoof another account's project.
import { describe, expect, it } from "vite-plus/test";
import { HUB_CALLS, matchHubCall } from "../../src/hub/calls.ts";

const CONSUME = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume";

const CREDIT = { redeem_request_id: "6f1c1c86-35c5-4f77-9a5f-0d1d7f3a6b10", credit_id: "credit_1" };

describe("hub call allowlist", () => {
  it("matches every allowed entry and refuses lookalikes, wrong methods, ports, authinfo, queries and fragments", () => {
    for (const entry of HUB_CALLS) {
      const data =
        entry.url === CONSUME
          ? JSON.stringify(CREDIT)
          : entry.method === "POST"
            ? '{"project":"ignored"}'
            : undefined;

      const matched = matchHubCall(entry.method, entry.url, data);
      expect(matched.ok && matched.call.entry.id, entry.id).toBe(entry.id);
    }

    const usage = "https://chatgpt.com/backend-api/wham/usage";

    for (const [method, url] of [
      ["POST", usage],
      ["GET", "https://evil.com/backend-api/wham/usage"],
      ["GET", `${usage}?x=1`],
      ["GET", `${usage}#frag`],
      ["GET", "https://chatgpt.com:8443/backend-api/wham/usage"],
      ["GET", "https://user:pass@chatgpt.com/backend-api/wham/usage"],
      ["GET", "http://chatgpt.com/backend-api/wham/usage"],
      ["GET", "https://chatgpt.com./backend-api/wham/usage"],
      ["GET", "https://cli-chat-proxy.grok.com/v1/billing?format=usd"],
      ["GET", "not a url"],
    ] as const) {
      expect(matchHubCall(method, url, undefined), `${method} ${url}`).toEqual({
        ok: false,
        error: "call not allowed",
      });
    }
  });

  it("canonicalises normalised spellings to the allowlist entry's constant URL", () => {
    for (const url of [
      "https://chatgpt.com\\backend-api\\wham\\usage",
      "https://chatgpt.com/backend-api/../backend-api/wham/usage",
      "https://CHATGPT.COM/backend-api/wham/usage",
    ]) {
      const matched = matchHubCall("GET", url, undefined);
      expect(matched.ok && matched.call.entry.url, url).toBe(
        "https://chatgpt.com/backend-api/wham/usage",
      );
    }
  });

  it("refuses a body on GET and rebuilds POST bodies from validated or stored fields only", () => {
    expect(
      matchHubCall("GET", "https://chatgpt.com/backend-api/wham/usage", '{"a":1}'),
    ).toMatchObject({ ok: false });

    const consume = matchHubCall("POST", CONSUME, JSON.stringify(CREDIT));
    expect(consume.ok && consume.call.body).toEqual({ kind: "json", value: CREDIT });

    for (const bad of [
      undefined,
      "not json",
      JSON.stringify({ ...CREDIT, extra: true }),
      JSON.stringify({ ...CREDIT, redeem_request_id: "not-a-uuid" }),
      JSON.stringify({ ...CREDIT, credit_id: "x".repeat(201) }),
    ]) {
      expect(matchHubCall("POST", CONSUME, bad).ok, String(bad)).toBe(false);
    }

    const quota = matchHubCall(
      "POST",
      "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
      '{"project":"someone-elses"}',
    );

    expect(quota.ok && quota.call.body).toEqual({ kind: "project" });
  });
});
