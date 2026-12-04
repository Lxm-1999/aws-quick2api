import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { ClientGatewayKeyManager } from "../src/services/client-keys.js";

/**
 * Guards an audit-confirmed wiring gap (2026-12-04): a feature that existed as a field or a call
 * somewhere but was never connected to the path that needed it.
 */

const tmpDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-wiring-"));
  tmpDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe("client key token budget: a reservation is released on every exit path", () => {
  it("releaseTokenBudget(undefined) is a no-op and never throws", () => {
    const m = new ClientGatewayKeyManager({ gatewayTokens: new Set<string>(), dataDir: tempDir() });
    const { view } = m.createKey({ name: "noop", maxTokenBudget: 1000 });
    m.releaseTokenBudget(undefined);
    m.releaseTokenBudget("not-a-reservation");
    assert.equal(m.listKeys().find((k) => k.id === view.id)!.tokenBudgetReserved, 0);
  });

  it("a key whose requests always release does not starve itself across many turns", () => {
    const m = new ClientGatewayKeyManager({ gatewayTokens: new Set<string>(), dataDir: tempDir() });
    const { view } = m.createKey({ name: "steady", maxTokenBudget: 1_000 });
    // 50 turns that each reserve more than a tenth of the budget: with a leaked reservation the key
    // would lock up after the 2nd turn (this was the self-starvation bug).
    for (let i = 0; i < 50; i++) {
      const reservation = m.tryReserveRequest(view.id, 200);
      assert.ok(reservation, `turn ${i}: a key that releases must keep its capacity`);
      m.recordUsage(view.id, 10, 5);
      m.releaseTokenBudget(reservation);
    }
    const k = m.listKeys().find((k) => k.id === view.id)!;
    assert.equal(k.tokenBudgetReserved, 0, "no phantom reservation may remain");
    assert.equal(k.tokenBudgetUsed, 750, "only REAL usage is charged");
  });

  it("an unbudgeted key (maxTokenBudget null) reserves nothing and releasing is still safe", () => {
    const m = new ClientGatewayKeyManager({ gatewayTokens: new Set<string>(), dataDir: tempDir() });
    const { view } = m.createKey({ name: "unbudgeted" });
    assert.equal(m.tryReserveRequest(view.id, 500), undefined);
    m.releaseTokenBudget(undefined);
  });
});
