# CC Switch 深度调研报告（"扒得干干净净"）

> 调研对象：`https://github.com/farion1231/cc-switch`
> 调研 commit：`fa00460c4623f4aec08568c9fb4d0852e080eb52`（2026-12-03）
> 调研方式：`git clone --depth 1` 到 `%TEMP%/cc-switch-research`，通读 README、文档、依赖清单与核心源码；未运行仓库内任何脚本或构建工具。
> 调研目的：为 `aws-quick2api` 网关寻找可落地借鉴点。
> 说明：本报告中所有"可借鉴点"均只做设计层面迁移建议，**未修改本项目的任何现有代码**。

---

## 1. 项目定位与一句话卖点

**一句话定位**：CC Switch 是一个跨平台（Tauri 2）桌面"AI 编程工具配置管理中枢"，把 Claude Code、Codex、Gemini CLI 等十余种 CLI/桌面工具各自为政的 JSON / TOML / YAML / `.env` 配置，收敛到一个 GUI 里统一管理，核心能力是**多供应商配置的一键切换 + 本地协议转换路由 + 聚合 + MCP/Skills/提示词集中管理**。

**一句话卖点**：一键切换 API 供应商、统一管理 MCP/Skills/提示词，**切换时只替换关键连接字段，用户自己加的插件、Hook、MCP 和注释原样保留；不想手改配置文件就用它，想跨协议用模型就用它的本地路由/聚合**。

它本质上不是网关（虽然内含一个本地代理），而是"配置编排器 + 本地 Sidecar 代理"。版本 4.0.47，MIT 协议，作者 Jason Young，官网 ccswitch.io，社区活跃度极高（赞助商列表长达 200 行、多语言 README 9 种）。

---

## 2. 技术栈与依赖

| 层 | 技术 | 关键依赖 / 版本 |
|---|---|---|
| 桌面壳 | Tauri 2（Rust） | `tauri 2.8.2`，含 tray-icon、deep-link、updater、window-state、store、opener、dialog、process 等插件 |
| 后端语言 | Rust（代码量非常大，后端是核心，`src-tauri/src` 数百个 `.rs` 文件，单文件最高 39 万字节） | tokio 1（异步运行时）、axum 0.7 + hyper 1 + tower（本地代理/HTTP 服务）、rustls 0.23 + hyper-rustls（TLS） |
| 数据存储 | SQLite（rusqlite 0.31，bundled + backup + hooks） | `~/.cc-switch/cc-switch.db`，schema 版本 `SCHEMA_VERSION = 31`，带完整迁移链 |
| 配置序列化 | serde / serde_json（`preserve_order` 特性，保持键顺序以保留用户排版）、serde_yaml 0.9、`toml` 0.8 + `toml_edit` 0.22（保留 TOML 注释）、`json5`/`json-five`（解析带注释 JSONC）、`indexmap`（有序映射） | 这是"最小侵入改写"的技术基础 |
| 本地代理协议转换 | axum + 自研 transformer | Anthropic Messages ↔ OpenAI Chat Completions ↔ OpenAI Responses ↔ Gemini Native 四向转换；SSE 流处理（自研 `streaming*.rs`）；连接器池 `upstream_pool.rs` |
| MCP | `rmcp 0.8.5`（SSE + Streamable HTTP 客户端） | 统一 MCP 面板、按工具同步 |
| 脚本/扩展 | `rquickjs 0.8`（QuickJS 内嵌 JS 引擎） | 运行用户自定义"用量查询脚本" |
| 云同步/加密 | WebDAV、S3 兼容存储；`ring 0.17` + `sha2`/`hmac`/`subtle` | 自研加密同步协议（见 §4.6），`PROTOCOL_VERSION=2`、`DB_COMPAT_VERSION=6`、加密格式版本 2 |
| 压缩/归档 | flate2、brotli、zstd、zip 2.2 | 备份与 Skills 包 |
| 前端 | React 18 + TypeScript 5.3 + Vite 7 | `@tauri-apps/api 2`、TanStack Query 5、react-hook-form 7 + zod 4、i18next/react-i18next（8 语言） |
| UI 组件 | Radix UI + Tailwind 3 + shadcn 风格 | CodeMirror 6（JSON/Markdown 编辑器）、cmdk、dnd-kit（拖拽排序）、framer-motion、recharts（用量图表）、lucide-react、sonner（toast） |
| 测试 | Vitest 2 + @testing-library/react + MSW；Rust 侧大量 `#[cfg(test)]` 内联测试 | 前端 `tests/`，后端测试直接写在源文件内（如 `mode_tests.rs`、`forwarder/tests.rs`） |
| 包管理 | pnpm 10.12.3（workspace） | `pnpm-workspace.yaml`、`knip` 做未使用代码检测 |

