// Upstream WebSocket session state-machine invariants (`UpstreamSessionStore` / `openTurn`):
// TestClock 5 min idle deadline, turn locking, reuse/redial, and loss vs detach (409 vs 426).
import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit, Fiber, Layer, Predicate, Queue, Scope } from "effect";
import { TestClock } from "effect/testing";
import { ExecutionError } from "../../src/executor/errors.ts";
import {
  HandshakeError,
  type UpstreamMessage,
  type UpstreamSocket,
  UpstreamSendError,
  UpstreamWebSocketConnector,
} from "../../src/executor/websocket/connector.ts";
import {
  openTurn,
  type OpenTurnInput,
  UpstreamSessionStore,
} from "../../src/executor/websocket/session.ts";
import { Frames } from "../support/upstream-message.ts";

interface FakeSocket {
  readonly socket: UpstreamSocket;
  readonly sent: string[];
  closed: boolean;
  failNextSend: boolean;
  readonly push: (message: UpstreamMessage) => void;
}

const fakeSocket = (): FakeSocket => {
  const messages = Effect.runSync(Queue.unbounded<UpstreamMessage>());
  const listeners = new Set<(message: UpstreamMessage) => void>();
  let open = true;

  const fake: FakeSocket = {
    sent: [],
    closed: false,
    failNextSend: false,
    push: (msg) => {
      Queue.offerUnsafe(messages, msg);

      if (Predicate.isTagged(msg, "close") || Predicate.isTagged(msg, "error")) {
        open = false;

        for (const fn of listeners) fn(msg);
      }
    },
    socket: {
      headers: new Headers(),
      messages,
      isOpen: () => open,
      send: (text) =>
        Effect.suspend(() => {
          if (!fake.failNextSend && open) {
            fake.sent.push(text);

            return Effect.void;
          }

          fake.failNextSend = false;

          return Effect.fail(new UpstreamSendError({ message: "boom" }));
        }),
      close: () => Effect.sync(() => void ((open = false), (fake.closed = true))),
      onEnd: (fn) => (listeners.add(fn), () => void listeners.delete(fn)),
    },
  };

  return fake;
};

const connector = (sockets: FakeSocket[], dials: string[] = []) => {
  let i = 0;

  return Layer.succeed(
    UpstreamWebSocketConnector,
    UpstreamWebSocketConnector.of({
      connect: (req) =>
        Effect.suspend(() => {
          dials.push(req.url);
          const next = sockets[i++];

          return next
            ? Effect.succeed(next.socket)
            : Effect.fail(
                new HandshakeError({
                  status: 503,
                  body: "busy",
                  headers: {},
                  message: "exhausted",
                }),
              );
        }),
    }),
  );
};

const input = (
  store: UpstreamSessionStore,
  overrides: Partial<OpenTurnInput> = {},
): OpenTurnInput => ({
  store,
  sessionId: "session-1",
  authId: "auth-1",
  url: "wss://upstream.test/responses",
  headers: {},
  frame: () => '{"type":"response.create"}',
  requireUpstream: false,
  label: "codex",
  classifyHandshake: (status, body) =>
    new ExecutionError({ status, message: `classified:${body}` }),
  ...overrides,
});

const complete = (
  store: UpstreamSessionStore,
  layer: ReturnType<typeof connector>,
  o: Partial<OpenTurnInput> = {},
) =>
  Effect.scoped(
    Effect.gen(function* () {
      (yield* openTurn(input(store, o))).complete();
    }),
  ).pipe(Effect.provide(layer));

describe("upstream execution sessions", () => {
  it.effect("enforces 5 min idle deadline, detaches, and serialises concurrent turns", () =>
    Effect.gen(function* () {
      const store = new UpstreamSessionStore();
      const first = fakeSocket();
      const layer = connector([first, fakeSocket()]);
      const scope = yield* Scope.make();

      const turn = yield* openTurn(input(store)).pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.provide(layer),
      );

      const queued = yield* Effect.scoped(openTurn(input(store))).pipe(
        Effect.provide(layer),
        Effect.forkChild,
      );

      const reader = yield* turn.read.pipe(Effect.flip, Effect.forkChild);

      yield* TestClock.adjust("299 seconds");
      assert.isUndefined(reader.pollUnsafe());
      assert.isUndefined(queued.pollUnsafe());

      yield* TestClock.adjust("1 second");
      assert.strictEqual((yield* Fiber.join(reader)).code, "transient_transport");
      assert.isTrue(first.closed);
      assert.isUndefined(store.peek("session-1")?.socket);

      yield* Scope.close(scope, Exit.void);
      yield* Fiber.join(queued);
    }),
  );

  it.effect(
    "reuses completed sockets, redials on send error/auth change, and separates lost (409) vs detached (426) continuations",
    () =>
      Effect.gen(function* () {
        const store = new UpstreamSessionStore();
        const [s1, s2, s3] = [fakeSocket(), fakeSocket(), fakeSocket()];
        const dials: string[] = [];
        const layer = connector([s1, s2, s3], dials);

        const cont = () =>
          Effect.scoped(openTurn(input(store, { requireUpstream: true }))).pipe(
            Effect.provide(layer),
            Effect.flip,
          );

        assert.strictEqual((yield* cont()).status, 426);

        // Completed socket is reused and idle stale frames are dropped.
        yield* complete(store, layer, { frame: () => "one" });
        s1.push(Frames.text({ data: "stale" }));
        yield* Effect.scoped(
          Effect.gen(function* () {
            const turn = yield* openTurn(input(store, { frame: () => "two" }));
            s1.push(Frames.text({ data: "fresh" }));
            assert.strictEqual(yield* turn.read, "fresh");
            turn.complete();
          }),
        ).pipe(Effect.provide(layer));
        assert.deepStrictEqual(s1.sent, ["one", "two"]);

        // Send failure redials once; 1006 loss answers continuation 409; redial + invalidate answers 426.
        s1.failNextSend = true;
        yield* complete(store, layer);
        assert.isTrue(s1.closed);

        s2.push(Frames.close({ code: 1006, reason: "" }));
        assert.strictEqual((yield* cont()).status, 409);

        yield* complete(store, layer, { authId: "auth-2" });
        assert.lengthOf(dials, 3);
        yield* store.invalidate(store.get("session-1"));
        assert.strictEqual((yield* cont()).code, "upstream_websocket_replay_required");
      }),
  );
});
