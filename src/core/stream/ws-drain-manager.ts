import WebSocket from "ws";
import { ChunkedFrameAssembler, drainEventStream } from "../../aws-quick/event-stream-cbor.js";
import type { QuickFrameDecoder, QuickFrameEncoder } from "../../aws-quick/ws-transport.js";
import { appendWsRecvBuf } from "../media-utils.js";
import type { WarmSessionPool } from "../warm-session-pool.js";
import type { WsFrameGuard } from "./ws-frame-guard.js";

const EMPTY_DRAIN_BUF = Buffer.alloc(0);
const PRIMARY_SHARED_DRAIN_TIMEOUT_MS = 2_500;

export interface WsDrainManagerOptions {
  ws: WebSocket;
  slotId: string;
  encodeFrame: QuickFrameEncoder;
  decodeFrame: QuickFrameDecoder;
  warmPool: WarmSessionPool;
  frameGuard: WsFrameGuard;
  getAssistantMessageId: () => string | undefined;
  detachTurnListeners: () => void;
}

/**
 * Owns `stop_generation` dispatch, Primary Shared WS 2.5s post-abort drain & reclaim (V6),
 * non-primary grace close, and `safeCloseWs` / `safeTerminateWs` error-swallowing teardown.
 */
export class WsDrainManager {
  private readonly ws: WebSocket;
  private readonly slotId: string;
  private readonly encodeFrame: QuickFrameEncoder;
  private readonly decodeFrame: QuickFrameDecoder;
  private readonly warmPool: WarmSessionPool;
  private readonly frameGuard: WsFrameGuard;
  private readonly getAssistantMessageId: () => string | undefined;
  private readonly detachTurnListeners: () => void;

  private deferredGraceClose = false;
  private deferActiveWsEndToDrain = false;

  constructor(options: WsDrainManagerOptions) {
    this.ws = options.ws;
    this.slotId = options.slotId;
    this.encodeFrame = options.encodeFrame;
    this.decodeFrame = options.decodeFrame;
    this.warmPool = options.warmPool;
    this.frameGuard = options.frameGuard;
    this.getAssistantMessageId = options.getAssistantMessageId;
    this.detachTurnListeners = options.detachTurnListeners;
  }

  isDeferredGraceClose(): boolean {
    return this.deferredGraceClose;
  }

  isActiveWsEndDeferred(): boolean {
    return this.deferActiveWsEndToDrain;
  }

  safeCloseWs(): void {
    this.ws.on("error", () => { });
    try {
      this.ws.close();
    } catch { }
  }

  safeTerminateWs(): void {
    this.ws.on("error", () => { });
    try {
      this.ws.terminate();
    } catch { }
  }

  stopGenerationAndCleanup(nonPrimaryGraceMs: number, isPrimaryShared: boolean): void {
    if (this.deferredGraceClose) return;
    const assistantMsgId = this.getAssistantMessageId();
    this.deferredGraceClose = true;
    this.detachTurnListeners();
    const frameBytes = this.encodeFrame({
      type: "stop_generation",
      payload: {
        ...(assistantMsgId ? { message_id: assistantMsgId } : {}),
        thread_id: this.frameGuard.getActiveKernelThreadId(),
      },
    });
    if (isPrimaryShared) {
      // Keep the draining Primary Shared WS counted in `activeWsBySlot` until drain settles
      // so concurrent headroom checks never dial a 6th physical WebSocket during the 2.5s window.
      this.deferActiveWsEndToDrain = true;
      // Graceful abort drain for Primary Shared WS: wait up to 2.5s for upstream to confirm
      // `turn_aborted` / `message_complete` / `stream_ended` so we can return the shared WS
      // to idle instead of closing it and wiping up to 15 unrelated warm sessions on this slot.
      let drainSettled = false;
      let drainBuf = Buffer.alloc(0);
      const drainAssembler = new ChunkedFrameAssembler();
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      const finishDrain = (reclaim: boolean) => {
        if (drainSettled) return;
        drainSettled = true;
        if (drainTimer !== undefined) clearTimeout(drainTimer);
        this.ws.off("message", onDrainMsg);
        this.ws.off("error", onDrainDead);
        this.ws.off("close", onDrainDead);
        drainAssembler.clear();
        this.warmPool.trackActiveWsEnd(this.slotId);
        if (reclaim && this.ws.readyState === WebSocket.OPEN && this.warmPool.releaseUntouchedWs(this.slotId, this.ws)) {
          return;
        }
        this.safeCloseWs();
      };
      const onDrainDead = () => finishDrain(false);
      const onDrainMsg = (data: Buffer) => {
        if (drainSettled) return;
        try {
          drainBuf = appendWsRecvBuf(drainBuf, data);
          const { messages, consumed } = drainEventStream(drainBuf, 0);
          if (consumed > 0) drainBuf = consumed >= drainBuf.length ? EMPTY_DRAIN_BUF : drainBuf.subarray(consumed);
          for (const esMsg of messages) {
            const decoded = this.decodeFrame(esMsg);
            if (!decoded || decoded.type === "error") continue;
            const ev = drainAssembler.push(decoded.data);
            if (!ev) continue;
            if (this.frameGuard.isDrainTerminalFrame(ev)) {
              finishDrain(drainBuf.length === 0);
              return;
            }
          }
        } catch {
          finishDrain(false);
        }
      };
      this.ws.on("message", onDrainMsg);
      this.ws.once("error", onDrainDead);
      this.ws.once("close", onDrainDead);
      try {
        this.ws.send(frameBytes);
      } catch {
        finishDrain(false);
        return;
      }
      if (drainSettled) return;
      drainTimer = setTimeout(() => finishDrain(false), PRIMARY_SHARED_DRAIN_TIMEOUT_MS);
      drainTimer.unref?.();
    } else {
      this.ws.on("error", () => { });
      try {
        this.ws.send(frameBytes, () => {
          const graceClose = setTimeout(() => this.safeCloseWs(), nonPrimaryGraceMs);
          graceClose.unref?.();
        });
      } catch {
        this.safeCloseWs();
      }
    }
  }
}
