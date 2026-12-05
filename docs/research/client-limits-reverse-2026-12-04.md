# AWS Quick 官方客户端逆向：工作区 / 账号 / 线程 / 硬限制

日期：2026-12-04
对象：`C:\Users\user\Desktop\sub2\aws-quick2api\.local-fixes\asar\startup-big.js`（7.4MB 单行压缩 JS，取自 `app.asar → dist/renderer/assets/startup-DxYwJAEk.js`）

## 方法与安全约束

- 全程把 bundle 当**不可信纯文本**：自写 `scripts/_scan_bundle_text.py` 以 `python -I` 打开，仅做 `find`/`re.finditer` + 定长字符切片，从未 require/import/eval，也未执行其中任何函数。
- 因为单行压缩，行号无意义；下文所有 `@N` 是**从文件第 0 字符起的字符偏移**，截取窗口按要求约 ±200 字符（构造类片段放宽到能容纳完整函数）。
- 关键词计数：`project_context`=13、`workspace`=194、`folder_path`=20、`outpost`=420、`account_id`=13、`thread_id`=464、`session_id`=451、`session_connect`=9、`session_sync`=10、`recall_memories`=2、`load_conversation_context`=2、`context_search`=3、`list_outposts`=2。
- 已有结论（`aws-quick-official-client-protocol.md`、`official-client-protocol-reversing-2026-12-01.md`）已覆盖：增量帧、服务端历史、`session_sync`/`context_summarization`/`summarize_session`、48K/50K/8192、错误分类表、reconnect 状态机。本报告**只补工作区/账号绑定/换号**及硬限制清单，不重复。

---

## 1. 工作区语义：`project_context` 到底装了什么

### 1.1 构造函数（唯一权威定义）

`@2295115`（`qI()`，被 `e7t()` 包装后写进每帧 `project_context`）：

```js
function e7t(e,t,n=!1,r){return qI(e,t,n,r)?.context}
function qI(e,t,n=!1,r){
  let i=r??HA(e,t);                       // i = 会话/线程 id（由 thread → root session 解析）
  if(!e.isCodeSession(i)||!$.getState().codeModeEnabled)return;
  let a=gM.getState().getCodeSession(i),
      o=!(a.workdirHome===`local`&&iM()),
      s=o?a.workdir:null,                 // s = 工作目录绝对路径（本地 home 时为 null）
      c=o?null:OPt(i),                    // c = binding 对象
      l=c?y2e(i):void 0,                  // l = 工作目录文件树（instructions）
      u=c?.binding_id&&c.generation!==void 0
        ?{bindingId:c.binding_id,generation:c.generation}:null,
      d=l?u?j2e(l,u,n?null:Z.getState().connectionEpoch):{instructions:l}:{},
      f={project_name:null,workspace:s,branch:s?a.branch:null,sandbox_card:1,
         ...c??{},...d};
  return u&&l?{context:f,files:l}:{context:f}
}
```

`@1618517`（`OPt()`，被 `...c` 展开进 `project_context`）：

```js
function OPt(e){
  let t=gM.getState(),n=t.getCodeSession(e);
  if(n.workdirHome!==`local`||!n.workdir||!t.localOutpostId)return null;
  let r={home:`local`,path:n.workdir,device_id:t.localOutpostId};
  n.outpostBinding&&(r.generation=n.outpostBinding.generation,
                     r.binding_id=n.outpostBinding.bindingId);
  let i=t.localOutpostCapabilities;
  return i&&(r.capabilities={code_projects:i.codeProjects,
    device_shell:i.deviceShell,sandbox:{available:i.sandbox.available,reason:i.sandbox.reason}}),r
}
```

`@853857`（`y2e()`：文件树来源）：

```js
function y2e(e){let t=gS?.cached(e);if(t!==void 0)return t?w2e(t):{files:[],nested:[],nested_truncated:!1}}
var b2e=45e3,...  // instructions_ref 切分阈值
```

### 1.2 结论：路径 + 文件树 + 本地设备绑定，不是"工作区 ID"

`project_context` 的构成：

