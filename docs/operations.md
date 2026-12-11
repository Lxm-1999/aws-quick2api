# 运维手册

## 进程守护与日志轮转（pm2）

```bash
npm run build
pm2 start ecosystem.config.cjs && pm2 save
pm2 install pm2-logrotate
pm2 set pm2-logrotate:max_size 20M
pm2 set pm2-logrotate:retain 7
```

- 日常重启用 `pm2 reload aws-quick2api`，不用再靠 netstat 找 PID。网关收到停止信号后约 4 秒内收尾（5 秒硬退出），`ecosystem.config.cjs` 的 `kill_timeout` 已留出余量。
- 日志文件名固定为 `gateway-out.log` / `gateway-err.log`，pm2-logrotate 按大小切分并保留 7 份。
- Windows 上也可以用 `pm2-windows-service` 注册为系统服务，或把 `pm2 resurrect` 放进任务计划程序。

## 健康检查

- `GET /healthz`（也可用 `/health`）：返回 `{ "ok": true }`。
- 从本机回环地址访问时，还会返回版本、运行时长、可用账号数和 `engine.runtimeStats()`，其中 `recovery` 是自愈事件统计（见下）。
- 容器或守护进程的存活探测直接用这个接口。

## 自愈事件指标

每次触发自动恢复（内容过滤重试/换号、软拒答重试、云端劫持重试、去指令重试等）都会计数，只记录标签名、账号槽位短 ID、次数和时间，不含任何请求或响应内容。

- 查看：`GET /healthz`（本机回环）或带管理员凭据的 `GET /v1/usage`，在 `runtime.recovery` 下：
  - `byEvent`：按事件标签累计次数，如 `stochastic_filter_failover`、`soft_refusal_retry`、`directive_strip_retry`。
  - `bySlot`：按账号槽位拆分，用来判断某个账号是不是被反复拦截。
  - `lastEventAt`：每种事件最近一次发生的时间。
  - `latencyBySlot`：按账号槽位统计已完成尝试的 `turns`（次数）、`avgFirstOutputMs` / `maxFirstOutputMs`（首个真实输出的耗时，不含网关自己的路由头）和 `avgThinkingChars`（平均思考字符数）。只有数字，不含内容。
  - `since`：开始计数的时间。计数在内存里，重启后清零。
- 怎么读：多个账号同时大量出现过滤类事件，多半是模型或渠道整体被拦；只集中在个别账号上，多半是账号本身的问题。`directive_strip_retry` 增多，说明网关追加的 effort 指令正在触发拦截。某个账号的 `avgFirstOutputMs` 明显高于其他账号，或 `avgThinkingChars` 接近 0，说明该账号被路由到了慢通道或被降级，可优先排查。

## 金丝雀探针

定时向运行中的网关发一条极小请求，渠道被整体拦截、报错、超时或返回空内容时以非零码退出。

```bash
GW_BASE=http://127.0.0.1:3456 GW_KEY=<网关密钥> \
CANARY_MODELS=claude-sonnet-5-5,claude-sonnet-5-5-max npm run canary
```

- 退出码：`0` 全部正常，`1` 至少一个模型失败，`2` 没配置 `GW_BASE` / `GW_KEY`。
- `-max` 档位实测约 80–110 秒，`CANARY_TIMEOUT_MS` 默认 180000，按需调整。
- 建议放进 cron 或任务计划程序，每 15–30 分钟跑一次，失败时由调度器告警。
- 密钥只从环境变量读取，不会打印，不要写进脚本或命令行历史。
- 夜间可选的真实上游探测：`.github/workflows/nightly-canary.yml`（每天一次，也可手动触发并指定模型）。仓库 secret `GW_BASE` / `GW_KEY` 没配置时会直接跳过，不会让 CI 变红；密钥只通过 secret 注入环境变量。

## 密钥管理

