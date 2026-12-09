import crypto from "node:crypto";
import type { SessionAffinityTable } from "../session-affinity.js";
import { GatewayError } from "../types.js";
import {
  classifyModelQuotaPool,
  DEFAULT_CONCURRENCY_WAIT_MS,
  getRemainingPercentForPool,
  type InternalKeySlot,
  type KeyLease,
  type PoolRoutingState,
  type SlotWaiterEntry,
} from "./shared.js";

export interface SlotSelectorContext {
  slots: readonly InternalKeySlot[];
  slotWaiters: SlotWaiterEntry[];
  affinityTable: SessionAffinityTable;
  routing: PoolRoutingState;
  rrIndexByGroup: Map<string, number>;
  maxInflightPerSlot: number;
  getStandbyProbe: () => ((slotId: string) => boolean) | undefined;
  reviveCycleResetAccounts: () => void;
  leaseSpecificKey: (rawKey: string, viaAffinity?: boolean) => KeyLease;
  bindAndLease: (slot: InternalKeySlot, conversationKey?: string) => KeyLease;
}

/** Counts the lease against (conversation, slot) until it is released (see `trackConversationLease`). */
function trackConversationLease(
  ctx: SlotSelectorContext,
  lease: KeyLease,
  conversationKey: string | undefined,
  rawKey: string,
): KeyLease {
  if (!conversationKey) return lease;
  const untrack = ctx.affinityTable.trackConversationLease(conversationKey, rawKey);
  const release = lease.release;
  lease.release = () => {
    untrack();
    release();
  };
  return lease;
}

/** Metadata-only: `conv` uses the same 8-hex sha256 as request-trace `fingerprint.conversation`. */
function logAffinityBorrow(
  reason: "sticky_full" | "sticky_conn_backoff",
  conversationKey: string,
  sticky: InternalKeySlot,
  borrowed: InternalKeySlot,
  sameConvInflight: number,
): void {
  console.info(
    JSON.stringify({
      event: "affinity_borrow",
      reason,
      conv: crypto.createHash("sha256").update(conversationKey).digest("hex").slice(0, 8),
      stickySlotId: sticky.slotId,
      stickyInflight: sticky.activeInflight,
      borrowedSlotId: borrowed.slotId,
      sameConvInflight,
    }),
  );
}

export function isSlotPoolExhausted(slot: InternalKeySlot, targetPool: "auto" | "api"): boolean {
  const flagged = targetPool === "auto" ? slot.autoPoolExhausted : slot.apiPoolExhausted;
  return flagged && !slot.quota?.onDemandSpend.enabled;
}

export function isSlotEligibleForPool(slot: InternalKeySlot, targetPool: "auto" | "api", now: number): boolean {
  if (!slot.enabled) return false;
  if (slot.cooldownUntil > now) return false;
  if (isSlotPoolExhausted(slot, targetPool)) return false;
  return true;
}

export function computeSoonestAutoResetSec(
  slots: readonly InternalKeySlot[],
  now: number,
  subset?: readonly InternalKeySlot[],
): number | undefined {
  const list = subset ?? slots;
  let minMs = Number.POSITIVE_INFINITY;
  for (const s of list) {
    if (s.autoResetAtMs && s.autoResetAtMs > now) {
      minMs = Math.min(minMs, s.autoResetAtMs - now);
    }
  }
  if (!Number.isFinite(minMs)) return undefined;
  return Math.min(3600, Math.max(5, Math.ceil(minMs / 1000)));
}

export function notifySlotWaitersAvailable(
  slotWaiters: SlotWaiterEntry[],
  releasedSlot?: InternalKeySlot,
  maxWake = 1,
): void {
  let woken = 0;
  for (let i = 0; i < slotWaiters.length && woken < maxWake; ) {
    const w = slotWaiters[i]!;
    if (w.canUse(releasedSlot)) {
      slotWaiters.splice(i, 1);
      w.wake();
      woken += 1;
    } else {
      i += 1;
    }
  }
}

/**
 * Immediately wakes queued waiters whose scoped pool (global or bound account group) has no
 * enabled/non-exhausted slots left, preventing waiters from hanging for the full 15s wait budget.
 */
