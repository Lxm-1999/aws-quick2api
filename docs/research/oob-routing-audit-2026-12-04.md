# OOB 分流决策审计：199K 冷重放为何首字 76 秒（2026-12-04）

> 只读代码考古。**未修改任何源码或测试。**
> 审计快照：`src/core/turn-attachment-builder.ts` md5 `c454353`（631 行）、`src/core/engine.ts` md5 `42bd27b`（3313 行）、`src/core/media-utils.ts` md5 `5a400d1`。
>
> **⚠ 前置警告：审计期间该工作区处于 git 合并冲突状态，且被并发改写。**
>
> - `git status` 显示分支已被切到 `upgrade/v0.1.32`（审计开始时是 `feat/zcode-mimo-client-optimizations`）。
> - 存在 **8 个未解决的冲突条目**：`UU src/core/engine.ts`、`UU src/core/prompt-pipeline.ts`、`UU src/services/model-access.ts`、`UU src/web/admin-routes.ts`、`AA src/core/local-tool-loop.ts`、`AA src/core/memory-store.ts`、`AA src/core/project-scope.ts`、`AA src/core/session-ledger.ts`。
> - `engine.ts` 的行数在审计的 40 分钟内经历 **3202 → 2676 → 3334 → 3313**；`turn-attachment-builder.ts` 经历 **668 → 631**，期间 `oob_upload_failed_falling_back_to_inline_frames` 与 `prompt_compacted_to_frame_limit` 两个事件**被移出**。
> - `session-ledger.ts` 处于 `AA`（两侧都新增）状态，**任何依赖它的结论都可能在冲突解决后失效**。
>
> 因此：**下文每个结论都给出符号锚点**（函数名 / 唯一字符串），行号仅供快速定位，漂移时以符号为准。**本报告的结论应视为"合并冲突解决后必须复核"**，尤其是涉及 `session-ledger.ts` 与 `engine.ts` 的 §5.1/§5.3。

---

## 0. 结论先行

### 0.1 先纠正一个前提：trace 里的字符数是"合并前"的陈旧值，且 token 数**不能**用来回推字符数

`request-traces.json` 里 `ttftMs=76080` + `cacheWriteTokens=135294` 的记录是 `req_1f00e12609`（`2026-12-04T07:30:53.863Z`、`quick-balanced-think`、`execMode=incognito`、`toolCount=12`、`messageCount=2`）。它的 `transcriptTotalChars` 只写 29,489，而 `upstreamSentChars` 写 53,598。

**这两个字段是在账本合并之前采集的**，因此不能当作实际发送量：

- `server.ts` 的 `traceLogger.startTrace(protocolEntry.tag, turn, {...})` 早于 `engine.executeTurnWithPool(...)`；
- `request-logger.ts` 初始化 `transcriptTotalChars = turn.fullTranscriptText.length`（此时还是客户端原文）；
- `mergeForReplay` 在引擎内把 `fullTranscriptText` 从 76,717 扩到 199,108，**晚于** trace 创建；
- `bindExecutionMeta` 只用 `effectiveSystemPromptChars` 重算 `fullPromptChars`，**不回读**合并后的 `fullTranscriptText`。

所以 `53,598 = 29,489 + 24,109` 只是"客户端原文 + system prompt"的算术和，**与实际帧数字节无关**。

**但我必须同时否掉一个看似很诱人的误推：token 数同样不能反推字符数。** `req_1f00e12609` 的输入 token 合计 168,033（cw 135,294 + cr 32,739 + in 4），看起来"很像 199K CJK"。然而同一份 trace 里：

```
req_15b0a8c3d3 : transcriptTotalChars=58,  messageCount=1, inTok=181,972, ttft=154,482ms
req_e6d5d10e89 : transcriptTotalChars=109, messageCount=3, inTok=182,837, ttft=3,391ms
```

**58 字符的请求也能有 182K 输入 token。** 这说明 `cacheWrite/cacheRead` 反映的是**上游 thread 的累计上下文规模**，不是「本次请求发送了多少字符」。把它们当字符数代理会得出错误结论。

→ **正确做法**：`req_1f00e12609` 是否就是「199K 账本重放」这条，**无法从 trace 单独证实**（`transcriptTotalChars=29489` 与 `ledgerChars=199108` 不匹配，且 `gateway-err.log` 里没有 `clientChars=29489` 的合并记录——所有合并记录的 `clientChars` 都 ≥ 32,092）。**本报告因此不依赖"它是同一条"这一假设**，改为分别回答两个问题：

1. 「199K 冷重放」按代码会走哪条路径 → §2.2（答案：**OOB**）
2. 「76s 首字」由什么造成 → §0.3 / §4.3（答案：**上游重算 cache，OOB 无法消除**）

无论两者是否同一条，这两个答案都成立。

**帧数实测**（直接调 `dist` 的 `splitPromptIntoSafeChunks`，`customPrompt` 取 24,109 字符）：

```
199108 字符 ASCII  → jsonBytes 199,110 → 4 帧
199108 字符 30%CJK → jsonBytes 318,574 → 6 帧
199108 字符 70%CJK → jsonBytes 477,860 → 9 帧
 76717 字符 ASCII  → jsonBytes  76,719 → 2 帧
```

### 0.2 为什么这次"看起来"没走 OOB —— 三个独立原因叠加

**原因 A（决定性）：线上跑的是旧 `dist`，不是当前源码。**

线上进程是 `dist/src/server.js`（PID 4848）。`dist/src/core/engine.js` 只有 122,105 字节 / 2288 行，而 `src/core/engine.ts` 是 3313 行。逐符号核对：

| 符号 | `dist/src/core/engine.js` | `src/core/engine.ts` |
|---|---|---|
| `SessionLedger` / `session-ledger` | **0** | 有 |
| `resumableThreadId` | **0** | 有 |
| `cold_turn_resumed_ledger_thread` | **0** | 有 |
| `computeDialogPrefixHashes` | **0** | 有 |
| `originalTranscriptText` | **0** | 有 |

而 `dist/src/core/session-ledger.js` **存在**且含 `mergeForReplay`，`dist/src/core/turn-attachment-builder.js` 也含 `shouldOffloadPromptToOob` / `resolveToolOobMinPromptBytes` / `MAX_INLINE_CHUNKS`。→ **`dist` 是「部分模块已更新、engine 仍是旧版」的混合产物**。更关键的是：进程启动于 `18:26:06`，`dist` 构建于 `18:26:49` —— **进程比它自己的构建产物还早 43 秒**，所以线上跑的 engine 连磁盘上这份混合 dist 都不是。

**原因 B：即使跑最新源码，`shouldOffloadPromptToOob` 对这条请求返回 `true`，会走 OOB —— 所以"内联多帧"从来不是它的路径。**

`quick-balanced-think` → `agentMode="balanced"`（`model-catalog.ts:49`）。inline-first 白名单是 `smart | advanced | fast`，**`balanced` 不在内**（`turn-attachment-builder.ts:71-72`）。实测：

```
balanced + tools + 199108 字符(30%CJK, 318574B) → OOB=true
balanced + tools +  70000 字符(112002B)          → OOB=true
balanced + no tools + 125000                     → OOB=true
smart    + tools +  70000                        → OOB=false   ← 唯一会内联的组合
smart    + tools + 140001                        → OOB=true
smart    + tools + 140000                        → OOB=false
```

