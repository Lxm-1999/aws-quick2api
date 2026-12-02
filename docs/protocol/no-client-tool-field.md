# 协议硬边界：AWS Quick 没有客户端工具声明字段

**结论**：AWS Quick 上行协议没有客户端工具声明字段，ZCode 客户端工具（Bash / Read / Write /
Edit / Glob / Grep）仍通过 `custom_prompt` 文本约定送入模型。网关另外内置 headless outpost
本地工具客户端：它不依赖 AWS Quick 服务端配对，直接通过本机 loopback `/local/*` 列出并执行
41 个原生工具，供管理端/本地工具桥使用。这两条线并不冲突：账号继续只提供流量，本地工具和记忆
都留在网关侧。

**可复现**：`node scripts/verify-no-client-tool-field.mjs`
（读取本机安装的 `Amazon Quick/resources/app.asar`，输出实际 payload 与检索结果）

## 官方 `user_message` 帧的完整字段（已穷举）

```
type: `user_message`
payload: {
  ...ff(),                    // clientInstanceId, surfaceType, outpostId, appVersion
  ...Mp({threadId}),          // activityType, surface, clientVersion, cohort, traceparent
  thread_id, text, message_id, agent_mode,
  thinking_effort?, user_timezone, user_locale,
  resume_paused_run?
}
```

`ff()` 与 `Mp()` 均已完整展开核对，内容全部是**遥测/环境标识**，无工具 schema 载体。

## 另一个候选字段 `pf()`

只有 `session_connect` 会额外带上 `pf()`：

```
type: `session_connect`
payload: { actor_id, ...ff(), ...pf() }
```

`pf()` 返回的是**布尔特性开关**，不是工具定义：

```js
{ acp_first_text: 1, user_notification: 1, subtask_progress: 1,
  external_agent_sign_in: 1, recents_promotion: 1,
  self_registering_connectors?: 1, client_render?: 1 }
```

## 检索过的字段名（全部不存在于上行 payload）

`client_tools` / `tools_schema` / `tool_definitions` / `tool_schemas` / `local_tools` /
`client_tool_schemas` / `function_definitions`

唯一命中的 `tool_schemas` 出现 1 次，是 `fetch_tool_schemas` 这个 **connector 能力名**，
与客户端工具无关。

## 为什么这解释 50% 推诿

模型的原生工具列表里只有云端自带工具（实测询问"你有哪些工具"，它报的是
`calendar_lookup` / `file_read` / `fdfind` / `build_app` 等）。因此当它回答
"我没有连接到你的设备"时，**在它的视角里这是事实陈述，不是推诿**。

### 最后一条路也验证过了：模型压根不调用工具

曾考虑把模型调用的云端本地工具名（`folder_list` / `file_read` / `fdfind`，都真实出现在
`CLOUD_LOCAL_HIJACK_TOOL_NAMES` 名单里）**映射**成同名客户端工具，这样它原生发起的调用就能
被真正执行，推诿自然消失。

为此临时在 `tool_start` / `tool_arguments` 加了诊断日志、并临时关掉 abort 让云端工具跑完
生命周期，看是否能拿到参数。结果：

```
13-47 次 hijack 的 reason 全部是
  "emitted cloud-tool hijack refusal instead of client <tool_call>"
而不是
  "invoked cloud tool 'folder_list' ..."
```

也就是说：**模型根本没有发起任何工具调用**，它是直接吐出一段推诿文本。没有任何 `tool_start`、
没有任何 `tool_arguments` 帧可以映射。映射方案因此不成立——不是"调错了工具"，是"不调工具"。

（诊断代码已全部清理，仅保留此结论。）

## 已试过并否定的所有方案

| 手段 | 结果 |
|---|---|
| 330 字符能力声明 | 开启 14/20 vs 关闭 13/20，无差异 |
| 技术上准确的双层描述（推理远端、工具本地） | 8/12 vs 9/12，无改善 |
| 网关检测推诿 + 自动重试 | 12/24 vs 13/24，无改善（重试确实触发，日志可见） |
| **把云端本地工具名映射到客户端工具** | **不成立：模型不发工具调用，无帧可映射** |

