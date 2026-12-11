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

/**
 * The gateway tool loop re-enters the engine once per round and rebuilds `fullTranscriptText` with that
 * round's tool feedback, while `originalTranscriptText` stays frozen at round 0. Recording from the
 * frozen copy made every round append the same delta — measured live: 277 back-to-back `assistant`
 * turns and 22 back-to-back `user` turns in one conversation.
 */
describe("session ledger: records each tool-loop round once", () => {
  const mkLedger = async () => {
    const { SessionLedger } = await import("../src/core/session-ledger.js");
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "aq-ledger-loop-"));
    return { ledger: new SessionLedger({ dataDir: dir, flushDelayMs: 0 }), dir };
  };

  it("appends only the new round's text when the transcript grows per round", async () => {
    const { recordLedgerTurn } = await import("../src/core/engine/ledger-replay.js");
    const { ledger } = await mkLedger();
    const key = "gk_x:hdr_loop";

    // Round 0: the client's question.
    const turn0 = {
      conversationKey: key,
      fullTranscriptText: "[USER]:\nrun echo one",
      originalTranscriptText: "[USER]:\nrun echo one",
    } as never;
    recordLedgerTurn(ledger, key, turn0, "calling Bash");

    // Round 1: same turn object family, transcript now carries round 0's feedback.
    const turn1 = {
      conversationKey: key,
      fullTranscriptText: "[USER]:\nrun echo one\n\n[ASSISTANT]:\ncalling Bash\n\n[USER]:\noutput-1",
      originalTranscriptText: "[USER]:\nrun echo one",
    } as never;
    recordLedgerTurn(ledger, key, turn1, "both commands ran");

    const stored = ledger.turns(key).map((t) => `${t.role}:${t.text}`);
    assert.deepEqual(stored, [
      "user:run echo one",
      "assistant:calling Bash",
      "user:output-1",
      "assistant:both commands ran",
    ]);
    // A round that adds no user text must not append its reply again.
    const turn2 = {
      conversationKey: key,
      fullTranscriptText:
        "[USER]:\nrun echo one\n\n[ASSISTANT]:\ncalling Bash\n\n[USER]:\noutput-1\n\n[ASSISTANT]:\nboth commands ran",
      originalTranscriptText: "[USER]:\nrun echo one",
    } as never;
    recordLedgerTurn(ledger, key, turn2, "both commands ran");
    const afterTail = ledger.turns(key).map((t) => `${t.role}:${t.text}`);
    assert.deepEqual(afterTail, stored, "a tail round must not duplicate the reply");
  });

  it("never re-stores the history the replay injected", async () => {
    const { recordLedgerTurn } = await import("../src/core/engine/ledger-replay.js");
    const { ledger } = await mkLedger();
    const key = "gk_x:hdr_inject";
    ledger.appendTurn(key, { role: "user", text: "planted fact MANGO" });
    ledger.appendTurn(key, { role: "assistant", text: "noted" });

    const injected = "[USER]:\nplanted fact MANGO\n\n[ASSISTANT]:\nnoted\n\n";
    const turn = {
      conversationKey: key,
      fullTranscriptText: `${injected}[USER]:\nwhat was the fact?`,
      originalTranscriptText: "[USER]:\nwhat was the fact?",
      ledgerReplayInjected: injected,
    } as never;
    recordLedgerTurn(ledger, key, turn, "MANGO");

    const stored = ledger.turns(key).map((t) => `${t.role}:${t.text}`);
    assert.deepEqual(stored, [
      "user:planted fact MANGO",
      "assistant:noted",
      "user:what was the fact?",
      "assistant:MANGO",
    ]);
  });
});

/**
 * A client can have several requests in flight on one session (fan-out helper calls, two tabs). Each
 * computes its delta from the same stored state, so without a guard they all append it — measured live:
 * byte-identical back-to-back `user` turns carrying the same `[call_id=...]`.
 */
describe("session ledger: concurrent writes on one session", () => {
  it("does not append the same delta twice", async () => {
    const { SessionLedger } = await import("../src/core/session-ledger.js");
    const { recordLedgerTurn } = await import("../src/core/engine/ledger-replay.js");
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const ledger = new SessionLedger({ dataDir: mkdtempSync(join(tmpdir(), "aq-ledger-cc-")), flushDelayMs: 0 });
    const key = "gk_x:hdr_concurrent";
    const turn = {
      conversationKey: key,
      fullTranscriptText: "[USER]:\n[call_id=abc] <tool_call>",
      originalTranscriptText: "[USER]:\n[call_id=abc] <tool_call>",
    } as never;

    recordLedgerTurn(ledger, key, turn, "first");
    // The second in-flight request sees the same transcript and computes the same delta.
    recordLedgerTurn(ledger, key, turn, "first");

    const stored = ledger.turns(key).map((t) => `${t.role}:${t.text}`);
    assert.deepEqual(stored, ["user:[call_id=abc] <tool_call>", "assistant:first"]);

    // A genuine re-ask of the same user text supersedes the answer instead of stacking another turn.
    recordLedgerTurn(ledger, key, turn, "second");
    assert.deepEqual(
      ledger.turns(key).map((t) => `${t.role}:${t.text}`),
      ["user:[call_id=abc] <tool_call>", "assistant:second"],
    );

    // A tail round repeating the stored answer changes nothing.
    recordLedgerTurn(ledger, key, turn, "second");
    assert.deepEqual(
      ledger.turns(key).map((t) => `${t.role}:${t.text}`),
      ["user:[call_id=abc] <tool_call>", "assistant:second"],
    );
  });
});
