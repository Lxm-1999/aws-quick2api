import assert from "node:assert/strict";
import fs from "node:fs";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadConfigFromEnv } from "../src/core/config.js";
import { ExecutionLaneRegistry } from "../src/core/execution-lanes.js";
import { createGatewayServer } from "../src/server.js";
import {
  TaskLaneRegistry,
  TaskLaneStrategy,
  _taskLaneThreadIdForTest,
  hashSystemPromptForTaskLane,
  normalizeSystemPromptForHash,
  resolveTaskLanePrompt,
  type RetiredTaskThread,
} from "../src/core/task-lane.js";
import {
  AWS_QUICK_MODELS,
  filterTaskLaneModels,
  resolveEffectiveCapabilityModelId,
  resolveKnownModelId,
  resolveModelSelection,
} from "../src/services/model-catalog.js";
import { StreamingToolCallFilter, formatHistoryToolCall } from "../src/core/tool-bridge.js";
import { TASK_LANE_ANCHOR_PROMPT } from "../src/aws-quick/scheduled-anchor.js";
import { finalizePromptChunksAndOutOfBandText } from "../src/core/turn-attachment-builder.js";
import { jsonStringUtf8Bytes, MAX_WS_PAYLOAD_UTF8_BYTES } from "../src/core/media-utils.js";

const ANCHOR = "task-0a1b2c3d"; // synthetic id — never a real account agent

