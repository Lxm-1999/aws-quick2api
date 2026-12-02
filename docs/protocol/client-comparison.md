# 双客户端协议对照：ZCode ↔ 本网关 ↔ AWS Quick

三份代码的实际比对结果。左两列是**客户端发什么**，最右是**上游支持什么**——缺口就在最右。

## 1. ZCode 客户端（`C:\Program Files\ZCode\resources\glm\zcode.cjs`）

请求体（`Mt`）实际字段，逐项摘录自源码：

```js
{
  model, max_tokens, temperature, top_k, top_p, stop_sequences,
  thinking: { type: "enabled"|"adaptive", budget_tokens?, display? },
  output_config: {
    effort?,                                    // ← 档位主通道
    task_budget: { type, total, remaining? },
    format: { type: "json_schema", schema }     // ← 强制结构化输出
  },
  speed?, inference_geo?, cache_control?,
  metadata: { user_id },
  mcp_servers: [{ type, name, url, authorization_token, tool_configuration }],
  container: { id, skills: [{ type, skill_id, version }] },
  system,                                       // 带 cache_control 的块数组
  messages,
  tools,                                        // ← 原生工具 schema（数组）
  context_management: { edits: [...] }           // ← 见下
}
```

`context_management.edits` 支持三种（源码原样）：

| type | 作用 |
|---|---|
| `clear_tool_uses_20250919` | `trigger` / `keep` / `clear_at_least` / `clear_tool_inputs` / `exclude_tools` |
| `clear_thinking_20251015` | 按 `keep` 清旧思考块 |
| `compact_20260112` | `trigger` / `pause_after_compaction` / `instructions` |

**客户端已把带上限的自适应上下文压缩做进协议了，但上游不认这个字段。**

## 2. 官方 Amazon Quick 客户端（`app.asar` → `startup-DxYwJAEk.js`）

上行 `user_message` 的全部字段：

```
{ ...ff(), ...Mp({threadId}), thread_id, text, message_id, agent_mode,
  thinking_effort?, user_timezone, user_locale, resume_paused_run? }
```

- `ff()` → `clientInstanceId` / `surfaceType` / `outpostId` / `appVersion`
- `Mp()` → `activityType` / `surface` / `clientVersion` / `cohort` / `traceparent`

`session_connect` 额外带 `pf()`，内容只是布尔特性开关
（`acp_first_text` / `user_notification` / `client_render` / …）。

**没有 tools、没有 tools_schema、没有 temperature、没有 output_config。**
可复现验证：`node scripts/verify-no-client-tool-field.mjs`

## 3. 对照表：字段在两侧的命运

| 能力 | ZCode 发送 | 官方 Quick 发送 | 上游支持 | 本网关处理 |
|---|---|---|---|---|
| 原生工具 schema | `tools: [...]` | ✗ 无 | ✗ 无字段 | 降级成 `custom_prompt` 文本 + `<tool_call>` 约定 |
| 温度 / top_p / top_k | ✓ | ✗ | ✗ | 丢弃 |
| max_tokens | ✓ | ✗ | ✗ | 丢弃（设计如此） |
| 思考预算 | `thinking.budget_tokens` | `thinking_effort` | 部分 | 映射为档位 |
| 档位 | `output_config.effort` | `agent_mode` | ✓ | ✓ 主通道 |
| 结构化输出 | `output_config.format` | ✗ | ✗ | 转成提示词里的 JSON schema 段 |
| 自动压缩 | `context_management.edits` | ✗ | ✗ | **网关自建压缩器**（阈值 120 万字符） |
| 会话历史 | 每次全量 `messages` | 服务端按 `thread_id` | 服务端态 | **本地账本**落盘 + 冷重放 |
| 无痕 | — | `incognito` | ✓ | ✓ |
| 缓存 | `cache_control` 块 | ✗ | 内部 | 透传度量 |

## 4. 三个由此推导出的结论

**① 工具问题无解（协议级）。** ZCode 发原生 `tools`，上游没有对应字段。工具只能当文本塞
`custom_prompt`，因此模型的原生工具列表里永远没有 `Bash`。这就是"你能读我电脑吗"约 50%
推诿的根因——模型是在如实描述它看到的环境。三次提示层尝试全部实测无效，详见
`no-client-tool-field.md`。

**② 上下文必须由网关自己管（架构级）。** ZCode 本来有能力用 `context_management` 让
**服务端**压缩，但上游不认。官方 Quick 干脆不发历史、全靠服务端 `thread_id`。我们两条都
用不了，所以只能：本地账本 + 冷重放 + 自建压缩器。这个设计不是绕远路，是唯一可行路径。

**③ max_tokens / temperature 被丢弃不是 bug。** 上游没有这些字段，透传会被拒绝或忽略。

## 5. 复现方式

```bash
# 1) 官方客户端无工具字段（读本机 app.asar，输出实际 payload）
node scripts/verify-no-client-tool-field.mjs

# 2) ZCode 侧字段
node -e "const s=require('fs').readFileSync('C:/Program Files/ZCode/resources/glm/zcode.cjs','utf8'); console.log(s.slice(s.indexOf('Mt={model:this.modelId'), s.indexOf('Mt={model:this.modelId')+1400))"
```
