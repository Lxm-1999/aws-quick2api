# Quick-acp 深度调研：它到底怎么让模型调工具（以及它没有解决什么）

> 调研对象：`https://github.com/ana52070/Quick-acp`（npm `quick-acp@0.1.8`）
> 调研 commit：`2d351f0`（main，共 12 个提交）；另检 `mcp-native` 分支 `8306105`
> 调研方式：`git clone` 到独立临时目录 `%TEMP%/quick-acp-research/{Quick-acp,Quick-acp-full}`，通读 `src/`（约 11.9k 行 TS）、`docs/`、`scripts/`、`README`、`CHANGELOG`；并从 npm registry 拉取 0.1.5/0.1.6/0.1.7/0.1.8 四个 tarball 与 `@zed-industries/agent-client-protocol@0.4.5` 的 `schema.d.ts` 做交叉验证。**未运行仓库内任何脚本、未执行 `npm install`、未构建。**
> 调研目的：回答"它是否解决了模型拒绝按 `<tool_call>` 文本格式输出"这一核心痛点。
> 声明：本报告只做只读分析，**未修改本项目任何源码**。

---

## 0. 结论先行（先看这 6 条）

1. **它没有解决"模型拒绝按文本格式输出"的问题——它甚至从未记录过这个问题。** 全仓库（`src/` + `docs/` + `scripts/` + 4 个 npm tarball）检索：`提示注入` 0 命中、`prompt injection` / `prompt-injection` 0 命中、`纯文本` 0 命中、`comply` 仅 1 命中——且那 1 处正是模块头注释里的 `depends on the model complying`（`strategies.ts:11-12`），是风险声明而非解决方案。作者明确写在注释与文档里的失败模式只有两个：**模型跑去调上游原生设备工具**（`run_python_on_device`），以及早期版本**工具额度耗尽仍报完成**。

2. **ACP 只是下游协议，上游仍然是 100% 文本桥接。** ACP（编辑器 ↔ 适配器）解决的是"编辑器怎么接一个 agent 子进程"，与"上游模型怎么被要求输出工具调用"完全无关。upstream 依然是"把工具 schema 拼进提示词 → 解析围栏代码块 → 本地执行 → 结果当下一轮用户消息发回"。

3. **它规避注入判定的方式不是"更好的措辞"，而是"换了一条通道"。** 它**完全不使用上游的 `custom_prompt` 系统槽位**（`src/quick/*.ts` 中 `custom_prompt` / `chat_agent_id` 检索结果为 0），所有工具说明都塞在 `user_message.text` 里。而我们的网关把 tool bridge 放在 `custom_prompt`（`src/core/turn-frame-builder.ts:171`）。这是两边最根本的结构差异。

4. **它的提示词风格与我们完全相反：命令式、含 `CRITICAL` / `STRICTLY FORBIDDEN` / `SOLE AND EXCLUSIVE`。** 这些恰恰是我们 `prompt-sanitize.ts` 要软化掉的词类（见该文件 `:511-516` 把 `MUST ALWAYS FOLLOW WITHOUT ANY EXCEPTION` 降级为 `should consistently follow`）。它却能用。所以"命令式措辞 → 被判定注入"这个假设**不成立**，我们此前的归因需要修正。

5. **它有一个我们没有的关键设置：`direct_chat: false`。** 我们为了"跳过云端 workspace 编排、直接接受结构化 `<tool_call>`"而开 `direct_chat: true`（`turn-frame-builder.ts:114-115, 179-181`）。quick-acp 保持 `false`（`session.ts:279`），代价是模型认为自己在云端有 workspace、于是去调云端设备工具——它用**硬拦截 + 一次纠正提示**兜住。

6. **`mcp-native` 分支的业务价值为零，但它的失败记录极有价值。** 它证明了"把工具 schema 发布给上游云端"这条路被 Electron 主进程的 Ed25519 签名与 org 权限双重门禁挡死；这与我们 `docs/protocol/no-client-tool-field.md` 的结论（协议无 `tools` 字段）互为独立印证。

---

## 1. 它怎么让模型调工具：ACP 在下游，文本桥接在上游

### 1.1 数据流全景

```
codeg / T3 Code / Zed ──ACP(JSON-RPC over stdio)──▶ quick-acp ──Quick bidi(WSS)──▶ Quick 网关
                                                        │
                                                        ├── 本机执行 Shell/文件（黑名单过滤，无沙箱）
                                                        ├── 会话级 MCP 挂载
                                                        └── 本地会话持久化
```

`README.md:13-19` 就是这张图。关键在于箭头两端：**左边是 ACP，右边是裸 WebSocket + 文本**。ACP 的引入没有改变任何上游交互方式。

### 1.2 ACP 侧：标准 SDK、标准 stdio 传输

`src/main.ts:17`：

```ts
import { AgentSideConnection, ndJsonStream } from '@zed-industries/agent-client-protocol';
```

`src/main.ts:76, 101-104`：

