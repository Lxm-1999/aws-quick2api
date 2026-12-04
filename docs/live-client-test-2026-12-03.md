# 三客户端真实会话实测报告（2026-12-03）

## 1. 测试条件

| 项 | 值 |
|---|---|
| 客户端 | ZCode 4.1.2 / Xiaomi MiMo / ChatGPT (Codex) 三开 |
| 网关 | 127.0.0.1:3456，v0.1.30，67 账号 |
| MiMo 链路 | UA `mimocode/desktop-c538fab ai-sdk/provider-utils/4.0.27`，39 工具 |
| MiMo 配置 | `model=c/quick-balanced-think`、`think=max`、完全访问权限 |
| 数据集 | `research/experiment.csv`，2400 行 × 5 列，203 缺失（8.5%），drugA@72 真实均值 37.88 |
| 脚本 | `verify-research-loop.mjs` / `verify-research-session.mjs` / `monitor-mimo-60min.mjs` |

## 2. 通过的项

### 2.1 链路与上下文

| 验证项 | 证据 |
|---|---|
| 三客户端同开 | 进程与窗口全部存活 |
| MiMo 走本网关 | trace 里 `mimocode` UA + slotId 轮换 |
| 单窗口上下文 | 追问暗号 3s 答对 `MIMO-ALPHA-77` / `CTX-MIMO-9` |
| 换号后上下文（MiMo 真机） | 禁用当前账号后准确回忆「package.json 1-38 行读过两次、README.md 1-20 行共 238 行」 |
| **连续 4 次换号** | 账号序列 `e2ef34f4a7 → 7201dfda88 → eb0a4f3d61 → b190980a80 → 4a8311a712`，上下文 3/3 记住 |
| 真实文件读取 | 读出 README.md 前 20 行，逐项核对全对 |
| 自我纠错 | 列 npm scripts 先说 15 个，随后自行纠正为 16 个 |

### 2.2 真实长任务（核心验收）

`verify-research-session.mjs` 三轮真实对话 + 强制换号：

| 轮次 | 换号 | 输出 | 真值核对 |
|---|---|---|---|
| T1 | — | 总行数 2400、response 缺失 203 | ✓ 与 fixture 一致 |
| T2 | 未生效（测试时序） | 203 | ✓ 上下文记得 |
| T3 | **成功** `189313e8e0 → 47b8158085` | control 52.68、drugA 37.88 | ✓ 与 fixture 完全一致 |

`verify-research-loop.mjs`：账本记录模型真实调用了 `run_python_outpost_local`，答案含 2400 / 203，无推诿。

### 2.3 工具闭环长任务

6 个目录连续调用：第一轮路径写错被 `path_not_allowed` 拒绝 6 次，**第二轮自行纠正**，6 个目录全部列出（src 8 项、test 46 项、scripts 20 项），输出是真实数据，无内部术语泄露。

## 3. 挖出并修复的 8 个真 bug

### 3.1 提示词自我否定执行能力（最关键）

**现象**：模型写出完全正确的 pandas/scipy/statsmodels 脚本后说「**脚本我没有运行过**」，要求用户上传 CSV。

**根因**：`tool-bridge.ts` 提示词写着 `I review and run everything myself` —— 直接告诉模型它不执行任何东西。而网关实际会执行 41 个 outpost 工具并回灌结果。

**修复**：改为正向声明网关执行的工具会返回真实结果，并用 `gatewayRunTools` 在提示词主体点名。不放在每条描述里，是因为 41 个前缀会撑破 24KB schema 预算（实测 24041 > 24000）。

### 3.2 工具轮结果从未落账（上轮引入）

`deltaFor` 实测为空，engine 在工具轮前固定了 `originalTranscriptText`。修复：新增 `onRoundFeedback`，真机账本现 24 条含 `[TOOL_RESULT]`。

### 3.3 工具轮写错会话（上轮引入）

KEY MISS RECOVERY 时 engine 在克隆对象改 `conversationKey`，回调读外层对象。修复：读本轮 turn 的 key，变异测试确认防线有效。

### 3.4 中文口语推诿全部漏拦

书面语已覆盖，但实测这些全 MISS：「我这边直接读取失败了：当前这一轮没有连上你的本机设备」「由你的编辑器脚本在本地执行」「把输出发给我」「在 AWS Quick 桌面端里发起」「先回答：**不能直接读**」。

修复后：**漏拦 0/8，误杀 0/6**（「这个函数不能直接读取文件」「结论：不能直接读，是因为流没关闭」正确放行）。

### 3.5 兜底模型输入无预算

整段冷重放（最长约 560KB）打进 8K–32K token 端点必 400。修复：`AUX_MODEL_MAX_INPUT_CHARS` 默认 24000，保头尾丢中间。

### 3.6 兜底模型自己的拒答被原样转发

修复：aux 回复也过 `isLikelySoftRefusal`，命中则丢弃并如实提示。

### 3.7 记忆块预算写死 2000 字符

≈6 条事实，其余 194 条每轮静默丢弃。修复：默认 8000、上限 48000、可配，并告知省略条数。

### 3.8 内部诊断泄露给用户

`[Gateway] Local tool round limit reached (3)` 直接显示在对话里。修复：模型侧保留精确数字，用户侧改为可操作措辞。

## 4. 确认非 bug 的项（排障结论）

| 疑点 | 结论 |
|---|---|
| `effort=max` 变成 `medium` | 首次测试脚本漏传 `output_config`；补上后为 `max`，**透传正常** |
| `hasThinking=false` | 上游本次未产生思考内容（空思考块），非网关吞掉 |
| T2 换号未生效 | 脚本在禁用后立即查询存在时序问题，T3 确认换号成功 |

## 5. 仍未解决

| 项 | 状态 |
|---|---|
| 60 分钟 6 轮监控 | 第 1、2 轮完成（上下文/记忆均 PASS），后 4 轮进行中 |
| MiMo 旧会话推诿历史 | 该会话历史已污染，新会话正常；网关无法回溯修正客户端历史 |
| 工具轮上限 3 | 长任务仍会撞上限，措辞已友好，但上限未调高 |

## 6. 当前状态

- 全量测试 **514/514**
- 补丁 **114/114** 逐字节还原（全树 155 文件核对）
- 网关 uptime 正常，err 日志 0 字节
- 测试污染的记忆事实已清空（blobs 0）
- 账号池 67/67 完整
- **未提交任何改动**
