# Fruit Postmortems

Lightweight incident records for real bugs and regressions encountered in Fruit (`src/kernel/` and `src/pi-extensions/`).
Read relevant entries before modifying the corresponding subsystem so resolved failure modes never recur.

## Index

| ID | Title | Affected Layer | Regression Test |
| :--- | :--- | :--- | :--- |
| [001](001-extension-pipeline-order-and-token-isolation.md) | Extension pipeline order truncated flags/headers & worker token lived in cwd | `pi_runner.ts`, `pi-extensions/` | `tests/runtime_and_extensions.test.ts` |
| [002](002-proxy-context-pollution-and-keepalive-stalls.md) | Reasoner context pollution & keepalive-only SSE stalls | `llm_proxy.ts`, `sse_bridge.ts` | `tests/proxy_and_client.test.ts`, `tests/stream_guards.test.ts` |
| [003](003-epoch-ip-drift-and-cold-graph-overheating.md) | Cross-epoch IP swap corruption & Cold-Graph goal overheating | `state_store.ts`, `snapshot_renderer.ts` | `tests/state_and_graph.test.ts` |
| [004](004-premature-conclude-and-false-doom-loops.md) | Announced-next-step premature stops & non-recovering doom-loop counters | `scheduler.ts`, `stream_guards.ts`, `doom-loop-breaker.ts` | `tests/scheduler_and_strategy.test.ts`, `tests/runtime_and_extensions.test.ts` |

## Template (Keep Under 40 Lines)

```markdown
# PM-NNN: Short Factual Title

- **Layer**: `<file(s)>`
- **Regression Test**: `<tests/file.test.ts>`

## Symptom
What actually went wrong in a live run or audit.

## Root Cause
The exact invariant violation or edge case.

## Fix (Mechanism, Not Prompt Bandaid)
Deterministic code fix that makes the failure mode structurally impossible.

## Lesson
1-2 concrete rules to keep in mind when touching this area.
```
