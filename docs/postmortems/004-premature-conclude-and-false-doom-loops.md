# PM-004: Announced-Next-Step Premature Stops & Non-Recovering Doom-Loop Counters

- **Layer**: [scheduler.ts](../../src/kernel/scheduler.ts), [stream_guards.ts](../../src/kernel/stream_guards.ts), [doom-loop-breaker.ts](../../src/pi-extensions/doom-loop-breaker.ts)
- **Regression Test**: [scheduler_and_strategy.test.ts](../../tests/scheduler_and_strategy.test.ts), [runtime_and_extensions.test.ts](../../tests/runtime_and_extensions.test.ts)

## Symptom
1. Fast/thinking models (notably DeepSeek Flash and Qwen) occasionally ended a turn with plain text announcing their next action (e.g. `"Let me check /admin now:"`, `stopReason="stop"`, zero tool calls). The worker settled prematurely, wasting a warm session and triggering unnecessary `Conclude`/reset cycles.
2. `DoomLoopTracker` never decayed `steerCount` after the worker recovered and produced sustained novel progress, so a single unrelated mistake 20 turns later triggered an immediate hard abort instead of a steer.

## Root Cause
Treating any `agent_settled` as voluntary task completion failed to distinguish genuine exhaustion from a model pausing mid-thought after announcing a tool action. Monotonic `steerCount` penalized long, productive sessions.

## Fix (Mechanism, Not Prompt Bandaid)
1. Added `isAnnouncedNextStep()` in `stream_guards.ts` and `runWorkerWithAnnouncedContinue()` in `scheduler.ts`: when a worker stops cleanly (`stopReason === "stop"`, no tool calls, not externally aborted, flags incomplete) on an announced action (excluding questions, conditionals, and sign-offs), nudge up to `MAX_ANNOUNCED_CONTINUES = 3` times on the same warm session.
2. Reset `steerCount` in `doom-loop-breaker.ts` after 6 consecutive turns of novel progress.

## Lesson
- Distinguish "stopped because it announced a next step and forgot the tool call" from "stopped because it finished or was aborted".
- Recovery counters in loop guards should decay after verified sustained progress.
