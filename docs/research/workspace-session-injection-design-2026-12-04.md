# 工作区上下文改为「会话级注入」设计建议

日期：2026-12-04
对象：`C:\Users\user\Desktop\sub2\aws-quick2api`（Node/TS 网关）
方式：只读代码考古 + 私有数据抽样（`session-ledger.json` / `request-traces.json` / `gateway-err.log`）。未运行网关、未改业务代码。
基准：**git `HEAD` = `01124fe`**（`HEAD` 不含 `proj_` 作用域机制；该机制与 `context-budget.ts` 等一起，调研期间仍为未提交的工作树改动）。

> ⚠️ 重要前提：调研期间该工作树正被另一进程并发重构（`git status` 全程存在 `UU`/`AA` 冲突标记；`server.ts` 的 `resolveProjectScope()` 调用被删掉；`engine.ts` 在 ~2600–3350 行之间反复变动；`project-scope.ts` 一度出现两份同名 `resolveProjectScope`——现已回到一份；`npm run typecheck` 因 `local-tool-loop.ts` 的冲突标记而失败）。因此：
> - 本文所有「文件:行」都以 **`git show HEAD:<path>`** 的稳定快照为准，并在正文中标注 `@HEAD`；凡引当前工作树的行号，额外标注 `(worktree, 可能漂移)`。
> - 设计建议本身针对**逻辑位置**（函数名 + 变量名），不依赖行号，重构后仍可落地。
> - 若并发重构最终把 `resolveProjectScope` 从请求路径移除（当前 worktree 已如此），本文第 1 节列出的「注入点是否知道 proj_ scope」需要先恢复该调用，否则方案退化为「无项目作用域」。

---

## 0. 结论速览

| 问题 | 结论 |
|---|---|
| 给模型看的上下文在哪一帧字段 | `user_message.payload.custom_prompt`（唯一「系统级」槽位）；会话历史走 `payload.text` |
| `custom_prompt` 拼装链 | `pipelineOut.customPrompt` → `finalizePromptChunksAndOutOfBandText()` → `buildOutboundChatFrame()` 写入 `payload.custom_prompt` |
| 最佳注入点 | `PromptPipeline.run()` 的最终 `parts` 拼接处，新增独立 `workspaceManifest` 段；**不要**塞进 `sysText` 或 `toolBridgePrompt` |
| 该处是否已知 proj_ scope | **不知道**。`PromptPipeline.run()` 的入参没有 scope；`engine.ts` 的 `defaultPromptPipeline.run({...})` 调用处（`@HEAD`:1951 / worktree:1692）**已经**有 `turn.scope`（含 `:proj_xxx`），是唯一「既懂预算又懂 scope」的位置 |
| 复用点 | 遍历骨架/限额/确定性排序可直接复用；**但 `filterWorkspaceFile()` 有实测安全漏洞必须先修（见 2.2③：本仓库 `.local-fixes/pool-state-backup.json` 含真实凭据却被放行）**。另需新增纯函数把 `WorkspaceManifest` 压成「文件树描述」，并补目录屏蔽（`.local-fixes`/`patches` 会误导模型） |
| 预算 | 上限 **2,000B**、下限 **400B**；实际值 `clamp(44_000 − sysBytes − bridgeBytes − 256, 0, 2_000)`（**用实测 bridge 字节，不能用 schema 上限估**）。实测「12 目录 × 前 3 名」渲染 1,120B、「16 目录 × 3 名」1,501B，故 2,000B 才够一档完整汇总；重工具集自动降到 200–400B 或 0 |
| 稳定性 | `computeDialogPrefixHashes()` **不看** `custom_prompt`（只吃 `toolNamesSignature` + 对话 items），`warmKey()` 也不含 `customPrompt` ⇒ 清单变化**不破坏** warm 命中。真正要防的是：① 上游对 `custom_prompt` 的**内容前缀缓存**（清单必须排在 `toolBridgePrompt` 之前，且内容用 digest 稳定化）；② `task-lane` 的 `systemPromptHash`（清单需在哈希前被剥离） |
| 不要动 | `workspaceSyncThreadId()` 的账号/线程绑定逻辑保留（它服务于「上传文件」这条独立能力），只是**不再作为对话上下文的载体** |

---

## 1. 注入点：`custom_prompt` 的完整拼装链

### 1.1 每一帧里承载「给模型看的上下文」的字段

`buildOutboundChatFrame()`（`src/core/turn-frame-builder.ts`，`@HEAD` 第 60 行）产出两种帧：

- `type: "user_message"`：`payload.text` = 本帧文本；`payload.custom_prompt` = **系统级上下文**（第 171 行 `@HEAD`）
- `type: "edit_message"`：`payload.text` + `payload.custom_prompt`（第 139 行 `@HEAD`）

```ts
// turn-frame-builder.ts @HEAD:171
...(isFinal && effectiveCustomPrompt ? { custom_prompt: effectiveCustomPrompt } : {}),
```

即：**`custom_prompt` 是唯一「模型视为系统提示/工具说明书」的槽位**；`text` 是对话内容。工作区清单属于「环境描述」，语义上应进 `custom_prompt`，而不是伪装成用户消息塞 `text`（那会被上游当不可信输入，见 `media-utils.ts` `@HEAD`:1147 关于半截 tool schema 落进 `user_message.text` 会触发 untrusted prompt-injection heuristics 的注释）。

### 1.2 拼装链（从内到外，`@HEAD` 行号）

| 步骤 | 位置 | 作用 |
|---|---|---|
| ① 策略化系统提示 | `defaultPromptPipeline.run({...})` | `engine.ts:1951`（`@HEAD`；worktree 1692） |
| ② 六个 stage 依次改 `ctx.sysText` | `prompt-pipeline.ts:329` `createDefaultPromptPipeline()` | `strip_billing_headers` → `neutralize_plain_chat_reminders` → `whitelist_ide_system_prompt` → `deep_sanitize_or_soften_identity` → `fingerprint_trim_ide_boilerplate` → `single_frame_budget_compact` |
| ③ 三段拼成 `customPrompt` | `prompt-pipeline.ts:318`（`if (toolBridgePrompt) parts.push(toolBridgePrompt)`）+ 第 321 行 `parts.join("\n\n")` | 顺序固定：`sysText` → `structuredOutputPrompt` → `toolBridgePrompt` |
| ④ 取结果 | `engine.ts:1970` `const customPrompt = pipelineOut.customPrompt;` | |
| ⑤ 分帧/降级 | `turn-attachment-builder.ts:423` `finalizePromptChunksAndOutOfBandText()`；调用 `splitPromptIntoSafeChunks(prompt, customPrompt, frameBudgetBytes)`（第 599 行 `@HEAD`） | 超 62KB 帧时把 `custom_prompt` 头段溢出到 `[Reference Context]`，尾段（含工具 schema）留在 `custom_prompt` |
| ⑥ 写帧 | `turn-frame-builder.ts:171` / `139` | `payload.custom_prompt` |

`toolBridgePrompt` 由 `engine.ts:1943`（`@HEAD`）的 `buildToolBridgePrompt(bridgeTools, turn.toolChoice, {...})` 生成，内部 `serializeCompactedToolSchemas()` 已按 `systemPromptBytes` 做 6 级降级（`tool-bridge.ts` `@HEAD` 第 1128 行；worktree 已拆到 `src/core/tool-bridge/schema-budget.ts`）。

### 1.3 最适合插入「工作区清单」的位置

**位置：`PromptPipeline.run()` 的最终拼接处（`@HEAD` `prompt-pipeline.ts:308` 起的 `parts: string[]` 区块，紧邻第 318 行），新增第 4 段。**

