# ADR-0008：Collab V2 — 全能型 Pi Lead、三态热保活池、原生 `--fork` 与策略分层双向信箱

- **状态**：Accepted
- **日期**：2026-12-28
- **代码锚点**：`src/kernel/collab/collab_mailbox.ts`、`src/kernel/collab/collab_tasks.ts`、`src/kernel/collab/collab_context.ts`、`src/kernel/collab/collab_ipc.ts`、`src/kernel/collab/collab_runtime.ts`、`src/pi-extensions/team-collab.ts`、`src/pi-extensions/team-member.ts`、`src/strategy/team.ts`、`src/kernel/runtime/pi_runner.ts`
- **架构文档**：[docs/learn/agent-collaboration.md](../learn/agent-collaboration.md)
- **验证测试**：`tests/collab_v2.test.ts`

## 背景（Context）
ADR-0001 引入的无 `bash` 只读 Lead + `LiveWorkerPool` 虽然打破了固定批处理 Waves 的慢尾阻塞，但在高复杂度实战（如 BCTF 2026 长程推理题）中暴露了四类结构性瓶颈：
1. **传话税过高**：Lead 没有执行工具，单链深度任务也要把侦察和验证外包给冷启动 Worker，上下文被割裂在多个短命进程中（实测 Worker 上下文 P50 仅 47k，不足 DeepSeek 1M 窗口的 5%）；
2. **用完即杀、无法热复用**：Worker 结束当前回合就被销毁，Lead 想追问一句或让其顺着发现深挖只能冷重启新 Worker，丢失全部工作记忆与 KV-Cache；
3. **Worker 哑巴化与 Lead 盲视进度**：Worker 不知向谁负责，结束时的自然语言结论未直达 Lead，Lead 只能隔着 `live_<wid>.md` 命令行日志反推思路；
4. **Pi 原生会话分叉未利用**：`--no-session` 丢弃了 Pi 1.11.0 原生 `--session-dir` / `--fork` 能力，无法实现字节级前缀复用的零传话分支并行。

## 决策（Decision）
引入 **Collab V2（`--orchestration team`，设为 `config/profiles.yaml` 全档位默认编排架构，并正式退役移除旧版 V1 `src/strategy/lead.ts` 与 `src/kernel/worker_pool.ts`，仅在 CLI 层将 `--orchestration lead` 平滑告警映射至 `team` 并保留历史 `runs/` 只读报表兼容）**，构建统一多智能体协作内核：
1. **全能型 Pi Lead**：Lead 本身即长寿命 `PiRpcWorker`（持全套执行工具 + `650k/1M` 上下文 + `team-collab.ts` 团队编排工具），单链可直接亲手推进，多面随时拉起团队并行；
2. **三态热保活池（`running ↔ idle → closing → closed | close_unconfirmed`）+ 动态截止感知 + 软收尾 `maxTurns` 与原子容量准入**：`promptAndWait` 动态绑定单一 `getDeadlineMs` 截止时间源（运行中途因里程碑/进展续期加时自动续等，绝不用静态旧定时器反杀胜利局，且正常预算到期不误标 `LOOP_STUCK`）；触达 `maxTurns` 前 1 轮先注入软收尾提示产出完整 4 锚点汇报，且 `team_message` 热唤醒 `idle` 队友时自动追加新一轮额度（根治 1 轮秒死）；Worker 与 Lead 均区分 `turn_outcome: completed | max_turns | aborted | empty | guard_aborted | thinking_exhausted`——流护栏 `[Fruit Guard: ...]` 合成终止不误判为主动完结（Lead 最多 2 次原地自愈后再干净换段，Teammate 1 次原地纠偏未果显式标注 `guard_aborted`），`stopReason="length"` 则严格区分有可见正文的常规续写（最多 3 次）与零输出思考预算耗尽（首击强制 ≤25 行脚本外化，二连击干净换段或结算 `thinking_exhausted`）；正常回合原子排空尾部未读消息后进入 `idle` 保活；所有启停/分叉/恢复入口共享 `withCapacityLock` 原子槽位预留与物理占槽计数；`team_close` 采用确定性 `abort -> settle -> cleanup` 确认状态机——`withBoundedTimeout` 显式区分 `ok | timeout | error`，仅当 `cleanupWorker` 正常返回且 `!worker.isRunning()` 时才进入 `closed` 并解除 `AttemptLease`/`Watchdog` 追踪；超时、抛错或进程仍存活必须落入 `close_unconfirmed`，保留热池占槽与外层追踪（后台清理稍晚自然收敛后再异步转正为 `closed`），彻底消除假关闭与进程泄漏；
3. **原生上下文分叉（`team_fork`，仅限 `mode="team"`，支持单分支与 `branches: [...]` 批量并行分叉）**：为 Team Lead 与 Teammate 启用 `--session-dir` 会话持久化；分叉时先经 `prepareCleanForkSnapshot()` 确定性裁掉源会话末尾未闭环的在途 `toolCall`，再用 Pi 原生 `--fork` 拉起新队友继承已闭环历史（因 Lead 与 Member 工具定义不同，实测首轮缓存命中约 0%–2%，Turn 2 起升至 95%+，不作首轮高缓存承诺）；为守住认知隔离边界，`team_fork` 在 L0 明确拒绝 `mode="clean"`，洁净室视角必须走全新 `team_spawn(mode="clean")`；
4. **单一消费态信箱（`mailbox.jsonl`）+ 真实投递校验 + 无损截断指针 + 二阶段在途 `steer`**：
   - `mode="team"` 队友可点对点 `send_message` 互通（受聊天风暴限流保护）；`mode="clean"` 队友与 Pass 2 洁净重置 Lead 在附件、`read`/`grep`/`find`/`ls` 与 `bash`/`pty` 三条入口上统一封锁历史叙事产物、`.pinwhy/`、`.control/`、`mailbox.jsonl` 与运行日志（`trace.jsonl` / `llm_proxy.jsonl` / `.pi-sessions/`）；其中 Pass 2 Lead 仅隔离历史 Pass 目录与产物，放行本 Pass 下属，且不误拦脚本中的相对 Web 路由（如 `"/v1/workers"`）；
   - **写入 ≠ 送达（杜绝零送达假成功）**：`to="all"` 若无可投递的活跃 `team` 成员（例如仅存在 `clean` 成员）或直发已永久关闭目标时，拒绝写入死信并返回 `ok: false` 与明确纠偏提示；
   - **零静默截断**：任何超出 inline 上限（报告 3000 字 / 普通消息 3200 字）的正文自动落盘 `artifacts/report_*.md` 或 `artifacts/msg_*.md`，并在信箱记录与事件中附带 `truncated: true`、`raw_chars`、`full_report_path`；
   - `mailbox.jsonl` 跨 Pass 继承磁盘最大序号保证 ID 唯一；EventBus 事件绑定 `message_seq` 与 Mailbox 共享单一消费态；`waitEvents` 按字符预算逐条分页消费；`urgent: true` 采用 `claimInFlight -> steer -> commit/release` 二阶段租约；