| 字段 | 来源 | 含义 |
|---|---|---|
| `workspace` | `a.workdir` | **本地文件系统绝对路径**（仅当 workdirHome≠local；local 时为 null，改用 `path`） |
| `project_name` | 硬编码 `null` | 无项目名 |
| `branch` | `a.branch` | git 分支，跟随会话 |
| `path` / `home:'local'` / `device_id` / `generation` / `binding_id` / `capabilities` | `OPt(i)` | **本机 outpost 设备绑定**，不是账号/工作区 ID |
| `instructions` 或 `instructions_ref` | `y2e(i)` / `j2e()` | **目录文件列表**（`{files,nested,nested_truncated}`），以全文或引用哈希形式携带 |
| `sandbox_card:1` | 常量 | UI 卡片标记 |

发送侧三处都直接取这个函数，证明它是**逐帧、按会话**携带的：

- `@2397055`：`N={...,thread_id:u,...,project_context:M?.context,...}`
- `@2433113`：`{original_message_id:n,text:r,...,thread_id:u,...,project_context:e7t(t(),u,!0),...}`
- `@2440454`：`{thread_id:r,...,project_context:o?.context,...}`
- `@2300853`：`{...,project_context:A?.context,...}`（会话恢复路径）

**层级判定：线程/会话级，不是账号级。** 入参是会话 id `i=HA(e,t)`，值全部来自 `getCodeSession(i)`。`project_context` 在每条消息里重发，服务端没有"账号 → 工作区列表"的协议结构。

### 1.3 `workspace` 194 次命中里真正的"工作区"是什么

绝大多数 `workspace` 是**虚拟文件路径前缀** `workspace/…`，不是实体：

```js
// @1258182 / @1760629 / @1758438 —— 文件夹操作，folder_path 是本地/虚拟路径
i.send(JSON.stringify({type:`workstreams_rename_folder`,payload:{folder_path:o.path,new_name:r.trim()}}))
... await dN(`purge`,{folder_path:e}); ... fetch(`${zo()}/file-sync/precheck`,{body:JSON.stringify({folder_path:e})})

// @4061013 —— 入站事件 workspace_context 只更新本地 codeWorkdir
if(e.type===`workspace_context`){B(async()=>{let{applyWorkspaceContext:e}=await import(`./codeWorkdirTransport-DABWLdYd.js`);...t(e.payload)})}
```

`folder_path` 的 20 次命中全部属于三类：(a) workstreams 文件夹管理（UI 组织）；(b) 本地 RAG/KG 索引的 `graph/folder` HTTP API；(c) 工具参数的通用路径别名集合 `@1434564`：

```js
for(let e of [`path`,`file_path`,`source`,`destination`,`src`,`dest`,`folder_path`,`directory`])...n.push(t[e])
```

**没有一个 `folder_path` 进入 `project_context` 或账号结构。**

`outpost` 420 次里，`outpost_id/outpostId` 是**设备标识**（`@1618517` 的 `device_id:t.localOutpostId`；`@989539` 的 `/outposts/([a-zA-Z0-9_-]+)` 路由；`@769…` 的 `/api/outposts` 增删改）。`list_outposts` 只是工具显示名（`List devices`，`@1057647`）和白名单项（`@4571871`）。

### 1.4 对我们网关的含义

- 官方**没有把"工作区"抽象成账号下的资源**。`project_context` 是一个 session-scoped 的、每次消息重发的"本机工作目录 + 文件清单 + 设备绑定"信封。
- 我们网关里的 `project_context` 若想贴近官方，应绑定到 thread/session，并把内容限定为"路径 + instructions/ref"，而不是期望服务端记住某个 workspace id。
- 全量文件树走 `instructions`（或哈希 `instructions_ref`）这条我们拿不到 binding 的路（`binding_id`+`generation` 由 outpost 分配），所以我们的 `instructions` 只能内联——这正是 48K 阈值的来源。

---

## 2. 账号与工作区的关系；有没有"给账号添加工作区"的原生机制

### 2.1 `account_id` 13 次全部不在协议 payload 里

逐条归类：

- **追踪/遥测占位**：`@2270769` `s={trace_id:t,...,status:'pending',account_id:null,region:null,...}` —— 初值恒为 null，从不填进用户帧。
- **登录身份 / 特性开关**：
  - `@2512098` `let n=e.federateAuth?.user?.aws_account_id; return e.federateAuth?.loggedIn===!0 && ... && e.flagIdentity.accountId===n`
  - `@2970863` `let e=typeof i.flag_identity?.account_id=='string'?i.flag_identity.account_id:''; n.setState({...,flagIdentity:{ready:...,accountId:e}})`
  - `@3877371` `let l=$(e=>e.federateAuth.user?.aws_account_id)`（目标选择器 UI）
  - `@5944451` `i=$(e=>e.federateAuth.user?.aws_account_id)`（试用切换 CTA）
