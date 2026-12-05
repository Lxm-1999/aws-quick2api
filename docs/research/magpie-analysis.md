# magpie 深度调研报告

> 调研对象：`https://github.com/yetone/magpie`
> 版本：v0.1.5583，commit `08b09eebce4634928f7ad6b4025d3a3cbf5132ac`（2026-12-04）
> 调研方式：`git clone --depth 1` 到独立临时目录 `%TEMP%/magpie-research`，通读 README（中英）、`docs/subsystems/*`、`docs/reference.md`、`LESSONS.md`、`go.mod`，并按需精读核心源码（`internal/{gateway,routes,budget,gwmw,masking,memory,memdistill,plugin,agent,library}/...`）。未从仓库目录运行任何脚本或构建工具。
> 调研目的：为 aws-quick2api（AWS Quick 文本协议 → OpenAI/Anthropic 兼容网关）提炼可落地借鉴点。
> 注意：magpie 是 **Go 单仓库**（8246 个 Go 文件），不是 Node/TypeScript；其设计思想可借鉴，代码不可直接移植。

---

## 1. 项目定位与一句话卖点

- **一句话定位**：一个本地优先的「多订阅/多 Key 聚合网关 + Agent 配置管理器」，把用户已购买的 Claude / ChatGPT / Copilot / Gemini / 各类 Coding Plan / 按量 Key / 本地模型统一成一个线程池，让任意编码 Agent 用任意模型。
- **卖点（README 原话）**：「所有套餐，一池通用。Claude Code 用你的 ChatGPT Pro，Codex 用你的 Claude Max，Claude Desktop 用你的 GLM Coding Plan。」
- **与我们的可比性**：它和 aws-quick2api 一样在本地 `127.0.0.1:3425` 暴露 LLM 网关，做账号池、换号、降级、亲和路由、用量统计。差别在于它聚合的是「多个厂商的异构订阅」，我们聚合的是「AWS Quick 单一上游的多个 OAuth 账号」；它是 Go 桌面应用，我们是 Node 无头网关。它把一个「厂商协议翻译 + 账号路由 + Agent 生态集成」的工程做到了极高的完成度，这正是我们最值得对标的部分。

---

## 2. 技术栈与依赖

| 维度 | 内容 |
| --- | --- |
| 语言 | Go 1.26.8（主程序），JavaScript/TypeScript（插件、TUI 无关的 GUI 前端、测试），少量 C/ObjC/Swift（原生桌面辅助） |
| 运行时/形态 | 单一 Go 二进制；菜单栏应用 / 窗口 / TUI / Web / CLI / Docker / Termux 多形态 |
| GUI | `github.com/wailsapp/wails/v3`（Webview 桌面壳）+ 自研前端（`internal/gui/assets`） |
| TUI | `charmbracelet/bubbletea` + `bubbles` + `lipgloss` |
| JS 引擎 | `github.com/MoeForge/moejs`（Go 实现的 JS 引擎，跑网关中间件，因为它在每个请求/每个 SSE 事件路径上）；插件宿主用 **Bun** 跑 provider 插件和异步 hook |
| 存储 | `modernc.org/sqlite`（纯 Go SQLite，无 CGO）；大量 JSON 文件作为 source of truth；JSONL 用量日志 |
| 关键库 | `tidwall/gjson`（快速 JSON 读取）、`tidwall/jsonc`、`coder/websocket`、`fsnotify`、`santhosh-tekuri/jsonschema/v6`（本地 fork）、`dlclark/regexp2`、`sigstore/sigstore-go`（构建证明）、`OTEL`（可选导出）、`uax29`（Unicode 分词） |
| 网络/协议 | 原生实现 OpenAI Chat / Responses（含 WebSocket、Realtime）/ Anthropic Messages / Gemini 四种协议互转、流式、工具调用、推理、MCP（Streamable HTTP） |
| 构建/分发 | Makefile、Dockerfile、`go install`、Nix、签名公证 + GitHub Actions attestation、每日自动更新 |

**关键判断**：它把「协议中间层」写成纯 Go 的结构化 IR（`internal/gateway/ir.go`、`fastjson.go`、`chattidy.go`），避免逐字节 regex 改写；把「可插拔逻辑」分层为网关进程内的 moejs 中间件（同步、低延迟）与 Bun 插件宿主（异步、重逻辑）。这两点是架构层面的核心借鉴价值。

---

## 3. 目录结构与核心模块清单

