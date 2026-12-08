import crypto from "node:crypto";
import WebSocket from "ws";
import {
  decodeCloudOutputFrame,
  decodeGatewayFrame,
  drainEventStream,
  encodeCloudInputFrame,
  encodeGatewayJsonFrame,
} from "../../aws-quick/event-stream-cbor.js";
import type { parseQuickCredential } from "../../aws-quick/outpost-singleton.js";
import type { ModelSelection } from "../../aws-quick/types.js";
import {
  APP_VERSION,
  dialQuickWebSocket,
  SURFACE_TYPE,
  type DialedQuickWs,
  type QuickFrameDecoder,
  type QuickFrameEncoder,
  type QuickWebSocketFactory,
} from "../../aws-quick/ws-transport.js";
import type { UpstreamKeyPool } from "../key-pool.js";
import {
  isInlineableNormalizedFile,
  jsonStringUtf8Bytes,
  MAX_WS_PAYLOAD_UTF8_BYTES,
  WS_FRAME_ENVELOPE_MARGIN_BYTES,
} from "../media-utils.js";
import { shouldOffloadPromptToOob } from "../turn-attachment-builder.js";
import type { UpstreamAccountIdentity } from "../stream/account-pii-redactor.js";
import type { ThreadAttachmentRef } from "../stream/cloud-tool-guard.js";
import { GatewayError, type ParsedProtocolTurn } from "../types.js";
import { computeWarmSystemPromptTag, type WarmSessionPool } from "../warm-session-pool.js";
import {
  cacheConnectedOAuthUserIdentity,
  extractConnectedUserIdentity,
  safeCloseWs,
  sendSessionConnectHandshake,
  sleepAbortable,
  type TurnEditBranch,
} from "./engine-helpers.js";

export interface WarmBorrowState {
  activeEditBranch?: TurnEditBranch;
  warmThreadId?: string;
  threadId: string;
  effectiveRootThreadId: string;
  isWarmIncremental: boolean;
  hasThreadAttachments: boolean;
  threadAttachments: ThreadAttachmentRef[];
  readonly reusedOutpostId?: string;
  hasReusedWs(): boolean;
  isReusedWsDeadOrClosed(): boolean;
  safeCloseReusedWs(): void;
  tryAdoptReusedWs(): { ws: WebSocket; alreadyTrackedActive: boolean } | undefined;
}

