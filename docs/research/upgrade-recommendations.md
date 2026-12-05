# 升级清单：从 magpie / cc-switch 能拿什么（2026-12-04）

> 依据：`docs/research/magpie-analysis.md`（B1–B12）、`docs/research/cc-switch-analysis.md`（§6 + §8 校准）。
> 方法：把两份报告的 24 条建议逐条与本仓库源码核对，**剔除已实现与不适用项**后收敛成本清单。
> 本报告只做评估，未改动任何现有代码。

## 一、结论先行

两份报告共 24 条建议，核对代码后真正"值得做且尚未做"的收敛为 **9 项**（P0 三项可立即做，P1 三项中等改造，P2 三项择机）。其余多数在我们项目里**已有等价实现**，或受"单一 AWS Quick 上游 + 文本协议 + 无桌面壳"约束而不适用。

## 二、已具备，不要重复做（核对结果）

| 能力 | 来源建议 | 我们现状 |
|---|---|---|
| 账号熔断 / 健康度 / 故障转移 | cc 6.4 / magpie B2 | `key-pool.ts` 已有指数退避 cooldown（60–300s ±15% jitter）、`consecutiveRateLimits`、`consecutiveAuthErrors` 分层认证熔断、`<15%` 隔离 / `>=40%` 顶档优先 |
| 会话-账号亲和 | magpie B1 | `key-pool.ts:308` `affinityByConversation`，TTL 1h、上限 512（**唯一缺口：不落盘，见 P0-1**） |
| 原子写入 + 保权 | cc 6.1 / magpie B6 | `atomic-store.ts` 有临时文件 + rename + 版本守卫 + debounce；`.env` 写入有 deny ACL 保权 |
| `.env` 保留注释/未知键 | cc 6.1 | `config.ts:586-608` 逐行更新、只替换已知键（**唯一缺口：首写备份，见 P0-3**） |
| 请求模型 → 实际模型双字段 | cc 6.5 | `request-logger.ts:32` `requestedModel` + `usage-ledger.ts` `routedModel` 按小时 bucket |
| 凭证 JSON 导入导出 | cc 6.6 | `/v1/admin/keys/export` + `/v1/admin/keys/import-json` |
| 上下文预算 | magpie B3（部分） | `context-budget.ts` 统一单次请求预算（**缺口在客户端 Key 并发预留，见 P1-5**） |
| 换号重试走原始 body | magpie B4（部分） | `engine.ts` 用 `turn.rawBody` 重放（**缺口在阶段级 fail-open，见 P0-2**） |
| 记忆库按 scope 隔离 + 相关性检索 | magpie B5（部分） | `memory-store.ts` 有 `proj_xxx` scope、8000 字符预算、bigram 相关性、forget 语义（**缺口在生命周期，见 P2-7**） |
| 损坏文件保护 | magpie B6（部分） | `pool-state-store.ts:128` `preserveCorruptPoolState` |

## 三、P0：低风险、高收益、可立即做

### P0-1 会话亲和持久化到磁盘
- **缺口**：`key-pool.ts:308` 的 `affinityByConversation` 是纯内存 Map，网关重启后亲和全丢，首次请求被迫冷启动。
- **改法**：把 `{ conversationKey, slotId, boundAt }` 写入 `pool-state.json`（复用 `PersistedPoolState` + `atomic-store`），启动时加载；仍以 TTL 和账号可用性（未 suspend / 未耗尽）为准；dashboard 展示绑定关系与原因。
- **验收**：重启后同一会话仍选同一账号；TTL 过期与账号 suspend 时正确解绑；新增单测覆盖持久化往返。

### P0-2 prompt-pipeline 阶段级 fail-open + 超时
- **缺口**：`prompt-pipeline.ts:297-305` 的 `stage.apply(ctx)` **没有 try/catch**，任一阶段抛错会中断整个请求；注册期校验已有（`registerStage`），但运行期零容错。
- **改法**：为每个阶段包 `try/catch` + 可配超时（如 50ms），异常记入 trace 并跳过该阶段；把阶段显式分类为「增强型（fail-open）」与「安全型（fail-closed，如脱敏/拦截）」；换号重试继续从 `turn.rawBody` 重新应用全部阶段。
- **验收**：注册一个故意抛错的增强阶段，请求仍成功且 trace 记录跳过；安全阶段抛错时请求被拒。

### P0-3 `.env` 首次改写前备份
- **缺口**：`config.ts` 已逐行保留未知键并原子写，但网关首次改写 `.env` 前没有留下原始快照，误配后无法回滚。
- **改法**：在首次由网关改写 `.env` 时，先 `copyFileSync` 到 `data/backups/env-first-write`（0o600），仅一次；后续写入不覆盖备份。
- **验收**：首写产生备份、二次写不覆盖；备份文件权限为 0600。

## 四、P1：中等改造、高价值

### P1-4 按 scope 的整套配置档（profile）
- **缺口**：`project-scope.ts` / `session-ledger.ts` / `memory-store.ts` 已按 `proj_xxx` 隔离记忆与账本，但没有"一键整套存档/切换"。
- **改法**：新增 `profile-store.ts`（基于 `atomic-store`），payload 含：账号分组、兜底模型开关/模型、outpost 工具开关、上下文预算参数、记忆 scope 引用；`admin-routes.ts` 加 CRUD + 切档端点（切走前自动把当前状态存回原档）；dashboard 加"当前档 / 切换档"控件。
- **收益**：多项目用户（工作/私人/测试）秒切，与现有 scope 体系天然对齐。
- **验收**：切档后请求走新配置；切回恢复；自动存回原档。

