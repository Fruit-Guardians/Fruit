# ADR-0010：平台并发容量等待与清理清单复核重试

- **状态**：Accepted
- **日期**：2026-12-29
- **代码锚点**：`src/kernel/runtime/attempt_control.ts`、`src/kernel/runtime/scheduler.ts`、`src/arenas/tsecbench.ts`
- **验证测试**：`tests/scheduler_and_strategy.test.ts`、`tests/collab_accounting.test.ts`
- **背景**：[PM-008](../postmortems/008-platform-capacity-409-and-inventory-retry.md)

## 背景（Context）

`bctf-2026` 实测暴露一条通用失效链：平台“同时最多 3 个活跃容器”是硬并发上限，一旦被占用（长任务或上一轮泄漏的容器），后到题目 `/start` 会返回 `HTTP 409 invalid_state: max active challenge instances reached`。

旧实现把该 409 归为普通可重试瞬态错误：固定 2 秒退避、仅重试 2 次，且题目从未启动（0 秒 0 token）也消耗一次 attempt 机会。名额被长任务占住时，2 次×2 秒必然用尽，整条队列被连续打成 `PLATFORM_ERROR`。

同时 `closeOwned` 在每次关闭前调用 `listChallenges()` 复核实例；该只读清单接口一旦抖动就直接抛 `close skipped: inventory unavailable`，导致容器泄漏，进一步占满并发名额，形成连锁。

## 决策（Decision）

1. **区分“容量已满”与普通 409**：`classifySlotError` 新增 `isPlatformCapacityErr`（匹配 `max active * instances/containers` 语义），与普通状态冲突 409（`stop_pending`/`invalid_state`）分离。普通 409 保持原有短重试，不改动。
2. **容量等待独立且不消耗单题重试配额**：容量已满时复用跨槽共享冷却窗口做指数退避（默认 30s 起、上限 180s），用独立的 `capacityWaits` 计数（默认上限 8 次），耗尽仍诚实落回 `PLATFORM_ERROR`。所有空闲槽位统一等待同一容量窗口，防止多槽并发齐撞 409。
3. **清理清单复核失败按退避阶梯重试**：`closeOwned` 的 `listChallenges()` 抖动按既有 `closeBackoffMs` 阶梯重试；重试耗尽仍无法核实归属则诚实失败，绝不在无法核对归属时盲目关闭（保持 ADR-0009 的“宁可人工核对，不误关陌生资源”）。

## 放弃的备选（Alternatives Considered）

- **把所有 409 都归为背压**：会让 Pass 1→Pass 2 的偶发状态冲突触发全槽共享冷却，拖慢无关题目。
- **容量已满时直接快速失败**：名额可能被长任务占住数分钟，快速失败会把整条队列烧成 `PLATFORM_ERROR`。
- **清理阶段无法核实清单时盲关**：违反 ADR-0009，会误关其他运行/其他题目的实例。

## 后果与演进边界（Consequences）

- 只有真实容量拒绝走等待，普通 409 维持原短重试，不扩大冷却影响面。
- 容量等待有总上限，平台持续无容量时仍诚实报告 `PLATFORM_ERROR`，不无限空转。
- 不改变“不认领陌生资源”的所有权模型：`reused` 容器仍不关闭（ADR-0009）。