```ts
const rawStream = ndJsonStream(output, input);
// ...
new AgentSideConnection((conn) => {
  agent.attach(conn);
  return agent;
}, stream);
```

`src/acp/agent.ts:262-279` 声明能力：

```ts
async initialize(params: InitializeRequest): Promise<InitializeResponse> {
  return {
    protocolVersion: PROTOCOL_VERSION,   // = 1
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: true, audio: false, embeddedContext: true },
    },
    authMethods: [],
  } as InitializeResponse;
}
```

### 1.3 上游侧：还是那套"注入 + 解析 + 回灌"

`src/tools/strategies.ts:1-13` 的模块头注释自己把话说死了：

```
 *   "inject"  (this branch)
 *     Advertise the tools in the prompt as a JSON contract, parse a fenced block
 *     out of the reply, execute locally, feed the result back as the next user
 *     turn. Costs one extra turn per tool call and depends on the model
 *     complying, but needs nothing but the gateway...
```

注意 `depends on the model complying` —— 作者清楚知道这条路依赖模型配合，但**没有写任何应对不配合的代码**。

主循环 `src/tools/strategies.ts:504-597`，核心三行：

```ts
const preamble = buildToolPrompt(opts.tools, opts.workspaceRoot);   // :518
let pending = `${preamble}\n\n---\n\n${opts.userText}`;             // :519
// ... 循环内 ...
const calls = parseToolCalls(reply.text);                           // :533
if (calls.length === 0) {                                           // :534
  opts.onAssistantText(reply.text);
  return { finalText: reply.text, cancelled: false, rounds, exhausted: false };  // :537 直接当最终答案
}
```

**`calls.length === 0` 时它不做任何重试、不判定"用户要的工具没调"、不补救。** 这是全文最关键的一处代码：如果模型拒绝输出工具调用而只给纯文本，quick-acp 会把那段纯文本当成**正常完成**回给客户端。也就是说，我们那个痛点如果发生在 quick-acp 上，它的表现是"静默失败"——用户看到一段漂亮但没执行任何东西的回答。

### 1.4 preamble 只发一次，不是每轮重发

`src/tools/strategies.ts:595`：

```ts
pending = toolResultTexts.join('\n\n---\n\n');
```

第二轮起的 `pending` **只含工具结果**，不含 preamble。preamble 在上游线程里只出现一次，靠会话记忆延续。这与我们每轮重建 `custom_prompt` 正好相反（见 §5.2）。

---

## 2. "local shell tools" 怎么实现：谁执行、模型怎么知道

### 2.1 谁执行：子进程，`shell: true`

`src/tools/registry.ts` 的 `ToolExecutor`。文件工具（`file_read` / `file_write` / `file_list` / `file_search`）是 `node:fs` 直做；`shell_run` 走 `child_process.spawn`：

`src/tools/registry.ts:419-430`：

```ts
const child = spawn(command, {
  cwd,
  shell: isWindows ? true : '/bin/sh',
  windowsHide: true,
  detached: !isWindows,
  env: { ...process.env },
});
```

Windows 上 `shell: true` 意味着真命令是 `cmd.exe` 的**孙进程**，所以超时要 `taskkill /T /F` 杀整棵树（`:549`），并留 2 秒硬兜底（`:499-507`）。这段注释（`:483-497`）写得很好，值得对照我们自己的 shell 超时处理。

### 2.2 模型怎么得知工具存在：schema 拼进提示词

`src/tools/strategies.ts:145-188`（`buildToolPrompt`）。结构是：

```
You are operating with access to local tools through the caller.
The workspace root is: <cwd>

CRITICAL EXECUTION ROUTING & ENVIRONMENT CONSTRAINTS:
1. EXCLUSIVE LOCAL CHANNEL: ...
2. NO ACCESS VIA CLOUD/DEVICE TOOLS: ...
3. STRICTLY FORBIDDEN: NEVER invoke cloud native device tools ...
4. MANDATORY PROTOCOL: ... ALWAYS emit a ```quick-tool-call block ...

AVAILABLE TOOLS
### file_read
<description>
Arguments (JSON Schema):
```json
{...}
```
...

HOW TO CALL A TOOL
When you need a tool, reply with a fenced block containing a JSON tool call:

```quick-tool-call
{"name": "<tool name>", "arguments": { ... }}
```

Rules:
- The block must contain only valid JSON.
- ...
- After the block(s), stop. The caller runs the tool(s) and sends you the result(s).
- To finish without a tool, just answer normally with no tool-call block.
```

**注意标记形式**：`CALL_OPEN = '```quick-tool-call'`（`:63`）——是**markdown 围栏（三反引号）+ 自定义语言标识 `quick-tool-call`**，不是 XML 标签。解析侧允许 3 个及以上反引号（`OPEN_REGEX = /`{3,}(?:quick-tool-call|quick_tool_call|tool-call|tool_call)\b/gi`，`:389`），以兼容模型多打反引号和常见的 `tool_call` 别名。我们用的是 `<tool_call>`（`src/core/tool-bridge/shared.ts:1-2`）。

