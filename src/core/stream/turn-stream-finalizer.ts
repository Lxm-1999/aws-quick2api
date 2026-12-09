import type WebSocket from "ws";
import type { QuickFrameDecoder, QuickFrameEncoder } from "../../aws-quick/ws-transport.js";
import { recordUpstreamAnomaly } from "../../services/upstream-anomalies.js";
import { extendHashWithAssistantTurn } from "../../utils/hash.js";
import type { QuickAttachment } from "../media-utils.js";
import {
  isLikelyCloudToolHijackReply,
  type StreamingToolCallEvent,
  type StreamingToolCallFilter,
} from "../tool-bridge.js";
import { findMissingRequiredArgs } from "../tool-bridge/required-args.js";
import type { TurnProtocolTracker } from "../turn-protocol-state.js";
import {
  GatewayError,
  type GatewayStreamEvent,
  type NormalizedToolCall,
  type ParsedProtocolTurn,
} from "../types.js";
import type { StreamingUiTagSanitizer } from "../ui-tag-sanitizer.js";
import { isLikelySoftRefusal } from "../upstream-errors.js";
import { computeWarmSystemPromptTag, type WarmSessionPool } from "../warm-session-pool.js";
import type { StreamingAccountPiiRedactor } from "./account-pii-redactor.js";
import type { ThreadAttachmentRef } from "./cloud-tool-guard.js";
import type { NativeToolTracker } from "./native-tool-tracker.js";
import type { StreamLeadGuard } from "./stream-lead-guard.js";
import type { WsDrainManager } from "./ws-drain-manager.js";
import type { WsFrameGuard } from "./ws-frame-guard.js";

export interface TurnStreamFinalizerContext {
  ws: WebSocket;
  slotId: string;
  apiKey?: string;
  proxyUrl?: string;
  outpostId: string;
  surfaceType: string;
  appVersion: string;
  surfaceName: "desktop" | "web";
  actorArn?: string;
  isIncognito: boolean;
  isWarmIncremental: boolean;
  isInternalHelperCall: boolean;
  allowTaskStreamScope?: boolean;
  chatAgentId?: string;
  warmGeneration?: number;
  totalChunks: number;
  attachments: QuickAttachment[];
  hasThreadAttachments?: boolean;
  mergedThreadAttachmentRefs: ThreadAttachmentRef[];
  turn: ParsedProtocolTurn;
  agentMode: "fast" | "balanced" | "smart" | "advanced";
  encodeFrame: QuickFrameEncoder;
  decodeFrame: QuickFrameDecoder;
  warmPool: WarmSessionPool;
  drainManager: WsDrainManager;
  frameGuard: WsFrameGuard;
  proto: TurnProtocolTracker;
  leadGuard: StreamLeadGuard;
  piiRedactor: StreamingAccountPiiRedactor;
  nativeToolTracker: NativeToolTracker;
  toolFilter: StreamingToolCallFilter | null;
  uiTagSanitizer: StreamingUiTagSanitizer;
  guardFastCloudToolHijack?: boolean;
  guardCloudToolStartEarlyStop?: boolean;
  completedStreamToolCalls: NormalizedToolCall[];
  assistantTextSegments: string[];
  onTurnCompleted?: (
    nextPrefixHashes: string[],
    meta: {
      emittedToolCallsCount: number;
      responseText?: string;
      attachmentRefs?: ThreadAttachmentRef[];
    },
  ) => void;
  isEnded: () => boolean;
  setEnded: (val: boolean) => void;
  setWsParked: (val: boolean) => void;
  getSawRealThinking: () => boolean;
  getHasEmittedText: () => boolean;
  getHasEmittedToolCall: () => boolean;
  getAssistantOutputText: () => string;
  getCurrentTextSegment: () => string;
  getSalvagedNativeToolCall: () => boolean;
  getTrimmedParallelToolCalls: () => boolean;
  getIntermediateChunkChars: () => number;
  getIntermediateChunkCloudToolUsed: () => boolean;
  getLastSentMessageId: () => string | undefined;
  getRecvBufLength: () => number;
  clearPendingRoutedThinking: () => void;
  consumePendingLateRoutingCorrection: () => string | null;
  clearAllStreamTimers: () => void;
  flushPendingRoutedThinking: () => void;
  flushAggregatedTurnUsage: () => void;
  flushBufferedTextBeforeToolCall: () => boolean;
  flushPiiThinkingTail: () => void;
  flushStopMatcherTail: () => void;
  emitAssistantTextChunk: (chunk: string) => boolean;
  emitPostGuardChunks: (chunksToEmit: string[]) => boolean;
  emitStreamingToolEvents: (events: StreamingToolCallEvent[]) => void;
  abortPseudo200QuotaLimit: () => void;
  abortPseudo200ContentFilter: (allowParkWs?: boolean) => void;
  abortForCloudToolHijack: (reason: string) => void;
  abortForSoftRefusal: (reason: string) => void;
  detachTurnWsListeners: () => void;
  endActiveWsOnce: () => void;
  push: (item: GatewayStreamEvent | { type: "__error"; error: Error }) => void;
}

