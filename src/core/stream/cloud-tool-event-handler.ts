import WebSocket from "ws";
import type { TurnRecoveryEventTag } from "../../services/request-logger.js";
import {
  isCloudAttachmentReadTool,
  isCloudLocalHijackTool,
  type StreamingToolCallEvent,
  type StreamingToolCallFilter,
} from "../tool-bridge.js";
import type { TurnProtocolTracker } from "../turn-protocol-state.js";
import type { ParsedProtocolTurn } from "../types.js";
import type { StreamingUiTagSanitizer } from "../ui-tag-sanitizer.js";
import type { WarmSessionPool } from "../warm-session-pool.js";
import {
  type CloudToolBlockedError,
  type CloudToolGuard,
  createCloudToolBlockedError,
} from "./cloud-tool-guard.js";
import type { NativeToolTracker } from "./native-tool-tracker.js";
import type { StreamLeadGuard } from "./stream-lead-guard.js";
import type { WsDrainManager } from "./ws-drain-manager.js";

export interface CloudToolEventHandlerContext {
  ws: WebSocket;
  slotId: string;
  threadId: string;
  turn: ParsedProtocolTurn;
  agentMode: "fast" | "balanced" | "smart" | "advanced";
  warmPool: WarmSessionPool;
  drainManager: WsDrainManager;
  proto: TurnProtocolTracker;
  leadGuard: StreamLeadGuard;
  cloudToolGuard: CloudToolGuard;
  nativeToolTracker: NativeToolTracker;
  toolFilter: StreamingToolCallFilter | null;
  uiTagSanitizer: StreamingUiTagSanitizer;
  allowNativeToolSalvage: boolean;
  guardCloudToolStartEarlyStop?: boolean;
  guardSandboxHijackWithAttachments: boolean;
  onRecoveryEvent?: (tag: TurnRecoveryEventTag) => void;
  isEnded: () => boolean;
  getHasEmittedText: () => boolean;
  getHasEmittedToolCall: () => boolean;
  getAssistantOutputLength: () => number;
  getSalvagedNativeToolCall: () => boolean;
  setSalvagedNativeToolCall: (val: boolean) => void;
  resetThinkingOnlyStartedAt: () => void;
  resetConsecutiveEmptyContinuations: () => void;
  clearPostUsageTimer: () => void;
  touchIdleTimer: () => void;
  checkCumulativeNoOutputCap: () => boolean;
  rearmPostUsageIfNeeded: () => void;
  emitGuardedText: (chunk: string) => boolean;
  emitStreamingToolEvents: (
    events: StreamingToolCallEvent[],
    beforeToolEmit?: () => void,
  ) => void;
  emitRoutedForSalvage: () => void;
  abortForCloudToolHijack: (reason: string) => void;
  abortForCloudToolBlocked: (err: CloudToolBlockedError) => void;
  finalizeTurn: (realThreadId: string, allowParkWs?: boolean, abnormalEnd?: boolean, via?: string) => void;
}

function trySalvageNativeToolCall(
  ctx: CloudToolEventHandlerContext,
  ev: Record<string, unknown>,
  payload: Record<string, unknown>,
  explicitToolId: string | undefined,
): { salvaged: boolean; shouldReturn: boolean } {
  const { toolFilter } = ctx;
  if (!toolFilter) return { salvaged: false, shouldReturn: false };
  const cand = ctx.nativeToolTracker.resolveArgumentsCandidate(payload);
  if (!cand.name || !toolFilter.canSalvageNativeTool(cand.name)) {
    return { salvaged: false, shouldReturn: false };
  }
  const salvagedEvents = toolFilter.salvageNativeToolCall(cand.name, cand.rawArgs, cand.id);
  if (!salvagedEvents || salvagedEvents.length === 0) {
    return { salvaged: false, shouldReturn: false };
  }
  // Flush any plain pending text fragment BEFORE emitting the salvaged tool call so
  // `stop_sequence` matching occurs cleanly before tool emission and never double-stops later.
  const pendingLeadText = toolFilter.flushPendingText();
  if (pendingLeadText) {
    const cleanLead = ctx.uiTagSanitizer.feed(pendingLeadText);
    if (cleanLead && ctx.emitGuardedText(cleanLead)) {
      return { salvaged: true, shouldReturn: true };
    }
    if (ctx.isEnded()) return { salvaged: true, shouldReturn: true };
  }
  ctx.setSalvagedNativeToolCall(true);
  ctx.onRecoveryEvent?.("native_tool_salvage");
  ctx.nativeToolTracker.markSalvaged(cand.entryKey);
  ctx.cloudToolGuard.markSalvaged(explicitToolId || cand.id);
  ctx.resetConsecutiveEmptyContinuations();
  ctx.emitStreamingToolEvents(salvagedEvents, ctx.emitRoutedForSalvage);
  if (ctx.isEnded()) return { salvaged: true, shouldReturn: true };
  if (ctx.ws.readyState === WebSocket.OPEN) {
    ctx.drainManager.stopGenerationAndCleanup(150, ctx.warmPool.isPrimarySharedWs(ctx.slotId, ctx.ws));
  }
  // Pass `allowParkWs = false`: `stopGenerationAndCleanup` exclusively owns draining
  // `turn_aborted` and reclaiming the Primary Shared WS (or closing a dedicated WS).
  ctx.finalizeTurn(String(ev.thread_id || ctx.threadId), false, false, "tool_salvage_stop_generation");
  return { salvaged: true, shouldReturn: true };
}