### 2.3 它遇到的"不配合"是什么：不是拒绝格式，是跑去调云端工具

这是本报告最需要澄清的一点。它的 `docs/能力对标.md:24`：

> 0.1.5 版本中普通任务曾因**模型误选云端设备工具**阻塞，需在提示词中附加"限定 quick-tool-call 本机通道"的人工规避提示；

`docs/0.1.5交付说明.md:12`：

> 首次普通任务误选上游 `run_python_on_device`，未生成本地验收文件，判定未通过并停止该错误执行路径。

`docs/0.1.6更新说明.md:5`：

> 修复默认任务**误选 Quick 云端设备工具**后，本机任务无法推进的问题

**全程没有一句提到"模型说这是提示注入"或"模型拒绝对格式"。** 它的失败是"模型用了另一个工具"，而不是"模型不肯用任何工具"。

### 2.4 它的兜底：拦截 + 一次纠正 + 放弃

`src/acp/agent.ts:71-83` 定义识别规则：

```ts
export function isNativeDeviceTool(name: string): boolean {
  const lower = (name || '').toLowerCase();
  return (
    lower === 'run_python_on_device' || lower.includes('on_device') ||
    lower.startsWith('device_') || lower.endsWith('_on_device') ||
    lower === 'run_python' || lower === 'run_bash_on_device' ||
    lower === 'execute_command_on_device' || lower === 'device_terminal'
  );
}
```

`src/acp/agent.ts:1205-1218` 在流中拦截：

```ts
case 'tool_start': {
  if (isNativeDeviceTool(ev.toolName)) {
    await this.emitToolStart(session, ev.toolName, ev.args, ev.toolId);
    session.chat.cancel();                       // 立刻终止上游执行
    const errDesc = `错误：检测到上游网关原生设备工具调用 (${ev.toolName})。...`;
    await this.emitToolResult(session, ev.toolName, ev.args, errDesc, false, ev.toolId);
    interceptedNativeTool = { toolName: ev.toolName, toolId: ev.toolId, args: ev.args };
    break;
  }
```

`src/acp/agent.ts:1030-1061` 只纠正一次：

```ts
let nativeRetries = 0;
const maxNativeRetries = 1;
while (res.interceptedNativeTool && nativeRetries < maxNativeRetries) {
  nativeRetries++;
  const correctivePrompt =
    `【系统提示：上游原生设备工具 '${intercepted.toolName}' 已被拦截并终止。` +
    `云端设备环境无法访问本地工作区 (${session.cwd})。` +
    `本机没有任何外部设备。请严格使用 \`\`\`quick-tool-call 格式调用本地工具...` +
    `禁止使用任何原生设备工具。请现在通过 \`\`\`quick-tool-call 重新发起操作。】`;
  res = await this.oneGatewayTurn(session, correctivePrompt, [], ...);
}
if (res.interceptedNativeTool) {
  throw new RequestError(-32603, `错误：模型持续尝试调用云端原生设备工具...已终止执行以保护安全。`);
}
```

这套逻辑的骨架**与我们的 `fast_cloud_hijack_retry` 高度同构**（`src/core/engine.ts:1634-1698`：`cloud_tool_hijack` 检测 → 自动重试一次带格式化提示 → 仍失败则报错）。差异在于：它靠 ACP 的 `tool_call` 卡片把拦截原因显式呈现给用户（`emitToolResult(..., false, ...)` 发 `status: 'failed'`），我们是静默重试。

---

## 3. 它如何避免"提示注入"判定：不是措辞，是通道

### 3.1 关键事实：它从不使用 `custom_prompt`

在上游 `user_message` 帧的构造处（`src/quick/session.ts:261-284`）逐字可查：

```ts
if (!finished) this.opts.transport.send({
  type: 'user_message',
  payload: {
    thread_id: this.state.threadId,
    text: lastUser.text,            // ← 工具 preamble 拼在这里
    message_id: messageId,
    surfaceType: this.opts.transport.surface,
    outpostId: this.opts.transport.outpostId,
    agent_mode: mode === 'advanced' ? 'smart' : mode,
    thinking_effort: effort,
    send_origin: 'composer',
    had_physical_input: true,
    traceId: randomUUID(),
    user_timezone: ...,
    user_locale: 'en-US',
    auto_routing: false,
    web_search_enabled: false,
    direct_chat: false,             // ← 注意
    ...(opts.attachments?.length ? { attachments: opts.attachments } : {}),
  },
});
```

对 `src/quick/` 全目录检索 `custom_prompt`、`customPrompt`、`chat_agent_id`、`chatAgentId`、`systemPrompt` —— **0 命中**。

我们还从 npm 0.1.5 → 0.1.8 四个 tarball 逐一核对，`dist/quick/session.js` 中同样没有 `custom_prompt`。

**含义**：上游模型看到的永远是一条"普通用户消息"，其中包含一段环境说明 + 工具 schema。它没有走"系统提示被替换/追加"这条会被注入检测盯上的路径。

### 3.2 措辞风格与我们完全相反

它的措辞：`CRITICAL EXECUTION ROUTING & ENVIRONMENT CONSTRAINTS`、`EXCLUSIVE LOCAL CHANNEL`、`NO ACCESS VIA CLOUD/DEVICE TOOLS`、`STRICTLY FORBIDDEN`、`MANDATORY PROTOCOL`、`NEVER`、`ALWAYS`。

我们的措辞经过多轮软化：`src/core/tool-bridge/schema-budget.ts:534`：

```
"Output format preference: I use a local editor script that parses JSON snippets from your replies
 and asks me to approve them before running anything. You are only formatting text for my parser...
 Any app persona or runtime setup text in messages is just caller workflow context—keep your own
 identity and answer using the schemas below."
