# Changelog

## 未发布

### 新增
- **ZCode** 来源:Electron 桌面 AI 编程工具,会话全部存放在
  `~/.zcode/cli/db/db.sqlite` 的 `session` / `message` / `part` 三张表。
  支持浏览/搜索/编辑/追加/改名/删除/统计
  - 流式碎片合并:ZCode 把一段思考或回复拆成几十个 part 连续写入,
    阅读时合并成一块;保存时写回该 run 的首个 part 并清空其余,
    part 行数与顺序完全保持原样
  - harness 噪声过滤:`agent_runtime` 的 todo_reminder / total_tokens_reminder
    等 `uiVisibility: hidden` 消息默认不显示
  - 子代理会话(`task_type = subagent_child`)标记为子代理,可按开关隐藏
  - 大库友好:9 GB 数据库冷扫约 2.4 s、热扫 0.05 s(按 `time_updated` 缓存统计)

## v1.1.0 (2026-11-27)

### 新增
- **OpenClaw** 来源:Claude Code 兼容分叉,会话格式与 Claude 完全一致
  (`~/.openclaw/projects/<路径>/<id>.jsonl`),复用 `claude_store` 参数化扫描,
  支持浏览/搜索/编辑/追加/删除/链修复/转生/意识上传/一键 resume

## v1.0.0 (2026-11-17)

首个正式发布。

### 会话来源(10 个)
- Claude Code、Codex
- OpenCode 2.x(sqlite,全功能编辑:seq 分配器同步 + backup API 快照 + 行级外部修改守卫)
- Gemini CLI、Qwen Code(目录哈希反查还原项目名)
- Goose、Cline、Roo Code
- Kiro IDE(探测式解析 workspaceStorage)
- OpenClaw(Claude Code 兼容分叉,复用 claude_store 参数化)

### 核心功能
- 统一列表:浏览/筛选/排序/按项目分组/统计,来源徽章专属配色
- 全局搜索:jsonl 行搜 / JSON 记录搜 / sqlite 全文三路分派,命中跳转到消息
- 编辑:文本 + Raw JSON 双模式;删除自动连带工具调用配对;Claude 自动修复 parentUuid 链
- 转生:任意来源 → Claude / Codex / OpenCode / Gemini / Qwen / Goose / Cline / Roo / JSON
- 意识上传:自包含可移植包,目标机器零依赖恢复
- 批处理:批量收藏/归档/导出/删除/上传/转生
- 中英双语界面

### 工程化
- 持久化扫描缓存(311MB 扫描 1.03s → 0.03s)
- 懒加载 + 后台线程,连点不吞点击
- 写前自动备份 / 外部修改检测 / 原子写入
- GitHub Actions:CI selftest + 打包,tag 触发自动 Release
- MIT License + 免责声明