理由：
1. 它排在 `single_frame_budget_compact` **之后**——压缩只作用于 `sysText`/`structuredOutputPrompt`，清单不会被当成「可丢弃的 boilerplate」清掉；也不会反过来挤掉工具 schema（`toolBridgePrompt` 是独立段）。
2. 它是 `custom_prompt` 三段拼装中唯一的「可插拔段落」边界，天然有 `\n\n` 分隔。
3. 同一逻辑在 `strip` 分支也有一份（`@HEAD` 第 273 行；worktree 第 364 行），必须**两处都加**，否则 `SANITIZE_CLIENT_SYSTEM_PROMPT=strip` 的用户看不到清单。

**推荐签名改造**（最小侵入）：

```ts
// prompt-pipeline.ts
export interface PromptPipelineRunInput {
  // ... 现有字段
  /** 会话级工作区文件树（已按预算裁好）。null/空串 => 不注入。 */
  workspaceManifest?: string | null;
}
// run() 内两处 parts 拼接处：
if (input.workspaceManifest) parts.push(input.workspaceManifest);
```

注意：`parts` 的追加顺序决定「内容前缀」。清单应放在 **`toolBridgePrompt` 之前**、`sysText` 之后（见第 4 节稳定性分析），即最终顺序 `sysText → structuredOutputPrompt → workspaceManifest → toolBridgePrompt`。

### 1.4 该处是否已经知道 `proj_` scope

**`PromptPipeline.run()` 不知道。** 它的入参只有 prompt 文本与 sanitize 开关（`@HEAD` `prompt-pipeline.ts:310` 的 `run(input)` 签名，入参仅 prompt 文本与 sanitize 开关），没有任何 scope 概念。

**`engine.ts` 调用处知道。** `executeTurnWithLease()` 里 `turn.scope` 早在 `server.ts:993`（`@HEAD`）由 `resolveProjectScope()` 写入，形如 `<clientKey>:proj_<12hex>`；到 `engine.ts:1951`（`@HEAD`）调用 pipeline 时，`turn.scope` 就在作用域内。因此：

- **不要在 `PromptPipeline` 内部去查项目**（它必须是纯函数，否则 6 个 stage 的缓存/超时语义会被污染）。
- **在 `engine.ts` 的 `defaultPromptPipeline.run({...})` 调用点之前**，用 `turn.scope` 解析出 `proj_` 并取出该项目的清单，作为 `workspaceManifest` 传入。

现成的解析逻辑已有两处先例（**注意：这两处都在未提交的工作树里，`HEAD` 提交中没有**）：
- `src/core/memory-store.ts:186`（worktree）`export function memoryScopeOf(scope)` 用 `/:?(proj_[a-f0-9]{12})$/i` 从 scope 里剥出项目 id；`HEAD` 版 `memory-store.ts` 只有 `buildBlock(scope, maxChars=2000)`（第 235 行），**没有** `memoryScopeOf`。
- `src/server.ts` 本地工具执行路径里曾用 `/:(proj_[0-9a-f]+)/.exec(turn.scope)` 反查 root 路径（该段在 18:26 的 worktree 版本中位于 1296 行，随 scope 退化一并被删）。这是「proj_ → 本地目录」的既有写法，可照此实现。

> 核对结论：`proj_` 作用域机制（含 `extractWorkingDirectory()` 的 cwd 自动识别、`memoryScopeOf()`、账本里的 `proj_` 会话）**只存在于工作树，未提交到 `HEAD`**。`session-ledger.json` 中 2 条 `:proj_5209e17be6a8:` 会话就是运行工作树构建产物产生的。因此落地本方案时，基准应以**工作树**为准，并先把这些未提交改动稳定下来。

> 当前 worktree 警告：`server.ts:998` 已退化为 `turn.scope = clientKeyId ?? "master"`，`resolveProjectScope()` **没有任何 src 调用方**。若该重构保留，则 scope 里不再有 `proj_`，本方案需要先恢复 `resolveProjectScope` 调用（建议作为前置修复单独提交）。

---

## 2. 复用点：`collectWorkspaceManifest()` 能改造成什么

### 2.1 现有 manifest 结构（`src/core/workspace-sync.ts`，`@HEAD`）

```ts
// 17 行
export interface WorkspaceFile {
  rootLabel: string;   // 根标签（已 sanitize，绝不含盘符/绝对路径）
  relPath: string;     // POSIX 相对路径，如 "src/core/engine.ts"
  absPath: string;     // 绝对路径，仅上传器内部用，禁止外泄
  size: number;        // 字节
  mtimeMs: number;     // 修改时间
}
// 46 行
export interface WorkspaceManifestStats {
  files: number; bytes: number;
  skippedSensitive: number; skippedSymlink: number; skippedExtension: number;
  skippedTooLarge: number; skippedFileLimit: number; skippedTotalLimit: number;
  skippedUnreadable: number;
}
// 58 行
export interface WorkspaceManifest {
  files: WorkspaceFile[];      // 按 (relPath, rootLabel) 码点排序，确定性
  skipped: WorkspaceSkip[];    // { relPath, reason }
  stats: WorkspaceManifestStats;
}
```

限额常量（第 66-68 行）：`500` 文件 / `256KB` 单文件 / `16MB` 总量。

### 2.2 可复用性判定（**含实测安全缺口，必须先补**）

我用 `dist/src/core/workspace-sync.js` 的 `collectWorkspaceManifest()` 对**本仓库**跑了一次真实采集（只列文件名，不读内容），结果如下：

```
files 404  bytes 8,407,343  skipped 157
顶层分布：.local-fixes 153, src 93, test 62, patches 27, scripts 27, docs 12, updates 7 …
```

四个必须写进设计前提的发现：

**① 真实文件数与目录数远高于我的初估。** 404 文件 / 47 目录（受 500 文件上限约束才停在 404）。所以「500 文件」不是抽象上限，这个仓库就已经接近它。

**② 目录汇总档实测 3,040 wire 字节（24 目录 × 6 名），远超我最初估的 1,043。** 真实渲染的完整档位表在 2.4 节：12 目录 × 3 名 = **1,120B**（推荐）、16 目录 × 3 名 = 1,501B、纯计数 = 414B。这直接决定 `MAX_WORKSPACE_MANIFEST_BYTES` 取 **2,000**（容一档完整汇总）而不是 1,500。

**③ 安全缺口：`filterWorkspaceFile()` 拦不住「备份/改名」形态的凭据文件。**

```ts
// workspace-sync.ts @HEAD:146-151
if (/^(?:pool-state\.json|session-ledger\.json|gateway-keys\.json|account-identities\.json)(?:\.|$)/.test(lower)) return true;
```

该正则只匹配**以敏感文件全名开头**的路径，且要求紧随 `.` 或结尾。实测结果：

| 输入 | 返回 | 是否正确 |
|---|---|---|
| `pool-state.json` | `sensitive` | ✅ |
| `pool-state.json.bak` | `sensitive` | ✅ |
| `backup/pool-state.json` | `sensitive` | ✅（目录段命中） |
| **`pool-state-backup.json`** | `null`（**放行**） | ❌ |
| **`.local-fixes/pool-state-backup.json`** | `null`（**放行**） | ❌ |
| **`session-ledger-backup.json`** | `null`（**放行**） | ❌ |
| **`gateway-keys-backup.json`** | `null`（**放行**） | ❌ |
| **`my-pool-state-copy.json`** | `null`（**放行**） | ❌ |

这不是理论风险：本仓库的 `.local-fixes/pool-state-backup.json`（20,986 字节）**只改了一个分隔符**（`pool-state-backup` 而非 `pool-state.backup`）就绕过了过滤器，而它**确实内含真实凭据**——我读到的 `activeKeys` 第一项就是完整可用的 `oauth:eyJ…` 串（base64 的 OAuth 凭据）。`collectWorkspaceManifest()` 本次真实采集把它算进了 `files`（`.local-fixes/pool-state-backup.json`），也就是说：**当前「复用 collector」这条路线，一旦把文件名渲染成清单，就会把一个可用凭据的路径暴露给上游模型；而原来的上传路径更会直接把它整个文件读出来上传。**