```
magpie/
├── main.go                      # 入口（极薄）
├── go.mod / go.sum              # 130 行 require；replace 指向本地 third_party fork
├── internal/
│   ├── gateway/                 # ★ 核心网关（2119 个 .go），约 200+ 源文件
│   │   ├── gateway.go           # 主候选循环、serve/serveAgent、协议分发
│   │   ├── fallback.go          # 降级候选枚举、冷却、组预算
│   │   ├── affinity.go          # 会话亲和（缓存价值判定、affinity.json 持久化）
│   │   ├── routing.go           # 路由决策与组解析
│   │   ├── chat.go/anthropic.go/responses.go/gemini.go  # 四协议入口
│   │   ├── ir.go/fastjson.go/chattidy.go  # 结构化中间表示与 JSON 清理
│   │   ├── classify.go/decide.go # 意图路由（分类器模型）
│   │   ├── budget 相关（见 internal/budget）
│   │   ├── memory_mcp.go / image_mcp.go / tools_mcp.go / hub_mcp.go / artifacts_mcp.go
│   │   ├── search*.go / vision.go / video.go / search_api.go
│   │   ├── trace.go / stepsignals.go / draw.go / lan.go ...
│   ├── provider/                # 1266 个 .go：provider/账号/额度/订阅发现/搜索 API
│   ├── routes/                  # 路由策略算法（strategies.go 806 行、fastest.go、round.go）
│   ├── budget/                  # 网关 Key 限额与预留（budget.go 1023 行）
│   ├── gwmw/                    # 网关中间件点契约（Agent fail-open + Masker fail-closed）
│   ├── middleware/ / jsmod/     # moejs 中间件装载、编译、runtime 池
│   ├── masking/ / redact/ / pii/# 脱敏（规则 + 本地 PII/BERT 模型）
│   ├── memory/ / memembed/ / memdistill/  # 记忆库、语义嵌入、蒸馏与「做梦」
│   ├── agent/                   # 837 个 .go：100+ Agent 的探测/配置/会话解析
│   ├── library/                 # 477 个 .go：指令/MCP/技能/子代理/共享
│   ├── cli/                     # 293 个 .go：`magpie` 命令
│   ├── gui/                     # 863 个 .go：Web 壳、JSON API、前端资源
│   ├── sessions/ / usage/       # 会话聚合、用量账本与统计
│   ├── plugin/ / pluginrt/      # Bun 插件宿主、provider 插件、工具、搜索 hook
│   ├── fasttools/               # Antigravity 批量工具（search/read/edits/checks）
│   ├── access/ settings/ gwbudget/ gwtool/ ...  # 访问key、设置、网关预算工具
│   └── appdir/ filelock/ lastgood/ lazyre/ steady/ ...  # 基础设施
├── plugins/                     # 内置插件（middleware、tools、redact、search 等）
├── docs/subsystems/*.md         # 25 篇子系统契约文档（极详尽，是本报告主要依据）
├── docs/reference.md            # 5190 行完整参考
├── LESSONS.md                   # 1832 行工程经验（"Fix the class, not the sample" 等）
├── site/                        # 官网与文档
├── build/ / native/ / third_party/
```

**模块规模对比提示**：magpie 的 `internal/gateway` 单包就有 2119 个 Go 文件（含大量按 Agent/provider 细分的适配），说明其复杂度的绝大部分来自「异构生态适配」，而非网关本身。我们项目只有单一上游，不必也不应追求这种规模。

---

## 4. 核心实现机制详解

### 4.1 请求生命周期与协议翻译（`gateway.go` / `fallback.go`）

1. `serveAgent` 接收 Agent 请求 → 建立网关会话身份与可选录制 → 跑异步 hooks（`onRequest`）→ 跑同步中间件链（`onRequest`/`onAccount`/`onProvider`）→ 进入 `serve`。
2. `serve` 构造**候选列表**（provider × model × key/account），逐个尝试；每次尝试前再跑 `onProvider`（可改写该次 body）与 `onAccount`（可 `{skip:true}` 跳过该账号）。
3. **降级的关键约束**：只有当上游**尚未吐出任何响应字节**时才允许切到下一个候选（"moves to the next candidate only while none of the reply has been sent"）。这就保证 Agent 永远看到「某一个 provider 的完整回答」，而不是两个 provider 的半截拼接。
4. 失败候选进入 `fallbackCooldown = 1` 分钟的冷却，排在队尾，避免每个请求都浪费一次必败尝试。
5. 若响应是 SSE，`onEvent` 可逐事件改写/丢弃；`onResponse` 观察完整回复（异步、fire-and-forget）。
6. 上游协议与 Agent 协议不同时，走结构化 IR 翻译（Chat ↔ Responses ↔ Anthropic ↔ Gemini），流式、工具调用、推理均保持。

