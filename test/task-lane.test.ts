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
  buildTaskLaneEffortDirective,
  isTaskLaneEffortDirectiveEnabled,
  normalizeSystemPromptForHash,
  type RetiredTaskThread,
} from "../src/core/task-lane.js";
import {
  AWS_QUICK_MODELS,
  filterTaskLaneModels,
  resolveEffectiveCapabilityModelId,
  resolveKnownModelId,
  resolveModelSelection,
} from "../src/services/model-catalog.js";
import {
  buildToolBridgePrompt,
  buildWarmTaskToolIndexReminder,
  formatHistoryToolCall,
  hasLocalWorkspaceTools,
  StreamingToolCallFilter,
} from "../src/core/tool-bridge.js";
import { defaultPromptPipeline } from "../src/core/prompt-pipeline.js";
import { buildOutOfBandContextPrompt } from "../src/core/media-utils.js";
import {
  TASK_LANE_ANCHOR_PROMPT,
  selectExpiredOrphanAnchorRunIds,
  selectStoreSessionTaskIdsForManualClear,
} from "../src/aws-quick/scheduled-anchor.js";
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

  it("maxTurns cap is per-thread (priorTurns - baseTurns), so long conversations do not cold-replay forever", () => {
    const reg = new TaskLaneRegistry();
    const cold = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "anc_long",
      scope: "master",
      priorAssistantTurns: 200,
      toolSignature: "Bash,Read",
      incognito: false,
    });
    assert.equal(cold.incremental, false);
    assert.equal(cold.expectedNextPriorTurns, 201);
    assert.equal(
      reg.markCompleted(cold.key, cold.threadId, 200, ["hash_turn200_ok"], cold.generation, "Bash,Read"),
      true,
    );
    reg.releaseInflight(cold.key, cold.threadId);

    const next = reg.plan({
      anchorAgentId: ANCHOR,
      conversationKey: "anc_long",
      scope: "master",
      priorAssistantTurns: 201,
      priorPrefixHash: "hash_turn200_ok",
      toolSignature: "Bash,Read",
      incognito: false,
    });
    assert.equal(next.incremental, true, "turn 201 after a cold replay at 200 must be incremental");
    assert.equal(next.threadId, cold.threadId);
    assert.equal(next.expectedNextPriorTurns, 202);
    reg.releaseInflight(next.key, next.threadId);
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

  it("builds distinct reasoning directives for low/medium/high/max, none for off/unknown, and honors TASK_LANE_EFFORT_DIRECTIVE", () => {
    const low = buildTaskLaneEffortDirective("low");
    const medium = buildTaskLaneEffortDirective("medium");
    const high = buildTaskLaneEffortDirective("high");
    const max = buildTaskLaneEffortDirective("max");
    assert.ok(low && medium && high && max, "low/medium/high/max must each yield a directive");
    assert.equal(new Set([low, medium, high, max]).size, 4, "each effort tier must have a distinct directive");
    for (const effort of ["off", "", undefined, "bogus"]) {
      assert.equal(buildTaskLaneEffortDirective(effort), "", `effort ${String(effort)} must add no directive`);
    }

    const prev = process.env.TASK_LANE_EFFORT_DIRECTIVE;
    try {
      delete process.env.TASK_LANE_EFFORT_DIRECTIVE;
      assert.equal(isTaskLaneEffortDirectiveEnabled(), true, "directive must default ON when env is unset");
      process.env.TASK_LANE_EFFORT_DIRECTIVE = " FALSE ";
      assert.equal(isTaskLaneEffortDirectiveEnabled(), false, "TASK_LANE_EFFORT_DIRECTIVE=false must disable the directive");
      process.env.TASK_LANE_EFFORT_DIRECTIVE = "true";
      assert.equal(isTaskLaneEffortDirectiveEnabled(), true);
    } finally {
      if (prev === undefined) delete process.env.TASK_LANE_EFFORT_DIRECTIVE;
      else process.env.TASK_LANE_EFFORT_DIRECTIVE = prev;
    }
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

    // quick-opus55 thinking can never be switched off: explicit disables are floored to OPUS55_MIN_EFFORT (default `low`).
    const prevMin = process.env.OPUS55_MIN_EFFORT;
    try {
      delete process.env.OPUS55_MIN_EFFORT;
      const opts = { taskLaneEnabled: true };
      assert.equal(resolveModelSelection("quick-opus55", { thinking: { type: "disabled" } }, undefined, opts).selection.thinkingEffort, "low");
      assert.equal(resolveModelSelection("quick-opus55", { enable_thinking: false }, undefined, opts).selection.thinkingEffort, "low");
      assert.equal(resolveModelSelection("quick-opus55[effort=off]", {}, undefined, opts).selection.thinkingEffort, "low");
      assert.equal(resolveModelSelection("quick-opus55[effort=max]", {}, undefined, opts).selection.thinkingEffort, "max");
      process.env.OPUS55_MIN_EFFORT = "medium";
      assert.equal(resolveModelSelection("quick-opus55", { thinking: { type: "disabled" } }, undefined, opts).selection.thinkingEffort, "medium");
      process.env.OPUS55_MIN_EFFORT = "off";
      assert.equal(resolveModelSelection("quick-opus55", { thinking: { type: "disabled" } }, undefined, opts).selection.thinkingEffort, "off");
    } finally {
      if (prevMin === undefined) delete process.env.OPUS55_MIN_EFFORT;
      else process.env.OPUS55_MIN_EFFORT = prevMin;
    }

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
    // In-flight thread `a` was deferred-retired during invalidateByAccountKey; releasing it fires its retire callback.
    assert.equal(retired.length, 0);
    reg.releaseInflight(a.key, a.threadId);
    assert.equal(retired.length, 1);
    assert.equal(retired[0]!.threadId, a.threadId);
    assert.equal(retired[0]!.reason, "invalidated");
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
    assert.equal(retired.length, 2);
    assert.equal(retired[1]!.threadId, b.threadId);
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

  it("selectExpiredOrphanAnchorRunIds handles backing store/sessions rows (epoch seconds + deleted_at skip)", () => {
    const nowMs = Date.UTC(2026, 11, 5, 10, 0, 0);
    const oldSec = (nowMs - 45 * 60_000) / 1000;
    const freshSec = (nowMs - 5 * 60_000) / 1000;
    const rows = [
      // Eligible: gateway anchor, idle 45m, untracked, not deleted
      { id: `scheduled-${ANCHOR}--aaaa1111aaaa1111`, session_type: "task", updated_at: oldSec, deleted_at: null },
      // Skip: already soft-deleted
      { id: `scheduled-${ANCHOR}--bbbb2222bbbb2222`, session_type: "task", updated_at: oldSec, deleted_at: oldSec + 10 },
      // Skip: tracked active hot thread
      { id: `scheduled-${ANCHOR}--cccc3333cccc3333`, session_type: "task", updated_at: oldSec, deleted_at: null },
      // Skip: newer than 30m idle fence
      { id: `scheduled-${ANCHOR}--dddd4444dddd4444`, session_type: "task", updated_at: freshSec, deleted_at: null },
      // Skip: dead/other anchor (periodic sweeper strictly touches ONLY this gateway anchor)
      { id: "scheduled-task-dead9999--eeee5555", session_type: "task", updated_at: oldSec, deleted_at: null },
      // Skip: AWS built-in system agents & home
      { id: "scheduled-feed-agent--1234abcd", session_type: "task", updated_at: oldSec, deleted_at: null },
      { id: "scheduled-profile-synthesis-agent--5678ef01", session_type: "task", updated_at: oldSec, deleted_at: null },
      { id: "home", session_type: "main", updated_at: oldSec, deleted_at: null },
    ];
    const picked = selectExpiredOrphanAnchorRunIds(rows, ANCHOR, {
      minAgeMs: 30 * 60_000,
      now: nowMs,
      isTracked: (tid) => tid === `scheduled-${ANCHOR}--cccc3333cccc3333`,
    });
    assert.deepEqual(picked, [`scheduled-${ANCHOR}--aaaa1111aaaa1111`]);
  });

  it("selectStoreSessionTaskIdsForManualClear clears gateway + dead-anchor orphans while preserving user tasks and AWS built-ins", () => {
    const aliveUserTask = "task-user1234";
    const rows = [
      // Class A: gateway anchor thread (always included)
      { id: `scheduled-${ANCHOR}--1111222233334444`, session_type: "task", deleted_at: null },
      // Class B: dead-anchor orphan (parent task deleted earlier -> not in aliveScheduledAgentIds)
      { id: "scheduled-task-dead0001--6a049516", session_type: "task", deleted_at: null },
      // Exempt: already soft-deleted
      { id: "scheduled-task-dead0001--deleted9", session_type: "task", deleted_at: 1796454172.0 },
      // Exempt: still-alive user-owned scheduled task
      { id: `scheduled-${aliveUserTask}--aabbccdd`, session_type: "task", deleted_at: null },
      // Exempt: AWS built-in system agents
      { id: "scheduled-profile-synthesis-agent--b753fc45", session_type: "task", deleted_at: null },
      { id: "scheduled-profile-synthesis-agent", session_type: "task", deleted_at: null },
      { id: "scheduled-feed-agent--545dc19f", session_type: "task", deleted_at: null },
      // Exempt: home and blank main conversations (handled by session_list)
      { id: "home", session_type: "main", deleted_at: null },
      { id: "d21a4849-6323-45de-b781-ac4348e583c0", session_type: "main", deleted_at: null },
    ];

    const withAliveSet = selectStoreSessionTaskIdsForManualClear(rows, {
      gatewayAnchorIds: [ANCHOR],
      aliveScheduledAgentIds: new Set([ANCHOR, aliveUserTask]),
    });
    assert.deepEqual(withAliveSet, [
      `scheduled-${ANCHOR}--1111222233334444`,
      "scheduled-task-dead0001--6a049516",
    ]);

    // Safety fence: if listScheduledAgents failed (aliveScheduledAgentIds omitted), ONLY Class A is deleted
    const withoutAliveSet = selectStoreSessionTaskIdsForManualClear(rows, {
      gatewayAnchorIds: [ANCHOR],
    });
    assert.deepEqual(withoutAliveSet, [`scheduled-${ANCHOR}--1111222233334444`]);

    // Even when no gateway anchor exists yet, confirmed alive set still cleans dead-anchor orphans safely
    const noGatewayAnchor = selectStoreSessionTaskIdsForManualClear(rows, {
      gatewayAnchorIds: [],
      aliveScheduledAgentIds: new Set([aliveUserTask]),
    });
    assert.deepEqual(noGatewayAnchor, [
      `scheduled-${ANCHOR}--1111222233334444`,
      "scheduled-task-dead0001--6a049516",
    ]);
  });

  it("prompt polish: removes /workspace leak, separates workspace vs business API framing, disambiguates tools+json, and hides incremental OOB filename", () => {
    const wsTools = [
      { name: "Bash", description: "Run shell", inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
      { name: "Read", description: "Read file", inputSchema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } },
    ];
    const bizTools = [
      { name: "get_order_status", description: "Lookup order", inputSchema: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] } },
    ];

    assert.equal(hasLocalWorkspaceTools(wsTools), true);
    assert.equal(hasLocalWorkspaceTools(bizTools), false);

    const wsBridge = buildToolBridgePrompt(wsTools, "auto", { preferLocalToolsStrictly: false });
    assert.ok(!wsBridge.includes("/workspace"), "must not leak internal AWS /workspace path");
    assert.ok(!wsBridge.includes("Local scope note:"), "non-fast models must not carry redundant fastPriorityLine");
    assert.ok(wsBridge.includes("inspect them with the matching `<tool_call>` tools first"), "workspace auto mode must include proactive lookup nudge");

    const bizBridge = buildToolBridgePrompt(bizTools, "auto", { preferLocalToolsStrictly: true });
    assert.ok(!bizBridge.includes("/workspace"));
    assert.ok(!bizBridge.includes("Local scope note:"), "business API tools must never trigger repository/local scope note");
    assert.ok(!bizBridge.includes("Repository files"), "business API tools must not mention repository files");
    assert.ok(bizBridge.includes("external workflow script"), "business API tools must use neutral external workflow framing");

    // tools + response_format coexistence disambiguation
    const pipeOut = defaultPromptPipeline.run({
      rawSystemPrompt: "You are a support assistant.",
      structuredOutputPrompt: "## Structured JSON Output Requirement\nOutput a single valid JSON object.",
      toolBridgePrompt: bizBridge,
      sanitizeMode: "whitelist",
      hasActiveClientTools: true,
    });
    assert.ok(
      pipeOut.customPrompt?.includes("Tool coexistence rule:"),
      "PromptPipeline must disambiguate tools + structured JSON output coexistence",
    );

    // Incremental OOB must hide temp filename when client tools are active
    const incOob = buildOutOfBandContextPrompt("x".repeat(70_000), "conversation_context_abcd1234.txt", 3500, true, undefined, true);
    assert.ok(!incOob.includes("conversation_context_abcd1234.txt"), "incremental OOB with tools must not expose temp filename");
    assert.ok(incOob.includes("not a file on the user's local machine"));

    // Warm task tool index reminder must stay context-accurate and bounded
    const warmReminder = buildWarmTaskToolIndexReminder(wsTools);
    assert.ok(!warmReminder.includes("from the schema list above"), "warm reminder must not reference non-existent schema list above");
    assert.ok(warmReminder.includes("Bash") && warmReminder.includes("Read"));
    const manyTools = Array.from({ length: 180 }, (_, i) => ({
      name: `custom_mcp_tool_operation_number_${i}`,
      inputSchema: { type: "object" },
    }));
    const bounded = buildWarmTaskToolIndexReminder(manyTools);
    assert.ok(bounded.length <= 1550 && bounded.includes("more)"), `expected bounded warm reminder, got len=${bounded.length}`);
  });

  it("TaskLaneRegistry triggers periodic tool-spec refresh every N turns and immediate refresh after drift", () => {
    const reg = new TaskLaneRegistry();
    const base = {
      anchorAgentId: ANCHOR,
      conversationKey: "hdr_drift_test",
      scope: "s1",
      systemPromptHash: "sys1234",
      toolSignature: "Bash,Read",
      incognito: false,
      toolSpecEvery: 3,
    };

    // Turn 1 (cold): needs full spec
    const p1 = reg.plan({ ...base, priorAssistantTurns: 0 });
    assert.equal(p1.incremental, false);
    assert.equal(p1.needsToolSpecRefresh, true);
    reg.markCompleted(p1.key, p1.threadId, 0, ["h1"], p1.generation, base.toolSignature, undefined, p1.accountGeneration, {
      sentFullToolSpec: true,
      drifted: false,
    });
    reg.releaseInflight(p1.key, p1.threadId);

    // Turn 2 (warm, 1 turn since spec): compact reminder only
    const p2 = reg.plan({ ...base, priorAssistantTurns: 1, priorPrefixHash: "h1" });
    assert.equal(p2.incremental, true);
    assert.equal(p2.needsToolSpecRefresh, false);
    reg.markCompleted(p2.key, p2.threadId, 1, ["h2"], p2.generation, base.toolSignature, undefined, p2.accountGeneration, {
      sentFullToolSpec: false,
      drifted: false,
    });
    reg.releaseInflight(p2.key, p2.threadId);

    // Turn 3 (warm, 2 turns since spec): compact reminder, mark drifted=true on completion
    const p3 = reg.plan({ ...base, priorAssistantTurns: 2, priorPrefixHash: "h2" });
    assert.equal(p3.incremental, true);
    assert.equal(p3.needsToolSpecRefresh, false);
    reg.markCompleted(p3.key, p3.threadId, 2, ["h3"], p3.generation, base.toolSignature, undefined, p3.accountGeneration, {
      sentFullToolSpec: false,
      drifted: true,
    });
    reg.releaseInflight(p3.key, p3.threadId);

    // Turn 4 (warm): drifted=true forces full spec refresh even before periodic cadence!
    const p4 = reg.plan({ ...base, priorAssistantTurns: 3, priorPrefixHash: "h3" });
    assert.equal(p4.incremental, true);
    assert.equal(p4.needsToolSpecRefresh, true);
    reg.markCompleted(p4.key, p4.threadId, 3, ["h4"], p4.generation, base.toolSignature, undefined, p4.accountGeneration, {
      sentFullToolSpec: true,
      drifted: false,
    });
    reg.releaseInflight(p4.key, p4.threadId);

    // Turns 5, 6: compact; Turn 7 (3 turns since Turn 4 spec): periodic refresh fires!
    const p5 = reg.plan({ ...base, priorAssistantTurns: 4, priorPrefixHash: "h4" });
    assert.equal(p5.needsToolSpecRefresh, false);
    reg.markCompleted(p5.key, p5.threadId, 4, ["h5"], p5.generation, base.toolSignature, undefined, p5.accountGeneration, { sentFullToolSpec: false });
    reg.releaseInflight(p5.key, p5.threadId);

    const p6 = reg.plan({ ...base, priorAssistantTurns: 5, priorPrefixHash: "h5" });
    assert.equal(p6.needsToolSpecRefresh, false);
    reg.markCompleted(p6.key, p6.threadId, 5, ["h6"], p6.generation, base.toolSignature, undefined, p6.accountGeneration, { sentFullToolSpec: false });
    reg.releaseInflight(p6.key, p6.threadId);

    const p7 = reg.plan({ ...base, priorAssistantTurns: 6, priorPrefixHash: "h6" });
    assert.equal(p7.incremental, true);
    assert.equal(p7.needsToolSpecRefresh, true, "periodic refresh must fire when turnsSinceToolSpec >= toolSpecEvery");
    reg.releaseInflight(p7.key, p7.threadId);
  });

  it("stripped-system-prompt retry keeps the same key: next turn stays incremental and resyncs the full prompt once", () => {
    for (const toolSignature of ["Bash,Read", ""]) {
      const reg = new TaskLaneRegistry();
      const base = {
        anchorAgentId: ANCHOR,
        conversationKey: `hdr_strip_resync_${toolSignature || "notools"}`,
        scope: "s1",
        systemPromptHash: "sysStable",
        toolSignature,
        incognito: false,
        toolSpecEvery: 0,
      };
      // Hijack retry: forced cold replay that sent a stripped system prompt => completes with drifted=true.
      const p1 = reg.plan({ ...base, priorAssistantTurns: 5, priorPrefixHash: "h5", forceColdReplay: true });
      assert.equal(p1.incremental, false);
      assert.ok(
        reg.markCompleted(p1.key, p1.threadId, 5, ["h6"], p1.generation, toolSignature, undefined, p1.accountGeneration, {
          sentFullToolSpec: true,
          drifted: true,
        }),
      );
      reg.releaseInflight(p1.key, p1.threadId);

      // Next turn (same client system prompt => same key): must stay incremental, no `noState` cold replay.
      const p2 = reg.plan({ ...base, priorAssistantTurns: 6, priorPrefixHash: "h6" });
      assert.equal(p2.key, p1.key, "thread key must not change after a stripped retry");
      assert.equal(p2.incremental, true, `expected warm continuation (tools=${toolSignature || "none"})`);
      assert.equal(p2.threadId, p1.threadId);
      assert.equal(p2.needsToolSpecRefresh, true);
      assert.equal(p2.driftResync, true, "drifted thread must request a one-time full prompt resync");
      reg.markCompleted(p2.key, p2.threadId, 6, ["h7"], p2.generation, toolSignature, undefined, p2.accountGeneration, {
        sentFullToolSpec: true,
        drifted: false,
      });
      reg.releaseInflight(p2.key, p2.threadId);

      // After the resync the flag clears.
      const p3 = reg.plan({ ...base, priorAssistantTurns: 7, priorPrefixHash: "h7" });
      assert.equal(p3.incremental, true);
      assert.equal(p3.driftResync, undefined);
      reg.releaseInflight(p3.key, p3.threadId);
    }
  });

  it("warm reminder includes local-machine scope for workspace tools only, and /v1/admin/prompts + /v1/admin/settings persist & render live overrides", async () => {
    const wsTools = [
      { name: "Bash", description: "Run shell", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
      { name: "Read", description: "Read file", inputSchema: { type: "object", properties: { file_path: { type: "string" } } } },
    ];
    const bizTools = [
      { name: "get_order_status", description: "Lookup order", inputSchema: { type: "object", properties: { order_id: { type: "string" } } } },
    ];

    const warmWs = buildWarmTaskToolIndexReminder(wsTools);
    assert.ok(warmWs.includes("My project files, folders, and commands are on my local machine"), "workspace warm reminder must anchor local-machine scope in first person");
    const warmBiz = buildWarmTaskToolIndexReminder(bizTools);
    assert.ok(!warmBiz.includes("My project files, folders, and commands"), "business warm reminder must stay domain-neutral");

    // Verify proactiveWorkspaceTools & extraNote flags in buildToolBridgePrompt
    const noProactive = buildToolBridgePrompt(wsTools, "auto", { proactiveWorkspaceTools: false, extraNote: "Prefer concise Chinese." });
    assert.ok(!noProactive.includes("inspect them with the matching `<tool_call>` tools first"));
    assert.ok(noProactive.includes("Prefer concise Chinese."));

    // End-to-end HTTP test for GET /v1/admin/prompts + POST /v1/admin/settings persistence
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "q2a-prompts-ui-"));
    const adminPass = "PromptUiTestPass_2026!";
    const gw = createGatewayServer({
      config: loadConfigFromEnv({
        HOST: "127.0.0.1",
        PORT: "0",
        DATA_DIR: tmpDir,
        GATEWAY_TOKEN: "sk-prompt-ui-test-1234567890",
        ADMIN_PASSWORD: adminPass,
      }),
    });
    await new Promise<void>((r) => gw.server.listen(0, "127.0.0.1", r));
    const port = (gw.server.address() as net.AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const loginRes = await fetch(`${base}/v1/admin/login`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-console-csrf": "1" },
        body: JSON.stringify({ password: adminPass }),
      });
      const { token } = (await loginRes.json()) as { token: string };
      const headers = { "content-type": "application/json", authorization: `Bearer ${token}`, "x-console-csrf": "1" };

      // 1) Update all 4 new prompt strategy settings
      const saveRes = await fetch(`${base}/v1/admin/settings`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          taskLaneAnchorPrompt: "Custom anchor prompt with <tool_call> support. Reply OK on schedule.",
          taskLaneToolSpecEvery: 4,
          proactiveWorkspaceTools: false,
          toolBridgeExtraNote: "Prefer short final replies.",
        }),
      });
      assert.equal(saveRes.status, 200);
      const saved = (await saveRes.json()) as { settings: Record<string, unknown> };
      assert.equal(saved.settings.taskLaneToolSpecEvery, 4);
      assert.equal(saved.settings.proactiveWorkspaceTools, false);
      assert.equal(saved.settings.toolBridgeExtraNote, "Prefer short final replies.");
      assert.equal(
        saved.settings.taskLaneAnchorPromptBaseHash,
        saved.settings.defaultTaskLaneAnchorPromptHash,
        "saving a custom anchor prompt must record the current built-in default hash",
      );

      // 1b) Simulate older version BaseHash mismatch -> acknowledgePromptUpdate dismisses notice without touching custom text
      const staleRes = await fetch(`${base}/v1/admin/settings`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          customAgentPrompt: "My bespoke agent instruction.",
          customAgentPromptBaseHash: "deadbeef",
        }),
      });
      const staleJson = (await staleRes.json()) as { settings: Record<string, unknown> };
      assert.equal(staleJson.settings.customAgentPromptBaseHash, "deadbeef");
      assert.notEqual(staleJson.settings.customAgentPromptBaseHash, staleJson.settings.defaultCustomAgentPromptHash);

      const ackRes = await fetch(`${base}/v1/admin/settings`, {
        method: "POST",
        headers,
        body: JSON.stringify({ acknowledgePromptUpdate: "agent" }),
      });
      const ackJson = (await ackRes.json()) as { settings: Record<string, unknown> };
      assert.equal(ackJson.settings.customAgentPrompt, "My bespoke agent instruction.");
      assert.equal(
        ackJson.settings.customAgentPromptBaseHash,
        ackJson.settings.defaultCustomAgentPromptHash,
        "acknowledging update must align BaseHash with current default while keeping custom text",
      );

      // Clearing custom prompt clears its BaseHash cleanly
      const clearRes = await fetch(`${base}/v1/admin/settings`, {
        method: "POST",
        headers,
        body: JSON.stringify({ customAgentPrompt: "" }),
      });
      const clearJson = (await clearRes.json()) as { settings: Record<string, unknown> };
      assert.equal(clearJson.settings.customAgentPrompt, undefined);
      assert.equal(clearJson.settings.customAgentPromptBaseHash, undefined);

      // 2) Inspect GET /v1/admin/prompts reflects live custom values & renders live tool bridge
      const inspRes = await fetch(`${base}/v1/admin/prompts`, { headers });
      assert.equal(inspRes.status, 200);
      const insp = (await inspRes.json()) as { ok: boolean; items: Array<{ id: string; customized?: boolean; text: string; bytes: number }> };
      assert.equal(insp.ok, true);
      assert.ok(insp.items.length >= 9);
      const anchorItem = insp.items.find((i) => i.id === "task_anchor");
      assert.equal(anchorItem?.customized, true);
      assert.ok(anchorItem?.text.includes("Custom anchor prompt"));
      const wsBridgeItem = insp.items.find((i) => i.id === "tool_bridge_workspace");
      assert.ok(wsBridgeItem?.text.includes("Prefer short final replies."), "live inspector must reflect extraNote");
      assert.ok(!wsBridgeItem?.text.includes("inspect them with the matching `<tool_call>` tools first"), "live inspector must reflect proactiveWorkspaceTools=false");
      const warmItem = insp.items.find((i) => i.id === "warm_task_reminder");
      assert.ok(warmItem?.text.includes("My project files, folders, and commands are on my local machine"));
    } finally {
      await gw.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