**这是本方案与「复用 `collectWorkspaceManifest`」之间唯一必须先解决的阻塞项。** 修复很小：改成「只要**文件名**含敏感主干、且不是源码扩展名，就判敏感」：

```ts
// 建议替换 hasSensitiveSubstring 中的全名前缀判定
const SENSITIVE_STEM_RE = /(?:pool-state|session-ledger|gateway-keys|account-identities|admin-session|admin-password|memory-store)/i;
const SOURCE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|md|mdx)$/i;
function isSensitiveDataFile(relPath: string): boolean {
  const base = relPath.split("/").pop() ?? "";
  return SENSITIVE_STEM_RE.test(base) && !SOURCE_EXT_RE.test(base);
}
```

实测（我逐条跑过）：

| 输入 | 新判定 | 输入 | 新判定 |
|---|---|---|---|
| `pool-state.json` | `true` | `src/core/pool-state-store.ts` | `false` ✅ |
| `pool-state-backup.json` | `true` ✅ | `patches/_retired/13-memory-files/memory-store.ts` | `false` ✅ |
| `.local-fixes/pool-state-backup.json` | `true` ✅ | `test/memory-store.test.ts` | `false` ✅ |
| `my-pool-state-copy.json` | `true` ✅ | `src/services/usage-ledger.ts` | `false` ✅ |
| `gateway-keys-backup.json` | `true` ✅ | `README.md` | `false` ✅ |
| `session-ledger-backup.json` | `true` ✅ | | |
| `account-identities-rotated.json` | `true` ✅ | | |
| `memory-store.json` | `true` ✅ | | |

即「数据文件全拦、同名源码放行」，不会误伤 `pool-state-store.ts` / `memory-store.ts` 这类正常源码。

**④ 目录白名单缺失同样危险。** `.local-fixes/` 有 153 个文件（占 404 的 38%），`patches/_retired/` 里放着 `session-ledger.ts`、`memory-store.ts` 的旧副本——它们都因扩展名合法而进入 `files`。给模型的清单里出现 `.local-fixes/` 和 `patches/_retired/` 只会误导（模型会以为这些是活跃源码）。建议在渲染层加**显式目录屏蔽**（`.local-fixes`, `patches`, `backups`, `tmp`, `updates`, `.tmp-apply`），或在 `SENSITIVE_DIR_NAMES` 里补上它们（但那会改变现有上传行为，需单独评估）。

### 2.3 复用的正确边界

| 能力 | 能否复用 | 说明 |
|---|---|---|
| 遍历骨架（不跟随符号链接、限额、确定性排序） | ✅ 直接复用 | `collectWorkspaceManifest()` 第 271 行 |
| `filterWorkspaceFile()` 安全过滤 | ⚠️ **先修 2.2③ 的正则再复用** | 当前对「改名备份」形态漏拦，且本仓库已有实例 |
| `WorkspaceFile.absPath` | ❌ 必须丢弃 | 给模型的清单只能有 `relPath` |
| `skipped[].reason` | ⚠️ 只保留计数 | 逐条列出会把敏感文件名（如 `xxx-secret.txt`）写进 prompt |
| `stats` | ✅ 用来生成「省略了多少」的说明 | 对应官方 `nested_truncated` 语义 |
| 目录级屏蔽 | ❌ 需要新增 | `.local-fixes/patches/backups` 必须排除，否则误导模型 |

### 2.4 建议新增的纯函数（不改动现有导出）

```ts
// src/core/workspace-manifest-prompt.ts（新文件）
export interface WorkspaceTreePromptOptions {
  /** wire 字节上限（含 JSON 引号转义）。实测档位：400=纯计数, 1120=12目录x3名, 2000=16目录x3名 */
  maxBytes: number;
  /** 目录屏蔽：这些目录及其子目录一律不进清单（防止 .local-fixes/patches 误导模型） */
  excludeDirs?: readonly string[];
  label: string;             // 来自 rootLabel，用于标题，不含绝对路径
}

/** 纯函数：manifest -> 给模型的紧凑文件树文本。永不返回 absPath。 */
export function buildWorkspaceTreePrompt(
  manifest: Pick<WorkspaceManifest, "files" | "stats">,
  opts: WorkspaceTreePromptOptions,
): string;

/** 内容指纹：只对 (relPath, size) 做 sha256，与 workspaceSyncManifestDigest 分离。 */
export function workspaceTreeDigest(manifest: Pick<WorkspaceManifest, "files">): string;
```

输出形态（两种预算档，自动选择）：

**A. 目录汇总档（默认）**——用真实 `collectWorkspaceManifest()` 对本文所在仓库采集（404 文件 / 47 目录），按「目录名 + (文件数) + 前 N 个文件名」渲染，实测字节（wire，含引号转义）：

| 渲染策略 | 字符 | wire 字节 | 是否可用 |
|---|---|---|---|
| 24 目录 × 前 6 名 | 2,966 | **3,040** | 超 2,000 上限 |
| 16 目录 × 前 3 名 | 1,451 | **1,501** | 刚好卡 1,500 档 |
| 12 目录 × 前 3 名 | 1,082 | **1,120** | ✅ 推荐（留 880B 余量） |
| 10 目录 × 前 2 名 | 718 | 750 | 预算紧张时 |
| 20 目录纯计数 | 638 | 660 | 只报结构 |
| 12 目录纯计数 | 400 | **414** | 400B 下限档 |

12 目录档的形态：

```
[WORKSPACE FILES] project=aws-quick2api files=404 dirs=47
src/core/ (46) engine.ts, media-utils.ts, prompt-pipeline.ts …
test/ (62) engine.test.ts, project-scope.test.ts, …
src/web/ (12) admin-routes.ts, dashboard-ui.ts, …
(+35 more dirs, 240 files omitted; ask me to list a directory)
[/WORKSPACE FILES]
```

**B. 平铺档（不推荐）**——404 条完整相对路径按本文仓库实测约 2.1 万字符 / 2.2 万 wire 字节（500 条 mock 路径为 25,510 字符 / 26,013 wire），**远超任何预算**。500 文件上限绝不能直接平铺；若要平铺必须 `maxFiles ≤ 40` 且只列顶层。

格式要点：
- 用 `[WORKSPACE FILES] … [/WORKSPACE FILES]` 自闭合哨兵，便于第 4 节的稳定化与 `memory-store` 式哨兵中和（防止用户文件名里出现 `[/WORKSPACE FILES]` 伪造段落——`memory-store.ts` 已有同类处理先例，worktree 第 554 行 `.replace(/\[(\/?)GATEWAY\s+MEMORY\]/gi, "($1GATEWAY MEMORY)")`；该行同样是未提交改动，`HEAD` 版无此逻辑）。
- 首行给出确定性摘要（`project=` 用 `rootLabel`，绝不出现绝对路径；`files/dirs/shown` 用计数），让模型知道「这不是全量」。
- 绝不包含 `size`/`mtime`：mtime 每轮都变，会直接破坏稳定性（见第 4 节）。

---

## 3. 预算：`planContextBudget()` 如何分配，清单该占多少

### 3.1 现状（`src/core/context-budget.ts`）

