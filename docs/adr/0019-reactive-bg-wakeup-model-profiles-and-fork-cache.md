# ADR-0019：后台 `bash` 反应式唤醒、通用推理模型画像、Fork L2 缓存继承与 PTY 控制键

- **状态**：Accepted
- **日期**：2027-01-02
- **代码锚点**：`src/kernel/runtime/bg_jobs.ts`、`src/pi-extensions/env-and-scope-guard.ts`、`src/kernel/llm/model_profile.ts`、`src/kernel/runtime/pi_runner.ts`、`src/kernel/llm/llm_proxy.ts`、`src/kernel/collab/collab_runtime.ts`、`src/kernel/runtime/pty_tool.ts`
- **验证测试**：`tests/bash_background.test.ts`、`tests/model_and_pty_hardening.test.ts`、`tests/phase0_baseline_contract.test.ts`

## 背景（Context）

完成 `ADR-0013`–`ADR-0018` 后，代码走查发现三项直接影响真实复杂任务上限与跨模型表现的底层缺口：

1. **后台 `bash` 缺少无工具时的反应式唤醒**：`ADR-0017` 允许重型任务无缝转入后台，但当 Lead（无活跃队友时）、`deep` 主控或队友处理完手头事项后主动结束回合等待 `bg_1` 退出时，外层编排器会误判为“回合已交卷”并直接结束或 `shutdown` 杀掉仍在运行的 `bg_1`；
2. **`pi_runner.ts` 硬编码 `isDeepSeek` 压制非 DeepSeek 推理模型**：`writeIsolatedModelsJson()` 将 `reasoning` 与 `thinkingFormat` 绑定为 `modelId.includes("deepseek")`，导致 Qwen4/QwQ、GPT-5/Codex/o3、GLM-5、Kimi、Claude 4、Gemini 2.5+ 等模型在隔离 `models.json` 中落盘 `reasoning: false`，静默关闭 `--thinking` 且丢失多轮 `reasoning_content` 回传；同时 `pi_runner.ts`（997 行）、`llm_proxy.ts`（994 行）、`collab_runtime.ts`（995 行）已逼近单文件 1000 行红线；
3. **`team_fork` 丢失父会话 L2 粘性掩码前缀 + `pty` 无法发送控制键**：
   - Lead 触发 L2 粘性掩码后执行 `team_fork(source="self")`，子队友因新 `workerId` 导致 `cutIndex = 0` 发送全量未掩码历史，既 0% 命中父会话 KV-Cache，又可能在 262k 模型上瞬间逼近溢出；
   - `pty send` 强行附加 `Enter`，在 `gdb`/`ssh`/交互式服务中无法发送 `Ctrl-C` / `Ctrl-D` 或无换行输入。

## 决策（Decision）

1. **基于 Pi 原生 `agent_before_settle` 的通用后台 `bash` 反应式唤醒（闭环 `ADR-0017`）**：
   - `BackgroundJobManager` 新增事件驱动等待原语 `waitForNextCompletion(timeoutMs)`（作业退出 0ms 立即唤醒，`killAll()` 立即取消等待）；
   - `env-and-scope-guard.ts` 注册 `pi.on("agent_before_settle")`：当本回合自然结束且存在活跃 `bg_job` 时，零 Token 静默等待任意作业退出后注入纯元数据 `custom_message`（`[BG JOB WAKEUP]` + `[BG JOB DONE]`，绝不夹带不可信 stdout）并以 `continue: true` 原地续跑同一热会话；
   - 严守三大不阻塞不变量：① 显式豁免 `warmConclude` 提纯提示；② 每 1s 经 `GET /internal/pacing-and-sync?peek=1&bg_active=N`（零副作用只读心跳，不推进 sync 游标、不增加 Lead 轮次计数；当 `bg_active > 0` 时同步触发 `onBackgroundHeartbeat` 刷新队友保活时间与状态 `waiting on bg_jobs (N running)`，防 Lead 误判 `worker_stall`）检查 `completed` / `shouldConclude`（含 `isAbortRequested`）/ `hasExternalWake`（Lead 待处理队友事件或成员未读信箱）；③ `session_shutdown` 与 `ctx.hasPendingMessages()` 立即退出等待。一次实现天然覆盖 `team` Lead、Teammate、`deep`、`waves` 与 Subagent。
