# ADR-0002：Worker 零记账、外部验收唯一权威与禁止 Worker 间私聊

- **状态**：Accepted
- **日期**：2026-12-27
- **代码锚点**：`src/strategy/conclude.ts`、`src/kernel/runtime/scheduler.ts`、`src/kernel/runtime/lifecycle.ts`、`src/kernel/worker_pool.ts`
- **验证测试**：`tests/harness_invariants.test.ts`（`P1-4`、`P1-11`、`P1-13`）、`tests/phase0_baseline_contract.test.ts`（三维终态与 `AttemptLease`）

## 背景（Context）
长程多 Agent 实战暴露出三类高频架构矛盾（参见 [PM-005](../postmortems/005-control-plane-semantics-and-accounting-drift.md)）：
1. 让执行 Worker 边攻防边维护图谱/看板，会显著增加工具选择负担并产生大量空图或低质记账；
2. 即使提示词明确传入平台已验收旗数 `0/1`，模型仍可能在推理后输出 `action="done"` 导致误跳过 Pass 2；
3. 多个并发 Worker 若实时互聊广播早期猜测，容易把第一个人的错误理解放大成全员共识（Information Cascade / Groupthink）。

## 决策（Decision）
1. **Worker 零记账**：彻底剥离暴露给执行 Worker 的写图谱/写看板工具；知识提纯统一在阶段末通过原会话温热 `Conclude`（先 `waitForIdleAfterAbort(2500)` 防 `stop=aborted` 竞态）+ 离线 `fallbackConclude` 兜底完成。
2. **外部验收唯一权威（`[AUTHORITY-GATE]`）**：将「模型声明完成」「执行过程结束」「外部目标达成」拆为正交三维终态（`ExecutionState × TerminationReason × ObjectiveResult`）；只要外部 `accepted_flags < flag_count`，任何模型的 `done` 声明都会被 L0 拦截并保留 Pass 2 兜底。
3. **禁止 Worker 间直接私聊**：跨 Worker 共享仅允许通过 L0 经证据校验的增量 `[TEAM SYNC]` 游标广播、共享底座与 `pty(scope="shared")` 隧道。

## 放弃的备选（Alternatives Considered）
- **引入通用 Agent Team 异步信箱（`message_teammate` + `report_update`）**：会破坏 Worker 零记账原则，引入分布式消息交付/崩溃恢复/状态冲突复杂度，且在中小模型上不稳定。
- **靠强化提示词禁止模型误报 `done`**：已在 `bctf2026-30` 实证失效，必须由 L0 确定性代码兜底。

## 后果与演进边界（Consequences）
- **收益**：执行面极简、状态单一权威、有效遏制群体确认偏误。
- **已知代价与边界**：若未来需要探索强实时双人协同（如并发竞态配合），须通过消融实验验证收益高于信息级联成本，且坚持「通信通道不拥有事实裁决权」。
