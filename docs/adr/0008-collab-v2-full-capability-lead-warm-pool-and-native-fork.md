# ADR-0008：Collab V2 — 全能型 Pi Lead、三态热保活池、原生 `--fork` 与策略分层双向信箱

- **状态**：Accepted
- **日期**：2026-12-28
- **代码锚点**：`src/kernel/collab_mailbox.ts`、`src/kernel/collab_tasks.ts`、`src/kernel/collab_context.ts`、`src/kernel/collab_ipc.ts`、`src/kernel/collab_runtime.ts`、`src/pi-extensions/team-collab.ts`、`src/pi-extensions/team-member.ts`、`src/strategy/team.ts`、`src/kernel/pi_runner.ts`
- **架构文档**：[docs/learn/agent-collaboration.md](../learn/agent-collaboration.md)
- **验证测试**：`tests/collab_v2.test.ts`

## 背景（Context）
ADR-0001 引入的无 `bash` 只读 Lead + `LiveWorkerPool` 虽然打破了固定批处理 Waves 的慢尾阻塞，但在高复杂度实战（如 BCTF 2026 长程推理题）中暴露了四类结构性瓶颈：
1. **传话税过高**：Lead 没有执行工具，单链深度任务也要把侦察和验证外包给冷启动 Worker，上下文被割裂在多个短命进程中（实测 Worker 上下文 P50 仅 47k，不足 DeepSeek 1M 窗口的 5%）；
2. **用完即杀、无法热复用**：Worker 结束当前回合就被销毁，Lead 想追问一句或让其顺着发现深挖只能冷重启新 Worker，丢失全部工作记忆与 KV-Cache；
3. **Worker 哑巴化与 Lead 盲视进度**：Worker 不知向谁负责，结束时的自然语言结论未直达 Lead，Lead 只能隔着 `live_<wid>.md` 命令行日志反推思路；
4. **Pi 原生会话分叉未利用**：`--no-session` 丢弃了 Pi 1.11.0 原生 `--session-dir` / `--fork` 能力，无法实现字节级前缀复用的零传话分支并行。

## 决策（Decision）
引入 **Collab V2（`--orchestration team`，显式启用并保留 `config/profiles.yaml` 默认为稳定基线 `lead` 以便真实题库 A/B 对照）**，构建下一代多智能体协作内核：
1. **全能型 Pi Lead**：Lead 本身即长寿命 `PiRpcWorker`（持全套执行工具 + `650k/1M` 上下文 + `team-collab.ts` 团队编排工具），单链可直接亲手推进，多面随时拉起团队并行；
2. **三态热保活池（`running ↔ idle → closed`）+ 原子容量准入与物理关闭计数**：Worker 回合结束前原子排空尾部未读消息后进入 `idle` 保活；所有启停/分叉/恢复入口共享 `withCapacityLock` 原子槽位预留、`closing` 物理占槽计数（新申请等待 `closingPromise` 物理退出）与 `22s` 端到端 `team_close` 预算；
3. **原生上下文分叉（`team_fork`，仅限 `mode="team"`）**：为 Team Lead 与 Teammate 启用 `--session-dir` 会话持久化；分叉时先经 `prepareCleanForkSnapshot()` 确定性裁掉源会话末尾未闭环的在途 `toolCall`，再用 Pi 原生 `--fork` 拉起新队友继承已闭环历史（因 Lead 与 Member 工具定义不同，首轮实际前缀缓存命中率以实测为准）；为守住认知隔离边界，`team_fork` 在 L0 明确拒绝 `mode="clean"`，洁净室视角必须走全新 `team_spawn(mode="clean")`；
4. **单一消费态信箱（`mailbox.jsonl`）+ 预算分页 + 二阶段在途 `steer`**：
   - `mode="team"` 队友可点对点 `send_message` 互通（受聊天风暴限流保护）；`mode="clean"` 队友在附件/`focus_files`、`read`/`grep`/`find`/`ls` 文件工具和 `bash`/`pty` 命令三条入口上统一封锁兄弟 `workers/`、`.pinwhy/`、`.control/` 与 `mailbox.jsonl`；
   - `mailbox.jsonl` 跨 Pass 继承磁盘最大序号保证 ID 唯一；EventBus 事件绑定 `message_seq` 与 Mailbox 共享单一消费态（被动收信与 `waitEvents` 绝不重复交付）；`waitEvents` 按字符预算逐条分页消费，溢出报告保持未读不因截断丢失；`urgent: true` 采用 `claimInFlight -> steer -> commit/release` 二阶段租约，既不吞普通消息也不与并发 `inbox` 重复投递；
5. **纯粹 Pinwhy 单一事实源的共享 DAG 任务板（`collab_tasks.ts`）**：无内存影子表，持久化显示别名 `owner` 与跨 Pass 唯一主体 `owner_principal` 防止别名碰撞越权；创建拒绝未知 `blocked_by` 依赖，保护预分配 `owner` 不被抢领，握手后任务绑定失败立刻回滚清理。

## 放弃的备选（Alternatives Considered）
- **继续在无 `bash` Lead 上打补丁**：无法消除 Lead 没手导致的单链传话税，也无法支持 Lead 原地 `fork("self")` 分叉并行。
- **全员无条件 Peer-to-Peer 自由广播 + 默认全自治抢单**：探索型任务中假设变化极快，无隔离群聊易导致确认偏误传染，盲目自认领会在已作废假设上浪费大量算力。
- **另建独立 `tasks.json` 与第二套重型多智能体框架**：违背单一事实源与零冗余原则，增加状态漂移和维护成本。

## 后果与演进边界（Consequences）
- **收益**：同一架构无缝覆盖「单主控深挖」与「多队友热协作 + 零传话分叉并行」两类场景；Lead 与 Worker 沟通回归自然语言一手汇报 + 文件指针核验，彻底消除机械进度猜谜。
- **已知代价与边界**：热保活 `idle` 进程会占用少量常驻 Node/Pi 内存，由 `maxWarmWorkers`（默认 8）与 LRU 自动回收控顶；保留 `--orchestration lead` / `deep` / `waves` 便于线上 A/B 对比，待稳定验证后再评估是否精简旧 `lead` 路径。
