# 第三方客户端接入配置审计（2026-12-11）

网关：`http://127.0.0.1:3456` · 版本 `v0.1.39` · 分支 `upgrade/v0.1.39`

审计目标：让 Claude Code / Codex CLI / Cursor / Cline / Cherry Studio / Bedrock SDK 等第三方客户端按正确配置接入。

---

## 一、接入地址（正确配置）

| 客户端类型 | Base URL | 说明 |
| :--- | :--- | :--- |
| Anthropic / Claude Code | `http://127.0.0.1:3456` | 走 `POST /v1/messages`；带 `/v1` 也可（`/v1/messages` 与 `/messages` 都在路由表） |
| OpenAI 协议客户端 | `http://127.0.0.1:3456/v1` | `POST /v1/chat/completions` |
| Codex CLI（`wire_api = "responses"`） | `http://127.0.0.1:3456/v1` | `POST /v1/responses` |
| Bedrock SDK | `http://127.0.0.1:3456` | `POST /model/{modelId}/converse[-stream]`、`/model/{modelId}/invoke[-with-response-stream]`；`region` 随意填 |
| Web 管理台 | `http://127.0.0.1:3456/dashboard` | |

密钥：管理台「网关子密钥」里的 `sk-aq-...`。

### 实测通过的协议路径（2026-12-11）

| 路径 | 状态 | 关键事件序列 |
| :--- | :--- | :--- |
| `POST /v1/messages` | 200 | `message_start → content_block_start → content_block_delta → content_block_stop → message_delta → message_stop` |
| `POST /v1/messages`（流式 + tools） | 200 | 含 `content_block_delta delta=input_json_delta` 分片（Claude Code / Cline 必需） |
| `POST /v1/messages`（带查询串 `?beta=true`） | 200 | 路由剥离查询串正常 |
| `POST /v1/chat/completions` | 200 | 含流式 SSE |
| `POST /v1/responses` | 200 | `response.created → response.output_item.added → response.function_call_arguments.delta → ...done → response.completed` |
| `POST /model/{id}/converse` | 200 | `{"output":{"message":...},"stopReason":"end_turn"}` |
| `POST /model/{id}/invoke` | 200 | Anthropic Messages JSON |

### 模型名别名（全部解析成功）

`gpt-5-codex` / `gpt-5.1-codex` / `gpt-5.2-codex` / `gpt-5.3-codex` / `codex-latest` / `codex-mini-latest` / `gpt-max` / `gpt-sol` / `claude-sonnet-4-6` / `claude-opus-4-6` / `claude-fable-5-2` / `claude-sonnet-5-5` / `claude-opus-5-5` / `claude-sonnet-5-5-max` / `claude-opus-5-5-high` / `anthropic.claude-sonnet-5-5` 均返回 200。

---

## 二、本次修复

### 1. 本地工具链完全失效（最严重）

**症状**：该会话日志共出现 **103 次** `outpost_local_tools_discovery_failed`，消息统一为 `quickwork-agent exited early with code 1`；模型拿不到任何 `local_*` 工具。

**根因**：`C:\Users\lxm\AppData\Local\quickwork\agent` 这份安装残缺——`_internal/tzdata` 目录缺失。agent 启动时导入 `zoneinfo` 抛：

```
FileNotFoundError: [Errno 2] No such file or directory:
  'C:\Users\lxm\AppData\Local\quickwork\agent\_internal\tzdata\zoneinfo\UTC'
```

`OutpostHandle.start` 只把它报成不透明的 `exited early with code 1`。而 `resolveAgentPath()` 优先探测 `%LOCALAPPDATA%\quickwork\agent` 并返回第一个存在的候选，于是这份残缺安装**遮蔽**了完好的 `%LOCALAPPDATA%\shared\agent`（两份 `quickwork-agent.exe` 的 md5 完全相同，说明是同一版本，只是更新中断导致资源目录不全）。

