// Stream responder (`streamResponse` keep-alives with TestClock, pre-first-chunk HTTP error, SSE header merge)
// and protocol SSE framers (Claude/Responses terminal events and error boundaries).
import { assert, describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Predicate, Stream } from "effect";
import type { HttpBody } from "effect/http";
import { TestClock } from "effect/testing";
import { structuralBody } from "@commissary/translation/testing";
import { ExecutionError } from "../../src/executor/errors.ts";
import {
  chunkHasFinishReason,
  claudeFramer,
  openAIFramer,
  responsesFramer,
} from "../../src/handlers/framing.ts";
import { errorResponse, streamResponse } from "../../src/handlers/respond.ts";

const decoder = new TextDecoder();

const collectBody = (body: HttpBody.HttpBody) =>
  Predicate.isTagged(body, "Stream")
    ? Stream.runCollect(Stream.orDie(body.stream)).pipe(
        Effect.map((parts) => parts.map((part) => decoder.decode(part)).join("")),
      )
    : Effect.die("expected a stream body");

const onError = (error: ExecutionError) =>
  errorResponse("openai", error, { passthroughHeaders: false });

const finished = JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });

describe("streamResponse", () => {
  it.effect("writes keep-alive comments while upstream is idle", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const chunks = Stream.concat(
          Stream.make('{"choices":[]}'),
          Stream.fromEffect(Effect.sleep("25 seconds").pipe(Effect.as(finished))),
        );

        const response = yield* streamResponse(Effect.succeed({ chunks, headers: undefined }), {
          framer: openAIFramer(),
          onError,
          keepAliveSeconds: 10,
        });

        assert.strictEqual(response.status, 200);
        const fiber = yield* Effect.forkChild(collectBody(response.body));

        for (let second = 0; second < 30; second++) {
          yield* Effect.yieldNow;
          yield* TestClock.adjust("1 second");
        }

        assert.strictEqual(
          yield* Fiber.join(fiber),
          `data: {"choices":[]}\n\n: keep-alive\n\n: keep-alive\n\ndata: ${finished}\n\ndata: [DONE]\n\n`,
        );
      }),
    ),
  );

  it.effect("maps pre-first-chunk failure to HTTP error and preserves SSE content-type", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const failed = yield* streamResponse(
          Effect.succeed({
            chunks: Stream.fail(new ExecutionError({ status: 429, message: "busy" })),
            headers: undefined,
          }),
          { framer: openAIFramer(), onError, keepAliveSeconds: 0 },
        );

        assert.strictEqual(failed.status, 429);

        const merged = yield* streamResponse(
          Effect.succeed({
            chunks: Stream.make(finished),
            headers: new Headers({ "content-type": "application/json", "x-request-id": "r1" }),
          }),
          { framer: openAIFramer(), onError, keepAliveSeconds: 0 },
        );

        assert.strictEqual(merged.headers["content-type"], "text/event-stream");
        assert.strictEqual(merged.headers["x-request-id"], "r1");
        assert.strictEqual(
          yield* collectBody(merged.body),
          `data: ${finished}\n\ndata: [DONE]\n\n`,
        );
      }),
    ),
  );
});

describe("protocol framers", () => {
  it("detects OpenAI finish reasons and enforces Claude message_stop / error boundaries", () => {
    expect(chunkHasFinishReason('data: {"choices":[{"finish_reason":"stop"}]}')).toBe(true);
    expect(chunkHasFinishReason('{"choices":[{"finish_reason":null}]}')).toBe(false);

    const bad = new ExecutionError({ status: 502, message: "cut" });
    const partial = claudeFramer();
    partial.chunk('event: content_block_delta\ndata: {"type":"content_block_delta"');
    expect(partial.closeError()?.status).toBe(502);
    expect(partial.terminalError(bad)).toMatch(/^\n\nevent: error\ndata: /);

    const split = claudeFramer();
    split.chunk('event: message_stop\ndata: {"type":\n');
    split.chunk('data: "message_stop"}\n\n');
    expect(split.closeError()).toBeUndefined();

    const nested = claudeFramer();
    nested.chunk(
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"message_stop"}}\n\n',
    );
    expect(nested.closeError()?.status).toBe(502);

    const errCut = claudeFramer();
    errCut.chunk(
      'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"failed"}}',
    );
    expect(errCut.closeError()).toBeUndefined();
    expect(errCut.terminalError(bad)).toBe("\n\n");
  });

  it("responses framer requires a terminal event and numbers error frames (with Codex response.failed)", () => {
    const framer = responsesFramer({ codexClient: false });
    framer.chunk(
      'event: response.created\ndata: {"type":"response.created","sequence_number":0}\n\n',
    );
    expect(framer.closeError()?.message).toContain("before a terminal event");
    expect(
      structuralBody(framer.terminalError(new ExecutionError({ status: 502, message: "x" }))),
    ).toEqual(
      structuralBody(
        'event: error\ndata: {"type":"error","error":{"code":"internal_server_error","message":"x","param":null,"type":"server_error"},"sequence_number":1}\n\n',
      ),
    );
    framer.chunk('event: response.completed\ndata: {"type":"response.completed"}\n\n');
    expect(framer.closeError()).toBeUndefined();

    const codex = responsesFramer({ codexClient: true });
    expect(codex.closeError()?.message).toBe("upstream stream closed before first payload");
    expect(codex.terminalError(new ExecutionError({ status: 401, message: "no" }))).toMatch(
      /^event: response\.failed\n/,
    );
  });
});