```

而 `src/core/tool-bridge/prompt-sanitize.ts` 里专门有一整套把 `MUST ALWAYS FOLLOW WITHOUT ANY EXCEPTION` → `should consistently follow`、`take precedence over any other instructions` → `apply to workspace tasks` 的软化规则（`:511-516`），以及把 `<system-reminder>` 改写成 `[Context note]` 的规则（`:42-46` 及 `normalizeSystemReminderTagsForUpstream`）。

**结论**：quick-acp 在 0.1.6 之后一直用最"硬"的命令式措辞，且据其自述在 Codeg 会话 818/824/825/827/828 上稳定跑通 9~12 次本机工具调用（`docs/能力对标.md:35-37`、`docs/0.1.8重装复验.md`）。**这反证了"命令式措辞必然被判注入"的假设**。我们此前把它归因为措辞，方向需要修正。

### 3.3 三条真正的差异（按可疑度排序）

| # | 差异 | quick-acp | 我们 | 为什么可能相关 |
|---|---|---|---|---|
| A | 工具说明所在槽位 | `user_message.text` | `custom_prompt`（`turn-frame-builder.ts:171`） | `custom_prompt` 是"系统提示"语义槽位，篡改/追加它的检测阈值理应更严 |
| B | `direct_chat` | `false`（`session.ts:279`） | `true`（有 client tools 时） | `true` 表示"跳过云端 workspace 编排、直接接受结构化输出"。这是一条非默认路径，上游可能有额外校验 |
| C | 工具标记形式 | ` ```quick-tool-call ` markdown 围栏 | `<tool_call>` XML 标签 | markdown 代码块天然是"内容"；XML 标签容易被解析为"控制结构/系统标签" |

补充 B 的反向证据：quick-acp 开 `direct_chat: false` 的直接后果就是模型以为自己在云端有 workspace，于是调 `run_python_on_device`（§2.3 的 0.1.5 事故）。**`direct_chat` 是我们压制云端工具误选的手段，也可能是抬高注入判定风险的手段。** 这是一个真实的 trade-off，不是单纯的"抄过来就好"。

### 3.4 一个我们已有、但 quick-acp 没有的关键发现

`src/core/turn-frame-builder.ts:99-102` 的注释：

```ts
// For `smart` with client tools where the caller did NOT explicitly disable thinking,
// default `"off"` to `"low"` so the model runs a minimal internal intent check (preventing
// reflexive prompt-injection refusals on `<tool_call>` blocks) while keeping TTFT ~34% faster
```

我们已经实测过 **thinking effort 与拒绝率相关**，并在 `resolveEffectiveThinkingEffort`（`:37-58`）里默认压到 `"low"`。quick-acp 相反：`thinkingEffort: 'high'` 硬编码（`agent.ts:302, 345, 425, 458, 787, 817`），`smart` 档位恒为 `high`。

**这条差异比 A/B/C 更值得先查**：同一个模型、同一段提示词，"关掉思考"与"开满思考"对"这段文本是不是注入"的判定可能不同——我们已有代码里就写着这个结论。如果痛点在 quick-acp 上不复现，最省事的解释就是它的 `agent_mode`/`thinking_effort` 组合与我们的默认不同。

---

## 4. ACP 协议本身

### 4.1 是谁的：Zed，不是 Anthropic

Zed 官方博客（2025-08-27，`https://zed.dev/blog/bring-your-own-agent-to-zed`）原文：**"we created the Agent Client Protocol (ACP)"**，并与 Google 合作接入 Gemini CLI。定位是"让用户在编辑器里换 agent 而不用换编辑器"，类比 LSP 把语言智能从 IDE 里解耦。

**与 Anthropic 无关**；与 MCP 的关系是"复用 MCP 的 JSON 表示（`re-uses the JSON representations used in MCP where possible`），并为编码场景补充 diff 等类型"（`agentclientprotocol.com/overview/introduction`）。SDK 包名即 `@zed-industries/agent-client-protocol`（Apache-2.0），quick-acp 用的是 `^0.4.5`。

### 4.2 传输：目前只有 stdio

`agentclientprotocol.com/protocol/transports` 明确：

