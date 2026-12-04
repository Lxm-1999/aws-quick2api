import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionLedger } from "../src/core/session-ledger.js";
import {
  planTranscriptReplay,
  resolveReplayFrameChars,
  splitTranscriptOnTurnBoundaries,
  UPSTREAM_FRAME_HARD_LIMIT_BYTES,
} from "../src/core/replay-planner.js";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-test-"));

describe("session-ledger", () => {
  it("creates a conversation and appends turns verbatim", () => {
    const ledger = new SessionLedger({ dataDir: tmpDir, flushDelayMs: 0 });
    ledger.appendTurn("conv-a", { role: "user", text: "记住暗号 ALPHA-1", threadId: "t1", slotId: "s1" });
    ledger.appendTurn("conv-a", { role: "assistant", text: "OK", threadId: "t1", slotId: "s1" });
    const turns = ledger.turns("conv-a");
    assert.equal(turns.length, 2);
    assert.equal(turns[0]!.text, "记住暗号 ALPHA-1");
    assert.equal(ledger.charCount("conv-a"), "记住暗号 ALPHA-1".length + 2);
    ledger.close();
  });

  it("stores no truncated text no matter how large the turn is", () => {
    const ledger = new SessionLedger({ dataDir: tmpDir, flushDelayMs: 0 });
    const big = "X".repeat(300_000);
    ledger.appendTurn("conv-big", { role: "user", text: big });
    assert.equal(ledger.turns("conv-big")[0]!.text.length, 300_000, "ledger must never trim stored turns");
    ledger.close();
  });

  it("survives a restart: turns and thread binding are read back from disk", () => {
    const a = new SessionLedger({ dataDir: tmpDir, flushDelayMs: 0 });
    a.appendTurn("conv-p", { role: "user", text: "事实 PERSIST-9" });
    a.bindThread("conv-p", {
      threadId: "branch-xyz", slotId: "slot-1", rootThreadId: "root-abc", lastSentMessageId: "msg-last-1",
    });
    a.close();

    const b = new SessionLedger({ dataDir: tmpDir, flushDelayMs: 0 });
    assert.equal(b.turns("conv-p")[0]!.text, "事实 PERSIST-9");
    assert.equal(b.get("conv-p")?.threadId, "branch-xyz");
    // tree_sync root survives a restart so branch→root mapping can be rebuilt without guessing.
    assert.equal(b.get("conv-p")?.rootThreadId, "root-abc");
    // Last sent message_id is the prerequisite for send_lost_reissued repair after a reconnect.
    assert.equal(b.get("conv-p")?.lastSentMessageId, "msg-last-1");
    assert.ok(b.isBoundTo("conv-p", "slot-1"));
    assert.ok(!b.isBoundTo("conv-p", "slot-2"), "a different account must not look bound");
    b.close();
  });

  it("clearBinding keeps the turns so the conversation can be replayed elsewhere", () => {
    const ledger = new SessionLedger({ dataDir: tmpDir, flushDelayMs: 0 });
    ledger.appendTurn("conv-c", { role: "user", text: "留在本地" });
    ledger.bindThread("conv-c", { threadId: "t-old", slotId: "s-old" });
    ledger.clearBinding("conv-c");
    assert.equal(ledger.get("conv-c")?.threadId, undefined);
    assert.equal(ledger.turns("conv-c").length, 1, "history must survive an account change");
    ledger.close();
  });

  it("rekeyScope moves a rotated client key's history instead of orphaning it", () => {
    // Conversation keys are `<scope>:<anchor>` and the scope is the client key id, so rotating a
    // leaked key used to make every past conversation unreachable under its new key.
    const ledger = new SessionLedger({ dataDir: tmpDir, flushDelayMs: 0 });
    ledger.appendTurn("gk_old:anc_aaa", { role: "user", text: "暗号 ALPHA-1" });
    ledger.appendTurn("gk_old:anc_aaa", { role: "assistant", text: "OK" });
    ledger.bindThread("gk_old:anc_aaa", { threadId: "t1", slotId: "s1" });
    ledger.appendTurn("gk_old:anc_bbb", { role: "user", text: "第二个会话" });
    ledger.appendTurn("gk_other:anc_ccc", { role: "user", text: "别人的会话" });

    const moved = ledger.rekeyScope("gk_old", "gk_new");
    assert.equal(moved, 2, "both conversations under the old scope move");
    assert.equal(ledger.turns("gk_old:anc_aaa").length, 0, "nothing is left under the old scope");
    assert.equal(ledger.turns("gk_new:anc_aaa").length, 2, "turns travel with the conversation");
    assert.equal(ledger.get("gk_new:anc_aaa")?.threadId, "t1", "the thread binding travels too");
    assert.equal(ledger.turns("gk_new:anc_bbb").length, 1);
    // A different client's history must not be touched.
    assert.equal(ledger.turns("gk_other:anc_ccc").length, 1);
    ledger.close();
  });

  it("rekeyScope never overwrites an existing conversation under the new scope", () => {
    const ledger = new SessionLedger({ dataDir: tmpDir, flushDelayMs: 0 });
    ledger.appendTurn("gk_a:anc_x", { role: "user", text: "旧账本内容" });
    ledger.appendTurn("gk_b:anc_x", { role: "user", text: "新账本内容" });
    ledger.appendTurn("gk_b:anc_x", { role: "assistant", text: "新账本的后续" });
    const moved = ledger.rekeyScope("gk_a", "gk_b");
    assert.equal(moved, 0, "the collision is not migrated");
    assert.equal(ledger.turns("gk_b:anc_x").length, 2, "the newer conversation is preserved intact");
    assert.equal(ledger.turns("gk_a:anc_x").length, 1, "the colliding source is left alone");
    ledger.close();
  });

  it("truncateFrom drops a retried tail", () => {
    const ledger = new SessionLedger({ dataDir: tmpDir, flushDelayMs: 0 });
    ledger.appendTurn("conv-t", { role: "user", text: "问题1" });
    ledger.appendTurn("conv-t", { role: "assistant", text: "答1" });
    ledger.appendTurn("conv-t", { role: "user", text: "问题2" });
    const removed = ledger.truncateFrom("conv-t", 2);
    assert.equal(removed, 1);
    assert.equal(ledger.turns("conv-t").length, 2);
    assert.equal(ledger.charCount("conv-t"), "问题1".length + "答1".length);
    ledger.close();
  });

  it("tolerates a corrupt ledger file instead of failing startup", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-corrupt-"));
    fs.writeFileSync(path.join(dir, "session-ledger.json"), "{not json", "utf8");
    const ledger = new SessionLedger({ dataDir: dir, flushDelayMs: 0 });
    assert.equal(ledger.stats().conversations, 0);
    ledger.appendTurn("conv-x", { role: "user", text: "still works" });
    assert.equal(ledger.turns("conv-x").length, 1);
    ledger.close();
  });
});

