import crypto from "node:crypto";
import {
  normalizeSystemPromptForHash,
  normalizeUserTurnForHashWithTags,
} from "../utils/hash.js";

export interface AffinityBindingView {
  conversationKey: string;
  slotId: string;
  maskedKey: string;
  hitCount: number;
  boundAt: string;
  lastHitAt: string;
  expiresInSeconds: number;
}

interface InternalAffinityRecord {
  conversationKey: string;
  rawKey: string;
  slotId: string;
  maskedKey: string;
  hitCount: number;
  /**
   * Consecutive 400 / 502 `empty_response` failures observed for this sticky binding
   * on the currently pinned slot with zero intervening successes.
   *
   * WHY this field exists:
   * Sticky session affinity (1h TTL) is designed to accelerate healthy multi-turn sessions
   * by keeping them on a warm thread, NEVER to trap a conversation onto a broken or
   * cloud-environment-quirked account. Because `400` (e.g. content_filter / validation)
   * and isolated `502 empty_response` errors intentionally do NOT immediately burn the whole
   * account pool, without a per-conversation failure counter a conversation could remain
   * permanently pinned to a single failing slot for up to an hour.
   * Storing the counter directly on `InternalAffinityRecord` guarantees automatic TTL & LRU
   * cleanup with zero extra unbounded Maps.
   */
  consecutiveFailures?: number;
  boundAtMs: number;
  lastHitAtMs: number;
  expiresAtMs: number;
}

const GENERIC_WEAK_SESSION_ID_RE =
  /^(?:default|session|chat|main|test|demo|user|guest|admin|root|none|null|undefined|anonymous|anon|global|shared|public|client|conversation|thread|0+|1+)$/i;

function isWeakExplicitSessionId(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length < 16) return true;
  if (GENERIC_WEAK_SESSION_ID_RE.test(trimmed)) return true;
  const uniqueChars = new Set(trimmed.toLowerCase()).size;
  return uniqueChars < 4;
}

function shortHash(prefix: string, raw: string): string {
  const hex = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
  return `${prefix}_${hex}`;
}

/**
 * Derive a deterministic conversation key for sticky session affinity:
 *  1. Explicit client session header (`x-session-id`, `session-id`, `x-session-affinity`, etc.)
 *  2. Explicit body cache/session field (`prompt_cache_key`, `metadata.session_id`, Claude Code `metadata.user_id`)
 *  3. Implicit anchor hash of `systemPrompt + firstUserTurnText` (keeps multi-turn chats pinned to 1 account even when client sends no session headers!)
 */
