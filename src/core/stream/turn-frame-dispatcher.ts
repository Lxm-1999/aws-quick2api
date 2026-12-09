import WebSocket from "ws";
import type { TurnRecoveryEventTag } from "../../services/request-logger.js";
import { extractConnectedUserIdentity as extractConnectedUserIdentityOpt } from "../engine/engine-helpers.js";
import type {
  StreamingAccountPiiRedactor,
  UpstreamAccountIdentity,
} from "./account-pii-redactor.js";
import { handleCloudToolLifecycleEvent } from "./cloud-tool-event-handler.js";
import {
  createCloudToolBlockedError,
  type CloudToolBlockedError,
  type CloudToolGuard,
} from "./cloud-tool-guard.js";
import type { NativeToolTracker } from "./native-tool-tracker.js";
import { buildUpstreamFrameError } from "./stream-error-classifier.js";
import type { LeadGuardTextResult, StreamLeadGuard } from "./stream-lead-guard.js";
import type { WsDrainManager } from "./ws-drain-manager.js";
import type { StreamingToolCallEvent, StreamingToolCallFilter } from "../tool-bridge.js";
import type { TurnProtocolTracker } from "../turn-protocol-state.js";
import {
  GatewayError,
  type GatewayStreamEvent,
  type ParsedProtocolTurn,
} from "../types.js";
import type { StreamingUiTagSanitizer } from "../ui-tag-sanitizer.js";
import {
  isPseudo200ContentFilterText,
  isPseudo200UsageLimitText,
} from "../upstream-errors.js";
import type { WarmSessionPool } from "../warm-session-pool.js";

export type FrameDispatchOutcome = "continue" | "return";

export type StreamPushEvent = GatewayStreamEvent | { type: "__error"; error: Error };

/**
 * Extracts normalized upstream account identity fields from a `connected` WS frame payload.
 */
export function extractConnectedUserIdentity(
  payload: Record<string, unknown>,
): UpstreamAccountIdentity | null {
  return extractConnectedUserIdentityOpt(payload) ?? null;
}

export function isToolLifecycleEventType(evType: string): boolean {
  return (
    evType === "tool_start" ||
    evType === "tool_call" ||
    evType === "tool_arguments" ||
    evType === "tool_progress" ||
    evType === "tool_result" ||
    evType === "tool_error"
  );
}

export interface IntermediateChunkFrameContext {
  ws: WebSocket;
  cloudToolGuard: CloudToolGuard;
  getActiveChunkIndex: () => number;
  totalChunks: number;
  isAdvancingChunk: () => boolean;
  getIntermediateChunkTextBuf: () => string;
  setIntermediateChunkTextBuf: (val: string) => void;
  addIntermediateChunkChars: (count: number) => void;
  markIntermediateChunkCloudToolUsed: () => void;
  hasPostUsageTimer: () => boolean;
  scheduleIntermediateAdvancePostUsage: (forChunkIdx: number) => void;
  advanceIntermediateChunk: (forChunkIdx: number) => void;
  touchIdleTimer: () => void;
  checkCumulativeNoOutputCap: () => boolean;
  clearAllStreamTimers: () => void;
  setEnded: (val: boolean) => void;
  abortPseudo200QuotaLimit: () => void;
  abortPseudo200ContentFilter: (allowParkWs: boolean) => void;
  abortForCloudToolBlocked: (err: CloudToolBlockedError) => void;
  safeCloseRawWs: (sock: WebSocket) => void;
  push: (ev: StreamPushEvent) => void;
}

/**
 * Handles all inbound frames while multi-chunk context upload is still in progress
 * (`advancingChunk` or `activeChunkIndex < totalChunks - 1`).
 * Returns `"not_handled"` when the caller should fall through to error/main-turn processing.
 */
