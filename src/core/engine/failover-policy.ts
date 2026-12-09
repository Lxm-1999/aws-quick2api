import type { ExecutionModeTag } from "../../services/usage-tracker.js";
import { GatewayError } from "../types.js";
import type { classifyUpstreamError } from "../upstream-errors.js";
import { isHardGuardrailText } from "./engine-helpers.js";

export type UpstreamErrorClassification = ReturnType<typeof classifyUpstreamError>;

/**
 * Single source of truth for declarative error-routing, sticky-affinity escape, Stage 5
 * warm-to-cold fallback, and cross-slot failover decisions.
 *
 * Centralizing these rules guarantees that adding or tuning any error code updates all
 * failover/affinity/cooldown invariants in one place instead of drifting across files.
 */

export interface StickyEscapeDecision {
  shouldTrack: boolean;
  threshold: number;
}

const IMMEDIATE_STICKY_ESCAPE_CODES = new Set<string>(["cloud_tool_blocked"]);
const REPEATED_STICKY_ESCAPE_CODES = new Set<string>([
  "empty_response",
  "content_filter",
  "content_filtered",
]);

/**
 * Determines whether a turn error should increment a conversation's sticky-affinity escape
 * counter and after how many consecutive strikes the sticky lock must be evicted.
 */
export function evaluateStickyEscapePolicy(errObj: GatewayError): StickyEscapeDecision {
  if (IMMEDIATE_STICKY_ESCAPE_CODES.has(errObj.code) || errObj.status === 500) {
    return { shouldTrack: true, threshold: 1 };
  }
  if (errObj.status === 400 || REPEATED_STICKY_ESCAPE_CODES.has(errObj.code)) {
    return { shouldTrack: true, threshold: 2 };
  }
  return { shouldTrack: false, threshold: 0 };
}

const STAGE5_EXCLUDED_CODES = new Set<string>([
  "thinking_only_retry",
  "content_filter",
  "content_filtered",
  "cloud_tool_hijack",
  "cloud_tool_blocked",
  "soft_refusal_retry",
  "empty_response",
]);

/**
 * Decides whether a failed `warm_incremental` (or deleted task-lane anchor) attempt should
 * perform a single same-slot cold replay before entering account failover.
 */
export function shouldRunStage5WarmToColdFallback(params: {
  gwErr: GatewayError;
  preClass: UpstreamErrorClassification;
  lastExecMode?: ExecutionModeTag;
  canRetryWithoutClientText: boolean;
  aborted: boolean;
  maxAttempts: number;
}): boolean {
  const { gwErr, preClass, lastExecMode, canRetryWithoutClientText, aborted, maxAttempts } = params;
  const isDeletedTaskAnchorErr = /no longer exists/i.test(gwErr.message);
  if (lastExecMode !== "warm_incremental" && !isDeletedTaskAnchorErr) return false;
  if (!canRetryWithoutClientText || aborted || gwErr.status === 504) return false;
  if (STAGE5_EXCLUDED_CODES.has(gwErr.code)) return false;
  if (preClass.isQuotaErr || preClass.isConnLimitErr || preClass.isRateLimitErr || preClass.isAuthErr) {
    return false;
  }
  // Multi-account pools skip doomed cold replays on dead/disconnected slots and fail over directly.
  if (preClass.isProxyOrConnErr && maxAttempts > 1) return false;
  return isDeletedTaskAnchorErr || !preClass.isClientOrFilterErr;
}

const FILTER_MESSAGE_RE =
  /\b(?:guardrail_blocked|guardrail_intervention|content_filter(?:ed)?|blocked\s+by\s+guardrail|built_in|dlp\s+policy)\b/i;

export function isStochasticContentFilterError(finalErr: GatewayError): boolean {
  const msg = finalErr.message || "";
  return (
    (finalErr.code === "content_filter" || finalErr.code === "content_filtered") &&
    !finalErr.isHardGuardrail &&
    !isHardGuardrailText(msg) &&
    !/\bdlp\s+policy\b/i.test(msg)
  );
}

/**
 * Normalizes deterministic upstream 5xx validation/guardrail errors or oversized payload errors
 * into caller-facing HTTP 400 errors so they fail fast without burning healthy accounts.
 */
