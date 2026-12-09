import {
  isAccountSuspendedError,
  isPermanentOAuthRevocationError,
  type QuickAccountCapabilities,
} from "../../aws-quick/oauth-client.js";
import {
  evictQuotaCachesForKey,
  FORCE_REFRESH_MIN_INTERVAL_MS,
  type BotQuotaView,
  type QuickPlanQuotaView,
} from "../../services/quota-service.js";
import { isValidRealEmail, redactSecrets } from "../../utils/hash.js";
import type { SessionAffinityTable } from "../session-affinity.js";
import { GatewayError } from "../types.js";
import {
  DEFAULT_CONN_LIMIT_COOLDOWN_MS,
  LEGACY_MASKED_EMAIL_RE,
  type InternalKeySlot,
  type KeyIdentitySummary,
  type PoolRoutingState,
  type SavedIdentityEntry,
} from "./shared.js";

export interface SlotHealthContext {
  slots: readonly InternalKeySlot[];
  affinityTable: SessionAffinityTable;
  routing: PoolRoutingState;
  savedIdentities: Record<string, SavedIdentityEntry>;
  quotaProbeCooldownBySlot: Map<string, number>;
  lastRateLimitEscalatedBySlot: Map<string, number>;
  lastAuthFailureBySlot: Map<string, number>;
  baseCooldownMs: number;
  maxInflightPerSlot: number;
  rateLimitCooldownMaxMs: number;
  getOnQuotaExhausted: () => ((slotId: string) => void) | undefined;
  resolveSlotId: (slotId: string) => string;
  findSlotByRawKeyOrClientId: (rawKey: string) => InternalKeySlot | undefined;
  emitSlotInvalidated: (slotId: string, opts?: { keepStandby?: boolean }) => void;
  persist: (opts?: { mirrorToEnv?: boolean }) => void;
  persistSavedIdentities: () => void;
  notifySlotAvailable: (releasedSlot?: InternalKeySlot, maxWake?: number) => void;
  wakeWaitersIfPoolDepleted: () => void;
}

export function reviveCycleResetAccountsInPool(ctx: SlotHealthContext): void {
  const now = Date.now();
  let changed = false;
  const revived: InternalKeySlot[] = [];
  for (const s of ctx.slots) {
    // Self-heal quota-tripped accounts once their 5h burst or monthly reset timestamp arrives
    // (both auto-disabled slots and enabled slots with autoDisableExhaustedKeys=false).
    const isQuotaAutoDisabled = !s.enabled && s.autoDisabledKind === "quota";
    const isEnabledExhausted = s.enabled && (s.autoPoolExhausted || s.apiPoolExhausted);
    if ((isQuotaAutoDisabled || isEnabledExhausted) && s.autoResetAtMs && now >= s.autoResetAtMs) {
      s.enabled = true;
      s.autoDisabledReason = undefined;
      s.autoDisabledKind = undefined;
      s.autoResetAtMs = undefined;
      s.lastRuntimeQuotaTripAt = undefined;
      s.apiPoolExhausted = false;
      s.autoPoolExhausted = false;
      s.cooldownUntil = 0;
      s.connLimitCooldownUntil = 0;
      s.consecutiveRateLimits = 0;
      s.consecutiveEmptyResponses = 0;
      s.consecutiveTransientErrors = 0;
      // Clear stale 0% quota snapshot so `quota-aware` does not starve the freshly revived slot.
      if (s.quota && (s.quota.sessionPool.remainingPercent === 0 || s.quota.premiumApiPool.remainingPercent === 0)) {
        s.quota = undefined;
      }
      changed = true;
      revived.push(s);
    }
  }
  if (changed) {
    try {
      ctx.persist({ mirrorToEnv: false });
    } catch (err) {
      // Never brick all inference/admin endpoints if `.env` is temporarily read-only (e.g. Docker root-owned bind mount).
      console.warn(
        "[key-pool] Failed to persist cycle-reset revival to .env:",
        err instanceof Error ? err.message : String(err),
      );
    }
    for (const s of revived) {
      ctx.notifySlotAvailable(s, ctx.maxInflightPerSlot);
    }
  }
}

