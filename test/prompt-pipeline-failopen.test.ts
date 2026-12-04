import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_PROMPT_STAGE_TIMEOUT_MS,
  PromptPipeline,
} from "../src/core/prompt-pipeline.js";

const baseRun = { rawSystemPrompt: "base", sanitizeMode: "false" as const, hasActiveClientTools: false };

test("enhancement stage throw is traced, rolled back and skipped (fail-open)", async () => {
  const p = new PromptPipeline();
  p.registerStage({
    name: "good_before",
    phase: "pre_sanitize",
    enabled: () => true,
    apply: (ctx) => { ctx.sysText += " [before]"; },
  });
  p.registerStage({
    name: "bad_enhancement",
    phase: "sanitize",
    enabled: () => true,
    apply: (ctx) => {
      ctx.sysText += " [partial-writes-must-rollback]";
      throw new Error("boom");
    },
  });
  p.registerStage({
    name: "good_after",
    phase: "budget",
    enabled: () => true,
    apply: (ctx) => { ctx.sysText += " [after]"; },
  });

  const out = p.run(baseRun);
  assert.equal(out.customPrompt, "base [before] [after]");
  assert.deepEqual(out.appliedStages, ["good_before", "good_after"]);
  assert.equal(out.stageFailures.length, 1);
  assert.deepEqual(
    { stage: out.stageFailures[0]!.stage, policy: out.stageFailures[0]!.policy, reason: out.stageFailures[0]!.reason },
    { stage: "bad_enhancement", policy: "enhancement", reason: "threw" },
  );
  assert.match(out.stageFailures[0]!.message, /boom/);
});

test("safety stage throw aborts the pipeline (fail-closed)", async () => {
  const p = new PromptPipeline();
  p.registerStage({
    name: "guard",
    phase: "sanitize",
    failurePolicy: "safety",
    enabled: () => true,
    apply: () => { throw new Error("unsafe input"); },
  });
  assert.throws(() => p.run(baseRun), /safety stage 'guard' failed: unsafe input/);
});

test("stage rollback restores compactionEvent on failure", async () => {
  const p = new PromptPipeline();
  p.registerStage({
    name: "sets_compaction_then_throws",
    phase: "sanitize",
    enabled: () => true,
    apply: (ctx) => {
      ctx.compactionEvent = { reason: "single_frame_budget", beforeBytes: 100, afterBytes: 50 };
      throw new Error("nope");
    },
  });
  const out = p.run(baseRun);
  assert.equal(out.compactionEvent, undefined);
  assert.equal(out.stageFailures[0]!.reason, "threw");
});

test("slow stage recorded as timeout, not applied; safety slow stage aborts", async () => {
  const p = new PromptPipeline(undefined, { stageTimeoutMs: 1 });
  p.registerStage({
    name: "slow",
    phase: "sanitize",
    enabled: () => true,
    apply: (ctx) => {
      const until = Date.now() + 5;
      while (Date.now() < until) { /* simulate slow synchronous work */ }
      ctx.sysText += " [slow-change]";
    },
  });
  const out = p.run(baseRun);
  assert.equal(out.customPrompt, "base");
  assert.equal(out.stageFailures[0]!.reason, "timeout");
  assert.ok(out.stageFailures[0]!.durationMs >= 1);

  const safety = new PromptPipeline(undefined, { stageTimeoutMs: 1 });
  safety.registerStage({
    name: "slow_safety",
    phase: "sanitize",
    failurePolicy: "safety",
    enabled: () => true,
    apply: () => {
      const until = Date.now() + 5;
      while (Date.now() < until) { /* simulate slow synchronous work */ }
    },
  });
  assert.throws(() => safety.run(baseRun), /safety stage 'slow_safety' timed out/);
});

test("default pipeline uses enhancement policy and exposes default timeout", async () => {
  assert.equal(DEFAULT_PROMPT_STAGE_TIMEOUT_MS, 50);
  const { defaultPromptPipeline } = await import("../src/core/prompt-pipeline.js");
  const out = defaultPromptPipeline.run({ rawSystemPrompt: "hello", sanitizeMode: "false", hasActiveClientTools: false });
  assert.deepEqual(out.stageFailures, []);
  assert.equal(out.customPrompt, "hello");
});