/**
 * Handles AWS Quick cloud-tool lifecycle frames (`tool_start`, `tool_call`, `tool_progress`,
 * `tool_arguments`, `tool_result`, `tool_error`).
 *
 * Returns `"handled_continue"` to continue the frame loop, `"handled_return"` to exit the
 * WS message handler immediately (e.g. turn finalized or aborted), or `"unhandled"` for other frames.
 */
export function handleCloudToolLifecycleEvent(
  evType: string,
  ev: Record<string, unknown>,
  payload: Record<string, unknown>,
  ctx: CloudToolEventHandlerContext,
): "unhandled" | "handled_continue" | "handled_return" {
  if (evType === "tool_start" || evType === "tool_call") {
    ctx.clearPostUsageTimer();
    ctx.resetThinkingOnlyStartedAt();
    ctx.touchIdleTimer();
    if (ctx.checkCumulativeNoOutputCap()) return "handled_return";
    const cloudToolName =
      typeof payload.tool_name === "string" && payload.tool_name.trim()
        ? payload.tool_name.trim()
        : typeof payload.name === "string" && payload.name.trim()
          ? payload.name.trim()
          : undefined;
    const emittedTextChars = ctx.getAssistantOutputLength() + ctx.leadGuard.getBufferedLength();
    const hasEmittedText = ctx.getHasEmittedText();
    const hasEmittedToolCall = ctx.getHasEmittedToolCall();
    // On streaming `smart`/`balanced` turns (0ms direct streaming, no downstream text holdback),
    // only abort with `cloud_tool_hijack` while `!hasEmittedText` so `engine.ts` is ALWAYS
    // guaranteed to catch it via `fast_cloud_hijack_retry` and NEVER leak raw `cloud_tool_hijack`
    // errors mid-stream to the client.
    const canEarlyStopCloudTool =
      ctx.leadGuard.isHijackGuardActive() ||
      (ctx.guardCloudToolStartEarlyStop && (!ctx.turn.stream ? emittedTextChars <= 8_192 : !hasEmittedText)) ||
      (ctx.guardSandboxHijackWithAttachments &&
        !isCloudAttachmentReadTool(cloudToolName) &&
        (!ctx.turn.stream ? emittedTextChars <= 8_192 : !hasEmittedText));
    const isSalvageCandidate = Boolean(
      ctx.allowNativeToolSalvage && ctx.toolFilter?.canSalvageNativeTool(cloudToolName),
    );
    if (
      !hasEmittedToolCall &&
      isCloudLocalHijackTool(cloudToolName) &&
      !ctx.cloudToolGuard.isHarmlessReadOnlyTool(cloudToolName) &&
      !isSalvageCandidate &&
      canEarlyStopCloudTool
    ) {
      ctx.abortForCloudToolHijack(
        `AWS Quick ${ctx.agentMode} mode invoked cloud tool '${cloudToolName}' instead of client <tool_call>.`,
      );
      return "handled_return";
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
    const startDecision = ctx.cloudToolGuard.onToolStart(startedToolId, cloudToolName, {
      canSalvageNativeTool: isSalvageCandidate,
      inlineArgs,
    });
    if (startDecision.action === "block") {
      const canRetryBlockedToolAsHijack =
        Boolean(startDecision.retryableClientToolHijack) &&
        !hasEmittedToolCall &&
        !isSalvageCandidate &&
        (canEarlyStopCloudTool ||
          (ctx.guardSandboxHijackWithAttachments &&
            (!ctx.turn.stream ? emittedTextChars <= 8_192 : !hasEmittedText)));
      if (canRetryBlockedToolAsHijack) {
        ctx.abortForCloudToolHijack(
          `AWS Quick ${ctx.agentMode} mode invoked cloud tool '${startDecision.toolName}' instead of client <tool_call>.`,
        );
        return "handled_return";
      }
      ctx.abortForCloudToolBlocked(
        createCloudToolBlockedError({
          toolName: startDecision.toolName,
          reason: startDecision.reason,
          reasonKind: startDecision.reasonKind,
          retryablePlainChat: startDecision.retryablePlainChat && (!hasEmittedText || !ctx.turn.stream),
        }),
      );
      return "handled_return";
    }
    if (!isSalvageCandidate) {
      ctx.leadGuard.discardStructuredOutputPreambleOnCloudTool();
    }
    ctx.proto.onCloudToolStart(startedToolId, cloudToolName);
    ctx.nativeToolTracker.registerStart(startedToolId, cloudToolName, isSalvageCandidate);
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
      ctx.toolFilter &&
      (hasNonEmptyInlineArgs || (evType === "tool_call" && inlineArgs !== undefined)) &&
      !ctx.isEnded()
    ) {
      const salvageRes = trySalvageNativeToolCall(ctx, ev, payload, startedToolId);
      if (salvageRes.shouldReturn) return "handled_return";
      const inlineDecision = ctx.cloudToolGuard.onToolArguments(startedToolId, cloudToolName, inlineArgs, {
        salvageAttemptedFailed: true,
      });
      if (inlineDecision.action === "block") {
        ctx.abortForCloudToolBlocked(
          createCloudToolBlockedError({
            toolName: inlineDecision.toolName,
            reason: inlineDecision.reason,
            reasonKind: inlineDecision.reasonKind,
            retryablePlainChat: false,
          }),
        );
        return "handled_return";
      }
    }
    return "handled_continue";
  }

  if (evType === "tool_progress" || evType === "tool_arguments") {
    ctx.clearPostUsageTimer();
    ctx.resetThinkingOnlyStartedAt();
    ctx.touchIdleTimer();
    if (ctx.checkCumulativeNoOutputCap()) return "handled_return";
    if (evType === "tool_arguments" && !ctx.isEnded()) {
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
      let salvageAttemptedFailed = false;
      if (ctx.allowNativeToolSalvage && ctx.toolFilter) {
        const cand = ctx.nativeToolTracker.resolveArgumentsCandidate(payload);
        if (cand.name && ctx.toolFilter.canSalvageNativeTool(cand.name)) {
          const salvageRes = trySalvageNativeToolCall(ctx, ev, payload, rawPayloadToolId);
          if (salvageRes.shouldReturn) return "handled_return";
          salvageAttemptedFailed = true;
        }
      }
      const argsDecision = ctx.cloudToolGuard.onToolArguments(
        rawPayloadToolId,
        rawPayloadToolName,
        rawPayloadArgs,
        { salvageAttemptedFailed },
      );
      if (argsDecision.action === "block") {
        const emittedTextChars = ctx.getAssistantOutputLength() + ctx.leadGuard.getBufferedLength();
        if (
          argsDecision.retryableClientToolHijack === true &&
          ctx.guardSandboxHijackWithAttachments &&
          !ctx.getHasEmittedToolCall() &&
          (!ctx.turn.stream ? emittedTextChars <= 8_192 : !ctx.getHasEmittedText())
        ) {
          ctx.abortForCloudToolHijack(
            `AWS Quick ${ctx.agentMode} mode invoked cloud tool '${argsDecision.toolName}' on local path instead of client <tool_call>.`,
          );
          return "handled_return";
        }
        ctx.abortForCloudToolBlocked(
          createCloudToolBlockedError({
            toolName: argsDecision.toolName,
            reason: argsDecision.reason,
            reasonKind: argsDecision.reasonKind,
            retryablePlainChat: false,
          }),
        );
        return "handled_return";
      }
    }
    return "handled_continue";
  }

  if (evType === "tool_result" || evType === "tool_error") {
    ctx.clearPostUsageTimer();
    ctx.resetThinkingOnlyStartedAt();
    ctx.touchIdleTimer();
    if (ctx.checkCumulativeNoOutputCap()) return "handled_return";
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
    const { payloadToolId, finishedToolName, wasSalvageCandidate } = ctx.nativeToolTracker.finishTool(payload);
    if (
      !ctx.getSalvagedNativeToolCall() &&
      !ctx.getHasEmittedToolCall() &&
      ((isCloudLocalHijackTool(finishedToolName) && !ctx.cloudToolGuard.isHarmlessReadOnlyTool(finishedToolName)) || wasSalvageCandidate) &&
      (ctx.leadGuard.isHijackGuardActive() || (ctx.guardCloudToolStartEarlyStop && !ctx.getHasEmittedText()))
    ) {
      ctx.abortForCloudToolHijack(
        `AWS Quick ${ctx.agentMode} mode invoked cloud tool '${finishedToolName}' instead of client <tool_call>.`,
      );
      return "handled_return";
    }
    const resDecision = ctx.cloudToolGuard.onToolResult(rawPayloadToolId, rawPayloadToolName, payload);
    if (resDecision.action === "block") {
      ctx.abortForCloudToolBlocked(
        createCloudToolBlockedError({
          toolName: resDecision.toolName,
          reason: resDecision.reason,
          reasonKind: resDecision.reasonKind,
          retryablePlainChat: false,
        }),
      );
      return "handled_return";
    }
    ctx.proto.onCloudToolResult(payloadToolId, finishedToolName);
    ctx.rearmPostUsageIfNeeded();
    return "handled_continue";
  }

  return "unhandled";
}