/**
 * Brief non-escalating backoff for AWS Quick's per-account 5-WS concurrency ceiling
 * (`LimitExceededException: Too many active connections. Maximum allowed: 5`).
 * Does NOT escalate exponential cooldown (60s-300s) and does NOT evict sticky affinity.
 */
export function reportConnLimitInPool(
  ctx: SlotHealthContext,
  rawKey: string,
  backoffMs = DEFAULT_CONN_LIMIT_COOLDOWN_MS,
): void {
  const slot = ctx.findSlotByRawKeyOrClientId(rawKey);
  if (!slot) return;
  slot.rateLimits += 1;
  const until = Date.now() + Math.max(500, backoffMs);
  if (until > slot.connLimitCooldownUntil) slot.connLimitCooldownUntil = until;
  if (until > slot.cooldownUntil) slot.cooldownUntil = until;
}

/**
 * Jittered backoff for transient upstream 502/503 or residential-proxy TCP/TLS hiccups.
 * - Intentionally does NOT write `connLimitCooldownUntil` so `slot-selector.ts` never mistakes a
 *   failing 502/503 slot for a healthy slot under brief 5-WS concurrency cap.
 * - Strikes 1-2 stay brief (~2.5-4.5s) and gentle without wiping unrelated sticky sessions;
 *   sustained strikes >=3 escalate mildly (15s -> 45s) and reset to 0 on any `markSuccess()`.
 */
export function reportTransientErrorInPool(
  ctx: SlotHealthContext,
  rawKey: string,
  baseBackoffMs = DEFAULT_CONN_LIMIT_COOLDOWN_MS,
): void {
  const slot = ctx.findSlotByRawKeyOrClientId(rawKey);
  if (!slot) return;
  const nextCount = (slot.consecutiveTransientErrors ?? 0) + 1;
  slot.consecutiveTransientErrors = nextCount;
  let effectiveBaseMs = Math.max(500, baseBackoffMs);
  const hasOtherEnabledSlots = ctx.slots.some((s) => s !== slot && s.enabled);
  if (hasOtherEnabledSlots && baseBackoffMs === DEFAULT_CONN_LIMIT_COOLDOWN_MS && nextCount >= 3) {
    effectiveBaseMs = nextCount === 3 ? 15_000 : 45_000;
  }
  const jitterMs = Math.floor(Math.random() * 2_000);
  const until = Date.now() + effectiveBaseMs + jitterMs;
  if (until > slot.cooldownUntil) slot.cooldownUntil = until;
}

export const DEFAULT_CONSECUTIVE_EMPTY_RESPONSE_THRESHOLD = 3;
export const DEFAULT_EMPTY_RESPONSE_COOLDOWN_MS = 30_000;

/**
 * Circuit-breaker for slots repeatedly returning `502 empty_response` with zero intervening
 * successes.
 *
 * WHY this exists:
 * `upstream-errors.ts` intentionally excludes `empty_response` from `isProxyOrConnErr` so a
 * single weird prompt cannot cascade across healthy accounts. The unintended side effect was
 * that an upstream account stuck in a silent-empty state stayed `healthy: true` forever,
 * repeatedly failing new sessions as well as sticky ones.
 *
 * Behavior:
 * - Strikes 1..2: increments `slot.consecutiveEmptyResponses` and returns `false` (zero slot
 *   penalty; healthy accounts are never punished for isolated empty turns).
 * - Strike >= `threshold` (default 3): resets the counter to `0`, applies a brief non-escalating
 *   transient cooldown (~30s + 0-2s jitter, NOT an exponential 300s rate-limit penalty and NOT
 *   an auto-disable), and returns `true` so `turn-failover.ts` can immediately fail over that
 *   3rd request to another untried healthy slot.
 * - Any intervening successful turn resets `slot.consecutiveEmptyResponses` to `0` via
 *   `lease.markSuccess()`.
 */
