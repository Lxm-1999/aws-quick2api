# Vendored: ai-dialog-manager

## 来源

- 上游仓库：https://github.com/haczen/ai-dialog-manage（取自本目录 `README.md` 中的链接）
- 引入的上游提交或版本：TBD。引入时没有记录提交哈希，可参考本目录的 `pyproject.toml` 与 `CHANGELOG.md`。下次同步时请在这里补上提交哈希。

## 许可与版权

- 许可证：MIT，全文见本目录 `LICENSE`。
- 版权声明（原文照录自 `LICENSE`）：`Copyright (c) 2026 haczen`
- 再分发时须保留 `LICENSE` 文件及以上版权声明。

## 本仓库自有文件

下面这些文件不属于上游，同步时不能被覆盖或删除：

- `gw_bridge.py`：网关调用的无界面桥接脚本，通过 stdin/stdout 传 JSON，提供 `inspect` / `trim` / `restore` / `help` 命令。
- `gw_cli.py`：手动修剪命令行工具，复用 `gw_bridge.py` 的全部安全规则。子命令 `inspect`、`trim --seq N`、`restore`；`trim` 和 `restore` 默认 dry-run，加 `--apply` 才写入，`trim` 自动带上 `inspect` 的校验值，运行中的会话需加 `--allow-running`。夹具测试在 `tests/test_gw_cli.py`。也可以直接把 JSON 通过标准输入交给 `gw_bridge.py`（`inspect`、`trim`、`restore`、`help`）。
- `VENDOR.md`：本文件。

`adm/` 及其余上游文件一律不改，需要的行为都放在上面的自有文件里实现，以便直接用上游覆盖同步。

## 同步命令

在 Git Bash 中、仓库根目录下执行：

```bash
git clone --depth 1 https://github.com/haczen/ai-dialog-manage.git /tmp/adm-upstream
git -C /tmp/adm-upstream rev-parse HEAD   # 把输出记到上面「来源」一节
# Git Bash 里没有 rsync，用 cp -a 覆盖。上游不含 gw_bridge.py、gw_cli.py、VENDOR.md，所以自有文件不会被动到；
# 代价是上游已删除的文件不会被同步删除，需要时对照 git status 手动清理。
rm -rf /tmp/adm-upstream/.git /tmp/adm-upstream/__pycache__
cp -a /tmp/adm-upstream/. vendor/ai-dialog-manager/
git status -- vendor/ai-dialog-manager   # 确认自有文件没有被删
```

同步后检查 `gw_bridge.py` 用到的 `adm.config.APP_DIR`、`adm.config.ZCODE_DB`、`adm.zcode_store.connect_ro` 和 `connect_rw` 是否还在。

桥接脚本只能访问 ZCode 的会话库：目前 `gw_bridge.py` 只从 `adm` 导入 `config`、`zcode_store`、`util`（`gw_bridge.py:57-62`），不得导入 `claude_store`、`codex_store` 等其它客户端的存储模块。同步后在 `vendor/ai-dialog-manager` 目录下执行 `grep -n "claude_store\|codex_store" gw_bridge.py gw_cli.py`，应当没有任何输出。

## 运行时数据与隐私

- sidecar：`gw_bridge.py` 每次实际删除消息前，会把被删的 message/part 行原样写入 `%APPDATA%\ai-dialog-manager\gw-sidecar\<session_id>\<时间戳>.json`（没有 `APPDATA` 时用用户主目录）。里面是完整的对话内容。每个会话只保留最近 50 份，更早的会被自动删除；可用环境变量 `GW_SIDECAR_DIR` 改存放目录；`restore` 命令能把这些行放回库里。
- 审计日志：`gw_bridge.py` 目前不写单独的审计日志。如果以后加上，也会放在 `%APPDATA%\ai-dialog-manager\` 下，同样含对话相关数据。
- `%APPDATA%\ai-dialog-manager\` 下还有上游 GUI 的扫描缓存和备份目录（`backups/`）。
- 上述文件都含对话相关数据：不要提交、不要上传、不要附在工单里。

本工具只删除旧的上下文，不改写文本，不能让被拦截的内容通过安全检查。同样的文本再发一次，仍会被重新检查。
