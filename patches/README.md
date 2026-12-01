# 本地补丁集

上游迭代很快（v0.1.26 → v0.1.30 只用了几天）。我们的所有改造都以**补丁**形式存放，不直接改在上游源码上——否则每次升级都要人工逐处重打，而漏掉一处往往**不报错、只是静默失效**（v0.1.30 上漏了 `ledger: this.ledger`，账本照常构造、key 照常解析，但每轮什么都不写，客户端一截断就失忆，全程零报错）。

## 怎么用

```bash
# 上游升级后
git fetch origin --tags
git checkout v0.1.31 -- .            # 取上游新版本
rm -f src/core/session-ledger.ts src/core/replay-planner.ts src/core/context-compactor.ts
node scripts/apply-local-patches.mjs  # 自动重放全部补丁
npx tsc -p tsconfig.json --noEmit
npm test
node .local-fixes/verify-v0130-fixes.mjs   # 运行时行为验证
```

先只看不改：

```bash
node scripts/apply-local-patches.mjs --check   # 报告哪些能应用、哪些与新版不符
node scripts/apply-local-patches.mjs --verify  # 只跑验证命令
```

## 设计要点

- **一个补丁 = 一个功能域**。上游某处改动导致冲突时，失败的只有那一项，其它照常应用，报错会直接告诉你是哪个功能坏了，而不是笼统的 "merge failed"。
- **每项都带 `verify`**。补丁能干净应用 ≠ 真的生效（v0.1.30 的漏传就是应用成功但完全不起作用）。`verify` 是真正的验收门。
- **`01-new-files` / `03-compactor` 是 copy 类型**，只创建缺失文件，绝不覆盖已有内容，所以重放是幂等的。

## 补丁清单

| 顺序 | 功能域 | 关键点 |
|---|---|---|
| 01 | 新文件 | 账本、重放规划器、3 个测试。上游没有这些文件，永不冲突 |
| 02 | 账本接线 | **`ledger: this.ledger` 必须传进 runTurnStream**，漏了静默失效 |
| 03 | 压缩器本体 | 上游从不调用 compactFullTranscript，调用点在我们的补丁里 |
| 04 | 动态提示上限 | 44KB→57KB 按需放宽。**三处都要改**：入口判定、二次收紧、stage 闸门。只改入口会被二次收紧压回 44KB |
| 05 | schema 12KB 下限 | 上游是 4KB，大 system prompt 会把工具压成裸名字，模型拒调 |
| 06 | 错误码分类 | session_stale 可恢复、IDLE_TIMEOUT 归轮次超时、同槽优先重试 |
| 07 | hash 时间戳清洗 | 首条消息带时间戳会导致每轮 key 不同、丢失账号粘性 |
| 08 | .gitignore | **上游升级会覆盖它**，漏了会把对话全文暴露给 git |

## 每次升级后必查

1. `git check-ignore -q session-ledger.json` —— 账本含完整对话原文
2. `grep -q 'ledger: this.ledger' src/core/engine.ts` —— 账本是否真的在写
3. 端到端跑一次「截断客户端问最初的事实」，看 `session_ledger_key_recovered_by_content` 是否触发

## 已知的、故意不做的

- `tool-bridge.ts` 里 `HARD_SCHEMA_WIRE_CEILING`（44KB）保留两处：那是极端工具集（300-600+）的最后防线，只在 schema 大到塞不进单帧时触发，与 12KB 下限不冲突。
- 官方的 `send_lost_reissued`（消息丢失重发）和 `tree_sync` 对话树重建没做，判断收益低于风险。