export function deriveConversationAffinityKey(params: {
  headers: Record<string, string | string[] | undefined>;
  rawBody: Record<string, unknown>;
  systemPrompt?: string;
  firstUserText?: string;
}): string | undefined {
  const { headers, rawBody, systemPrompt, firstUserText } = params;

  const headerCandidates = [
    "x-session-id",
    "session-id",
    "session_id",
    "x-session-affinity",
    "x-conversation-id",
    "openai-conversation-id"
  ];
  for (const h of headerCandidates) {
    const val = headers[h];
    const str = Array.isArray(val) ? val[0] : val;
    if (typeof str === "string" && str.trim()) {
      const clean = str.trim();
      return shortHash(isWeakExplicitSessionId(clean) ? "hdrw" : "hdr", clean);
    }
  }

  if (typeof rawBody.prompt_cache_key === "string" && rawBody.prompt_cache_key.trim()) {
    const clean = rawBody.prompt_cache_key.trim();
    return shortHash(isWeakExplicitSessionId(clean) ? "pckw" : "pck", clean);
  }

  if (rawBody.metadata && typeof rawBody.metadata === "object" && !Array.isArray(rawBody.metadata)) {
    const meta = rawBody.metadata as Record<string, unknown>;
    for (const k of ["session_id", "conversation_id"]) {
      if (typeof meta[k] === "string" && (meta[k] as string).trim()) {
        const clean = (meta[k] as string).trim();
        return shortHash(isWeakExplicitSessionId(clean) ? "metaw" : "meta", clean);
      }
    }
    if (typeof meta.user_id === "string" && meta.user_id.trim()) {
      // Combine `metadata.user_id` with the first user turn anchor (stripping volatile IDE metadata
      // envelopes and timestamps) so multi-turn chats keep 100% warm_incremental stickiness while
      // separate windows and parallel subagents rotate cleanly.
      // Classify weak/low-entropy `user_id` values as `metaw_` and bind `tagSig` so callers
      // injecting `<system-reminder>` / `<workspace_context>` never collide with plain-chat turns.
      const cleanUserId = meta.user_id.trim().replace(/\0/g, "");
      const prefix = isWeakExplicitSessionId(cleanUserId) ? "metaw" : "meta";
      const rawFirst = (firstUserText || "").trim();
      const { text: strippedFirst, tagSignature: tagSig } = normalizeUserTurnForHashWithTags(rawFirst);
      const effectiveFirst = (strippedFirst || rawFirst).replace(/\0/g, "");
      if (effectiveFirst) {
        const anchor = tagSig
          ? `${cleanUserId}\0${effectiveFirst.slice(0, 1024)}\0vtags:${tagSig}`
          : `${cleanUserId}\0${effectiveFirst.slice(0, 1024)}`;
        return shortHash(prefix, anchor);
      }
      return shortHash(prefix, cleanUserId);
    }
  }

  if (typeof rawBody.user === "string" && rawBody.user.trim()) {
    // Combine `user` + first message anchor so one user's separate chat windows don't collide unnecessarily,
    // while keeping the same chat window 100% sticky even when clients mutate dynamic system prompts or IDE metadata.
    // Classify weak/low-entropy `user` values as `usrw_` and bind `tagSig` so callers injecting
    // volatile IDE tags never share an affinity slot with plain-chat callers.
    const cleanUser = rawBody.user.trim().replace(/\0/g, "");
    const prefix = isWeakExplicitSessionId(cleanUser) ? "usrw" : "usr";
    const rawFirst = (firstUserText || "").trim();
    const { text: strippedFirst, tagSignature: tagSig } = normalizeUserTurnForHashWithTags(rawFirst);
    const trimmedFirst = (strippedFirst || rawFirst).replace(/\0/g, "");
    const sysAnchor =
      trimmedFirst.length >= 16 ? "" : normalizeSystemPromptForHash(systemPrompt || "").slice(0, 512).replace(/\0/g, "");
    const anchor = tagSig
      ? `${cleanUser}\0${sysAnchor}\0${trimmedFirst.slice(0, 1024)}\0vtags:${tagSig}`
      : `${cleanUser}\0${sysAnchor}\0${trimmedFirst.slice(0, 1024)}`;
    return shortHash(prefix, anchor);
  }

  const rawFirstImplicit = (firstUserText || "").trim();
  const { text: strippedFirstImplicit, tagSignature: implicitTagSig } =
    normalizeUserTurnForHashWithTags(rawFirstImplicit);
  const trimmedFirst = (strippedFirstImplicit || rawFirstImplicit).replace(/\0/g, "");
  if (trimmedFirst) {
    // When the first user message is substantive (>= 16 chars), anchor on it alone so dynamic
    // system prompt edits (timestamps, memory lists, todo states in Witan/Agent clients)
    // never break account stickiness or warm thread reuse.
    // Bind `implicitTagSig` so callers injecting `<system-reminder>` / `<workspace_context>` never
    // share an `anc_` slot with plain-chat callers sharing the same visible Turn-1 greeting.
    const sysAnchor =
      trimmedFirst.length >= 16 ? "" : normalizeSystemPromptForHash(systemPrompt || "").slice(0, 512).replace(/\0/g, "");
    const anchor = implicitTagSig
      ? `${sysAnchor}\0${trimmedFirst.slice(0, 1024)}\0vtags:${implicitTagSig}`
      : `${sysAnchor}\0${trimmedFirst.slice(0, 1024)}`;
    return shortHash("anc", anchor);
  }

  return undefined;
}

export const DEFAULT_AVOID_SLOT_TTL_MS = 120_000;

export class SessionAffinityTable {
  private readonly map = new Map<string, InternalAffinityRecord>();
  private readonly avoidedSlotsByConv = new Map<string, Map<string, number>>();
  private readonly maxEntries: number;

  constructor(maxEntries = 2048) {
    this.maxEntries = maxEntries;
  }

  get size(): number {
    this.pruneExpired();
    return this.map.size;
  }

  lookup(conversationKey: string | undefined, _ttlMs: number): string | null {
    if (!conversationKey) return null;
    const rec = this.map.get(conversationKey);
    if (!rec) return null;
    const now = Date.now();
    if (rec.expiresAtMs <= now) {
      this.map.delete(conversationKey);
      return null;
    }
    // Update LRU recency and hit count, but do NOT extend `expiresAtMs` on lookup:
    // sliding TTL is refreshed only when a turn actually succeeds (`refreshOnSuccess`),
    // so repeated failing retries never keep extending a broken slot's 1h sticky lock.
    rec.hitCount += 1;
    rec.lastHitAtMs = now;
    this.map.delete(conversationKey);
    this.map.set(conversationKey, rec);
    return rec.rawKey;
  }