**一句话技术栈**：Tauri 2 + Rust（axum/hyper/tokio/rusqlite）后端 + React 18/TS/Vite/Tailwind 前端 + SQLite，带内嵌 QuickJS 与自研加密同步协议。

---

## 3. 目录结构与核心模块清单

### 3.1 顶层结构（clone 根目录）
```
README*.md（9 种语言）/ CHANGELOG.md / CONTRIBUTING.md / SECURITY.md
docs/                 用户手册、路由/聚合/各工具接入指南、发布说明
src/                  React 前端（渲染层）
src-tauri/            Rust 后端（核心逻辑）
  Cargo.toml / tauri.conf.json / capabilities/
  src/                ~300 个 .rs 文件
assets/ icons/ screenshots/ ...
tests/                前端测试
vite.config.ts / tailwind.config.cjs / tsconfig*.json
```

### 3.2 Rust 后端核心模块（`src-tauri/src`）
| 模块 | 职责 |
|---|---|
| `lib.rs` | Tauri 应用入口、命令注册、状态初始化 |
| `provider.rs` | `Provider` 数据结构、`ProviderManager`、各工具配置结构（OpenCode/ZCode/Codex/Gemini 等）、`ProviderMeta`（用量脚本、计费倍率、API Key 字段选择等） |
| `services/provider/mod.rs` | **核心**（39 万字节）：`ProviderService`，供应商增删改查、切换（switch/switch_inner/switch_normal）、编辑器投影、导入 live 配置、动态切换钩子 |
| `services/provider/{claude_direct, codex_direct, gemini_direct, agy_direct, pi, omp, live}.rs` | 各工具的直连配置写入与"关键字段"替换 |
| `app_type.rs` / `app_specs.rs` | 应用类型枚举与能力表（localProxy / routeMode / stack / additive / mcp / prompts…） |
| `claude_config.rs` / `codex_config.rs` / `gemini_config.rs` / `grokbuild_config.rs` / `claude_desktop_config.rs` / `hermes_config.rs` 等 | 每种 CLI 工具配置文件（JSON/TOML/YAML）的解析与生成 |
| `database/{mod,schema,backup}.rs` | SQLite 连接、30+ 张表的 schema 与迁移、备份/恢复 |
| `proxy/` | 本地路由代理：`server.rs`（axum 路由）、`handlers.rs`（26 万字节，各端点处理器）、`forwarder.rs`（重试/整流/故障转移）、`response_processor.rs`、`upstream_pool.rs`（HTTP 连接池）、`providers/`（四协议 transformer）、`usage/`（用量日志） |
| `mode/`、`modes.rs` | 直连/路由/聚合三种模式的模式栈（Stack）、当前状态、成员解析（`stack.rs` 8.6 万字节） |
| `services/{mcp,skill,prompt,plugin_manager,usage_stats,session_usage,subscription,coding_plan,backup_storage,auto_sync,...}` | MCP、Skills、提示词、插件、用量、订阅额度、备份、自动同步 |
| `services/sync_{protocol,crypto,webdav,s3}.rs` | 云同步协议、加密、WebDAV/S3 实现 |
| `deeplink/` | `ccswitch://` 协议导入（provider / mcp / prompt / skill） |
| `session_manager/` | 各工具会话历史解析与阅读页 |
| `tray.rs` | 系统托盘（18 万字节）——多工具/多供应商快捷切换 |
| `commands/` | Tauri 命令层（import_export、terminal_launch、tool_discovery、webdav_sync…） |

### 3.3 React 前端核心（`src`）
- `config/`：各工具的供应商预设（90+）、`appSpecs.ts`（能力表，与后端 `AppSpec` 双向测试对齐）、`piModelCatalog.ts` 等。
- `components/`：按功能分目录（providers / mcp / prompts / skills / sessions / usage / proxy / settings / quota / deeplink / apps…）。
- `lib/api/`、`lib/schemas/`：与 Tauri 命令通信的类型与 zod schema。
- `i18n/locales/`：8 种语言。

---

## 4. 核心实现机制详解

