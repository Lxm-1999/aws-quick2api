import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { jsonStringUtf8Bytes, MAX_INLINE_CUSTOM_PROMPT_BYTES, splitPromptIntoSafeChunks } from "../src/core/media-utils.js";
import {
  applyMaxEffortDirective,
  buildTaskLaneEffortDirective,
  isMaxEffortDirectiveEnabled,
} from "../src/core/task-lane.js";

const MAX_DIRECTIVE = buildTaskLaneEffortDirective("max");

describe("plain-lane max effort directive", () => {
  const saved = process.env.MAX_EFFORT_DIRECTIVE;
  afterEach(() => {
    if (saved === undefined) delete process.env.MAX_EFFORT_DIRECTIVE;
    else process.env.MAX_EFFORT_DIRECTIVE = saved;
  });

  it("is enabled by default", () => {
    delete process.env.MAX_EFFORT_DIRECTIVE;
    assert.equal(isMaxEffortDirectiveEnabled(), true);
  });

  it("uses the max directive alone when custom_prompt is empty", () => {
    delete process.env.MAX_EFFORT_DIRECTIVE;
    assert.ok(MAX_DIRECTIVE.length > 0);
    assert.equal(applyMaxEffortDirective(null, "max"), MAX_DIRECTIVE);
    assert.equal(applyMaxEffortDirective("   ", "max"), MAX_DIRECTIVE);
  });

  it("appends the max directive at the tail of an existing custom_prompt", () => {
    delete process.env.MAX_EFFORT_DIRECTIVE;
    const base = "client system prompt\n## Tool Schemas (JSON)\n[]";
    const out = applyMaxEffortDirective(base, "max");
    assert.equal(out, `${base}\n\n${MAX_DIRECTIVE}`);
    assert.ok(out!.startsWith(base));
    assert.ok(out!.endsWith(MAX_DIRECTIVE));
  });

  it("is idempotent (never appends the directive twice)", () => {
    delete process.env.MAX_EFFORT_DIRECTIVE;
    const once = applyMaxEffortDirective("base", "max");
    assert.equal(applyMaxEffortDirective(once, "max"), once);
  });

  it("leaves off/low/medium/high/unknown tiers untouched", () => {
    delete process.env.MAX_EFFORT_DIRECTIVE;
    for (const effort of ["off", "low", "medium", "high", undefined, "bogus"]) {
      assert.equal(applyMaxEffortDirective(null, effort), null);
      assert.equal(applyMaxEffortDirective("base", effort), "base");
    }
  });

  it("MAX_EFFORT_DIRECTIVE=false restores the previous behavior", () => {
    process.env.MAX_EFFORT_DIRECTIVE = "false";
    assert.equal(isMaxEffortDirectiveEnabled(), false);
    assert.equal(applyMaxEffortDirective(null, "max"), null);
    assert.equal(applyMaxEffortDirective("base", "max"), "base");
    process.env.MAX_EFFORT_DIRECTIVE = " FALSE ";
    assert.equal(applyMaxEffortDirective("base", "max"), "base");
  });

  it("keeps the directive inside native custom_prompt when an oversized prompt is split", () => {
    delete process.env.MAX_EFFORT_DIRECTIVE;
    const filler = Array.from({ length: 2000 }, (_, i) => `client system prompt filler line ${i}`).join("\n");
    const custom = applyMaxEffortDirective(filler, "max")!;
    assert.ok(jsonStringUtf8Bytes(custom) > MAX_INLINE_CUSTOM_PROMPT_BYTES);
    const { chunks, effectiveCustomPrompt } = splitPromptIntoSafeChunks("user latest request", custom);
    assert.ok(effectiveCustomPrompt, "custom_prompt must survive splitting");
    assert.ok(effectiveCustomPrompt!.endsWith(MAX_DIRECTIVE), "directive must stay at the custom_prompt tail");
    assert.ok(!chunks.join("\n").includes(MAX_DIRECTIVE), "directive must not spill into user_message chunks");
  });
});
