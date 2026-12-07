// Sign-in security invariants on the auth host: verified email, cookie flags, suspension, Turnstile, CSRF, disabled routes.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { resetStandingCaches } from "@commissary/auth";
import { platformOf } from "@commissary/state";
import {
  APP_ORIGIN,
  call,
  clearPeople,
  cookiesOf,
  finishSignIn,
  fromApp,
  GOOD_TURNSTILE,
  installFakes,
  OTHER_SITE_TURNSTILE,
  restoreFetch,
  SESSION_COOKIE,
  sessionOf,
  signIn,
  startSignIn,
  upstreams,
} from "./support.ts";

beforeAll(installFakes);

afterAll(restoreFetch);

beforeEach(async () => {
  await clearPeople();
  resetStandingCaches();
  upstreams.person = { email: "ada@example.com" };
  upstreams.turnstileDown = false;
  upstreams.siteverify = [];
  upstreams.unexpected = [];
});

describe("sign-in", () => {
  it("signs in with a verified email, sets a scoped Secure/HttpOnly/SameSite cookie, and stores no tokens or IP/UA", async () => {
    const start = await startSignIn();
    expect(start.status).toBe(200);

    const callback = await finishSignIn(start);
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe(`${APP_ORIGIN}/`);

    const cookie = callback.headers
      .getSetCookie()
      .find((value) => value.startsWith(`${SESSION_COOKIE}=`));

    expect(cookie).toMatch(/;\s*Domain=\.?commissary\.test(;|$)/i);
    expect(cookie).toMatch(/;\s*Secure/i);
    expect(cookie).toMatch(/;\s*HttpOnly/i);
    expect(cookie).toMatch(/;\s*SameSite=Lax/i);
    expect(await sessionOf(cookiesOf(callback))).toMatchObject({ email: "ada@example.com" });

    expect(
      await env.SIGN_IN.prepare(
        'SELECT "accessToken", "refreshToken", "idToken" FROM "account"',
      ).first(),
    ).toEqual({ accessToken: null, refreshToken: null, idToken: null });
    expect(
      await env.SIGN_IN.prepare('SELECT "ipAddress", "userAgent" FROM "session"').first(),
    ).toEqual({ ipAddress: null, userAgent: null });
  });

  it("refuses unverified emails, including platform admins", async () => {
    for (const email of ["eve@example.com", "root@example.com"]) {
      upstreams.person = { email, verified: false };
      const callback = await finishSignIn(await startSignIn());

      expect(callback.status).toBe(302);
      expect(callback.headers.get("location")).toContain("error=email_not_verified");
      expect(cookiesOf(callback)).not.toContain("session_token");
    }

    const people = await env.SIGN_IN.prepare('SELECT count(*) AS n FROM "user"').first<{
      n: number;
    }>();

    expect(people?.n).toBe(0);
  });

  it("refuses sign-in for a suspended user until unsuspended", async () => {
    await signIn({ email: "mallory@example.com" });

    await platformOf(env).updatePerson("mallory@example.com", { suspended: true }, Date.now(), 3);
    resetStandingCaches();
    expect(await signIn({ email: "mallory@example.com" })).toBe("");

    await platformOf(env).updatePerson("mallory@example.com", { suspended: false }, Date.now(), 3);
    resetStandingCaches();
    expect(await sessionOf(await signIn({ email: "mallory@example.com" }))).toMatchObject({
      email: "mallory@example.com",
    });
  });

  it("sign-out ends the session and clears its cookie", async () => {
    const cookie = await signIn({ email: "ada@example.com" });
    expect(await sessionOf(cookie)).not.toBeNull();

    const out = await call("/api/auth/sign-out", {
      method: "POST",
      headers: fromApp({ cookie }),
      body: "{}",
    });

    expect(out.status).toBe(200);

    const cleared = out.headers
      .getSetCookie()
      .find((value) => value.startsWith(`${SESSION_COOKIE}=`));

    expect(cleared).toMatch(/;\s*Max-Age=0(;|$)/i);
    expect(await sessionOf(cookie)).toBeNull();
  });
});

describe("auth host guards", () => {
  it("blocks sign-in without a valid Turnstile token", async () => {
    for (const token of [null, "", "forged", OTHER_SITE_TURNSTILE]) {
      const start = await startSignIn(token);
      expect(start.status).toBe(403);
      expect(await start.json()).toEqual({ error: "turnstile_failed" });
    }

    expect(upstreams.siteverify.map((body) => body["response"])).toEqual([
      "forged",
      OTHER_SITE_TURNSTILE,
    ]);
  });

  it("rejects cross-site sign-in and sign-out requests", async () => {
    for (const [path, headers] of [
      ["/api/auth/sign-in/social", { origin: "https://evil.test" }],
      ["/api/auth/sign-in/social", { origin: APP_ORIGIN, "sec-fetch-site": "cross-site" }],
      ["/api/auth/sign-in/social", { "sec-fetch-site": "same-site" }],
      ["/api/auth/sign-out", { origin: "https://evil.test" }],
    ] as const) {
      const response = await call(path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-captcha-response": GOOD_TURNSTILE,
          ...headers,
        },
        body: JSON.stringify({ provider: "github", callbackURL: "/" }),
      });

      expect(response.status).toBe(403);
    }

    expect(upstreams.siteverify).toEqual([]);
  });

  it("returns 404 for disabled Better Auth routes", async () => {
    for (const [method, path] of [
      ["POST", "/api/auth/sign-up/email"],
      ["POST", "/api/auth/sign-in/email"],
      ["GET", "/api/auth/list-sessions"],
      ["POST", "/api/auth/link-social"],
      ["GET", "/api/auth/callback/github/extra"],
    ] as const) {
      const response = await call(path, {
        method,
        headers: { origin: APP_ORIGIN, "content-type": "application/json" },
        ...(method === "POST" ? { body: "{}" } : {}),
      });

      expect(response.status, `${method} ${path}`).toBe(404);
    }
  });
});
