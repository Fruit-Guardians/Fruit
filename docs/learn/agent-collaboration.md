# Learn：Fruit Agent 协作内核（Collab V2）设计指南

本文是 **Fruit Collab V2（`--orchestration team`，`config/profiles.yaml` 全配置档唯一默认多 Agent 架构；旧版 V1 `lead` 已移除，`--orchestration lead` CLI 入参平滑告警映射至 `team`）** 的唯一权威设计文档，面向后续参与内核开发、策略迭代与 Studio 联调的工程师，完整说明 **全能型 Pi Lead、热保活 Worker 池、原生上下文分叉（`--fork`）、策略分层双向信箱与 Pinwhy 共享 DAG 任务板** 的架构边界、状态机、协议契约与工程护栏。

> - 全局微内核与四级压缩见 [architecture.md](architecture.md)；
> - 本设计的架构取舍与备选方案见 [ADR-0008](../adr/0008-collab-v2-full-capability-lead-warm-pool-and-native-fork.md)；
> - 团队收尾、任务未结算与执行中断的独立统计见 [运行对账](../reference/configuration-and-cli.md) 与 [ADR-0009](../adr/0009-ownership-and-accounting.md)；
> - CLI 参数、Profile 与落盘路径见 [configuration-and-cli.md](../reference/configuration-and-cli.md)。

---

## 1. 设计动机：为什么要升级到 Collab V2？

Fruit 的多智能体编排经历了三代演进：

| 代际 | 编排模式 | 核心机制 | 解决的问题 | 遗留的结构性瓶颈 |
| :--- | :--- | :--- | :--- | :--- |
| V0 | `--orchestration waves` | 固定批处理波次（Phase A → Reasoner → Parallel Waves） | 基础并行探索 | 慢尾阻塞、波次间不可纠偏 |
| V1（已退役） | `--orchestration lead`（已移除并映射至 `team`） | 无 `bash` 的只读 Lead + 异步 `LiveWorkerPool` | 打破固定批处理，实现事件驱动调度 | ① Lead 没手，单链任务也必须付传话税；② Worker 用完即杀，无法带着热上下文追问续跑；③ Worker 哑巴，Lead 靠翻命令行尾部日志猜进度；④ 无法复用上下文前缀分叉 |
| **V2（默认）** | **`--orchestration team`** | **全能型 Pi Lead + 热保活三态池 + 原生 `--fork` + 策略分层双向信箱 + Pinwhy 共享 DAG 任务板** | **融合单主控深度与真团队并行**：既能亲手直打，也能原地分叉自己、并行只读调研与热队友双向协作 | 见第 8 节工程护栏与演进边界 |

Collab V2 围绕四条第一性原理构建：
1. **消除「传话税（Telephone Tax）」**：Lead 本身是拥有全部本地执行工具的 Pi 会话，且可通过 `--fork` 将自己或任意队友的已闭环历史会话继承到分支队友中（注：因 Lead 与 Member 工具 Schema 存在差异，首轮真实 KV-Cache 命中率取决于上游缓存键策略，应以线上实测为准）；
2. **让 Worker 开口说人话，让文件系统做证据锚点**：Lead 收到的一手汇报来自 Worker 自己的自然语言总结与主动消息，原始日志与脚本只在需要核验细节或转发精确切片时按指针查阅；
3. **零机械认知裁决（Zero Mechanical Judgment）**：L0 只守物理/安全/死循环/硬预算底线并上报纯客观运行态，「有没有进展、要不要追问、分叉还是止损」交由模型自主决策；
4. **保护 Prefix Cache**：动态状态（预算、团队广播、未读信箱 `<team_inbox>`）均只追加在 `tool_result` 尾部或以 `prompt` 续写，避免改动既有历史消息与静态 System Prompt。

---

## 2. 总体架构与模块边界

