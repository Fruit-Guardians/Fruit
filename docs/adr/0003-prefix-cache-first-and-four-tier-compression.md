# ADR-0003：Prefix Cache First 与四级确定性上下文压缩

- **状态**：Partially Superseded by [ADR-0014](0014-native-in-session-compaction-over-mid-turn-abort.md)（静态前缀与 L1/L2 粘性台阶掩码保留生效；L3 已由 ADR-0014 演进为 Pi 原生同会话压缩 + L0 态重注，取代半空中 `abort` 硬杀）
- **日期**：2026-12-27
- **代码锚点**：`src/kernel/llm/proxy_helpers.ts`、`src/kernel/llm/llm_proxy.ts`、`src/kernel/runtime/pi_runner.ts`、`src/pi-extensions/output-and-pacing.ts`、`src/pi-extensions/env-and-scope-guard.ts`、`src/strategy/conclude.ts`
- **验证测试**：`tests/proxy_and_client.test.ts`（Sticky Watermark 掩码保活）、`tests/harness_invariants.test.ts`（`P1-22`、`P1-25`、`P1-31`、`P1-32` Lead/Worker 压缩、全窗口自动收敛与推理深度）、`tests/phase0_baseline_contract.test.ts`（静态 Prompt/Schema 基线）、`tests/runtime_and_extensions.test.ts`

## 背景（Context）
长程安全探索单题可产生数十轮工具输出。若依赖 Pi 内置的自动摘要压缩（`session_before_compact`），会带来两个严重问题：
1. 重写历史消息会瞬间击穿 LLM Prefix Cache，导致成本与延迟飙升；
2. 有损黑盒摘要会丢掉关键原始响应细节（Cookie、报错行号、偏移量），导致后续推理漂移。

## 决策（Decision）
在 `env-and-scope-guard.ts` 显式拦截 `session_before_compact` 并返回 `cancel`，改用 **Prefix Cache First + 四级可控压缩**：
1. **静态前缀与一致推理深度铁律**：System Prompt（`BASE_SYSTEM_PROMPT` + `<= 1536B` 领域 SOP）、工具 Schema 与 Pi CLI `--thinking` 档位（`FRUIT_THINKING_LEVEL`，DeepSeek 默认 `high`）全程不变；动态 `[Budget]` 与 `[TEAM SYNC]` 只追加在 `tool_result` 尾部；
2. **L1 单条输出级**：`> 16KB` 或 `> 300` 行完整落盘 `artifacts/<wid>/step_XXXX.log`，正文缩为头 80 + 尾 140 行（超长单行文本按头尾 6000 字符切片防翻倍）或 HTML 语义骨架；
3. **L2 会话内历史级（粘性水位线观测掩码）**：`prompt_tokens` 首次越过粘性水位 `W`（默认按该 Worker 真实 `contextResetTokens × 0.7` 纯比例动态联动，无固定下限魔数——1M/650k 对应 `455k`、262k/204k 对应 `143k`、128k/102k 对应 `72k`，严防小窗口水位倒挂；也可经 `FRUIT_MASK_WATERMARK_TOKENS` 显式覆盖或设 `0` 禁用）后，单调推进 `cutIndex` 至倒数第 8 条（Worker）或倒数第 6 条（Lead 长会话）`tool` 消息之前，折叠其前 `>= 600` 字符的旧工具输出（Worker 保留 Flag/UID/私钥/`[TEAM SYNC]`；Lead 长会话仅强制豁免 `[FLAG ACCEPTED]`/`[SYSTEM]` 并保留无损 `[Ref: path:start-end]` 切片句柄，避免多主机场景含 `uid=`/`root:` 的旧读切片永久撑爆上下文）；后续二次掩码统一经 `computeNextMaskThreshold(lastWatermark, W)` 按真台阶推进（`step = clamp(0.5 × W, min(W, 40k), 120k)`、`nextThreshold = max(W, lastWatermark + step)`，严禁写死为 `1.15 × W` 常量上限导致未缩回阈值时每轮滚动改写前缀），两台阶之间绝对复用同一 `cutIndex` 保前缀稳定；
4. **L3 会话终结/超限级**：由 `proxy_helpers.ts` 单一事实源统一推导 `contextWindow`、`maxTokens`（所有模型默认 `16384`，仅 32k 窗口降为 `8192`）与 `contextResetTokens`（未显式覆盖时按 `min(profileResetTokens, floor(window × 0.78), window - maxTokens - 4096)` 自动封顶，1M→`650k`、262k→`204k`、128k→`102k`、64k→`45k`，确保触发重置前既不撞网关 400 也不被 Pi 静默削减输出）；触达阈值或停滞时，在原会话同一 `cutIndex` 与同一 `tools` 上执行 1 轮温热 `warmConclude`（120s 超时）提纯后 Clean Reset；
5. **L4 跨 Agent 交接级**：通过 `live_<wid>.md`（6 步）与 `path:start-end` 精确切片避免整份轨迹二次灌入。

## 放弃的备选（Alternatives Considered）
- **允许 Pi 默认中途摘要压缩**：缓存命中率大幅下降，且摘要丢细节后难以回溯。
- **无上限拉长单会话直至窗口溢出**：既浪费无效输入 Token，也容易让模型淹没在早期噪声中。

## 后果与演进边界（Consequences）
- **收益**：在全量 104 题长程跑测中保持 **93.0% 全局缓存命中率**（Lead 达 **96.3%**），且所有被折叠的原始输出均有落盘文件可回读。
- **已知代价与边界**：每次跨越动态水位台阶（默认 `0.7 × contextResetTokens`）会产生一次可控的局部前缀重建；仅 `executor`/`sniper` 计入上下文阈值，避免 `reasoner`/`advisor` 污染计数（[PM-002](../postmortems/002-proxy-context-pollution-and-keepalive-stalls.md)）。
