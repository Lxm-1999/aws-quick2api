# 网关本地闭环架构（账号只走流量）

## 目标

- OAuth 网页账号只提供上游流量与配额，不承载上下文、工作区路径或工具执行状态。
- 本地项目路径（例如 `C:\work\666`）在网关注册后，对所有账号使用同一份会话锚点与本地工具配置。
- ZCode 继续走标准 OpenAI / Anthropic 协议，不需要官方桌面客户端，也不需要改账号体系。

## 组件

| 组件 | 位置 | 作用 |
|---|---|---|
| 会话账本 | `src/core/session-ledger.ts` | 持久化每轮 transcript，换号/重启后重放上下文 |
| 项目作用域 | `src/core/project-scope.ts` | 请求命中显式项目 root 或从系统提示识别出 cwd 时，把 scope 切为 `clientKey:proj_xxx`，让同一项目的会话拥有稳定的账本锚点；`proj_xxx` 是路径 hash，不暴露绝对路径 |
| outpost 工具客户端 | `src/aws-quick/outpost-client.ts` | `GET /local/list_tools`、`POST /local/invoke_tool`、`allowed_folders`，Bearer 用本地 instanceToken |
| 工具桥接 | `src/core/tool-bridge.ts` | 把工具 schema 序列化进 `custom_prompt`，并维护流式 `<tool_call>` 白名单 |
| 本地工具闭环 | `src/core/local-tool-loop.ts` | 模型只输出 outpost 工具时，网关执行并把 `[TOOL_RESULT]` 回灌，不下发未知工具名给 ZCode |
| 工作区同步核心 | `src/core/workspace-sync.ts` | 从显式 roots 收集安全文本文件清单，逐账号上传；默认黑名单覆盖凭据/浏览器数据/依赖目录 |

## 关键环境变量

```bash
# 本地工具：让模型看到 41 个 outpost 工具 schema
OUTPOST_LOCAL_TOOLS_ENABLED=false
# 网关代执行这些工具并回灌结果
OUTPOST_LOCAL_TOOLS_EXECUTE=false

# 显式项目根目录（JSON 数组）；只同步这些目录，绝不默认扫描 C 盘
WORKSPACE_SYNC_ENABLED=false
WORKSPACE_SYNC_ROOTS_JSON='[{"label":"666","absPath":"C:\\work\\666"}]'
```

## 数据流

```text
ZCode -> gateway (/v1/messages or /v1/chat/completions)
  -> 解析请求，确定 scope（client key + 可选项目 id）
  -> 账本重放，注入 fullTranscriptText
  -> 选号：只看流量/配额/熔断，不再固定绑定账号
  -> AWS Quick 上游账号只负责推理流量
  -> 模型输出：
       - 普通文本              -> 直接回 ZCode
       - ZCode 已有工具        -> 按原协议回 ZCode 执行
       - outpost 本地工具      -> 网关 invoke_tool -> [TOOL_RESULT] 回灌 -> 下一轮
  -> 最终事件经 OpenAI/Anthropic 协议适配返回
```

## 项目锚点如何恢复上下文

会话的 `conversationKey` 锚在客户端的**第一条用户消息**上。客户端截断了自己的历史、换了窗口、或客户端密钥被轮换后，会推导出不同的 key，找不到已存的会话。`resolveProjectScope` 用项目路径补上这个锚点：

1. 命中 `WORKSPACE_SYNC_ROOTS_JSON` 里登记的项目根（最长匹配优先，嵌套项目互相隔离）；
2. 否则从系统提示里识别工作目录（`Working directory:` / `<cwd>` / `<env>` 等形态）；
3. 都没有则退回「仅客户端密钥」的作用域。

路径归一化后取 hash 得到 `proj_xxx`，所以同一路径明天、换一把密钥、在新窗口里都会得到同一个后缀。账本按内容重叠找不到会话时，就用这个后缀找该项目最近更新的会话（`findKeyByProjectScope`）；两个会话在一分钟内都活跃时拒绝猜测，避免把两个正在同时运行的窗口串线。

## 安全边界

- 账号池仍是 OAuth 网页账号，不切官方桌面账号；不依赖 AWS Quick 云端把 outpost 认成已连接设备。
- `WORKSPACE_SYNC_ROOTS_JSON` 必须显式配置，禁止盘符根/文件系统根；workspace-sync 跳过 symlink、凭据、`.env*`、浏览器数据、`node_modules`、`.git`、二进制和大文件。
- outpost 执行失败的错误经脱敏，不透传 Bearer token、绝对路径或账号凭据。
- 本地工具的 41 个工具已真机实测（`list_tools` 200 / `allowed_folders` 200 / `folder_list` 200），但默认关闭，避免未安装 agent 时影响普通请求。
- 默认不改变正常上游成功路径：所有新增闭环都是 opt-in。

## 当前验证

- 真机 outpost：`list_tools_http=200`、`tool_count=41`、`invoke_tool_http=200`、`invoke_success=true`。
- 自动化：`npm test` 全量通过（换号、outpost 客户端、工具桥接、本地工具闭环、工作区同步、项目作用域测试均包含在内）。