- **QBS 代理桥校验**：`@2756078` `let{accountId:t,token:n}=e; if(!t)return{error:'no_account_id'}; if(!Rlt.test(t))return{error:'invalid_account_id'}`
- **会话身份签名**：`@2780130` `function vH(e=$.getState().federateAuth){...return JSON.stringify([t.aws_account_id??'',t.user_arn??'',t.sub??'',t.external_id??''])}`（用作缓存 key）
- **连接状态快照**：`@5831930` `...e.loggedIn,e.provider,e.user?.sub,e.user?.user_arn,e.user?.aws_account_id,e.user?.account_name,...`

**结论：`account_id` 与 `workspace`/`project_context`/`folder_path` 从未出现在同一结构里**；正则 `aws_account_id.{0,120}workspace|workspace.{0,120}aws_account_id` 在整包 0 命中。

### 2.2 账号维度在传输层，不在帧里

- `@766404`（连接建立）：
  ```js
  m(JSON.stringify({type:`session_connect`,payload:{actor_id:a,...ff(),...pf()}}));
  let e=$.getState().federateAuth.user;
  m(JSON.stringify({type:`federate_status`,payload:{user:e||void 0}}));
  ```
- `@346861`（`ff()`/`pf()` 全文）：
  ```js
  function ff(e=dSe(),t=mf()){let n={};
    if($.getState().videoClientRenderOffered&&!ts()&&(n.clientInstanceId=lSe()),!e)return n;
    t&&(n.surfaceType=t);
    let r=$.getState().outpostDeviceId; r&&(n.outpostId=r);
    let i=window.quickwork?.appVersion; return i&&(n.appVersion=i),n}
  function pf(e=dSe()){let t=e?{acp_first_text:1,user_notification:1,subtask_progress:1,
    external_agent_sign_in:1,recents_promotion:1}:{...}; ... return t}
  ```
  → 只有 surface/outpostId/appVersion/feature flags，**无账号字段**。账号通过连接握手时的 `federate_status{user}` 和 WS 的 jwt/session 隐式确定。
- `@2421299`（普通会话 connectToSession）：
  ```js
  let h={session_id:e,last_event_id:n,focus_only:m,...ff(),...pf()};
  if(i&&(h.folder_id=i),p&&(h.background=!0),...)(...c.send(JSON.stringify({type:`session_connect`,payload:h})))
  ```
  → 携带的是 `folder_id`（会话归组文件夹），仍无账号。

### 2.3 原生的"添加工作区/文件夹"机制：有，但是 project/folder 而非 account-workspace

- **协议级 project 注册**（`@3019388`、`@3026937`）：
  ```js
  // Jzn() 发请求，等待 project_created / project_removed / project_error / status
  let t=await Jzn(`project_create`,{folder_id:d,name:cBn(p.root),path:p.root,device_id:xM(),device_name:sBn()})
  ...
  async function SBn(e){let t=RW,n=await Jzn(`project_remove`,{folder_id:e});...}
  // 回包：project_created{folder}, project_removed{folder_id, unfiled}
  ```
  `project_create` 载荷是 `{folder_id, name, path, device_id, device_name}`——**绑定的是本机路径 + 设备**，不是账号 ID。且服务端会回 `reason:'limit'`（`Kzn`），提示见 Q4。
- **工作目录绑定**（`@3007479`）：`{command:'set_project_workdir',folderId:e,...t}`，另有 `get_workspace_context`（`@3007592`）。
- **会话文件夹 CRUD**（`@2424236`）：`folder_create{name}`、`folder_rename{folder_id,name}`、`folder_delete`；回包事件 `folder_created/renamed/deleted/reordered`（`@4042650`）。
- **`list_outposts`** 不是工作区注册，是"列出设备"的工具（`@1057647` friendlyName=`List devices`）。
- **outpost 注册** 有本机 HTTP：`/api/outposts/register`、`/api/outposts/{id}/name`、`/api/outposts/registration-status`（`@369444` 起）——注册的是这台机器/设备，账号关系由登录态隐式决定。

