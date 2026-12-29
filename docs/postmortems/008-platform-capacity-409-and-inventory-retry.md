# PM-008：平台并发容量 409 被当普通瞬态错误，整条队列 0 秒全灭

- **涉及模块**：`attempt_control.ts`、`scheduler.ts`、`tsec_client.ts`
- **回归测试**：`tests/scheduler_and_strategy.test.ts`、`tests/collab_accounting.test.ts`

## 现象
`bctf-2026`（37 题）实测中 18 道题以 `PLATFORM_ERROR` 结束，全部 `0 秒 · 0 token · release_status=not_started`。错误均为 `HTTP 409 invalid_state: max active challenge instances reached (3)`。同一轮还有 1 道题（WAF 绕过）因清理泄漏导致容器未关。

## 根因
1. 平台“同时 3 个活跃容器”是硬并发上限；旧实现把该 409 归为普通可重试瞬态错误（固定 2 秒、仅 2 次），名额被长任务占住时必然耗尽并消耗单题 attempt 机会，整条队列被连续打成 `PLATFORM_ERROR`。
2. `closeOwned` 复核实例依赖 `listChallenges()`，一次抖动即抛 `close skipped: inventory unavailable`，容器泄漏进一步占满名额，形成连锁。

## 修复机制（用代码兜底，不靠提示词打补丁）
1. `classifySlotError` 新增 `isPlatformCapacityErr` 单独识别容量已满语义，普通 409 状态冲突仍走原有短重试。
2. 容量已满走跨槽共享指数退避（独立 `capacityWaits`，不消耗 `retries`），有总上限，耗尽仍诚实 `PLATFORM_ERROR`。
3. `closeOwned` 清单复核失败按 `closeBackoffMs` 阶梯重试，耗尽仍诚实拒绝，不盲关。

## 教训
- 平台硬并发上限与普通瞬态故障、状态冲突是三种不同语义，不能共用一个快速失败策略。
- 清理阶段依赖的只读清单接口必须按退避重试，一次抖动泄漏的容器会连锁放大成整条队列失败。