export function reportEmptyResponseInPool(
  ctx: SlotHealthContext,
  rawKey: string,
  threshold = DEFAULT_CONSECUTIVE_EMPTY_RESPONSE_THRESHOLD,
  cooldownMs?: number,
): boolean {
  const slot = ctx.findSlotByRawKeyOrClientId(rawKey);
  if (!slot) return false;
  const effectiveThreshold = Math.max(1, Math.floor(threshold));
  const nextCount = (slot.consecutiveEmptyResponses ?? 0) + 1;
  slot.consecutiveEmptyResponses = nextCount;
  if (nextCount < effectiveThreshold) {
    return false;
  }
  // Reset streak before cooling down so the slot gets a fresh budget once its short cooldown expires.
  slot.consecutiveEmptyResponses = 0;
  const appliedCooldownMs = Math.max(
    500,
    cooldownMs ?? Math.max(ctx.baseCooldownMs, DEFAULT_EMPTY_RESPONSE_COOLDOWN_MS),
  );
  reportTransientErrorInPool(ctx, rawKey, appliedCooldownMs);
  console.warn(
    JSON.stringify({
      event: "slot_consecutive_empty_cooldown",
      slotId: slot.slotId,
      consecutiveEmptyResponses: nextCount,
      threshold: effectiveThreshold,
      cooldownMs: appliedCooldownMs,
    }),
  );
  return true;
}

/**
 * Health strike for a slot that content-filtered a request which ANOTHER account then answered. That pattern points at
 * the account (or its route), not the prompt, so repeated strikes without an intervening success earn a short,
 * non-escalating transient cooldown (never an auto-disable). A filter that every account hits (content-triggered) is
 * never recorded here, so one bad prompt cannot cool down a healthy pool. Reset to 0 on every `markSuccess`.
 *
 * Returns `true` when the threshold tripped and the cooldown was applied.
 */
export function reportContentFilterStrikeInPool(
  ctx: SlotHealthContext,
  rawKey: string,
  threshold = 3,
  cooldownMs = 60_000,
): boolean {
  const slot = ctx.findSlotByRawKeyOrClientId(rawKey);
  if (!slot) return false;
  const effectiveThreshold = Math.max(1, Math.floor(threshold));
  const nextCount = (slot.consecutiveContentFilters ?? 0) + 1;
  slot.consecutiveContentFilters = nextCount;
  if (nextCount < effectiveThreshold) return false;
  slot.consecutiveContentFilters = 0;
  const appliedCooldownMs = Math.max(500, cooldownMs);
  reportTransientErrorInPool(ctx, rawKey, appliedCooldownMs);
  console.warn(
    JSON.stringify({
      event: "slot_filter_streak_cooldown",
      slotId: slot.slotId,
      strikes: nextCount,
      threshold: effectiveThreshold,
      cooldownMs: appliedCooldownMs,
    }),
  );
  return true;
}

/**
 * Exponential backoff cooldown with ±15% jitter for transient 429 burst errors
 * (30s -> 60s -> 120s -> max 300s). Honors upstream `Retry-After` when supplied.
 * Deduplicates simultaneous burst 429s on the same slot within a 3s window so 4
 * concurrent requests hitting 1 burst do not escalate `consecutiveRateLimits` 4x.
 */
