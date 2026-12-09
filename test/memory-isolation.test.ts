import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TaskLaneRegistry, type RetiredTaskThread } from "../src/core/task-lane.js";

const ANCHOR = "task-0a1b2c3d"; // synthetic id, never a real account agent

type Plan = ReturnType<TaskLaneRegistry["plan"]>;

interface PlanOpts {
  scope?: string;
  accountKey?: string;
  systemPromptHash?: string;
}

/** Silences the per-cold-replay `console.info` log so large loops stay readable. */
function quiet<T>(fn: () => T): T {
  const orig = console.info;
  console.info = () => undefined;
  try {
    return fn();
  } finally {
    console.info = orig;
  }
}

function prefixHash(conv: string, turnNo: number): string {
  return `h_${conv}_${turnNo}`;
}

function planTurn(reg: TaskLaneRegistry, conv: string, turnNo: number, opts: PlanOpts = {}): Plan {
  return reg.plan({
    anchorAgentId: ANCHOR,
    conversationKey: conv,
    scope: opts.scope ?? "master",
    priorAssistantTurns: turnNo,
    ...(turnNo > 0 ? { priorPrefixHash: prefixHash(conv, turnNo) } : {}),
    ...(opts.systemPromptHash ? { systemPromptHash: opts.systemPromptHash } : {}),
    ...(opts.accountKey ? { accountKey: opts.accountKey } : {}),
    incognito: false,
  });
}

function completeTurn(reg: TaskLaneRegistry, p: Plan, conv: string, turnNo: number): boolean {
  return reg.markCompleted(p.key, p.threadId, turnNo, [prefixHash(conv, turnNo + 1)], p.generation);
}

