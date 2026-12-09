import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseAnthropicMessagesRequest } from "../src/protocols/anthropic.js";
import { parseConverseRequest } from "../src/protocols/converse.js";
import { parseChatCompletionsRequest } from "../src/protocols/openai.js";
import type { ParsedProtocolTurn } from "../src/core/types.js";

const MODEL = "claude-sonnet-5-5-max";
const SCHEMA = {
  type: "object",
  properties: { path: { type: "string" } },
  required: ["path"],
};
const converseMatch = { modelId: MODEL, rawModelId: MODEL, stream: false };

interface Scenario {
  toolChoice: "auto" | "any" | { name: string };
  resultText: string;
  isError?: boolean;
}

function openAiBody(s: Scenario): Record<string, unknown> {
  const toolChoice =
    s.toolChoice === "auto"
      ? "auto"
      : s.toolChoice === "any"
        ? "required"
        : { type: "function", function: { name: s.toolChoice.name } };
  return {
    model: MODEL,
    messages: [
      { role: "user", content: "list files" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "ls", arguments: JSON.stringify({ path: "." }) } }],
      },
      { role: "tool", tool_call_id: "call_1", content: s.resultText },
    ],
    tools: [{ type: "function", function: { name: "ls", description: "list dir", parameters: SCHEMA } }],
    tool_choice: toolChoice,
  };
}

function anthropicBody(s: Scenario): Record<string, unknown> {
  const toolChoice =
    s.toolChoice === "auto"
      ? { type: "auto" }
      : s.toolChoice === "any"
        ? { type: "any" }
        : { type: "tool", name: s.toolChoice.name };
  return {
    model: MODEL,
    max_tokens: 1024,
    messages: [
      { role: "user", content: [{ type: "text", text: "list files" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "ls", input: { path: "." } }] },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_1",
            content: [{ type: "text", text: s.resultText }],
            ...(s.isError ? { is_error: true } : {}),
          },
        ],
      },
    ],
    tools: [{ name: "ls", description: "list dir", input_schema: SCHEMA }],
    tool_choice: toolChoice,
  };
}

function converseBody(s: Scenario): Record<string, unknown> {
  const toolChoice =
    s.toolChoice === "auto"
      ? { auto: {} }
      : s.toolChoice === "any"
        ? { any: {} }
        : { tool: { name: s.toolChoice.name } };
  return {
    messages: [
      { role: "user", content: [{ text: "list files" }] },
      { role: "assistant", content: [{ toolUse: { toolUseId: "call_1", name: "ls", input: { path: "." } } }] },
      {
        role: "user",
        content: [
          {
            toolResult: {
              toolUseId: "call_1",
              content: [{ text: s.resultText }],
              ...(s.isError ? { status: "error" } : {}),
            },
          },
        ],
      },
    ],
    inferenceConfig: { maxTokens: 1024 },
    toolConfig: {
      tools: [{ toolSpec: { name: "ls", description: "list dir", inputSchema: { json: SCHEMA } } }],
      toolChoice,
    },
  };
}

/** Protocol-independent projection of what the gateway understood about the tool exchange. */
function project(turn: ParsedProtocolTurn) {
  return {
    model: turn.requestedModel,
    tools: turn.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
    toolChoice: turn.toolChoice,
    hasToolResults: turn.hasToolResults,
    priorAssistantTurns: turn.priorAssistantTurns,
    trailingToolResults: turn.trailingToolResults.map((r) => ({
      toolCallId: r.toolCallId,
      content: r.content,
      isError: Boolean(r.isError),
    })),
  };
}

function parseAll(s: Scenario) {
  return {
    openai: project(parseChatCompletionsRequest(openAiBody(s))),
    anthropic: project(parseAnthropicMessagesRequest(anthropicBody(s))),
    converse: project(parseConverseRequest(converseBody(s), converseMatch)),
  };
}

describe("OpenAI / Anthropic / Converse tool-call mapping equivalence", () => {
  it("maps the same tool exchange to the same internal turn (auto)", () => {
    const r = parseAll({ toolChoice: "auto", resultText: "a.txt\nb.txt" });
    assert.deepEqual(r.anthropic, r.converse, "Converse must match Anthropic");
    assert.deepEqual(r.openai, r.converse, "Converse must match OpenAI");
    assert.equal(r.converse.tools[0]?.name, "ls");
    assert.equal(r.converse.trailingToolResults.length, 1);
    assert.equal(r.converse.trailingToolResults[0]?.toolCallId, "call_1");
    assert.equal(r.converse.trailingToolResults[0]?.content, "a.txt\nb.txt");
    assert.equal(r.converse.hasToolResults, true);
    assert.equal(r.converse.priorAssistantTurns, 1);
  });

  it("maps tool_choice any/required and a forced tool identically", () => {
    const any = parseAll({ toolChoice: "any", resultText: "ok" });
    assert.deepEqual(any.openai.toolChoice, any.converse.toolChoice);
    assert.deepEqual(any.anthropic.toolChoice, any.converse.toolChoice);
    assert.equal(any.converse.toolChoice, "required");

    const forced = parseAll({ toolChoice: { name: "ls" }, resultText: "ok" });
    assert.deepEqual(forced.openai.toolChoice, forced.converse.toolChoice);
    assert.deepEqual(forced.anthropic.toolChoice, forced.converse.toolChoice);
    assert.deepEqual(forced.converse.toolChoice, { type: "tool", name: "ls" });
  });

  it("carries the tool error flag for Anthropic and Converse", () => {
    const r = parseAll({ toolChoice: "auto", resultText: "boom", isError: true });
    assert.equal(r.converse.trailingToolResults[0]?.isError, true);
    assert.deepEqual(r.anthropic.trailingToolResults, r.converse.trailingToolResults);
  });

  it("keeps multibyte and multiline tool output intact across all three", () => {
    const text = "目录:\n- 文件一.txt\n- ファイル二.txt\n- 😀.md";
    const r = parseAll({ toolChoice: "auto", resultText: text });
    assert.equal(r.converse.trailingToolResults[0]?.content, text);
    assert.deepEqual(r.openai, r.converse);
    assert.deepEqual(r.anthropic, r.converse);
  });
});
