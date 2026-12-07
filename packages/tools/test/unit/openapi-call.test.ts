// A call of an OpenAPI tool (`src/openapi/request.ts` and the shared HTTP-call module `src/http/call.ts`, #203)
// against a stub upstream: the request has the right method, path, query, headers, cookies and body, the credential
// goes where each security scheme says, and the answer becomes a tool result (JSON pretty-printed, errors `isError`,
// oversize answers cut, binary described, redirects to another origin not followed).
import { assert, describe, it } from "@effect/vitest";
import { Effect, Predicate, Result, type Schema } from "effect";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";
import type { UpstreamSecret } from "../../src/toolkits/secret.ts";
import { callHttp, MAX_ANSWER_BYTES } from "../../src/http/call.ts";
import { operationCall } from "../../src/openapi/request.ts";
import { openApiToolList } from "../../src/openapi/tools.ts";
import petstore from "../fixtures/openapi/petstore-3.0.yaml?raw";
import widgets from "../fixtures/openapi/widgets-3.1.json?raw";

interface Sent {
  readonly method: string;
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | undefined;
}

const bodyText = (request: HttpClientRequest.HttpClientRequest): string | undefined =>
  Predicate.isTagged(request.body, "Uint8Array")
    ? new TextDecoder().decode(request.body.body)
    : undefined;

/** A stub upstream: records each request and answers it with `answer`. */
const upstream = (answer: (sent: Sent) => Response = () => Response.json({ ok: true })) => {
  const sent: Array<Sent> = [];

  const client = HttpClient.make((request, url) => {
    const recorded = {
      method: request.method,
      url,
      headers: request.headers,
      body: bodyText(request),
    };

    sent.push(recorded);

    return Effect.succeed(HttpClientResponse.fromWeb(request, answer(recorded)));
  });

  return { sent, client };
};

const operationOf = (document: string, name: string) => {
  const list = openApiToolList(document, undefined);

  if (Result.isFailure(list)) throw new Error(list.failure);
  const operation = list.success.tools.find((tool) => tool.name === name)?.operation;

  if (operation === undefined) throw new Error(`no operation ${name}`);

  return operation;
};

/** Calls the operation `name` of `document` with `args` and `secret` against `stub`. */
const call = (
  stub: ReturnType<typeof upstream>,
  document: string,
  name: string,
  args: Schema.JsonObject,
  secret: UpstreamSecret = { kind: "none" },
  baseUrl?: string,
) =>
  Effect.gen(function* () {
    const operation = operationOf(document, name);
    const request = operationCall(operation, baseUrl, args);

    if (Result.isFailure(request)) return yield* Effect.die(request.failure);

    const { result } = yield* callHttp(request.success, secret, operation.security).pipe(
      Effect.provideService(HttpClient.HttpClient, stub.client),
    );

    return result;
  });

const textOf = (result: Schema.JsonObject): string => {
  // SAFETY: a tool result of callHttp has one text content.
  const [content] = result["content"] as ReadonlyArray<{ readonly text: string }>;

  return content?.text ?? "";
};

describe("the request an operation makes", () => {
  it.effect("sends path, query, header, cookie, JSON and form/deepObject parameters", () =>
    Effect.gen(function* () {
      const stub = upstream();

      yield* call(stub, petstore, "updatePet", {
        petId: 7,
        session: "s 1",
        body: { name: "Rex", tag: null },
      });
      yield* call(stub, widgets, "createWidget", {
        body: { name: "w", size: 3, metadata: { color: "red" } },
      });
      yield* call(stub, widgets, "listWidgets", { filter_name_: "big", page: { size: 10 } });

      const [patch, form, list] = stub.sent;

      assert.strictEqual(patch?.method, "PATCH");
      assert.strictEqual(patch?.url.pathname, "/v1/pets/7");
      assert.strictEqual(patch?.headers["cookie"], "session=s%201");
      assert.deepStrictEqual(JSON.parse(patch?.body ?? ""), { name: "Rex", tag: null });

      assert.strictEqual(form?.headers["content-type"], "application/x-www-form-urlencoded");
      assert.deepStrictEqual(
        [...new URLSearchParams(form?.body ?? "")],
        [
          ["name", "w"],
          ["size", "3"],
          ["metadata[color]", "red"],
        ],
      );
      assert.deepStrictEqual(
        [...(list?.url.searchParams ?? [])],
        [
          ["filter[name]", "big"],
          ["page[size]", "10"],
        ],
      );
    }),
  );

  it("refuses a path argument that is . or .., which would climb out of the operation's path", () => {
    const operation = operationOf(petstore, "showPetById");

    for (const petId of [".", ".."])
      assert.deepStrictEqual(
        operationCall(operation, undefined, { petId }),
        Result.fail("the argument petId cannot be or hold a . or .. path segment"),
      );

    for (const [petId, segment] of [
      ["%2e%2e", "%252e%252e"],
      ["../admin", "..%2Fadmin"],
    ] as const)
      assert.deepStrictEqual(
        Result.map(operationCall(operation, undefined, { petId }), (request) =>
          new URL(request.url).pathname.split("/").at(-1),
        ),
        Result.succeed(segment),
      );
  });

  it("refuses YAML documents whose aliases expand too far", () => {
    const levels = Array.from(
      { length: 9 },
      (_, level) => `l${level + 1}: &l${level + 1} [${Array(10).fill(`*l${level}`).join(", ")}]`,
    );

    const laughs = ["openapi: 3.1.0", "l0: &l0 [lol]", ...levels, "paths: {}"].join("\n");

    assert.deepStrictEqual(
      openApiToolList(laughs, undefined),
      Result.fail("the document's YAML aliases expand too far"),
    );
  });
});

