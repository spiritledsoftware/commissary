// Devin executor against a mocked Connect-RPC upstream. The scenarios come from the real Go executor
// (`go run ./tools/fixturegen/devin`): the TypeScript executor must send the same request business fields and
// produce the same Interactions events / aggregate / errors from the same response frames.
import { Effect, Result } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { resetSessionTurnIndex } from "../src/executor/devin/credentials.ts";
import { makeDevinExecutor } from "../src/executor/devin/executor.ts";
import { ProtoWriter, readFields } from "../src/executor/devin/protobuf.ts";
import type { ExecutorRequest } from "../src/executor/types.ts";
import { ExecutionError } from "../src/executor/errors.ts";
import { type Json, tryParseJson } from "@commissary/json";
import {
  collectStream,
  credential,
  execute,
  harness,
  json,
  options,
  type Responder,
} from "./support/executor-run.ts";
import fixtures from "./fixtures/devin.json";

const fromHex = (hex: string): Uint8Array =>
  Uint8Array.from(hex.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));

const toHex = (bytes: Uint8Array): string =>
  [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

const envelope = (flag: number, payload: Uint8Array): Uint8Array => {
  const out = new Uint8Array(5 + payload.length);
  out[0] = flag;
  new DataView(out.buffer).setUint32(1, payload.length, false);
  out.set(payload, 5);

  return out;
};

const framesResponse = (frames: ReadonlyArray<{ flag: number; hex: string }>): Response =>
  new Response(
    new Uint8Array(frames.flatMap((frame) => [...envelope(frame.flag, fromHex(frame.hex))])),
    {
      status: 200,
      headers: { "content-type": "application/connect+proto" },
    },
  );

const devinCredential = () =>
  credential("devin", {
    attributes: {
      api_key: "devin-session-token$test",
      base_url: "https://devin.test",
      device_seed: "seed-1",
    },
  });

const request = (model: string, payload: string): ExecutorRequest => ({
  model,
  payload: json(JSON.parse(payload)),
});

const interactionsOptions = (stream: boolean) =>
  options({
    stream,
    sourceFormat: "interactions",
    metadata: { ...options().metadata, requestPath: "/v1beta/interactions" },
  });

/** Parses `data: {...}` chunks; the random interaction ids are normalised like in the fixtures. */
const normalizeChunks = (chunks: ReadonlyArray<string>): Json[] =>
  chunks.map((chunk) => {
    const data = chunk.replace(/^data: /, "").trim();

    return data === "[DONE]"
      ? "[DONE]"
      : (tryParseJson(data.replace(/interaction_[0-9a-f-]{12}/g, "interaction_ID")) as Json);
  });

const normalizeWire = (wire: Uint8Array): string => {
  const out = new ProtoWriter();

  for (const field of readFields(wire)) {
    if (field.num !== 3) {
      out.raw(field.encoded);
      continue;
    }

    const prompt = new ProtoWriter();

    for (const inner of readFields(field.bytes)) {
      if (inner.num === 1) prompt.string(1, "ID");
      else prompt.raw(inner.encoded);
    }

    out.bytes(3, prompt.toBytes());
  }

  return toHex(out.toBytes());
};

const executor = makeDevinExecutor();

describe("Devin executor parity with the Go executor", () => {
  for (const scenario of fixtures.scenarios) {
    const responder: Responder = () => framesResponse(scenario.frames);
    const session = (JSON.parse(scenario.payload) as { session_id: string }).session_id;

    it(`${scenario.name}: request bytes`, async () => {
      resetSessionTurnIndex(session);
      const h = await harness(devinCredential(), responder, scenario.configYaml, true);
      const opts = interactionsOptions(true);

      for (let turn = 0; turn < (scenario.turns ?? 1); turn++) {
        await collectStream(executor, h, request(scenario.model, scenario.payload), opts);
      }

      expect(h.calls).toHaveLength(scenario.turns ?? 1);
      h.calls.forEach((call, index) => {
        const sent = call.bytes;
        expect(sent[0]).toBe(0);
        expect(new DataView(sent.buffer, sent.byteOffset).getUint32(1, false)).toBe(
          sent.length - 5,
        );
        expect(normalizeWire(sent.subarray(5))).toBe(
          normalizeWire(fromHex(scenario.requests[index]?.bodyHex ?? "")),
        );
        expect(call.headers["authorization"]).toBe(
          "Basic devin-session-token$test-devin-session-token$test",
        );
        expect(call.headers["content-type"]).toBe("application/connect+proto");
      });
    });

    it(`${scenario.name}: streamed Interactions events`, async () => {
      resetSessionTurnIndex(session);
      const h = await harness(devinCredential(), responder, scenario.configYaml, true);

      const collected = await collectStream(
        executor,
        h,
        request(scenario.model, scenario.payload),
        interactionsOptions(true),
      );

      expect(normalizeChunks(collected.chunks)).toEqual(
        normalizeChunks(scenario.stream.chunks ?? []),
      );

      if (scenario.stream.error === undefined) {
        expect(collected.error).toBeUndefined();
      } else {
        expect(collected.error).toBeInstanceOf(ExecutionError);
        expect(collected.error?.message).toContain(
          scenario.stream.error.replace(/^devin upstream stream/, "devin stream"),
        );

        if (scenario.stream.status !== undefined)
          expect(collected.error?.status).toBe(scenario.stream.status);
      }
    });

    if ((scenario.turns ?? 1) > 1) continue;
    it(`${scenario.name}: non-stream aggregate`, async () => {
      resetSessionTurnIndex(session);
      const h = await harness(devinCredential(), responder, scenario.configYaml);

      if (scenario.nonStream.error !== undefined) {
        const result = await Effect.runPromise(
          Effect.result(
            executor
              .execute(
                h.context,
                request(scenario.model, scenario.payload),
                interactionsOptions(false),
              )
              .pipe(Effect.provide(h.layers)),
          ),
        );

        expect(result._tag).toBe("Failure");

        if (Result.isFailure(result)) {
          expect(result.failure.message).toContain(scenario.nonStream.error);

          if (scenario.nonStream.status !== undefined)
            expect(result.failure.status).toBe(scenario.nonStream.status);
        }

        return;
      }

      const response = await execute(
        executor,
        h,
        request(scenario.model, scenario.payload),
        interactionsOptions(false),
      );

      expect(
        tryParseJson(response.payload.replace(/interaction_[0-9a-f-]{12}/g, "interaction_ID")),
      ).toEqual(tryParseJson(scenario.nonStream.payload ?? ""));
    });
  }
});