### 4.2 路由策略（`routes/strategies.go`，`routes.Seat`）

路由组把一组 provider/model 当作一个模型，网关按策略分摊。`Seat` 是决策的**统一数据模型**，字段设计极具借鉴价值：

- `Used`（0–100 的额度已用占比）、`Known`/`Learns`（额度是否已知/可从上行响应头学习）、`Soon []time.Time`（各窗口重置时间，最大的在前）、`Unreached`（到重置前来不及用掉的窗口数）、`Lapse`/`Lapsing`（即将浪费的额度与时间）、`Pace`（每周每小时剩余额度）、`Weight`（权重）、`Resting`/`Spent`（失败冷却 / 额度耗尽）、`Tokens`（按 1 小时半衰期衰减的近期发送量）、`Free`/`FreePlan`/`Credits`/`Trial`/`First`（免费/试用/付费信用等分类）。

五种策略：
- **smart**：在有额度的订阅里优先选「最快重置、浪费最少」的（`soonerLost`、`FreeExpiring`、`UsedShare=SpentShare` 定义"几乎用光"阈值）；
- **order**：按成员顺序，答不了再下一个；
- **rotate**：轮换；
- **usage**：用得最少优先；
- **pace**：距离重置前每小时剩余周额度最多的优先。

算法细节：`tier()` 把份额分三档（有余量 0 / 低 1 / 用光 2），`seatTier()` 处理 `First`/`Trial`/`WeekLow` 等例外；`byLeft()` 处理不同单位（点数 vs 金额）不可比的问题——只在同类 seat 内部按余量排序，跨类保持原顺序。这个「先分层再同类比较」的思想避免了混合度量导致的错误排序。

**亲和路由（affinity.go）**：会话尽量留在回答它的账号上，保住厂商的 prompt cache。判定基于：`cacheWorth = 1024` 缓存 token 阈值；`cacheCold = 5min`（Anthropic/OpenAI 最短）；ChatGPT 实测 `chatGPTCold = 1h`，DeepSeek `deepseekCold = 1h`；「写入也算读」（首轮全量写入的缓存，下轮读它才划算）。亲和决策**持久化到 `affinity.json`**，重启不丢。

### 4.3 网关 Key 预算与预留（`budget/budget.go`）

- 用量从 `usage.jsonl` 累加（Usage 页展示的同一份记录），**重启后仍生效**。
- 窗口：本地时区的日历窗口，或从设定时刻起 N 天周期；重置后从重置时刻重新计数。
- **预留机制（核心）**：请求进来时先预留「body 大小 / 4 字节每 token + 该 Key 本窗口平均输出」，只有 `used + reserved < cap` 才放行；流式回复结束时用厂商上报的 usage 结算。并行请求最多超支约一个调用。
- 失败且未到上游的请求不计费；失败但已上报 usage 的调用按记录计费。
- 多窗口：一个 Key 可同时有 5 小时 + 周两个限额，每个窗口各自预留与放行。
- 模型作用域：限额可只统计 `<provider>/<model>` 或 `<provider>/*`，路由/降级会把耗尽限额的模型从候选里剔除。
- 账号窗口联动：限额可跟随订阅账号的 5h/周窗口，额度读数未知时**拒绝放行并提示稍后重试**（fail-closed，绝不靠猜测放行）。
- 较新的实践：通过 `reserveFor` 把同一套预算机制复用到 MCP 工具调用（`/mcp/magpie/tools`）上，工具调用也占用网关 Key 额度。

### 4.4 网关中间件（`gwmw/` + `internal/middleware/`）

设计要点是**两个插入点、两种失败策略**：

| 插入点 | 位置 | 失败策略 | 实现 |
| --- | --- | --- | --- |
| `Agent` | Agent 请求进入路由前 + 回复返回 Agent 前 | **fail-open**（抛错/超时/非法返回 → 原样放行） | moejs（Go 内 JS 引擎） |
| `Masker` | 发往厂商前 + 厂商回复返回前 | **fail-closed**（要求脱敏却没有 masker 或 masker 失败 → 503，什么都不发） | redact 插件 |

Hook 集合：`onRequest`（可改写/拒绝）、`onAccount`（可 skip 账号）、`onProvider`（每次尝试前按 provider 改写 body）、`onEvent`（逐 SSE 事件）、`onResponse`（完整回复）、`onUsage`（用量行，离请求路径）、`strategies`（自定义路由）。