```mermaid
flowchart TB
    subgraph L0["L0 确定性微内核 (src/kernel/)"]
        PROXY["LocalLlmProxy\n/internal/collab/* 鉴权路由"]
        MB["CollabMailbox & SharedTaskBoard\nmailbox.jsonl · Pinwhy intent DAG\n策略路由 · 防聊天风暴限流"]
        RT["CollabRuntime (Warm Pool)\nrunning / idle / closed 三态托管\n--session / --fork 快照裁剪 · LRU 回收"]
    end

    subgraph LEAD_PROC["Lead 主进程 (Pi 1.11.0 RPC · --session)"]
        LEAD_TOOLS["原生工具: bash/read/write/edit/pty/codemode/submit_flag"]
        LEAD_EXT["扩展: team-collab.ts\nteam_spawn · team_fork · team_message\nteam_wait · team_close · team_tasks\n+ tool_result 被动收信 <team_inbox>"]
    end

    subgraph TEAM_PROCS["Teammate 进程池 (Pi 1.11.0 RPC · --session / --fork)"]
        W_TEAM["mode=team 队友\n扩展: team-member.ts\nsend_message(lead|peer|all) · team_tasks\n+ 被动收信 <team_inbox>"]
        W_CLEAN["mode=clean 洁净室队友\n隔离兄弟目录与 .pinwhy/\nsend_message 物理锁死仅限 lead"]
    end

    LEAD_EXT <-->|"HTTP /internal/collab/*\n(x-fruit-worker-token)"| PROXY
    W_TEAM <-->|"HTTP /internal/collab/*"| PROXY
    W_CLEAN <-->|"HTTP /internal/collab/*"| PROXY
    PROXY <--> RT
    RT <--> MB
    RT <-->|"Pi RPC: prompt / steer / abort"| LEAD_PROC
    RT <-->|"Pi RPC: prompt / steer / abort"| TEAM_PROCS
```

### 目录与单职责划分（严格遵循 `AGENTS.md` 单向依赖与 `< 1000` 行约束）

| 模块路径 | 层级 | 职责边界 |
| :--- | :--- | :--- |
| `src/kernel/collab/collab_mailbox.ts` | Kernel | 持久化双向信箱（`mailbox.jsonl`，按接收者逐条确认 `deliveredSeqs` 避免非连续 `steer` 丢消息）、`team`/`clean` 路由策略与规范化路径隔离守卫（`isCleanIsolatedPath`）、聊天风暴限流 |
| `src/kernel/collab/collab_tasks.ts` | Kernel | 共享 DAG 任务板（无内存影子表，完全投影自 Pinwhy `intent` 单一事实源）、`blocked_by` 依赖强制校验与任务归属/字段级 L0 权限校验 |
| `src/kernel/collab/collab_context.ts` | Kernel | Collab V2 契约类型、批量 `spawn` 入参规整（`normalizeSpawnSpecs`）、心跳静默卡死检测（`collectStalledRunningMembers`）、接力花名册格式化（`formatRelayTeamRosterBlock`）、干净分叉快照裁剪（`prepareCleanForkSnapshot`）与 4 锚点队友/分叉提示词组装 |
| `src/kernel/collab/collab_ipc.ts` | Kernel | `CollabEventBus` 事件队列/等待器、分页响应组装（`buildWaitEventsResponse`）与 `/internal/collab/*` 角色鉴权路由（物理锁死 Depth=1） |
| `src/kernel/collab/collab_runtime.ts` | Kernel | 热保活进程池（`running`/`idle`/`closed`）、原子容量准入锁（`withCapacityLock` + 同步槽位预留）、两阶段真正并发扇出（`spawnMembers`）、单调 LRU 回收与满槽唤醒队列、透明 `--session` 恢复、在途启停追踪（`inFlightLaunches`） |
| `src/kernel/runtime/pi_runner.ts` | Kernel | 扩展 `PiRpcWorker` 支持 `sessionDir` / `forkFromSessionPath` / `resumeSessionPath`（原生 `--session-dir`、`--fork` 与 `--session`）、采集 `get_state.sessionFile`、支持按 `collabRole: "lead" | "member"` 与物理只读成员 `readOnly: true` 精确裁剪工具面与扩展链 |
| `src/kernel/llm/llm_proxy.ts` | Kernel | 在 `/internal/collab/*` 暴露经 `x-fruit-worker-token` 鉴权的协作路由，将请求转发给注册在 Worker 上下文上的 `onCollab` 处理器 |
| `src/pi-extensions/team-collab.ts` | Extension | 仅挂载于 Team Lead 进程：注册 6 个团队编排工具，并在 Lead 自身任意 `tool_result` 尾部被动投递未读 `<team_inbox>` |
| `src/pi-extensions/team-member.ts` | Extension | 仅挂载于 Teammate 进程：注册 `send_message`（与 `mode="team"` 专属 `team_tasks`），并在 `tool_result` 尾部被动投递未读 `<team_inbox>` |
| `src/strategy/team.ts` | Strategy | `runTeamOrchestrator`：构造全能型 Pi Lead 的初始任务上下文、Pass 2 纯净重置交接（含跨 Epoch 主机规范化）、650k 窗口续航、纯事实 `[Budget]` 团队态尾注、按工作量节律触发的稀疏 Critic 编排，以及「Lead 停下但后台队友仍在跑」时的自动事件唤醒循环 |
| `src/strategy/pass2_swarm.ts` | Strategy | `runPass2SwarmSession`：Pass 2 目标+KG 重置、最多 4 个 clean peer 并发、共享 mailbox/任务板通信去重、每 peer 稀疏空白 Critic，以及共享同一 Attempt 目标资源释放 |
| `src/strategy/critic.ts` | Strategy | `runSparseCritic`：稀疏反锚定独立评审器（仅软引导、Fail-Open、45s 硬超时、最多 3 轮只读查阅），在 Pass 1→2 切入（Trigger A）与单 Pass 工作量体检（Trigger B，每 Pass 至多 1 次）给出语义裁决 `verdict: "on_track" \| "needs_second_opinion"`；判定 `on_track` 时静默放行，判定需要第二视角时经 Lead 专属 `[TEAM SYNC]` 零缓存破坏送达 `<= 2400` 字符的非强制建议卡 |

