# 运维手册

## 进程守护与日志轮转（pm2）

```bash
npm run build
pm2 start ecosystem.config.cjs && pm2 save
pm2 install pm2-logrotate
pm2 set pm2-logrotate:max_size 20M
pm2 set pm2-logrotate:retain 7
```

- 日常重启用 `pm2 reload aws-quick2api`，不用再靠 netstat 找 PID。网关收到停止信号后约 4 秒内收尾（5 秒硬退出），`ecosystem.config.cjs` 的 `kill_timeout` 已留出余量。
- 日志文件名固定为 `gateway-out.log` / `gateway-err.log`，pm2-logrotate 按大小切分并保留 7 份。
- Windows 上也可以用 `pm2-windows-service` 注册为系统服务，或把 `pm2 resurrect` 放进任务计划程序。

## 健康检查

- `GET /healthz`（也可用 `/health`）：返回 `{ "ok": true }`。
- 从本机回环地址访问时，还会返回版本、运行时长、可用账号数和 `engine.runtimeStats()`，其中 `recovery` 是自愈事件统计（见下）。
- 容器或守护进程的存活探测直接用这个接口。

## 自愈事件指标

每次触发自动恢复（内容过滤重试/换号、软拒答重试、云端劫持重试、去指令重试等）都会计数，只记录标签名、账号槽位短 ID、次数和时间，不含任何请求或响应内容。

- 查看：`GET /healthz`（本机回环）或带管理员凭据的 `GET /v1/usage`，在 `runtime.recovery` 下：
  - `byEvent`：按事件标签累计次数，如 `stochastic_filter_failover`、`soft_refusal_retry`、`directive_strip_retry`。
  - `bySlot`：按账号槽位拆分，用来判断某个账号是不是被反复拦截。
  - `lastEventAt`：每种事件最近一次发生的时间。
  - `latencyBySlot`：按账号槽位统计已完成尝试的 `turns`（次数）、`avgFirstOutputMs` / `maxFirstOutputMs`（首个真实输出的耗时，不含网关自己的路由头）和 `avgThinkingChars`（平均思考字符数）。只有数字，不含内容。
  - `since`：开始计数的时间。计数在内存里，重启后清零。
- 怎么读：多个账号同时大量出现过滤类事件，多半是模型或渠道整体被拦；只集中在个别账号上，多半是账号本身的问题。`directive_strip_retry` 增多，说明网关追加的 effort 指令正在触发拦截。某个账号的 `avgFirstOutputMs` 明显高于其他账号，或 `avgThinkingChars` 接近 0，说明该账号被路由到了慢通道或被降级，可优先排查。

## 金丝雀探针

定时向运行中的网关发一条极小请求，渠道被整体拦截、报错、超时或返回空内容时以非零码退出。

```bash
GW_BASE=http://127.0.0.1:3456 GW_KEY=<网关密钥> \
CANARY_MODELS=claude-sonnet-5-5,claude-sonnet-5-5-max npm run canary
```

- 退出码：`0` 全部正常，`1` 至少一个模型失败，`2` 没配置 `GW_BASE` / `GW_KEY`。
- `-max` 档位实测约 80–110 秒，`CANARY_TIMEOUT_MS` 默认 180000，按需调整。
- 建议放进 cron 或任务计划程序，每 15–30 分钟跑一次，失败时由调度器告警。
- 密钥只从环境变量读取，不会打印，不要写进脚本或命令行历史。
- 夜间可选的真实上游探测：`.github/workflows/nightly-canary.yml`（每天一次，也可手动触发并指定模型）。仓库 secret `GW_BASE` / `GW_KEY` 没配置时会直接跳过，不会让 CI 变红；密钥只通过 secret 注入环境变量。

## 密钥管理

- 探测脚本一律从环境变量 `GW_KEY` 读取网关密钥，不要把 `sk-aq-…` 写进脚本。
- 如果密钥曾以明文出现在脚本或对话记录里，到管理台「网关子密钥」删除并重新生成。

## 长耗时请求

- 流式请求有保活帧；`RUN_IDLE_TIMEOUT_MS`（默认 10 分钟）和 `RUN_MAX_TIMEOUT_MS`（默认 15 分钟）限制单次运行，都远高于 `-max` 档位约 110 秒的实测耗时。
- 客户端断开连接时，网关会中止对应的上游请求，不会继续占用账号。
- 客户端自己的超时要设在 180 秒以上，否则 `-max` 档位会被客户端先掐断。