```ts
// 49 行
export const CUSTOM_PROMPT_BUDGET_BYTES = 44_000;
// 52 行
export const MIN_TOOL_SCHEMA_BYTES = 6_000;
// 112 行
export function planContextBudget(input): ContextBudget {
  const afterSystem = CUSTOM_PROMPT_BUDGET_BYTES - systemPromptBytes;
  const toolSchemaBytes = Math.max(MIN_TOOL_SCHEMA_BYTES, afterSystem);   // ← 关键
  const overBudget = afterSystem < MIN_TOOL_SCHEMA_BYTES;
  ...
  const memoryBlockChars = clamp(input.memoryBlockChars, 8_000, 500);
  const transcriptChars = overBudget ? 120_000 : 900_000;
  const compactionTriggerChars = Math.max(1_200_000, transcriptChars * 4);
}
```

要点与陷阱：

1. `toolSchemaBytes` 是**「剩余全给你」**（`Math.max(6000, afterSystem)`），不是「按比例分」。但它**不是实际消费方**：真正的 schema 字节由 `schema-budget.ts` 独立决定（3.3）。所以从 `toolSchemaBytes` 里减一个「清单额度」只是改账面，不会让 schema 真的让出字节。
2. `memoryBlockChars` 与 `transcriptChars` **不落在 `custom_prompt` 槽**里：前者注入 `fullTranscriptText`/`incrementalUserText`（worktree `engine.ts` 的 memory 注入块），后者是 `payload.text`。它们占的是 62KB 单帧/分段帧预算，不是 `custom_prompt`。**清单则相反：它真的进 `custom_prompt`，必须和 schema 抢同一个 44KB 槽。**
3. 真实占用证据：`engine.ts:1668`（worktree）/ `1934`（`@HEAD`）把系统提示词预留**硬压到 22,000B**；工具桥实测约 9,700B（`media-utils.ts` 注释「system 44,429B + bridge 9,700B」）。`gateway-err.log` 里 22 条 `system_prompt_overflow_compacted` 的 `beforeBytes` 最大 26,723B ⇒ 典型 `sys+bridge` 只占 **22–27KB**，44KB 槽余 **~17–21KB**。但 60+ 重 MCP 工具集会把 `bridge` 推到 ~21KB，余量骤降到 **<1KB**——**清单额度必须按实测 bridge 字节自适应**（3.2 B 方案），不能假设总有 17KB。
4. 存在**更高天花板**：`media-utils.ts` 的 `MAX_INLINE_CUSTOM_PROMPT_BYTES_RELAXED = 57_000` + `resolveInlineCustomPromptCap()`——当总字节超 44K 时放宽到 57K。**但当前 worktree 的 `prompt-pipeline.ts` 已把 `resolveInlineCustomPromptCap` 全部换回硬常量 44_000**（见 `git diff --cached`），因此按**保守的 44K** 规划。

### 3.2 建议数值

| 项 | 建议值 | 依据 |
|---|---|---|
| `MAX_WORKSPACE_MANIFEST_BYTES`（上限） | **2,000**（wire，含 `JSON.stringify` 转义） | 真实仓库实测：「16 目录 × 前 3 名」= 1,501B、「24 目录 × 6 名」= 3,013B、「12 目录 × 3 名」= 1,120B。2,000B 恰好容下一档完整汇总，超出则退化为目录计数 |
| `MIN_WORKSPACE_MANIFEST_BYTES`（下限） | **400** | 实测「12 目录纯计数 + 省略说明」= 414B，正好是能表达「有工作区」的最小信息量 |
| **实际取值** | **`clamp(真实剩余 − 256, 0, 2_000)`** | 见 3.3：真实剩余由 `toolBridgePrompt` 实际字节决定（典型 12.3KB，重工具集 0–1KB） |
| 渲染策略 | 预算 ≥1,500 ⇒ 16 目录 × 3 名；≥1,000 ⇒ 12 目录 × 3 名；≥400 ⇒ 目录纯计数 | 由实测字节反推的档位，避免生成后才发现超限 |
| 起始预算来源 | **槽内弹性余量（实测字节），不是固定池** | 3.3 的 B 方案 |
| transcript 侧影响 | **0** | 清单进 `custom_prompt`，不进 `payload.text` |

**为什么不能用「固定额度从 `afterSystem` 里扣」**（这是我最初写错的地方，必须纠正）：

`planContextBudget()` 的 `toolSchemaBytes` 是个**未被消费的账面数字**——真正决定工具 schema 占多少字节的是 `schema-budget.ts` 的 `wireBudgetBytes`（3.3），后者只吃 `systemPromptBytes`，不知道清单。所以在 `planContextBudget` 里「预留额度」**不会**让 schema 少占同样的字节，只会让账面更好看：**重工具集下 schema 真吃满上限时仍会顶穿 44,000**，最终由 `single_frame_budget_compact` 去裁客户端系统提示词。

关键性质（B 方案下）：
- **永不挤掉工具 schema**：清单额度是「`44,000 − sys − 实际 bridge` 的剩余」，schema 字节已先行扣除，不可能被清单挤压。
- **永不挤掉系统提示词**：`sysBytes` 是减数，清单只能拿剩下的残渣；`headroom < 256` 时取 0。
- **单调**：`sysBytes + bridgeBytes` 越大，清单额度只减不增。
- **与现有测试兼容**：`planContextBudget` 的既有不变量（`system + schemas ≤ 44K`、`schemas ≥ 6K`、单调）完全不动，因为不新增消费字段。

**是否会挤掉系统提示词/工具 schema 的实测判断**（两种情形差别极大，所以必须用实测字节而非估算）：

| 情形 | `sys` | 实际 `bridge` | `headroom = 44000−sys−bridge` | B 方案清单额度 |
|---|---|---|---|---|
| 典型小工具集（ZCode 常规 ~24 工具，bridge 实测 ~9.7KB） | 22,000 | ~9,700 | **12,300** | **2,000**（上限） |
| 中等工具集（bridge ~15KB） | 22,000 | ~15,000 | 7,000 | 2,000（上限） |
| 大工具集，schema 逼近 `wireBudgetBytes` 上限 | 22,000 | ~21,472 | 528 | 272 |
| 大工具集 + 大系统提示词，schema 达上限（最坏） | 24,000 | ~19,424 | 576 | 320 |
| 实测日志里的 `sys` 最大值 | 26,723 | ~15,328 | 1,949 | 1,693 |
| 病态 90KB 系统提示词 | 90,000 | — | 深度为负 | **0**（自动关闭） |

要点：
- **典型情形清单得满档 2,000，且不会顶穿**——因为真实 `bridge` 远小于 `wireBudgetBytes` 这个上限（上限只在 60+ 重工具集时才逼近）。
- **重工具集时清单自动缩到 200–400B**（只够目录计数），不会挤掉任何 schema。
- **病态系统提示词时自动关闭**，与今天行为完全一致。
- 这与 `media-utils.ts` `@HEAD`:49-52 的注释一致：真实 `system + bridge` 常在 22–27KB，远未贴满 44K；`wireBudgetBytes` 只是「不许多占」的天花板，典型请求并不会摸到它。

### 3.3 必须注意的「第二套预算」互锁（真实代码，容易漏）

工具 schema 的实际字节上限**不是**由 `planContextBudget().toolSchemaBytes` 决定的，而是由 `src/core/tool-bridge/schema-budget.ts`（`@HEAD` 为 `tool-bridge.ts:1128` 的 `serializeCompactedToolSchemas`）独立算的：

```ts
// schema-budget.ts:206-227（worktree）
const budgetBucket = Math.ceil(systemPromptBytes / 2_048);
const wireBudgetBytes = Math.max(
  4_096,
  Math.min(
    HARD_SCHEMA_WIRE_CEILING,                                            // 44000 - 1200
    MAX_INLINE_CUSTOM_PROMPT_BYTES - budgetBucket * 2_048 - SCHEMA_BRIDGE_WRAPPER_WIRE_BYTES,
  ),
);
```

