# ADR-0011：确定性进展快照、预算检查点续期与 Team Pass 2 有差别继承

- **状态**：Partially Superseded by [ADR-0013](0013-honest-budget-window-and-semantic-critic-gate.md)（第 3 节 Team Pass 2 有差别继承保留生效；第 1、2、4 节确定性进展快照、单旗隐式续期与正则里程碑已由 ADR-0013 移除）
- **日期**：2026-12-29
- **代码锚点**：`src/kernel/progress_snapshot.ts`、`src/kernel/runtime/attempt_control.ts`、`src/kernel/runtime/scheduler.ts`、`src/strategy/team.ts`、`src/kernel/observability/diagnostics.ts`
- **验证测试**：`tests/progress_monitoring.test.ts`

## 背景（Context）

`runs/bctf-team-2` 中 10 道未解题全部为预算耗尽型退出（`completed`/`timeout`，无崩溃），中位耗时 1904s、中位 token 5.9M：单题 30 分钟预算对“方向已确认但需持续枚举/验证”的问题形成硬天花板，而预算续期此前只由本地里程碑触发；`team` 模式没有接入预算检查点续期；Pass 2 的 clean reset 把已验证事实、凭据和死胡同与未验证假设一起剥离，导致二次复攻从零重学；终态报告也无从区分“临近结束仍在进展”与“长期停滞”。

## 决策（Decision）

1. **L0 确定性进展快照（`progress_snapshot.ts`）**：仅从 `ChallengeStateStore` / `assets.json` / Pinwhy 节点计数计算窗口增量（confirmed fact、端点、凭据、pivot、内网主机、里程碑、原语、refuted hypothesis）与 `lastProgressAgeSec`，产出原子写入的 `artifacts/progress_snapshot.json` 与 `events.jsonl` 的 `progress` 事件；不新增常驻监控 Agent 或 LLM 循环。
2. **预算检查点续期（`createAttemptBudget`）**：单旗题在初始预算 70% / 90% / 到期前窗口（`deadlineMs - min(45s, 5% × span)`，确保位于 `team` 退出窗之前可达）评估；`team` 模式将进展滑窗设为 `max(600s, 75% × initialBudget)` 并由 `flag-sniffer` 同步识别 JSON JWT / 高权限会话里程碑；门禁要求窗口内 ≥1 个目标相关高价值增量且 `goalScore` 实际增长（纯 `knowledgeScore` 增长不触发）；reasoner `stagnant` 有否决权，`breakthrough` / `grant_time_extension` 无确定性证据不得单独批准；续期受单题硬上限、全局 `totalBudgetSec` 双闸与最多 2 次约束；`team` 通过 `evaluateBudgetCheckpoint` 接入同一控制器，`waves` 继续复用旧 judge 路径并上报 verdict 供门禁使用。
3. **Team Pass 2 有差别继承与无损交接**：`ingestConcludeReport` 严格先写本轮新资产（凭据/内网主机/立足点）再写本轮 `dead_ends`（杜绝同轮凭据瞬间自我复活同轮死胡同），且 `warmConclude` 具备确定性 JSON 引号修复 + 1 次温热重试；Pass 1 未通关时确定性落盘 `lead_handoff.md`；`buildTeamLeadInitialPrompt` 的 `isCleanReset` 分支保留已验证 `fact`（去重 bootstrap 噪声、500 字符完整保留、标注容器重启新 Epoch）、有效凭据/客观基建与死胡同清单，并剥离不可读 Pass 1 路径指针挂载交接卡，只隔离未验证 `hypothesis` 与主观叙事。
4. **终态复盘观测**：未完成的 `completed`/`timeout` 终态在摘要与 `attempt_end` 记录 `last_progress_age_sec` 与 `progress_end_class`（`APPROACHING` <300s、`ACTIVE`、`STALLED` >900s），由 `diagnostics` 汇总；不改变 `accepted_flags` 或外部验收权威（ADR-0002）。

## 放弃的备选（Alternatives Considered）

1. **新增常驻监控 LLM 循环**：模型崩溃/断流时无法工作，且增加 token 成本与第二个运行时；放弃。
2. **以模型 `progress_verdict` / `grant_time_extension` 直接批准续期**：模型自述不可核验且易被“看似有进展”误导；放弃，只保留模型否决权。
3. **Pass 2 全量继承 Pass 1 图谱**：会把未验证假设与主观叙事重新灌入导致锚定；放弃，改为只保留经门禁确认的事实、基建与死胡同清单。

## 后果与演进边界（Consequences）

- 正面：持久化进展可被确定性续期与离线复盘共用；消灭 `team` 预算检查点缺口；Pass 2 不再重学已验证事实。
- 边界：窗口增量依赖回合/图谱变化采样，极长单回合内仅有粗粒度时间戳；`goalScore` 新增已验证原语权重 10，需在后续策略调参中复核权重；续期次数上限 2 为刻意保守值，后续可依总预算调参。