export function reportRateLimitInPool(ctx: SlotHealthContext, rawKey: string, retryAfterMs?: number): void {
  const slot = ctx.findSlotByRawKeyOrClientId(rawKey);
  if (!slot) return;
  const now = Date.now();
  slot.rateLimits += 1;
  const lastEsc = ctx.lastRateLimitEscalatedBySlot.get(slot.slotId) || 0;
  if (now - lastEsc >= 3_000 || slot.consecutiveRateLimits === 0) {
    slot.consecutiveRateLimits += 1;
    ctx.lastRateLimitEscalatedBySlot.set(slot.slotId, now);
  }
  const ceilingMs = ctx.rateLimitCooldownMaxMs;
  const multiplier = Math.min(10, 2 ** (slot.consecutiveRateLimits - 1));
  const baseBackoff = Math.min(ceilingMs, ctx.baseCooldownMs * multiplier);
  const jittered = Math.round(baseBackoff * (0.85 + Math.random() * 0.3));
  const effectiveBackoff =
    typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? Math.min(ceilingMs, Math.max(1_000, Math.round(retryAfterMs)))
      : Math.min(ceilingMs, Math.max(1_000, jittered));
  const until = now + effectiveBackoff;
  if (until > slot.cooldownUntil) slot.cooldownUntil = until;
  ctx.affinityTable.evictAllForKey(slot.rawKey);
}

/**
 * Circuit breaker when an account runs out of money/quota mid-flight!
 * Evicts sticky sessions from Account A so they seamlessly rebind to Account B,
 * marks the affected pool exhausted, and auto-disables Account A if configured!
 */
export function reportQuotaExhaustedInPool(
  ctx: SlotHealthContext,
  rawKey: string,
  _requestedModel: string,
  reasonDetail?: string,
): void {
  const slot = ctx.findSlotByRawKeyOrClientId(rawKey);
  if (!slot) return;
  slot.quotaExhaustedHits += 1;
  ctx.affinityTable.evictAllForKey(slot.rawKey);

  // On AWS Quick, hitting the 5h burst window or monthly 10h pool blocks ALL models on the account.
  // Mark both pools exhausted and set a provisional 5h recovery window unless monthly is already known 0%,
  // then trigger a single debounced background quota fetch to replace it with AWS's exact resume_in_minutes.
  const monthlyAlreadyZero = slot.quota?.premiumApiPool.remainingPercent === 0;
  const now = Date.now();
  slot.lastRuntimeQuotaTripAt = now;
  slot.autoPoolExhausted = true;
  slot.apiPoolExhausted = true;
  if (!monthlyAlreadyZero) {
    const provisional5h = now + 5 * 60 * 60 * 1000;
    if (!slot.autoResetAtMs || slot.autoResetAtMs > provisional5h || slot.autoResetAtMs <= now) {
      slot.autoResetAtMs = provisional5h;
    }
  }

  if (ctx.routing.autoDisableExhaustedKeys) {
    slot.enabled = false;
    slot.autoDisabledKind = "quota";
    slot.autoDisabledReason = reasonDetail
      ? `Auto-disabled (quota exhausted): ${redactSecrets(reasonDetail).slice(0, 60)}`
      : "Auto-disabled: quota exhausted";
    ctx.persist({ mirrorToEnv: false });
    ctx.emitSlotInvalidated(slot.slotId);
  }
  ctx.wakeWaitersIfPoolDepleted();

  const onQuotaExhaustedCallback = ctx.getOnQuotaExhausted();
  if (onQuotaExhaustedCallback) {
    const lastProbe = ctx.quotaProbeCooldownBySlot.get(slot.slotId) || 0;
    if (now - lastProbe > 60_000) {
      ctx.quotaProbeCooldownBySlot.set(slot.slotId, now);
      try {
        onQuotaExhaustedCallback(slot.slotId);
      } catch {
        // non-fatal
      }
    }
  }
}

