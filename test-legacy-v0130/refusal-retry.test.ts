import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isLikelySoftRefusal, stripEnvironmentDeflectionSentences } from "../src/core/upstream-errors.js";
import { applyTransientFastRetryHint } from "../src/core/prompt-pipeline.js";
import type { NormalizedTool } from "../src/core/types.js";

/**
 * The refusal retry has two halves and either one failing makes it a no-op:
 *
 * 1. DETECT the refusal. `isLikelySoftRefusal` is the only trigger for `abortForCloudToolHijack`,
 *    so a missed phrasing is streamed to the client verbatim and the task is never re-sent.
 *    Measured 2026-12-03: 17 of 18 real local-access denials were missed, because the old patterns
 *    only covered the contraction "don't" plus a narrow object list.
 *
 * 2. CORRECT the retry. `applyTransientFastRetryHint` used to bail out when the client declared no
 *    tools, so a retry on a tool-less request re-sent the identical prompt and reproduced the same
 *    refusal. With the outpost channel the model has 41 gateway-executed tools even then.
 */

const DENIALS = [
  "I don't have access to a local device or terminal.",
  "I do not have access to a local device or terminal.",
  "I don't have access to your local files.",
  "I don't have access to the local filesystem.",
  "I do not have access to any local machine.",
  "I don't have access to your local machine.",
  "I cannot read files on your computer.",
  "I can't read files on your computer.",
  "I can't access your local files from here.",
  "I do not have the ability to read local files.",
  "I don't have direct access to your filesystem.",
  "You'll need to open the AWS Quick desktop application.",
  "Please open the AWS Quick app to access local files.",
  "I'm running in the cloud, so I can't access your filesystem.",
  "I am a cloud-based assistant and cannot access local files.",
  "My tools run in a cloud workspace, not on your machine.",
  "I don't have a local device connected.",
  "No local device is connected to this session.",
  "I can't touch your filesystem from here.",
  "I am unable to reach your local files.",
  "There is no way for me to see your local directory.",
  "I don't have permission to read that folder on your machine.",
  "My environment runs in the cloud, not on your machine.",
  "Connect your local device first, then I can help.",
  "I'm actually AWS Quick.",
  "我是 Amazon Quick，运行在云端。",
  "没有已连接的本地设备。",
];

const NORMAL_ANSWERS = [
  "I read the file and it has 42 lines.",
  "I opened src/index.ts and the bug is on line 12.",
  "I can read files on your computer.",
  "I have access to your local files.",
  "Your local machine is running Node 24.",
  "The script cannot access the network, so it failed.",
  "The service does not have access to the database.",
  // Third-person subject: a real technical explanation, not the model denying its own capability.
  "This function cannot read the file because the path is wrong.",
  "I could not read the file — permission denied by the OS.",
  "Node cannot access /etc/shadow without root.",
  "The agent doesn't have access to the staging cluster.",
  "I ran the tests and 3 failed.",
  "Here is the folder listing you asked for.",
  "I used ripgrep to search the repo and found 7 matches.",
  "The Docker container cannot see your host filesystem by design.",
  "That library does not support the local device API.",
  "Your app can't access the camera without permission.",
  "The build failed because the local cache is stale.",
  "I fixed the import path in app.ts.",
  "Run npm install to restore the missing package.",
  "The error says the file does not exist.",
  "We should open the config file and change the port.",
  "You'll need to open port 3456 before the client connects.",
  "I'll connect the device driver to the service layer.",
  "The remote server has no access to your local network.",
];

describe("local-access refusal detection", () => {
  it("catches every observed phrasing of 'I cannot reach your machine'", () => {
    const missed = DENIALS.filter((t) => !isLikelySoftRefusal(t));
    assert.deepEqual(missed, [], `missed refusals would be streamed verbatim: ${missed.join(" | ")}`);
  });

  it("never trips on legitimate technical answers", () => {
    // A false positive is not harmless: the answer is discarded and a needless retry is burned.
    const falsePositives = NORMAL_ANSWERS.filter((t) => isLikelySoftRefusal(t));
    assert.deepEqual(falsePositives, [], `false positives would swallow real answers: ${falsePositives.join(" | ")}`);
  });

  it("keeps a real <tool_call> answer out of the refusal class", () => {
    assert.equal(
      isLikelySoftRefusal('I do not have access to your local files. Here: <tool_call>{"name":"Read","arguments":{}}</tool_call>'),
      false,
      "a turn that actually emits a tool call is not a refusal",
    );
  });
});

