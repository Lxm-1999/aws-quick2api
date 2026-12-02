# new-api / sub2api 渠道挂载调研与本地模型兜底设计

## 1. 核心结论

- **new-api 的 Channel**：真正的上游连接。包含 `base_url`、`key`、`type`、模型列表、模型映射、权重、优先级、测试连接。要实现“模型兜底渠道”，应主要借鉴 new-api。
- **sub2api 的 Channel**：不是上游连接，而是计费/映射/展示层。真正能调用上游的是 `Account`，包含 `platform`、`type`、`credentials`、`concurrency`、`priority`、`schedulable`、`group`。不能照抄 sub2api 的 Channel 来做兜底渠道。
- 用户截图里的“智能配置 / 上下文窗口 / 最大输出 Token / 输入类型 / 模型能力 / 推理等级 / CEL 映射”**不是上游 QuantumNous/new-api 主分支原生渠道表单**，更可能是某个 fork 或另一个网关产品的增强版渠道页。
- 所以本地实现应该采用：**new-api 的渠道连接心智模型 + 截图中的增强字段制式 + sub2api 的能力/推理策略思路**。

## 2. new-api 的添加渠道与运行链路

仓库：`https://github.com/QuantumNous/new-api`

### 2.1 创建流程

```text
新建渠道
  -> 先选 Provider / 渠道类型
  -> Connection & Models
  -> Routing & Mapping
  -> Request & Response
  -> Other Settings
  -> 保存 channel
  -> 自动生成 abilities(channel+model+group)
  -> 测试连接
  -> 客户端请求 -> model/group 匹配 abilities -> 选 channel
  -> 注入 key/base_url/model_mapping/param_override/header_override
  -> 协议适配器 -> 上游
  -> 响应转换 -> 标准 OpenAI/Anthropic 等协议
```

### 2.2 真正影响请求的核心字段

```text
type/provider
base_url
key
models
group
model_mapping
priority
weight
param_override
header_override
部分 setting/settings 开关
```

### 2.3 仅为元数据/定价展示的字段

```text
context_length
max_output_tokens
input_modalities
capabilities: structured_output / reasoning / system_prompt / web_search
```

这些在 new-api 主分支中属于模型定价/模型详情，不进渠道表单，不直接进上游请求。

### 2.4 测试连接

- 路由：`GET /api/channel/test/:id`
- 测试模型优先级：`test_model` -> `models[0]` -> `gpt-4o-mini`
- 可指定 endpoint type：
  - auto
  - OpenAI Chat `/v1/chat/completions`
  - OpenAI Responses `/v1/responses`
  - Anthropic `/v1/messages`
  - Gemini
  - embeddings / image / rerank 等
- 支持流式/非流式测试，成功后更新 `test_time` / `response_time`。

### 2.5 Key 安全策略

- 列表、详情都不回显 key。
- 编辑时 key 留空代表不修改。
- 查看 key 需要 Passkey / 2FA 二次验证。
- 审计只记 “key changed”，不记内容。

### 2.6 推理映射

new-api 主分支没有 CEL 推理映射。

真实机制：

- 推理 intent：`none/minimal/low/medium/high/xhigh/max`
- 模型名后缀：`-high`、`-xhigh`、`-nothinking`
- `param_override` 可在请求转换后改写 JSON body。
- 改写后会重新读取推理字段并同步内部状态。
- `expr-lang` 只用于计费表达式，不用于推理映射。

## 3. sub2api 的账号/渠道模型

仓库：`https://github.com/Wei-Shaw/sub2api`

### 3.1 关键区别

| 对象 | sub2api 含义 |
|---|---|
| Account | 真正可调用上游的凭证 + 调度实体 |
| Channel | 计费、模型映射、展示层，不含 base_url/api_key |
| Group | 用户套餐、倍率、模型白名单、推理上限、账号汇聚点 |

### 3.2 创建顺序

```text
Group
  -> Account（可带 group_ids，真正上游凭证）
  -> Channel（绑定 group，配置定价/映射）
```

添加账号不需要先添加渠道，因为账号本身就有连接能力。

### 3.3 账号核心字段

```text
platform
type: oauth/setup-token/apikey/upstream/bedrock/service_account
credentials: api_key/access_token/base_url/model_mapping/...
concurrency
priority（数值小者优先）
schedulable
status
group_ids
```

### 3.4 模型同步

- OpenAI / 国产协议：`GET {base}/v1/models`
- Anthropic：`GET {base}/v1/models`，带 `x-api-key` + `anthropic-version`
- Gemini：`GET {base}/v1beta/models`
- 能力元数据不足时用 models.dev registry 补全。
- 同步结果写入 `accounts.extra.upstream_model_metadata`。