### 2.4 对我们网关的含义

- "给账号添加工作区"这个能力**在官方协议里不存在**。官方只有：给本机设备注册 outpost → 在本机创建 project（路径+设备）→ 会话 connect 时带 `folder_id` → 每条消息带 session-scoped `project_context`。
- 我们网关若要模拟"账号级工作区"，只能自己维护账号↔目录映射并在帧里注入；不能指望服务端按账号记住。
- `project_create` 的 `reason:'limit'` 是服务端真正的"项目数量上限"信号，客户端只显示文案不给数字。

---

## 3. `thread_id` 与历史：按什么存，换号还能不能读

### 3.1 服务端按 session/thread 存，客户端不存历史

- 发送增量（已有结论，复述锚点 `@2397055`）：`N={text:n /*仅本轮输入*/, message_id:C.id, thread_id:u, ..., project_context:M?.context, ...}`。
- 历史由服务端推：`@4029203` 起：
  ```js
  case`session_sync_start`:{let e=t.session_id;e&&!Av(e)&&SZ.set(e,[]);break}
  case`session_sync_chunk`:{let e=t.session_id;if(Av(e))break;
    let n=t.messages||[],r=SZ.get(e);if(!r)break;r.push(...n);break}
  case`session_sync`:{let e=t.session_id,n=t.title;...
    if(t._chunked){...t.messages=SZ.get(e)||[],SZ.delete(e)}
    let r=t.afkRecap||'',i=t.afkSummary||'',a=t.afkRecapEligibleAt||0,...
  ```
  → 分块按 `session_id` 聚合，附 `afkRecap/afkSummary`。**没有 account_id 字段**。
- `@4011961`（消息落库）：`m[e.id]={id:e.id,role:e.role,content:i,timestamp:e.timestamp*1e3,threadId:f.get(e.id)||n,...}`，`f` 是 message→thread 映射。
- `@4083427`（重连后按 thread 重新订阅）：
  ```js
  t.send(JSON.stringify({type:`thread_subscribe`,thread_id:e})),
  V({event:`reconnect_heal_resubscribed_background`,thread_id:e})
  ```
  → 订阅维度只有 `thread_id`。
- `session_connect`（`@2421299`、`@766275`、`@799401`）payload 只有 `session_id/last_event_id/focus_only/folder_id/session_mode/incognito/…ff()/…pf()`，**没有账号维度**。

### 3.2 换账号后同一 thread_id 是否还能读到历史

协议层**没有**传账号，但账号通过两条隐含通道约束服务端：

1. WS 建连时的 `federate_status{payload:{user}}`（`@766404`、`@786007`、`@787876`）——`user` 来自 `federateAuth.user`（含 `aws_account_id/sub/user_arn/external_id`）。
2. 传输 jwt 本身由登录态签发（`getSncsJwt`、`nookWsConnect` 的 session）。

因此：**历史是按 thread/session id 存，但归属到签发该连接的登录身份**。换账号 = 换 jwt + 新的 `federate_status`，服务端会认为是一个新的身份域；同一个 thread_id 在另一个账号下不应可读（除非服务端做了跨账号授权，bundle 里没有任何此类字段/开关）。客户端自己更是**在换号时把本地历史全删**（见 Q5），所以即使 ID 相同，UI 也不会保留。

**结论：按 thread/session 存；`session_connect`/`session_sync`/`thread_subscribe` 都不带账号维度；账号维度是连接级的隐式作用域。**

### 3.3 对我们网关的含义

- 我们按 thread_id 建历史是对的；但**不能假设 thread_id 跨账号可移植**。网关做账号池时，应把 thread_id 与账号做亲和绑定（我们已有的 affinity/prefix-cache 逻辑方向一致），换号应视为新身份域而非"复用同一线程"。
- `session_sync` 的完整对话树推送说明官方靠服务端历史，不靠本地全量重放——这是之前 INCOGNITO 讨论的上层依据，本报告不改变那个结论。

---

## 4. 硬限制清单（数字常量 + 超限提示原文）

### 4.1 消息 / 帧 / project_context 大小（协议核心）

`@856924`–`@857512`：

