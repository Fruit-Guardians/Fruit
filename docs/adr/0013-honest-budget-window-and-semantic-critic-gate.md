# ADR-0013：移除正则里程碑与单旗隐式续命，改为诚实单窗与语义静默门控 Critic

- **状态**：Accepted（部分取代 [ADR-0011](0011-deterministic-progress-snapshot-and-budget-renewal.md) 中第 1、2、4 节；保留 ADR-0011 第 3 节 Team Pass 2 有差别继承）
- **日期**：2027-01-01
- **代码锚点**：`src/kernel/runtime/attempt_control.ts`、`src/kernel/runtime/task_session.ts`、`src/kernel/state/dead_end_revival.ts`、`src/pi-extensions/flag-sniffer.ts`、`src/strategy/critic.ts`、`src/strategy/team.ts`
- **验证测试**：`tests/progress_monitoring.test.ts`、`tests/collab_v2.test.ts`、`tests/harness_invariants.test.ts`

## 背景（Context）

Fruit 的定位是面向真实世界复杂安全任务的自主攻防 Agent Harness，而非针对单一 CTF 题型硬编码的夺旗脚本。线上多批实战复盘暴露出原「正则里程碑 + 确定性进展快照续命」机制的三类结构性问题：

1. **高误报触发假进展**：`flag-sniffer.ts` 通过正则嗅探 `uid=0`、`/etc/passwd`、JWT 或 `flag.txt` 写入双生 `milestones`/`primitives` 资产，并直接触发单旗 `+600s` 续期与 `goalScore` 跳涨。实战中，Agent 在本地容器执行诊断命令、或 Pass 2 用 `sed`/`grep` 查阅 Pass 1 日志时打印出 `uid=0` 文本即可误报 `rce_or_shell` 里程碑并连续续命至近 2 小时，造成高额 Token 沉没与槽位阻塞。
2. **进展语义无法用正则或机械轮次阈值判定**：真实渗透/审计的「是否在推进」是高度语义化的（例如排除错误方向、推导加密结构、定位业务状态机漏洞），既不该因正则没撞到关键词就由 `[Budget]` 机械催促 `Hint: ... w/o new milestone` 或触发 `stall_reset` 强杀，也不该因撞到噪音字符串就自动延长时间窗。
3. **冗余状态与配置噪音**：`progress_snapshot.ts`、`milestones`/`primitives` 双写表以及 `stage1StallTurns`/`waveStallTurns`/`singleFlagProgressBonusSec` 增加了内核复杂度，却未提升难题解决能力。

## 决策（Decision）

1. **删除正则里程碑与 `progress_snapshot.ts`**：
   - 从 `src/pi-extensions/flag-sniffer.ts` 彻底移除 `extractMilestonesFromText()` 及相关正则嗅探与 `kind: "milestone"` IPC 上报；
   - 删除 `src/kernel/progress_snapshot.ts` 及 `ChallengeStateStore` 的 `recordMilestone` / `recordPrimitive` / `currentEpochMilestoneCount` 与 `consolidateGraph()` 的里程碑自动提拔；
   - `TerminalUI` 移除误导性的 `M:0` 计数；`dead_end_revival.ts` 移除硬编码 `CAPABILITY_KIND_WEIGHT`，仅基于客观已核验资产（已验收 Flag、有效凭据、已证立足点/Pivot、新增内网网段）判断能力阶梯；
   - 离线 `report.ts` 与 `diagnostics.ts` 保持对历史 `runs/`（含旧 `milestones`/`progress` 事件）的只读向后兼容。
2. **回归诚实单窗预算（`attempt_control.ts` + `task_session.ts`）**：
   - 单旗/常规任务严格使用显式配置的单次时间窗，移除隐式 `singleFlagProgressBonusSec` 与机械 `stage1StallTurns` / `waveStallTurns` / `stall_reset`；
   - 仅保留两项客观物理/外部补偿：**宿主机休眠时钟跳变补偿（`compensateWallClockJump`）** 与 **多旗任务外部平台真实 Flag 验收后的时间窗顺延（`extendMultiFlagDeadline`）**。
3. **纯事实 `[Budget]` + 语义静默门控 Critic（`team.ts` + `critic.ts`）**：
   - `formatLeadBudgetSuffix` 剥离全部催促性话术，仅输出纯客观事实（`Team: X active, Y idle (cap Z)`）；
   - Trigger B 异步语义体检不再依赖正则里程碑计数，改由纯物理工作量节律触发（`turnsSinceOutcome >= 28` 且已耗时 `>= 8m`、剩余 `> 5m`，每 Pass 至多 1 次）；
   - `CriticReport` 新增语义裁决字段 `verdict: "on_track" | "needs_second_opinion"`：在 Trigger B 体检中，若 Critic 查阅一手工件后认为 Lead 正在稳步推进（`verdict: "on_track"`），**100% 静默放行**（不写入建议卡、不注入 `[TEAM SYNC]`，仅记录观测事件），仅在确实陷入循环、盲区或错误锚定时才投递 `<= 2400` 字符的软第二视角建议。

## 放弃的备选（Alternatives Considered）

1. **继续给里程碑正则加白名单/上下文过滤（排除 `sed`/`grep`/本地容器）**：属于针对误报症状打补丁，无法覆盖真实世界的复杂攻防语义，且维护成本持续膨胀；放弃。
2. **引入常驻 LLM 进展打分循环替代正则**：增加持续 Token 开销与延迟，违背 Pi 小而精原则；放弃，改用每 Pass 至多 1 次的稀疏只读 Critic + `on_track` 静默门控。

## 后果与演进边界（Consequences）

- 正面：彻底消除正则误报导致的虚假续命与 `[Budget]` 噪音催促；显著精简 `src/kernel/` 与 `config/profiles.yaml`；让 Agent 自主维护进展判断，同时保留低成本、零打扰的语义第二视角保护。
- 边界：单题如需更长探索窗口，直接通过显式预算参数（如 `singleFlagWebTimeoutSec` / `singleFlagBinaryTimeoutSec`）配置，不再隐式暗中延长；历史 `runs/` 的旧字段仅保留只读反序列化兼容。