describe("replay-planner", () => {
  const turn = (i: number, size = 100) =>
    `[USER]:\n第 ${i} 轮\n\n[ASSISTANT]:\n${"答".repeat(size)}`;

  it("keeps a short transcript in a single frame", () => {
    const transcript = [turn(0), turn(1)].join("\n\n");
    const plan = planTranscriptReplay({ transcript, currentTurnText: "新问题" });
    assert.equal(plan.frames.length, 1);
    assert.equal(plan.singleFrame, true);
    assert.ok(plan.frames[0]!.text.includes("新问题"));
  });

  it("splits on turn boundaries, never mid-turn", () => {
    const transcript = Array.from({ length: 40 }, (_, i) => turn(i)).join("\n\n");
    const pieces = splitTranscriptOnTurnBoundaries(transcript, 1_000);
    assert.ok(pieces.length > 1);
    for (const p of pieces) {
      if (!p.trim()) continue;
      assert.match(p, /^(?:\[(?:USER|ASSISTANT)\]:)/, `piece must start on a turn marker: ${p.slice(0, 40)}`);
    }
    // Nothing is lost or duplicated.
    assert.equal(pieces.join("").replace(/\s+/g, ""), transcript.replace(/\s+/g, ""));
  });

  it("puts the live request in the final frame so the model answers it", () => {
    const transcript = Array.from({ length: 40 }, (_, i) => turn(i)).join("\n\n");
    const plan = planTranscriptReplay({ transcript, currentTurnText: "最后的真实问题", maxFrameChars: 1_000 });
    assert.ok(plan.frames.length > 1);
    const last = plan.frames[plan.frames.length - 1]!;
    assert.equal(last.isLast, true);
    assert.ok(last.text.includes("最后的真实问题"));
    assert.ok(!plan.frames.slice(0, -1).some((f) => f.isLast), "only the final frame is marked live");
  });

  it("reports tooLargeForLossless instead of silently dropping history", () => {
    const transcript = Array.from({ length: 400 }, (_, i) => turn(i, 2_000)).join("\n\n");
    const plan = planTranscriptReplay({ transcript, maxFrameChars: 1_000, maxFrames: 5 });
    assert.equal(plan.tooLargeForLossless, true, "must not pretend a truncated plan is complete");
  });

  it("keeps every character reachable across frames", () => {
    const transcript = Array.from({ length: 60 }, (_, i) => turn(i, 300)).join("\n\n");
    const plan = planTranscriptReplay({ transcript, currentTurnText: "问题", maxFrameChars: 2_000 });
    const rebuilt = plan.frames.map((f) => f.text).join("\n\n");
    for (let i = 0; i < 60; i += 1) {
      assert.ok(rebuilt.includes(`第 ${i} 轮`), `turn ${i} missing from replay plan`);
    }
  });

  it("shrinks the per-frame budget when a fat custom_prompt rides along", () => {
    const small = resolveReplayFrameChars(5_000);
    const huge = resolveReplayFrameChars(50_000);
    assert.ok(huge < small, "a large custom_prompt must reduce the text budget");
    assert.ok(huge >= 1, "budget must stay positive");
    // Text + custom_prompt must stay under the upstream hard limit for a typical CJK ratio.
    assert.ok(huge * 3 + 50_000 <= UPSTREAM_FRAME_HARD_LIMIT_BYTES + 8_000, "budget must leave room for custom_prompt");
  });
});