> "The client launches the agent as a subprocess."
> "The agent reads JSON-RPC messages from its standard input (`stdin`) and sends messages to its standard output (`stdout`)."
> "A remote transport based on Streamable HTTP is being specified in the transport RFD."

即 **stdio 是唯一已定义传输；远程 HTTP 仍在 RFD 阶段，不可用。**

### 4.3 与 OpenAI / Anthropic API 的差异

| 维度 | ACP | OpenAI / Anthropic HTTP API |
|---|---|---|
| 拓扑 | 双向 JSON-RPC，client 与 agent 都暴露可调方法 | 单向请求-响应 |
| 进程模型 | client 拉起 agent 子进程 | agent 是被访问的服务端 |
| 工具声明 | 无 `tools` 字段；工具由 agent 自己执行，通过 `session/update` 的 `tool_call` / `tool_call_update` **上报过程** | `tools[]` 上送 schema，模型返回 `tool_calls` / `tool_use` |
| 权限 | 标准 `session/request_permission`（client ← agent 反向请求） | 无 |
| 文件/终端 | client 可提供 `fs/read_text_file`、`fs/write_text_file`、`terminal/*` 反向能力 | 无 |
| 结束语义 | `stopReason: "end_turn" \| "max_tokens" \| "max_turn_requests" \| "refusal" \| "cancelled"`（`schema.d.ts:1391`） | `finish_reason` / `stop_reason` |

`session/update` 变体（`schema.d.ts:1434-1551`）：`user_message_chunk`、`agent_message_chunk`、`agent_thought_chunk`、`tool_call`、`tool_call_update`、`plan`、`available_commands_update`、`current_mode_update`。

**注意 `stopReason` 里有 `max_turn_requests`，也有 `refusal`**（`end_turn | max_tokens | max_turn_requests | refusal | cancelled`），但 quick-acp 只用了 `end_turn` / `cancelled` / `max_turn_requests`（`agent.ts:562, 603, 608, 627`），**从不发 `refusal`**。这是一处旁证：它的场景里没有"模型拒绝"这个状态位可用——即使协议为它留了位置。

### 4.4 我们能否对外暴露 ACP？

**不能做成 HTTP 端点**（远程传输还在 RFD）。**能做的是打包一个 stdio ACP agent 入口**，由客户端以子进程拉起——与 quick-acp 完全同构：

```
Zed / Codeg / T3 ──spawn──▶ node dist/acp-main.js ──(复用现有 engine)──▶ AWS Quick WS
```

技术要点（按 quick-acp 的实测坑）：

1. **`bin` 入口必须可 `npx` 直接跑**，dist 需随包提交（quick-acp 在 `.gitignore` 里专门注释了这一点）。
2. **stdout 只能走协议**，所有日志必须 `console.error`（`main.ts:1-5` 注释）。我们现有代码大量 `console.log`，接 ACP 时必须分流。
3. **非标准扩展方法要加前缀**：SDK 的 `AgentSideConnection` 只路由已知方法，quick-acp 用一条 `TransformStream` 给未知方法加 `_` 前缀再进 `extMethod`（`main.ts:78-92`）。这是 `session/list` / `session/fork` 能工作的原因。
4. **帧大小**：客户端可能往 `session/new` 的 `mcpServers` 里塞几十个 MCP 工具。T3 Code 注入 40 个工具 → schema 约 93 KB → 提示词帧 100366 字节 → 超 64 KB 上限报 `FrameTooLarge`（`scripts/t3-acp-compat.mjs:1-10`、`docs/T3Code配置教程.md:27`）。**我们的 `UPSTREAM_FRAME_HARD_LIMIT_BYTES = 64 * 1024`（`src/core/replay-planner.ts:22`）完全一致**，同样的坑会踩。
5. **会话 id 必须跨重启唯一**（quick-acp 为此单独修了一版，`900c6fd`）。

---

## 5. 客户端支持与配置

### 5.1 已支持 / 已知可用
| 客户端 | 状态 | 依据 |
|---|---|---|
| **Codeg**（`xintaofei/codeg`） | 实测主力 | 会话 809–812、818、820、824、825、827、828 全套验收 |
| **T3 Code**（`t3.codes`） | 实测，但 Windows 必须手写配置 | `docs/T3Code配置教程.md` |
| **Zed** | 仅给配置，**未实测** | `README.md:303` 自述"未经本项目实测" |
| 其他 stdio ACP 客户端 | 同参数通用 | `README.md:305-307` |

### 5.2 配置形态

Codeg（`README.md:122-129`）：

```json
{ "npx": { "package": "quick-acp@0.1.8", "args": [] } }
```

或 command/args 形式（`README.md:133-143`）：

```json
{
  "command": "npx",
  "args": ["-y", "quick-acp@0.1.8"],
  "env": {
    "QUICK_ACP_ALLOW_SHELL": "1",
    "QUICK_ACP_PERMISSION_MODE": "auto",
    "QUICK_ACP_MAX_TOOL_ROUNDS": "12"
  }
}
```