约束（很值得抄的工程细节）：
- 时限：`onRequest`/`onAccount`/`onProvider`/`onResponse` 各 250ms，`onEvent` 50ms，加载 1s，策略 20ms；超时即中断。
- 每个中间件每次请求一个 runtime，`ctx.state` 在 hooks 间共享；runtime 来自 per-middleware `sync.Pool`，模块每次加载只编译一次。
- 每个 provider 尝试都从 `onRequest` 留下的 body 重新开始，因此一个中间件的改写不会污染其他尝试——这是「按厂商做差异化改写」的关键。
- 账号用 HMAC-SHA256 生成 `ref`（前 16 字节 hex），密钥为安装时随机生成的一次性 key，不同中间件拿到不同 ref，邮箱不可逆推；让插件能记住账号又看不到邮箱。
- 性能实测：约 1–1.6µs/事件，0.2–0.7ms 改写 Claude Code ~80KB body。

### 4.5 异步网关 Hooks（`gateway-request-hooks.md`）

区别于同步中间件：Bun 跑 TypeScript，`onRequest(body, ctx)` 在路由前**追加上下文**，`onResponse(reply, ctx)` 在回复完成后观察，`onSignIn(event, ctx)` 通知账号需要重新登录。

- **回滚契约**：hook 抛错/超时/返回非法数据/改动了 tools、tool_choice、model、stream 中的任何一个 → 改动整批回滚，该请求不计成功。
- **响应观察是 fire-and-forget**：有独立超时信号，不等待观察者的网络操作；8 MiB 上限；不是持久队列，关闭/容量满会丢弃。
- 每个 hook 独立超时（100–30000ms，默认 1000ms），链预算 = 各超时之和钳制在 2–10s；启动 host 单独 11s 上限。
- `origin` 字段按来源分类（`local`/`magpie-key`/`gateway-key`/`remote`），明确声明「不是用户身份」，并禁止把 head 里的密钥/凭证转给 hook。

### 4.6 隐私脱敏（`masking/` + `redact/` + `pii/`）

- 值 → `{{API_KEY_k3v9x2mq}}` 形式的占位符，**同一值每次占位符相同**（保住 prompt cache 与 thinking 签名），回复里（含流式文本与工具参数）再换回真值。
- 规则找确定的（API key、私钥、token、邮箱、校验位正确的卡号/证件号），本地 PII/BERT 模型找规则找不到的（人名、地址、密码），1.6GB CPU 推理。
- **原值只在内存，从不落盘**；记录只留类型、长度、前几个字符。脱敏开启却跑不起来 → 503，绝不按原样发出（fail-closed）。
- 观测页左右对照「厂商实际收到的内容」；每类机密/个人信息独立开关与动作（脱敏/提醒/拦截）。

### 4.7 记忆系统（`memory/` + `memdistill/` + `memembed/`）

这是与我们 `memory-store.ts` / `session-ledger.ts` 直接对标的模块，工程细节极其成熟：

- **存储模型**：一个记忆一个 Markdown 文件（YAML front matter + 正文），`meta.json` 存非记忆状态（项目、已发布 digest、删除、搜索计数、文件 hash），`index.json` 是解析缓存，`journal.json` 保证多文件变更的原子性（中途崩溃下次读时续做）。
- **一致性**：跨进程文件锁、临时文件写入、只写变更文件、`lastgood` 备份；用户手改过的文件（hash 不匹配）被识别为「用户的」，永不覆盖；无法解析的文件/无法读取的 meta 一律「当作未知」而非「当作空」，宁可报错也不写坏。
- **作用域 `scope`**：`global` / `project:<key>`（git remote 键，所有 clone/worktree 共享）/ `agent:<id>`；`kind`：profile/preference/rule/reference/fact/procedure/episode；`status`：active/candidate/archived/superseded；`origin`：user/agent/imported/inferred；`pinned`。
- **Digest 注入指令**：按 scope 分预算（global 4000 / project 1500 / agent 1000 / 总 8000 字符），pin 与长生命周期 kind 优先，记忆不切断。**digest 只在发布时变化**，避免会话中途改动 prompt cache。明确告诉 Agent「这是摘要，动手前用 `memory_search` 搜索」。
- **蒸馏**：从已结束对话抽取 candidate，默认回看 7 天最多 400 个会话，一次一个请求，带进度与停止；用户/agent 写过的文本从不被模型改写。
- **「做梦」夜间整理**：用 `memory.Alike` 先在本地找可能重复的候选——向量余弦 ≥0.75（SimHash 128bit 预筛、<45bit 差异才算余弦）、词 Jaccard ≥0.5 前缀过滤、同会话相邻——再交给模型判定合并/废弃；每晚最多 20 个请求，组优先且不拆组；用户写/置顶的记忆永不改。保留策略（30 天 candidate 归档，再 30 天删除），删除登记防同步回灌。
- **语义检索**：本地多语言 MiniLM（135MB，纯 Go ONNX），RRF 融合词命中与向量命中（`rrfK=20`，pin ×1.2，非 global ×1.1），中英互搜实测 16 个查询中 12 个命中。