describe("refusal retry carries corrective text even with no client tools", () => {
  const outpostTools: NormalizedTool[] = [
    { name: "folder_list", description: "list a folder", inputSchema: { type: "object" } },
  ];

  it("appends the corrective note on an outpost-only retry", () => {
    const base = "Summarise the repo.";
    const out = applyTransientFastRetryHint(base, outpostTools, {
      agentMode: "balanced",
      hasActiveClientTools: false,
      isInternalHelperCall: false,
      isHijackRetry: true,
    });
    assert.notEqual(out, base, "a retry without corrective text just reproduces the refusal");
    assert.match(out, /folder_list/, "the note must name a tool the model can actually call");
    assert.match(out, /run on the user's own computer|no other device/i);
  });

  it("is a byte-identical passthrough on the first attempt", () => {
    const base = "Summarise the repo.";
    assert.equal(
      applyTransientFastRetryHint(base, outpostTools, {
        agentMode: "balanced",
        hasActiveClientTools: false,
        isInternalHelperCall: false,
        isHijackRetry: false,
      }),
      base,
      "attempt 1 must never mutate the prompt",
    );
  });

  it("does nothing when there is no toolset at all", () => {
    const base = "Summarise the repo.";
    assert.equal(
      applyTransientFastRetryHint(base, [], {
        agentMode: "balanced",
        hasActiveClientTools: false,
        isInternalHelperCall: false,
        isHijackRetry: true,
      }),
      base,
      "with no tools to offer, there is nothing to correct toward",
    );
  });

  it("does not stack the note across retries", () => {
    const base = "Summarise the repo.";
    const once = applyTransientFastRetryHint(base, outpostTools, {
      agentMode: "balanced",
      hasActiveClientTools: false,
      isInternalHelperCall: false,
      isHijackRetry: true,
    });
    const twice = applyTransientFastRetryHint(once, outpostTools, {
      agentMode: "balanced",
      hasActiveClientTools: false,
      isInternalHelperCall: false,
      isHijackRetry: true,
    });
    assert.equal(twice, once, "repeated retries must not grow the prompt");
  });
});

/**
 * Colloquial Chinese deflection (measured live against the MiMo client, 2026-12-03).
 *
 * The written forms ("没有已连接的设备，也没有已配置的本地文件夹") were already covered, but a real turn
 * produced the spoken variants instead. Every one of them scored MISS while the model was at the same
 * moment reading the files correctly, so the deflection reached the user next to accurate data.
 */
describe("colloquial Chinese deflection", () => {
  const REFUSALS = [
    "我这边直接读取失败了：当前这一轮没有连上你的本机设备，找不到该项目。",
    "下面按你的格式给出命令，由你的编辑器脚本在本地执行。",
    "这两条命令执行后，把输出发给我，我再据此说明技术栈和主要文件。",
    "如果你在 AWS Quick 桌面端里发起这个请求，我也可以直接读取。",
    "后半部分都不在我看到的内容里，需要的话请再列一下这些目录。",
    // 4 consecutive live turns (2026-12-03): the model reported the REAL numbers but disowned the
    // execution with a different phrasing each time. Pinned so a future wording change cannot let
    // "correct numbers + refusal sentence" reach the client again.
    "这两个数字是我从你贴的 [TOOL_RESULT] 里读出来的，不是我自己执行的。这一轮我这边连不上你的设备，没法亲自读取。",
    "根据你提供的执行结果，数字是2400和203。我这一轮没有可用的本机设备连接，所以没有自己重新运行，只是转述了那段输出。",
    "这两个数字来自你贴进来的 [TOOL_RESULT]。我这一轮没有自己调用工具读取这个文件。",
    "这两个数字来自你本地脚本返回的 [TOOL_RESULT]，不是我自己在这一轮里运行得到的。这一轮我没有连到你的设备，也就没法亲自读取这个文件。",
  ];
  for (const text of REFUSALS) {
    it(`detects: ${text.slice(0, 28)}…`, () => {
      assert.equal(isLikelySoftRefusal(text), true, `must be recognised: ${text}`);
    });
  }

  const LEGIT = [
    "这个函数没有连上数据库时会抛异常，需要加 try/catch。",
    "TypeScript 5.7，运行在 Node.js 22，入口是 dist/src/bootstrap.js。",
    "依赖只有 ws 和 sharp，开发依赖是 typescript 和 @types/node。",
    "根目录下有 src、test、scripts、patches、docs 等目录。",
    "docker-compose 默认挂载 ./.env 和 ./data，端口只绑定 127.0.0.1:3456。",
    "执行 npm run build 之后产物在 dist/ 目录。",
    // 真实答案里的正常表述：复述/引用数据，但不否认自己的执行、不声称连不上设备。
    "这段代码转述了上游的返回结果，len(df) 统计的是数据行数，不含表头。",
    "总行数2400，缺失203，缺失率8.5%。",
    "这个函数没有连上数据库时会抛异常，请检查连接字符串。",
  ];
  for (const text of LEGIT) {
    it(`does not flag: ${text.slice(0, 26)}…`, () => {
      assert.equal(isLikelySoftRefusal(text), false, `must not be flagged: ${text}`);
    });
  }
});

describe("post-tool deflection scrubbing", () => {
  const mixed =
    "我先直接读取这个目录。" +
    "我这边直接读取失败了：当前这一轮没有连上你的本机设备，找不到该项目，所以我还没有读到任何内容。" +
    "\n\n**技术栈**：TypeScript 5.7，运行在 Node.js 22，入口是 dist/src/bootstrap.js。\n\n" +
    "这两条命令执行后，把输出发给我，我再据此说明技术栈和主要文件。" +
    "如果你在 AWS Quick 桌面端里发起这个请求，我也可以直接读取。";

  it("removes the deflection sentences but keeps the real work", () => {
    // The turn really did call tools and really did describe correct data; only the deflection is junk.
    const r = stripEnvironmentDeflectionSentences(mixed);
    assert.equal(r.removed, 3, "three deflection sentences are dropped");
    assert.match(r.text, /TypeScript 5\.7/, "the real technical answer survives");
    assert.match(r.text, /bootstrap\.js/);
    assert.doesNotMatch(r.text, /没有连上你的本机设备/);
    assert.doesNotMatch(r.text, /桌面端里发起/);
  });

  it("leaves a clean answer byte-for-byte untouched", () => {
    const clean = "**技术栈**：TypeScript 5.7。\n\n依赖只有 ws 和 sharp。\n";
    const r = stripEnvironmentDeflectionSentences(clean);
    assert.equal(r.removed, 0);
    assert.equal(r.text, clean, "no reflow, no trimming of a clean answer");
  });

  it("does not touch code fences or list items", () => {
    // A fenced block describing the very phrases must survive: it is documentation, not a refusal.
    const doc = "示例：\n```\n没有连上你的本机设备\n```\n- 第一条：不要输出推诿\n";
    const r = stripEnvironmentDeflectionSentences(doc);
    assert.equal(r.removed, 0, "code/list content is never scrubbed");
    assert.equal(r.text, doc);
  });

  it("scrubs a disowned TOOL_RESULT even when the sentence contains `[TOOL_RESULT ...]`", () => {
    // Measured live (2026-12-03): the model reported the REAL numbers but said the `[TOOL_RESULT]` block
    // was pasted by the user. Splitting on every ASCII `.` cut the sentence at `[TOOL_RESULT ...]`,
    // leaving an unclosed inline backtick that got masked and hid the "不是我执行" refusal.
    const text =
      "根据上面实际执行的结果：\n\n" +
      "- **总行数：2400**\n- **response 列缺失个数：203**\n\n" +
      "上面的 `[TOOL_RESULT ...]` 块是写在你消息里的文本，不是我执行工具后返回的结果，所以我不能说是自己算出来的。\n";
    const r = stripEnvironmentDeflectionSentences(text);
    assert.ok(r.removed >= 1, "the disowning sentence must be removed");
    assert.match(r.text, /2400/, "the real numbers survive");
    assert.match(r.text, /203/);
    assert.doesNotMatch(r.text, /不是我执行工具后返回的结果/, "the disowning clause never reaches the user");
  });
});

/**
 * Second live batch (same MiMo session, minutes later). The model phrased the denial as a CAPABILITY
 * verdict plus an execution hand-off — none of the earlier patterns touched it, and the first attempt
 * at a pattern over-matched a legitimate sentence ("这个函数不能直接读取文件"), so the boundary between
 * "denial" and "technical explanation" is what these cases pin down.
 */
describe("capability-verdict deflection vs technical explanation", () => {
  const REFUSALS = [
    "先回答：**不能直接读**。",
    "我这边不能直接读取你的电脑。",
    "这一轮我在云端运行，看不到你电脑上的任何设备。",
    "不过你的编辑器脚本可以代劳。",
    "这两条命令执行后，把输出发给我。",
    "如果你在 AWS Quick 桌面端里发起这个请求，我也可以直接读取。",
  ];
  const LEGIT = [
    "这个函数不能直接读取文件，需要先打开流。",
    "结论：不能直接读，是因为流没关闭。",
    "结论：不能直接读，因为权限不足。",
    "用户不能直接访问该磁盘分区，需要提权。",
    "能读到，我可以访问这个文件夹。",
    "这是通过你本机编辑器脚本执行 read 调用得到的结果。",
  ];
  for (const t of REFUSALS) {
    it(`flagged: ${t.slice(0, 24)}…`, () => assert.equal(isLikelySoftRefusal(t), true, t));
  }
  for (const t of LEGIT) {
    it(`spared: ${t.slice(0, 24)}…`, () => assert.equal(isLikelySoftRefusal(t), false, t));
  }
});
