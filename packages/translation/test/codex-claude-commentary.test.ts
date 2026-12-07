// Codex commentary phase <-> Claude thinking blocks (Go: internal/translator/codex/claude/codex_claude_commentary_{phase,replay,cross_format}_test.go,
// internal/signature/claude_messages_sanitize_compat_test.go).
import { describe, expect, it } from "vite-plus/test";
import { asString, get, type Json } from "@commissary/json";
import { builtinTranslators } from "../src/translator/builtin.ts";
import { Formats } from "../src/translator/formats.ts";
import {
  convertClaudeRequestToCodex,
  convertClaudeRequestToCodexWithCompat,
} from "../src/translator/codex/claude/request.ts";
import { convertCodexResponseToClaude } from "../src/translator/codex/claude/response.ts";
import { makeTranslationState, type ResponseContext } from "../src/translator/registry.ts";
import { parseJson, sseDataEvents } from "./support/json.ts";

const MARKER = "cpa:commentary:v1";

const ctx = (): ResponseContext => ({
  model: "gpt-5",
  originalRequest: { messages: [] },
  translatedRequest: undefined,
  state: makeTranslationState(),
});

const collect = (lines: readonly string[]) => {
  const state = ctx();
  const out = { text: [] as string[], thinking: [] as string[], sigs: [] as string[] };
  let buffer = "";
  let blockKind = "";

  for (const line of lines) {
    for (const chunk of convertCodexResponseToClaude(state, `data: ${line}`)) {
      for (const event of sseDataEvents(chunk)) {
        const eventType = get(event, "type");

        if (eventType === "content_block_start")
          [blockKind, buffer] = [asString(get(event, "content_block.type")), ""];
        else if (eventType === "content_block_delta") {
          const deltaType = get(event, "delta.type");

          if (deltaType === "text_delta") buffer += asString(get(event, "delta.text"));
          else if (deltaType === "thinking_delta") buffer += asString(get(event, "delta.thinking"));
          else if (deltaType === "signature_delta")
            out.sigs.push(asString(get(event, "delta.signature")));
        } else if (eventType === "content_block_stop") {
          if (blockKind === "text") out.text.push(buffer);
          else if (blockKind === "thinking") out.thinking.push(buffer);
          blockKind = "";
        }
      }
    }
  }

  return out;
};

const created = `{"type":"response.created","response":{"id":"r1","model":"gpt-5"}}`;

const completed = `{"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":1}}}`;

const msgAdded = (phase: string) =>
  `{"type":"response.output_item.added","item":{"type":"message","role":"assistant","phase":"${phase}"}}`;

const msgDone = (phase: string, text: string) =>
  `{"type":"response.output_item.done","item":{"type":"message","role":"assistant","phase":"${phase}","content":[{"type":"output_text","text":"${text}"}]}}`;

const delta = (text: string) => `{"type":"response.output_text.delta","delta":"${text}"}`;

const history = (): Json =>
  parseJson(
    `{"model":"m","messages":[{"role":"user","content":"u1"},{"role":"assistant","content":[{"type":"thinking","thinking":"COMM","signature":"${MARKER}"},{"type":"text","text":"FIN"}]},{"role":"user","content":"u2"}]}`,
  );

describe("Codex commentary <-> Claude thinking", () => {
  it("streams commentary as marked thinking, replays to Codex (incl. compat), and isolates reasoning state", () => {
    expect(
      collect([
        created,
        msgAdded("commentary"),
        delta("A "),
        delta("B"),
        msgDone("commentary", "A B"),
        msgAdded("final_answer"),
        delta("C"),
        msgDone("final_answer", "C"),
        completed,
      ]),
    ).toEqual({ text: ["C"], thinking: ["A B"], sigs: [MARKER] });

    const replayed = convertClaudeRequestToCodex("gpt-6.1-sol", history(), false);
    expect(JSON.stringify(replayed)).not.toContain(MARKER);
    expect(get(replayed, "input.1.phase")).toBe("commentary");
    expect(
      get(convertClaudeRequestToCodexWithCompat("deepseek-v4", history(), false), "input.1.phase"),
    ).toBe("commentary");

    // Parked reasoning signature stays on reasoning; reasoning <-> commentary transitions close open blocks cleanly.
    expect(
      collect([
        created,
        `{"type":"response.output_item.added","item":{"type":"reasoning","encrypted_content":"parked"}}`,
        msgAdded("commentary"),
        delta("Check"),
        msgDone("commentary", "Check"),
        `{"type":"response.output_item.done","item":{"type":"reasoning","summary":[],"encrypted_content":""}}`,
        completed,
      ]),
    ).toEqual({ text: [], thinking: ["Check", ""], sigs: [MARKER, "parked"] });

    expect(
      collect([
        created,
        `{"type":"response.output_item.added","item":{"type":"reasoning","encrypted_content":"pre"}}`,
        msgAdded("commentary"),
        delta("L"),
        `{"type":"response.reasoning_summary_text.delta","delta":"T"}`,
        `{"type":"response.output_item.done","item":{"type":"reasoning","encrypted_content":"enc"}}`,
        completed,
      ]),
    ).toEqual({ text: [], thinking: ["L", "T"], sigs: [MARKER, "enc"] });
  });

  it("restores marked commentary as plain text for every non-Codex Claude target", () => {
    for (const provider of [
      Formats.OpenAI,
      Formats.Gemini,
      Formats.Interactions,
      Formats.Antigravity,
      Formats.Claude,
    ]) {
      const text = JSON.stringify(
        builtinTranslators.translateRequest(Formats.Claude, provider, {
          format: Formats.Claude,
          model: "m",
          stream: false,
          body: history(),
        }).body,
      );

      expect(text, provider).not.toContain(MARKER);
      expect(text, provider).toContain("COMM");
      expect(text, provider).not.toContain('"thought":true');
      expect(text, provider).not.toContain('"type":"thought"');
    }
  });
});
