import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildMaxEffortDirectiveWithoutTools,
  buildTaskLaneEffortDirective,
  resolveTaskLaneEffortDirective,
} from "../src/core/task-lane.js";

const PLAIN_MAX = buildTaskLaneEffortDirective("max");
const TOOL_FREE_MAX = buildMaxEffortDirectiveWithoutTools();
const NO_TOOLS_NOTE =
  "Response preference: Please do not call run_python, shell, code execution, file, or workspace listing tools; answer directly in text.";

describe("task-lane effort directive resolution", () => {
  it("max without active client tools uses the tool-free directive", () => {
    const out = resolveTaskLaneEffortDirective("max", { hasActiveClientTools: false, customPrompt: null });
    assert.equal(out, TOOL_FREE_MAX);
    assert.notEqual(out, PLAIN_MAX);
    assert.ok(!out.includes("穷举手算"));
  });

  it("max with active client tools keeps the plain directive", () => {
    const out = resolveTaskLaneEffortDirective("max", { hasActiveClientTools: true, customPrompt: "client prompt" });
    assert.equal(out, PLAIN_MAX);
  });

  it("max with active client tools but a no-cloud-tools note still uses the tool-free directive", () => {
    const out = resolveTaskLaneEffortDirective("max", { hasActiveClientTools: true, customPrompt: NO_TOOLS_NOTE });
    assert.equal(out, TOOL_FREE_MAX);
  });

  it("other tiers are unchanged regardless of tool state", () => {
    for (const effort of ["low", "medium", "high"]) {
      for (const hasActiveClientTools of [true, false]) {
        assert.equal(
          resolveTaskLaneEffortDirective(effort, { hasActiveClientTools, customPrompt: NO_TOOLS_NOTE }),
          buildTaskLaneEffortDirective(effort),
        );
      }
    }
  });

  it("off / unknown tiers add nothing", () => {
    for (const effort of ["off", "bogus", undefined]) {
      assert.equal(resolveTaskLaneEffortDirective(effort, { hasActiveClientTools: false, customPrompt: null }), "");
    }
  });
});