**修复**（`src/aws-quick/outpost-client.ts`）：
- 新增 `isAgentBundleTruncated()`：`_internal/tzdata` 缺失、或其 `zoneinfo` 子目录为空 → 判定残缺。没有 `_internal` 同级目录时不做判断（可能是别的打包布局）。
- `resolveAgentPath()` 跳过残缺候选；若所有存在的候选都残缺，抛出明确的「安装不完整，请重装或设 `QUICKWORK_AGENT_PATH`」，而不是误报「找不到」。

**验证**：`resolveAgentPath()` 现返回 shared 那份；`quickwork-agent.exe` 在跑、`18780` 监听；`local_folder_list`(48ms) / `local_ripgrep`(66~98ms) / `local_run_python_outpost_local`(3327ms) 全部 `ok:true`；修复后所有重启的日志 `outpost_local_tools_discovery_failed` 均为 0；`local_*` 工具真实执行 59 次、全部 `ok:true`。

提交 `dd72c24`，已推 fork。

### 2. 单账号并发上限

`.env` 里 `MAX_INFLIGHT_PER_KEY=1`。源码默认是 4（`DEFAULT_MAX_INFLIGHT_PER_SLOT = 4`，注释写明「留 1 路 WS 余量，AWS Quick 硬上限 5 连接」）。设为 1 时，客户端并行工具调用会让会话亲和槽位打满，触发 `affinity_borrow` 换到别的账号，丢掉热增量线程 → 下一轮全量重放。

已改为 `4`。验证：4 路并行请求全 200，无 `affinity_borrow`。

### 3. `quick-advanced` 从模型清单隐藏

试用号调用它必然 403（实测 `AWS Quick Advanced mode is not enabled on this account`）。它出现在 `/v1/models` 里会被第三方客户端误选。

**注意一个坑**：`model-access.json` 存在时，`ModelAccessController` 会**完全忽略** `.env` 的 `DISABLED_MODELS`（构造函数里 `loadedFromState=true` 后跳过 env 分支）。所以必须写进 `model-access.json`：

```json
{ "version": 1, "disabledModels": ["quick-advanced"], "updatedAt": "..." }
```

验证：`/v1/models` 从 8 条降到 7 条。

### 4. 死配置标注

以下 11 个键在 v0.1.39 源码中**没有任何读取点**。`GATEWAY_SECRET_ACL_DENY_GROUP` 已随 ACL 修复重新接线，`LEDGER_CONTENT_MATCH_TTL_MS` / `LEDGER_PREFIX_MATCH_TTL_MS` 已随账本移植重新接线，三者都已从本表移除。剩余键经 `grep -rl "KEY" src/ --include=*.ts` 确认为 0 读取点，改它们不会有任何效果。已在 `.env` 里逐个加注 `# [v0.1.39] 本键在源码中已无读取点，保留仅作历史记录，改它不会生效`：

```
AUTO_REPHRASE_ON_CONTENT_FILTER      BALANCED_DEFAULT_EFFORT
CONTENT_FILTER_REPHRASE_MODEL        CONTENT_FILTER_REPHRASE_PROMPT
EFFORT_SKIP_MAX_TOKENS_BELOW         OUTPOST_LOCAL_TOOL_MAX_ROUNDS
REQUEST_SHAPE_DEBUG                  SMART_TOOLS_DEFAULT_EFFORT
TOOL_BRIDGE_INJECTION_ENABLED        WORKSPACE_SYNC_ENABLED
WORKSPACE_SYNC_ROOTS_JSON
```

其中 `AUTO_REPHRASE_ON_CONTENT_FILTER` 系列最需要注意：它们看起来像在保护内容过滤，实际完全没接线。内容过滤的真实恢复链是 `CONTENT_FILTER_RECOVERY=true`（有效），实现见 `src/core/engine/turn-failover.ts`。

---

## 三、确认无需改动的配置