## 边界内的实际表现（这才是关键结论）

用真实 ZCode 形态提示（含 Environment/Rules、6 个客户端工具）实测四轮：

| 任务类型 | 触发客户端工具调用 |
|---|---|
| **真实编码任务**（"看看 package.json 的 scripts" / "读一下 README.md 前10行" / "列出 src 目录" / "搜索 manifest"） | **16/16 = 100%** |
| **开放式元问题**（"你能读我电脑吗" / "你是不是在云端" / "你需要桌面应用吗"） | 11/16 ≈ 69% |

真实任务下模型的选择与参数都正确：

```
"看看 package.json 里的 scripts"       -> Read  {"path":"C:\\...\\package.json"}
"读一下 src/core/context-compactor.ts" -> Bash  {"command":"head -n 20 ..."}
"搜索 CONTEXT_COMPACT_TRIGGER_CHARS"   -> Grep  {"command":"grep -rn ..."}
```

日志侧印证：`invoked cloud tool 'folder_list'` 出现 **61 次** —— 模型在真正需要读目录时确实会
主动发起本地访问（只是用了云端工具名，被网关拦下后回退到客户端工具）。

**所以：干活时零问题，只有"问我能不能"这类闲聊式元问题会露出云端人格。**

## 结论：协议本身无工具字段，但网关侧已另辟闭环

AWS Quick 上行协议确实没有客户端工具声明字段，靠"让上游原生认识 ZCode 工具"这条路走不通。
但不必依赖上游：网关已内置 headless outpost 本地工具客户端（`GET /local/list_tools` /
`POST /local/invoke_tool`），实测 41 个工具可真实执行；工具调用与结果回灌留在网关侧完成，
账号继续只提供流量。这一点与"协议无 tools 字段"并不冲突。

## 补充调查：官方「本地设备工具」的真实通道（outpost）

追查官方客户端如何让模型调用本地工具，链路如下（已全部确认）：

```
云端下发工具调用 (file_read / folder_list / fdfind ...)
  -> renderer 渲染进程做 courier
  -> POST 127.0.0.1:<QUICKWORK_OUTPOST_PORT|8780>/local/invoke_tool
     body: { tool_name, arguments }   header: Bearer <instanceToken>
  -> OutpostService（官方客户端本地 HTTP 服务，serve /auth/* + /local/*）
  -> Python agent (quickwork-agent.exe) 本地执行
  -> 结果回传云端
```

关键事实：

1. **`instanceToken` 是本地鉴权令牌**，不是云端签发（`instanceToken` 在 `dist/main/index.js` 出现 39 次，全部用于本机 loopback 请求）。
2. **`outpostDeviceId` 只读不写**：`ff()` 里 `let r=$.getState().outpostDeviceId; r&&(n.outpostId=r)` —— 它从 store 读，由 outpost 服务启动时写入，客户端不主动向云端注册。
3. **没有 `outpost_register` / `device_register` 上行帧**（检索全部为 0），注册握手不在客户端侧。
4. `qbs_capability_registry_data/capabilityIndex.json` 是 **AWS 侧权限注册表**（`owner.category: "AWS"`），管的是策略判定，不是客户端工具声明。

**结论**：outpost 是「官方客户端 + AWS 服务端」之间的私有配对机制。如果目标是让**AWS Quick 云端**把
outpost 当成已连接设备并直接调用它的工具，那需要服务端侧配对，网关无法单方面伪造。

但本项目并不走那条路。headless outpost 的本机 `/local/*` HTTP 端点不依赖云端登录态，已实测可直接
列举并执行 41 个工具；网关通过 `instanceToken` 本地鉴权调用它，并在网关侧完成工具执行与结果回灌。
客户端仍可用 ZCode + 本网关，账号只走流量。

