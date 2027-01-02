# ADR-0007：L0 本地 LLM 代理、确定性流式护栏与同源三时间记账

- **状态**：Accepted
- **日期**：2026-12-27
- **代码锚点**：`src/kernel/llm/llm_proxy.ts`、`src/kernel/llm/sse_bridge.ts`、`src/kernel/llm/stream_guards.ts`、`src/kernel/accounting/mission_accounting.ts`、`src/kernel/observability/diagnostics.ts`
- **验证测试**：`tests/proxy_and_client.test.ts`、`tests/stream_guards.test.ts`、`tests/diagnostics_telemetry.test.ts`、`tests/harness_invariants.test.ts`（`P1-1`、`P1-17`）

## 背景（Context）
直接让每个 Worker 进程直连外部模型厂商存在四类长程稳定性与观测缺陷（参见 [PM-002](../postmortems/002-proxy-context-pollution-and-keepalive-stalls.md)、[PM-004](../postmortems/004-premature-conclude-and-false-doom-loops.md)、[PM-005](../postmortems/005-control-plane-semantics-and-accounting-drift.md)）：
1. 上游 SSE 仅发 `: keepalive` 注释时标准客户端不会触发读超时，导致槽位无限假死；
2. 部分模型在长程推理中会出现思考复读、工具参数脱缰、或把 DeepSeek DSML / Qwen `<tool_call>` 泄漏到纯文本；
3. 上游配额耗尽（`402`）或限流（`429`）时，若响应头已写出客户端无法无损切流；
4. Pass 2 覆盖 Pass 1 耗时与离线按首尾时间戳重算，会导致 Active / Wall / Queue 三类时间统计口径分裂。

## 决策（Decision）
在 L0 内置零外部依赖的 `127.0.0.1` 本地转发代理与同源诊断管道：
1. **首字节前无损 Failover**：`sse_bridge.ts` 延迟写出 HTTP 响应头至首个真实模型分片到达，遇 `401/402/429/5xx` 或 Header 超时自动切换双 Key 或 Fallback 上游；
2. **四道确定性流式护栏**：Keepalive 感知静默超时（注释不重置计时器）、`ReasoningLoopGuard`、`RunawayToolInputGuard`、以及按请求 `tools` Schema 驱动的工具自愈与 DSML/Qwen 泄漏还原；流护栏熔断产出的 `[Fruit Guard: ...]` 合成终止帧由 `isFruitGuardAbortMessage` 显式识别，上游编排层绝不将其误判为模型主动完结；
3. **源头遥测与同源三时间记账**：代理原样落盘真实 `finish_reason`、`pass`、`cached_tokens` 与 `guards` 至 `llm_proxy.jsonl`；控制面写入结构化 `events.jsonl`；在线合并与离线 `npm run report` 同源计算 **Active / Wall / Queue** 三时间并生成 `Harness Diagnostics`。

## 放弃的备选（Alternatives Considered）
- **引入独立网关服务（如 LiteLLM / Nginx）**：增加运行依赖、容器体积与进程编排故障面，违背小而精原则。
- **事后用正则解析自然语言日志反推失败原因**：把截断、超时、工具漂移、解析失败和空输出全部混淆，无法精确指导调参。

## 后果与演进边界（Consequences）
- **收益**：单进程零依赖收口路由、容灾、缓存计量、Hosted `.tsecbench.gw` 降级与流式护栏；在线与离线成绩单时间统计 100% 一致。
- **已知代价与边界**：任何新增模型提供商的特殊字段或工具调用格式，均需在 `sse_bridge.ts`/`stream_guards.ts` 补充对应契约测试。

### 补充：终态运行健康度
代理 HTTP 状态不能代表客户端全链路状态。仅终态或离线报告按需关联已有 Trace、信箱和控制面事件，不另建状态库，不参与执行或影响外部验收。字段契约见[配置参考](../reference/configuration-and-cli.md#终态战报运行健康度)，事故见 [PM-006](../postmortems/006-report-health.md)。
