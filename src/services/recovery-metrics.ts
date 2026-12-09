import type { TurnRecoveryEventTag } from "./request-logger.js";

/**
 * In-process counters for automatic recovery events (content-filter retries/failovers, soft refusals,
 * cloud-hijack retries, ...). Answers "is this an upstream routing problem or a gateway parameter problem?"
 * from data instead of manual probing.
 *
 * Metadata only: tag names, short slot ids, counts and timestamps. Never request/response content.
 * Counters live in memory and reset on restart (`since` says when counting began).
 */
export interface SlotLatencySnapshot {
  turns: number;
  avgFirstOutputMs: number | null;
  maxFirstOutputMs: number | null;
  avgThinkingChars: number;
}

export interface RecoveryMetricsSnapshot {
  since: string;
  total: number;
  byEvent: Record<string, number>;
  bySlot: Record<string, Record<string, number>>;
  lastEventAt: Record<string, string>;
  /** Per-slot first-output latency and thinking size of completed attempts (numbers only, never content). */
  latencyBySlot: Record<string, SlotLatencySnapshot>;
}

interface SlotLatencyAcc {
  turns: number;
  firstOutputCount: number;
  firstOutputSum: number;
  firstOutputMax: number;
  thinkingSum: number;
}

/** Hard cap so a pool with many rotating slots can never grow this map without bound. */
const MAX_SLOTS = 256;

let since = new Date().toISOString();
const byEvent = new Map<string, number>();
const bySlot = new Map<string, Map<string, number>>();
const lastAt = new Map<string, string>();
const latencyBySlotAcc = new Map<string, SlotLatencyAcc>();

/**
 * Records one completed upstream attempt: ms until the first real model output (text, tool call or thinking,
 * not the gateway's own routing header) and how many thinking characters it produced.
 */
export function recordTurnTiming(slotId: string | undefined, firstOutputMs: number | undefined, thinkingChars: number): void {
  if (!slotId) return;
  let acc = latencyBySlotAcc.get(slotId);
  if (!acc) {
    if (latencyBySlotAcc.size >= MAX_SLOTS) return;
    acc = { turns: 0, firstOutputCount: 0, firstOutputSum: 0, firstOutputMax: 0, thinkingSum: 0 };
    latencyBySlotAcc.set(slotId, acc);
  }
  acc.turns += 1;
  acc.thinkingSum += Math.max(0, thinkingChars);
  if (firstOutputMs !== undefined && Number.isFinite(firstOutputMs)) {
    acc.firstOutputCount += 1;
    acc.firstOutputSum += firstOutputMs;
    acc.firstOutputMax = Math.max(acc.firstOutputMax, firstOutputMs);
  }
}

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
  const latency: Record<string, SlotLatencySnapshot> = {};
  for (const [slot, a] of latencyBySlotAcc) {
    latency[slot] = {
      turns: a.turns,
      avgFirstOutputMs: a.firstOutputCount > 0 ? Math.round(a.firstOutputSum / a.firstOutputCount) : null,
      maxFirstOutputMs: a.firstOutputCount > 0 ? a.firstOutputMax : null,
      avgThinkingChars: a.turns > 0 ? Math.round(a.thinkingSum / a.turns) : 0,
    };
  }
  return {
    since,
    total,
    byEvent: Object.fromEntries(byEvent),
    bySlot: slots,
    lastEventAt: Object.fromEntries(lastAt),
    latencyBySlot: latency,
  };
}

export function resetRecoveryMetrics(): void {
  byEvent.clear();
  bySlot.clear();
  lastAt.clear();
  latencyBySlotAcc.clear();
  since = new Date().toISOString();
}