**`balanced` 是 OOB 最激进的一档，等价于纯聊天。** 这条请求在最新源码下必走 OOB。

**原因 C：OOB 确实发生过，但被"上传耗时 + 附件错挂"吃掉了收益。**

`session-ledger.json` 里有 5 处硬证据：模型试图读 `/data/s3files/users/<acct>/sessions/<thread>/workspace/attached_files/conversation_context_<thread8>.txt`（5 个不同 threadId），全部报 `Could not resolve search paths [...] to any allowed folders`。**说明 OOB `.txt` 附件在生产环境被真实创建**，只是路径落在会话工作区、模型读不到（越权拒绝），于是模型只能靠内联的 464 字符摘要回答 —— 附件白传了。

### 0.3 76s 的时间构成（按代码路径）

冷重放且判定为 OOB 时，代码的实际执行顺序是（`finalize` 早于 dial 与 `runTurnStream`）：

```
t0  ── 客户端请求到达；trace 创建（记录合并前的 transcriptTotalChars）
t1  ── 账本 mergeForReplay：客户端 76,717 → 账本 199,108 字符
t2  ── pipeline / 内存注入 / 压缩判定（199K << CONTEXT_COMPACT_TRIGGER_CHARS=1,200,000，不压缩）
t3  ── finalizePromptChunksAndOutOfBandText：shouldOffloadPromptToOob → true
t4  ── ★ uploadOAuthTextAttachment（串行、阻塞）
│       upload-attachment → attachment-dlp-status 轮询 → files/upload/{threadId}
│       DLP 退避 [150,200,250,350,500,750,1000]ms，上限 70 次 / 60s 硬截止
│       上传整体超时 AbortSignal.timeout(65_000)
t5  ── WS dial + session_connect（与 t4 重叠，由 willLikelyUseOob 提前 speculate dial）
t6  ── 单帧 user_message（OOB 摘要 254–464 字符 + attachments）
t7  ── 上游为**该 thread 的全部上下文**建/补 prompt cache
t8  ── 首个 token（本例 ttft = 76,080ms）
```

**关于 `cacheWriteTokens=135,294` 的正确解读**：它表示上游为这个 thread 的上下文写了 135K tokens 的 cache，**不等于**"本次请求发送了 135K tokens"。同批 trace 里 `transcriptTotalChars=58` 的请求也有 `inTok=181,972`（§0.1），证明这个指标是**thread 级累计量**。

因此：
- 若 t4 命中了 DLP 轮询的长尾（最坏 60s），**仅上传一项就能吃掉 76s 里的大部分**；
- 若 t4 很快（DLP 常命中 `SKIPPED`/首轮 `COMPLETED`，实际 150–500ms），那 76s 主要落在 t7/t8，即**上游为冷 thread 重建 cache + 推理**——**这部分 OOB 完全无法优化**。

一句话：**OOB 换来的是"少 3–5 帧 WS 往返 + 少几次 OK ack"，代价是"一次可能长达 60s 的串行上传"。在 199K 这个量级，净收益不确定，甚至可能为负。**

### 0.4 直接回答提出的两件事

**「为什么没走 OOB」**

按当前源码，这条请求**会**走 OOB（`balanced` 不在 inline-first 白名单内，§2.2）。线上没走/看起来没走，唯一有代码证据的解释是 **原因 A：线上跑的是旧 `dist`** —— `dist/src/core/engine.js` 里 `SessionLedger`/`resumableThreadId`/`computeDialogPrefixHashes`/`originalTranscriptText` **全部 0 命中**，而 `src` 有；且线上进程比磁盘上的 `dist` 还早 43 秒启动。旧 engine 从不做账本合并 → 也就没有 199K 的 prompt → 不存在"该不该 OOB"的问题。

另一条独立证据链（§0.2 原因 C）表明 OOB **在别的会话里确实成功创建过 `.txt`**，只是被挂到会话工作区、模型读不到（`Could not resolve search paths ... to any allowed folders`），于是模型退化成只看内联摘要 —— **OOB 生效了但没起作用**。

**「最小改动点」**

见 §5。结论是 3 处、按优先级：

1. **`src/core/session-ledger.ts:774-792` `resumableThreadId` 的 incognito 闸门**（`src/core/engine.ts:2390-2398` 的 `!isIncognito &&`）—— 这是唯一能真正消除 76s 的改动：让 incognito 冷轮复用同一账号的既有 thread，避免上游重建 cache。
2. **`src/core/turn-attachment-builder.ts:71-72`** 把 `balanced` 显式纳入 inline-first 策略（或改为按"是否有客户端工具"而非 mode 名判定），让 199K 级冷重放的行为**可预测**、不再依赖 mode 字符串是否恰好命中白名单。
3. **`src/core/turn-attachment-builder.ts:591-596`** 恢复"OOB 上传失败 → 降级内联帧"（当前实现会直接 throw，一次 504 就让整轮失败）。

---

## 1. OOB 分流决策全链路

### 1.1 决策函数本体

`src/core/turn-attachment-builder.ts:44-76`（`HEAD` 同位置）：

```ts
export function shouldOffloadPromptToOob(params: {
  promptJsonBytes; customPromptBytes; safeSingleFrameTotal;
  hasClientTools; agentMode?; isWarmIncremental?; hasExistingAttachments?; forceOobArchive?;
}): boolean {
  if (promptJsonBytes <= 2_048) return false;                                    // :64
  if (forceOobArchive && promptJsonBytes > 4_096) return true;                   // :65
  if (promptJsonBytes + customPromptBytes <= safeSingleFrameTotal) return false; // :66
  if (isWarmIncremental || hasExistingAttachments) return true;                  // :70
  const preferInlineFirst =
    hasClientTools && (agentMode === "smart" || agentMode === "advanced" || agentMode === "fast"); // :71-72
  if (!preferInlineFirst) return true;                                           // :73
  const toolThreshold = Math.max(safeSingleFrameTotal, resolveToolOobMinPromptBytes()); // :74
  return promptJsonBytes > toolThreshold;                                        // :75
}
```

常量：

| 常量 | 值 | 位置 |
|---|---|---|
| `MAX_INLINE_CHUNKS` | 12 | `turn-attachment-builder.ts:25` |
| `DEFAULT_TOOL_OOB_MIN_PROMPT_BYTES` | **140_000** | `:30`（v0.1.24 是 185_000，v0.1.27 降到 140_000） |
| `MAX_SAFE_INLINE_OOB_THRESHOLD_BYTES` | 460_000 | `:31`（环境变量上限） |
| `MAX_WS_PAYLOAD_UTF8_BYTES` | 62_000 | `media-utils.ts:42` |
| `WS_FRAME_ENVELOPE_MARGIN_BYTES` | 2_400 | `media-utils.ts:43` |
| → `safeSingleFrameTotal` | **59_600** | `62_000 - 2_400` |

`resolveToolOobMinPromptBytes()`（`:33-42`）读 `OOB_MIN_TOOL_PROMPT_BYTES`，`Math.min(parsed, 460_000)`，否则 140_000。**`.env` 与全部 `.env.bak-*` 都没有这个变量 → 线上恒为 140_000。**

