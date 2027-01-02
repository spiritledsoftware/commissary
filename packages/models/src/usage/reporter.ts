/**
 * Per-attempt usage collector used by executors.
 *
 * Go source: internal/runtime/executor/helps/usage_helpers.go (UsageReporter: Publish, PublishFailure, TrackFailure,
 * EnsurePublished, ObserveResponseModel, ObserveTokenEvent/MarkFirstResponseByte (TTFT), StreamUsageBuffer keeping
 * the latest stream usage). Executors feed it; the pipeline calls `finish` exactly once when the attempt is over
 * (stream end included) and publishes the record with its v2 token breakdown.
 */
import { ensureTokenBreakdown } from "./accounting.ts";
import { failureDetail, type UsageFailure } from "./failure.ts";
import { mergeStreamUsageDetail } from "./parsers.ts";
import type { UsageDetail, UsageRecord } from "./record.ts";
import { emptyUsageDetail, hasNonZeroTokenUsage } from "./record.ts";
import { get, type Json } from "@commissary/json";

/** `extractEffectiveServiceTier`: the first non-empty string `service_tier` of the body, its `request` or `interaction`. */
export const effectiveServiceTier = (body: Json | undefined): string | undefined => {
  for (const path of ["service_tier", "request.service_tier", "interaction.service_tier"]) {
    const tier = get(body, path);

    if (typeof tier === "string" && tier.trim() !== "") return tier.trim();
  }

  return undefined;
};

/** What an attempt reports: every field of a {@link UsageRecord} except the attempt's outcomes and timing. */
export type UsageReporterInit = Omit<
  UsageRecord,
  "latencyMs" | "ttftMs" | "failed" | "fail" | "detail" | "responseModel" | "cost"
>;

export class UsageReporter {
  #detail: UsageDetail | undefined;
  #failure: UsageFailure | undefined;
  #responseModel: string | undefined;
  #ttftAt: number | undefined;
  #firstPacketAt: number | undefined;
  #reasoningEffort: string | undefined;
  #serviceTier: string;
  #model: string;
  #finished = false;
  /** Usage of extra models the attempt consumed (`PublishAdditionalModel`, e.g. the Codex image tool). */
  readonly #additional: Array<{ readonly model: string; readonly detail: UsageDetail }> = [];

  constructor(readonly init: UsageReporterInit) {
    this.#reasoningEffort = init.reasoningEffort;
    this.#serviceTier = init.serviceTier;
    this.#model = init.model;
  }

  /** The attempt fields every record carries; the caller adds the record's model, detail and outcome fields. */
  #recordBase(now: number, requestId: string, model: string, failed: boolean) {
    const { init } = this;
    const ttftAt = this.#ttftAt ?? this.#firstPacketAt;

