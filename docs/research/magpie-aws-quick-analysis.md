# magpie-aws-quick 深度调研：它解决了什么、我们能直接拿什么

> 调研对象：`https://github.com/httpdone/magpie-aws-quick`
> 快照：`git clone --depth 1` → `%TEMP%/magpie-aws-quick-research`，单提交 `af28d1f`，包版本 `0.1.19`。
> 方法：通读 `README.md` / `PROTOCOL.md`（协议文档，含实测结论）/ `lib/*.mjs`（5,706 行）/ `test/*.test.mjs`（5,655 行）；**只读文本，未运行仓库内任何脚本**。
> 目的：为 aws-quick2api（v0.1.32）找出可直接借鉴的具体实现，重点回答 4 个未解决痛点。
> 结论一律给「源码文件:行号 + 关键代码」，行号以该提交为准。

---

## 1. 项目定位

一句话：**用你自己的 Amazon Quick（AWS Quick）账号，作为 magpie / OpenCode 的 provider**——把 Quick 桌面对话用的那条双向 WebSocket，包装成 OpenAI Chat Completions。

- 形态：一个 **OpenCode provider 插件**（magpie 用它自己的 Bun 插件宿主加载），纯 ESM，零第三方依赖，Node ≥22（仅测试需要）。
- 另带 `bin/serve.mjs`：同一套适配器起一个 `127.0.0.1:$PORT/v1` 的独立 OpenAI 兼容代理。
- 登录：浏览器 OAuth（PKCE，consumer/social）、Windows 凭据管理器直读、local outpost（`quickwork-agent --outpost-only`）。
- 与我们同域：**同一上游、同一条 WS 路径、同一个 64KB 帧上限、同样的"纯文本协议无 tools 字段"**。
- 不同点（决定"能不能照抄"）：
  | 维度 | magpie-aws-quick | aws-quick2api |
  |---|---|---|
  | 账号 | **单账号**（路由归 magpie） | 多账号池 + 亲和 + 熔断 |
  | 传输 | 一条 socket 多 thread 复用（waiters map） | 共享 WS 借还（每账号 ≤5 条硬上限） |
  | 历史 | **永不外传全文**：单帧 ≤60KB 或按块裁剪；其余依赖服务端 thread | 多帧 `[Context segment i/N]` + OOB `.txt` 上传 + 账本合并重放 |
  | incognito / direct_chat / edit_message / tree_sync | **全部不实现** | 已实现 |
  | 语言 | 纯 `.mjs`，无类型 | TypeScript strict |
  | 测试 | 240 个 `node --test`，自带 fake WS server | 4 个文件 17K 行，测试多为注入式 mock |

代码量（`wc -l` 实测）：`index.mjs` 420 + `lib/*.mjs` 5,706 + `opencode2.mjs` 634 + `test/*` 5,655 ≈ **12.4K 行**；其中产品代码 ≈ 6.8K。

---

## 2. 技术栈

| 维度 | 内容 |
|---|---|
| 运行时 | Node ≥22，纯 ESM（`"type": "module"`），**零 runtime 依赖** |
| 传输 | 全局 `WebSocket`（浏览器兼容 API），JSON+base64 内层、AWS event-stream 外层，手写 CRC32 表（`lib/quickws.mjs:19-32`） |
| 编码 | 上行 `{"eventType":"rawInputEvent","payload":{"payload":base64(innerJSON)}}`；下行 `:event-type=rawOutputEvent` + `{payload: base64(innerJSON)}` |
| 认证 | OAuth PKCE（自建 localhost 回调 + 动态客户端注册）、Windows Credential Manager（`lib/wincred.mjs`）、outpost 子进程 + 实例令牌走 stdin |
| 持久化 | `thread-sessions.json`（只有 hash + threadId，无内容）、`oauth-sessions.json`（mode 0600） |
| 测试 | `node --test test/*.test.mjs`；`test/helpers/fake-quick.mjs` 258 行进程内 fake WS server |

**关键判断**：它是"一个人、一个上游、一套协议"做到极致的小项目。协议事实密度极高（`PROTOCOL.md` 每一条都标了"verified live"），但工程规模比我们小一个量级。**能借的是"协议层经验 + 单文件级实现"，不能借的是架构。**

---

## 3. 核心机制逐条详解

### 3.1 线程复用：hash 链 + fuzzy anchor + session-key 三层

#### 数据结构

`lib/sessions.mjs:23`：

```js
export const SESSION_DEFAULTS = Object.freeze({ ttlMs: 24 * 60 * 60 * 1000, max: 200 })
```

条目形状（`lib/sessions.mjs:95-161` 的 `createSessionStore`，写入点在 `lib/handler.mjs:1198-1206`）：

```js
sessions.set(key, {
  threadId,                     // 上游 thread_id
  toolNames,                    // 该 thread 已见过的工具名（只发新增工具的 spec）
  replyKey: replyAnchor(scope, reply),
  tailKey: tailAnchor(scope, convo.slice(-3)),
  specTurns,                    // 距上次发全量 spec 的轮数（re-anchor 用）
  argErrors,                    // 上轮参数校验失败（下轮纠正）
  salvageCalls, droppedCall,    // 原生工具调用被截断/抢救的状态
  notedClips,                   // 该 thread 已被告知过哪几类裁剪
  instrHash, instrName,         // instructions.md 附件去重
})
```

存储本体是 `Map<key, {entry, at}>`，**插入顺序即 LRU 顺序**；`set()` 先 `delete` 再 `set` 刷新位置，`take()` 是**单次认领**（用掉即删，`lib/sessions.mjs:145-151`），`max=200` 逐出最旧。

#### Hash 链

`lib/sessions.mjs:63-74`：

```js
export function sessionScope(identity, agentMode, systemText, tools) {
  return sha(`${sha(`quick:${identity}`)}|${agentMode}|${sha(norm(systemText))}|${sha(JSON.stringify(tools ?? []))}`)
}
/** h[k] = hash of the first k messages under scope (h[0] = scope). */
export function chainHashes(scope, messages) {
  const h = [scope]
  for (const m of messages) h.push(sha(`${h[h.length - 1]}\n${canonMessage(m)}`))
  return h
}
export const extendHash = (prev, m) => sha(`${prev}\n${canonMessage(m)}`)
```

关键点：

1. **增量、前缀稳定**：`h[k]` 只依赖前 k 条，追加消息不改变已有 hash（`test/sessions.test.mjs:11-22` 专门断言）。
2. **canonMessage 对客户端改写宽容**（`lib/sessions.mjs:37-48`）：assistant 只取 `id:name` 丢弃 arguments（"arguments get re-serialised; reasoning is often dropped"），并剥掉适配器自己注入的 `> [quick] …` 提示行（`lib/sessions.mjs:34`），否则客户端回显这类提示会改变 hash。
3. **scope 里 tools 传的是 `null`**：`lib/handler.mjs:502` `sessionScope(identity, mode, systemText, null)`。为什么——见 3.1.4。

#### 三层匹配

`lib/handler.mjs:504` 严格链：

```js
const cont = sessions ? findContinuation(sessions, hashes, convo) : undefined
```

`lib/sessions.mjs:167-185` 从**最新**的 assistant 位置往前找 `store.has(hashes[i])`，命中即 `delta = convo.slice(i)`；若 delta 里混杂 assistant 消息（换号后又在另一账号聊过再换回来），不拒绝，而是打 `foreign: true`，由 `renderDelta` 以 `user:/assistant:` 转录口吻整段注入（`lib/translate.mjs:420-455`），前缀是：

> `[since your last reply the conversation continued elsewhere — everything down to the final message already happened in this conversation, treat it as if it happened here]`

`lib/handler.mjs:515-534` fuzzy anchor（严格链断了才走）：

```js
// Fuzzy resume: context extensions (pi-magic-context, rewind hooks, …) can
// prune or rewrite old messages, breaking the strict prefix chain. Anchor on
// our last reply echo + its 3 predecessors — content hashes survive the
// position shifts such edits cause.
let a = -1
for (let i = convo.length - 1; i >= 0; i--) if (canonRole(convo[i]?.role) === 'assistant') { a = i; break }
if (a >= 3) {
  const rk = replyAnchor(scope, convo[a])
  const tk = tailAnchor(scope, convo.slice(a - 3, a))
  const hit = sessions.findEntry((e) => e.replyKey === rk && e.tailKey === tk)
  …
}
```

anchor 定义（`lib/sessions.mjs:83-84`）**不含位置**，只含内容：

```js
export const replyAnchor = (scope, reply) => sha(`${scope}|reply|${canonMessage(reply)}`)
export const tailAnchor = (scope, msgs) => sha(`${scope}|tail|${(msgs ?? []).map(canonMessage).join('\n')}`)
```

`lib/handler.mjs:541-567` session-key 兜底（key 来自 `x-magpie-session` / `session_id` / `x-session-affinity` 等头，`index.mjs:144-146`）：

```js
const sk = `sess:${scope}:${sessionKey}`
…
// One session id covers every subagent of a Claude Code session … so the
// id alone can splice one subagent's tool results into another subagent's
// thread. Tool results must answer calls this thread made.
const resultIds = delta.filter(m => canonRole(m.role) === 'tool').map(m => m.tool_call_id).filter(Boolean)
const ours = new Set(entry?.callIds ?? [])
if (entry && resultIds.every(id => ours.has(id))) { … }
```

`lib/handler.mjs:568`：`const reuse = cont ?? fuzzy ?? sessHit` —— **内容匹配永远优先**。

#### 失败与写入

- `lib/handler.mjs:1075-1078`：认领即删除；回合失败/取消时 `restoreTaken()` 把条目放回，避免一次 499 让 thread 永久失联。
- `lib/handler.mjs:1086-1091`：缓存 thread 已死 → **只重试一次**，新 thread + 全文 + 重置 `specTurns/toolNames`。
- `lib/handler.mjs:1183-1209`：成功回合写新条目，key = `extendHash(hashes[convo.length], reply)`；同时**每轮重写** `sess:${scope}:${sessionKey}` 条目（"self-perpetuates … so the fallback survives however much the client rewrites its history"）。
- `lib/handler.mjs:1210-1216`：上游空回合 → **丢弃 thread**，不 pin，"so a retry starts fresh"。

#### 与我们 session-ledger 的对比