```js
var R2e=48e3, xS=5e4; xS-18e3;
function SS(e){let t=z2e(e);return{bytes:t,tooLarge:t>R2e}}   // 48_000 判定 tooLarge
var B2e=128;                                                   // 拆 ref 时预留字节
function CS(e,t,n,r=null){...let a=_S(i);if(a<=n)return{...};let o=t.project_context;
  if(!o||typeof o!='object'||!('instructions'in o))return{frame:null,...};
  let{instructions:s,...c}=o,l={...t,project_context:c},u=JSON.stringify({type:e,payload:l}),d=_S(u);
  if(d>n)return{frame:null,payload:l,bytes:d};
  let f=F2e(o,n-d-B2e,r); ...}                                  // 超帧时剥离 instructions → ref
```
```js
var bS=8192;                                                   // @855xxx instructions_ref 切分粒度
var b2e=45e3;                                                  // @853857 ref 上限
function I2e(e,t){if(e===t)return!0;for(let n=bS;n<b2e;n+=bS)if(e===A2e(t,n))return!0;return!1}
```
`@857691`（超限提示原文，i18n key `QW_CHAT_INPUT_MESSAGE_TOO_LONG`）：
```js
function wS(){return q({key:`QW_CHAT_INPUT_MESSAGE_TOO_LONG`},
  `Message too long to send. Try shortening it or attaching it as a file instead.`)}
```
触发点：`@2291578` `if(o.tooLarge)return U.messageTooLarge(o.bytes),X({...,message:wS()}),!1`；`@2306369`、`@2345289` 同。

### 4.2 服务端实测（已有结论，非 bundle）
- 单帧 >64KB 被拒：`{"code":"FrameTooLarge","message":"This message is over the 64 KB size limit, so it was not sent.","source":"sncs","retryable":false,"failed_frame_type":"user_message"}`
- 梯度：50KB 通过、200KB 起全拒；连续多帧会累积（3×45KB 后四段都召回）。

### 4.3 工作区 / 文件夹数量与名称长度

| 常量 | 值 | 位置/含义 |
|---|---|---|
| 项目数量 | **服务端下发，无本地数字** | `@3022411` `You have the maximum number of projects. Remove one and try again.`；`@3019186` `Kzn(e){return e==='limit'?'limit':...}` |
| `Izn` | 64 | `@3018512` outpost 名截断：`sBn(){return($.getState().outpostName??'').trim().slice(0,Izn)}` |
| `Lzn` | 200 | `@3018512` 项目文件夹名截断：`cBn(e){return(...).slice(0,Lzn)}` |
| `APt` | 1024 | `@1619197` project path 最大长度：`t.length>APt → null` |
| `jPt` | 64 | `@1619197` device_name 最大长度：`r.length>jPt → null` |
| `MPt` | `[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}` | `@1619197` device_id 格式/长度 |
| 文件夹树上传 | 动态 `max` | `@4961476` `TOO_MANY_FILES` / `TOO_MANY_FOLDERS` / `NESTING_TOO_DEEP` / `PATH_TOO_LONG`，提示见下 |

提示原文（`@4961644`–`@4962083`）：
```js
`Too many files (${e.count}). Maximum is ${e.max}. Upload in smaller batches.`
`Folder nesting too deep (${e.depth} levels). Maximum is ${e.max}. Flatten some subfolders and try again.`
`Too many folders (${e.count}). Maximum is ${e.max}. Upload fewer folders at a time.`
```
知识库容量（`@3140393`、`@3177779`）：
```js
`Indexing this folder (~{size}) would exceed the database size limit ({free} free of {limit}). Please increase the maximum database size and try again.`
`The search database has reached its size limit (${yJn(f.d_max)}). Remove folders or reduce indexing scope.`
```

### 4.4 文件 / 附件大小

| 常量 | 值 | 位置/提示 |
|---|---|---|
| `DSt` | 95MB | `@1429644` 普通文件：`File "{filename}" is too large ({size}MB). Maximum is {max}MB.` |
| `OSt` | 20MB | `@1429661` 图片：`Pasted image is too large ({size}MB). Maximum is {max}MB.` |
| `Rkr` | 95MB | `@4493165` Flow 输入文件，同上提示 |
| `Ume` | 55MB | `@291777` agent 参考文件：`"{t}" must be between 1 byte and ${Ume/1e6}MB.` |
| `Dbe`/`Ebe` | 20/20 | `@311995` `An agent can have at most ${Dbe} reference files...` / `One publish can remove at most ${Ebe} reference files...` |
| 每回复附件数 | 动态 `maxCount` | `@3666735` `You can attach up to {max} files to one reply.` |
| 设备 relay 截断 | `S$e=25e4`（250KB）、`w$e=.83` | `@767150` `[TRUNCATED — file too large for device relay]` |

