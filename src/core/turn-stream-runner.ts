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
import { extendHashWithAssistantTurn } from "../utils/hash.js";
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
  createCloudToolBlockedError,
  extractThreadAttachmentRefs,
  mergeThreadAttachmentRefs,
  type CloudToolBlockedError,
  type ThreadAttachmentRef,
} from "./stream/cloud-tool-guard.js";
import { NativeToolTracker } from "./stream/native-tool-tracker.js";
import {
  buildContentFilterError,
  buildEventStreamDecodeError,
  buildUpstreamFrameError,
  buildWsCloseError,
  buildWsPingError,
} from "./stream/stream-error-classifier.js";
import { StreamLeadGuard, type LeadGuardTextResult } from "./stream/stream-lead-guard.js";
import { WsDrainManager } from "./stream/ws-drain-manager.js";
import { extractFrameThreadIds, WsFrameGuard } from "./stream/ws-frame-guard.js";
import {
  isCloudAttachmentReadTool,
  isCloudLocalHijackTool,
  isLikelyCloudToolHijackReply,
  type StreamingToolCallEvent,
  type StreamingToolCallFilter,
} from "./tool-bridge.js";
import {
  buildOutboundChatFrame,
  resolveEffectiveThinkingEffort,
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
  isLikelySoftRefusal,
  isPseudo200ContentFilterText,
  isPseudo200UsageLimitText,
  mapSdkError,
} from "./upstream-errors.js";
import { computeWarmSystemPromptTag, type WarmSessionPool } from "./warm-session-pool.js";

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
  const leadGuard = new StreamLeadGuard({ guardFastCloudToolHijack, guardSoftRefusal });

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
    if (ended) return;
    const normalVia = !via || via === "upstream_message_complete" || via === "upstream_stream_ended";
    const earlyEnd = abnormalEnd || !normalVia;
    if (!normalVia) {
      console.warn(
        JSON.stringify({
          event: "turn_finalized_early",
          via,
          slotId,
          hasUsage: proto.hasUsage(),
          hasEmittedText,
          hasEmittedToolCall,
        }),
      );
    }
    clearAllStreamTimers();
    const prefixEof = leadGuard.finalizePrefixesAtEof({ sawRealThinking, hasEmittedToolCall });
    if (prefixEof.kind === "abort_quota_limit") {
      pendingRoutedThinking = null;
      abortPseudo200QuotaLimit();
      return;
    }
    if (prefixEof.kind === "abort_content_filter") {
      abortPseudo200ContentFilter(allowParkWs);
      return;
    }
    if (prefixEof.shouldFlushRoutedThinking) {
      flushPendingRoutedThinking();
    }
    if (prefixEof.emitText && emitAssistantTextChunk(prefixEof.emitText)) return;
    const hadHijackGuardBeforeFlush = leadGuard.isHijackGuardActive();
    let stopReason: "stop" | "tool_calls" = "stop";
    let emittedToolCalls: Array<{ id: string; name: string; args?: unknown }> = [];
    const flushedToolFilter = toolFilter ? toolFilter.flushIncremental() : null;
    if (
      flushedToolFilter &&
      ((earlyEnd && flushedToolFilter.truncated) || flushedToolFilter.truncatedMidString)
    ) {
      ended = true;
      push({
        type: "__error",
        error: new GatewayError(
          "AWS Quick truncated tool-call arguments mid-stream before completion; aborted to protect client files.",
          502,
          "upstream_truncated_tool_call",
        ),
      });
      drainManager.safeCloseWs();
      return;
    }
    if (flushedToolFilter?.truncated) {
      // Auto-closed brackets can yield a syntactically valid but incomplete call (e.g. Write without `content`).
      let incompleteTool = "";
      let missingKeys: string[] = [];
      for (const ev of flushedToolFilter.events) {
        if (ev.kind !== "tool_call_end") continue;
        const tool = turn.tools.find((t) => t.name === ev.call.name || t.wireName === ev.call.name);
        const missing = findMissingRequiredArgs(tool?.inputSchema, ev.call.argsObject);
        if (missing.length > 0) {
          incompleteTool = ev.call.name;
          missingKeys = missing;
          break;
        }
      }
      if (missingKeys.length > 0) {
        console.warn(
          `[AWS Quick] truncated_tool_call_missing_required tool=${incompleteTool} missing=${missingKeys.join(",")}`,
        );
        ended = true;
        push({
          type: "__error",
          error: new GatewayError(
            "AWS Quick truncated tool-call arguments before required fields were sent; aborted to protect client files.",
            502,
            "upstream_truncated_tool_call",
          ),
        });
        drainManager.safeCloseWs();
        return;
      }
    }
    const finalOrdered = flushedToolFilter ? flushedToolFilter.ordered : [];
    const hasFinalToolEvents = finalOrdered.some((item) => item.kind !== "text");
    if (leadGuard.isPostGuardActive() && completedStreamToolCalls.length === 0 && !hasFinalToolEvents) {
      let deferredTail = "";
      for (const item of finalOrdered) {
        if (item.kind === "text") {
          const cleanRem = uiTagSanitizer.feed(item.text);
          if (cleanRem) deferredTail += cleanRem;
        }
      }
      const tailText = uiTagSanitizer.flush();
      if (tailText) deferredTail += tailText;
      const postEof = leadGuard.finalizePostGuardWithTail(deferredTail);
      if (postEof.kind === "abort_cloud_tool_hijack") {
        abortForCloudToolHijack(postEof.reason);
        return;
      }
      if (postEof.kind === "abort_soft_refusal") {
        abortForSoftRefusal(postEof.reason);
        return;
      }
      if (emitPostGuardChunks(postEof.bufferedChunks)) return;
      if (deferredTail) {
        if (postEof.bufferedChunks.length === 0) {
          flushPendingRoutedThinking();
        }
        if (emitAssistantTextChunk(deferredTail)) return;
      }
    } else {
      if (hasFinalToolEvents) {
        if (flushBufferedTextBeforeToolCall()) return;
      } else {
        if (emitPostGuardChunks(leadGuard.flushPostGuardBuffers())) return;
      }
      for (const item of finalOrdered) {
        if (ended) return;
        if (item.kind === "text") {
          const cleanRem = uiTagSanitizer.feed(item.text);
          if (cleanRem && emitAssistantTextChunk(cleanRem)) return;
        } else {
          emitStreamingToolEvents([item]);
        }
      }
      const tailText = uiTagSanitizer.flush();
      if (tailText && emitAssistantTextChunk(tailText)) return;
    }
    flushPiiThinkingTail();
    flushStopMatcherTail();
    if (ended) return;
    const finalMetrics = proto.buildFinalMetrics();
    const hasVisibleOutput =
      hasEmittedText ||
      assistantOutputText.length > 0 ||
      completedStreamToolCalls.length > 0;
    const unclosedSalvageCandidate = nativeToolTracker.findUnclosedSalvageCandidate();
    if (
      !hasVisibleOutput &&
      !salvagedNativeToolCall &&
      !hasEmittedToolCall &&
      unclosedSalvageCandidate &&
      (hadHijackGuardBeforeFlush || Boolean(guardFastCloudToolHijack) || (guardCloudToolStartEarlyStop && !hasEmittedText))
    ) {
      abortForCloudToolHijack(
        `AWS Quick ${selection.agentMode} mode invoked native tool '${unclosedSalvageCandidate.name || "unknown"}' without emitting arguments or client <tool_call>.`,
      );
      return;
    }
    // A turn that produced real thinking but no text and no tool call is a truncated reply (observed:
    // upstream stops right after thinking). Surface it as `thinking_only_retry` instead of a silent `stop`,
    // so the engine can continue the turn. Same handling as a fully empty turn (no failover).
    const thinkingOnlyTurn = !hasVisibleOutput && !hasEmittedToolCall && sawRealThinking;
    if (!hasVisibleOutput && (thinkingOnlyTurn || (!sawRealThinking && (!finalMetrics || finalMetrics.outputTokens <= 0)))) {
      console.warn(
        JSON.stringify({
          event: thinkingOnlyTurn ? "thinking_only_turn" : "empty_upstream_turn",
          slotId,
          hasUsage: proto.hasUsage(),
          outputTokens: finalMetrics?.outputTokens ?? 0,
          sawRealThinking,
          via: via ?? "upstream",
        }),
      );
      let reclaimedPrimaryOnEmpty = false;
      if (allowParkWs && recvBuf.length === 0 && !drainManager.isDeferredGraceClose() && warmPool.isPrimarySharedWs(slotId, ws)) {
        detachTurnWsListeners();
        endActiveWsOnce();
        reclaimedPrimaryOnEmpty = warmPool.releaseUntouchedWs(slotId, ws);
      }
      wsParked = reclaimedPrimaryOnEmpty;
      ended = true;
      push({
        type: "__error",
        error: thinkingOnlyTurn
          ? new GatewayError(
              "AWS Quick stopped after thinking without producing text or tool calls.",
              502,
              "thinking_only_retry",
            )
          : new GatewayError(
              "AWS Quick returned an empty response with no text, tool calls, or usage.",
              502,
              "empty_response",
            ),
      });
      if (!reclaimedPrimaryOnEmpty) {
        drainManager.safeCloseWs();
      }
      return;
    }
    if (pendingLateRoutingCorrection) {
      const corrected = pendingLateRoutingCorrection;
      pendingLateRoutingCorrection = null;
      push({
        type: "thinking",
        text: `\n[AWS Quick] actual_routed=${corrected}\n`,
        lateRoutingCorrection: true,
        actualRoutedModel: corrected,
      });
    }
    if (completedStreamToolCalls.length > 0) {
      emittedToolCalls = completedStreamToolCalls.map((tc) => {
        const matchedTool = turn.tools.find((t) => t.name === tc.name || t.wireName === tc.name);
        return { id: tc.id, name: matchedTool?.name || tc.name, args: tc.argsObject ?? tc.argumentsJson };
      });
      stopReason = "tool_calls";
    }
    flushAggregatedTurnUsage();
    let parkedForReuse = false;
    const effectiveFinishThreadId = frameGuard.getEffectiveFinishThreadId(realThreadId);
    const defaultWindow = 1_000_000;
    const effectiveContextWindow = proto.getMaxContextWindow() > 0 ? proto.getMaxContextWindow() : defaultWindow;
    const nearUpstreamContextLimit =
      proto.getMaxContextPercent() >= 80 ||
      proto.getMaxTotalTokens() >= Math.floor(effectiveContextWindow * 0.8);
    const cloudWorkspaceHijacked =
      turn.tools.length > 0 &&
      turn.toolChoice !== "none" &&
      completedStreamToolCalls.length === 0 &&
      (/qw-file:\/\/workspace\//i.test(assistantOutputText) ||
        isLikelyCloudToolHijackReply(assistantOutputText) ||
        isLikelySoftRefusal(assistantOutputText));
    const hasUnparsedNonStreamBareFence =
      !turn.stream &&
      turn.tools.length > 0 &&
      turn.toolChoice !== "none" &&
      completedStreamToolCalls.length === 0 &&
      /(?:^|\n)[`~]{3,}[ \t]*\n[ \t]*<tool_call>[\s\S]*?<\/tool_call>[ \t]*\n[`~]{3,}[ \t]*$/i.test(
        assistantOutputText.trim(),
      );
    const parkBlockedBy = [
      !turn.currentInputPrefixHash && "noPrefixHash",
      earlyEnd && "earlyEnd",
      piiRedactor.didRedact() && "piiRedacted",
      trimmedParallelToolCalls && "trimmedParallelToolCalls",
      hasUnparsedNonStreamBareFence && "unparsedBareFence",
      !(completedStreamToolCalls.length > 0 || !isLikelySoftRefusal(assistantOutputText)) && "softRefusal",
      cloudWorkspaceHijacked && "cloudWorkspaceHijacked",
      nearUpstreamContextLimit && "nearUpstreamContextLimit",
      intermediateChunkChars > 96 && "intermediateChunkChars",
      intermediateChunkCloudToolUsed && "intermediateChunkCloudToolUsed",
    ].filter(Boolean);
    if (parkBlockedBy.length > 0) {
      console.info(
        JSON.stringify({
          event: "park_skipped",
          slotId,
          blockedBy: parkBlockedBy,
          maxContextPercent: proto.getMaxContextPercent(),
          maxTotalTokens: proto.getMaxTotalTokens(),
          contextWindow: proto.getMaxContextWindow(),
          intermediateChunkChars,
          totalChunks,
        }),
      );
    }
    // When `parallel_tool_calls: false` / `disable_parallel_tool_use: true` trimmed extra tool calls,
    // skip parking this thread so Turn 2 replays the exact single-tool history instead of diverging
    // from the upstream thread (which still remembers attempting the dropped parallel tool call).
    if (
      turn.currentInputPrefixHash &&
      !earlyEnd &&
      !piiRedactor.didRedact() &&
      !trimmedParallelToolCalls &&
      !salvagedNativeToolCall &&
      !hasUnparsedNonStreamBareFence &&
      (completedStreamToolCalls.length > 0 || !isLikelySoftRefusal(assistantOutputText)) &&
      !cloudWorkspaceHijacked &&
      !nearUpstreamContextLimit &&
      intermediateChunkChars <= 96 &&
      !intermediateChunkCloudToolUsed
    ) {
      const rawNextHashes: string[] = [];
      if (stopReason === "stop" && assistantOutputText.trim().length > 0) {
        rawNextHashes.push(extendHashWithAssistantTurn(turn.currentInputPrefixHash, assistantOutputText));
      } else if (stopReason === "tool_calls" && emittedToolCalls.length > 0) {
        rawNextHashes.push(
          extendHashWithAssistantTurn(turn.currentInputPrefixHash, assistantOutputText, emittedToolCalls),
        );
        const finalSegments =
          currentTextSegment.length > 0
            ? [...assistantTextSegments, currentTextSegment]
            : assistantTextSegments;
        if (finalSegments.length >= 2) {
          // Anthropic joins multiple text blocks around tool_use with `\n`; OpenAI Responses trims each item then joins with `\n`.
          rawNextHashes.push(
            extendHashWithAssistantTurn(turn.currentInputPrefixHash, finalSegments.join("\n"), emittedToolCalls),
          );
          const trimmedJoined = finalSegments
            .map((s) => s.trim())
            .filter(Boolean)
            .join("\n");
          if (trimmedJoined) {
            rawNextHashes.push(
              extendHashWithAssistantTurn(turn.currentInputPrefixHash, trimmedJoined, emittedToolCalls),
            );
          }
        }
        if (assistantOutputText.trim().length > 0) {
          rawNextHashes.push(extendHashWithAssistantTurn(turn.currentInputPrefixHash, "", emittedToolCalls));
        }
      }
      const nextHashes = [...new Set(rawNextHashes)];
      if (nextHashes.length > 0) {
        params.onTurnCompleted?.(nextHashes, {
          emittedToolCallsCount: emittedToolCalls.length,
          responseText: assistantOutputText,
          ...(mergedThreadAttachmentRefs.length > 0 ? { attachmentRefs: mergedThreadAttachmentRefs } : {}),
        });
        detachTurnWsListeners();
        const canCleanlyParkWs = allowParkWs && recvBuf.length === 0;
        if (!params.allowTaskStreamScope) {
          if (canCleanlyParkWs) {
            endActiveWsOnce();
          }
          // Guard `editKey` registration against theoretical shared-API-key Turn-1 collisions:
          // only enable native `edit_message` Retry/Edit when the caller supplies a high-entropy explicit
          // session identifier (`hdr_`/`pck_`/`meta_`/`usr_`, excluding implicit `anc_` and weak `hdrw_`/`pckw_`/`metaw_`/`usrw_`)
          // OR the conversation already spans >= 2 completed prior assistant turns.
          const hasExplicitSessionKey =
            Boolean(turn.conversationKey) && !/(?:^|:)(?:anc|hdrw|pckw|metaw|usrw)_/.test(turn.conversationKey!);
          const allowEditKey = hasExplicitSessionKey || (turn.priorAssistantTurns ?? 0) >= 2;
          const systemPromptTag = computeWarmSystemPromptTag(
            turn.systemPromptStable,
            turn.systemPrompt,
            turn.structuredOutputPrompt,
            turn.systemPromptInitialMid,
          );
          const threadHasAttachments = Boolean(hasThreadAttachments || attachments.length > 0);
          const turnHasFilesOrImages = Boolean(
            (turn.files && turn.files.length > 0) ||
              turn.images.length > 0 ||
              (turn.incrementalUserText || turn.fullTranscriptText).includes("[DOCUMENT]\n"),
          );
          parkedForReuse = warmPool.park({
            scope: turn.scope,
            conversationKey: turn.conversationKey,
            slotId,
            isIncognito,
            ...(chatAgentId ? { chatAgentId } : {}),
            ...(warmGeneration !== undefined ? { expectedGeneration: warmGeneration } : {}),
            systemPromptTag,
            prefixHashes: nextHashes,
            // Never register `editKey` on attachment/file/image-bearing threads so another caller sharing
            // the same sub-key cannot branch onto a cloud workspace containing uploaded or attached files.
            ...(totalChunks === 1 &&
              lastSentMessageId &&
              turn.priorPrefixHash &&
              !isInternalHelperCall &&
              allowEditKey &&
              !threadHasAttachments &&
              !turnHasFilesOrImages
              ? { editPrefixHash: turn.priorPrefixHash, lastUserMessageId: lastSentMessageId }
              : {}),
            threadId: effectiveFinishThreadId,
            rootThreadId: frameGuard.getEffectiveRootThreadId(),
            priority: isWarmIncremental || turn.estimatedInputTokens >= 1_500 ? 2 : 1,
            ...(threadHasAttachments ? { hasAttachments: true } : {}),
            ...(mergedThreadAttachmentRefs.length > 0 ? { attachmentRefs: mergedThreadAttachmentRefs } : {}),
            ...(canCleanlyParkWs
              ? {
                ws,
                outpostId,
                encodeFrame,
                sharedHandleMeta: {
                  decodeFrame,
                  surfaceType,
                  appVersion,
                  surfaceName,
                  ...(actorArn ? { actorArn } : {}),
                },
                apiKey,
                proxyUrl,
                lastAckSeq: proto.getLastAckSequence(),
              }
              : {}),
          });
        }
      }
    }
    let reclaimedPrimary = false;
    if (!parkedForReuse && !drainManager.isDeferredGraceClose() && allowParkWs && recvBuf.length === 0 && warmPool.isPrimarySharedWs(slotId, ws)) {
      detachTurnWsListeners();
      endActiveWsOnce();
      reclaimedPrimary = warmPool.releaseUntouchedWs(slotId, ws);
    }
    wsParked = parkedForReuse || reclaimedPrimary;
    ended = true;
    push({ type: "done", stopReason });
    if (!parkedForReuse && !reclaimedPrimary && !drainManager.isDeferredGraceClose()) {
      drainManager.safeCloseWs();
    }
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
  const rawThinkingObj =
    turn.rawBody?.thinking && typeof turn.rawBody.thinking === "object"
      ? (turn.rawBody.thinking as { type?: unknown; budget_tokens?: unknown })
      : undefined;
  const rawReasoningObj =
    turn.rawBody?.reasoning && typeof turn.rawBody.reasoning === "object"
      ? (turn.rawBody.reasoning as { effort?: unknown })
      : undefined;
  const rawOutputCfgObj =
    turn.rawBody?.output_config && typeof turn.rawBody.output_config === "object"
      ? (turn.rawBody.output_config as { effort?: unknown })
      : undefined;
  const isOffToken = (v: unknown): boolean => {
    if (typeof v !== "string") return false;
    const k = v.trim().toLowerCase();
    return k === "none" || k === "off" || k === "disabled" || k === "false";
  };
  const hasClientToolsForEffort = turn.tools.length > 0 && turn.toolChoice !== "none";
  const effectiveWireThinkingEffort =
    resolveEffectiveThinkingEffort({
      agentMode: selection.agentMode,
      thinkingEffort: selection.thinkingEffort,
      explicitThinkingEffort: selection.explicitThinkingEffort,
      hasClientTools: hasClientToolsForEffort,
      isFinal: true,
      isInternalRephraseCall: isInternalHelperCall,
      rawBody: turn.rawBody,
      requestedModel: turn.requestedModel,
      canonicalModel: selection.model,
    }) || selection.thinkingEffort || "off";
  const explicitThinkingDisabled =
    isOffToken(rawThinkingObj?.type) ||
    (typeof rawThinkingObj?.budget_tokens === "number" && rawThinkingObj.budget_tokens <= 0) ||
    turn.rawBody?.thinking === false ||
    turn.rawBody?.reasoning === false ||
    turn.rawBody?.reasoning === null ||
    turn.rawBody?.enable_thinking === false ||
    isOffToken(turn.rawBody?.reasoning_effort) ||
    isOffToken(turn.rawBody?.effort) ||
    isOffToken(rawReasoningObj?.effort) ||
    isOffToken(rawOutputCfgObj?.effort) ||
    /(?:\[effort=off\]|\(off\)|-off)$/i.test(turn.requestedModel.trim()) ||
    Boolean(selection.explicitThinkingEffort && selection.thinkingEffort === "off");
  const suppressDownstreamThinking =
    routedThinkingMode !== "always" && explicitThinkingDisabled;
  const canEmitRoutedThinking = (hasRealThinkingDelta = false) =>
    !suppressRoutedHeader &&
    !isInternalHelperCall &&
    routedThinkingMode !== "false" &&
    (routedThinkingMode === "always" ||
      (!suppressDownstreamThinking && hasRealThinkingDelta)) &&
    !emittedRoutedModel &&
    !hasEmittedText;
  const formatRoutedHeaderLine = (modelName?: string, isExact = true) => {
    const routedPart = modelName
      ? (isExact ? ` · routed=${modelName}` : ` · routed≈${modelName}`)
      : "";
    const leadSep = prependThinkingRetrySeparator ? "\n\n" : "";
    return `${leadSep}[AWS Quick] mode=${selection.agentMode} · effort=${effectiveWireThinkingEffort}${routedPart}\n`;
  };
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
    effectiveWireThinkingEffort === "max"
      ? 120_000
      : effectiveWireThinkingEffort === "high"
        ? 60_000
        : 20_000;
  const postUsageQuietMs =
    postUsageQuietOverride > 0
      ? postUsageQuietOverride
      : params.allowTaskStreamScope && effortQuietMs >= 60_000
        ? 300_000
        : effortQuietMs;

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
          const u = payload.user as Record<string, unknown> | undefined;
          if (u && typeof u === "object") {
            const connIdentity: UpstreamAccountIdentity = {
              ...(typeof u.email === "string" && u.email.trim() ? { email: u.email.trim() } : {}),
              ...(typeof u.name === "string" && u.name.trim() ? { name: u.name.trim() } : {}),
              ...(typeof u.aws_account_id === "string" && u.aws_account_id.trim()
                ? { accountId: u.aws_account_id.trim() }
                : {}),
            };
            if (connIdentity.email || connIdentity.name || connIdentity.accountId) {
              piiRedactor.updateIdentity(connIdentity);
              onConnectedIdentity?.(connIdentity);
              if (oauthClientId) {
                cacheOAuthUserIdentity(oauthClientId, connIdentity);
              }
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

      const isToolLifecycleEvent =
        evType === "tool_start" ||
        evType === "tool_call" ||
        evType === "tool_arguments" ||
        evType === "tool_progress" ||
        evType === "tool_result" ||
        evType === "tool_error";
      if (advancingChunk && isToolLifecycleEvent) {
        const interToolName =
          typeof payload.tool_name === "string"
            ? payload.tool_name
            : typeof payload.name === "string"
              ? payload.name
              : undefined;
        const interDecision = cloudToolGuard.onIntermediateChunkTool(interToolName);
        if (interDecision.action === "block") {
          abortForCloudToolBlocked(
            createCloudToolBlockedError({
              toolName: interDecision.toolName,
              reason: interDecision.reason,
              reasonKind: interDecision.reasonKind,
              retryablePlainChat: false,
            }),
          );
          return;
        }
      }
      if (advancingChunk && evType !== "error" && evType !== "guardrail_blocked" && evType !== "guardrail_intervention") continue;
      if (activeChunkIndex < totalChunks - 1) {
        const curIdx = activeChunkIndex;
        if (evType === "message_complete") {
          const chunkReply = intermediateChunkTextBuf;
          intermediateChunkTextBuf = "";
          if (chunkReply && isPseudo200UsageLimitText(chunkReply)) {
            abortPseudo200QuotaLimit();
            return;
          }
          if (chunkReply && isPseudo200ContentFilterText(chunkReply)) {
            abortPseudo200ContentFilter(false);
            return;
          }
          advanceIntermediateChunk(curIdx);
          continue;
        } else if (evType === "stream_ended" || evType === "turn_aborted" || evType === "session_end") {
          clearAllStreamTimers();
          ended = true;
          push({ type: "__error", error: new GatewayError(`AWS Quick terminated mid-chunk upload (${evType})`, 502, "upstream_error") });
          safeCloseRawWs(ws);
          return;
        } else if (evType === "text_delta" || evType === "thinking_delta" || isToolLifecycleEvent) {
          touchIdleTimer();
          if (checkCumulativeNoOutputCap()) return;
          if (evType === "text_delta") {
            const deltaText = String(payload.delta || "");
            intermediateChunkChars += deltaText.trim().length;
            if (deltaText && intermediateChunkTextBuf.length < 512) {
              intermediateChunkTextBuf += deltaText.slice(0, 512 - intermediateChunkTextBuf.length);
            }
          } else if (isToolLifecycleEvent) {
            intermediateChunkCloudToolUsed = true;
            const interToolName =
              typeof payload.tool_name === "string"
                ? payload.tool_name
                : typeof payload.name === "string"
                  ? payload.name
                  : undefined;
            const interDecision = cloudToolGuard.onIntermediateChunkTool(interToolName);
            if (interDecision.action === "block") {
              abortForCloudToolBlocked(
                createCloudToolBlockedError({
                  toolName: interDecision.toolName,
                  reason: interDecision.reason,
                  reasonKind: interDecision.reasonKind,
                  retryablePlainChat: false,
                }),
              );
              return;
            }
          }
          if (postUsageTimer) {
            clearPostUsageTimer();
            postUsageTimer = setTimeout(() => advanceIntermediateChunk(curIdx), 45_000);
            postUsageTimer.unref?.();
          }
          continue;
        } else if (evType === "turn_usage") {
          touchIdleTimer();
          if (checkCumulativeNoOutputCap()) return;
          clearPostUsageTimer();
          postUsageTimer = setTimeout(() => advanceIntermediateChunk(curIdx), 45_000);
          postUsageTimer.unref?.();
          continue;
        } else if (evType !== "error" && evType !== "guardrail_blocked" && evType !== "guardrail_intervention") {
          continue;
        }
      }

      const rearmPostUsageIfNeeded = () => {
        if (proto.hasUsage() && !proto.hasActiveCloudTools()) {
          clearPostUsageTimer();
          const usageThreadId = String(ev.thread_id || threadId);
          postUsageTimer = setTimeout(() => finalizeTurn(usageThreadId, false, false, "post_usage_timeout_20s"), postUsageQuietMs);
          postUsageTimer.unref?.();
        }
      };

      frameGuard.adoptPayloadKernelThreadId(payload);

      // Task lane (`task_stream`) reasons server-side first and only then bursts the thinking block, so the
      // client sees nothing for 30s+. `task_started` proves upstream accepted the turn (pseudo-200 quota/filter
      // text only ever arrives as `text_delta`), so the real mode/effort/routed header can go out immediately.
      // Guarded (hijack/soft-refusal) turns keep the deferred path so transparent retries stay clean.
      if (
        evType === "task_started" &&
        params.allowTaskStreamScope &&
        !leadGuard.isPostGuardActive() &&
        canEmitRoutedThinking()
      ) {
        emittedRoutedModel = true;
        emittedRoutedModelName = observedModelHint || undefined;
        emittedRoutedExact = false;
        emittedRoutedThinkingToClient = true;
        push({ type: "thinking", text: formatRoutedHeaderLine(observedModelHint, false) });
        continue;
      }

      if (evType === "message_start" || evType === "text_complete") {
        touchIdleTimer();
        continue;
      }
      if (evType === "thinking_start") {
        clearPostUsageTimer();
        touchIdleTimer();
        if (checkCumulativeNoOutputCap()) return;
        proto.onThinkingStart();
        rearmPostUsageIfNeeded();
        continue;
      }
      if (evType === "thinking_complete") {
        clearPostUsageTimer();
        thinkingOnlyStartedAt = 0;
        touchIdleTimer();
        if (checkCumulativeNoOutputCap()) return;
        flushPiiThinkingTail();
        proto.onThinkingComplete();
        rearmPostUsageIfNeeded();
        continue;
      }
      if (evType === "tool_start" || evType === "tool_call") {
        clearPostUsageTimer();
        thinkingOnlyStartedAt = 0;
        touchIdleTimer();
        if (checkCumulativeNoOutputCap()) return;
        const cloudToolName =
          typeof payload.tool_name === "string" && payload.tool_name.trim()
            ? payload.tool_name.trim()
            : typeof payload.name === "string" && payload.name.trim()
              ? payload.name.trim()
              : undefined;
        const emittedTextChars = assistantOutputText.length + leadGuard.getBufferedLength();
        // On streaming `smart`/`balanced` turns (0ms direct streaming, no downstream text holdback),
        // only abort with `cloud_tool_hijack` while `!hasEmittedText` so `engine.ts` is ALWAYS
        // guaranteed to catch it via `fast_cloud_hijack_retry` and NEVER leak raw `cloud_tool_hijack`
        // errors mid-stream to the client.
        const canEarlyStopCloudTool =
          leadGuard.isHijackGuardActive() ||
          (guardCloudToolStartEarlyStop && (!turn.stream ? emittedTextChars <= 8_192 : !hasEmittedText)) ||
          (Boolean(guardSandboxHijackWithAttachments) &&
            !isCloudAttachmentReadTool(cloudToolName) &&
            (!turn.stream ? emittedTextChars <= 8_192 : !hasEmittedText));
        const isSalvageCandidate = Boolean(allowNativeToolSalvage && toolFilter?.canSalvageNativeTool(cloudToolName));
        if (
          !hasEmittedToolCall &&
          isCloudLocalHijackTool(cloudToolName) &&
          !isSalvageCandidate &&
          canEarlyStopCloudTool
        ) {
          abortForCloudToolHijack(
            `AWS Quick ${selection.agentMode} mode invoked cloud tool '${cloudToolName}' instead of client <tool_call>.`,
          );
          return;
        }
        const startedToolId =
          typeof payload.tool_id === "string" && payload.tool_id.trim()
            ? payload.tool_id.trim()
            : undefined;
        const inlineArgs =
          payload.arguments !== undefined
            ? payload.arguments
            : payload.input !== undefined
              ? payload.input
              : payload.parameters;
        const startDecision = cloudToolGuard.onToolStart(startedToolId, cloudToolName, {
          canSalvageNativeTool: isSalvageCandidate,
          inlineArgs,
        });
        if (startDecision.action === "block") {
          const canRetryBlockedToolAsHijack =
            Boolean(startDecision.retryableClientToolHijack) &&
            !hasEmittedToolCall &&
            !isSalvageCandidate &&
            (canEarlyStopCloudTool ||
              (Boolean(guardSandboxHijackWithAttachments) &&
                (!turn.stream ? emittedTextChars <= 8_192 : !hasEmittedText)));
          if (canRetryBlockedToolAsHijack) {
            abortForCloudToolHijack(
              `AWS Quick ${selection.agentMode} mode invoked cloud tool '${startDecision.toolName}' instead of client <tool_call>.`,
            );
            return;
          }
          abortForCloudToolBlocked(
            createCloudToolBlockedError({
              toolName: startDecision.toolName,
              reason: startDecision.reason,
              reasonKind: startDecision.reasonKind,
              retryablePlainChat: startDecision.retryablePlainChat && (!hasEmittedText || !turn.stream),
            }),
          );
          return;
        }
        proto.onCloudToolStart(startedToolId, cloudToolName);
        nativeToolTracker.registerStart(
          startedToolId,
          cloudToolName,
          isSalvageCandidate,
        );
        const hasNonEmptyInlineArgs =
          inlineArgs !== undefined &&
          inlineArgs !== null &&
          !(
            typeof inlineArgs === "object" &&
            !Array.isArray(inlineArgs) &&
            Object.keys(inlineArgs as Record<string, unknown>).length === 0
          ) &&
          !(typeof inlineArgs === "string" && !inlineArgs.trim());
        // If `tool_start` (with non-empty inline args) or `tool_call` carried inline arguments
        // for a salvageable client tool, salvage immediately (and if salvage fails, fail closed
        // via CloudToolGuard instead of silently continuing).
        if (
          isSalvageCandidate &&
          toolFilter &&
          (hasNonEmptyInlineArgs || (evType === "tool_call" && inlineArgs !== undefined)) &&
          !ended
        ) {
          const cand = nativeToolTracker.resolveArgumentsCandidate(payload);
          if (cand.name && toolFilter.canSalvageNativeTool(cand.name)) {
            const salvagedEvents = toolFilter.salvageNativeToolCall(cand.name, cand.rawArgs, cand.id);
            if (salvagedEvents && salvagedEvents.length > 0) {
              const pendingLeadText = toolFilter.flushPendingText();
              if (pendingLeadText) {
                const cleanLead = uiTagSanitizer.feed(pendingLeadText);
                if (cleanLead && emitGuardedText(cleanLead)) return;
                if (ended) return;
              }
              salvagedNativeToolCall = true;
              onRecoveryEvent?.("native_tool_salvage");
              nativeToolTracker.markSalvaged(cand.entryKey);
              cloudToolGuard.markSalvaged(startedToolId || cand.id);
              consecutiveEmptyContinuations = 0;
              const emitRoutedForSalvage = () => {
                if (canEmitRoutedThinking()) {
                  if (resolvedModelId) emitOrDeferRoutedThinking(resolvedModelId, true);
                  else if (observedModelHint) emitOrDeferRoutedThinking(observedModelHint, false);
                  else emitOrDeferRoutedThinking(undefined, false);
                }
              };
              emitStreamingToolEvents(salvagedEvents, emitRoutedForSalvage);
              if (ended) return;
              if (ws.readyState === WebSocket.OPEN) {
                drainManager.stopGenerationAndCleanup(150, warmPool.isPrimarySharedWs(slotId, ws));
              }
              finalizeTurn(String(ev.thread_id || threadId), false);
              return;
            }
          }
          const inlineDecision = cloudToolGuard.onToolArguments(startedToolId, cloudToolName, inlineArgs, {
            salvageAttemptedFailed: true,
          });
          if (inlineDecision.action === "block") {
            abortForCloudToolBlocked(
              createCloudToolBlockedError({
                toolName: inlineDecision.toolName,
                reason: inlineDecision.reason,
                reasonKind: inlineDecision.reasonKind,
                retryablePlainChat: false,
              }),
            );
            return;
          }
        }
        continue;
      }
      if (evType === "tool_progress" || evType === "tool_arguments") {
        clearPostUsageTimer();
        thinkingOnlyStartedAt = 0;
        touchIdleTimer();
        if (checkCumulativeNoOutputCap()) return;
        if (evType === "tool_arguments" && !ended) {
          const rawPayloadToolId =
            typeof payload.tool_id === "string" && payload.tool_id.trim()
              ? payload.tool_id.trim()
              : undefined;
          const rawPayloadToolName =
            typeof payload.tool_name === "string" && payload.tool_name.trim()
              ? payload.tool_name.trim()
              : typeof payload.name === "string" && payload.name.trim()
                ? payload.name.trim()
                : undefined;
          const rawPayloadArgs =
            payload.arguments !== undefined
              ? payload.arguments
              : payload.input !== undefined
                ? payload.input
                : payload.parameters;
          const cand = nativeToolTracker.resolveArgumentsCandidate(payload);
          let salvageAttemptedFailed = false;
          if (allowNativeToolSalvage && toolFilter && cand.name && toolFilter.canSalvageNativeTool(cand.name)) {
            const salvagedEvents = toolFilter.salvageNativeToolCall(cand.name, cand.rawArgs, cand.id);
            if (salvagedEvents && salvagedEvents.length > 0) {
              // Flush any plain pending text fragment BEFORE emitting the salvaged tool call so
              // `stop_sequence` matching occurs cleanly before tool emission and never double-stops later.
              const pendingLeadText = toolFilter.flushPendingText();
              if (pendingLeadText) {
                const cleanLead = uiTagSanitizer.feed(pendingLeadText);
                if (cleanLead && emitGuardedText(cleanLead)) return;
                if (ended) return;
              }
              salvagedNativeToolCall = true;
              onRecoveryEvent?.("native_tool_salvage");
              nativeToolTracker.markSalvaged(cand.entryKey);
              cloudToolGuard.markSalvaged(rawPayloadToolId || cand.id);
              consecutiveEmptyContinuations = 0;
              const emitRoutedForSalvage = () => {
                if (canEmitRoutedThinking()) {
                  if (resolvedModelId) emitOrDeferRoutedThinking(resolvedModelId, true);
                  else if (observedModelHint) emitOrDeferRoutedThinking(observedModelHint, false);
                  else emitOrDeferRoutedThinking(undefined, false);
                }
              };
              emitStreamingToolEvents(salvagedEvents, emitRoutedForSalvage);
              if (ended) return;
              if (ws.readyState === WebSocket.OPEN) {
                drainManager.stopGenerationAndCleanup(150, warmPool.isPrimarySharedWs(slotId, ws));
              }
              // Pass `allowParkWs = false`: `stopGenerationAndCleanup` exclusively owns
              // draining `turn_aborted` and reclaiming the Primary Shared WS (or closing a dedicated WS).
              finalizeTurn(String(ev.thread_id || threadId), false, false, "tool_salvage_stop_generation");
              return;
            }
            salvageAttemptedFailed = true;
          }
          const argsDecision = cloudToolGuard.onToolArguments(rawPayloadToolId, rawPayloadToolName, rawPayloadArgs, {
            salvageAttemptedFailed,
          });
          if (argsDecision.action === "block") {
            const emittedTextChars = assistantOutputText.length + leadGuard.getBufferedLength();
            if (
              argsDecision.retryableClientToolHijack === true &&
              Boolean(guardSandboxHijackWithAttachments) &&
              !hasEmittedToolCall &&
              (!turn.stream ? emittedTextChars <= 8_192 : !hasEmittedText)
            ) {
              abortForCloudToolHijack(
                `AWS Quick ${selection.agentMode} mode invoked cloud tool '${argsDecision.toolName}' on local path instead of client <tool_call>.`,
              );
              return;
            }
            abortForCloudToolBlocked(
              createCloudToolBlockedError({
                toolName: argsDecision.toolName,
                reason: argsDecision.reason,
                reasonKind: argsDecision.reasonKind,
                retryablePlainChat: false,
              }),
            );
            return;
          }
        }
        continue;
      }
      if (evType === "tool_result" || evType === "tool_error") {
        clearPostUsageTimer();
        thinkingOnlyStartedAt = 0;
        touchIdleTimer();
        if (checkCumulativeNoOutputCap()) return;
        const rawPayloadToolId =
          typeof payload.tool_id === "string" && payload.tool_id.trim()
            ? payload.tool_id.trim()
            : undefined;
        const rawPayloadToolName =
          typeof payload.tool_name === "string" && payload.tool_name.trim()
            ? payload.tool_name.trim()
            : typeof payload.name === "string" && payload.name.trim()
              ? payload.name.trim()
              : undefined;
        const { payloadToolId, finishedToolName, wasSalvageCandidate } = nativeToolTracker.finishTool(payload);
        if (
          !salvagedNativeToolCall &&
          !hasEmittedToolCall &&
          (isCloudLocalHijackTool(finishedToolName) || wasSalvageCandidate) &&
          (leadGuard.isHijackGuardActive() || (guardCloudToolStartEarlyStop && !hasEmittedText))
        ) {
          abortForCloudToolHijack(
            `AWS Quick ${selection.agentMode} mode invoked cloud tool '${finishedToolName}' instead of client <tool_call>.`,
          );
          return;
        }
        const resDecision = cloudToolGuard.onToolResult(rawPayloadToolId, rawPayloadToolName, payload);
        if (resDecision.action === "block") {
          abortForCloudToolBlocked(
            createCloudToolBlockedError({
              toolName: resDecision.toolName,
              reason: resDecision.reason,
              reasonKind: resDecision.reasonKind,
              retryablePlainChat: false,
            }),
          );
          return;
        }
        proto.onCloudToolResult(payloadToolId, finishedToolName);
        rearmPostUsageIfNeeded();
        continue;
      }

      if (evType === "routing_decision") {
        touchIdleTimer();
        const routed = String(payload.resolved_model_id || payload.model_id || payload.model || "");
        if (routed) {
          resolvedModelId = routed;
          proto.setResolvedModel(routed);
          onResolvedModel?.(routed);
          if (canEmitRoutedThinking()) emitOrDeferRoutedThinking(routed, true);
        }
      } else if (evType === "text_delta") {
        clearPostUsageTimer();
        const delta = String(payload.delta || "");
        if (delta) {
          thinkingOnlyStartedAt = 0;
          consecutiveEmptyContinuations = 0;
          cumulativeNoOutputStartedAt = 0;
          touchIdleTimer();
          if (sawRealThinking) {
            flushPiiThinkingTail();
          }
          const emitRoutedIfNeeded = () => {
            if (canEmitRoutedThinking()) {
              if (resolvedModelId) emitOrDeferRoutedThinking(resolvedModelId, true);
              else if (observedModelHint) emitOrDeferRoutedThinking(observedModelHint, false);
              else emitOrDeferRoutedThinking(undefined, false);
            }
          };
          if (toolFilter) {
            const inc = toolFilter.feedIncremental(delta);
            // Emit text and streaming tool events in EXACT chronological order so trailing text/newlines
            // after `</tool_call>` never prematurely close an active `tool_use` block before its final delta.
            for (const item of inc.ordered) {
              if (ended) return;
              if (item.kind === "text") {
                const emitText = uiTagSanitizer.feed(item.text);
                if (emitText) {
                  emitRoutedIfNeeded();
                  if (emitGuardedText(emitText)) return;
                }
              } else {
                emitStreamingToolEvents([item], emitRoutedIfNeeded);
              }
            }
          } else {
            const emitText = uiTagSanitizer.feed(delta);
            if (emitText) {
              emitRoutedIfNeeded();
              if (emitGuardedText(emitText)) return;
            }
          }
        }
        if (ended) return;
        rearmPostUsageIfNeeded();
      } else if (evType === "thinking_delta") {
        clearPostUsageTimer();
        const delta = String(payload.delta || "");
        if (delta) {
          touchIdleTimer();
          if (checkCumulativeNoOutputCap()) return;
          if (!thinkingOnlyStartedAt) thinkingOnlyStartedAt = Date.now();
          if (Date.now() - thinkingOnlyStartedAt > maxThinkingOnlyMs) {
            clearAllStreamTimers();
            ended = true;
            push({ type: "__error", error: new GatewayError("AWS Quick thinking stream stalled without producing output.", 504, "timeout_error") });
            safeTerminateRawWs(ws);
            return;
          }
          leadGuard.markUsageLimitChecked();
          if (canEmitRoutedThinking(true)) {
            if (resolvedModelId) emitOrDeferRoutedThinking(resolvedModelId, true);
            else if (observedModelHint) emitOrDeferRoutedThinking(observedModelHint, false);
            else emitOrDeferRoutedThinking(undefined, false);
          }
          const isFirstRealThinking = !sawRealThinking;
          sawRealThinking = true;
          if (!suppressDownstreamThinking) {
            flushPendingRoutedThinking();
          }
          if (applyLeadGuardTextResult(leadGuard.drainPrefixesOnThinking())) return;
          if (!suppressDownstreamThinking) {
            let prefixedDelta =
              isFirstRealThinking && emittedRoutedThinkingToClient && !delta.startsWith("\n")
                ? `\n${delta}`
                : delta;
            if (
              isFirstRealThinking &&
              prependThinkingRetrySeparator &&
              !emittedRoutedThinkingToClient &&
              !prefixedDelta.startsWith("\n")
            ) {
              prefixedDelta = `\n\n${prefixedDelta}`;
            }
            const safeThinking = piiRedactor.feedThinking(prefixedDelta);
            if (safeThinking) {
              push({ type: "thinking", text: safeThinking });
            }
          }
        }
        rearmPostUsageIfNeeded();
      } else if (evType === "turn_usage") {
        touchIdleTimer();
        const inputTokens = Number(payload.input_tokens || 0);
        const outputTokens = Number(payload.output_tokens || 0);
        const cacheReadTokens = Number(payload.cache_read_tokens || 0);
        const cacheWriteTokens = Number(payload.cache_write_tokens || 0);
        const rawTotalTokens = Number(payload.total_tokens || 0);
        const contextWindow = Number(payload.context_window || 0);
        const rawContextPercent = Number(payload.context_percent || 0);
        const served = String(payload.resolved_model_id || payload.served_model_id || "");
        if (served) {
          resolvedModelId = served;
          onResolvedModel?.(served);
          if (canEmitRoutedThinking()) {
            emitOrDeferRoutedThinking(served, true);
          } else if (pendingRoutedThinking && !emittedRoutedThinkingToClient && !emittedRoutedExact) {
            pendingRoutedThinking = formatRoutedHeaderLine(served, true);
            emittedRoutedModelName = served;
            emittedRoutedExact = true;
          } else if (emittedRoutedThinkingToClient && !emittedRoutedExact && emittedRoutedModelName !== served) {
            emittedRoutedModelName = served;
            emittedRoutedExact = true;
            // Defer trailing correction until finalizeTurn() after toolFilter/uiTagSanitizer flush
            // so buffered tail text (e.g. closing ``` fence) or multi-step cloud tool text is never split.
            pendingLateRoutingCorrection = served;
          }
        }
        proto.recordTurnUsage({
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          totalTokens: rawTotalTokens,
          contextWindow,
          contextPercent: rawContextPercent,
          ...(resolvedModelId ? { resolvedModel: resolvedModelId } : {}),
        });
        if (!proto.hasActiveCloudTools() && (hasEmittedText || leadGuard.hasBufferedText() || outputTokens > 0)) {
          clearPostUsageTimer();
          const usageThreadId = String(ev.thread_id || threadId);
          postUsageTimer = setTimeout(() => finalizeTurn(usageThreadId, false, false, "post_usage_timeout_20s"), postUsageQuietMs);
          postUsageTimer.unref?.();
        }
      } else if (evType === "message_complete" || evType === "stream_ended") {
        if (evType === "message_complete" && payload.continuation_expected === true) {
          consecutiveEmptyContinuations += 1;
          if (consecutiveEmptyContinuations <= MAX_EMPTY_CONTINUATIONS_PER_TURN) {
            touchIdleTimer();
            clearPostUsageTimer();
            const contThreadId = String(ev.thread_id || threadId);
            postUsageTimer = setTimeout(() => finalizeTurn(contThreadId, false, false, "continuation_timeout_20s"), 20_000);
            postUsageTimer.unref?.();
            continue;
          }
          finalizeTurn(String(ev.thread_id || threadId), false, false, "max_empty_continuations_exceeded");
          return;
        }
        finalizeTurn(String(ev.thread_id || threadId), evType === "message_complete", false, `upstream_${evType}`);
        return;
      } else if (evType === "turn_aborted" || evType === "session_end") {
        if (hasEmittedText || hasEmittedToolCall || leadGuard.hasBufferedText()) {
          finalizeTurn(String(ev.thread_id || threadId), false, true, `upstream_${evType}`);
        } else {
          clearAllStreamTimers();
          ended = true;
          push({ type: "__error", error: new GatewayError(`AWS Quick ended turn unexpectedly (${evTypeRaw || evType})`, 502, "upstream_error") });
          safeCloseRawWs(ws);
        }
        return;
      } else if (evType === "error" || evType === "guardrail_blocked" || evType === "guardrail_intervention") {
        clearAllStreamTimers();
        ended = true;
        const gatewayErr = redactGatewayErrorMessage(
          buildUpstreamFrameError({
            evTypeRaw,
            evType,
            payload,
            agentMode: selection.agentMode,
          }),
        );
        if (gatewayErr.code === "content_filter") {
          leadGuard.clearContentFilterBuffer();
          pendingRoutedThinking = null;
        }
        push({ type: "__error", error: gatewayErr });
        safeCloseRawWs(ws);
        return;
      }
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
