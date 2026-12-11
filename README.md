<div align="center">

# aws-quick2api

**自托管 AWS Quick 的 OpenAI & Anthropic 双协议 API 网关**

将本人合法自有的 AWS Quick 账号适配为标准 API，开箱对接 Claude Code / Codex CLI / Cursor / Cherry Studio，支持 Sonnet 5.5 与实验性 Opus 5.5 任务流通道，自带 Web 管理台。

[![Release](https://img.shields.io/github/v/release/kuk-888/aws-quick2api?display_name=tag&sort=semver&style=flat-square)](https://github.com/kuk-888/aws-quick2api/releases)
[![GHCR](https://img.shields.io/badge/GHCR-aws--quick2api-2496ED?logo=docker&logoColor=white&style=flat-square)](https://github.com/kuk-888/aws-quick2api/pkgs/container/aws-quick2api)
[![Community: LINUX DO](https://img.shields.io/badge/Community-LINUX%20DO-1f2937?style=flat-square)](https://linux.do)
[![Telegram](https://img.shields.io/badge/Telegram-%E4%BA%A4%E6%B5%81%E7%BE%A4-26A5E4?logo=telegram&logoColor=white&style=flat-square)](https://t.me/+-2B2GA8qESpjYWZl)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](./LICENSE)

简体中文 · **[English](./README_EN.md)**

[主要特性](#主要特性) · [界面预览](#界面预览) · [快速开始](#快速开始) · [凭证导入](#凭证导入教程) · [模型路由](#模型映射与实测路由参考) · [环境变量](#环境变量)

</div>

<br>

> [!IMPORTANT]
> **合规提示**：本项目为独立第三方开源协议适配与自托管学习工具，与 AWS / Anthropic 无官方关联；不提供任何账号或凭据，仅限使用本人合法自有账号并遵守上游服务条款，严禁用于商业中转或转售（完整条款见文末 [合规与免责声明](#合规与免责声明)）。

> [!TIP]
> **交流群 & 反馈**：加入 [**Telegram 官方交流群**](https://t.me/+-2B2GA8qESpjYWZl) 获取更新通知与部署交流，或提交 [**GitHub Issue**](https://github.com/kuk-888/aws-quick2api/issues)。

---

## 主要特性

| 核心能力 | 说明 |
| :--- | :--- |
| **双协议 API 兼容** | 同时提供 OpenAI（Chat / Responses）与 Anthropic（Messages）标准接口，支持流式输出、工具调用、深度思考、联网搜索与多图 / PDF 解析。 |
| **Bedrock 原生端点** | 额外提供 Amazon Bedrock `Converse` / `ConverseStream` 与 `InvokeModel` 端点（`AnthropicBedrock`、Claude Code Bedrock 模式、boto3 / AWS SDK 均可直连），原生 `toolUse` / `toolResult` 往返与标准事件流，兼容 SigV4 / Bearer 鉴权。 |
| **主流编程客户端即插即用** | 原生适配 **Claude Code、Codex CLI、Cursor、Windsurf、Cline、Roo / Kilo Code、Cherry Studio** 等 11+ 款客户端，稳定支持大上下文与大规模 MCP 工具集。 |
| **多档位与实验性 Opus 5.5** | 支持 `quick-fast` / `quick-balanced` / `quick-smart` 档位（日常编码推荐 `quick-balanced`），内置可选开启的**实验性 Opus 5.5 任务流通道（`quick-opus55`）**与思考强度调节。 |
| **免装客户端 · 网页授权** | Docker 一行部署，管理台内置 **2 步网页 OAuth 授权**（90 天自动续期），同步支持浏览器 Cookie 导入与 JSON 批量备份恢复。 |
| **无痕隐私与秒级热续传** | 默认无痕模式不留云端历史；长连接增量复用让多轮首字低至 **1.2–3.2 秒**，支持超长上下文自动带外上传与多账号故障无感切号。 |
| **多租户隔离与 Web 管理台** | 自带中英双语管理台（`/dashboard`），支持账号池分组调度、单号独立代理、子密钥权限/并发管控、云沙盒默认拦截、账号 PII 流式脱敏与**网页一键无损热更新**。 |

<br>

<details>
<summary>展开查看进阶技术细节与完整端点列表（给开发者与高阶运维）</summary>

- **完整标准端点**：OpenAI（`/v1/chat/completions`、`/v1/responses`、`/v1/models`）与 Anthropic（`/v1/messages`、`/v1/messages/count_tokens`），支持标准 `stop` / `stop_sequences` 流式停用词即时截断与 Base64 / SSRF 校验远端图片输入。
- **Amazon Bedrock `Converse` / `ConverseStream` 原生端点**：额外提供 `POST /model/{modelId}/converse` 与 `/model/{modelId}/converse-stream`（也接受 `/v1/model/...` 前缀），把 Bedrock 的 `toolConfig` / `toolUse` / `toolResult`、`inferenceConfig`、`system` 块与 OpenAI / Anthropic 的工具调用统一映射到同一条上游管道：`toolUse`/`toolResult` 原生往返、流式输出走标准 `application/vnd.amazon.eventstream` 二进制帧（CRC 校验帧、`messageStart`→`contentBlockStart`/`Delta`/`Stop`→`messageStop`→`metadata`），错误按 Bedrock 语义返回（`x-amzn-errortype` + `{"message": ...}`）。`modelId` 会自动剥离 `us.`/`anthropic.` 等区域与厂商前缀以及 `-v1:0` 后缀。
- **Amazon Bedrock `InvokeModel` 原生端点**：同时提供 `POST /model/{modelId}/invoke` 与 `/model/{modelId}/invoke-with-response-stream` —— 这是 `AnthropicBedrock` 客户端与 Claude Code Bedrock 模式实际走的路径。请求体即 Anthropic Messages JSON（自动补 `model`、剥离 Bedrock 专有的 `anthropic_version` 标记），非流式直接返回 Anthropic `message` 对象，流式返回 Bedrock 标准的 base64 `chunk` 事件流，客户端按 SSE 重组即可。工具调用、`tool_result`、思考块与 stop reason **完全零转换**。
- **AWS 客户端原生鉴权**：三个 Bedrock 端点与 OpenAI / Anthropic 端点共用一套鉴权，同时接受 `Authorization: Bearer`（即 `AWS_BEARER_TOKEN_BEDROCK`）、SigV4 签名请求头（取 `Credential=` 的 access key 作为网关密钥）与 `x-api-key`。签名本身不校验——网关只把 access key 当作自己的密钥比对，因此标准 boto3 / `@aws-sdk/client-bedrock-runtime` 客户端仅需把 `endpoint_url` 指向网关即可直连，不必改造签名逻辑。
- **超长上下文与极端工具集工程优化**：单帧安全上限 `59.6 KB`（系统 + 工具桥接内联槽位 `44 KB`），配合 8 档分级 Schema 压缩与动态线层字节预算，稳定承载 Claude Code `2.1.x`、`ToolSearch` 延迟加载、`100–350+` 个 MCP 工具、196 KB Auto-Mode 分类器及 Codex CLI `apply_patch`；OAuth 账号超长上下文自动走原生带外 `.txt` 上传并并行推测拨号 WS；流式大请求自动预发心跳避免 Cloudflare `524` 超时。
- **跨客户端兼容与防误拦截策略**：通过声明式档案库原生适配 11 款 IDE/CLI（含 DeepSeek Harness、Antigravity / Gemini / GitHub Copilot、MiMo 等），内置流式/非流式工具名无歧义大小写归一、RFC-8259 非法反斜杠与 Windows 路径转义修复、AWS Quick 私有 `<decision>`/`<artifact>` XML 转 Markdown 净化器、白名单式重型 IDE 提示词瘦身（`SANITIZE_CLIENT_SYSTEM_PROMPT=whitelist`）、自动绑定 `Coding Assistant` 自定义 Agent 及云工具劫持透明冷重试。
- **多账号高可用调度与代理栈**：支持余量感知（`quota-aware`：保护 `<15%` 残血号、优先均摊并发并按组独立轮询）、最少并发（`least-busy`）与轮询（`round-robin`），遇 401/429/502/503/529 自动短退避无缝切号；零依赖单号独立代理支持 `http://`、`https://`、`socks5://`、`socks5h://` 及常见简写，自动遵循全局代理与 `NO_PROXY`。
- **企业级安全防线（默认开启）**：默认 `ALLOW_CLOUD_SANDBOX_TOOLS=false` 拦截上游云端沙盒越权访问并按当前线程严格白名单校验附件路径；按 `子密钥 + IP 哈希 + 上下文标签` 隔离热会话与 WS 帧；内置按槽位动态对齐的上游账号 PII 流式脱敏器（覆盖正文、思考链与工具参数）；支持高熵子 Key 免受同 IP 撞库连坐与反代真实 IP 策略（`TRUST_PROXY`）。
- **拦截提示附撤回办法与 ZCode 清理范围**：内容审核拦截说明末尾按 `User-Agent` 附上「撤回被拦截消息」的办法（识别出 Claude Code、Codex 时给各自写法，其它客户端给不含具体命令的通用提示；撤回只让之后的请求不再带上这条消息，不能让被拦截的文本通过检查）。文件级会话自动清理仅限 ZCode，识别只看 `User-Agent`（自报，不是身份认证），不会对其它客户端的会话文件做任何删除或写入。详见 [`docs/operations.md`](./docs/operations.md)。

</details>

---

## 界面预览

![总览监控](./docs/screenshots/overview.png)

<details>
<summary>展开查看更多管理台页面（凭证与额度池 / 网关子密钥 / 模型权限 / 路由与无痕策略）</summary>

#### 凭证与额度池
![凭证与额度池](./docs/screenshots/credentials.png)

#### 网关子密钥与快捷接入
![网关子密钥](./docs/screenshots/subkeys.png)

#### 模型权限管理
![模型权限管理](./docs/screenshots/models.png)

#### 路由、亲和与无痕策略
![路由与亲和策略](./docs/screenshots/routing.png)

</details>

---

## 快速开始

### 方式一：Docker Compose 一键运行（推荐 · 支持 amd64 / arm64）

```bash
git clone https://github.com/kuk-888/aws-quick2api.git
cd aws-quick2api
cp .env.example .env
docker compose up -d
```

> 默认拉取官方双架构镜像 `ghcr.io/kuk-888/aws-quick2api:latest`（公网部署请先在 `.env` 中设置强随机 `ADMIN_PASSWORD`）。

### 方式二：Node.js 本地源码运行（需 Node.js `>= 22.13.0`）

```bash
git clone https://github.com/kuk-888/aws-quick2api.git
cd aws-quick2api
npm install
cp .env.example .env
npm start
```

### 启动后 3 步完成接入

1. **导入账号**：浏览器打开管理台 `http://127.0.0.1:3456/dashboard`，按引导设好密码后，点击 **「+ 添加凭证」** 完成网页 2 步 OAuth 授权。
2. **复制密钥**：在左侧 **「网关子密钥」** 复制首次自动生成的 `sk-aq-...` 密钥。
3. **填入客户端**：在 Claude Code / Codex CLI / Cursor / Cherry Studio 中填好对应地址与密钥即可开始使用：

| 接口用途 | 地址 |
| :--- | :--- |
| **Web 管理台** | `http://127.0.0.1:3456/dashboard` |
| **OpenAI 协议客户端（Base URL）** | `http://127.0.0.1:3456/v1` |
| **Anthropic / Claude Code（Base URL）** | `http://127.0.0.1:3456` |
| **Bedrock 客户端（`endpoint_url`）** | `http://127.0.0.1:3456`（`POST /model/{modelId}/converse[-stream]` 与 `/model/{modelId}/invoke[-with-response-stream]`，`region` 可随意填写） |

<br>

<details>
<summary>展开查看 Claude Code / Codex CLI 3 行快捷接入配置（复制即用）</summary>

**Claude Code（终端直接粘贴）**：

```bash
export ANTHROPIC_BASE_URL="http://127.0.0.1:3456"
export ANTHROPIC_AUTH_TOKEN="<替换为你的 sk-aq-... 子密钥>"
claude --model quick-balanced
```

**Codex CLI（写入 `~/.codex/config.toml` 后在终端导出密钥）**：

```toml
model_provider = "aws_quick"
model = "quick-balanced"

[model_providers.aws_quick]
name = "AWS Quick Gateway"
base_url = "http://127.0.0.1:3456/v1"
env_key = "OPENAI_API_KEY"
wire_api = "responses"
```

```bash
export OPENAI_API_KEY="<替换为你的 sk-aq-... 子密钥>"
codex
```

</details>

<details>
<summary>展开查看升级与网页一键热更新说明（零数据丢失）</summary>

所有运行态数据均独立保存在 `./data/`（凭证池 `pool-state.json` 并异步镜像回 `.env`、子密钥 `gateway-keys.json`、模型开关、用量账本与纯元数据日志），升级或重建容器均不会丢失账号与配置：

- **网页一键热更新（Docker & 源码通用，无需 `docker.sock`）**：点击管理台右上角版本胶囊 → **「一键更新并重启」**，内置 `SHA256SUMS.txt` 校验、原生依赖指纹 `depsHash` 保护、启动崩溃 5 秒自动回滚与手动一键回滚（仅当大版本变动 `sharp`/`ws` 等底层依赖时会自动引导终端升级）。
- **Docker 终端升级**：保留 `./.env` 和 `./data`，执行 `docker compose pull && docker compose up -d`。
- **源码终端升级**：保留 `.env` 和 `data/`，执行 `git pull && npm ci && npm run build` 后重启（推荐 `npm start` 或 `node dist/src/bootstrap.js`）。
- **本地自构建镜像**：在 `docker-compose.yml` 中注释 `image:` 并取消注释 `build: .`，执行 `docker compose up -d --build`。
- **从 `<= v0.1.15` 升级 Docker 一次性迁移**：`v0.1.16+` 已切换非 root 用户（UID/GID `1000:1000`），升级前执行一次 `chown -R 1000:1000 data .env`。

</details>

---

## 凭证导入教程

登录管理台（`http://127.0.0.1:3456/dashboard`）点击右上角 **「+ 添加凭证」**，提供两种接入方式：

### 方式一：网页 OAuth 授权（推荐 · 90 天自动续期）

无需安装官方桌面端，按弹窗内 2 步向导操作即可（自动发现多区域租户并提取邮箱与姓名）：
1. 点击 **「复制第 1 步链接（识别账号）」**，在已登录 AWS Quick 的浏览器打开；跳转 `localhost:18080/callback?...` 后复制地址栏完整 URL 粘回输入框；
2. 打开第 2 步授权链接并点击 **Allow access**，将回调 URL 粘回即可入池。

![OAuth 2 步授权向导](./docs/screenshots/oauth-wizard.png)

### 方式二：浏览器 Cookie 导入（短期备用）

在已登录 `quick.aws.com` 的浏览器按 `F12` → **Network** → 右键任意 `quick.aws.com` 请求选择 **Copy → Copy as cURL**，粘贴到 **「Cookie 导入」** 页签提交即可（支持按单号绑定独立代理）：

| 第 1 步：Copy as cURL | 第 2 步：粘贴并导入 |
| :---: | :---: |
| ![浏览器 Copy as cURL](./docs/screenshots/cookie-step1-curl.png) | ![粘贴 cURL 完成导入](./docs/screenshots/cookie-step2-import.png) |

---

## 模型映射与实测路由参考

| 模型 ID | 档位 | 默认思考 | 实测大概率路由 | 推荐场景 |
| :--- | :--- | :--- | :--- | :--- |
| `quick-fast` | `fast` | `off` | `claude-haiku-5-5` | 轻量极速、日常问答与高并发 |
| **`quick-balanced`** | `balanced` | `off` | `claude-sonnet-5-5` | **主力推荐**：Claude Code / IDE 日常编码与工具调用最稳默认 |
| `quick-balanced-think` | `balanced` | `medium` | `claude-sonnet-5-5` | 日常编码 + 深度思考 |
| `quick-smart` | `smart` | `off` | `claude-sonnet-5`（试用号默认）/ `opus-5-5`（视订阅） | 复杂推理与架构设计（试用号现默认降级至 `sonnet-5`，日常主力仍推荐 `quick-balanced`） |
| `quick-smart-think` | `smart` | `high` | `claude-sonnet-5`（试用号默认）/ `opus-5-5`（视订阅） | 复杂推理 + 高强度深度思考 |
| `quick-advanced` | `advanced` | `high` | 视账号订阅权限 | 高级工作流（无权限时可在管理台隐藏） |
| **`quick-opus55`** | `smart`（任务流） | `high`（默认；思考不可关闭，显式关闭时下限 `low`，可用 `effort=low/medium/high/max` 调节） | `claude-opus-5-5`（视上游策略） | **实验特性（默认关闭）**：试用号想用 Opus 5.5 可在管理台热启或设 `TASK_LANE_ENABLED=true`，详见 [task-lane-opus55.md](./docs/task-lane-opus55.md) |

> **选型速览**：
> - **新手首选 `quick-balanced`**：默认路由更新一代的 `claude-sonnet-5-5`，工具调用兼容性最好、响应快，适合作为 Claude Code / Codex / Cursor 日常主力模型。
> - **试用账号想用 Opus 5.5**：目前试用账号的 `smart` 档位已默认降级至 `claude-sonnet-5`；如需尝试 `claude-opus-5-5`，可在 Web 管理台「路由与策略」一键热启实验性 `quick-opus55` 通道（具体可用性与底层模型以 AWS 上游策略为准）。
> - **路由由上游决定**：实际落到的底层模型完全由 AWS Quick 服务端根据档位与自有账号订阅动态分配，开启思考时会在思考块首行与后台日志实时展示观测到的底层模型。
> - **裸名与档位名的差异**：裸名（如 `claude-sonnet-5-5`、`quick-balanced`、`quick-smart`）默认 `effort=off`，与原生 API 一致，不带 thinking 参数就不思考，思考量为 0 属于预期行为；要开启推理请用 `-think` 变体（`quick-balanced-think` / `quick-smart-think`）、`-high` / `-max` 后缀，或在请求里传 `reasoning_effort` / `output_config.effort` / `thinking`。`quick-opus55` 例外：默认 `high`，思考不可完全关闭。`/v1/models` 的模型描述里也写了同样的说明。
> - **`claude-opus-5-5` 裸名 / `-high` / `-max` 的差异**（需开启 `quick-opus55` 任务流通道）：裸名默认 `effort=high`，思考不可完全关闭（显式关闭时下限 `low`）；`-high` 显式固定 `high`，不会被客户端默认的 `thinking: adaptive` 或 `budget_tokens` 降级；`-max` 固定 `max` 并追加深度推理指令。实测（2026-12-09，每格 4 次，另加 1 轮真实请求复核）：上游思考量不随 effort 缩放，三者在 count 题上的思考量都在 6600 到 8100 字之间，logic / bug 题 `-high` 与 `-max` 均 4/4，count 题答案只在 418 与 419 之间摆动（指令开启时 high 0/4、max 1/4，指令关闭时 high 3/4、max 1/4），差距在样本噪声内。结论：`-max` 没有可测的智力提升，日常用裸名或 `-high` 即可；`-max` 的额外指令还可能触发上游内容过滤，网关会在被拒时去掉指令重试一次。

<br>

<details>
<summary>展开查看模型别名兼容、思考强度覆盖与观测响应头（进阶参考）</summary>

- **客户端模型别名自动兼容**：可直接填写常见 Claude 模型名（`claude-sonnet-4-6`、`claude-opus-4-6`、`claude-fable-5-2` / `fable` 等）、Codex CLI 模型名（`gpt-5-codex`、`gpt-5.1/5.2/5.3-codex*`、`codex-latest` 映射 `quick-smart`；`codex-mini*` 映射 `quick-fast`）以及括号说明写法（如 `quick-balanced(Sonnet)`、`quick-smart(max)`）。
- **按请求调节思考强度**：支持通过 `reasoning_effort`、`reasoning.effort`、`thinking.enabled`、`output_config.effort`、`enable_thinking`、`-max` 后缀或方括号语法（`quick-smart[effort=max]`）透传 `off` / `low` / `medium` / `high` / `max`。
- **路由观测方式**：默认 `SHOW_ROUTED_MODEL_IN_THINKING=true` 时，开启思考的轮次首行显示 `routed=` / `routed≈`（纯文本 `effort=off` 不注入伪思考块）；所有请求均返回 `x-quick-mode`、`x-quick-effort` 与 `x-quick-routed-model`（已观测槽位）响应头、OpenAI `system_fingerprint` 与控制台日志，管理台支持 `true` / `always` / `false` 热切换。

</details>

---

## 环境变量

完整模板见 [.env.example](./.env.example)。新手仅需关注下面 **5 项常用配置**（多数选项支持在管理台热改）：

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `HOST` / `PORT` | `127.0.0.1` / `3456` | 监听地址与端口（Docker 内为 `0.0.0.0`） |
| `ADMIN_PASSWORD` | - | 管理台登录密码（**公网部署必填**；留空时仅允许本机 `127.0.0.1` 首次初始化） |
| `GATEWAY_TOKEN` | - | 可选的首次引导 API 密钥（留空会自动生成随机 `sk-aq-...`，到管理台复制即可；占位值会被拒绝启动） |
| `INCOGNITO` | `true` | 原生无痕模式（不留云端历史，管理台可热切换）；个人独享高并发可设为 `false` 以支持断连云端续传 |
| `TASK_LANE_ENABLED` | `false` | 开启实验性 Opus 5.5 任务流通道（`quick-opus55`，管理台可热切换）；详见 [task-lane-opus55.md](./docs/task-lane-opus55.md) |

<br>

<details>
<summary>展开查看全部进阶、代理与安全环境变量</summary>

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `ENABLE_DASHBOARD` | `true` | 是否启用 Web 管理台（`false` 关闭全部管理台路由） |
| `QUICK_TOKENS` | `local-outpost` | 上游凭证（推荐启动后直接在管理台通过网页 OAuth / Cookie 添加） |
| `DISABLED_MODELS` | - | 需隐藏的模型 ID，逗号分隔（如无 Advanced 权限可填 `quick-advanced`） |
| `WEB_SEARCH_ENABLED` | `true` | 开启 AWS Quick 原生联网搜索 |
| `SHOW_ROUTED_MODEL_IN_THINKING` | `true` | 思考块首行路由展示模式（`true` 仅思考轮显示 / `always` 全显 / `false` 关闭，管理台可热切换） |
| `SANITIZE_CLIENT_SYSTEM_PROMPT` | `whitelist` | IDE 系统提示词策略（管理台可热切换）：`whitelist`（默认，纯聊天原样保留，仅提取 11 款重型 IDE 规则文件与工作目录降拒答）、`false`（最小改动）、`strip`（纯净模式） |
| `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` | - | 全局默认出口代理（遵循含 IPv6/通配符的 `NO_PROXY`；单账号独立 HTTP/SOCKS5 代理可在管理台覆盖） |
| `ALLOW_CLOUD_SANDBOX_TOOLS` | `false` | 默认禁用上游云端沙盒工具防止多租户跨会话越权（仅在单人私有部署有明确需求时开启） |
| `REDACT_UPSTREAM_ACCOUNT_PII` | `true` | 默认开启按槽位动态对齐的上游账号隐私流式脱敏（防输出泄露上游账号邮箱/特征名/12 位 ID） |
| `TRUST_PROXY` | `loopback` | 反代真实 IP 信任策略：`loopback` / `private` / `cloudflare` / `all` / `off` 或自定义反代 IP/CIDR |
| `MAX_INFLIGHT_PER_KEY` / `RATE_LIMIT_COOLDOWN_MAX_MS` | `4` / `300000` | 单账号最大在途并发（`1–16`）与 429 限流退避封顶时长（毫秒，默认 5 分钟） |
| `WARM_SESSION_TTL_MS` / `PARKED_WS_IDLE_TTL_MS` / `MAX_WARM_SESSIONS` | `3600000` / `3600000` / `256` | 单 WS 16 路热会话复用缓存与保活时长（直连 OAuth 60 分钟；走代理或 Cookie 自动封顶 25 分钟） |
| `TASK_LANE_STATEFUL` / `TASK_LANE_AUTO_CLEANUP` / `TASK_LANE_ANCHOR_NAME` | `true` / `true` / `q2a-opus-anchor` | 实验性 `quick-opus55` 状态与清理策略（**注意：开启自动清理会同步清空该账号在官方端的云端回收站**） |
| `GATEWAY_POWERSHELL_ENABLED` / `GATEWAY_POWERSHELL_TIMEOUT_MS` | `true` / `120000` | 网关内置 `run_powershell` 工具，仅在 Windows 网关主机上生效：由网关在本机执行模型发出的 PowerShell 命令并把真实输出回灌给模型（输出做密钥脱敏，单条输出上限 16000 字符）。**注意：该工具不拦截任何命令，持有网关令牌的客户端即可在网关主机上执行任意命令**，不希望开放时设为 `false`。超时为单条命令的执行时限（毫秒，默认 `120000`，下限 `1000`），超时会结束整个进程树 |
| `GATEWAY_PYTHON_ENABLED` / `GATEWAY_PYTHON_BIN` / `GATEWAY_PYTHON_TIMEOUT_MS` | `true` / `python`(`win32`) 或 `python3` / `120000` | 网关内置本地 `run_python`：上游云端沙盒 `run_python` 因多租户隔离被拦截后，改由网关在**本机**执行模型发出的 Python 片段并把真实输出回灌给模型（输出脱敏且单条上限 16000 字符，超时杀整个进程树）。工作目录按调用方租户 scope 的 SHA-256 前 16 位隔离（`%TEMP%/aq2a-python/<hash>`），跨调用保留以便「先写文件后读回」，但**不同网关密钥/租户之间互不可见**。探测不到解释器时自动不声明该工具；`GATEWAY_PYTHON_ENABLED=false` 关闭。**注意：片段本身不做沙箱限制（不限制文件系统与网络访问），持有网关令牌的客户端即可在网关主机上执行任意 Python**，仅应在可信单租户部署中开启 |
| `CONTENT_FILTER_RECOVERY` / `CLOUD_SANDBOX_PLAIN_CHAT_RETRIES` | `false` / `2` | 内容过滤与拒答自动绕行：`CONTENT_FILTER_RECOVERY=true` 时，概率性 `content_filter` 先在同一账号重试（`stochastic_filter_retry`），再换号（`stochastic_filter_failover`，换号次数上限见下文 `CONTENT_FILTER_MAX_FAILOVERS`）；确定性 guardrail 与 DLP 策略拒绝永不重试。被拒绝的请求若带有网关自己追加的推理指令（`-max` 与 task-lane 各档位），会先去掉这段指令、保持同一模型与思考档位在同一账号重试一次（`directive_strip_retry`）；该步骤不受 `CONTENT_FILTER_RECOVERY` 控制，之后同一轮的换号重试也不再追加该指令，请求本身没带网关指令时不会多发一次上游调用。`CLOUD_SANDBOX_PLAIN_CHAT_RETRIES` 控制上游误用被拦截的云端沙盒工具后的重试次数（默认 2，上限 3，`0` 关闭），纯聊天与带客户端工具两条路径共用该预算。预算耗尽后若尚未向客户端输出文本，网关默认返回带 `[gateway]` 前缀的说明文字和正常结束帧，而不是 403 `cloud_tool_blocked`，避免打断客户端的任务循环（`CLOUD_TOOL_BLOCK_SOFT_FAIL=false` 恢复 403；路径越权与已输出文本之后的拦截仍返回 403）。`CONTENT_FILTER_MAX_FAILOVERS`（默认 8，范围 0 到 10，`0` 不换号）控制概率性 `content_filter` 最多换到几个其他账号，用完后才以 400 `content_filter` 返回；每多一次换号都会增加上游延迟。云端沙盒工具被拦且同号重试用完后，网关先换 `CLOUD_TOOL_BLOCK_FAILOVERS`（默认 1）个新账号再软降级。账号过滤了请求、而其他账号答了，才计入该账号的过滤记分，连续 `SLOT_FILTER_STRIKE_THRESHOLD`（默认 3，`0` 关闭）次后冷却 `SLOT_FILTER_COOLDOWN_MS`（默认 60000）毫秒，不会自动停用账号 |
| `CLOUD_TOOL_HIJACK_FAILOVERS` | `1` | 上游反复调用云端工具（`cloud_tool_hijack`）、同号重试用完后，先换到未试过的账号再试，而不是直接抛 502；范围 0 到 3，`0` 关闭。劫持重试时会去掉网关追加的 effort 指令（模型与思考档位不变） |
| `AWS_QUICK_LOCALE` / `AWS_QUICK_APP_VERSION` | `en-US` / `1.2.4759` | 上行区域语言与客户端版本号请求头覆盖 |
| `UPDATE_CHECK_REPO` / `DISABLE_SELF_UPDATE` | `kuk-888/aws-quick2api` / `false` | 管理台新版本检查仓库（`off` 关闭）与是否彻底禁用网页一键热更新 |

</details>

---

## 架构简图

```mermaid
flowchart LR
  C["OpenAI / Anthropic 客户端<br/>Claude Code / Cursor / Cherry Studio / Cline"] -->|"HTTP / SSE"| G
  subgraph G["aws-quick2api (Node.js + TypeScript)"]
    A["鉴权与子密钥"] --> P["协议层<br/>OpenAI & Anthropic"]
    P --> E["执行引擎"]
    W["Web 管理台 (/dashboard)"] -.-> A
  end
  E -->|"本地会话（可选）"| O["Amazon Quick (macOS)"]
  E -->|"HTTPS / WSS（支持独立代理）"| Q["AWS Quick Cloud"]
```

---

## 已知限制

- **采样参数（`temperature` / `top_p` / `max_tokens` / `seed`）**：上游不强制执行；网关兼容接收并通过响应头声明。
- **结构化 JSON 与 `n > 1`**：已三协议软桥接结构化 JSON 输出；`n > 1` 暂不支持并返回 `400`。
- **附件支持**：单轮支持最多 10 张图片（PNG/JPG/WebP/GIF）与 5 份 PDF/文档（单文件上限 10 MB，OAuth / Cookie 走高清原生带外上传）；暂不支持音频。
- **思考深度上限**：上游任务流的思考量不随 effort 缩放，`budget_tokens` 的大小和网关追加的 effort 指令长短都不会让它思考得更深；过长的 `-max` 指令反而可能触发上游内容过滤，网关会在被拒时去掉这段指令重试一次（`directive_strip_retry`）。
- **非对话接口**：不支持 Embeddings、文生图、TTS 与 Whisper。

---

## 社区

- 问题反馈与功能建议欢迎提交 [GitHub Issues](https://github.com/kuk-888/aws-quick2api/issues)。
- 交流与使用反馈欢迎加入 [Telegram 交流群](https://t.me/+-2B2GA8qESpjYWZl)。
- 感谢 [LINUX DO](https://linux.do) 社区提供开放、友善的技术交流平台。

---

## 合规与免责声明

本项目为独立第三方开源工具，定位为 **OpenAI / Anthropic 协议适配与 WebSocket / EventStream 网关技术研究及个人自托管工具**，与 Amazon Web Services (AWS) 及 Anthropic 无任何官方关联、授权或背书。本仓库不提供任何账号、凭据或官方闭源二进制资产，亦不保证上游可用性或底层模型路由（实际路由模型与配额完全取决于自有账号订阅及上游策略）。请务必仅使用本人合法自有账号并严格遵守上游服务条款，严禁用于商业中转、转售、批量注册或任何违规用途，使用者须自行承担全部合规与法律责任。

## License

[MIT](./LICENSE)
