# ADR-0021：执行期活工作记忆（Live Pinwhy）、热冷分离预算护栏与双轮稀疏 Critic

- **状态**：Accepted（经真机 A/B 实证校准）
- **日期**：2027-01-02
- **代码锚点**：`src/kernel/state/pinwhy_projection.ts`、`src/kernel/state/live_memory.ts`、`src/kernel/state/dead_end_revival.ts`、`src/kernel/state/evidence_gate.ts`、`src/kernel/state/state_store.ts`、`src/kernel/state/snapshot_renderer.ts`、`src/kernel/security/scope_cross_run.ts`、`src/kernel/collab/collab_tasks.ts`、`src/kernel/collab/collab_runtime.ts`、`src/kernel/runtime/compaction_policy.ts`、`src/kernel/collab/collab_context.ts`、`src/kernel/runtime/session_tree.ts`、`src/kernel/llm/model_escalation.ts`、`src/kernel/llm/model_profile.ts`、`src/kernel/llm/sse_bridge.ts`、`src/kernel/llm/llm_proxy.ts`、`src/kernel/runtime/task_session.ts`、`src/pi-extensions/env-and-scope-guard.ts`、`src/strategy/conclude.ts`、`src/strategy/preflight/index.ts`、`src/strategy/critic.ts`、`src/strategy/team.ts`、`studio/server/reader.ts`
- **验证测试**：`tests/live_memory_and_thinking.test.ts`（含活工作记忆、祖先目录安全边界、零输出截断不涨顶、冷压缩/冷总结协议对齐与 `warmConclude` 超时取消、双轮稀疏 Critic、信任边界、Delta Conclude 演化闭环与 Studio 事件格式对齐测试）

## 背景（Context）

结合 46 个历史 Run（377 条挑战记录、4,385 个 Pinwhy 节点、1,881 次 Conclude）的定量挖掘、架构评审以及真机对照实证，定位到制约长程难题与单模型部署的内核瓶颈：
1. **记忆层“状态不可信、口径分裂、只增不关”**：
   - 执行期 `.pinwhy` 此前仅在 `preflight` 与阶段末 `conclude.ts` 写入，执行中全程几乎为空；
   - 188 条 `[BLOCKING]` 异常关闭率为 0%，Conclude 非增量盲写引发多段 Xerox 复印膨胀，`fallbackConclude` 将 `warm_conclude_empty` 自身报错注入 31 个节点；
   - `assets.json` 混入伪凭据与本地 Docker 测试壳，触发 `reopenBlockedDeadEnds` 静默批量复活（占全历史 81.9% 的 `patch` 事件，导致死路被成批清零）；
   - `snapshot_renderer` / `live_memory` / `team` / `critic` 4 处各自手写 `replay()` 过滤，且 `studio/server/reader.ts` 因读错字段名（`ev.patch` vs `ev.set`、`cp.ts` vs `cp.at`）静默丢弃全部 `patchNode` 状态演进与 checkpoint 时间戳。
2. **热会话缓存与冷辅助调用混为一谈，以及零输出截断放大**：
   - 跨厂商规范（Anthropic / OpenAI / DeepSeek / vLLM）与真机受控探针一致证实：**热会话中盘变更 `thinkingLevel` / `reasoning_effort` 会直接打穿 Prefix KV-Cache**；
   - 相反，同会话压缩（Pi `compact()`，显式声明 `cacheRetention: "none"` 且不传 `reasoning`）与 `fallbackConclude` 本质上是 `c=0` 冷辅助调用，却因未封顶 `max_tokens` 与自建 OpenAI-compatible 端点忽略顶层 `enable_thinking: false`，导致压缩/兜底总结耗时 120–141 秒甚至超时丢产出；
   - `adaptive_tokens` 此前未区分「有可见正文/工具调用被腰斩」与「纯内部思考零输出耗尽」，将单次思考死循环错误放大成全局 `64k` 天花板，连带造成同 run 上下文迅速爆窗。

**核心设计哲学**：
> 记忆系统最重要的能力，不是记住更多，而是准确区分**发生过什么**（不可变审计日志）、**现在什么仍然成立**（单一活跃投影），以及**凭什么相信它**（机器可验 vs 证据门禁 vs 临时推断的严格信任分层）。

## 决策（Decision）