  /**
   * Refreshes sliding TTL and clears any consecutive failure streak after a real turn succeeds.
   */
  refreshOnSuccess(conversationKey: string | undefined, ttlMs: number): void {
    if (!conversationKey) return;
    const rec = this.map.get(conversationKey);
    if (!rec) return;
    const now = Date.now();
    rec.consecutiveFailures = 0;
    rec.lastHitAtMs = now;
    rec.expiresAtMs = now + Math.max(1_000, ttlMs);
    this.map.delete(conversationKey);
    this.map.set(conversationKey, rec);
  }

  /**
   * Temporarily avoids re-picking a recently failed slot for this specific conversation
   * (soft preference in slot selection; never blocks fallback if no other slot exists).
   */
  avoidSlotForConversation(
    conversationKey: string | undefined,
    slotId: string | undefined,
    ttlMs = DEFAULT_AVOID_SLOT_TTL_MS,
  ): void {
    if (!conversationKey || !slotId) return;
    const now = Date.now();
    let perConv = this.avoidedSlotsByConv.get(conversationKey);
    if (!perConv) {
      while (this.avoidedSlotsByConv.size >= this.maxEntries) {
        const oldest = this.avoidedSlotsByConv.keys().next().value;
        if (!oldest) break;
        this.avoidedSlotsByConv.delete(oldest);
      }
      perConv = new Map<string, number>();
      this.avoidedSlotsByConv.set(conversationKey, perConv);
    } else {
      // Refresh LRU position
      this.avoidedSlotsByConv.delete(conversationKey);
      this.avoidedSlotsByConv.set(conversationKey, perConv);
    }
    perConv.set(slotId, now + Math.max(1_000, ttlMs));
  }

  /**
   * Returns active (non-expired) avoided slot IDs for a conversation, lazily pruning expired entries.
   */
  getAvoidedSlotIds(conversationKey: string | undefined): ReadonlySet<string> | undefined {
    if (!conversationKey) return undefined;
    const perConv = this.avoidedSlotsByConv.get(conversationKey);
    if (!perConv || perConv.size === 0) return undefined;
    const now = Date.now();
    let active: Set<string> | undefined;
    for (const [sid, exp] of perConv.entries()) {
      if (exp <= now) {
        perConv.delete(sid);
      } else {
        if (!active) active = new Set<string>();
        active.add(sid);
      }
    }
    if (perConv.size === 0) {
      this.avoidedSlotsByConv.delete(conversationKey);
    }
    return active;
  }

  bind(params: {
    conversationKey: string | undefined;
    rawKey: string;
    slotId: string;
    maskedKey: string;
    ttlMs: number;
  }): void {
    const { conversationKey, rawKey, slotId, maskedKey, ttlMs } = params;
    if (!conversationKey) return;
    const now = Date.now();
    const existing = this.map.get(conversationKey);

    if (existing && existing.rawKey === rawKey) {
      existing.lastHitAtMs = now;
      existing.expiresAtMs = now + ttlMs;
      this.map.delete(conversationKey);
      this.map.set(conversationKey, existing);
      return;
    }

    while (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (!oldest) break;
      this.map.delete(oldest);
    }

    this.map.set(conversationKey, {
      conversationKey,
      rawKey,
      slotId,
      maskedKey,
      hitCount: 1,
      consecutiveFailures: 0,
      boundAtMs: now,
      lastHitAtMs: now,
      expiresAtMs: now + ttlMs
    });
  }

  /**
   * Reset the consecutive failure streak for a sticky conversation binding after any
   * successful turn.
   *
   * WHY: Only *consecutive* failures on the same slot indicate a stuck/poisoned binding;
   * once a turn succeeds, historical hiccups must not accumulate and trigger premature
   * affinity eviction on a healthy session.
   */
  clearFailureStreak(conversationKey: string | undefined): void {
    if (!conversationKey) return;
    const rec = this.map.get(conversationKey);
    if (rec && rec.consecutiveFailures) {
      rec.consecutiveFailures = 0;
    }
  }