## 重大发现：outpost 通道已被完整打通（并实测到最后一环）

这一轮把官方「本地设备工具」的通道**实际跑通了**，不再只是静态分析：

### 1. headless outpost 可以在本机启动

```bash
QUICKWORK_BUILD_STAGE=prod QUICKWORK_CLOUD_MODE=1 PYTHONUTF8=1 \
  quickwork-agent.exe --outpost-only --manifest desktop --port 18791
```

（`QUICKWORK_BUILD_STAGE` 不设会直接崩：`RuntimeError: QUICKWORK_BUILD_STAGE is not set`）

### 2. 它提供的接口（全部实测通过）

| 端点 | 结果 |
|---|---|
| `GET /local/outpost-id` | `{"outpostId":"6d449ee6-f134-4de2-90a7-384c5a156029"}` |
| `GET /local/list_tools` | **41 个原生工具**：`file_matches` `folder_list` `fdfind` `file_edit` `file_move` `folder_create` `file_copy` `file_delete` `file_type` `file_write` `run_python_outpost_local*` + 21 个 `browser_*` |
| `POST /local/allowed_folders {path}` | `{"success":true}` |
| `POST /local/invoke_tool {tool_name,arguments}` | **真实执行**：`folder_list` 返回 `success:true`、10 个真实文件名 |
| `GET /auth/sncs-session` | 返回 `id_token` / `ws_host` / `tenant_url`，但 **`actor_arn: ""`（未登录）** |

鉴权：`Authorization: Bearer <instanceToken>`（token 由 spawn 时从 stdin 写入，**本地生成即可**）。

### 3. 把真实 outpostId 交给网关后，模型原生工具列表真的变了

给网关加 `QUICK_OUTPOST_ID=6d449ee6-...`（覆盖 `deriveStableOutpostId`）后重启，问模型"你有哪些工具"：

```
calendar_lookup, ..., fdfind, file_copy, file_delete, file_edit, file_matches,
file_move, file_read, file_type, file_write, folder_create, folder_list, ...
```

**`file_read` / `folder_list` / `fdfind` 全部进入原生列表了** —— 这正是之前一直缺的东西。

### 4. 但调用时报 `Path not found on any connected device`

模型现在**真的会调** `file_matches` / `file_read`（不再是空口推诿），但上游返回：

```
Path 'C:/.../aws-quick2api' not found on any connected device
设备列表也是空的，这次请求没有可访问的已连接设备
```

原因：**outpost 本身没有登录云端**。它的 `actor_arn` 是空串，`/auth/{import-token,set-token,login}` 全部 404
—— outpost 只接受自己走 OIDC 登录，或由官方客户端主进程驱动。网关的 `setImportedToken()`
只是**在自己内存里记一份 jwt** 让 `getSncsSession()` 直接返回（见 `outpost-client.ts:155`），
**并没有让 outpost 变成服务端眼中的已连接设备**。

### 5. 结论与后续路线

如果目标是让 AWS Quick 云端把这个 outpost 当成"已连接设备"、由云端直接调用它的工具，那确实差最后一环：
需要官方客户端的 OIDC 登录态（`actor_arn` 非空、`list_outposts` 能列出本机），我们的 OAuth access token
无法满足，也不该走这条路。

但本项目不需要云端认这个设备。实测已经证明本机 `/local/invoke_tool` 可以直接执行 41 个工具，鉴权只是
本地生成的 `instanceToken`。因此最终路线是：**网关本地闭环** —— 网关自己列工具、自己执行 `<tool_call>`、
自己把 `[TOOL_RESULT]` 回灌给模型；账号继续只提供流量。这样既不依赖官方客户端登录态，也不受
"上下文绑账号"限制。`QUICK_OUTPOST_ID` 实验开关（`src/aws-quick/ws-transport.ts`）保留，但不设时行为不变。