export function handleIntermediateChunkFrame(
  evType: string,
  payload: Record<string, unknown>,
  ctx: IntermediateChunkFrameContext,
): FrameDispatchOutcome | "not_handled" {
  const isToolLifecycleEvent = isToolLifecycleEventType(evType);
  const advancingChunk = ctx.isAdvancingChunk();
  if (advancingChunk && isToolLifecycleEvent) {
    const interToolName =
      typeof payload.tool_name === "string"
        ? payload.tool_name
        : typeof payload.name === "string"
          ? payload.name
          : undefined;
    const interDecision = ctx.cloudToolGuard.onIntermediateChunkTool(interToolName);
    if (interDecision.action === "block") {
      ctx.abortForCloudToolBlocked(
        createCloudToolBlockedError({
          toolName: interDecision.toolName,
          reason: interDecision.reason,
          reasonKind: interDecision.reasonKind,
          retryablePlainChat: false,
        }),
      );
      return "return";
    }
  }
  if (
    advancingChunk &&
    evType !== "error" &&
    evType !== "guardrail_blocked" &&
    evType !== "guardrail_intervention"
  ) {
    return "continue";
  }
  const activeChunkIndex = ctx.getActiveChunkIndex();
  if (activeChunkIndex >= ctx.totalChunks - 1) {
    return "not_handled";
  }

  const curIdx = activeChunkIndex;
  if (evType === "message_complete") {
    const chunkReply = ctx.getIntermediateChunkTextBuf();
    ctx.setIntermediateChunkTextBuf("");
    if (chunkReply && isPseudo200UsageLimitText(chunkReply)) {
      ctx.abortPseudo200QuotaLimit();
      return "return";
    }
    if (chunkReply && isPseudo200ContentFilterText(chunkReply)) {
      ctx.abortPseudo200ContentFilter(false);
      return "return";
    }
    ctx.advanceIntermediateChunk(curIdx);
    return "continue";
  }
  if (evType === "stream_ended" || evType === "turn_aborted" || evType === "session_end") {
    ctx.clearAllStreamTimers();
    ctx.setEnded(true);
    ctx.push({
      type: "__error",
      error: new GatewayError(`AWS Quick terminated mid-chunk upload (${evType})`, 502, "upstream_error"),
    });
    ctx.safeCloseRawWs(ctx.ws);
    return "return";
  }
  if (evType === "text_delta" || evType === "thinking_delta" || isToolLifecycleEvent) {
    ctx.touchIdleTimer();
    if (ctx.checkCumulativeNoOutputCap()) return "return";
    if (evType === "text_delta") {
      const deltaText = String(payload.delta || "");
      ctx.addIntermediateChunkChars(deltaText.trim().length);
      const curBuf = ctx.getIntermediateChunkTextBuf();
      if (deltaText && curBuf.length < 512) {
        ctx.setIntermediateChunkTextBuf(curBuf + deltaText.slice(0, 512 - curBuf.length));
      }
    } else if (isToolLifecycleEvent) {
      ctx.markIntermediateChunkCloudToolUsed();
      const interToolName =
        typeof payload.tool_name === "string"
          ? payload.tool_name
          : typeof payload.name === "string"
            ? payload.name
            : undefined;
      const interDecision = ctx.cloudToolGuard.onIntermediateChunkTool(interToolName);
      if (interDecision.action === "block") {
        ctx.abortForCloudToolBlocked(
          createCloudToolBlockedError({
            toolName: interDecision.toolName,
            reason: interDecision.reason,
            reasonKind: interDecision.reasonKind,
            retryablePlainChat: false,
          }),
        );
        return "return";
      }
    }
    if (ctx.hasPostUsageTimer()) {
      ctx.scheduleIntermediateAdvancePostUsage(curIdx);
    }
    return "continue";
  }
  if (evType === "turn_usage") {
    ctx.touchIdleTimer();
    if (ctx.checkCumulativeNoOutputCap()) return "return";
    ctx.scheduleIntermediateAdvancePostUsage(curIdx);
    return "continue";
  }
  if (evType !== "error" && evType !== "guardrail_blocked" && evType !== "guardrail_intervention") {
    return "continue";
  }
  return "not_handled";
}