describe("memory system: isolation, loss, concurrency and throughput", () => {
  it("interleaved multi-turn conversations never share or lose a thread (no cross-talk, no loss)", () => {
    const reg = new TaskLaneRegistry();
    const CONVS = 120;
    const TURNS = 6;
    const firstThread = new Map<string, string>();
    const owner = new Map<string, string>();

    quiet(() => {
      for (let t = 0; t < TURNS; t++) {
        for (let c = 0; c < CONVS; c++) {
          const conv = `conv_${c}`;
          const p = planTurn(reg, conv, t);
          assert.equal(p.ephemeral, false);
          if (t === 0) {
            assert.equal(p.incremental, false, `${conv} first turn must be a cold replay`);
            firstThread.set(conv, p.threadId);
          } else {
            assert.equal(p.incremental, true, `${conv} turn ${t} lost its thread`);
            assert.equal(p.threadId, firstThread.get(conv), `${conv} turn ${t} moved to another thread`);
          }
          const prevOwner = owner.get(p.threadId);
          assert.ok(prevOwner === undefined || prevOwner === conv, `thread ${p.threadId} shared by ${prevOwner} and ${conv}`);
          owner.set(p.threadId, conv);
          assert.equal(completeTurn(reg, p, conv, t), true);
          reg.releaseInflight(p.key, p.threadId);
        }
      }
    });

    assert.equal(reg.size, CONVS);
    assert.equal(new Set(firstThread.values()).size, CONVS);
  });

  it("concurrent requests on one key: one owner thread, the rest ephemeral, and the owner's memory survives", () => {
    const retired: RetiredTaskThread[] = [];
    const reg = new TaskLaneRegistry(undefined, (item) => retired.push(item));
    const conv = "conv_concurrent";

    const owner = planTurn(reg, conv, 0);
    assert.equal(owner.ephemeral, false);
    const racers = [planTurn(reg, conv, 0), planTurn(reg, conv, 0), planTurn(reg, conv, 0)];

    const ids = new Set([owner.threadId, ...racers.map((r) => r.threadId)]);
    assert.equal(ids.size, 4, "every concurrent request must get its own thread");
    for (const r of racers) {
      assert.equal(r.ephemeral, true);
      assert.equal(r.incremental, false);
      // An ephemeral racer can never overwrite the owner's mapping.
      assert.equal(completeTurn(reg, r, conv, 0), false);
    }
    assert.equal(reg.size, 1);
    assert.equal(retired.length, 0, "racers must not retire the in-flight owner");

    assert.equal(completeTurn(reg, owner, conv, 0), true);
    reg.releaseInflight(owner.key, owner.threadId);

    const next = planTurn(reg, conv, 1);
    assert.equal(next.incremental, true);
    assert.equal(next.threadId, owner.threadId, "owner memory was lost after racing requests");
    reg.releaseInflight(next.key, next.threadId);
  });

  it("stale markCompleted from a rotated thread is rejected and cannot clobber the newer thread", () => {
    const reg = new TaskLaneRegistry();
    const conv = "conv_stale";
    const old = planTurn(reg, conv, 0);
    assert.equal(completeTurn(reg, old, conv, 0), true);
    reg.releaseInflight(old.key, old.threadId);

    const rotated = quiet(() =>
      reg.plan({
        anchorAgentId: ANCHOR,
        conversationKey: conv,
        scope: "master",
        priorAssistantTurns: 1,
        priorPrefixHash: prefixHash(conv, 1),
        incognito: false,
        forceColdReplay: true,
      }),
    );
    assert.notEqual(rotated.threadId, old.threadId);

    // Late completion of the old turn must be fenced out.
    assert.equal(reg.markCompleted(old.key, old.threadId, 1, ["stale_hash"], old.generation), false);
    // The new thread still completes normally.
    assert.equal(reg.markCompleted(rotated.key, rotated.threadId, 1, [prefixHash(conv, 2)], rotated.generation), true);
    reg.releaseInflight(rotated.key, rotated.threadId);

    const next = planTurn(reg, conv, 2);
    assert.equal(next.incremental, true);
    assert.equal(next.threadId, rotated.threadId);
    reg.releaseInflight(next.key, next.threadId);
  });

  it("retireAll bumps the generation: in-flight completions from before are fenced, nothing resurrects", () => {
    const reg = new TaskLaneRegistry();
    const p = planTurn(reg, "conv_gen", 0);
    reg.retireAll("invalidated");
    assert.equal(reg.size, 0);
    assert.equal(completeTurn(reg, p, "conv_gen", 0), false);
    assert.equal(reg.size, 0);
    reg.releaseInflight(p.key, p.threadId);
  });

  it("a failed turn is invalidated and the next request cold-replays instead of reusing a poisoned thread", () => {
    const retired: RetiredTaskThread[] = [];
    const reg = new TaskLaneRegistry(undefined, (item) => retired.push(item));
    const conv = "conv_fail";
    const p = planTurn(reg, conv, 0);

    // Turn errored before markCompleted: invalidate while in flight defers the retire until release.
    reg.invalidate(p.key, { emitRetire: true, expectedThreadId: p.threadId });
    assert.equal(retired.length, 0);
    reg.releaseInflight(p.key, p.threadId);
    assert.equal(retired.length, 1);
    assert.equal(retired[0]!.threadId, p.threadId);

    const next = quiet(() => planTurn(reg, conv, 1));
    assert.equal(next.incremental, false);
    assert.notEqual(next.threadId, p.threadId);
    reg.releaseInflight(next.key, next.threadId);
  });

  it("invalidating one account leaves another account's conversations incremental", () => {
    const reg = new TaskLaneRegistry();
    const a = planTurn(reg, "conv_acct_a", 0, { accountKey: "acct-1" });
    const b = planTurn(reg, "conv_acct_b", 0, { accountKey: "acct-2" });
    assert.equal(completeTurn(reg, a, "conv_acct_a", 0), true);
    assert.equal(completeTurn(reg, b, "conv_acct_b", 0), true);
    reg.releaseInflight(a.key, a.threadId);
    reg.releaseInflight(b.key, b.threadId);

    assert.equal(reg.invalidateByAccountKey("acct-1"), 1);

    const a1 = quiet(() => planTurn(reg, "conv_acct_a", 1, { accountKey: "acct-1" }));
    const b1 = planTurn(reg, "conv_acct_b", 1, { accountKey: "acct-2" });
    assert.equal(a1.incremental, false);
    assert.notEqual(a1.threadId, a.threadId);
    assert.equal(b1.incremental, true);
    assert.equal(b1.threadId, b.threadId);
    reg.releaseInflight(a1.key, a1.threadId);
    reg.releaseInflight(b1.key, b1.threadId);
  });

  it("same first message but different scope or system prompt never shares a thread", () => {
    const reg = new TaskLaneRegistry();
    const conv = "conv_same_first";
    const variants: PlanOpts[] = [
      { scope: "master", systemPromptHash: "sys_a" },
      { scope: "master", systemPromptHash: "sys_b" },
      { scope: "key-2", systemPromptHash: "sys_a" },
    ];
    const ids = new Set<string>();
    for (const v of variants) {
      const p = planTurn(reg, conv, 0, v);
      ids.add(p.threadId);
      assert.equal(completeTurn(reg, p, conv, 0), true);
      reg.releaseInflight(p.key, p.threadId);
    }
    assert.equal(ids.size, variants.length);

    for (const v of variants) {
      const p = planTurn(reg, conv, 1, v);
      assert.equal(p.incremental, true, `variant ${JSON.stringify(v)} lost its own thread`);
      assert.ok(ids.has(p.threadId));
      reg.releaseInflight(p.key, p.threadId);
    }
  });

  it("bounds memory under churn: LRU keeps size <= maxEntries and evicts everything else", () => {
    const retired: RetiredTaskThread[] = [];
    const MAX = 500;
    const TOTAL = 3000;
    const reg = new TaskLaneRegistry(MAX, (item) => retired.push(item));
    quiet(() => {
      for (let i = 0; i < TOTAL; i++) {
        const p = planTurn(reg, `churn_${i}`, 0);
        reg.releaseInflight(p.key, p.threadId);
        assert.ok(reg.size <= MAX, `size ${reg.size} exceeded ${MAX}`);
      }
    });
    assert.equal(reg.size, MAX);
    assert.ok(retired.length >= TOTAL - MAX);
    assert.ok(retired.every((r) => r.reason === "evicted"));
  });

  it("benchmark: plan/markCompleted/release throughput stays high and no thread leaks across conversations", () => {
    const reg = new TaskLaneRegistry(4096);
    const CONVS = 2000;
    const TURNS = 10;
    const firstThread = new Map<string, string>();
    let ops = 0;
    let crossTalk = 0;

    const started = process.hrtime.bigint();
    quiet(() => {
      for (let t = 0; t < TURNS; t++) {
        for (let c = 0; c < CONVS; c++) {
          const conv = `bench_${c}`;
          const p = planTurn(reg, conv, t);
          if (t === 0) firstThread.set(conv, p.threadId);
          else if (!p.incremental || p.threadId !== firstThread.get(conv)) crossTalk += 1;
          completeTurn(reg, p, conv, t);
          reg.releaseInflight(p.key, p.threadId);
          ops += 1;
        }
      }
    });
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    const opsPerSec = Math.round((ops / elapsedMs) * 1000);
    console.log(
      JSON.stringify({ event: "memory_bench", turns: ops, elapsedMs: Math.round(elapsedMs), turnsPerSec: opsPerSec, size: reg.size }),
    );

    assert.equal(crossTalk, 0, "incremental reuse broke under load");
    assert.equal(reg.size, CONVS);
    assert.ok(elapsedMs < 5_000, `20k turns took ${elapsedMs.toFixed(0)}ms (> 5s budget)`);
  });
});