> **关键约束**：`src/pi-extensions/team-collab.ts` 仅挂载在 Lead（使用专属静态 `TEAM_LEAD_SYSTEM_PROMPT`，不重复加载旧 `delegate` 避免工具面冲突，并在 `[Budget]` 尾部附带纯客观 `Team: X active, Y idle` 保持团队池可见）；`team-member.ts` 仅挂载在 Teammate，且 Teammate 绝不加载 `team_spawn` / `team_fork` / `subagent-delegate`，物理保证**层级深度锁死为 Depth=1**。Lead 与 Teammate 回合超时直接绑定真实剩余题目预算，不施加固定 15 分钟单回合截断。

---

## 3. Worker 三态热池与生命周期

```mermaid
stateDiagram-v2
    [*] --> running : team_spawn / team_fork\n(占 1 个 active 执行槽)
    running --> idle : 当前回合自然结束\n(释放 active 槽 · 保持 Pi 进程热存活\n推送 worker_idle + 完整结项汇报)
    idle --> running : team_message / peer send_message\n(Pi RPC prompt 原地唤醒\n复用全部热上下文与 KV-Cache)
    running --> closed : team_close / 全题完成 / 异常退出
    idle --> closed : team_close / 超出 maxWarmWorkers 触发 LRU 淘汰\n(磁盘 session.jsonl 保留)
    closed --> [*]
```

### 双上限解耦机制（防内存泄漏与假满槽）
- **`maxActiveWorkers`（并发执行槽上限，默认取 `profile.maxLiveWorkers`，如 `5`）**：只统计处于 **`running`** 状态的 Teammate；进入 `idle` 的队友**立即释放执行槽**，绝不阻塞 Lead 派生新任务。
- **`maxWarmWorkers`（热进程总上限，默认 `Math.max(8, maxActiveWorkers + 3)`）**：统计 `running + idle` 总进程数。当需要新建/分叉 Worker 且总数触达上限时，L0 按严格单调活跃序淘汰**最久未活动的 `idle` Worker** 释放常驻进程，并完整保留其磁盘 `workers/<wid>/.pi-sessions/*.jsonl`；若 Lead 后续再次向该淘汰成员发消息，L0 自动经 Pi `--session` 透明恢复上下文续跑。
- **满槽唤醒排队（Strict Concurrency Cap）**：若当前 `running` 数已达 `maxActiveWorkers`，Lead/队友发往 `idle` 成员的消息会安全进入唤醒队列（返回 `queued_at_capacity`），并在任意执行中队友结算进入 `idle` 或关闭后自动拉起，绝不击穿并发执行槽上限。
- **原子容量准入、物理关闭计数与确认式停机状态机**：所有会增加活跃或热成员的入口（`spawnMembers` / `forkMember` / `resumeEvictedMember`）均串行经过 `withCapacityLock` 并先预留槽位再执行异步 LRU 淘汰；成员关闭严格遵循 `running/idle → closing → closed | close_unconfirmed` 状态机——仅当 `cleanupWorker` 返回成功且真实 OS 进程已退出（`!worker.isRunning()`）才进入 `closed`，超时/报错/进程仍存活则进入 `close_unconfirmed` 并保留物理热槽占额与 Lease/Watchdog 追踪；单成员清理通过 `closingPromise` 串行化，并用 `cleanupEpoch` 保障迟到退出确认无竞态转正；`close_unconfirmed` 复核仍必走完整 `cleanupWorker` 摘除追踪；`shutdownAll()` 等待所有在途启动与关闭收敛后清理退出。
- **诚实回合终态（`turn_outcome`）与无损超长报告**：成员回合结算时确定性区分 `completed` / `max_turns` / `aborted` / `empty`，绝不把触达 `maxTurns` 中断或空回复包装为正常完成；超 3000 字符的报告自动落盘 `artifacts/report_<wid>_<seq>.md` 并附带 `truncated: true`、`raw_chars` 与 `full_report_path`。