| 键 | 值 | 判断依据 |
| :--- | :--- | :--- |
| `INCOGNITO` | `true` | 只影响云端历史留存与热会话隔离方式，与增量复用兼容（实测 58/89 请求是 `warm_incremental`） |
| `ALLOW_CLOUD_SANDBOX_TOOLS` | `true` | 上一轮刻意开启（提交 `2f315f4`），同时关闭 `cloud_tool_hijack` 守卫，避免云端工具被拦时整轮中断 |
| `SANITIZE_CLIENT_SYSTEM_PROMPT` | `whitelist` | 与源码默认值一致 |
| `TASK_LANE_ENABLED` | `true` | 开启 `quick-opus55` 通道，`/v1/models` 可见 |
| `RUN_IDLE_TIMEOUT_MS` / `RUN_MAX_TIMEOUT_MS` | 1500000 / 1800000 | 比默认（10/15 分钟）宽松，适合长任务 |
| `CONTEXT_COMPACT_TRIGGER_CHARS` | `1200000` | 压缩阈值，实测 92 万字符请求正常（19.8s） |
| `WEB_SEARCH_WITH_CLIENT_TOOLS` | `false` | 带客户端工具时关闭云端联网搜索，避免与客户端工具冲突；客户端自己要搜索时走自己的 `WebSearch` |
| `OUTPOST_LOCAL_TOOLS_INCLUDE` | 未设置 | 不设置 = 注入全部 41 个本地工具；schema 超 12KB 会自动压缩（`COMPACT_SCHEMA_TRIGGER_BYTES`），不会撑爆预算 |

---

### 5. 密钥文件对沙箱组可读（安全缺口）

**症状**：`.env`（88 个 OAuth 凭证）、`gateway-keys.json`、`pool-state.json`、`admin-password.json`、`admin-session.key`、`usage-ledger.json`、`session-ledger.json`、`request-traces.json` 全部对 `CodexSandboxUsers` 组可读，其中 `admin-password.json` 与 `admin-session.key` 还给了 `FullControl`。

**根因**：`GATEWAY_SECRET_ACL_DENY_GROUP` 在 v0.1.39 源码里**没有读取点**（原先调用它的 chmod 辅助函数已不在 `src/`）。唯一残留的保护是 `chmodSync(path, 0o600)`，而**这在 Windows 上是 no-op**——Node 把 POSIX 权限位映射到只读属性，完全不碰 NTFS DACL。项目目录本身又对 `CodexSandboxUsers` 授予 `ReadAndExecute`，所有文件都继承了它。

`CodexSandboxUsers` 组包含 `CodexSandboxOnline` / `CodexSandboxOffline` 两个账户，即 Codex CLI 运行不受信代码时使用的身份。等于沙箱里跑的构建脚本能读走整个凭证池。

**修复**（新增 `src/core/secret-acl.ts`，并接线到所有写入路径）：
- `denyGroupOnFile()` 用 `icacls /deny <group>:(F)` 加显式拒绝项。Windows 里 Deny 优先于继承的 Allow，所以该组失去访问权，而 `node_modules`/`dist`/`src` 对同组仍可读——目录级 Deny 会反过来破坏沙箱，所以只做文件级。
- `hardenSecretFiles()` 启动时跑一次，日志 `secret_acl_hardened`。
- 每次原子 rename 落盘后重新应用：`writeEnvFileAtomic`（`.env`）、`ClientKeyManager.persist` 及两条 async 路径（`gateway-keys.json`）、`PoolStateStore` 三条路径（`pool-state.json`）、`RequestTraceLogger` 三条路径（`request-traces.json`）。fire-and-forget，不影响请求。

**验证**：重启后 7 个文件在真实流量（会重写它们）下持续保持 `deny=True`，`/v1/messages` 与 `/v1/chat/completions` 仍 200。576/576 测试通过（含 8 条新增）。提交 `ffe3bfb`。

> 需要 `GATEWAY_SECRET_ACL_DENY_GROUP=DESKTOP-ET19G5J\CodexSandboxUsers` 在 `.env` 里设置才会生效。该键现在**有读取点了**（之前被标为死配置，此提交后不再是）。

---

### 6. 流式节流比默认慢 3.3 倍（本轮调整）

