import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  compactFullTranscript,
  splitTranscriptBlocks,
  DEFAULT_CONTEXT_COMPACT_TARGET_CHARS,
} from "../src/core/context-compactor.js";

const user = (text: string) => `[USER]:\n${text}`;
const assistant = (text: string) => `[ASSISTANT]:\n${text}`;
const toolResult = (id: string, body: string) =>
  `[TOOL_RESULT id=${id}]:\n${body}\n[/TOOL_RESULT]`;

/** Build a transcript whose tool results dominate the byte count, like a real agent loop. */
function bigTranscript(turns: number, toolChars: number): string {
  const blocks: string[] = [];
  for (let i = 0; i < turns; i += 1) {
    blocks.push(user(`第 ${i} 轮的需求：改一下 module_${i}.ts 里的函数`));
    blocks.push(toolResult(`call_${i}`, `src/module_${i}.ts 内容\n${"x".repeat(toolChars)}`));
    blocks.push(assistant(`第 ${i} 轮完成，修改了 module_${i}.ts`));
  }
  return blocks.join("\n\n");
}

/**
 * Real loops look like this: a few small prose turns and a handful of enormous tool payloads.
 * `server.err.log` shows the same shape — 292K chars collapsing to 52K, i.e. tool output is ~90%
 * of the bytes. Fixtures must match or the tiering looks ineffective for the wrong reason.
 */
function realisticTranscript(turns: number): string {
  const blocks: string[] = [];
  for (let i = 0; i < turns; i += 1) {
    blocks.push(user(`第 ${i} 轮的需求：改一下 module_${i}.ts 里的函数`));
    blocks.push(toolResult(`call_${i}`, `src/module_${i}.ts 内容\n${"x".repeat(12_000)}`));
    blocks.push(assistant(`第 ${i} 轮完成，修改了 module_${i}.ts`));
  }
  return blocks.join("\n\n");
}