### 4.8 其他值得注意的机制

- **MCP Router / Skill Router / Plugin Tools**：把 Library 里给每个 Agent 配置的 N 个 MCP server / skill，收敛成「每个 Agent 一个 `magpie` MCP server / 一个 `magpie-skills` 技能」，由网关按调用转发；插件的工具通过 `/mcp/magpie/tools` 暴露给所有 Agent。这是「以一抵多」的架构收敛。
- **Fast tools**：批量 search（20 查询）/ read_slices（20 文件行区间，>250 行先给大纲）/ apply_edits（100 处编辑全成功才落盘，temp-and-rename）/ run_checks（8 命令并行，只显失败），每个结果限 8000 字节；配 SessionStart hook 注入工作区快照（≤1500 字节）。这是「工具结果预算控制」的范例。
- **意图路由**：规则指定 intent 后，在用户轮次开始时用分类器模型问一次（通过 magpie 自身，享受 failover/usage），结果缓存 10 分钟、失败后 30 秒冷却；失败/答非所问则无 intent 匹配，trace 记原因。决策 provider（Jev）直接返回每个选项概率，不用文字（置信度校准另有一套讨论）。

---

## 5. 亮点与独特设计

1. **「协议无关的结构化 IR + 四种协议互转」**：不在字节层面 regex 改写，而是解析成统一 IR（`ir.go` / `fastjson.go` / `chattidy.go`），保证流式/工具/推理在翻译中无损。
2. **缓存亲和作为一等公民**：把「厂商 prompt cache 是否还值得保留」量化为可计算阈值（1024 token / 5min / 1h），写入磁盘，跨重启维持会话粘性——这是把成本优化做进路由决策，而非事后统计。
3. **「一个策略数据结构 + 可插拔策略」**：`routes.Seat` 把来自十几种订阅的异构额度信号归一化，策略算法只消费这个结构；`strategies` 还允许 JS 插件自定义（20ms fail-open）。
4. **fail-open / fail-closed 的清晰分工**：所有「增强型」组件（中间件、hook、路由策略、自定义 searcher）超时/异常一律 fail-open；只有「安全相关」组件（脱敏、限额、未知额度读数）fail-closed。这个边界定义得非常自觉。
5. **HMAC ref 而非裸账号标识给插件**：中间件能记住账号又拿不到邮箱，密钥每安装随机生成且不可覆盖。
6. **文档即契约、测试即证据**：`docs/subsystems/*.md` 详细记录每个子系统的 source of truth、runtime path、state transition、failure behavior、verification 命令；`LESSONS.md` 沉淀「Fix the class, not the sample」「用户自己的文件/设置永不覆盖」等原则。报告要求「PR 的语义变化」必须说明 trigger 与 before/after。
7. **多层可观测**：路由决策实时 trace、用量/花费/缓存命中/上下文占用按 Agent/session/账号/key 聚合，OTLP 导出；脱敏左右对照。
8. **数据完整性工程**：filelock、temp-and-rename、journal、lastgood、hash 校验、手改识别、解析失败当未知——把「用户数据的持久正确性」做到极致。

---

## 6. 可借鉴点（逐条，标注对应模块 / 改法 / 收益 / 优先级）

> 说明：「对应模块」均指 aws-quick2api 现有文件（`C:\Users\user\Desktop\sub2\aws-quick2api\src\...`）。以下只给出落地思路，本次调研未改动任何现有代码。

### B1. 把「会话-账号亲和」从 session-ledger 提升为一等路由策略 —— 优先级：**高**

- **对应**：`src/core/session-ledger.ts`、`src/core/key-pool.ts`、`src/core/turn-stream-runner.ts`
- **现状**：ledger 已记录 `thread_id` 与 `slotId`，换号时重放历史；但选号逻辑与「保住服务端上下文缓存」尚未显式耦合。
- **怎么改**：在 key-pool 选择候选账号时，先查 `session-ledger` 中该 conversation 上次成功的 `slotId`，若该账号仍可用（未 suspend、额度未耗尽）则优先复用；引入类似 `affinity.json` 的独立持久化文件保存「会话 → 账号」映射，避免 ledger 体积巨大时查询负担；设置可配置 TTL/冷却（参考 `cacheCold`，但按 AWS Quick 实测调整），过期才允许其他账号接手；记录「为何换号」到 request-traces。
- **预期收益**：减少换号后服务端上下文冷启动与重放开销，降低首 token 延迟；换号行为可解释、可追踪。