`STREAM_SMOOTH_DELAY_MS=40` / `STREAM_SMOOTH_MAX_EVENT_MS=8000`，源码默认是 `12` / `3000`。上游把大块 thinking/text 切成 16 码点一片、每片间隔 40ms（≈400 字/秒，默认 ≈1330 字/秒），且每个超大事件最多被人为延迟 8s（默认 3s）。对 Claude Code / Codex / Cline 这类智能体，正文和其后的 `tool_call` 都要等节流放完才出现，多轮工具调用时累积明显。已改回默认。

### 7. 空闲超时 25 分钟太长（本轮调整）

`RUN_IDLE_TIMEOUT_MS=1500000`。这个值同时是「连续只思考无输出」的上限（`maxCumulativeNoOutputMs`）。源码注释写明 `25 min in prod; a 504 never fails over`——上游卡死时客户端要等 25 分钟才收到 504，而 504 不会换号重试。实测最长思考 293s、最大首字 73s，`600000`（10 分钟）有 2 倍余量；单轮硬上限仍由 `RUN_MAX_TIMEOUT_MS=1800000` 兜底。已改为 600000。

### 8. 热会话 TTL 与亲和 TTL 不一致（本轮调整）

`WARM_SESSION_TTL_MS=86400000`（24 小时）而 `SESSION_AFFINITY_TTL_MS=3600000`（1 小时）。亲和 1 小时就过期，之后请求会换账号，旧账号上的热会话命中不了、只占池子（上限 256，满了按 size 驱逐，可能挤掉活跃会话）。parked WS 本来就被 `min(warm, 60m)` 截到 60 分钟，24 小时对 WS 不起作用。已改回 3600000。

`TASK_LANE_IDLE_TTL_MS` 从 14400000（4 小时）改为 7200000（2 小时）：比亲和略长留缓冲，但不至于让过期线程长期占位。没有压到默认 30 分钟，因为 task-lane 线程重建代价高（实测冷重放累计 66 次，说明复用本就常失效）。

`RATE_LIMIT_COOLDOWN_MAX_MS` 从 900000 改回默认 300000：87 个账号下单个账号长冷却没有必要，5 分钟就能重新参与调度。

---

## 三·五、修复前的失败样本（取证记录）

`request-traces.json` 只保留最近约 91 条，重启后会轮转。下面是修复前读取到的 10 条失败（原始记录 id 已随轮转消失，内容在此留档）：

| 时间 (UTC) | 模型 | HTTP | 说明 |
| :--- | :--- | :--- | :--- |
| 05:13:13 | claude-sonnet-5-5-max | 499 | 客户端主动断开 |
| 05:39:49 | claude-opus-5-5-high | 400 | `content_filtered`（BUILT_IN 审核）；已做过 `stochastic_filter_retry` + `stochastic_filter_failover`，5 次换号后仍被拦 |
| 05:49:51 / 05:50:14 / 05:51:36 | gpt-max | 499 | 客户端主动断开（探测请求） |
| 05:49:59 / 05:50:39 | quick-advanced | 499 | 客户端主动断开 |
| 05:51:24 | claude-opus-5-5-high | 499 | 客户端主动断开 |
| 05:51:25 | quick-advanced | 403 | `AWS Quick Advanced mode is not enabled on this account` |
| 05:53:33 | claude-sonnet-5-5-max | 504 | `Failed to upload oversized context attachment: Proxy HTTP request timed out after 60s`（61 万字符 / 109 条消息） |

其中 403 已通过隐藏 `quick-advanced` 消除；499 是客户端行为，不是网关缺陷；400 是上游概率性审核，`CONTENT_FILTER_RECOVERY=true` 已在做同号重试 + 换号；504 是遗留问题，见下节。

---

## 三·六、续传能力的实测边界（重要）

`INCOGNITO=true`（零云端历史）下实测三种形态：

