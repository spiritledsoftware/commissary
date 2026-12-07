// Commissary Cloud plan limits & billing cap on the API Worker: Free monthly limit, spend-limit non-counting, and Pay-as-you-go $50 billing cap.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { FREE_USAGE, requestsUsed, seedRequestsUsed, setPlan } from "@commissary/billing/testing";
import type { OrgId } from "@commissary/core";
import { resetUsageDb } from "@commissary/models/testing";
import { controlPlaneOf } from "@commissary/state";
import { call, keyedOrg } from "./support.ts";

const YAML = `
api-keys:
  openai-compatibility:
    - name: solo
      base-url: https://solo.example/v1
      models: [{ name: solo-model }]
      keys: [{ api-key: sk-only-0003 }]
`;

const COMPLETION = {
  id: "chatcmpl-1",
  object: "chat.completion",
  created: 1700000000,
  model: "solo-model",
  choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
};

const upstream: string[] = [];

const realFetch = globalThis.fetch;

const chat = (key: string, model = "solo-model") =>
  call("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
  });

const configuredOrg = async (email: string) => {
  const org = await keyedOrg(email);

  const stored = await controlPlaneOf(env, org.org).models().importConfig(YAML, "test");

  expect(stored.ok).toBe(true);

  return org;
};

const used = (org: OrgId) => requestsUsed(env, org, Date.now());

beforeAll(async () => {
  await resetUsageDb();
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    upstream.push(request.url);

    return Response.json(COMPLETION);
  };
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

describe("Cloud plan limits and billing cap", () => {
  it("refuses a Free org past its monthly limit with 429 plan_limit_reached without calling upstream", async () => {
    const { org, key } = await configuredOrg("limit@example.com");

    await seedRequestsUsed(env, org, Date.now(), FREE_USAGE.requests - 1);
    expect((await chat(key)).status).toBe(200);

    upstream.length = 0;
    const refused = await chat(key);

    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await refused.json()).toMatchObject({ error: { code: "plan_limit_reached" } });
    expect(upstream).toEqual([]);
    expect(await used(org)).toBe(FREE_USAGE.requests);
  });

  it("does not count a request refused by an org spend limit", async () => {
    const { org, key, member } = await configuredOrg("spend@example.com");

    const limited = await env.CONTROL_PLANE.getByName(org).createSpendLimit(
      { member, admin: true },
      { kind: "org", subject: "", period: "day", amountMicros: 0 },
      "test@example.com",
    );

    expect(limited.ok).toBe(true);

    const refused = await chat(key);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ error: { code: "spend_limit_reached" } });
    expect(await used(org)).toBe(0);
  });

  it("lets Pay as you go pass free usage and enforces the $50 billing cap", async () => {
    const { org, key } = await configuredOrg("capped@example.com");

    await setPlan(env, org, "payg");
    await seedRequestsUsed(env, org, Date.now(), FREE_USAGE.requests + 10_000_000 - 1);

    expect((await chat(key)).status).toBe(200);

    upstream.length = 0;
    const refused = await chat(key);

    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await refused.json()).toMatchObject({
      error: { code: "plan_limit_reached", limit: "billing_cap", allowed: 50 },
    });
    expect(upstream).toEqual([]);
    expect(await used(org)).toBe(FREE_USAGE.requests + 10_000_000);
  });
});
