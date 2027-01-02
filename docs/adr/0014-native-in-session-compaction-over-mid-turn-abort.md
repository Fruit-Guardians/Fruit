# ADR-0014：以 Pi 原生同会话压缩取代半空中 `CTX-RESET abort` 硬杀

- **状态**：Accepted（演进修订 [ADR-0003](0003-prefix-cache-first-and-four-tier-compression.md) 的 L3 策略；保留 L1/L2 粘性台阶掩码与静态前缀不变量）
- **日期**：2027-01-01
- **代码锚点**：`src/kernel/runtime/compaction_policy.ts`、`src/kernel/runtime/pi_runner.ts`、`src/pi-extensions/env-and-scope-guard.ts`、`src/kernel/llm/llm_proxy.ts`、`src/kernel/runtime/task_session.ts`、`src/strategy/team.ts`、`src/kernel/observability/diagnostics.ts`
- **验证测试**：`tests/context_compaction.test.ts`（含真实 Pi 1.11.0 RPC E2E）

## 背景（Context）

此前 [ADR-0003](0003-prefix-cache-first-and-four-tier-compression.md) 在 `env-and-scope-guard.ts` 显式取消了 Pi 内置 `session_before_compact`，改由 `task_session.ts` 在 `prompt_tokens >= contextResetTokens` 时直接调用 `worker.abort()` 硬杀回合、Lead 走 `warmConclude` 换新进程（`lead-2`）、Teammate 直接中断退出。

线上实战复盘（18 批 v7 运行，53 次尝试，301M Token）暴露出该做法的严重副作用：
1. **13/13 未解题全部触发 `CTX_LOSS`**，消耗了总 Token 的 78%；
2. **Teammate 半路暴毙**：深度逆向/源码审计队友推进到 204k 时被直接 `abort()` 掐死，连结项汇报都来不及写出；
3. **Lead 失忆且并未省下 KV-Cache**：起新进程 `lead-2` 本身就会 100% 清零 KV-Cache，同时丢掉了最近 20k–32k 正在调试/利用的完整原文尾窗。

对比 Claude Code、OpenAI Codex CLI、OpenCode 与 Pi 1.11.0 / Oh My Pi 的成熟实践，工业界一致采用 **「L1 输出落盘 → L2 粘性微裁剪保缓存 → L3 同会话原生压缩（保留近期原文尾窗 + 结构化增量摘要 + 实时态重注）→ L4 溢出自愈与熔断兜底」**，绝不因上下文增长而在半空中硬杀 Agent。

## 决策（Decision）

1. **保留 L1 + L2 粘性台阶掩码**：在 `prompt_tokens` 达到 `0.7 × target` 至 `target` 区间继续依靠 L2 代理层粘性台阶掩码维持 93%~96% KV-Cache 命中，尽可能推迟 L3 压缩发生。
2. **启用并深度接管 Pi 1.11.0 原生同会话压缩（`compaction_policy.ts` + `pi_runner.ts` + `env-and-scope-guard.ts`）**：
   - `writeIsolatedModelsJson()` 在每个 Worker 的隔离 `agentDir` 同步写入 `settings.json`，按物理窗口单调换算 `compaction.reserveTokens`（使 Pi 在 `contextResetTokens` 处自然触发）与 `compaction.keepRecentTokens`（`14%`，夹紧在 `[6k, 32k]` 原文尾窗）；
   - `session_before_compact` 钩子接管压缩全流程：
     1. **压缩前确定性预折叠（`pruneMessagesForCompaction`）**：保留 `[Ref: ...]` 与 `archived at` 指针并按物理窗口封顶总字符数（上限 180k chars），彻底杜绝 OpenCode `#14825`「摘要调用自身溢出」；
     2. **安全领域结构化增量指令（`SECURITY_COMPACTION_INSTRUCTIONS`）**：明确保留精确锚点（`path:line`、URL、端口、凭据、内存偏移、脚本路径）、已排雷死胡同条件以及清晰时序区分（杜绝 Codex 时序混淆复跑）；
     3. **携带 `x-fruit-compaction: 1` 头经 L0 代理路由**：绕过 L2 掩码且不污染该 Worker 的实时上下文水位；
     4. **L0 客观态实时重注（`GET /internal/compaction-state` + `mergeCompactionRehydration`）**：仿 Claude Code 压缩后重注运行态，自动幂等替换并注入活跃靶机、已验收旗帜、当前 Epoch 凭据/Pivot、活共享 PTY，以及 Team Lead 热池花名册与共享任务板；
     5. **反抖动熔断器（`CompactionCircuitBreaker`）**：连续失败 2 次或单进程压缩达 8 次时断开熔断器并通知 L0 `compaction_circuit_open`，仅此时才降级为应急安全换段。
   - `session_compact` 钩子在 `CompactionEntry` 落盘后通知 L0 `compaction_done`，立即调用 `proxy.resetWorkerMaskState(workerId)` 清零 L2 旧 `cutIndex` 与水位，使新压缩段立刻重建高命中 KV-Cache，并在 `diagnostics.ts` 汇总 `compactions` 遥测。
3. **移除正常上下文增长的 `worker.abort()` 硬杀**：
   - `task_session.ts` 不再注册 `onContextThreshold -> worker.abort()`；
   - `llm_proxy.ts` `/internal/pacing-and-sync` 的 `shouldConclude` 仅响应真实时间预算耗尽（`remainingSec <= 15`），不再在上下文触线时催促模型停工。

## 放弃的备选（Alternatives Considered）

1. **继续保留 `CTX-RESET abort` 仅调高 `contextResetTokens`**：在 128k/262k 模型上没有物理上调空间，且无法解决 Teammate 暴毙与丢尾窗问题；放弃。
2. **放任 Pi 默认压缩不做任何扩展接管**：缺少安全领域精确锚点/排雷条件保留、缺少 Team Lead 热池与活 PTY 重注、且缺少连续失败熔断与 L0 代理 L2 水位联动；放弃。

## 后果与演进边界（Consequences）

- 正面：彻底消灭正常长程探索中的半路 `CTX-RESET abort` 硬杀；Lead 与 Teammate 均可在单进程内保留 `6k–32k` 最近原文平滑跨越上下文窗口，且 `CompactionEntry` 为 JSONL 一等公民，100% 兼容 `--fork` 与离线审计。
- 边界：单次同会话压缩会发起 1 次额外摘要 LLM 调用并重建一次前缀缓存；在 L2 粘性台阶掩码护航下，仅在极长会话真正触及物理窗口上限时才按需触发，综合 Token 效率远优于旧的换进程从零重读。
