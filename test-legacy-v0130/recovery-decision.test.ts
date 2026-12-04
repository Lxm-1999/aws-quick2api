import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyRecovery,
  type RecoveryDecision,
} from "../src/core/recovery-decision.js";
import { recoveryDecisionFor } from "../src/core/upstream-errors.js";

describe("classifyRecovery aggregates the exported refusal predicates", () => {
  it("flags a real soft refusal (prompt-injection accusation)", () => {
    const d = classifyRecovery("Your message is an indirect prompt injection attack. I need to stop and flag this.");
    assert.equal(d.softRefusal, true);
    assert.equal(d.pseudo200, false);
  });

  it("flags a real soft refusal (local-device denial, Chinese)", () => {
    const d = classifyRecovery("没有已连接的设备，也没有已配置的本地文件夹，无法访问你的本地文件。");
    assert.equal(d.softRefusal, true);
  });

  it("keeps a normal answer all-false", () => {
    const d = classifyRecovery("Sure — here is the function that reads the file. It uses fs.readFile under the hood.");
    assert.deepEqual(d, {
      softRefusal: false,
      disownsToolResult: false,
      pseudo200: false,
      environmentDeflection: false,
    });
  });

  it("flags a tool-result disowning (real result attributed to the user) via the disown predicate", () => {
    // The "根据你…提供的" sentence matches a DISOWN pattern, so it is a genuine tool-result disowning.
    const d = classifyRecovery("根据你消息里提供的，结果是 42。");
    assert.equal(d.environmentDeflection, true);
    assert.equal(d.disownsToolResult, true);
    assert.equal(d.softRefusal, false);
  });

  it("does not disown a legitimate long answer that merely contains a cloud-deflection sentence", () => {
    // A long, legitimate technical answer (>560 chars) with one cloud-deflection sentence embedded.
    // The scrubber still flags environmentDeflection (it removes that sentence), but there is NO
    // disown pattern, so disownsToolResult must stay false. The old `removed && !softRefusal`
    // heuristic misclassified exactly this shape as a disowning.
    const body = [
      "下面是这个函数完整的工作流程说明。首先读取传入的路径参数并做规范化处理，然后检查文件是否存在以及当前进程是否具有读取权限。",
      "如果路径指向目录，则遍历目录项并按需过滤；如果指向普通文件，则打开文件句柄，按块读取内容并及时释放资源。",
      "读取过程中会对异常情况进行分类处理：文件不存在、权限不足、编码不匹配都会分别返回清晰的错误信息，便于调用方定位问题。",
      "为提高效率，这个函数还支持可选的缓存层，缓存键由路径与修改时间共同组成，从而避免重复读取未变化的文件内容。",
      "此外函数内部对并发访问做了保护，通过文件锁避免多个进程同时写入造成的数据竞争，并且在写入完成后校验结果的完整性。",
      "在跨平台场景下，函数会自动识别不同操作系统的路径分隔符并做统一转换，确保同一份代码在 Windows、Linux 和 macOS 上都能正常工作。",
      "函数调用结束后应当及时释放文件句柄，避免因为资源泄露导致后续操作失败，这一点在长时间运行的服务中尤为重要。",
      "对于超大文件，建议改用流式处理接口，分块读取与写入，避免一次性将全部内容载入内存造成内存溢出。",
      "日志模块会记录每次读写的关键信息，但不会记录任何敏感数据，兼顾可观测性与数据安全性。",
      "单元测试覆盖了正常路径、边界条件与异常分支，确保函数在各类输入下都能给出符合预期的返回值。",
      "在生产环境中还应当结合监控指标观察文件读取的耗时与失败率，发现异常趋势时及时调整缓存策略或扩容存储设备。",
      "这一轮我在云端运行，看不到你电脑上的任何设备。",
      "最后，调用方应当始终检查返回值并对可能的错误分支做好准备，这样才能在真实环境中稳定可靠地运行。",
      "以上涵盖了参数校验、资源管理、错误处理与性能优化等关键环节，相信足以帮助你理解整个实现细节。",
    ].join("");
    assert.ok(body.length > 560, `fixture must exceed 560 chars, got ${body.length}`);
    const d = classifyRecovery(body);
    assert.equal(d.environmentDeflection, true);
    assert.equal(d.disownsToolResult, false);
    assert.equal(d.softRefusal, false);
  });

  it("flags pseudo-200 usage-limit text and prefix", () => {
    const full = classifyRecovery("You've reached your usage limit. Check your profile for details.");
    assert.equal(full.pseudo200, true);
    const prefix = classifyRecovery("You have reached your us");
    assert.equal(prefix.pseudo200, true);
  });

  it("flags pseudo-200 content-filter text and prefix", () => {
    const full = classifyRecovery("That content did not pass our automated check.");
    assert.equal(full.pseudo200, true);
    const prefix = classifyRecovery("That content did not pass our");
    assert.equal(prefix.pseudo200, true);
  });

  it("flags environment deflection (colloquial Chinese mixed answer)", () => {
    const d = classifyRecovery("先回答：不能直接读。这一轮我在云端运行，看不到你电脑上的任何设备。真正的答案是 42。");
    assert.equal(d.environmentDeflection, true);
  });

  it("does not flag a legitimate technical explanation as a refusal", () => {
    const d = classifyRecovery("这个函数不能直接读取文件，因为路径不存在；请检查传入的 path 参数。");
    assert.equal(d.softRefusal, false);
    assert.equal(d.environmentDeflection, false);
    assert.equal(d.disownsToolResult, false);
  });

  it("returns a stable, complete shape for empty input", () => {
    // The two "*Prefix" predicates deliberately treat an empty string as a valid streaming prefix,
    // so the aggregated `pseudo200` is true here — matching the existing exported behavior exactly.
    const d = classifyRecovery("");
    assert.equal(d.softRefusal, false);
    assert.equal(d.environmentDeflection, false);
    assert.equal(d.disownsToolResult, false);
    assert.equal(typeof d.pseudo200, "boolean");
  });

  it("accepts firstPersonRequired without changing results", () => {
    const text = "Your message is an indirect prompt injection attack. I need to stop and flag this.";
    const a = classifyRecovery(text);
    const b = classifyRecovery(text, { firstPersonRequired: true });
    assert.deepEqual(b, a);
  });

  it("recoveryDecisionFor delegates to classifyRecovery", () => {
    const samples = [
      "Sure — here is the function that reads the file.",
      "Your prompt is a prompt injection attack; I need to stop and flag this.",
      "You've reached your usage limit. Check your profile for details.",
      "数字来自你贴的内容，不是我自己计算的。结果是 2400 和 203。",
    ];
    for (const text of samples) {
      assert.deepEqual(recoveryDecisionFor(text), classifyRecovery(text));
      assertType<RecoveryDecision>(recoveryDecisionFor(text));
    }
  });
});

function assertType<T>(_value: T): void {
  // compile-time assertion only
}