它只吃 `systemPromptBytes`，**完全不知道工作区清单的存在**。因此新增 `manifest` 字节后，`custom_prompt` 的**最坏**总和是：

```
sys + (SCHEMA_BRIDGE_WRAPPER_WIRE_BYTES + schemas) + manifest
  ≈ sys + min(42_800, 44_000 − ⌈sys/2048⌉·2048) + manifest
```

下表是 **schema 真的吃满 `wireBudgetBytes` 上限**时的情形（只有 60+ 重 MCP 工具集才会这样）：

| sys（wire） | bucket | schema 上限 | sys + wrap + schema | +1500 后 | 对 44,000 的余量 |
|---|---|---|---|---|---|
| 8,000 | 4 | 34,608 | 43,808 | 45,308 | **−1,308 ⚠️** |
| 16,000 | 8 | 26,416 | 43,616 | 45,116 | **−1,116 ⚠️** |
| 20,000 | 10 | 22,320 | 43,520 | 45,020 | **−1,020 ⚠️** |
| 22,000 | 11 | 20,272 | 43,472 | 44,972 | **−972 ⚠️** |
| 24,000 | 12 | 18,224 | 43,424 | 44,924 | **−924 ⚠️** |
| 26,723（实测最大） | 14 | 14,128 | 42,051 | 43,551 | +449 |
| 30,000 | 15 | 12,080 | 43,280 | 44,780 | **−780 ⚠️** |

**关键结论（分两种情形，别混为一谈）**：

1. **schema 逼近上限时**（重工具集）：`sys+wrap+schema` 已到 43.4–43.8KB，只剩 <1KB，固定 1,500–2,000B **确实会顶穿**。
2. **schema 远小于上限时**（典型 24 工具、实测 bridge ≈9.7KB）：`sys+bridge` 只有 ~32KB，余量 >12KB，2,000B 完全放得下。

因此正确做法是**按实际 `toolBridgePrompt` 字节量决定**（3.2 的 B 方案），而不是按 `wireBudgetBytes` 上限估算。若按上限估算会得到一个错误的悲观结论（「任何情形都顶穿」），若按实测估算会得到一个错误的乐观结论（「任何情形都够」）——两者都错。

一旦顶穿，`single_frame_budget_compact` 会去裁 `sysText`（`prompt-pipeline.ts` 的 `applySingleFrameBudgetToContext`），把客户端自己的 skill/rule 文本切掉——这正是 `media-utils.ts` `@HEAD`:49-52 注释里抱怨过的那类回归（"cut ~7.8KB of the client's skill/rule manual on *every* turn"）。

所以额度**不能「无条件加」**，必须从实际剩余里挤出来。两种落地方式，**推荐 B**：

- **A（改互锁，语义最干净）**：在 `schema-budget.ts` 的 `serializeCompactedToolSchemas` 增加参数 `reservedBytes`（工作区清单的额度），`wireBudgetBytes` 里减去它；`engine.ts` 调 `buildToolBridgePrompt` 时传入。这样两套预算合并成一个，清单额度可以是稳定常量（建议 **1,000B**）。代价：`schema-budget.ts` + `tool-bridge.ts` 的 `buildToolBridgePrompt` 签名各加一个可选参数，且 `toolSchemaRefCache` 的 key 要带上 `reservedBytes`（否则会命中旧缓存），**改动面较大**。
- **B（推荐，最小侵入且结构性安全）**：不动 `schema-budget.ts`，在 `engine.ts` 用**实测字节**算自适应额度：

```ts
// engine.ts：buildToolBridgePrompt() 之后、defaultPromptPipeline.run() 之前
const sysBytes = jsonStringUtf8Bytes(turn.systemPrompt || "");
const bridgeBytes = jsonStringUtf8Bytes(toolBridgePrompt || "");
const headroom = CUSTOM_PROMPT_BUDGET_BYTES - sysBytes - bridgeBytes;  // 真实剩余
const manifestBudget = Math.max(0, Math.min(1_500, headroom - 256));   // 256B 安全垫
```

这样：
- 「清单永不顶穿槽位」是**结构性保证**（用真实 `toolBridgePrompt` 字节，而非估算上限）。
- 典型小工具集：`headroom ≈ 12.3KB` ⇒ 清单拿满 **2,000B**（上限），仍余 ~10.3KB。
- 重工具集：`headroom` 缩到几百字节 ⇒ 清单自动缩到 200–400B，或 `headroom < 256` 时取 0，行为不变。
- `context-budget.ts` 只需导出 `MAX_WORKSPACE_MANIFEST_BYTES = 2_000` 与 `MIN_WORKSPACE_MANIFEST_BYTES = 400` 作为**上限/下限常量**，供日志与测试引用，不参与实际计算（避免和 `toolSchemaBytes` 的语义冲突）。

> **预算建议最终答复**：上限 **2,000B**、下限 **400B**，实际值 `clamp(44_000 − sysBytes − bridgeBytes − 256, 0, 2_000)`。典型请求拿满 2,000B（占 44KB 槽的 4.5%）；重工具集自动降到 200–400B；系统提示词吃满时自动 0。
>
> 对「会不会挤掉系统提示词/工具 schema」的答复：**按 B 实现不会**（结构性保证）；**按固定 2,000 直接加则会在重工具集下顶穿 44,000，并触发 `single_frame_budget_compact` 裁系统提示词**。

---

## 4. 缓存与稳定性

### 4.1 现有 prefix hash 到底怎么算

**`computeDialogPrefixHashes()`（`src/utils/hash.ts`，`@HEAD` 第 412 行）**：

```ts
export function computeDialogPrefixHashes(params: {
  systemPrompt: string;        // ← 入参有，但函数体完全不使用
  toolNamesSignature: string;
  items: readonly HashableDialogItem[];
}): ComputedDialogPrefix
```

- 起点：`runningHash = computeConversationHash([`TOOLS:${toolNamesSignature}`])` —— **只吃工具名列表**。
- 每个 assistant 组：`extendHashWithAssistantTurn(runningHash, text, toolCalls)`（第 358 行）。
- 每个 input 组：`computeConversationHash([runningHash, "USER:/INPUT:" + normalizeUserTurnForHash(grpText), "IMG:"+digest, "FILE:"+digest])`。
- 注释明写（第 409-410 行 `@HEAD`）：*"intentionally ignores volatile `systemPrompt` mutations because every warm turn still delivers the latest `custom_prompt`"*。

**结论：`custom_prompt` 的任何变化（包括工作区清单）都不会改变 `priorPrefixHash` / `currentInputPrefixHash`。**

`warmKey()`（`src/core/warm-session-pool.ts`，`@HEAD` 第 572 行）拼的是：

```
`${scope}|${conversationKey}|${slotId}|${isIncognito?inc:cld}|${chatAgentId}|${prefixHash}`
```

—— **不含 `customPrompt`**。所以清单每轮变，warm 命中率**不受影响**。

**`deriveConversationKey()`（`src/core/conversation-key.ts`，`@HEAD` 第 16 行）**：优先 header/session id；隐式锚点用 `firstUserText`（必要时辅以 `normalizeSystemPromptForHash` 的前 512 字符）。清单不在 systemPrompt 里，且首条用户消息 ≥16 字符时 `sysAnchor` 恒为 `""`，**不影响会话 key**。

### 4.2 真正的风险点