5. **纯粹 Pinwhy 单一事实源的共享 DAG 任务板（`collab_tasks.ts`）**：无内存影子表，持久化显示别名 `owner` 与跨 Pass 唯一主体 `owner_principal` 防止别名碰撞越权；创建拒绝未知 `blocked_by` 依赖，保护预分配 `owner` 不被抢领，握手后任务绑定失败立刻回滚清理；
6. **面向真实世界复杂任务的 6 项内核增强（零新增工具面、零 Prefix Cache 膨胀）**：
   - **物理只读调研队友（`read_only?: boolean`）**：`resolveWorkerRuntimeSpec` 将 `readOnly` 队友严格裁剪为 `read/grep/find/ls + send_message`（`team` 模式加 `team_tasks`），剥离 `bash/write/edit/pty/codemode`，并由 `env-and-scope-guard.ts` 在 `tool_call` 层做纵深二次硬拦截，实现零副作用并行源码/配置/日志审计；
   - **两阶段真正并发扇出（`spawnMembers`）**：先在 `withCapacityLock` 下原子准入全部有效槽位（确保配额一致且同批兄弟互见），再经 `Promise.all` 并行启动所有 Pi 进程与 RPC 握手，消除顺序启动瓶颈；
   - **心跳感知反应式 `AUTO-WAKE`**：运行中队友保持心跳/工具活跃期间空超时切片零 Token 续等且不扣减自动唤醒额度（上限提至 64），仅在真实事件/首份到达、真实静默卡死（`worker_stall`，默认 300s）或预算收尾窗（`budget_wrap_up`，`<= 90s`）时立即唤醒 Lead；
   - **Lead 上下文重置接力连续性 + Pass 1→2 报告交接**：`lead-1 -> lead-2` 换段自动挂载当前活跃/`idle` 队友花名册、最新汇报预览与共享任务；`writeLeadHandoffArtifact` 同步记录队友 `report_preview` / `report_path`；
   - **4 锚点汇报契约与增量 Verify-Before-Trust**：队友结项统一围绕 `Verdict` / `Exact Anchors` / `Artifacts` / `Unresolved / Next` 输出，Lead 对先到达的分支增量核验同时保持其余兄弟并行；
   - **异构 Lead 模型分层（`FRUIT_TEAM_LEAD_TIER`）**：支持 `sniper` 强模型 Lead + `executor` 廉价并行队友的混合配比。

## 放弃的备选（Alternatives Considered）
- **继续在无 `bash` Lead 上打补丁**：无法消除 Lead 没手导致的单链传话税，也无法支持 Lead 原地 `fork("self")` 分叉并行。
- **全员无条件 Peer-to-Peer 自由广播 + 默认全自治抢单**：探索型任务中假设变化极快，无隔离群聊易导致确认偏误传染，盲目自认领会在已作废假设上浪费大量算力。
- **另建独立 `tasks.json` 与第二套重型多智能体框架**：违背单一事实源与零冗余原则，增加状态漂移和维护成本。

## 后果与演进边界（Consequences）
- **收益**：同一架构无缝覆盖「单主控深挖」与「多队友热协作 + 零传话分叉并行」两类场景；Lead 与 Worker 沟通回归自然语言一手汇报 + 文件指针核验，彻底消除机械进度猜谜。
- **已知代价与边界**：热保活 `idle` 进程会占用少量常驻 Node/Pi 内存，由 `maxWarmWorkers`（默认 8）与 LRU 自动回收控顶；旧版无 `bash` 只读 `lead`（ADR-0001）已彻底移除消除冗余维护面，保留 `--orchestration deep`（单兵基线）与 `--orchestration waves`（经典批处理）。