---

## 4. 原生上下文分叉（`team_fork`）与前缀缓存保护

Collab V2 放弃 `--no-session`，为每个 Team Lead 与 Teammate 启用隔离会话目录：
- 常规启动：`--session-dir workers/<wid>/.pi-sessions`；启动握手 `get_state` 后由 `PiRpcWorker.getSessionFile()` 精确记录当前会话 JSONL 路径。
- 分叉启动（`team_fork(source="self" | "<worker_id>", title, task, ...)`，或批量 `team_fork(branches=[...])`）：
  1. L0 定位源进程的 `sessionFile`；
  2. **干净回合边界裁剪（`prepareCleanForkSnapshot`）**：
     - **为什么必须裁剪**：当 Lead 在自身工具调用 `team_fork(source="self")` 执行到一半时，或者分叉一个正在 `running` 中的队友时，源 `session.jsonl` 末尾必然挂着一条**尚未收到 `toolResult` 的 `assistant(toolCall)`**。如果直接原样 `--fork`，下游 OpenAI/DeepSeek API 会立刻报 `400: assistant message with tool_calls must be followed by tool messages`。
     - **确定性算法**：按行解析源 JSONL（保留首行 `{ type: "session" }` 头），向后扫描（含越过尾随 `user` / `toolResult` 残帧）定位最近一条 `assistant` 消息并校验其全部 `toolCall` ID 是否已闭环；若末尾存在未闭环的在途 `toolCall`，连同其后半截记录一并裁掉，写入目标目录下的 `.fork-source.jsonl` 快照。
  3. **洁净室边界限制**：`team_fork` 因会继承源会话的全部已闭环历史，**L0 物理禁止 `mode="clean"`**；需要无先验偏见的独立视角时必须使用全新 `team_spawn(mode="clean")`；
  4. L0 为新队友分配独立 `workerDir`（防文件互踩），传 `--session-dir workers/<newWid>/.pi-sessions --fork <cleanSnapshot>` 启动 Pi；
  5. 启动后发一条简洁的分支任务 `prompt`（说明新身份、新工作目录与分支目标），使分支队友在已有上下文基础上直接推进（注：Lead 与 Teammate 工具 Schema 存在差异，首轮缓存命中率受上游缓存键对工具定义敏感度的影响，不作固定百分比承诺）。

---

## 5. 策略分层拓扑与双向信箱协议（`mailbox.jsonl`）

### 5.1 两种协作模式（Lead 派工/分叉时显式选择）

