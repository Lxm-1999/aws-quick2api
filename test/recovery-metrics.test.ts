import assert from "node:assert/strict";
import test from "node:test";
import {
  countRecoveryEvent,
  recordTurnTiming,
  recoveryMetricsSnapshot,
  resetRecoveryMetrics,
} from "../src/services/recovery-metrics.js";

test("recovery metrics count every event by tag and by slot, metadata only", () => {
  resetRecoveryMetrics();
  countRecoveryEvent("stochastic_filter_retry", "slotA");
  countRecoveryEvent("stochastic_filter_failover", "slotA");
  countRecoveryEvent("stochastic_filter_failover", "slotB");
  countRecoveryEvent("soft_refusal_retry");

  const snap = recoveryMetricsSnapshot();
  assert.equal(snap.total, 4);
  assert.equal(snap.byEvent.stochastic_filter_failover, 2);
  assert.equal(snap.byEvent.stochastic_filter_retry, 1);
  assert.equal(snap.byEvent.soft_refusal_retry, 1);
  assert.deepEqual(snap.bySlot.slotA, { stochastic_filter_retry: 1, stochastic_filter_failover: 1 });
  assert.deepEqual(snap.bySlot.slotB, { stochastic_filter_failover: 1 });
  assert.deepEqual(Object.keys(snap.bySlot).sort(), ["slotA", "slotB"], "events without a slot must not create a slot row");
  assert.ok(Number.isFinite(Date.parse(snap.since)));
  assert.ok(Number.isFinite(Date.parse(snap.lastEventAt.soft_refusal_retry!)));

  resetRecoveryMetrics();
  const cleared = recoveryMetricsSnapshot();
  assert.equal(cleared.total, 0);
  assert.deepEqual(cleared.byEvent, {});
  assert.deepEqual(cleared.bySlot, {});
});

test("turn timing aggregates first-output latency and thinking size per slot, numbers only", () => {
  resetRecoveryMetrics();
  recordTurnTiming("slotA", 1000, 400);
  recordTurnTiming("slotA", 3000, 0);
  recordTurnTiming("slotB", undefined, 10);
  recordTurnTiming(undefined, 5, 5);

  const snap = recoveryMetricsSnapshot();
  assert.deepEqual(snap.latencyBySlot.slotA, { turns: 2, avgFirstOutputMs: 2000, maxFirstOutputMs: 3000, avgThinkingChars: 200 });
  assert.deepEqual(snap.latencyBySlot.slotB, { turns: 1, avgFirstOutputMs: null, maxFirstOutputMs: null, avgThinkingChars: 10 });
  assert.deepEqual(Object.keys(snap.latencyBySlot).sort(), ["slotA", "slotB"], "attempts without a slot must not create a row");

  resetRecoveryMetrics();
  assert.deepEqual(recoveryMetricsSnapshot().latencyBySlot, {});
});

test("recovery metrics cap the number of tracked slots", () => {
  resetRecoveryMetrics();
  for (let i = 0; i < 400; i += 1) countRecoveryEvent("cloud_hijack_retry", `slot-${i}`);
  const snap = recoveryMetricsSnapshot();
  assert.equal(snap.total, 400, "the global counter keeps counting past the slot cap");
  assert.equal(Object.keys(snap.bySlot).length, 256);
  resetRecoveryMetrics();
});
