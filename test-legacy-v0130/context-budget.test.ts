import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  planContextBudget,
  describeBudget,
  CUSTOM_PROMPT_BUDGET_BYTES,
  MIN_TOOL_SCHEMA_BYTES,
} from "../src/core/context-budget.js";

/**
 * One request budget, shared by every consumer.
 *
 * These assertions pin the INVARIANTS that made the old arrangement fail: six modules each held a
 * private constant (16K result, 24K feedback, 8K memory, 24K fallback, 44K prompt, 1.2M compaction
 * trigger) and none of them knew what the others reserved. A single tool round could therefore
 * exceed the space the memory block had already claimed, and nothing detected it.
 */
describe("context budget", () => {
  it("keeps every consumer inside the custom_prompt slot", () => {
    const b = planContextBudget({ systemPromptBytes: 7_600 });
    assert.equal(b.customPromptBytes, CUSTOM_PROMPT_BUDGET_BYTES);
    // system + schemas must fit: schemas take what is left after the system prompt.
    assert.ok(
      b.systemPromptBytes + b.toolSchemaBytes <= CUSTOM_PROMPT_BUDGET_BYTES,
      `system ${b.systemPromptBytes} + schemas ${b.toolSchemaBytes} must fit in ${CUSTOM_PROMPT_BUDGET_BYTES}`,
    );
  });

  it("never starves the tool schemas, even with a huge system prompt", () => {
    // A prompt that overflows the slot must not reduce schemas to bare names: that made the model
    // refuse to call tools at all (measured: 90KB prompt -> 2KB budget -> 70 tools -> no calls).
    const b = planContextBudget({ systemPromptBytes: 200_000 });
    assert.ok(b.toolSchemaBytes >= MIN_TOOL_SCHEMA_BYTES, `schemas must keep a floor, got ${b.toolSchemaBytes}`);
  });

  it("keeps a single tool result inside one round", () => {
    // A result larger than the round cap would be dropped by the round's own budget, so the model
    // would see the call but never its output.
    const b = planContextBudget({});
    assert.ok(
      b.toolResultChars < b.toolFeedbackChars,
      `result cap ${b.toolResultChars} must be below round cap ${b.toolFeedbackChars}`,
    );
  });

  it("honours explicit overrides and clamps them to a usable minimum", () => {
    const b = planContextBudget({ memoryBlockChars: 20_000, toolFeedbackChars: 40_000, auxInputChars: 60_000 });
    assert.equal(b.memoryBlockChars, 20_000);
    assert.equal(b.toolFeedbackChars, 40_000);
    assert.equal(b.auxInputChars, 60_000);

    // Absurdly small values are raised to the floor rather than producing a useless block.
    const tiny = planContextBudget({ memoryBlockChars: 1, toolFeedbackChars: 1 });
    assert.ok(tiny.memoryBlockChars >= 500, `memory floor, got ${tiny.memoryBlockChars}`);
    assert.ok(tiny.toolFeedbackChars >= 1_000, `feedback floor, got ${tiny.toolFeedbackChars}`);
  });

  it("descends deterministically: bigger system prompt never grows the schema share", () => {
    let previous = Number.POSITIVE_INFINITY;
    for (const bytes of [0, 4_000, 8_000, 16_000, 30_000, 44_000, 60_000]) {
      const b = planContextBudget({ systemPromptBytes: bytes });
      assert.ok(b.toolSchemaBytes <= previous, `schemas must not grow as the prompt grows (at ${bytes})`);
      previous = b.toolSchemaBytes;
    }
  });

  it("summarises the whole allocation in one log line", () => {
    const line = describeBudget(planContextBudget({ systemPromptBytes: 8_000 }));
    for (const key of ["custom_prompt", "schemas", "transcript", "memory", "feedback", "result", "aux"]) {
      assert.ok(line.includes(key), `summary must mention ${key}: ${line}`);
    }
  });
});

describe("compaction is a backstop, not a routine step", () => {
  it("never fires at sizes upstream accepts without complaint", () => {
    // Measured end to end: a 4.87MB history completed in 17s and a 9.74MB history in 16s, both
    // answering correctly through segmented frames. Compacting at those sizes would delete context the
    // upstream would have taken, so the trigger must sit above anything a real session reaches.
    const b = planContextBudget({ systemPromptBytes: 8_000 });
    assert.ok(
      b.compactionTriggerChars >= 1_200_000,
      `trigger ${b.compactionTriggerChars} must stay above the measured-safe range`,
    );
    assert.ok(
      b.compactionTriggerChars > b.transcriptChars * 2,
      "the trigger must be well above the comfort margin, or the compactor becomes routine",
    );
  });

  it("still bounds a pathological session", () => {
    const b = planContextBudget({});
    assert.ok(Number.isFinite(b.compactionTriggerChars), "the backstop must actually exist");
  });
});