export function reportAuthFailureInPool(
  ctx: SlotHealthContext,
  rawKey: string,
  reasonDetail?: string,
  opts?: { softCooldownFirst?: boolean; permanent?: boolean; fromQuotaSync?: boolean; bypassBurstDedup?: boolean },
): void {
  const slot = ctx.findSlotByRawKeyOrClientId(rawKey);
  if (!slot) return;

  const now = Date.now();
  const isAccountSuspended = isAccountSuspendedError(reasonDetail);
  const isTokenRevoked = !isAccountSuspended && isPermanentOAuthRevocationError(reasonDetail);
  const isPermanentRevocation = opts?.permanent === true || isAccountSuspended || isTokenRevoked;
  const is403Forbidden = isAccountSuspended || /\b403\b|forbidden|access_denied/i.test(reasonDetail || "");

  // Never mutate `autoDisabledKind` on an operator manually-disabled slot (`!slot.enabled && !slot.autoDisabledKind`),
  // otherwise a subsequent healthy quota sync could auto-enable a slot the admin intentionally turned off.
  if (!slot.enabled && !slot.autoDisabledKind) {
    slot.authErrors += 1;
    if (isAccountSuspended) {
      slot.authFailureCategory = "account_suspended";
      slot.authPermanentlyRevoked = true;
    } else if (isTokenRevoked) {
      slot.authFailureCategory = "token_revoked";
      slot.authPermanentlyRevoked = true;
    } else if (isPermanentRevocation) {
      slot.authPermanentlyRevoked = true;
    }
    ctx.affinityTable.evictAllForKey(slot.rawKey);
    evictQuotaCachesForKey(slot.rawKey, { preserveRecentErrorMs: FORCE_REFRESH_MIN_INTERVAL_MS });
    return;
  }

  // Deduplicate concurrent in-flight 401 bursts on the same slot (<5s window while already in 60s soft cooldown)
  // so parallel requests hitting a single transient QBS edge blip do not immediately jump to permanent disable.
  if (
    opts?.softCooldownFirst === true &&
    opts?.bypassBurstDedup !== true &&
    slot.authType === "oauth" &&
    !isPermanentRevocation &&
    !is403Forbidden &&
    slot.enabled &&
    slot.consecutiveAuthErrors === 1 &&
    slot.cooldownUntil > now
  ) {
    const lastSoftAt = ctx.lastAuthFailureBySlot.get(slot.slotId) || 0;
    if (now - lastSoftAt < 5_000) {
      return;
    }
  }

  slot.authErrors += 1;
  ctx.affinityTable.evictAllForKey(slot.rawKey);

  // Tiered auth circuit-breaker: for OAuth accounts where OIDC refresh still works (not a
  // permanent `invalid_grant` revocation and not an explicit 403 account ban), absorb a single
  // transient QBS edge 401 via a 60s soft cooldown + warm WS eviction before escalating to
  // permanent auto-disable on the 2nd consecutive auth error.
  if (
    opts?.softCooldownFirst === true &&
    slot.authType === "oauth" &&
    !isPermanentRevocation &&
    !is403Forbidden &&
    slot.consecutiveAuthErrors === 0
  ) {
    slot.consecutiveAuthErrors = 1;
    slot.cooldownUntil = Math.max(slot.cooldownUntil, now + 60_000);
    ctx.lastAuthFailureBySlot.set(slot.slotId, now);
    ctx.emitSlotInvalidated(slot.slotId);
    console.warn(
      JSON.stringify({
        event: "oauth_auth_soft_cooldown",
        slotId: slot.slotId,
        cooldownSec: 60,
      }),
    );
    return;
  }

  slot.consecutiveAuthErrors += 1;
  if (isAccountSuspended) {
    slot.authFailureCategory = "account_suspended";
    slot.authPermanentlyRevoked = true;
  } else if (isTokenRevoked) {
    slot.authFailureCategory = "token_revoked";
    slot.authPermanentlyRevoked = true;
  } else if (isPermanentRevocation) {
    slot.authPermanentlyRevoked = true;
  }
  // Clear any stale pre-failure `ok` quota cache so an immediate admin rescue click probes
  // upstream once, while preserving a fresh `error` cooldown cache to prevent spam loops.
  evictQuotaCachesForKey(slot.rawKey, { preserveRecentErrorMs: FORCE_REFRESH_MIN_INTERVAL_MS });

  if (ctx.routing.autoDisableExhaustedKeys) {
    slot.enabled = false;
    slot.autoDisabledKind = "auth";
    slot.autoDisabledReason = isAccountSuspended
      ? `Auto-disabled (account suspended / on hold): ${redactSecrets(reasonDetail || "403 sso-oauth:CreateToken").slice(0, 80)}`
      : reasonDetail
        ? `Auto-disabled (auth failed): ${redactSecrets(reasonDetail).slice(0, 80)}`
        : "Auto-disabled: authentication failed (401 Unauthorized)";
    ctx.persist({ mirrorToEnv: false });
    ctx.emitSlotInvalidated(slot.slotId);
  } else {
    slot.cooldownUntil = Date.now() + ctx.baseCooldownMs * 10;
  }
  ctx.wakeWaitersIfPoolDepleted();
}