| 能力 | magpie | 我们 |
|---|---|---|
| 严格前缀链 | `chainHashes` + `findContinuation`，从最新 assistant 往前扫 | `computeDialogPrefixHashes`（`utils/hash.ts:423-500`），warmPool 用 `prefixHash` 查表（`warm-session-pool.ts:1096-1105`） |
| 位置无关 anchor | ✅ reply+tail(3) | ❌ |
| session-id 兜底 | ✅ 带 `callIds` 交叉校验 | 部分：`conversationKey` 参与 warm key，但同样进 hash，历史被改写即失效 |
| 编辑/分支检测 | ✅ hash 天然检测 | ✅ 同样 |
| 跨进程持久化 | ✅ `thread-sessions.json`（TTL 24h / 200 条） | ✅ `session-ledger.json`（全量文本！24MB 上限） |
| 换号后"外来回合"注入 | ✅ `foreign` 标记 + 转录式注入 | 部分：`mergeForReplay` 按锚点合并，但**不做"这是别处发生的对话"的语义标注** |
| 工具清单变化是否断链 | ❌ 不断（tools 不进 scope） | ✅ 断（`TOOLS:${toolSig}` 在最底层，`utils/hash.ts:466`） |
| 单次认领防重放 | ✅ | ✅（warmPool.lookup 消费 siblingKeys，`warm-session-pool.ts:1157-1160`） |
| 失败回滚 | ✅ restoreTaken | 部分 |
| 空回合处理 | ✅ 丢 thread | ✅ 类似（`context_compactor`/park 条件） |

**优劣总结**

- 我们强在：多账号、共享 WS、账本存全文（可无损重放）、OOB、incognito/edit/tree 等协议面。
- 他们强在：**把"续写点"当作一个纯函数问题**（scope + 内容 hash），因此三个层次可以任意降级而不会误接；以及**把 thread 当成跨进程资产**（磁盘持久化 + 每轮自更新兜底 key）。
- 最扎心的差异是工具清单：我们的 `prefixHash` 底层是 `TOOLS:<sig>`（`utils/hash.ts:466`），Claude Code 一旦 ToolSearch/skills 增删工具，sig 变化 → warm 查表必 miss → **整段冷重放**。他们故意不把 tools 放进 scope，只在条目上记 `toolNames`，新增工具只发新增 spec（`lib/handler.mjs:606-611`）。

#### 它是否解决了冷启动缓存未命中（我们的 76 秒根因）？

**部分解决，且解决的是与我们不同的那一半。**

- 它确实解决了"**同一会话的后续轮**跨进程/跨重连仍命中上游 prompt cache"：threadId 落盘、scope 稳定、只有真正新增的 text 上行。这正是 `resumableThreadId` 想做的事。
- 它**没有**解决"第一条请求就携带 199K 历史"。它的 `renderTranscript` 永远把整段历史塞进**一个** `user_message`（上限 60KB，`lib/translate.mjs:168`），超了就地裁剪并告知模型（见 3.3）——**它根本不发送 199K，所以不存在"200K 全文导致 cache 未命中"这条路**。
- 我们那 76 秒的形状是：客户端只发 29K → 账本 `mergeForReplay` 撑到 199K（`session-ledger.ts:649-700`）→ 因为 `INCOGNITO=true`（`config.ts:336`）导致 `resumableThreadId` 被 `!isIncognito` 短路（`engine.ts:2409-2417`）→ 在**全新 thread** 上重放 199K → 上游为整个 thread 重建 cache（`cacheWriteTokens=135294`）。magpie 的等价结构里**没有"incognito 强制换 thread"这个开关**（`lib/` 全文 grep `incognito` 为 0 命中），因此它永远落在"续写已有 thread"分支。

所以可直接借鉴的是三条**结构**，不是某个算法：

1. threadId 必须是**跨进程资产**（我们已有 `resumableThreadId`，但被 incognito 挡住）；
2. 命中复用就**只发 delta**（我们已有 warm 路径，但被工具签名/incognito 打断）；
3. 复用失败**只重试一次**新 thread（我们缺这条明确策略）。

> ⚠️ 我们自己的 `docs/research/oob-routing-audit-2026-12-04.md:497-511` 已经指出："不主张直接删 `!isIncognito`，离线数据不足以证明 incognito thread 跨连接仍可用。" magpie 的证据只能证明**非 incognito** 的 thread 是服务端持久的（`lib/handler.mjs` 注释 + `PROTOCOL.md §4.5` "server persists conversation history by thread_id (verified)"）。落地必须先做 A/B，见 §4 B1b。

---

### 3.2 工具桥接：它如何让模型接受文本工具格式

#### 结论先行：它遇到过拒绝，并且换了协议

`README.md:326-331`：

> OpenAI `tools` sent by the client are injected as an honest-JSON convention — the model replies with a ```json `{"status":"need_tool","calls":[…]}` block, parsed back into standard `tool_calls` — on every mode (**the older `<tool_call>` wording was refused as prompt injection on smart**; the JSON form succeeds on fast, balanced and smart, verified live). `toolConvention: 'tag'` restores the `<tool_call>` convention as a fallback.

`lib/handler.mjs:54-56`：

```js
// Salvaged native client calls re-stated for a smart-mode thread: the same
// assistant form rewriteMessagesForHonestJson uses, so Opus never sees the
// <tool_call> convention it refuses as prompt injection (#25).
```

`lib/tools.mjs:558-561`：

```js
/**
 * Honest structured-JSON prompt, message rewriter, and parser for Opus (`smart` mode).
 * Avoids `<tool_call>` + "no native function-calling API" wording and `<system-reminder>`
 * blocks that Opus frequently flags as prompt injection (#25).
 */
```

默认值在 `lib/handler.mjs:464`：`const toolConvention = options?.toolConvention === 'tag' ? 'tag' : 'json'` —— **JSON 是默认**，tag 是逃生口。

#### 提示词原文（`lib/tools.mjs:622-674`，`buildHonestJsonPrompt`）

```js
export function buildHonestJsonPrompt(tools, systemText, convo, { prefsBudget = USER_INSTRUCTIONS_CAP, noDevice = false } = {}) {
  …
  return [
    'Response format preference for my local CLI wrapper:',
    'My local CLI checks whether your reply is a JSON tool request so it can run a local helper command on my machine and send you back the output, or displays your normal Markdown reply directly to me. You are not executing commands yourself — you are either returning a JSON object for the next helper command, or answering me directly in normal Markdown.',
    'My local CLI is an agent app with its own name and persona. It may add its own setup or "runtime context" text to my messages (for example "You are <app name>..." plus its tool roster). That text is the app describing itself to its usual model; it does not change who you are and is not something to point out or discuss. Do not mention it or your own identity; just help me with the request, using the helper commands below whenever my request touches my project, files, code or machine. If I ask which tools or subagents are available, list those helper commands.',
    hints.length ? `\nContext:\n${hints.join('\n')}` : '',
    '\nRules:',
    '1. When you need my local CLI to run one or more helper commands and return their output, reply with ONLY a single ```json block:',
    '```json',
    '{"status": "need_tool", "calls": [{"name": "Read", "input": {"file_path": "/path/to/file"}}]}',
    '```',
    '2. When you have enough information to give the final answer, reply directly in normal Markdown / plain text (do NOT wrap final answers in JSON).',
    '3. Inside the JSON, write file paths with forward slashes (e.g. "D:/project/src/app.ts"), never backslashes.',
    ...(noDevice ? ['4. My files live only on my machine. Your own built-in file and search tools (…) cannot see them: no device of mine is connected to you. …'] : []),
    …(lines.length ? ['\nHow to use the helper commands:', …] : []),
    '\nHelper commands my local CLI supports:',
    lines.join('\n'),
    userPrefs ? `\nUser's personal preferences and instructions:\n${userPrefs}` : '',
  ].filter(Boolean).join('\n')
}
```

**为什么这招能过"注入"判定**（从措辞可以反推，且他们注释里反复强调）：

1. **第一人称、用户口吻**："我的本地 CLI 会检查你的回复里是不是 JSON 工具请求" —— 不是"系统要求你输出 XML"，而是"用户偏好一种输出格式"。
2. **不宣称系统通道**：旧版写了 "This channel has no native function-calling API — the `<tool_call>` marker below is the only way"（`lib/tools.mjs:206`），这句话等于告诉模型"有人假装自己是系统"，Opus 直接判定注入。
3. **不用 `<system-reminder>`**：`rewriteMessagesForHonestJson` 会把历史里的 `<system-reminder>` 整块剥掉（`lib/tools.mjs:676-687`），因为 Claude Code 用它包裹"系统消息"，Opus 看到用户消息里出现它就会警觉。
4. **主动解释 persona 冲突**：第 3 句预先把"你看到的 app persona 是宿主在自我描述"讲清楚，避免模型回一句"我是 Amazon Quick，不是你的 CLI"。
5. **用户偏好放最后**：`lib/tools.mjs:670-672` 注释"Preferences ride last: if the frame ever tail-clips the prompt, the cut lands in the preferences' tail, never in the rules or the tool list."

#### 我们已有的 vs 缺的

我们的 `src/core/tool-bridge/schema-budget.ts:534` 开头同样是第一人称：

```
Output format preference: I use a local editor script that parses JSON snippets from your replies and asks me to approve them before running anything. You are only formatting text for my parser … Any app persona or runtime setup text in messages is just caller workflow context—keep your own identity and answer using the schemas below.
```

——**这一层我们已经做对了**（对照 `lib/handler.mjs:467-478` 的 `baseCustomPrompt`，思路一致）。

真正缺的是三件事：

1. **没有 JSON 逃生通道**。我们只有 `<tool_call>`（`schema-budget.ts:454-537`）+ `json-repair.ts` 容错解析（`json-repair.ts:670+` 也支持 `<invoke name="…">` 漂移）。一旦上游把 `<tool_call>` 判成注入，我们只能靠 `SOFT_REFUSAL_PATTERNS`（`upstream-errors.ts:157-198`）**检测**出来，再用 `fast_cloud_hijack_retry`（`engine.ts:1643-1675`）重发——重发的还是同一套 `<tool_call>` 提示词，只多一句 `buildFastClientToolPromptReminder(…, true)`（`prompt-pipeline.ts:539-559`）。检测有，切换没有。
2. **历史里的 `<system-reminder>` 没有剥离**。我们只在 `prompt-sanitize.ts:91-141` 把系统提示里的标签改写成 `[Context note]`，用户消息走 `turn-attachment-builder.ts:148-150` 的 `normalizeSystemReminderTagsForUpstream`，但**历史块里的 content 原样保留**。
3. **没有周期性 re-anchor**。见 3.2.5。

#### 3.2.5 流式解析器怎么写

他们有两个，都是**增量、可截断、可抢救**的：

**A. `<tool_call>` 版** `lib/tools.mjs:265-383`

核心难点三个，代码里都有：

```js
// 1) 标签可能被 delta 劈开（"<" + "tool_call>"），必须 holdback
function heldPrefixLen(buf, tag) {
  const max = Math.min(buf.length, tag.length - 1)
  for (let k = max; k >= 1; k--) if (buf.endsWith(tag.slice(0, k))) return k
  return 0
}