export function borrowWarmOrEditBranch(params: {
  warmPool: WarmSessionPool;
  turn: ParsedProtocolTurn;
  selection: ModelSelection;
  slotId: string;
  isIncognito: boolean;
  normalizedChatAgentId?: string;
  hasActiveClientTools: boolean;
  forceColdReplay?: boolean;
  initialEditBranch?: TurnEditBranch;
}): WarmBorrowState {
  const {
    warmPool,
    turn,
    selection,
    slotId,
    isIncognito,
    normalizedChatAgentId,
    hasActiveClientTools,
    forceColdReplay,
    initialEditBranch,
  } = params;

  let activeEditBranch = initialEditBranch;
  const warmSysTag = computeWarmSystemPromptTag(
    turn.systemPromptStable,
    turn.systemPrompt,
    turn.structuredOutputPrompt,
    turn.systemPromptInitialMid,
  );
  let warmHit =
    !activeEditBranch &&
      selection.lane !== "task" &&
      !forceColdReplay &&
      turn.priorPrefixHash &&
      turn.incrementalUserText !== undefined
      ? warmPool.lookup(
        turn.scope,
        turn.conversationKey,
        slotId,
        isIncognito,
        turn.priorPrefixHash,
        normalizedChatAgentId,
        warmSysTag,
      )
      : undefined;

  // AWS Quick's upstream `edit_message` handler strips `payload.custom_prompt` on the branched turn,
  // which drops client `<tool_call>` schemas and triggers `"No devices are accessible from this turn"`.
  // When client tools are active on a Retry/Edit (`editOriginalMessageId`), return the borrowed Primary
  // Shared WS untouched so `takeStandby` immediately reuses the same open WS with 0 reconnects via `user_message`.
  if (!activeEditBranch && warmHit?.editOriginalMessageId) {
    if (hasActiveClientTools) {
      if (warmHit.reusedWs && warmHit.reusedWs.readyState === WebSocket.OPEN) {
        if (!warmPool.releaseUntouchedWs(slotId, warmHit.reusedWs)) {
          safeCloseWs(warmHit.reusedWs);
        }
      }
      warmHit = undefined;
    } else {
      activeEditBranch = {
        ...(warmHit.reusedWs ? { ws: warmHit.reusedWs } : {}),
        outpostId: warmHit.reusedOutpostId || "web0",
        originalMessageId: warmHit.editOriginalMessageId,
        rootSessionId: warmHit.rootThreadId,
        threadId: warmHit.threadId,
      };
    }
  }

  let warmThreadId = activeEditBranch ? activeEditBranch.threadId : warmHit?.threadId;
  const rootThreadId = activeEditBranch ? activeEditBranch.rootSessionId : warmHit?.rootThreadId;
  let reusedWs = activeEditBranch ? activeEditBranch.ws : warmHit?.reusedWs;
  let isWarmIncremental = Boolean(activeEditBranch || warmThreadId);
  const hasThreadAttachments = Boolean(warmHit?.hasThreadAttachments);
  let threadAttachments: ThreadAttachmentRef[] = warmHit?.threadAttachments ? [...warmHit.threadAttachments] : [];
  const reusedOutpostId = warmHit?.reusedOutpostId;

  let tempReusedDead = false;
  let reusedWsTrackedActive = false;
  const onTempReusedDead = () => {
    tempReusedDead = true;
  };
  if (reusedWs) {
    warmPool.trackActiveWsStart(slotId);
    reusedWsTrackedActive = true;
    reusedWs.on("error", onTempReusedDead);
    reusedWs.on("close", onTempReusedDead);
    if (activeEditBranch?.handoffErrListener) {
      reusedWs.off("error", activeEditBranch.handoffErrListener);
      activeEditBranch.handoffErrListener = undefined;
    }
  }
  const safeCloseReusedWs = () => {
    if (reusedWsTrackedActive) {
      reusedWsTrackedActive = false;
      warmPool.trackActiveWsEnd(slotId);
    }
    if (!reusedWs) return;
    const dead = reusedWs;
    reusedWs = undefined;
    dead.off("error", onTempReusedDead);
    dead.off("close", onTempReusedDead);
    if (!tempReusedDead && dead.readyState === WebSocket.OPEN && warmPool.releaseUntouchedWs(slotId, dead)) {
      return;
    }
    safeCloseWs(dead);
  };

  if (reusedWs && (tempReusedDead || reusedWs.readyState !== WebSocket.OPEN)) {
    safeCloseReusedWs();
    if (isIncognito) {
      activeEditBranch = undefined;
      warmThreadId = undefined;
      isWarmIncremental = false;
      threadAttachments = [];
    } else if (activeEditBranch) {
      activeEditBranch.ws = undefined;
    }
  }
  const threadId = warmThreadId || crypto.randomUUID();
  const effectiveRootThreadId = rootThreadId || threadId;

  return {
    activeEditBranch,
    warmThreadId,
    threadId,
    effectiveRootThreadId,
    isWarmIncremental,
    hasThreadAttachments,
    threadAttachments,
    reusedOutpostId,
    hasReusedWs: () => Boolean(reusedWs),
    isReusedWsDeadOrClosed: () => Boolean(reusedWs && (tempReusedDead || reusedWs.readyState !== WebSocket.OPEN)),
    safeCloseReusedWs,
    tryAdoptReusedWs: () => {
      if (reusedWs && !tempReusedDead && reusedWs.readyState === WebSocket.OPEN) {
        const adopted = reusedWs;
        reusedWs = undefined;
        adopted.off("error", onTempReusedDead);
        adopted.off("close", onTempReusedDead);
        const alreadyTrackedActive = reusedWsTrackedActive;
        reusedWsTrackedActive = false;
        return { ws: adopted, alreadyTrackedActive };
      }
      return undefined;
    },
  };
}