| 模式 | 团队花名册可见 | 允许 `send_message` 目标 | 接收队友消息 | 共享任务板 | 磁盘隔离 | 适用场景 |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| **`team`**（协作队友） | 是 | `"lead"` / 任意 `team` 队友 ID / `"all"` | 是 | 读写（查看/更新/认领 `claimable`） | 正常共享只读 `ro/` 与 `artifacts/` | 多模块联调、源码分析↔动态验证双向配合、分支接力 |
| **`clean`**（洁净室） | 否 | **仅限 `"lead"`**（L0 物理拦截其他目标） | 否（物理屏蔽队友群聊与广播） | 否 | 空白上下文起步、不灌 `.pinwhy/` 假说；遵守统一 Layer 1 内部文件禁读与 Layer 2 仅写自身 `workerDir`，可只读查阅 Lead 交办的客观文件（[ADR-0016](../adr/0016-orthogonal-isolation-without-clean-read-jail.md)） | 独立视角复核、反确认偏误、避免先验与群聊污染 |
| **`read_only: true`**（能力修饰符，可叠加 `clean`/`team`） | 同底层模式 | 同底层模式 | 同底层模式 | 仅 `team` 可用 | 物理裁剪为只读工具面（`read/grep/find/ls + send_message`），不注册 `bash/write/edit/pty/codemode`，且 `env-and-scope-guard.ts` 二次硬拦截写/执行调用 | 多路并行源码/配置/日志审计、零副作用深度只读调研，输出 4 锚点报告供 Lead 增量先验后信（Verify-Before-Trust） |

### 5.2 持久化消息契约（`challengeDir/mailbox.jsonl`）

每条跨 Agent 消息均以单行 JSON 追加落盘，成为人类复盘、CLI `inspect` 与 Studio UI 的唯一通信审计账本：

```json
{
  "seq": 12,
  "id": "msg-12",
  "ts": 1798340000000,
  "from": "w1",
  "to": "w2",
  "kind": "finding",
  "content": "Verified JWT secret rotation logic in ro/auth.py:44-72; signing key reads ENV_SECRET.",
  "attachments": ["ro/auth.py:44-72"],
  "urgent": false
}
```

- `kind` 枚举：`"update" | "finding" | "question" | "directive" | "handoff" | "idle_report"`。
- `turn_outcome`（仅 `idle_report`）：`"completed" | "max_turns" | "aborted" | "empty"`；超出 inline 上限时必附 `truncated: true`、`raw_chars`、`full_report_path`。
- **真实投递语义**：`to="all"` 物理排除所有已关闭（含 LRU 淘汰）成员且若无任何可达 `team` 成员（如全为 `clean` 成员）或直发已永久关闭目标时直接拒绝并返回 `ok: false`，不写入死信、亦不因广播意外重建淘汰进程。
- `attachments`：经 `judgeReadFileRef()` 校验的安全工作区内行切片引用（`clean` 模式下依然遵循路径安全校验，封锁 `.control/` 与运行日志）。

### 5.3 投递语义与「零死锁请示」

| 接收方状态 | 投递机制 | 对接收方的影响 |
| :--- | :--- | :--- |
| **接收方是 `lead`（`team_wait` 或被动 `<team_inbox>`）** | **单一消费态 + 预算分页**：`worker_idle` 与 `worker_message` 事件均绑定其规范 `message_seq`；被动收信与 `waitEvents` 共享同一份 `deliveredSeqs`，读过即不重复推送。`waitEvents` 按 `max_chars`（默认 9.5k-10k）逐条装箱，仅标记本页实际完整装下的项已读，溢出报告保留未读并在 `has_more_pending` 标记后由下一轮完整续收 | 绝不因字符串截断丢失报告，亦不跨渠道重复展示 |
| **接收方是 `running` Worker（普通消息）** | 写入未读信箱：优先在下一条 `tool_result` 尾部由 `team-member.ts` 批量注入 `<team_inbox>`；若消息在最后一次工具调用之后到达，回合结束转 `idle` 前 `startMemberTurn` 会原子排空未读并原地衔接下一回合 | 不打断在途工具执行、不滞留于 `running → idle` 窗口 |
| **接收方是 `running` Worker（`urgent: true`）** | 仅 Lead 可用：走**二阶段在途租约**——发起 `steer()` 前同步 `claimInFlight(rcpt, seq)` 避免并发 `inbox` 重复消费；成功 `commitInFlight` 仅确认该单条 `seq`（绝不吞早先普通消息），失败 `releaseInFlight` 并在目标已转 `idle` 时自动补唤醒 | 紧急转向/止损，无并发双投且失败自动降级补投 |
| **接收方是 `idle` Worker** | 若活跃数未满上限，立刻通过 Pi RPC `prompt` 唤醒进入 `running`；满槽时入队等待空槽自动拉起（`queued_at_capacity`）。Worker 此前若发了 `question` 后结束回合进入 `idle`，回复后自然原地续跑，避免同步阻塞互等 | 热上下文原地续跑；通过异步回合交接避免同步阻塞死锁 |