2. **拆出 `src/kernel/llm/model_profile.ts` 取代 `isDeepSeek` 硬编码 + 异构 Sniper / Fallback 全链路对齐（同时给 `pi_runner.ts` 瘦身至 <900 行）**：
   - `resolveModelReasoningProfile(modelId, env)` 按「`FRUIT_MODEL_REASONING` / `FRUIT_THINKING_FORMAT` / `FRUIT_THINKING_LEVEL` 显式配置 > 通用推理模型族检测（DeepSeek / Qwen4·QwQ·Qwen3-thinking / GPT-5·6·Codex·o1·o3·o4 / GLM-4.5+·5 / Kimi-K2 / Claude 3.7+·4 / Gemini 2.5+·3+）> 保守中性默认」解析 `reasoning`、`defaultThinkingLevel` 与 `compat`；
   - `LocalLlmProxy.resolveModelForRole()` 与 `task_session.ts` 共享同一模型解析源，确保异构 `sniper` / `reasoner` Worker 的 `models.json`、`settings.json` 压缩线与 L2 掩码水位按真实目标模型（而非 `profile.model`）对齐；跨家族 `FRUIT_FALLBACK_MODEL` 首字节前 Failover 经 `adaptChatPayloadForModel()` 剥离/转换原模型私有思考字段防 HTTP 400；
   - 显式排除 `qwen*-coder` / `qwen*-instruct` 等非思考变体，保持与 `gpt-4o` 等非思考模型零污染兼容。
3. **`team_fork` 继承父会话 L2 粘性掩码状态 + `pty` 白名单控制键**：
   - `RegisteredWorkerContext` 新增 `inheritMaskFromWorkerId`（连同 `LlmProxyOptions` 移入 `proxy_helpers.ts` 给 `llm_proxy.ts` 减负），`forkMember()` 传入父会话运行时 ID，`registerWorker()` 继承其 `(cutIndex, lastWatermark, contextTokens)`，使子分支首轮即字节级对齐父会话掩码前缀吃满 KV-Cache；
   - `pty_tool.ts` 为 `action="send"` 新增严格 TypeBox 字面量白名单参数 `control_key`（`C-c`/`C-d`/`C-z`/`C-l`/`Escape`/`Tab`/`Up`/`Down`/`Enter`）与 `no_enter?: boolean`。

## 放弃的备选（Alternatives Considered）

- **在 `team.ts` / `collab_runtime.ts` / `deep.ts` 分别复制三套后台 bash 等待循环**：代码重复、跨进程 IPC 状态同步复杂且易漏覆盖子智能体，不如复用 Pi 1.11.0 一等原语 `agent_before_settle` 单点通吃。
- **对所有未知模型盲目设 `reasoning: true`**：会向纯非思考 OpenAI 兼容网关发 `reasoning_effort` 触发 400 报错；按常见推理族识别 + `FRUIT_MODEL_REASONING` / `FRUIT_THINKING_FORMAT` 显式覆写更稳妥。

## 后果与演进边界（Consequences）

- **正面收益**：后台长作业彻底实现零轮询、零误杀闭环；非 DeepSeek 推理模型（Qwen4 / GPT-5 / Codex / GLM-5 / Kimi / Claude / Gemini）真正释放思考能力；`team_fork` 跨分支首轮即吃满 KV-Cache；`pty` 具备完整交互式终端控制力；三大核心内核文件均回到 `< 1000` 行安全区间。
- **已知边界**：若某个自定义代理对 `thinkingFormat` 有特殊要求，运维可通过 `FRUIT_MODEL_REASONING` 与 `FRUIT_THINKING_FORMAT` 直接声明而无需改代码。