### 1.2 四条路径判定表

| 序 | 条件 | 结果 |
|---|---|---|
| 1 | `promptJsonBytes ≤ 2048` | 内联单帧 |
| 2 | `forceOobArchive && promptJsonBytes > 4096` | **OOB**（强制） |
| 3 | `prompt + customPrompt ≤ 59_600` | 内联单帧 |
| 4 | `isWarmIncremental \|\| hasExistingAttachments` | **OOB** |
| 5 | `!(hasClientTools && mode ∈ {smart,advanced,fast})` | **OOB** ← `balanced` / 纯聊天走这里 |
| 6 | `promptJsonBytes > max(59600, 140000)` | **OOB**（>140KB） |
| 7 | 否则 | 内联多帧（≤12 帧，逐帧 ack） |

### 1.3 调用点全表（4 处，逐个说明）

#### 调用点 1：镜像估算，只为提前并发 dial

**位置**：`engine.ts` 的 `const willLikelyUseOob = ...`（当前 `:2567`；`HEAD :2244`）

```ts
const willLikelyUseOob =
  !reusedWs && !standbyHit && !turn.signal?.aborted &&
  ((isOAuthAccount && Boolean(cred.oauth)) || (isWeb && Boolean(cred.web))) &&
  (nonInlineSourceFiles.length > 0 || rawSourceImages.length > 0 ||
    shouldOffloadPromptToOob({
      promptJsonBytes: jsonStringUtf8Bytes(rawPromptEst || ""),
      customPromptBytes: jsonStringUtf8Bytes(customPrompt || ""),
      safeSingleFrameTotal: Math.max(4_096, MAX_WS_PAYLOAD_UTF8_BYTES - WS_FRAME_ENVELOPE_MARGIN_BYTES),
      hasClientTools: turn.tools.length > 0 && turn.toolChoice !== "none",
      agentMode: selection.agentMode,
      forceOobArchive: turnOpts?.forceOobArchive,
    }));
if (willLikelyUseOob) { /* specPromise = dialQuickWebSocket + session_connect */ }
```

- **不传** `isWarmIncremental`、**不传** `hasExistingAttachments` → 判定树第 4 步恒 false，比真实决策**更保守**（对 `balanced` 无影响，对 `smart` 可能低估 → 少开一次投机 dial）。
- `rawPromptEst` = `fullTranscriptText`（cold）或 `incrementalUserText`（warm），**不含** `omissionBanner` / `fileBanner` / `inlineDocTexts`，偏小。
- **只影响"是否提前并发 dial"**，不改路径。

#### 调用点 2：图片自适应压缩预算

**位置**：`turn-attachment-builder.ts:289-302`（`willUseOutOfBandText`）

```ts
const willUseOutOfBandText =
  ((isOAuthAccount && Boolean(oauthCred)) || (isWeb && Boolean(webCred))) &&
  shouldOffloadPromptToOob({
    promptJsonBytes: jsonStringUtf8Bytes(rawPromptText || "") + preInlinedBytes,
    customPromptBytes: jsonStringUtf8Bytes(customPrompt || ""),
    safeSingleFrameTotal: baseSafeForImg,   // 59_600
    hasClientTools: hasClientToolsForImg,
    agentMode, isWarmIncremental: incremental, forceOobArchive,
  });                                        // 注意：不传 hasExistingAttachments
const willChunkInline = approxTextBytes > baseSafeForImg && !willUseOutOfBandText;
const adaptiveImageBudget = willUseOutOfBandText ? 34_000 : willChunkInline ? 28_000
  : Math.max(8_000, Math.min(38_000, 42_000 - approxTextBytes));
```

- **只影响内联图片压缩质量预算**，不触发上传。
- 这是同一个 turn 内对 `shouldOffloadPromptToOob` 的第 2 次求值，**入参与其它调用点不一致**（缺 `hasExistingAttachments`）→ 潜在分歧点。

#### 调用点 3：与图片/文件同批的投机预上传

**位置**：`turn-attachment-builder.ts:325-394`（`canPreUploadOobText` / `preUploadOobPromise`）

```ts
const canPreUploadOobText =
  Boolean(reqAttCache) &&
  ((isOAuthAccount && Boolean(oauthCred)) || (isWeb && Boolean(webCred))) &&
  (sourceImages.length > 0 || (sourceFiles.length > 0 && isOAuthAccount));   // :327-330
```

- **进入前提是"本轮有非内联图片，或有非内联文件"。** 本次纯文本冷重放**不进这个分支**。
- 进入后若 `shouldOffloadPromptToOob({..., hasExistingAttachments: true})`（`:357-367`）为真 → 上传，Promise 并入 `Promise.all([processFilesPhase(), processImagesPhase(), preUploadOobPromise])`（`:396-401`）→ **与图片/文件并行，是唯一能把上传耗时藏起来的路径**。
- `hasExistingAttachments: true` 是**硬编码**（`:364`），使判定树第 4 步必中 → 只要过第 3 步就必走 OOB，与 `agentMode` 无关。
- 失败被 `.catch(() => undefined)` 吞掉（`:388-391`），留给 finalize 重试。

#### 调用点 4：真正的决策与执行（唯一下发 OOB 处）

**位置**：`turn-attachment-builder.ts:467-597`（`finalizePromptChunksAndOutOfBandText`）

```ts
if ((isOAuthAccount && oauthCred) || (isWeb && webCred)) {                    // :470
  const currentAttBytes = attachments.length > 0 ? Buffer.byteLength(JSON.stringify(attachments),"utf8") : 0;
  const currentFrameBudget = currentAttBytes > 0
    ? Math.max(4_000, MAX_WS_PAYLOAD_UTF8_BYTES - currentAttBytes) : MAX_WS_PAYLOAD_UTF8_BYTES;  // :472-473
  const safeSingleFrameTotal = Math.max(4_096, currentFrameBudget - WS_FRAME_ENVELOPE_MARGIN_BYTES); // :474
  if (shouldOffloadPromptToOob({
    promptJsonBytes, customPromptBytes: customPromptBytesForOob, safeSingleFrameTotal,
    hasClientTools: hasClientToolsForOob, agentMode,
    isWarmIncremental, hasExistingAttachments: attachments.length > 0, forceOobArchive,
  })) {                                                                       // :483-494
    // 文件名 conversation_context_{threadId.slice(0,8)}{_rand4 if warm}.txt   :499-500
    // uploadOAuthTextAttachment / uploadWebBinaryAttachment                     :502-513
    // reqAttCache.getOrUploadAttachment(...) 去重                               :514-516
    usedOobArchive = true; attachments = [...attachments, fileAtt];            // :518-519
    prompt = buildOutOfBandContextPrompt(...)  // 二分拟合内联窗口              :556-578
  } catch (uploadErr) {
    if (!(isWeb && /\((?:inner\s+)?(?:404|405)\)/i.test(errMsg)))
      throw mapAttachmentUploadError(uploadErr, "Failed to upload oversized context attachment to AWS Quick", turn.signal); // :591-596
  }
}
```

三个决定成败的细节：

