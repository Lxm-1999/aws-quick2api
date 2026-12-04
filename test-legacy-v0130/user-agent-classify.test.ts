import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyClient } from "../src/utils/user-agent.js";

describe("classifyClient", () => {
  it("labels the real ZCode User-Agent as ZCode instead of the generic AI SDK bucket", () => {
    assert.equal(
      classifyClient("ZCode/4.1.2 ai/6.0.193 ai-sdk/provider-utils/4.0.27 runtime/node.js/24"),
      "ZCode",
    );
  });

  it("keeps plain ai-sdk clients in the AI SDK bucket", () => {
    assert.equal(classifyClient("ai/6.0.193 ai-sdk/provider-utils/4.0.27 runtime/node.js/24"), "AI SDK");
  });

  it("does not change classification of other known clients", () => {
    assert.equal(classifyClient(""), "unknown");
    assert.equal(classifyClient("claude-cli/2.0.1 (external, cli)"), "Claude Code");
    assert.equal(classifyClient("Kilo-Code/4.0"), "Kilo");
    assert.equal(classifyClient("curl/8.4.0"), "curl");
    assert.equal(classifyClient("Mozilla/5.0"), "Browser");
  });

  it("only matches ZCode at the start of the header, not as a substring", () => {
    assert.notEqual(classifyClient("SomeTool/1.0 mentions zcode/9 in passing ai-sdk/1"), "ZCode");
  });
});