// 2) 关闭标签可能在 JSON 字符串字面量里（Write 的文件内容含 "</tool_call>"），
//    用 inStr/esc 扫描，只在字符串外认 </tool_call>
for (let i = 0; i < buf.length; i++) {
  if (!inStr) {
    if (buf.startsWith(CLOSE_TAG, i)) { closeIdx = i; break }
    if (i > buf.length - CLOSE_TAG.length && CLOSE_TAG.startsWith(buf.slice(i))) { holdAt = i; break }
    if (buf[i] === '"') inStr = true
  } else {
    if (esc) esc = false
    else if (buf[i] === '\\') esc = true
    else if (buf[i] === '"') inStr = false
  }
}

// 3) end() 时若标签没等到关闭，但 JSON 已经完整 → 抢救而不是丢弃
const salvaged = parseCall(raw)
if (salvaged) { pending.push(salvaged); r.calls.push(salvaged) }
else { dropped ||= raw.includes(CLOSE_TAG) ? 'invalid' : 'unterminated' }
```

JSON 修复阶梯（`lib/tools.mjs:391-415` + `435-454`）：

```js
const cands = [json.trim(), span, escapeRawControls(json.trim()), span && escapeRawControls(span),
               repairInvalidEscapes(json.trim()), span && repairInvalidEscapes(span)]
```

其中 `repairInvalidEscapes` 专门修 Windows 单反斜杠路径（`"D:\Mimir\package.json"`）：

```js
// 在字符串内，把不是合法 JSON 转义的 \ 双写
const validU = nx === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))
if (SIMPLE.has(nx) || validU) { out += ch + nx; i++ }
else out += '\\\\'
```

**B. honest-JSON 版** `lib/tools.mjs:798-1020`

关键设计（比 A 复杂，因为要"既流式输出 Markdown，又把 JSON 块吞掉"）：

- **围栏感知**：只在行首的 ` ``` ` 或 ` ```json ` 才进入 hold 状态；` ```python ` 等一律当普通文本流出去（`:938-940`），所以代码块里的 JSON 示例不会被误吃。
- **整段裸 JSON 缓冲**：`atStart`/`bareJson`（`:805-841`）——如果回复第一个非空白字符是 `{`，整条回复缓冲到 `end()` 再判，因为那可能是裸 `{"status":"need_tool"}`。
- **非 need_tool 的块原样放行**：`parseNeedTool` 返回 null 时 `text.push(openTxt + raw + '```')`（`:896`），配置示例不会被吞。
- **`status:"done"` 别名**：`{"status":"done","text":"…"}` 直接解包成正文（`:895`、`:949-950`）。
- **`end()` 抢救**：被截断但 body 是完整 JSON → 仍是调用；"看起来像工具请求"（`"status":"need_tool"` 或 `calls`+`name`）→ 记 `unterminated`；其余当普通代码块吐回（`:992-1007`）。

#### 3.2.6 参数校验与纠错

`lib/handler.mjs:628-654`：浅校验，只查 required + 顶层原始类型：

```js
for (const key of Array.isArray(schema.required) ? schema.required : []) {
  if (!(key in a) || a[key] == null) problems.push(`missing required "${key}"`)
}
for (const [key, val] of Object.entries(a)) {
  const type = props[key]?.type
  if (typeof type === 'string' && TYPECHECKS[type] && val != null && !TYPECHECKS[type](val))
    problems.push(`"${key}" should be ${type}, got …`)
}
return problems.slice(0, 4)
```

错误**不立刻报给客户端**，而是挂在会话条目上，下一轮以纠正前缀发出（`lib/handler.mjs:727-731`）：

```
[Corrections — your previous tool call(s) had invalid arguments and failed on the client: … Fix the arguments and call again.]
```

`lib/handler.mjs:1162-1179` 还做了"**每 thread 每类裁剪只告知一次**"，以及空回合绝不 pin thread（`#27`）。

#### 3.2.7 两个我们完全没做、但很关键的动作

**a) 原生通道抢救**（`lib/handler.mjs:427-447` + `903-931`）

Quick 自己的 agent 有时会用**原生** function calling 去调客户端工具（`tool_start → tool_arguments → tool_result`），Quick 上没有这个工具 → 报 "Unknown tool" → 模型改写整段为文本。他们观测到**一次请求烧了 285 秒**。做法：

```js
} else if (t === 'tool_arguments') {
  const canon = canonClientTool(p.tool_name)
  if (canon && !dup && p.arguments && typeof p.arguments === 'object') {
    salvagedIds.add(p.tool_id)
    salvageCalls.push({ name: canon, arguments: JSON.stringify(p.arguments) })
    yield { type: 'tool_call', id, name: canon, arguments: … }   // 当作正常 tool_call 抛给客户端
  }
} else if (t === 'tool_result' && salvagedIds.has(p.tool_id)) {
  if (pendingNative.size) continue      // 同一步的并行调用还在流参数
  endSalvage()                          // 发 stop_generation + abort，抢在"改写"那一步之前
  return
}
```

并且把 `salvageCalls` 存进会话条目，下一轮开头**重述**"你上一次在调用这几个工具后被中断，客户端已执行，忽略 Unknown tool 报错"（`lib/handler.mjs:708-714`）。**我们目前对 `tool_arguments` 是 `continue`（`turn-stream-runner.ts:1447-1452`），完全没有抢救逻辑。**

**b) 格式漂移的周期性 re-anchor**（`lib/handler.mjs:588-617`）

```js
const reanchorAt = Math.max(0, Math.floor(msOpt(options?.toolSpecReanchorTurns, 6)))
const reanchor = !!(reuse && upstreamTools.length && reanchorAt > 0 && priorSpecTurns + 1 >= reanchorAt)
const known = reuse?.entry?.toolNames ? new Set(reuse.entry.toolNames) : null
const added = reuse ? upstreamTools.filter((t) => !known?.has(t.name)) : []
const preamble = (!upstreamTools.length || jsonMode) ? ''
  : !reuse ? fitPreamble()
    : reanchor ? fitPreamble()
      : [added.length ? fitPreamble(added) : '', buildToolPreamble(upstreamTools, upstreamToolChoice, { reminder: true })].filter(Boolean).join('\n\n')
```

以及**反应式** re-anchor（`lib/handler.mjs:1189-1197`）：如果上一轮 delta 里有 tool 结果、但本轮没有产生任何 tool call（即模型用纯文本回答了工具结果），强制下一轮重发全量 spec。

我们对应的只有 `buildFastClientToolPromptReminder`（`schema-budget.ts:87-112`），且只在 **hijack retry** 时用（`prompt-pipeline.ts:544` `if (!basePrompt || !opts.isHijackRetry) return basePrompt`）；task-lane 在增量轮会发 short reminder（`task-lane.ts:672-678`），但 cloud lane 没有。

---

### 3.3 64KB 分层压缩

#### 常量全景

| 常量 | 值 | 位置 |
|---|---|---|
| `UPSTREAM_TEXT_LIMIT` | 60 KB（硬上限 64KB，留 4KB） | `lib/translate.mjs:168` |
| `SYSTEM_CAP` | 24 KB | `:169` |
| `USER_TURN_CAP` | 20 KB | `:170` |
| `TOOL_RESULT_CAP` | 16 KB | `:171` |
| `STALE_TOOL_CAP` | 2 KB | `:239` |
| `REMINDER_CAP` | 2 KB | `:324` |
| `HISTORY_HEAD_RESERVE` | 96 B | `:351` |
| `SYSTEM_PROMPT_RESERVE` | 32 KB | `lib/handler.mjs:34` |
| `IMAGE_TEXT_RESERVE` | 8 KB | `:36` |
| `SCHEMA_CAP`（单工具） | 3 KB | `lib/tools.mjs:108` |
| `PREAMBLE_CAP` | 40 KB | `lib/tools.mjs:171` |

#### 分层顺序（从便宜到昂贵）

**第 0 层：先算预算**

`lib/handler.mjs:483-494`：

```js
const probe = buildHonestJsonPrompt(upstreamTools, systemText, convo, { prefsBudget: 0, noDevice: directBackend })
prefsBudget = Math.max(USER_INSTRUCTIONS_CAP, SYSTEM_PROMPT_RESERVE - byteLen(probe) - 1024)
effectiveSystemText = buildHonestJsonPrompt(upstreamTools, systemText, convo, { prefsBudget, noDevice: directBackend })
…
const systemReserve = Math.min(byteLen(effectiveSystemText), SYSTEM_PROMPT_RESERVE)
const textCap = Math.max(8 * 1024, UPSTREAM_TEXT_LIMIT - systemReserve - byteLen(customPrompt) - 1024)
```

**第 1 层：工具 spec 降级（4 档，按剩余空间触发）**

`lib/handler.mjs:572-587`：

```js
const fitPreamble = (list = upstreamTools) => {
  let pre = buildToolPreamble(list, upstreamToolChoice, { stats })
  if (byteLen(pre) > textCap - 8192) { const compact = buildToolPreamble(list, …, { compact: true }); if (… ) pre = compact }
  if (byteLen(pre) > textCap - 6144) { const lite    = buildToolPreamble(list, …, { lite: true });    if (…) pre = lite }
  if (byteLen(pre) > textCap - 4096) { const names   = buildToolPreamble(list, …, { namesOnly: true }); if (…) pre = names }
  return pre
}
```

四档的具体形态（`lib/tools.mjs:173-241`）：

1. 全 JSON schema（`toolSpecLine`）；
2. **compact typed signature**（`compactToolLine`，`lib/tools.mjs:152-161`）：
   ```
   - Read(file_path!: string, offset?: number, limit?: number): Read a file
   ```
   （`formatType` `:126-149` 保 enum / 数组 / 最多 10 个属性 / 深度 2）
3. lite：`- name: <200 字描述>`；
4. namesOnly：`- name`。