1. **`safeSingleFrameTotal` 被既有附件挤压**（`:472-474`）：先减附件字节再减 2400。附件越大 → 阈值越小 → 越容易 OOB（方向正确）。
2. **`hasExistingAttachments: attachments.length > 0`**（`:491`）是真实值。冷重放若已有图片/文件 → 必走 OOB。
3. **上传失败直接抛错**（`:591-596`）。**当前源码没有"降级到内联"** —— 只有 `isWeb && 404/405` 豁免。`oob_upload_failed_falling_back_to_inline_frames` 事件在**当前工作树与 HEAD 中都不存在**（只在被并发改写掉的中间态出现过）。→ **一次上传 504/超时会让整个 turn 失败。**

#### 附：多帧分片的公共出口（OOB 之后）

`turn-attachment-builder.ts:600-623` → `splitPromptIntoSafeChunks`（`media-utils.ts:1117`）→ `turn-stream-runner.ts` 的 `sendChunkMessage`（`:958`）+ `advanceIntermediateChunk`（`:1176`）

```ts
const frameBudgetBytes = attachmentsBytes > 0
  ? Math.max(4_000, MAX_WS_PAYLOAD_UTF8_BYTES - attachmentsBytes - inlineWrapOverheadBytes)
  : Math.max(4_000, MAX_WS_PAYLOAD_UTF8_BYTES - inlineWrapOverheadBytes);   // :601-604
const { chunks, effectiveCustomPrompt } = splitPromptIntoSafeChunks(prompt, customPrompt, frameBudgetBytes);
if (chunks.length > MAX_INLINE_CHUNKS) throw new GatewayError(... 413 ...);  // :617-623
```

分片发送是**逐帧 ack 串行**：

- 非末帧 = `[Context segment i/N uploaded; awaiting remaining segments. Reply "OK" only and wait for the final segment.]\n\n{chunk}`（`turn-stream-runner.ts:968`）
- 末帧 = `[Context segment N/N — final segment.]\n\n{chunk}`（`:966`）

→ **N 帧 = N 次 WS 往返 + (N−1) 次上游 "OK" 生成。** 这就是 OOB 想消除的东西。

**注意：当前源码在 `chunks > 12` 时直接抛 413，无压缩兜底。** `prompt_compacted_to_frame_limit` 事件在当前工作树与 HEAD 中**都不存在**。199K 场景（4–9 帧）不触发；>550KB 的账本会直接 413。

---

## 2. 为什么这次没走 OOB

### 2.1 入参真实取值（逐个钉死）

| 入参 | 真实取值 | 来源 / 陷阱 |
|---|---|---|
| `promptJsonBytes` | 199,110（纯ASCII）～477,860（70%CJK） | `jsonStringUtf8Bytes(prompt)`，`media-utils.ts:1107` |
| `customPromptBytes` | ~24,000 | 日志 `system_prompt_overflow_compacted afterBytes:26274` 扣除 system 部分 |
| `safeSingleFrameTotal` | **59,600**（无附件） | `62_000 − 2_400` |
| `hasClientTools` | **true** | `turn.tools.length > 0 && turn.toolChoice !== "none"`；trace `toolCount=12` |
| `agentMode` | **`"balanced"`** | `model-catalog.ts:49`（`quick-balanced-think`）。**唯一来源** `selection.agentMode`，不受请求体影响（除 hijack 重试的 `overrideAgentMode`） |
| `isWarmIncremental` | **false**（冷重放） | `Boolean(activeEditBranch \|\| warmThreadId)`；`warmThreadId` 需 `warmPool.lookup` 命中，而 warm pool 是**内存态**，重启/换号即失效 |
| `hasExistingAttachments` | **false**（无图/文件） | `attachments.length > 0`（`:491`）；预上传分支硬编码 `true`（`:364`） |
| `forceOobArchive` | **undefined** | 仅 `content_filter` 恢复置 `true` |
| `resolveToolOobMinPromptBytes()` | **140,000** | `.env` 及所有 `.env.bak-*` 均无 `OOB_MIN_TOOL_PROMPT_BYTES` |

### 2.2 逐步代入

1. `:64` `199110 ≤ 2048`？否
2. `:65` `forceOobArchive`？undefined → 跳过
3. `:66` `199110 + 24000 ≤ 59600`？`223110 > 59600` → 继续
4. `:70` `isWarmIncremental || hasExistingAttachments`？两者 false → 继续
5. `:71-73` `preferInlineFirst = true && ("balanced" ∈ {smart,advanced,fast})` = **false** → `:73` **`return true`**

→ **判定：走 OOB。** `balanced` 根本不会落到第 6 步的 140KB 阈值比较。

### 2.3 那为什么还是 76s —— 三种可能，代码里都能找到证据

| 可能 | 证据 | 判断 |
|---|---|---|
| **(a) 线上跑旧 `dist`** | `dist/src/core/engine.js` 里 `SessionLedger`/`resumableThreadId`/`cold_turn_resumed_ledger_thread`/`computeDialogPrefixHashes`/`originalTranscriptText` **全 0 命中**，`src` 全有；dist engine 2288 行 vs src 3313 行。进程 PID 4848 启动 `18:26:06`，dist 构建 `18:26:49` → **进程比产物早 43 秒** | **主因**。旧 engine 没有 ledger 合并，也可能没有 current `willLikelyUseOob` |
| **(b) 走了 OOB 但上传慢** | 上传串行在 WS dial 之前；DLP 轮询 70 次 / 60s 硬截止；`AbortSignal.timeout(65_000)` | **可能**。DLP 对 200KB 文本扫描耗时可观 |
| **(c) 走了内联多帧** | 199K ASCII→4 帧、30%CJK→6 帧，均 <12 不 413 | **不太可能**：`balanced` 必走 OOB；且 `gateway-out.log` 的 13 条 `inline_chunked_turn` 全是 `chunks:2`（=76K ASCII），且该日志早于 199K 事件 17 小时 |

### 2.4 关键侧面证据：OOB 附件被创建过，但模型读不到

`session-ledger.json` 中 5 处（conv 77，turn 29–34，`2026-12-03T10:48–10:49Z`）：

```json
<tool_call>{"name":"ripgrep","arguments":{"paths":["/data/s3files/users/f4886438-.../sessions/f4f358bd-.../workspace/attached_files/conversation_context_f4f358bd.txt"]}}</tool_call>
[TOOL_RESULT]: {"success":false,"error":"Could not resolve search paths [...] to any allowed folders"}
```

- **5 个不同 threadId 各自生成了 `conversation_context_<thread8>.txt`** → OOB 上传链路在生产环境**确实跑通过**。
- 但附件落在 `/data/s3files/.../workspace/attached_files/`（云端会话工作区），**不在 allowed folders 内** → 模型读不到 → 只能靠内联的 464 字符摘要回答 → **附件白传，OOB 的收益被完全抵消**。
- 这与 `buildOutOfBandContextPrompt` 在 `hasClientTools && !isIncremental` 时**刻意不暴露文件名**（`media-utils.ts:196-201`，测试 `aws-quick.test.ts:9100` 断言 `!oobMsg.includes("conversation_context_1234.txt")`）形成闭环：**框架不告诉模型文件名，模型自己猜到了路径，然后被权限拒绝。**

---

## 3. OOB 是否真的更快