### 4.5 会话 / 线程 / 并发 / 连接

| 项 | 值/提示 | 位置 |
|---|---|---|
| 自定义 agent 数 | 服务端 `max_custom_agents` | `@486329` `let L=n.max_custom_agents??t().maxCustomAgents`；`@490698` `You have {count} of {max} custom agents. Delete an agent before creating another.` |
| agent 参考文件 | 20 | `@311995`（上表） |
| 自定义主题 | 20 | `@6093146` `You've reached the maximum of 20 custom themes. Delete one to create a new theme.` |
| 未连接排队消息 | 3 | `@5959738` `Not queued. You can queue up to {count} messages in a chat until I am connected.` |
| 文档选择 | `mFt=20` | `@1625642` `Selection limit reached ({max}). Remove a selection before adding more.` |
| 外部 agent id/调用 | 25 | `@2048418` `${t}: at most 25 ids per call` |
| 追踪缓存 | `z6t=50` | `@2270769` `e(e=>({traces:[s,...e.traces].slice(0,z6t),...}))` |
| 去重集合 | `V2e=2e4` | `@857691` `if(TS.size>=V2e){...delete...}` |
| 会话列表分页 | `limit:50` | `@2421299` `let c={limit:50,cursor:r,pageRequestId:s,...}` |
| 同会话连接数 | `LimitExceededException` | `@690790` `Connection limit reached. Continue with Amazon Quick in another window or close one and try again.` / `This conversation is open in another session. Close it there and try again.` |
| 每项目并发命令 | 动态（文案无数字） | `@5374264` `The command did not run: this project already has too many commands running on this Mac. Wait for one to end, then try again.` |
| 命令最长时长 | 10 分钟 | `@5374440` `This command was stopped after {minutes} minutes, the longest a command runs from the chat. Run longer ones in the Terminal.` |
| 集成启动超时 | 5–300s | `@7428580` `Must be at least 5s` / `Must be at most 300s` |
| 重连 | 30 次 / 90s | `@779192` `let o>=30||c>=9e4` → `Unable to connect. Try restarting the app.` |
| to-do 上限 | 服务端文案 | `@1437417` `You have reached the maximum number of to-dos. Complete or delete some to add more.` |
| 上传节流 | `@3573706` | `Too many uploads right now. Wait a moment and try again.` |

**没有发现** `max_workspaces` / `max_folders` / `max_threads` / `max_concurrency` 这类客户端硬编码常量（均 0 命中）。工作区/线程/并发上限全部由服务端下发或只在错误文案里出现。

### 4.6 对我们网关的含义

- 我们 `MAX_INLINE_CUSTOM_PROMPT_BYTES_RELAXED=52_000` 应回到 **48_000**（与官方 `R2e` 一致，见已有待办）。
- 帧上限应对齐 50_000（`xS`），单帧 64KB 是上游服务端硬墙；`instructions` 应走"超限时剥离为 ref"的同类策略（我们无 binding，只能本地切片或拒绝）。
- 95MB/20MB/55MB 是上传侧限制，与我们文本网关无关；真正相关的是 48K/50K/8192/45000 这一组。
- 不要在本地硬编码"工作区数量上限"——官方也没有。

---

## 5. 换号 / 轮询：有没有原生账号轮询

### 5.1 没有。账号完全由登录态决定

- 关键词计数：`switchAccount`=0、`switch_account`=0、`accountIds`=0；`profileSwitch`（camelCase）33 次全部是**单次用户主动切换概要**的状态机，不是自动轮询。
- 切换实现（`@3908836`，`Gor()`）：
  ```js
  function Gor(e){
    Lv(),iN.abandon(),$.getState().setSigningInProfileId(null);
    let t=Z.getState().ws; t&&(t.onclose=null); Z.getState().disconnect();
    Z.setState({profileSwitching:!0,retryCount:0,connectionError:null});
    $.setState({federateAuth:{loggedIn:!1,user:null,loginInProgress:!1},
      userTimezone:'',settingsHydrated:!1,...,qsAccountName:'',...});
    Wor(), window.quickwo...
  }
  ```