---

## 6. 共享 DAG 任务板（基于 Pinwhy 单一事实源）

遵循 `AGENTS.md` 单一事实源铁律，Collab V2 不再另起重复的 `tasks.json`，而是将共享任务板直接投影在 `ChallengeStateStore` 的 Pinwhy `intent` 节点与依赖元数据上：

- **字段契约**：
  - `id`（Pinwhy `intent` ID）、`title`、`description`、`status`（`open | in_progress | blocked | done | abandoned`）；
  - `owner?: string`（当前负责人，如 `"w1"` 或 `"lead"`）；
  - `blocked_by?: string[]`（前置依赖任务 ID 列表；只要存在未 `done` 的前置依赖，对外视图自动计算为 `blocked`）；
  - `claimable?: boolean`（**默认 `false`**，避免探索型任务在前提已变时被队友盲目抢单；仅当 Lead 显式标记 `claimable: true` 时，`mode="team"` 队友可通过 `team_tasks(action="claim")` 自动认领下一个未阻塞任务）；
  - `result_summary?: string`、`evidence_paths?: string[]`。
- **纯粹 Pinwhy 单一事实源与跨 Pass 权限主体（`src/kernel/collab/collab_tasks.ts`）**：无任何内存影子表，所有创建/认领/更新直接通过 `addNode` / `patchNode` 持久化到 `.pinwhy/events.jsonl` 的 `intent` 节点；同时持久化显示别名 `owner`（如 `w1`）与跨 Pass 唯一权限主体 `owner_principal`（如 `s1-p1-w1`），新 Pass 复用 `w1` 别名绝不会越权修改前 Pass 的旧任务；`mailbox.jsonl` 启动时同样继承磁盘最大序号确保全局单调不重复。
- **DAG 阻断与权限边界**：创建时显式拒绝不存在的 `blocked_by` 依赖 ID；只要存在未 `done` 的前置依赖，对外状态恒为 `blocked` 且禁止流转为 `in_progress` 或 `done`；已预分配 `owner` 的任务解除阻塞后不会被其他成员 `claim` 抢领；握手期间若任务重新阻塞导致绑定失败，L0 立刻清理新进程并如实返回错误；`update` 在 L0 强制校验 `owner_principal === senderPrincipal` 且禁止非 Lead 篡改 `owner` / `claimable`。
- **自动解锁通知**：当某个任务被更新为 `done` 且导致下游任务全部前置依赖满足时，L0 向 Lead 推送 `task_unblocked` 事件。

---

## 7. Lead 透视 Worker 进度的三层模型

彻底告别「隔着命令行尾日志猜思路」：
1. **第一层（Worker 一手人话，默认直达）**：
   - 任何 Worker 结束回合转入 `idle` 时，L0 自动提取其 **`lastAssistantText`**（截断保护上限 3000 字符）作为 `idle_report` 消息写入信箱并推送 `worker_idle` 事件，直接呈现给 Lead；
   - 运行中 Worker 随时可通过 `send_message(to="lead", ...)` 主动推送阶段结论、发现或提问。
2. **第二层（纯客观运行态卡片，零机械判定）**：
   - `team_wait` 与 `team_tasks` 返回所有成员的客观快照：`worker_id`、`title`、`mode`（`team`/`clean`）、`status`（`running`/`idle`/`closed`）、`tier`、`turns`、`elapsed_sec`、`context_tokens`、`parent_worker_id`（若为分叉而来）、`current_task_id`、`last_report_preview`、`last_action`、`live_trace_path`、`artifact_path`。
3. **第三层（共享文件系统按需核验）**：
   - Lead 拥有原生 `read` / `grep` / `bash` 工具，只在需要核查一手原始输出、脚本代码或把精确行切片转发给另一位队友时，直接读取 `workers/<wid>/` 或 `artifacts/exec_live_<wid>.md`。

---

## 8. 工程护栏与反失控不变量

1. **防聊天风暴限流（Chat Storm Guard）**：
   - 每个 Worker 维护 `consecutiveMessageOnlyCalls` 与每分钟出站上限（如连续 3 次只发消息未做实质工具操作，或单 Worker 累计发送超限，L0 返回明确限流提示要求先执行实质工作再汇报）；
   - `all` 广播仅发给 `mode="team"` 成员，且同一轮内多条未读消息自动合并为单个 `<team_inbox>` 块，防打断风暴。
