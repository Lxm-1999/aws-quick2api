import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyClient, isSideCallUserAgent } from "../src/utils/user-agent.js";

describe("isSideCallUserAgent", () => {
  it("flags ZCode sub-agent forks that carry an ai/<ver> token", () => {
    assert.equal(
      isSideCallUserAgent("ZCode/4.1.2 ai/6.0.193 ai-sdk/provider-utils/4.0.27 runtime/node.js/24"),
      true,
    );
  });

  it("does not flag the ZCode main line", () => {
    assert.equal(isSideCallUserAgent("ZCode/4.1.2 ai-sdk/provider-utils/4.0.27 runtime/node.js/24"), false);
  });

  it("does not flag other clients or an empty UA", () => {
    assert.equal(isSideCallUserAgent(""), false);
    assert.equal(isSideCallUserAgent("claude-cli/2.0.1 (external, cli)"), false);
    assert.equal(isSideCallUserAgent("openai-node/4.0 ai/6.0.1"), false);
  });

  it("still classifies side calls as ZCode for the console", () => {
    assert.equal(classifyClient("ZCode/4.1.2 ai/6.0.193 ai-sdk/provider-utils/4.0.27"), "ZCode");
  });
});