export function wakeDepletedPoolWaiters(slotWaiters: SlotWaiterEntry[]): void {
  if (slotWaiters.length === 0) return;
  for (let i = 0; i < slotWaiters.length; ) {
    const w = slotWaiters[i]!;
    if (!w.hasRemainingCandidate()) {
      slotWaiters.splice(i, 1);
      w.wake();
    } else {
      i += 1;
    }
  }
}

/**
 * Read-only pick of one enabled upstream key for catalog lookups (`/v1/models`, admin model list).
 * Unlike `leaseKey` it does not count as a selection, bind affinity, occupy a concurrency slot,
 * or fail with a quota error just because the pool is busy.
 */
export function peekKeyForCatalogInPool(ctx: SlotSelectorContext, accountGroup?: string | null): string {
  ctx.reviveCycleResetAccounts();
  const requiredGroup = accountGroup ? accountGroup.trim() || undefined : undefined;
  const slot = ctx.slots.find((x) => x.enabled && (!requiredGroup || x.group === requiredGroup));
  if (!slot) {
    throw new GatewayError(
      requiredGroup
        ? `No enabled upstream AWS Quick credentials available in group '${requiredGroup}'.`
        : "No enabled upstream AWS Quick credentials available.",
      503,
      requiredGroup ? "group_no_enabled_keys" : "no_enabled_keys",
    );
  }
  return slot.rawKey;
}

export function nextRoundRobinSlot(
  slots: readonly InternalKeySlot[],
  rrIndexByGroup: Map<string, number>,
  candidates: InternalKeySlot[],
  scopeKey = "__global__",
): InternalKeySlot {
  const n = slots.length;
  const curRr = (rrIndexByGroup.get(scopeKey) ?? 0) % Math.max(1, n);
  for (let offset = 0; offset < n; offset += 1) {
    const slot = slots[(curRr + offset) % n]!;
    if (candidates.includes(slot)) {
      rrIndexByGroup.set(scopeKey, (curRr + offset + 1) % n);
      return slot;
    }
  }
  return candidates[0]!;
}

export function pickBestCandidate(
  ctx: SlotSelectorContext,
  candidates: InternalKeySlot[],
  targetPool: "auto" | "api",
  scopeGroup?: string,
): InternalKeySlot {
  const scopeKey = scopeGroup || "__global__";
  const lbStrategy = ctx.routing.lbStrategy;
  if (lbStrategy === "round-robin") {
    return nextRoundRobinSlot(ctx.slots, ctx.rrIndexByGroup, candidates, scopeKey);
  }

  let pool = candidates;
  if (lbStrategy === "quota-aware") {
    const withIncluded = pool.filter((s) => {
      const rem = getRemainingPercentForPool(s.quota, targetPool);
      const flagged = targetPool === "auto" ? s.autoPoolExhausted : s.apiPoolExhausted;
      return !flagged && (rem === null || rem > 0);
    });
    if (withIncluded.length > 0) pool = withIncluded;
  }

  const n = ctx.slots.length;
  const startIdx = (ctx.rrIndexByGroup.get(scopeKey) ?? 0) % Math.max(1, n);
  const standbyProbe = ctx.getStandbyProbe();
  // Only apply standby-aware tiebreaking when total eligible candidates fit within the global
  // standby pool cap (16) so slots beyond index 16 can never starve.
  const useStandbyTiebreak = lbStrategy === "quota-aware" && Boolean(standbyProbe) && pool.length <= 16;

  const slotIndexMap = new Map<InternalKeySlot, number>();
  for (let i = 0; i < ctx.slots.length; i += 1) {
    slotIndexMap.set(ctx.slots[i]!, i);
  }
  const sorted = [...pool].sort((a, b) => {
    if (lbStrategy === "quota-aware") {
      const remA = getRemainingPercentForPool(a.quota, targetPool);
      const remB = getRemainingPercentForPool(b.quota, targetPool);
      // 1) Protect ONLY endangered low-quota (<15%, e.g. just-recovered 1% 5h-window) slots ahead of
      //    `activeInflight` so concurrent bursts never slam a 1% slot while safe slots have capacity.
      const endangeredA = remA !== null && remA < 15 ? 1 : 0;
      const endangeredB = remB !== null && remB < 15 ? 1 : 0;
      if (endangeredA !== endangeredB) return endangeredA - endangeredB;
      // 2) Among safe slots (>=15% or newly added unsynced `null`), spread active concurrency first
      //    so a single >=40% slot never saturates to 4 inflight and evicts parked incognito warm WS
      //    while unsynced or 38% accounts sit idle at 0.
      if (a.activeInflight !== b.activeInflight) return a.activeInflight - b.activeInflight;
      // 3) When concurrency is tied (e.g. both idle), prefer healthy >=40% top tier over 15-39%/null.
      const tierA = remA !== null && remA >= 40 ? 2 : 1;
      const tierB = remB !== null && remB >= 40 ? 2 : 1;
      if (tierA !== tierB) return tierB - tierA;
      // 4) Among equally-healthy, equally-loaded slots, prefer one with an open pre-warmed standby WS
      //    for instant 0ms cold-turn dispatch (saves ~1.9s direct / ~7.1s residential proxy dial).
      if (useStandbyTiebreak) {
        const warmA = standbyProbe!(a.slotId) ? 1 : 0;
        const warmB = standbyProbe!(b.slotId) ? 1 : 0;
        if (warmA !== warmB) return warmB - warmA;
      }
    } else if (a.activeInflight !== b.activeInflight) {
      return a.activeInflight - b.activeInflight;
    }
    const idxA = ((slotIndexMap.get(a) ?? 0) - startIdx + n) % n;
    const idxB = ((slotIndexMap.get(b) ?? 0) - startIdx + n) % n;
    return idxA - idxB;
  });

  const chosen = sorted[0]!;
  const chosenIdx = slotIndexMap.get(chosen) ?? -1;
  ctx.rrIndexByGroup.set(
    scopeKey,
    chosenIdx >= 0 ? (chosenIdx + 1) % Math.max(1, n) : (startIdx + 1) % Math.max(1, n),
  );
  return chosen;
}

