// Outbound SSRF guard invariants (ADR 0044, docs/THREAT-MODEL.md): IP/host/scheme blocking and redirect/credential rules.
import { describe, expect, it } from "@effect/vitest";
import { Context, Effect, Exit, Option, Result } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  type HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import {
  checkOutboundUrl,
  CurrentOutboundPolicy,
  executeSameOriginRedirects,
  guardHttpClient,
  MAX_OUTBOUND_REDIRECTS,
  outboundPolicy,
  outboundRefusalOf,
  type OutboundPolicy,
} from "../src/index.ts";

const DEPLOYED: OutboundPolicy = { ownHosts: [], localDevelopment: false };

const refusal = (url: string, policy: OutboundPolicy = DEPLOYED) => {
  const result = checkOutboundUrl(url, policy);

  return Result.isFailure(result) ? result.failure : undefined;
};

const upstream = (answer: (url: URL) => Response) => {
  const sent: Array<{ readonly url: string; readonly authorization: string | undefined }> = [];

  const client = HttpClient.make((request, url, _signal, fiber) => {
    expect(Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit)?.redirect).toBe(
      "manual",
    );
    sent.push({ url: url.href, authorization: request.headers["authorization"] });

    return Effect.succeed(HttpClientResponse.fromWeb(request, answer(url)));
  });

  return { sent, client: guardHttpClient(client) };
};

const redirect = (location: string, status = 302) =>
  new Response(null, { status, headers: { location } });

const refusalOf = <A>(exit: Exit.Exit<A, HttpClientError.HttpClientError>) =>
  outboundRefusalOf(
    Exit.isFailure(exit) ? Option.getOrUndefined(Exit.findErrorOption(exit)) : undefined,
  );

describe("checkOutboundUrl", () => {
  it("allows public HTTPS addresses and refuses non-HTTPS schemes and invalid URLs", () => {
    expect(refusal("https://api.example.com/v1")).toBeUndefined();
    expect(refusal("https://1.1.1.1/v1")).toBeUndefined();
    expect(refusal("https://[2606:4700:4700::1111]/v1")).toBeUndefined();
    expect(refusal("https://[::ffff:8.8.8.8]/v1")).toBeUndefined();

    for (const url of ["http://api.example.com/v1", "ftp://example.com/", "file:///etc/passwd"])
      expect(refusal(url)?.reason, url).toBe("scheme");
    expect(refusal("not a url")?.reason).toBe("invalid_url");
    expect(refusal("http://api.example.com/v1?key=secret")?.host).toBe("api.example.com");
  });

  it("refuses private, loopback, metadata, CGNAT, multicast, reserved, and odd-notation IPv4 literals", () => {
    for (const address of [
      "0.0.0.0",
      "10.0.0.1",
      "100.64.0.1",
      "100.100.100.200",
      "127.0.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "192.168.1.1",
      "198.18.0.1",
      "224.0.0.1",
      "240.0.0.1",
      // Odd notations: decimal, octal, hex, short form
      "2130706433",
      "0177.0.0.1",
      "0x7f000001",
      "127.1",
      "169.254.43518",
      "2852039166",
      "012.0.0.1",
    ])
      expect(refusal(`https://${address}/`)?.reason, address).toBe("address");

    // Adjacent public boundaries stay allowed.
    for (const address of ["100.63.255.255", "100.128.0.0", "172.15.255.255", "172.32.0.0"])
      expect(refusal(`https://${address}/`), address).toBeUndefined();
  });

  it("refuses non-public IPv6 literals including IPv4-mapped, NAT64, 6to4, ULA, and link-local", () => {
    for (const address of [
      "::",
      "::1",
      "::7f00:1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:10.0.0.1",
      "0:0:0:0:0:ffff:c0a8:0101",
      "64:ff9b::10.0.0.1",
      "64:ff9b:1::1",
      "2001:db8::1",
      "2002:c0a8:101::1",
      "fc00::1",
      "fe80::1",
      "ff02::1",
    ])
      expect(refusal(`https://[${address}]/`)?.reason, address).toBe("address");
  });

  it("refuses localhost outside local development, and local development opens loopback only", () => {
    const local: OutboundPolicy = { ownHosts: [], localDevelopment: true };

    for (const url of [
      "https://localhost:8080/v1",
      "https://api.localhost/v1",
      "https://LOCALHOST./v1",
    ])
      expect(refusal(url)?.reason, url).toBe("address");

    for (const url of ["http://localhost:11434/v1", "http://127.0.0.1:8080/v1", "http://[::1]/"]) {
      expect(refusal(url, local), url).toBeUndefined();
      expect(refusal(url), url).toBeDefined();
    }

    expect(refusal("http://api.example.com/v1", local)?.reason).toBe("scheme");
    expect(refusal("https://10.0.0.1/v1", local)?.reason).toBe("address");
    expect(refusal("https://169.254.169.254/", local)?.reason).toBe("address");
  });

  it("refuses own hosts (exact and wildcard) without over-blocking unrelated hosts", () => {
    const policy = outboundPolicy({
      hosts: ["example.com, API.example.com"],
      requestUrl: "https://commissary-api-pr-7.acct.workers.dev/v1",
    });

    for (const url of [
      "https://example.com/",
      "https://api.example.com./v1",
      "https://other.acct.workers.dev/v1",
    ])
      expect(refusal(url, policy)?.reason, url).toBe("own_host");

    for (const url of ["https://example.com.evil.test/", "https://someone.else.workers.dev/"])
      expect(refusal(url, policy), url).toBeUndefined();
  });
});