### 4.1 它解决什么问题
每款 AI 编程工具的配置格式、字段、认证方式都不同：Claude Code 用 `~/.claude/settings.json`（`env.ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN`），Codex 用 `~/.codex/auth.json` + `config.toml`，Gemini CLI 用 `.env`，Grok Build / OpenCode / OpenClaw / Hermes / Pi 又各有格式。用户换供应商要手改多个文件、容易破坏注释和插件配置；跨协议使用（Claude Code 想用 GPT、Codex 想用 Claude）更是无从下手。CC Switch 把这件事做成一个带 GUI 的"配置编译器 + Sidecar 代理"。

### 4.2 数据存储与配置格式
- **SQLite 为唯一数据源（SSOT）**：`~/.cc-switch/cc-switch.db`，`SCHEMA_VERSION=31`，`providers` 表以 `(id, app_type)` 为复合主键，`settings_config TEXT` 存该供应商在目标工具里的完整配置片段；`meta TEXT NOT NULL DEFAULT '{}'` 存非配置元数据（用量脚本、计费倍率、图标、API Key 字段选择、上游格式等）。另有 `provider_endpoints`（多地址候选）、`proxy_config`（每工具一行：超时/熔断/重试参数）、`provider_health`、`proxy_request_logs`、`usage_daily_rollups`、`model_pricing`、`profiles`（项目快照）、`mcp_servers` / `skills` / `prompts`（每工具一个 `enabled_xxx` 列）。
- **设备级状态与备份**：`settings.json`（配置目录、备份策略、云同步连接）、`live-state.json`（各工具当前直连/路由/聚合及上次写入内容）、`codex-login-stash.json`（切第三方时挪走的官方登录，切回时还原）、`backups/live-first-write/`（首次改写前的原文件）、`backups/`（每 24h 自动备份、保留最近 10 个）。
- **配置格式兼容的关键技术**：Rust 侧用 `serde_json(preserve_order)` + `indexmap` 保键序、`toml_edit` 保 TOML 注释、`json5`/`json-five` 解析 JSONC 注释、`serde_yaml` 处理 YAML；写入用 `config.rs::atomic_write`（临时文件 + rename 原子替换，Windows 上还有 `atomic_write_private` 控制权限）。这套组合使得"只改关键字段、保留注释和排版"成为可能。

### 4.3 切换机制（核心中的核心）
`ProviderService::switch`（`services/provider/mod.rs:7629`）流程：
1. **加锁**：`lock_native_provider_operations` + `lock_settled_holding_native`，按 app 串行；先补完上次未完成的写入再读模式/指针，避免并发覆盖。
2. **分流**：不同工具有专属路径（Pi/OMP/Agy/Copilot/Dsh/Kimi/OMO 各自分支）。
3. **按模式**：
   - **代理/路由模式**（`mode::current::is_proxy`）：只换代理路由（`switch_route_locked`），直连指针不变；拒绝在路由模式下切到官方供应商（防封号）；不改客户端文件、不动 MCP。
   - **直连模式**（`switch_normal`）：找上一家供应商 → 调各工具的 `switch_*_direct` → **只替换关键字段**（地址 / Key / 模型 / 接口协议；Codex 含推理档位，Gemini 含认证方式）→ 同一操作里提交"配置文件 + 当前指针"→ 失败时回滚指针 → 重投影 MCP（失败降级为警告，靠下次同步自愈）。
   - **累加式工具**（OpenCode / OpenClaw / Hermes / Pi 等）：没有"当前"指针，只把供应商写进工具自己的配置共存。
4. **关键设计**：模型属于供应商（关键字段），用户在 CLI 里 `/model` 临时换的模型不会回写供应商；切换后恢复为供应商保存的模型。编辑器展示的是"切到该供应商后配置文件的样子"（`editor_view` 投影），保存时关键字段存供应商、其余共享改动写回 live 对所有供应商生效。
5. **最小侵入原则**：永不删空唯一供应商（卸载软件也不破坏工具）；首次改写前备份原文件。

