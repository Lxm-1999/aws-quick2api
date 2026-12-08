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
import {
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
  isPseudo200ContentFilterPrefix,
  stripToolBridgeMetaPreambleParagraphs,
  isPseudo200ContentFilterText,
  isPseudo200UsageLimitPrefix,
  isPseudo200UsageLimitText,
  mapSdkError,
} from "./upstream-errors.js";
import { computeWarmSystemPromptTag, type WarmSessionPool } from "./warm-session-pool.js";

export { parseRoutedModelThinkingMode, type RoutedModelThinkingMode };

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
  isInternalHelperCall: boolean;
  /** Suppresses emitting a second `[AWS Quick] mode=...` routed header on mid-stream retry/failover. */
  suppressRoutedHeader?: boolean;
  /** Prepends `\n\n` before the first real `thinking_delta` on mid-stream retry after earlier thinking chunks. */
  prependThinkingRetrySeparator?: boolean;
  /** Enables early-stop detection + pre-tool text buffering when `fast` mode invokes cloud tools instead of client `<tool_call>`. */
  guardFastCloudToolHijack?: boolean;
  /** Enables early-stop for `smart`/`balanced` if upstream invokes cloud local file tools within the buffered lead window. */
  guardCloudToolStartEarlyStop?: boolean;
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
  onTurnCompleted?: (nextPrefixHashes: string[], meta?: { emittedToolCallsCount?: number; responseText?: string }) => void;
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
    isInternalHelperCall,
    suppressRoutedHeader,
    prependThinkingRetrySeparator,
    guardFastCloudToolHijack,
    guardCloudToolStartEarlyStop,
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
  let effectiveRootThreadId = params.effectiveRootThreadId;
  let activeKernelThreadId = threadId;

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
      safeCloseWs();
    }
  }, (runMaxTimeoutMs || 120_000) + Math.max(0, totalChunks - 1) * 50_000);
  timer.unref?.();

  let pingTimer: NodeJS.Timeout | null = null;
  let postUsageTimer: NodeJS.Timeout | null = null;
  let handshakeTimer: NodeJS.Timeout | null = null;
  let chunkAdvanceTimer: NodeJS.Timeout | null = null;
  let idleTimer: NodeJS.Timeout | null = null;
  let standbyLivenessTimer: NodeJS.Timeout | null = null;
  const idleTimeoutMs = runIdleTimeoutMs > 0 ? runIdleTimeoutMs : 0;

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
  };
  const touchIdleTimer = () => {
    if (!idleTimeoutMs || ended) return;
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      if (!ended) {
        ended = true;
        clearAllStreamTimers();
        push({ type: "__error", error: new GatewayError("AWS Quick stream idle timed out", 504, "timeout_error") });
        try {
          ws.close();
        } catch { }
      }
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };

  let deferredGraceClose = false;
  let deferActiveWsEndToDrain = false;
  const safeCloseWs = () => {
    ws.on("error", () => { });
    try {
      ws.close();
    } catch { }
  };

  const sendStopGenerationAndGracefulCleanup = (nonPrimaryGraceMs: number, isPrimaryShared: boolean) => {
    if (deferredGraceClose) return;
    const assistantMsgId = proto.getAssistantMessageId();
    deferredGraceClose = true;
    ws.off("message", onWsMessage);
    ws.off("error", onWsError);
    ws.off("close", onWsClose);
    const frameBytes = encodeFrame({
      type: "stop_generation",
      payload: {
        ...(assistantMsgId ? { message_id: assistantMsgId } : {}),
        thread_id: activeKernelThreadId || threadId,
      },
    });
    if (isPrimaryShared) {
      try {
        ws.send(frameBytes);
      } catch { }
      // Keep the draining Primary Shared WS counted in `activeWsBySlot` until drain settles
      // so concurrent headroom checks never dial a 6th physical WebSocket during the 2.5s window.
      deferActiveWsEndToDrain = true;
      // Graceful abort drain for Primary Shared WS: wait up to 2.5s for upstream to confirm
      // `turn_aborted` / `message_complete` / `stream_ended` so we can return the shared WS
      // to idle instead of closing it and wiping up to 15 unrelated warm sessions on this slot.
      let drainSettled = false;
      let drainBuf = Buffer.alloc(0);
      const drainAssembler = new ChunkedFrameAssembler();
      const finishDrain = (reclaim: boolean) => {
        if (drainSettled) return;
        drainSettled = true;
        clearTimeout(drainTimer);
        ws.off("message", onDrainMsg);
        ws.off("error", onDrainDead);
        ws.off("close", onDrainDead);
        drainAssembler.clear();
        warmPool.trackActiveWsEnd(slotId);
        if (reclaim && ws.readyState === WebSocket.OPEN && warmPool.releaseUntouchedWs(slotId, ws)) {
          return;
        }
        safeCloseWs();
      };
      const onDrainDead = () => finishDrain(false);
      const onDrainMsg = (data: Buffer) => {
        if (drainSettled) return;
        try {
          drainBuf = appendWsRecvBuf(drainBuf, data);
          const { messages, consumed } = drainEventStream(drainBuf, 0);
          if (consumed > 0) drainBuf = consumed >= drainBuf.length ? EMPTY_RECV_BUF : drainBuf.subarray(consumed);
          for (const esMsg of messages) {
            const decoded = decodeFrame(esMsg);
            if (!decoded || decoded.type === "error") continue;
            const ev = drainAssembler.push(decoded.data);
            if (!ev) continue;
            const et = String(ev.type || "");
            const evTid = typeof ev.thread_id === "string" ? ev.thread_id.trim() : "";
            if (
              evTid &&
              evTid !== threadId &&
              evTid !== activeKernelThreadId &&
              evTid !== effectiveRootThreadId
            ) {
              continue;
            }
            if (et === "turn_aborted" || et === "message_complete" || et === "stream_ended") {
              finishDrain(true);
              return;
            }
          }
        } catch {
          finishDrain(false);
        }
      };
      ws.on("message", onDrainMsg);
      ws.once("error", onDrainDead);
      ws.once("close", onDrainDead);
      const drainTimer = setTimeout(() => finishDrain(false), 2_500);
      drainTimer.unref?.();
    } else {
      ws.on("error", () => { });
      try {
        ws.send(frameBytes, () => {
          const graceClose = setTimeout(() => safeCloseWs(), nonPrimaryGraceMs);
          graceClose.unref?.();
        });
      } catch {
        safeCloseWs();
      }
    }
  };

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
          safeCloseWs();
        }
      } else if (ws.readyState === WebSocket.OPEN && (assistantMsgId || (initialChunkSent && isPrimaryShared))) {
        sendStopGenerationAndGracefulCleanup(350, isPrimaryShared);
      } else {
        safeCloseWs();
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
  let usageLimitPrefixBuf = "";
  let usageLimitChecked = false;
  let contentFilterPrefixBuf = "";
  let contentFilterPrefixChecked = false;
  let resolvedModelId: string | undefined;
  let wsParked = false;
  let lastSentMessageId: string | undefined;
  let pendingRoutedThinking: string | null = null;
  let pendingLateRoutingCorrection: string | null = null;
  let sawRealThinking = false;
  let usageRecordedForTurn = false;
  const routedThinkingMode: RoutedModelThinkingMode = parseRoutedModelThinkingMode(showRoutedModelInThinking);

  const abortPseudo200QuotaLimit = () => {
    clearAllStreamTimers();
    ended = true;
    push({
      type: "__error",
      error: new GatewayError("AWS Quick account reached its usage limit (quota_exhausted).", 402, "quota_exhausted"),
    });
    try {
      ws.close();
    } catch { }
  };

  const buildContentFilterError = (rawDetail = "", isHardGuardrail = false): GatewayError => {
    const detailSuffix = rawDetail ? ` [upstream: ${rawDetail}]` : "";
    const gwErr = new GatewayError(
      `AWS Quick upstream content filter blocked this reply (content_filtered${detailSuffix}). Rephrase or start a new chat. / 上游 AWS Quick 内容安全审核拦截了本次回复${detailSuffix}，请调整措辞或新开会话。`,
      400,
      "content_filter",
    );
    (gwErr as GatewayError & { isHardGuardrail?: boolean }).isHardGuardrail = isHardGuardrail;
    return gwErr;
  };

  const classifyUpstreamErrorFrame = (
    rawCode: string,
    rawReason: string,
    rawText: string,
    isGuardrailEvent = false,
  ): GatewayError | null => {
    const combined = `${rawCode} ${rawReason} ${rawText}`;
    if (/thread.?expired|session.?expired|conversation.?expired|session_stale|stream_interrupted/i.test(combined)) {
      return null;
    }
    // AWS's "soft" built-in check ("That content did not pass our automated check. Try asking again ...") is
    // probabilistic: the identical request usually passes on replay. Only explicit guardrail events/codes are hard.
    const isSoftAutomatedCheck =
      !isGuardrailEvent &&
      !/guardrail/i.test(`${rawCode} ${rawReason}`) &&
      /did not pass our automated check|try asking again/i.test(`${rawReason} ${rawText}`);
    const isHardGuardrail =
      !isSoftAutomatedCheck &&
      (isGuardrailEvent ||
        /^(?:guardrail(?:_blocked|_intervention)?|built_in)$/i.test(rawCode) ||
        /^(?:guardrail(?:_blocked|_intervention)?|built_in)$/i.test(rawReason) ||
        /(?:\b(?:guardrail_blocked|guardrail_intervention|blocked\s+by\s+guardrail|built_in)\b)/i.test(rawText));
    const isFilterErr =
      isHardGuardrail ||
      isSoftAutomatedCheck ||
      /^content_filter(?:ed)?$/i.test(rawCode) ||
      /\bcontent_filter(?:ed)?\b/i.test(rawText);
    if (isFilterErr) {
      const rawDetail = [
        rawCode && !/^content_filter(?:ed)?$/i.test(rawCode) ? rawCode : "",
        rawReason,
        rawText.trim(),
      ]
        .filter(Boolean)
        .join(" | ")
        .slice(0, 180);
      return buildContentFilterError(rawDetail, isHardGuardrail);
    }
    const isValidationErr =
      /^(?:ValidationException|InvalidRequest(?:Exception)?|InvalidParameterValue|BadRequest(?:Exception)?|InputTooLong(?:Exception)?|context_overflow|bad_request|conversation_format|invalid_request)$/i.test(
        rawCode,
      ) ||
      /\b(?:ValidationException|InvalidRequestException|InvalidParameterValue|BadRequestException|InputTooLongException|context_overflow|bad_request|conversation_format)\b|invalid_request(?!_error)/i.test(
        rawText,
      );
    if (isValidationErr) {
      return new GatewayError(
        `AWS Quick validation error${rawCode ? ` (${rawCode})` : ""}: ${rawText || rawCode || "invalid_request"}`,
        400,
        "invalid_request_error",
      );
    }
    return null;
  };

  const abortPseudo200ContentFilter = (allowParkWs = true) => {
    clearAllStreamTimers();
    ended = true;
    contentFilterPrefixBuf = "";
    pendingRoutedThinking = null;
    const gatewayErr = buildContentFilterError("automated check", false);
    push({ type: "__error", error: gatewayErr });
    if (
      allowParkWs &&
      warmPool.isPrimarySharedWs(slotId, ws) &&
      ws.readyState === WebSocket.OPEN &&
      warmPool.releaseUntouchedWs(slotId, ws)
    ) {
      wsParked = true;
    } else {
      safeCloseWs();
    }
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

  let hijackGuardActive = Boolean(guardFastCloudToolHijack);
  let hijackGuardBuf = "";
  const HIJACK_GUARD_MAX_BUFFER_CHARS = 600;
  let softRefusalGuardActive = Boolean(guardSoftRefusal && !guardFastCloudToolHijack);
  let softRefusalGuardBuf = "";
  const SOFT_REFUSAL_GUARD_MAX_BUFFER_CHARS = 560;
  const weightedGuardLen = (text: string): number => {
    let len = 0;
    for (let i = 0; i < text.length; i += 1) {
      const c = text.charCodeAt(i);
      const isCjk =
        (c >= 0x3000 && c <= 0x303f) ||
        (c >= 0x3400 && c <= 0x9fff) ||
        (c >= 0xf900 && c <= 0xfaff) ||
        (c >= 0xff00 && c <= 0xffef);
      len += isCjk ? 3 : 1;
    }
    return len;
  };
  const EARLY_RELEASE_GUARD_SIGNAL_RE =
    /\b(?:i\s+(?:cannot|can't|won't|am\s+unable|don't\s+have\s+access)|sorry,?\s+i\s+(?:cannot|can't|won't|don't)|apolog|refuse|prompt\s+injection|untrusted|impersonat|pretend|disclaimer|harness|workflow\s+client|running\s+in\s+the\s+cloud|cloud\s+session|aws\s+quick|amazon\s+quick|no\s+(?:local\s+|connected\s+)?devices?|unknown\s+tool|list_outposts|folder_list|file_matches|file_read|file_write|file_edit|file_search|ripgrep|shell_exec|web_search|tool_call|function_calls|outposts?)\b|<\/?(?:tool_call|invoke|antml:invoke|function_calls|antml:function_calls)\b|抱歉|我无法|我不能|无法访问|无法直接|无法执行|无法使用|拒绝|安全限制|没有权限|无权限|指令注入|桌面端|本地设备|本地文件夹|云端会话|云端运行|系统偏好/i;
  const stopMatcher =
    turn.stopSequences && turn.stopSequences.length > 0 ? new StopSequenceMatcher(turn.stopSequences) : null;
  const assistantTextSegments: string[] = [];
  let currentTextSegment = "";

  const finalizeStopSequenceMatch = (matched: string): void => {
    if (ended) return;
    clearAllStreamTimers();
    hijackGuardActive = false;
    hijackGuardBuf = "";
    softRefusalGuardActive = false;
    softRefusalGuardBuf = "";
    usageLimitPrefixBuf = "";
    contentFilterPrefixBuf = "";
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
    if (!deferredGraceClose) {
      if (ws.readyState === WebSocket.OPEN) {
        sendStopGenerationAndGracefulCleanup(250, warmPool.isPrimarySharedWs(slotId, ws));
      } else {
        safeCloseWs();
      }
    }
    push({ type: "done", stopReason: "stop_sequence", stopSequence: matched });
  };

  const emitAssistantTextChunk = (chunk: string): boolean => {
    if (!chunk || ended) return ended;
    if (!stopMatcher) {
      hasEmittedText = true;
      assistantOutputText += chunk;
      currentTextSegment += chunk;
      push({ type: "text", text: chunk });
      return false;
    }
    const res = stopMatcher.feed(chunk);
    if (res.emit) {
      hasEmittedText = true;
      assistantOutputText += res.emit;
      currentTextSegment += res.emit;
      push({ type: "text", text: res.emit });
    }
    if (res.matched !== undefined) {
      finalizeStopSequenceMatch(res.matched);
      return true;
    }
    return false;
  };

  const flushStopMatcherTail = (): void => {
    if (!stopMatcher || ended) return;
    const tail = stopMatcher.flush();
    if (tail) {
      hasEmittedText = true;
      assistantOutputText += tail;
      currentTextSegment += tail;
      push({ type: "text", text: tail });
    }
    const matchedAtEof = stopMatcher.getMatched();
    if (matchedAtEof !== undefined) {
      finalizeStopSequenceMatch(matchedAtEof);
    }
  };

  const flushSoftRefusalGuardBuffer = (): boolean => {
    if (!softRefusalGuardActive && !softRefusalGuardBuf) return false;
    softRefusalGuardActive = false;
    if (!softRefusalGuardBuf) return false;
    const flushed = softRefusalGuardBuf;
    softRefusalGuardBuf = "";
    flushPendingRoutedThinking();
    return emitAssistantTextChunk(flushed);
  };

  const abortForSoftRefusal = (reason: string): void => {
    clearAllStreamTimers();
    ended = true;
    hijackGuardActive = false;
    hijackGuardBuf = "";
    softRefusalGuardActive = false;
    softRefusalGuardBuf = "";
    usageLimitPrefixBuf = "";
    contentFilterPrefixBuf = "";
    pendingRoutedThinking = null;
    if (ws.readyState === WebSocket.OPEN) {
      sendStopGenerationAndGracefulCleanup(150, warmPool.isPrimarySharedWs(slotId, ws));
    } else {
      safeCloseWs();
    }
    push({
      type: "__error",
      error: new GatewayError(reason, 502, "soft_refusal_retry"),
    });
  };

  const flushHijackGuardBuffer = (): boolean => {
    if (!hijackGuardActive && !hijackGuardBuf) return false;
    hijackGuardActive = false;
    if (!hijackGuardBuf) return false;
    const flushed = hijackGuardBuf;
    hijackGuardBuf = "";
    flushPendingRoutedThinking();
    return emitAssistantTextChunk(flushed);
  };

  const abortForCloudToolHijack = (reason: string): void => {
    clearAllStreamTimers();
    ended = true;
    hijackGuardActive = false;
    hijackGuardBuf = "";
    softRefusalGuardActive = false;
    softRefusalGuardBuf = "";
    usageLimitPrefixBuf = "";
    contentFilterPrefixBuf = "";
    pendingRoutedThinking = null;
    if (ws.readyState === WebSocket.OPEN) {
      sendStopGenerationAndGracefulCleanup(150, warmPool.isPrimarySharedWs(slotId, ws));
    } else {
      safeCloseWs();
    }
    push({
      type: "__error",
      error: new GatewayError(reason, 502, "cloud_tool_hijack"),
    });
  };

  const emitPostGuardText = (textPart: string): boolean => {
    if (!textPart || ended) return ended;
    if (hijackGuardActive) {
      hijackGuardBuf += textPart;
      if (weightedGuardLen(hijackGuardBuf) >= HIJACK_GUARD_MAX_BUFFER_CHARS) {
        if (isLikelyCloudToolHijackReply(hijackGuardBuf)) {
          abortForCloudToolHijack("AWS Quick fast mode emitted cloud-tool hijack refusal instead of client <tool_call>.");
          return true;
        }
        if (isLikelySoftRefusal(hijackGuardBuf)) {
          abortForSoftRefusal("AWS Quick emitted local-device/identity soft refusal instead of client <tool_call>.");
          return true;
        }
        return flushHijackGuardBuffer();
      }
      const trimmedWeighted = weightedGuardLen(hijackGuardBuf.trim());
      if (
        (trimmedWeighted >= 160 || (/\n/.test(hijackGuardBuf) && trimmedWeighted >= 90)) &&
        (!/[`~]{3}/.test(hijackGuardBuf) || trimmedWeighted >= 220) &&
        !isLikelyCloudToolHijackReply(hijackGuardBuf) &&
        !isLikelySoftRefusal(hijackGuardBuf) &&
        !EARLY_RELEASE_GUARD_SIGNAL_RE.test(hijackGuardBuf)
      ) {
        return flushHijackGuardBuffer();
      }
      return false;
    }
    if (softRefusalGuardActive) {
      softRefusalGuardBuf += textPart;
      if (weightedGuardLen(softRefusalGuardBuf) >= SOFT_REFUSAL_GUARD_MAX_BUFFER_CHARS) {
        if (isLikelySoftRefusal(softRefusalGuardBuf)) {
          abortForSoftRefusal("AWS Quick emitted local-device/identity soft refusal instead of client <tool_call>.");
          return true;
        }
        return flushSoftRefusalGuardBuffer();
      }
      // Fast TTFT release once weighted prose clears threshold (>=160 weighted units, or >=90 with a newline
      // anywhere in the buffered text; fenced code blocks release at >=220 weighted units), with zero refusal/cloud-tool/tool-tag cues.
      const trimmedWeighted = weightedGuardLen(softRefusalGuardBuf.trim());
      if (
        (trimmedWeighted >= 160 || (/\n/.test(softRefusalGuardBuf) && trimmedWeighted >= 90)) &&
        (!/[`~]{3}/.test(softRefusalGuardBuf) || trimmedWeighted >= 220) &&
        !isLikelySoftRefusal(softRefusalGuardBuf) &&
        !EARLY_RELEASE_GUARD_SIGNAL_RE.test(softRefusalGuardBuf)
      ) {
        return flushSoftRefusalGuardBuffer();
      }
      return false;
    }
    flushPendingRoutedThinking();
    return emitAssistantTextChunk(textPart);
  };

  const emitContentFilterGuarded = (textPart: string): boolean => {
    if (!textPart || ended) return ended;
    if (!contentFilterPrefixChecked) {
      contentFilterPrefixBuf += textPart;
      const mightBeBuiltInFilter =
        contentFilterPrefixBuf.length <= 240 &&
        (isPseudo200ContentFilterPrefix(contentFilterPrefixBuf) ||
          isPseudo200ContentFilterText(contentFilterPrefixBuf));
      if (mightBeBuiltInFilter) return false;
      contentFilterPrefixChecked = true;
      const flushed = contentFilterPrefixBuf;
      contentFilterPrefixBuf = "";
      return emitPostGuardText(flushed);
    }
    return emitPostGuardText(textPart);
  };

  const emitGuardedText = (chunk: string): boolean => {
    if (!chunk || ended) return ended;
    if (!usageLimitChecked) {
      usageLimitPrefixBuf += chunk;
      const mightBePseudoLimit =
        usageLimitPrefixBuf.length <= 160 &&
        (isPseudo200UsageLimitPrefix(usageLimitPrefixBuf) || isPseudo200UsageLimitText(usageLimitPrefixBuf));
      if (mightBePseudoLimit) return false;
      usageLimitChecked = true;
      const flushed = usageLimitPrefixBuf;
      usageLimitPrefixBuf = "";
      return emitContentFilterGuarded(flushed);
    }
    return emitContentFilterGuarded(chunk);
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
  const DEFAULT_NATIVE_TOOL_KEY = "__default__";
  const activeNativeTools = new Map<string, { name: string; salvageCandidate: boolean }>();
  let lastActiveNativeToolKey: string | undefined;
  let hasEmittedToolCall = false;
  const MAX_APPROVAL_DENIALS_PER_TURN = 8;
  let approvalDenialsCount = 0;
  const MAX_EMPTY_CONTINUATIONS_PER_TURN = 4;
  let consecutiveEmptyContinuations = 0;

  const consumeApprovalDenialBudget = (kind: string): boolean => {
    onRecoveryEvent?.("approval_auto_denied");
    approvalDenialsCount += 1;
    if (approvalDenialsCount > MAX_APPROVAL_DENIALS_PER_TURN) {
      clearAllStreamTimers();
      ended = true;
      if (ws.readyState === WebSocket.OPEN) {
        sendStopGenerationAndGracefulCleanup(150, warmPool.isPrimarySharedWs(slotId, ws));
      } else {
        safeCloseWs();
      }
      push({
        type: "__error",
        error: new GatewayError(
          `AWS Quick exceeded maximum interactive approval requests (${MAX_APPROVAL_DENIALS_PER_TURN}) in one turn (${kind}).`,
          502,
          "upstream_error",
        ),
      });
      return true;
    }
    return false;
  };

  const flushBufferedTextBeforeToolCall = (): boolean => {
    let droppedMetaPreamble = false;
    if (hijackGuardActive || hijackGuardBuf) {
      if (hijackGuardBuf) {
        const filtered = stripToolBridgeMetaPreambleParagraphs(hijackGuardBuf);
        if (filtered.droppedAny) {
          hijackGuardActive = false;
          hijackGuardBuf = "";
          droppedMetaPreamble = true;
          if (filtered.text) {
            flushPendingRoutedThinking();
            if (emitAssistantTextChunk(filtered.text)) return true;
          }
        } else if (flushHijackGuardBuffer()) {
          return true;
        }
      } else {
        hijackGuardActive = false;
      }
    }
    if (softRefusalGuardActive || softRefusalGuardBuf) {
      if (softRefusalGuardBuf) {
        const filtered = stripToolBridgeMetaPreambleParagraphs(softRefusalGuardBuf);
        if (filtered.droppedAny) {
          softRefusalGuardActive = false;
          softRefusalGuardBuf = "";
          droppedMetaPreamble = true;
          if (filtered.text) {
            flushPendingRoutedThinking();
            if (emitAssistantTextChunk(filtered.text)) return true;
          }
        } else if (flushSoftRefusalGuardBuffer()) {
          return true;
        }
      } else {
        softRefusalGuardActive = false;
      }
    }
    if (usageLimitPrefixBuf || contentFilterPrefixBuf) {
      usageLimitChecked = true;
      contentFilterPrefixChecked = true;
      flushPendingRoutedThinking();
      const rawFlushed = usageLimitPrefixBuf + contentFilterPrefixBuf;
      usageLimitPrefixBuf = "";
      contentFilterPrefixBuf = "";
      const filtered = stripToolBridgeMetaPreambleParagraphs(droppedMetaPreamble ? rawFlushed.trimStart() : rawFlushed);
      if (filtered.text && emitAssistantTextChunk(filtered.text)) return true;
    } else {
      usageLimitChecked = true;
      contentFilterPrefixChecked = true;
      flushPendingRoutedThinking();
    }
    const rawPendingUi = uiTagSanitizer.flush();
    const pendingUi = droppedMetaPreamble ? rawPendingUi.trimStart() : rawPendingUi;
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
        push({ type: "tool_call_delta", index: te.index, id: te.id, argumentsDelta: te.argumentsDelta });
      } else if (te.kind === "tool_call_end") {
        if (!allowedStreamToolIndices.has(te.index)) continue;
        // Streamed deltas are already on the wire verbatim; repaired argsObject cannot fix them.
        // Reject non-strict JSON so stream clients never receive unparseable tool arguments.
        let strictOk = false;
        try {
          const parsed = JSON.parse(te.call.argumentsJson || "{}");
          strictOk = Boolean(parsed) && typeof parsed === "object" && !Array.isArray(parsed);
        } catch {
          strictOk = false;
        }
        if (!strictOk) {
          ended = true;
          push({
            type: "__error",
            error: new GatewayError(
              "AWS Quick produced malformed tool-call arguments mid-stream; aborted to protect client files.",
              502,
              "upstream_truncated_tool_call",
            ),
          });
          safeCloseWs();
          return;
        }
        completedStreamToolCalls.push(te.call);
        push({ type: "tool_call_end", index: te.index, call: te.call });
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
    if (usageLimitPrefixBuf) {
      if (!sawRealThinking && !hasEmittedToolCall && isPseudo200UsageLimitText(usageLimitPrefixBuf)) {
        usageLimitPrefixBuf = "";
        pendingRoutedThinking = null;
        abortPseudo200QuotaLimit();
        return;
      }
      usageLimitChecked = true;
      const flushed = usageLimitPrefixBuf;
      usageLimitPrefixBuf = "";
      contentFilterPrefixBuf = flushed + contentFilterPrefixBuf;
    } else {
      usageLimitChecked = true;
    }
    if (contentFilterPrefixBuf) {
      if (!hasEmittedToolCall && isPseudo200ContentFilterText(contentFilterPrefixBuf)) {
        abortPseudo200ContentFilter(allowParkWs);
        return;
      }
      contentFilterPrefixChecked = true;
      const flushed = contentFilterPrefixBuf;
      contentFilterPrefixBuf = "";
      if (hijackGuardActive) {
        hijackGuardBuf += flushed;
      } else if (softRefusalGuardActive) {
        softRefusalGuardBuf += flushed;
      } else {
        flushPendingRoutedThinking();
        if (emitAssistantTextChunk(flushed)) return;
      }
    } else {
      contentFilterPrefixChecked = true;
      if (!hijackGuardActive && !softRefusalGuardActive) {
        flushPendingRoutedThinking();
      }
    }
    const hadHijackGuardBeforeFlush = hijackGuardActive;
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
      safeCloseWs();
      return;
    }
    const finalOrdered = flushedToolFilter ? flushedToolFilter.ordered : [];
    const hasFinalToolEvents = finalOrdered.some((item) => item.kind !== "text");
    if ((hijackGuardActive || softRefusalGuardActive) && completedStreamToolCalls.length === 0 && !hasFinalToolEvents) {
      let deferredTail = "";
      for (const item of finalOrdered) {
        if (item.kind === "text") {
          const cleanRem = uiTagSanitizer.feed(item.text);
          if (cleanRem) deferredTail += cleanRem;
        }
      }
      const tailText = uiTagSanitizer.flush();
      if (tailText) deferredTail += tailText;
      const combinedGuarded = (hijackGuardActive ? hijackGuardBuf : softRefusalGuardBuf) + deferredTail;
      if (hijackGuardActive && isLikelyCloudToolHijackReply(combinedGuarded)) {
        abortForCloudToolHijack("AWS Quick fast mode emitted cloud-tool hijack refusal instead of client <tool_call>.");
        return;
      }
      if (isLikelySoftRefusal(combinedGuarded)) {
        abortForSoftRefusal("AWS Quick emitted local-device/identity soft refusal instead of client <tool_call>.");
        return;
      }
      if (flushHijackGuardBuffer()) return;
      if (flushSoftRefusalGuardBuffer()) return;
      if (deferredTail && emitAssistantTextChunk(deferredTail)) return;
    } else {
      if (hasFinalToolEvents) {
        if (flushBufferedTextBeforeToolCall()) return;
      } else {
        if (flushHijackGuardBuffer()) return;
        if (flushSoftRefusalGuardBuffer()) return;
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
    flushStopMatcherTail();
    if (ended) return;
    const finalMetrics = proto.buildFinalMetrics();
    const hasVisibleOutput =
      hasEmittedText ||
      assistantOutputText.length > 0 ||
      completedStreamToolCalls.length > 0;
    let unclosedSalvageCandidate: { name: string; salvageCandidate: boolean } | undefined;
    for (const entry of activeNativeTools.values()) {
      if (entry.salvageCandidate) {
        unclosedSalvageCandidate = entry;
        break;
      }
    }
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
    // upstream stops right after thinking). Surface it as `empty_response` instead of a silent `stop`,
    // so the client sees the failure and can retry. Same handling as a fully empty turn (no failover).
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
      if (allowParkWs && !deferredGraceClose && warmPool.isPrimarySharedWs(slotId, ws)) {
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
        safeCloseWs();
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
    const effectiveFinishThreadId = activeKernelThreadId || realThreadId;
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
        });
        ws.off("message", onWsMessage);
        ws.off("error", onWsError);
        ws.off("close", onWsClose);
        if (!params.allowTaskStreamScope) {
          // Guard `editKey` registration against theoretical shared-API-key Turn-1 collisions:
          // only enable native `edit_message` Retry/Edit when the caller supplies an explicit session
          // identifier (`hdr_`/`pck_`/`meta_`/`usr_`, i.e. not implicit first-message `anc_`) OR the
          // conversation already spans >= 2 completed prior assistant turns.
          const hasExplicitSessionKey = Boolean(turn.conversationKey) && !/(?:^|:)anc_/.test(turn.conversationKey!);
          const allowEditKey = hasExplicitSessionKey || (turn.priorAssistantTurns ?? 0) >= 2;
          const systemPromptTag = computeWarmSystemPromptTag(
            turn.systemPromptStable,
            turn.systemPrompt,
            turn.structuredOutputPrompt,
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
            ...(totalChunks === 1 && lastSentMessageId && turn.priorPrefixHash && !isInternalHelperCall && allowEditKey
              ? { editPrefixHash: turn.priorPrefixHash, lastUserMessageId: lastSentMessageId }
              : {}),
            threadId: effectiveFinishThreadId,
            rootThreadId: effectiveRootThreadId,
            priority: isWarmIncremental || turn.estimatedInputTokens >= 1_500 ? 2 : 1,
            ...(hasThreadAttachments || attachments.length > 0 ? { hasAttachments: true } : {}),
            ...(allowParkWs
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
    if (!parkedForReuse && !deferredGraceClose && allowParkWs && warmPool.isPrimarySharedWs(slotId, ws)) {
      reclaimedPrimary = warmPool.releaseUntouchedWs(slotId, ws);
    }
    wsParked = parkedForReuse || reclaimedPrimary;
    ended = true;
    push({ type: "done", stopReason });
    if (!parkedForReuse && !reclaimedPrimary && !deferredGraceClose) {
      safeCloseWs();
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
      try {
        ws.terminate();
      } catch { }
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
          try {
            ws.terminate();
          } catch { }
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
            error: new GatewayError(
              `AWS Quick WebSocket ping failed: ${pingErr instanceof Error ? pingErr.message : String(pingErr)}`,
              502,
              "upstream_error",
            ),
          });
          try {
            ws.terminate();
          } catch { }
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
    if (!usageLimitChecked || hijackGuardActive || softRefusalGuardActive) pendingRoutedThinking = line;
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
    // Next macrotask instead of a fixed 50ms: keeps the send async (advancingChunk guard intact)
    // without adding latency per intermediate chunk.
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
      try {
        ws.close();
      } catch { }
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
        const mappedEventStreamErr =
          classifyUpstreamErrorFrame(decoded.code || "", "", decoded.message || "", false) ??
          new GatewayError(`[${decoded.code}] ${decoded.message}`, 502, "upstream_error");
        push({ type: "__error", error: mappedEventStreamErr });
        try {
          ws.close();
        } catch { }
        return;
      }

      const ev = chunkedAssembler.push(decoded.data);
      if (!ev) continue;

      const evTypeRaw = String(ev.type || "");
      const evType = evTypeRaw.toLowerCase();
      const payload = (ev.payload && typeof ev.payload === "object" ? ev.payload : {}) as Record<string, unknown>;
      const evScope = typeof ev.scope === "string" ? ev.scope.trim() : "";
      if (process.env.QUICK_EVENT_TRACE === "1") {
        console.warn(
          JSON.stringify({
            event: "ev_trace",
            t: Date.now(),
            type: evType,
            scope: evScope,
            deltaLen: typeof payload.delta === "string" ? payload.delta.length : undefined,
          }),
        );
      }
      if (evScope === "task_stream" && !params.allowTaskStreamScope) {
        if (ev._transport) proto.observeTransport({ _transport: ev._transport });
        continue;
      }
      const evThreadId = typeof ev.thread_id === "string" ? ev.thread_id.trim() : "";
      const payloadRootId =
        typeof payload.root_session_id === "string" ? payload.root_session_id.trim() : "";

      if (evType === "session_established" || evType === "connected") {
        if (ev._transport) proto.observeTransport({ _transport: ev._transport });
        if (evType === "connected" && oauthClientId) {
          const u = payload.user as Record<string, unknown> | undefined;
          if (u && typeof u === "object") {
            cacheOAuthUserIdentity(oauthClientId, {
              ...(typeof u.email === "string" ? { email: u.email } : {}),
              ...(typeof u.name === "string" ? { name: u.name } : {}),
              ...(typeof u.aws_account_id === "string" ? { accountId: u.aws_account_id } : {}),
            });
          }
        }
        if (!initialChunkSent) triggerInitialSend();
        continue;
      }

      // Adopt new branch IDs emitted during `edit_message` branching (`tree_sync` / `tree_delta` / `runs_updated`).
      if (
        editBranch &&
        evThreadId &&
        evThreadId.startsWith("branch-") &&
        (evType === "runs_updated" || evType === "tree_delta" || evType === "tree_sync" || evType === "message_start")
      ) {
        activeKernelThreadId = evThreadId;
      }

      // Strict per-thread S2C isolation: ignore any stale/late frames from another thread_id
      // so multiplexed/background sessions can never bleed into or terminate the active turn.
      if (
        evThreadId &&
        evThreadId !== threadId &&
        evThreadId !== activeKernelThreadId &&
        evThreadId !== effectiveRootThreadId &&
        evThreadId !== editBranch?.threadId &&
        !(payloadRootId && payloadRootId === effectiveRootThreadId) &&
        !(editBranch && evThreadId.startsWith("branch-"))
      ) {
        if (ev._transport) proto.observeTransport({ _transport: ev._transport });
        continue;
      }

      proto.observeTransport(ev);

      if (evType === "tree_sync" || evType === "tree_delta") {
        const syncInfo = TurnProtocolTracker.parseTreeSync(payload);
        if (syncInfo.activeBranchId) activeKernelThreadId = syncInfo.activeBranchId;
        if (syncInfo.rootSessionId) effectiveRootThreadId = syncInfo.rootSessionId;
        touchIdleTimer();
        continue;
      }

      // Auto-decline interactive cloud connector / tool approval / skill auto-install / Graph consent prompts
      // (emitted either top-level or wrapped inside `evType === "status"`). Without an immediate denial reply,
      // upstream parks the turn waiting for UI approval and hangs until the idle timeout fires.
      // Acknowledgment: Thanks to community protocol discussions and PR feedback for documenting these
      // interactive approval frames, multi-step continuations (`continuation_expected` / `message_split`),
      // and native `tool_arguments` events; implemented cleanly here with per-turn caps and shared-WS guards.
      const statusSubType = evType === "status" && typeof payload.type === "string" ? payload.type.toLowerCase() : "";
      if (evType === "permission_request" || statusSubType === "permission_request") {
        clearPostUsageTimer();
        if (consumeApprovalDenialBudget("permission_request")) return;
        const rawEv = ev as Record<string, unknown>;
        const pick = (...keys: string[]): string | undefined => {
          for (const k of keys) {
            const v = payload[k] ?? rawEv[k];
            if (typeof v === "string" && v) return v;
          }
          return undefined;
        };
        const connectorId = pick("connector_id", "connectorId");
        const actionId = pick("action_id", "actionId");
        const paramsHash = pick("params_hash", "paramsHash");
        const toolUseId = pick("call_tool_use_id", "callToolUseId", "tool_use_id", "toolUseId");
        const agentId = pick("agent_id", "agentId");
        const conversationId = pick("conversation_id", "conversationId");
        try {
          ws.send(
            encodeFrame({
              type: "permission_denied",
              connectorId: connectorId ?? "",
              actionId: actionId ?? "",
              sessionId: evThreadId || threadId,
              ...(paramsHash ? { paramsHash } : {}),
              ...(agentId ? { agentId } : {}),
              ...(conversationId ? { conversationId } : {}),
              ...(toolUseId ? { toolUseId } : {}),
            }),
          );
        } catch (denyErr) {
          onWsError(denyErr instanceof Error ? denyErr : new Error(String(denyErr)));
          return;
        }
        touchIdleTimer();
        if (checkCumulativeNoOutputCap()) return;
        continue;
      }
      if (evType === "approval_requested" || statusSubType === "approval_requested") {
        clearPostUsageTimer();
        if (consumeApprovalDenialBudget("approval_requested")) return;
        const approvalId = typeof payload.approval_id === "string" ? payload.approval_id : "";
        if (approvalId) {
          try {
            ws.send(
              encodeFrame({
                type: "approval_decision",
                payload: { approval_id: approvalId, decision: "denied", session_id: evThreadId || threadId },
              }),
            );
          } catch (denyErr) {
            onWsError(denyErr instanceof Error ? denyErr : new Error(String(denyErr)));
            return;
          }
        }
        touchIdleTimer();
        if (checkCumulativeNoOutputCap()) return;
        continue;
      }
      if (evType === "auto_install_request" || statusSubType === "auto_install_request") {
        clearPostUsageTimer();
        if (consumeApprovalDenialBudget("auto_install_request")) return;
        const resolvedDecision = typeof payload.decision === "string" ? payload.decision : "";
        const connectors = Array.isArray(payload.connectors) ? payload.connectors : [];
        const skills = Array.isArray(payload.skills) ? payload.skills : [];
        const requestId = typeof payload.request_id === "string" ? payload.request_id : "";
        if ((!resolvedDecision || resolvedDecision === "pending") && (connectors.length > 0 || skills.length > 0)) {
          try {
            ws.send(
              encodeFrame({
                type: "auto_install_decision",
                payload: {
                  request_id: requestId,
                  session_id: (typeof payload.session_id === "string" && payload.session_id) || evThreadId || threadId,
                  agent_id: typeof payload.agent_id === "string" ? payload.agent_id : "",
                  connectors,
                  skills,
                  unavailable_connectors:
                    typeof payload.unavailable_connectors === "number" ? payload.unavailable_connectors : 0,
                  signature: typeof payload.signature === "string" ? payload.signature : "",
                  approved: false,
                },
              }),
            );
          } catch (denyErr) {
            onWsError(denyErr instanceof Error ? denyErr : new Error(String(denyErr)));
            return;
          }
        }
        touchIdleTimer();
        if (checkCumulativeNoOutputCap()) return;
        continue;
      }
      if (evType === "graph_auth_request" || statusSubType === "graph_auth_request") {
        clearPostUsageTimer();
        if (consumeApprovalDenialBudget("graph_auth_request")) return;
        const requestId = typeof payload.request_id === "string" ? payload.request_id : "";
        const authUrl = typeof payload.auth_url === "string" ? payload.auth_url : "";
        if (requestId && authUrl) {
          try {
            ws.send(
              encodeFrame({
                type: "graph_auth_response",
                payload: {
                  request_id: requestId,
                  session_id: (typeof payload.session_id === "string" && payload.session_id) || evThreadId || threadId,
                  error: "cancelled",
                },
              }),
            );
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
          try {
            ws.close();
          } catch { }
          return;
        } else if (evType === "text_delta" || evType === "thinking_delta" || evType === "tool_start" || evType === "tool_progress" || evType === "tool_result") {
          touchIdleTimer();
          if (checkCumulativeNoOutputCap()) return;
          if (evType === "text_delta") {
            const deltaText = String(payload.delta || "");
            intermediateChunkChars += deltaText.trim().length;
            if (deltaText && intermediateChunkTextBuf.length < 512) {
              intermediateChunkTextBuf += deltaText.slice(0, 512 - intermediateChunkTextBuf.length);
            }
          } else if (evType === "tool_start" || evType === "tool_result") {
            intermediateChunkCloudToolUsed = true;
          }
          if (postUsageTimer) {
            clearPostUsageTimer();
            postUsageTimer = setTimeout(() => advanceIntermediateChunk(curIdx), 45_000);
          }
          continue;
        } else if (evType === "turn_usage") {
          touchIdleTimer();
          if (checkCumulativeNoOutputCap()) return;
          clearPostUsageTimer();
          postUsageTimer = setTimeout(() => advanceIntermediateChunk(curIdx), 45_000);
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

      if (typeof payload.kernel_thread_id === "string" && payload.kernel_thread_id.trim()) {
        activeKernelThreadId = payload.kernel_thread_id.trim();
      }

      // Task lane (`task_stream`) reasons server-side first and only then bursts the thinking block, so the
      // client sees nothing for 30s+. `task_started` proves upstream accepted the turn (pseudo-200 quota/filter
      // text only ever arrives as `text_delta`), so the real mode/effort/routed header can go out immediately.
      // Guarded (hijack/soft-refusal) turns keep the deferred path so transparent retries stay clean.
      if (
        evType === "task_started" &&
        params.allowTaskStreamScope &&
        !hijackGuardActive &&
        !softRefusalGuardActive &&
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
        proto.onThinkingComplete();
        rearmPostUsageIfNeeded();
        continue;
      }
      if (evType === "tool_start") {
        clearPostUsageTimer();
        thinkingOnlyStartedAt = 0;
        touchIdleTimer();
        if (checkCumulativeNoOutputCap()) return;
        const cloudToolName =
          typeof payload.tool_name === "string"
            ? payload.tool_name
            : typeof payload.name === "string"
              ? payload.name
              : undefined;
        const emittedTextChars =
          assistantOutputText.length +
          usageLimitPrefixBuf.length +
          contentFilterPrefixBuf.length +
          hijackGuardBuf.length +
          softRefusalGuardBuf.length;
        // On streaming `smart`/`balanced` turns (0ms direct streaming, no downstream text holdback),
        // only abort with `cloud_tool_hijack` while `!hasEmittedText` so `engine.ts` is ALWAYS
        // guaranteed to catch it via `fast_cloud_hijack_retry` and NEVER leak raw `cloud_tool_hijack`
        // errors mid-stream to the client.
        const canEarlyStopCloudTool =
          hijackGuardActive ||
          (guardCloudToolStartEarlyStop && (!turn.stream ? emittedTextChars <= 8_192 : !hasEmittedText));
        if (
          !hasEmittedToolCall &&
          isCloudLocalHijackTool(cloudToolName) &&
          !toolFilter?.canSalvageNativeTool(cloudToolName) &&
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
        proto.onCloudToolStart(startedToolId, cloudToolName);
        const toolKey = startedToolId ?? DEFAULT_NATIVE_TOOL_KEY;
        activeNativeTools.set(toolKey, {
          name: cloudToolName || "",
          salvageCandidate: Boolean(toolFilter?.canSalvageNativeTool(cloudToolName)),
        });
        lastActiveNativeToolKey = toolKey;
        continue;
      }
      if (evType === "tool_progress" || evType === "tool_arguments") {
        clearPostUsageTimer();
        thinkingOnlyStartedAt = 0;
        touchIdleTimer();
        if (checkCumulativeNoOutputCap()) return;
        if (evType === "tool_arguments" && toolFilter && !ended) {
          const payloadToolId =
            typeof payload.tool_id === "string" && payload.tool_id.trim()
              ? payload.tool_id.trim()
              : undefined;
          const fallbackEntryKey =
            payloadToolId && activeNativeTools.has(payloadToolId)
              ? payloadToolId
              : lastActiveNativeToolKey && activeNativeTools.has(lastActiveNativeToolKey)
                ? lastActiveNativeToolKey
                : activeNativeTools.has(DEFAULT_NATIVE_TOOL_KEY)
                  ? DEFAULT_NATIVE_TOOL_KEY
                  : activeNativeTools.keys().next().value;
          const matchedEntry = fallbackEntryKey ? activeNativeTools.get(fallbackEntryKey) : undefined;
          const candName =
            typeof payload.tool_name === "string" && payload.tool_name.trim()
              ? payload.tool_name
              : typeof payload.name === "string" && payload.name.trim()
                ? payload.name
                : matchedEntry?.name || "";
          const candId =
            payloadToolId ??
            (fallbackEntryKey && fallbackEntryKey !== DEFAULT_NATIVE_TOOL_KEY ? fallbackEntryKey : undefined);
          const rawArgs =
            payload.arguments !== undefined
              ? payload.arguments
              : payload.input !== undefined
                ? payload.input
                : payload.parameters;
          if (candName && toolFilter.canSalvageNativeTool(candName)) {
            const salvagedEvents = toolFilter.salvageNativeToolCall(candName, rawArgs, candId);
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
              if (fallbackEntryKey) {
                const entry = activeNativeTools.get(fallbackEntryKey);
                if (entry) entry.salvageCandidate = false;
              }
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
                sendStopGenerationAndGracefulCleanup(150, warmPool.isPrimarySharedWs(slotId, ws));
              }
              // Pass `allowParkWs = false`: `sendStopGenerationAndGracefulCleanup` exclusively owns
              // draining `turn_aborted` and reclaiming the Primary Shared WS (or closing a dedicated WS).
              finalizeTurn(String(ev.thread_id || threadId), false, false, "tool_salvage_stop_generation");
              return;
            }
          }
        }
        continue;
      }
      if (evType === "tool_result" || evType === "tool_error") {
        clearPostUsageTimer();
        thinkingOnlyStartedAt = 0;
        touchIdleTimer();
        if (checkCumulativeNoOutputCap()) return;
        const payloadToolId =
          typeof payload.tool_id === "string" && payload.tool_id.trim()
            ? payload.tool_id.trim()
            : undefined;
        let resolvedKey: string | undefined;
        if (payloadToolId && activeNativeTools.has(payloadToolId)) {
          resolvedKey = payloadToolId;
        } else if (!payloadToolId) {
          if (lastActiveNativeToolKey && activeNativeTools.has(lastActiveNativeToolKey)) {
            resolvedKey = lastActiveNativeToolKey;
          } else if (activeNativeTools.has(DEFAULT_NATIVE_TOOL_KEY)) {
            resolvedKey = DEFAULT_NATIVE_TOOL_KEY;
          } else {
            resolvedKey = activeNativeTools.keys().next().value;
          }
        } else if (activeNativeTools.has(DEFAULT_NATIVE_TOOL_KEY)) {
          const defEntry = activeNativeTools.get(DEFAULT_NATIVE_TOOL_KEY)!;
          const payloadName = typeof payload.tool_name === "string" ? payload.tool_name.trim() : "";
          if (!payloadName || defEntry.name === payloadName) {
            resolvedKey = DEFAULT_NATIVE_TOOL_KEY;
          }
        }
        const resolvedEntry = resolvedKey ? activeNativeTools.get(resolvedKey) : undefined;
        if (resolvedKey) {
          activeNativeTools.delete(resolvedKey);
          if (lastActiveNativeToolKey === resolvedKey) {
            const remainingKeys = [...activeNativeTools.keys()];
            lastActiveNativeToolKey = remainingKeys.length > 0 ? remainingKeys[remainingKeys.length - 1] : undefined;
          }
        }
        const finishedToolName =
          typeof payload.tool_name === "string" && payload.tool_name.trim()
            ? payload.tool_name
            : resolvedEntry?.name || undefined;
        const wasSalvageCandidate = Boolean(resolvedEntry?.salvageCandidate);
        if (
          !salvagedNativeToolCall &&
          !hasEmittedToolCall &&
          (isCloudLocalHijackTool(finishedToolName) || wasSalvageCandidate) &&
          (hijackGuardActive || (guardCloudToolStartEarlyStop && !hasEmittedText))
        ) {
          abortForCloudToolHijack(
            `AWS Quick ${selection.agentMode} mode invoked cloud tool '${finishedToolName}' instead of client <tool_call>.`,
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
            try {
              ws.terminate();
            } catch { }
            return;
          }
          usageLimitChecked = true;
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
          if (usageLimitPrefixBuf || contentFilterPrefixBuf) {
            const flushed = usageLimitPrefixBuf + contentFilterPrefixBuf;
            usageLimitPrefixBuf = "";
            contentFilterPrefixBuf = "";
            if (flushed.trim()) {
              contentFilterPrefixChecked = true;
              if (emitPostGuardText(flushed)) return;
            }
          }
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
            push({ type: "thinking", text: prefixedDelta });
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
        if (!proto.hasActiveCloudTools() && (hasEmittedText || usageLimitPrefixBuf.length > 0 || contentFilterPrefixBuf.length > 0 || hijackGuardBuf.length > 0 || softRefusalGuardBuf.length > 0 || outputTokens > 0)) {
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
        if (hasEmittedText || hasEmittedToolCall || usageLimitPrefixBuf.length > 0 || contentFilterPrefixBuf.length > 0 || hijackGuardBuf.length > 0 || softRefusalGuardBuf.length > 0) {
          finalizeTurn(String(ev.thread_id || threadId), false, true, `upstream_${evType}`);
        } else {
          clearAllStreamTimers();
          ended = true;
          push({ type: "__error", error: new GatewayError(`AWS Quick ended turn unexpectedly (${evTypeRaw || evType})`, 502, "upstream_error") });
          try {
            ws.close();
          } catch { }
        }
        return;
      } else if (evType === "error" || evType === "guardrail_blocked" || evType === "guardrail_intervention") {
        clearAllStreamTimers();
        ended = true;
        const errCode = String(payload.error_code || payload.code || "");
        const errReason = typeof payload.reason === "string" ? payload.reason.trim() : "";
        const errText =
          typeof payload.error === "string" && payload.error.trim()
            ? payload.error
            : typeof payload.message === "string"
              ? payload.message
              : "";
        let gatewayErr: GatewayError;
        const classifiedFrameErr = classifyUpstreamErrorFrame(
          errCode,
          errReason,
          errText,
          evType === "guardrail_blocked" || evType === "guardrail_intervention",
        );
        if (classifiedFrameErr) {
          if (classifiedFrameErr.code === "content_filter") {
            contentFilterPrefixBuf = "";
            pendingRoutedThinking = null;
          }
          gatewayErr = classifiedFrameErr;
        } else if (selection.agentMode === "advanced" && payload.turn_fatal === true) {
          gatewayErr = new GatewayError(
            "AWS Quick Advanced mode is not enabled on this account. Free-tier accounts should use quick-smart(Opus) or disable quick-advanced in Models.",
            403,
            "model_not_available",
          );
        } else if (errText) {
          gatewayErr = new GatewayError(
            `AWS Quick upstream error${errCode ? ` (${errCode})` : ""}: ${errText}`,
            502,
            "upstream_error",
          );
        } else {
          gatewayErr = new GatewayError(`${evTypeRaw || evType}: ${JSON.stringify(payload)}`, 502, "upstream_error");
        }
        push({ type: "__error", error: gatewayErr });
        try {
          ws.close();
        } catch { }
        return;
      }
    }
  };

  const onWsError = (err: Error) => {
    clearAllStreamTimers();
    if (!ended) {
      ended = true;
      push({ type: "__error", error: mapSdkError(err) });
    }
  };

  const onWsClose = (code: number, reason: Buffer) => {
    clearAllStreamTimers();
    if (!ended) {
      // If upstream already delivered usage & text/tool call (with no pending cloud tools) and dropped the
      // socket right before `turn_complete`, finalize cleanly instead of failing the turn with 502.
      if (proto.hasUsage() && !proto.hasActiveCloudTools() && (hasEmittedText || hasEmittedToolCall || usageLimitPrefixBuf.length > 0 || contentFilterPrefixBuf.length > 0 || hijackGuardBuf.length > 0 || softRefusalGuardBuf.length > 0)) {
        finalizeTurn(activeKernelThreadId || threadId, false, true, `ws_closed_${code}`);
        return;
      }
      ended = true;
      push({ type: "__error", error: new GatewayError(`WebSocket closed (${code}): ${reason.toString("utf8")}`, 502, "upstream_error") });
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
              try {
                ws.terminate();
              } catch { }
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
    if (!deferActiveWsEndToDrain) {
      warmPool.trackActiveWsEnd(slotId);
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
    if (!deferredGraceClose) {
      ws.off("message", onWsMessage);
      ws.off("error", onWsError);
      ws.off("close", onWsClose);
      if (!wsParked) {
        safeCloseWs();
      }
    }
  }
}
