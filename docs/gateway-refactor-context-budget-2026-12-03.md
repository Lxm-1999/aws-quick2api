# 网关整体重构：统一上下文预算（2026-12-03）

## 1. 起因：方向判断错误

上一轮我从三项功能（记忆库 / 兜底模型 / 工具自主）出发做局部优化，并得出"压缩阈值与 64KB 帧上限差 55 倍，是方向性错误"的结论。

**这个结论是错的。** 实测推翻了它。

## 2. 实测数据（推翻错误假设）

| 测试 | 结果 |
|---|---|
| 102KB 历史（1.6× 帧上限） | 200，11s，模型准确答出段数 |
| 2.21MB 历史（34× 帧上限） | 200，10s，准确答 "1200" |
| **4.87MB 历史（74×）** | **200，17s，准确** |
| **9.74MB 历史（149×）** | **200，16s，准确** |
| 压缩器触发次数（以上全部测试） | **0** |

**结论：上游分段帧机制强大，64KB 不是实际瓶颈，压缩器不需要在常规会话中触发。**

我一度按"对齐帧上限"把压缩触发降到 900K，实测会丢掉 80 个块——**主动删除上游本来能接受的内容，是有害的**。已撤销。

## 3. 真正的问题：6 个互不知情的预算

| 环节 | 原硬编码值 | 位置 |
|---|---|---|
| 单条工具结果 | 16,000 | local-tool-loop.ts |
| 整轮 feedback | 24,000 | local-tool-loop.ts |
| 记忆块 | 8,000 | memory-store.ts |
| 兜底输入 | 24,000 | aux-model.ts |
| system+tools | 44,000 | media-utils.ts |
| 压缩触发 | 1,200,000 | context-compactor.ts |

没有任何一方知道其他方预留了多少。一轮工具反馈可以超出记忆块已占用的空间，且无人察觉。

**实测约束**：system + tools 稳定占 34% 的 custom_prompt 预算（15KB / 44KB），这才是真实瓶颈。

## 4. 重构：单一预算账本

新增 `src/core/context-budget.ts`：

```ts
planContextBudget({ systemPromptBytes, memoryBlockChars?, toolFeedbackChars?, auxInputChars? })
  -> { customPromptBytes, systemPromptBytes, toolSchemaBytes, transcriptChars,
       compactionTriggerChars, memoryBlockChars, toolFeedbackChars,
       toolResultChars, auxInputChars }
```

### 设计要点

1. **toolSchemaBytes 永不饿死**：巨大 system prompt 不能把 schema 压成裸名字（实测会导致模型拒调工具）
2. **toolResultChars < toolFeedbackChars**：单条结果必须装进一轮，否则会被自己的 round cap 丢掉
3. **递增单调**：system prompt 越大，schema 份额只减不增
4. **compactionTriggerChars ≫ transcriptChars**：压缩是 backstop，不是常规步骤
5. **`describeBudget()`** 一次性输出全部配额，排障不用翻三个模块

### 接入点

| 消费方 | 接入方式 |
|---|---|
| 工具闭环 | `wrapWithLocalToolLoop({ toolResultChars, toolFeedbackChars })` |
| 记忆块 | `memory.buildBlock(scope, budget.memoryBlockChars)` |
| 兜底输入 | `auxInputBudget()` 经 `planContextBudget` 派生 |
| 压缩 | 保持环境变量优先（见下） |

## 5. 踩到的坑：显式参数覆盖了环境变量

压缩器内部是 `opts?.triggerChars ?? envInt("CONTEXT_COMPACT_TRIGGER_CHARS", ...)`，即**显式参数优先级高于环境变量**。

我一开始无条件传 planner 的值，导致 `CONTEXT_COMPACT_TRIGGER_CHARS` 失效——被一个用环境变量驱动压缩的测试抓到。已改为不传显式参数，让环境变量说了算。

## 6. 验证

| 项 | 结果 |
|---|---|
| 全量测试 | **522/522**（新增 8 条预算回归） |
| 补丁还原 | **116/116** 逐字节（全树 157 文件核对） |
| 真机预算生效 | 日志 `gateway_memory_injected chars:179 budget:8000` |
| 白话长会话 | Q1 项目定位 / Q2 入口 / Q3 依赖 / **Q4 复述第一问** 全部正确 |
| 增量模式 | `sent=117~1670`，无全量重放 |

## 7. 如实说明：仍存在的问题

| 项 | 状态 |
|---|---|
| 工具轮上限 12 | 真实任务可能超出（实测有 8/12/13 次调用的单轮） |
| 压缩触发点 | 仍是 1.2M 固定值，未与预算联动（因为不需要） |
| 24h 单会话 | 未实测连续 24 小时；已验证 9.74MB 历史可处理 |

## 8. 未提交

所有改动在工作区，未 commit。