2. **心跳感知反应式自动唤醒（Heartbeat-Aware Reactive Auto-Wake）与上下文接力连续性**：
   - Lead 结束回合时，只要后台仍有 `running` Teammate **或**存在尚未被 Lead 消费的协作事件/未读信箱（`hasPendingLeadUpdates()`），且未完成全部外部目标：外层 `strategy/team.ts` 按心跳切片静默等待，**运行中队友只要保持心跳/工具活跃，空超时切片零 Token 续等且不扣减自动唤醒额度（上限 64 次）**；仅当真实事件/首份汇报到达（`events`）、队友静默超阈值（`worker_stall`，默认 300s）或进入预算收尾窗（`budget_wrap_up`，`<= 90s`）时立即唤醒同一热 Lead 会话，并以 **Verify-Before-Trust** 契约引导 Lead 在兄弟继续并行的同时增量核验已返回分支的 4 锚点结论（`Verdict` / `Exact Anchors` / `Artifacts` / `Unresolved / Next`）。
   - **Lead 上下文重置接力连续性（`lead-1 -> lead-2`）**：当 Lead 触及上下文上限切段时，新段首轮提示词自动挂载当前仍在热池中的活跃/`idle` 队友花名册、最新汇报预览指针与未完共享任务，避免换段丢失在途团队状态；Pass 1→2 的 `artifacts/lead_handoff.md` 同步承载队友结项报告预览与完整报告指针。
   - **异构 Lead 模型分层（`FRUIT_TEAM_LEAD_TIER`）**：支持显式配置 `FRUIT_TEAM_LEAD_TIER=sniper` 让 Pass 1 / Mission 的 Team Lead 使用强模型（`sniper` 路由）编排与核验，同时队友默认走高性价比主模型（`executor`），按需通过 `tier="sniper"` 单路升级。
3. **外部验收唯一权威与 Pass 2 多 Peer 洁净分发（ADR-0022）**：
   - 与全系统一致，无论 Lead 或 Teammate 在文本中如何声明完成，唯有平台外部验收 `accepted_flags >= flag_count` 才是终态权威；Pass 1 未拿齐全部 Flag 时统一泊入 Pass 2（Pass 2 执行纯净视角重置，不灌入 Pass 1 未验证 `hypothesis` 与主观叙事）。
   - `team` 模式 Pass 1 未通关时同样确定性落盘 `artifacts/lead_handoff.md`；Pass 2 首轮保留已验证 `fact`、有效凭据/客观基建与死胡同清单并挂载交接卡，只隔离未验证假设与叙事，并通过 `canonicalizePriorEpochText` 将旧 Epoch 临时容器 IP 统一改写为当前 Epoch 目标（已消失别名标记 `[EXPIRED_PRIOR_EPOCH_HOST]`），防止跨轮次 IP 污染。
   - **稀疏反锚定语义门控 Critic（Sparse Critic）**：Pass 1→2 交接前（Trigger A）与单 Pass 达到纯物理工作量节律时（Trigger B：距上次外部成果 `>= 28` 轮、已耗时 `>= 8m`、剩余 `> 5m`、每 Pass 至多 1 次）可按需调用独立只读 Critic；Trigger B 具备 `verdict: "on_track" | "needs_second_opinion"` 语义静默门控——若 Critic 判定正在稳步推进则 100% 静默不打扰，仅在发现锚定/循环/盲区时经 Lead 专属 `[TEAM SYNC]` 动态尾部投递 `<= 2400` 字符的非强制建议卡（不污染 `clean` 队友且零 Prefix Cache 破坏）；`[Budget]` 尾部只报告纯事实团队池状态，不做机械催促（见 [ADR-0013](../adr/0013-honest-budget-window-and-semantic-critic-gate.md)）。
   - **诚实单窗预算**：单旗/常规任务严格使用显式单次预算窗口（仅保留宿主机休眠时钟补偿与多旗外部验收顺延），不再基于正则里程碑隐式续命。
   - **Pass 2 多 Peer 洁净分发（默认）**：`team` 编排在 `pass === 2` 且提供 `strategy.runPass2SwarmSession` 时，由 `strategy/pass2_swarm.ts` 执行：最多 `min(4, profile.pass2Workers)` 个独立 clean peer（`collabRole="peer"`，物理禁用 delegate、独立工作区/会话）在**同一 Attempt/同一目标容器**内并行；每个 peer 只接收**目标 + 环境简报 + 三张冷清单（硬筹码 / 未碰或轻触面 / 死胡同与禁区）**，不继承 Pass 1 对话、Lead 叙事、`artifacts/lead_handoff.md`、Confirmed Facts、Open Leads 或历史脚本。p1 默认路由到异构模型家族（`pass2HeterogeneousModel=minimax-m4`）；无异构模型时 L0 创建 `[L0 PERSPECTIVE LOCK]` 共享任务，未完成前 `env-and-scope-guard` 硬拦截黑盒 fuzz 工具。缺字段 `dead_end` 由 `evidence_gate` 隔离为 `dead/refuted`（`quarantined: true`），不再降级成 `open` 新线索喂给 Pass 2。
   - **Peer 通信去重**：Pass 2 peer 通过共享 `mailbox.jsonl` 的 `send_message(to=<peerId>|'all')` 广播计划/发现/问题，并通过共享 Pinwhy 任务板 `team_tasks(action='list'|'create'|'claim'|'update')` 认领/更新自己的工作切片；`allowPeerCreate` 仅对 Pass 2 peer 开放，普通 teammate 仍只能由 Lead 创建任务。
   - **稀疏 Critic（Pass 2 每 peer）**：每个 Pass 2 peer 无进展达到阈值（默认 28 tool calls、已耗时 `>= 8m`、剩余 `> 5m`，每 peer 至多 1 次）时按需拉起空白只读 `runSparseCritic(trigger="stagnation")`，产出的建议卡经 `[TEAM SYNC]` / 回合续写回流该 peer；不继承 peer 上下文、不常驻。
   - **尝试账本全量追加与覆盖桶**：每次尝试 append 到 `attempts.jsonl`（无 80 条上限），快照只展示按 `(target, technique)` 聚合的覆盖桶；Pass 2 冷清单基于全量账本生成。
   - 旧 Pass 2 `lead_handoff.md` 交接卡路径仅保留给未提供 `runPass2SwarmSession` 的兼容/测试路径。
