import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { MemoryStore } from "../src/core/memory-store.js";
import { SessionLedger } from "../src/core/session-ledger.js";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "memory-swap-test-"));
}

describe("gateway memory survives account swap and restart", () => {
  it("keeps scoped facts on disk while the upstream slot key changes", () => {
    const dir = tmpDir();
    const scope = "gk-memory-swap";
    const secret = "MEM-E2E-7C1";

    const beforeRestart = new MemoryStore({ dataDir: dir, flushDelayMs: 0 });
    beforeRestart.ingestUserText(scope, `记住：发布暗号是 ${secret}。只回 OK。`);
    beforeRestart.close();

    const afterRestart = new MemoryStore({ dataDir: dir, flushDelayMs: 0 });
    const block = afterRestart.buildBlock(scope);
    assert.ok(block.startsWith("[GATEWAY MEMORY]"), "cold restart must receive the gateway memory block");
    assert.ok(block.includes(secret), "fact must survive process restart");
    assert.equal(afterRestart.list("another-client-key").length, 0, "facts never leak across gateway scopes");

    const ledger = new SessionLedger({ dataDir: dir });
    ledger.appendTurn("conv-swap", { role: "user", text: "first question", slotId: "oauth:account-a" });
    ledger.rekeySlot("oauth:account-a", "oauth:account-b");
    const turns = ledger.turns("conv-swap");
    assert.equal(turns.length, 1);
    assert.equal(turns[0]!.slotId, "oauth:account-b", "account swap only updates the traffic slot, not memory scope");
    assert.ok(block.includes(secret), "memory block is unchanged by the account slot rekey");

    afterRestart.close();
    ledger.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
