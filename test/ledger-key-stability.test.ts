import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ledgerKeyFor } from "../src/core/engine/ledger-replay.js";

/**
 * `turn.conversationKey` carries an `ip_<hmac>` segment whose HMAC secret is regenerated on every
 * process start (`server.ts`). A ledger keyed on it is unreachable after a restart even though the
 * data is still on disk — measured live: plant a fact, restart, ask again, the model has no memory
 * of it. `ledgerKeyFor` strips only that segment so the key survives a restart.
 */
describe("session ledger: key survives a gateway restart", () => {
  it("drops the per-process ip_ segment", () => {
    assert.equal(
      ledgerKeyFor({ conversationKey: "gk_867a71ed6b0fa44e:ip_01e5e0814e68:hdr_298fd9ac67def03c" }),
      "gk_867a71ed6b0fa44e:hdr_298fd9ac67def03c",
    );
  });

  it("gives the same key for two different ip_ tags, so a restart cannot orphan the conversation", () => {
    const before = ledgerKeyFor({ conversationKey: "gk_abc:ip_aaaaaaaaaaaa:hdr_1111" });
    const after = ledgerKeyFor({ conversationKey: "gk_abc:ip_bbbbbbbbbbbb:hdr_1111" });
    assert.equal(before, after);
    assert.equal(before, "gk_abc:hdr_1111");
  });

  it("keeps the client-key segment so tenants stay isolated", () => {
    const a = ledgerKeyFor({ conversationKey: "gk_aaa:ip_111111111111:hdr_9999" });
    const b = ledgerKeyFor({ conversationKey: "gk_bbb:ip_111111111111:hdr_9999" });
    assert.notEqual(a, b, "two gateway keys must never share a ledger entry");
  });

  it("leaves a key without ip_ untouched", () => {
    assert.equal(ledgerKeyFor({ conversationKey: "gk_abc:hdr_1111" }), "gk_abc:hdr_1111");
  });

  it("returns undefined when the turn has no conversation key", () => {
    assert.equal(ledgerKeyFor({ conversationKey: undefined }), undefined);
    assert.equal(ledgerKeyFor({ conversationKey: "" }), undefined);
  });

  it("does not mangle a segment that merely starts with 'ip' but is not the ip_ tag", () => {
    assert.equal(ledgerKeyFor({ conversationKey: "gk_abc:ipfix_1:hdr_2" }), "gk_abc:ipfix_1:hdr_2");
  });
});