export function maybeNormalizeDeterministicClientError(params: {
  finalErr: GatewayError;
  classification: UpstreamErrorClassification;
  canRecoverBeforeText: boolean;
  canFailoverStochasticFilter: boolean;
}): GatewayError | null {
  const { finalErr, classification, canRecoverBeforeText, canFailoverStochasticFilter } = params;
  if (!canRecoverBeforeText) return null;
  if (classification.isPayloadOrContextSizeErr) {
    return new GatewayError(finalErr.message, 400, "invalid_request_error");
  }
  if (!canFailoverStochasticFilter && classification.isClientOrFilterErr && finalErr.status >= 500) {
    const isFilterMsg = FILTER_MESSAGE_RE.test(finalErr.message || "");
    return new GatewayError(finalErr.message, 400, isFilterMsg ? "content_filter" : "invalid_request_error");
  }
  return null;
}

export type SlotPenaltyAction =
  | "none"
  | "quota"
  | "conn_limit"
  | "rate_limit"
  | "transient"
  | "empty_response"
  | "auth";

export interface PostAttemptFailoverDecision {
  willRetrySingleSlotTransient: boolean;
  slotPenalty: SlotPenaltyAction;
  evictAffinityOnTransient: boolean;
  computeCanFailover: (trippedConsecutiveEmpty: boolean) => {
    canFailover: boolean;
    canFailoverEmptyResponse: boolean;
  };
}

/**
 * Evaluates slot health penalty, single-account transient self-healing, and cross-slot failover
 * eligibility in one unified policy function.
 */
export function evaluatePostAttemptFailoverPolicy(params: {
  finalErr: GatewayError;
  classification: UpstreamErrorClassification;
  canRecoverBeforeText: boolean;
  aborted: boolean;
  attempt: number;
  maxAttempts: number;
  retriedTransientSameSlot: boolean;
  slotReplacedMidAttempt: boolean;
  canFailoverStochasticFilter: boolean;
  emptyResponseFailoverCount: number;
}): PostAttemptFailoverDecision {
  const {
    finalErr,
    classification,
    canRecoverBeforeText,
    aborted,
    attempt,
    maxAttempts,
    retriedTransientSameSlot,
    slotReplacedMidAttempt,
    canFailoverStochasticFilter,
    emptyResponseFailoverCount,
  } = params;

  const willRetrySingleSlotTransient =
    maxAttempts === 1 &&
    !retriedTransientSameSlot &&
    canRecoverBeforeText &&
    !aborted &&
    finalErr.status !== 504 &&
    (classification.isProxyOrConnErr || classification.isSessionLifecycleErr);

  const isEmptyResponseErr = finalErr.code === "empty_response";
  let slotPenalty: SlotPenaltyAction = "none";
  if (!classification.isClientOrFilterErr && !slotReplacedMidAttempt) {
    if (classification.isQuotaErr) slotPenalty = "quota";
    else if (classification.isConnLimitErr) slotPenalty = "conn_limit";
    else if (classification.isRateLimitErr) slotPenalty = "rate_limit";
    else if (classification.isProxyOrConnErr) slotPenalty = "transient";
    else if (isEmptyResponseErr) slotPenalty = "empty_response";
    else if (classification.isAuthErr) slotPenalty = "auth";
  }

  const isModelNotAvailable = finalErr.code === "model_not_available";
  const computeCanFailover = (trippedConsecutiveEmpty: boolean) => {
    const canFailoverEmptyResponse =
      isEmptyResponseErr &&
      !classification.isClientOrFilterErr &&
      (trippedConsecutiveEmpty || emptyResponseFailoverCount < 1);
    const canFailover =
      canRecoverBeforeText &&
      !aborted &&
      finalErr.status !== 504 &&
      ((!classification.isClientOrFilterErr &&
        (classification.isQuotaErr ||
          classification.isConnLimitErr ||
          classification.isRateLimitErr ||
          classification.isAuthErr ||
          classification.isProxyOrConnErr ||
          classification.isSessionLifecycleErr ||
          canFailoverEmptyResponse)) ||
        isModelNotAvailable ||
        canFailoverStochasticFilter) &&
      attempt + 1 < maxAttempts;
    return { canFailover, canFailoverEmptyResponse };
  };

  return {
    willRetrySingleSlotTransient,
    slotPenalty,
    evictAffinityOnTransient: slotPenalty === "transient",
    computeCanFailover,
  };
}