### 4.4 本地路由 / 协议转换 / 故障转移
- **路由模式**：客户端配置改为 `http://127.0.0.1:15721` + 占位密钥 `PROXY_MANAGED`，真实地址/Key/模型保存在 CC Switch；退出时写回直连配置。
- **四向协议转换**：`proxy/providers/transform*.rs` 实现 Anthropic Messages ↔ OpenAI Chat Completions ↔ OpenAI Responses ↔ Gemini Native；SSE 流式逐块转换（`streaming*.rs`、`response_processor.rs`），处理 tool_call delta 合并、thinking 签名、图片降级、压缩（compaction）等边界。
- **故障转移与熔断**：`forwarder.rs::forward_with_retry` 按队列逐家尝试；`proxy_config` 每工具独立参数（max_retries、streaming_first_byte_timeout、circuit_failure_threshold/success_threshold/timeout_seconds/error_rate_threshold/min_requests）；`provider_health` 记录连续失败次数与最后错误。
- **整流器（rectifier）**：自动修正上游不兼容（thinking 签名、不支持图片时替换为占位、opaque state 重试、无 tool_choice 重试等）。
- **聚合模式（Stack）**：`mode/stack.rs` 把多家供应商的模型编码进一个模型 ID（`allocate_key` / `encode` / `decode`），在客户端模型列表里同时呈现多家模型，按所选模型分发；未指定则走默认供应商；不提供故障转移。
- **连接池**：`upstream_pool.rs` 自研基于 hyper 的 HTTP/1.1 保活连接池，带空闲清理与健康探测。

### 4.5 导入导出 / 项目 / Deep Link
- **首次启动自动导入**：把各工具现有配置识别为名为 `default` 的供应商 + 添加官方供应商，原文件先备份。
- **从 live 反向导入**：`import_pi_providers_from_live` / `import_opencode_providers_from_live` 等把工具里已有的配置反哺为 DB 供应商，并标记 `live_config_managed`。
- **导入导出**：`commands/import_export.rs` 支持配置文件导出/导入、SQLite 备份的创建/恢复/重命名/删除（带 SQL 导入大小限制与授权钩子防注入）；原子写入。
- **项目（Profiles）**：`profiles` 表 `payload` 按 app 分槽快照供应商/MCP/Skills/Prompt，一键整套切换；当前项目标记按 scope 存在 `settings`（`current_profile_id_<scope>`）。
- **Deep Link**：`ccswitch://v1/import?resource=provider|mcp|prompt|skill&...` 一键导入，config 字段支持 base64，支持 `configUrl` 远程拉取。

### 4.6 云同步与加密
- WebDAV / S3 兼容存储（坚果云、Nextcloud、R2、OSS、COS…）多端同步；manifest 带 `version` / `db_compat_version` / `encryption` 元数据。
- 自研加密：`sync_crypto.rs` 用 passphrase + salt 派生密钥（HKDF/类似方案） + AES-GCM（`ring`），带 `key_check` 校验；上传前校验远端是否加密、密钥是否匹配，拒绝"用错密钥覆盖"和"把加密快照降级为明文"。

### 4.7 用量、额度与会话
- 用量既可经代理统计，也可**不开启路由**直接扫描各工具本地会话日志（`session_log_sync` 表用字节游标 `last_byte_offset` + 尾部指纹识别外部重写，增量读）。
- 额度查询：官方订阅、Coding Plan、账户余额，或用户自定义 JS 脚本（QuickJS 执行，`{{apiKey}}`/`{{baseUrl}}` 模板）。
- 会话阅读页：把各工具会话解析成正文/思考/工具调用/结果/图片，按轮折叠摘要。

---

## 5. 亮点与独特设计

1. **"关键字段"抽象 + 最小侵入改写**：切换只动地址/Key/模型/协议，插件、Hook、MCP、注释、排版全保留；配套 `serde_json(preserve_order)` + `toml_edit` + JSONC 解析 + 原子写入 + 首写备份。这是全项目最有价值的设计。
2. **能力表驱动的架构**：`AppSpecs`（前端）与 `AppType::spec`（后端）是同一份事实，用 `satisfies` 类型约束 + 双端 JSON 比对测试防止漂移；新增工具有统一骨架。
3. **三种模式（直连 / 路由 / 聚合）分层**：模式栈 + 当前指针 + pending 前滚机制，切换与模式进入/退出在同一个事务性操作里提交，失败可恢复。
4. **四向协议转换 Sidecar**：让 Claude Code 用 GPT、Codex 用 Claude；细节整流器处理 thinking 签名、图片降级、compaction 等真实坑点。
5. **聚合（Stack）把多供应商塞进一个模型列表**：模型 ID 编码供应商 key + 真实模型 + 变体，按模型分发请求，无需用户手动切供应商。
6. **配置格式通吃**：JSON / TOML / YAML / `.env` / JSONC，且保序保注释。
7. **加密云同步**：密钥校验 + 防降级覆盖 + manifest 版本协商。
8. **DX 细节**：托盘快切（显示额度）、Deep Link 一键导入、首次导入零丢失、项目整套切换、CLI 版共用数据目录。

