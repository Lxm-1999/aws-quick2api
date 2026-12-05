# 三个同域网关横向调研：我们缺什么（2026-12-05）

> 分析对象（均 `git clone --depth 1` 到独立临时目录 `C:\Users\user\Desktop\sub2\_research\`；**未运行任何仓库代码**，未改动主项目任何一行）：
>
> | 代号 | 仓库 | commit | 语言 | 规模 |
> |---|---|---|---|---|
> | R1 | `Trash-Makers/awsquick-2api` | `f3c9ef6` (2026-11-25) | Python(控制台/注册机) + Node(网关) | 52 文件 / ~6.0K 行 |
> | R2 | `DaBinBinah/magpie-AWS-Quick-bridge` | `e798b5d` (2026-12-04) | JS(ESM, Bun/Node) | 36 文件 / ~5.7K 行 |
> | R3 | `yomihimeD/aws-quickwork-2api` | `785e730` (2026-11-22) | Go | 35 文件 / ~8.9K 行 |
>
> 我方：`aws-quick2api` v0.1.32（Node/TS）。下文“我方现状”均为**静态检索本仓库源码**的结论（检索命令见各节），非推测。

---

## 0. 结论先行

三者的定位差异极大，**R2（magpie bridge）是唯一在“协议/工具桥工程质量”上与我们同级的项目，R3 在“附件与配额”上明显比我们激进，R1 的价值主要在“运维与编排视角”**。

- **R1** 本质上是一层薄运营壳：网关本体是 vendored 的第三方 `quick-gateway`（`NOTICE` 第 1 条自述 "Local modifications: OAuth-only entrypoint (bin/serve-oauth.mjs), optional outbound proxy support, request accounting"），真正自研的是 Python 控制台 + 注册机。它的技术亮点在**成本账本的"上游自带 cost_usd"**与**第二条额度探测 API（entitlement hours）**，而不是协议。
- **R2** 是三者中协议覆盖最完整的：AIDP（social/enterprise）+ Gateway(CBOR) 双栈、Anthropic Messages / OpenAI Responses / Chat 三协议、工具桥容错层次最多。注意其 `plugin/*.mjs` 多处自述 "ported from aws-quickwork-2api's internal/proxy/*.go"（`upstream.mjs:1-2`、`wire.mjs:1-2`、`chat.mjs:1-2`、`toolbridge.mjs:1-2`、`oauth.mjs:1-2`），**与 R3 同血统**，两者一致处不构成独立验证。
- **R3** 在**大文件/视觉**上做到了我们目前做不到的量级（95 MiB 原生外带上传、`/v1/files` 暂存池、attachmentId 30 分钟缓存复用），并且有一个我们完全没有的帧类型分支（`approval_requested` 自动拒绝）。

**最重要的三个“我们真的没有”**：① 上游 `turn_usage.cost_usd` 成本口径；② `profile/usage` 的 `overage_monthly` 与月度/会话双窗口熔断；③ 跨请求的 `attachmentId` 缓存（我们只有“单请求内”去重）。

---

## 1. 账号池

### 1.1 选择算法

| 项目 | 算法 | 来源 |
|---|---|---|
| R1 | **纯 round-robin + 健康门禁**：`pickAccount()` 从全局游标 `rr` 起环形扫描，跳过 `dead` 与 `nextTry > now` 的账号 | `vendor/quick-gateway/bin/serve-oauth.mjs:141-154` |
| R2 | **不自建池**：账号轮换交给宿主（magpie 的 key 池 / CC Switch 单账号），一次请求只试一次账号，失败即以 429/5xx 让宿主换号 | `plugin/chat.mjs:1-4`（“Account rotation and retries are magpie's”）、`plugin/chat.mjs:112-135`（`failureResponse` 全量映射） |
| R3 | **两趟 round-robin**：先扫非冷却账号（`isCoolingDown`），全都失败后再“降级回退”到冷却中的账号当作最后手段 | `internal/accounts/manager.go:214-273` |

我们已有 `round-robin / least-busy / quota-aware` 三策略 + `affinityByConversation`（`src/core/key-pool.ts`），**选择算法本身不缺**。R3 唯一值得抄的是**“两趟扫描”**：第二趟允许使用冷却中的账号（而不是直接 429）。我方在“所有账号都在冷却”时是硬失败（`key-pool.ts:1608-1614` 抛 429）。这是一个产品取舍，但对“单账号 + 偶发 429”场景体验更好。

### 1.2 额度探测手段（**这里有一个我们没发现的 API**）

| 项目 | 探测端点 | 关键字段 | 来源 |
|---|---|---|---|
| R1 | `POST {tenant}/integration/quick-work/qbs-event`，`eventType=getAvailableEntitlementUnits`，`eventBody.getAvailableEntitlementUnits.awsAccountId` | `entitlements[].{unitType,numMinsAvailable,numMinsProvisioned}`、`subscriptionMetadata.{subscriptionType,freeTrialMetadata}` | `lib/usage.mjs:1-16, 94-116` |
| R2 | `invokeAgent → profile/usage`（GET） | `monthly{used,limit,percent,resets_at}`、`session{used,limit,percent,resume_in_minutes}`、`overage_monthly`、`subscription` | `plugin/qbs.mjs:110-143, 149-170` |
| R3 | 同 R2，`profile/usage`（GET，带 `surfaceType` query） | 同上 + `subscription.free_trial_metadata` | `internal/proxy/upstream.go:957-1071` |

**发现**：R1 的 `getAvailableEntitlementUnits` 是**与 `profile/usage` 并行的第二条额度路径**，返回的是“**Agent hours / Research hours 的分钟配额**（`numMinsProvisioned` / `numMinsAvailable`）”，并按 `unitType` 分账（`AUTOMATION_AGENT_HOUR_UNIT`、`RESEARCH_AGENT_HOUR_UNIT`）。我方 `src/` 全库检索 `numMins` / `getAvailableEntitlementUnits` / `entitlements` **零命中**，只有 `profile/usage` 口径（`src/aws-quick/oauth-client.ts:1158`、`src/aws-quick/web-client.ts:282`、`src/aws-quick/outpost-client.ts:413`）。

两者语义不同：`profile/usage` 给的是 credits/分钟进度条；`getAvailableEntitlementUnits` 给的是 agent 时长包，且**带 `unitType` 区分（自动化 agent vs 研究 agent）**。R1 README 的“免费额度约每月 10 小时 agent 时长”（`README.md:326`）就来自这条路径。**值不值得接**：需要真机验证该接口在当前账号类型下是否仍可用（R1 注释自称 “verified live on a social/AIDP account”，`usage.mjs:10`），但这是我们目前唯一没有的第二额度视图。

另有一个细节我们**没有**：R2 的 `quotaWindow()` 会把 `overage_monthly` 作为第三个带 `aside: true` 的窗口输出（`plugin/qbs.mjs:138-139`），且 `spentAllowance()` 里明确实现“**月度用满但 overage 还有余量 → 不算用尽**”（`qbs.mjs:159`）。我方 `src/services/quota-service.ts` 全库检索 `overage` **零命中**。这是**误熔断**的一个真实来源：月度配额耗尽但账号仍可通过 overage 继续服务，我们却会把它标成 exhausted。

### 1.3 熔断参数（逐项对比）

| 维度 | R1 | R2 | R3 | 我方 |
|---|---|---|---|---|
| 额度熔断阈值 | `QUOTA_STOP=95%`（env 可调），`QUOTA_TTL=10min` 缓存额度 | 不做阈值，交给 `spentAllowance()` 判“用尽” | `resume_in_minutes` 精准冷却；月度用尽固定 60min | `quota-aware` + `<15%` 隔离 |
| 失败退避 | `min(15min, 30s * 2^(fails-1))`；`fails>=2` 判定 dead | 无（宿主负责） | `invalid_grant` 10min；`rate_limited` 1m→3m→5m→15m 阶梯 | `60–300s ±15% jitter` |
| 半开探测 | 有：`nextTry` 到期后重新进入 `pickAccount` 候选 | — | 有：第二趟扫描 | 有 |
| 403 语义 | 统一走 `[401,403,429]` 可重试 | `handshake 403 → upstream_forbidden`，**不换号** | `account_suspended` 分类 | `authFailureCategory="account_suspended"` |

关键差异：
- R1 的退避把“**每次失败都 dead**”（`serve-oauth.mjs:225` 的异常分支直接 `h.dead = true`），只有在拿到非重试响应时才 `dead=false`（`serve-oauth.mjs:239`）。这是**比较粗暴**的实现，不建议借鉴。
- R3 的 `usage_blocked` 处理值得借鉴：上游返回 `usage_blocked` 时，**立刻回查 `profile/usage` 拿到 `session.resume_in_minutes`，按分钟数 +1 设置冷却**，拿不到才退 15min（`internal/proxy/server.go:250-271`）。这是“**用服务端自报的恢复时间做冷却**”，比我们的固定阶梯更准。
- R3 的**后台保活续期**是“账号级”的：每 2 分钟巡检全部启用账号，到期前 15 分钟静默刷新，注释明确写“防止过夜闲置掉登录”（`internal/accounts/manager.go:405-476`）。我方的续期是“连接级”的：`warm-session-pool.ts:316` 在**已建的 standby WS 上**定时刷新 token，而 standby 池受 `STANDBY_WS_PREWARM`(`engine.ts:540-545`)、全局 16 条（`engine.ts:618`）、以及 `hasLivePrimaryOrStandby` 已在非隐身模式有连接就跳过（`engine.ts:617`、`warm-session-pool.ts:707`）三重限制。结论：**排在 standby 窗口之外的账号（>16 个账号、或该 slot 已占用 3 条连接）不会被主动续期**，只能等下一次真实请求触发被动刷新。R3 的“按账号全量巡检”是更稳的兜底，且实现极简（一次 `Enabled()` 遍历 + 复用它已有的 `refreshLocked`）。

### 1.4 代理

- R3 用**纯 Go 自实现 SOCKS5（含 RFC 1929 认证 + 远端 DNS，ATYP=0x03）**，覆盖 WebSocket 聊天、OIDC 刷新、附件上传、配额查询全链路（`internal/netproxy/proxy.go:11-70, 174-192, 257+`），并有 `direct` 关键字强制直连。
- R2 的 `proxyFor()` 处理了 **WebSocket 单独取代理**的问题，并显式说明 “magpie 给 fetch 代理但 WebSocket 不给，导致登录走了代理、聊天却直连”（`plugin/upstream.mjs:146-175`），还兼容 Clash/Surge 的 fake-IP 段 `198.18.0.0/15`（`plugin/files.mjs:63-74`）。
- 我方已有 `src/utils/proxy-agent.ts`（含 socks5/socks5h）。**fake-IP 放行**这一条值得检查：我方 `media-utils.ts:831` 明确把 `a===198 && (b===18||b===19)` 判为私网 → 在 Clash fake-IP 模式下，**远程图片抓取会被误拒**。这是可以直接修的一个 bug 级差异。

---

## 2. 额度 / 成本

### 2.1 成本账本数据结构

| 项目 | 结构 | 计价方式 | 来源 |
|---|---|---|---|
| R1 | JSONL 追加（`data/calls.jsonl`），单行 `{ts,account,status,ms,model,prompt_tokens,completion_tokens,total_tokens,cost,resolved}` | **直接取上游 `turn_usage.cost_usd`**，不做本地计价 | `bin/serve-oauth.mjs:86-99, 393-401`；`lib/handler.mjs:95, 104` |
| R2 | 无账本（交给 magpie） | 只透出 usage | — |
| R3 | SQLite `request_logs`（`req_id,account_id,model,agent_mode,stream,status_code,duration_ms,ttft_ms,prompt/completion/cache_read/cache_write/total_tokens,tool_calls,error_msg`），保留最近 2000 行 | 不记 cost | `internal/store/store.go:156-176, 414-428` |

**这是本次调研里最实用的一条**：R1 的 `usageFrom()` 从 `turn_usage` 里读 `u.cost_usd ?? u.costUsd`，并把它作为 OpenAI `usage.cost` 透出（`lib/handler.mjs:95-107`）。我方 `src/` 全库检索 `cost_usd` / `costUsd` / `"cost"` **零命中**——`src/core/turn-protocol-state.ts:144-205` 只累计 `inputTokens/cacheReadTokens/cacheWriteTokens/outputTokens`，`src/services/usage-ledger.ts` 的 `LedgerCounters` 也只有这四个 token 字段。

也就是说：**上游其实已经告诉我们每次调用花了多少钱（USD），我们把它丢掉了**。对照 R1 README 的“`smart` 成本约为 `fast` 的 45 倍”（`README.md:163-168`），说明这个字段是可用的、且能直接支撑“档位选型成本决策”。我们现在的“成本账本”是只有 token、没有钱。

> 需真机确认：`cost_usd` 可能只对部分账号/档位返回（R1 用 `Number.isFinite(cost) && cost > 0` 做保护，`handler.mjs:104`）。接的时候必须按“有则透出、无则缺省”处理，不能当成必有字段。

### 2.2 额度熔断阈值逻辑

- **R1**：`quotaPct(u) >= QUOTA_STOP(95%)` → `healthOf(key).dead = true` 永久停用（无恢复路径，除非重启）；额度 10 分钟缓存（`serve-oauth.mjs:29-30, 130-140, 211-215`）。注意 `config.example.json:51-54` 里有 `warn_percent: 60`，但**全仓库只有 `app.py:117` 把它写进配置白名单、`static/index.html:1082` 读取显示，没有任何代码用它触发预警** —— 是个死配置项。这正是“不要照抄”的反面教材。
- **R2**：不做本地阈值，`spentAllowance()` 按 `session → monthly → overage` 顺序判定，并算出 `secs` 直到恢复；`RECHECK_SECS = 30min` 用于“用尽但上游不给恢复时间”的情况（`plugin/qbs.mjs:102, 149-160`）。失败响应把 `retry-after` 设成 `min(secs, 6h)`（`plugin/chat.mjs:77-90`）。
- **R3**：`usage_blocked` → 回查配额 → 按 `resume_in_minutes+1` 冷却；月度用尽 → 60min（`server.go:250-271`）。

我们的 `quota-service.ts:1-45` 有 `sessionPool.resumeInMinutes`，`key-pool.ts:2049` 注释也提到“按 `resume_in_minutes` 排恢复”。**所以这块我们基本等价**，真正的缺口只有 §1.2 的 **overage** 与 **entitlement hours**。

### 2.3 一个我们可能误判的响应语义（R2 特有，R3 也有）

Amazon Quick 在额度耗尽时**不一定报错**，而是把一句固定文案当正常回答返回：

> `You've reached your usage limit. Check your profile for details.`

- R2 在 `plugin/chat.mjs:41-50` 定义 `USAGE_LIMIT` 文案 + `mayBeUsageLimit()`（**流式前缀匹配：只要当前累计文本仍是这句话的前缀，就继续 hold 不往下游发**），命中后转成 `UpstreamError("usage_limit")` 并配 `retry-after`（`chat.mjs:90-95`）。这是三者里最优雅的处理：**流式下不把限流文案当回答吐给客户端**。
- R3 没有这个（只有 `usage_blocked` 帧）。
- 我方 `src/core/upstream-errors.ts:111-122` **已有**这套文案匹配（`isUsageLimitReply`），`turn-stream-runner.ts:433-434, 658` 也有 `usageLimitPrefixBuf` 前缀缓冲。**这块我们不缺**，可确认是等价实现。

---

## 3. 协议机制

### 3.1 帧类型覆盖（**我们缺 8 类**）

对 R2/R3 的 `switch(env.type)` 分支与我方 `src/` 中出现的 `evType === "..."` 全量做差集：

| 帧类型 | R1 | R2 | R3 | 我方 | 说明 |
|---|---|---|---|---|---|
| `approval_requested` | — | — | 有 `upstream.go:573-592` | 无 | Quick 内置工具要人工点“允许”时的审批请求；R3 **自动回 `approval_decision{decision:"deny"}`**，避免 headless 请求静默卡死到超时 |
| `usage_blocked` / `rate_limited` | — | — | 有 `upstream.go:600-606` | 无 | 专门的限流/额度帧（我们靠文案匹配兜底） |
| `tool_call_update` | — | 有 `upstream.go:473-480` | 有 `upstream.go:782+` | 无 | 工具调用参数增量更新（我们只有 `tool_arguments` 的 `tool_progress` 语义） |
| `tool_complete` | — | 有 `upstream.go:467-472` | 有 `upstream.go:763-781` | 无 | 工具完成态（我们靠 `tool_result` 推断） |
| `tool_arguments_edited` | — | 有 `upstream.go:439-445` | 有 `upstream.go:669-688` | 无（零命中） | 云侧改写参数后重发 |
| `turn_completed` / `turn_ended` / `chat_complete` | — | 有 `upstream.go:19`（TERMINAL 集合） | — | 无 | R2 把 5 种终止事件归一，我方只认 `turn_aborted`/`stream_ended`/`message_complete` |
| `session_create` | — | 有 `upstream.mjs:544` | — | 无（零命中） | 非 incognito 线程建会话并带标题 |
| `title_generated` | — | 归 NOISE 忽略 | — | 无（零命中） | 上游自动命名回执；R2 当噪声，我们既不认也不记 |

我方**确实已有**的：`_chunked_frame` 重组（`src/aws-quick/event-stream-cbor.ts:486-493` + `turn-stream-runner.ts:222, 1255`）、`runs_updated`（`turn-stream-runner.ts:1289`）、`federate_status`（`engine.ts:752`）、`get_chat_agents` / `create_agent_draft` / `publish_agent_draft`（`ws-transport.ts:577, 679, 741+`）、`tool_start` / `tool_progress` / `tool_result` / `tool_error`、`thinking_start/delta/complete`、`routing_decision`、`session_end` / `session_deleted`。

`task_list_update` 我方**零命中**（R2/R3 都归为噪声忽略），属可忽略项。

**最值得抄的是 `approval_requested` 的自动拒绝**：我方的 `direct_chat` / 客户端工具路径下，若上游发起内置工具审批，按当前 `evType` 白名单会被当作“未知帧”丢弃 → 请求只能等 `turn-stream-runner.ts` 的 idle 超时（R2 侧对应 `READ_IDLE_MS = 2min`，`plugin/upstream.mjs:13`）。R3 的做法（`atomic` 发 `approval_decision` deny 并在日志标注）是 4 行代码的收益。

### 3.2 能力协商

三者都**没有真正的“能力协商”**，都是硬编码 + 读账号设置：

- R2 用 `api/ws-rpc {type:"get_settings"}` 读 `model_slots` / `advanced_mode_enabled`，据此**动态裁剪 `/v1/models`**（`plugin/qbs.mjs:176-188`、`plugin/settings.mjs:78-90`）。即：账号没开 `advanced`，模型列表里就不出现 `advanced`。
- R3 无（模型列表写死 `config.models`，`config.example.json:6-11`）。
- R1 无。
- 我方 `src/aws-quick/oauth-client.ts:1269-1284` 有 `fetchOAuthAccountSettings()` → `parseQuickAccountCapabilities()`（含 `modelSlots`、`advancedModeEnabled`），且 `quota-service.ts:201` 会调。**但 `src/services/model-catalog.ts:101-107` 的 `listLiveModels()` 直接返回静态 `AWS_QUICK_MODELS`，没有按 capabilities 过滤**。也就是说：我们**采了能力、但没用于模型目录**。这是一个“半成品”，补上即可（改动小、收益直接：账号没开 advanced 时不再对外暴露一个必然失败的模型）。

### 3.3 附件 / 视觉：95 MB 怎么送

三段式官方管线（三者描述一致，我方已有）：
1. `POST {tenant}/integration/quick-work/upload-attachment?name&contentType&contentLength`（body = 原始字节）→ `{attachmentId}`
2. `GET/POST attachment-dlp-status` 轮询到 `COMPLETED/SKIPPED/NOT_APPLICABLE` 且 `policyAction ∈ {ALLOW, WARN}`
3. `invokeAgent → files/upload/{threadId}` 投递到线程工作区，回 `path`

差异点（**这三条我们都没有**）：

| 差异 | 来源 | 我方现状 |
|---|---|---|
| **单文件 95 MiB 上限**（`QUICKWORK_MAX_ATTACHMENT_MB` 可调），原图直传**不重编码** | R3 `internal/proxy/files.go:15-19`、`README.md:14-18` | `src/aws-quick/oauth-client.ts:1504-1530` 的 `uploadOAuthBinaryAttachment()` **没有任何 size 上限校验**（只拒 0 字节）。我们既不拒也不声明上限 |
| **`(accountID, filename, sha256) → attachmentId` 30 分钟 / 512 条缓存**，命中则**跳过 Step1+Step2，只做 Step3 投递** | R3 `attachments.go:24-100, 434-451` | 我们有 `RequestAttachmentCache.getOrUploadAttachment()`，但 key 是 `${slotId}|${threadId}|${sha256}` 且**生命周期 = 单次请求**（`src/core/request-attachment-cache.ts:73-91`）。跨请求/跨轮次**每次都重传全量字节 + 重跑 DLP** |
| **`/v1/files` 暂存池**（`POST/GET/DELETE`，512 MiB，30min TTL），支持 `file.file_id` 与 `X-Quickwork-Attachments` 头 | R3 `files.go:198-311`、`README.md:16` | `src/protocols/openai.ts:78-81` **明确报错**："Unsupported `file_id` reference: this stateless gateway does not host OpenAI `/v1/files`" |
| **超长文本 spill-to-file**：`conversation_context.txt` / `system_instructions.txt` | R3 `upstream.go:204-245`；R2 `chat.mjs:246-262`（`context_*.txt` + 让模型先读文件）；R1 `handler.mjs:315-324, 422-440`（46 KB 分片 + 末段提问） | 我方**有** `conversation_context_*.txt`（`turn-attachment-builder.ts:369, 500`），但 `system_instructions` 检索零命中 → **custom_prompt 超长时我们只截断，不 spill** |

补充：R2 的远程文件下载做得比我们细——`sniff()` 按 magic bytes 校正 MIME（`files.mjs:52-61`），我方全库检索 `0x89 / GIF8 / %PDF` 零命中，即**只信 `content-type`**；R2 还显式放行 fake-IP 段（见 §1.4）。

**另有一条 Gateway（CBOR/企业）专用的附件路径，我们完全没有**：R3 对 `isGatewayProvider` 的账号走另一套三步——
1. `PUT {base}/uploads/accounts/{awsAccountId}/attachments/presigned-url?Operation=ConversationServiceFileAttachmentProxy&awsAccountId&name&contentLength&contentType&surfaceType`（body = 原始字节，返回 `{attachmentId, dlpJobId}`）
2. `POST {base}/dlp/internal/{awsAccountId}/data-loss-prevention/job/describe-user-aware`（`{DlpJobId}`，缺失时用 `{ClientReferenceId: attachmentId}`）
3. 同样的 `files/upload/{threadId}` 投递

来源：`internal/proxy/attachments.go:539-589`（上传）、`591-611`（DLP 分支）。

我方对照（需要区分三种账号形态，不能一概而论）：
- **Web Cookie 模式**：已有同类能力，但走的是网页域名的代理路径 `/qbsproxy/qs-file-proxy/accounts/{acct}/attachments/presigned-url` + `/qbsproxy/quicksight/accounts/{acct}/invocations/files/upload/{threadId}`（`src/aws-quick/web-client.ts:311-330`），**不是** R3 的企业租户直连路径。
- **OAuth AIDP 模式**：走 `{wsHost}/integration/quick-work/upload-attachment`（`oauth-client.ts:1520-1530`），**没有 DLP job id 这一支**（R3 的 Gateway 分支用 `DlpJobId` 而非 `attachmentId` 轮询）。
- **企业 Gateway 租户（`.enterprise.quick.aws.com`）**：`describe-user-aware` 全库零命中，即**这条路径我们没有**。

R2 也没做（`plugin/qbs.mjs:196` 直接对 Gateway 账号抛 "attachments are not supported on Gateway accounts"）。**R3 是三者中唯一覆盖企业 Gateway 附件的**。

**这条不建议立刻做**：我方企业账号支持本身是“自定义 Issuer / WS Host”的半手工形态（`src/web/dashboard/markup.ts:833`），受众极小；先把 AIDP 侧的 95 MB 上限与 attachmentId 复用做掉收益更高。

R2 走“内联 base64 + 超限转附件”路线：每轮最多取最新 10 个附件（`plugin/files.mjs:158-168`），单文件 3 MB / 4 个的云上传上限在 R1（`lib/translate.mjs:57-59`）；R3 走“一律外带”。**我方是混合路线**（`turn-attachment-builder.ts` 有 460KB 内联阈值 + OOB），方向正确，缺的是“跨请求复用”。

### 3.4 其他协议细节

- **R1：无痕模式** `payload.incognito = true`（`handler.mjs:352`）；**我方已有**（`turn-frame-builder.ts:185`）。
- **R1：`system_prompt` 独立字段**——R1 声称 “verified live: the server honors it as a per-turn system override, even at ~54 KB”（`handler.mjs:154-159`），并用 `SYSTEM_PROMPT_CAP = 32KB` 单独限额。**R2 明确否定**：“Amazon Quick ignores a `system_prompt` field on this frame”（`plugin/upstream.mjs:69-71`），改用 `custom_prompt`。两者矛盾 → **我方应保持现状（只用 `custom_prompt`，`turn-frame-builder.ts:139`）**，R1 的这条不可信。
- **R2：`session_create`**——非 incognito 线程先发 `session_create{session_id,title}` 才会出现在会话列表（`upstream.mjs:544`）。我方检索 `session_create` 零命中 → 我们的线程**不会出现在 Quick 侧边栏**（如果这不是刻意设计，就是一个可见性缺口）。
- **R2：`_chunked_frame` 分片重组**（`upstream.mjs:369-386`），我方已有（见 §3.1）。
- **R1：46 KB 长输入分片**（`handler.mjs:315-324, 422-440, 503-526`）：超过 46 KB 就切成多段顺序发，前面几段只作上下文，**最后一段才承载问题**。我方有 `splitPromptIntoSafeChunks` + `[Context segment i/N]`（`src/core/media-utils.ts:1117+`），**等价**。

---

## 4. 工具调用：三家都做，做法对比

三家**全部**是“提示词文本协议”（Quick 无原生 function calling 通道），但容错层次差异很大。

| 能力 | R1 | R2 | R3 | 我方 |
|---|---|---|---|---|
| 标记语言 | `<tool_call>{json}</tool_call>` | `<client_tool_call>{json}</client_tool_call>` | 同 R2 | `<tool_call>` + `<invoke` + `<antml:invoke` + `<function_calls>`（`stream-filter.ts:65-66, 318-331`） |
| 注入通道 | `custom_prompt`（`handler.mjs:310-314`） | `custom_prompt`（`upstream.mjs:71`） | `custom_prompt`（`upstream.go:190-192`） | `custom_prompt`（`turn-frame-builder.ts:139`） |
| Schema 分级降级 | 全量 → lite(desc 200) → namesOnly（3 级，`tools.mjs:139-153`） | full → 160 → 60 → 0 → names（**5 级**，`toolbridge.mjs:124, 149-153`） | 全量 → lean(desc 80) → lean(desc 0)（3 级，`server.go:326-339`、`leanschema.go`） | 有 budget bucket + ref cache（`schema-budget.ts:114-266`） |
| 截断 JSON 修复 | `repairJsonObject()`：去尾逗号/补括号/转义裸换行（`tools.mjs:269-349`） | `leadingJson()`：**额外把手写反斜杠（`\s`、`C:\Users`）当字面量**、容错到最后一个完整值（`toolbridge.mjs:330-380`） | 无 | `json-repair.ts`（有 `antml` 收尾标签处理） |
| **Claude 原生 `<invoke>` 兜底** | 无 | 有 `toolbridge.mjs:343-374` | 无 | 有 `stream-filter.ts:318+` |
| **工具名大小写纠错** | 无 | 有 `caseless()`（`toolbridge.mjs:35-39`） | 无 | 有 `tool-call-normalizer.ts:88-110` |
| **`web_search` 改名规避** | 无 | 有 `offeredName()` → `client_web_search`（`toolbridge.mjs:24-31, 51-56`） | 无 | 无 **零命中** |
| **参数 schema 校验 + 下一轮回灌错误** | 无 | 有 `argumentProblems()` + `afterTurn()` 注入 `[Note from my agent: …]`（`toolbridge.mjs:75-96`、`chat.mjs:286-304`） | 无 | 无 零命中 |
| **“拒绝模式”检测 → 下轮重发 spec** | 无 | 有 `REFUSALS[]` 20+ 条中英文正则 + `drifted` 标记（`toolbridge.mjs:192-217`、`chat.mjs:302`） | 无 | 部分：`CLOUD_HIJACK_REPLY_PATTERNS`（`schema-budget.ts:65-84`） |
| **工具说明周期性重发** | 仅“复用线程时发 reminder”（`handler.mjs:257`） | `tool_spec_every=6` + drifted 立即重发（`settings.mjs:46`） | 无 | 仅 `buildFastClientToolPromptReminder`（fast 模式），**无按轮次节奏** |
| 忽略客户端工具、走云侧工具事件 | R1/R3 都把 `tool_start` 等归为“云内部”丢弃（`handler.mjs:403-405`、`upstream.go:653+` 部分暴露） | 同 | 同 | 只在云工具护栏里用 |

**结论**：工具调用我们**不落后**，甚至在 tag 种类、流式解析、JSON 修复上强于 R1/R3。真正缺的是 R2 的三件“软工程”：
1. **`web_search` 改名**：R2 注释说“关掉自己的 web search 后，Quick 会告诉模型不要用名为 `web_search` 的工具，模型于是连客户端的同名工具也不用”（`toolbridge.mjs:24-27`）。这是一个**具体的、可复现的失效路径**，我方没有任何规避。
2. **参数校验回灌**：把“必填缺失 / 类型不对”在下一条 user 消息里告诉模型（`chat.mjs:300-304`）。成本极低，收益是减少 agent 循环空转。
3. **`tool_spec_every` 周期性重发**：长线程里 spec 会“被遗忘”，R2 给了一个可配节流（默认 6 轮）+ drifted 立即重发。

---

## 5. “注册机”（仅 R1）——只描述性质，不提取实现

R1 的注册机是**一个可选的、与网关解耦的旁路系统**，位于 `engine.py` / `flows/` / `tools/` / `worker/`，定位写在 README `## 注册机（可选，附加）`（`README.md:40-43`）与 `engine.py:1-9` 的模块注释里。

**三种模式**：
- **半自动（`LiveRunner`）**：每账号由人过一次 AWS WAF 验证码拿授权，注册动作由子进程 `tools/run_quick.py` 驱动（`engine.py:254-315`）。
- **手动邮箱池**：预先准备邮箱清单，跑到验证码那步**挂起等人填 6 位码**，等待上限 5 分钟（`README.md:215-226`、`engine.py:178-193`）。
- **全自动（`AutoRunner`）**：**代码是骨架，主链路 `raise NotImplementedError`**（`flows/auto_oauth.py:38`），模块注释自陈“当前状态：骨架。缺三块”（`flows/auto_oauth.py:11`）。

**依赖的外部服务（这是关键，也是我不建议碰的原因）**：
1. **反检测浏览器** `patchright`（打过补丁的 Playwright，抹 CDP 痕迹）+ Chromium（`requirements.txt`、`tools/run_quick.py:4`）。
2. **打码服务 CapSolver**（`api.capsolver.com`，任务类型 `AntiAwsWafTask`），且**要求打码出口 IP 与注册/授权 IP 完全一致**，否则 token 失效（`flows/captcha.py:6-11, 40`）。
3. **住宅代理池**（同上约束，`config.example.json:36-45` 分注册侧/网关侧两套）。
4. **自有域名 + 收信设施**，四选一（`README.md:172-226`）：Cloudflare Email Routing + 自建 Worker（KV 存储 + catch-all）、任意 HTTP 取信接口、IMAP 直连（Gmail/Outlook/QQ/163/Yahoo/iCloud 自动识别服务器）、纯手动。
5. 明确记录了一个**硬约束**：公共临时邮箱域名会被 AWS 以 `ERR-837` 拒绝，必须用自有域名（`README.md:227`、`README.md:316-317`）。

**我的判断**：这条线与我方“合法 OAuth PKCE 授权、不做账号生产”的定位**根本冲突**，且它自己也没跑通（全自动未实现 + CapSolver 强绑定住宅 IP）。**不建议借鉴任何实现**。唯一可取的“工程视角”是它把注册/授权侧与网关侧的**代理彻底隔离**（`config.example.json:31-48` 的 `proxy.registration` vs `proxy.gateway`），这个隔离思路本身是对的——我方 `keyProxies` 是**账号级**而非**用途级**，不存在串用问题，因此也无需改。

---

## 6. CC Switch / Magpie 集成（仅 R2）

R2 是**一个包同时喂两个宿主**，靠“同一套 `chat.mjs` 核心 + 两套外壳”实现：

### 6.1 Magpie 插件形态（`index.mjs`）
- 导出 `AwsQuickPlugin(input, options)`，提供 `config()` / `auth`（`provider` + `methods[]`）/ `provider.models()` / `usage()` 钩子（`index.mjs:61-112` 附近）。
- **模型名空间**：`aws-quick/smart`、`aws-quick/fast`…（README `## 用在 Magpie 里`），即“provider 前缀/mode”。
- 账号登录由 Magpie 托管（`plugin-auth.json`，权限 600），插件只拿 `auth.access/refresh`。
- 额外钩子 `chat.headers` 把 Magpie 的 `sessionID` 写成 `x-aws-quick-conversation` 头（`index.mjs:96-99`），用于线程复用亲和。

### 6.2 CC Switch 形态（`bin/cli.mjs` + `gateway/`）
CC Switch **没有插件机制**，只会“给某个 app 写 API 地址 + Key”，所以 R2 自带一个本机 HTTP 服务：

- `serve` 起 `127.0.0.1:18765`（`store.DEFAULT_PORT`，`gateway/store.mjs:11`），**三协议同端口**：
  - `POST /v1/chat/completions` → OpenCode / 通用
  - `POST /v1/messages` + `/v1/messages/count_tokens` → Claude Code
  - `POST /v1/responses` → Codex
  - `route()` 把 `/v1/xxx`、`/v1/v1/xxx`、`/xxx` 归一（`gateway/server.mjs:44`），因为客户端对“地址要不要带 /v1”不统一。
- **配置格式兼容**：不写 CC Switch 的配置文件，而是生成 **`ccswitch://v1/import?...` deep link**，由 CC Switch 自己解析并写入（`gateway/ccswitch.mjs:19-37`）：

| app | `apiFormat` | endpoint 后缀 | 备注 |
|---|---|---|---|
| `claude` | `anthropic` | 无（Claude Code 自己加 `/v1`） | 额外带 `haikuModel=fast, sonnetModel=smart, opusModel=smart` |
| `codex` | `openai_responses` | `/v1` | — |
| `opencode` | `openai_chat` | `/v1` | — |

查询参数：`resource=provider, app, name, endpoint, apiKey, model, apiFormat, homepage, icon=aws, iconUrl, notes`；且**必须把 `+` 替换成 `%20`**，因为 CC Switch 把 `+` 当加号而非空格（`ccswitch.mjs:36-37`）。

- Key 自管：`~/.aws-quick-bridge/config.json`（目录 0700 / 文件 0600），首次自动生成 `sk-quick-<48hex>`（`gateway/store.mjs:42-63`）；`account.json` 存 token，支持 `status` 查余额、`key --new` 轮换、`service install`（仅 macOS launchd）。
- **每个 app 拿它原生协议**，所以“CC Switch 里不用开本地路由”（README `## 用在 CC Switch 里` 的注意事项）。

**对我们的意义**：我方 `docs/research/cc-switch-analysis.md` 与 `upgrade-recommendations.md:58` 已经判定 “`ccswitch://` deep link 不采纳——我们没有桌面壳与系统协议注册”。**该判定仍然成立**（deep link 本身不需要桌面壳，但需要用户装 CC Switch，属于客户端引导问题，不是网关能力）。真正可独立的只有两点：① **单端口三协议 + 路径归一**（我方 `server.ts:98-128` 已有 `route` 归一与三协议）；② **`ccswitch` 导入参数模板**（若要提供，可只作为文档/一行命令生成器，零运行时成本）。

---

## 7. 最值得借鉴的 5 点（按价值排序）

### 7.1 把上游 `turn_usage.cost_usd` 接进成本账本（来源：R1）
- **位置**：`lib/handler.mjs:95-107`（`usageFrom()`）、`bin/serve-oauth.mjs:393-401`（记账）。
- **我方缺口**：`src/core/turn-protocol-state.ts:144-205` 只收 token；`src/services/usage-ledger.ts:14-19` 无 cost 字段；全库 `cost_usd` 零命中。
- **改法**：`turn-protocol-state` 增加 `latestCostUsd` 累计；`LedgerCounters` 加 `costUsd`（浮点，按小时 bucket 求和）；`/v1/stats`、dashboard「概览」加花费列；对 `usage.cost` 做“可选透出”。
- **理由**：这是我们和 R1 之间**唯一一个“他们已经拿到、我们主动丢弃”的数据**，且直接支撑“fast vs smart 该用哪个”的运营决策（R1 README:163-168 就是靠它得出的 45 倍结论）。**代价极小（纯前端展示 + 一个字段），收益最大。**

### 7.2 `overage_monthly` + `usage_blocked` → 按 `resume_in_minutes` 精准冷却（来源：R2 + R3）
- **位置**：R2 `plugin/qbs.mjs:138-139, 149-160`；R3 `internal/proxy/server.go:250-271`。
- **我方缺口**：`quota-service.ts` 全库 `overage` 零命中；`key-pool.ts:2049` 虽有 `resume_in_minutes` 注释但**只在部分路径**使用；`usage_blocked` 帧完全未处理（§3.1）。
- **改法**：① 配额解析补 `overage_monthly`，判定 exhausted 时增加“overage 有余量则不算用尽”的例外；② 新增 `usage_blocked` 帧分支 → 回查 `profile/usage` → 按 `resume_in_minutes+1` 设置冷却，拿不到才回退 15min。
- **理由**：这是**真实误熔断来源**。月度配额打满但 overage 仍可用时，我们现在会误报 `quota_exhausted`（`key-pool.ts:1409-1414`）——用户看到“额度耗尽”，实际还能跑。

### 7.3 跨请求复用 `attachmentId`（30 min / 512 条，key = account+name+sha256）（来源：R3）
- **位置**：`internal/proxy/attachments.go:24-100, 434-451`（命中后**跳过上传 + 跳过 DLP 轮询**，直接 Step3 投递）。
- **我方缺口**：`request-attachment-cache.ts:73-91` 的 key 含 `threadId` 且缓存是**单请求生命周期**；多轮对话里同一张图/同一份 spill 文本**每轮都重传全文 + 重跑 DLP**。
- **改法**：把 `uploadedByScopeAndHash` 提升为进程级有界 LRU（TTL 30min / 上限 512），key 去掉 `threadId`（改成 `slotId|sha256`，因为 attachmentId 是账号级而非线程级，投递时再绑定 threadId），失败即 evict。R3 已有 `delete()` 兜底逻辑可直接照搬语义。
- **理由**：直接砍掉多轮多图场景下**每轮 3 次网络往返（upload + N 次 DLP poll + deliver）**，是纯延迟/带宽收益，无协议风险。

### 7.4 `approval_requested` 自动拒绝 + `session_create` 标题（来源：R3 + R2）
- **位置**：R3 `internal/proxy/upstream.go:573-592`（`approval_decision{decision:"deny"}`，4 行）；R2 `plugin/upstream.mjs:544`（`session_create{session_id,title}`）。
- **我方缺口**：`src/` 全库 `approval_requested` 零命中、`session_create` 零命中。
- **改法**：`turn-stream-runner.ts` 的 `evType` 分派加两个 case：前者发一次 deny 帧并记 trace（避免 headless 卡到 idle 超时）；后者在非 incognito 且新线程时发一次（让会话出现在 Quick 侧边栏）。
- **理由**：前者是**故障消除**（否则一次误触内置工具就吃掉 2 分钟 idle 预算），后者是**功能补齐**（我们现在的线程对 Quick 侧不可见）。两者合计改动 < 20 行。

### 7.5 工具桥三件软工程：`web_search` 改名 / 参数校验回灌 / spec 周期重发（来源：R2）
- **位置**：`plugin/toolbridge.mjs:29-30, 40-44`（改名）；`toolbridge.mjs:75-96` + `plugin/chat.mjs:210, 291-300`（校验回灌）；`plugin/settings.mjs:46` + `plugin/chat.mjs:221-224, 294-298`（周期重发 + `drifted` 立即重发）。
- **我方缺口**：`client_web_search` / `argumentProblems` 全库零命中；`tool_spec_every` 无对应配置。
- **改法**：① 对外 offer 时把 `web_search` 改名为 `client_web_search`，解析回填时再改回；② 每次 assistant 回复后按 schema 检查 `required` 缺失/顶层类型错误，把问题拼成一条 `[Note from my agent: …]` 前置到下轮；③ 按线程轮次计数（默认 6）重发全量 spec，并在“回了 tool 结果却没调用 / 提到 marker 却没调用 / 拒绝为 Quick”时清零立即重发。
- **理由**：这是**agent 长链路成功率**的三块补丁。我方 `isLikelyCloudToolHijackReply`（`schema-budget.ts:77-84`）只覆盖了“检测”，**没有“检测后怎么办”的闭环**；R2 的 `drifted` 位就是那个闭环。

---

## 8. 明确不借鉴（避免误导）

| 项 | 来源 | 理由 |
|---|---|---|
| 注册机全链路（patchright + CapSolver + 住宅代理 + 邮箱 Worker） | R1 `flows/` `tools/` `worker/` | 与合法 OAuth 定位冲突；R1 自身全自动未实现（`flows/auto_oauth.py:38`）；CapSolver 强绑定住宅 IP |
| `system_prompt` 独立字段 | R1 `handler.mjs:154-159` | R2 明确实测“该字段被忽略”（`plugin/upstream.mjs:69-71`），R1 的说法不可信；我方 `custom_prompt` 路线正确 |
| “每次异常即 dead”的熔断 | R1 `serve-oauth.mjs:222-228` | 单次抖动就永久停号，无半开恢复；我方已有 jitter 退避 + 半开，不做降级 |
| 纯 round-robin 选择 | R1 `serve-oauth.mjs:141-154` | 我方 `quota-aware / least-busy / round-robin` + 会话亲和更优 |
| 无 cost 的 SQLite 日志表（仅 2000 行） | R3 `store.go:156-176, 427-428` | 我们的 `usage-ledger` 有 30 天 retention + 4 维 bucket，更完整 |
| 自实现 SOCKS5 | R3 `netproxy/proxy.go` | 我方 `proxy-agent.ts` 已依赖成熟库；重写无收益 |
| `ccswitch://` deep link 生成 | R2 `gateway/ccswitch.mjs` | 已在 `upgrade-recommendations.md:58` 判定不采纳（需用户侧装 CC Switch，非网关能力） |
| CC Switch 全功能集成 | R2 `gateway/` | 我方已三协议 + 路径归一（`server.ts:98-128`），只差“导入参数模板”，可作为文档而非代码 |

---

## 9. 建议实施顺序

1. **第一批（低风险、可立即做）**：#1 成本字段 → #4 两个帧 case → #5① 的 `web_search` 改名。三者互不依赖，改动面都在 `turn-protocol-state.ts` / `turn-stream-runner.ts` / `tool-bridge/`，可并行。
2. **第二批（需真机验证）**：#2 overage + `usage_blocked`（要先确认当前账号 `profile/usage` 是否仍返回 `overage_monthly`）；#5② 参数校验回灌（纯本地逻辑，无需上游验证，可提前到第一批）。
3. **第三批（较大改造）**：#3 attachmentId 进程级缓存（涉及 `request-attachment-cache.ts` 生命周期语义，需补并发/失效单测）；#5③ spec 周期重发（要接 `session-ledger` 的轮次计数）。
4. **顺手修的自身问题（非借鉴）**：`media-utils.ts:831` 把 `198.18.0.0/15` 判为私网，导致 Clash/Surge fake-IP 模式下远程图片抓取被误拒（R2 `files.mjs:63-74` 明确放行）。

---

## 10. 附：验证方法与局限

- **方法**：三个仓库各 `git clone --depth 1` 到 `C:\Users\user\Desktop\sub2\_research\repo{1,2,3}`；`wc -l` + `grep -n` 定位后精读；**未执行任何脚本、未 `pip install`、未 `go build`、未 `npm install`**。我方结论全部来自 `grep -rn` 本仓库 `src/`（每条均标注了命中/零命中）。
- **局限**：
  1. 未联网核实 star 数（用户所述 17/45/1 星无法离线确认）。
  2. 所有“上游行为”描述均**转述源码注释**（R1 `usage.mjs:10` 的 “verified live”、R2 `upstream.mjs:37-43` 的 65250/65300 字节实测），**我方未做任何真机复验**。
  3. `cost_usd` 与 `getAvailableEntitlementUnits` 是否对当前账号类型仍生效，**必须真机确认后再实现**（建议先写一个只读探针脚本，不改网关）。
  4. R1 的网关本体是 vendored 第三方（`NOTICE` 第 1 条），其“原创度”应打折；R2/R3 的 `plugin/upstream.mjs` 与 `internal/proxy/*.go` 互相标注了 port 关系（R2 头部注释 “ported from aws-quickwork-2api's internal/proxy/upstream.go”），**R2 与 R3 是同一血统的两个分支**，其共性结论不能当作两次独立验证。