export interface MainTurnEventFrameContext {
  ws: WebSocket;
  slotId: string;
  threadId: string;
  turn: ParsedProtocolTurn;
  agentMode: "fast" | "balanced" | "smart" | "advanced";
  observedModelHint?: string;
  maxThinkingOnlyMs: number;
  maxEmptyContinuationsPerTurn: number;
  suppressDownstreamThinking: boolean;
  prependThinkingRetrySeparator: boolean;
  allowNativeToolSalvage: boolean;
  guardCloudToolStartEarlyStop?: boolean;
  guardSandboxHijackWithAttachments: boolean;
  warmPool: WarmSessionPool;
  drainManager: WsDrainManager;
  proto: TurnProtocolTracker;
  leadGuard: StreamLeadGuard;
  cloudToolGuard: CloudToolGuard;
  nativeToolTracker: NativeToolTracker;
  piiRedactor: StreamingAccountPiiRedactor;
  toolFilter: StreamingToolCallFilter | null;
  uiTagSanitizer: StreamingUiTagSanitizer;
  onRecoveryEvent?: (event: TurnRecoveryEventTag) => void;
  onResolvedModel?: (resolvedModel: string) => void;
  isEnded: () => boolean;
  setEnded: (val: boolean) => void;
  getHasEmittedText: () => boolean;
  getHasEmittedToolCall: () => boolean;
  getAssistantOutputLength: () => number;
  getSalvagedNativeToolCall: () => boolean;
  setSalvagedNativeToolCall: (val: boolean) => void;
  getSawRealThinking: () => boolean;
  setSawRealThinking: (val: boolean) => void;
  getThinkingOnlyStartedAt: () => number;
  setThinkingOnlyStartedAt: (val: number) => void;
  resetCumulativeNoOutputStartedAt: () => void;
  getConsecutiveEmptyContinuations: () => number;
  setConsecutiveEmptyContinuations: (val: number) => void;
  getResolvedModelId: () => string | undefined;
  setResolvedModelId: (val: string) => void;
  getPendingRoutedThinking: () => string | null;
  setPendingRoutedThinking: (val: string | null) => void;
  getEmittedRoutedThinkingToClient: () => boolean;
  getEmittedRoutedExact: () => boolean;
  setEmittedRoutedExact: (val: boolean) => void;
  getEmittedRoutedModelName: () => string | undefined;
  setEmittedRoutedModelName: (val: string | undefined) => void;
  setPendingLateRoutingCorrection: (val: string | null) => void;
  formatRoutedHeaderLine: (modelName?: string, isExact?: boolean) => string;
  canEmitRoutedThinking: (hasRealThinkingDelta?: boolean) => boolean;
  emitOrDeferRoutedThinking: (modelName?: string, isExact?: boolean) => void;
  flushPendingRoutedThinking: () => void;
  flushPiiThinkingTail: () => void;
  applyLeadGuardTextResult: (res: LeadGuardTextResult) => boolean;
  emitGuardedText: (chunk: string) => boolean;
  emitStreamingToolEvents: (
    toolEvents: readonly StreamingToolCallEvent[],
    onBeforeToolStart?: () => void,
  ) => void;
  clearAllStreamTimers: () => void;
  clearPostUsageTimer: () => void;
  scheduleFinalizeAfterPostUsage: (usageThreadId: string, kind?: "usage" | "continuation") => void;
  rearmPostUsageIfNeeded: (evThreadId?: unknown) => void;
  touchIdleTimer: () => void;
  checkCumulativeNoOutputCap: () => boolean;
  abortForCloudToolHijack: (reason: string) => void;
  abortForCloudToolBlocked: (err: CloudToolBlockedError) => void;
  finalizeTurn: (realThreadId: string, allowParkWs?: boolean, abnormalEnd?: boolean, via?: string) => void;
  redactGatewayErrorMessage: (err: GatewayError) => GatewayError;
  safeCloseRawWs: (sock: WebSocket) => void;
  safeTerminateRawWs: (sock: WebSocket) => void;
  push: (ev: StreamPushEvent) => void;
}

/**
 * Dispatches main-turn inbound WS events (`message_start`, `thinking_*`, cloud tool lifecycle,
 * `routing_decision`, `text_delta`, `thinking_delta`, `turn_usage`, `message_complete`/`stream_ended`,
 * `turn_aborted`/`session_end`, and `error`/`guardrail_*`).
 */