export async function ensureSlotHeadroomBeforeDial(params: {
  warmPool: WarmSessionPool;
  keyPool?: UpstreamKeyPool;
  slotId: string;
  signal?: AbortSignal;
}): Promise<void> {
  const { warmPool, keyPool, slotId, signal } = params;
  if (signal?.aborted) {
    throw new GatewayError("Request aborted before dialing upstream WebSocket.", 499, "client_aborted");
  }
  const activeForSlot = Math.max(
    warmPool.getActiveWsCount(slotId),
    keyPool ? keyPool.activeInflightForSlot(slotId) : 0,
  );
  const pendingStandby = warmPool.hasPendingStandbyDial(slotId) ? 1 : 0;
  const idleForSlot = warmPool.countIdleWsForSlot(slotId);
  if (activeForSlot + idleForSlot + pendingStandby > 4 && pendingStandby > 0) {
    warmPool.cancelPendingStandbyDial(slotId);
  }
  const overflow = activeForSlot + warmPool.countIdleWsForSlot(slotId) - 4;
  if (overflow > 0) {
    warmPool.evictParkedWsForSlot(slotId, overflow);
  }
  // Only wait for AWS's brief WS-reap settling window when the slot is actually near the 5-WS cap.
  const postEvictTotal = activeForSlot + warmPool.countIdleWsForSlot(slotId);
  const settleMs = postEvictTotal >= 4 ? warmPool.getEvictSettlingRemainingMs(slotId) : 0;
  if (settleMs > 0 && !signal?.aborted) {
    await sleepAbortable(settleMs, signal);
  }
  if (signal?.aborted) {
    throw new GatewayError("Request aborted before dialing upstream WebSocket.", 499, "client_aborted");
  }
}

interface SpeculativeDialState {
  dialed: DialedQuickWs;
  handshakeEstablished: boolean;
  sessionConnectSent: boolean;
  dead: boolean;
  trackedActive: boolean;
  bufferedFrames: Buffer[];
  connectedIdentity?: UpstreamAccountIdentity;
  detach: () => void;
}

export interface AdoptedTurnWs {
  ws: WebSocket;
  encodeFrame: QuickFrameEncoder;
  decodeFrame: QuickFrameDecoder;
  surfaceType: string;
  appVersion: string;
  surfaceName: "web" | "desktop";
  outpostId: string;
  actorArn?: string;
  connectedIdentity?: UpstreamAccountIdentity;
  isReusedOpenWs: boolean;
  isStandbyWs: boolean;
  alreadyTrackedActive: boolean;
  preSessionConnectSent: boolean;
  preBufferedFrames?: Buffer[];
}

export interface TurnWsSessionHandle {
  cleanupOnAbortOrError(): void;
  adoptOrDialFinalWs(): Promise<AdoptedTurnWs>;
}