/**
 * Update live quota telemetry from `/auth/usage-summary` and proactively trip/reset exhaustion flags!
 */
export function updateSlotQuotaCacheInPool(
  ctx: SlotHealthContext,
  rawKey: string,
  identity?: KeyIdentitySummary,
  quota?: QuickPlanQuotaView,
  bot?: BotQuotaView,
  extra?: {
    cloudSessionCount?: number | null;
    tokenRemainingSec?: number | null;
    capabilities?: QuickAccountCapabilities;
    syncError?: string | null;
  },
): void {
  const slot = ctx.findSlotByRawKeyOrClientId(rawKey);
  if (!slot) return;
  if (extra?.syncError !== undefined) {
    slot.lastSyncError = extra.syncError ? extra.syncError.slice(0, 220) : undefined;
    if (extra.syncError) {
      if (isAccountSuspendedError(extra.syncError)) {
        slot.authFailureCategory = "account_suspended";
      } else if (isPermanentOAuthRevocationError(extra.syncError)) {
        slot.authFailureCategory = "token_revoked";
      }
    } else {
      slot.authFailureCategory = undefined;
    }
  }
  if (identity) {
    const incomingRealEmail = isValidRealEmail(identity.userEmail) ? identity.userEmail!.trim() : undefined;
    const prevRealEmail = isValidRealEmail(slot.identity?.userEmail) ? slot.identity!.userEmail!.trim() : undefined;
    // Never let a transient identity-probe fallback (`aws:<id> (region)`) overwrite a previously verified real email or displayName.
    slot.identity = {
      ...slot.identity,
      ...identity,
      userEmail: incomingRealEmail || prevRealEmail || identity.userEmail,
      ...(identity.displayName?.trim()
        ? { displayName: identity.displayName.trim() }
        : slot.identity?.displayName
          ? { displayName: slot.identity.displayName }
          : {}),
    };
    if (identity.region) slot.region = identity.region;
    const email = incomingRealEmail;
    const dname = slot.identity.displayName || undefined;
    const prev = ctx.savedIdentities[slot.slotId];
    if ((email || dname) && (prev?.userEmail !== email || prev?.displayName !== dname)) {
      ctx.savedIdentities[slot.slotId] = {
        ...(email ? { userEmail: email } : prev?.userEmail ? { userEmail: prev.userEmail } : {}),
        ...(dname ? { displayName: dname } : prev?.displayName ? { displayName: prev.displayName } : {}),
      };
      ctx.persistSavedIdentities();
    }
    if (email && slot.label && LEGACY_MASKED_EMAIL_RE.test(slot.label.trim())) {
      slot.label = email;
      ctx.persist({ mirrorToEnv: false });
    }
  }
  if (extra?.cloudSessionCount !== undefined) slot.cloudSessionCount = extra.cloudSessionCount;
  if (extra?.tokenRemainingSec !== undefined) slot.tokenRemainingSec = extra.tokenRemainingSec;
  if (extra?.capabilities !== undefined) slot.capabilities = extra.capabilities;
  if (bot) slot.bot = bot;
  if (!quota) return;

  slot.quota = quota;
  slot.quotaUpdatedAt = new Date().toISOString();

  const now = Date.now();
  const prevResetMs = slot.autoResetAtMs;
  const autoRem = quota.sessionPool.remainingPercent;
  const apiRem = quota.premiumApiPool.remainingPercent;
  const inRuntimeTripGrace = Boolean(
    slot.lastRuntimeQuotaTripAt && now - slot.lastRuntimeQuotaTripAt < 5 * 60_000,
  );

  const rawAutoExhausted = autoRem !== null && autoRem <= 0;
  const rawApiExhausted = apiRem !== null && apiRem <= 0;
  // Guard against upstream `/auth/usage-summary` eventual-consistency lag right after a runtime
  // WS usage-limit trip: within 5 minutes of a live trip, never clear exhaustion or re-enable
  // from a stale >0% summary (still allow refining `autoResetAtMs` from `resume_in_minutes`).
  if (inRuntimeTripGrace && !rawAutoExhausted && !rawApiExhausted) {
    const rawSessionResumeMs = quota.sessionPool.resumeAt
      ? Date.parse(quota.sessionPool.resumeAt)
      : typeof quota.sessionPool.resumeInMinutes === "number" && quota.sessionPool.resumeInMinutes > 0
        ? now + Math.ceil(quota.sessionPool.resumeInMinutes) * 60_000
        : Number.NaN;
    if (Number.isFinite(rawSessionResumeMs) && rawSessionResumeMs > now) {
      slot.autoResetAtMs = rawSessionResumeMs;
      if (slot.autoResetAtMs !== prevResetMs) ctx.persist({ mirrorToEnv: false });
    }
    return;
  }

  slot.autoPoolExhausted = rawAutoExhausted;
  slot.apiPoolExhausted = rawApiExhausted;
  const exhausted = slot.autoPoolExhausted || slot.apiPoolExhausted;

  const billingEndMs = quota.billingCycleEnd ? Date.parse(quota.billingCycleEnd) : Number.NaN;
  const rawSessionResumeMs = quota.sessionPool.resumeAt
    ? Date.parse(quota.sessionPool.resumeAt)
    : typeof quota.sessionPool.resumeInMinutes === "number" && quota.sessionPool.resumeInMinutes > 0
      ? now + Math.ceil(quota.sessionPool.resumeInMinutes) * 60_000
      : Number.NaN;

  // If ONLY the 5h session burst pool is exhausted (monthly 10h pool still has quota),
  // schedule auto-recovery using AWS Quick's exact `resume_in_minutes` (or a 5h fallback) instead of next month!
  if (slot.autoPoolExhausted && !slot.apiPoolExhausted) {
    slot.autoResetAtMs =
      Number.isFinite(rawSessionResumeMs) && rawSessionResumeMs > now
        ? rawSessionResumeMs
        : now + 5 * 60 * 60 * 1000;
  } else if (Number.isFinite(billingEndMs) && billingEndMs > now) {
    slot.autoResetAtMs = billingEndMs;
  } else if (slot.apiPoolExhausted && (!slot.autoResetAtMs || slot.autoResetAtMs <= now)) {
    // Guard against stale/past billingCycleEnd from upstream so reviveCycleResetAccountsInPool
    // never enters an infinite disable -> instant-revive loop on a 0% monthly account.
    slot.autoResetAtMs = undefined;
  }

  // Proactive auto-disable if either Session burst pool or Monthly 10h pool hits 0% (unless on-demand spend is enabled).
  if (ctx.routing.autoDisableExhaustedKeys && slot.enabled && exhausted && !quota.onDemandSpend.enabled) {
    slot.enabled = false;
    slot.autoDisabledKind = "quota";
    slot.autoDisabledReason = slot.apiPoolExhausted
      ? "Auto-disabled: Monthly 10h pool reached 0%"
      : "Auto-disabled: Session burst pool reached 0%";
    ctx.affinityTable.evictAllForKey(slot.rawKey);
    ctx.emitSlotInvalidated(slot.slotId);
    ctx.persist({ mirrorToEnv: false });
    ctx.wakeWaitersIfPoolDepleted();
    return;
  }

  // Healthy quota sync proves credentials are valid right now; clear transient auth streak.
  if (!extra?.syncError) {
    slot.consecutiveAuthErrors = 0;
    slot.authPermanentlyRevoked = false;
    slot.authFailureCategory = undefined;
    ctx.lastAuthFailureBySlot.delete(slot.slotId);
  }

  // Recovery: a gateway-disabled key (`quota` or `auth`, NEVER a manually disabled key whose
  // `autoDisabledKind` is undefined) that fresh telemetry proves healthy & non-exhausted is re-enabled.
  if (!slot.enabled && (slot.autoDisabledKind === "quota" || slot.autoDisabledKind === "auth")) {
    if (!exhausted) {
      const wasAuthDisabled = slot.autoDisabledKind === "auth";
      slot.enabled = true;
      slot.autoDisabledReason = undefined;
      slot.autoDisabledKind = undefined;
      slot.autoResetAtMs = undefined;
      slot.cooldownUntil = 0;
      slot.connLimitCooldownUntil = 0;
      slot.consecutiveRateLimits = 0;
      slot.consecutiveAuthErrors = 0;
      slot.authPermanentlyRevoked = false;
      ctx.lastAuthFailureBySlot.delete(slot.slotId);
      if (wasAuthDisabled) slot.authErrors = 0;
      ctx.persist({ mirrorToEnv: false });
      ctx.notifySlotAvailable(slot, ctx.maxInflightPerSlot);
      return;
    }
    if (slot.autoResetAtMs !== prevResetMs) ctx.persist({ mirrorToEnv: false });
  }
}