### 3.1 上传做了什么（三步 + DLP 轮询）

`uploadOAuthTextAttachment`（`oauth-client.ts:1683-1700`）只是 `uploadOAuthBinaryAttachment(..., "text/plain", ...)` 的薄封装。后者（`:1502-1677`）：

| 步 | 动作 | 关键点 |
|---|---|---|
| 1 | `POST /integration/quick-work/upload-attachment?name=&contentType=&contentLength=` | 401 强制刷新重试 1 次；429/5xx 抖动重试 2 次（退避 `400*(n+1)+jitter`） |
| 2 | `GET /attachment-dlp-status?attachmentId=` 轮询 | `MAX_DLP_POLL_ATTEMPTS=70`、`DLP_POLL_DEADLINE_MS=60_000`；退避 `[150,200,250,350,500,750,1000]ms`；`FAILED/ERROR/BLOCK` 终止 |
| 3 | `POST files/upload/{threadId}`（绑定到会话工作区） | 必须返回 `serverPath`，否则抛错 |

**DLP 是最大不确定项**：文本越大扫描越久，最坏 60s。

### 3.2 是否计入首字：**是，且串行**

在 `finalizePromptChunksAndOutOfBandText` 内部 `await reqAttCache.getOrUploadAttachment(...)`（`:514-516`）—— **阻塞等待**。而 finalize 调用位于 `engine.ts` `:2860`，早于 `dialQuickWebSocket`（`:3184`）与 `runTurnStream`（`:3214`）。

唯一的缓解是 `willLikelyUseOob` 引发的 `specPromise` 投机 dial（`:2574`）——它**只重叠 WS 握手（~900ms）**，**不重叠 DLP 轮询的几十秒**。

→ **OOB 上传耗时 100% 计入 TTFT。**

### 3.3 是"上传一次"还是"每轮都上传"

**每轮都上传。** `RequestAttachmentCache` 在 `executeTurnWithLease` 内 `new`（`engine.ts` `const attachmentCache = new RequestAttachmentCache()`），生命周期 = 单次请求。键 `${slotId}|${threadId}|${sha256}`（`request-attachment-cache.ts:80`）。**跨请求不共享。**

它的真实价值是：**同一请求内的重试不重复上传**（account failover、warm→cold、401 刷新、`content_filter` OOB 重试）。

冷重放场景下 `threadId` 每次新铸（`let threadId = warmThreadId || resumableThreadId || crypto.randomUUID()`），**cache 必然 miss → 每轮重传 199K**。

### 3.4 真实收益 vs 代价（量化）

| 项 | 内联多帧 | OOB 单帧 |
|---|---|---|
| WS 往返 | N 帧 = 4～9 次（199K） | 1 次 |
| 上游额外生成 | N−1 次 "OK"（每次几十 token + 一次完整 prefill） | 0 |
| **上传耗时** | 0 | **DLP 轮询 0.15s–60s**（串行，计入 TTFT） |
| 上游 cache 建立 | 需要（发送的 token 都要进 context） | **需要，且完全一样** |
| 附件错挂风险 | 无 | **有**（见 §2.4） |
| 失败模式 | 413（>12 帧） | **整个 turn 失败**（当前源码不降级） |

**关键认识：OOB 只省"帧数 × 往返 + 中间 ack 的 prefill"，不省"最终那一遍 context 的 prefill"。** 无论文本是分 6 帧还是 1 帧送达，模型最终都要在 199K 上下文的完整前缀上做一次 prefill；差别只在前 5 帧被上游当作"临时累积"处理掉了多少。**这就是 OOB 收益的天花板。**

按 `DEFAULT_TOOL_OOB_MIN_PROMPT_BYTES` 注释里的实测（150–185KB 区间从 5 帧降到 1 帧）：`-24% P50 / -34% P95`。若把这理解为"帧相关开销占 TTFT 的 24–34%"，则在 76s 上约省 18–26s —— **但前提是 DLP 轮询没有走长尾**。DLP 一旦命中 30–60s 长尾，净收益趋零甚至为负。

**因此"OOB 是否更快"的答案是：取决于 DLP 耗时分布，不取决于文本大小。** 需要实测 P50/P95（见 §5.4 的观测补齐）。

---

## 4. 日志证据

### 4.1 两个指定日志文件的真实状态

| 文件 | 行数 | 大小 | 最后写入 (+0800) |
|---|---|---|---|
| `gateway-err.log` | 65 | 18,622 B | `2026-12-03 22:39:51` |
| `gateway-out.log` | 14 | 1,294 B | `2026-12-03 22:39:24` |

事件全集（`grep -o '"event":"[a-z_]*"' | sort | uniq -c`）：

```
gateway-err.log : system_prompt_overflow_compacted 22
                  client_request_shape            17
                  session_ledger_ahead_of_client  16
                  session_ledger_replay_used      10
                  ── oob* 0 | prompt_compacted_to_frame_limit 0 | oob_upload_failed_* 0
gateway-out.log : gateway_listening               1
                  inline_chunked_turn            13   (全部 chunks:2, mode:balanced, slot cb514817a7)
```

**`gateway-err.log` 的最后一行正是本次审计锚点：**

```json
{"event":"session_ledger_replay_used","conversationKey":"gk_867a71ed6b0fa","ledgerChars":199108,"clientChars":76717}
```

前一行：`session_ledger_ahead_of_client ledgerChars=195990 sentChars=76717`
后一行：`system_prompt_overflow_compacted beforeBytes=26723 afterBytes=26715`

**两个文件不能互相印证**：`gateway-out.log` 的 13 条 `chunks:2` 只能承载 76K 级 ASCII，而 199K 至少 4 帧。它们记录的是**不同请求**。

### 4.2 `usedOobArchive` 从不上报 —— 观测缺口

全仓 `grep 'event: "oob'` 只找到 `oob_upload_failed_falling_back_to_inline_frames`，**且当前工作树与 HEAD 中都已不存在**。成功走 OOB 时**没有任何事件**。

`turnOpts.onOobArchiveUsed` 只在 `engine.ts` 内部置 `lastAttemptUsedOob` 布尔（`:2873, :2925, :2979`），**不写日志、不进 trace**。

→ **"线上到底走没走 OOB"目前无法从日志证明。** 这是排查工具本身的缺口（见 §5.4）。

### 4.3 `cacheWrite` 对比（n=93 条有 usage 的 trace）

```
corr(transcriptTotalChars, cacheWriteTokens) = 0.262   ← 弱相关：cw 不是"文本长度"的线性函数
cacheWrite > 90,000 的三条：
  tr=    58  cw=149,234  ttft=154,482ms   ← messageCount=1, toolCount=0（纯聊天！）
  tr= 32,282 cw=159,328  ttft= 94,381ms
  tr= 29,489 cw=135,294  ttft= 76,080ms   ← 本审计对象
warm_incremental 对照：cw 614–865, ttft 1,526–3,391ms
```

`cw` 的完整取值分布是**离散聚集**的：`44,351–45,129`（约 30 条）、`59,488–63,995`（约 30 条）、`135,294 / 149,234 / 159,328`（各 1 条）、以及大量 <10,000 的小值。**并不存在"稳定在 135,294±200"这回事** —— 135,294 只出现 1 次。