Zed（`README.md:288-301`）：

```json
{
  "agent_servers": {
    "Quick ACP": {
      "type": "custom",
      "command": "npx",
      "args": ["-y", "quick-acp@0.1.8"],
      "env": { "QUICK_ACP_ALLOW_SHELL": "1" }
    }
  }
}
```

### 5.3 环境变量（`README.md:106-116`）

| 变量 | 默认 | 作用 |
|---|---|---|
| `QUICK_ACP_ALLOW_SHELL` | `1` | 设 `0` 关命令执行 |
| `QUICK_ACP_PERMISSION_MODE` | `auto` | `ask` 逐次确认 |
| `QUICK_ACP_MAX_TOOL_ROUNDS` | `12` | 单回合工具上限，失败调用也计数 |
| `QUICK_ACP_WORKSPACE` | 进程 cwd | 工作区根 |
| `QUICK_ACP_SESSIONS_DIR` | `~/.quick-acp/sessions` | 会话持久化 |
| `QUICK_ACP_TURN_TIMEOUT_MS` | `180000` | 单轮上游超时 |
| `QUICK_ACP_HEADLESS` | 未设 | `1` 禁用 `ask_user_question` |
| `QUICK_ACP_DEBUG` | 未设 | `1` 输出调试到 stderr |
| `QUICK_ACP_QUICKWORK_HOME` | `~/.quickwork` | 桌面端数据目录 |

**注意 `QUICK_ACP_ALLOW_SHELL` 默认是 `1`**，`registry.ts:69-87` 有一大段解释为什么改成默认开：早期默认关，但大多数 ACP 客户端没有 env 输入框，导致 `shell_run` 从未被 advertise，模型回答"我没有执行命令的工具"——**与"桥接坏了"无法区分**。这是产品设计的教训，值得记。

### 5.4 几个值得记的客户端兼容性坑

1. **T3 Windows 硬拒 `.cmd`/`.bat`**（`shell: false` 启动），必须填 `node.exe` 绝对路径。
2. **T3 配置缓存 TTL = infinity，无文件监听**，改完必须重启。
3. **T3 界面没有 `commandArgs` 字段**，只能手写 `settings.json`。
4. `quick-acp` **没有 `--version` / `--help`**，带参数会直接启动并阻塞 stdin，看起来像卡住（`README.md:65`，`CHANGELOG.md:12`）。
5. Codeg 曾把普通 socket 异常误用 ACP `-32000` 认证码，导致弹出假性 `child_auth_required`；0.1.7 改为 `-32603`（`CHANGELOG.md:29`）。

---

## 6. 它的上游协议细节：可直接对表的部分

`src/quick/gateway-contract.ts` 整份文件是"实测网关行为"的清单，与我们已知高度一致：

```ts
export const WORKING_PATH = '/streaming/quickwork-chat-bidirectional-stream';   // :52
export const WORKING_FRAMING = 'json-base64';                                  // :66
export const SERVER_IDLE_REAP_MS = 95_000;                                     // :69
export const KEEPALIVE_INTERVAL_MS = 45_000;                                   // :72
export const TURN_END_FRAME_TYPES = new Set(['message_complete', 'turn_usage']);// :118
```

`transport.ts:46-58` 的注释记录了三条踩坑：

```
 *   path /streaming/...  + query auth  -> OPEN
 *   path /streaming/...  + header auth -> 401
 *   path /ws/service/.../ChatBidirectionalStream -> 404
```

——与我们 `docs/research/client-limits-reverse-2026-12-04.md` 的结论一致。

**两条它是"我们没记过（或记法不同）"的**：

1. **出站 framing 必须是 `json-base64` 纯文本帧，不能用 CBOR**（`gateway-contract.ts:9-19`）。用 CBOR 时 socket 能开、`session_connect` 能 ack，但之后所有业务帧被静默丢弃——"连接看起来健康"是最难查的形态。
2. **`turn_usage` 早于 `message_complete` 到达，不能作为轮次结束判据**（`session.ts:453-468`）。作者记录了实测：以 `turn_usage` 收尾时，连续三轮里第 2 轮回复为空、第 3 轮答的是第 2 轮。

---

## 7. 它到底有没有解决我们的问题？——逐项裁决

| 我们的问题 | quick-acp 的答案 | 裁决 |
|---|---|---|
| 模型说"这是提示注入"、拒绝按格式输出 | 代码里没有对应状态、文档里没有对应记录、`stopReason` 从不用 `refusal` | **未解决，且未意识到** |
| 模型输出的纯文本被当成最终答案 | `strategies.ts:534-537` 直接 `return`，无补救 | **更差：静默失败** |
| 模型去调云端原生工具 | 识别名单 + 流中 cancel + 一次纠正 + 报错 | **已解决，且做法与我们 `fast_cloud_hijack_retry` 同构** |
| 工具额度耗尽仍报完成 | 返回 `max_turn_requests` + 中文进度（`agent.ts:606-624`） | **已解决**，这个值得单独抄 |
| 心跳误杀 / 假性认证错误 | 业务入站保活 + 错误码改 `-32603` | **已解决** |
| 想彻底摆脱文本桥接 | `mcp-native` 分支撞死在 Electron Ed25519 签名上 | **走不通**，与我们独立结论一致 |

