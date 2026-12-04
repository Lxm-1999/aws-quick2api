import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { computeKeySlotId, UpstreamKeyPool } from "../src/core/key-pool.js";
import { loadPoolStateFromDisk } from "../src/core/pool-state-store.js";

const tmpDirs: string[] = [];
function newDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "affinity-persist-"));
  tmpDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const TOKENS = ["acct-a-token", "acct-b-token", "acct-c-token"];
function pool(dataDir: string): UpstreamKeyPool {
  return new UpstreamKeyPool({
    quickTokens: TOKENS,
    disabledQuickTokens: [],
    keyLabels: {},
    keyProxies: {},
    keyAutoDisabled: {},
    keyCooldownMs: 30_000,
    lbStrategy: "round-robin",
    autoDisableExhaustedKeys: true,
    incognitoMode: true,
    sessionAffinityEnabled: true,
    dataDir,
    envFilePath: undefined,
  });
}

describe("session affinity survives a gateway restart", () => {
  it("persists the conversation→account binding into pool-state.json", async () => {
    const dir = newDataDir();
    const p = pool(dir);
    const lease = p.leaseKey("quick-fast", undefined, "conv-persist-1");
    const pinnedSlot = lease.slotId;
    lease.release();
    await p.flushStateAsync();

    const statePath = path.join(dir, "pool-state.json");
    assert.ok(fs.existsSync(statePath), "pool-state.json must be written");
    const state = loadPoolStateFromDisk(statePath);
    assert.ok(state, "persisted state must be readable");
    assert.deepEqual(state!.sessionAffinity?.["conv-persist-1"], {
      slotId: pinnedSlot,
      boundAt: state!.sessionAffinity!["conv-persist-1"]!.boundAt,
    });
    p.dispose();
  });

  it("a NEW binding reaches disk on its own, without any other pool activity", async () => {
    // Before this, a binding was only written when something else persisted pool state. A process
    // killed before that (crash, `Stop-Process -Force`, power loss) lost every conversation's slot,
    // and each one cold-replayed its history onto a random account after the restart.
    const dir = newDataDir();
    const p = pool(dir);
    const first = p.leaseKey("quick-fast", undefined, "conv-no-flush");
    const pinnedSlot = first.slotId;
    first.release();

    // Deliberately NO flushStateAsync(): only the debounced write the binding itself schedules.
    await new Promise((r) => setTimeout(r, 400));
    const state = loadPoolStateFromDisk(path.join(dir, "pool-state.json"));
    assert.equal(state?.sessionAffinity?.["conv-no-flush"]?.slotId, pinnedSlot, "binding must be persisted by the bind itself");
    p.dispose();
  });

  it("refreshing an existing binding does not schedule an extra disk write", async () => {
    const dir = newDataDir();
    const p = pool(dir);
    const first = p.leaseKey("quick-fast", undefined, "conv-refresh");
    const pinnedSlot = first.slotId;
    first.release();
    await new Promise((r) => setTimeout(r, 400)); // let the first (real) write settle
    const statePath = path.join(dir, "pool-state.json");
    const firstWrite = fs.statSync(statePath).mtimeMs;

    // Same conversation, same slot: a lease hit only bumps in-memory counters.
    const second = p.leaseKey("quick-fast", undefined, "conv-refresh");
    assert.equal(second.slotId, pinnedSlot, "affinity keeps the conversation on its slot");
    second.release();
    await new Promise((r) => setTimeout(r, 400));

    const state = loadPoolStateFromDisk(statePath)!;
    assert.ok(state.sessionAffinity?.["conv-refresh"], "binding is still there");
    assert.equal(fs.statSync(statePath).mtimeMs, firstWrite, "a same-slot refresh must not rewrite pool-state.json");
    p.dispose();
  });

  it("a fresh pool reuses the persisted binding (no cold re-pin)", async () => {
    const dir = newDataDir();
    const before = pool(dir);
    const first = before.leaseKey("quick-fast", undefined, "conv-restart");
    const pinnedSlot = first.slotId;
    first.release();
    await before.flushStateAsync();
    before.dispose();

    // Simulate a full process restart over the same data dir.
    const afterRestart = pool(dir);
    const resumed = afterRestart.leaseKey("quick-fast", undefined, "conv-restart");
    assert.equal(resumed.slotId, pinnedSlot, "restarted pool must honour the persisted affinity");
    resumed.release();
    afterRestart.dispose();
  });

  it("drops bindings whose account was removed from the pool", async () => {
    const dir = newDataDir();
    const first = pool(dir);
    const lease = first.leaseKey("quick-fast", undefined, "conv-removed");
    const pinnedSlot = lease.slotId;
    lease.release();
    await first.flushStateAsync();
    first.dispose();

    // Hand-edit the persisted state: point the binding at an account that is being removed.
    const statePath = path.join(dir, "pool-state.json");
    const state = loadPoolStateFromDisk(statePath)!;
    state.sessionAffinity = {
      ...(state.sessionAffinity ?? {}),
      "conv-gone": { slotId: computeKeySlotId("removed-token"), boundAt: Date.now() },
    };
    fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);

    const second = new UpstreamKeyPool({
      quickTokens: TOKENS.filter((t) => t !== "removed-token"),
      disabledQuickTokens: [],
      keyLabels: {},
      keyProxies: {},
      keyAutoDisabled: {},
      keyCooldownMs: 30_000,
      lbStrategy: "round-robin",
      autoDisableExhaustedKeys: true,
      incognitoMode: true,
      sessionAffinityEnabled: true,
      dataDir: dir,
      envFilePath: undefined,
    });
    const resumed = second.leaseKey("quick-fast", undefined, "conv-gone");
    assert.notEqual(resumed.slotId, computeKeySlotId("removed-token"));
    resumed.release();
    second.dispose();
  });

  it("clearAffinity removes persisted bindings", async () => {
    const dir = newDataDir();
    const p = pool(dir);
    const lease = p.leaseKey("quick-fast", undefined, "conv-clear");
    lease.release();
    p.clearAffinity();
    await p.flushStateAsync();
    const state = loadPoolStateFromDisk(path.join(dir, "pool-state.json"))!;
    assert.equal(state.sessionAffinity?.["conv-clear"], undefined);
    p.dispose();
  });

  it("corrupt affinity entries are sanitized, not trusted", () => {
    const dir = newDataDir();
    const statePath = path.join(dir, "pool-state.json");
    const base = {
      version: 1,
      updatedAt: new Date().toISOString(),
      seenEnvKeyHashes: [],
      activeKeys: TOKENS,
      disabledKeys: [],
      keyLabels: {},
      keyProxies: {},
      accountGroups: [],
      keyGroups: {},
      chatAgentId: "",
      keyChatAgentIds: {},
      keyAddedAt: {},
      keyAutoDisabled: {},
      lbStrategy: "round-robin",
      autoDisableExhaustedKeys: true,
      incognitoMode: true,
      autoEnsureCodingAgent: true,
      customAgentPrompt: "",
      sanitizeClientSystemPrompt: "false",
      sessionAffinity: {
        "good-conv": { slotId: computeKeySlotId(TOKENS[0]!), boundAt: Date.now() },
        "bad-no-slot": { boundAt: Date.now() },
        "bad-time": { slotId: "x", boundAt: "yesterday" },
        "__proto__": { slotId: "x", boundAt: Date.now() },
      },
    };
    fs.writeFileSync(statePath, `${JSON.stringify(base, null, 2)}\n`);
    const loaded = loadPoolStateFromDisk(statePath)!;
    assert.deepEqual(Object.keys(loaded.sessionAffinity ?? {}), ["good-conv"]);
  });
});