- 探测脚本一律从环境变量 `GW_KEY` 读取网关密钥，不要把 `sk-aq-…` 写进脚本。
- 如果密钥曾以明文出现在脚本或对话记录里，到管理台「网关子密钥」删除并重新生成。

## 长耗时请求

- 流式请求有保活帧；`RUN_IDLE_TIMEOUT_MS`（默认 10 分钟）和 `RUN_MAX_TIMEOUT_MS`（默认 15 分钟）限制单次运行，都远高于 `-max` 档位约 110 秒的实测耗时。
- 客户端断开连接时，网关会中止对应的上游请求，不会继续占用账号。
- 客户端自己的超时要设在 180 秒以上，否则 `-max` 档位会被客户端先掐断。

## 拦截提示里的撤回办法

网关在「所有账号都被上游内容检查拦截」时返回的 `[gateway]` 说明（软失败），以及软失败关闭（`CONTENT_FILTER_SOFT_FAIL=false`）或已输出文本后返回的 400 `content_filter`，末尾会附一段可选提示，固定以「（可选）撤回被拦截的消息 / Optional: take back the blocked message」开头。软失败说明里已经有自动清理相关的一句（已清理、清理失败、`tool_loop_protected`）时不再重复附加；附件 DLP 拦截（`content_filtered`）、`cloud_tool_blocked` 等其它错误不附。

| 识别到的客户端 | 提示内容 |
| --- | --- |
| Claude Code | 输入框为空时连按两次 Esc，或输入 `/rewind`，选中被拦截的那条用户消息，再选 Restore conversation（只回退对话、保留代码）；回退后先发一条新消息再退出，否则被撤回的消息可能回来 |
| Codex | 输入框为空时连按两次 Esc，编辑上一条用户消息并从该处分叉对话 |
| 其它（含 ZCode、识别不出） | 通用提示：使用客户端自带的「回到上一条消息」功能，或新开会话再继续。不写具体命令、快捷键或菜单名 |

- 撤回只让之后的请求不再带上这条消息。同样的文本再发一次仍会被重新检查，不能让被拦截的内容通过。
- 识别只看 `User-Agent`（自报，不是身份认证），不读系统提示、`metadata.user_id`、`x-session-id` 等。只有 Claude Code 和 Codex 有专用写法；其它客户端（含 ZCode）没有已验证的识别信号，或没有查到可靠的撤回办法，所以只给通用提示。
- 证据等级：Claude Code 的写法取自 https://code.claude.com/docs/en/checkpointing ，2026-12-11 重新拉取核对过，但没有在真实客户端里操作过。Codex 的写法取自此前一次拉取的官方文档，2026-12-11 复核时拉取失败（403），发布前需要重新核对。Claude Code 与 Codex 的 `User-Agent` 识别只有 `classifyClient` 现有正则和手写夹具，没有真实 UA 样本，专用文案可能永远不会触发，后果只是退回通用提示，不涉及任何删除。ZCode 的 `User-Agent` 形态取自本机 request-traces 里的真实记录。
- 文案与客户端对应表在 `src/core/client-rewind-hint.ts`，识别规则在 `src/core/client-detect.ts`。

## ZCode 会话修剪

某轮请求在所有账号上都被上游内容检查拒绝时，可以把调用方自己的 ZCode 会话里触发拦截的那条用户消息（以及紧随其后的助手回复）删掉，下一条消息就从干净的上下文开始。实现见 `src/core/zcode-session-hygiene.ts` 和 `vendor/ai-dialog-manager/gw_bridge.py`。

**它不能绕过内容审核。** 网关不会改写、重述或拆分被拒的文本，也不会降低思考档位。删掉旧上下文后，如果把同样的文本再发一次，它仍会被重新检查，结果大概率相同。

### 适用范围

