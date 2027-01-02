# PM-004：模型口头预告下一步导致早停 & Doom-Loop 计数器不衰减

- **涉及模块**：[scheduler.ts](../../src/kernel/runtime/scheduler.ts)、[stream_guards.ts](../../src/kernel/llm/stream_guards.ts)、[doom-loop-breaker.ts](../../src/pi-extensions/doom-loop-breaker.ts)
- **回归测试**：[scheduler_and_strategy.test.ts](../../tests/scheduler_and_strategy.test.ts)、[runtime_and_extensions.test.ts](../../tests/runtime_and_extensions.test.ts)

## 现象
1. 快模型或思考模型（尤其是 DeepSeek Flash 和 Qwen）偶尔在说出「接下来我检查一下后台：」后直接 `stopReason="stop"` 且不发任何工具调用，导致 Worker 误判本轮结束、白白触发 `Conclude` 与冷重置。
2. `DoomLoopTracker` 在早期遇到一次纠偏（`steerCount=1`）后永不衰减，即便 Worker 恢复并连续推进 20 轮有效探测，后续偶发一次小失误仍会被直接硬中止。

## 根因
调度器把所有 `agent_settled` 都等同于「主动完成」，没有区分「预告动作但忘调工具」与「真正结束/被外部中断」；死循环保护器缺少持续进展后的恢复清零机制。

## 修复机制（用代码兜底，不靠提示词打补丁）
1. 在 `stream_guards.ts` 实现 `isAnnouncedNextStep()` 并在 `scheduler.ts` 增加 `runWorkerWithAnnouncedContinue()`：仅在非外部中断、未拿齐 Flag、末步 `stopReason === "stop"` 且无工具调用、末句命中行动预告（排除问句/条件句/结束语）时，原地温热续推最多 3 次。
2. `doom-loop-breaker.ts` 在连续 6 轮观察到全新有效进展后自动重置 `steerCount = 0`。

## 教训
- 必须把「口头预告下一步却没调工具」与「正常收尾/外部中断」区分开，尽量在原温热会话上低成本恢复。
- 熔断器的纠偏计数应随已证实的持续进展自然衰减，避免误杀长链路有效探索。