describe("the credential, as the document's security schemes say", () => {
  it.effect(
    "places query, cookie, basic, bearer and OAuth 2 credentials where the scheme says",
    () =>
      Effect.gen(function* () {
        const stub = upstream();

        yield* call(
          stub,
          widgets,
          "getWidget",
          { id: "a/b", query_id: "q" },
          {
            kind: "query",
            name: "key",
            value: "qk",
          },
        );
        yield* call(stub, widgets, "archiveWidget", { id: "w1" }, { kind: "bearer", token: "ck" });
        yield* call(
          stub,
          widgets,
          "createWidget",
          { body: { name: "w" } },
          {
            kind: "basic",
            username: "ann",
            password: "pw",
          },
        );
        yield* call(stub, widgets, "listWidgets", {}, { kind: "bearer", token: "bt" });
        yield* call(stub, widgets, "replaceWidget", { id: "w1" }, { kind: "bearer", token: "ot" });

        const [query, cookie, basic, bearer, oauth] = stub.sent;

        assert.strictEqual(query?.url.pathname, "/api/widgets/a%2Fb");
        assert.deepStrictEqual(
          [...(query?.url.searchParams ?? [])],
          [
            ["id", "q"],
            ["key", "qk"],
          ],
        );
        assert.strictEqual(cookie?.method, "POST");
        assert.strictEqual(cookie?.headers["cookie"], "sid=ck");
        assert.strictEqual(cookie?.headers["authorization"], undefined);
        assert.strictEqual(basic?.headers["authorization"], `Basic ${btoa("ann:pw")}`);
        assert.strictEqual(bearer?.headers["authorization"], "Bearer bt");
        assert.strictEqual(oauth?.headers["authorization"], "Bearer ot");
        assert.strictEqual(oauth?.method, "PUT");
      }),
  );
});

describe("the answer", () => {
  it.effect("is cut when it is too large, and says so", () =>
    Effect.gen(function* () {
      const stub = upstream(
        () =>
          new Response("x".repeat(MAX_ANSWER_BYTES * 3), {
            headers: {
              "content-type": "text/plain",
              "content-length": String(MAX_ANSWER_BYTES * 3),
            },
          }),
      );

      const text = textOf(yield* call(stub, petstore, "showPetById", { petId: 1 }));

      assert.isTrue(text.startsWith("x".repeat(MAX_ANSWER_BYTES)));
      assert.isFalse(text.startsWith("x".repeat(MAX_ANSWER_BYTES + 1)));
      assert.include(
        text,
        `[Commissary cut this answer at ${MAX_ANSWER_BYTES} bytes of ${MAX_ANSWER_BYTES * 3}.`,
      );
    }),
  );

  it.effect("is described, not inlined, when it is binary", () =>
    Effect.gen(function* () {
      const stub = upstream(
        () =>
          new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
            headers: { "content-type": "image/png", "content-length": "4" },
          }),
      );

      const text = textOf(yield* call(stub, petstore, "showPetById", { petId: 1 }));

      assert.strictEqual(
        text,
        "The answer is binary (image/png, 4 bytes); Commissary does not show it.",
      );
    }),
  );

  it.effect(
    "follows a redirect on its origin, and not one to another origin, where the key would go",
    () =>
      Effect.gen(function* () {
        // The first hop redirects on its origin, the second to another origin, with a credential in its query.
        const hops = new Map([
          ["/v1/pets/1", { status: 302, location: "/v1/pets/one" }],
          [
            "/v1/pets/one",
            { status: 307, location: "https://elsewhere.example.com/x?code=sign-in-code#frag" },
          ],
        ]);

        const stub = upstream((sent) => {
          const hop = hops.get(sent.url.pathname);

          return hop === undefined
            ? Response.json({})
            : new Response(null, { status: hop.status, headers: { location: hop.location } });
        });

        const result = yield* call(
          stub,
          petstore,
          "showPetById",
          { petId: 1 },
          {
            kind: "header",
            name: "X-API-Key",
            value: "secret",
          },
        );

        assert.deepStrictEqual(
          stub.sent.map((sent) => sent.url.toString()),
          ["https://petstore.example.com/v1/pets/1", "https://petstore.example.com/v1/pets/one"],
        );
        // The result names where the redirect led, without its query.
        assert.strictEqual(
          textOf(result),
          "HTTP 307, redirected to https://elsewhere.example.com/x: no content",
        );
        assert.notInclude(textOf(result), "sign-in-code");
      }),
  );
});
