import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GATEWAY_POWERSHELL_TOOL_NAME } from "../src/core/gateway-powershell.js";
import { applyTransientFastRetryHint } from "../src/core/prompt-pipeline.js";
import { resolveTaskLaneInlinePrompt } from "../src/core/task-lane.js";
import {
  buildFastClientToolPromptReminder,
  buildGatewayRunToolsLine,
  buildToolBridgePrompt,
  isLikelyCloudToolHijackReply,
} from "../src/core/tool-bridge.js";
import type { NormalizedTool } from "../src/core/types.js";
import { isLikelySoftRefusal } from "../src/core/upstream-errors.js";

const clientTools: NormalizedTool[] = [
  { name: "Read", description: "Read a local file", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
  { name: "Bash", description: "Run a local shell command", inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
];
const GATEWAY_RUN = [GATEWAY_POWERSHELL_TOOL_NAME, "folder_list"];
const FULL_PROMPT = "Output format preference: FULL BRIDGE PROMPT (schemas, choice rule, roster)";

const warm = (overrides: Partial<Parameters<typeof resolveTaskLaneInlinePrompt>[0]> = {}) =>
  resolveTaskLaneInlinePrompt({
    customPrompt: FULL_PROMPT,
    incremental: true,
    toolSignatureUnchanged: true,
    hasActiveClientTools: true,
    tools: clientTools,
    ...overrides,
  });

describe("gateway-run tool roster survives warm task-lane turns", () => {
  it("cold turn and changed-tool warm turn still carry the full bridge prompt", () => {
    assert.deepEqual(warm({ incremental: false }), {
      customPrompt: FULL_PROMPT,
      inlineCustomPromptMode: "caller_context",
    });
    assert.deepEqual(warm({ toolSignatureUnchanged: false }), {
      customPrompt: FULL_PROMPT,
      inlineCustomPromptMode: "caller_context",
    });
  });

  it("warm turn with an unchanged tool list downgrades to the compact reminder AND repeats the gateway-run roster", () => {
    const res = warm({ gatewayRunTools: GATEWAY_RUN });
    assert.equal(res.inlineCustomPromptMode, "raw");
    assert.ok(res.customPrompt);
    assert.ok(!res.customPrompt.includes("FULL BRIDGE PROMPT"), "warm turn must not resend the full schema block");
    assert.ok(res.customPrompt.includes("Client tool formatting note"), "format reminder must still be there");
    const roster = buildGatewayRunToolsLine(GATEWAY_RUN);
    assert.ok(roster.includes(`${GATEWAY_POWERSHELL_TOOL_NAME}, folder_list`));
    assert.ok(res.customPrompt.includes(roster), "warm reminder must name the tools the gateway executes");
  });

  it("roster line is byte-identical to the one in the full bridge prompt", () => {
    const full = buildToolBridgePrompt(clientTools, "auto", { gatewayRunTools: GATEWAY_RUN });
    const roster = buildGatewayRunToolsLine(GATEWAY_RUN);
    assert.ok(full.includes(roster), "full prompt announces the roster");
    assert.ok(warm({ gatewayRunTools: GATEWAY_RUN }).customPrompt?.includes(roster), "warm reminder announces the same line");
  });

  it("without gateway-run tools the warm reminder is exactly the legacy text (no behavior change)", () => {
    const legacy = buildFastClientToolPromptReminder(clientTools);
    assert.ok(!legacy.includes("Gateway-executed tools"));
    assert.equal(warm().customPrompt, legacy);
    assert.equal(warm({ gatewayRunTools: [] }).customPrompt, legacy);
    assert.equal(buildGatewayRunToolsLine(undefined), "");
    assert.equal(buildGatewayRunToolsLine([]), "");
  });

  it("no client tools / injection switch off => nothing is sent, roster included", () => {
    assert.deepEqual(warm({ hasActiveClientTools: false, gatewayRunTools: GATEWAY_RUN }), { customPrompt: null });
    assert.deepEqual(warm({ customPrompt: "", gatewayRunTools: GATEWAY_RUN }), { customPrompt: null });
    assert.deepEqual(warm({ customPrompt: null, gatewayRunTools: GATEWAY_RUN }), { customPrompt: null });
  });

  it("warm reminder with the roster does not self-trigger the refusal / hijack detectors", () => {
    const text = warm({ gatewayRunTools: GATEWAY_RUN }).customPrompt ?? "";
    assert.ok(text.length > 0);
    assert.equal(isLikelySoftRefusal(text), false);
    assert.equal(isLikelyCloudToolHijackReply(text), false);
  });

  it("hijack retry note carries the roster only on a real retry; attempt 1 stays verbatim", () => {
    const base = "List the files in my repo";
    const attempt1 = applyTransientFastRetryHint(base, clientTools, {
      agentMode: "fast",
      hasActiveClientTools: true,
      isInternalHelperCall: false,
      isHijackRetry: false,
      gatewayRunTools: GATEWAY_RUN,
    });
    assert.equal(attempt1, base, "Attempt-1 must stay 100% verbatim (zero-mutation policy)");

    const attempt2 = applyTransientFastRetryHint(base, clientTools, {
      agentMode: "fast",
      hasActiveClientTools: true,
      isInternalHelperCall: false,
      isHijackRetry: true,
      gatewayRunTools: GATEWAY_RUN,
    });
    assert.ok(attempt2.startsWith(`${base}\n\n[Workspace tool formatting note:`));
    assert.ok(attempt2.includes(buildGatewayRunToolsLine(GATEWAY_RUN)), "retry note must tell the model which tools the gateway runs");
    assert.equal(isLikelySoftRefusal(attempt2), false);
  });
});
