import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findMissingRequiredArgs } from "../src/core/tool-bridge/required-args.js";
import { StreamingToolCallFilter } from "../src/core/tool-bridge/stream-filter.js";

const writeSchema = {
  type: "object",
  properties: { file_path: { type: "string" }, content: { type: "string" } },
  required: ["file_path", "content"],
};

describe("findMissingRequiredArgs", () => {
  it("reports absent required keys", () => {
    assert.deepEqual(findMissingRequiredArgs(writeSchema, { file_path: "x" }), ["content"]);
    assert.deepEqual(findMissingRequiredArgs(writeSchema, {}), ["file_path", "content"]);
  });

  it("passes complete args and schemas without required", () => {
    assert.deepEqual(findMissingRequiredArgs(writeSchema, { file_path: "x", content: "" }), []);
    assert.deepEqual(findMissingRequiredArgs({ type: "object" }, {}), []);
    assert.deepEqual(findMissingRequiredArgs(undefined, {}), []);
    assert.deepEqual(findMissingRequiredArgs({ required: "content" }, {}), []);
  });

  it("detects auto-closed truncated stream call missing required fields", () => {
    const f = new StreamingToolCallFilter(new Set(["Write"]));
    f.feedIncremental('<tool_call>{"name":"Write","arguments":{"file_path":"app.ts"');
    const flushed = f.flushIncremental();
    assert.equal(flushed.truncated, true);
    assert.notEqual(flushed.truncatedMidString, true);
    const end = flushed.events.find((e) => e.kind === "tool_call_end");
    assert.ok(end && end.kind === "tool_call_end");
    assert.deepEqual(findMissingRequiredArgs(writeSchema, end.call.argsObject), ["content"]);
  });
});