- 只在宿主机部署时可用。网关要能找到 `vendor/ai-dialog-manager/gw_bridge.py` 和一个可用的 Python 解释器，并且和 ZCode 在同一台机器、同一个用户下运行（直接读写 `~/.zcode/cli/db/db.sqlite`）。
- Docker 镜像只复制 `src` 和编译产物；网页热更新包只包含 `dist/src` 和 `package.json`。两者都不含 `vendor/`，因此这两种部署方式都用不了本功能。
- 只作用于 ZCode。网关按请求的 `User-Agent` 判断调用方是不是 ZCode（以 `ZCode/` 开头，不区分大小写）；识别只看 `User-Agent`，不读系统提示、请求体里的标识或 `x-session-id`。`User-Agent` 是客户端自报的，不是身份认证。网关不会对 Claude Code、Codex 或任何其它客户端的会话文件做删除或写入，桥接脚本也只访问 ZCode 的 `db.sqlite`。

### 开关

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `ZCODE_AUTO_TRIM_ON_FILTER` | 开启 | 自动修剪的初始默认值，默认开启。设为 `false` / `0` / `off` / `no` 才会默认关闭。网关运行后以「路由与亲和策略」面板里的开关「拦截后自动清理 ZCode 会话」为准，该开关写入 `pool-state.json`，热生效，重启后保留 |
| `ZCODE_SESSION_HYGIENE_ENABLED` | 开启 | 总开关。设为 `false` / `0` / `off` / `no` 时所有修剪调用都直接返回。它本身不会触发写库，只有开启上一项或手动调用时才会写 |
| `ZCODE_SESSION_HYGIENE_TIMEOUT_MS` | `20000` | 单次调用 Python 桥接脚本的超时（上限 `120000`），超时会结束子进程树 |

只有同时满足以下条件，自动修剪才会执行：`CONTENT_FILTER_RECOVERY=true`；`CONTENT_FILTER_SOFT_FAIL` 不是 `false`；这一轮的概率性 `content_filter` 在 `CONTENT_FILTER_MAX_FAILOVERS` 预算内的所有账号上都被拦截；请求带有 `x-session-id` 头；请求的 `User-Agent` 以 `ZCode/` 开头；本次请求声明了工具且 `tool_choice` 不是 `none`；请求体尾部没有工具调用或工具结果（Anthropic 与 OpenAI Chat 读 `messages`，OpenAI Responses 读 `input`）。

### 行为边界

- 自动修剪只在「所有账号都被内容审核拦截」的软失败路径里执行，这条路径本身要求 `CONTENT_FILTER_RECOVERY=true`（该变量出厂默认是关闭）。所以只开面板开关而不开恢复时，不会有任何删除。
- 本机没有 ZCode 数据库、没有可用的 Python、没有 `vendor/`（Docker 或热更新部署），或者请求没带 `x-session-id` / 会话不存在时，自动修剪静默跳过，不会在回复里提示「自动清理未成功」。只有会话存在却清理失败（例如数据库被锁、校验值变了）才会提示。
- 被识别为其它客户端、识别不出、没有工具声明、请求体尾部形态读不出（含最后一条是 assistant 预填、出现未知条目）、尾部出现工具调用或工具结果时，都不做文件级清理，日志里会有 `zcode_auto_trim_skipped` 事件（只含槽位短 ID 与 `clientKind`、`reason`、`tail`、`tailKinds` 这些枚举值，不含会话 id 和消息内容）。带了 `x-session-id` 却被识别为 `unknown`，说明识别规则可能需要更新：例如 ZCode 改了 `User-Agent`，只需改 `src/core/client-detect.ts` 里的 `ZCODE_UA`，在此之前清理会静默停用。

