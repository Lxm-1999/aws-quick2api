import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildSessionProgressDigest, parseSessionProgress } from "../src/core/progress-digest.js";
import { buildOutOfBandContextPrompt } from "../src/core/media-utils.js";

const call = (name: string, args: unknown) =>
  `[ASSISTANT]:\n处理中\n<tool_call>${JSON.stringify({ name, arguments: args })}</tool_call>`;

const transcript = [
  "[USER]:\n初始目标：给网关加进度摘要 PORT=49182",
  call("TodoWrite", { todos: [{ content: "旧待办", status: "pending" }] }),
  "[USER]:\n<caller_context>噪音</caller_context>\n第二个要求：并发会话的文件不要碰",
  call("Edit", { file_path: "C:\\repo\\src\\a.ts", old_string: "x", new_string: "y" }),
  call("client_Write", { file_path: "C:\\repo\\src\\b.ts", content: "z" }),
  call("TodoWrite", {
    todos: [
      { content: "实现进度摘要", status: "in_progress" },
      { content: "补测试", status: "pending" },
      { content: "查截取逻辑", status: "completed" },
    ],
  }),
  `[TOOL_RESULT id=c1]:\n${"x".repeat(120_000)}\n[/TOOL_RESULT]`,
  "[USER]:\n最新请求：继续",
].join("\n\n");

describe("session progress digest", () => {
  it("keeps only the latest TodoWrite, edited files and user asks", () => {
    const p = parseSessionProgress(transcript);
    assert.deepEqual(p.todos?.map((t) => `${t.status}:${t.content}`), ["doing:实现进度摘要", "todo:补测试", "done:查截取逻辑"]);
    assert.deepEqual(p.files, ["C:\\repo\\src\\a.ts", "C:\\repo\\src\\b.ts"]);
    assert.ok(p.requests.includes("第二个要求：并发会话的文件不要碰"), "caller_context noise must be stripped");
    assert.equal(p.requests.at(-1), "最新请求：继续");
  });

  it("is deterministic and respects the char budget", () => {
    const a = buildSessionProgressDigest(transcript, 400);
    assert.equal(a, buildSessionProgressDigest(transcript, 400));
    assert.ok(a.length > 0 && a.length <= 400, `len=${a.length}`);
    assert.equal(buildSessionProgressDigest(transcript, 100), "");
    assert.equal(buildSessionProgressDigest("[USER]:\n", 1000), "");
  });

  it("is inlined into the cold OOB excerpt, not into incremental ones", () => {
    const hint = "[USER]:\n最新请求：继续";
    const cold = buildOutOfBandContextPrompt(transcript, "ctx.txt", 6_000, false, hint, true);
    assert.ok(cold.includes("[Session progress digest"));
    assert.ok(cold.includes("- [doing] 实现进度摘要"));
    assert.ok(cold.includes("C:\\repo\\src\\b.ts"));
    assert.ok(cold.includes("[Session start]") && cold.includes("PORT=49182"));
    const inc = buildOutOfBandContextPrompt(transcript, "ctx.txt", 6_000, true, undefined, true);
    assert.ok(!inc.includes("[Session progress digest"));
  });

  it("OOB_PROGRESS_DIGEST=false restores the previous layout", () => {
    const hint = "[USER]:\n最新请求：继续";
    const prev = process.env.OOB_PROGRESS_DIGEST;
    process.env.OOB_PROGRESS_DIGEST = "false";
    try {
      const off = buildOutOfBandContextPrompt(transcript, "ctx.txt", 6_000, false, hint, true);
      assert.ok(!off.includes("[Session progress digest"));
      assert.ok(off.includes("[Session start]"));
    } finally {
      if (prev === undefined) delete process.env.OOB_PROGRESS_DIGEST;
      else process.env.OOB_PROGRESS_DIGEST = prev;
    }
  });
});