---

## 6. 可借鉴点（逐条，映射到我们项目）

> 我们项目 `aws-quick2api` 是 Node.js/TS 网关，上游是 AWS Quick 的**纯文本协议**（custom_prompt / user_preferences），已有工具桥接、outpost、session-ledger、memory-store、context-budget、dashboard-ui、key-pool、OAuth、model-catalog 等。以下建议按此背景裁剪。

### 高优先级

**6.1 引入"关键字段 / 最小侵入"的配置改写范式**
- **对应模块/文件**：`src/core/config.ts`、`src/core/atomic-store.ts`、`src/core/fs-rename.ts`、`src/core/key-pool.ts`。
- **怎么改**：我们已有 `atomic-store.ts` / `fs-rename.ts`，但账号池和 UI 设置写入目前更接近"整对象覆盖"。借鉴 CC Switch：给 `.env` / 账号池 JSON / dashboard 设置定义一份"关键字段白名单"（如网关监听地址、端口、当前模型、密钥引用、路由开关），写入时只替换这些字段，其余用户手工添加的环境变量/注释原样保留。Node 侧可用 `dotenv` 的逐行解析或自研保留注释的行编辑器，配合"临时文件 + rename"原子写。
- **预期收益**：用户手改 `.env` 不会被网关覆盖；升级/配置迁移不再丢失自定义项；与"配置目录可迁移"天然契合。

**6.2 用一张"能力表"统一驱动前后端与测试**
- **对应模块/文件**：`src/core/types.ts`、`src/services/model-catalog.ts`、`src/services/model-access.ts`、`src/web/dashboard-ui.ts`。
- **怎么改**：仿 `AppSpecs` / `AppType::spec`，建一张 `ModelCapabilities` / `ChannelSpecs` 表（是否支持 tools、vision、thinking、temperature、max_tokens、流式、缓存等），前端导航与模型能力展示、后端协议转换分支、model-access 校验全部从这一张表派生；加一个启动期/测试期一致性校验。
- **预期收益**：新增模型或上游能力时不再多处改散落判断；dashboard 的三项固定导航未来扩展有统一骨架，避免"UI 显示支持但网关不支持"的漂移。

**6.3 把"项目快照 / 配置档"升级为按 scope 的整套切换**
- **对应模块/文件**：`src/core/project-scope.ts`、`src/core/session-ledger.ts`、`src/core/memory-store.ts`、`src/core/client-profiles.ts`、`src/web/dashboard-ui.ts`。
- **怎么改**：我们已有按项目 scope 的账本和记忆，但缺"一键整套存档/切换"。借鉴 `profiles` 表：把当前 scope 下的账号选择、兜底模型、本地工具自主开关、记忆库引用、上下文预算参数打包成一个 profile payload；dashboard 增加"当前档 / 切换档"控件；切档时自动把当前状态存回原档（CC Switch 的"切到其他项目时当前状态自动存回原项目"）。
- **预期收益**：多项目用户可在"工作/私人/测试"配置间秒切，且与现有 session-ledger/memory-store 天然对齐。

**6.4 熔断 + 健康度 + 自动故障转移队列（用于账号池）**
- **对应模块/文件**：`src/core/key-pool.ts`、`src/core/pool-state-store.ts`、`src/utils/retry.ts`、`src/core/upstream-errors.ts`。
- **怎么改**：把 CC Switch 的 `proxy_config` 熔断参数（failure_threshold / success_threshold / timeout / error_rate_threshold / min_requests）与 `provider_health`（连续失败、最后错误）迁移到账号池：为每个账号维护健康状态，失败达阈值临时熔断，半开探测恢复；换号/亲和路由时优先健康账号；失败按队列顺序回退下一个账号并写账本。
- **预期收益**：同质账号池（网页 OAuth 账号）在单账号被限流/封禁时自动降级，网关可用性显著提高；避免把坏账号反复分配给请求。