- 更彻底的清空（`@3953257`）：
  ```js
  Z.setState({profileSwitching:!0}),VL({wiped:!0}),
  Q.setState({currentConversationId:'home',conversations:{},backendSessions:[],
    backendSessionsLoaded:!1,sessionListSnapshotComplete:!1,...})
  ```
  → **切号 = 断连 + 清空本地会话/消息 + 重新登录**，不是协议层换 token。
- 账号身份参与缓存隔离（`TR()`，`@2532454`）：
  ```js
  function TR(){let e=$.getState();return Min(Z.getState().connectionEpoch,uc(),
    e.profileStage,e.federateAuth.user?.external_id??'')}
  ```
  → `external_id` 只作为 cache key 的一部分，不构成"账号列表"。
- 设置帧用 `profileGeneration` 门控（`uc()`，`@2970694` / `@2986726`），确保切号期间旧设置帧不被误用；`settings_reload_required` 在 `profileSwitch` 挂起时标记重载。
- `federate_logout` 是一个帧类型（`@748080` 发送侧），但没有任何"按账号池并发多个 WS / 轮换 actor"的代码。

### 5.2 对我们网关的含义

- 官方协议**没有多账号概念**：账号 = 登录态 = 一条 WS 连接上的隐式身份。我们网关的账号池/轮询/冷却是**我们自己的发明**，不是官方客户端能力，别在协议字段里找不存在的 `account_id` 路由。
- 官方切号的"全清本地 + 重连"语义说明：**换号后 thread_id 不可能平滑续用**。我们做换号时保留 ledger 是网关特有设计，需自行承担历史归属正确性。
- `session_stale` 原地重试（已有结论）仍应保留：那是连接/会话生命周期错误，与账号轮询无关。

---

## 6. `memory/recall` 机制怎么触发

### 6.1 三者都是能力目录项（服务端工具），不是客户端主动帧

`@3371443`（`recall_memories`，group `knowledge_memory`）：
```js
{code:`kg_build`,displayName:`Build graph`,...,classification:`write`},
{code:`recall_memories`,displayName:`Recall memories`,
 displayNameKey:`QW_SETTINGS_CAP_TOOL_RECALL_MEMORIES_NAME`,
 description:`Search long-term memory for learned patterns`,
 descriptionKey:`QW_SETTINGS_CAP_TOOL_RECALL_MEMORIES_DESC`,
 classification:`read`}]},{id:`aws_agent_context`,...
```

`@3373661`（`load_conversation_context`，group `conversations`）：
```js
{code:`query_conversations`,displayName:`Query chats`,
 description:`Query conversations by metadata`,classification:`read`},
{code:`load_conversation_context`,displayName:`Load chat context`,
 description:`Load the content of a past conversation`,classification:`read`},
{code:`pin_chat`,...
```

`@3372048`（`context_search`，group `aws_agent_context`）：
```js
{id:`aws_agent_context`,label:`AWS Context`,
 description:`Search, explore and ask questions about the AWS Context available to your account.`,
 type:`skill`,skillId:`skill:aws_agent_context`,ppsConnectorId:`context_graph`,
 category:`Data & Knowledge`,
 tools:[{code:`context_search`,displayName:`Search agent context`,
   description:`Find entities and relationships by keyword or meaning.`,classification:`read`},
   {code:`context_traverse`,...
```

显示名表（`@1017995`、`@1013866`、`@1079492`）也只是 i18n fallback：
```js
recall_memories:{key:`QW_CHAT_TOOL_RECALL_MEMORIES`,fallback:`Recall memories`}
load_conversation_context:{key:`QW_CHAT_TOOL_LOAD_CONVERSATION_CONTEXT`,fallback:`Load conversation context`}
context_search:{friendlyName:{key:`QW_CHAT_TOOL_SEARCHING_AGENT_CONTEXT`,fallback:`Searching agent context`},
  icon:`search`,eventClassification:{category:`searching`,detailMode:`expandable`,source:`context`}}
```
`@4113134` 只是前端把 `context_search/traverse/ask` 归到 `aws_context` 来源分组：
```js
var ndr=new Set([`context_search`,`context_traverse`,`context_ask`]);
function rdr(e){return e.type==='tool'&&!!e.toolName&&ndr.has(e.toolName)}
```

