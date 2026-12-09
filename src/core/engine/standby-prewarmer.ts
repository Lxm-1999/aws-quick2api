import WebSocket from "ws";
import { drainEventStream } from "../../aws-quick/event-stream-cbor.js";
import { parseQuickCredential } from "../../aws-quick/outpost-singleton.js";
import {
  dialQuickWebSocket,
  type DialedQuickWs,
  type QuickWebSocketFactory,
} from "../../aws-quick/ws-transport.js";
import type { UpstreamKeyPool } from "../key-pool.js";
import type { UpstreamAccountIdentity } from "../stream/account-pii-redactor.js";
import type { StandbyRemovalReason, WarmSessionPool } from "../warm-session-pool.js";
import {
  cacheConnectedOAuthUserIdentity,
  extractConnectedUserIdentity,
  safeCloseWs,
  sendSessionConnectHandshake,
  STANDBY_DIAL_FAILURE_BACKOFF_MS,
  STANDBY_MAINTAIN_INTERVAL_MS,
  type StandbyDialFailureRecord,
} from "./engine-helpers.js";

export interface StandbyPrewarmerOptions {
  warmPool: WarmSessionPool;
  getWebSocketFactory: () => QuickWebSocketFactory | undefined;
  getOrCreateWorkingSessionId: (slotId: string) => string;
  onConnectedIdentity?: (slotId: string, expectedGeneration: number, ident: UpstreamAccountIdentity) => void;
  enableStandbyPrewarmWithFactory?: boolean;
  standbyMaintainIntervalMs?: number;
  standbyReplenishDelayMs?: number;
}

export class StandbyWsPrewarmer {
  private readonly warmPool: WarmSessionPool;
  private readonly getWebSocketFactory: () => QuickWebSocketFactory | undefined;
  private readonly getOrCreateWorkingSessionId: (slotId: string) => string;
  private readonly onConnectedIdentity?: (
    slotId: string,
    expectedGeneration: number,
    ident: UpstreamAccountIdentity,
  ) => void;
  private readonly enableStandbyPrewarmWithFactory: boolean;
  private readonly standbyMaintainIntervalMs: number;
  private readonly standbyReplenishDelayMs?: number;
  private readonly standbyWarmupTimers = new Set<NodeJS.Timeout>();
  private readonly pendingDelayCancels = new Map<string, () => void>();
  private readonly standbyDialFailures = new Map<string, StandbyDialFailureRecord>();
  private standbyKeyPool?: UpstreamKeyPool;
  private standbyMaintainTimer?: NodeJS.Timeout;
  private disposed = false;

  constructor(options: StandbyPrewarmerOptions) {
    this.warmPool = options.warmPool;
    this.getWebSocketFactory = options.getWebSocketFactory;
    this.getOrCreateWorkingSessionId = options.getOrCreateWorkingSessionId;
    this.onConnectedIdentity = options.onConnectedIdentity;
    this.enableStandbyPrewarmWithFactory = options.enableStandbyPrewarmWithFactory === true;
    this.standbyMaintainIntervalMs =
      options.standbyMaintainIntervalMs && options.standbyMaintainIntervalMs > 0
        ? options.standbyMaintainIntervalMs
        : STANDBY_MAINTAIN_INTERVAL_MS;
    this.standbyReplenishDelayMs = options.standbyReplenishDelayMs;
  }

  isEnabled(): boolean {
    if (this.disposed) return false;
    if (this.getWebSocketFactory() && !this.enableStandbyPrewarmWithFactory) return false;
    if (process.env.STANDBY_WS_PREWARM === "false") return false;
    return true;
  }

  getKeyPool(): UpstreamKeyPool | undefined {
    return this.standbyKeyPool;
  }