export function pickFromPool(
  ctx: SlotSelectorContext,
  requestedModel: string,
  excludeKeys?: ReadonlySet<string>,
  conversationKey?: string,
  accountGroup?: string | null,
): KeyLease {
  const now = Date.now();
  const targetPool = classifyModelQuotaPool(requestedModel);
  const requiredGroup = accountGroup ? accountGroup.trim() || undefined : undefined;
  const scopedSlots = requiredGroup ? ctx.slots.filter((s) => s.group === requiredGroup) : ctx.slots;

  // Clear expired cooldowns
  for (const s of scopedSlots) {
    if (s.cooldownUntil > 0 && s.cooldownUntil <= now) s.cooldownUntil = 0;
    if (s.connLimitCooldownUntil > 0 && s.connLimitCooldownUntil <= now) s.connLimitCooldownUntil = 0;
  }

  // Step 1: Check Sticky Session Affinity first!
  // Strictly enforce group membership: if the sticky slot no longer belongs to `requiredGroup`,
  // evict affinity immediately so cross-group fallback is impossible.
  if (ctx.routing.sessionAffinityEnabled && conversationKey) {
    const stickyRawKey = ctx.affinityTable.lookup(conversationKey, ctx.routing.sessionAffinityTtlMs);
    if (stickyRawKey && !excludeKeys?.has(stickyRawKey)) {
      const stickySlot = scopedSlots.find((s) => s.rawKey === stickyRawKey);
      const onlyBriefConnBackoff =
        stickySlot !== undefined &&
        stickySlot.enabled &&
        !isSlotPoolExhausted(stickySlot, targetPool) &&
        stickySlot.cooldownUntil > now &&
        stickySlot.connLimitCooldownUntil >= stickySlot.cooldownUntil;

      if (stickySlot && isSlotEligibleForPool(stickySlot, targetPool, now)) {
        if (stickySlot.activeInflight < ctx.maxInflightPerSlot) {
          return trackConversationLease(ctx, ctx.leaseSpecificKey(stickySlot.rawKey, true), conversationKey, stickySlot.rawKey);
        }
        const spareCandidates = scopedSlots.filter(
          (s) =>
            s !== stickySlot &&
            !excludeKeys?.has(s.rawKey) &&
            isSlotEligibleForPool(s, targetPool, now) &&
            s.activeInflight < ctx.maxInflightPerSlot,
        );
        if (spareCandidates.length > 0) {
          const borrowed = pickBestCandidate(ctx, spareCandidates, targetPool, requiredGroup);
          // Rebind on borrow: the borrowed request is normally the conversation's newest turn, so its task-lane
          // thread (on the borrowed account) is the one the next turn's prefix hash matches. A same-conversation
          // burst (sameConvInflight > 0) is ambiguous; it is logged as evidence rather than special-cased.
          const sameConvInflight = ctx.affinityTable.conversationInflightOn(conversationKey, stickySlot.rawKey);
          logAffinityBorrow("sticky_full", conversationKey, stickySlot, borrowed, sameConvInflight);
          return trackConversationLease(ctx, ctx.bindAndLease(borrowed, conversationKey), conversationKey, borrowed.rawKey);
        }
        return trackConversationLease(ctx, ctx.leaseSpecificKey(stickySlot.rawKey, true), conversationKey, stickySlot.rawKey);
      } else if (onlyBriefConnBackoff && stickySlot) {
        const spareCandidates = scopedSlots.filter(
          (s) =>
            s !== stickySlot &&
            !excludeKeys?.has(s.rawKey) &&
            isSlotEligibleForPool(s, targetPool, now) &&
            s.activeInflight < ctx.maxInflightPerSlot,
        );
        if (spareCandidates.length > 0) {
          const borrowed = pickBestCandidate(ctx, spareCandidates, targetPool, requiredGroup);
          const sameConvInflight = ctx.affinityTable.conversationInflightOn(conversationKey, stickySlot.rawKey);
          logAffinityBorrow("sticky_conn_backoff", conversationKey, stickySlot, borrowed, sameConvInflight);
          return trackConversationLease(ctx, ctx.bindAndLease(borrowed, conversationKey), conversationKey, borrowed.rawKey);
        }
        // Fall through without evicting sticky affinity
      } else {
        // Bound account is exhausted, in long rate-limit cooldown, disabled, or moved out of group -> break affinity cleanly!
        ctx.affinityTable.evictConversation(conversationKey);
      }
    }
  }

  const enabledSlots = scopedSlots.filter((s) => s.enabled && !excludeKeys?.has(s.rawKey));
  if (enabledSlots.length === 0) {
    throw new GatewayError(
      requiredGroup
        ? `No enabled upstream AWS Quick credentials available in group '${requiredGroup}'.`
        : "No enabled upstream AWS Quick credentials available.",
      503,
      requiredGroup ? "group_no_enabled_keys" : "no_enabled_keys",
    );
  }

  // Filter out accounts whose target pool is exhausted before checking cooldowns
  const nonExhausted = enabledSlots.filter((s) => !isSlotPoolExhausted(s, targetPool));
  if (nonExhausted.length === 0) {
    throw new GatewayError(
      requiredGroup
        ? `All enabled AWS Quick accounts in group '${requiredGroup}' have exhausted their '${targetPool}' quota.`
        : `All enabled AWS Quick accounts have exhausted their '${targetPool}' quota.`,
      429,
      "quota_exhausted",
    );
  }

  let candidates = nonExhausted.filter((s) => s.cooldownUntil === 0);
  if (candidates.length === 0) {
    throw new GatewayError(
      requiredGroup
        ? `All upstream AWS Quick accounts in group '${requiredGroup}' are currently cooling down. Please retry shortly.`
        : "All upstream AWS Quick accounts are currently cooling down. Please retry shortly.",
      429,
      "rate_limit_exceeded",
    );
  }

  const underCap = candidates.filter((s) => s.activeInflight < ctx.maxInflightPerSlot);
  if (underCap.length > 0) {
    candidates = underCap;
  }

  // Soft per-conversation avoidance: after a conversation escapes a failing slot, never immediately
  // bounce back onto that same slot when another healthy candidate is available.
  const avoidedSlotIds = conversationKey ? ctx.affinityTable.getAvoidedSlotIds(conversationKey) : undefined;
  if (avoidedSlotIds && avoidedSlotIds.size > 0) {
    const nonAvoided = candidates.filter((s) => !avoidedSlotIds.has(s.slotId));
    if (nonAvoided.length > 0) {
      candidates = nonAvoided;
    }
  }

  const picked = pickBestCandidate(ctx, candidates, targetPool, requiredGroup);
  return trackConversationLease(ctx, ctx.bindAndLease(picked, conversationKey), conversationKey, picked.rawKey);
}