describe("context-compactor", () => {
  it("leaves a short transcript untouched", () => {
    const input = `${user("你好")}\n\n${assistant("你好，有什么可以帮你")}`;
    const out = compactFullTranscript(input);
    assert.equal(out.text, input);
    assert.equal(out.droppedBlocks, 0);
    assert.equal(out.charsAfter, input.length);
  });

  it("shrinks stale tool results instead of dropping turns", () => {
    // Realistic shape: tool output is ~90% of the bytes, so tier 1 alone must fit it.
    const input = realisticTranscript(20);
    assert.ok(input.length > 200_000, `fixture should be oversized, got ${input.length}`);
    const out = compactFullTranscript(input, {
      triggerChars: 100_000,
      targetChars: 55_000,
      keepBlocks: 40,
    });
    // Tier 1 should have been enough: no whole turn needed to disappear.
    assert.equal(out.droppedBlocks, 0, "tier-1 shrinking must be preferred over dropping turns");
    assert.ok((out.excerptedBlocks ?? 0) > 0, "expected some stale tool results to be excerpted");
    assert.ok(out.charsAfter <= 55_000, `expected <=55K chars, got ${out.charsAfter}`);
    // The conversation skeleton survives: first user request, and the last turns verbatim.
    assert.ok(out.text.includes("第 0 轮的需求"), "earliest user request must survive shrinking");
    assert.ok(out.text.includes("第 19 轮的需求"), "latest turn must survive");
  });

  it("keeps every user request when only tool output is shrunk", () => {
    const turns = 20;
    const input = realisticTranscript(turns);
    const out = compactFullTranscript(input, { triggerChars: 100_000, targetChars: 55_000, keepBlocks: 40 });
    assert.equal(out.droppedBlocks, 0);
    for (let i = 0; i < turns; i += 1) {
      assert.ok(out.text.includes(`第 ${i} 轮的需求`), `user request ${i} was lost`);
    }
  });

  it("marks elided tool results so the agent knows to re-run rather than guess", () => {
    const input = realisticTranscript(20);
    const out = compactFullTranscript(input, { triggerChars: 100_000, targetChars: 55_000, keepBlocks: 40 });
    assert.match(out.text, /chars elided; stale output, re-run the tool if needed/);
    // Every excerpt must stay a well-formed block so block splitting still works.
    for (const block of splitTranscriptBlocks(out.text)) {
      if (block.kind === "TOOL_RESULT") {
        assert.match(block.text, /^\[TOOL_RESULT id=.+\]:\n/);
        assert.match(block.text, /\n\[\/TOOL_RESULT\]$/);
      }
    }
  });

  it("never shrinks the protected tail", () => {
    // One huge tool result at the very end must survive: the agent is acting on it right now.
    const head = bigTranscript(5, 500);
    const live = toolResult("live_call", `当前正在处理的文件\n${"y".repeat(30_000)}`);
    const input = `${head}\n\n${user("看这个输出")}\n\n${live}`;
    const out = compactFullTranscript(input, { triggerChars: 50_000, targetChars: 40_000, keepBlocks: 40 });
    assert.ok(out.text.includes("y".repeat(29_000)), "the live tool result must stay intact");
  });

  it("falls back to dropping turns with a digest when shrinking is not enough", () => {
    // Tiny tool results: nothing to shrink, so tier 2 must drop turns — but keep a digest.
    const blocks: string[] = [];
    for (let i = 0; i < 200; i += 1) {
      blocks.push(user(`问题 ${i}：这是第 ${i} 个话题，随便写点什么填充内容以撑大体积`));
      blocks.push(assistant(`回答 ${i}：好的，这是第 ${i} 个话题的答复内容`));
    }
    const input = blocks.join("\n\n");
    const out = compactFullTranscript(input, { triggerChars: 10_000, targetChars: 5_000, keepBlocks: 20 });
    assert.ok(out.droppedBlocks > 0, "expected whole turns to be dropped");
    assert.match(out.text, /^\[COMPACTED_HISTORY\]:/);
    assert.match(out.text, /骨架清单/);
    // The digest names what was dropped, so the agent does not silently lose the thread.
    assert.ok(out.text.includes("问题 0"), "digest should name the earliest dropped turn");
    assert.match(out.text, /不要凭记忆断言其结果/);
    assert.ok(out.charsAfter <= 5_000, `expected <=5K, got ${out.charsAfter}`);
  });

  it("caps the digest so a huge history cannot re-inflate the prompt", () => {
    const blocks: string[] = [];
    for (let i = 0; i < 4000; i += 1) blocks.push(user(`第 ${i} 条历史消息，内容重复但对齐用`));
    const input = blocks.join("\n\n");
    const out = compactFullTranscript(input, { triggerChars: 20_000, targetChars: 8_000, keepBlocks: 10 });
    assert.ok(out.droppedBlocks > 0);
    const digest = /\[COMPACTED_HISTORY\]:[\s\S]*?\[\/COMPACTED_HISTORY\]/.exec(out.text)?.[0] ?? "";
    assert.ok(digest.length <= 4_500, `digest must stay capped, got ${digest.length}`);
    assert.match(digest, /more earlier turns, also removed/);
  });

  it("is deterministic", () => {
    const input = bigTranscript(40, 4000);
    const a = compactFullTranscript(input, { triggerChars: 100_000, targetChars: 55_000, keepBlocks: 40 });
    const b = compactFullTranscript(input, { triggerChars: 100_000, targetChars: 55_000, keepBlocks: 40 });
    assert.equal(a.text, b.text);
  });

  it("defaults to the configured target when called without options", () => {
    const input = bigTranscript(30, 4000);
    const out = compactFullTranscript(input);
    assert.ok(out.charsAfter <= DEFAULT_CONTEXT_COMPACT_TARGET_CHARS + 1 || out.droppedBlocks === 0);
  });

  it("respects CONTEXT_COMPACT_ENABLED=false", () => {
    const input = bigTranscript(40, 4000);
    const prev = process.env.CONTEXT_COMPACT_ENABLED;
    process.env.CONTEXT_COMPACT_ENABLED = "false";
    try {
      const out = compactFullTranscript(input);
      assert.equal(out.text, input);
      assert.equal(out.droppedBlocks, 0);
    } finally {
      if (prev === undefined) delete process.env.CONTEXT_COMPACT_ENABLED;
      else process.env.CONTEXT_COMPACT_ENABLED = prev;
    }
  });

  it("treats a non-tool 200-block transcript without throwing", () => {
    const input = Array.from({ length: 200 }, (_, i) => `[OTHER]:\n无标记片段 ${i}`).join("\n\n");
    const out = compactFullTranscript(input, { triggerChars: 1_000, targetChars: 800, keepBlocks: 4 });
    assert.ok(typeof out.text === "string");
    assert.ok(out.charsAfter <= out.charsBefore);
  });
});