4. **不可信数据安全边界**：
   - 经 `attachments` 或 `<team_inbox>` 跨 Agent 传递的消息统一标记发送者来源；外部环境返回仍由 `env-and-scope-guard.ts` 包裹 `<untrusted_tool_output>`；`clean` 模式路径与信箱双重物理隔离。
5. **同源可观测性**：
   - 所有协作生命周期事件（`team_spawn` / `team_fork` / `team_message` / `worker_idle` / `team_close` / `task_update`）统一记入 `events.jsonl`（`kind: "team"`）与 `mailbox.jsonl`，供 `npm run inspect` 与 Studio 读取。

---

## 9. L0 内部 IPC 协议清单（`/internal/collab/*`）

所有请求经 `LocalLlmProxy` 验证 `x-fruit-worker-token` 后路由至当前 Challenge 的 `CollabRuntime`：

| 端点 | 调用方 | 用途 |
| :--- | :--- | :--- |
| `POST /internal/collab/spawn` | 仅 Lead | 派生 1..N 个 `team` / `clean` 队友并立即返回 `worker_id` 列表 |
| `POST /internal/collab/fork` | 仅 Lead | 从 `"self"` 或已有 `worker_id` 裁剪干净会话快照并以 `--fork` 启动分叉队友 |
| `POST /internal/collab/message` | Lead & Teammate | 发送消息至指定目标（校验 `clean` 策略与聊天风暴限流；按 `running`/`idle`/`urgent` 投递） |
| `POST /internal/collab/wait` | 仅 Lead | 等待 `any` / `all` / 指定 `worker_ids` 事件，返回事件流、未读信箱、全员客观状态与任务板 |
| `POST /internal/collab/close` | 仅 Lead | 归档轨迹并关闭指定队友（释放热进程槽） |
| `POST /internal/collab/tasks` | Lead & `team` Teammate | 创建/更新/认领/查询共享 DAG 任务板 |
| `GET /internal/collab/inbox` | Lead & Teammate | 由 `team-collab.ts` / `team-member.ts` 在 `tool_result` 尾部被动拉取并标记已读 `<team_inbox>` |
