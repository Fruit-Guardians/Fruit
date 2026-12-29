# Fruit 事故复盘归档（Postmortems）

记录 Fruit（`src/kernel/` 与 `src/pi-extensions/`）在实战和审计中遇到过的真实缺陷与回归坑。
修改对应核心模块前，建议先快速扫一眼相关复盘，避免已经修过的失效模式再次回归。

## 目录索引

| 编号 | 主题 | 涉及模块 | 回归测试 |
| :--- | :--- | :--- | :--- |
| [001](001-extension-pipeline-order-and-token-isolation.md) | Pi 扩展加载顺序吞掉 HTML 中段 Flag/Header，且 Worker Token 落在工作目录 | `pi_runner.ts`, `pi-extensions/` | `tests/runtime_and_extensions.test.ts` |
| [002](002-proxy-context-pollution-and-keepalive-stalls.md) | Reasoner 污染活跃 Worker 上下文计数 & Keepalive-only SSE 假死 | `llm_proxy.ts`, `sse_bridge.ts` | `tests/proxy_and_client.test.ts`, `tests/stream_guards.test.ts` |
| [003](003-epoch-ip-drift-and-cold-graph-overheating.md) | 跨 Epoch IP 改写前缀误伤 & Cold-Graph 根节点误加热冷节点 | `state_store.ts`, `snapshot_renderer.ts` | `tests/state_and_graph.test.ts` |
| [004](004-premature-conclude-and-false-doom-loops.md) | 模型口头预告下一步导致早停 & Doom-Loop 计数器不衰减 | `scheduler.ts`, `stream_guards.ts`, `doom-loop-breaker.ts` | `tests/scheduler_and_strategy.test.ts`, `tests/runtime_and_extensions.test.ts` |
| [005](005-control-plane-semantics-and-accounting-drift.md) | 控制面状态语义混淆、跨轮丢时、证据门禁旁路与源头可观测性补齐 | `scheduler.ts`, `challenge_ipc.ts`, `state_store.ts`, `report.ts`, `diagnostics.ts`, `reasoner.ts`, `llm_proxy.ts` | `tests/harness_invariants.test.ts`, `tests/diagnostics_telemetry.test.ts` |
| [006](006-report-health.md) | 空失败标签掩盖运行异常 | `diagnostics.ts`, `runtime_health.ts`, `report.ts` | `tests/runtime_health.test.ts` |
| [007](007-cross-run-cleanup.md) | 跨运行误回收与不完整团队快照 | `scheduler.ts`, `tsec_client.ts`, `run_accounting.ts` | `tests/collab_accounting.test.ts` |
| [008](008-platform-capacity-409-and-inventory-retry.md) | 平台并发容量 409 被当普通瞬态错误，整条队列 0 秒全灭 | `attempt_control.ts`, `scheduler.ts`, `tsec_client.ts` | `tests/scheduler_and_strategy.test.ts`, `tests/collab_accounting.test.ts` |

## 复盘模板（单篇控制在 40 行以内）

```markdown
# PM-NNN：简短准确的故障标题

- **涉及模块**：`<file(s)>`
- **回归测试**：`<tests/file.test.ts>`

## 现象
在真实评测或代码审计中观察到的具体异常。

## 根因
被破坏的底层不变量或边界条件。

## 修复机制（用代码兜底，不靠提示词打补丁）
从结构上消除该类故障的确定性改动。

## 教训
后续改动该区域时必须守住的 1–2 条原则。
```