/**
 * Finalizes an AWS Quick turn at stream completion or abnormal termination:
 * flushes lead/post/tool/PII/stop-sequence buffers, guards mid-stream tool truncation & empty turns,
 * computes next-turn warm prefix hashes, parks reusable WS threads, and emits final `done`.
 */
export function finalizeTurnStream(
  ctx: TurnStreamFinalizerContext,
  realThreadId: string,
  allowParkWs = true,
  abnormalEnd = false,
  via?: string,
): void {
  if (ctx.isEnded()) return;
  const normalVia = !via || via === "upstream_message_complete" || via === "upstream_stream_ended";
  const earlyEnd = abnormalEnd || !normalVia;
  if (!normalVia) {
    console.warn(
      JSON.stringify({
        event: "turn_finalized_early",
        via,
        slotId: ctx.slotId,
        hasUsage: ctx.proto.hasUsage(),
        hasEmittedText: ctx.getHasEmittedText(),
        hasEmittedToolCall: ctx.getHasEmittedToolCall(),
      }),
    );
  }
  ctx.clearAllStreamTimers();
  const sawRealThinking = ctx.getSawRealThinking();
  const prefixEof = ctx.leadGuard.finalizePrefixesAtEof({
    sawRealThinking,
    hasEmittedToolCall: ctx.getHasEmittedToolCall(),
  });
  if (prefixEof.kind === "abort_quota_limit") {
    ctx.clearPendingRoutedThinking();
    ctx.abortPseudo200QuotaLimit();
    return;
  }
  if (prefixEof.kind === "abort_content_filter") {
    ctx.abortPseudo200ContentFilter(allowParkWs);
    return;
  }
  if (prefixEof.shouldFlushRoutedThinking) {
    ctx.flushPendingRoutedThinking();
  }
  if (prefixEof.emitText && ctx.emitAssistantTextChunk(prefixEof.emitText)) return;
  const hadHijackGuardBeforeFlush = ctx.leadGuard.isHijackGuardActive();
  let stopReason: "stop" | "tool_calls" = "stop";
  let emittedToolCalls: Array<{ id: string; name: string; args?: unknown }> = [];
  const flushedToolFilter = ctx.toolFilter ? ctx.toolFilter.flushIncremental() : null;
  if (
    flushedToolFilter &&
    ((earlyEnd && flushedToolFilter.truncated) || flushedToolFilter.truncatedMidString)
  ) {
    ctx.setEnded(true);
    ctx.push({
      type: "__error",
      error: new GatewayError(
        "AWS Quick truncated tool-call arguments mid-stream before completion; aborted to protect client files.",
        502,
        "upstream_truncated_tool_call",
      ),
    });
    ctx.drainManager.safeCloseWs();
    return;
  }
  if (flushedToolFilter?.truncated) {
    // Auto-closed brackets can yield a syntactically valid but incomplete call (e.g. Write without `content`).
    let incompleteTool = "";
    let missingKeys: string[] = [];
    for (const ev of flushedToolFilter.events) {
      if (ev.kind !== "tool_call_end") continue;
      const tool = ctx.turn.tools.find((t) => t.name === ev.call.name || t.wireName === ev.call.name);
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
      ctx.setEnded(true);
      ctx.push({
        type: "__error",
        error: new GatewayError(
          "AWS Quick truncated tool-call arguments before required fields were sent; aborted to protect client files.",
          502,
          "upstream_truncated_tool_call",
        ),
      });
      ctx.drainManager.safeCloseWs();
      return;
    }
  }
  const finalOrdered = flushedToolFilter ? flushedToolFilter.ordered : [];
  const hasFinalToolEvents = finalOrdered.some((item) => item.kind !== "text");
  if (ctx.leadGuard.isPostGuardActive() && ctx.completedStreamToolCalls.length === 0 && !hasFinalToolEvents) {
    let deferredTail = "";
    for (const item of finalOrdered) {
      if (item.kind === "text") {
        const cleanRem = ctx.uiTagSanitizer.feed(item.text);
        if (cleanRem) deferredTail += cleanRem;
      }
    }
    const tailText = ctx.uiTagSanitizer.flush();
    if (tailText) deferredTail += tailText;
    const postEof = ctx.leadGuard.finalizePostGuardWithTail(deferredTail);
    if (postEof.kind === "abort_cloud_tool_hijack") {
      ctx.abortForCloudToolHijack(postEof.reason);
      return;
    }
    if (postEof.kind === "abort_soft_refusal") {
      ctx.abortForSoftRefusal(postEof.reason);
      return;
    }
    if (ctx.emitPostGuardChunks(postEof.bufferedChunks)) return;
    if (deferredTail) {
      if (postEof.bufferedChunks.length === 0) {
        ctx.flushPendingRoutedThinking();
      }
      if (ctx.emitAssistantTextChunk(deferredTail)) return;
    }
  } else {
    if (hasFinalToolEvents) {
      if (ctx.flushBufferedTextBeforeToolCall()) return;
    } else {
      if (ctx.emitPostGuardChunks(ctx.leadGuard.flushPostGuardBuffers())) return;
    }
    for (const item of finalOrdered) {
      if (ctx.isEnded()) return;
      if (item.kind === "text") {
        const cleanRem = ctx.uiTagSanitizer.feed(item.text);
        if (cleanRem && ctx.emitAssistantTextChunk(cleanRem)) return;
      } else {
        ctx.emitStreamingToolEvents([item]);
      }
    }
    const tailText = ctx.uiTagSanitizer.flush();
    if (tailText && ctx.emitAssistantTextChunk(tailText)) return;
  }
  ctx.flushPiiThinkingTail();
  ctx.flushStopMatcherTail();
  if (ctx.isEnded()) return;
  const finalMetrics = ctx.proto.buildFinalMetrics();
  const assistantOutputText = ctx.getAssistantOutputText();
  const hasEmittedText = ctx.getHasEmittedText();
  const hasVisibleOutput =
    hasEmittedText || assistantOutputText.length > 0 || ctx.completedStreamToolCalls.length > 0;
  const unclosedSalvageCandidate = ctx.nativeToolTracker.findUnclosedSalvageCandidate();
  if (
    !hasVisibleOutput &&
    !ctx.getSalvagedNativeToolCall() &&
    !ctx.getHasEmittedToolCall() &&
    unclosedSalvageCandidate &&
    (hadHijackGuardBeforeFlush ||
      Boolean(ctx.guardFastCloudToolHijack) ||
      (ctx.guardCloudToolStartEarlyStop && !hasEmittedText))
  ) {
    ctx.abortForCloudToolHijack(
      `AWS Quick ${ctx.agentMode} mode invoked native tool '${unclosedSalvageCandidate.name || "unknown"}' without emitting arguments or client <tool_call>.`,
    );
    return;
  }
  // A turn that produced real thinking but no text and no tool call is a truncated reply (observed:
  // upstream stops right after thinking). Surface it as `thinking_only_retry` instead of a silent `stop`,
  // so the engine can continue the turn. Same handling as a fully empty turn (no failover).
  const thinkingOnlyTurn = !hasVisibleOutput && !ctx.getHasEmittedToolCall() && sawRealThinking;
  if (
    !hasVisibleOutput &&
    (thinkingOnlyTurn || (!sawRealThinking && (!finalMetrics || finalMetrics.outputTokens <= 0)))
  ) {
    if (!thinkingOnlyTurn) {
      recordUpstreamAnomaly("empty_upstream_turn", ctx.proto.hasUsage() ? "with_usage" : "no_usage");
    }
    console.warn(
      JSON.stringify({
        event: thinkingOnlyTurn ? "thinking_only_turn" : "empty_upstream_turn",
        slotId: ctx.slotId,
        hasUsage: ctx.proto.hasUsage(),
        outputTokens: finalMetrics?.outputTokens ?? 0,
        sawRealThinking,
        via: via ?? "upstream",
      }),
    );
    let reclaimedPrimaryOnEmpty = false;
    if (
      allowParkWs &&
      ctx.getRecvBufLength() === 0 &&
      !ctx.drainManager.isDeferredGraceClose() &&
      ctx.warmPool.isPrimarySharedWs(ctx.slotId, ctx.ws)
    ) {
      ctx.detachTurnWsListeners();
      ctx.endActiveWsOnce();
      reclaimedPrimaryOnEmpty = ctx.warmPool.releaseUntouchedWs(ctx.slotId, ctx.ws);
    }
    ctx.setWsParked(reclaimedPrimaryOnEmpty);
    ctx.setEnded(true);
    ctx.push({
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
      ctx.drainManager.safeCloseWs();
    }
    return;
  }
  const corrected = ctx.consumePendingLateRoutingCorrection();
  if (corrected) {
    ctx.push({
      type: "thinking",
      text: `\n[AWS Quick] actual_routed=${corrected}\n`,
      lateRoutingCorrection: true,
      actualRoutedModel: corrected,
    });
  }
  if (ctx.completedStreamToolCalls.length > 0) {
    emittedToolCalls = ctx.completedStreamToolCalls.map((tc) => {
      const matchedTool = ctx.turn.tools.find((t) => t.name === tc.name || t.wireName === tc.name);
      return { id: tc.id, name: matchedTool?.name || tc.name, args: tc.argsObject ?? tc.argumentsJson };
    });
    stopReason = "tool_calls";
  }
  ctx.flushAggregatedTurnUsage();
  let parkedForReuse = false;
  const effectiveFinishThreadId = ctx.frameGuard.getEffectiveFinishThreadId(realThreadId);
  const defaultWindow = 1_000_000;
  const effectiveContextWindow = ctx.proto.getMaxContextWindow() > 0 ? ctx.proto.getMaxContextWindow() : defaultWindow;
  const nearUpstreamContextLimit =
    ctx.proto.getMaxContextPercent() >= 80 ||
    ctx.proto.getMaxTotalTokens() >= Math.floor(effectiveContextWindow * 0.8);
  const cloudWorkspaceHijacked =
    ctx.turn.tools.length > 0 &&
    ctx.turn.toolChoice !== "none" &&
    ctx.completedStreamToolCalls.length === 0 &&
    (/qw-file:\/\/workspace\//i.test(assistantOutputText) ||
      isLikelyCloudToolHijackReply(assistantOutputText) ||
      isLikelySoftRefusal(assistantOutputText));
  const hasUnparsedNonStreamBareFence =
    !ctx.turn.stream &&
    ctx.turn.tools.length > 0 &&
    ctx.turn.toolChoice !== "none" &&
    ctx.completedStreamToolCalls.length === 0 &&
    /(?:^|\n)[`~]{3,}[ \t]*\n[ \t]*<tool_call>[\s\S]*?<\/tool_call>[ \t]*\n[`~]{3,}[ \t]*$/i.test(
      assistantOutputText.trim(),
    );
  const parkBlockedBy = [
    !ctx.turn.currentInputPrefixHash && "noPrefixHash",
    earlyEnd && "earlyEnd",
    ctx.piiRedactor.didRedact() && "piiRedacted",
    ctx.getTrimmedParallelToolCalls() && "trimmedParallelToolCalls",
    hasUnparsedNonStreamBareFence && "unparsedBareFence",
    !(ctx.completedStreamToolCalls.length > 0 || !isLikelySoftRefusal(assistantOutputText)) && "softRefusal",
    cloudWorkspaceHijacked && "cloudWorkspaceHijacked",
    nearUpstreamContextLimit && "nearUpstreamContextLimit",
    ctx.getIntermediateChunkChars() > 96 && "intermediateChunkChars",
    ctx.getIntermediateChunkCloudToolUsed() && "intermediateChunkCloudToolUsed",
  ].filter(Boolean);
  if (parkBlockedBy.length > 0) {
    console.info(
      JSON.stringify({
        event: "park_skipped",
        slotId: ctx.slotId,
        blockedBy: parkBlockedBy,
        maxContextPercent: ctx.proto.getMaxContextPercent(),
        maxTotalTokens: ctx.proto.getMaxTotalTokens(),
        contextWindow: ctx.proto.getMaxContextWindow(),
        intermediateChunkChars: ctx.getIntermediateChunkChars(),
        totalChunks: ctx.totalChunks,
      }),
    );
  }
  // When `parallel_tool_calls: false` / `disable_parallel_tool_use: true` trimmed extra tool calls,
  // skip parking this thread so Turn 2 replays the exact single-tool history instead of diverging
  // from the upstream thread (which still remembers attempting the dropped parallel tool call).
  if (
    ctx.turn.currentInputPrefixHash &&
    !earlyEnd &&
    !ctx.piiRedactor.didRedact() &&
    !ctx.getTrimmedParallelToolCalls() &&
    !ctx.getSalvagedNativeToolCall() &&
    !hasUnparsedNonStreamBareFence &&
    (ctx.completedStreamToolCalls.length > 0 || !isLikelySoftRefusal(assistantOutputText)) &&
    !cloudWorkspaceHijacked &&
    !nearUpstreamContextLimit &&
    ctx.getIntermediateChunkChars() <= 96 &&
    !ctx.getIntermediateChunkCloudToolUsed()
  ) {
    const rawNextHashes: string[] = [];
    if (stopReason === "stop" && assistantOutputText.trim().length > 0) {
      rawNextHashes.push(extendHashWithAssistantTurn(ctx.turn.currentInputPrefixHash, assistantOutputText));
    } else if (stopReason === "tool_calls" && emittedToolCalls.length > 0) {
      rawNextHashes.push(
        extendHashWithAssistantTurn(ctx.turn.currentInputPrefixHash, assistantOutputText, emittedToolCalls),
      );
      const currentTextSegment = ctx.getCurrentTextSegment();
      const finalSegments =
        currentTextSegment.length > 0
          ? [...ctx.assistantTextSegments, currentTextSegment]
          : ctx.assistantTextSegments;
      if (finalSegments.length >= 2) {
        // Anthropic joins multiple text blocks around tool_use with `\n`; OpenAI Responses trims each item then joins with `\n`.
        rawNextHashes.push(
          extendHashWithAssistantTurn(ctx.turn.currentInputPrefixHash, finalSegments.join("\n"), emittedToolCalls),
        );
        const trimmedJoined = finalSegments
          .map((s) => s.trim())
          .filter(Boolean)
          .join("\n");
        if (trimmedJoined) {
          rawNextHashes.push(
            extendHashWithAssistantTurn(ctx.turn.currentInputPrefixHash, trimmedJoined, emittedToolCalls),
          );
        }
      }
      if (assistantOutputText.trim().length > 0) {
        rawNextHashes.push(extendHashWithAssistantTurn(ctx.turn.currentInputPrefixHash, "", emittedToolCalls));
      }
    }
    const nextHashes = [...new Set(rawNextHashes)];
    if (nextHashes.length > 0) {
      ctx.onTurnCompleted?.(nextHashes, {
        emittedToolCallsCount: emittedToolCalls.length,
        responseText: assistantOutputText,
        ...(ctx.mergedThreadAttachmentRefs.length > 0 ? { attachmentRefs: ctx.mergedThreadAttachmentRefs } : {}),
      });
      ctx.detachTurnWsListeners();
      const canCleanlyParkWs = allowParkWs && ctx.getRecvBufLength() === 0;
      if (!ctx.allowTaskStreamScope) {
        if (canCleanlyParkWs) {
          ctx.endActiveWsOnce();
        }
        // Guard `editKey` registration against theoretical shared-API-key Turn-1 collisions:
        // only enable native `edit_message` Retry/Edit when the caller supplies a high-entropy explicit
        // session identifier (`hdr_`/`pck_`/`meta_`/`usr_`, excluding implicit `anc_` and weak `hdrw_`/`pckw_`/`metaw_`/`usrw_`)
        // OR the conversation already spans >= 2 completed prior assistant turns.
        const hasExplicitSessionKey =
          Boolean(ctx.turn.conversationKey) &&
          !/(?:^|:)(?:anc|hdrw|pckw|metaw|usrw)_/.test(ctx.turn.conversationKey!);
        const allowEditKey = hasExplicitSessionKey || (ctx.turn.priorAssistantTurns ?? 0) >= 2;
        const systemPromptTag = computeWarmSystemPromptTag(
          ctx.turn.systemPromptStable,
          ctx.turn.systemPrompt,
          ctx.turn.structuredOutputPrompt,
          ctx.turn.systemPromptInitialMid,
        );
        const threadHasAttachments = Boolean(ctx.hasThreadAttachments || ctx.attachments.length > 0);
        const turnHasFilesOrImages = Boolean(
          (ctx.turn.files && ctx.turn.files.length > 0) ||
            ctx.turn.images.length > 0 ||
            (ctx.turn.incrementalUserText || ctx.turn.fullTranscriptText).includes("[DOCUMENT]\n"),
        );
        const lastSentMessageId = ctx.getLastSentMessageId();
        parkedForReuse = ctx.warmPool.park({
          scope: ctx.turn.scope,
          conversationKey: ctx.turn.conversationKey,
          slotId: ctx.slotId,
          isIncognito: ctx.isIncognito,
          ...(ctx.chatAgentId ? { chatAgentId: ctx.chatAgentId } : {}),
          ...(ctx.warmGeneration !== undefined ? { expectedGeneration: ctx.warmGeneration } : {}),
          systemPromptTag,
          prefixHashes: nextHashes,
          // Never register `editKey` on attachment/file/image-bearing threads so another caller sharing
          // the same sub-key cannot branch onto a cloud workspace containing uploaded or attached files.
          ...(ctx.totalChunks === 1 &&
          lastSentMessageId &&
          ctx.turn.priorPrefixHash &&
          !ctx.isInternalHelperCall &&
          allowEditKey &&
          !threadHasAttachments &&
          !turnHasFilesOrImages
            ? { editPrefixHash: ctx.turn.priorPrefixHash, lastUserMessageId: lastSentMessageId }
            : {}),
          threadId: effectiveFinishThreadId,
          rootThreadId: ctx.frameGuard.getEffectiveRootThreadId(),
          priority: ctx.isWarmIncremental || ctx.turn.estimatedInputTokens >= 1_500 ? 2 : 1,
          ...(threadHasAttachments ? { hasAttachments: true } : {}),
          ...(ctx.mergedThreadAttachmentRefs.length > 0 ? { attachmentRefs: ctx.mergedThreadAttachmentRefs } : {}),
          ...(canCleanlyParkWs
            ? {
                ws: ctx.ws,
                outpostId: ctx.outpostId,
                encodeFrame: ctx.encodeFrame,
                sharedHandleMeta: {
                  decodeFrame: ctx.decodeFrame,
                  surfaceType: ctx.surfaceType,
                  appVersion: ctx.appVersion,
                  surfaceName: ctx.surfaceName,
                  ...(ctx.actorArn ? { actorArn: ctx.actorArn } : {}),
                },
                apiKey: ctx.apiKey,
                proxyUrl: ctx.proxyUrl,
                lastAckSeq: ctx.proto.getLastAckSequence(),
              }
            : {}),
        });
      }
    }
  }
  let reclaimedPrimary = false;
  if (
    !parkedForReuse &&
    !ctx.drainManager.isDeferredGraceClose() &&
    allowParkWs &&
    ctx.getRecvBufLength() === 0 &&
    ctx.warmPool.isPrimarySharedWs(ctx.slotId, ctx.ws)
  ) {
    ctx.detachTurnWsListeners();
    ctx.endActiveWsOnce();
    reclaimedPrimary = ctx.warmPool.releaseUntouchedWs(ctx.slotId, ctx.ws);
  }
  ctx.setWsParked(parkedForReuse || reclaimedPrimary);
  ctx.setEnded(true);
  ctx.push({ type: "done", stopReason });
  if (!parkedForReuse && !reclaimedPrimary && !ctx.drainManager.isDeferredGraceClose()) {
    ctx.drainManager.safeCloseWs();
  }
}
