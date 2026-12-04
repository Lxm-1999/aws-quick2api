# 本地补丁集

上游迭代很快（v0.1.26 → v0.1.30 只用了几天）。我们的改造以**可重放的补丁**存放，目的是让上游升级不再靠人工记忆逐处重打——漏掉一处往往**不报错、只是静默失效**（v0.1.30 上漏了 `ledger: this.ledger`，账本照常构造、key 照常解析，但每轮什么都不写，客户端一截断就失忆，全程零报错）。

## 唯一可信的验收门

```bash
node scripts/verify-patch-restore.mjs
```

它从**上游 tag**（`manifest.baseline`，默认 `v0.1.30`）导出干净树 → 按 order 重放全部补丁 → 与当前源码逐字节比对，并检查两类漏网：git 里有改动但补丁没覆盖的文件，以及补丁额外生成、删除或修改的文件。未声明的上游文件也会在重放前后做哈希核对。

### 为什么必须用它，不能用另外两个

| 检查 | 为什么会假绿 |
|---|---|
| `git apply --check` 对着工作区 | 改动已在工作区，正向必然失败，脚本于是回退到 `--reverse --check`。**「能撤销」被当成「能应用」**——2026-12-02 审查时 3 个补丁全部显示可应用，实际在 v0.1.30 上一个都打不上 |
| 往返测试但 baseline 默认 `HEAD` | HEAD 已含全部改动，补丁无事可做，逐字节比对必然一致。**基线必须是上游 tag，不能是 HEAD** |

`verify-patch-restore.mjs` 会拒绝 `baseline == HEAD` 并以退出码 2 报错，就是防第二种。

## 怎么用

```bash
# 上游升级后
git fetch origin --tags
git merge <new-tag>                          # 冲突显式暴露，不要 --3way 静默吞掉
node scripts/verify-patch-restore.mjs <new-tag>   # 逐字节验证能否完整还原
npx tsc --noEmit
npm test
```

先只看不改：

```bash
node scripts/apply-local-patches.mjs --check   # 待应用 / 已在工作区 / 与新版不符；不是重放证明
node scripts/apply-local-patches.mjs --verify  # 只跑实现断言，不验证能否重放
```

> Windows 注意：`core.autocrlf=true` 会让工作区是 CRLF 而补丁是 LF。`apply-local-patches.mjs` 用 `--ignore-whitespace` 兼容；`verify-patch-restore.mjs` 用 `git archive` 导出（保持 LF），所以它的逐字节结论不受行尾影响。

## 设计要点

- **一个补丁 = 一个功能域，文件不重叠**。某个域打不上，其余照常应用，报错直接告诉你是哪个功能坏了，而不是笼统的 "merge failed"。
- **`verify` 是断言网，不是验收门**。补丁能干净应用 ≠ 真的生效（v0.1.30 的漏传就是应用成功但完全不起作用）。断言防「实现被删、注释还在」的假绿——命中必须是实现标识，不能是注释里的字样。
- **删除动作也算改动**。`src/core/session-affinity.ts` 的删除写在 `30-memory-ledger` 里；校验脚本按 `diff --git` 两侧取路径，否则删除会被当成「补丁未生成」。

## 补丁清单（相对 v0.1.30，共 109 个文件）

| 顺序 | 功能域 | 文件数 | 关键点 |
|---|---|---|---|
| 30 | `memory-ledger` | 16 | 会话账本 / 重放规划器 / 上下文压缩器 / 记忆库 / 会话键 / 项目作用域，含删除账号亲和表 |
| 31 | `local-tools` | 16 | outpost 本地工具通道与网关侧工具闭环（41 工具优先的执行层）、工具桥接、提示管道、客户端画像、工具发现缓存 |
| 32 | `workspace-aux` | 16 | 工作区同步、辅助兜底模型、兜底渠道对象、配置解析（含代执行轮次预算）、密钥池、损坏池状态保护 |
| 33 | `console` | 15 | 管理台三页 UI、管理接口、engine 接线、错误分类、管理安全回归 |
| 34 | `infra-fs` | 28 | 原子写 + 重试、崩溃自恢复、上游错误分类与拒答识别 / 拒答重发、UA 分类、hash 时间戳清洗 |
| 35 | `docs-scripts` | 18 | 文档、运维脚本、补丁验收门、`.gitignore` |

每项的 `critical` 字段写了「这一域坏了会怎样」，冲突时先看它。

## 每次升级后必查

1. `node scripts/verify-patch-restore.mjs` —— 逐字节还原，唯一的硬门
2. `git check-ignore -q session-ledger.json` —— 账本含完整对话原文
3. `grep -q 'ledger: this.ledger' src/core/engine.ts` —— 账本是否真的在写
4. 端到端跑一次「截断客户端问最初的事实」，看 `session_ledger_key_recovered_by_content` 是否触发

## 已知的、故意不做的

- `tool-bridge.ts` 里 `HARD_SCHEMA_WIRE_CEILING`（44KB）保留两处：那是极端工具集（300-600+）的最后防线，只在 schema 大到塞不进单帧时触发，与 12KB 下限不冲突。
- 官方的 `send_lost_reissued`（消息丢失重发）和 `tree_sync` 对话树重建没做，判断收益低于风险。
