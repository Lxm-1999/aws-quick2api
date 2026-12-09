import type { TurnRecoveryEventTag } from "./request-logger.js";

/**
 * In-process counters for automatic recovery events (content-filter retries/failovers, soft refusals,
 * cloud-hijack retries, ...). Answers "is this an upstream routing problem or a gateway parameter problem?"
 * from data instead of manual probing.
 *
 * Metadata only: tag names, short slot ids, counts and timestamps. Never request/response content.
 * Counters live in memory and reset on restart (`since` says when counting began).
 */
export interface RecoveryMetricsSnapshot {
  since: string;
  total: number;
  byEvent: Record<string, number>;
  bySlot: Record<string, Record<string, number>>;
  lastEventAt: Record<string, string>;
}

/** Hard cap so a pool with many rotating slots can never grow this map without bound. */
const MAX_SLOTS = 256;

let since = new Date().toISOString();
const byEvent = new Map<string, number>();
const bySlot = new Map<string, Map<string, number>>();
const lastAt = new Map<string, string>();

export function countRecoveryEvent(tag: TurnRecoveryEventTag, slotId?: string): void {
  byEvent.set(tag, (byEvent.get(tag) ?? 0) + 1);
  lastAt.set(tag, new Date().toISOString());
  if (!slotId) return;
  let perSlot = bySlot.get(slotId);
  if (!perSlot) {
    if (bySlot.size >= MAX_SLOTS) return;
    perSlot = new Map<string, number>();
    bySlot.set(slotId, perSlot);
  }
  perSlot.set(tag, (perSlot.get(tag) ?? 0) + 1);
}

export function recoveryMetricsSnapshot(): RecoveryMetricsSnapshot {
  let total = 0;
  for (const n of byEvent.values()) total += n;
  const slots: Record<string, Record<string, number>> = {};
  for (const [slot, m] of bySlot) slots[slot] = Object.fromEntries(m);
  return {
    since,
    total,
    byEvent: Object.fromEntries(byEvent),
    bySlot: slots,
    lastEventAt: Object.fromEntries(lastAt),
  };
}

export function resetRecoveryMetrics(): void {
  byEvent.clear();
  bySlot.clear();
  lastAt.clear();
  since = new Date().toISOString();
}