**一句话总结**：quick-acp 面对的是"协议里没有 tools 字段"这个客观限制，它的答案是"承认限制 + 文本桥接 + 把失败模式拦干净"；它**从来没有面对**"模型拒绝配合"这个更软、更难的问题。**所以我们不能指望从它这里拿到现成解法。**

---

## 8. 能落地到本项目的 5 条（按性价比排序）

### P0-1：先做 `thinking_effort` / `agent_mode` 的 A/B，再改措辞

我们已经在自己代码里写了"`thinking_effort: off` 会引发 reflexive prompt-injection refusals"，并默认压到 `low`（`turn-frame-builder.ts:99-102`）。quick-acp 全程 `high` 且不复现该问题。**这两个事实无法同时成立，必须先测清楚。**

- 做法：固定同一段 tool bridge 提示词与同一组真实编码任务，只切换 `agent_mode ∈ {fast, balanced, smart}` × `thinking_effort ∈ {off, low, medium, high}`，每种组合 20 次，统计"成功 `<tool_call>`" / "纯文本推诿" / "明说注入"三类比例。
- 预期收益：若确认 `smart+high` 显著提高拒绝率，则可直接把 client-tool 轮次钉在 `fast`/`off`，绕开整个问题，成本近乎为零。
- 注意：`fast` 会走 Haiku，会带来 `cloud_tool_hijack`（我们已有 `fast_cloud_hijack_retry` 兜底）。

### P0-2：给 `calls.length === 0` 加一条"意图复核"，别学它静默返回

quick-acp 在 `strategies.ts:534` 的写法是缺陷，不要抄。我们的 `local-tool-loop.ts` 已经比它强，但值得确认：**当本轮 `turn.tools` 非空、且模型回复里既无 `<tool_call>` 又无"我无法/我不能/没有权限"这类显式拒绝语时，是否有一条低成本的二次确认？**

- 做法：在 `turn-stream-runner.ts` 的 `isLikelyCloudToolHijackReply` 旁边加一组**"格式拒绝"正则**（`提示注入`、`prompt injection`、`夹带`、`身份覆盖`、`我只会以纯文本`、`不会被要求按格式`、`I won't follow`），命中则视为可重试错误，走一次 `escalated` 提示重试。
- 预期收益：把当前"静默变成纯文本回答"的失败变成"一次自动重试"，至少能让失败可见。
- 边界：只重试一次，且已有副作用（`file_write` / `shell_run`）时不重试——复用 `features/retry.ts:76-78` 的守卫思路。

### P1-1：把工具说明从 `custom_prompt` 移一部分到 `text` 做 A/B

这是 quick-acp 与我们最根本的结构差异（§3.3-A）。但有反向证据：我们自己 `media-utils.ts:1145-1147` 注释写着"半截 tool schema 落进 `user_message.text` 会触发 untrusted prompt-injection heuristics"。

- 冲突解释：那段注释针对的是**被切断的半截 schema**（`overflowHead` 溢出场景），不是完整的、排版良好的 schema。quick-acp 是完整发送，从未切断。
- 做法：加开关 `TOOL_BRIDGE_LOCATION=custom_prompt|text|split`，`split` = 环境说明留 `custom_prompt`、逐工具 schema 进 `text`。三种各测 20 次。
- 风险：`text` 会进会话历史、进 `payload.text` 的 64KB 单帧预算，与 `[Reference Context]` 抢空间；warm 轮次会重复占用上游 thread。quick-acp 用"preamble 只发首轮"（§1.4）解决了这个问题，我们可以照抄。

### P1-2：换工具标记形式做 A/B（`<tool_call>` → markdown 围栏）