### 6.2 触发方式：由服务端 agent 通过 tool_call 调用，受能力/策略开关约束

- 这些名字**只出现在能力目录和渲染器映射里**（每个 2–3 次），bundle 中没有 `send('recall_memories', …)` 这样的客户端主动帧；`capabilities`/`tool_policy` 由服务端协商（`@2914576` `syncAgentPolicies(a.id,a.tool_policy)`、`@369444` `/api/outposts/{id}/policies`）。
- 完整协议帧类型表里（`@748080`、`@839225`）也不含 `recall_memories` 等——它们是**工具码**而非消息类型。
- `@4113134` 表明这些工具的输出会以 `type:'tool'` 帧回到客户端，前端按 `aws_context` 分组展示引用来源。

### 6.3 是否依赖账号/服务端

**强依赖。**
- `context_search` 的描述直接写 `available to your account`（`@3372048`），并有 `ppsConnectorId:'context_graph'`、`skillId:'skill:aws_agent_context'` —— 服务端 skill + 账号级上下文图。
- `recall_memories` 属 `knowledge_memory` 组，与 `kg_build/kg_schema/kg_add/kg_edit` 同组，是服务端长期记忆。
- `load_conversation_context` 是"读过去会话"——对应 Q3 的服务端历史，`query_conversations/search_conversations` 同组。
- 全部受 `tool_policy` / feature flags 控制（能力目录分类 `classification:'read'`），策略未开则不可用。

### 6.4 对我们网关的含义

- 这些**不是客户端能手动触发的 API**，我们无法通过发某个 WS 帧来"开启 recall"。要获得类似能力，只能：
  1. 让服务端 agent 的工具策略包含这些工具，由上游模型在回合中自主调用（我们已有 `<tool_call>` 模拟路径，但那是降级）；
  2. 或在网关侧自己实现长期记忆/历史检索（我们已做的 ledger 方向）。
- 它们的效果都绑在账号上（`available to your account`），换号意味着 AWS Context / 长期记忆也换了一套——与 Q3/Q5 的"账号是隐式连接作用域"一致。

---

## 总表：设想成立性

| 设想 | 成立？ | 依据 |
|---|---|---|
| `project_context` 携带路径 + 文件列表/指令，非 ID | **成立** | `qI()` `@2295115`：`workspace=a.workdir`、`instructions=y2e(i)` 文件树、只有 `binding_id` 是 ID 且属本机设备 |
| 工作区是账号级资源 | **不成立** | 入参是会话 id，逐帧重发；账号不进任何 payload；无 account↔workspace 结构 |
| 存在"给账号添加工作区/文件夹"的原生机制 | **部分成立** | 有 `project_create/remove` + `set_project_workdir`，但绑本机路径/设备，不绑账号；`list_outposts` 是列设备不是工作区 |
| 服务端历史按 thread/session 存 | **成立** | `session_sync[_start|_chunk]` 按 `session_id`，`thread_subscribe` 仅 thread_id |
| `session_connect/sync` 带账号维度 | **不成立** | payload 只有 session/folder/device/flags；账号在 `federate_status{user}` 与 WS 身份里 |
| 换号后同一 thread_id 仍可读历史 | **大概率不成立** | 服务端按登录身份隔离；客户端切号还全清本地会话 |
| 有客户端硬编码工作区/文件夹数量上限 | **不成立** | `max_workspaces/max_folders/max_threads` 均 0 命中；项目上限服务端下发 |
| 官方有账号轮询/自动切号 | **不成立** | `switchAccount`=0；`Gor()` 切号=断连+清空+重登 |
| memory/recall 可由客户端主动触发 | **不成立** | 仅是能力目录项/服务端工具码，受 tool_policy 与账号约束 |

## 附：复现方法

```bash
cd C:/Users/user/Desktop/sub2/aws-quick2api
python -I scripts/_scan_bundle_text.py .local-fixes/asar/startup-big.js count project_context account_id thread_id
python -I scripts/_scan_bundle_text.py .local-fixes/asar/startup-big.js ctx 220 20 project_context
python -I scripts/_scan_bundle_text.py .local-fixes/asar/startup-big.js regex 130 60 "[Tt]oo many|[Mm]aximum|limit reached|cannot exceed"
```

脚本 `scripts/_scan_bundle_text.py` 只做文本读取与切片，不执行 bundle 中任何代码。