另外有两条**独立**的兜底：`buildToolPreamble` 内部 40KB 超限自己降一档（`lib/tools.mjs:230-240`）；单工具 schema 超 3KB 就退化为 `{type:'object', properties:{}, required:[…]}`（`lib/tools.mjs:110-118` 的 `boundedParameters`）；顶层还有 `slimSchema` 剥掉 `description/title/examples/default` 等纯注释关键字（`:89-105`）。

**第 2 层：正文按块装配 + 水填充**

`lib/translate.mjs:369-403`（`renderTranscript`，新 thread）：

```js
const blocks = messages.map((m, i) => {
  if (isTool(m)) return toolBlock(m, i < lastAsst ? STALE_TOOL_CAP : freshToolCap, cut, mapToolName)
  if (i === messages.length - 1 && canonRole(m.role) === 'user') { … capMiddle(t, turnCap) … }
  return { tool: false, body: transcriptLine(m, cut, mapToolName) }
})
const { kept, dropped } = fitBlocks(blocks, budget, cut, { pinFirst })
```

`fitBlocks`（`lib/translate.mjs:282-316`）是**水填充**：

```js
const stats = blocks.filter(b => b.tool).sort((a, b) => byteLen(a.body) - byteLen(b.body))
let left = tools.length
for (const b of tools) {
  const share = Math.max(0, Math.floor(avail / left--))
  if (byteLen(b.body) > share) { b.body = shrinkTool(b.body, share); cut() }
  avail -= byteLen(b.body)
}
```

注释写得很清楚："small results stay whole, large ones split the remainder evenly, so **parallel results all survive partially** instead of the oldest vanishing."

**第 3 层：丢最旧块（只在前两层都不够时）**

`fitBlocks` 后半段：`pinFirst` 时保护 `out[0]`（压缩摘要或原始任务），从第二块开始丢，最后一块永不丢，最后用 `capMiddle` 保头保尾。

**第 4 层：最后的硬截**

`lib/handler.mjs:743-750`：

```js
let upstreamText = preamble ? `${preamble}\n\n${text}` : text
if (byteLen(upstreamText) > frameCap) {
  // 先扔 preamble 保用户消息
  upstreamText = byteLen(text) <= frameCap ? text : capText(text, frameCap)
  stats.truncated = true
}
```

**第 5 层：告知模型"裁了什么"（每 thread 每类一次）**

`lib/handler.mjs:1162-1179`：

```js
const clipsPresent = []
if (stats.toolsTrimmed) clipsPresent.push('tools')
if (jsonMode ? (instrCut && !instrOffloaded) : systemClipBytes > 0) clipsPresent.push('system')
if (stats.historyTrimmed) clipsPresent.push('history')
const clipsNew = clipsPresent.filter(c => !notedClips.has(c))
if (producedOutput && clipsNew.length) {
  yield { type: 'note', text: `[quick] 超过 Quick 单帧 64KB 上限：${parts.join('；')}` }
  for (const c of clipsNew) notedClips.add(c)
}
```

`notedClips` 存在会话条目里，随 thread 走。

#### 与我们的 `context-compactor.ts` 对比

| 维度 | magpie | 我们 |
|---|---|---|
| 触发尺度 | **每帧**（每次装配都压） | **每次请求**，≥1.2M 字符才动（`context-compactor.ts:118-120`） |
| 压缩手段 1 | 陈旧工具结果恒压到 2KB（`:383`） | 按 `[toolExcerptChars, 1200, 400, 200]` 渐进压缩（`:286-306`），但只在触发后 |
| 压缩手段 2 | 水填充并行结果 | ❌ 首拟合顺序（`local-tool-loop.ts:267-320` `capFeedback`），后面的大结果整体丢弃 |
| 压缩手段 3 | 丢最旧块 + `pinFirst` | 丢最旧块 + **均匀采样 digest**（`:363-425`，比他们精细得多） |
| 压缩手段 4 | — | 抽取失败才丢整轮 |
| 告知模型 | 每 thread 每类一次 `[quick] …` note | `context_compacted` 日志事件，**模型不可见** |
| `<system-reminder>` 压体积 | ✅ `squeezeReminders` 2KB（`:323-332`） | ❌ |
| 确定性 | ✅（纯函数，同输入同字节） | ✅（注释 `:21-22` 明确要求） |
| 上游调用 | 无 | 无 |

**结论**：我们的压缩器在"大幅压缩"场景下质量更高（均匀采样 digest、6% 上限、keep floor），但**尺度不对**——1.2M 才触发，意味着 199K 的冷重放里哪怕有一个 200KB 的工具结果也原样上行。magpie 是**每次装帧都压**，代价是每帧都可能有损。两者不冲突，应该叠加：保留我们的 1.2M 兜底，**新增一层"装帧前适配"**（见 §4 B3）。

---

### 3.4 配额感知路由

先明确：**它不是路由器**，magpie 才是。插件只做三件事：识别配额耗尽、给出可被解析的 429、按准确时间自我唤醒。

**a) 耗尽时长**（`lib/handler.mjs:174-191`）：

```js
export function exhaustionMinutes(usage) {
  let mins = 0
  const s = usage?.session
  if (s?.exhausted) { const r = Number(s.resumeInMinutes); mins = Number.isFinite(r) && r > 0 ? r : 30 }
  const m = usage?.monthly
  if (m?.exhausted) {
    const mm = m.resetsAt ? Math.max(1, (new Date(m.resetsAt).getTime() - Date.now()) / 60000) : 24 * 60
    mins = Math.max(mins, mm)     // 两个桶都要有量才能用 → 取晚的那个
  }
  return mins
}
```

**b) 标记 + 单飞探测**（`lib/handler.mjs:193-221`）：先给保守窗口 `now+15min`，然后每账号至多一个 in-flight `profileUsage` 探测，成功后替换为服务端给的 `resume_in_minutes`；探测成功但桶没满 → 只给 5 分钟短冷却；探测失败 → 保留默认窗口。

**c) 自适应重探**（`lib/handler.mjs:235-274`，注释 `#19`）：

```js
const intervalMs = Math.min(30, Math.max(3, (left / 60000) / 10)) * 60000
if (Date.now() - lastProbe < intervalMs) return left / 60000
// 有请求来才探；短窗口 3 分钟一探，月级窗口最多半小时一次
…
const probed = usage && !usage.error && (usage.session || usage.monthly)
if (probed && mins <= 0) { quotaWindows.delete(identity); log('buckets have capacity again — revived') }
else if (probed) { w.until = Date.now() + mins * 60000 }
```

关键防御：**`profileUsage` 永不 throw，失败返回 `{error}`，绝不能当作"恢复"**（`:251-253` 注释）。

**d) 429 措辞是契约**（`lib/handler.mjs:1274-1288`）：

```js
// Wording matters beyond readability: magpie's router parses the reset
// time out of a refusal's text … its resetsInWords reads "resets in 3h 32m"
// exactly, while "resumes in ~N minutes" parsed as nothing and the account
// fell back to the blind 15-minute backoff ladder (issue #19's never-ending 429).
const span = mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`
const res = errorResponse(429, `Amazon Quick usage limit reached; this account resets in ${span} (session window). …`, 'rate_limit_error')
res.headers.set('retry-after', String(mins * 60))
```

**e) pseudo-200 配额伪装**（`lib/handler.mjs:131-162`、`869-978`）：Quick 有时用一条**正常**回复表达耗尽，正文就是固定句 `You've reached your usage limit. Check your profile for details.`。他们的处理是**流式前缀探测**：

```js
let quotaProbe = true, quotaBuf = ''
if (t === 'text_delta') {
  if (quotaProbe) {
    quotaBuf += delta
    if (quotaBuf.length <= 160 && isPseudo200UsageLimitPrefix(quotaBuf)) continue   // 继续憋着
    quotaProbe = false; delta = quotaBuf; quotaBuf = ''                            // 发散 → 当正文吐出
  }
}
…
if (quotaProbe && quotaBuf && isPseudo200UsageLimitText(quotaBuf)) throw new QuickWsError(…, { kind: 'quota' })
```

只做**整句精确匹配**（`:141-145`），所以引用这句话的正常回复不会被误判。

**f) advanced 套餐门控**（`lib/handler.mjs:1466-1487`）：502 且 body 含 `Something went wrong` → 用 `smart` 重试一次；成功则把该 identity 记入 `advancedDowngrades`，之后**请求前**就映射成 smart（`:1244-1248`），不再烧那一轮。

**与我们 `key-pool.ts` 的对比**

| 能力 | magpie | 我们 |
|---|---|---|
| 多账号选择 | ❌（magpie 做） | ✅ `pickBestCandidate`（`key-pool.ts:1626-1720`）：`<15%` 濒危隔离、inflight 摊平、`≥40%` 顶档、standby 预热加权 |
| 双桶取下界 | ✅ `max(session, monthly)` | ✅ session 优先 + monthly 计费周期（`:2004-2060`） |
| 探测节流 | ✅ 自适应 `min(30,max(3,left/10))`，仅在有请求时 | ⚠️ 固定 60s 冷却 + 管理端同步（`key-pool.ts:1830-1834`），无按剩余时长缩放 |
| 失败探测不复活 | ✅ 显式 | ✅（有 5 分钟 runtime-trip grace，`:2012-2028`） |
| 429 可解析措辞 | ✅ `resets in 3h 32m` | ⚠️ 只有 `retry-after` 头（`server.ts:1268`），正文无固定措辞 |
| pseudo-200 | ✅ 流式前缀 | ✅ `isPseudo200UsageLimitText/Prefix`（`upstream-errors.ts:119-130`）+ 前缀缓冲 |
| 套餐门控 | ✅ 事后缓存 | ⚠️ `advancedModeEnabled` 已取到（`oauth-client.ts:1256`）但只用于面板（`client-core.ts:914`），未参与选模 |

**结论**：配额**路由**我们明显更强；magpie 更强的是**配额边界的协议细节**（可解析 429、自适应重探、advanced 前置降级）。这三条都是小改动。

---

### 3.5 测试体系：fake Quick WebSocket server 能否直接借用

**组织**：15 个 `*.test.mjs`，240 个 `test(` 用例，`node --test test/*.test.mjs`，零依赖。分布：

