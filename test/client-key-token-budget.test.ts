import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { ClientGatewayKeyManager } from "../src/services/client-keys.js";
import { GatewayError } from "../src/core/types.js";

const tmpDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "client-key-budget-"));
  tmpDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function manager() {
  return new ClientGatewayKeyManager({ gatewayTokens: new Set<string>(), dataDir: tempDir() });
}

describe("client key token budget (reserve + settle)", () => {
  it("reserves estimated tokens and rejects a concurrent request that would exceed the cap", () => {
    const m = manager();
    const { view } = m.createKey({ name: "budgeted", maxTokenBudget: 1000 });
    const r1 = m.tryReserveRequest(view.id, 600);
    assert.ok(r1);
    const before = m.listKeys().find((k) => k.id === view.id)!;
    assert.equal(before.tokenBudgetReserved, 600);
    assert.throws(
      () => m.tryReserveRequest(view.id, 600),
      (err: unknown) => err instanceof GatewayError && (err as GatewayError).code === "api_key_token_budget_exceeded",
    );
    // A smaller request still fits within the remaining budget.
    const r2 = m.tryReserveRequest(view.id, 300);
    assert.ok(r2);
    assert.equal(m.listKeys().find((k) => k.id === view.id)!.tokenBudgetReserved, 900);
    m.flushStatsToDisk();
  });

  it("releases a reservation on failure and settles real usage on success", () => {
    const m = manager();
    const { view } = m.createKey({ name: "settle", maxTokenBudget: 1000 });
    const r1 = m.tryReserveRequest(view.id, 400)!;
    m.releaseTokenBudget(r1);
    assert.equal(m.listKeys().find((k) => k.id === view.id)!.tokenBudgetReserved, 0);

    const r2 = m.tryReserveRequest(view.id, 400)!;
    // On a successful turn the stream records REAL usage; the reservation is released separately
    // by the request's finally block (server.ts), exactly as it is for a failed turn.
    m.recordUsage(view.id, 250, 50);
    m.releaseTokenBudget(r2);
    const after = m.listKeys().find((k) => k.id === view.id)!;
    assert.equal(after.tokenBudgetReserved, 0);
    assert.equal(after.tokenBudgetUsed, 300);
    m.flushStatsToDisk();
  });

  it("budget state survives a restart (settled usage persists)", () => {
    const dir = tempDir();
    const a = new ClientGatewayKeyManager({ gatewayTokens: new Set<string>(), dataDir: dir });
    const { view } = a.createKey({ name: "persist", maxTokenBudget: 1000 });
    const r = a.tryReserveRequest(view.id, 500)!;
    a.recordUsage(view.id, 200, 50);
    a.releaseTokenBudget(r);
    a.flushStatsToDisk();

    const b = new ClientGatewayKeyManager({ gatewayTokens: new Set<string>(), dataDir: dir });
    const reloaded = b.listKeys().find((k) => k.id === view.id)!;
    assert.equal(reloaded.maxTokenBudget, 1000);
    assert.equal(reloaded.tokenBudgetUsed, 250);
    assert.equal(reloaded.tokenBudgetReserved, 0);
  });

  it("unbudgeted keys behave exactly as before", () => {
    const m = manager();
    const { view } = m.createKey({ name: "plain", maxRequests: 2 });
    const r = m.tryReserveRequest(view.id, 999);
    assert.equal(r, undefined);
    const v = m.listKeys().find((k) => k.id === view.id)!;
    assert.equal(v.maxTokenBudget, null);
    assert.equal(v.tokenBudgetUsed, 0);
    m.flushStatsToDisk();
  });
});
