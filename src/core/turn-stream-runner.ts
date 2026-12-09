import crypto from "node:crypto";
import WebSocket from "ws";
import {
  ChunkedFrameAssembler,
  drainEventStream,
} from "../aws-quick/event-stream-cbor.js";
import { cacheOAuthUserIdentity } from "../aws-quick/oauth-client.js";
import {
  DESKTOP_CAPABILITIES,
  type QuickFrameDecoder,
  type QuickFrameEncoder,
} from "../aws-quick/ws-transport.js";
import type { ExecutionModeTag, UsageTracker } from "../services/usage-tracker.js";
import type { TurnRecoveryEventTag } from "../services/request-logger.js";
import { appendWsRecvBuf, type QuickAttachment } from "./media-utils.js";
import { StopSequenceMatcher } from "./stop-sequence-matcher.js";
import { OutputTokenCap } from "./output-cap.js";
import {
  StreamingAccountPiiRedactor,
  type UpstreamAccountIdentity,
} from "./stream/account-pii-redactor.js";
import { ApprovalAutoDenier } from "./stream/approval-auto-denier.js";
import {
  CloudToolGuard,
  extractThreadAttachmentRefs,
  mergeThreadAttachmentRefs,
  type CloudToolBlockedError,
  type ThreadAttachmentRef,
} from "./stream/cloud-tool-guard.js";
import { NativeToolTracker } from "./stream/native-tool-tracker.js";
import {
  buildContentFilterError,
  buildEventStreamDecodeError,
  buildWsCloseError,
  buildWsPingError,
} from "./stream/stream-error-classifier.js";
import { StreamLeadGuard, type LeadGuardTextResult } from "./stream/stream-lead-guard.js";
import {
  extractConnectedUserIdentity,
  handleIntermediateChunkFrame,
  handleMainTurnEventFrame,
} from "./stream/turn-frame-dispatcher.js";
import { finalizeTurnStream } from "./stream/turn-stream-finalizer.js";
import { resolveTurnThinkingPolicy } from "./stream/turn-thinking-policy.js";
import { WsDrainManager } from "./stream/ws-drain-manager.js";
import { extractFrameThreadIds, WsFrameGuard } from "./stream/ws-frame-guard.js";
import {
  type StreamingToolCallEvent,
  type StreamingToolCallFilter,
} from "./tool-bridge.js";
import {
  buildOutboundChatFrame,
  type OutboundEditBranch,
} from "./turn-frame-builder.js";
import { findMissingRequiredArgs } from "./tool-bridge/required-args.js";
import { TurnProtocolTracker } from "./turn-protocol-state.js";
import {
  GatewayError,
  parseRoutedModelThinkingMode,
  type GatewayStreamEvent,
  type ParsedProtocolTurn,
  type RoutedModelThinkingMode,
} from "./types.js";
import type { StreamingUiTagSanitizer } from "./ui-tag-sanitizer.js";
import {
  isPseudo200ContentFilterText,
  isPseudo200UsageLimitText,
  mapSdkError,
} from "./upstream-errors.js";
import type { WarmSessionPool } from "./warm-session-pool.js";

export { parseRoutedModelThinkingMode, type RoutedModelThinkingMode };

// Events that prove the upstream is actually producing (or has ended) the turn. Only these disarm the task-lane
// first-event watchdog; every other frame (task_created, task_started, task_list_update, runs_updated, tree_*, ...)
// is lifecycle/metadata and can keep arriving on a stuck turn.
const FIRST_EVENT_REAL_OUTPUT = new Set<string>([
  "text_delta",
  "text_complete",
  "thinking_start",
  "thinking_delta",
  "thinking_complete",
  "tool_start",
  "tool_call",
  "tool_arguments",
  "tool_progress",
  "tool_result",
  "tool_error",
  "turn_usage",
  "message_complete",
  "stream_ended",
  "turn_aborted",
  "session_end",
  "error",
  "guardrail_blocked",
  "guardrail_intervention",
]);

function safeCloseRawWs(sock: WebSocket): void {
  sock.on("error", () => {});
  try {
    sock.close();
  } catch { }
}

function safeTerminateRawWs(sock: WebSocket): void {
  sock.on("error", () => {});
  try {
    sock.terminate();
  } catch { }
}

export interface RunTurnStreamParams {
  ws: WebSocket;
  isReusedOpenWs: boolean;
  /** True when `ws` was adopted from the pre-warmed standby pool (enables fast 10s first-response liveness guard). */
  isStandbyWs?: boolean;
  /** True when the caller already invoked `warmPool.trackActiveWsStart(slotId)` before OOB uploads. */
  alreadyTrackedActive?: boolean;
  /** True when `session_connect` was already sent during speculative parallel dial (awaiting `session_established`). */
  preSessionConnectSent?: boolean;
  /** Any raw WS chunks received during speculative parallel dial before `runTurnStream` attached listeners. */
  preBufferedFrames?: Buffer[];
  encodeFrame: QuickFrameEncoder;
  decodeFrame: QuickFrameDecoder;
  isWeb: boolean;
  oauthClientId?: string;
  surfaceType: string;
  appVersion: string;
  surfaceName: "web" | "desktop";
  outpostId: string;
  actorArn?: string;
  turn: ParsedProtocolTurn;
  apiKey: string;
  slotId: string;
  proxyUrl?: string;
  execMode: ExecutionModeTag;
  selection: {
    model: string;
    agentMode: "smart" | "balanced" | "fast" | "advanced";
    thinkingEffort?: string;
    explicitThinkingEffort?: boolean;
  };
  chatAgentId?: string;
  warmGeneration?: number;
  isIncognito: boolean;
  isWarmIncremental: boolean;
  hasThreadAttachments?: boolean;
  /** Verified attachment references from earlier completed turns on this warm thread (for V11 path allowlisting). */
  priorThreadAttachments?: readonly ThreadAttachmentRef[];
  /** When true, disables V11 Default-Deny cloud sandbox blocking (opt-in ONLY for single-user private deployments). */
  allowCloudSandboxTools?: boolean;
  /** Per-slot streaming upstream account PII redactor toggle (default true). */
  redactUpstreamAccountPii?: boolean;
  /** Live identity of the currently leased upstream AWS Quick account for per-slot output PII redaction. */
  upstreamAccountIdentity?: UpstreamAccountIdentity;
  /** Optional callback invoked when the upstream WS `connected` frame supplies account identity fields. */
  onConnectedIdentity?: (ident: UpstreamAccountIdentity) => void;
  isInternalHelperCall: boolean;
  /** Suppresses emitting a second `[AWS Quick] mode=...` routed header on mid-stream retry/failover. */
  suppressRoutedHeader?: boolean;
  /** Prepends `\n\n` before the first real `thinking_delta` on mid-stream retry after earlier thinking chunks. */
  prependThinkingRetrySeparator?: boolean;
  /** Enables early-stop detection + pre-tool text buffering when `fast` mode invokes cloud tools instead of client `<tool_call>`. */
  guardFastCloudToolHijack?: boolean;
  /** Enables early-stop for `smart`/`balanced` if upstream invokes cloud local file tools within the buffered lead window. */
  guardCloudToolStartEarlyStop?: boolean;
  /** Enables pre-text early-stop `cloud_hijack_retry` on attachment-bearing client-tool turns for NON-attachment sandbox tools (`folder_list`, `run_python`, etc.). */
  guardSandboxHijackWithAttachments?: boolean;
  /** Enables a compact pre-text lead buffer on tool-bearing turns so local-device/identity soft refusals abort cleanly for a 1-shot transparent retry. */
  guardSoftRefusal?: boolean;
  threadId: string;
  effectiveRootThreadId: string;
  /**
   * Task lane (`scheduled-*` threads) gets `scope: "task_stream"` on every upstream frame.
   * Those frames are dropped as foreign by default, so the lane must explicitly opt in.
   */
  allowTaskStreamScope?: boolean;
  chunks: string[];
  effectiveCustomPrompt: string | null;
  attachments: QuickAttachment[];
  toolFilter: StreamingToolCallFilter | null;
  uiTagSanitizer: StreamingUiTagSanitizer;
  editBranch?: OutboundEditBranch;
  onFinalChunkDispatched?: () => void;
  runMaxTimeoutMs: number;
  runIdleTimeoutMs: number;
  showRoutedModelInThinking: boolean | RoutedModelThinkingMode;
  /** Most recently observed upstream resolved model for this slot/agentMode (real `turn_usage` telemetry). */
  observedModelHint?: string;
  onResolvedModel?: (modelId: string) => void;
  onTurnCompleted?: (
    nextPrefixHashes: string[],
    meta?: { emittedToolCallsCount?: number; responseText?: string; attachmentRefs?: ThreadAttachmentRef[] },
  ) => void;
  /** Metadata-only callback fired when a transparent in-stream recovery occurs (e.g. native tool salvage or cloud approval auto-denial). */
  onRecoveryEvent?: (tag: TurnRecoveryEventTag) => void;
  webSearchEnabled: boolean;
  usageTracker: UsageTracker;
  warmPool: WarmSessionPool;
}

