// Commissary Cloud per-org request-rate ceiling on the API Worker: 429 on Free ceiling without affecting other orgs, and higher ceiling on Pay as you go.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import { RATE_LIMITED } from "@commissary/billing/api";
import { setPlan } from "@commissary/billing/testing";
import { resetUsageDb } from "@commissary/models/testing";
import { keyedOrg, models, roomInWindow } from "./support.ts";

beforeAll(async () => {
  await resetUsageDb();
});

const FREE_LIMIT = 5;

const PAYG_LIMIT = 8;

describe("per-org rate ceiling", () => {
  it("returns 429 over a Free org's ceiling while leaving other orgs unaffected", async () => {
    const busy = (await keyedOrg("busy@example.com")).key;
    const quiet = (await keyedOrg("quiet@example.com")).key;

    await roomInWindow();

    for (let sent = 0; sent < FREE_LIMIT; sent += 1) expect((await models(busy)).status).toBe(200);

    const limited = await models(busy);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(await limited.json()).toEqual({ error: RATE_LIMITED });
    expect((await models(quiet)).status).toBe(200);
  });

  it("raises the ceiling immediately when an org switches to Pay as you go", async () => {
    const { org, key } = await keyedOrg("switching@example.com");

    await roomInWindow();

    for (let sent = 0; sent < FREE_LIMIT; sent += 1) expect((await models(key)).status).toBe(200);
    expect((await models(key)).status).toBe(429);

    await setPlan(env, org, "payg");

    for (let sent = 0; sent < PAYG_LIMIT; sent += 1) expect((await models(key)).status).toBe(200);
    expect((await models(key)).status).toBe(429);
  });
});
