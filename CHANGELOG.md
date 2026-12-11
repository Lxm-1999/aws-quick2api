# 更新日志

## 未发布（upgrade/v0.1.39 分支，基于上游 v0.1.39）

基于上游 v0.1.39 合并后的增强，目标是让第三方客户端获得原生 API 调用体验。

### 新增

- **Bedrock Converse / InvokeModel 原生端点**：原生支持 `toolUse` / `toolResult`、流式事件流、SigV4 鉴权，模型 ID 的厂商前缀会自动归一化。
- **`run_python` 本地执行**：网关拦截上游云端沙盒的 `run_python`，改为在网关侧按租户隔离执行，并把结果整环回灌给模型。
- **内容过滤恢复**：概率性 `content_filter` 先同号重试再换号；请求带有网关追加的推理指令（`-max` / task-lane 档位）时，先去掉该指令在同一账号重试一次（`directive_strip_retry`），之后同一轮的换号重试也不再追加。
- **软拒答换号**：软拒答（`soft_refusal_retry`）会真正换到另一个账号重试。
- **输出上限**：客户端 `max_tokens` 会以 `stop_reason=max_tokens` / `finish_reason=length` 落实。
- **自愈事件指标**：`runtimeStats().recovery` 按事件标签和账号槽位累计次数，见 `docs/operations.md`。
- **按账号的首包延迟与思考字符数**：`runtimeStats().recovery.latencyBySlot` 统计每个账号槽位的平均/最大首个真实输出耗时和平均思考字符数，只含数字，不含内容。
- **金丝雀探针**：`npm run canary`，用于发现渠道被整体拦截。
- **夜间真实上游探测**：`.github/workflows/nightly-canary.yml`，仅在配置了 `GW_BASE` / `GW_KEY` 两个仓库 secret 时运行，默认回归测试仍只用录制夹具。
- **运维配置**：`ecosystem.config.cjs`（pm2）和 `docs/operations.md`。
- **实时回环检查**：`scripts/live-roundtrip.py`，对真实上游跑两轮并行工具调用。
- **拦截提示附撤回办法**：内容审核拦截说明末尾按请求的 `User-Agent` 附一段可选的「撤回被拦截消息」提示：识别出 Claude Code、Codex 时给各自的写法（取自其文档，未用真实客户端流量验证，Codex 一条发布前需重新核对），其它客户端给不含具体命令的通用提示。撤回只让之后的请求不再带上这条消息，不会让被拦截的文本通过检查。
- **文件级会话清理仅限 ZCode**：拦截后的自动清理只作用于 `User-Agent` 以 `ZCode/` 开头、声明了工具且请求体尾部没有工具调用或工具结果的请求；识别只看 `User-Agent`（自报，不是身份认证），不会对 Claude Code、Codex 或其它客户端的会话文件做任何写入或删除。被门禁拦下时日志有 `zcode_auto_trim_skipped`，详见 `docs/operations.md`。

### 变更

- `/v1/models` 的 `quick-balanced` / `quick-smart` 描述注明裸名默认不思考，README 增加“裸名与档位名的差异”说明。
- `/v1/models`（OpenAI 格式）现在真正返回每个模型的 `description` 字段，此前目录里写了描述但响应里没有输出。`quick-opus55` / `claude-opus-5-5` 的描述与 README 补充了裸名、`-high`、`-max` 的差异和实测结论：上游思考量不随 effort 缩放，`-max` 没有可测的智力提升，日常用裸名或 `-high` 即可。
- README 已知限制注明：上游任务流的思考量不随 effort 缩放，`budget_tokens` 和指令长度都不影响思考深度。
- 内容过滤的跨账号换号上限默认从 2 调到 4，并可通过 `CONTENT_FILTER_MAX_FAILOVERS` 配置（范围 0 到 10）。同一请求被多个账号连续过滤后才返回 400 `content_filter`；每多一次换号都会增加上游延迟，设为 2 即恢复旧行为。
- **账号过滤健康评分**：某账号过滤了一个请求、而同一请求换到其他账号后成功，才给它记一次过滤（`SLOT_FILTER_STRIKE_THRESHOLD`，默认 3，`0` 关闭）。连续达到阈值且期间没有成功，会短暂冷却 `SLOT_FILTER_COOLDOWN_MS`（默认 60000），不会自动停用账号。所有账号都拦截的内容触发型过滤不记分，一个坏提示词不会把整池账号冷却掉。
- **软降级前先换一个新账号**：云端沙盒工具被拦、同号重试用完后，网关先换到一个未试过的账号再试（`CLOUD_TOOL_BLOCK_FAILOVERS`，默认 1，范围 0 到 3），仍被拦才软降级。`CLOUD_TOOL_BLOCK_SOFT_FAIL=false` 时不启用这一步。
- **劫持重试耗尽后先换一个新账号**：上游反复调用云端工具（`cloud_tool_hijack`，例如 `recall_memories`、`run_python`）、同号重试用完后，不再直接把 502 抛给客户端，而是换到一个未试过的账号再试（`CLOUD_TOOL_HIJACK_FAILOVERS`，默认 1，范围 0 到 3，`0` 关闭），新账号重新获得自己的同号重试额度。
- **劫持重试时去掉网关追加的 effort 指令**：`-max` / task-lane 的“换另一种方法交叉验证”指令会诱导上游去调云端工具，因此上一次尝试带有该指令时，本轮剩余尝试都不再带。模型和 `thinking_effort` 保持不变。

### 修复

- **云端沙盒工具被拦不再以 403 打断任务**：重试预算耗尽后，若上游仍坚持调用被拦截的云端沙盒工具（`run_python`、`load_skill` 等）且尚未向客户端输出文本，网关改为返回一段带 `[gateway]` 前缀的说明文字和正常结束帧，并尝试解除该会话的粘性绑定，让下次请求可以换号；未执行任何操作，也不泄露任何内容。路径越权等安全拦截，以及已输出文本之后的拦截，仍返回 403。设置 `CLOUD_TOOL_BLOCK_SOFT_FAIL=false` 可恢复旧的 403 行为。
- 移除“关闭思考后重放 content_filter”的降级路径，恢复过程不再悄悄降低思考档位。
- 云端劫持重试时保持任务通道的线程键稳定。
- 带客户端工具的轮次不再让网关追加要求使用云端工具交叉验证的指令。
- 网关工具轮开头的文本改为实时流出，不再等本轮结束。
- 拒绝参数缺失的被截断工具调用。
- **思考后停止的续跑**：上游思考完就停止（没有文本也没有工具调用）时，网关在同一账号上最多续跑两次（`thinking_only_retry`）。此前第二次续跑如果再次停在思考后，会直接返回 502；现在改为循环重入，第二次续跑和它更强的提示都会真正执行。
- **续跑不再带网关的 effort 指令**：续跑保留调用方请求的思考档位，但去掉网关追加的“深入思考、交叉验证”指令文本，否则它与“现在直接回答”的提示相互矛盾，会让每次续跑在 max 档位多花 60 到 100 秒。只对续跑生效，之后换号仍会带上请求的 effort 指令。日志中的 `thinking_only_retry` 事件新增 `directive: "skipped"` 字段，便于直接确认。

### 不再做

- 继续加长或调优 effort 指令：实测思考量下降，还会触发内容过滤，已完整回退。
- 调大 `budget_tokens`：实测没有提升。