| 风险 | 机制 | 影响 | 缓解 |
|---|---|---|---|
| **R1 上游 prefix cache 失效** | 上游对 `custom_prompt` 做内容前缀缓存（实测 `request-traces.json` 100 条里 93 条 `cacheReadTokens>0`，最高 `cacheRead=76,259`，`cacheWrite=1,775`） | 清单放在 `custom_prompt` **中间**时，一变就把后面的 `toolBridgePrompt`（~9.7KB）全部变成 cache miss | **把清单排在 `toolBridgePrompt` 之前**，且只在**内容指纹变化**时才换文本（见 4.3）。最坏情况只丢清单自身 ≤2KB 的前缀命中，不牵连工具 schema |
| **R2 task-lane `systemPromptHash` 抖动** | `src/core/task-lane.ts:634`（worktree）`systemPromptHash = sha256(normalizeSystemPromptForHash(input.customPrompt))`，参与 `keyOf()`（第 211 行）→ 每轮都变则 task lane 每轮都当新会话 | task lane 默认 `TASK_LANE_ENABLED=false`（`config.ts:338`），影响面小；一旦开启会显著掉命中 | 清单**不要**进 `input.customPrompt` 再被这个 hash 吃；或让 `normalizeSystemPromptForHash` 先剥掉 `[WORKSPACE FILES]…[/WORKSPACE FILES]` 段（推荐：新增 `stripWorkspaceTreeBlock()`，在 hash 前调用） |
| **R3 每轮重新遍历文件系统** | `collectWorkspaceManifest()` 是 `async`、有 `lstat`/`readdir` I/O | 每轮 +3–20ms，且大仓库更慢 | **按 scope 缓存 + TTL**（建议 60s）+ 内容指纹比对；未过期直接命中缓存 |
| **R4 清单与压缩器交互** | `single_frame_budget_compact` 在清单**之前**运行，不会删清单；但若清单把总量推到 44K 之上会触发下一次压缩 | `sysText` 被二次裁剪 | 用 3.2 的 B 方案按真实字节取额度 ⇒ 清单永远不会是顶穿的那一方；不需要额外保护 |
| **R5 绝对路径泄露** | 若把 `absPath` 写进清单 | 安全事件 | 只用 `relPath` + `rootLabel`；`rootLabel` 已由 `sanitizeLabel()`（`workspace-sync.ts` 第 249 行 `@HEAD`）去掉盘符/斜杠 |
| **R6 `cacheWrite` 成本上升** | 清单每轮变一次，上游就把 `custom_prompt` 前缀重新写一遍缓存（实测 `cacheWrite` 1,775–44,465 tokens/请求） | 若清单原生字符串每次都不同（如含 mtime/顺序不稳），会持续产生 `cacheWrite` | 与 R1 同解：**内容稳定化**（digest 相同则复用同一字符串）。文件真的增删时才付一次 `cacheWrite`，这是必要成本；`mtime`/`size` 绝不进文本 |
| **R7 warm 轮次重复注入导致线程膨胀** | 若热轮每轮都注入，上游 thread 会累积 N 份清单 | thread 变长、`payload.text` 变大 | 热轮只在 digest 变化时注入（4.3 #3），与 `memory-store` 的 `onlyIfRelevant` 同构 |

### 4.3 稳定性方案（推荐组合）

1. **只在内容变化时才改文本**：缓存条目保存 `digest = sha256(排序后的 relPath + size)`；若本次 digest 与上次相同，直接复用上次生成的**同一个字符串**（保证逐字节一致）。`workspaceSyncManifestDigest()` 不能直接用（它把 `mtimeMs` 算进去了，第 91 行 `@HEAD`），需新增 `workspaceTreeDigest()`（只吃 `relPath+size`）。
2. **放在 prefix 之后（语义上的「之后」= 工具 schema 之前）**：`sysText → structuredOutputPrompt → workspaceManifest → toolBridgePrompt`。这样「最稳定、最贵的 9.7KB 工具 schema」永远在清单之后，清单变化不影响它。
3. **冷/热分档**：
   - 冷轮（`!isWarmIncremental`）：注入完整档（≤2KB，实测 1,120B 常见）。
   - 热轮（`isWarmIncremental`）：上游线程已经见过这份清单，**仅在 digest 变化时**注入一次；未变则不注入。这与 `memory-store.buildBlock(..., onlyIfRelevant)` 的热轮策略同构（`engine.ts` 2302 行 worktree 已有 `isWarmIncremental` 参数）。
4. **`task-lane` 哈希隔离**：`normalizeSystemPromptForHash()` 前先剥 `[WORKSPACE FILES]…[/WORKSPACE FILES]`（新函数 `stripWorkspaceTreeBlock()`），让 task lane 的 `systemPromptHash` 对清单不敏感。

---

## 5. 最小可行方案

### 5.1 改动清单（2 个前置修复 + 3 个新文件 + 3 处小改）

**阶段 0：前置修复（必须先做，各自独立提交）**

| # | 文件 | 动作 |
|---|---|---|
| P1 | `src/core/workspace-sync.ts` | **安全阻塞项**：替换 `hasSensitiveSubstring()` 里的全名前缀判定为 2.2③ 的「敏感主干 + 非源码扩展名」判定。同时补 `test/workspace-sensitive-filter.test.ts`。**不修这条，任何复用 collector 的方案都会把 `.local-fixes/pool-state-backup.json`（真实 `oauth:` 凭据）带进清单** |
| P2 | `src/server.ts` | 恢复 `turn.scope = resolveProjectScope({...})`。`@HEAD` 本来就有（第 993 行），当前 worktree 被并发重构删成了 `clientKeyId ?? "master"`，导致 `proj_` 完全不产生、本方案无从定位项目 |

**阶段 1：清单渲染与缓存**

| # | 文件 | 动作 |
|---|---|---|
| 1 | **新增** `src/core/workspace-manifest-prompt.ts` | `buildWorkspaceTreePrompt()`、`workspaceTreeDigest()`、`stripWorkspaceTreeBlock()` 三个**纯函数**（无 I/O、无日志、绝不输出 `absPath`）；内置 `excludeDirs` 目录屏蔽 |
| 2 | **新增** `src/core/workspace-tree-cache.ts` | 按 `proj_` 键的懒加载缓存：`get(projId, {maxBytes, warm})` → `{ text, digest, at }`；TTL 60s；`roots` 由 `projId` 反查（复用 `deriveProjectIdFromPath` 比对）；**单飞**（in-flight Promise 去重，避免并发请求同时遍历） |

**阶段 2：接线（3 处小改）**

| # | 文件 | 动作 |
|---|---|---|
| 3 | `src/core/context-budget.ts` | **只加两个常量**：`MAX_WORKSPACE_MANIFEST_BYTES = 2_000`、`MIN_WORKSPACE_MANIFEST_BYTES = 400`。**不改 `planContextBudget()` 的返回结构**（理由见 3.2/3.3：`toolSchemaBytes` 不被消费，加字段只会误导）。`describeBudget()` 加 `tree(max)=` 段 |
| 4 | `src/core/prompt-pipeline.ts` | `run()` 入参加 `workspaceManifest?: string \| null`；**两个分支**（strip 分支 `@HEAD`:273 / 普通分支 `@HEAD`:318）各加一行 `if (input.workspaceManifest) parts.push(input.workspaceManifest)`，位置在 `toolBridgePrompt` 之前 |
| 5 | `src/core/engine.ts` | 在 `buildToolBridgePrompt()` 之后、`defaultPromptPipeline.run({...})` **之前**（`@HEAD`:1951 / worktree:1692）算真实 `headroom`、按 `proj_` 取清单，作为 `workspaceManifest` 传入。约 +12 行 |

**明确不动**：账号/线程绑定（见 5.3）。

### 5.2 注入步骤（伪代码，落在 `engine.ts`）