    return {
      requestId,
      ...(init.traceId !== undefined ? { traceId: init.traceId } : {}),
      provider: init.provider,
      executorType: init.executorType,
      model,
      alias: init.alias,
      endpoint: init.endpoint,
      principalId: init.principalId,
      orgId: init.orgId,
      ...(init.memberId === undefined ? {} : { memberId: init.memberId }),
      ...(init.private === true ? { private: true } : {}),
      authId: init.authId,
      authType: init.authType,
      source: init.source,
      stream: init.stream,
      ...(init.generate === false ? { generate: false } : {}),
      requestedAt: init.requestedAt,
      latencyMs: Math.max(0, now - init.requestedAt),
      ...(ttftAt !== undefined ? { ttftMs: Math.max(0, ttftAt - init.requestedAt) } : {}),
      failed,
    };
  }

  /**
   * `SetAttemptModel`: the record names the model actually scheduled (an Antigravity thinking variant) while keeping
   * the caller's alias. Call before the record is published.
   */
  setAttemptModel(model: string): void {
    this.#model = model;
  }

  /**
   * `MarkFirstResponseByte`: the first upstream response byte is the effective TTFT (non-stream attempts and
   * executors that do not inspect token events).
   */
  markFirstByte(now: number): void {
    this.#firstPacketAt ??= now;
    this.#ttftAt ??= now;
  }

  /** `RecordFirstPacket`: arrival of the first frame, the TTFT fallback while no token event was seen. */
  recordFirstPacket(now: number): void {
    this.#firstPacketAt ??= now;
  }

  /** `ObserveTokenEvent`: the first substantive token event is the effective TTFT, any first frame the fallback. */
  observeTokenEvent(now: number, isToken: boolean): void {
    if (this.#ttftAt !== undefined) return;
    this.#firstPacketAt ??= now;

    if (isToken) this.#ttftAt = now;
  }

  /** Whether the effective TTFT is already known (callers can skip token-event detection). */
  get ttftObserved(): boolean {
    return this.#ttftAt !== undefined;
  }

  /**
   * `StreamUsageBuffer.Observe`: the latest usage wins; a tier-only update only refreshes the response service tier
   * and an earlier tier survives later updates without one.
   */
  publish(detail: UsageDetail): void {
    const previous = this.#detail;
    const tier = detail.responseServiceTier?.trim() ?? "";

    if (tier === "" || hasNonZeroTokenUsage(detail)) {
      const preserved = previous?.responseServiceTier;
      this.#detail =
        detail.responseServiceTier === undefined && preserved !== undefined
          ? { ...detail, responseServiceTier: preserved }
          : detail;
    } else {
      this.#detail = { ...(previous ?? emptyUsageDetail), responseServiceTier: tier };
    }
  }

  /**
   * `PublishAdditionalModel`: tokens spent on another model during this attempt (the image tool of a Responses request).
   * Becomes its own record, with a fresh id, when the attempt finishes; nothing without token usage.
   */
  publishAdditionalModel(model: string, detail: UsageDetail): void {
    const name = model.trim();

    if (name === "") return;
    const normalized = ensureTokenBreakdown(detail, this.init.provider, this.init.executorType);

    if (hasNonZeroTokenUsage(normalized))
      this.#additional.push({ model: name, detail: normalized });
  }

  /** The records of {@link publishAdditionalModel} (successful, same attempt metadata as the main record). */
  additionalRecords(now: number): UsageRecord[] {
    return this.#additional.splice(0).map(({ model, detail }) => ({
      ...this.#recordBase(now, crypto.randomUUID(), model, false),
      detail,
      ...(this.#reasoningEffort !== undefined ? { reasoningEffort: this.#reasoningEffort } : {}),
      serviceTier: this.#serviceTier,
    }));
  }

  /** `ObserveMergedStreamUsage`: for protocols that report usage across several events (Claude, Interactions). */
  publishMerged(detail: UsageDetail): void {
    this.publish(
      this.#detail === undefined ? detail : mergeStreamUsageDetail(this.#detail, detail),
    );
  }

  /**
   * Marks the attempt failed; the first failure is kept. `body` is the upstream's error text: it is read for the
   * error's type and code and dropped, so the record keeps the status and those two identifiers only (ADR 0027).
   * `code` is Commissary's own code for the error, which wins over the upstream's.
   */
  fail(statusCode: number, body: string, code?: string): void {
    this.#failure ??= {
      statusCode: statusCode > 0 ? statusCode : 500,
      ...failureDetail({ message: body, code }),
    };
  }

  observeResponseModel(model: string | undefined): void {
    if (model !== undefined) this.#responseModel = model;
  }

  /** The reasoning effort actually sent upstream (after translation/thinking). */
  setReasoningEffort(effort: string | undefined): void {
    if (effort !== undefined && effort !== "") this.#reasoningEffort = effort;
  }

  /**
   * The service tier of the outbound body (`SetTranslatedRequestMetadata`, CLIProxyAPI 07b5a7a1), read after the payload
   * rules: the record reports it instead of the client's. A body without one leaves the client's tier.
   */
  setServiceTierFromBody(body: Json | undefined): void {
    const tier = effectiveServiceTier(body);

    if (tier !== undefined) this.#serviceTier = tier;
  }

  get failed(): boolean {
    return this.#failure !== undefined;
  }

  /** Builds the record once; later calls return `undefined` (exactly one record per attempt). */
  finish(now: number): UsageRecord | undefined {
    if (this.#finished) return undefined;
    this.#finished = true;
    const { init } = this;

    // Go `normalizeUsageDetailTotal`: every record leaves with a valid v2 breakdown for its provider's semantics.
    const detail = ensureTokenBreakdown(
      this.#detail ?? emptyUsageDetail,
      init.provider,
      init.executorType,
    );

    return {
      ...this.#recordBase(now, init.requestId, this.#model, this.#failure !== undefined),
      ...(this.#failure !== undefined ? { fail: this.#failure } : {}),
      detail,
      ...(this.#responseModel !== undefined ? { responseModel: this.#responseModel } : {}),
      ...(this.#reasoningEffort !== undefined ? { reasoningEffort: this.#reasoningEffort } : {}),
      serviceTier: this.#serviceTier,
      ...(init.sessionId === undefined ? {} : { sessionId: init.sessionId }),
      ...(init.parentSessionId === undefined ? {} : { parentSessionId: init.parentSessionId }),
      ...(init.baseUrl === undefined ? {} : { baseUrl: init.baseUrl }),
    };
  }
}