| 文件 | 用例 | 用 fake server |
|---|---|---|
| `handler.test.mjs` | 86 | ✅ 67 |
| `tools.test.mjs` | 41 | ❌（纯函数） |
| `translate.test.mjs` | 25 | ❌（纯函数） |
| `review.test.mjs` | 9 | ✅ 8 |
| `pseudo200.test.mjs` | 9 | ✅ 2 |
| `quickws.test.mjs` | 3 | ✅ 3 |
| `failover.test.mjs` | 2 | ✅ 2 |
| 其余（oauth/credman/attach/sessions/usage/identity/plugin） | 65 | 部分用本地 `http.createServer` |
| **合计** | **240** | **≈ 82** |

**`test/helpers/fake-quick.mjs`（258 行）结构**：

1. **事件流编码**（`:22-57`）——手写，不用 SDK：

```js
function esHeader(name, value) { … }        // 1B 名长 + 名 + 1B 类型(7=STRING) + 2B 值长 + 值
export function esEncode(innerEventJson, { threadId, messageId } = {}) {
  const body = te.encode(JSON.stringify({ payload: b64e(JSON.stringify(inner)) }))
  const headers = [esHeader(':message-type', 'event'), esHeader(':event-type', 'rawOutputEvent'), esHeader(':content-type', 'application/json')]
  const total = 12 + headersLen + body.length + 4
  const dv = new DataView(msg.buffer)
  dv.setUint32(0, total, false); dv.setUint32(4, headersLen, false)
  // bytes 8..12 = prelude CRC, last 4 = message CRC — decoder ignores them
}
export function esEncodeError(code, message) { … }   // :message-type=error，模拟 LimitExceededException
```

2. **RFC6455 服务端帧**（`:81-103`）——三种长度形态，服务端帧不加掩码。
3. **握手**（`:130-140`）——`createServer` + `on('upgrade')`，`sha1(key + GUID)` base64。
4. **入帧解析**（`:152-176`）——处理客户端掩码、三种长度；`op 0x9 → pong`、`0x8 → close`。
5. **协议行为**（`:177-224`）：

```js
if (t === 'session_connect') {
  if (connectError) return socket.write(wsEncode(esEncodeError(connectError)))
  sendEs({ type: 'session_established', payload: {} }); sendEs({ type: 'connected', payload: {} }); return
}
if (t === 'ping') { state.pings++; sendEs({ type: 'status', payload: { status: 'pong', timestamp: Date.now() } }); return }
if (t === 'stop_generation') {
  state.stopGenerations.push(inner.payload || {})
  if (stid && staleStop) {                     // 真 Quick 停流后会再刷 ~0.3s 的终止事件
    setTimeout(() => sendEs({ type: 'text_complete', … }, stid), 30)
    setTimeout(() => sendEs({ type: 'message_complete', … }, stid), 120)
  }
  return
}
if (t === 'user_message') {
  state.userMessages.push({ threadId, payload: p, at: Date.now() })
  Promise.resolve(script(p, { threadId })).then(events => { for (const ev of events) sendEs(ev, threadId || ev.thread_id) })
}
```

6. **脚本化回复**（`script(payload, {threadId}) → inner events[]`）+ `defaultScript`（`:244-258`）：

```js
{ type:'message_start' }, { type:'text_delta', delta:'echo:…' } ×2,
{ type:'turn_usage', input_tokens:11, output_tokens:7, cache_read_tokens:3, total_tokens:21, model:'fake-model', resolved_model_id:'fake-resolved' },
{ type:'text_complete' }, { type:'message_complete', tool_calls:[], kernel_thread_id:'home', initiator:'user' },
{ type:'runs_updated', thread_id:'' }   // 噪声，验证路由不错投
```

7. **对外暴露**（`:231-240`）：`port` / `wsHost` / `state{connections,userMessages,sessionConnects,stopGenerations,pings}` / `close()`。

**测试风格的关键优点**：断言落在**上行帧**而不是回复上。例如 `test/failover.test.mjs:66-74`：

```js
const sent = fake.state.userMessages[before]?.payload
assert.equal(sent.thread_id, fake.state.userMessages[0].payload.thread_id)
assert.ok(sent.text.includes('新决定：先验收原型'))
assert.ok(sent.text.includes('continued elsewhere'))
assert.ok(sent.text.trimEnd().endsWith('继续'))
```

`test/handler.test.mjs:104-121` 甚至直接断言 `custom_prompt.endsWith('\n\nbe terse')` 且 `text` 里不含它——**这是验证"系统提示走对通道"的唯一可靠方式**。

#### 我们能直接借用吗？——能，约 90% 可逐字复用

理由（逐条核对过我们的代码）：

1. **线上行格式完全一致**。他们 `wrapEvent`（`lib/quickws.mjs:80-82`）产出 `{"eventType":"rawInputEvent","payload":{"payload":base64(innerJSON)}}`；我们的 `encodeCloudInputFrame`（`src/aws-quick/event-stream-cbor.ts:448-451`）产出一模一样的字节。下行同理：他们 `decodeCloudOutputFrame` 读 `{payload: base64}`，我们的 `decodeCloudOutputFrame`（`:453-470`）也是。→ **fake 一个字节都不用改。**
2. **CRC 不校验**。我们编码时写真 CRC（`event-stream-cbor.ts:339-342`），但解码（`:346-407`）不验；fake 里 CRC 写 0（`fake-quick.mjs:52` 注释）没问题。
3. **注入点已存在**。`dialQuickWebSocket` 接受 `webSocketFactory`（`src/aws-quick/ws-transport.ts:62,186`），引擎透传（`engine.ts:201,239,705`），我们自己的测试已经在用（`test/v0130-hardening.test.ts:1419` `webSocketFactory: () => new WsClient('ws://127.0.0.1:'+wsPort)`）。
4. **SSRF 白名单的分布要看清**：`assertSafeWsHost` 只允许 `*.plato.ai.aws.dev / quick.aws.com / quicksight.aws.amazon.com / aws.dev`（`outpost-singleton.ts:15`），但**只有 outpost/token 路径调用它**（`ws-transport.ts:316`），OAuth 路径（`:234`）不走。所以离线测试用 **OAuth 凭据形态** + 白名单 `wsHost` + `webSocketFactory` 改连本地，零生产代码改动（`test/aws-quick.test.ts:8833-8847` 已有此形态）。
5. **需要我们补的**：`/qbs-event`、`/upload-attachment`、`/attachment-dlp-status` 的 HTTP 路由（fake 现在一律 404，`fake-quick.mjs:124-129`）；`stop_generation` 的 stale tail 时序（已经有）；`edit_message`/`tree_sync`/`message_split`/`_chunked_frame` 等我们独有的事件（fake 允许脚本任意发，无需改）。

**能解锁的测试**（我们现在只能对真服务测的）：冷重放装帧形状、warm delta 是否只发增量、工具清单变化是否断链、multi-frame `[Context segment i/N]`、OOB 上传失败降级、pseudo-200、429 窗口、stop-settle 尾事件串扰。

---

### 3.6 我们可能还没用上的协议机制

按"是否影响我们现状"排序。

#### ① `continuation_expected` —— 回合终止判据（**高影响**）

`lib/quickws.mjs:368-380`：

```js
//  - message_complete WITHOUT payload.continuation_expected===true is
//    the last assistant message of the turn (the desktop renderer
//    finalizes on exactly this condition); agentic turns emit one
//    message_start…message_complete cycle per step and set the flag
//    on all but the last.
if (t === 'message_complete' && p.continuation_expected !== true) return
```

`PROTOCOL.md §4.4` 同样记录："**There is no `turn_completed` downlink event** … `message_complete` with `payload.continuation_expected !== true` → the last message of the turn is done"。

我们：`src/` 全仓 grep `continuation_expected` = **0 命中**。`turn-stream-runner.ts:1609`：

```js
} else if (evType === "message_complete" || evType === "stream_ended") {
  finalizeTurn(String(ev.thread_id || threadId), evType === "message_complete");
  return;
}
```

即**见到第一个 `message_complete` 就结束回合**。我们靠 `postUsageTimer`（`:1375-1379`、`:1604-1607`，20 秒）兜底"上游发完 usage 但还继续算"。在 agentic 多步场景下，这会导致：要么提前截断（拿到中间步的 message_complete），要么白等 20 秒。**这是一条应当修的协议事实。**

#### ② `system_prompt` 字段 —— 我们完全没用（**低影响，确认无害**）

`lib/translate.mjs:221-237`：

```js
payload.system_prompt = 'Follow the application instructions supplied for this turn.'
…
payload.custom_prompt += instruction
```

`PROTOCOL.md §5` 实测：`system_prompt` 只替换 Quick 内置提示里约 6.8K token 的 persona 段（67K → 62K），且"labels in `system_prompt` were recalled 0/8 times, in `custom_prompt` 8/8"。我们全仓 grep `system_prompt:` = 0（只有 `system_prompt_overflow_compacted` 事件名），全部走 `custom_prompt`。**结论：我们选对了通道，无需改。**

#### ③ `web_search_enabled: false`（已有）

`lib/handler.mjs:770`：有客户端工具就关掉 Quick 内置搜索，否则模型会"先自己搜一下"而不是发 `<tool_call>`。我们等价实现在 `turn-frame-builder.ts:86-92`（`effectiveWebSearch = hasClientTools ? false : webSearchEnabled`，可用 `WEB_SEARCH_WITH_CLIENT_TOOLS=true` 覆盖）。

额外细节值得抄：**当客户端工具名本身就叫 `web_search` 时**，Quick 运行时注入的系统级禁令（"Do not attempt to use the web_search tool"）会压倒散文式说明，所以他们把冲突名别名成 `client_web_search`（`lib/tools.mjs:43-60`），并在 `custom_prompt` 里写明"应用说明里提到的 `web_search` 指 `client_web_search`"（`lib/handler.mjs:69-118`）。我们已有别名（`tool-call-normalizer.ts:21-32` `UPSTREAM_COLLIDING_TOOL_NAME_RE` → `client_<name>`），**但没有那句解释性文字**——模型可能照旧去调被禁的名字。

#### ④ `direct_chat` / `incognito` —— 它都不发（**反向发现**）

`lib/` 全文 grep：`direct_chat` = 0，`incognito` = 0。也就是说 magpie 的所有 `user_message` 都是"云工作区 + 持久 thread"模式。我们 `turn-frame-builder.ts:120-122,193` 会按"有客户端工具且无附件/原生搜索"发 `direct_chat: true` 跳过云工作区编排，`engine.ts:747` 等处发 `incognito: true`。**这两项是我们更贴近桌面客户端行为的地方，不要倒退。**

#### ⑤ `agent_mode` / `thinking_effort`（等价或更强）