export function handleMainTurnEventFrame(
  evTypeRaw: string,
  evType: string,
  ev: Record<string, unknown>,
  payload: Record<string, unknown>,
  ctx: MainTurnEventFrameContext,
): FrameDispatchOutcome {
  if (evType === "message_start" || evType === "text_complete") {
    ctx.touchIdleTimer();
    return "continue";
  }
  if (evType === "thinking_start") {
    ctx.clearPostUsageTimer();
    ctx.touchIdleTimer();
    if (ctx.checkCumulativeNoOutputCap()) return "return";
    ctx.proto.onThinkingStart();
    ctx.rearmPostUsageIfNeeded(ev.thread_id);
    return "continue";
  }
  if (evType === "thinking_complete") {
    ctx.clearPostUsageTimer();
    ctx.setThinkingOnlyStartedAt(0);
    ctx.touchIdleTimer();
    if (ctx.checkCumulativeNoOutputCap()) return "return";
    ctx.flushPiiThinkingTail();
    ctx.proto.onThinkingComplete();
    ctx.rearmPostUsageIfNeeded(ev.thread_id);
    return "continue";
  }

  const emitRoutedIfNeeded = (hasRealThinkingDelta = false) => {
    if (ctx.canEmitRoutedThinking(hasRealThinkingDelta)) {
      const resolved = ctx.getResolvedModelId();
      if (resolved) ctx.emitOrDeferRoutedThinking(resolved, true);
      else if (ctx.observedModelHint) ctx.emitOrDeferRoutedThinking(ctx.observedModelHint, false);
      else ctx.emitOrDeferRoutedThinking(undefined, false);
    }
  };

  if (isToolLifecycleEventType(evType)) {
    const toolOutcome = handleCloudToolLifecycleEvent(evType, ev, payload, {
      ws: ctx.ws,
      slotId: ctx.slotId,
      threadId: ctx.threadId,
      turn: ctx.turn,
      agentMode: ctx.agentMode,
      warmPool: ctx.warmPool,
      drainManager: ctx.drainManager,
      proto: ctx.proto,
      leadGuard: ctx.leadGuard,
      cloudToolGuard: ctx.cloudToolGuard,
      nativeToolTracker: ctx.nativeToolTracker,
      toolFilter: ctx.toolFilter,
      uiTagSanitizer: ctx.uiTagSanitizer,
      allowNativeToolSalvage: ctx.allowNativeToolSalvage,
      guardCloudToolStartEarlyStop: ctx.guardCloudToolStartEarlyStop,
      guardSandboxHijackWithAttachments: ctx.guardSandboxHijackWithAttachments,
      onRecoveryEvent: ctx.onRecoveryEvent,
      isEnded: ctx.isEnded,
      getHasEmittedText: ctx.getHasEmittedText,
      getHasEmittedToolCall: ctx.getHasEmittedToolCall,
      getAssistantOutputLength: ctx.getAssistantOutputLength,
      getSalvagedNativeToolCall: ctx.getSalvagedNativeToolCall,
      setSalvagedNativeToolCall: ctx.setSalvagedNativeToolCall,
      resetThinkingOnlyStartedAt: () => ctx.setThinkingOnlyStartedAt(0),
      resetConsecutiveEmptyContinuations: () => ctx.setConsecutiveEmptyContinuations(0),
      clearPostUsageTimer: ctx.clearPostUsageTimer,
      touchIdleTimer: ctx.touchIdleTimer,
      checkCumulativeNoOutputCap: ctx.checkCumulativeNoOutputCap,
      rearmPostUsageIfNeeded: () => ctx.rearmPostUsageIfNeeded(ev.thread_id),
      emitGuardedText: ctx.emitGuardedText,
      emitStreamingToolEvents: ctx.emitStreamingToolEvents,
      emitRoutedForSalvage: () => emitRoutedIfNeeded(false),
      abortForCloudToolHijack: ctx.abortForCloudToolHijack,
      abortForCloudToolBlocked: ctx.abortForCloudToolBlocked,
      finalizeTurn: ctx.finalizeTurn,
    });
    if (toolOutcome === "handled_return") return "return";
    if (toolOutcome === "handled_continue") return "continue";
  }

  if (evType === "routing_decision") {
    ctx.touchIdleTimer();
    const routed = String(payload.resolved_model_id || payload.model_id || payload.model || "");
    if (routed) {
      ctx.setResolvedModelId(routed);
      ctx.proto.setResolvedModel(routed);
      ctx.onResolvedModel?.(routed);
      if (ctx.canEmitRoutedThinking()) ctx.emitOrDeferRoutedThinking(routed, true);
    }
    return "continue";
  }

  if (evType === "text_delta") {
    ctx.clearPostUsageTimer();
    const delta = String(payload.delta || "");
    if (delta) {
      ctx.setThinkingOnlyStartedAt(0);
      ctx.setConsecutiveEmptyContinuations(0);
      ctx.resetCumulativeNoOutputStartedAt();
      ctx.touchIdleTimer();
      if (ctx.getSawRealThinking()) {
        ctx.flushPiiThinkingTail();
      }
      if (ctx.toolFilter) {
        const inc = ctx.toolFilter.feedIncremental(delta);
        // Emit text and streaming tool events in EXACT chronological order so trailing text/newlines
        // after `</tool_call>` never prematurely close an active `tool_use` block before its final delta.
        for (const item of inc.ordered) {
          if (ctx.isEnded()) return "return";
          if (item.kind === "text") {
            const emitText = ctx.uiTagSanitizer.feed(item.text);
            if (emitText) {
              emitRoutedIfNeeded(false);
              if (ctx.emitGuardedText(emitText)) return "return";
            }
          } else {
            ctx.emitStreamingToolEvents([item], () => emitRoutedIfNeeded(false));
          }
        }
      } else {
        const emitText = ctx.uiTagSanitizer.feed(delta);
        if (emitText) {
          emitRoutedIfNeeded(false);
          if (ctx.emitGuardedText(emitText)) return "return";
        }
      }
    }
    if (ctx.isEnded()) return "return";
    ctx.rearmPostUsageIfNeeded(ev.thread_id);
    return "continue";
  }

  if (evType === "thinking_delta") {
    ctx.clearPostUsageTimer();
    const delta = String(payload.delta || "");
    if (delta) {
      ctx.touchIdleTimer();
      if (ctx.checkCumulativeNoOutputCap()) return "return";
      let thinkingStarted = ctx.getThinkingOnlyStartedAt();
      if (!thinkingStarted) {
        thinkingStarted = Date.now();
        ctx.setThinkingOnlyStartedAt(thinkingStarted);
      }
      if (Date.now() - thinkingStarted > ctx.maxThinkingOnlyMs) {
        ctx.clearAllStreamTimers();
        ctx.setEnded(true);
        ctx.push({
          type: "__error",
          error: new GatewayError("AWS Quick thinking stream stalled without producing output.", 504, "timeout_error"),
        });
        ctx.safeTerminateRawWs(ctx.ws);
        return "return";
      }
      ctx.leadGuard.markUsageLimitChecked();
      emitRoutedIfNeeded(true);
      const isFirstRealThinking = !ctx.getSawRealThinking();
      ctx.setSawRealThinking(true);
      if (!ctx.suppressDownstreamThinking) {
        ctx.flushPendingRoutedThinking();
      }
      if (ctx.applyLeadGuardTextResult(ctx.leadGuard.drainPrefixesOnThinking())) return "return";
      if (!ctx.suppressDownstreamThinking) {
        const emittedRoutedToClient = ctx.getEmittedRoutedThinkingToClient();
        let prefixedDelta =
          isFirstRealThinking && emittedRoutedToClient && !delta.startsWith("\n")
            ? `\n${delta}`
            : delta;
        if (
          isFirstRealThinking &&
          ctx.prependThinkingRetrySeparator &&
          !emittedRoutedToClient &&
          !prefixedDelta.startsWith("\n")
        ) {
          prefixedDelta = `\n\n${prefixedDelta}`;
        }
        const safeThinking = ctx.piiRedactor.feedThinking(prefixedDelta);
        if (safeThinking) {
          ctx.push({ type: "thinking", text: safeThinking });
        }
      }
    }
    ctx.rearmPostUsageIfNeeded(ev.thread_id);
    return "continue";
  }

  if (evType === "turn_usage") {
    ctx.touchIdleTimer();
    const inputTokens = Number(payload.input_tokens || 0);
    const outputTokens = Number(payload.output_tokens || 0);
    const cacheReadTokens = Number(payload.cache_read_tokens || 0);
    const cacheWriteTokens = Number(payload.cache_write_tokens || 0);
    const rawTotalTokens = Number(payload.total_tokens || 0);
    const contextWindow = Number(payload.context_window || 0);
    const rawContextPercent = Number(payload.context_percent || 0);
    const served = String(payload.resolved_model_id || payload.served_model_id || "");
    if (served) {
      ctx.setResolvedModelId(served);
      ctx.onResolvedModel?.(served);
      if (ctx.canEmitRoutedThinking()) {
        ctx.emitOrDeferRoutedThinking(served, true);
      } else if (
        ctx.getPendingRoutedThinking() &&
        !ctx.getEmittedRoutedThinkingToClient() &&
        !ctx.getEmittedRoutedExact()
      ) {
        ctx.setPendingRoutedThinking(ctx.formatRoutedHeaderLine(served, true));
        ctx.setEmittedRoutedModelName(served);
        ctx.setEmittedRoutedExact(true);
      } else if (
        ctx.getEmittedRoutedThinkingToClient() &&
        !ctx.getEmittedRoutedExact() &&
        ctx.getEmittedRoutedModelName() !== served
      ) {
        ctx.setEmittedRoutedModelName(served);
        ctx.setEmittedRoutedExact(true);
        // Defer trailing correction until finalizeTurn() after toolFilter/uiTagSanitizer flush
        // so buffered tail text (e.g. closing ``` fence) or multi-step cloud tool text is never split.
        ctx.setPendingLateRoutingCorrection(served);
      }
    }
    const resolvedModelId = ctx.getResolvedModelId();
    ctx.proto.recordTurnUsage({
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens: rawTotalTokens,
      contextWindow,
      contextPercent: rawContextPercent,
      ...(resolvedModelId ? { resolvedModel: resolvedModelId } : {}),
    });
    if (
      !ctx.proto.hasActiveCloudTools() &&
      (ctx.getHasEmittedText() || ctx.leadGuard.hasBufferedText() || outputTokens > 0)
    ) {
      ctx.scheduleFinalizeAfterPostUsage(String(ev.thread_id || ctx.threadId));
    }
    return "continue";
  }

  if (evType === "message_complete" || evType === "stream_ended") {
    if (evType === "message_complete" && payload.continuation_expected === true) {
      const nextCount = ctx.getConsecutiveEmptyContinuations() + 1;
      ctx.setConsecutiveEmptyContinuations(nextCount);
      if (nextCount <= ctx.maxEmptyContinuationsPerTurn) {
        ctx.touchIdleTimer();
        ctx.scheduleFinalizeAfterPostUsage(String(ev.thread_id || ctx.threadId), "continuation");
        return "continue";
      }
      ctx.finalizeTurn(String(ev.thread_id || ctx.threadId), false, false, "max_empty_continuations_exceeded");
      return "return";
    }
    ctx.finalizeTurn(String(ev.thread_id || ctx.threadId), evType === "message_complete", false, `upstream_${evType}`);
    return "return";
  }

  if (evType === "turn_aborted" || evType === "session_end") {
    if (ctx.getHasEmittedText() || ctx.getHasEmittedToolCall() || ctx.leadGuard.hasBufferedText()) {
      ctx.finalizeTurn(String(ev.thread_id || ctx.threadId), false, true, `upstream_${evType}`);
    } else {
      ctx.clearAllStreamTimers();
      ctx.setEnded(true);
      ctx.push({
        type: "__error",
        error: new GatewayError(`AWS Quick ended turn unexpectedly (${evTypeRaw || evType})`, 502, "upstream_error"),
      });
      ctx.safeCloseRawWs(ctx.ws);
    }
    return "return";
  }

  if (evType === "error" || evType === "guardrail_blocked" || evType === "guardrail_intervention") {
    ctx.clearAllStreamTimers();
    ctx.setEnded(true);
    const gatewayErr = ctx.redactGatewayErrorMessage(
      buildUpstreamFrameError({
        evTypeRaw,
        evType,
        payload,
        agentMode: ctx.agentMode,
      }),
    );
    if (gatewayErr.code === "content_filter") {
      ctx.leadGuard.clearContentFilterBuffer();
      ctx.setPendingRoutedThinking(null);
    }
    ctx.push({ type: "__error", error: gatewayErr });
    ctx.safeCloseRawWs(ctx.ws);
    return "return";
  }

  return "continue";
}
