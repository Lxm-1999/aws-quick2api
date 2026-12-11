# 网关代跑工具的安全边界

本文说明这台网关上**哪些工具会在网关主机（Windows）上真实执行命令**，以及关掉某个开关能不能收紧攻击面。

结论先说：**`GATEWAY_POWERSHELL_ENABLED=false` 不是安全措施**。关掉它只是少一个入口，网关仍会代跑 `run_python` 和全部 `local_*` 工具，两者都能在主机上执行任意代码。

---

## 一、三个开关各自管什么

| 开关 | 当前值 | 控制什么 | 关掉后 |
| :--- | :--- | :--- | :--- |
| `GATEWAY_POWERSHELL_ENABLED` | `false` | 网关内置 `run_powershell` | 该工具不再声明、不再执行 |
| `GATEWAY_PYTHON_ENABLED` | **未设置（默认 true）** | 网关内置 `run_python`，在本机执行 Python 片段（不限文件系统与网络） | `run_python` 不再可用 |
| `GATEWAY_URL_FETCH_ENABLED` | 未设置（默认 true） | 网关内置 `url_fetch`，由本机发起 HTTP 请求 | `url_fetch` 不再可用 |
| `OUTPOST_LOCAL_TOOLS_ENABLED` / `_EXECUTE` | 均 `true` | 把 quickwork-agent 的 41 个 `local_*` 工具注入并**由网关执行**（读文件、ripgrep、跑 python、列目录…） | `local_*` 不再声明 |

`src/core/gateway-tool-loop.ts:250` 的启用条件是三者**取或**：

```ts
enabled: isGatewayPowerShellEnabled(env) || isGatewayPythonEnabled(env) || isGatewayUrlFetchEnabled(env)
```

所以只关 PowerShell，循环照跑，`run_python` 与 `local_*` 照常在本机执行。

## 二、实际能力

持有网关子密钥（`sk-aq-...`）的任何客户端，都可以让模型发出 `run_python` / `local_*` 调用，网关在本机执行并回灌结果：

- `run_python`：任意 Python 3 片段，**不限制文件系统与网络**（工作目录按租户 scope 的 SHA-256 前 16 位隔离，跨调用保留，但不同网关密钥之间互不可见）。
- `local_*`：41 个工具，含 `local_ripgrep`、`local_folder_list`、`local_run_python_outpost_local` 等，同样在本机执行。

换句话说：**拿到子密钥 = 能在这台机器上执行代码**。

## 三、目前为什么可接受

- `HOST=127.0.0.1`：网关只监听回环，外部无法直连。
- 子密钥不外泄：`sk-aq-...` 只存在 `gateway-keys.json`，该文件已加 Windows 拒绝 ACL（沙箱组不可读，见 `src/core/secret-acl.ts`）。
- 本机是可信单人环境。

这三条同时成立时风险可控。任一条不成立，就必须重新评估。

## 四、要真正收紧时怎么做

同时关掉三个本地执行入口（缺一不可）：

```dotenv
GATEWAY_POWERSHELL_ENABLED=false
GATEWAY_PYTHON_ENABLED=false
GATEWAY_URL_FETCH_ENABLED=false
OUTPOST_LOCAL_TOOLS_ENABLED=false
OUTPOST_LOCAL_TOOLS_EXECUTE=false
```

**代价**：本地 `run_python`、`url_fetch` 与全部 `local_*` 失效。上游云端沙盒工具被拦时（`Blocked built-in cloud workspace tool`），模型将没有本地替代品，只能退化成纯文本回答 —— 这正是 `local_*` 当初被引入的原因。

如果只想减少一个入口而不失去本地能力，可以只关 `OUTPOST_LOCAL_TOOLS_EXECUTE`（保留网关自己的 `run_python`），此时 `local_*` 仍会声明但不由网关执行。

## 五、与其他开关的关系

`ALLOW_CLOUD_SANDBOX_TOOLS=true`（当前值）让上游在自己的云端沙盒里跑工具，结果留在上游一轮内，模型看不到 `cloud_tool_hijack`。它与本机的 `run_python` / `local_*` 是两条独立路径：

- 云端沙盒：代码跑在 AWS 那边，碰不到本机文件。
- 本地执行：代码跑在这台 Windows 主机上。

所以 `ALLOW_CLOUD_SANDBOX_TOOLS=true` 并不降低上面第三节说的本机风险，它反而让模型少用本机工具（因为它自己就能算）。

## 六、相关代码位置

| 关注点 | 位置 |
| :--- | :--- |
| 循环启用条件（三开关取或） | `src/core/gateway-tool-loop.ts:250` |
| `run_python` 声明与执行 | `src/core/gateway-python.ts`、`src/server.ts` 的执行分流 |
| `local_*` 注入与执行 | `src/core/outpost-local-tools.ts`、`src/server.ts` |
| `url_fetch` | `src/core/gateway-url-fetch.ts` |
| 敏感文件 ACL | `src/core/secret-acl.ts` |