describe("guardHttpClient and executeSameOriginRedirects", () => {
  it.effect("blocks SSRF redirects to private IPs, own hosts, and past the hop limit", () =>
    Effect.gen(function* () {
      const metadata = upstream(() => redirect("https://169.254.169.254/latest/meta-data/"));
      const exitMeta = yield* Effect.exit(metadata.client.get("https://api.example.com/v1"));
      expect(metadata.sent.map((r) => r.url)).toEqual(["https://api.example.com/v1"]);
      expect(refusalOf(exitMeta)?.reason).toBe("address");

      const own = upstream(() => redirect("https://app.example.com/"));

      const exitOwn = yield* Effect.exit(
        own.client
          .get("https://api.example.com/v1")
          .pipe(
            Effect.provideService(
              CurrentOutboundPolicy,
              outboundPolicy({ hosts: ["app.example.com"] }),
            ),
          ),
      );

      expect(refusalOf(exitOwn)?.reason).toBe("own_host");

      let hop = 0;
      const loop = upstream(() => redirect(`/hop/${(hop += 1)}`));
      const exitLoop = yield* Effect.exit(loop.client.get("https://api.example.com/start"));
      expect(refusalOf(exitLoop)?.reason).toBe("too_many_redirects");
      expect(loop.sent).toHaveLength(MAX_OUTBOUND_REDIRECTS + 1);
    }),
  );

  it.effect(
    "strips Authorization on cross-origin redirects and never follows cross-origin in same-origin mode",
    () =>
      Effect.gen(function* () {
        const cross = upstream((url) =>
          url.hostname === "api.example.com"
            ? redirect("https://cdn.example.net/file")
            : new Response("file"),
        );

        yield* cross.client.execute(
          HttpClientRequest.get("https://api.example.com/file").pipe(
            HttpClientRequest.bearerToken("secret"),
          ),
        );
        expect(cross.sent.map((r) => r.authorization)).toEqual(["Bearer secret", undefined]);

        const same = upstream((url) =>
          url.pathname === "/a" ? redirect("/b") : redirect("https://other.example.com/c"),
        );

        const response = yield* executeSameOriginRedirects(
          same.client,
          HttpClientRequest.get("https://api.example.com/a"),
        );

        expect(response.status).toBe(302);
        expect(same.sent.map((r) => r.url)).toEqual([
          "https://api.example.com/a",
          "https://api.example.com/b",
        ]);
      }),
  );
});
