import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyToolCallParseFailure,
  logToolCallParseFailure,
  resetToolCallParseLogForTests,
} from "../src/core/tool-bridge/parse-failure-log.js";

function captureWarn(fn: () => void): string[] {
  const lines: string[] = [];
  const orig = console.warn;
  console.warn = (...a: unknown[]) => {
    lines.push(a.map(String).join(" "));
  };
  try {
    fn();
  } finally {
    console.warn = orig;
  }
  return lines.filter((l) => l.includes("tool_call_parse_failed"));
}

describe("tool_call_parse_failed event", () => {
  it("classifies failures", () => {
    assert.equal(classifyToolCallParseFailure(null), "bad_json");
    assert.equal(classifyToolCallParseFailure({ arguments: {} }), "missing_name");
    assert.equal(classifyToolCallParseFailure({ name: "Nope" }, false), "undeclared_name");
    assert.equal(classifyToolCallParseFailure({ name: "Bash", arguments: 3 }), "args_not_object");
    assert.equal(classifyToolCallParseFailure({ name: "Bash", arguments: {} }, true), "rejected_by_normalizer");
  });

  it("logs once per distinct block and never logs the body", () => {
    resetToolCallParseLogForTests();
    const body = '{"name":"Write","arguments":{"content":"BODY_MARKER_123"';
    const lines = captureWarn(() => {
      logToolCallParseFailure("batch", body, null);
      logToolCallParseFailure("stream", body, null);
      logToolCallParseFailure("stream", '{"name":"Bad Name<x>"}', { name: "Bad Name<x>" }, false);
    });
    assert.equal(lines.length, 2);
    assert.ok(!lines.join("\n").includes("BODY_MARKER_123"));
    const second = JSON.parse(lines[1]!);
    assert.equal(second.reason, "undeclared_name");
    assert.equal(second.tool, "Bad_Name_x_");
  });

  it("TOOL_CALL_PARSE_LOG=false silences it", () => {
    resetToolCallParseLogForTests();
    const prev = process.env.TOOL_CALL_PARSE_LOG;
    process.env.TOOL_CALL_PARSE_LOG = "false";
    try {
      assert.equal(captureWarn(() => logToolCallParseFailure("batch", "{", null)).length, 0);
    } finally {
      if (prev === undefined) delete process.env.TOOL_CALL_PARSE_LOG;
      else process.env.TOOL_CALL_PARSE_LOG = prev;
    }
  });
});