  rekeySlot(oldSlotId: string, newSlotId: string): void {
    const oldFail = this.standbyDialFailures.get(oldSlotId);
    if (oldFail) {
      this.standbyDialFailures.delete(oldSlotId);
      if (!this.standbyDialFailures.has(newSlotId)) {
        this.standbyDialFailures.set(newSlotId, oldFail);
      }
    }
    const oldDelayCancel = this.pendingDelayCancels.get(oldSlotId);
    if (oldDelayCancel) {
      this.pendingDelayCancels.delete(oldSlotId);
      if (!this.pendingDelayCancels.has(newSlotId)) {
        this.pendingDelayCancels.set(newSlotId, oldDelayCancel);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.standbyMaintainTimer) {
      clearInterval(this.standbyMaintainTimer);
      this.standbyMaintainTimer = undefined;
    }
    for (const t of this.standbyWarmupTimers) {
      clearTimeout(t);
    }
    this.standbyWarmupTimers.clear();
    this.pendingDelayCancels.clear();
    this.standbyDialFailures.clear();
    this.standbyKeyPool = undefined;
  }

  private recordDialFailure(slotId: string): void {
    const prev = this.standbyDialFailures.get(slotId);
    const count = (prev?.count || 0) + 1;
    const backoffMs =
      STANDBY_DIAL_FAILURE_BACKOFF_MS[Math.min(count - 1, STANDBY_DIAL_FAILURE_BACKOFF_MS.length - 1)]!;
    this.standbyDialFailures.set(slotId, { count, retryAfter: Date.now() + backoffMs });
  }

  handleStandbyRemoved(slotId: string, reason: StandbyRemovalReason): void {
    if (!this.standbyKeyPool || !this.isEnabled()) return;
    if (reason === "expired") {
      // Smooth jittered rotation so idle slots stay permanently warm without thundering herds.
      const delayMs =
        this.standbyReplenishDelayMs !== undefined
          ? this.standbyReplenishDelayMs
          : 500 + Math.floor(Math.random() * 1_500);
      this.scheduleWarmup(this.standbyKeyPool, slotId, delayMs);
      return;
    }
    // Unexpected drop (remote close / error / pong timeout / token refresh failure):
    // apply failure backoff on non-clean drops and wait a short cooldown before redialing.
    if (reason === "error" || reason === "pong_timeout" || reason === "token_refresh_failed") {
      this.recordDialFailure(slotId);
    }
    const failRec = this.standbyDialFailures.get(slotId);
    const backoffDelay = failRec ? Math.max(0, failRec.retryAfter - Date.now()) : 0;
    const baseDelay =
      this.standbyReplenishDelayMs !== undefined
        ? this.standbyReplenishDelayMs
        : 15_000 + Math.floor(Math.random() * 5_000);
    this.scheduleWarmup(this.standbyKeyPool, slotId, Math.max(baseDelay, backoffDelay));
  }

  /**
   * Starts a lightweight periodic safety-net loop that sweeps expired sessions and gently
   * replenishes standby WebSockets for healthy enabled OAuth slots (e.g. after transient bursts,
   * cooldown recovery, global setting toggles, or newly enabled accounts).
   */
  startMaintenance(keyPool: UpstreamKeyPool): void {
    if (!this.isEnabled()) return;
    this.standbyKeyPool = keyPool;
    if (this.standbyMaintainTimer) return;
    this.standbyMaintainTimer = setInterval(() => {
      if (!this.isEnabled() || !this.standbyKeyPool) return;
      this.warmPool.sweepExpired();
      this.warmPoolAll(this.standbyKeyPool);
    }, this.standbyMaintainIntervalMs);
    this.standbyMaintainTimer.unref?.();
  }

  /**
   * Schedules a non-blocking background pre-warm of 1 standby `session_established` WebSocket
   * for `slotId` (and caches its OAuth access token). Safe under AWS's 5-WS/account cap because
   * it skips whenever `active + parked > 3` and standby sockets are evicted first under load.
   */
  scheduleWarmup(
    keyPool: UpstreamKeyPool | undefined,
    rawSlotId: string,
    delayMs = 300,
    opts?: { ignoreBackoff?: boolean },
  ): void {
    if (!keyPool || !rawSlotId || !this.isEnabled()) return;
    const slotId = keyPool.resolveSlotId(rawSlotId);
    this.standbyKeyPool = keyPool;
    const effectiveDelayMs = Math.max(0, delayMs);
    if (opts?.ignoreBackoff) {
      this.standbyDialFailures.delete(slotId);
      // Cancel any long sleeping backoff/remote-close timer so an urgent post-turn or
      // post-invalidation warmup can claim the slot immediately instead of waiting out the old delay.
      const existingDelayCancel = this.pendingDelayCancels.get(slotId);
      if (existingDelayCancel) existingDelayCancel();
    } else {
      const failRec = this.standbyDialFailures.get(slotId);
      // Respect backoff window while allowing callers that explicitly schedule at/past `retryAfter`
      // (such as `handleStandbyRemoved`'s `backoffDelay`) to arm their delayed retry timer.
      if (failRec && Date.now() + effectiveDelayMs < failRec.retryAfter) return;
    }
    const isIncognito = keyPool.getSettings().incognitoMode;
    if (this.warmPool.hasLivePrimaryOrStandby(slotId, isIncognito)) return;
    if (this.warmPool.countPureStandbyWs() >= 16) return;
    const claimToken = this.warmPool.claimStandbyDial(slotId);
    if (!claimToken) return;

    let timerCancelled = false;
    const clearPendingDelayRef = () => {
      if (this.pendingDelayCancels.get(slotId) === cancelPendingDelay) {
        this.pendingDelayCancels.delete(slotId);
        return;
      }
      for (const [k, v] of this.pendingDelayCancels) {
        if (v === cancelPendingDelay) {
          this.pendingDelayCancels.delete(k);
          break;
        }
      }
    };
    const cancelPendingDelay = () => {
      if (timerCancelled) return;
      timerCancelled = true;
      clearTimeout(timer);
      this.standbyWarmupTimers.delete(timer);
      clearPendingDelayRef();
      this.warmPool.releaseStandbyDial(slotId, claimToken);
    };
    const timer = setTimeout(() => {
      this.standbyWarmupTimers.delete(timer);
      clearPendingDelayRef();
      if (timerCancelled || this.disposed) {
        this.warmPool.releaseStandbyDial(slotId, claimToken);
        return;
      }
      void this.warmStandbyForSlot(keyPool, slotId, claimToken).finally(() => {
        this.warmPool.releaseStandbyDial(slotId, claimToken);
      });
    }, effectiveDelayMs);
    timer.unref?.();
    this.standbyWarmupTimers.add(timer);
    this.pendingDelayCancels.set(slotId, cancelPendingDelay);
    this.warmPool.registerStandbyCancel(slotId, cancelPendingDelay, claimToken);
  }

  /**
   * Staggered startup & maintenance pre-warm for enabled healthy OAuth slots (capped at 16 sockets globally).
   */
  warmPoolAll(keyPool: UpstreamKeyPool): void {
    if (!this.isEnabled()) return;
    this.standbyKeyPool = keyPool;
    const isIncognito = keyPool.getSettings().incognitoMode;
    const snapshots = keyPool.statusSnapshot();
    const activeSlotIds = new Set(snapshots.map((s) => s.slotId));
    for (const staleSid of this.standbyDialFailures.keys()) {
      if (!activeSlotIds.has(staleSid)) this.standbyDialFailures.delete(staleSid);
    }
    // Avoid evicting already-warm standby sockets on >16-account pools when global standby capacity is already full.
    if (this.warmPool.countPureStandbyWs() >= 16) return;
    let eligibleCount = 0;
    let scheduledIdx = 0;
    for (const snap of snapshots) {
      if (eligibleCount >= 16) break;
      if (!snap.enabled || snap.authType !== "oauth") continue;
      if (snap.cooldownRemainingMs > 0 || snap.apiPoolExhausted || snap.autoPoolExhausted) continue;
      eligibleCount += 1;
      if (this.warmPool.hasLivePrimaryOrStandby(snap.slotId, isIncognito)) continue;
      const failRec = this.standbyDialFailures.get(snap.slotId);
      if (failRec && Date.now() < failRec.retryAfter) continue;
      const staggerMs =
        this.standbyReplenishDelayMs !== undefined ? this.standbyReplenishDelayMs * scheduledIdx : 250 * scheduledIdx;
      this.scheduleWarmup(keyPool, snap.slotId, staggerMs);
      scheduledIdx += 1;
    }
  }

  private async warmStandbyForSlot(keyPool: UpstreamKeyPool, rawSlotId: string, claimToken?: number): Promise<void> {
    if (!this.isEnabled()) return;
    const slotId = keyPool.resolveSlotId(rawSlotId);
    const snap = keyPool.statusSnapshot().find((s) => s.slotId === slotId);
    if (!snap || !snap.enabled || snap.authType !== "oauth") return;
    if (snap.cooldownRemainingMs > 0 || snap.apiPoolExhausted || snap.autoPoolExhausted) return;
    const managed = keyPool.allManagedKeys().find((k) => k.slotId === slotId && k.enabled);
    if (!managed) return;
    const parsed = parseQuickCredential(managed.rawKey);
    if (parsed.mode !== "oauth" || !parsed.oauth) return;

    const isIncognito = keyPool.getSettings().incognitoMode;
    if (this.warmPool.hasLivePrimaryOrStandby(slotId, isIncognito)) return;
    const activeForSlot = Math.max(
      this.warmPool.getActiveWsCount(slotId),
      keyPool.activeInflightForSlot(slotId),
    );
    if (activeForSlot + this.warmPool.countIdleWsForSlot(slotId) > 3) return;

    const expectedGeneration = this.warmPool.getSlotGeneration(slotId);
    const workingSessionId = this.getOrCreateWorkingSessionId(slotId);

    let dialed: DialedQuickWs | undefined;
    let cancelled = false;
    let cancelHandshake: (() => void) | null = null;
    let connectedIdentity: UpstreamAccountIdentity | undefined;
    const dialAbort = new AbortController();
    this.warmPool.registerStandbyCancel(slotId, () => {
      cancelled = true;
      dialAbort.abort();
      cancelHandshake?.();
      if (dialed) {
        safeCloseWs(dialed.ws);
      }
    }, claimToken);
    try {
      dialed = await dialQuickWebSocket({
        apiKey: managed.rawKey,
        workingSessionId,
        proxyUrl: managed.proxyUrl,
        webSocketFactory: this.getWebSocketFactory(),
        signal: dialAbort.signal,
      });
      if (this.disposed || cancelled) {
        dialed.consumeEarlyFrames?.();
        safeCloseWs(dialed.ws);
        return;
      }

      const established = await new Promise<boolean>((resolve) => {
        let settled = false;
        let recvBuf = Buffer.alloc(0);
        const ws = dialed!.ws;
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          cancelHandshake = null;
          clearTimeout(handshakeTimeout);
          ws.off("open", onOpen);
          ws.off("message", onMessage);
          ws.off("error", onDead);
          ws.off("close", onDead);
          resolve(ok);
        };
        cancelHandshake = () => finish(false);
        const onDead = () => finish(false);
        const onOpen = () => {
          if (settled || this.disposed || ws.readyState !== WebSocket.OPEN) {
            finish(false);
            return;
          }
          try {
            sendSessionConnectHandshake(dialed!, isIncognito);
          } catch {
            finish(false);
          }
        };
        const onMessage = (data: Buffer) => {
          if (settled) return;
          const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          try {
            recvBuf = Buffer.concat([recvBuf, chunk]);
            const drained = drainEventStream(recvBuf, 0);
            if (drained.consumed > 0) recvBuf = recvBuf.subarray(drained.consumed);
            for (const esMsg of drained.messages) {
              const dec = dialed!.decodeFrame(esMsg);
              if (dec?.type === "error") {
                finish(false);
                return;
              }
              if (dec?.type === "event" && dec.data && typeof dec.data === "object") {
                const evObj = dec.data as { type?: unknown; payload?: Record<string, unknown> };
                const evT = String(evObj.type || "");
                if (evT === "connected") {
                  cacheConnectedOAuthUserIdentity(parsed.oauth?.clientId, evObj.payload);
                  const ident = extractConnectedUserIdentity(evObj.payload);
                  if (ident) {
                    connectedIdentity = ident;
                    this.onConnectedIdentity?.(keyPool.resolveSlotId(slotId), expectedGeneration, ident);
                  }
                }
                if (evT === "session_established" || evT === "connected") {
                  finish(true);
                  return;
                }
              }
            }
          } catch {
            finish(false);
          }
        };
        const handshakeTimeout = setTimeout(() => finish(false), 8_000);
        handshakeTimeout.unref?.();
        ws.on("error", onDead);
        ws.on("close", onDead);
        ws.on("message", onMessage);
        const earlyFrames = dialed!.consumeEarlyFrames?.() ?? [];
        for (const frame of earlyFrames) {
          if (!settled) onMessage(frame);
        }
        if (!settled) {
          if (ws.readyState === WebSocket.OPEN) onOpen();
          else ws.once("open", onOpen);
        }
      });

      if (!established || this.disposed || cancelled || dialed.ws.readyState !== WebSocket.OPEN) {
        if (!this.disposed && !cancelled) this.recordDialFailure(keyPool.resolveSlotId(slotId));
        safeCloseWs(dialed.ws);
        return;
      }

      // Resolve live slotId/rawKey in case OAuth refresh token rotated during `dialQuickWebSocket`.
      const liveSlot =
        keyPool.allManagedKeys().find((k) => k.slotId === keyPool.resolveSlotId(slotId) && k.enabled) ||
        keyPool.allManagedKeys().find((k) => {
          if (!k.enabled) return false;
          const p = parseQuickCredential(k.rawKey);
          return p.mode === "oauth" && p.oauth?.clientId === parsed.oauth?.clientId;
        });
      if (!liveSlot) {
        safeCloseWs(dialed.ws);
        return;
      }
      if (connectedIdentity && liveSlot.slotId !== slotId) {
        this.onConnectedIdentity?.(liveSlot.slotId, expectedGeneration, connectedIdentity);
      }

      const stored = this.warmPool.storeStandby({
        slotId: liveSlot.slotId,
        isIncognito,
        expectedGeneration,
        activeInflightOverride: keyPool.activeInflightForSlot(liveSlot.slotId),
        handle: {
          ws: dialed.ws,
          outpostId: dialed.outpostId,
          encodeFrame: dialed.encodeFrame,
          decodeFrame: dialed.decodeFrame,
          surfaceType: dialed.surfaceType,
          appVersion: dialed.appVersion,
          surfaceName: dialed.surfaceName,
          actorArn: dialed.actorArn,
          ...(connectedIdentity ? { connectedIdentity } : {}),
        },
        apiKey: liveSlot.rawKey,
        proxyUrl: liveSlot.proxyUrl,
      });
      if (stored) {
        this.standbyDialFailures.delete(slotId);
        this.standbyDialFailures.delete(liveSlot.slotId);
      } else {
        safeCloseWs(dialed.ws);
      }
    } catch {
      if (!this.disposed && !cancelled) this.recordDialFailure(keyPool.resolveSlotId(slotId));
      if (dialed) {
        safeCloseWs(dialed.ws);
      }
    }
  }
}