`tr=58 / cw=149,234` 这条最有说服力：**58 个字符的请求让上游写了 149K tokens 的 cache**。这说明 `cacheWrite` 由"上游 thread 的上下文状态"决定，**不是"这次发了多少字"**。由此可推出两个结论：

1. 不能用 `cw` 反推本次发送的字符数（§0.1）；
2. **`cw` 巨大而 `tr` 极小，恰恰是"该 thread 上已积累了巨量上下文"的指纹** —— 这与账本把 76,717 扩到 199,108、再发到上游的机制完全吻合（§2.1）。

`warm_incremental` 的 `cw` 只有 614–865，是因为 warm 轮只发增量、命中了已有 cache。**这印证了"cache 命中与否"才是 TTFT 的主导因素**，而不是 OOB 与否。

### 4.4 与 `INCOGNITO` 的直接关联

`.env:24` 是 `INCOGNITO=true`；`config.ts:336` 默认值也是 `true`（`parseBoolEnv(env.INCOGNITO, true)`）。

100 条 trace 的 `execMode` 分布：`incognito 89 / warm_incremental 11`。**没有一条 `cloud`。**

`session-ledger.ts:774-782` 的注释自己记录了这个现象：

> "For an incognito thread that is a *different upstream thread*: the model re-reads the whole replayed transcript and re-writes the prompt cache instead of reading it — **measured live 2026-12-04, one such turn took 76s of TTFT with `cacheWriteTokens=135294`** while the same conversation's warm follow-up took 3.4s."

**这段注释就是本审计对象的原始记录。** 它给出的归因是「incognito 下 thread 重建 → cache 丢失」，而不是 OOB 分流。

---

## 5. 最小改动建议

> 前提：不破坏 `test/v0127-hardening.test.ts`、`test/v0130-hardening.test.ts` 中关于 OOB 的断言。
> 已核对：这两个文件对 OOB 的断言全部是**纯函数级**（`shouldOffloadPromptToOob` / `buildOutOfBandContextPrompt` / `DEFAULT_TOOL_OOB_MIN_PROMPT_BYTES === 140_000` / `forceOobArchive` 行为），**不涉及 engine 内部路径选择**。因此改动 engine 侧不影响它们。

### 5.1 改动点 A（推荐，直击 76s 根因）：让 incognito 也能复用同账号既有 thread

**问题**：`engine.ts:2384` 的 `resumableThreadId` 被 `!isIncognito` 硬性排除：

```ts
const resumableThreadId =
  !warmThreadId && !isWarmIncremental &&
  !isIncognito &&                       // ← 就是这一行（当前 :2384）
  turn.conversationKey && !turn.sideCall && this.ledger
    ? this.ledger.resumableThreadId(turn.conversationKey, lease.slotId)
    : undefined;
```

注释（`:2382-2389`）理由是「incognito 是 POD-LOCAL，thread 历史活在具体 WS 连接的 RAM 里，重启即丢失，复用 id 无益且有风险；cloud（非 incognito）thread 才是服务端持久化的」。

**这个理由是自洽的，但需要实测确认后才能动。** 本报告**不主张直接删掉 `!isIncognito`** —— 离线数据不足以证明 incognito thread 在跨连接后仍可用：

- 支持「可能可复用」的证据：`cacheReadTokens` 在多次请求间出现高度重复的精确值（`32738`/`32739`、`33569`/`33570`、`76257`/`76258`/`76259` 等），说明上游确实存在跨请求稳定的前缀 cache。
- 但**不能证明**那是"同一个 thread"贡献的：`transcriptTotalChars=58` 的请求也有 `inTok=181,972` 和 `cr=181,972`，说明 cache 规模与本次发送量无关，更像**账号级/前缀级**缓存，而非 thread 级。

**因此本条应降级为"待验证假设"，不是直接可下的改动。** 正确的验证步骤（零风险）：

1. 找一组同一 `conversationKey` + 同一 `slotId` 的连续 incognito 冷轮；
2. 在 `resumableThreadId` 前后各打一条日志（`wouldResumeThreadId` / `actualThreadId`）；
3. 用一条**等价**的 `threadId` 重新请求，观察 `cacheReadTokens` 是否显著上升、TTFT 是否下降。

只有当第 3 步成立，才值得把 `!isIncognito` 改为「同 slot 且 `updatedAt` 在 TTL 内」。

**风险（若最终实施）**：
- incognito 若跨 pod 复用失效的 threadId，上游可能返回「thread not found」或空上下文 → **静默丢历史**。
- `resumableThreadId` 已有 `slotId` 同账号校验（`session-ledger.ts:787-792`），但仍需追加时间窗。
- 当前 `dist/src/core/engine.js` **完全没有 ledger**（§0.2 原因 A）→ 必须先重建 dist（§5.4）才可能生效。
- 验收指标：同一会话第二轮 `cacheReadTokens` 应从 ~32,739 显著上升。

### 5.2 改动点 B（若确认线上确实没走 OOB）：把 `balanced` 加进"预上传"而非"决策"

**不要**改 `shouldOffloadPromptToOob` 的 `preferInlineFirst` 白名单（那会破坏 `aws-quick.test.ts:10158` 的 `balanced → true` 断言）。

**要改的是**：让纯文本冷重放也能进入**投机预上传**路径（当前 `canPreUploadOobText` 要求有图片或文件，`turn-attachment-builder.ts:327-330`）：

```ts
const canPreUploadOobText =
  Boolean(reqAttCache) &&
  ((isOAuthAccount && Boolean(oauthCred)) || (isWeb && Boolean(webCred))) &&
  (sourceImages.length > 0 || (sourceFiles.length > 0 && isOAuthAccount) ||
   shouldOffloadPromptToOob({ /* 纯文本大 prompt 也允许预上传 */ }));   // ← 新增
```

这样上传与「图片/文件处理 + 投机 dial」并行，**把 DLP 耗时藏到 WS 握手后面**。

**风险**：
- 预上传与 finalize 的 prompt **可能不一致**（`predictedCombined` vs 真实 `combinedText`，差别在 `openingHint` / `withFastToolRetryHint`）→ `reqAttCache` 以 sha256 为键，不一致就 miss，**白传一次**。当前 `hasExistingAttachments: true` 的预上传已有这个风险。
- 缓解：只在 `sourceFiles.length === 0 && sourceImages.length === 0 && promptPredictable` 时启用。

### 5.3 改动点 C（治本，但影响面大）：`mergeForReplay` 加体积上限

**问题**：`mergeForReplay`（`session-ledger.ts:649`）**没有任何体积上限**。日志显示账本从 63K 一路涨到 199K，每一轮都把整个历史重放。

**为什么账本会超涨**：`engine.ts` 的 append 分支（`HEAD` 在 `turn-stream-runner.ts:921-940`）把**每一轮的完整 assistant 输出 + 工具结果**都写进账本，而 `mergeForReplay` 从最后一个能锚定的 turn 处向前拼，形成"账本越长 → 重放越长 → 下一轮更长"的正反馈。

**改动**：给 `mergeForReplay` 增加 `maxChars` 参数，超限时返回最新 N 字符 + 一条 `[older history omitted]` 标记（类似 `replay-planner.ts` 的 `tooLargeForLossless` 语义）。