/**
 * Async concurrency-aware lease: prefers accounts below `maxInflightPerSlot` (4, leaving 1 WS
 * headroom below AWS Quick's 5-connection hard limit). If every usable account is currently full,
 * performs a bounded soft-wait (default 4s, bounded queue) for a slot to free up instead of firing
 * a doomed 5th/6th WebSocket that triggers LimitExceededException / ThrottlingException.
 * When `opts.accountGroup` is set, strictly confines scheduling to that group (never crosses groups
 * and never falls back to the global pool).
 */
export async function leaseKeyWithWaitInPool(
  ctx: SlotSelectorContext,
  requestedModel = "auto",
  excludeKeys?: ReadonlySet<string>,
  conversationKey?: string,
  opts?: { maxWaitMs?: number; signal?: AbortSignal; accountGroup?: string | null },
): Promise<KeyLease> {
  ctx.reviveCycleResetAccounts();
  let activeGroup = opts?.accountGroup ? opts.accountGroup.trim() || undefined : undefined;
  if (ctx.slots.length === 0) {
    throw new GatewayError(
      activeGroup
        ? `No enabled upstream AWS Quick credentials available in group '${activeGroup}'.`
        : "All upstream AWS Quick accounts are currently disabled or unconfigured.",
      503,
      activeGroup ? "group_no_enabled_keys" : "no_enabled_keys",
    );
  }

  const maxWaitMs = Math.max(0, opts?.maxWaitMs ?? DEFAULT_CONCURRENCY_WAIT_MS);
  const deadline = Date.now() + maxWaitMs;
  const targetPool = classifyModelQuotaPool(requestedModel);
  let hasWaited = false;

  while (true) {
    if (opts?.signal?.aborted) {
      throw new GatewayError("Request aborted while waiting for an upstream slot.", 499, "client_aborted");
    }
    const now = Date.now();
    for (const s of ctx.slots) {
      if (s.cooldownUntil > 0 && s.cooldownUntil <= now) s.cooldownUntil = 0;
      if (s.connLimitCooldownUntil > 0 && s.connLimitCooldownUntil <= now) s.connLimitCooldownUntil = 0;
    }
    const scopedSlots = activeGroup ? ctx.slots.filter((s) => s.group === activeGroup) : ctx.slots;
    const enabledSlots = scopedSlots.filter((s) => s.enabled && !excludeKeys?.has(s.rawKey));
    if (enabledSlots.length === 0) {
      const soonestResetSec = computeSoonestAutoResetSec(ctx.slots, now, scopedSlots);
      throw new GatewayError(
        activeGroup
          ? `No enabled upstream AWS Quick credentials available in group '${activeGroup}'.`
          : "No enabled upstream AWS Quick credentials available.",
        503,
        activeGroup ? "group_no_enabled_keys" : "no_enabled_keys",
        undefined,
        soonestResetSec,
      );
    }
    const usableSlots = enabledSlots.filter((s) => !isSlotPoolExhausted(s, targetPool));
    if (usableSlots.length === 0) {
      const soonestResetSec = computeSoonestAutoResetSec(ctx.slots, now, enabledSlots);
      throw new GatewayError(
        activeGroup
          ? `All enabled AWS Quick accounts in group '${activeGroup}' have exhausted their '${targetPool}' quota.`
          : `All enabled AWS Quick accounts have exhausted their '${targetPool}' quota.`,
        429,
        "quota_exhausted",
        undefined,
        soonestResetSec ?? 300,
      );
    }

    const hasCapacity = usableSlots.some((s) => s.cooldownUntil === 0 && s.activeInflight < ctx.maxInflightPerSlot);
    if (hasCapacity) {
      return pickFromPool(ctx, requestedModel, excludeKeys, conversationKey, activeGroup);
    }

    // If no account has inflight capacity (or all are briefly cooling down), check wait budget.
    const remainingMs = deadline - Date.now();
    const maxQueue = Math.max(4, usableSlots.length * ctx.maxInflightPerSlot);
    const scopedWaitersCount = activeGroup
      ? ctx.slotWaiters.filter((w) => w.getRequiredGroup() === activeGroup).length
      : ctx.slotWaiters.filter((w) => !w.getRequiredGroup()).length;
    // Use minimum cooldown across ALL usable slots (including currently full ones) when deciding
    // whether to fast-fail 429: a full slot with a brief 2.5s connLimit can release before deadline.
    const soonestAnyCooldownMs = usableSlots.reduce((min, s) => {
      if (s.cooldownUntil > now) {
        return Math.min(min, s.cooldownUntil - now);
      }
      return min;
    }, Number.POSITIVE_INFINITY);
    const allCoolingBeyondBudget =
      usableSlots.every((s) => s.cooldownUntil > now) && soonestAnyCooldownMs > Math.max(0, remainingMs);

    if (remainingMs <= 0 || allCoolingBeyondBudget || (!hasWaited && scopedWaitersCount >= maxQueue)) {
      const retryAfterSec =
        Number.isFinite(soonestAnyCooldownMs) && soonestAnyCooldownMs > 0
          ? Math.min(3600, Math.max(1, Math.ceil(soonestAnyCooldownMs / 1000)))
          : 5;
      throw new GatewayError(
        activeGroup
          ? `All upstream AWS Quick accounts in group '${activeGroup}' are currently rate-limited or at capacity. Please retry in a few seconds.`
          : "All upstream AWS Quick accounts are currently rate-limited or at capacity. Please retry in a few seconds.",
        429,
        "rate_limit_exceeded",
        undefined,
        retryAfterSec,
      );
    }

    // Wait until a compatible lease is released, any short cooldown expires, or the wait budget runs out.
    const stepWaitMs = Math.max(25, Math.min(remainingMs, soonestAnyCooldownMs));

    await new Promise<void>((resolve) => {
      let settled = false;
      const entry: SlotWaiterEntry = {
        getRequiredGroup: () => activeGroup,
        onGroupRenamed: (oldName: string, newName: string) => {
          if (activeGroup === oldName) activeGroup = newName;
        },
        wake: () => finish(),
        hasRemainingCandidate: () =>
          ctx.slots.some(
            (s) =>
              s.enabled &&
              (!activeGroup || s.group === activeGroup) &&
              !excludeKeys?.has(s.rawKey) &&
              !isSlotPoolExhausted(s, targetPool),
          ),
        canUse: (releasedSlot?: InternalKeySlot) => {
          if (!releasedSlot) return true;
          if (!releasedSlot.enabled || excludeKeys?.has(releasedSlot.rawKey)) return false;
          if (activeGroup && releasedSlot.group !== activeGroup) return false;
          if (releasedSlot.cooldownUntil > Date.now()) return false;
          if (releasedSlot.activeInflight >= ctx.maxInflightPerSlot) return false;
          return !isSlotPoolExhausted(releasedSlot, targetPool);
        },
      };
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts?.signal?.removeEventListener("abort", onAbort);
        const idx = ctx.slotWaiters.indexOf(entry);
        if (idx >= 0) ctx.slotWaiters.splice(idx, 1);
        resolve();
      };
      const onAbort = () => finish();
      const timer = setTimeout(finish, stepWaitMs);
      // Do NOT unref: this timer is the only thing that guarantees the bounded soft-wait
      // settles. Unref'ing it lets the event loop drain while the caller still awaits the
      // promise (surfaces as "Promise resolution is still pending but the event loop has
      // already resolved" — node 22: release workflow tests 23/24/25 fail, no image built).
      if (hasWaited) {
        ctx.slotWaiters.unshift(entry);
      } else {
        ctx.slotWaiters.push(entry);
      }
      hasWaited = true;
      opts?.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}
