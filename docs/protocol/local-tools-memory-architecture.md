# 网关本地闭环架构（账号只走流量）

## 目标

- OAuth 网页账号只提供上游流量与配额，不承载上下文、工作区路径或工具执行状态。
- 本地项目路径（例如 `C:\work\666`）在网关注册后，对所有账号使用同一份本地工具与记忆配置。
- 上游模型受限、看不到某个路径或无法完成工具时，网关用本地工具闭环与可选辅助模型继续完成请求。
- ZCode 继续走标准 OpenAI / Anthropic 协议，不需要官方桌面客户端，也不需要改账号体系。

## 组件

| 组件 | 位置 | 作用 |
|---|---|---|
| 会话账本 | `src/core/session-ledger.ts` | 持久化每轮 transcript，换号/重启后重放上下文 |
| 本地记忆库 | `src/core/memory-store.ts` | 保存显式“记住 …”事实，按 `turn.scope` 隔离，落盘 `memory-store.json` |
| 项目作用域 | `src/core/project-scope.ts` | 请求命中显式项目 root 时，把 scope 切为 `clientKey:projectId`，让 `666` 项目拥有独立记忆 |
| outpost 工具客户端 | `src/aws-quick/outpost-client.ts` | `GET /local/list_tools`、`POST /local/invoke_tool`、`allowed_folders`，Bearer 用本地 instanceToken |
| 工具桥接 | `src/core/tool-bridge.ts` | 把工具 schema 序列化进 `custom_prompt`，并维护流式 `<tool_call>` 白名单 |
| 本地工具闭环 | `src/core/local-tool-loop.ts` | 模型只输出 outpost 工具时，网关执行并把 `[TOOL_RESULT]` 回灌，不下发未知工具名给 ZCode |
| 工作区同步核心 | `src/core/workspace-sync.ts` | 从显式 roots 收集安全文本文件清单，逐账号上传；默认黑名单覆盖凭据/浏览器数据/依赖目录 |
| 辅助模型 | `src/core/aux-model.ts` | 上游失败/受限时调用 OpenAI-compatible 本地模型兜底（默认关闭） |

## 关键环境变量

```bash
# 本地工具：让模型看到 41 个 outpost 工具 schema
OUTPOST_LOCAL_TOOLS_ENABLED=false
# 网关代执行这些工具并回灌结果
OUTPOST_LOCAL_TOOLS_EXECUTE=false

# 显式项目根目录（JSON 数组）；只同步这些目录，绝不默认扫描 C 盘
WORKSPACE_SYNC_ENABLED=false
WORKSPACE_SYNC_ROOTS_JSON='[{"label":"666","absPath":"C:\\work\\666"}]'

# 辅助模型（OpenAI-compatible chat/completions）
AUX_MODEL_ENABLED=false
AUX_MODEL_BASE_URL=http://127.0.0.1:11434/v1
AUX_MODEL_ID=aux-local
```

## 数据流

```text
ZCode -> gateway (/v1/messages or /v1/chat/completions)
  -> 解析请求，确定 scope（client key + 可选项目 id）
  -> 读取本地记忆块 + 账本重放，注入 fullTranscriptText
  -> 选号：只看流量/配额/熔断，不再固定绑定账号
  -> AWS Quick 上游账号只负责推理流量
  -> 模型输出：
       - 普通文本              -> 直接回 ZCode
       - ZCode 已有工具        -> 按原协议回 ZCode 执行
       - outpost 本地工具      -> 网关 invoke_tool -> [TOOL_RESULT] 回灌 -> 下一轮
  -> 上游失败/受限（可选）    -> 辅助模型继续生成或发起本地工具调用
  -> 最终事件经 OpenAI/Anthropic 协议适配返回
```

## 安全边界

- 账号池仍是 OAuth 网页账号，不切官方桌面账号；不依赖 AWS Quick 云端把 outpost 认成已连接设备。
- `WORKSPACE_SYNC_ROOTS_JSON` 必须显式配置，禁止盘符根/文件系统根；workspace-sync 跳过 symlink、凭据、`.env*`、浏览器数据、`node_modules`、`.git`、二进制和大文件。
- outpost 执行失败的错误经脱敏，不透传 Bearer token、绝对路径或账号凭据。
- 本地工具的 41 个工具已真机实测（`list_tools` 200 / `allowed_folders` 200 / `folder_list` 200），但默认关闭，避免未安装 agent 时影响普通请求。
- 默认不改变正常上游成功路径：所有新增闭环都是 opt-in。

## 当前验证

- 真机 outpost：`list_tools_http=200`、`tool_count=41`、`invoke_tool_http=200`、`invoke_success=true`。
- 自动化：`npm test` 全量通过（新增记忆库、换号、outpost 客户端、工具桥接、本地工具闭环、工作区同步、项目作用域测试均包含在内）。