### P1-5 客户端 Key 的"预留 + 结算"并发预算
- **缺口**：`client-keys.ts:39-43` 的 `maxRequests` / `maxConcurrent` 是计数型限制，没有"按 token 预留、结束结算"的额度模型，并发下可能超发。
- **改法**：请求进入按 `body 字符数/4 + 平均输出` 预留，累计 `used + reserved < cap` 才放行；流式结束按真实 usage 结算（文本协议无精确 usage，用字符数近似并在 trace 标明"估算"）；支持日历窗口 + N 天周期双模式；**额度读数未知时 fail-closed**（503 + `Retry-After`）。
- **风险**：估算精度有限，需明确标注，避免误导对账。
- **验收**：并发不超发测试；未知额度返回 503。

### P1-6 全量配置导出 / 导入
- **缺口**：只有凭证的导出导入，网关设置 / 模型目录 / dashboard 设置没有整体备份手段。
- **改法**：`admin-routes.ts` 加 `/v1/admin/config/export` 与 `/v1/admin/config/import`；导出 JSON 含 schema version，敏感 Key 只留掩码/hash 不明文；导入做版本校验 + 原子替换，支持选择性合并。
- **不采纳**：cc-switch 的 `ccswitch://` Deep Link——我们没有桌面壳与系统协议注册。
- **验收**：导出 → 清空 → 导入后功能一致；导出物不含明文密钥。

## 五、P2：较大改造、择机

### P2-7 记忆库生命周期（kind / status / candidate）
- **缺口**：`memory-store.ts` 有 scope + 预算注入 + 相关性检索 + forget，但没有 kind（profile/preference/rule/fact/procedure/episode）、status（active/candidate/archived/superseded）、origin、pinned，也没有 candidate 审核与定期去重。
- **改法**：fact 增加可选字段（向后兼容旧数据）；digest 只在变更时重算以保住 prompt cache；Agent 写入先进 candidate，用户确认后 active；先做轻量字符 Jaccard 去重（本地筛选后再交给模型判定）。
- **风险**：改动核心数据，须在现有 53 个测试文件基础上补覆盖。

### P2-8 多文件 journal + 手改识别 + lastgood
- **缺口**：`atomic-store.ts` 有原子写，`pool-state-store.ts` 有 corrupt backup，但缺跨文件 journal（profile + pool + config 联动变更）、"最后写入 hash"比对（用户手改识别）、`lastgood` 备份。
- **改法**：先记意图再逐个写，中断后下次读续做；hash 不符视为用户手改，同步/整理不覆盖；解析失败当"未知"并报错而非当空。
- **风险**：高，涉及数据完整性核心路径，必须在测试全覆盖后再动。

### P2-9 "未吐字节才切换"的 committed 语义
- **待确认**：`turn-stream-runner.ts` / `engine.ts` 已有换号与恢复机制，但需先验证是否已严格保证"一旦向下游发出任何字节就不再切换账号/兜底模型"。
- **改法**：若缺失，加 `committed` 标志，切换前只做无副作用探测，失败账号进冷却而非立即重试。
- **验收**：构造中途失败场景，确认不会出现两个账号的半截回答拼接。

## 六、明确不适用（避免误导）

- **四协议互转 / 多供应商切换 / 聚合 Stack**：我们只有 AWS Quick 单一上游、文本协议，没有异构标准协议间互转，也没有"客户端原生模型列表注入"。
- **Tauri / Wails 桌面壳、托盘、系统托盘快切、Deep Link 系统注册、macOS 签名公证**：我们是无头网关 + Web 管理台。
- **Bun 插件宿主 / moejs（Go 内嵌 JS）/ QuickJS 用量脚本**：我们本身就是 Node.js，用原生 TS 实现流水线即可，引入额外运行时只增体积与攻击面。
- **本地 PII/BERT（1.6GB）+ 语义嵌入（135MB）模型**：与轻量无头网关定位冲突，先用 `redactSecrets` 等轻量方案。
- **从 Agent 配置文件/钥匙串发现订阅账号**：我们是 AWS Quick 网页 OAuth PKCE + Web Cookie 自有账号池。
- **加密云同步**：账号池凭据同步有安全顾虑，且无多端场景，不建议近期做。

## 七、验收基线

- 单元测试：`npm test`（= `npm run build` + `node --test dist/test/*.test.js`），当前 53 个测试文件。
- 前端模板：`test/console-three-pages.test.ts`（用 `vm.Script` 校验生成的 HTML，dashboard 改动必跑）。
- 补丁一致性：`node scripts/verify-patch-restore.mjs`（当前补丁已被合并为 3 个 replayable patch，改动前确认基线）。
- 真机验证（涉及路由/账号时）：`npm run verify:switch`、`npm run verify:cross-window`。
- 任何网关代码改动通过验证后，**按既有安全流程重启 3456 网关**（不要动 18780 outpost）。

## 八、建议实施顺序

1. **第一批（P0）**：P0-2（阶段 fail-open）→ P0-1（亲和持久化）→ P0-3（首写备份）。三者互不依赖，可并行实现、统一质检。
2. **第二批（P1）**：P1-4（配置档）→ P1-6（全量导出导入）→ P1-5（Key 预留结算）。
3. **第三批（P2）**：先做 P2-9 的验证，再评估 P2-7 / P2-8。
