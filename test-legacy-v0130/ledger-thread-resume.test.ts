import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { SessionLedger } from "../src/core/session-ledger.js";

const tmpDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-thread-resume-"));
  tmpDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe("resumableThreadId: reuse the upstream thread only on the SAME account", () => {
  it("returns the stored thread for the account that owns it", () => {
    const ledger = new SessionLedger({ dataDir: tempDir(), flushDelayMs: 0 });
    ledger.appendTurn("conv-a", { role: "user", text: "hello" });
    ledger.bindThread("conv-a", { threadId: "thread-abc", slotId: "slot-1", rootThreadId: "root-abc" });

    assert.equal(ledger.resumableThreadId("conv-a", "slot-1"), "thread-abc");
    ledger.close();
  });

  it("refuses to reuse across accounts (server scopes a thread to its login identity)", () => {
    const ledger = new SessionLedger({ dataDir: tempDir(), flushDelayMs: 0 });
    ledger.appendTurn("conv-b", { role: "user", text: "hello" });
    ledger.bindThread("conv-b", { threadId: "thread-b", slotId: "slot-1" });

    assert.equal(ledger.resumableThreadId("conv-b", "slot-2"), undefined, "a different account must not resume this thread");
    ledger.close();
  });

  it("returns undefined for an unknown conversation or one that never bound a thread", () => {
    const ledger = new SessionLedger({ dataDir: tempDir(), flushDelayMs: 0 });
    assert.equal(ledger.resumableThreadId("nope", "slot-1"), undefined);
    ledger.appendTurn("conv-c", { role: "user", text: "no thread yet" });
    assert.equal(ledger.resumableThreadId("conv-c", "slot-1"), undefined);
    ledger.close();
  });

  it("follows a slot id rotation so a refreshed OAuth token still resumes the same thread", () => {
    const ledger = new SessionLedger({ dataDir: tempDir(), flushDelayMs: 0 });
    ledger.appendTurn("conv-d", { role: "user", text: "hello" });
    ledger.bindThread("conv-d", { threadId: "thread-d", slotId: "slot-old" });
    ledger.rekeySlot("slot-old", "slot-new");

    assert.equal(ledger.resumableThreadId("conv-d", "slot-new"), "thread-d");
    assert.equal(ledger.resumableThreadId("conv-d", "slot-old"), "thread-d", "alias still resolves to the same account");
    ledger.close();
  });

  it("survives a restart, which is the whole point (warm pool is empty, thread is still alive)", () => {
    const dir = tempDir();
    const first = new SessionLedger({ dataDir: dir, flushDelayMs: 0 });
    first.appendTurn("conv-e", { role: "user", text: "planted before restart" });
    first.bindThread("conv-e", { threadId: "thread-e", slotId: "slot-1" });
    first.close();

    const reloaded = new SessionLedger({ dataDir: dir, flushDelayMs: 0 });
    assert.equal(reloaded.resumableThreadId("conv-e", "slot-1"), "thread-e");
    reloaded.close();
  });
});
