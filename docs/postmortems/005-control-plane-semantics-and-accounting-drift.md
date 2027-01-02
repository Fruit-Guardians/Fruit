# PM-005：控制面状态语义混淆、跨轮丢时与证据门禁旁路

- **涉及模块**：[scheduler.ts](../../src/kernel/runtime/scheduler.ts)、[challenge_ipc.ts](../../src/kernel/collab/challenge_ipc.ts)、[state_store.ts](../../src/kernel/state/state_store.ts)、[report.ts](../../src/kernel/observability/report.ts)、[diagnostics.ts](../../src/kernel/observability/diagnostics.ts)、[reasoner.ts](../../src/strategy/reasoner.ts)、[sse_bridge.ts](../../src/kernel/llm/sse_bridge.ts)、[llm_proxy.ts](../../src/kernel/llm/llm_proxy.ts)
- **回归测试**：[harness_invariants.test.ts](../../tests/harness_invariants.test.ts)、[diagnostics_telemetry.test.ts](../../tests/diagnostics_telemetry.test.ts)

## 现象
1. **跨轮耗时丢账与口径分裂**：Pass 2 结束时 `summariesByCode.set(code, summary)` 直接覆盖 Pass 1 的 `elapsed_sec`，而 Token 为全题累计；离线 `npm run report` 用 `lastTs - firstTs` 重建，又把轮间排队时间混进了占槽时间。
2. **终态权威冲突**：外部平台确认 `0/1` 时，Reasoner 仍可能返回 `action="done"`，调度器将其当成任务耗尽并跳过 Pass 2 泊车。
3. **证据门禁旁路**：Conclude 走 `VerifierGate` 降级保护未证实假设，但 `reasoner.ts` 对 `consolidate.markDead` 直接裸调 `patchNode(..., { status: "dead" })`，无证据关停了大量被保护节点。
4. **局部停滞与全局假进展矛盾 + 异常压缩**：`progressScore()` 将单调累加的 `facts/endpoints` 混入进展分，导致局部频繁 Stall 而全局永不收敛；`warm_conclude_empty` 把 8192 `length` 截断、超时、工具漂移、解析失败和真空输出全部压缩成同一标签。

## 根因
控制面把四组性质完全不同的语义混为一谈：模型声明 vs 外部验收、知识增长 vs 目标进展、Active/Wall/Queue 时间、以及不同阶段的失败原因。

## 修复机制（用代码兜底，不靠提示词打补丁）
1. **源头确定性可观测**：`sse_bridge.ts` + `llm_proxy.ts` 原样透传上游 `finish_reason` 与 `pass`；控制面在 `events.jsonl` 写入向后兼容的结构化 `kind/data`（`attempt_start/end`、`conclude`、`reasoner`、`flag`、`guard`、`delegate`）；`diagnostics.ts` 在 `summary.md` 与 `live_status.json` 生成参数健康度体检表与生效 `effective_profile` 快照。
2. **时间与多轮口径统一**：在线通过 `mergeCumulativeChallengeSummary()` 跨 Pass 累加 `elapsed_sec` 与 `resets` 并拆分 `wall_span_sec` / `queue_sec`；离线 `reconcileAttemptTimingFromEvents()` 消费同源 `events.jsonl` 保证在线/离线统计一致。
3. **外部验收唯一权威**：`scheduler.ts` 对未拿齐 Flag 时的 `action="done"` 记录 `[AUTHORITY-GATE]` 冲突并保留 Pass 2 兜底。
4. **统一门禁与双维度解耦**：`state_store.ts` 新增 `retireHypothesis()` 要求关停假设提供有效证据（已确认事实节点 `f<N>` 或实测证据）并记录 `[Evidence] ... [By: ...]`；`computeChallengeProgress()` 拆分为 `goalScore` 与 `knowledgeScore`，仅客观 `goalDelta > 0` 才归零停滞与触发动态加波。

## 教训
- 模型输出只具备「建议/声明」信任等级，外部验收器才是完成态的唯一权威。
- 所有需要证据支撑的状态转换必须走单一门禁入口；知识增长不能自动充当目标推进或续波依据。
- 诊断指标必须来自内核源头结构化事实，绝不靠事后正则去猜。