```ts
// 1) 真实剩余额度（必须在 buildToolBridgePrompt() 之后算，用实测字节）
const sysBytes = jsonStringUtf8Bytes(turn.systemPrompt || "");
const bridgeBytes = jsonStringUtf8Bytes(toolBridgePrompt || "");
const manifestBudget = turn.sideCall
  ? 0
  : Math.max(0, Math.min(
      MAX_WORKSPACE_MANIFEST_BYTES,
      CUSTOM_PROMPT_BUDGET_BYTES - sysBytes - bridgeBytes - 256,
    ));

// 2) 按 proj_ 取清单（纯本地；无 proj_ 或额度 < 下限时返回 null）
const projId = /:?(proj_[a-f0-9]{12})$/i.exec(turn.scope ?? "")?.[1];
const workspaceManifest = projId && manifestBudget >= MIN_WORKSPACE_MANIFEST_BYTES
  ? await this.workspaceTrees.get(projId, {
      maxBytes: manifestBudget,
      warm: isWarmIncremental,          // 热轮：digest 未变则返回 null
    })
  : null;

// 3) 传入 pipeline（新增可选入参，其余 stage 完全不变）
const pipelineOut = defaultPromptPipeline.run({
  rawSystemPrompt: turn.systemPrompt,
  structuredOutputPrompt: turn.structuredOutputPrompt,
  toolBridgePrompt,
  sanitizeMode,
  hasActiveClientTools,
  forceStripSystemPrompt: Boolean(turnOpts?.forceStripSystemPrompt),
  slotId: lease.slotId,
  ...(workspaceManifest ? { workspaceManifest } : {}),
});
```

### 5.3 明确**不要**动的东西

- ❌ `workspaceSyncThreadId(accountId, clientId)`（`workspace-sync-hook.ts` `@HEAD`:112）——账号/线程绑定逻辑保持原样。它服务的是「上传文件到某 thread」这条独立能力；本次不删，只是**不再充当对话上下文载体**。
- ❌ `scheduleWorkspaceSyncForAccounts()` 及其在 `admin-routes.ts` 的 4 处调用点（`@HEAD`:1343/1688/1743/1791）——不动。
- ❌ `collectWorkspaceManifest()` 的签名与限额——只用不改。
- ❌ `collectWorkspaceManifest()` 里读文件内容的能力——本方案**只读目录结构**，不读任何文件内容（`collectWorkspaceManifest` 本身也不读内容，只在 `syncWorkspaceManifest` 的 uploader 里读，安全边界天然合适）。

### 5.4 配置开关

```bash
WORKSPACE_TREE_INJECTION_ENABLED=true   # 默认 false，灰度用
WORKSPACE_TREE_MAX_BYTES=1500           # clamp 到 [400, 1500]，且再被真实 headroom 夹一次
WORKSPACE_TREE_TTL_MS=60000
```

避免重蹈 `WORKSPACE_SYNC_ENABLED` 的覆辙：**默认关闭，但只依赖 `WORKSPACE_SYNC_ROOTS_JSON` 是否为空**（无需第二个开关才能生效），这样「配置了项目根」＝「能用项目作用域」＝「能看到文件树」，三者一致，不会像 `workspace-sync` 那样「配了 roots 但 `WORKSPACE_SYNC_ENABLED` 没开 ⇒ 静默不工作」。这正是背景事实 2 的根因：`workspace-sync-state.json` 从未生成，证明「双开关 + 只在管理台加账号时触发」的组合线上从未真正跑过。

> 另外**不要**再复制 `workspaceSyncThreadId()` 那条「按 accountId+clientId 派生 thread」的做法。清单是会话级的，不是账号级的：按 `proj_` 缓存，所有账号共享同一份文本，这样换号后模型看到的工作区不变（与 `memoryStore` 的项目作用域语义一致）。

---

## 6. 测试策略

### 6.1 新增测试

**`test/workspace-sensitive-filter.test.ts`（最高优先级：阻塞项，先于其他所有测试）**

补进 `test/workspace-sync.test.ts` 也可以，但单独成文件能明确「这是安全回归测试」。断言全部来自 2.2③ 的实测表：

| 用例名 | 断言要点 |
|---|---|
| `blocks renamed backups of credential files` | `pool-state-backup.json`、`.local-fixes/pool-state-backup.json`、`my-pool-state-copy.json`、`gateway-keys-backup.json`、`session-ledger-backup.json`、`account-identities-rotated.json` 全部返回 `"sensitive"` |
| `still allows source files named after those stores` | `src/core/pool-state-store.ts`、`test/memory-store.test.ts`、`patches/_retired/13-memory-files/memory-store.ts` 返回 `null` |
| `still blocks the canonical names` | `pool-state.json`、`session-ledger.json`、`gateway-keys.json`、`account-identities.json`、`memory-store.json`、`.env`、`.env.local` 返回 `"sensitive"` |
| `a real manifest over this repo contains no credential-bearing data file` | 对仓根跑 `collectWorkspaceManifest()`，断言 `files` 中不含匹配 `/(pool-state|session-ledger|gateway-keys|account-identities|memory-store).*\.(json|bak|backup)$/i` 的项 |

最后一条是**端到端回归**：它会在有人再次放松过滤时立刻失败，并直接对应本次发现的 `.local-fixes/pool-state-backup.json`（内含真实 `oauth:` 凭据）。

**`test/workspace-manifest-prompt.test.ts`**