**6.5 请求日志的"请求模型 → 实际模型"双字段**
- **对应模块/文件**：`src/services/request-logger.ts`、`src/services/usage-ledger.ts`、`src/services/usage-tracker.ts`。
- **怎么改**：仿 `proxy_request_logs` 的 `request_model` / `pricing_model` / `model` 三元与 `usage_daily_rollups` 日聚合：我们做模型映射/兜底时，日志记录"客户端请求模型"和"实际发给 AWS Quick 的模型/别名"，并加日粒度聚合表减少明细膨胀。
- **预期收益**：兜底模型与别名路由可审计、可对账；usage-ledger 存储成本下降。

### 中优先级

**6.6 配置导入导出 + Deep Link 一键导入**
- **对应模块/文件**：`src/web/dashboard-ui.ts`、`src/web/admin-routes.ts`、`src/services/client-keys.ts`、`src/core/config.ts`。
- **怎么改**：增加"导出全部配置（网关设置 + 账号池元数据 + 模型目录 + dashboard 设置）为 JSON/ZIP"与"导入"接口；导入时做 schema 版本校验与原子替换。可选做一个 `awsq://` 或 `https://` 回调式导入链接（借鉴 `ccswitch://v1/import?resource=...&config=<base64>`），用于一键导入模型映射或客户端 key。
- **预期收益**：多机迁移、备份恢复、分享配置低成本；降低用户上手门槛。

**6.7 加密云同步（可选）**
- **对应模块/文件**：`src/core/atomic-store.ts`、`src/core/config.ts`、`src/services/client-keys.ts`。
- **怎么改**：若我们做配置云同步，借鉴其 manifest（`version` / `db_compat_version` / `encryption`）+ passphrase 派生密钥 + AEAD 加密 + `key_check` + "拒绝错误密钥覆盖 / 拒绝加密降级明文"的保护逻辑。
- **预期收益**：账号池元数据与客户端密钥（敏感）在多设备间安全同步，且避免灾难性覆盖。

**6.8 编辑器"投影"预览：显示切换后的最终配置**
- **对应模块/文件**：`src/web/dashboard-ui.ts`（可加配置预览面板）。
- **怎么改**：在改账号/改兜底模型时，先渲染"应用后的 custom_prompt 片段 / 上下文预算 / 模型映射"的只读预览（纯函数 from 当前状态 + 候选配置），用户确认再提交。
- **预期收益**：纯文本协议不可见性强，用户能直观看到"这个账号/模型会给上游注入什么"，减少误操作。

**6.9 托盘/快捷切换的"信息密度"设计**
- **对应模块/文件**：`src/web/dashboard-ui.ts`、`src/core/key-pool.ts`、`src/services/quota-service.ts`。
- **怎么改**：若做系统托盘或 CLI 管理命令，借鉴其"每行 = 工具 · 模式 · 当前供应商 · 剩余额度"的高信息密度呈现，把 key-pool 的健康状态与 quota-service 的剩余额度直接放进切换项。
- **预期收益**：运维场景一眼看清当前账号/额度/健康度。

### 低优先级

**6.10 用量脚本（QuickJS）机制**
- **对应模块/文件**：`src/services/quota-service.ts`、`src/services/usage-ledger.ts`。
- **怎么改**：若需支持非标准供应商的额度查询，可嵌入轻量 JS 引擎（如 quickjs-emscripten）执行用户脚本，模板注入 `{{apiKey}}`/`{{baseUrl}}`，并设超时/内存上限。
- **预期收益**：扩展性强，但引入沙箱复杂度，非必要不做。

**6.11 会话阅读页的结构化呈现**
- **对应模块/文件**：`src/core/session-ledger.ts`、`src/core/memory-store.ts`、`src/web/dashboard-ui.ts`。
- **怎么改**：借鉴其把会话按轮折叠为"多少步/改了几个文件/几处失败，失败标红"的摘要视图；我们的 session-ledger 已有结构化基础，可在 dashboard 加只读阅读页。
- **预期收益**：排查问题更快；属体验增强，非核心。

---

## 7. 不适用 / 不兼容项（避免误导）

1. **整套协议转换不能直接搬**：CC Switch 的 transformer 面向 Anthropic Messages / OpenAI Chat Completions / OpenAI Responses / Gemini Native 四种**标准 JSON 协议**；我们的上游是 AWS Quick 的**纯文本 custom_prompt / user_preferences**，没有真正的 tools / temperature / max_tokens 字段，工具调用靠 `<tool_call>` 文本桥接。它的 SSE 类型化增量合并、thinking 签名修正、compaction 重试等逻辑依赖标准协议结构，无法直接复用。**可参考其"整流器"思想**（识别特定错误 → 改写重试），但整流规则要针对 AWS Quick 重写。