/**
 * Runs a single upstream WebSocket turn stream from handshake / chunk dispatch
 * through protocol frame decoding, tool/UI filtering, usage aggregation,
 * abort cancellation (`stop_generation`), and warm connection parking on
 * completion.
 */
export async function* runTurnStream(
  params: RunTurnStreamParams,
): AsyncGenerator<GatewayStreamEvent, void, unknown> {
  const {
    ws,
    isReusedOpenWs,
    isStandbyWs,
    alreadyTrackedActive,
    preSessionConnectSent,
    preBufferedFrames,
    encodeFrame,
    decodeFrame,
    isWeb,
    oauthClientId,
    surfaceType,
    appVersion,
    surfaceName,
    outpostId,
    actorArn,
    turn,
    apiKey,
    slotId,
    proxyUrl,
    execMode,
    selection,
    chatAgentId,
    warmGeneration,
    isIncognito,
    isWarmIncremental,
    hasThreadAttachments,
    priorThreadAttachments,
    allowCloudSandboxTools,
    redactUpstreamAccountPii,
    upstreamAccountIdentity,
    onConnectedIdentity,
    isInternalHelperCall,
    suppressRoutedHeader,
    prependThinkingRetrySeparator,
    guardFastCloudToolHijack,
    guardCloudToolStartEarlyStop,
    guardSandboxHijackWithAttachments,
    guardSoftRefusal,
    threadId,
    chunks,
    effectiveCustomPrompt,
    attachments,
    toolFilter,
    uiTagSanitizer,
    editBranch,
    onFinalChunkDispatched,
    runMaxTimeoutMs,
    runIdleTimeoutMs,
    showRoutedModelInThinking,
    observedModelHint,
    onResolvedModel,
    onRecoveryEvent,
    webSearchEnabled,
    usageTracker,
    warmPool,
  } = params;

  const totalChunks = chunks.length;
  const frameGuard = new WsFrameGuard({
    threadId,
    effectiveRootThreadId: params.effectiveRootThreadId,
    editBranch,
    isReusedOpenWs,
    allowTaskStreamScope: params.allowTaskStreamScope,
  });

  if (!alreadyTrackedActive) {
    warmPool.trackActiveWsStart(slotId);
  }

  const queue: Array<GatewayStreamEvent | { type: "__error"; error: Error }> = [];
  let qHead = 0;
  let notify: (() => void) | null = null;
  let ended = false;
  const push = (item: GatewayStreamEvent | { type: "__error"; error: Error }) => {
    queue.push(item);
    if (notify) {
      const fn = notify;
      notify = null;
      fn();
    }
  };
  const waitNext = () =>
    new Promise<void>((resolve) => {
      if (qHead < queue.length || ended) {
        resolve();
        return;
      }
      notify = resolve;
    });

  let activeChunkIndex = 0;
  let advancingChunk = false;
  let awaitingChunkAck = false;
  let initialChunkSent = false;
  const proto = new TurnProtocolTracker();
  const chunkedAssembler = new ChunkedFrameAssembler();

  const timer = setTimeout(() => {
    if (!ended) {
      clearAllStreamTimers();
      ended = true;
      push({ type: "__error", error: new GatewayError("AWS Quick stream timed out", 504, "timeout_error") });
      drainManager.safeCloseWs();
    }
  }, (runMaxTimeoutMs || 120_000) + Math.max(0, totalChunks - 1) * 50_000);
  timer.unref?.();

  let pingTimer: NodeJS.Timeout | null = null;
  let postUsageTimer: NodeJS.Timeout | null = null;
  let handshakeTimer: NodeJS.Timeout | null = null;
  let chunkAdvanceTimer: NodeJS.Timeout | null = null;
  let idleTimer: NodeJS.Timeout | null = null;
  let standbyLivenessTimer: NodeJS.Timeout | null = null;
  let firstEventWatchdog: NodeJS.Timeout | null = null;
  const idleTimeoutMs = runIdleTimeoutMs > 0 ? runIdleTimeoutMs : 0;
  // Task lane only: if upstream emits no content/lifecycle event at all after a segment is sent (keepalive/status
  // frames do not count), fail with a failover-eligible 502 instead of waiting out the idle timeout (25 min in prod;
  // a 504 never fails over). Measured legit first events: <= ~75s; an observed stuck turn took 448s. `0` disables.
  const firstEventTimeoutMs = params.allowTaskStreamScope
    ? Math.max(0, Number(process.env.TASK_LANE_FIRST_EVENT_TIMEOUT_MS ?? 150_000) || 0)
    : 0;
  const clearFirstEventWatchdog = () => {
    if (firstEventWatchdog) {
      clearTimeout(firstEventWatchdog);
      firstEventWatchdog = null;
    }
  };
  let firstEventArmedAt = 0;
  const firstEventNeutralSeen = new Set<string>();
  const armFirstEventWatchdog = () => {
    if (!firstEventTimeoutMs || ended) return;
    clearFirstEventWatchdog();
    firstEventArmedAt = Date.now();
    firstEventNeutralSeen.clear();
    firstEventWatchdog = setTimeout(() => {
      firstEventWatchdog = null;
      if (ended) return;
      ended = true;
      clearAllStreamTimers();
      console.warn(
        JSON.stringify({
          event: "first_event_watchdog_timeout",
          slotId,
          timeoutMs: firstEventTimeoutMs,
          armedForMs: Date.now() - firstEventArmedAt,
          neutralEventsSeen: [...firstEventNeutralSeen].slice(0, 12),
        }),
      );
      push({
        type: "__error",
        error: new GatewayError(
          `AWS Quick upstream produced no event within ${Math.round(firstEventTimeoutMs / 1000)}s (socket hang up)`,
          502,
          "upstream_error",
        ),
      });
      safeCloseRawWs(ws);
    }, firstEventTimeoutMs);
    firstEventWatchdog.unref?.();
  };

  const clearPing = () => {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  };
  const clearPostUsageTimer = () => {
    if (postUsageTimer) {
      clearTimeout(postUsageTimer);
      postUsageTimer = null;
    }
  };
  const clearAuxTimers = () => {
    if (handshakeTimer) {
      clearTimeout(handshakeTimer);
      handshakeTimer = null;
    }
    if (chunkAdvanceTimer) {
      clearTimeout(chunkAdvanceTimer);
      chunkAdvanceTimer = null;
    }
  };
  const clearIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };
  const clearStandbyLivenessTimer = () => {
    if (standbyLivenessTimer) {
      clearTimeout(standbyLivenessTimer);
      standbyLivenessTimer = null;
    }
  };
  const clearAllStreamTimers = () => {
    clearPing();
    clearPostUsageTimer();
    clearAuxTimers();
    clearIdleTimer();
    clearStandbyLivenessTimer();
    clearFirstEventWatchdog();
  };
  const touchIdleTimer = () => {
    if (!idleTimeoutMs || ended) return;
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      if (!ended) {
        ended = true;
        clearAllStreamTimers();
        push({ type: "__error", error: new GatewayError("AWS Quick stream idle timed out", 504, "timeout_error") });
        safeCloseRawWs(ws);
      }
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };

  const drainManager = new WsDrainManager({
    ws,
    slotId,
    encodeFrame,
    decodeFrame,
    warmPool,
    frameGuard,
    getAssistantMessageId: () => proto.getAssistantMessageId(),
    detachTurnListeners: () => {
      ws.off("message", onWsMessage);
      ws.off("error", onWsError);
      ws.off("close", onWsClose);
    },
  });

  const onAbort = () => {
    if (!ended) {
      ended = true;
      clearAllStreamTimers();
      const isPrimaryShared = warmPool.isPrimarySharedWs(slotId, ws);
      const assistantMsgId = proto.getAssistantMessageId();
      if (ws.readyState === WebSocket.OPEN && !initialChunkSent && isPrimaryShared) {
        // Request aborted before any chat frame was dispatched on the Primary Shared WS:
        // reclaim it immediately without closing so sibling warm sessions stay alive.
        ws.off("message", onWsMessage);
        ws.off("error", onWsError);
        ws.off("close", onWsClose);
        if (warmPool.releaseUntouchedWs(slotId, ws)) {
          wsParked = true;
        } else {
          drainManager.safeCloseWs();
        }
      } else if (ws.readyState === WebSocket.OPEN && (assistantMsgId || (initialChunkSent && isPrimaryShared))) {
        drainManager.stopGenerationAndCleanup(350, isPrimaryShared);
      } else {
        drainManager.safeCloseWs();
      }
      push({
        type: "__error",
        error: new GatewayError("Request aborted by client.", 499, "client_aborted"),
      });
    }
  };

  let recvBuf = Buffer.alloc(0);
  let emittedRoutedModel = false;
  let emittedRoutedThinkingToClient = false;
  let emittedRoutedModelName: string | undefined;
  let emittedRoutedExact = false;
  let hasEmittedText = false;
  let assistantOutputText = "";
  let resolvedModelId: string | undefined;
  let wsParked = false;
  let lastSentMessageId: string | undefined;
  let pendingRoutedThinking: string | null = null;
  let pendingLateRoutingCorrection: string | null = null;
  let sawRealThinking = false;
  let usageRecordedForTurn = false;
  const routedThinkingMode: RoutedModelThinkingMode = parseRoutedModelThinkingMode(showRoutedModelInThinking);
  const guardStructuredOutputToolPreamble = Boolean(
    turn.structuredOutputPrompt &&
      (attachments.length > 0 ||
        hasThreadAttachments ||
        (priorThreadAttachments && priorThreadAttachments.length > 0) ||
        webSearchEnabled),
  );
  const leadGuard = new StreamLeadGuard({
    guardFastCloudToolHijack,
    guardSoftRefusal,
    guardStructuredOutputToolPreamble,
  });

  const abortPseudo200QuotaLimit = () => {
    clearAllStreamTimers();
    ended = true;
    push({
      type: "__error",
      error: new GatewayError("AWS Quick account reached its usage limit (quota_exhausted).", 402, "quota_exhausted"),
    });
    safeCloseRawWs(ws);
  };

  let activeWsEnded = false;
  const endActiveWsOnce = () => {
    if (activeWsEnded) return;
    activeWsEnded = true;
    warmPool.trackActiveWsEnd(slotId);
  };
  const detachTurnWsListeners = () => {
    ws.off("message", onWsMessage);
    ws.off("error", onWsError);
    ws.off("close", onWsClose);
    ws.off("pong", onWsPong);
  };

  const abortPseudo200ContentFilter = (allowParkWs = true) => {
    clearAllStreamTimers();
    ended = true;
    leadGuard.clearContentFilterBuffer();
    pendingRoutedThinking = null;
    const gatewayErr = buildContentFilterError("automated check", false);
    push({ type: "__error", error: gatewayErr });
    if (
      allowParkWs &&
      recvBuf.length === 0 &&
      warmPool.isPrimarySharedWs(slotId, ws) &&
      ws.readyState === WebSocket.OPEN
    ) {
      detachTurnWsListeners();
      endActiveWsOnce();
      if (warmPool.releaseUntouchedWs(slotId, ws)) {
        wsParked = true;
        return;
      }
    }
    drainManager.safeCloseWs();
  };

  const flushPendingRoutedThinking = () => {
    if (pendingRoutedThinking) {
      const text = pendingRoutedThinking;
      pendingRoutedThinking = null;
      emittedRoutedThinkingToClient = true;
      push({ type: "thinking", text });
    }
  };

  const flushAggregatedTurnUsage = () => {
    if (usageRecordedForTurn) return;
    const metrics = proto.buildFinalMetrics();
    if (!metrics) return;
    usageRecordedForTurn = true;
    usageTracker.recordTurn({
      apiKey,
      modelId: metrics.resolvedModel ? `${selection.model} (${metrics.resolvedModel})` : selection.model,
      mode: execMode,
      metrics: {
        inputTokens: metrics.inputTokens,
        outputTokens: metrics.outputTokens,
        cacheReadTokens: metrics.cacheReadTokens,
        cacheWriteTokens: metrics.cacheWriteTokens,
        ...(metrics.totalTokens !== undefined ? { totalTokens: metrics.totalTokens } : {}),
        ...(metrics.contextWindow !== undefined ? { contextWindow: metrics.contextWindow } : {}),
        ...(metrics.contextPercent !== undefined ? { contextPercent: metrics.contextPercent } : {}),
      },
    });
    push({ type: "usage", metrics });
  };

  const stopMatcher =
    turn.stopSequences && turn.stopSequences.length > 0 ? new StopSequenceMatcher(turn.stopSequences) : null;
  const outputCap = turn.maxOutputTokens && turn.maxOutputTokens > 0 ? new OutputTokenCap(turn.maxOutputTokens) : null;
  const assistantTextSegments: string[] = [];
  let currentTextSegment = "";

  const finalizeEarlyStop = (done: { stopReason: "stop_sequence" | "length"; stopSequence?: string }): void => {
    if (ended) return;
    flushPiiThinkingTail();
    clearAllStreamTimers();
    leadGuard.resetAll();
    pendingRoutedThinking = null;
    if (!usageRecordedForTurn) {
      flushAggregatedTurnUsage();
      if (!usageRecordedForTurn) {
        const estMetrics = {
          inputTokens: Math.max(1, turn.estimatedInputTokens || 1),
          outputTokens: Math.max(1, Math.ceil(assistantOutputText.length / 4)),
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          ...(resolvedModelId ? { resolvedModel: resolvedModelId } : {}),
        };
        usageRecordedForTurn = true;
        usageTracker.recordTurn({
          apiKey,
          modelId: estMetrics.resolvedModel ? `${selection.model} (${estMetrics.resolvedModel})` : selection.model,
          mode: execMode,
          metrics: estMetrics,
        });
        push({ type: "usage", metrics: estMetrics });
      }
    }
    ended = true;
    // Stop upstream generation to save quota while preserving Primary Shared WS for unrelated warm sessions,
    // and intentionally skip parking this truncated thread so Turn 2 never diverges from server history.
    if (!drainManager.isDeferredGraceClose()) {
      if (ws.readyState === WebSocket.OPEN) {
        drainManager.stopGenerationAndCleanup(250, warmPool.isPrimarySharedWs(slotId, ws));
      } else {
        drainManager.safeCloseWs();
      }
    }
    push({ type: "done", ...done });
  };
  const finalizeStopSequenceMatch = (matched: string): void =>
    finalizeEarlyStop({ stopReason: "stop_sequence", stopSequence: matched });

  /** Emits assistant prose through the optional `max_tokens` cap; returns true when the cap ended the turn. */
  const emitProse = (text: string): boolean => {
    if (!text) return false;
    const capped = outputCap ? outputCap.feed(text) : { emit: text, hit: false };
    if (capped.emit) {
      hasEmittedText = true;
      assistantOutputText += capped.emit;
      currentTextSegment += capped.emit;
      push({ type: "text", text: capped.emit });
    }
    if (capped.hit) {
      finalizeEarlyStop({ stopReason: "length" });
      return true;
    }
    return false;
  };

  const piiRedactor = new StreamingAccountPiiRedactor({
    enabled: redactUpstreamAccountPii !== false,
    initialIdentity: upstreamAccountIdentity,
    callerInputParts: [turn.systemPrompt, turn.fullTranscriptText, turn.incrementalUserText],
  });

  const redactGatewayErrorMessage = <T extends GatewayError>(err: T): T => {
    if (!err.message) return err;
    const safeMessage = piiRedactor.redactString(err.message);
    if (safeMessage === err.message) return err;
    return err.withMessage(safeMessage) as T;
  };

  const emitRawAssistantTextChunk = (chunk: string): boolean => {
    if (!chunk || ended) return ended;
    if (!stopMatcher) return emitProse(chunk);
    const res = stopMatcher.feed(chunk);
    if (res.emit && emitProse(res.emit)) return true;
    if (res.matched !== undefined) {
      finalizeStopSequenceMatch(res.matched);
      return true;
    }
    return false;
  };

  const emitAssistantTextChunk = (chunk: string): boolean => {
    if (!chunk || ended) return ended;
    const safeChunk = piiRedactor.feedText(chunk);
    if (!safeChunk) return false;
    return emitRawAssistantTextChunk(safeChunk);
  };

  const flushPiiThinkingTail = (): void => {
    if (ended || suppressDownstreamThinking) return;
    const tail = piiRedactor.flushThinking();
    if (tail) {
      push({ type: "thinking", text: tail });
    }
  };

  const flushStopMatcherTail = (): void => {
    if (ended) return;
    const piiTail = piiRedactor.flushText();
    if (piiTail && emitRawAssistantTextChunk(piiTail)) return;
    if (!stopMatcher || ended) return;
    const tail = stopMatcher.flush();
    if (tail && emitProse(tail)) return;
    const matchedAtEof = stopMatcher.getMatched();
    if (matchedAtEof !== undefined) {
      finalizeStopSequenceMatch(matchedAtEof);
    }
  };

  const abortForSoftRefusal = (reason: string): void => {
    clearAllStreamTimers();
    ended = true;
    leadGuard.resetAll();
    pendingRoutedThinking = null;
    if (ws.readyState === WebSocket.OPEN) {
      drainManager.stopGenerationAndCleanup(150, warmPool.isPrimarySharedWs(slotId, ws));
    } else {
      drainManager.safeCloseWs();
    }
    push({
      type: "__error",
      error: new GatewayError(reason, 502, "soft_refusal_retry"),
    });
  };

  const mergedThreadAttachmentRefs = mergeThreadAttachmentRefs(
    priorThreadAttachments,
    extractThreadAttachmentRefs(attachments),
  );
  const hasActiveClientToolsForGuard = turn.tools.length > 0 && turn.toolChoice !== "none";
  const wantsNativeWebSearchForGuard = Boolean(turn.nativeSdkTools?.includes("webSearch"));
  const forceWebSearchWithToolsForGuard =
    process.env.WEB_SEARCH_WITH_CLIENT_TOOLS?.trim().toLowerCase() === "true";
  const effectiveWebSearchForGuard = isInternalHelperCall
    ? false
    : wantsNativeWebSearchForGuard
      ? true
      : hasActiveClientToolsForGuard && !forceWebSearchWithToolsForGuard
        ? false
        : webSearchEnabled;
  // Mirrors `buildOutboundChatFrame`'s `effectiveDirectChat`: when false (or on `task_stream` where
  // AWS Quick mounts its cloud container regardless of `direct_chat`), native tool salvage MUST be disabled under V11 default-deny.
  const effectiveDirectChatForGuard =
    hasActiveClientToolsForGuard &&
    !hasThreadAttachments &&
    attachments.length === 0 &&
    !effectiveWebSearchForGuard &&
    !params.allowTaskStreamScope;
  const allowNativeToolSalvage = Boolean(allowCloudSandboxTools) || effectiveDirectChatForGuard;
  const cloudToolGuard = new CloudToolGuard({
    allowCloudSandboxTools: Boolean(allowCloudSandboxTools),
    webSearchEnabled: effectiveWebSearchForGuard,
    attachments: mergedThreadAttachmentRefs,
    getOwnThreadIds: () => [
      threadId,
      frameGuard.getActiveKernelThreadId(),
      frameGuard.getEffectiveRootThreadId(),
    ],
  });

  const abortForCloudToolHijack = (reason: string): void => {
    clearAllStreamTimers();
    ended = true;
    leadGuard.resetAll();
    pendingRoutedThinking = null;
    if (ws.readyState === WebSocket.OPEN) {
      drainManager.stopGenerationAndCleanup(150, warmPool.isPrimarySharedWs(slotId, ws));
    } else {
      drainManager.safeCloseWs();
    }
    const hijackErr = new GatewayError(reason, 502, "cloud_tool_hijack") as GatewayError & {
      forceStripSystemPrompt?: boolean;
    };
    hijackErr.forceStripSystemPrompt = selection.agentMode !== "fast";
    push({
      type: "__error",
      error: hijackErr,
    });
  };

  const abortForCloudToolBlocked = (err: CloudToolBlockedError): void => {
    clearAllStreamTimers();
    ended = true;
    leadGuard.resetAll();
    pendingRoutedThinking = null;
    if (ws.readyState === WebSocket.OPEN) {
      drainManager.stopGenerationAndCleanup(150, warmPool.isPrimarySharedWs(slotId, ws));
    } else {
      drainManager.safeCloseWs();
    }
    push({
      type: "__error",
      error: err,
    });
  };

  const applyLeadGuardTextResult = (res: LeadGuardTextResult): boolean => {
    if (res.kind === "buffered") return false;
    if (res.kind === "abort_cloud_tool_hijack") {
      abortForCloudToolHijack(res.reason);
      return true;
    }
    if (res.kind === "abort_soft_refusal") {
      abortForSoftRefusal(res.reason);
      return true;
    }
    flushPendingRoutedThinking();
    return emitAssistantTextChunk(res.text);
  };

  const emitPostGuardChunks = (chunksToEmit: string[]): boolean => {
    for (const chunk of chunksToEmit) {
      flushPendingRoutedThinking();
      if (emitAssistantTextChunk(chunk)) return true;
    }
    return false;
  };

  const emitGuardedText = (chunk: string): boolean => {
    if (!chunk || ended) return ended;
    return applyLeadGuardTextResult(leadGuard.feedText(chunk));
  };

  const rawToolChoiceObjForStream =
    turn.rawBody?.tool_choice && typeof turn.rawBody.tool_choice === "object"
      ? (turn.rawBody.tool_choice as { disable_parallel_tool_use?: unknown })
      : undefined;
  const singleToolOnly =
    turn.rawBody?.parallel_tool_calls === false ||
    rawToolChoiceObjForStream?.disable_parallel_tool_use === true;
  const allowedStreamToolIndices = new Set<number>();
  const completedStreamToolCalls: import("./types.js").NormalizedToolCall[] = [];
  let trimmedParallelToolCalls = false;
  let salvagedNativeToolCall = false;
  const nativeToolTracker = new NativeToolTracker();
  let hasEmittedToolCall = false;
  const approvalDenier = new ApprovalAutoDenier();
  const MAX_EMPTY_CONTINUATIONS_PER_TURN = 4;
  let consecutiveEmptyContinuations = 0;

  const flushBufferedTextBeforeToolCall = (): boolean => {
    flushPiiThinkingTail();
    const drained = leadGuard.drainBeforeToolCall();
    flushPendingRoutedThinking();
    for (const chunk of drained.chunks) {
      if (emitAssistantTextChunk(chunk)) return true;
    }
    const rawPendingUi = uiTagSanitizer.flush();
    const pendingUi = drained.droppedMetaPreamble ? rawPendingUi.trimStart() : rawPendingUi;
    if (pendingUi && emitAssistantTextChunk(pendingUi)) return true;
    flushStopMatcherTail();
    return ended;
  };

  const emitStreamingToolEvents = (
    toolEvents: readonly StreamingToolCallEvent[],
    onBeforeToolStart?: () => void,
  ) => {
    for (const te of toolEvents) {
      if (ended) return;
      if (te.kind === "tool_call_start") {
        if (singleToolOnly && allowedStreamToolIndices.size >= 1) {
          trimmedParallelToolCalls = true;
          continue;
        }
        allowedStreamToolIndices.add(te.index);
        onBeforeToolStart?.();
        if (flushBufferedTextBeforeToolCall()) return;
        if (currentTextSegment.length > 0) {
          assistantTextSegments.push(currentTextSegment);
          currentTextSegment = "";
        }
        hasEmittedToolCall = true;
        push({ type: "tool_call_start", index: te.index, id: te.id, name: te.name });
      } else if (te.kind === "tool_call_delta") {
        if (!allowedStreamToolIndices.has(te.index)) continue;
        const safeDelta = piiRedactor.feedToolDelta(te.index, te.argumentsDelta);
        if (safeDelta) {
          push({ type: "tool_call_delta", index: te.index, id: te.id, argumentsDelta: safeDelta });
        }
      } else if (te.kind === "tool_call_end") {
        if (!allowedStreamToolIndices.has(te.index)) continue;
        const deltaTail = piiRedactor.flushToolDelta(te.index);
        if (deltaTail) {
          push({ type: "tool_call_delta", index: te.index, id: te.call.id, argumentsDelta: deltaTail });
        }
        const safeArgsObj = piiRedactor.redactObjectStrings(te.call.argsObject);
        const safeArgsJson =
          safeArgsObj !== te.call.argsObject
            ? JSON.stringify(safeArgsObj)
            : piiRedactor.redactString(te.call.argumentsJson);
        const safeCall =
          safeArgsObj === te.call.argsObject && safeArgsJson === te.call.argumentsJson
            ? te.call
            : { ...te.call, argsObject: safeArgsObj, argumentsJson: safeArgsJson };
        completedStreamToolCalls.push(safeCall);
        push({ type: "tool_call_end", index: te.index, call: safeCall });
      }
    }
  };

  const finalizeTurn = (realThreadId: string, allowParkWs = true, abnormalEnd = false, via?: string) => {
    finalizeTurnStream(
      {
        ws,
        slotId,
        apiKey,
        proxyUrl,
        outpostId,
        surfaceType,
        appVersion,
        surfaceName,
        actorArn,
        isIncognito,
        isWarmIncremental,
        isInternalHelperCall,
        allowTaskStreamScope: params.allowTaskStreamScope,
        chatAgentId,
        warmGeneration,
        totalChunks,
        attachments,
        hasThreadAttachments,
        mergedThreadAttachmentRefs,
        turn,
        agentMode: selection.agentMode,
        encodeFrame,
        decodeFrame,
        warmPool,
        drainManager,
        frameGuard,
        proto,
        leadGuard,
        piiRedactor,
        nativeToolTracker,
        toolFilter,
        uiTagSanitizer,
        guardFastCloudToolHijack,
        guardCloudToolStartEarlyStop,
        completedStreamToolCalls,
        assistantTextSegments,
        onTurnCompleted: params.onTurnCompleted,
        isEnded: () => ended,
        setEnded: (val) => {
          ended = val;
        },
        setWsParked: (val) => {
          wsParked = val;
        },
        getSawRealThinking: () => sawRealThinking,
        getHasEmittedText: () => hasEmittedText,
        getHasEmittedToolCall: () => hasEmittedToolCall,
        getAssistantOutputText: () => assistantOutputText,
        getCurrentTextSegment: () => currentTextSegment,
        getSalvagedNativeToolCall: () => salvagedNativeToolCall,
        getTrimmedParallelToolCalls: () => trimmedParallelToolCalls,
        getIntermediateChunkChars: () => intermediateChunkChars,
        getIntermediateChunkCloudToolUsed: () => intermediateChunkCloudToolUsed,
        getLastSentMessageId: () => lastSentMessageId,
        getRecvBufLength: () => recvBuf.length,
        clearPendingRoutedThinking: () => {
          pendingRoutedThinking = null;
        },
        consumePendingLateRoutingCorrection: () => {
          const v = pendingLateRoutingCorrection;
          pendingLateRoutingCorrection = null;
          return v;
        },
        clearAllStreamTimers,
        flushPendingRoutedThinking,
        flushAggregatedTurnUsage,
        flushBufferedTextBeforeToolCall,
        flushPiiThinkingTail,
        flushStopMatcherTail,
        emitAssistantTextChunk,
        emitPostGuardChunks,
        emitStreamingToolEvents,
        abortPseudo200QuotaLimit,
        abortPseudo200ContentFilter,
        abortForCloudToolHijack,
        abortForSoftRefusal,
        detachTurnWsListeners,
        endActiveWsOnce,
        push,
      },
      realThreadId,
      allowParkWs,
      abnormalEnd,
      via,
    );
  };

  let intermediateChunkChars = 0;
  let intermediateChunkCloudToolUsed = false;
  let intermediateChunkTextBuf = "";

  const sendChunkMessage = (idx: number) => {
    if (ws.readyState !== WebSocket.OPEN || ended) return;
    const isFinal = idx >= totalChunks - 1;
    awaitingChunkAck = !isFinal;
    intermediateChunkTextBuf = "";
    const chunkText =
      totalChunks === 1
        ? chunks[idx]!
        : isFinal
          ? `[Context segment ${idx + 1}/${totalChunks} — final segment.]\n\n${chunks[idx]!}`
          : `[Context segment ${idx + 1}/${totalChunks} uploaded; awaiting remaining segments. Reply "OK" only and wait for the final segment.]\n\n${chunks[idx]!}`;
    const msgId = `msg-${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;
    if (isFinal) {
      lastSentMessageId = msgId;
      cumulativeNoOutputStartedAt = 0;
      onFinalChunkDispatched?.();
    }
    touchIdleTimer();
    armFirstEventWatchdog();
    const frame = buildOutboundChatFrame({
      chunkText,
      msgId,
      isFinal,
      isInternalRephraseCall: isInternalHelperCall,
      webSearchEnabled,
      turn,
      agentMode: selection.agentMode,
      canonicalModel: selection.model,
      thinkingEffort: selection.thinkingEffort,
      explicitThinkingEffort: selection.explicitThinkingEffort,
      chatAgentId,
      effectiveCustomPrompt,
      attachments,
      surfaceType,
      outpostId,
      appVersion,
      surfaceName,
      threadId,
      isIncognito,
      hasThreadAttachments,
      ...(editBranch && totalChunks === 1 && isFinal ? { editBranch } : {}),
    });
    try {
      ws.send(encodeFrame(frame));
    } catch (sendErr) {
      onWsError(sendErr instanceof Error ? sendErr : new Error(String(sendErr)));
    }
  };

  const triggerInitialSend = () => {
    if (initialChunkSent || ended) return;
    initialChunkSent = true;
    if (handshakeTimer) {
      clearTimeout(handshakeTimer);
      handshakeTimer = null;
    }
    sendChunkMessage(0);
  };

  let missedPongs = 0;
  let thinkingOnlyStartedAt = 0;
  let cumulativeNoOutputStartedAt = 0;
  // Cap continuous thinking-only loops AND monotonic cumulative zero-output loops (never reset by
  // thinking_complete / cloud tool_start / tool_result; cleared only on non-empty text_delta or tool_call).
  // Respects user-configured `RUN_IDLE_TIMEOUT_MS` (default 600s) in production, and guarantees at least 120s
  // when high/max extended thinking must also read large OOB attachments (PK-4 empirical finding on 225KB).
  const isDeepThinkingWithAttachments =
    attachments.length > 0 && (selection.thinkingEffort === "high" || selection.thinkingEffort === "max");
  const baseThinkingOnlyMs = runIdleTimeoutMs > 0 ? runIdleTimeoutMs : 600_000;
  const maxThinkingOnlyMs =
    isDeepThinkingWithAttachments && runIdleTimeoutMs >= 5_000
      ? Math.min(runMaxTimeoutMs, Math.max(baseThinkingOnlyMs, 120_000))
      : baseThinkingOnlyMs;
  const maxCumulativeNoOutputMs =
    runIdleTimeoutMs > 0 && runIdleTimeoutMs < 5_000
      ? Math.min(runMaxTimeoutMs, runIdleTimeoutMs * 3)
      : Math.min(runMaxTimeoutMs, maxThinkingOnlyMs);
  const checkCumulativeNoOutputCap = (): boolean => {
    if (hasEmittedText || hasEmittedToolCall) return false;
    const now = Date.now();
    if (!cumulativeNoOutputStartedAt) {
      cumulativeNoOutputStartedAt = now;
      return false;
    }
    if (now - cumulativeNoOutputStartedAt > maxCumulativeNoOutputMs) {
      clearAllStreamTimers();
      ended = true;
      push({
        type: "__error",
        error: new GatewayError(
          `AWS Quick produced no assistant text or tool call after ${Math.round(maxCumulativeNoOutputMs / 1000)}s of internal thinking/cloud-tool activity.`,
          504,
          "timeout_error",
        ),
      });
      safeTerminateRawWs(ws);
      return true;
    }
    return false;
  };
  const onWsPong = () => {
    missedPongs = 0;
    clearStandbyLivenessTimer();
  };
  ws.on("pong", onWsPong);

  const startTurnPing = () => {
    clearPing();
    missedPongs = 0;
    pingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN && !ended) {
        if (missedPongs >= 2) {
          clearAllStreamTimers();
          ended = true;
          push({ type: "__error", error: new GatewayError("AWS Quick WebSocket heartbeat timed out (no pong).", 504, "timeout_error") });
          safeTerminateRawWs(ws);
          return;
        }
        missedPongs += 1;
        try {
          ws.ping();
          const ack = proto.getLastAckSequence();
          ws.send(encodeFrame({ type: "ping", payload: { timestamp: Date.now(), ...(ack ? { ack } : {}) } }));
        } catch (pingErr) {
          clearAllStreamTimers();
          ended = true;
          push({
            type: "__error",
            error: redactGatewayErrorMessage(buildWsPingError(pingErr)),
          });
          safeTerminateRawWs(ws);
        }
      }
    }, 25_000);
    pingTimer.unref?.();
  };

  const EMPTY_RECV_BUF = Buffer.alloc(0);
  const {
    effectiveWireThinkingEffort,
    suppressDownstreamThinking,
    formatRoutedHeaderLine,
  } = resolveTurnThinkingPolicy({
    turn,
    selection,
    routedThinkingMode,
    isInternalHelperCall,
    prependThinkingRetrySeparator: Boolean(prependThinkingRetrySeparator),
  });
  const canEmitRoutedThinking = (hasRealThinkingDelta = false) =>
    !suppressRoutedHeader &&
    !isInternalHelperCall &&
    routedThinkingMode !== "false" &&
    (routedThinkingMode === "always" ||
      (!suppressDownstreamThinking && hasRealThinkingDelta)) &&
    !emittedRoutedModel &&
    !hasEmittedText;
  const emitOrDeferRoutedThinking = (modelName?: string, isExact = true) => {
    emittedRoutedModel = true;
    emittedRoutedModelName = modelName || undefined;
    emittedRoutedExact = Boolean(modelName && isExact);
    const line = formatRoutedHeaderLine(modelName, isExact);
    if (leadGuard.shouldDeferRoutedThinking()) pendingRoutedThinking = line;
    else {
      emittedRoutedThinkingToClient = true;
      push({ type: "thinking", text: line });
    }
  };
  const advanceIntermediateChunk = (forChunkIdx: number) => {
    if (!awaitingChunkAck || advancingChunk || ended || activeChunkIndex !== forChunkIdx || activeChunkIndex >= totalChunks - 1) return;
    if (intermediateChunkTextBuf) {
      const chunkReply = intermediateChunkTextBuf;
      intermediateChunkTextBuf = "";
      if (isPseudo200UsageLimitText(chunkReply)) {
        abortPseudo200QuotaLimit();
        return;
      }
      if (isPseudo200ContentFilterText(chunkReply)) {
        abortPseudo200ContentFilter(false);
        return;
      }
    }
    awaitingChunkAck = false;
    clearPostUsageTimer();
    advancingChunk = true;
    chunkAdvanceTimer = setTimeout(() => {
      chunkAdvanceTimer = null;
      if (ended || activeChunkIndex !== forChunkIdx) {
        advancingChunk = false;
        return;
      }
      activeChunkIndex += 1;
      advancingChunk = false;
      sendChunkMessage(activeChunkIndex);
    }, 0);
    chunkAdvanceTimer.unref?.();
  };

  // After `turn_usage`, high/max reasoning can go silent server-side for a long time before the real answer
  // (e.g. a one-line preamble, then minutes of reasoning/code). A fixed 20s window finalized those turns early.
  const postUsageQuietOverride = Number(process.env.POST_USAGE_QUIET_MS_OVERRIDE || 0);
  // Task lane (`task_stream`) measured: after a cloud tool result upstream stayed silent ~73s before the next
  // thinking block, and 120s was still too short. The real end signal there is `message_complete`; idle timeout
  // (RUN_IDLE_TIMEOUT_MS) remains the backstop, so the post-usage window only needs to be a long safety net.
  const effortQuietMs =
    effectiveWireThinkingEffort === "max" ? 120_000 : effectiveWireThinkingEffort === "high" ? 60_000 : 20_000;
  const postUsageQuietMs =
    postUsageQuietOverride > 0
      ? postUsageQuietOverride
      : params.allowTaskStreamScope && effortQuietMs >= 60_000
        ? 300_000
        : effortQuietMs;
  const scheduleFinalizeAfterPostUsage = (usageThreadId: string, kind: "usage" | "continuation" = "usage") => {
    clearPostUsageTimer();
    // A continuation (`message_complete` + `continuation_expected`) keeps the short fixed window.
    const quietMs = kind === "continuation" ? 20_000 : postUsageQuietMs;
    const via = kind === "continuation" ? "continuation_timeout_20s" : `post_usage_timeout_${Math.round(quietMs / 1000)}s`;
    postUsageTimer = setTimeout(() => finalizeTurn(usageThreadId, false, false, via), quietMs);
    postUsageTimer.unref?.();
  };
  const rearmPostUsageIfNeeded = (evThreadId?: unknown) => {
    if (proto.hasUsage() && !proto.hasActiveCloudTools()) {
      scheduleFinalizeAfterPostUsage(String(evThreadId || threadId));
    }
  };

  // Hoisted once per turn to avoid allocating ~30 closures on every incoming WS text/thinking frame.
  const intermediateChunkFrameCtx: Parameters<typeof handleIntermediateChunkFrame>[2] = {
    ws,
    cloudToolGuard,
    getActiveChunkIndex: () => activeChunkIndex,
    totalChunks,
    isAdvancingChunk: () => advancingChunk,
    getIntermediateChunkTextBuf: () => intermediateChunkTextBuf,
    setIntermediateChunkTextBuf: (val) => {
      intermediateChunkTextBuf = val;
    },
    addIntermediateChunkChars: (count) => {
      intermediateChunkChars += count;
    },
    markIntermediateChunkCloudToolUsed: () => {
      intermediateChunkCloudToolUsed = true;
    },
    hasPostUsageTimer: () => Boolean(postUsageTimer),
    scheduleIntermediateAdvancePostUsage: (forChunkIdx) => {
      clearPostUsageTimer();
      postUsageTimer = setTimeout(() => advanceIntermediateChunk(forChunkIdx), 45_000);
      postUsageTimer.unref?.();
    },
    advanceIntermediateChunk,
    touchIdleTimer,
    checkCumulativeNoOutputCap,
    clearAllStreamTimers,
    setEnded: (val) => {
      ended = val;
    },
    abortPseudo200QuotaLimit,
    abortPseudo200ContentFilter,
    abortForCloudToolBlocked,
    safeCloseRawWs,
    push,
  };

  const mainTurnFrameCtx: Parameters<typeof handleMainTurnEventFrame>[4] = {
    ws,
    slotId,
    threadId,
    turn,
    agentMode: selection.agentMode,
    observedModelHint,
    maxThinkingOnlyMs,
    maxEmptyContinuationsPerTurn: MAX_EMPTY_CONTINUATIONS_PER_TURN,
    suppressDownstreamThinking,
    prependThinkingRetrySeparator: Boolean(prependThinkingRetrySeparator),
    allowNativeToolSalvage,
    guardCloudToolStartEarlyStop,
    guardSandboxHijackWithAttachments: Boolean(guardSandboxHijackWithAttachments),
    warmPool,
    drainManager,
    proto,
    leadGuard,
    cloudToolGuard,
    nativeToolTracker,
    piiRedactor,
    toolFilter,
    uiTagSanitizer,
    onRecoveryEvent,
    onResolvedModel,
    isEnded: () => ended,
    setEnded: (val) => {
      ended = val;
    },
    getHasEmittedText: () => hasEmittedText,
    getHasEmittedToolCall: () => hasEmittedToolCall,
    getAssistantOutputLength: () => assistantOutputText.length,
    getSalvagedNativeToolCall: () => salvagedNativeToolCall,
    setSalvagedNativeToolCall: (val) => {
      salvagedNativeToolCall = val;
    },
    getSawRealThinking: () => sawRealThinking,
    setSawRealThinking: (val) => {
      sawRealThinking = val;
    },
    getThinkingOnlyStartedAt: () => thinkingOnlyStartedAt,
    setThinkingOnlyStartedAt: (val) => {
      thinkingOnlyStartedAt = val;
    },
    resetCumulativeNoOutputStartedAt: () => {
      cumulativeNoOutputStartedAt = 0;
    },
    getConsecutiveEmptyContinuations: () => consecutiveEmptyContinuations,
    setConsecutiveEmptyContinuations: (val) => {
      consecutiveEmptyContinuations = val;
    },
    getResolvedModelId: () => resolvedModelId,
    setResolvedModelId: (val) => {
      resolvedModelId = val;
    },
    getPendingRoutedThinking: () => pendingRoutedThinking,
    setPendingRoutedThinking: (val) => {
      pendingRoutedThinking = val;
    },
    getEmittedRoutedThinkingToClient: () => emittedRoutedThinkingToClient,
    getEmittedRoutedExact: () => emittedRoutedExact,
    setEmittedRoutedExact: (val) => {
      emittedRoutedExact = val;
    },
    getEmittedRoutedModelName: () => emittedRoutedModelName,
    setEmittedRoutedModelName: (val) => {
      emittedRoutedModelName = val;
    },
    setPendingLateRoutingCorrection: (val) => {
      pendingLateRoutingCorrection = val;
    },
    formatRoutedHeaderLine,
    canEmitRoutedThinking,
    emitOrDeferRoutedThinking,
    flushPendingRoutedThinking,
    flushPiiThinkingTail,
    applyLeadGuardTextResult,
    emitGuardedText,
    emitStreamingToolEvents,
    clearAllStreamTimers,
    clearPostUsageTimer,
    scheduleFinalizeAfterPostUsage,
    rearmPostUsageIfNeeded,
    touchIdleTimer,
    checkCumulativeNoOutputCap,
    abortForCloudToolHijack,
    abortForCloudToolBlocked,
    finalizeTurn,
    redactGatewayErrorMessage,
    safeCloseRawWs,
    safeTerminateRawWs,
    push,
  };

  const onWsMessage = (data: Buffer) => {
    if (ended) return;
    missedPongs = 0;
    clearStandbyLivenessTimer();
    let drainedMessages;
    try {
      recvBuf = appendWsRecvBuf(recvBuf, data);
      const { messages, consumed } = drainEventStream(recvBuf, 0);
      if (consumed > 0) {
        recvBuf = consumed >= recvBuf.length ? EMPTY_RECV_BUF : recvBuf.subarray(consumed);
      }
      drainedMessages = messages;
    } catch (err) {
      clearAllStreamTimers();
      ended = true;
      push({ type: "__error", error: err instanceof Error ? err : new Error(String(err)) });
      safeCloseRawWs(ws);
      return;
    }

    for (const esMsg of drainedMessages) {
      if (ended) break;
      let decoded;
      try {
        decoded = decodeFrame(esMsg);
      } catch {
        continue;
      }
      if (!decoded) continue;
      if (decoded.type === "error") {
        clearAllStreamTimers();
        ended = true;
        push({
          type: "__error",
          error: redactGatewayErrorMessage(buildEventStreamDecodeError(decoded.code, decoded.message)),
        });
        safeCloseRawWs(ws);
        return;
      }

      const ev = chunkedAssembler.push(decoded.data);
      if (!ev) continue;

      const evTypeRaw = String(ev.type || "");
      const evType = evTypeRaw.toLowerCase();
      const payload = (ev.payload && typeof ev.payload === "object" ? ev.payload : {}) as Record<string, unknown>;
      if (process.env.QUICK_EVENT_TRACE === "1") {
        console.warn(
          JSON.stringify({
            event: "ev_trace",
            t: Date.now(),
            type: evType,
            scope: typeof ev.scope === "string" ? ev.scope.trim() : "",
            deltaLen: typeof payload.delta === "string" ? payload.delta.length : undefined,
          }),
        );
      }
      if (frameGuard.isForeignTaskStreamScope(ev)) {
        if (ev._transport) proto.observeTransport({ _transport: ev._transport });
        continue;
      }
      const { evThreadId, payloadRootId } = extractFrameThreadIds(ev as Record<string, unknown>, payload);

      if (evType === "session_established" || evType === "connected") {
        if (ev._transport) proto.observeTransport({ _transport: ev._transport });
        if (evType === "connected") {
          const connIdentity = extractConnectedUserIdentity(payload);
          if (connIdentity) {
            piiRedactor.updateIdentity(connIdentity);
            onConnectedIdentity?.(connIdentity);
            if (oauthClientId) {
              cacheOAuthUserIdentity(oauthClientId, connIdentity);
            }
          }
        }
        if (!initialChunkSent) triggerInitialSend();
        continue;
      }

      if (!frameGuard.shouldAcceptTurnFrame(evType, evThreadId, payloadRootId)) {
        if (ev._transport) proto.observeTransport({ _transport: ev._transport });
        continue;
      }

      proto.observeTransport(ev);
      // Metadata/"still waiting" frames prove the socket is alive, not that the model is producing: a stuck task-lane
      // turn keeps receiving them with zero output, so they must not disarm the first-event watchdog.
      // Allow-list, not block-list: live traffic showed stuck turns also receive task_created / task_list_update /
      // runs_updated / task_completed with zero output, so only real model output or a turn terminator may disarm it.
      const firstEventNeutral = !FIRST_EVENT_REAL_OUTPUT.has(evType);
      if (firstEventWatchdog) {
        if (firstEventNeutral) {
          if (!firstEventNeutralSeen.has(evType)) {
            firstEventNeutralSeen.add(evType);
            console.warn(
              JSON.stringify({ event: "first_event_neutral", type: evType, afterMs: Date.now() - firstEventArmedAt }),
            );
          }
        } else {
          console.warn(
            JSON.stringify({ event: "first_event_cleared", type: evType, afterMs: Date.now() - firstEventArmedAt }),
          );
          clearFirstEventWatchdog();
        }
      }

      if (evType === "tree_sync" || evType === "tree_delta") {
        if (frameGuard.applyTreeSync(payload, evThreadId)) {
          touchIdleTimer();
        }
        continue;
      }

      // Auto-decline interactive cloud connector / tool approval / skill auto-install / Graph consent prompts
      // (emitted either top-level or wrapped inside `evType === "status"`). Without an immediate denial reply,
      // upstream parks the turn waiting for UI approval and hangs until the idle timeout fires.
      // Acknowledgment: Thanks to community protocol discussions and PR feedback for documenting these
      // interactive approval frames, multi-step continuations (`continuation_expected` / `message_split`),
      // and native `tool_arguments` events; implemented cleanly here with per-turn caps and shared-WS guards.
      const approvalRes = approvalDenier.handleFrame(
        ev as Record<string, unknown>,
        evType,
        payload,
        evThreadId || threadId,
      );
      if (approvalRes.handled) {
        clearPostUsageTimer();
        onRecoveryEvent?.("approval_auto_denied");
        if (approvalRes.exceeded) {
          clearAllStreamTimers();
          ended = true;
          if (ws.readyState === WebSocket.OPEN) {
            drainManager.stopGenerationAndCleanup(150, warmPool.isPrimarySharedWs(slotId, ws));
          } else {
            drainManager.safeCloseWs();
          }
          push({ type: "__error", error: approvalRes.error });
          return;
        }
        if (approvalRes.outboundFrame) {
          try {
            ws.send(encodeFrame(approvalRes.outboundFrame));
          } catch (denyErr) {
            onWsError(denyErr instanceof Error ? denyErr : new Error(String(denyErr)));
            return;
          }
        }
        touchIdleTimer();
        if (checkCumulativeNoOutputCap()) return;
        continue;
      }
      if (evType === "task_wait_progress") {
        clearPostUsageTimer();
        touchIdleTimer();
        if (checkCumulativeNoOutputCap()) return;
        continue;
      }

      if (evType === "keepalive" || evType === "status" || evType === "_transport_setup_ok") {
        // Transport-level heartbeats confirm socket liveness (missedPongs already reset),
        // but must NOT reset the content-progress idleTimer so silent upstream loops still time out.
        continue;
      }

      if (advancingChunk || activeChunkIndex < totalChunks - 1) {
        const interOutcome = handleIntermediateChunkFrame(evType, payload, intermediateChunkFrameCtx);
        if (interOutcome === "return") return;
        if (interOutcome === "continue") continue;
      }

      frameGuard.adoptPayloadKernelThreadId(payload);

      const mainOutcome = handleMainTurnEventFrame(
        evTypeRaw,
        evType,
        ev as Record<string, unknown>,
        payload,
        mainTurnFrameCtx,
      );
      if (mainOutcome === "return") return;
    }
  };

  const onWsError = (err: Error) => {
    clearAllStreamTimers();
    if (!ended) {
      ended = true;
      push({ type: "__error", error: redactGatewayErrorMessage(mapSdkError(err)) });
    }
  };

  const onWsClose = (code: number, reason: Buffer) => {
    clearAllStreamTimers();
    if (!ended) {
      // If upstream already delivered usage & text/tool call (with no pending cloud tools) and dropped the
      // socket right before `turn_complete`, finalize cleanly instead of failing the turn with 502.
      if (proto.hasUsage() && !proto.hasActiveCloudTools() && (hasEmittedText || hasEmittedToolCall || leadGuard.hasBufferedText())) {
        finalizeTurn(frameGuard.getActiveKernelThreadId(), false, true, `ws_closed_${code}`);
        return;
      }
      ended = true;
      push({
        type: "__error",
        error: redactGatewayErrorMessage(buildWsCloseError(code, reason)),
      });
    }
  };

  let onWsOpen: (() => void) | null = null;
  ws.on("message", onWsMessage);
  ws.once("error", onWsError);
  ws.once("close", onWsClose);

  try {
    turn.signal?.addEventListener("abort", onAbort, { once: true });
    if (turn.signal?.aborted) onAbort();
    if (!ended && (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED)) {
      clearAllStreamTimers();
      ended = true;
      push({ type: "__error", error: new GatewayError("WebSocket closed before turn dispatch", 502, "upstream_error") });
    }
    if (!ended && preBufferedFrames && preBufferedFrames.length > 0) {
      for (const frameBuf of preBufferedFrames) {
        if (!ended) onWsMessage(frameBuf);
      }
    }
    if (!ended) {
      if (isReusedOpenWs && ws.readyState === WebSocket.OPEN) {
        startTurnPing();
        if (isStandbyWs) {
          // Fast half-open proxy detection: probe immediately with a WS ping and fail over in <=10s
          // if neither a pong nor any upstream frame arrives (prevents 90s+ dead NAT socket stalls).
          try {
            ws.ping();
          } catch { }
          standbyLivenessTimer = setTimeout(() => {
            if (!ended) {
              clearAllStreamTimers();
              ended = true;
              push({
                type: "__error",
                error: new GatewayError("Adopted standby WebSocket unresponsive (half-open proxy socket).", 502, "upstream_error"),
              });
              safeTerminateRawWs(ws);
            }
          }, 10_000);
          standbyLivenessTimer.unref?.();
        }
        if (!initialChunkSent) triggerInitialSend();
      } else if (preSessionConnectSent && ws.readyState === WebSocket.OPEN) {
        startTurnPing();
        if (!initialChunkSent) {
          if (!isWeb) {
            triggerInitialSend();
          } else {
            handshakeTimer = setTimeout(() => {
              try {
                triggerInitialSend();
              } catch (sendErr) {
                onWsError(sendErr instanceof Error ? sendErr : new Error(String(sendErr)));
              }
            }, 200);
            handshakeTimer.unref?.();
          }
        }
      } else {
        const sendConnectAndSchedule = () => {
          onWsOpen = null;
          if (ended) return;
          try {
            ws.send(
              encodeFrame({
                type: "session_connect",
                payload: {
                  ...(actorArn ? { actor_id: actorArn } : {}),
                  surfaceType,
                  outpostId,
                  appVersion,
                  ...DESKTOP_CAPABILITIES,
                  ...(isIncognito ? { incognito: true } : {}),
                },
              }),
            );
            if (!isWeb) {
              ws.send(encodeFrame({ type: "federate_status", payload: {} }));
            }
            startTurnPing();
            if (!isWeb) {
              // Live-verified on AWS Quick desktop WS: pipelining `user_message` immediately after
              // `session_connect` + `federate_status` eliminates a full handshake RTT (~350-512ms).
              triggerInitialSend();
            } else {
              handshakeTimer = setTimeout(() => {
                try {
                  triggerInitialSend();
                } catch (sendErr) {
                  onWsError(sendErr instanceof Error ? sendErr : new Error(String(sendErr)));
                }
              }, 200);
              handshakeTimer.unref?.();
            }
          } catch (openSendErr) {
            onWsError(openSendErr instanceof Error ? openSendErr : new Error(String(openSendErr)));
          }
        };
        if (ws.readyState === WebSocket.OPEN) {
          sendConnectAndSchedule();
        } else {
          onWsOpen = sendConnectAndSchedule;
          ws.once("open", sendConnectAndSchedule);
        }
      }
    }

    while (true) {
      await waitNext();
      while (qHead < queue.length) {
        const item = queue[qHead++]!;
        if (qHead >= 64 && qHead === queue.length) {
          queue.length = 0;
          qHead = 0;
        }
        if (item.type === "__error") throw item.error;
        yield item;
        if (item.type === "done") return;
      }
      if (ended) return;
    }
  } finally {
    if (!drainManager.isActiveWsEndDeferred()) {
      endActiveWsOnce();
    }
    clearAllStreamTimers();
    clearTimeout(timer);
    chunkedAssembler.clear();
    turn.signal?.removeEventListener("abort", onAbort);
    if (onWsOpen) {
      ws.off("open", onWsOpen);
      onWsOpen = null;
    }
    ws.off("pong", onWsPong);
    if (!drainManager.isDeferredGraceClose()) {
      ws.off("message", onWsMessage);
      ws.off("error", onWsError);
      ws.off("close", onWsClose);
      if (!wsParked) {
        drainManager.safeCloseWs();
      }
    }
  }
}