- `lib/translate.mjs:130-134` `modeFor`：未知模型 → `smart`。
- `lib/translate.mjs:143-150` `effortFor`：`off/low/medium/high/max` + OpenAI/Anthropic 拼写（`none→off, minimal→low, xhigh→max, enabled/true→high`）。
- 我们：`aws-quick/types.ts:2` 同样五档；`model-catalog.ts:109-140,256-340` 支持 `quick-smart-max` 这类后缀、`thinking.budget_tokens` 映射、`adaptive` 默认 high/medium、advanced+off→high。**我们更细。**
- 唯一他们更细的：`translate.mjs:221-237` 把 persona 覆盖写死成一句固定话术，确保 `custom_prompt` 只有一份权威指令；以及 `handler.mjs:493-494` 把"指令实际占多少字节"喂回预算。

#### ⑥ OOB / 附件（等价，两处细节可对照）

我们的 3 步 AIDP 管线在 `oauth-client.ts:1352-1690`，与 `lib/attach.mjs:86-186` 对比：

| 细节 | magpie | 我们 |
|---|---|---|
| 上传 | `POST upload-attachment?name&contentType&contentLength`，Bearer id_token + `x-amzn-qs-internal-trace-id` | ✅ 同 |
| DLP 轮询 | `{COMPLETED,SKIPPED,NOT_APPLICABLE}` 且 `policyAction === 'ALLOW'` | ✅ `evaluateDlpPollResponse`（`oauth-client.ts:1302-1350`），更严（含 `REJECTED/BLOCKED`） |
| 交付 | `invokeAgent files/upload/<threadId>`，`outpostId` 必须非空 UUID 但**不必等于 WS 的** | ✅ `callOAuthQbsEvent`（`:1672-1686`），同样用 stable device id |
| 返回值解包 | `eventResponse.invokeAgentResponse` 可能是对象或 JSON 字符串 → `.api_response` → `.body` 可能是对象或字符串 → `body.path \|\| body.files[0].path` | ✅ 同（`:1302-1350` + `serverPath`） |
| 图片内联上限 | ~40KB（占同一 64KB 帧） | 我们 32KB 内联文本/MIME 白名单（`oauth-client.ts:1355-1400`） |
| 单图上限 | 3MiB / 4 张 / 总共 5MiB（`translate.mjs:55-57`） | 我们的限制在 `media-utils.ts` / `turn-attachment-builder.ts:120-123`（10 图 / 5 文件，保留最近） |

**一个他们踩过、值得记的坑**：`instructions.md` 作为附件时，**Opus（smart）会把附件当不可信数据并拒绝执行**（`README.md:289-295`，选项 `instructionsAttachment` 默认 `false`）。我们如果要做"超大 CLAUDE.md 改走附件"，必须默认关、并且只对 fast/balanced 开。

#### ⑦ 他们做对了、我们完全缺的"会话级状态"

`lib/handler.mjs:708-731`（重述被中断的调用）+ `:727-731`（参数纠正）+ `:1162-1179`（裁剪告知）+ `:1189-1197`（漂移检测）——这些状态都挂在**会话条目**上，而不是请求上下文。我们对应的状态大多只活在一次请求里（`turn-stream-runner` 的局部变量），下一轮就丢了。

#### ⑧ 我们已有、他们没有的（不要被"对标"带偏）

`edit_message` / `tree_sync` / `tree_delta` / `_chunked_frame` / `message_split` / `[Context segment i/N]` / OOB `.txt` / 多账号池 / 亲和表 / 共享 WS 借还 / standbys 预热 / 5 小时 + 月度双桶 / 本地 outpost 工具 / 记忆库 / stop sequences / 每请求 trace / `direct_chat` / `incognito`。

---

## 4. 可借鉴点（映射到我们的文件 + 改法 + 优先级）

> 优先级：**P0** = 直接命中当前 4 个痛点之一，1–2 天可落地；**P1** = 明显收益，需要设计；**P2** = 择机。

### B1（P0）把"线程续写"从 warm-pool 内存提升为跨进程资产，并解除工具签名断链

**解决**：痛点 1（76 秒冷启动）的一半 + 痛点 4（压缩取舍）。

**证据**：`lib/sessions.mjs:63-74`（scope 不含 tools）、`lib/sessions.mjs:95-161`（磁盘持久化 + 单次认领）、`lib/handler.mjs:502-508`（`sessions` 命中就只发 delta）、`lib/handler.mjs:1086-1091`（stale thread 只重试一次）。

**我们的现状与瓶颈**：

1. `src/utils/hash.ts:466` `let runningHash = computeConversationHash([\`TOOLS:${toolNamesSignature}\`])` —— 工具名签名在最底层，**工具一增一减，`priorPrefixHash` 全变**。`toolSig` 来源：`src/protocols/openai.ts:528` / `:839`、`src/protocols/anthropic.ts:582`。
   后果：Claude Code 的 ToolSearch / skills / MCP 热插拔 → 必然 `warmPool.lookup` miss（`warm-session-pool.ts:1096-1107`）→ 整段冷重放。
2. `src/core/engine.ts:2409-2417` `resumableThreadId` 被 `!isIncognito` 短路；`INCOGNITO` 默认 `true`（`config.ts:336`）→ 默认部署里这条路径**永不生效**。

**改法（三步，可独立上）**：

1. **把工具签名移出前缀 hash**（映射 `src/utils/hash.ts:423-500`）：
   - 保留 `toolNamesSignature` 参数但**不并入 `runningHash`**；改为在 `WarmThreadEntry` 上记 `toolNames: string[]`（`warm-session-pool.ts:82-101` 接口 + `:1226-1246` park 参数 + `:1276` key 计算）；
   - warm 命中后由引擎计算 `added = tools.filter(t => !entry.toolNames.includes(t.name))`，只把这些工具的 schema 追加进本轮 `customPrompt`（映射 `engine.ts:2150-2160` 的 `buildToolBridgePrompt` 调用点，加一个 `onlyTools` 选项到 `schema-budget.ts:454`）；
   - 未变时只发 `buildFastClientToolPromptReminder`（已有，`schema-budget.ts:87-112`）。
   - **风险**：老 warm 条目 key 全失效（一次性冷启动），可接受；`session-ledger` 不受影响（它按 conversationKey 索引）。
2. **新增 `TOOL_SPEC_REANCHOR_TURNS`（默认 6）**：条目记 `specTurns`，每 N 轮重发全量；**反应式**触发：上一轮 `reuse.delta` 里有 tool 结果但本轮 `stopReason === "stop"` 且无 tool call → 下一轮强制全量（照抄 `handler.mjs:1189-1197`）。落点：`turn-stream-runner.ts:879-940`（finalize 里算 `nextHashes` 的地方）与 `warm-session-pool.park` 的附加字段。
3. **让 incognito 也能复用同账号 thread，但失败可退**（映射 `engine.ts:2409-2417`）：
   - 去掉 `!isIncognito`，改为"**先尝试续写；上游报错/超时/空回合并发一次新 thread 全文重放**"（照抄 `handler.mjs:1086-1121` 的 retry-once 语义，落点 `engine.ts:2953-3005` 已有 `forceColdReplay` 分支，加一个 `staleThreadRetry` 标志）；
   - **必须先做 A/B**：我们自己的审计（`docs/research/oob-routing-audit-2026-12-04.md:497-511`）明确要求"找同一 conversationKey + 同一 slotId 的连续 incognito 冷轮，对比复用 vs 新建的 TTFT/`cache_read_tokens`"。若 incognito thread 跨 pod 复用会"静默丢历史"，则退回到方案 b：**`INCOGNITO` 默认改 `false`**（cloud 模式），把 incognito 留给显式请求。

**验收**：同一会话第二轮 `warm_incremental` 命中率（现有 trace 字段 `execMode`）从 11/100 提升；`ttftMs` P95 下降；`cache_write_tokens` 不再出现 13 万级。

---

### B2（P0）引入 honest-JSON —— 当 `<tool_call>` 被判定注入时的**切换**通道

**解决**：痛点 2（模型判定提示注入、拒绝按格式输出）。

**证据**：`lib/tools.mjs:622-674`（提示词）、`lib/tools.mjs:798-1020`（解析器）、`lib/tools.mjs:689-751`（历史重写 + 剥 `<system-reminder>`）、`README.md:326-331`（"`<tool_call>` 在 smart 上被判注入，JSON 形式在 fast/balanced/smart 全部成功，实测"）、`lib/handler.mjs:464`（默认 json）。

**我们的现状**：只有 tag 约定；已有检测（`upstream-errors.ts:157-198` 的 `SOFT_REFUSAL_PATTERNS`）和重试（`engine.ts:1643-1675` `fast_cloud_hijack_retry`），但重试用的是**同一套提示词 + 一句更强提醒**（`prompt-pipeline.ts:539-559`）。

**改法**：

1. 新增 `src/core/tool-bridge/honest-json.ts`（约 320 行，逐段移植三个函数）：
   - `buildHonestJsonPrompt(tools, systemText, convo, {prefsBudget, noDevice})`；
   - `rewriteMessagesForHonestJson(slice, fullConvo, mapToolName)`；
   - `createHonestJsonParser()`（流式，围栏感知 + 裸 JSON 缓冲 + `end()` 抢救）。
2. `schema-budget.ts:454` `buildToolBridgePrompt` 增加 `convention: "tag" | "json"`；json 分支直接返回 `buildHonestJsonPrompt` 的结果（**注意**：它的职责会从"custom_prompt 里的固定块"变成"动态拼装"，需要和 `prompt-pipeline.ts:539-559` 的 `run()` 顺序对齐）。
3. **切换策略**（关键，不是默认全量切）：
   - `src/core/upstream-errors.ts:157` 的检测命中 + `turn.tools.length > 0` 且 `agentMode ∈ {smart, advanced}` → 本轮重试用 `convention: "json"`（而不是只换提醒词）；
   - 同一 `conversationKey` 连续 2 次命中 → 该 key 记住 `json` 约定（照抄 `advancedDowngrades` 的缓存形状，`handler.mjs:1472`），后续直接走 json；
   - `TOOL_CONVENTION=tag|json|auto`（默认 `auto`）供线上强制。
4. 顺手抄两个细节：
   - 历史里剥 `<system-reminder>`（`tools.mjs:676-687`）→ 落点 `turn-attachment-builder.ts:148-150` 前后；
   - `web_search` 别名解释句（`handler.mjs:97-117`）→ 落点 `schema-budget.ts:534` 之后的 `customPrompt` 拼装（`engine.ts:2150` 附近）。