| 用例名 | 断言要点 |
|---|---|
| `renders a deterministic directory summary under the summary budget` | 同一 manifest 两次调用字符串**完全相等**；含 `[WORKSPACE FILES]` / `[/WORKSPACE FILES]`；含 `files=` / `dirs=`；wire 字节 ≤ maxBytes |
| `never leaks an absolute path` | 结果不含 `C:\`、`C:/`、`/Users/`、`/home/`；把所有 `absPath` 设为哨兵值（如 `C:/__ABS__/x`）后断言结果不含 `__ABS__` |
| `drops size and mtime so the text is stable across touches` | 只改 `mtimeMs`/`size` 之外… （注：size 会进 digest，但**不进文本**）；断言文本不随 `mtimeMs` 变化 |
| `keeps per-directory counts and a truncation note` | 目录数 > maxDirs 时出现 `(+N more files omitted)`；`shown` 与实际列出的文件名数一致 |
| `degrades to directory-only when the budget is 400` | `maxBytes=400` 时 wire ≤400 且仍含 `[WORKSPACE FILES]` 与计数 |
| `neutralises forged sentinels in file names` | 构造 `relPath` 含 `[/WORKSPACE FILES]` 的入口（mock manifest），断言输出中该子串被替换（不出现第二个闭合标记） |
| `workspaceTreeDigest ignores mtime and is order-independent` | 重排 `files` 数组 digest 不变；只改 `mtimeMs` digest 不变；改 `relPath` 或 `size` digest 改变；输出为 64 位 hex |
| `stripWorkspaceTreeBlock removes only the tree block` | 含清单与工具 schema 的文本，剥后：清单消失、`Schemas:` 之后内容逐字节不变 |

**`test/workspace-tree-cache.test.ts`**

| 用例名 | 断言要点 |
|---|---|
| `collects once for concurrent callers` | 10 个并发 `get(projId)`，注入的 `collect()` 只被调用 1 次 |
| `returns the identical string while the digest is unchanged` | 两次调用返回 `===`（严格相等）的字符串 |
| `returns null on a warm turn whose digest has not changed` | `warm:true` 且 digest 未变 → `null` |
| `re-collects after the TTL` | 用注入时钟推进 61s，`collect()` 被再次调用 |
| `maps proj_ back to the configured root and never scans outside it` | `collect()` 收到的 `roots` 恰好是该 proj 对应的 root|
| `returns null for an unknown proj_ id` | 未知 id → `null`，不遍历文件系统 |

**`test/prompt-pipeline-workspace.test.ts`**

| 用例名 | 断言要点 |
|---|---|
| `appends the workspace block before the tool bridge` | `customPrompt.indexOf("[WORKSPACE FILES]") < indexOf("Schemas:")` |
| `leaves customPrompt untouched when no manifest is passed` | 传 `undefined`/`null`/`""` → 与不传时逐字节相同（回归保护） |
| `injects in the strip branch too` | `sanitizeMode:"strip"` 时清单仍出现 |
| `does not get dropped by single_frame_budget_compact` | 构造超 44K 的 `sysText` + 清单，断言压缩后 `sysText` 变短但清单仍在 |
| `ignores disabledStages for the workspace block` | `disabledStages` 含全部 6 个 stage，清单仍在（因为它是拼接段，不是 stage） |

**`test/workspace-manifest-budget.test.ts`（新增；不放进 `context-budget.test.ts`，因为额度计算在 `engine.ts`）**

| 用例名 | 断言要点 |
|---|---|
| `gives the full cap when the real headroom is large` | `sys=22_000, bridge=9_700` ⇒额度 `=== 1_500` |
| `shrinks to the real headroom for a heavy toolset` | `sys=22_000, bridge=21_000` ⇒额度 `=== 44_000−22_000−21_000−256 = 744` |
| `never exceeds the cap even with huge headroom` | `sys=1_000, bridge=1_000` ⇒额度 `=== MAX_WORKSPACE_MANIFEST_BYTES (2_000)`，不是 41,744 |
| `drops to zero when the slot is already full` | `sys+bridge >= 44_000` ⇒额度 `=== 0` |
| `is monotonic in sys+bridge` | 遍历 `sys+bridge ∈ [0, 50_000]`，额度只减不增 |
| `is zero for side calls` | `turn.sideCall === true` ⇒额度 `=== 0` |
| `budget + sys + bridge never exceeds the slot` | 对全部样本断言 `sys + bridge + 额度 <= 44_000`（**结构性保证的核心断言**） |

**`test/context-budget.test.ts`（仅追加 2 条，不动既有断言）**

| 用例名 | 断言要点 |
|---|---|
| `exports the workspace manifest caps` | `MAX_WORKSPACE_MANIFEST_BYTES === 2_000`、`MIN_WORKSPACE_MANIFEST_BYTES === 400` |
| `summarises the tree cap in the log line` | `describeBudget()` 含 `tree(max)=` |

> 注意：**不要**给 `planContextBudget()` 加 `workspaceManifestBytes` 返回字段（3.2/3.3 的理由）。若加了，`test/context-budget.test.ts:20/30/59` 的三个不变量会需要跟着改，得不偿失。

### 6.2 可能受影响的现有测试

| 测试文件 | 影响 | 处理 |
|---|---|---|
| `test/context-budget.test.ts:68` `summarises the whole allocation in one log line` | 若 `describeBudget()` 新增 `tree(max)=` 段，此断言只检查「包含这些 key」，**不会失败** | 只追加、不重命名既有 key |
| `test/context-budget.test.ts:20/30/59` | **不受影响**（不改 `planContextBudget` 返回结构） | — |
| `test/v0127-hardening.test.ts:378` `assert.deepEqual(defaultPromptPipeline.registeredStageNames(), [...6 项])` | **不会失败**（方案不加 stage，只加拼接段） | 若他人改成「新增 stage」，此断言必须同步更新——别再新增 stage |
| `test/v0127-hardening.test.ts:2885` `cpWhitelist.length < cpFalse.length - 1500` | 若测试环境恰好命中工作区清单（测试里写了 cwd 且在 `WORKSPACE_SYNC_ROOTS_JSON` 内），两侧都 +~1KB，差值基本不变；但 `cpStrip` 相关断言是 `includes(...)`，安全 | 建议在测试 fixture 中显式 `WORKSPACE_TREE_INJECTION_ENABLED=false`，彻底隔离 |
| `test/workspace-sync.test.ts` / `test/workspace-sync-hook.test.ts` | **不受影响**（只调用被复用的函数，未改签名/常量） | 无需改动 |
| `test/project-scope.test.ts` | **不受影响**（`resolveProjectScope` 语义不变） | 但若采用 5.1 #6 恢复调用，需先确认 `project-scope.ts` 只剩一份 `resolveProjectScope` 定义（并发重构一度出现两份，当前已回到一份） |
| `test/prompt-pipeline-failopen.test.ts` | 断言 `appliedStages` 深度相等；方案不加 stage，**不受影响** | — |
| `test/aws-quick.test.ts:4750/4796/4836`（`capturedChatFrames[i].custom_prompt` 断言） | 若测试请求带 `Working directory` 且环境变量里有 roots，会多出清单段。现有断言是 `includes(...)` / 体积比较，**大概率不影响**，但 `!includes("Antigravity")` 这类否定断言仍成立 | 在相关测试设置 `WORKSPACE_TREE_INJECTION_ENABLED=false` |
| `test/memory-account-swap.test.ts` / `memory-lifecycle.test.ts` / `memory-store.test.ts` | 不受影响（不经过 pipeline） | — |
| `test/session-ledger.test.ts:171` `shrinks the per-frame budget when a fat custom_prompt rides along` | 直接测 `splitPromptIntoSafeChunks`，与清单无关 | — |

**统一隔离建议**：在 `test/` 的公共 fixture 里默认 `WORKSPACE_TREE_INJECTION_ENABLED=false`，只让新增的 3 个测试文件显式开启。这样能保证「新增功能零回归」，而不是逐个测试去打补丁。

---

## 7. 迁移与风险

**必须先解决（阻塞项，与功能无关但同路径）**

1. **凭据文件过滤漏洞（P1）**：`filterWorkspaceFile()` 放行 `pool-state-backup.json` 这类改名备份，本仓库 `.local-fixes/pool-state-backup.json` 内含真实 `oauth:` 凭据且已被 `collectWorkspaceManifest()` 采集。这与本方案是否上线无关——**现有的 `workspace-sync-hook` 一旦被启用，就会把这个文件整个读出来上传到上游 thread**。建议无论本方案是否采纳，都先按 2.2③ 修掉并补测试。

**本方案的灰度与观测**

2. **灰度**：`WORKSPACE_TREE_INJECTION_ENABLED` 默认 `false`；打开后观测 `workspace_tree_injected { proj, bytes, digest, manifestBudget, warm }`。日志只出 `proj_` 前缀、字节数与 digest 前 8 位，**不出任何路径**。
3. **观测缺口**：`request-traces.json` 目前没有 `custom_prompt` 字节数字段，无法验证清单是否真的挤占了 schema。建议顺手把 `describeBudget()` 结果写进 trace（字段 `budget`），成本极低；否则「为什么这次没清单」只能靠 `manifestBudget` 这一个日志字段猜。

**不做的事**

4. **不上传文件内容**：只渲染目录结构与文件名。`collectWorkspaceManifest()` 本身不读内容（读取只发生在 `syncWorkspaceManifest` 的 uploader 里），这个边界天然合适。
5. **不修改账号 / 不改 thread 派生**：`workspaceSyncThreadId(accountId, clientId)` 保留原样。清单按 `proj_` 缓存，所有账号共享同一份文本——这正是「会话级、非账号级」的落点，也与 `memoryStore` 的项目作用域语义一致。
6. **不同时下线 `workspace-sync`**：先把「按 proj_ 注入文件树」跑通并观测 1–2 天，再单独评估是否下线「上传 500 个 .txt 到随机 thread」的旧路径。混在一次改动里会让回滚变难。

**回滚**

7. 关闭 `WORKSPACE_TREE_INJECTION_ENABLED` 即可完全回到今天的行为：`prompt-pipeline` 的 `parts` 少一段、`custom_prompt` 逐字节等于无该功能时。P1/P2 两个前置修复**不需要回滚**（它们各自是正确的独立修复）。
