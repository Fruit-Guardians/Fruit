# PM-003: Cross-Epoch IP Swap Corruption & Cold-Graph Goal Overheating

- **Layer**: [state_store.ts](../../src/kernel/state_store.ts), [snapshot_renderer.ts](../../src/kernel/snapshot_renderer.ts)
- **Regression Test**: [state_and_graph.test.ts](../../tests/state_and_graph.test.ts)

## Symptom
1. When a challenge restarted on a new container epoch (Pass 2), stale epoch-1 IPs persisted in Pinwhy snapshots and sequential `.replace()` could collide on prefix-overlapping or chained IPs (e.g. `10.0.0.1` vs `10.0.0.10`).
2. In `partitionHotColdNodes()`, starting an undirected BFS from the root `goal` node caused every node connected to `goal` (including unrelated cold facts and settled dead ends) to be marked `[HOT]`, defeating cold-graph folding.
3. `reopenBlockedDeadEndsOnUnlock()` had no once-only guard and could repeatedly reopen already-disproven dead ends on every new credential.

## Root Cause
Sequential string replacement is order-dependent and unsafe when IPs share prefixes or overlap with active targets. Undirected graph traversal through a universal hub (`goal`) makes the entire connected component reachable.

## Fix (Mechanism, Not Prompt Bandaid)
1. Replaced sequential IP remapping in `snapshot_renderer.ts` with a single-pass word-boundary regex alternation (`/\b(?:ip1|ip2)\b/g`) sorted longest-first, while `getStaleToActiveIpMap()` skips currently-active IPs so live epoch commands are never overwritten.
2. Restricted `partitionHotColdNodes()` to directed upstream walks (`adjacencyOut`) seeded strictly from `open`/`active` `intent` and `finding` nodes, stopping at `dead`/`refuted`/`superseded` boundaries.
3. Added `[reopened-once]` marker check to `reopenBlockedDeadEndsOnUnlock()` and preserved original `intent.detail` metadata in `finishIntent()`.

## Lesson
- Multi-key string substitution with overlapping domains must always be single-pass.
- Never seed topological relevance walks from a universal root node (`goal`).