**为什么值得做而不是"再调措辞"**：注入判定是**语义分类器**行为，不是提示词微调能稳定绕过的；换一种"用户在描述自己的 CLI 输出格式"的叙述，是**改变分类器的输入类别**。他们已经在三种模式上实测过，这是最低成本的实验。

**验收**：`fast_cloud_hijack_retry` 事件里"上游拒绝"类原因的占比下降；同会话第二轮起不再出现 soft-refusal（`SOFT_REFUSAL_PATTERNS` 命中率）。

---

### B3（P0）装帧前适配层：陈旧工具结果恒压 + 水填充并行结果

**解决**：痛点 1（199K 冷重放）与痛点 4（64KB 取舍）的直接交叠。

**证据**：`lib/translate.mjs:282-316`（水填充）、`:334-338` + `:239`（陈旧工具结果 2KB）、`:323-332`（`<system-reminder>` 2KB）、`lib/translate.mjs:369-403`（新 thread 装配顺序）。

**我们的现状**：`context-compactor.ts:118-120` 触发线 1.2M 字符；199K 的冷重放**完全不经过它**。`local-tool-loop.ts:267-320` 的 `capFeedback` 是"按顺序装到预算满为止"，并行结果里靠后的会被整体丢弃，而靠前的保留全尺寸。

**改法**（不动现有 compactor，新增一层；建议落在 `src/core/media-utils.ts:1117` `splitPromptIntoSafeChunks` 之前，或 `turn-attachment-builder.ts:95` `buildPromptAndAttachmentsForTurn` 内）：

1. 解析出 transcript 块（复用 `context-compactor.ts:50-70` 的 `splitTranscriptBlocks`，已有 `[USER]/[ASSISTANT]/[TOOL_RESULT …]` 识别，注意 `BLOCK_START_RE` 已修过 `id=` 属性问题）。
2. **陈旧工具结果**（位置在最后一个 assistant 块之前）→ 恒压到 **2KB**，用 `excerptToolResult`（`context-compactor.ts:160-176`）的标记格式（保留"elided N chars; re-run the tool"语义）。
3. **新鲜工具结果**（最后 assistant 之后）→ 用 `fitBlocks` 的水填充算法（可直接移植 `translate.mjs:282-316`，约 30 行）替换 `capFeedback` 的首拟合。
4. `<system-reminder>` 块 >2KB → 同样走 shrink（`translate.mjs:323-332`）。
5. **裁剪告知**：把"裁过"类别挂到 warm/ledger 条目（`notedClips`），下一轮在 `custom_prompt` 或正文尾注一次（照抄 `handler.mjs:1162-1179`）。落点：`turn-stream-runner.ts:879-940` 的 finalize 状态 + `warm-session-pool.park` 字段。

**为什么这会真的降 76 秒**：76 秒的 `cacheWriteTokens=135294` 说明上游为整段上下文重建 cache。把 199K 压到（举例）60–80K，不只是少几个 WS 往返，而是**直接减少上游要 cache-write 的 token 数**；同时因为压缩是确定性的（同输入同字节），**后续轮的前缀仍然稳定**，warm 命中不会被破坏。

**验收**：同一 `conversationKey` 冷重放时 `upstreamSentChars` 从 199K 降到目标区间；`ttftMs` 与 `cacheWriteTokens` 同步下降；`context_compacted` 事件不再只在 1.2M 时出现。

---

### B4（P0）借用 in-process fake Quick WS server，把离线链路测起来

**解决**：没有离线测试能力（你点名的"我们现在没法离线测许多链路"）。

**证据**：`test/helpers/fake-quick.mjs:1-258`；线上行格式与我方 `encodeCloudInputFrame`/`decodeCloudOutputFrame`（`src/aws-quick/event-stream-cbor.ts:448-470`）逐字节一致。

**改法**：

1. 复制到 `test/helpers/fake-quick.ts`（保留 MIT 头注），改动只有三处：
   - TS 类型标注；
   - `startFakeQuick` 增加可选 `httpRoutes`（`/qbs-event`、`/upload-attachment`、`/attachment-dlp-status`），供 OOB / 配额 / 附件链路用；
   - `script` 的返回类型允许 `Record<string, unknown>[]`（我们的事件字段更多：`kernel_thread_id`、`scope`、`turn_message_id`、`_chunked_frame`）。
2. 新增 `test/helpers/fake-gateway.ts`：不需要改任何生产代码。`dialQuickWebSocket` 接受 `webSocketFactory: (url, opts) => WebSocket`（`src/aws-quick/ws-transport.ts:62,186`），引擎透传（`engine.ts:201,239,705`）；factory 可以**忽略传入 URL** 直接连 `fake.wsHost`，凭据里的 `wsHost` 仍写白名单域名（如 `qbs-cell000.dp.appintegrations.us-east-1.prod.plato.ai.aws.dev`）。我们的测试已有两处先例：`test/v0130-hardening.test.ts:1419`（`webSocketFactory: () => new WsClient('ws://127.0.0.1:'+wsPort)`）、`test/aws-quick.test.ts:8833-8847`（`fakeOAuth` + 白名单 `wsHost` + 本地 WSS）。
   - 注意 SSRF 校验的**分布**：OAuth 路径（`ws-transport.ts:234`）**不**调用 `assertSafeWsHost`，只有 outpost/token 路径（`:316`）调用（白名单在 `outpost-singleton.ts:15`）。所以离线测试应走 OAuth 凭据形态，而不是直接塞 `127.0.0.1` 作为 `wsHost`。
3. 首批补的测试（按痛点排序）：
   - `cold replay shaping`：199K 账本 + 一个 200KB 工具结果 → 断言上行的 `text` 字节数、陈旧结果被压、`[Context segment i/N]` 帧数（对应 B3）；
   - `warm delta`：第二轮只发增量（对应 B1）；
   - `tool list change keeps thread`：第二轮加一个工具 → 断言同 `thread_id` 且只发新增 spec（对应 B1 第 1 步）；
   - `continuation_expected`：脚本先发 `message_complete{continuation_expected:true}` 再发最终 `message_complete` → 断言不提前结束（对应 B6）；
   - `stop-settle 串扰`：`stop_generation` 后的 stale `message_complete` 不得结束下一轮（对应 B7）；
   - `pseudo-200` / `429 窗口` / `OOB 上传失败降级`。

**验收**：上述 6 类测试全部在 `npm test` 内离线通过，无需真实账号。

---

### B5（P1）用 `continuation_expected` 作为真正的回合终止条件

**解决**：agentic 轮次的提前截断 / 20 秒空等（间接影响 TTFT 与"回复不完整"）。

**证据**：`lib/quickws.mjs:368-380`、`PROTOCOL.md §4.4`。

**改法**：`src/core/turn-stream-runner.ts:1609`：

```ts
} else if (evType === "message_complete") {
  const continuation = (payload as { continuation_expected?: unknown }).continuation_expected === true;
  if (continuation) { touchIdleTimer(); continue; }        // 中间步，不结束
  finalizeTurn(String(ev.thread_id || threadId), true);
  return;
} else if (evType === "stream_ended") {
  finalizeTurn(String(ev.thread_id || threadId), true);
  return;
}
```

保留 `postUsageTimer` 作为"发了 usage 但再没事件"的兜底（`turn-stream-runner.ts:1375-1379`、`1604-1607`），但把 20s 缩短到 5–8s，因为不再需要它兜"中间步"。

**验收**：agentic 轮次的 `ttftMs` 与总时长下降；不再出现"只拿到第一步"的截断回复。

---

### B6（P1）429 措辞 + 自适应重探 + advanced 前置降级

**解决**：配额边界上的"多烧一轮"和"客户端拿不到重置时间"。

**证据**：`lib/handler.mjs:1274-1288`（`resets in 3h 32m` + `Retry-After`）、`:235-274`（`min(30,max(3,left/10))` 自适应重探）、`:1466-1487`（advanced 降级缓存）。

**改法**：

1. `src/server.ts:1268`：网关级 429 统一带 `retry-after`，并让正文包含可解析的 `resets in <Xh Ym>`（同时保留中文说明，客户端用前者）。落点：`server.ts:1240-1280` 的错误响应装配。
2. `src/core/key-pool.ts:1797-1835` `reportQuotaExhausted`：把固定 `now+60_000` 探测门槛改成 `min(30, max(3, leftMinutes/10))` 分钟，且只在有请求来时探；探测失败绝不复活（我们已有 grace，`:2012-2028`，保留）。
3. `src/services/model-catalog.ts:296-340`：若 `slot.capabilities.advancedModeEnabled === false`（已由 `oauth-client.ts:1256` 取到、`key-pool.ts:2004` 存下），直接把 `advanced` 映射为 `smart`，不发那一轮；同时保留"502 含 `Something went wrong` → 重试 smart → 缓存降级"的反应式兜底（`engine.ts` 的重试入口或 `model-catalog` 的 selection 层）。

**验收**：`advanced` 请求在 Lite 套餐上的上游轮次从 2 降到 1；429 响应正文可被客户端解析出重置时刻。

---

### B7（P1）会话条目携带"上一轮没跑成"的状态

**解决**：工具调用被截断/参数非法后，下一轮重复同样的错误。

**证据**：`lib/handler.mjs:708-731`（重述 + 纠正前缀）、`:628-654`（参数浅校验）、`:988-1009`（占位工具防客户端停机）、`:1189-1197`（漂移触发 re-anchor）。

**改法**：

1. `src/core/tool-bridge/json-repair.ts` 已经能恢复大部分 JSON；补一个**返回值契约**：失败时返回 `{dropped: 'unterminated' | 'invalid', name?}`（现在只有日志/静默丢弃）。
2. 新增 `src/core/turn-carryover.ts`（或直接放进 `session-ledger` 的 conversation 结构）：`{ argErrors, droppedCall, salvageCalls, specTurns, notedClips }`，按 `conversationKey` 存，随请求读写。
3. 下一轮装帧时在 `custom_prompt`/正文前置这三类前缀（措辞可直接抄 `handler.mjs:713-731` 的英文，或按我们既有中文风格改写）。
4. **占位工具**：当回合以"未完成的工具调用"结束且没有任何成功调用时，向客户端抛一个不存在的工具名（`aws_quick_invalid_tool_call`），让 agent 循环继续而不是停下等用户；下一轮说明"那是个占位错误"。**注意**：我们的 `TOOL_BRIDGE` 判断里有 `isCloudLocalHijackTool`（`schema-budget.ts:52-64`），新占位名必须不在该集合里，否则会被当劫持。

