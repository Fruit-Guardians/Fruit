# ADR-0001：用持续在线 Lead + LiveWorkerPool 取代固定批处理 Waves

- **状态**：Superseded by [ADR-0008](0008-collab-v2-full-capability-lead-warm-pool-and-native-fork.md)（已于 2026-12-30 移除旧版 `src/strategy/lead.ts` 与 `src/kernel/worker_pool.ts`，默认统一由 Collab V2 `--orchestration team` 承接；旧 `--orchestration lead` CLI 参数平滑告警映射至 `team`）
- **日期**：2026-12-27
- **代码锚点**：原 `src/strategy/lead.ts` / `src/kernel/worker_pool.ts`（已退役）；保留 `src/strategy/deep.ts`、`src/kernel/state/evidence_index.ts` 与 `diagnostics.ts` 历史只读统计
- **验证测试**：`tests/harness_invariants.test.ts`（`P1-10`、`P1-11`、`P1-14`、`P1-15`、`P1-16`、`P1-18`、`P1-19`、`P1-20`、`P1-21`、`P1-23`、`P1-24`、`P1-26`、`P1-27`、`P1-28`、`P1-29`、`P1-30`、`P1-31`、`P1-32`）

## 背景（Context）
早期的 Waves 批处理模式（`Phase A → Promise.all(Wave) → Conclude → Reasoner → Next Wave`）存在两类结构性损耗：
1. **慢尾阻塞**：并发 3 路 Worker 中只要 1 路陷入死路，其余已拿到关键线索的分支也必须等整波结束才能进入下一阶段；
2. **被动硬熔断过多**：实测全量 XBOW 跑完后，仅靠被动 `stall_reset` 熔断多达上百次，且跨波次依赖口头复述会导致关键响应细节失真。

## 决策（Decision）
将默认编排升级为 **持续在线 Lead 活协作（`--orchestration lead`）**：
1. Lead 在单题生命周期内维持 1 条无 `bash`/`write` 权、静态前缀的长会话，持有 3 个只读文件工具与 5 个池控制原语（`spawn_workers` / `wait_events` / `steer_worker` / `stop_worker` / `finish_session`）；Lead 统一通过 **SSE 流式请求（`stream: true` + 120s 活动重置空闲超时 / 420s 总上限 + 3 次重试）** 经 L0 代理流转，既继承全套确定性流式护栏又避免深度思考回合触达非流式硬超时；轮次预算按目标数动态缩放（`min(280, 140 + (flag_count - 1) × 40)`，每新增验收 1 枚目标追加 `+30` 至硬上限 `360`），单 Worker 轮次上限默认 `120`（硬上限 `180`），且 **`lead` 与 `deep` 模式均禁用机械正则 `stall_reset` 强杀**，由真实 `contextResetTokens`（650k）与时间预算作物理边界；
2. `LiveWorkerPool` 托管并发 `PiRpcWorker`，坚持**零机械认知裁决原则**：移除半程无里程碑告警、墙钟无进展告警、纯读轮次硬门禁与基于资产计数的 `representation_reset_hint`，L0 只暴露客观运行态（`turns`、`elapsed_sec`、`context_tokens`、`exact_loop_steers`、`last_result_preview`、`artifacts/live_<wid>.md`），仅在物理逐字死循环（连续 4 次完全相同命令+输出）时发出 `worker_loop_alert`；
3. `read_file` 返回可复制句柄 `[Ref: path:start-end]`，`focus_files`/`attach_files` 经 `judgeReadFileRef()` 精确挂载行切片（未标行号的 trace 默认尾读 100 行）；`stop_worker` 先瞬时导出轨迹并立即让出并发槽配额（15s 紧预算收尾 `warmConclude`，常规温热总结窗口 120s），消除卡槽竞态；
4. **零税结构化感知与跨 Pass 延续**：Worker 结束时由 L0 零 LLM 成本提取 `worker_receipt`（`tested_surfaces` / `unique_anomalies` / `created_files` / `delta_findings`），`wait_events` 压缩历史已结束 Worker 为单行索引并附带全局 `frontier_coverage` 覆盖账本；快照顶部为多目标置顶 `Accepted Objectives` 台账并过滤非目标公网 URL；`clean` 模式透传客观基建指针（已验凭据/共享 PTY）同时屏蔽 Pinwhy 主观假设；Pass 1 未通关自动落盘 `artifacts/lead_handoff.md`（<=3.6KB），Pass 2 首轮同时内联交接卡与 `Pinwhy + Assets` 精炼快照；
5. Lead 模式下禁用 Worker 内部 `delegate(parallel)` 二次扇出（保留单路 `advisor`/`reverser`/`scout`），避免双层并发打爆靶机；同时提供 `--orchestration deep`（单主控长程连续上下文 + 原生 `delegate` 按需并行 + Pass 2 纯净无偏见视角重置）用于深度单链长程推理，并保留 `--orchestration waves` 作为对照与回退模式。

## 放弃的备选（Alternatives Considered）
- **继续调优 Waves 超时与权重参数**：无法从根本上消除慢尾等待与运行中不可纠偏的问题。
- **把 Lead 做成全自主带 `bash` 的超级 Agent**：会导致 Lead 上下文迅速被命令输出撑爆，丧失全局编排视野与 96%+ 的高缓存命中率。

## 后果与演进边界（Consequences）
- **收益**：Lead 前缀缓存稳定在 `93%–96%+`，支持运行中无损 `steer_worker` 与提前 `stop_worker` 释放槽位；XBOW 104 题实战达到 `102/104（96.47/100）`，TSecBench v1 达到 `68/74 Flags（91.9%，单旗题 60/60 满穿）`。
- **已知代价与边界**：多目标动态轮次上限（硬上限 `320`）依赖 L2 Lead 无损指针掩码控制上下文膨胀（[ADR-0003](0003-prefix-cache-first-and-four-tier-compression.md)）；跨 Pass 仍会经历靶机重置。