**风险**：
- `test/session-ledger.test.ts:256-280` 断言 `merged.startsWith("[USER]:\nQ0")`、`includes("A1")` —— 加截断后若参数默认不限，则测试不受影响；**必须默认 `maxChars = Infinity`**，只在 engine 调用点传值。
- 截断会丢历史，与「账本是为了让 trimmed client 不失忆」的初衷冲突 → 需谨慎设阈值（建议 ≥ 8× `safeSingleFrameTotal`，即 ~480K，仍远高于 199K）。

### 5.4 改动点 D（**必须先做**）：补齐观测 + 让 dist 与源码一致

**(1) 补 OOB 观测**（否则改完也无法验证）：在 `finalizePromptChunksAndOutOfBandText` 的 `usedOobArchive = true`（`:518`）之后加一条事件：

```ts
console.info(JSON.stringify({
  event: "oob_archive_used",
  promptChars: prompt.length,
  promptJsonBytes: jsonStringUtf8Bytes(prompt),
  fileName: effectiveOobFileName,
  uploadMs: Date.now() - uploadStartedAt,     // 新增计时
  isWarmIncremental,
  agentMode,
}));
```

**(2) 重建 dist**：当前 `dist/src/core/engine.js` 缺 ledger / `resumableThreadId` / `computeDialogPrefixHashes`，而 `dist/src/core/session-ledger.js` 却在。**这是一份不一致的混合产物**，且线上进程（18:26:06）比 dist（18:26:49）更旧。

```bash
npm run build && npm test && <重启网关>
```

**风险**：重建后行为会变（ledger 合并生效 → 冷重放从 76K 变 199K，**可能让 TTFT 更差**）。所以**必须先做 §5.3 的体积上限，再重建**，否则等于把坑挖深。

### 5.5 明确不建议做的

| 想法 | 为什么不建议 |
|---|---|
| 把 `balanced` 加进 `preferInlineFirst` | 与 `aws-quick.test.ts:10158` 断言 `balanced → true` 直接冲突；且方向相反（会让 199K 走内联多帧） |
| 调低 `DEFAULT_TOOL_OOB_MIN_PROMPT_BYTES` | 对 `balanced` **完全无效** —— 它在第 5 步就返回 `true`，走不到第 6 步 |
| 调高 `safeSingleFrameTotal` | 62,000 是实测的 WS 帧硬上限（`media-utils.ts:42` 注释：50KB 通、64KB 拒），调高会 413 |
| 让 OOB 失败降级到内联 | 已被移出（当前源码抛错）。恢复它需要重写 catch 块，且会掩盖上传故障 —— 应先修上传本身 |

---

## 6. 所有相关测试清单

### 6.1 `test/v0127-hardening.test.ts`

| 测试名 | 断言内容 |
|---|---|
| `v0.1.27 5-point hardening: Cursor/Windsurf identity strip, corrupt/empty image upfront 400, zero-mutation OOB fallback on content_filtered, required-tool hijack recovery & plain-chat <system-reminder>` | **§3（:50-74）**：`shouldOffloadPromptToOob({promptJsonBytes:60000, customPromptBytes:2000, safe:46000, hasClientTools:true, agentMode:"smart", forceOobArchive:false}) === false`；同参数 `forceOobArchive:true === true`。**§5（:206-224）**：≥24KB 内联 `content_filter` 自动以 `forceOobArchive:true, forceColdReplay:true` 重试，`leaseCallCount===2`，`recordedOpts[1].forceOobArchive===true` |
| `Stage 2 converged architecture: pluggable PromptPipeline fail-fast validation, T140K threshold, code-aware refusal detector..., and non-stacking transient fast retry` | **§2（:388-396）**：`DEFAULT_TOOL_OOB_MIN_PROMPT_BYTES === 140_000`；`smart + tools + 130000 → false`；`smart + tools + 150000 → true` |
| `Prompt-hygiene guard: all active outbound prompt templates contain zero strong-negation triggers or internal cloud-tool names` | **:2194-2196**：`buildOutOfBandContextPrompt(tools,cold)`、`(tools,inc)`、`(plain)` 三种形态均非空、不含 `NEVER/DO NOT/MUST NOT/FORBIDDEN/...` 强否定词、不含 `folder_list/ripgrep/list_outposts/file_matches` |

### 6.2 `test/v0130-hardening.test.ts`

| 测试名 | 断言内容 |
|---|---|
| `prevents DLP 400 from tripping auth breaker, caps forced OOB inline excerpt, fixes SemVer prerelease, i18n, and Primary WS listener leak` | **§4（:260-263）**：`buildOutOfBandContextPrompt(bigOffendingPrompt, "context.txt", 1_500, false)` 的结果 `length < 2_400` —— 即 `forceOobArchive` 时内联摘录被压到 ≤1500 字符，不是把 28KB 原样塞回 |

### 6.3 `test/aws-quick.test.ts`

| 测试名 | 断言内容 |
|---|---|
| `hardens OpenAI protocol parsing/streaming, guardrail-safe prompt sanitization, and runtime quota on-trip recovery` | **:1570-1588**：`buildOutOfBandContextPrompt` 保留开头问题 + 结尾问题，`byteLength < 6000`；带 `openingHintSource` 的多轮冷重放保留 `LATEST_TOP_QUESTION` |
| `covers all 9 P1 & P2 audit fixes: ... OOB prompt ...` | **:2696-2714**：`buildOutOfBandContextPrompt` 不产生伪省略号、不重复中段、不劈开 surrogate pair、`TOP_ANCHOR_99`/`TAIL_ANCHOR_99` 各出现 1 次 |
| `fixes Release Gatekeeper P0/P1/TTFT regressions: ...` | **:6181-6184**：100% 3-byte CJK + 10KB customPrompt 下 `splitPromptIntoSafeChunks(...).chunks.length === 1`（OOB 摘录不得溢出多帧） |
| `deep-audit regression: startup trace seeding resilience, O(N) hash scanner, ...` | **:6693-6694**：`buildOutOfBandContextPrompt(cjkHuge, "ctx.txt", 0, false, "最近提问").length < 450`（`maxInlineChars=0` 只发头部） |
| **`preserves inline latest user request in OOB prompt even when heavy IDE customPrompt exceeds 36KB-75KB`** | `it` 在 **:7168**，测试体到 **:7250** 结束。**只剩 2 段断言**：75KB customPrompt + ~100KB prompt → 末帧必须含 `LATEST_USER_TASK_7749`（:7212-7228）；40KB customPrompt + ~60KB prompt → `chunks.length === 1` 且含 `BORDER_USER_TASK_40K`（:7233-7249）。**原第 3 段「OOB 上传失败必须降级为内联帧、`usedOobArchive` 必须为 `undefined`、`attachments.length === 0`」在当前工作树中已不存在**（`grep FALLBACK_USER_TASK_9` = 0 命中，`grep usedOobArchive test/*.ts` = 0 命中）——**这意味着"上传失败降级"这条行为现在完全没有测试保护**，而代码也已改成直接 `throw`（§1.5） |
| `pre-release UX audit regressions: ... and zero-excerpt OOB header` | **:7450-7451**：`buildOutOfBandContextPrompt(..., 0)` 不得包含 `excerpted below` |
| `hardening batch: warm lookup preserves entry while borrowed, Ctrl+C spares primary WS, OOB timeout->504, ...` | **:9090-9097**：`mapAttachmentUploadError(timeoutErr, ...)` → 504 `timeout_error`；client abort → 499 `client_aborted`。**:9100-9105**：client-tool OOB header 必须含 `Earlier transcript archive of this session` + `Client tool reminder`，**不得**含文件名 `conversation_context_1234.txt`、不得含 `AWS Quick cloud workspace file`、不得含 `never call client <tool_call> tools` |
| **`long-session 30+ turn tool-call alignment: <tool_call> cold replay, zero-mutation framing, clean OOB & hijack poison guard`** | `it` 在 **:10028**；inline-first 策略表在 **:10152-10190**：`pure chat 85K → true`（:10152）；**`balanced + tools 85K → true`（:10157-10161，断言文案 "balanced (Sonnet) keeps fast 1-frame OOB"）**；`smart + tools 125K → false`（:10162）；`advanced + tools 125K → false`（:10167）；`fast + tools 85K → false`（:10172）；`smart + tools 200K → true`（:10177）；`OOB_MIN_TOOL_PROMPT_BYTES="9999999"` → `resolveToolOobMinPromptBytes() === 460_000`（:10183-10186） |
| **`P1-1, P1-2, P1-4, P1-8, P1-9 & P2-1: edit_message direct_chat, warm >46.5KB OOB, Turn-1 OOB anchor, ...`** | `it` 在 **:11189**。warm incremental 70K + smart + tools → **`true`**（`:11256-11266`，断言文案 "warm incremental >46.5KB tool result must use 1-frame OOB"）。冷 200K OOB 必须保留 `[Session start]` + `LISTEN_PORT=49182`，且**不**包含文件名 `conversation_context_200k.txt`（`:11267-11278`）。`:11280-11285`：`splitPromptIntoSafeChunks` 末帧不得切断 `Output format preference:` 块 |
| `defers flushEarly timer until OOB upload finishes and resets timer across account failovers` | **:4053-4075**：`flushEarlyReady:false` 期间（模拟 OOB 上传 110ms）不得触发 flushEarly；随后 429 应保持真实 429 |