  /**
   * Record a non-pool-penalizing failure (400 or 502 `empty_response`) on a sticky
   * conversation's currently bound slot and evict the sticky binding once consecutive
   * failures reach `threshold` (default: 2).
   *
   * WHY threshold = 2 (instead of 1 or never):
   * - Threshold 1 would break warm-session locality on a single isolated client typo or
   *   one-off guardrail hiccup.
   * - Never evicting traps the user on a degraded/empty-responding slot for the full 1h
   *   affinity TTL even when dozens of other healthy accounts are idle (community report).
   * - Threshold 2 tolerates a single transient hiccup, then immediately breaks the sticky
   *   lock on the 2nd consecutive failure so the next turn routes to a fresh healthy slot.
   * - Matching `rec.slotId === slotId` prevents a stale in-flight failure from evicting a
   *   conversation that was already rebound to a different healthy slot.
   */
  recordFailureAndEvictIfStuck(
    conversationKey: string | undefined,
    slotId: string,
    threshold = 2,
  ): { evicted: boolean; streak: number } {
    if (!conversationKey) return { evicted: false, streak: 0 };
    const rec = this.map.get(conversationKey);
    if (!rec) return { evicted: false, streak: 0 };
    if (rec.expiresAtMs <= Date.now()) {
      this.map.delete(conversationKey);
      return { evicted: false, streak: 0 };
    }
    if (rec.slotId !== slotId) {
      return { evicted: false, streak: 0 };
    }
    const nextStreak = (rec.consecutiveFailures ?? 0) + 1;
    rec.consecutiveFailures = nextStreak;
    if (nextStreak >= Math.max(1, threshold)) {
      this.map.delete(conversationKey);
      this.avoidSlotForConversation(conversationKey, slotId);
      return { evicted: true, streak: nextStreak };
    }
    return { evicted: false, streak: nextStreak };
  }

  evictConversation(conversationKey: string | undefined, avoidSlotId?: string): void {
    if (!conversationKey) return;
    this.map.delete(conversationKey);
    if (avoidSlotId) {
      this.avoidSlotForConversation(conversationKey, avoidSlotId);
    }
  }

  evictAllForKey(rawKey: string): number {
    let removed = 0;
    for (const [ck, rec] of this.map.entries()) {
      if (rec.rawKey === rawKey) {
        this.map.delete(ck);
        removed += 1;
      }
    }
    return removed;
  }

  rekeyEntries(oldRawKey: string, newRawKey: string, newSlotId: string, newMaskedKey: string): number {
    let updated = 0;
    for (const rec of this.map.values()) {
      if (rec.rawKey === oldRawKey) {
        rec.rawKey = newRawKey;
        rec.slotId = newSlotId;
        rec.maskedKey = newMaskedKey;
        // Rekeying replaces the underlying credential, so any old failure streak no longer applies.
        rec.consecutiveFailures = 0;
        updated += 1;
      }
    }
    return updated;
  }

  /**
   * Live lease count per (conversation, rawKey). Lets the selector tell a same-conversation burst
   * (parallel side requests sharing one key) apart from foreign load on the sticky slot, so a burst
   * never drags the conversation's affinity away from the slot holding its warm thread.
   * Bounded by in-flight leases (entries are deleted at zero).
   */
  private readonly convInflight = new Map<string, number>();

  private convInflightId(conversationKey: string, rawKey: string): string {
    return `${conversationKey}\u0000${rawKey}`;
  }

  /** Registers one live lease for `conversationKey` on `rawKey`; returns an idempotent release. */
  trackConversationLease(conversationKey: string | undefined, rawKey: string): () => void {
    if (!conversationKey) return () => {};
    const id = this.convInflightId(conversationKey, rawKey);
    this.convInflight.set(id, (this.convInflight.get(id) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const n = (this.convInflight.get(id) ?? 1) - 1;
      if (n > 0) this.convInflight.set(id, n);
      else this.convInflight.delete(id);
    };
  }

  conversationInflightOn(conversationKey: string | undefined, rawKey: string): number {
    if (!conversationKey) return 0;
    return this.convInflight.get(this.convInflightId(conversationKey, rawKey)) ?? 0;
  }

  clearAll(): void {
    this.map.clear();
    this.avoidedSlotsByConv.clear();
  }

  countBySlot(): Map<string, number> {
    this.pruneExpired();
    const counts = new Map<string, number>();
    for (const rec of this.map.values()) {
      counts.set(rec.slotId, (counts.get(rec.slotId) ?? 0) + 1);
    }
    return counts;
  }

  snapshot(limit = 50): AffinityBindingView[] {
    this.pruneExpired();
    const now = Date.now();
    return [...this.map.values()]
      .reverse()
      .slice(0, limit)
      .map((r) => ({
        conversationKey: r.conversationKey,
        slotId: r.slotId,
        maskedKey: r.maskedKey,
        hitCount: r.hitCount,
        boundAt: new Date(r.boundAtMs).toISOString(),
        lastHitAt: new Date(r.lastHitAtMs).toISOString(),
        expiresInSeconds: Math.max(0, Math.round((r.expiresAtMs - now) / 1000))
      }));
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [k, rec] of this.map.entries()) {
      if (rec.expiresAtMs <= now) this.map.delete(k);
    }
  }
}