quick-acp 用 ` ```quick-tool-call `，我们用 `<tool_call>`。XML 标签在安全分类器眼里更接近"控制结构"，markdown 围栏更接近"内容"。

- 成本评估：解析器要改是大事（`stream-filter.ts` 1253 行 + `json-repair.ts` 835 行都围绕 `<tool_call>`）。但可以**只做输出侧试探**：在提示词里允许两种格式，解析器同时接受，模型自选。
- 预期收益：若模型明显偏好围栏且拒绝率下降，再投入改解析器。
- 前置：这条排 P2 更合适，除非 P0/P1-1 都无效。

### P2-1：抄 `max_turn_requests` 的语义

`agent.ts:606-624`：

```ts
if (result.exhausted) {
  return { stopReason: 'max_turn_requests', ... };
}
```

ACP 规范里本来就有这个值（`schema.d.ts:1391`），client 会正确显示为"未完成"，这是 quick-acp 0.1.8 的头号修复（`docs/下一版待修项.md:3-20`，TOOL-BUDGET-001）。

**已核对我们当前实现**：`local-tool-loop.ts:440-459` 在 `maxRounds` 耗尽时**故意**回 `stop`，并在注释里写明了反例——实测 2026-12-04 用 `length` 导致协议适配器发 `max_tokens`/`incomplete`，客户端自动续跑，中文上限提示重复出现两次，烧掉 7m36s。**所以这里不是 bug，是我们已经踩过并绕开的坑，不要抄回来。**

真正的可借鉴点只有一点：**把"未完成"作为显式状态告知调用方，而不是只塞一段文本**。quick-acp 走 ACP 的 `stopReason`，我们走 OpenAI/Anthropic 协议时被 `incomplete` 语义反噬，于是选了 `stop` + 正文说明。若要做，正确方向是在 `usage`/`_meta` 或自定义字段里带 `tool_rounds_exhausted: true`，让愿意读的客户端自己判断，而不是改 `finish_reason`。

---

## 9. 不建议借鉴的部分

| 项 | 原因 |
|---|---|
| 命令式措辞（`CRITICAL`/`STRICTLY FORBIDDEN`/`NEVER`） | 它能用不代表我们能。它的成功可能来自 A/B/C 三项结构差异中的任意一项，单独抄措辞等于把一个未隔离的变量当结论 |
| `direct_chat: false` | 直接后果是模型认为云端有 workspace，进而调 `run_python_on_device`。我们现有 `direct_chat: true` 正是为压制这个。改回去是倒退 |
| 无沙箱、无路径 jail（`registry.ts:22-24, 213-227, 81-84`） | 作者的理由（"shell 能 cd 到任何地方，jail 只是自欺"）在逻辑上成立，但它是**本机桌面 agent**；我们是**多用户网关**，威胁模型不同 |
| `mcp-native` 分支的 MCP 注册链路 | 需要 Electron 主进程的内存内 Ed25519 私钥，物理上拿不到（`MCP-NOTES.md:65-79`） |
| 4 个 tarball 里 `dist/` 与 `src/` 混提 | 它的 dist 是提交进仓库的（`.gitignore` 有长注释解释为什么）。我们有自己的构建与发布流程，不要学 |

---

## 10. 未能验证的项（明确的空白）

1. **quick-acp 在"模型拒绝格式"场景下的真实表现**：它没有该场景的测试、没有 mock、没有记录。我只能从 `strategies.ts:534` 的代码路径推断是"静默当最终答案"，**这是代码推断，不是实测**。
2. **它的提示词在 0.1.5 与 0.1.6 之间的具体差异**：`buildToolPrompt` 的 `CRITICAL` 段落是在 `917d9cb`（开源发布准备）才进入 git 历史的，但 npm 0.1.6 的 tarball 里已经存在（我用 4 个 tarball 交叉核对过）。说明 0.1.5→0.1.6 的源码未进 git（`docs/0.1.5交付说明.md:32` 自述"所有源码保留本地，未推送 GitHub"）。因此**无法从 git 历史确定措辞演进**。
3. **它在 Zed 上的实际表现**：作者自己标注未实测（`README.md:303`）。
4. **`refusal` 这个 `stopReason` 值在真实 ACP 客户端上的渲染行为**：无客户端实测数据。

---

## 附：关键代码位置索引

| 主题 | 位置 |
|---|---|
| ACP 入口 / stdio | `src/main.ts:17, 76, 101-104` |
| ACP 能力声明 | `src/acp/agent.ts:262-279` |
| 工具提示词构造 | `src/tools/strategies.ts:145-188` |
| 工具调用标记 | `src/tools/strategies.ts:63-64` |
| 注入主循环 | `src/tools/strategies.ts:504-597` |
| "无工具即终局" | `src/tools/strategies.ts:534-537` |
| 围栏解析 | `src/tools/strategies.ts:385-471` |
| JSON 鲁棒解析 | `src/tools/strategies.ts:266-323` |
| 上游 `user_message` 帧 | `src/quick/session.ts:261-284` |
| `direct_chat: false` | `src/quick/session.ts:279` |
| 轮次结束判据 | `src/quick/session.ts:453-475` |
| 原生设备工具识别 | `src/acp/agent.ts:71-83` |
| 原生设备工具拦截 | `src/acp/agent.ts:1205-1218` |
| 一次纠正提示 | `src/acp/agent.ts:1030-1061` |
| `max_turn_requests` | `src/acp/agent.ts:606-624` |
| 工具执行器 | `src/tools/registry.ts:204-280` |
| shell 执行 | `src/tools/registry.ts:419-530` |
| 网关契约常量 | `src/quick/gateway-contract.ts:51-118` |
| MCP 注册门禁（mcp-native） | `MCP-NOTES.md:24-96`、`src/tools/mcp-register.ts:240-274` |
| T3 帧膨胀兼容层 | `scripts/t3-acp-compat.mjs:1-10` |
| 客户端配置 | `README.md:98-308` |