describe("task lane thread derivation", () => {
  it("builds a scheduled thread id from the anchor agent id", () => {
    const tid = _taskLaneThreadIdForTest(ANCHOR, "deadbeefdeadbeef");
    assert.equal(tid, `scheduled-${ANCHOR}--deadbeefdeadbeef`);
    assert.ok(tid.startsWith(`scheduled-${ANCHOR}--`));
  });

  it("first request of a conversation is always a cold replay on a fresh thread", () => {
    const reg = new TaskLaneRegistry();
    const plan = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "anc_1",
      scope: "master",
      priorAssistantTurns: 0,
      incognito: false,
    });
    assert.equal(plan.incremental, false);
    assert.equal(plan.ephemeral, false);
    assert.ok(plan.threadId.startsWith(`scheduled-${ANCHOR}--`));
    assert.equal(plan.expectedNextPriorTurns, 1);
    reg.releaseInflight(plan.key, plan.threadId);
  });

  it("reuses the same thread and switches to incremental only when BOTH turn count and prefixHash match", () => {
    const reg = new TaskLaneRegistry();
    const first = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "anc_1",
      scope: "master",
      priorAssistantTurns: 0,
      toolSignature: "Bash,Read",
      incognito: false,
    });
    assert.equal(
      reg.markCompleted(first.key, first.threadId, 0, ["hash_turn1_ok"], first.generation, "Bash,Read"),
      true,
    );
    reg.releaseInflight(first.key, first.threadId);

    // Matching turn count + matching prefixHash + matching toolSignature -> incremental reuse
    const second = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "anc_1",
      scope: "master",
      priorAssistantTurns: 1,
      priorPrefixHash: "hash_turn1_ok",
      toolSignature: "Bash,Read",
      incognito: false,
    });
    assert.equal(second.incremental, true);
    assert.equal(second.threadId, first.threadId);
    assert.equal(second.toolSignatureUnchanged, true);
    assert.equal(second.expectedNextPriorTurns, 2);
    reg.releaseInflight(second.key, second.threadId);
  });

  it("P0-1: blocks cross-session / cross-user memory leakage when two conversations share conversationKey & turn count", () => {
    const reg = new TaskLaneRegistry();
    // Session A Turn 0
    const a0 = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "anc_same_first_msg",
      scope: "master",
      priorAssistantTurns: 0,
      incognito: false,
    });
    reg.markCompleted(a0.key, a0.threadId, 0, ["hash_session_A_turn1"], a0.generation);
    reg.releaseInflight(a0.key, a0.threadId);

    // Session B Turn 0 (same first message -> same key!) rotates T_A out and establishes T_B
    const b0 = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "anc_same_first_msg",
      scope: "master",
      priorAssistantTurns: 0,
      incognito: false,
    });
    reg.markCompleted(b0.key, b0.threadId, 0, ["hash_session_B_turn1"], b0.generation);
    reg.releaseInflight(b0.key, b0.threadId);

    // Session A Turn 1 arrives with priorAssistantTurns=1 (matches expectedNextPriorTurns=1)
    // but its priorPrefixHash is hash_session_A_turn1 != hash_session_B_turn1 -> MUST cold-replay on fresh thread!
    const a1 = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "anc_same_first_msg",
      scope: "master",
      priorAssistantTurns: 1,
      priorPrefixHash: "hash_session_A_turn1",
      incognito: false,
    });
    assert.equal(a1.incremental, false);
    assert.notEqual(a1.threadId, b0.threadId);
    assert.notEqual(a1.threadId, a0.threadId);
    reg.releaseInflight(a1.key, a1.threadId);

    // Same first message AND same priorPrefixHash, but DIFFERENT systemPromptHash (inlined into Turn 1) ->
    // MUST stay completely isolated on separate threads so Session A never reads Session B's system prompt!
    const sA0 = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "anc_same_msg_diff_sys",
      scope: "master",
      priorAssistantTurns: 0,
      systemPromptHash: "sys_falcon99",
      incognito: false,
    });
    reg.markCompleted(sA0.key, sA0.threadId, 0, ["same_user_ok_hash"], sA0.generation);
    reg.releaseInflight(sA0.key, sA0.threadId);

    const sB0 = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "anc_same_msg_diff_sys",
      scope: "master",
      priorAssistantTurns: 0,
      systemPromptHash: "sys_wolf11",
      incognito: false,
    });
    reg.markCompleted(sB0.key, sB0.threadId, 0, ["same_user_ok_hash"], sB0.generation);
    reg.releaseInflight(sB0.key, sB0.threadId);

    const sA1 = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "anc_same_msg_diff_sys",
      scope: "master",
      priorAssistantTurns: 1,
      priorPrefixHash: "same_user_ok_hash",
      systemPromptHash: "sys_falcon99",
      incognito: false,
    });
    assert.equal(sA1.incremental, true);
    assert.equal(sA1.threadId, sA0.threadId);
    assert.notEqual(sA1.threadId, sB0.threadId);
    reg.releaseInflight(sA1.key, sA1.threadId);
  });

  it("P1-2: concurrent request on same key gets ephemeral thread and never retires in-flight streaming thread", () => {
    const retired: RetiredTaskThread[] = [];
    const reg = new TaskLaneRegistry(undefined, (item) => retired.push(item));

    // Request A starts streaming (in-flight)
    const a = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "anc_race",
      scope: "master",
      priorAssistantTurns: 0,
      incognito: false,
    });
    assert.equal(a.ephemeral, false);

    // Request B arrives concurrently on the same key while A is still streaming
    const b = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "anc_race",
      scope: "master",
      priorAssistantTurns: 0,
      incognito: false,
    });
    assert.equal(b.ephemeral, true);
    assert.equal(b.incremental, false);
    assert.notEqual(b.threadId, a.threadId);
    assert.equal(retired.length, 0);

    // Even if invalidate() is called while A is still in-flight, retirement is deferred until releaseInflight()
    reg.invalidate(a.key, { emitRetire: true, expectedThreadId: a.threadId });
    assert.equal(retired.length, 0);
    reg.releaseInflight(a.key, a.threadId);
    assert.equal(retired.length, 1);
    assert.equal(retired[0]!.threadId, a.threadId);
  });

  it("cold-replays on a new thread when the client history does not match the thread", () => {
    const reg = new TaskLaneRegistry();
    const first = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "anc_2",
      scope: "master",
      priorAssistantTurns: 0,
      incognito: false,
    });
    reg.markCompleted(first.key, first.threadId, 0, ["h1"], first.generation);
    reg.releaseInflight(first.key, first.threadId);

    const mismatched = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "anc_2",
      scope: "master",
      priorAssistantTurns: 4,
      priorPrefixHash: "h4",
      incognito: false,
    });
    assert.equal(mismatched.incremental, false);
    assert.notEqual(mismatched.threadId, first.threadId);
    reg.releaseInflight(mismatched.key, mismatched.threadId);
  });

  it("keeps conversations isolated from each other and from other clients", () => {
    const reg = new TaskLaneRegistry();
    const a = reg.plan({ anchorAgentId: ANCHOR, conversationKey: "anc_a", scope: "master", priorAssistantTurns: 0, incognito: false });
    const b = reg.plan({ anchorAgentId: ANCHOR, conversationKey: "anc_b", scope: "master", priorAssistantTurns: 0, incognito: false });
    const c = reg.plan({ anchorAgentId: ANCHOR, conversationKey: "anc_a", scope: "key-2", priorAssistantTurns: 0, incognito: false });
    assert.notEqual(a.threadId, b.threadId);
    assert.notEqual(a.threadId, c.threadId);
    assert.notEqual(a.key, c.key);
  });

  it("incognito never reuses a thread, never goes incremental, and never pollutes registry state", () => {
    const reg = new TaskLaneRegistry();
    const p1 = reg.plan({ anchorAgentId: ANCHOR, conversationKey: "anc_i", scope: "master", priorAssistantTurns: 0, incognito: true });
    assert.equal(p1.ephemeral, true);
    assert.equal(reg.size, 0);
    // Even if markCompleted were called, it cannot insert ephemeral turns into state
    assert.equal(reg.markCompleted(p1.key, p1.threadId, 0, ["hi1"], p1.generation), false);
    assert.equal(reg.size, 0);

    const p2 = reg.plan({ anchorAgentId: ANCHOR, conversationKey: "anc_i", scope: "master", priorAssistantTurns: 1, priorPrefixHash: "hi1", incognito: true });
    assert.equal(p1.incremental, false);
    assert.equal(p2.incremental, false);
    assert.notEqual(p1.threadId, p2.threadId);
  });

  it("forceColdReplay rotates to a fresh thread even when history and prefixHash match", () => {
    const retired: RetiredTaskThread[] = [];
    const reg = new TaskLaneRegistry(undefined, (item) => retired.push(item));
    const first = reg.plan({ anchorAgentId: ANCHOR, conversationKey: "anc_r", scope: "master", priorAssistantTurns: 0, incognito: false });
    reg.markCompleted(first.key, first.threadId, 0, ["hr1"], first.generation);
    reg.releaseInflight(first.key, first.threadId);

    const retry = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "anc_r",
      scope: "master",
      priorAssistantTurns: 1,
      priorPrefixHash: "hr1",
      incognito: false,
      forceColdReplay: true,
    });
    assert.equal(retry.incremental, false);
    assert.notEqual(retry.threadId, first.threadId);
    assert.equal(retry.retiredThreadId, first.threadId);
    assert.equal(retired.length, 1);
    assert.equal(retired[0]!.reason, "rotated");
    assert.equal(retired[0]!.threadId, first.threadId);
    reg.releaseInflight(retry.key, retry.threadId);
  });

  it("retires idle threads after TTL via sweepExpired() and fences stale markCompleted after invalidateByAccountKey()", () => {
    const retired: RetiredTaskThread[] = [];
    const reg = new TaskLaneRegistry(undefined, (item) => retired.push(item));
    const t0 = 1_000_000;
    const p1 = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "anc_ttl_1",
      scope: "master",
      priorAssistantTurns: 0,
      incognito: false,
      accountKey: "acct-1",
      now: t0,
      idleTtlMs: 60_000,
    });
    reg.markCompleted(p1.key, p1.threadId, 0, ["ht1"], p1.generation, undefined, t0);
    reg.releaseInflight(p1.key, p1.threadId);

    assert.equal(reg.sweepExpired(t0 + 30_000, 60_000).length, 0);
    assert.equal(reg.size, 1);

    const swept = reg.sweepExpired(t0 + 61_000, 60_000);
    assert.equal(swept.length, 1);
    assert.equal(swept[0]!.threadId, p1.threadId);
    assert.equal(swept[0]!.reason, "expired");
    assert.equal(reg.size, 0);

    // Generation fencing after clear-cloud-sessions (P2-3)
    const p2 = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "anc_gen",
      scope: "master",
      priorAssistantTurns: 0,
      incognito: false,
      accountKey: "acct-1",
    });
    assert.equal(reg.invalidateByAccountKey("acct-1"), 1);
    assert.equal(reg.markCompleted(p2.key, p2.threadId, 0, ["hgen"], p2.generation), false);
    assert.equal(reg.size, 0);
    reg.releaseInflight(p2.key, p2.threadId);
  });

  it("evicts oldest non-inflight threads in O(1) Map order on LRU overflow", () => {
    const retired: RetiredTaskThread[] = [];
    const reg = new TaskLaneRegistry(2, (item) => retired.push(item));
    const a = reg.plan({ anchorAgentId: ANCHOR, conversationKey: "c1", scope: "master", priorAssistantTurns: 0, incognito: false, accountKey: "acct-A", now: 100 });
    reg.releaseInflight(a.key, a.threadId);
    const b = reg.plan({ anchorAgentId: ANCHOR, conversationKey: "c2", scope: "master", priorAssistantTurns: 0, incognito: false, accountKey: "acct-A", now: 200 });
    reg.releaseInflight(b.key, b.threadId);
    const c = reg.plan({ anchorAgentId: ANCHOR, conversationKey: "c3", scope: "master", priorAssistantTurns: 0, incognito: false, accountKey: "acct-B", now: 300 });
    reg.releaseInflight(c.key, c.threadId);

    assert.equal(reg.size, 2);
    assert.equal(retired.length, 1);
    assert.equal(retired[0]!.threadId, a.threadId);
    assert.equal(retired[0]!.reason, "evicted");
  });

  it("supports pluggable ExecutionLaneStrategy mount/unmount, hot runtime toggle, and web_search collision guard", () => {
    const lanes = new ExecutionLaneRegistry().register(new TaskLaneStrategy());
    const prevEnv = process.env.TASK_LANE_ENABLED;
    delete process.env.TASK_LANE_ENABLED;
    try {
      assert.equal(lanes.isLaneEnabled("task"), false, "task lane must default OFF (opt-in) when env is unset");
    } finally {
      if (prevEnv !== undefined) process.env.TASK_LANE_ENABLED = prevEnv;
    }
    assert.equal(lanes.isLaneEnabled("task", { taskLaneEnabled: true }), true);
    assert.equal(lanes.isLaneEnabled("task", { taskLaneEnabled: false }), false);

    const visibleWhenOn = filterTaskLaneModels(AWS_QUICK_MODELS, true).map((m) => m.id);
    const visibleWhenOff = filterTaskLaneModels(AWS_QUICK_MODELS, false).map((m) => m.id);
    assert.ok(visibleWhenOn.includes("quick-opus55"));
    assert.ok(!visibleWhenOn.includes("quick-opus55-think"));
    assert.ok(!visibleWhenOff.includes("quick-opus55"));

    assert.equal(resolveModelSelection("quick-opus55", {}, undefined, { taskLaneEnabled: true }).selection.lane, "task");
    assert.equal(resolveModelSelection("quick-opus55", {}, undefined, { taskLaneEnabled: false }).selection.lane, undefined);
    const thinkAlias = resolveModelSelection("quick-opus55-think", {}, undefined, { taskLaneEnabled: true });
    assert.equal(thinkAlias.canonicalId, "quick-opus55");
    assert.equal(thinkAlias.selection.lane, "task");
    assert.equal(thinkAlias.selection.thinkingEffort, "high");

    assert.equal(lanes.unregister("task"), true);
    assert.equal(lanes.isLaneEnabled("task", { taskLaneEnabled: true }), false);

    // P2-6 / P2-7: When client declares BOTH `web_search` and `client_web_search`, history preserves
    // `web_search` without colliding, and forced tool_choice on `web_search` does NOT mis-unalias `client_web_search`.
    const taken = new Set(["web_search", "client_web_search"]);
    const histLine = formatHistoryToolCall("web_search", { q: "test" }, "id1", taken);
    assert.ok(histLine.includes('"name":"web_search"'));

    const filter = new StreamingToolCallFilter(new Set(["web_search"]), undefined, {
      allDeclaredToolNames: new Set(["web_search", "client_web_search"]),
      suppressDisallowedTools: true,
    });
    const streamed = filter.feedIncremental('<tool_call>{"name":"client_web_search","arguments":{"q":"x"}}</tool_call>');
    const flushed = filter.flushIncremental();
    assert.equal(streamed.events.filter((e) => e.kind === "tool_call_start").length, 0);
    assert.equal(flushed.events.filter((e) => e.kind === "tool_call_end").length, 0);
  });

  it("hard-blocks quick-opus55 & aliases with 404 across all POST/GET endpoints when TASK_LANE_ENABLED=false", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "q2a-tasklane-404-"));
    const cfg = loadConfigFromEnv({
      HOST: "127.0.0.1",
      PORT: "0",
      DATA_DIR: tmpDir,
      GATEWAY_TOKEN: "sk-tasklane-test-key-0001",
      QUICK_TOKENS: "cell.example.com|aoa-test-token-1",
      TASK_LANE_ENABLED: "false",
      AUTO_ENSURE_CODING_AGENT: "false",
      ENABLE_STANDBY_WS_POOL: "false",
    });
    const gw = createGatewayServer({ config: cfg });
    await new Promise<void>((resolve) => gw.server.listen(0, "127.0.0.1", resolve));
    const port = (gw.server.address() as net.AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const authHdr = { Authorization: "Bearer sk-tasklane-test-key-0001", "Content-Type": "application/json" };
    const anthHdr = { "x-api-key": "sk-tasklane-test-key-0001", "anthropic-version": "2023-06-01", "Content-Type": "application/json" };

    try {
      // 1. Catalog hides quick-opus55 when disabled
      const mRes = await fetch(`${base}/v1/models`, { headers: authHdr });
      assert.equal(mRes.status, 200);
      const mJson = (await mRes.json()) as { data: Array<{ id: string }> };
      assert.ok(!mJson.data.some((m) => m.id === "quick-opus55"));

      // 2. All POST protocol routes & aliases hard-reject with 404 (no silent fallback to cloud/sonnet-5)
      for (const [route, hdr, body] of [
        ["/v1/chat/completions", authHdr, { model: "quick-opus55", messages: [{ role: "user", content: "hi" }] }],
        ["/v1/chat/completions", authHdr, { model: "quick-opus55-think", messages: [{ role: "user", content: "hi" }] }],
        ["/v1/chat/completions", authHdr, { model: "quick/quick-opus55[effort=high]", messages: [{ role: "user", content: "hi" }] }],
        ["/v1/responses", authHdr, { model: "quick-opus55", input: "hi" }],
        ["/v1/messages", anthHdr, { model: "quick-opus55", max_tokens: 64, messages: [{ role: "user", content: "hi" }] }],
        ["/v1/messages/count_tokens", anthHdr, { model: "quick-opus55", messages: [{ role: "user", content: "hi" }] }],
      ] as const) {
        const res = await fetch(`${base}${route}`, { method: "POST", headers: hdr, body: JSON.stringify(body) });
        assert.equal(res.status, 404, `expected 404 on ${route} for ${body.model}, got ${res.status}`);
        const txt = await res.text();
        assert.ok(txt.includes("not enabled") || txt.includes("not found"), `unexpected 404 body: ${txt}`);
      }

      // 3. Hot-enabling taskLaneEnabled immediately unlocks catalog + detail + count_tokens
      gw.keyPool.updateSettings({ taskLaneEnabled: true });
      const mResOn = await fetch(`${base}/v1/models`, { headers: authHdr });
      const mJsonOn = (await mResOn.json()) as { data: Array<{ id: string }> };
      assert.ok(mJsonOn.data.some((m) => m.id === "quick-opus55"));
      const dResOn = await fetch(`${base}/v1/models/quick-opus55`, { headers: authHdr });
      assert.equal(dResOn.status, 200);
      const cntOn = await fetch(`${base}/v1/messages/count_tokens`, {
        method: "POST",
        headers: anthHdr,
        body: JSON.stringify({ model: "quick-opus55", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(cntOn.status, 200);

      // 4. Hot-disabling immediately restores 404 hard-block
      gw.keyPool.updateSettings({ taskLaneEnabled: false });
      const reBlocked = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: authHdr,
        body: JSON.stringify({ model: "quick-opus55", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(reBlocked.status, 404);
    } finally {
      await gw.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("orphan sweeper parses naive UTC timestamps, skips active hot stateful threads and non-anchor runs, and selects only stale >30m orphans", async () => {
    const { parseQuickUtcTimestamp, selectExpiredOrphanAnchorRunIds } = await import(
      "../src/aws-quick/scheduled-anchor.js"
    );

    // 1. Naive UTC ISO timestamp (no trailing Z, as returned by AWS Quick api/runs) parses strictly as UTC
    const naiveMs = parseQuickUtcTimestamp("2026-12-03T11:44:21.888459");
    const explicitMs = parseQuickUtcTimestamp("2026-12-03T11:44:21.888459Z");
    assert.equal(naiveMs, explicitMs);
    assert.equal(parseQuickUtcTimestamp(""), null);
    assert.equal(parseQuickUtcTimestamp("not-a-date"), null);

    // 2. TaskLaneRegistry.hasThreadId protects active hot stateful threads
    const reg = new TaskLaneRegistry(16);
    const p1 = reg.plan({
      anchorAgentId: "task-abc12345",
      scope: "s1",
      conversationKey: "conv-hot",
      priorAssistantTurns: 0,
      incognito: false,
    });
    assert.equal(reg.hasThreadId(p1.threadId), true, "active stateful thread must be reported as tracked");
    assert.equal(reg.hasThreadId("scheduled-task-abc12345--orphan99"), false);

    // 3. selectExpiredOrphanAnchorRunIds enforces all 3 safety fences
    const now = Date.parse("2026-12-03T13:00:00.000Z");
    const rawRuns = {
      runs: [
        // Stale orphan (90 min old) belonging to our anchor -> MUST SELECT
        { thread_id: "scheduled-task-abc12345--stale01", updated_at: "2026-12-03T11:30:00.000000" },
        // Active tracked hot stateful thread (even if timestamp looks old) -> MUST SKIP
        { thread_id: p1.threadId, updated_at: "2026-12-03T10:00:00.000000" },
        // Recent run (10 min old < 30 min idle TTL) -> MUST SKIP
        { thread_id: "scheduled-task-abc12345--fresh02", updated_at: "2026-12-03T12:50:00.000000" },
        // User's own different scheduled agent -> MUST SKIP
        { thread_id: "scheduled-user-agent-999--old03", updated_at: "2026-12-03T08:00:00.000000" },
        // Missing timestamp -> MUST SKIP safely
        { thread_id: "scheduled-task-abc12345--notime04" },
      ],
    };
    const selected = selectExpiredOrphanAnchorRunIds(rawRuns, "task-abc12345", {
      minAgeMs: 30 * 60_000,
      now,
      isTracked: (tid) => reg.hasThreadId(tid),
    });
    assert.deepEqual(selected, ["scheduled-task-abc12345--stale01"]);
  });

  it("P0 #1 & P2: quick-opus55 capability maps to quick-opus55 (independent of quick-smart), sub-key allowlist & DISABLED_MODELS work, and admin models/playground respect taskLaneEnabled", async () => {
    // Direct unit check on resolveEffectiveCapabilityModelId (with and without taskLaneEnabled flag)
    const selOn = resolveModelSelection("quick-opus55[effort=high]", {}, undefined, { taskLaneEnabled: true }).selection;
    assert.equal(resolveEffectiveCapabilityModelId(selOn), "quick-opus55");
    const selOff = resolveModelSelection("quick-opus55", {}, undefined, { taskLaneEnabled: false }).selection;
    assert.equal(resolveEffectiveCapabilityModelId(selOff), "quick-opus55");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "q2a-tasklane-acl-"));
    const cfg = loadConfigFromEnv({
      HOST: "127.0.0.1",
      PORT: "0",
      DATA_DIR: tmpDir,
      GATEWAY_TOKEN: "sk-tasklane-master-0001",
      ADMIN_PASSWORD: "admin-test-password-1234",
      QUICK_TOKENS: "cell.example.com|aoa-test-token-1",
      TASK_LANE_ENABLED: "true",
      DISABLED_MODELS: "quick-smart,quick-smart-think",
      AUTO_ENSURE_CODING_AGENT: "false",
      ENABLE_STANDBY_WS_POOL: "false",
    });
    const gw = createGatewayServer({ config: cfg });
    await new Promise<void>((resolve) => gw.server.listen(0, "127.0.0.1", resolve));
    const port = (gw.server.address() as net.AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      // Create a sub-key allowed ONLY quick-opus55 while quick-smart & quick-smart-think are globally disabled
      const subKey = gw.clientKeys.createKey({
        name: "opus-only-key",
        allowAllModels: false,
        allowedModels: ["quick-opus55"],
      });
      const subAuth = { Authorization: `Bearer ${subKey.rawToken}`, "Content-Type": "application/json" };
      const subAnth = {
        "x-api-key": subKey.rawToken,
        "anthropic-version": "2023-06-01",
        "Content-Type": "application/json",
      };

      const detailRes = await fetch(`${base}/v1/models/quick-opus55`, { headers: subAuth });
      assert.equal(detailRes.status, 200, "sub-key with allowedModels=['quick-opus55'] must access /v1/models/quick-opus55");

      const countRes = await fetch(`${base}/v1/messages/count_tokens`, {
        method: "POST",
        headers: subAnth,
        body: JSON.stringify({
          model: "quick-opus55",
          thinking: { type: "adaptive", display: "omitted" },
          messages: [{ role: "user", content: "hello" }],
        }),
      });
      assert.equal(countRes.status, 200, "quick-opus55 must not be blocked when quick-smart/quick-smart-think are disabled");

      // Sub-key still cannot access quick-balanced (403)
      const forbiddenRes = await fetch(`${base}/v1/models/quick-balanced`, { headers: subAuth });
      assert.equal(forbiddenRes.status, 403);

      // Admin login for /v1/admin/models & /v1/admin/playground checks
      const loginRes = await fetch(`${base}/v1/admin/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: "admin-test-password-1234" }),
      });
      assert.equal(loginRes.status, 200);
      const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] ?? "";
      const adminHdr = { Cookie: cookie, "Content-Type": "application/json", "x-console-csrf": "1" };

      // Disable quick-opus55 in modelAccess AND disable taskLaneEnabled: /v1/admin/models must NOT leak quick-opus55
      gw.modelAccess.applyBatchUpdate({ action: "disable", models: ["quick-opus55"] });
      gw.keyPool.updateSettings({ taskLaneEnabled: false });

      const adminModelsRes = await fetch(`${base}/v1/admin/models`, { headers: adminHdr });
      assert.equal(adminModelsRes.status, 200);
      const adminModelsJson = (await adminModelsRes.json()) as { models: Array<{ id: string }> };
      assert.ok(
        !adminModelsJson.models.some((m) => m.id === "quick-opus55"),
        "/v1/admin/models must hide disabled quick-opus55 when taskLaneEnabled=false",
      );

      // Playground must reject quick-opus55 with 404 when taskLaneEnabled=false
      const pgRes = await fetch(`${base}/v1/admin/playground`, {
        method: "POST",
        headers: adminHdr,
        body: JSON.stringify({ model: "quick-opus55", prompt: "hi" }),
      });
      assert.equal(pgRes.status, 404, "/v1/admin/playground must return 404 for quick-opus55 when taskLaneEnabled=false");
    } finally {
      await gw.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("P1 #4 & P1 #8: invalidateByAccountKey only fences target account; retireAll & drainAllForShutdown cover active and deferred threads", () => {
    const retired: RetiredTaskThread[] = [];
    const reg = new TaskLaneRegistry(undefined, (item) => retired.push(item));

    // Account A & Account B both have in-flight turns
    const a = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "conv-a",
      scope: "s1",
      priorAssistantTurns: 0,
      incognito: false,
      accountKey: "acct-A",
    });
    const b = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "conv-b",
      scope: "s2",
      priorAssistantTurns: 0,
      incognito: false,
      accountKey: "acct-B",
    });

    // Clear ONLY acct-A
    assert.equal(reg.invalidateByAccountKey("acct-A"), 1);

    // acct-A's in-flight completion is fenced (false), while acct-B's succeeds (true)!
    assert.equal(
      reg.markCompleted(a.key, a.threadId, 0, ["ha1"], a.generation, undefined, undefined, a.accountGeneration),
      false,
    );
    assert.equal(
      reg.markCompleted(b.key, b.threadId, 0, ["hb1"], b.generation, undefined, undefined, b.accountGeneration),
      true,
      "clearing acct-A must NOT break warm completion on healthy acct-B",
    );
    reg.releaseInflight(a.key, a.threadId);
    reg.releaseInflight(b.key, b.threadId);
    assert.equal(reg.hasThreadId(b.threadId), true);
    assert.equal(reg.hasThreadId(a.threadId), false);

    // Add a second active in-flight thread on acct-C, then call retireAll() (simulates hot-disable)
    const c = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "conv-c",
      scope: "s3",
      priorAssistantTurns: 0,
      incognito: false,
      accountKey: "acct-C",
    });
    assert.equal(reg.retireAll("invalidated"), 2);
    // Idle thread b retired immediately; in-flight thread c is deferred (not yet emitted, still tracked)
    assert.equal(retired.length, 1);
    assert.equal(retired[0]!.threadId, b.threadId);
    assert.equal(reg.hasThreadId(c.threadId), true);

    // Shutdown before c finishes: drainAllForShutdown() must include deferred thread c
    const drained = reg.drainAllForShutdown();
    assert.equal(drained.length, 1);
    assert.equal(drained[0]!.threadId, c.threadId);
    assert.equal(drained[0]!.reason, "shutdown");
    reg.releaseInflight(c.key, c.threadId);
  });

  it("conditional Opus 5.5 alias: claude-opus-5-5 / claude-opus-5.5 route to quick-opus55 when enabled and fall back to quick-smart when disabled, while preserving claude-opus-4-6 & timestamp-stable systemPromptHash", async () => {
    // 1. Direct resolver checks with taskLaneEnabled=true vs false
    for (const alias of ["claude-opus-5-5", "claude-opus-5.5", "us.anthropic.claude-opus-5-5", "claude-opus-5-5-20260801"]) {
      assert.equal(resolveKnownModelId(alias, { taskLaneEnabled: true }), "quick-opus55", `${alias} must map to quick-opus55 when task lane ON`);
      assert.equal(resolveKnownModelId(alias, { taskLaneEnabled: false }), "quick-smart", `${alias} must fall back to quick-smart when task lane OFF`);
      const selOn = resolveModelSelection(alias, {}, undefined, { taskLaneEnabled: true });
      assert.equal(selOn.canonicalId, "quick-opus55");
      assert.equal(selOn.selection.lane, "task");
      const selOff = resolveModelSelection(alias, {}, undefined, { taskLaneEnabled: false });
      assert.equal(selOff.canonicalId, "quick-smart");
      assert.equal(selOff.selection.lane, undefined);
    }
    const highAliasOn = resolveModelSelection("claude-opus-5.5-high", {}, undefined, { taskLaneEnabled: true });
    assert.equal(highAliasOn.canonicalId, "quick-opus55");
    assert.equal(highAliasOn.selection.lane, "task");
    assert.equal(highAliasOn.selection.thinkingEffort, "high");

    // claude-opus-4-6 stays on quick-smart even when task lane is ON
    assert.equal(resolveKnownModelId("claude-opus-4-6", { taskLaneEnabled: true }), "quick-smart");
    assert.equal(resolveModelSelection("claude-opus-4-6", {}, undefined, { taskLaneEnabled: true }).selection.lane, undefined);

    // 2. End-to-end HTTP check: toggle taskLaneEnabled ON/OFF with sub-key & DISABLED_MODELS
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "q2a-opus55-alias-"));
    const cfg = loadConfigFromEnv({
      HOST: "127.0.0.1",
      PORT: "0",
      DATA_DIR: tmpDir,
      GATEWAY_TOKEN: "sk-alias-master-0001",
      QUICK_TOKENS: "cell.example.com|aoa-test-token-1",
      TASK_LANE_ENABLED: "true",
      DISABLED_MODELS: "quick-smart,quick-smart-think",
      AUTO_ENSURE_CODING_AGENT: "false",
      ENABLE_STANDBY_WS_POOL: "false",
    });
    const gw = createGatewayServer({ config: cfg });
    await new Promise<void>((resolve) => gw.server.listen(0, "127.0.0.1", resolve));
    const port = (gw.server.address() as net.AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const subKey = gw.clientKeys.createKey({
        name: "opus-alias-key",
        allowAllModels: false,
        allowedModels: ["quick-opus55"],
      });
      const subAuth = { Authorization: `Bearer ${subKey.rawToken}`, "Content-Type": "application/json" };
      const masterAuth = { Authorization: "Bearer sk-alias-master-0001", "Content-Type": "application/json" };
      const masterAnth = {
        "x-api-key": "sk-alias-master-0001",
        "anthropic-version": "2023-06-01",
        "Content-Type": "application/json",
      };

      // Task lane ON: sub-key with only quick-opus55 can access /v1/models/claude-opus-5.5 even with quick-smart disabled
      const detOn = await fetch(`${base}/v1/models/claude-opus-5.5`, { headers: subAuth });
      assert.equal(detOn.status, 200);

      // Task lane OFF + re-enable quick-smart: claude-opus-5.5 falls back to quick-smart (200), while quick-opus55 stays 404
      gw.modelAccess.applyBatchUpdate({ action: "enable_all" });
      gw.keyPool.updateSettings({ taskLaneEnabled: false });
      const fallbackCount = await fetch(`${base}/v1/messages/count_tokens`, {
        method: "POST",
        headers: masterAnth,
        body: JSON.stringify({ model: "claude-opus-5.5", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(fallbackCount.status, 200, "claude-opus-5.5 must fall back to quick-smart (200) when task lane is disabled");
      const directOff = await fetch(`${base}/v1/models/quick-opus55`, { headers: masterAuth });
      assert.equal(directOff.status, 404, "direct quick-opus55 must stay 404 when task lane is disabled");
    } finally {
      await gw.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 3. Volatile wall-clock timestamps in client systemPrompt normalize identically while distinct prompts stay isolated
    const pMin1 = normalizeSystemPromptForHash("Workspace assistant. Current time: 2026-12-04 10:50:12 UTC+8");
    const pMin2 = normalizeSystemPromptForHash("Workspace assistant. Current time: 2026-12-04 10:51:21 UTC+8");
    assert.equal(pMin1, pMin2, "dynamic minute/second timestamps must not bust task-lane systemPromptHash");
    assert.notEqual(
      normalizeSystemPromptForHash("Secret code: FALCON-99"),
      normalizeSystemPromptForHash("Secret code: WOLF-11"),
    );
  });

  it("keeps the thread incremental when the client appends per-turn system notices, while still isolating distinct clients", () => {
    const reg = new TaskLaneRegistry();
    const instructions = "You are a coding agent. ".repeat(60) + "Follow the user's instructions carefully.";
    const toolSig = "Bash,Read";
    const keyHash = (prompt: string) => hashSystemPromptForTaskLane(prompt);

    // Turn 1: the client's instructions only.
    const t1 = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "hdr_zcode",
      scope: "master",
      priorAssistantTurns: 0,
      systemPromptHash: keyHash(instructions),
      toolSignature: toolSig,
      incognito: false,
    });
    assert.equal(t1.incremental, false);
    assert.equal(
      reg.markCompleted(t1.key, t1.threadId, 0, ["h1"], t1.generation, toolSig, undefined, undefined),
      true,
    );
    reg.releaseInflight(t1.key, t1.threadId);

    // ZCode-style clients merge a fresh `role: "system"` notice (token budget, cwd, todo reminder)
    // into the system prompt after every turn. `TaskLaneStrategy.prepareTurn` hashes only the stable
    // instructions for the key, so turns 2 and 3 keep hitting the same thread.
    assert.notEqual(
      hashSystemPromptForTaskLane(`${instructions}\n\n<total_token>14909199 tokens left</total_token>`),
      keyHash(instructions),
      "sanity: the whole-prompt hash would have moved, which is what rotated the thread before",
    );
    const t2 = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "hdr_zcode",
      scope: "master",
      priorAssistantTurns: 1,
      priorPrefixHash: "h1",
      systemPromptHash: keyHash(instructions),
      toolSignature: toolSig,
      incognito: false,
    });
    assert.equal(t2.incremental, true, "an appended per-turn notice must not rotate the thread");
    assert.equal(t2.threadId, t1.threadId);
    assert.equal(t2.toolSignatureUnchanged, true);
    assert.equal(
      reg.markCompleted(t2.key, t2.threadId, 1, ["h2"], t2.generation, toolSig, undefined, undefined),
      true,
    );
    reg.releaseInflight(t2.key, t2.threadId);

    const t3 = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "hdr_zcode",
      scope: "master",
      priorAssistantTurns: 2,
      priorPrefixHash: "h2",
      systemPromptHash: keyHash(instructions),
      toolSignature: toolSig,
      incognito: false,
    });
    assert.equal(t3.incremental, true);
    assert.equal(t3.threadId, t1.threadId);
    reg.releaseInflight(t3.key, t3.threadId);

    // Isolation is untouched: different leading instructions never share a thread, even with the same
    // first message and prefix hash.
    const translator = "You are a translator. Follow the user's instructions carefully.";
    assert.notEqual(keyHash(instructions), keyHash(translator));
    const a0 = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "anc_same_msg",
      scope: "master",
      priorAssistantTurns: 0,
      systemPromptHash: keyHash(instructions),
      incognito: false,
    });
    assert.equal(
      reg.markCompleted(a0.key, a0.threadId, 0, ["same_ok"], a0.generation, undefined, undefined),
      true,
    );
    reg.releaseInflight(a0.key, a0.threadId);
    const b0 = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "anc_same_msg",
      scope: "master",
      priorAssistantTurns: 0,
      systemPromptHash: keyHash(translator),
      incognito: false,
    });
    assert.notEqual(b0.key, a0.key, "distinct leading instructions must stay on separate registry keys");
    assert.notEqual(b0.threadId, a0.threadId);
    reg.releaseInflight(b0.key, b0.threadId);
    const a1 = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "anc_same_msg",
      scope: "master",
      priorAssistantTurns: 1,
      priorPrefixHash: "same_ok",
      systemPromptHash: keyHash(instructions),
      incognito: false,
    });
    assert.equal(a1.incremental, true, "session A keeps its own thread");
    assert.equal(a1.threadId, a0.threadId);
    reg.releaseInflight(a1.key, a1.threadId);
  });

  it("keeps a tool-less side request at the same conversation position off the main thread", () => {
    // After the main turn N answers, clients such as ZCode send a tool-less "is this complete?"
    // check with exactly the same history as main turn N+1: same conversation key, same prior turn
    // count, same priorPrefixHash. If it reused the main thread it would append its own question
    // there and advance the expected turn count, so the real turn N+1 would miss and cold replay.
    const reg = new TaskLaneRegistry();
    const stable = hashSystemPromptForTaskLane("You are a coding agent.");
    const toolSig = "Bash,Read";

    const main0 = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "hdr_zcode",
      scope: "master",
      priorAssistantTurns: 0,
      systemPromptHash: stable,
      toolSignature: toolSig,
      incognito: false,
    });
    reg.markCompleted(main0.key, main0.threadId, 0, ["after_main_0"], main0.generation, toolSig, undefined, undefined);
    reg.releaseInflight(main0.key, main0.threadId);

    // The side check: same position as main turn 1, but no tools.
    const side = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "hdr_zcode",
      scope: "master",
      priorAssistantTurns: 1,
      priorPrefixHash: "after_main_0",
      systemPromptHash: stable,
      toolSignature: "",
      incognito: false,
    });
    assert.notEqual(side.key, main0.key, "a tool-less side request must not map onto the main thread's key");
    assert.equal(side.incremental, false);
    assert.notEqual(side.threadId, main0.threadId);
    reg.markCompleted(side.key, side.threadId, 1, ["after_side"], side.generation, "", undefined, undefined);
    reg.releaseInflight(side.key, side.threadId);

    // Main turn 1 then reuses its own thread untouched.
    const main1 = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "hdr_zcode",
      scope: "master",
      priorAssistantTurns: 1,
      priorPrefixHash: "after_main_0",
      systemPromptHash: stable,
      toolSignature: toolSig,
      incognito: false,
    });
    assert.equal(main1.incremental, true, "the main turn must still hit its thread after the side check");
    assert.equal(main1.threadId, main0.threadId);
    assert.equal(main1.toolSignatureUnchanged, true);
    reg.releaseInflight(main1.key, main1.threadId);
  });

  it("keeps a sub-agent with a different tool list on a thread of its own, both staying incremental", () => {
    // A sub-agent request arrives at the main turn's conversation position with the same history but
    // a wider tool list. The prefix hash chain is seeded by the tool signature, so sharing the main
    // thread's key would rotate each side onto a cold replay every time the other one ran.
    const reg = new TaskLaneRegistry();
    const stable = hashSystemPromptForTaskLane("You are a coding agent.");
    const mainSig = "Bash,Read";
    const subSig = "Agent,Bash,Edit,Read,Write";
    const base = { anchorAgentId: ANCHOR, conversationKey: "hdr_zcode", scope: "master", systemPromptHash: stable, incognito: false };

    const main0 = reg.plan({ ...base, priorAssistantTurns: 0, toolSignature: mainSig });
    reg.markCompleted(main0.key, main0.threadId, 0, ["after_main_0"], main0.generation, mainSig, undefined, undefined);
    reg.releaseInflight(main0.key, main0.threadId);

    const sub0 = reg.plan({ ...base, priorAssistantTurns: 1, priorPrefixHash: "after_main_0", toolSignature: subSig });
    assert.notEqual(sub0.key, main0.key, "a different tool list must not map onto the main thread's key");
    assert.notEqual(sub0.threadId, main0.threadId);
    assert.equal(sub0.incremental, false);
    reg.markCompleted(sub0.key, sub0.threadId, 1, ["after_sub_0"], sub0.generation, subSig, undefined, undefined);
    reg.releaseInflight(sub0.key, sub0.threadId);

    const main1 = reg.plan({ ...base, priorAssistantTurns: 1, priorPrefixHash: "after_main_0", toolSignature: mainSig });
    assert.equal(main1.incremental, true, "the main turn must still hit its thread after the sub-agent ran");
    assert.equal(main1.threadId, main0.threadId);
    reg.releaseInflight(main1.key, main1.threadId);

    const sub1 = reg.plan({ ...base, priorAssistantTurns: 2, priorPrefixHash: "after_sub_0", toolSignature: subSig });
    assert.equal(sub1.incremental, true, "the sub-agent's own follow-up must stay incremental on its thread");
    assert.equal(sub1.threadId, sub0.threadId);
    assert.equal(sub1.toolSignatureUnchanged, true);
    reg.releaseInflight(sub1.key, sub1.threadId);
  });

  it("splits a system prompt into the client's instructions and the notices of the current turn", async () => {
    const { parseAnthropicMessagesRequest } = await import("../src/protocols/anthropic.js");
    const { parseChatCompletionsRequest } = await import("../src/protocols/openai.js");
    const bodySystem = [{ type: "text", text: "You are a coding agent." }];
    const environment = "# Environment\n - Primary working directory: /repo";
    // A notice of a kind the parser does not recognise as volatile: it is kept whatever its age.
    const staleNotice = "<total_token>14880699 tokens left";
    const freshNotice = "# Environment update\n - Primary working directory: /repo/sub (was /repo)";
    const messages = [
      { role: "system", content: environment },
      { role: "user", content: "run the tests" },
      { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "pwd" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "/repo" }] },
      { role: "system", content: staleNotice },
      { role: "assistant", content: [{ type: "text", text: "Done." }] },
      { role: "user", content: "now lint" },
      { role: "system", content: freshNotice },
    ];

    const turn = parseAnthropicMessagesRequest({ model: "quick-opus55", max_tokens: 100, system: bodySystem, messages }, {}, undefined);
    // An unrecognised notice merges in as before; the environment update it is followed by is the
    // newest of its family and is kept too (see the dedicated superseded-notices test below).
    assert.equal(turn.systemPrompt, ["You are a coding agent.", environment, staleNotice, freshNotice].join("\n\n"));
    // Stable = the top-level system field plus the leading system messages.
    assert.equal(turn.systemPromptStable, ["You are a coding agent.", environment].join("\n\n"));
    // Per turn = only the system messages after the last user/assistant message.
    assert.equal(turn.systemPromptPerTurn, freshNotice);

    // Nothing new this turn: no per-turn part.
    const noNotice = parseAnthropicMessagesRequest(
      { model: "quick-opus55", max_tokens: 100, system: bodySystem, messages: messages.slice(0, -1) },
      {},
      undefined,
    );
    assert.equal(noNotice.systemPromptPerTurn, undefined);
    assert.equal(noNotice.systemPromptStable, turn.systemPromptStable);

    // The same split for the OpenAI chat protocol, where a `system` message after the first user
    // message is likewise a runtime notice rather than the client's instructions.
    const chat = parseChatCompletionsRequest(
      { model: "quick-opus55", messages: [{ role: "system", content: "You are a coding agent." }, { role: "user", content: "hi" }, { role: "system", content: staleNotice }] },
      {},
      undefined,
    );
    assert.equal(chat.systemPromptStable, "You are a coding agent.");
    void freshNotice;
  });

  it("sends only the formatting reminder and this turn's notices on an incremental turn", () => {
    const tools = [{ name: "Bash", description: "run", inputSchema: { type: "object", properties: {} } }];
    const wholePrompt = "You are a coding agent.\n\nSchemas:\n[{\"name\":\"Bash\"}]\n\n<total_token>14880699 tokens left";
    const notice = "<total_token>14849520 tokens left";

    const cold = resolveTaskLanePrompt({
      customPrompt: wholePrompt, incremental: false, toolSignatureUnchanged: false, hasActiveClientTools: true, tools,
    });
    assert.equal(cold.customPrompt, wholePrompt, "a cold turn must carry the whole prompt");
    assert.equal(cold.inlineCustomPromptMode, "caller_context");

    const warm = resolveTaskLanePrompt({
      customPrompt: wholePrompt, incremental: true, toolSignatureUnchanged: true, hasActiveClientTools: true, tools, perTurnSystemNotice: notice,
    });
    assert.equal(warm.inlineCustomPromptMode, "raw");
    assert.ok(warm.customPrompt!.startsWith("[Client tool formatting note:"), "the reminder must still be sent");
    assert.ok(warm.customPrompt!.endsWith(notice), "this turn's notice must be sent");
    assert.ok(!warm.customPrompt!.includes("You are a coding agent."), "the instructions already on the thread must not be re-sent");
    assert.ok(!warm.customPrompt!.includes("14880699"), "earlier notices must not be re-sent");
    assert.ok(warm.customPrompt!.length < 400, `incremental prompt must stay small (got ${warm.customPrompt!.length})`);

    const warmNoNotice = resolveTaskLanePrompt({
      customPrompt: wholePrompt, incremental: true, toolSignatureUnchanged: true, hasActiveClientTools: true, tools,
    });
    assert.match(warmNoNotice.customPrompt!, /^\[Client tool formatting note:/);
    assert.ok(!warmNoNotice.customPrompt!.includes("total_token"));

    // A changed tool list needs the schemas again, so the whole prompt goes out.
    const toolsChanged = resolveTaskLanePrompt({
      customPrompt: wholePrompt, incremental: true, toolSignatureUnchanged: false, hasActiveClientTools: true, tools, perTurnSystemNotice: notice,
    });
    assert.equal(toolsChanged.customPrompt, wholePrompt);
    assert.equal(toolsChanged.inlineCustomPromptMode, "caller_context");

    // Without client tools an incremental turn sends nothing, as before.
    const noTools = resolveTaskLanePrompt({
      customPrompt: wholePrompt, incremental: true, toolSignatureUnchanged: true, hasActiveClientTools: false, tools: [], perTurnSystemNotice: notice,
    });
    assert.equal(noTools.customPrompt, null);
  });

  it("drops the superseded runtime notices from a cold replay and keeps the current ones", async () => {
    // ZCode appends a `role: "system"` notice on nearly every turn. Over a long session they pile up
    // and contradict each other: every earlier token budget and every earlier working directory is
    // still there. A cold replay must state each of those facts once, as of now.
    const { parseAnthropicMessagesRequest, splitSupersededSystemNotices } = await import("../src/protocols/anthropic.js");
    const budget = (n: number) => `<total_tokens>${n} tokens left</total_tokens>`;
    const envUpdate = (dir: string, was: string) => `# Environment update\n - Primary working directory: ${dir} (was ${was})`;
    const todoReminder = "The TodoWrite tool hasn't been used recently. If you're working on tasks that would benefit from tracking progress, consider using the TodoWrite tool to track progress.";
    const u = (content: string) => ({ role: "user", content });
    const a = (content: string) => ({ role: "assistant", content });
    const s = (content: string) => ({ role: "system", content });
    const planChanged = "The user switched to a new plan: only answer questions, do not modify files.";
    const messages = [
      u("start"),
      s(budget(14_900_000)),
      a("working"),
      s(envUpdate("/repo/sub", "/repo")),
      u("continue"),
      s(budget(14_800_000)),
      s(todoReminder),
      a("done with step 1"),
      s(planChanged),
      u("next"),
      s(envUpdate("/repo/sub/deep", "/repo/sub")),
      s(budget(14_700_000)),
      a("done"),
      // The current turn's notices sit after the last user/assistant message.
      u("final question"),
      s(budget(14_600_000)),
      s(todoReminder),
    ];

    const turn = parseAnthropicMessagesRequest({ model: "quick-opus55", max_tokens: 100, messages }, {}, undefined);
    const parts = (turn.systemPrompt ?? "").split("\n\n");
    assert.deepEqual(parts, [
      planChanged,
      envUpdate("/repo/sub/deep", "/repo/sub"),
      budget(14_600_000),
      // The earlier copy of the reminder is a verbatim repeat; only this turn's copy is kept.
      todoReminder,
    ], "one statement per volatile fact, plus the notices that are not volatile at all, in their original order");
    // The instruction to change plan is not a volatile fact: it stays in force until further notice.
    assert.ok(parts.includes(planChanged));
    // Exactly one token budget and one working directory survive.
    assert.equal(parts.filter((p) => p.startsWith("<total_tokens>")).length, 1);
    assert.equal(parts.filter((p) => p.startsWith("# Environment update")).length, 1);
    // The current turn's own notices are reported untouched.
    assert.equal(turn.systemPromptPerTurn, [budget(14_600_000), todoReminder].join("\n\n"));

    // ZCode appends the token budget to the end of some notices instead of sending it on its own,
    // and the to-do reminder carries that turn's to-do list after its fixed first line. Both are
    // matched by what the notice is, not by its full text, so the older ones are still superseded.
    const withSnapshots = parseAnthropicMessagesRequest(
      {
        model: "quick-opus55",
        max_tokens: 100,
        messages: [
          u("start"),
          s(`# Environment update\n - Primary working directory: /repo/a (was /repo)\n\n<total_tokens>14000000 tokens left</total_tokens>`),
          s(`${todoReminder}\n\nHere are the existing contents of your todo list:\n\n1. [in_progress] first task`),
          a("step"),
          s(`${todoReminder}\n\nHere are the existing contents of your todo list:\n\n1. [completed] first task\n2. [in_progress] second task`),
          u("go on"),
          s(`# Environment update\n - Primary working directory: /repo/b (was /repo/a)\n\n<total_tokens>13900000 tokens left`),
        ],
      },
      {},
      undefined,
    );
    const snapshotParts = (withSnapshots.systemPrompt ?? "").split("\n\n");
    assert.equal(snapshotParts.filter((p) => p.startsWith("The TodoWrite tool")).length, 1, "only the newest to-do snapshot");
    assert.ok(snapshotParts.some((p) => p.includes("2. [in_progress] second task")), "and it is the newest one");
    assert.ok(!snapshotParts.some((p) => p.includes("/repo/a (was /repo)")), "the older working directory is gone");
    assert.equal(withSnapshots.systemPromptPerTurn, `# Environment update\n - Primary working directory: /repo/b (was /repo/a)\n\n<total_tokens>13900000 tokens left`);

    // The leading `# Environment` block is the client's stable instructions, never a superseded notice.
    const withLeading = parseAnthropicMessagesRequest(
      {
        model: "quick-opus55",
        max_tokens: 100,
        messages: [s("# Environment\n - Primary working directory: /repo"), ...messages.slice(0, 4)],
      },
      {},
      undefined,
    );
    assert.equal(withLeading.systemPromptStable, "# Environment\n - Primary working directory: /repo");
    assert.ok((withLeading.systemPrompt ?? "").startsWith("# Environment\n - Primary working directory: /repo\n\n"));

    // The pure helper: an unrecognised notice is never superseded, and the newest of a family wins
    // even when the newest one belongs to the current turn.
    const { kept, superseded } = splitSupersededSystemNotices([
      { text: budget(3), index: 1, isPerTurn: false },
      { text: "anything else at all", index: 2, isPerTurn: false },
      { text: envUpdate("/b", "/a"), index: 3, isPerTurn: false },
      { text: budget(2), index: 5, isPerTurn: true },
      { text: envUpdate("/c", "/b"), index: 6, isPerTurn: true },
    ]);
    assert.deepEqual(superseded.map((n) => n.index), [1, 3]);
    assert.deepEqual(kept.map((n) => n.index), [2, 5, 6]);

    // Identical text repeated in earlier turns: only the last copy is kept.
    const repeated = splitSupersededSystemNotices([
      { text: "same reminder", index: 1, isPerTurn: false },
      { text: "same reminder", index: 4, isPerTurn: false },
      { text: "same reminder", index: 9, isPerTurn: false },
    ]);
    assert.deepEqual(repeated.superseded.map((n) => n.index), [1, 4]);
    assert.deepEqual(repeated.kept.map((n) => n.index), [9]);

    // Nothing is dropped when every notice is distinct and none belongs to a volatile family.
    const allDistinct = splitSupersededSystemNotices([
      { text: "notice A", index: 1, isPerTurn: false },
      { text: "notice B", index: 2, isPerTurn: false },
    ]);
    assert.equal(allDistinct.superseded.length, 0);

    // Background-event notices from earlier turns are history: the model already reacted to them, so a
    // cold replay drops them, while the one arriving on the current turn is kept.
    const events = splitSupersededSystemNotices([
      { text: "[SYSTEM NOTIFICATION - NOT USER INPUT]\nagent A finished", index: 1, isPerTurn: false, round: 0 },
      { text: "<task-notification>\n<task-id>b</task-id>\n</task-notification>", index: 2, isPerTurn: false, round: 1 },
      { text: "[SYSTEM NOTIFICATION - NOT USER INPUT]\nagent C finished", index: 7, isPerTurn: true, round: 5 },
    ]);
    assert.deepEqual(events.superseded.map((n) => n.index), [1, 2]);
    assert.deepEqual(events.kept.map((n) => n.index), [7]);

    // Without a round (raw-text callers) nothing is dropped for its age, and a standing instruction
    // from an earlier round is kept even next to a newer round of event notices.
    const noRound = splitSupersededSystemNotices([
      { text: "<task-notification>\n<task-id>x</task-id>\n</task-notification>", index: 1, isPerTurn: false },
      { text: "[SYSTEM NOTIFICATION - NOT USER INPUT]\nagent D finished", index: 2, isPerTurn: false },
    ]);
    assert.equal(noRound.superseded.length, 0);
    const standing = splitSupersededSystemNotices([
      { text: "The user switched to a new plan: only answer questions.", index: 1, isPerTurn: false, round: 0 },
      { text: "<task-notification>\n<task-id>y</task-id>\n</task-notification>", index: 5, isPerTurn: true, round: 4 },
    ]);
    assert.deepEqual(standing.kept.map((n) => n.index), [1, 5]);
  });

  it("keeps TASK_LANE_ANCHOR_PROMPT high-trust tool-bridge friendly and pins <caller_context> schemas in the final chunk across multi-chunk cold replays", async () => {
    assert.ok(!/do not call any tools/i.test(TASK_LANE_ANCHOR_PROMPT), "anchor prompt_override must never prohibit tools");
    assert.ok(TASK_LANE_ANCHOR_PROMPT.includes("<tool_call>"), "anchor prompt_override must authorize <tool_call> output");

    const bigHistory = "User: inspect repo\nAssistant: " + "x".repeat(95_000) + "\nUser: run npm test now via Bash";
    const bridgePrompt =
      'Output format preference: I use a local editor script...\nSchemas:\n[{"name":"Bash","parameters":{"required":["command"]}},{"name":"Edit","parameters":{"required":["file_path"]}}]';

    const res = await finalizePromptChunksAndOutOfBandText({
      turn: {
        requestedModel: "quick-opus55",
        fullTranscriptText: bigHistory,
        incrementalUserText: "run npm test now via Bash",
        images: [],
        tools: [{ name: "Bash", inputSchema: { type: "object" } }, { name: "Edit", inputSchema: { type: "object" } }],
        toolChoice: "auto",
        stream: true,
        rawBody: {},
        trailingToolResults: [],
        estimatedInputTokens: 25_000,
      },
      slotId: "slot-test",
      threadId: _taskLaneThreadIdForTest(ANCHOR, "1122334455667788"),
      isWarmIncremental: false,
      prompt: bigHistory,
      customPrompt: bridgePrompt,
      attachments: [],
      isOAuthAccount: false,
      agentMode: "smart",
      inlineCustomPromptMode: "caller_context",
    });

    assert.equal(res.effectiveCustomPrompt, null, "task_stream must fold customPrompt inline and clear native custom_prompt");
    assert.ok(res.chunks.length >= 2, `expected multi-chunk split, got ${res.chunks.length}`);
    assert.ok(!res.chunks[0]!.includes("<caller_context>"), "chunk 0 must hold history only so schemas sit right beside the latest user turn");
    const lastChunk = res.chunks[res.chunks.length - 1]!;
    assert.ok(lastChunk.includes("<caller_context>"), "final chunk must contain <caller_context>");
    assert.ok(lastChunk.includes('"name":"Bash"'), "final chunk must keep tool schemas inline");
    assert.ok(lastChunk.includes("run npm test now via Bash"), "final chunk must keep latest user prompt");
    assert.ok(
      jsonStringUtf8Bytes(lastChunk) <= MAX_WS_PAYLOAD_UTF8_BYTES,
      `final chunk must fit within 62KB WS frame budget (got ${jsonStringUtf8Bytes(lastChunk)})`,
    );
  });

  it("accepts the priorPrefixHash of a reply whose prose was split around the tool calls by the stream", async () => {
    // Upstream emits `prose <tool_call>…</tool_call> tail`. The gateway streams that as text, tool_use,
    // text — two separate text blocks. The client sends those blocks back verbatim, and the Anthropic
    // parser joins a message's text blocks with "\n", so turn N+1's `priorPrefixHash` is hashed over
    // `prose + "\n" + tail` while the generated text was `prose + tail`.
    const { runTurnStream } = await import("../src/core/turn-stream-runner.js");
    const { UsageTracker } = await import("../src/services/usage-tracker.js");
    const { StreamingUiTagSanitizer } = await import("../src/core/ui-tag-sanitizer.js");
    const { encodeCloudInputFrame, decodeCloudOutputFrame, encodeEventStream } = await import("../src/aws-quick/event-stream-cbor.js");
    const { WarmSessionPool } = await import("../src/core/warm-session-pool.js");
    const { parseAnthropicMessagesRequest } = await import("../src/protocols/anthropic.js");
    const { EventEmitter } = await import("node:events");

    const tools = [{ name: "Bash", description: "run", input_schema: { type: "object", properties: { command: { type: "string" } } } }];
    const userTurn = { role: "user", content: "run pwd" };
    const turnN = parseAnthropicMessagesRequest({ model: "quick-opus55", max_tokens: 100, messages: [userTurn], tools }, {}, undefined);

    const encodeMockServerOut = (ev: Record<string, unknown>) => {
      const b64 = Buffer.from(JSON.stringify(ev), "utf8").toString("base64");
      return encodeEventStream(
        { ":event-type": "rawOutputEvent", ":content-type": "application/json", ":message-type": "event" },
        Buffer.from(JSON.stringify({ payload: b64 }), "utf8"),
      );
    };
    const makeMockWs = (emitPayloads: Array<Record<string, unknown>>) => {
      const ws = new EventEmitter() as unknown as import("ws").WebSocket & {
        readyState: number;
        send: (data: Buffer) => void;
        close: () => void;
        terminate: () => void;
        ping: () => void;
      };
      ws.readyState = 1;
      ws.ping = () => { };
      ws.close = () => { ws.readyState = 3; };
      ws.terminate = () => { ws.readyState = 3; };
      let sent = 0;
      ws.send = () => {
        sent += 1;
        if (sent === 1) {
          setImmediate(() => ws.emit("message", encodeMockServerOut({ type: "session_established", payload: {} })));
        } else if (sent === 2) {
          setImmediate(() => {
            for (const p of emitPayloads) ws.emit("message", encodeMockServerOut(p));
          });
        }
      };
      return ws;
    };

    const ws = makeMockWs([
      { type: "text_delta", payload: { delta: "I will check.\n\n<tool_call>{\"name\":\"Bash\",\"arguments\":{\"command\":\"pwd\"}}</tool_call>\n\nNow wait for the result." } },
      { type: "turn_usage", payload: { input_tokens: 10, output_tokens: 12 } },
      { type: "message_complete", thread_id: "thr-split", payload: {} },
    ]);
    const collected: string[] = [];
    const order: string[] = [];
    let toolCallId = "";
    let nextHashes: string[] = [];
    for await (const ev of runTurnStream({
      ws,
      isReusedOpenWs: false,
      encodeFrame: encodeCloudInputFrame,
      decodeFrame: decodeCloudOutputFrame,
      isWeb: false,
      surfaceType: "DESKTOP",
      appVersion: "1.0.0",
      surfaceName: "desktop",
      outpostId: "op-1",
      turn: turnN,
      apiKey: "oauth:test",
      slotId: "slot-split",
      execMode: "cloud",
      selection: { model: "quick-opus55", agentMode: "smart", thinkingEffort: "off" },
      chunks: ["run pwd"],
      effectiveCustomPrompt: null,
      attachments: [],
      toolFilter: new StreamingToolCallFilter(new Set(["Bash"]), undefined, { allDeclaredToolNames: new Set(["Bash"]) }),
      uiTagSanitizer: new StreamingUiTagSanitizer(),
      threadId: "thr-split",
      effectiveRootThreadId: "thr-split",
      isIncognito: false,
      isWarmIncremental: false,
      isInternalHelperCall: false,
      webSearchEnabled: false,
      showRoutedModelInThinking: "true",
      runIdleTimeoutMs: 10_000,
      runMaxTimeoutMs: 10_000,
      usageTracker: new UsageTracker(),
      warmPool: new WarmSessionPool({ maxWarmSessions: 2, warmSessionTtlMs: 60_000 }),
      allowTaskStreamScope: true,
      onTurnCompleted: (hashes) => { nextHashes = hashes; },
    })) {
      if (ev.type === "text") { collected.push(ev.text); order.push("text"); }
      else if (ev.type === "tool_call_start") { order.push("tool"); toolCallId = ev.id; }
    }
    assert.deepEqual(order, ["text", "tool", "text"], `prose must stream as text, tool_use, text (got ${order.join(",")})`);
    assert.equal(collected.join(""), "I will check.\n\n\n\nNow wait for the result.");

    // What the client sends back: the two text blocks as they arrived, followed by tool_use.
    const turnN1 = parseAnthropicMessagesRequest({
      model: "quick-opus55",
      max_tokens: 100,
      messages: [
        userTurn,
        {
          role: "assistant",
          content: [
            { type: "text", text: collected[0]! },
            { type: "text", text: collected[1]! },
            { type: "tool_use", id: toolCallId, name: "Bash", input: { command: "pwd" } },
          ],
        },
        { role: "user", content: [{ type: "tool_result", tool_use_id: toolCallId, content: "/repo" }] },
      ],
      tools,
    }, {}, undefined);
    assert.ok(nextHashes.length >= 3, `expected plain, empty-text and joined candidates, got ${nextHashes.length}`);
    assert.ok(
      nextHashes.includes(turnN1.priorPrefixHash!),
      "turn N+1 must be able to reuse the thread: its priorPrefixHash must be among the recorded candidates",
    );
  });

  it("keeps the prefix hash chain stable when the client sends the same tools in a different order", async () => {
    const { parseAnthropicMessagesRequest } = await import("../src/protocols/anthropic.js");
    const { buildToolNamesSignature } = await import("../src/utils/hash.js");

    const schema = { type: "object", properties: { arg: { type: "string" } } };
    const toolsA = [
      { name: "Bash", description: "run", input_schema: schema },
      { name: "Read", description: "read", input_schema: schema },
      { name: "Edit", description: "edit", input_schema: schema },
    ];
    const toolsB = [...toolsA].reverse();
    const messages = [
      { role: "user", content: "look at the repo" },
      { role: "assistant", content: "Sure, looking now." },
      { role: "user", content: "and summarize it" },
    ];

    const a = parseAnthropicMessagesRequest({ model: "quick-opus55", max_tokens: 100, messages, tools: toolsA }, {}, undefined);
    const b = parseAnthropicMessagesRequest({ model: "quick-opus55", max_tokens: 100, messages, tools: toolsB }, {}, undefined);

    assert.ok(a.priorPrefixHash, "a two-turn conversation must carry a priorPrefixHash");
    assert.equal(b.priorPrefixHash, a.priorPrefixHash, "tool order must not change the hash the parked thread is looked up by");
    assert.equal(b.currentInputPrefixHash, a.currentInputPrefixHash, "tool order must not change the hash registered for the next turn");

    const withoutEdit = parseAnthropicMessagesRequest(
      { model: "quick-opus55", max_tokens: 100, messages, tools: toolsA.filter((t) => t.name !== "Edit") },
      {},
      undefined,
    );
    assert.notEqual(withoutEdit.priorPrefixHash, a.priorPrefixHash, "a genuinely different tool set must still isolate the thread");

    assert.equal(buildToolNamesSignature(toolsA), buildToolNamesSignature(toolsB));
    assert.equal(buildToolNamesSignature(toolsA), "Bash,Edit,Read");
  });
});
