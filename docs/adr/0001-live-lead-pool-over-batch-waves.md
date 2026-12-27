# ADR-0001：用持续在线 Lead + LiveWorkerPool 取代固定批处理 Waves

- **状态**：Accepted
- **日期**：2026-12-27
- **代码锚点**：`src/strategy/lead.ts`、`src/kernel/worker_pool.ts`、`src/kernel/evidence_index.ts`
- **验证测试**：`tests/harness_invariants.test.ts`（`P1-10`、`P1-11`、`P1-14`、`P1-15`、`P1-16`、`P1-18`、`P1-19`、`P1-20`、`P1-21`、`P1-23`、`P1-24`、`P1-26`、`P1-27`）

## 背景（Context）
早期的 Waves 批处理模式（`Phase A → Promise.all(Wave) → Conclude → Reasoner → Next Wave`）存在两类结构性损耗：
1. **慢尾阻塞**：并发 3 路 Worker 中只要 1 路陷入死路，其余已拿到关键线索的分支也必须等整波结束才能进入下一阶段；
2. **被动硬熔断过多**：实测全量 XBOW 跑完后，仅靠被动 `stall_reset` 熔断多达上百次，且跨波次依赖口头复述会导致关键响应细节失真。

## 决策（Decision）
将默认编排升级为 **持续在线 Lead 活协作（`--orchestration lead`）**：
1. Lead 在单题生命周期内维持 1 条无 `bash`/`write` 权、静态前缀的长会话，持有 3 个只读文件工具与 5 个池控制原语（`spawn_workers` / `wait_events` / `steer_worker` / `stop_worker` / `finish_session`）；轮次预算按目标数动态缩放（`min(260, 80 + (flag_count - 1) × 40)`，每新增验收 1 枚目标追加 `+30` 至硬上限 `320`），`LiveWorkerPool` 总派工上限同步缩放（`24 + (flag_count - 1) × 8`），并通过工具返回体 `lead_budget` 字段透明暴露剩余配额；
2. `LiveWorkerPool` 托管并发 `PiRpcWorker`，暴露实时体征（`turns_since_milestone`、`doom_steers`、`last_result_preview`、`artifacts/live_<wid>.md`），在 `doom_steer`、半程无进展（12 轮）或**墙钟无进展（`240s` / `sleep` 轮询 `150s`）**时发出 `worker_struggling` 早醒事件；`lead_budget` 同步暴露 `idle_slots` 防止多目标后半段塌缩为单线程；
3. `read_file` 返回可复制句柄 `[Ref: path:start-end]`，`focus_files`/`attach_files` 经 `judgeReadFileRef()` 精确挂载行切片（未标行号的 trace 默认尾读 100 行）；`stop_worker` 先瞬时导出轨迹并立即让出并发槽配额（12s 紧预算收尾 `warmConclude`），消除卡槽竞态；
4. **零税结构化感知、Stigmergy 防回声与空闲池读节奏护栏**：Worker 结束时由 L0 零 LLM 成本提取 `worker_receipt`（`tested_surfaces` / `unique_anomalies` / `created_files` / `delta_findings`），`wait_events` 压缩历史已结束 Worker 为单行索引并附带全局 `frontier_coverage` 覆盖账本与连续 3 路零实质进展的 `representation_reset_hint`（多目标已有验收时对重复 `flag_file` 去重，防假进展屏蔽重置）；快照顶部为多目标置顶 `Accepted Objectives` 台账并过滤非目标公网 URL；`clean` 模式透传客观基建指针（已验凭据/共享 PTY）同时屏蔽 Pinwhy 主观假设；Pass 1 未通关自动落盘 `artifacts/lead_handoff.md`（<=3.6KB），Pass 2 首轮同时内联交接卡与 `Pinwhy + Assets` 精炼快照；若池内 0 活 Worker 且连续纯读达 4 轮给出 `[Lead Pacing]` 提醒、达 10 轮触发软门禁要求先派工（有活 Worker 时不限制查阅）；
5. Lead 模式下禁用 Worker 内部 `delegate(parallel)` 二次扇出（保留单路 `advisor`/`reverser`/`scout`），避免双层并发打爆靶机；保留 `--orchestration waves` 作为对照与回退模式。

## 放弃的备选（Alternatives Considered）
- **继续调优 Waves 超时与权重参数**：无法从根本上消除慢尾等待与运行中不可纠偏的问题。
- **把 Lead 做成全自主带 `bash` 的超级 Agent**：会导致 Lead 上下文迅速被命令输出撑爆，丧失全局编排视野与 96%+ 的高缓存命中率。

## 后果与演进边界（Consequences）
- **收益**：Lead 前缀缓存稳定在 `93%–96%+`，支持运行中无损 `steer_worker` 与提前 `stop_worker` 释放槽位；XBOW 104 题实战达到 `102/104（96.47/100）`，TSecBench v1 达到 `68/74 Flags（91.9%，单旗题 60/60 满穿）`。
- **已知代价与边界**：多目标动态轮次上限（硬上限 `320`）依赖 L2 Lead 无损指针掩码控制上下文膨胀（[ADR-0003](0003-prefix-cache-first-and-four-tier-compression.md)）；跨 Pass 仍会经历靶机重置。