### B2. 账号级「rest / 冷却」与分层候选选择 —— 优先级：**高**

- **对应**：`src/core/key-pool.ts`、`src/services/quota-service.ts`
- **现状**：已有 suspend/换号/亲和路由，但 magpie 的「失败冷却 1 分钟、排在队尾」「区分 Resting（临时失败）/Spent（额度耗尽）」粒度更细。
- **怎么改**：给每个账号维护 `restingUntil`（错误冷却）与 `spent`（额度耗尽）两种独立状态与原因；候选排序按「可用 → resting → spent」分层，同类内部按已用额度/最近使用时间排；参考 `Seat.Used/Soon/Pace/Tokens` 构造统一 `AccountSeat` 结构，供 chooseAccount 与 dashboard 共用；加入类似 `Tokens` 的「1 小时半衰期近期发送量」抑制突发集中。
- **预期收益**：避免对刚失败的账号反复重试，额度利用更均衡，选择逻辑可视化。

### B3. 网关 Key 预算的「预留 + 结算」模型 —— 优先级：**高**

- **对应**：`src/services/client-keys.ts`、`src/core/context-budget.ts`、`src/services/usage-ledger.ts`
- **现状**：`context-budget.ts` 统一了单次请求的上下文预算；client-keys 有额度限制，但是否预留并发请求未明确。
- **怎么改**：请求进入时按 `body 估算 token + 平均输出` 预留，累计 `used + reserved < cap` 才放行；流式结束用真实 usage 结算（我们上游文本协议可能没有精确 usage，需用字符数近似并在 trace 中标明"估算"）；窗口支持「日历窗口 + N 天周期」双模式，重置后重新计数；关键安全项：**额度读数未知时 fail-closed**（短暂 503 + Retry-After），不要猜测放行。
- **预期收益**：并发场景下不超发；预算行为可持久化、可审计；与 `context-budget` 形成"请求内上下文预算 + 客户端 Key 额度预算"两级体系。

### B4. 中间件式的「可插拔、有时限、fail-open 的 prompt/响应处理流水线」 —— 优先级：**高**

- **对应**：`src/core/prompt-pipeline.ts`、`src/core/tool-bridge.ts`、`src/core/turn-stream-runner.ts`
- **现状**：`prompt-pipeline.ts` 已有「命名、有序、可开关、注册校验」的阶段设计，方向正确。
- **怎么改**：把每个阶段补上显式超时与 fail-open 语义——任一阶段超时/抛错记入 trace 并跳过该阶段，不阻断请求；区分「请求改写」（如 tool 文本注入、system 清洗）与「安全改写」（脱敏/拦截），后者必须 fail-closed；参考 `onProvider`：每次换号重试都从原始 body 重新应用阶段，避免一次改写污染所有候选。
- **预期收益**：新增 prompt 策略不再改核心路径；换号重试时行为干净可复现；异常阶段不再拖垮网关。

### B5. 把记忆库升级为「scope/kind/status + digest 预算 + 定期整理」 —— 优先级：**中高**

- **对应**：`src/core/memory-store.ts`、`src/web/dashboard-ui.ts`
- **现状**：`memory-store.ts` 已按 scope 隔离、确定性提取；但没有 kind/status 生命周期、digest 预算与重复整理。
- **怎么改**：给 fact 增加 `kind`（profile/preference/rule/fact/procedure/episode）、`status`（active/candidate/archived/superseded）、`origin`、`pinned`；新增「active 记忆 digest」按字符预算（如 global 4000 / project 1500 / 总 8000）注入 `custom_prompt`，**只在变更时重算**以保住缓存；引入 candidate 审核流（Agent 写入先进 candidate，用户批准或二次确认后 active）；定期用「字符 n-gram Jaccard + 向量余弦（可选）」找重复，再让模型判定合并（参考做梦的先本地筛选后模型判定，省 token）。
- **预期收益**：记忆不再无限膨胀；跨会话偏好可复用；注入量可控，不挤占 `context-budget`。

### B6. 「写操作原子性 + 用户手改识别 + 解析失败当未知」的持久化规范 —— 优先级：**中高**

