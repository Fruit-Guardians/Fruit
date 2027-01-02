# PM-002：Reasoner 污染活跃 Worker 上下文计数 & Keepalive-only SSE 假死

- **涉及模块**：[llm_proxy.ts](../../src/kernel/llm/llm_proxy.ts)、[sse_bridge.ts](../../src/kernel/llm/sse_bridge.ts)
- **回归测试**：[proxy_and_client.test.ts](../../tests/proxy_and_client.test.ts)、[stream_guards.test.ts](../../tests/stream_guards.test.ts)

## 现象
1. 同题下的高 Token `reasoner` / `advisor` 调用曾被归属到其他活跃 Explorer 的 `workerContextTokens`，导致正在推进的 Worker 被误触发 `CTX-RESET` 强行中断。
2. 上游网关返回 HTTP `200 text/event-stream` 后，如果只持续发送 `: keepalive` 注释心跳却一直不出真实内容 delta，代理因首字节超时已通过而无限干等。
3. 在 Node.js HTTP 服务端里，把流式清理绑到 `req.on("close")` 会在 POST 请求体读完瞬间触发（`sent = 0`），导致模拟流提前中止而请求挂死。

## 根因
`llm_proxy.ts` 早期将挑战级日志归属（`logOwner`）与单 Worker 上下文计量（`exactWorker`）混为一谈；SSE 转发在收到 HTTP 200 时过早写出响应头，既丧失了首字节前切换备用上游的能力，也缺少区分心跳与真内容的流中静默超时。

## 修复机制（用代码兜底，不靠提示词打补丁）
1. 严格拆分 `exactWorker`（仅限精确匹配的 Worker 且排除 `reasoner`/`advisor` 更新上下文与触发 `CTX-RESET`）与 `logOwner`（挑战级 `llm_proxy.jsonl` 账本归属）。
2. `sse_bridge.ts` 延迟到首个非心跳模型分片到达时再写 `res.writeHead(200, ...)`；`: keepalive` 注释绝不重置 `streamIdleTimeoutMs`（默认 `90s`），首字节前静默超时可无损切备用 Key / Fallback 上游。
3. 服务端响应断开监听一律绑定 `res.on("close")`，绝不使用 `req.on("close")`。

## 教训
- 统计日志归属与控制面状态（`CTX-RESET`）绝不能共用回退查找逻辑。
- 传输层 keepalive 只证明 TCP 未断，不代表模型仍在产出有效内容。