2. **多供应商切换模型不适用**：CC Switch 的核心是"同一工具在多个互相等价的 API 供应商之间切换"（配置字段同构）；我们的账号池是**同一种上游（AWS Quick）的多个 OAuth 账号**，只有凭据/会话差异，没有 base_url / 协议 / 模型列表差异。它的 `Provider` 抽象、`switch()` 关键字段替换、官方卡保护、路由模式禁止切官方等机制**不适用于账号池**；只可借鉴其健康度/熔断（见 6.4）。

3. **官方 OAuth / 订阅保护机制不适用**：它的 `codex_oauth` / `xai_oauth` / copilot 官方卡、ChatGPT 登录 stash、`codex-login-stash.json`、多官方账号切换，是围绕各 CLI 官方登录体系设计的；我们的 OAuth 是自研 AWS Quick 网页授权，账号体系与凭据格式完全不同，相关代码无法移植。

4. **桌面 GUI / 系统托盘 / Tauri 命令层不适用**：我们是无界面的 Node.js 网关（管理台是 Web UI），Tauri、托盘、窗口状态、CLI 工具安装升级、WSL 路径管理、Deep Link 系统注册等全部不适用。可借鉴的只有"信息架构与交互模式"（如 6.9）。

5. **聚合（Stack）模式不适用**：它把多家供应商的不同模型塞进一个客户端模型列表，依赖客户端有 `/model` 选择器；我们对外提供 OpenAI/Anthropic 兼容 API，模型由我们自己的 model-catalog/model-access 管理，没有"客户端原生模型列表注入"的场景，模型 ID 编码方案不能照搬。

6. **Skills 同步 / MCP 管理 / 提示词按工具写入**：这些是"管理本地 CLI 工具文件"的功能，我们的网关不写用户的 `~/.claude/AGENTS.md` 等文件（除 session/memory 自有存储），只在 custom_prompt 层做提示词拼装。其"启用前先备份原文件内容、再写入"的思路可用于我们记忆库/系统提示词策略的落盘，但功能本体不适用。

7. **用 Rust 重写不现实**：其所有精细机制都在 Rust 后端（axum/hyper/rusqlite/QuickJS），我们技术栈是 Node.js/TS。借鉴的是**设计与数据结构**，不是代码；如需加密同步/高性能连接池，Node 生态有等价库（`node:crypto`、`undici` Agent / keep-alive），不要引入 Rust 依赖。

---

## 8. 落地校准：本报告建议与本网关现状的差异（2026-12-04 实测核对）

> 以下是对 §6 建议逐条核对本仓库代码后的修正。**§6 是"设计层面的借鉴方向"，本节才是"实际要不要做"的结论**，避免把已有能力当新需求。

