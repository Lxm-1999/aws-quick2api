import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isMaxOutputEnforced, OutputTokenCap, resolveMaxOutputTokens } from "../src/core/output-cap.js";
import { anthropicMessagesAdapter } from "../src/protocols/anthropic.js";

describe("OutputTokenCap", () => {
  it("passes text under the cap untouched", () => {
    const cap = new OutputTokenCap(10);
    const r = cap.feed("hello world"); // 11 chars ~ 2.75 tokens
    assert.equal(r.emit, "hello world");
    assert.equal(r.hit, false);
    assert.equal(cap.isHit(), false);
  });

  it("cuts at the boundary and reports hit only when extra text arrives", () => {
    const cap = new OutputTokenCap(2); // 8 latin chars
    const exact = cap.feed("12345678");
    assert.equal(exact.emit, "12345678");
    assert.equal(exact.hit, false, "reply ending exactly at the cap is a normal stop");
    const over = cap.feed("9");
    assert.equal(over.emit, "");
    assert.equal(over.hit, true);
    assert.equal(cap.feed("more").hit, true);
  });

  it("truncates mid-chunk across chunk boundaries", () => {
    const cap = new OutputTokenCap(1); // 4 latin chars
    assert.deepEqual(cap.feed("ab"), { emit: "ab", hit: false });
    assert.deepEqual(cap.feed("cdefg"), { emit: "cd", hit: true });
  });

  it("counts CJK as one token per character and never splits surrogate pairs", () => {
    const cap = new OutputTokenCap(3);
    assert.deepEqual(cap.feed("你好吗呢"), { emit: "你好吗", hit: true });
    const cap2 = new OutputTokenCap(1); // 4 latin-weight chars; astral emoji weighs 0.25
    const r = cap2.feed("a\u{1F600}b\u{1F600}c");
    assert.equal(r.emit, "a\u{1F600}b\u{1F600}");
    assert.equal(r.hit, true);
  });
});

describe("resolveMaxOutputTokens / isMaxOutputEnforced", () => {
  it("picks the first valid integer cap", () => {
    assert.equal(resolveMaxOutputTokens({ max_tokens: 50 }, ["max_tokens"]), 50);
    assert.equal(
      resolveMaxOutputTokens({ max_completion_tokens: 7, max_tokens: 50 }, ["max_completion_tokens", "max_tokens"]),
      7,
    );
    assert.equal(resolveMaxOutputTokens({}, ["max_tokens"]), undefined);
    assert.equal(resolveMaxOutputTokens({ max_tokens: 0 }, ["max_tokens"]), undefined);
  });

  it("is on by default and switchable off", () => {
    assert.equal(isMaxOutputEnforced({}), true);
    assert.equal(isMaxOutputEnforced({ ENFORCE_MAX_OUTPUT_TOKENS: "false" }), false);
    assert.equal(isMaxOutputEnforced({ ENFORCE_MAX_OUTPUT_TOKENS: "0" }), false);
  });
});

describe("Anthropic parse wiring", () => {
  const body = (extra: Record<string, unknown> = {}) => ({
    model: "claude-sonnet-5-5-max",
    max_tokens: 64,
    messages: [{ role: "user", content: "hi" }],
    ...extra,
  });

  it("carries max_tokens into the parsed turn", () => {
    const turn = anthropicMessagesAdapter.parse(body(), {});
    assert.equal(turn.maxOutputTokens, 64);
  });

  it("drops the cap when enforcement is disabled", () => {
    const prev = process.env.ENFORCE_MAX_OUTPUT_TOKENS;
    process.env.ENFORCE_MAX_OUTPUT_TOKENS = "false";
    try {
      const turn = anthropicMessagesAdapter.parse(body(), {});
      assert.equal(turn.maxOutputTokens, undefined);
    } finally {
      if (prev === undefined) delete process.env.ENFORCE_MAX_OUTPUT_TOKENS;
      else process.env.ENFORCE_MAX_OUTPUT_TOKENS = prev;
    }
  });
});