describe("SessionLedger.deltaFor", () => {
  it("does not anchor on a short common reply and drop the new question", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-short-anchor-"));
    try {
      const ledger = new SessionLedger({ dataDir: dir });
      ledger.appendTurn("k", { role: "user", text: "first question" });
      ledger.appendTurn("k", { role: "assistant", text: "OK" });
      const transcript = "[USER]:\nfirst question\n\n[ASSISTANT]:\nOK\n\n[USER]:\nOK，继续";
      const delta = ledger.deltaFor("k", transcript);
      assert.match(delta, /OK，继续/);
      assert.equal(ledger.mergeForReplay("k", transcript).includes("first question"), true);
      ledger.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("stores only the new tail when the client resends the whole transcript", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-delta-"));
    const l = new SessionLedger({ dataDir: dir, flushDelayMs: 0 });
    const key = "gk:anc_delta";
    // Turn 1
    l.appendTurn(key, { role: "user", text: "记住暗号 D-1" });
    l.appendTurn(key, { role: "assistant", text: "OK" });
    // Turn 2 the client resends the whole conversation plus a new line.
    const full = "[USER]:\n记住暗号 D-1\n\n[ASSISTANT]:\nOK\n\n[USER]:\n暗号是什么？";
    const delta = l.deltaFor(key, full);
    assert.ok(!delta.includes("记住暗号 D-1"), "must not re-store the earlier turn");
    assert.ok(delta.includes("暗号是什么"), "must keep the genuinely new line");
    l.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("treats an unrecognised transcript as entirely new rather than dropping it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-delta2-"));
    const l = new SessionLedger({ dataDir: dir, flushDelayMs: 0 });
    const key = "gk:anc_delta2";
    l.appendTurn(key, { role: "user", text: "first" });
    const fresh = "完全不同的新内容，没有任何重叠";
    assert.equal(l.deltaFor(key, fresh), fresh);
    l.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Regression: on a purely cold-replay conversation (what every account move and restart produces)
  // the old code anchored on the last stored *user* turn, so it re-stored the previous ASSISTANT
  // answer as if the user had said it, and kept the client's `[USER]:` marker as literal text.
  // Replays then rendered the answer twice and nested the markers; measured at 145% of the true
  // transcript, with 3 of 51 live ledger turns already polluted.
  it("round-trips a cold-replay conversation with no duplication or marker pollution", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-roundtrip-"));
    const l = new SessionLedger({ dataDir: dir, flushDelayMs: 0 });
    const key = "gk:anc_rt";

    let transcript = "[USER]:\n问题一";
    l.appendTurn(key, { role: "user", text: l.deltaFor(key, transcript) });
    l.appendTurn(key, { role: "assistant", text: "答案一" });
    transcript += "\n\n[ASSISTANT]:\n答案一\n\n[USER]:\n问题二";
    l.appendTurn(key, { role: "user", text: l.deltaFor(key, transcript) });
    l.appendTurn(key, { role: "assistant", text: "答案二" });
    transcript += "\n\n[ASSISTANT]:\n答案二\n\n[USER]:\n问题三";
    l.appendTurn(key, { role: "user", text: l.deltaFor(key, transcript) });

    // Stored payloads are bare text: no leading marker, no echoed assistant answer.
    for (const t of l.turns(key)) {
      assert.ok(!/^\[(USER|ASSISTANT)\]/.test(t.text), `stored turn kept a block marker: ${t.text}`);
    }
    assert.deepEqual(l.turns(key).map((t) => t.text), ["问题一", "答案一", "问题二", "答案二", "问题三"]);
    assert.equal(l.transcript(key), transcript, "replay must reproduce the conversation exactly");

    l.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Regression: the old code prefixed the ledger onto the client transcript. A client that had
  // trimmed only its first turns got `Q2` delivered twice in a row.
  it("mergeForReplay restores a trimmed prefix without repeating what the client already sent", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-merge-"));
    const l = new SessionLedger({ dataDir: dir, flushDelayMs: 0 });
    const key = "gk:anc_merge";
    for (const [role, text] of [
      ["user", "Q0"], ["assistant", "A0"],
      ["user", "Q1"], ["assistant", "A1"],
      ["user", "Q2"], ["assistant", "A2"],
    ] as const) {
      l.appendTurn(key, { role, text });
    }

    // Client kept only the last exchange and asks a new question.
    const client = "[USER]:\nQ2\n\n[ASSISTANT]:\nA2\n\n[USER]:\nQ3";
    const merged = l.mergeForReplay(key, client);

    assert.ok(merged.startsWith("[USER]:\nQ0"), "must restore the dropped prefix");
    assert.ok(merged.includes("A1"), "must restore the dropped middle");
    assert.equal(merged.split("Q2").length - 1, 1, "Q2 must appear exactly once");
    assert.equal(merged.split("A2").length - 1, 1, "A2 must appear exactly once");
    assert.ok(merged.endsWith("[USER]:\nQ3"), "must keep the client's live turn");

    l.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("mergeForReplay returns the client transcript untouched when there is nothing older to add", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-merge2-"));
    const l = new SessionLedger({ dataDir: dir, flushDelayMs: 0 });
    const key = "gk:anc_merge2";
    l.appendTurn(key, { role: "user", text: "only question" });
    const client = "[USER]:\nonly question\n\n[ASSISTANT]:\nan answer";
    assert.equal(l.mergeForReplay(key, client), client);
    l.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("SessionLedger.findKeyByContent", () => {
  // Regression, and the highest-impact one found in review: `conversationKey` is anchored on the
  // client's FIRST user message, so a client that trims its own history derives a different key and
  // never reaches the stored conversation — exactly when the ledger is supposed to save it.
  // Verified live before the fix: all four turns were on disk and the model still answered
  // "I can't see that".
  it("finds the stored conversation when the client trimmed the first turn", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-content-"));
    const l = new SessionLedger({ dataDir: dir, flushDelayMs: 0 });
    const key = "gk:anc_full";
    l.appendTurn(key, { role: "user", text: "记住三个事实：代号 XRAY-42、项目 loong、数据库 Postgres 16。" });
    l.appendTurn(key, { role: "assistant", text: "OK" });
    l.appendTurn(key, { role: "user", text: "一句话说清 HTTP/2 和 HTTP/3 的区别。" });
    l.appendTurn(key, { role: "assistant", text: "HTTP/2 基于 TCP，HTTP/3 基于 QUIC。" });

    // Same conversation, but the client only kept the last exchange.
    const trimmed = "[USER]:\n一句话说清 HTTP/2 和 HTTP/3 的区别。\n\n"
      + "[ASSISTANT]:\nHTTP/2 基于 TCP，HTTP/3 基于 QUIC。\n\n"
      + "[USER]:\n最初让你记住的三个事实是什么？";
    assert.equal(l.findKeyByContent(trimmed), key);

    l.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("refuses to pick a winner when two conversations overlap equally", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-content2-"));
    const l = new SessionLedger({ dataDir: dir, flushDelayMs: 0 });
    // Two conversations that share an identical boilerplate opening must not be merged.
    const shared = "你是一个很有帮助的助理，请始终用简体中文回答我的问题。";
    l.appendTurn("gk:a", { role: "user", text: shared });
    l.appendTurn("gk:b", { role: "user", text: shared });
    const transcript = `[USER]:\n${shared}`;
    assert.equal(l.findKeyByContent(transcript), undefined, "ambiguous match must be rejected");
    l.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("returns undefined when nothing overlaps", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-content3-"));
    const l = new SessionLedger({ dataDir: dir, flushDelayMs: 0 });
    l.appendTurn("gk:x", { role: "user", text: "一段完全无关的历史内容，长度足够参与匹配。" });
    assert.equal(l.findKeyByContent("[USER]:\n今天天气怎么样"), undefined);
    l.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("does NOT match a quoted assistant answer (P0: cross-topic conversation hijack)", () => {
    // Review repro: a new conversation quoted an old assistant answer ("Saved. The answer is ...")
    // to translate it. Content matching picked the old session and mergeForReplay swallowed the
    // real instruction, leaving only the quoted line. Only USER turns are valid replay anchors.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-content4-"));
    const l = new SessionLedger({ dataDir: dir, flushDelayMs: 0 });
    l.appendTurn("gk:old", { role: "user", text: "记住暗号 SWP-YCN0B。" });
    l.appendTurn("gk:old", { role: "assistant", text: "Saved. The answer is SWP-YCN0B." });

    const quoting = "[USER]:\nPlease translate this to French: Saved. The answer is SWP-YCN0B.";
    assert.equal(
      l.findKeyByContent(quoting),
      undefined,
      "quoting an old assistant answer must not hijack that conversation",
    );
    l.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("SessionLedger.rekeySlot", () => {
  // Regression: an OAuth refresh rotates the slot id for the SAME AWS account. `WarmSessionPool`
  // survives that, but the ledger did not, so it saw a binding on the old id, compared it against
  // the new lease, and forced a pointless cold replay.
  it("follows a slot id rotation so the same account is not mistaken for a new one", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-rekey-"));
    const l = new SessionLedger({ dataDir: dir, flushDelayMs: 0 });
    const key = "gk:anc_rekey";
    l.appendTurn(key, { role: "user", text: "hi" });
    l.bindThread(key, { threadId: "t-1", slotId: "old-slot" });

    assert.ok(l.isBoundTo(key, "old-slot"));
    l.rekeySlot("old-slot", "new-slot");
    assert.equal(l.get(key)?.slotId, "new-slot");
    assert.ok(l.isBoundTo(key, "new-slot"), "the rotated id must still count as the same binding");
    assert.ok(!l.isBoundTo(key, "unrelated-slot"));

    l.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("persists aliases across a reload", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-rekey2-"));
    const a = new SessionLedger({ dataDir: dir, flushDelayMs: 0 });
    a.appendTurn("k", { role: "user", text: "hi" });
    a.bindThread("k", { threadId: "t", slotId: "s1" });
    a.rekeySlot("s1", "s2");
    a.close();

    const b = new SessionLedger({ dataDir: dir, flushDelayMs: 0 });
    assert.ok(b.isBoundTo("k", "s2"));
    b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("SessionLedger durability", () => {
  it("closeAsync waits for an in-flight async write and refuses a conflicting sync flush", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-flush-race-"));
    try {
      const ledger = new SessionLedger({ dataDir: dir, flushDelayMs: 0 });
      ledger.appendTurn("k", { role: "user", text: "first-turn" });
      const internal = ledger as unknown as { flushAsync(): Promise<void> };
      const pending = internal.flushAsync();
      assert.throws(() => ledger.flush(), /async flush is in flight/);
      await ledger.closeAsync();
      await pending;
      const reloaded = new SessionLedger({ dataDir: dir });
      assert.equal(reloaded.turns("k")[0]?.text, "first-turn");
      reloaded.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Regression: writes are debounced (750ms) and go through `flushAsync`, so a process that exits
  // without calling `close()` loses the turns still sitting in the timer. Verified against the real
  // class: appending and exiting immediately left no file at all.
  it("does not lose a turn that was appended within the debounce window when closed", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-durable-"));
    const l = new SessionLedger({ dataDir: dir }); // default debounce
    l.appendTurn("k", { role: "user", text: "LAST-TURN" });
    const file = path.join(dir, "session-ledger.json");
    assert.equal(fs.existsSync(file), false, "debounced write must not have landed yet");
    l.close(); // what `disposeAll()` now does on shutdown
    assert.equal(fs.existsSync(file), true, "close() must flush synchronously");
    assert.ok(fs.readFileSync(file, "utf8").includes("LAST-TURN"));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Regression: `chars` is a cached sum used for eviction. Marker-polluted turns left it smaller
  // than the real content, so an oversized conversation could survive the size cap indefinitely.
  it("recomputes the cached char count on load", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-chars-"));
    fs.writeFileSync(
      path.join(dir, "session-ledger.json"),
      JSON.stringify({
        version: 1,
        conversations: [{
          key: "k", createdAt: 1, updatedAt: 1,
          chars: 1, // deliberately wrong
          turns: [
            { index: 0, role: "user", text: "abc", at: 1 },
            { index: 1, role: "assistant", text: "defgh", at: 1 },
          ],
        }],
      }),
      "utf8",
    );
    const l = new SessionLedger({ dataDir: dir, flushDelayMs: 0 });
    assert.equal(l.charCount("k"), 8);
    l.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("engine wiring", () => {
  // Regression, found only by end-to-end run on v0.1.30: the ledger was constructed and every
  // conversation key resolved correctly, but runTurnStream was invoked WITHOUT the ledger, so
  // nothing was ever recorded (turns stayed 0 for every conversation) and a trimmed client lost
  // everything. It failed silently - no error, no warning. This guard is static on purpose: the
  // wiring is a single call site, and a behavioural test would need the real desktop agent binary.
  it("passes the ledger into runTurnStream", () => {
    const engineSrc = fs.readFileSync(path.join(process.cwd(), "src/core/engine.ts"), "utf8");
    const calls = engineSrc.split("runTurnStream({").length - 1;
    assert.ok(calls >= 1, "expected at least one runTurnStream call site");
    assert.ok(
      engineSrc.includes("ledger: this.ledger"),
      "runTurnStream must receive the ledger or every turn is silently left unrecorded",
    );
  });
});
