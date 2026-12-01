import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ParsedProtocolTurn, TurnTokenMetrics } from "../src/core/types.js";
import { stabilizeAnthropicUsage } from "../src/protocols/anthropic.js";

const mkTurn = (key: string, estimated: number, sideCall = false): ParsedProtocolTurn =>
  ({
    requestedModel: "claude-sonnet-4-5",
    conversationKey: key,
    estimatedInputTokens: estimated,
    ...(sideCall ? { sideCall: true } : {}),
  }) as unknown as ParsedProtocolTurn;

const metrics = (input: number): TurnTokenMetrics => ({
  inputTokens: input,
  outputTokens: 10,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
});

describe("usage watermark vs side calls", () => {
  it("a small side call sharing the main key does not reset the main line's watermark", () => {
    const key = "master:hdr_side_call_watermark";
    stabilizeAnthropicUsage(metrics(100_000), mkTurn(key, 100_000));

    // Side call: tiny prompt, same conversation key. Must not look like a client compaction.
    const side = stabilizeAnthropicUsage(metrics(500), mkTurn(key, 500, true));
    assert.equal(side.input_tokens, 500);

    // Main line continues: its meter must keep growing from the old high-water mark, not restart.
    const next = stabilizeAnthropicUsage(metrics(90_000), mkTurn(key, 100_400));
    assert.ok(next.input_tokens >= 100_400, `expected >= 100400, got ${next.input_tokens}`);
  });

  it("without the guard a genuine client compaction still resets the watermark", () => {
    const key = "master:hdr_real_compaction";
    stabilizeAnthropicUsage(metrics(100_000), mkTurn(key, 100_000));
    const compacted = stabilizeAnthropicUsage(metrics(20_000), mkTurn(key, 20_000));
    assert.equal(compacted.input_tokens, 20_000);
  });
});
