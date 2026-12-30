# ADR-0012：平台无关单任务攻坚内核（TaskSessionEngine）与统一适配器契约（ArenaAdapter）

- **状态**：Accepted
- **日期**：2026-12-28
- **代码锚点**：`src/kernel/arena_adapter.ts`、`src/kernel/task_session.ts`、`src/kernel/scheduler.ts`、`src/kernel/watchdog.ts`、`src/kernel/utils.ts`、`src/runners/mission/runner.ts`
- **架构文档**：[docs/learn/architecture.md](../learn/architecture.md)
- **关联决策**：[ADR-0009](0009-ownership-and-accounting.md)（资源归属与运行对账）
- **验证测试**：`tests/task_session_and_adapter.test.ts`、`tests/mission_runner.test.ts`、`tests/collab_accounting.test.ts`

## 背景（Context）
Fruit 早期演进中，`DualTrackScheduler` 同时耦合了「跨题多槽排队调度」「TSecBench 平台 API 调用（`TSecClient`）」与「单题完整执行生命周期（Preflight / Worker 派生 / IPC / 编排循环 / `AttemptLease` 释放）」。这带来三类长期阻力：
1. **复用受阻**：接入新赛事平台（串行切题、动态提示/人工指令、独立靶场 API）时不得不复制大段调度与 Worker 托管代码；
2. **自主渗透能力断层**：`src/runners/mission/runner.ts` 独立维护了一套简化版 Waves 循环，无法直接复用内核最新的 Collab V2（`team`）、活协作池（`lead`）与长程模式（`deep`），且缺少 Sniper 池与首字节前 Failover；
3. **无 Flag 模式隐蔽短路**：多处代码直接判断 `acceptedFlagCount() >= ch.flag_count`，在无 Flag 语义的开放式评估（`flag_count = 0`）下因 `0 >= 0` 为真触发提前短路或误杀在途 Worker。

## 决策（Decision）
1. **引入统一靶场适配器契约 `ArenaAdapter`（`src/kernel/arena_adapter.ts`）**：
   - 抽象出极简生命周期接口（`listTasks` / `startTask` / `submitFlag` / `closeTask` 及可选 `getHint` / `listCleanupCandidates` / `pollTaskState` / `resetTask`），严格遵循 [ADR-0009](0009-ownership-and-accounting.md) 的只读盘点与自有实例释放权边界；
   - 提供开箱即用的 `createTSecArenaAdapter(client)` 与 `createStaticTargetAdapter(...)`；`KernelWatchdog` 同步泛化为 `WatchdogCloseHandle`，`challenge_ipc.ts` 支持直接注入 `submitFlag` 回调。
2. **抽离平台无关单任务引擎 `TaskSessionEngine`（`src/kernel/task_session.ts`）**：
   - 单一事实源托管目标启动（仅 `started.reused === false` 才登记 `AttemptLease` 关闭权）、只读侦察、Worker 派生与 IPC、四类编排分流（`team` / `lead` / `deep` / `waves`）、温热总结与单点幂等 `AttemptLease`；
   - `DualTrackScheduler` 瘦身为纯跨题双轨并发队列调度器（保留共享 503 背压退避、`PLATFORM_ERROR` 标签与 `AttemptIdentity` 审计对账）；`MissionRunner` 直接复用 `runTaskSession()`，解锁全部四种编排模式与统一代理配置（`createLocalProxyFromEnv`）；
   - 原生支持外部控制面中止信号（`externalAbortSignal`，贯穿 `AttemptLease`、`LiveWorkerPool.waitEvents`、`CollabEventBus.wait` 与各编排主循环）以及实时高优指令注入（`LiveWorkerPool.injectExternalDirective` 与 `CollabMailbox.postControlMessageToLead` + `message_seq` 单消费态联动）。
3. **统一目标达成判定与无 Flag 模式崩溃诚实性**：
   - 新增单一事实源 `isFlagGoalComplete(acceptedFlags, flagCount)`（`flagCount > 0 && acceptedFlags >= flagCount`），彻底根除 `flag_count = 0` 短路；
   - 在 `waves` / `deep` / `team` / `lead` 四种模式下均确保自主评估中途 Worker/Lead 异常崩溃诚实上报 `error`，绝不伪装为 `completed_no_findings`；补齐 `mapExitReasonToTerminationReason` 对 `lead_error` / `lead_park` / `lead_exhausted` 的映射；
   - 为 `mission + team` 模式提供专用无 Flag 静态提示词 `buildMissionTeamLeadSystemPrompt`。

## 放弃的备选（Alternatives Considered）
- **为每个新平台或 Mission 单独维护一套独立 Runner**：短期快，但每次内核升级（如 Collab V2、热池修复、资源归属加固）都会在多个 Runner 间产生漂移与重复 Bug。
- **把 `TaskSessionEngine` 做成重量级插件框架或事件驱动状态机**：违背 Pi「小而精」哲学；当前仅以两个极简模块（`arena_adapter.ts` ~100 行 + `task_session.ts` `< 1000` 行）即可实现零侵入解耦。

## 后果与演进边界（Consequences）
- **正面收益**：任意新赛事只需实现薄 `ArenaAdapter` 即可继承 Collab V2 / Deep / Lead / Waves 全部内核能力；`mission` 模式与评测模式共享同一套安全边界、资源归属门禁、证据门禁与运行态修复，维护面显著收敛。
- **已知代价与边界**：`TaskSessionEngine` 保持无跨题状态，跨题排队、共享 503 背压退避、断点续跑与赛制级时间控制仍由上层调度器（如 `DualTrackScheduler` 或未来串行赛事 Runner）按需编排。