| 形态 | 结果 | 说明 |
| :--- | :--- | :--- |
| 客户端带完整历史重连 | ✅ 续传正常 | 植入 `ZEBRA-4471`，下一轮带历史提问答对；热增量会话 74 次 vs 纯 incognito 9 次 |
| 客户端只发最后一句、不带历史 | ❌ 上下文全丢 | 植入 `D:/proj/alpha`，下一轮只发提问 → 回答「I don't have a project path for you」 |
| 换 `x-session-id` 后再问 | ❌ 上下文全丢 | 与上一条一致 |

结论：`INCOGNITO` 不必改成 `false`——主流客户端（Claude Code / Codex / Cline）每轮都会重发完整历史，续传已经工作。**唯一缺口是「客户端只发增量」**，这需要本地账本（`session-ledger`）把历史补回去，正在移植中。

---

## 四、已知未解决问题

1. **上游截断工具参数时直接 502，没有重试**（`upstream_truncated_tool_call`）。`turn-stream-finalizer.ts:160-172` 检测到上游把工具调用参数截断在半途就中止整轮，返回 502。这是**有意的保护**（避免客户端执行残缺的 `Write`/`delete` 命令），但一次都没有重试：实测一条 162 秒的请求因此直接失败。同类失败可由 `CLOUD_SANDBOX_PLAIN_CHAT_RETRIES` 那类重试预算覆盖，但这条路径没有接。第三方客户端会表现为「跑了很久然后报错」。

2. ~~**超大上下文 OOB 上传 60s 超时**~~ **已修**：`oauth-attachments.ts` 与 `web-client.ts` 的硬编码 `timeoutMs: 60_000` 改为 `ATTACHMENT_UPLOAD_TIMEOUT_MS`（默认 180000，范围 10000~600000）。账本恢复历史后单轮外带归档可达数百 KB，60s 会超时成 504 且客户端重试仍走同一载荷、无法自愈——实测 6 分钟内 5 次 504。改后 264KB 上下文 6.3s 返回 200。

3. **`system_prompt_overflow_compacted`** 在同一 slot 反复触发（如 30078 → 22803 bytes，上限 23124）。压缩后确实低于上限，行为正确，但说明客户端系统提示词长期贴着单帧预算边界。可用 `SANITIZE_CLIENT_SYSTEM_PROMPT=strip` 进一步瘦身（会丢掉客户端规则文件）。

4. ~~**`.env` 有一段无 `#` 前缀的裸文本**~~ **已修**：`CUSTOM_AGENT_PROMPT=` 空值之后那 22 行模板示例原先没有 `#` 前缀。当前不造成问题（解析器跳过无 `=` 的行），但任何人往里加一行 `FOO=bar` 就会被静默注入。已整段加 `#` 注释；`readDotEnvRaw()` 复检仍是 65 键、`QUICK_TOKENS` 231509 字符未损。

---

## 四·五、可复跑的验收门禁

```bash
npm run acceptance:clients -- <sk-aq-...>
# 或 node scripts/acceptance-third-party.mjs <sk-aq-...> [baseUrl]
```

11 项断言，全部对真实上游发起请求：

| 项 | 断言 |
| :--- | :--- |
| 五协议 | `/v1/messages`、`/v1/chat/completions`、`/v1/responses`、`/model/{id}/converse`、`/model/{id}/invoke` 均 200 |
| 工具调用 | 带 `tools` 的请求回传 `tool_use` 块 |
| `max_tokens` | `output_tokens` 等于请求值且 `stop_reason=max_tokens` |
| `stop_sequences` | 命中时 `stop_sequence` 回传该串 |
| 错误格式 | 未知模型返回 404 且为 Anthropic `{"type":"error","error":{...}}` 信封 |
| 流式 | 首事件 `message_start`、末事件 `message_stop` |
| 模型清单 | `quick-advanced` 不在列表中 |

改配置或升级后跑一次，能立刻看出第三方客户端的契约有没有被破坏。

---

## 五、质量门

- `npx tsc --noEmit`：通过
- `node --test dist/test/*.test.js`：**568/568 通过**（含 2 条新增的残缺 bundle 回归测试）
- 修复后请求轨迹：88/88 成功、0 失败（修复前 97 条中有 10 条失败）