### 3.5 健康探测与冷却

- 账号测试 API：`POST /api/v1/admin/accounts/:id/test`，SSE 流式。
- 401 -> 永久错误状态。
- Grok：401/402/403/5xx 有不同 temp unschedulable 时长。
- 429 -> `RateLimitResetAt`
- 529 -> `OverloadUntil`
- 渠道监控只记录状态/延迟，不禁用账号。

### 3.6 推理等级

sub2api 没有单一 `reasoningLevel` 字段，而是 group 级策略：

```text
max_reasoning_effort
max_reasoning_effort_over_limit: downgrade/deny
reasoning_effort_mappings: from -> to, exact/prefix/suffix/model
```

可映射到 OpenAI `reasoning.effort` / Anthropic `thinking.budget_tokens`。

## 4. 对本地“模型兜底”的正确设计

### 4.1 不要照抄 sub2api 的 Channel

sub2api 的 Channel 没有连接信息，不能作为兜底模型渠道模板。

### 4.2 应借鉴 new-api 的心智模型

模型兜底应该是一个真正的上游连接对象：

```text
Aux Channel
  name/provider
  base_url
  api_key
  protocol
  models[]
  enabled
  trigger
  test connection
```

### 4.3 截图中的增强字段如何归类

用户截图字段应分为四层：

#### 基础连接

```text
智能配置开关（可空）
提供商类型（可空）
Base URL
API Key
协议（选择）
```

#### 模型配置

```text
模型 ID
上下文窗口
最大输出 Token
```

#### 高级配置（模型能力）

```text
文本
图片
视频
音频
PDF
结构化输出
原生联网搜索
对话中系统消息
```

这些作为渠道/模型元数据保存，不伪造上游能力。

#### 推理配置

```text
推理等级列表：off / low / medium / high / xhigh / max
推理参数映射表达式（CEL 文本）
```

当前阶段应安全处理：**表达式只保存，不执行**；实际请求仍使用内建映射：

```text
openai-chat       -> reasoning_effort
openai-responses  -> reasoning.effort
anthropic-messages -> thinking.budget_tokens
```

## 5. 推荐 UI 布局

### 5.1 上方设置区

按 new-api 渠道抽屉的制式，按分区顺序排列：

1. **基础**
   - 启用兜底
   - 触发条件
   - 智能配置开关
   - 提供商类型（可空）

2. **连接**
   - Base URL
   - API Key（password，留空不改，不回显）
   - 协议选择

3. **模型**
   - 模型 ID
   - 模型列表（可添加模型、启用开关）
   - 上下文窗口
   - 最大输出 Token

4. **高级配置**
   - 输入类型 chips：文本 / 图片 / 视频 / 音频 / PDF
   - 模型能力 chips：结构化输出 / 原生联网搜索 / 对话中系统消息

5. **推理配置**
   - 推理等级 chips：off / low / medium / high / xhigh / max
   - 推理参数映射 CEL 编辑器
   - 测试连接按钮 + 结果区

### 5.2 下方说明区

统一样式，按字段分区给说明：

- 账号只走流量
- Base URL / Key 安全策略
- 三协议端点差异
- 模型元数据与真实能力边界
- 推理等级映射
- CEL 表达式当前只保存不执行
- 测试连接不落盘

## 6. 当前阶段的判断

本地已有最小闭环：

- 三协议请求构造；
- 三协议响应解析；
- 测试连接端点；
- Key 不回显和脱敏；
- 基础 UI 导航三页。

下一步必须先确定数据结构：

```text
AuxChannelSettings
```

然后再把 UI 和后端对齐。不能继续零散加输入框。

## 7. 来源

- new-api: https://github.com/QuantumNous/new-api
- new-api 渠道模型：`model/channel.go`
- new-api 能力表：`model/ability.go`
- new-api 渠道测试：`controller/channel-test.go`
- new-api 请求改写：`relay/compatible_handler.go`, `relay/common/override.go`
- new-api 推理意图：`relaykit/relayconvert/reasoning/intent.go`
- sub2api: https://github.com/Wei-Shaw/sub2api
- sub2api 账号：`backend/ent/schema/account.go`, `backend/internal/service/account.go`
- sub2api 渠道：`backend/internal/service/channel.go`
- sub2api 模型同步：`backend/internal/service/upstream_models.go`
- sub2api 推理策略：`backend/ent/schema/group.go`, `backend/internal/domain/reasoning_effort.go`