- **对应**：`src/core/atomic-store.ts`、`src/core/session-ledger.ts`、`src/core/memory-store.ts`、`src/core/pool-state-store.ts`
- **现状**：已有 atomic-store、rename 重试、chmod，方向正确。
- **怎么改**：为多文件联动变更加 journal（先记意图再逐个写，中断后下次读续做）；为每个文件记录「最后一次由网关写入的 hash」，hash 不符视为用户手改，后续同步/整理不覆盖；JSON 解析失败时**不把状态当空**（当未知并报错），避免"读不出来就写空"造成数据丢失；关键文件保留 `lastgood` 备份。
- **预期收益**：崩溃/中断后数据自愈；用户直接编辑 JSON 不被静默覆盖；避免潜在的数据丢失投诉。

### B7. 失败即降级、但「未吐字节才切」的严格语义 —— 优先级：**中高**

- **对应**：`src/core/turn-stream-runner.ts`、`src/core/engine.ts`
- **现状**：有换号/恢复机制（`recovery-decision.ts`、`replay-planner.ts`），但需确认降级边界。
- **怎么改**：显式维护 `committed` 标志——一旦向下游发出任何字节，就不再切换账号/兜底模型，错误原样呈现；切换前只做「无副作用」的探测；失败账号进冷却而非立即重试；参考 `groupBudget=540s` 为串行降级设总预算，保证错误来自网关而非客户端超时。
- **预期收益**：彻底杜绝「两个账号的半截回答拼接」类 bug；错误归因清晰。

### B8. 意图路由（小模型分诊 + 缓存 + trace） —— 优先级：**中**

- **对应**：`src/core/engine.ts`、`src/core/recovery-decision.ts`、`src/web/dashboard-ui.ts`
- **现状**：已有兜底模型/aux-model 机制（`src/core/aux-model.ts`）。
- **怎么改**：在用户轮次开始时用小模型判断「简单问答 / 写代码 / 需长上下文」，结果缓存（相同消息 10 分钟、失败 30 秒冷却），选择不同处理策略（如是否启用 outpost 工具、是否压缩上下文）；决策走同一个网关自身（复用账号池与用量统计）；在 dashboard 展示每次决策与理由。
- **预期收益**：复杂任务用强模型、简单任务省额度；决策可解释。
- **注意**：AWS Quick 上游没有原生 tools/temperature，分类靠文本提示词，实现成本与收益需权衡。

### B9. 工具结果预算与批量工具（Fast tools 思想） —— 优先级：**中**

- **对应**：`src/core/local-tool-loop.ts`、`src/core/context-budget.ts`、`src/aws-quick/outpost-client.ts`
- **现状**：outpost 本地工具闭环已存在，`context-budget.ts` 含 `MAX_TOOL_RESULT_CHARS` 等常量。
- **怎么改**：把「批量/切片」做进本地工具协议——一次调用批量返回多个搜索/读取结果，每个结果封顶（如 8000 字节），大文件先给大纲再按需取行区间；工具写操作「全成功才落盘」（temp-and-rename + 保留 CRLF/symlink）；失败只显最后 40 行/2400 字节；会话启动时注入 ≤1500 字节的工作区快照到 `custom_prompt`。
- **预期收益**：显著减少工具轮次与上下文浪费；本地工具调用可审计、可回滚。

### B10. 结构化 IR 替代文本 regex 改写 —— 优先级：**中**

- **对应**：`src/protocols/openai.ts`、`src/protocols/anthropic.ts`、`src/core/turn-frame-builder.ts`
- **现状**：协议层已做 OpenAI/Anthropic 兼容封装。
- **怎么改**：中长期把「请求/响应转换」收敛成统一 IR（消息角色、工具调用、推理、流式增量），协议层只做 IR ↔ 各协议编解码；避免新增字段时在多个协议文件里散落 regex。短期可先把 `custom_prompt` 的文本拼装集中到一个 builder，减少散落的字符串操作。
- **预期收益**：加新协议/新字段的成本从 O(协议数) 降到 O(1)；减少格式错乱类 bug。

### B11. HMAC 匿名账号引用给第三方/插件 —— 优先级：**低**

- **对应**：`src/services/client-keys.ts`、`src/web/admin-routes.ts`（若未来开放插件/共享）
- **怎么改**：若管理台/API 需要暴露「账号标识」给第三方，用 HMAC-SHA256（安装时随机 key）生成稳定 ref，不暴露邮箱/凭据；ref 按调用方隔离。
- **预期收益**：可观测又不泄漏账号身份。
- **前提**：我们目前无插件生态，优先级低。