### 6.4 `test/task-lane.test.ts`

| 测试名 | 断言内容 |
|---|---|
| `keeps TASK_LANE_ANCHOR_PROMPT high-trust tool-bridge friendly and pins <caller_context> schemas in the final chunk across multi-chunk cold replays` | **:738-770**：95K 历史 + `inlineCustomPromptMode:"caller_context"` → `effectiveCustomPrompt === null`（schema 折进正文）、`chunks.length >= 2`、chunk 0 不含 `<caller_context>`、末帧含 `<caller_context>` + `"name":"Bash"` + 最新提问，且末帧 `jsonStringUtf8Bytes <= MAX_WS_PAYLOAD_UTF8_BYTES` |

### 6.5 `test/session-ledger.test.ts`（决定 199K 从哪来）

| 测试名 | 断言内容 |
|---|---|
| `mergeForReplay restores a trimmed prefix without repeating what the client already sent` | `merged.startsWith("[USER]:\nQ0")`、`includes("A1")`、`Q2`/`A2` 各出现 1 次、`endsWith("[USER]:\nQ3")`。**改动点 C 的约束**：默认不得截断 |
| `mergeForReplay returns the client transcript untouched when there is nothing older to add` | 无可锚定 turn 时原样返回 |
| `SessionLedger.deltaFor` 系列（3 条） | 短回复不误锚、整段重发只存尾巴、未识别 transcript 视为全新 |
| `findKeyByContent` 系列（5 条） | 含 P0 回归：**不得**因引用了旧回答就判为同会话（跨主题劫持） |
| `rekeySlot` 系列（2 条） | slot 轮换后同账号不误判为新账号 |
| `SessionLedger durability` 系列（3 条） | debounce 窗口内 close 不丢 turn；char count 在 load 时重算 |
| `engine wiring` | `passes the ledger into runTurnStream` |

### 6.6 `test/ledger-thread-resume.test.ts`（改动点 A 直接相关）

| 测试名 | 断言内容 |
|---|---|
| `resumableThreadId: reuse the upstream thread only on the SAME account` → `returns the stored thread for the account that owns it` | 同 slot → 返回 threadId |
| `refuses to reuse across accounts` | 不同 slot → `undefined` |
| `returns undefined for an unknown conversation or one that never bound a thread` | 无绑定 → `undefined` |
| `follows a slot id rotation so a refreshed OAuth token still resumes the same thread` | alias 解析后仍返回同一 threadId |
| `survives a restart, which is the whole point (warm pool is empty, thread is still alive)` | 重启后仍能取回 threadId |

**注意：这 5 条全部只测 `SessionLedger` 本身，没有任何一条测 `engine.ts` 的 `!isIncognito` 门禁。** 改动点 A 会改变该门禁的行为，**现有测试不会失败**，但也**不会保护**你 —— 建议为它补一条 engine 级测试。

### 6.7 其它相关（间接）

| 文件 | 相关内容 |
|---|---|
| `test/aws-quick.test.ts:7454` `transcodes webp/gif to jpeg for OAuth OOB upload...` | `OAUTH_DIRECT_IMAGE_MIMES` 只允许 png/jpeg；webp/gif 转 jpeg；`mapAttachmentUploadError` 提取 `(inner 429/401)` |
| `test/context-compactor.test.ts` | `compactFullTranscript` 触发/目标字符、块保护 |
| `test/ledger-no-compaction-leak.test.ts` | 压缩结果**不得**写回账本（`CONTEXT_COMPACT_TRIGGER_CHARS=2000` 下验证） |

---

## 7. 遗留不确定项（需主智能体决策）

1. **线上到底跑的是哪份代码？** 进程 PID 4848 启动 `18:26:06`，`dist` 构建 `18:26:49`，且 dist engine 缺 ledger。**无法从文件推断它实际加载了什么**（bootstrap 可能重新 resolve）。建议直接看进程启动日志或 `/health` 的 `version`（日志里是 `0.1.30`）。
2. **`gateway-err.log` 只有 65 行却覆盖了 199K 事件** —— 说明它是被轮转/覆盖过的残片，**不是完整日志**。真实日志可能在 `~/Library/Logs` 或 systemd journal（Windows 下可能是 PM2/任务计划）。
3. **`req_1f00e12609` 的 `transcriptTotalChars=29489` 与 168K tokens 的矛盾已有解释（合并前采集），但 `messageCount=2` 仍无法解释**：199K 重放的 `fullTranscriptText` 应含 30+ 轮。这条 trace 的 `messageCount` 是 `countMessages(turn.rawBody)`，即**客户端原始 messages 数 = 2**，与「客户端只发了 2 条、账本补了 30 轮」完全一致。→ 无矛盾。
4. **OOB 附件错挂（§2.4）是否是当前版本的行为？** 那 5 条证据是 `2026-12-03T10:48` 的，早于当前 `src` 的 `buildOutOfBandContextPrompt`（该版本已刻意不暴露文件名）。**需确认是否已修复。**
