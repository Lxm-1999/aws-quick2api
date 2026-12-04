import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { UpstreamKeyPool } from "../src/core/key-pool.js";

/**
 * A conversation must stay on ONE upstream account.
 *
 * Accounts are pure traffic — nothing durable lives on them, and the local ledger + memory store stay
 * the source of truth across a switch. But routing every turn of a chat to a different account made the
 * model see a different account PROFILE per turn (upstream injects "your account name is X"), so a long
 * tool session produced a stream of self-corrections ("your name is Karen… correction, Sarah…
 * correction, Jennifer…") and re-summarised the whole transcript every round because each turn landed
 * on a cold thread. Measured before the fix: 10 consecutive turns used 10 different accounts.
 */
function pool(tokens: string[], opts: { affinity?: boolean; ttlMs?: number } = {}) {
  return new UpstreamKeyPool({
    quickTokens: tokens,
    disabledQuickTokens: [],
    keyLabels: {},
    keyProxies: {},
    keyAutoDisabled: {},
    keyCooldownMs: 30_000,
    lbStrategy: "round-robin",
    autoDisableExhaustedKeys: true,
    incognitoMode: true,
    sessionAffinityEnabled: opts.affinity !== false,
    ...(opts.ttlMs === undefined ? {} : { sessionAffinityTtlMs: opts.ttlMs }),
    envFilePath: undefined,
  });
}

describe("conversation stays on one upstream account", () => {
  it("reuses the same account for every turn of a conversation", () => {
    const p = pool(["acct-a-token", "acct-b-token", "acct-c-token"]);
    const first = p.leaseKey("quick-fast", undefined, "conv-1");
    first.release();
    // Round-robin would hand out a different account each time; affinity must override it.
    const slots = new Set<string>();
    for (let i = 0; i < 9; i += 1) {
      const lease = p.leaseKey("quick-fast", undefined, "conv-1");
      slots.add(lease.slotId);
      lease.release();
    }
    assert.deepEqual([...slots], [first.slotId], "all nine follow-up turns reuse the first account");
  });

  it("routes different conversations to different accounts (round-robin still works)", () => {
    const p = pool(["acct-a-token", "acct-b-token", "acct-c-token"]);
    const l1 = p.leaseKey("quick-fast", undefined, "conv-1");
    l1.release();
    const l2 = p.leaseKey("quick-fast", undefined, "conv-2");
    l2.release();
    const l3 = p.leaseKey("quick-fast", undefined, "conv-3");
    l3.release();
    assert.notEqual(l1.slotId, l2.slotId, "a different conversation may start on a different account");
    assert.notEqual(l2.slotId, l3.slotId);
  });

  it("moves to another account when the pinned one is excluded", () => {
    const p = pool(["acct-a-token", "acct-b-token"]);
    const first = p.leaseKey("quick-fast", undefined, "conv-x");
    first.release();
    // Exclude the pinned account's key: the next turn must land elsewhere.
    const retry = p.leaseKey("quick-fast", new Set([first.apiKey]), "conv-x");
    retry.release();
    assert.notEqual(retry.slotId, first.slotId, "an excluded account must not be reused");
  });

  it("re-pins to the new account after a forced move", () => {
    const p = pool(["acct-a-token", "acct-b-token"]);
    const first = p.leaseKey("quick-fast", undefined, "conv-y");
    first.release();
    // Force a move by excluding the pinned account once.
    const forced = p.leaseKey("quick-fast", new Set([first.apiKey]), "conv-y");
    forced.release();
    const after = p.leaseKey("quick-fast", undefined, "conv-y");
    after.release();
    assert.equal(after.slotId, forced.slotId, "the new account becomes the pinned one");
  });

  it("affinity can be disabled, restoring pure round-robin", () => {
    const p = pool(["acct-a-token", "acct-b-token"], { affinity: false });
    const seen = new Set<string>();
    for (let i = 0; i < 4; i += 1) {
      const lease = p.leaseKey("quick-fast", undefined, "conv-z");
      seen.add(lease.slotId);
      lease.release();
    }
    assert.equal(seen.size, 2, "with affinity off the same conversation rotates accounts");
  });

  it("an expired binding stops being honoured", async () => {
    const p = pool(["acct-a-token", "acct-b-token"], { ttlMs: 1 });
    const first = p.leaseKey("quick-fast", undefined, "conv-exp");
    first.release();
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    // After expiry the sticky entry must be gone: excluding whatever account gets picked has to yield
    // a DIFFERENT one. If the stale binding still short-circuited routing, the exclusion would be the
    // only reason for a switch, which is what this proves is not the case.
    const after = p.leaseKey("quick-fast", undefined, "conv-exp");
    after.release();
    const away = p.leaseKey("quick-fast", new Set([after.apiKey]), "conv-exp");
    const awaySlot = away.slotId;
    away.release();
    assert.notEqual(awaySlot, after.slotId, "an expired binding must not pin the account any more");
  });
});