/**
 * Gateway-tripped keys eligible for recovery probing (never manually disabled keys).
 * When `includeRescuableAuth` is true (explicit admin Refresh Quota), also includes non-revoked
 * OAuth `auth`-tripped slots so mis-disabled accounts can self-heal without spamming permanently
 * revoked (`invalid_grant`) accounts.
 */
export function getRecoveryProbeKeys(
  slots: readonly InternalKeySlot[],
  opts?: { includeRescuableAuth?: boolean },
): string[] {
  return slots
    .filter(
      (s) =>
        !s.enabled &&
        (s.autoDisabledKind === "quota" ||
          (opts?.includeRescuableAuth === true &&
            s.autoDisabledKind === "auth" &&
            s.authType === "oauth" &&
            !s.authPermanentlyRevoked)),
    )
    .map((s) => s.rawKey);
}

/** Clear an automatic trip so the key is used again; the next request or sync re-trips it if still bad. */
export function recheckSlotInPool(ctx: SlotHealthContext, rawSlotId: string): void {
  const resolvedId = ctx.resolveSlotId(rawSlotId);
  const slot = ctx.slots.find((s) => s.slotId === resolvedId);
  if (!slot) throw new GatewayError(`Key slot '${rawSlotId}' not found.`, 404, "not_found");
  if (!slot.enabled && slot.autoDisabledKind) {
    const wasAuthDisabled = slot.autoDisabledKind === "auth";
    slot.enabled = true;
    slot.autoDisabledReason = undefined;
    slot.autoDisabledKind = undefined;
    slot.autoResetAtMs = undefined;
    slot.lastRuntimeQuotaTripAt = undefined;
    slot.apiPoolExhausted = false;
    slot.autoPoolExhausted = false;
    slot.cooldownUntil = 0;
    slot.connLimitCooldownUntil = 0;
    slot.consecutiveRateLimits = 0;
    slot.consecutiveAuthErrors = 0;
    slot.authPermanentlyRevoked = false;
    slot.authFailureCategory = undefined;
    ctx.lastAuthFailureBySlot.delete(slot.slotId);
    if (wasAuthDisabled) slot.authErrors = 0;
    ctx.persist();
    ctx.notifySlotAvailable(slot, ctx.maxInflightPerSlot);
  }
}
