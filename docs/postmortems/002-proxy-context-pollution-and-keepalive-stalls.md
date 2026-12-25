# PM-002: Proxy Context Pollution & Keepalive-Only SSE Stalls

- **Layer**: [llm_proxy.ts](../../src/kernel/llm_proxy.ts), [sse_bridge.ts](../../src/kernel/sse_bridge.ts)
- **Regression Test**: [proxy_and_client.test.ts](../../tests/proxy_and_client.test.ts), [stream_guards.test.ts](../../tests/stream_guards.test.ts)

## Symptom
1. High-token `reasoner` or `advisor` calls sharing a challenge could be attributed to another active explorer's `workerContextTokens`, triggering false `CTX-RESET` aborts mid-exploration.
2. When an upstream LLM gateway returned HTTP `200 text/event-stream` and emitted periodic `: keepalive` comments without ever producing real content deltas, the proxy waited indefinitely because `upstreamHeadersTimeoutMs` only covered response headers.
3. In Node.js HTTP mock/proxy tests, binding stream cleanup to `req.on("close")` fired immediately when the POST body finished reading (`sent = 0`), causing silent hangs.

## Root Cause
`llm_proxy.ts` previously conflated challenge-level logging attribution (`logOwner`) with per-worker context accounting (`exactWorker`). On the SSE path, forwarding headers immediately on HTTP 200 prevented pre-first-byte failover, and there was no keepalive-aware stream idle timer.

## Fix (Mechanism, Not Prompt Bandaid)
1. Separated `exactWorker` (owns `workerContextTokens` & `CTX-RESET`, excluding `reasoner`/`advisor`) from `logOwner` (challenge-level `llm_proxy.jsonl` accounting).
2. Deferred `res.writeHead(200, ...)` in `sse_bridge.ts` until the first non-keepalive model payload arrives; `: keepalive` comments never reset `streamIdleTimeoutMs` (`90s`), enabling clean pre-first-byte failover to backup keys or fallback provider.
3. Always bind server-side response disconnect cleanup to `res.on("close")`, never `req.on("close")`.

## Lesson
- Telemetry attribution and control-plane state (`CTX-RESET`) must never share a fallback lookup.
- Transport keepalives prove a TCP socket is open, not that the model is making progress.
