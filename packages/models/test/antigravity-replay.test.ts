// Antigravity reasoning replay (Go: internal/runtime/executor/antigravity_reasoning_replay_test.go): CAS ledger,
// signature restore, pairing-break invalidation, session-key isolation, and Interactions continuation sessions.
import { Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { WorkerExecutionContext } from "@commissary/core";
import { makeAntigravityExecutor } from "../src/executor/antigravity/executor.ts";
import { resetMemoryAntigravityState } from "../src/executor/antigravity/state.ts";
import {
  makeInMemoryContinuationStore,
  prepareAntigravityInteractions,
} from "../src/executor/gemini/antigravity-interactions.ts";
import { ReplayAccumulator } from "../src/executor/antigravity/replay/accumulator.ts";
import {
  makeInMemoryReplayLedger,
  UNLOADED_SNAPSHOT,
} from "../src/executor/helps/reasoning-replay-ledger.ts";
import {
  clearReplayOnInvalidSignature,
  prepareReplayPayload,
} from "../src/executor/antigravity/replay/prepare.ts";
import { validateFunctionCallPairing } from "../src/executor/antigravity/replay/provenance.ts";
import { replaySessionKey } from "../src/executor/antigravity/replay/scope.ts";
import type { CredentialSnapshot } from "../src/executor/picker.ts";
import type { ExecutorRequest } from "../src/executor/types.ts";
import type { Json, JsonObject } from "@commissary/json";
import {
  credential as makeCredential,
  execute as runExecutor,
  harness as makeExecutorHarness,
  options,
} from "./support/executor-run.ts";

const MODEL = "gemini-3-flash";

const SIG = "CiQBsignature0000000001";

const SIG2 = "CiQBsignature0000000002";

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

const user = (text: string) => ({ role: "user", parts: [{ text }] });

const modelCall = (name: string, args: Json, extra: JsonObject = {}, signature?: string) => ({
  role: "model",
  parts: [
    {
      functionCall: { name, args, ...extra },
      ...(signature === undefined ? {} : { thoughtSignature: signature }),
    },
  ],
});

const toolResult = (name: string, id?: string) => ({
  role: "user",
  parts: [
    { functionResponse: { name, response: { ok: true }, ...(id === undefined ? {} : { id }) } },
  ],
});

const antigravityRequest = (contents: unknown[]): Json =>
  ({
    model: MODEL,
    request: { contents, systemInstruction: { parts: [{ text: "sys" }] } },
  }) as unknown as Json;

const upstream = (parts: Json[], finishReason = "STOP"): Json => ({
  response: { candidates: [{ content: { role: "model", parts }, finishReason }] },
});

const contentsOf = (payload: Json) =>
  (
    payload as unknown as {
      request: { contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> };
    }
  ).request.contents;

const execRequest = (payload: Json): ExecutorRequest => ({ model: MODEL, payload });

const execOptions = (headers: Record<string, string> = {}) =>
  options({ headers: new Headers(headers), sourceFormat: "openai" });

describe("replay ledger over SessionState", () => {
  it("enforces compare-and-swap, delete tombstones, and sliding 1h expiry", async () => {
    let now = 1_000_000;
    const ledger = makeInMemoryReplayLedger(() => now);
    const item = { type: "thought_signature", thoughtSignature: SIG };
    const a = await run(ledger.get(MODEL, "s"));
    const b = await run(ledger.get(MODEL, "s"));

    expect(await run(ledger.replaceIfUnchanged(MODEL, "s", a.snapshot, [item]))).toBe(true);
    // Concurrent reader `b` loses the CAS race.
    expect(
      await run(
        ledger.replaceIfUnchanged(MODEL, "s", b.snapshot, [{ ...item, thoughtSignature: SIG2 }]),
      ),
    ).toBe(false);

    const c = await run(ledger.get(MODEL, "s"));
    expect(c.items).toEqual([item]);
    // Delete leaves a tombstone so stale readers cannot resurrect deleted state.
    expect(await run(ledger.deleteIfUnchanged(MODEL, "s", c.snapshot))).toBe(true);
    expect(await run(ledger.replaceIfUnchanged(MODEL, "s", c.snapshot, [item]))).toBe(false);
    expect(await run(ledger.replaceIfUnchanged(MODEL, "s", a.snapshot, [item]))).toBe(false);

    // Unloaded snapshot writes unconditionally; reads slide the 1h TTL.
    expect(await run(ledger.replaceIfUnchanged(MODEL, "s", UNLOADED_SNAPSHOT, [item]))).toBe(true);
    now += 59 * 60_000;
    expect((await run(ledger.get(MODEL, "s"))).items).toEqual([item]);
    now += 61 * 60_000;
    expect((await run(ledger.get(MODEL, "s"))).items).toBeUndefined();
  });
});

describe("accumulator -> ledger -> request restore", () => {
  it("restores signatures onto echoed function calls, isolates callers, and clears on 400 signature error", async () => {
    const ledger = makeInMemoryReplayLedger(() => 5_000_000);
    const headers = { "Session-Id": "sess" };
    const first = antigravityRequest([user("read a")]);

    const prepared1 = await run(
      prepareReplayPayload(ledger, MODEL, execRequest(first), execOptions(headers), first),
    );

    const { sessionKey } = prepared1.scope;

    const accumulator = new ReplayAccumulator(prepared1.scope, first);
    accumulator.observePayload(
      upstream([{ functionCall: { name: "read", args: { p: "a" } }, thoughtSignature: SIG }]),
    );
    expect(accumulator.terminal).toBe(true);
    await run(accumulator.commit(ledger));

    const second = antigravityRequest([
      user("read a"),
      modelCall("read", { p: "a" }, { id: "read-1" }),
      toolResult("read", "read-1"),
    ]);

    const prepared2 = await run(
      prepareReplayPayload(ledger, MODEL, execRequest(second), execOptions(headers), second),
    );

    expect(contentsOf(prepared2.payload)[1]?.parts[0]?.["thoughtSignature"]).toBe(SIG);

    // Another caller does not see this ledger entry.
    const otherCaller = await run(
      prepareReplayPayload(
        ledger,
        MODEL,
        execRequest(second),
        options({
          headers: new Headers(headers),
          metadata: { ...options().metadata, callerScope: "other" },
        }),
        second,
      ),
    );

    expect(contentsOf(otherCaller.payload)[1]?.parts[0]?.["thoughtSignature"]).toBe(
      "skip_thought_signature_validator",
    );

    // 500 does not clear; 400 invalid signature clears the ledger entry.
    await run(clearReplayOnInvalidSignature(ledger, prepared2.scope, 500, "bad thoughtSignature"));
    expect((await run(ledger.get(MODEL, sessionKey))).items).toBeDefined();
    await run(
      clearReplayOnInvalidSignature(
        ledger,
        {
          ...prepared2.scope,
          snapshot: (await run(ledger.get(MODEL, sessionKey))).snapshot,
        },
        400,
        "Invalid Thought Signature",
      ),
    );
    expect((await run(ledger.get(MODEL, sessionKey))).items).toBeUndefined();
  });

  it("drops a replay that breaks call/response pairing yet lets this turn commit over the tombstone", async () => {
    const ledger = makeInMemoryReplayLedger(() => 5_000_000);
    const args = { file_path: "/tmp/a" };

    const payload = antigravityRequest([
      modelCall("Read", args, {}, "skip_thought_signature_validator"),
      toolResult("Read"),
    ]);

    const claudeOptions = options({
      headers: new Headers({ "Session-Id": "pairing-break" }),
      sourceFormat: "claude",
      originalRequest: {
        tools: [
          {
            name: "Read",
            input_schema: { type: "object", properties: { file_path: { type: "string" } } },
          },
        ],
      },
    });

    expect(validateFunctionCallPairing(payload)).toBeUndefined();

    const first = await run(
      prepareReplayPayload(ledger, MODEL, execRequest(payload), claudeOptions, payload),
    );

    const { sessionKey } = first.scope;

    await run(
      ledger.replaceIfUnchanged(MODEL, sessionKey, UNLOADED_SNAPSHOT, [
        {
          type: "function_call_part",
          contentIndex: 0,
          partIndex: 0,
          targetOccurrence: 0,
          call_id: "call_native_1",
          name: "Read",
          args,
          thoughtSignature: SIG,
        },
      ]),
    );

    const degraded = await run(
      prepareReplayPayload(ledger, MODEL, execRequest(payload), claudeOptions, payload),
    );

    expect(degraded.payload).toEqual(payload);
    expect((await run(ledger.peek(MODEL, sessionKey))).items).toBeUndefined();
    expect(
      await run(
        ledger.replaceIfUnchanged(MODEL, sessionKey, degraded.scope.snapshot, [
          { type: "thought_signature", thoughtSignature: SIG2 },
        ]),
      ),
    ).toBe(true);
    // A second writer using the same stale tombstone snapshot loses.
    expect(
      await run(
        ledger.replaceIfUnchanged(MODEL, sessionKey, degraded.scope.snapshot, [
          { type: "thought_signature", thoughtSignature: SIG },
        ]),
      ),
    ).toBe(false);
  });
});

describe("Interactions continuation sessions", () => {
  const MODEL_NAME = "antigravity-preview-05-2026";

  const credential = (overrides: Partial<CredentialSnapshot> = {}): CredentialSnapshot => ({
    id: "credential",
    provider: "gemini-interactions",
    kind: "apikey",
    attributes: { api_key: "secret" },
    metadata: {},
    ...overrides,
  });

  const initial = () => ({
    input: [{ type: "user_input", content: [{ type: "text", text: "hi" }] }],
  });

  const continued = () => ({
    input: [
      { content: [{ text: "hi", type: "text" }], type: "user_input" },
      { type: "function_call", id: "call_1" },
      { type: "function_result", call_id: "call_1", result: "ok" },
    ],
  });

  const prepare = (
    store: ReturnType<typeof makeInMemoryContinuationStore>,
    body: Record<string, unknown>,
    overrides: { credential?: CredentialSnapshot; caller?: string } = {},
  ) =>
    run(
      prepareAntigravityInteractions(
        store,
        overrides.credential ?? credential(),
        { model: MODEL_NAME, payload: {} },
        options({ metadata: { ...options().metadata, callerScope: overrides.caller ?? "caller" } }),
        MODEL_NAME,
        structuredClone(body) as unknown as Json,
      ),
    );

  it("isolates continuations by caller and credential, and expires after 30 minutes", async () => {
    let now = 1_000;
    const store = makeInMemoryContinuationStore(() => now);
    const first = await prepare(store, initial());

    await run(
      first.state.observe({
        id: "interaction_1",
        environment_id: "env_1",
        status: "requires_action",
        steps: [{ type: "function_call", id: "call_1" }],
      }),
    );

    const prevId = (prepared: { body: Json }) =>
      (prepared.body as unknown as Record<string, unknown>)["previous_interaction_id"];

    expect(prevId(await prepare(store, continued(), { caller: "other" }))).toBeUndefined();
    expect(
      prevId(await prepare(store, continued(), { credential: credential({ id: "other" }) })),
    ).toBeUndefined();

    now += 29 * 60_000;
    expect(prevId(await prepare(store, continued()))).toBe("interaction_1");
    now += 2 * 60_000;
    expect(prevId(await prepare(store, continued()))).toBeUndefined();
  });
});

describe("replay session key isolation", () => {
  const contents = { contents: [{ role: "user", parts: [{ text: "shared swarm prompt" }] }] };

  const key = (body: Json, headers: Record<string, string> = {}, translated: Json = {}) =>
    replaySessionKey(
      {
        modelName: MODEL,
        originalRequest: body,
        requestPayload: body,
        headers: new Headers(headers),
        derivedSessionId: "",
        canonicalSessionId: "",
        executionSessionId: "",
        callerScope: "",
      },
      translated,
    );

  it("isolates subagents under one session id and replays nothing for unkeyed forks", () => {
    const worker = (agent: string): Json => ({
      sessionId: "root-swarm",
      metadata: { agent_id: agent },
      request: contents,
    });

    expect(key(worker("worker-1"))).toBe("session:root-swarm:agent:worker-1");
    expect(key(worker("worker-2"))).toBe("session:root-swarm:agent:worker-2");

    const codexTurn = (agent: string) => ({
      "Session-Id": "codex-root",
      "X-Codex-Turn-Metadata": JSON.stringify({ agent_name: agent, subagent_kind: "thread_spawn" }),
    });

    expect(key({}, codexTurn("worker-1"))).not.toBe(key({}, codexTurn("worker-2")));

    const fork = { forked_from_thread_id: "parent", request: contents };
    expect(key(fork, {}, { request: contents })).toBe("");
    expect(key(fork, {}, { request: { ...contents, sessionId: "child-1" } })).toBe(
      "session:child-1",
    );
  });
});

describe("Antigravity credits refresh probe scheduling", () => {
  it("does not claim the credits refresh slot when waitUntil is undefined", async () => {
    resetMemoryAntigravityState();
    const executor = makeAntigravityExecutor();

    const cred = makeCredential("antigravity", {
      id: "ag-credits-probe",
      metadata: { access_token: "at-probe", project_id: "proj-1" },
    });

    const h = await makeExecutorHarness(
      cred,
      (call) => {
        if (call.url.endsWith("/v1internal:loadCodeAssist")) {
          return new Response(
            JSON.stringify({
              paidTier: {
                id: "g1-pro-tier",
                availableCredits: [{ creditType: "GOOGLE_ONE_AI", creditAmount: "100" }],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        return new Response(
          JSON.stringify({
            response: {
              candidates: [
                { content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
      "oauth:\n  providers:\n    antigravity:\n      antigravity-credits: true\n",
    );

    const request: ExecutorRequest = {
      model: MODEL,
      payload: { model: MODEL, messages: [{ role: "user", content: "hi" }] },
    };

    const opts = options({ sourceFormat: "openai" });

    // First run without WorkerExecutionContext (`waitUntil === undefined`) must not claim the 10-min probe lock.
    await runExecutor(executor, h, request, opts);
    expect(h.calls.filter((call) => call.url.endsWith("/v1internal:loadCodeAssist"))).toHaveLength(
      0,
    );

    // A subsequent run with `waitUntil` must be able to claim the slot and schedule the background probe.
    const pending: Array<Promise<unknown>> = [];

    const ctx = {
      waitUntil: (promise: Promise<unknown>) => {
        pending.push(promise);
      },
      passThroughOnException: () => {},
      // SAFETY: Only `waitUntil` is read by the Antigravity executor.
    } as unknown as ExecutionContext;

    await Effect.runPromise(
      executor
        .execute(h.context, request, opts)
        .pipe(Effect.provide(h.layers), Effect.provideService(WorkerExecutionContext, ctx)),
    );

    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    expect(h.calls.filter((call) => call.url.endsWith("/v1internal:loadCodeAssist"))).toHaveLength(
      1,
    );
  });
});
