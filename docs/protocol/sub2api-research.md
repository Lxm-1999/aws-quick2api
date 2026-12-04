# subapi / sub2api 调研结论

## 命名

- `sub2api` 与 `subapi` 不是同一个项目名。
- 主流项目是 **Wei-Shaw/sub2api**（CRS 2.0，Go + Gin + Ent + PostgreSQL/Redis，当前活跃）。
- 前代是 **Wei-Shaw/claude-relay-service**（CRS 1.x，Node.js），README 明确写明迁移到 CRS 2.0 (sub2api)。
- GitHub 上的 `mgopic18/subapi` 等只是小型同名仓库，与本次架构参考无关。
- 本项目口语里的 “subapi” 通常指 `sub2api`。

## 可借鉴点

1. **会话标识与账号解耦**：sub2api 用 `session_id` 等标识派生会话哈希，再按 group + hash 做调度兼容；关键思想是把“对话身份”和“执行账号”分成两层。
2. **真用户消息与工具回调区分**：工具结果不应占用新一轮用户调度槽，也不应触发新的会话绑定。
3. **有界缓存**：`sessionMemoryCache` 采用条目数 + 字节数双上限、TTL 与 sweep，适合网关侧会话缓存。
4. **平滑迁移**：会话 hash 换算法时新键主读、旧键回退、双写过渡、旧键 TTL 更短。
5. **SSE keepalive/压缩边界**：长流式请求需要稳定的 keepalive、压缩触发信号与回退路径。

## 不照搬

- PostgreSQL + Redis 多实例架构：本网关是单进程 Node + 本地 JSON 落盘（`pool-state.json` / `session-ledger.json` / `memory-store.json`）。
- 账号级强串行：会显著降低吞吐；本网关用并发上限、配额池、熔断和热会话复用实现流量调度。
- OAuth 一次性 session marker：与 AWS Quick 热续传/无痕会话模型不一致。
- “无共享记忆”本身：本项目的网关本地记忆库按项目路径哈希 `proj_xxx` 隔离、跨 Key/账号共享，账号只是流量通道，已经更贴合目标。

## 与本项目当前架构的对应

| sub2api 思路 | 本项目实现 |
|---|---|
| 会话身份与账号分层 | `conversationKey` + `session-ledger.json` + `memory-store.json`，账号只按负载/配额/熔断调度 |
| 用户隔离 | `turn.scope = clientKeyId ?? "master"`，记忆按项目路径哈希 `proj_xxx` 隔离、跨 Key/账号共享 |
| 重启保留 | 账本与记忆原子写 JSON，启动时载入 |
| 换账号不丢上下文 | 冷启动从本地账本合并重放，记忆按 scope 注入；`rekeySlot` 只维护诊断/热会话别名 |
| 长会话压缩 | `context-compactor.ts` + 账本增量 |
| SSE keepalive | `turn-stream-runner.ts` / server 层已有 keepalive 与延迟刷新控制 |

## 状态

调研完成：作为架构参考，不引入外部数据库/Redis，不增加跨项目依赖。