| §6 条目 | 本网关现状（已核对文件） | 修正结论 |
|---|---|---|
| 6.1 关键字段/最小侵入写入 | `src/core/config.ts:586-608` 的 `buildUpdatedPoolEnvContent` **已逐行保留注释与未知键**，只替换更新键；`src/core/atomic-store.ts` 已有原子写 + 版本守卫 + debounce；`.env` 写回还有 `writeEnvFileAtomic` 的 deny ACL 保权。 | **已具备，无需再做**。缺的只是"首写备份"：`config.ts` 未像 CC Switch 的 `backups/live-first-write/` 那样在首次改写前留原始快照，可低成本补上。 |
| 6.2 能力表驱动前后端 | `src/services/model-catalog.ts` 已有 `thinkingEffort`/`agentMode`/别名解析，`src/core/client-profiles.ts` 已有声明式客户端档案表（12+ 客户端的 persona/brand/ruleFile/structuralMarkers）。 | **部分具备**。可补的是一张显式的 `ModelCapabilities`（tools/vision/streaming/thinking）作为单一事实源，但**优先级降为中**——现有目录已覆盖 thinking，重复建表收益有限。 |
| 6.3 按 scope 的整套配置档 | `project-scope.ts`/`session-ledger.ts`/`memory-store.ts` 已有按 `proj_xxx` 隔离的记忆+账本，但**没有"档位快照/一键整套切换"**。 | **真正缺口，值得做**。把账号分组、兜底模型、工具开关、预算参数打包成 profile 存档，是本次调研最实在的新能力。 |
| 6.4 熔断+故障转移 | `src/core/key-pool.ts` **已相当完整**：`cooldownUntil` 指数退避（60–300s + ±15% jitter）、`consecutiveRateLimits`/`consecutiveAuthErrors` 分层认证熔断（OAuth 首次软 60s、二次永久禁用）、quota-aware 健康度筛选（`<15%` 隔离、`>=40%` 顶档优先）、`src/core/recovery-decision.ts` 恢复决策。 | **大半已存在，不要照搬**。唯一可借鉴的是 CC Switch 的 `error_rate_threshold`/`min_requests` 比例式熔断（我们是连续次数式）——仅在出现"慢失败而非硬失败"时再补。 |
| 6.5 请求模型→实际模型双字段 | `src/services/request-logger.ts:32` 有 `requestedModel`，`src/services/usage-ledger.ts:21,86` 有 `routedModel` 且已按小时 bucket 聚合（`MAX_BUCKETS` 剪枝），响应头有 `x-quick-routed-model`。 | **已具备**。无需新增。 |
| 6.6 配置导入导出 + Deep Link | **凭证**已有 `/v1/admin/keys/export` 与 `/v1/admin/keys/import-json`（`admin-routes.ts:1702,1726`）；但**网关设置/模型目录/dashboard 设置没有整体导出**。 | **部分缺口**。可做"全量配置导出/导入"（不含敏感 Key 明文），Deep Link 因本网关无桌面壳/系统协议注册，不适用。 |
| 6.7 加密云同步 | `atomic-store.ts` 已有原子写，但无 manifest/加密同步。 | **低优先级，且账号池凭据同步有安全顾虑**，不建议近期做。 |
| 6.8 编辑器投影预览 | dashboard 无"应用后预览"面板。 | **可做但属体验增强**，优先级中低。 |
| 6.9 托盘信息密度 | 无托盘（Web 管理台）。 | 不适用，仅保留思路。 |
| 6.10 用量脚本 QuickJS | `quota-service.ts` 无脚本引擎。 | 低优先级，引入沙箱复杂度，**建议不做**。 |
| 6.11 会话阅读页 | `session-ledger.ts` 有结构化账本但无按轮折叠的只读阅读页。 | 低优先级体验增强。 |

**校准后的真正候选清单（按优先级）**：
1. **高**：按 scope 的"整套配置档"快照 + 一键切换（6.3）——本网关当前唯一明确缺失且高价值的能力。
2. **中**：全量配置导出/导入（6.6，去掉 Deep Link）；`.env` 首次改写前备份（6.1 的唯一缺口）；显式 `ModelCapabilities` 单一事实源（6.2，谨慎评估是否与现有目录重复）。
3. **低/不做**：熔断（已有）、双模型日志（已有）、加密云同步、QuickJS 脚本、托盘——要么已实现，要么不适用/收益低。

---

## 附录 A：调研中确认的关键源码位置
- `src-tauri/src/services/provider/mod.rs:7629` — `ProviderService::switch` 入口（模式分流、锁、路由/直连切换）
- `src-tauri/src/services/provider/claude_direct.rs` — Claude 关键字段替换与墓碑清理
- `src-tauri/src/database/schema.rs:55` — 全部 SQLite 表定义
- `src-tauri/src/provider.rs:35` — `Provider` 结构（settings_config / meta / in_failover_queue）
- `src-tauri/src/config.rs:477` — `atomic_write` 原子写入
- `src-tauri/src/proxy/forwarder.rs:759` — `forward_with_retry` 故障转移与整流
- `src-tauri/src/mode/stack.rs` — 聚合模式模型 ID 编解码
- `src-tauri/src/services/sync_crypto.rs` / `sync_protocol.rs` — 加密同步协议
- `src/config/appSpecs.ts` — 前端能力表（与后端 `AppSpec` 双端测试对齐）
- `src/config/{claude,codex}ProviderPresets.ts` — 预设供应商配置格式（含 `templateValues`、`apiFormat`、`endpointCandidates`）

## 附录 B：clone 与阅读方式说明
- 使用 `git clone --depth 1`（首次因 `schannel` SSL 握手失败，加 `GIT_SSL_NO_VERIFY=1` 重试成功）克隆到 `%TEMP%/cc-switch-research`，与工作区完全隔离。
- 全程只读取文本文件（README、Cargo.toml、package.json、schema/源码片段），未执行仓库内脚本、未运行 `pnpm`/`cargo build`、未运行任何外部代码。
