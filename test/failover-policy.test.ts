import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  evaluatePostAttemptFailoverPolicy,
  evaluateStickyEscapePolicy,
  isStochasticContentFilterError,
  maybeNormalizeDeterministicClientError,
  shouldRunStage5WarmToColdFallback,
  type UpstreamErrorClassification,
} from "../src/core/engine/failover-policy.js";
import {
  extractConnectedUserIdentity,
  isToolLifecycleEventType,
} from "../src/core/stream/turn-frame-dispatcher.js";
import { GatewayError } from "../src/core/types.js";
import { renderDashboardHtml } from "../src/web/dashboard-ui.js";

function makeClassification(
  overrides: Partial<UpstreamErrorClassification> = {},
): UpstreamErrorClassification {
  return {
    isQuotaErr: false,
    isConnLimitErr: false,
    isRateLimitErr: false,
    isAuthErr: false,
    isProxyOrConnErr: false,
    isSessionLifecycleErr: false,
    isPayloadOrContextSizeErr: false,
    isClientOrFilterErr: false,
    ...overrides,
  };
}

describe("failover-policy pure table-driven suite", () => {
  it("evaluateStickyEscapePolicy covers immediate, repeated, and non-tracking errors", () => {
    const cases: Array<{
      name: string;
      err: GatewayError;
      expected: { shouldTrack: boolean; threshold: number };
    }> = [
      {
        name: "403 cloud_tool_blocked evicts immediately (threshold 1)",
        err: new GatewayError("blocked", 403, "cloud_tool_blocked"),
        expected: { shouldTrack: true, threshold: 1 },
      },
      {
        name: "HTTP 500 upstream_error evicts immediately (threshold 1)",
        err: new GatewayError("internal error", 500, "upstream_error"),
        expected: { shouldTrack: true, threshold: 1 },
      },
      {
        name: "HTTP 400 invalid_request_error tracks with threshold 2",
        err: new GatewayError("bad request", 400, "invalid_request_error"),
        expected: { shouldTrack: true, threshold: 2 },
      },
      {
        name: "HTTP 400 content_filter tracks with threshold 2",
        err: new GatewayError("filtered", 400, "content_filter"),
        expected: { shouldTrack: true, threshold: 2 },
      },
      {
        name: "HTTP 502 empty_response tracks with threshold 2",
        err: new GatewayError("empty", 502, "empty_response"),
        expected: { shouldTrack: true, threshold: 2 },
      },
      {
        name: "HTTP 502 content_filtered tracks with threshold 2",
        err: new GatewayError("filtered", 502, "content_filtered"),
        expected: { shouldTrack: true, threshold: 2 },
      },
      {
        name: "HTTP 429 rate_limit_error does not track sticky escape",
        err: new GatewayError("rate limited", 429, "rate_limit_error"),
        expected: { shouldTrack: false, threshold: 0 },
      },
      {
        name: "HTTP 504 timeout_error does not track sticky escape",
        err: new GatewayError("timeout", 504, "timeout_error"),
        expected: { shouldTrack: false, threshold: 0 },
      },
      {
        name: "HTTP 401 auth_error does not track sticky escape",
        err: new GatewayError("unauthorized", 401, "auth_error"),
        expected: { shouldTrack: false, threshold: 0 },
      },
      {
        name: "HTTP 403 model_disabled does not track sticky escape",
        err: new GatewayError("disabled", 403, "model_disabled"),
        expected: { shouldTrack: false, threshold: 0 },
      },
    ];

    for (const tc of cases) {
      assert.deepEqual(evaluateStickyEscapePolicy(tc.err), tc.expected, tc.name);
    }
  });

  it("shouldRunStage5WarmToColdFallback covers warm, deleted-anchor, proxy multi-slot, and exclusions", () => {
    const cases: Array<{
      name: string;
      input: Parameters<typeof shouldRunStage5WarmToColdFallback>[0];
      expected: boolean;
    }> = [
      {
        name: "warm_incremental generic 502 allows same-slot cold fallback",
        input: {
          gwErr: new GatewayError("ws dropped", 502, "upstream_error"),
          preClass: makeClassification(),
          lastExecMode: "warm_incremental",
          canRetryWithoutClientText: true,
          aborted: false,
          maxAttempts: 3,
        },
        expected: true,
      },
      {
        name: "cold mode normal 502 does not run Stage 5",
        input: {
          gwErr: new GatewayError("ws dropped", 502, "upstream_error"),
          preClass: makeClassification(),
          lastExecMode: "fresh",
          canRetryWithoutClientText: true,
          aborted: false,
          maxAttempts: 3,
        },
        expected: false,
      },
      {
        name: "cold mode deleted task anchor ('no longer exists') runs Stage 5 even with client/filter flag",
        input: {
          gwErr: new GatewayError("Thread abc no longer exists on upstream", 400, "invalid_request_error"),
          preClass: makeClassification({ isClientOrFilterErr: true }),
          lastExecMode: "fresh",
          canRetryWithoutClientText: true,
          aborted: false,
          maxAttempts: 3,
        },
        expected: true,
      },
      {
        name: "cannot retry once client text already emitted",
        input: {
          gwErr: new GatewayError("ws dropped", 502, "upstream_error"),
          preClass: makeClassification(),
          lastExecMode: "warm_incremental",
          canRetryWithoutClientText: false,
          aborted: false,
          maxAttempts: 3,
        },
        expected: false,
      },
      {
        name: "aborted request never runs Stage 5",
        input: {
          gwErr: new GatewayError("ws dropped", 502, "upstream_error"),
          preClass: makeClassification(),
          lastExecMode: "warm_incremental",
          canRetryWithoutClientText: true,
          aborted: true,
          maxAttempts: 3,
        },
        expected: false,
      },
      {
        name: "504 timeout never runs Stage 5",
        input: {
          gwErr: new GatewayError("idle timeout", 504, "timeout_error"),
          preClass: makeClassification(),
          lastExecMode: "warm_incremental",
          canRetryWithoutClientText: true,
          aborted: false,
          maxAttempts: 3,
        },
        expected: false,
      },
      ...[
        "content_filter",
        "content_filtered",
        "cloud_tool_hijack",
        "cloud_tool_blocked",
        "soft_refusal_retry",
        "empty_response",
      ].map((code) => ({
        name: `excluded code '${code}' skips Stage 5`,
        input: {
          gwErr: new GatewayError(`err ${code}`, 502, code),
          preClass: makeClassification(),
          lastExecMode: "warm_incremental" as const,
          canRetryWithoutClientText: true,
          aborted: false,
          maxAttempts: 3,
        },
        expected: false,
      })),
      {
        name: "quota error skips Stage 5 so account failover runs immediately",
        input: {
          gwErr: new GatewayError("quota exhausted", 429, "quota_exhausted"),
          preClass: makeClassification({ isQuotaErr: true }),
          lastExecMode: "warm_incremental",
          canRetryWithoutClientText: true,
          aborted: false,
          maxAttempts: 3,
        },
        expected: false,
      },
      {
        name: "proxy/conn error on multi-account pool skips doomed cold replay on dead slot",
        input: {
          gwErr: new GatewayError("ECONNRESET", 502, "upstream_error"),
          preClass: makeClassification({ isProxyOrConnErr: true }),
          lastExecMode: "warm_incremental",
          canRetryWithoutClientText: true,
          aborted: false,
          maxAttempts: 2,
        },
        expected: false,
      },
      {
        name: "proxy/conn error on single-account pool (maxAttempts=1) still attempts cold fallback",
        input: {
          gwErr: new GatewayError("ECONNRESET", 502, "upstream_error"),
          preClass: makeClassification({ isProxyOrConnErr: true }),
          lastExecMode: "warm_incremental",
          canRetryWithoutClientText: true,
          aborted: false,
          maxAttempts: 1,
        },
        expected: true,
      },
      {
        name: "ordinary client/filter error without deleted-anchor skips Stage 5",
        input: {
          gwErr: new GatewayError("invalid schema", 400, "invalid_request_error"),
          preClass: makeClassification({ isClientOrFilterErr: true }),
          lastExecMode: "warm_incremental",
          canRetryWithoutClientText: true,
          aborted: false,
          maxAttempts: 3,
        },
        expected: false,
      },
    ];

    for (const tc of cases) {
      assert.equal(shouldRunStage5WarmToColdFallback(tc.input), tc.expected, tc.name);
    }
  });

  it("isStochasticContentFilterError distinguishes soft upstream filters from hard guardrails/DLP", () => {
    const hardErr = new GatewayError("filtered", 400, "content_filter");
    hardErr.isHardGuardrail = true;

    const cases: Array<{ name: string; err: GatewayError; expected: boolean }> = [
      {
        name: "soft content_filter without guardrail marker is stochastic",
        err: new GatewayError("Unable to process response", 400, "content_filter"),
        expected: true,
      },
      {
        name: "soft content_filtered without guardrail marker is stochastic",
        err: new GatewayError("Response omitted", 400, "content_filtered"),
        expected: true,
      },
      {
        name: "isHardGuardrail=true is deterministic",
        err: hardErr,
        expected: false,
      },
      {
        name: "BUILT_IN guardrail message is deterministic",
        err: new GatewayError("Blocked by BUILT_IN safety policy", 400, "content_filter"),
        expected: false,
      },
      {
        name: "guardrail keyword in message is deterministic",
        err: new GatewayError("AWS guardrail intervention", 400, "content_filter"),
        expected: false,
      },
      {
        name: "DLP policy message is deterministic",
        err: new GatewayError("Blocked due to DLP policy match", 400, "content_filter"),
        expected: false,
      },
      {
        name: "non-filter code is not stochastic filter",
        err: new GatewayError("Upstream timeout", 502, "upstream_error"),
        expected: false,
      },
    ];

    for (const tc of cases) {
      assert.equal(isStochasticContentFilterError(tc.err), tc.expected, tc.name);
    }
  });

  it("maybeNormalizeDeterministicClientError converts deterministic 5xx/oversized payloads to 400", () => {
    const cases: Array<{
      name: string;
      input: Parameters<typeof maybeNormalizeDeterministicClientError>[0];
      expected: { status: number; code: string } | null;
    }> = [
      {
        name: "returns null if client text already emitted",
        input: {
          finalErr: new GatewayError("too large", 502, "upstream_error"),
          classification: makeClassification({ isPayloadOrContextSizeErr: true }),
          canRecoverBeforeText: false,
          canFailoverStochasticFilter: false,
        },
        expected: null,
      },
      {
        name: "normalizes oversized context/payload to 400 invalid_request_error",
        input: {
          finalErr: new GatewayError("context window exceeded", 502, "upstream_error"),
          classification: makeClassification({ isPayloadOrContextSizeErr: true }),
          canRecoverBeforeText: true,
          canFailoverStochasticFilter: false,
        },
        expected: { status: 400, code: "invalid_request_error" },
      },
      {
        name: "normalizes deterministic 502 guardrail_blocked to 400 content_filter",
        input: {
          finalErr: new GatewayError("guardrail_blocked: BUILT_IN", 502, "upstream_error"),
          classification: makeClassification({ isClientOrFilterErr: true }),
          canRecoverBeforeText: true,
          canFailoverStochasticFilter: false,
        },
        expected: { status: 400, code: "content_filter" },
      },
      {
        name: "normalizes deterministic 500 validation failure to 400 invalid_request_error",
        input: {
          finalErr: new GatewayError("unsupported parameter combination", 500, "upstream_error"),
          classification: makeClassification({ isClientOrFilterErr: true }),
          canRecoverBeforeText: true,
          canFailoverStochasticFilter: false,
        },
        expected: { status: 400, code: "invalid_request_error" },
      },
      {
        name: "skips normalization when stochastic filter failover is allowed",
        input: {
          finalErr: new GatewayError("content_filtered", 502, "content_filtered"),
          classification: makeClassification({ isClientOrFilterErr: true }),
          canRecoverBeforeText: true,
          canFailoverStochasticFilter: true,
        },
        expected: null,
      },
      {
        name: "returns null when status is already 400",
        input: {
          finalErr: new GatewayError("bad input", 400, "invalid_request_error"),
          classification: makeClassification({ isClientOrFilterErr: true }),
          canRecoverBeforeText: true,
          canFailoverStochasticFilter: false,
        },
        expected: null,
      },
      {
        name: "returns null for non-client 502 transient errors",
        input: {
          finalErr: new GatewayError("socket hang up", 502, "upstream_error"),
          classification: makeClassification({ isProxyOrConnErr: true }),
          canRecoverBeforeText: true,
          canFailoverStochasticFilter: false,
        },
        expected: null,
      },
    ];

    for (const tc of cases) {
      const out = maybeNormalizeDeterministicClientError(tc.input);
      if (tc.expected === null) {
        assert.equal(out, null, tc.name);
      } else {
        assert.ok(out instanceof GatewayError, tc.name);
        assert.equal(out.status, tc.expected.status, tc.name);
        assert.equal(out.code, tc.expected.code, tc.name);
      }
    }
  });

  it("evaluatePostAttemptFailoverPolicy covers penalties, single-slot transient retry, and failover bounds", () => {
    const base = {
      canRecoverBeforeText: true,
      aborted: false,
      attempt: 0,
      maxAttempts: 3,
      retriedTransientSameSlot: false,
      slotReplacedMidAttempt: false,
      canFailoverStochasticFilter: false,
      emptyResponseFailoverCount: 0,
    };

    const cases: Array<{
      name: string;
      input: Parameters<typeof evaluatePostAttemptFailoverPolicy>[0];
      trippedEmpty?: boolean;
      expected: {
        willRetrySingleSlotTransient: boolean;
        slotPenalty: string;
        evictAffinityOnTransient: boolean;
        canFailover: boolean;
        canFailoverEmptyResponse: boolean;
      };
    }> = [
      {
        name: "single-account pool retries proxy error once on same slot",
        input: {
          ...base,
          maxAttempts: 1,
          finalErr: new GatewayError("ECONNRESET", 502, "upstream_error"),
          classification: makeClassification({ isProxyOrConnErr: true }),
        },
        expected: {
          willRetrySingleSlotTransient: true,
          slotPenalty: "transient",
          evictAffinityOnTransient: true,
          canFailover: false,
          canFailoverEmptyResponse: false,
        },
      },
      {
        name: "single-account pool does not retry twice when retriedTransientSameSlot=true",
        input: {
          ...base,
          maxAttempts: 1,
          retriedTransientSameSlot: true,
          finalErr: new GatewayError("ECONNRESET", 502, "upstream_error"),
          classification: makeClassification({ isProxyOrConnErr: true }),
        },
        expected: {
          willRetrySingleSlotTransient: false,
          slotPenalty: "transient",
          evictAffinityOnTransient: true,
          canFailover: false,
          canFailoverEmptyResponse: false,
        },
      },
      {
        name: "multi-account quota penalty takes priority over rate/transient and enables failover",
        input: {
          ...base,
          finalErr: new GatewayError("quota exhausted", 429, "quota_exhausted"),
          classification: makeClassification({ isQuotaErr: true, isRateLimitErr: true }),
        },
        expected: {
          willRetrySingleSlotTransient: false,
          slotPenalty: "quota",
          evictAffinityOnTransient: false,
          canFailover: true,
          canFailoverEmptyResponse: false,
        },
      },
      {
        name: "slotReplacedMidAttempt suppresses slot penalty while still permitting failover",
        input: {
          ...base,
          slotReplacedMidAttempt: true,
          finalErr: new GatewayError("401", 401, "auth_error"),
          classification: makeClassification({ isAuthErr: true }),
        },
        expected: {
          willRetrySingleSlotTransient: false,
          slotPenalty: "none",
          evictAffinityOnTransient: false,
          canFailover: true,
          canFailoverEmptyResponse: false,
        },
      },
      {
        name: "empty_response allows 1st immediate failover hop on multi-account pool even before 3-strike trip",
        input: {
          ...base,
          emptyResponseFailoverCount: 0,
          finalErr: new GatewayError("empty turn", 502, "empty_response"),
          classification: makeClassification(),
        },
        trippedEmpty: false,
        expected: {
          willRetrySingleSlotTransient: false,
          slotPenalty: "empty_response",
          evictAffinityOnTransient: false,
          canFailover: true,
          canFailoverEmptyResponse: true,
        },
      },
      {
        name: "empty_response stops after 1 hop if second independent account has not tripped consecutive empty",
        input: {
          ...base,
          attempt: 1,
          emptyResponseFailoverCount: 1,
          finalErr: new GatewayError("empty turn", 502, "empty_response"),
          classification: makeClassification(),
        },
        trippedEmpty: false,
        expected: {
          willRetrySingleSlotTransient: false,
          slotPenalty: "empty_response",
          evictAffinityOnTransient: false,
          canFailover: false,
          canFailoverEmptyResponse: false,
        },
      },
      {
        name: "empty_response allows additional hop when consecutive empty threshold trips on a bad slot",
        input: {
          ...base,
          attempt: 1,
          emptyResponseFailoverCount: 1,
          finalErr: new GatewayError("empty turn", 502, "empty_response"),
          classification: makeClassification(),
        },
        trippedEmpty: true,
        expected: {
          willRetrySingleSlotTransient: false,
          slotPenalty: "empty_response",
          evictAffinityOnTransient: false,
          canFailover: true,
          canFailoverEmptyResponse: true,
        },
      },
      {
        name: "model_not_available fails over even if marked client/filter without penalizing slot",
        input: {
          ...base,
          finalErr: new GatewayError("model unavailable", 404, "model_not_available"),
          classification: makeClassification({ isClientOrFilterErr: true }),
        },
        expected: {
          willRetrySingleSlotTransient: false,
          slotPenalty: "none",
          evictAffinityOnTransient: false,
          canFailover: true,
          canFailoverEmptyResponse: false,
        },
      },
      {
        name: "stochastic content filter fails over cleanly without penalizing slot",
        input: {
          ...base,
          canFailoverStochasticFilter: true,
          finalErr: new GatewayError("filtered", 400, "content_filter"),
          classification: makeClassification({ isClientOrFilterErr: true }),
        },
        expected: {
          willRetrySingleSlotTransient: false,
          slotPenalty: "none",
          evictAffinityOnTransient: false,
          canFailover: true,
          canFailoverEmptyResponse: false,
        },
      },
      {
        name: "504 timeout blocks both single-slot retry and cross-slot failover",
        input: {
          ...base,
          finalErr: new GatewayError("timed out", 504, "timeout_error"),
          classification: makeClassification({ isProxyOrConnErr: true }),
        },
        expected: {
          willRetrySingleSlotTransient: false,
          slotPenalty: "transient",
          evictAffinityOnTransient: true,
          canFailover: false,
          canFailoverEmptyResponse: false,
        },
      },
      {
        name: "attempt at maxAttempts - 1 disables failover",
        input: {
          ...base,
          attempt: 2,
          maxAttempts: 3,
          finalErr: new GatewayError("429", 429, "rate_limit_error"),
          classification: makeClassification({ isRateLimitErr: true }),
        },
        expected: {
          willRetrySingleSlotTransient: false,
          slotPenalty: "rate_limit",
          evictAffinityOnTransient: false,
          canFailover: false,
          canFailoverEmptyResponse: false,
        },
      },
    ];

    for (const tc of cases) {
      const dec = evaluatePostAttemptFailoverPolicy(tc.input);
      const fo = dec.computeCanFailover(Boolean(tc.trippedEmpty));
      assert.deepEqual(
        {
          willRetrySingleSlotTransient: dec.willRetrySingleSlotTransient,
          slotPenalty: dec.slotPenalty,
          evictAffinityOnTransient: dec.evictAffinityOnTransient,
          canFailover: fo.canFailover,
          canFailoverEmptyResponse: fo.canFailoverEmptyResponse,
        },
        tc.expected,
        tc.name,
      );
    }
  });

  it("turn-frame-dispatcher pure helpers & dashboard upstreamAnomalies card markup stay consistent", () => {
    assert.deepEqual(
      extractConnectedUserIdentity({
        user: { email: " dev@example.com ", name: " Dev ", aws_account_id: " 123456789012 " },
      }),
      { email: "dev@example.com", name: "Dev", accountId: "123456789012" },
    );
    assert.equal(extractConnectedUserIdentity({ user: { email: "   " } }), null);
    assert.equal(extractConnectedUserIdentity({}), null);

    assert.equal(isToolLifecycleEventType("tool_start"), true);
    assert.equal(isToolLifecycleEventType("tool_arguments"), true);
    assert.equal(isToolLifecycleEventType("tool_result"), true);
    assert.equal(isToolLifecycleEventType("text_delta"), false);

    const html = renderDashboardHtml();
    assert.ok(html.includes('id="ovAnomaliesPanel"'), "overview markup must render upstream anomalies panel");
    assert.ok(html.includes('id="ovAnomaliesGrid"'), "overview markup must render upstream anomalies grid");
    assert.ok(html.includes("function renderUpstreamAnomalies("), "dashboard script must define renderUpstreamAnomalies");
    assert.ok(
      html.includes("Date.parse(det.lastAt)"),
      "overview anomaly renderer must parse ISO lastAt strings to epoch ms before calling fmtRelTime",
    );
    assert.ok(
      html.includes('data-click="jumpToAnomalyLogs"') && html.includes("window.jumpToAnomalyLogs"),
      "overview anomaly cards must wire CSP-safe click jump to logs filter",
    );
    assert.ok(
      html.includes('<option value="recovered">') && html.includes('<option value="blocked">'),
      "logs filter dropdown must include recovered and blocked anomaly filters",
    );
  });
});
