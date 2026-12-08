import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { applySelectionRetryOverrides } from "../src/core/engine/turn-preparation.js";
import type { ModelSelection } from "../src/aws-quick/types.js";

const sel = (over: Partial<ModelSelection>): ModelSelection =>
  ({ model: "quick-opus55", agentMode: "smart", thinkingEffort: "high", ...over }) as ModelSelection;

describe("thinking_only_retry effort step-down", () => {
  it("steps an implicit (gateway-defaulted) effort down; thinking stays on", () => {
    const out1 = applySelectionRetryOverrides(sel({}), { stepDownThinkingEffort: "medium" });
    assert.equal(out1.thinkingEffort, "medium");
    const out2 = applySelectionRetryOverrides(sel({}), { stepDownThinkingEffort: "low" });
    assert.equal(out2.thinkingEffort, "low");
  });

  it("also steps down a pinned effort (e.g. `claude-opus-5-5-high`), since repeating it fails the same way", () => {
    const out1 = applySelectionRetryOverrides(sel({ explicitThinkingEffort: true }), { stepDownThinkingEffort: "medium" });
    assert.equal(out1.thinkingEffort, "medium");
    const out2 = applySelectionRetryOverrides(sel({ explicitThinkingEffort: true }), { stepDownThinkingEffort: "low" });
    assert.equal(out2.thinkingEffort, "low");
  });

  it("does not turn thinking on when it is off, and ignores fast mode", () => {
    const off = applySelectionRetryOverrides(sel({ thinkingEffort: "off" }), { stepDownThinkingEffort: "low" });
    assert.equal(off.thinkingEffort, "off");
    const fast = applySelectionRetryOverrides(sel({ agentMode: "fast", thinkingEffort: "high" }), {
      stepDownThinkingEffort: "low",
    });
    assert.equal(fast.thinkingEffort, "high");
  });

  it("only steps down, never up: low stays low and medium stays medium", () => {
    const low = applySelectionRetryOverrides(sel({ thinkingEffort: "low" }), { stepDownThinkingEffort: "medium" });
    assert.equal(low.thinkingEffort, "low");
    const mediumSame = applySelectionRetryOverrides(sel({ thinkingEffort: "medium" }), {
      stepDownThinkingEffort: "medium",
    });
    assert.equal(mediumSame.thinkingEffort, "medium");
    const mediumToLow = applySelectionRetryOverrides(sel({ thinkingEffort: "medium" }), {
      stepDownThinkingEffort: "low",
    });
    assert.equal(mediumToLow.thinkingEffort, "low");
  });

  it("is a no-op without the option", () => {
    const out = applySelectionRetryOverrides(sel({}), {});
    assert.equal(out.thinkingEffort, "high");
  });
});