export function startStandbyAndSpeculativeDial(params: {
  warmPool: WarmSessionPool;
  keyPool?: UpstreamKeyPool;
  slotId: string;
  apiKey: string;
  proxyUrl?: string;
  workingSessionId: string;
  isIncognito: boolean;
  isWeb: boolean;
  isOAuthAccount: boolean;
  cred: ReturnType<typeof parseQuickCredential>;
  turn: ParsedProtocolTurn;
  isWarmIncremental: boolean;
  effectiveOverridePromptText?: string;
  customPrompt: string | null;
  agentMode: ModelSelection["agentMode"];
  forceOobArchive?: boolean;
  warmState: WarmBorrowState;
  getWebSocketFactory: () => QuickWebSocketFactory | undefined;
  onConnectedIdentity?: (ident: UpstreamAccountIdentity) => void;
  scheduleStandbyWarmup: (
    keyPool: UpstreamKeyPool | undefined,
    slotId: string,
    delayMs?: number,
    opts?: { ignoreBackoff?: boolean },
  ) => void;
}): TurnWsSessionHandle {
  const {
    warmPool,
    keyPool,
    slotId,
    apiKey,
    proxyUrl,
    workingSessionId,
    isIncognito,
    isWeb,
    isOAuthAccount,
    cred,
    turn,
    isWarmIncremental,
    effectiveOverridePromptText,
    customPrompt,
    agentMode,
    forceOobArchive,
    warmState,
    getWebSocketFactory,
    onConnectedIdentity,
    scheduleStandbyWarmup,
  } = params;

  const ensureHeadroomBeforeDial = () =>
    ensureSlotHeadroomBeforeDial({
      warmPool,
      keyPool,
      slotId,
      signal: turn.signal,
    });

  // Instant cold-turn acceleration: pop a pre-warmed `session_established` standby WS if available
  // (saves ~1.9s on direct connections and ~7.1s on residential SOCKS5 proxies!).
  let standbyHit = !warmState.hasReusedWs() && !turn.signal?.aborted
    ? warmPool.takeStandby(slotId, isIncognito)
    : undefined;
  let tempStandbyDead = false;
  let standbyTrackedActive = false;
  const onTempStandbyDead = () => {
    tempStandbyDead = true;
  };
  if (standbyHit) {
    warmPool.trackActiveWsStart(slotId);
    standbyTrackedActive = true;
    standbyHit.ws.on("error", onTempStandbyDead);
    standbyHit.ws.on("close", onTempStandbyDead);
    // Early non-blocking WS ping: surfaces half-open residential proxy RST during OOB upload
    // instead of waiting 10s on `standbyLivenessTimer` afterward.
    try {
      standbyHit.ws.ping();
    } catch { }
  }
  const safeCloseStandbyWs = () => {
    if (standbyTrackedActive) {
      standbyTrackedActive = false;
      warmPool.trackActiveWsEnd(slotId);
    }
    if (!standbyHit) return;
    const stale = standbyHit.ws;
    standbyHit = undefined;
    stale.off("error", onTempStandbyDead);
    stale.off("close", onTempStandbyDead);
    if (!tempStandbyDead && stale.readyState === WebSocket.OPEN && warmPool.releaseUntouchedWs(slotId, stale)) {
      return;
    }
    safeCloseWs(stale);
  };

  // Speculative parallel WS dial + `session_connect` handshake during OOB attachment/text uploads.
  // Overlaps the ~900-1000ms WS connect+handshake RTT behind OOB upload without risking leaks on abort/error.
  let specCancelled = false;
  let specAbort: AbortController | null = null;
  let specAbortForwardCleanup: (() => void) | null = null;
  let specPromise: Promise<SpeculativeDialState | null> | null = null;
  const cancelSpeculativeDial = () => {
    specCancelled = true;
    specAbort?.abort();
    specAbortForwardCleanup?.();
    specAbortForwardCleanup = null;
    if (specPromise) {
      void specPromise.then((st) => {
        if (!st) return;
        st.detach();
        if (st.trackedActive) {
          st.trackedActive = false;
          warmPool.trackActiveWsEnd(slotId);
        }
        safeCloseWs(st.dialed.ws);
      });
      specPromise = null;
    }
  };

  const rawSourceFiles = isWarmIncremental ? (turn.incrementalFiles ?? []) : (turn.files ?? []);
  const nonInlineSourceFiles = rawSourceFiles.filter((f) => !isInlineableNormalizedFile(f));
  const rawSourceImages = isWarmIncremental ? (turn.incrementalImages ?? []) : turn.images;
  const rawPromptEst =
    effectiveOverridePromptText !== undefined
      ? effectiveOverridePromptText
      : isWarmIncremental
        ? turn.incrementalUserText
        : turn.fullTranscriptText;
  const willLikelyUseOob =
    !warmState.hasReusedWs() &&
    !standbyHit &&
    !turn.signal?.aborted &&
    ((isOAuthAccount && Boolean(cred.oauth)) || (isWeb && Boolean(cred.web))) &&
    (nonInlineSourceFiles.length > 0 ||
      rawSourceImages.length > 0 ||
      shouldOffloadPromptToOob({
        promptJsonBytes: jsonStringUtf8Bytes(rawPromptEst || ""),
        customPromptBytes: jsonStringUtf8Bytes(customPrompt || ""),
        safeSingleFrameTotal: Math.max(4_096, MAX_WS_PAYLOAD_UTF8_BYTES - WS_FRAME_ENVELOPE_MARGIN_BYTES),
        hasClientTools: turn.tools.length > 0 && turn.toolChoice !== "none",
        agentMode,
        forceOobArchive,
      }));

  if (willLikelyUseOob) {
    const oauthClientIdForSpec = cred.mode === "oauth" ? cred.oauth?.clientId : undefined;
    specAbort = new AbortController();
    if (turn.signal) {
      if (turn.signal.aborted) {
        specAbort.abort();
      } else {
        const onParentAbort = () => specAbort?.abort();
        turn.signal.addEventListener("abort", onParentAbort, { once: true });
        specAbortForwardCleanup = () => turn.signal?.removeEventListener("abort", onParentAbort);
      }
    }
    const localSpecSignal = specAbort.signal;
    specPromise = (async (): Promise<SpeculativeDialState | null> => {
      try {
        const dialed = await dialQuickWebSocket({
          apiKey,
          workingSessionId,
          proxyUrl,
          webSocketFactory: getWebSocketFactory(),
          beforeDial: ensureHeadroomBeforeDial,
          signal: localSpecSignal,
        });
        if (specCancelled || localSpecSignal.aborted) {
          dialed.consumeEarlyFrames?.();
          safeCloseWs(dialed.ws);
          return null;
        }
        warmPool.trackActiveWsStart(slotId);
        const state: SpeculativeDialState = {
          dialed,
          handshakeEstablished: false,
          sessionConnectSent: false,
          dead: false,
          trackedActive: true,
          bufferedFrames: [],
          detach: () => { },
        };
        let specRecvBuf = Buffer.alloc(0);
        const onSpecDead = () => {
          state.dead = true;
        };
        const onSpecOpen = () => {
          if (specCancelled || state.dead || dialed.ws.readyState !== WebSocket.OPEN) return;
          try {
            sendSessionConnectHandshake(dialed, isIncognito);
            state.sessionConnectSent = true;
          } catch {
            state.dead = true;
          }
        };
        const onSpecMessage = (data: Buffer) => {
          const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          if (!state.handshakeEstablished) {
            try {
              specRecvBuf = Buffer.concat([specRecvBuf, chunk]);
              const drained = drainEventStream(specRecvBuf, 0);
              if (drained.consumed > 0) specRecvBuf = specRecvBuf.subarray(drained.consumed);
              for (const esMsg of drained.messages) {
                const dec = dialed.decodeFrame(esMsg);
                if (dec?.type === "error") {
                  state.dead = true;
                  return;
                }
                if (dec?.type === "event" && dec.data && typeof dec.data === "object") {
                  const evObj = dec.data as { type?: unknown; payload?: Record<string, unknown> };
                  const evT = String(evObj.type || "");
                  if (evT === "session_established" || evT === "connected") {
                    state.handshakeEstablished = true;
                    if (evT === "connected") {
                      cacheConnectedOAuthUserIdentity(oauthClientIdForSpec, evObj.payload);
                      const ident = extractConnectedUserIdentity(evObj.payload);
                      if (ident) {
                        state.connectedIdentity = ident;
                        onConnectedIdentity?.(ident);
                      }
                    }
                  }
                }
              }
            } catch {
              // Non-fatal: let runTurnStream handle or fail cleanly
            }
          } else {
            state.bufferedFrames.push(chunk);
          }
        };
        state.detach = () => {
          dialed.ws.off("open", onSpecOpen);
          dialed.ws.off("message", onSpecMessage);
          dialed.ws.off("error", onSpecDead);
          dialed.ws.off("close", onSpecDead);
          if (specRecvBuf.length > 0) {
            state.bufferedFrames.unshift(specRecvBuf);
            specRecvBuf = Buffer.alloc(0);
          }
        };
        dialed.ws.on("error", onSpecDead);
        dialed.ws.on("close", onSpecDead);
        dialed.ws.on("message", onSpecMessage);
        for (const frame of dialed.consumeEarlyFrames?.() ?? []) {
          onSpecMessage(frame);
        }
        if (dialed.ws.readyState === WebSocket.OPEN) {
          onSpecOpen();
        } else {
          dialed.ws.once("open", onSpecOpen);
        }
        return state;
      } catch {
        return null;
      } finally {
        specAbortForwardCleanup?.();
        specAbortForwardCleanup = null;
      }
    })();
  }

  return {
    cleanupOnAbortOrError: () => {
      warmState.safeCloseReusedWs();
      safeCloseStandbyWs();
      cancelSpeculativeDial();
    },
    adoptOrDialFinalWs: async (): Promise<AdoptedTurnWs> => {
      let encodeFrame: QuickFrameEncoder = isWeb ? encodeGatewayJsonFrame : encodeCloudInputFrame;
      let decodeFrame: QuickFrameDecoder = isWeb ? decodeGatewayFrame : decodeCloudOutputFrame;
      let surfaceType = isWeb ? "WEB_EXPERIENCE" : SURFACE_TYPE;
      let appVersion = isWeb ? "qbiz-web-bridge" : APP_VERSION;
      let surfaceName: "web" | "desktop" = isWeb ? "web" : "desktop";
      let ws: WebSocket;
      let actorArn: string | undefined;
      let connectedIdentity: UpstreamAccountIdentity | undefined;
      let outpostId = warmState.activeEditBranch?.outpostId || warmState.reusedOutpostId || "web0";
      let isReusedOpenWs = false;
      let isStandbyWs = false;
      let alreadyTrackedActive = false;
      let preSessionConnectSent = false;
      let preBufferedFrames: Buffer[] | undefined;

      const adoptedReused = warmState.tryAdoptReusedWs();
      if (adoptedReused) {
        ws = adoptedReused.ws;
        isReusedOpenWs = true;
        alreadyTrackedActive = adoptedReused.alreadyTrackedActive;
        safeCloseStandbyWs();
        cancelSpeculativeDial();
      } else if (standbyHit && !tempStandbyDead && standbyHit.ws.readyState === WebSocket.OPEN) {
        warmState.safeCloseReusedWs();
        cancelSpeculativeDial();
        const adoptedStandby = standbyHit;
        standbyHit = undefined;
        adoptedStandby.ws.off("error", onTempStandbyDead);
        adoptedStandby.ws.off("close", onTempStandbyDead);
        ws = adoptedStandby.ws;
        encodeFrame = adoptedStandby.encodeFrame;
        decodeFrame = adoptedStandby.decodeFrame;
        surfaceType = adoptedStandby.surfaceType;
        appVersion = adoptedStandby.appVersion;
        surfaceName = adoptedStandby.surfaceName;
        outpostId = adoptedStandby.outpostId;
        actorArn = adoptedStandby.actorArn;
        connectedIdentity = adoptedStandby.connectedIdentity;
        isReusedOpenWs = true;
        isStandbyWs = true;
        alreadyTrackedActive = standbyTrackedActive;
        standbyTrackedActive = false;
        // Overlap replacement standby dial ONLY when the slot no longer has a live primary/standby WS
        // (a borrowed Primary Shared WS returns to idle automatically when this turn completes).
        if (keyPool && !warmPool.hasLivePrimaryOrStandby(slotId, isIncognito)) {
          const activeNow = Math.max(warmPool.getActiveWsCount(slotId), keyPool.activeInflightForSlot(slotId));
          if (activeNow + warmPool.countIdleWsForSlot(slotId) <= 2) {
            scheduleStandbyWarmup(keyPool, slotId, 200, { ignoreBackoff: true });
          }
        }
      } else {
        warmState.safeCloseReusedWs();
        safeCloseStandbyWs();
        let adoptedSpec: SpeculativeDialState | null = null;
        if (specPromise) {
          const candidate = await specPromise;
          specPromise = null;
          if (candidate) {
            candidate.detach();
            if (candidate.trackedActive) {
              candidate.trackedActive = false;
              warmPool.trackActiveWsEnd(slotId);
            }
            if (
              !candidate.dead &&
              (candidate.dialed.ws.readyState === WebSocket.OPEN ||
                candidate.dialed.ws.readyState === WebSocket.CONNECTING)
            ) {
              adoptedSpec = candidate;
            } else {
              safeCloseWs(candidate.dialed.ws);
            }
          }
        }

        if (adoptedSpec) {
          const { dialed } = adoptedSpec;
          ws = dialed.ws;
          encodeFrame = dialed.encodeFrame;
          decodeFrame = dialed.decodeFrame;
          surfaceType = dialed.surfaceType;
          appVersion = dialed.appVersion;
          surfaceName = dialed.surfaceName;
          outpostId = dialed.outpostId;
          actorArn = dialed.actorArn;
          connectedIdentity = adoptedSpec.connectedIdentity;
          isReusedOpenWs = adoptedSpec.handshakeEstablished && ws.readyState === WebSocket.OPEN;
          preSessionConnectSent =
            !isReusedOpenWs && adoptedSpec.sessionConnectSent && ws.readyState === WebSocket.OPEN;
          if (adoptedSpec.bufferedFrames.length > 0) {
            preBufferedFrames = adoptedSpec.bufferedFrames;
          }
        } else {
          // Late standby fallback (e.g. if `reusedWs` died during a long OOB upload) before cold-dialing.
          const lateStandby = !turn.signal?.aborted
            ? warmPool.takeStandby(slotId, isIncognito)
            : undefined;
          if (lateStandby && lateStandby.ws.readyState === WebSocket.OPEN) {
            ws = lateStandby.ws;
            encodeFrame = lateStandby.encodeFrame;
            decodeFrame = lateStandby.decodeFrame;
            surfaceType = lateStandby.surfaceType;
            appVersion = lateStandby.appVersion;
            surfaceName = lateStandby.surfaceName;
            outpostId = lateStandby.outpostId;
            actorArn = lateStandby.actorArn;
            connectedIdentity = lateStandby.connectedIdentity;
            isReusedOpenWs = true;
            isStandbyWs = true;
          } else {
            if (lateStandby) {
              safeCloseWs(lateStandby.ws);
            }
            const dialed = await dialQuickWebSocket({
              apiKey,
              workingSessionId,
              proxyUrl,
              webSocketFactory: getWebSocketFactory(),
              beforeDial: ensureHeadroomBeforeDial,
              signal: turn.signal,
            });
            ws = dialed.ws;
            encodeFrame = dialed.encodeFrame;
            decodeFrame = dialed.decodeFrame;
            surfaceType = dialed.surfaceType;
            appVersion = dialed.appVersion;
            surfaceName = dialed.surfaceName;
            outpostId = dialed.outpostId;
            actorArn = dialed.actorArn;
            const earlyFrames = dialed.consumeEarlyFrames?.() ?? [];
            if (earlyFrames.length > 0) {
              preBufferedFrames = [...(preBufferedFrames ?? []), ...earlyFrames];
            }
          }
        }
      }

      return {
        ws,
        encodeFrame,
        decodeFrame,
        surfaceType,
        appVersion,
        surfaceName,
        outpostId,
        actorArn,
        ...(connectedIdentity ? { connectedIdentity } : {}),
        isReusedOpenWs,
        isStandbyWs,
        alreadyTrackedActive,
        preSessionConnectSent,
        preBufferedFrames,
      };
    },
  };
}
