import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { denyStateFileAclSync, isSecretStatePath } from "../src/core/fs-chmod.js";

describe("secret state file ACL hardening", () => {
  it("matches credential/ledger state files and their tmp/backup copies", () => {
    for (const p of [
      "C:\\repo\\.env",
      "C:\\repo\\pool-state.json",
      "C:\\repo\\gateway-keys.json",
      "C:\\repo\\account-identities.json",
      "C:\\repo\\admin-password.json",
      "C:\\repo\\admin-session.key",
      "C:\\repo\\client-keys.json",
      "C:\\repo\\model-access.json",
      "C:\\repo\\session-ledger.json",
      "C:\\repo\\usage-ledger.json",
      "C:\\repo\\memory-store.json",
      "C:\\repo\\request-traces.json",
      // tmp files written by the atomic writers
      "C:\\repo\\.env.1234.a1b2c3d4.tmp",
      "C:\\repo\\pool-state.json.1234.a1b2c3d4.tmp",
      // backup copies
      "C:\\repo\\.env.bak-20261204-010203",
    ]) {
      assert.equal(isSecretStatePath(p), true, p);
    }
  });

  it("never matches non-secret files (update staging, source, unrelated assets)", () => {
    for (const p of [
      "C:\\repo\\README.md",
      "C:\\repo\\src\\core\\config.ts",
      "C:\\repo\\.env.example",
      "C:\\repo\\app.asar",
      "C:\\repo\\patches\\manifest.json",
      "C:\\repo\\staging-v0.1.31",
    ]) {
      assert.equal(isSecretStatePath(p), false, p);
    }
  });

  it("is a no-op without the deny-group env var (never throws)", () => {
    const previous = process.env.GATEWAY_SECRET_ACL_DENY_GROUP;
    delete process.env.GATEWAY_SECRET_ACL_DENY_GROUP;
    try {
      assert.equal(denyStateFileAclSync("C:\\repo\\.env.1234.tmp"), false);
    } finally {
      if (previous === undefined) delete process.env.GATEWAY_SECRET_ACL_DENY_GROUP;
      else process.env.GATEWAY_SECRET_ACL_DENY_GROUP = previous;
    }
  });
});