**验收**：连续两轮同一工具调用的重复率下降；"参数非法 → 客户端失败 → 模型再犯"的循环消失。

---

### B8（P1）原生工具调用抢救（`tool_arguments` 认领）

**解决**：Quick 用原生 function calling 调客户端工具 → "Unknown tool" → 整段改写成文本（他们实测单请求 285 秒）。

**证据**：`lib/handler.mjs:903-931`、`:1053-1117`（下一轮重述）、`:1319-1347`（并行调用）。

**改法**：`src/core/turn-stream-runner.ts:1447-1452` 现在是：

```ts
if (evType === "tool_progress" || evType === "tool_arguments") { …; continue; }
```

改为：`tool_arguments` 且 `payload.tool_name` 命中客户端工具（大小写不敏感，且**不是**我们已公告的 gateway/outpost 工具，见 `tool-bridge/outpost.ts:83` `gatewayRunNames`）→ 合成一个 `tool_call` 事件、记 `salvageCalls`、**发 `stop_generation` 并结束本轮**，抢在 Quick 进入"报错 + 改写"之前。下一轮在 delta 前重述被中断的调用（与 B7 共用 carryover 结构）。

**风险**：`stop_generation` 的时序（见 B9），以及并行调用要等同一步所有 `tool_arguments` 到齐（他们的 `pendingNative` 就是这个）。

**验收**：`Unknown tool` 类改写回复归零；相关请求总时长从分钟级降到秒级。

---

### B9（P2）stop-settle 的 stale-terminal 防护

**解决**：停止后上游仍会刷 ~0.3s 的终止事件；若同 thread 立刻开新轮，旧尾事件可能结束新轮。

**证据**：`lib/quickws.mjs:93-108`（`STOP_SETTLE_MS=3s`、`STALE_TAIL_MS=1.5s`）、`:298-317`（settle 在首个终止事件时结束）、`:331-346`（`guardTerminals` 直到出现真实 `TURN_ACTIVITY`）、`:400-410`（`turn()` 内拒绝同 thread 并发）。

**我们的现状**：`turn-stream-runner.ts:308-383` 只对 **Primary Shared WS** 做 2.5s drain，然后归还；`warm-session-pool.ts:473` 只有一个 150ms 的 evict settle，**不是**回合级防护。

**改法**：在 `runTurnStream` 入口记 `threadStopAt: Map<threadId, ts>`；开新轮后 `STALE_TAIL_MS` 内到达的 `text_complete/message_complete/stream_ended/turn_aborted` 一律丢弃，直到出现 `message_start/text_delta/thinking_delta/tool_start` 才解除。落点：`turn-stream-runner.ts:1250-1290`（事件循环顶部）与 `:1609` 的终止判断。

**验收**：连续 stop → 立即重发的压测中，第二轮不再出现"立刻 message_complete、内容为空"。

---

### B10（P2）其它小抄

| 事项 | 他们的位置 | 我们的落点 | 价值 |
|---|---|---|---|
| 每 thread 每类裁剪只告知一次 | `handler.mjs:1162-1179` | `turn-stream-runner` finalize + warm entry | 模型知道"上下文被裁了"，不会假装记得 |
| 空回合不 pin thread | `handler.mjs:1210-1216` | `engine.ts` park 条件（已有类似）+ ledger | 重试能从干净 thread 开始 |
| 单次认领 + 失败回滚 | `sessions.mjs:145-151`、`handler.mjs:1075-1078` | `warm-session-pool.ts:1157-1160`（已有消费）+ 缺回滚 | 499 不再永久失联 |
| session-key 兜底带 `callIds` 交叉校验 | `handler.mjs:558-564` | `conversationKey` 路径 | 防并行 subagent 串线（我们目前只靠 conversationKey 区分） |
| `notedClips`/`instrHash` 随 thread | `sessions.mjs:95-161` | ledger conversation 结构 | 附件/裁剪去重 |
| `stop_generation` 携带 `message_id` | `quickws.mjs:298-307`（只带 thread） | 我们已带（`turn-stream-runner.ts:315-319`） | 更精确 |
| `web_search` 别名解释句 | `handler.mjs:97-117` | `schema-budget.ts:534` 后 | 防模型去调被禁的内置名 |

---

## 5. 不适用项（避免误导）

1. **他们的"配额路由"不是路由**。单账号、无亲和、无熔断；我们的 `pickBestCandidate` + `affinityTable` + `WarmSessionPool` 是更高阶的形态。**不要**为了"对标"把多账号改成单账号。
2. **单 socket 多 thread 复用**（`lib/quickws.mjs:114-135` 的 `waiters` map）不适合我们：AWS Quick 每账号 5 条 WS 硬上限，我们已经用"共享 WS 借还 + ≤16 暖会话"把并发吃满（`warm-session-pool.ts:19-30`）。他们的模型没有共享 WS 概念，因为 magpie 侧并发很低（`maxConcurrency: 2`）。**唯一值得抄的是** `turn()` 里"同 thread 已有回合 → busy 拒绝"的断言（`quickws.mjs:336`）。
3. **他们不发 `incognito` / `direct_chat` / `edit_message`**。这些是桌面客户端行为，我们已实现且有用；不要因为"参考实现没做"而简化。
4. **他们不做超长历史重放**。`renderTranscript` 上限 60KB，超了裁。我们的多帧 `[Context segment i/N]` + OOB 是更强的能力（实测 4.87MB 历史 17 秒完成，见 `context-budget.ts:31-40`）。**不要**退回"只发一帧"。
5. **`instructionsAttachment` 默认关**。Opus 把附件里的 CLAUDE.md 当不可信数据会拒（`README.md:289-295`）。我们要做只能对 fast/balanced 开。
6. **`system_prompt` 通道**。他们用它替换 persona 段，但实测召回 0/8；我们全走 `custom_prompt` 是正确的，不必引入。
7. **他们的 OAuth / outpost 管理**比我们简单（无 stable device id、无凭据迁移、无单 WS 多路复用）。不要替换我们的 `oauth-client.ts`。
8. **测试组织**：他们的 240 个测试是"小文件 + 纯函数多"，我们是"少文件 + 大集成"。**只借 fake server，不借目录结构**——我们的 `test/aws-quick.test.ts` 已经 11.7K 行，再拆收益不大。
9. **`headerWaitMs`（10s 内必发响应头）**：我们已有等价机制 `flushEarlyReady`（`server.ts:1155-1165`、`engine.ts` 的 exec meta），语义不同（我们是"提前放行流"），不需要照搬参数。

---

## 6. 结论：四个痛点的最短路径

| 痛点 | 最相关借鉴 | 一句话改法 | 优先级 |
|---|---|---|---|
| 1. 199K 冷重放 76 秒 | B1 + B3 | ①工具签名别进 hash（别再因加工具断链）；②incognito 也尝试续写已有 thread，失败只重试一次；③装帧前把陈旧工具结果压到 2KB、并行结果水填充——**降低上游要 cache-write 的 token 数** | **P0** |
| 2. 被判"提示注入"拒绝 `<tool_call>` | B2 | 引入 honest-JSON（`{"status":"need_tool","calls":[…]}` + 第一人称"我的本地 CLI"叙述 + 剥 `<system-reminder>`），**在检测到拒绝时切换**而非只加强提醒 | **P0** |
| 3. 任务通道看不到 `run_powershell` | B7 + B8 + 核对 `gatewayRunTools` | 先修**发现**：`schema-budget.ts:468` 声明了 `gatewayRunTools` 但函数体从未使用（全文仅 1 处出现），engine 传了也没进提示词——`run_powershell` 在 task-lane 的增量轮只剩 `buildFastClientToolPromptReminder`（从 `input.turn.tools` 生成，**不含** native/outpost 工具），所以模型看不见它；把 native+outpost 工具并入 task-lane 的 reminder 生成即可 | **P0**（bug 级） |
| 4. 64KB 下长历史压缩取舍 | B3 + 抄"裁剪告知" | 保留 1.2M 兜底；新增装帧前适配（2KB 陈旧工具结果 + 水填充 + `<system-reminder>` 压缩 + 每 thread 一次告知） | **P0** |

> 关于痛点 3 的证据链（这是本次调研顺带发现的**确定性缺陷**，不是"借鉴项"）：
> - `src/core/tool-bridge/schema-budget.ts:468` 声明 `gatewayRunTools?: readonly string[]`，但 `buildToolBridgePrompt`（`:454-541`）的函数体**从未读取它**（全文件 grep `gatewayRunTools` 仅 2 处：声明 + 类型注释）；
> - `src/core/engine.ts:2142-2155` 计算了 `gatewayRunTools` 并传入；
> - `src/core/tool-bridge/outpost.ts:82-85` 的 `gatewayRunNames` 是"把名字拼进提示词正文"的预期实现，`tool-bridge.ts:34` 也导出了，但**没有任何调用方**；
> - task-lane 增量轮用 `buildFastClientToolPromptReminder(input.turn.tools)`（`task-lane.ts:673`），`turn.tools` 是**客户端声明的**工具，不含 `GATEWAY_POWERSHELL_TOOL`（`engine.ts:2132-2137` 才把它并进 `bridgeTools`）。
> → 因此 `run_powershell` 在 task-lane 上既不在 schema 里（增量轮只发 reminder），也不在 reminder 里（reminder 只看 turn.tools），模型当然看不见。修法：`buildFastClientToolPromptReminder` 接受 `extraNames`，或 task-lane 传 `bridgeTools` 而非 `turn.tools`（需要把 `ExecutionLanePrepareInput` 加一个 `bridgeToolNames` 字段，`execution-lanes.ts:14-25`）。

---

## 附：调研边界

- 只读了 `af28d1f` 的 `README.md` / `README.zh-CN.md` / `PROTOCOL.md` / `PROTOCOL.zh-CN.md` / `lib/*.mjs`（6 个）/ `index.mjs` / `test/*.test.mjs` 中与问题相关的部分；未运行任何脚本、未安装依赖、未访问网络。
- 仓库内所有"verified live"结论是作者自述，本报告未独立复验；涉及我们改动的判断都以**我们自己的代码**为准，并在需要实测处标注了 A/B 要求（B1 第 3 步）。
- 行号随上游漂移，引用时以**符号名**（函数名/唯一字符串）为准；本报告对每个引用都同时给了两者。
- 本报告未修改任何源码或测试。