- 不自动重发：修剪完后网关只返回一条带 `[gateway]` 前缀的说明，不会替用户重新发送任何消息。
- 默认自动删除，可随时在面板关闭：关闭后不会动会话数据库。开启时，每次最多删除最后一条用户消息和紧随其后的一条助手回复。如果这条助手回复已经带有工具调用块（`inspect` 返回 `has_tool: true`，说明这一轮已经跑过工具循环），自动修剪什么都不删，返回 `tool_loop_protected`，会话保持原样；这条保护只作用于自动修剪，手动修剪不受它限制。桥接脚本单次最多删除 8 条。删除前会逐条比对 `inspect` 时的 SHA-256，如果消息或它的任何一段内容在这期间变了就拒绝执行（`external_change`）。真实删除必须为每个目标序号带上校验值，缺了就拒绝（`expect_required`）。会话正在被 ZCode 清理时一律拒绝（`session_purging`）。会话有存活的 ZCode 进程时，手动修剪默认拒绝（`session_running`）；网关的自动修剪会显式带上 `allow_running`，因为正在等网关响应的客户端，它的会话必然在运行。这正是下面关于 ZCode 是否重读 sqlite 那一条所说的、尚未验证的风险。
- 手动修剪时，先用 dry-run 预览，确认无误后再实际写入。桥接脚本的请求字段是 `dry_run: true`。手动操作用 `vendor/ai-dialog-manager/gw_cli.py`：`inspect SESSION`、`trim SESSION --seq N [--seq M]`、`restore SESSION BACKUP_JSON`。`trim` 和 `restore` 默认只做 dry-run，加 `--apply` 才真正写入；`trim` 会先取 `inspect` 的校验值再提交，消息在这期间变了就拒绝。会话正在运行时需要再加 `--allow-running`。也可以直接把 JSON 交给 `gw_bridge.py`。`restore` 命令可以用 sidecar 文件把被删的行放回去，同样支持 `dry_run`。
- 不知道 ZCode 在运行时会不会重新读取 sqlite，也不知道它会不会用内存里的旧状态覆盖修改。在真实会话上使用前，先在 ZCode 里用 `duplicate_session` 复制出一个副本会话，在副本上验证修剪效果和 ZCode 的显示。
- 残余风险：（a）`User-Agent` 是自报的，任何客户端都能带上 `User-Agent: ZCode/x`、一个本机真实存在的 ZCode 会话 id 并声明工具来触发清理；影响限于那个 ZCode 会话的最后一条用户消息及紧随其后的一条无工具块助手回复（有 sidecar 可恢复）。网关没有可用于绑定的客户端身份，无法再收紧。（b）门禁分不出「带工具声明、以用户文本结尾、尾部没有任何工具痕迹的辅助调用」与主请求，这类调用也会放行；实际的最后一层防误删是桥接脚本的 `tool_loop_protected`，它只在最后一条用户消息之后紧跟带工具块的助手消息时才拒绝，是否覆盖工具循环中途的情形未验证。（c）尾部判据按三个协议适配器的请求形态和协议约束推出，尚未在真实 ZCode 请求体上观察确认；验证办法是看 `content_filter_soft_fail` 日志里的 `tail` 与 `tailKinds`。

### 备份、审计与隐私

- 备份（sidecar）：每次实际删除前，被删的 message/part 行会原样写入 `%APPDATA%\ai-dialog-manager\gw-sidecar\<session_id>\<时间戳>.json`（没有 `APPDATA` 时用用户主目录）。dry-run 不写 sidecar。桥接脚本不会整库备份 `db.sqlite`。每个会话只保留最近 50 份 sidecar，更早的会被自动删除；环境变量 `GW_SIDECAR_DIR` 可改存放目录。
- 审计：目前没有单独的审计日志文件。网关会在日志里输出 `zcode_auto_trim` 事件，并在自愈指标里计数同名事件。日志只有槽位短 ID、被删的序号、成功与否和错误码，不含消息正文。`content_filter_soft_fail` 事件另带 `clientKind`、`toolCount`、`tail`、`tailKinds`，`zcode_auto_trim_skipped` 见上，也都只含枚举值和数量。
- 隐私：sidecar 里是被删除的完整对话内容（包括触发拦截的原文）。`%APPDATA%\ai-dialog-manager\` 下还有 ai-dialog-manager 自己的扫描缓存。这些文件都要按对话数据的标准保管：不要提交、不要上传、不要贴进工单，用完按需手动删除。