1. **四层正交记忆契约与单一活跃投影（`src/kernel/state/pinwhy_projection.ts` + `src/kernel/state/live_memory.ts`）**
   - **信任边界加固**：
     - 停止 `upsertCredential` / `upsertInternalHost` / `upsertPivot` 在后台自动触发 `reopenBlockedDeadEnds` 静默篡改死路状态（带 `excluded_scope` 的死路交由模型/Critic 自主判断，显式复活方法保留兼容）；
     - `isNoiseCredential` / `upsertPivot` 拦截被拒假 Flag、`UNKNOWN`/`UNREAD` 占位、代码魔数常量注释及本地 Docker 测试壳；`recordBootstrapFact` 同挑战幂等防跨 Pass 重复写入；
     - `evidence_gate.ts` 与 `fallbackConclude` 轨迹提取器双重拦截 `conclude turn` / `warm_conclude_empty` / `zero tokens` / `team pool` 元噪声。
   - **状态演化闭环（Delta Conclude）**：
     - `conclude.ts` 在指令尾部附带极简活跃节点 ID 索引（`formatActivePinwhyIndexForConclude`），支持 `resolved_blockers`（经 `patchNode` 将已解决阻塞标为 `done`）与 `supersedes`（仅当新事实通过 `EvidenceGate` 时将旧事实标为 `superseded`），并统一执行带数字/十六进制字面量指纹保护的防 Xerox 标题去重（`isDuplicateMemoryTitle`）；不可变事件流 `.pinwhy/events.jsonl` 100% 保留完整历史。
   - **唯一只读解释口径 + Studio 对齐**：
     - `projectActivePinwhy()` 统一服务 `live_memory`（Compaction / `team` Spawn / Rewind）、`team`（Pass 2）、`critic` 与 `snapshot_renderer`（Relay），并排除 `collabTask`、`superseded`、`done`、`bootstrap` 与元噪声（`mode="clean"` 继续严格禁注）；
     - 修复 `studio/server/reader.ts` 读取 `ev.set ?? ev.patch` 与 `cp.at ?? cp.ts`，使人类在 Studio 看到的活状态与 Agent 完全一致。
   - **3 个结构化执行期被动写边界（Worker 零记账、零额外 LLM 调用、全量过 `EvidenceGate`）**：
     - 队友完成态 4 锚点 `idle_report`、`team_tasks` 终态、稀疏 Critic JSON `exhaustedPaths`。刻意**不**通过脆弱正则反解析自由 Markdown 压缩正文（Pi 自身在 `SUMMARIZATION_PROMPT` 与 `TURN_PREFIX_SUMMARIZATION_PROMPT` 间动态切换）。

2. **热冷分离预算护栏与通用安全边界加固**
   - **热会话锁死静态思考配置**：移除会穿透前缀缓存的单模型中盘 `relief_thinking` 降档机制，保留独立强模型原地升档与显式低基线（如 `medium`）下的 `post_compaction_stagnation` 升档；历史 `reasoning_content` 遵循四家工具循环协议与 KV-Cache 不变量保持原样回放；
   - **零输出截断禁止抬顶（`sse_bridge.ts` + `llm_proxy.ts`）**：仅当 `finish_reason="length"` 且本轮实际产出可见正文或工具调用（`hasVisibleOutput === true`）时才允许 `adaptive_tokens` 上浮 `max_tokens`；纯思考零输出耗尽记 `length_zero_output_no_bump`，严禁污染全局上限；
   - **冷辅助调用有界且按协议关闭思考（`model_profile.ts` + `compaction_policy.ts` + `conclude.ts`）**：
     - `SECURITY_COMPACTION_INSTRUCTIONS` 通用约束摘要篇幅（`<= 1,500` 词 / `<= 6,000` 字符，禁止复抄题面与环境清单）；代理层对 `x-fruit-compaction: 1` 封顶 `8192` tokens 且跳过 `adaptive_tokens` 自动放宽，并在非 DashScope 端点将 Pi 显式发出的 `enable_thinking: false` 镜像到 `chat_template_kwargs.enable_thinking = false`；
     - `warmConclude` 超时/异常时显式 `abort()` 在途 RPC 流防幽灵请求空跑；冷 `fallbackConclude` 使用 `buildColdSummaryRequestParams(modelId, 4096)` 按协议关思考并限长；
   - **Layer 1 `bash`/`pty` 祖先目录封锁（`scope_cross_run.ts`）**：同步封锁指向 `$HOME`（当前挑战、`src/tools/`、`src/skills/` 之外）以及 `runs/` 直接父目录的命令路径，杜绝 `find /home/<user>` / `find $HOME` / `ls ~` 越界扫描。

3. **长程双轮稀疏停滞 Critic（`src/strategy/team.ts`）**
   - Trigger B 异步停滞 Critic 上限由 1 轮提升至最多 **2 轮/Pass**；第 2 轮须等待前序完成且再经历完整轮次（`criticMinTurns`）与时间冷却窗（`criticMinElapsedMs`）且剩余时间充足（`> criticMinRemainingMs`），并天然消费活 Pinwhy 中已沉淀的前序死路与事实；语义判定 `on_track` 仍保持完全静默。

## 放弃的备选（Alternatives Considered）

1. **单模型中盘 `relief_thinking`（`set_thinking_level("low")`）**：真机对照与受控探针证实其跨主流厂商（Anthropic / OpenAI / vLLM）均打穿 Prefix KV-Cache，且弱约束无法阻止长思考失控，综合负 ROI；经实证后主动做减法移除。
2. **用正则从 Pi 自由 Markdown 压缩摘要反向抽节点进 Pinwhy**：Pi 在普通压缩与 split-turn 压缩间使用两套不同模板且模型自由增减标题，真机 4/4 次产出 `0/0`；调正则易严重过拟合，经实证后主动做减法移除。
3. **中盘剥离历史 `reasoning_content` 省上下文**：违反 DeepSeek / Anthropic / Qwen 工具循环官方协议并立即破坏 Prefix KV-Cache；根因是零输出 `length` 误抬全局 `64k` 天花板，按第一性原理保留回放并修根因。
4. **向 Worker 暴露 `record_fact` / `record_dead_end` 记账工具**：违反 Worker 零记账原则（ADR-0002）且易引发低质刷图谱；放弃。

## 后果与演进边界（Consequences）

- **正面收益**：不新增任何工具、不增加任何 LLM 记账调用、严格守护 Prefix Cache 与 `clean` 隔离的前提下，把 Pinwhy 激活为可信共享活记忆；同时通过热冷分离控制律将冷压缩/兜底总结从 120–141s 压回到秒级，并封死 `$HOME` 祖先目录越界通道。
- **已知边界**：活工作记忆提取刻意保守（强制要求真实工作区文件锚点），无磁盘产物的纯口头推断不会自动入图，以宁缺毋滥换取零幻觉污染。