### B12. 文档即契约 + 关键路径验证规范 —— 优先级：**低**

- **对应**：`docs/`（新建或扩展现有文档）
- **怎么改**：为核心机制各写一份「source of truth / runtime path / state transitions / failure behavior / verification」契约页；行为变更时用 before/after 描述语义变化并附测试证据；沉淀「Fix the class, not the sample」「用户文件永不覆盖」这类工程原则。
- **预期收益**：降低维护认知负荷；减少回归。

---

## 7. 不适用 / 不兼容项（避免误导）

| 项目 | 原因 | 我们的对应情况 |
| --- | --- | --- |
| **Claude subscription bridge（驱动本机 `claude` 程序 + MCP 桥接工具）** | 依赖 Claude CLI 的订阅登录态与 MCP 协议；我们是单一 AWS Quick 上游，无「驱动另一个 Agent CLI」的场景 | 直接不适用 |
| **Provider 预设 / models.dev 模型补全 / 100+ 厂商适配** | 我们只有一个上游（AWS Quick），模型集合由上游决定，不需要多厂商目录 | 不适用；最多借鉴「模型目录服务」的缓存/staleness 思想 |
| **四种协议互转（Chat/Responses/Gemini/Anthropic 之间）** | 我们的翻译方向是「AWS Quick 文本协议 → OpenAI/Anthropic」，不是异构标准协议之间互转；IR 思想可借鉴，具体转换器不可复用 | 部分借鉴架构，不复用代码 |
| **从 Agent 配置文件/钥匙串发现订阅账号** | 我们的账号体系是 AWS Quick 的网页 OAuth PKCE + Web Cookie，自有 key-pool，不读取 Agent 配置 | 不适用 |
| **Bun 插件宿主 / provider 插件 / npm 插件市场** | Go 生态专有，且我们 Node/TS 项目无需再引入一层 JS 运行时；引入会显著增加体积与攻击面 | 不适用；可借鉴「插件工具→MCP」的暴露思想，但不必引入 Bun |
| **moejs（Go 内嵌 JS 引擎）跑中间件** | 我们本身就是 Node.js，直接用 TS 函数/模块即可实现同样流水线，无需 JS-in-Go | 不适用；B4 用原生 TS 实现 |
| **本地 PII/BERT 模型（1.6GB）+ 语义嵌入模型（135MB）下载** | 重量级依赖，与「无头轻量网关」定位冲突；我们已有 `redactSecrets` 等轻量脱敏 | 不直接引入；B5 的重复检测先用轻量字符算法，向量版作为远期可选 |
| **Skill Router / MCP Router / Library（写各种 Agent 的配置文件、技能、指令）** | 我们是网关，不负责给多种 Agent 写配置文件；用户已有自己的 Agent 配置 | 不适用 |
| **Artifacts / 图片/视频生成 / 联网搜索聚合 / 网页读取 MCP** | 属于「给 Agent 增加能力」的产品功能，超出我们「协议包装 + 账号池」的核心边界 | 除非未来明确扩展产品范围，否则不借鉴 |
| **Wails 桌面 GUI / 菜单栏 / TUI / macOS 签名公证 / Nix 分发** | 形态完全不同（我们是服务端无头网关 + Web 管理台） | 不适用；dashboard-ui.ts 的「路由/用量/决策可视化」思想可借鉴 |
| **账户级「每日预热 5 小时窗口」** | 依赖 Claude/ChatGPT 的 5h 重置窗口语义；AWS Quick 的 5h 滚动突发窗口由 `quota-service.ts` 独立建模 | 思想可参考，参数不可照搬 |
| **「账号窗口联动限额」中的具体厂商字段（x-codex-*、rate_limit_event 等）** | 是特定厂商响应头；我们的上游是文本协议，没有这些信号 | 需改用我们能观察到的信号（错误码、usage 文本、延迟） |

---

## 附：调研边界与可信度说明

- 本报告基于 clone 的源码与 `docs/subsystems/*` 契约文档；未运行仓库任何脚本（遵守不可信代码约束），因此对「实测性能数字」如 1–1.6µs/事件、10.1s/2.21MB 等均引用 README/文档作者自述，未在本机复现。
- 文档版本与代码版本一致（同一 commit）。引用文件路径均以 clone 根目录为基准；报告中提及的我们项目路径以 `C:\Users\user\Desktop\sub2\aws-quick2api\` 为基准。
- 核心可借鉴结论集中在第 6 节 B1–B7（优先级高/中高），建议作为后续迭代候选清单；B8–B12 为中长期可选。
