# Learn：Fruit Agent 内核工作原理

本文按**严格学习图顺序（Learning-Graph Order）**拆解 Fruit（v0.3.0）的 Agent 内核——先建立底层角色与记忆底座，再逐层展开上下文组装、消息管道、四级压缩、活协作循环、代理护栏与安全观测；**每个概念均先定义、后引用**。
- 30 秒上手见 [README.md](../../README.md)；完整参数、环境变量与落盘契约查 [Reference](../reference/configuration-and-cli.md)；每项关键取舍背后的「为什么」与测试锚点查 [ADRs](../adr/README.md)。

---

## 1. 角色边界：三权物理分离

Fruit 把一次自主安全任务拆分为三类职责正交的实体，由 **L0 确定性微内核（`src/kernel/`）** 统一托管进程、安全策略与外部验收：

```mermaid
flowchart TD
    L0["L0 确定性微内核 (src/kernel/)\n调度 · 进程托管 · 本地代理 · 安全边界 · 外部验收"]
    LEAD["编排者: Lead\n单题 1 条长会话 · 无 bash/write\n只读查证 + 进程池控制"]
    W["执行者: Execution Worker (1..N)\n独立 Pi 1.11.0 RPC 子进程 · 零记账\n专注探测、利用与验证"]
    SUB["局部委派: Depth=1 Subagent\nscout / reverser / advisor\n物理不可再派生"]

    LEAD <-->|"派工 / 等事件 / 纠偏 / 止损"| L0
    L0 <-->|"Pi RPC: prompt / steer / abort"| W
    W -.局部同步委派.-> SUB
```

- **Execution Worker（执行者）**：只做探测、利用与验证，**零记账**（绝不持有任何写图谱或写看板工具）。
- **Lead（编排者）**：无 Shell 与写入权限，在整题生命周期内维持 1 条长会话，靠查阅一手文件与实时操控 Worker 池做全局决策。
- **外部验收器（唯一终态权威）**：任何模型的 `done` / `dead_end` 声明都只具备建议权；任务是否完成只以平台外部计数 `accepted_flags >= flag_count`（或 `mission` 模式经验证的实证记录）为准（取舍见 [ADR-0002](../adr/0002-worker-zero-bookkeeping-and-authority-separation.md)）。

---

## 2. 单一事实源与记忆底座（Memory & Evidence Gate）

执行与编排共享的所有持久化状态，全部由 L0 经 `ChallengeStateStore`（`src/kernel/state/state_store.ts`）**独占写入**，形成双投影单一事实源（详见 [ADR-0004](../adr/0004-single-source-of-truth-and-evidence-gate.md)）：

- **认知因果图谱（Pinwhy，`.pinwhy/events.jsonl`）**：零依赖离线事件溯源图谱（`src/vendor/pinwhy-core/`），原生承载 `goal`、`fact`、`hypothesis`、`intent`、`finding` 节点与 `derived-from` 边，并支持 `consolidateGraph()` 幂等去重；
- **结构化硬资产（`AssetRegistry`，`assets.json`）**：确定性持久化靶机 `instance_epoch` 逻辑别名、服务、端点、去噪凭据（自动剔除匿名/验证码/过期 Cookie）、已验证内网主机、单调权限递进的 `pivots` 立足点、里程碑与 Flag；
- **一手原始证据目录（`artifacts/`）**：存放 Worker 超长输出归档、运行中实时尾部日志（`live_<wid>.md`）、结束后导出的一手执行轨迹（`exec_live_<wid>.md`）与压缩图谱快照（`pinwhy_snapshot.md`）。

三条硬机制防止记忆污染或膨胀：
1. **统一证据门禁（`src/kernel/state/evidence_gate.ts`）**：任何 `type="fact"` 或声称 `confirmed` / `static-confirmed` / `dead` / `refuted` / `reproduced` 的写入，必须携带可核验的 `evidence_artifact`（经 `realpathSync` 校验落在 `challengeDir` 内且非内部控制/遥测文件的普通文件，或具体实测标记；`platform:` 直通仅信任内核作者），否则自动降级为 `hypothesis(open, suspected)`；`isFrameworkMetaNoise()` 拦截 `SIGTERM`/流截断等框架诊断文本；关停假设必须统一走 `retireHypothesis()`，严禁裸调 `patchNode` 绕过门禁（[PM-005](../postmortems/005-control-plane-semantics-and-accounting-drift.md)）。
2. **Cold-Graph 冷热分区（`src/kernel/state/snapshot_renderer.ts`）**：向 Agent 渲染紧凑图谱快照（`renderCompactSnapshot(budget)`）时，只从活跃 `intent(open/active)` 与 `finding` 沿出边上溯标记 `HOT` 节点，遇 `dead`/`refuted`/`superseded` 即止——绝不从根 `goal` 出发，避免历史冷事实挤爆预算；重开靶机换 IP/端口（含 `host:port` 与 `[ipv6]:port`）时按边界精确改写旧地址（[PM-003](../postmortems/003-epoch-ip-drift-and-cold-graph-overheating.md)）。
3. **目标进展与知识增长解耦（`src/kernel/accounting/mission_accounting.ts` + `src/kernel/state/dead_end_revival.ts`）**：严格区分 `goalScore`（仅统计当前 Epoch 的已验 Flag/里程碑/立足点/凭据/验证主机与已验证原语，显式排除未验证 `pocs` 脚本名）与 `knowledgeScore`（事实/端点），并以能力阶梯（`computeCapabilityProfile`）去重同层重复变体；死路写入强制要求结构化 `excluded_scope` / `failure_class` / `target_scope`，仅在能力阶梯真实跃迁且失败类型/实体相关时按能力层级有界复活（每层最多 3 条）。

---

## 3. 上下文是怎么组装的（Context Assembly）

在派生任何 Agent 之前，L0 先执行 ≤25s 的确定性**起始环境适配与就绪检查**（`src/strategy/preflight/`）：验证已分配网络目标的 TCP 就绪态与客观传输协议（HTTP/HTTPS 仅 1 次根路径探活、被动 TLS+SNI 握手探测、明文 TCP 与无连接 `udp://` 识别；基于已拉取首页 HTML 仅做**零猜测被动提取**同源 `<a href>` 附件与 `<script src>` 显式声明的 `SourceMap`/`//# sourceMappingURL=` 并物化至 `ro/`，绝不做任何字典/猜测路径扫描；纯黑盒目标全部不可达时返回 `ready: false` 由调度器拦截空转，白盒已物化 `ro/` 附件时降级带告警放行以免慢启动容器误杀），下载题面声明附件并经 Python `zipfile`/`tarfile` 防穿越解包器（支持 UTF-8/GBK 中文文件名容错、加密压缩包非交互静态标注、符号链接/硬链接与累计字节炸弹拦截，覆盖 `.zip`/`.tar.gz`/`.tar.xz`/`.xz`/`.7z`/`.rar`）物化入只读目录 `ro/`；同时由 `capabilities.ts` 以 `config/tools.yaml` 为单一事实源，在进程级实测本机可用 CLI、多版本 Python 解释器库差集（默认 `python3`、免 sudo `~/.local/share/fruit-tools/venv` 与 `python3.14`~`python3.11`）及唯一保留的无头浏览器助手 `browse.py`（遵循 Verified-or-Hidden：实测拦截 Foundry `chisel` / Python `httpx` CLI 等同名冲突或缺失运行时的假可用工具；纯静态无网络目标时自动省略无头浏览器与 `network_only` 工具，按当前域与 Tier 1 优先排序防截断），复用 `inferDomain` 并将静态二进制/逆向工程（`reverse` → `src/skills/reverse.md`）与远程二进制漏洞利用（`binary_pwn` → `src/skills/binary_pwn.md`）解耦，无强客观信号时保持中性默认域 `general`（绝不盲目默认 `web` 误灌 Web SOP 或隐藏其他领域工具），生成 ≤1.8KB 纯客观环境简报。

随后各角色按「**静态前缀不变（保护 Prefix Cache）+ 按需装配动态载荷**」构造上下文：

### Team Lead 的上下文（`src/strategy/team.ts` + `src/strategy/pacing.ts` / `mission_prompt.ts`）
- **静态前缀**：领域中性的 `TEAM_LEAD_SYSTEM_PROMPT`（或 Mission 模式 `MISSION_TEAM_LEAD_SYSTEM_PROMPT`）+ 静态 1 行渐进披露参考卡片索引（`src/skills/*.md` 按需只读查阅，不再按正则猜桶强灌单一 SOP；仅人工显式 `--domain` 覆盖时主动注入，见 [ADR-0015](../adr/0015-domain-neutral-prompt-and-progressive-playbooks.md)）+ 固定原生执行工具与 6 个团队协作工具（`team_spawn` / `team_fork` / `team_message` / `team_wait` / `team_close` / `team_tasks`）。
- **初始 User 消息**：题目/任务目标 + 外部验收计数 + 热池容量 + Preflight 简报（按物理现实全量通告本机已装可用工具，不按单桶隐藏）+ `buildChallengeFileIndex(..., { workerView })` **客观文件索引**（按 `workerDir` 对齐相对路径、大小与行数，不灌正文）。

### Teammate / Execution Worker 的上下文（`src/strategy/pacing.ts` + `src/kernel/collab/collab_context.ts`）
- **静态前缀**：领域中性的 `BASE_SYSTEM_PROMPT`（或 Mission 提示词）+ 静态 1 行 `src/skills/*.md` 按需索引（绝不含动态时间/状态）+ 固定工具 Schema（`read_only=true` 调研队友物理裁剪为 `read/grep/find/ls + send_message`）。
- **初始 User 消息按协作模式区分**：
  - **`clean`（独立探索 / 零偏见审计）**：注入目标头、`roDir`、独占 `workerDir`（只读成员标注只读范围）、Preflight 简报、任务目标、`boundaries` 与最多 6 份 `focus_files` 切片；通过**空白上下文 + 单线向 Lead 汇报 + 不主动灌入 `.pinwhy/` 假说**实现认知去锚定，同时依赖统一的 Layer 1 内部文件边界（封锁 `.control/`、`.pinwhy/`、`mailbox.jsonl`、`trace.jsonl`、`llm_proxy.jsonl`、`.pi-sessions/`）与 Layer 2 并发写隔离（仅可写自身 `workerDir`），**放开对工作区内非内部客观文件（如 Lead 反编译产物 `workers/<lead>/main.asm`）的只读访问**（见 [ADR-0016](../adr/0016-orthogonal-isolation-without-clean-read-jail.md)）。
  - **`team`（协作联调 / `team_fork` 分叉）**：在共享只读 `ro/` 与客观基础设施基础上挂载可见团队花名册与共享 DAG 任务板；通过 `team_fork` 拉起的分支直接经 Pi 原生 `--fork` 继承已闭环历史会话。
- **Pass 间交接卡与反锚定指针（`artifacts/lead_handoff.md`，见 [ADR-0018](../adr/0018-objective-pass2-artifact-handoff.md)）**：Pass 1 结束未通关时，L0 消费 `warmConclude` 产出的 `artifact_refs`（经安全校验入账 `assets.json`）并确定性落盘 `artifacts/lead_handoff.md`（保留完整文件 `ref:` 指针与可复用产物清单）；Pass 2 首轮执行「有差别继承 + 反锚定去内联」——仅默认内联已验证 `fact`、有效凭据/客观基建、确认死胡同与 ≤10 条客观可复用产物相对路径（不内联 Pass 1 失败长叙事），并将 `lead_handoff.md`（新 Epoch 自动规范化旧容器 IP）作为 1 行按需只读指针挂载。
- **无损切片指针（`src/kernel/state/evidence_index.ts`）**：`focus_files` 与信箱 `attachments` 统一经 `judgeReadFileRef()` 解析精确行切片，未标行号的 `exec_*.md` / `live_*.md` / `*.log` / `*.jsonl` 默认挂载**尾部 100 行**（避免头部截断丢掉关键结论）。

### Depth=1 Subagent 的上下文（`src/kernel/collab/delegation.ts`）
- `scout` / `reverser`：独立 `PiRpcWorker`（`isSubagent=true`，物理剥离 `delegate` 与 `codemode`），按 `clean`/`shared_facts` + `boundaries` + 最多 6 份 `focus_paths`（文本合计 ≤4KB，`realpathSync` 防穿越且 `clean` 模式物理封锁 `workers/` 与 `.pinwhy/`）组装；`chain` 模式将前步摘要注入 `{previous}`。
- `advisor`：无工具单次直连强模型，支持 `focus_paths` 携带最多 3 张 ≤2MB 图片做多模态分析（失败自动纯文本降级）。

---

## 4. 工具面与消息流转管道（Tool Surface & Message Pipeline）

### 后训练对齐的极简工具面
Execution Worker 保留 Pi 原生 7 工具（`read`/`write`/`edit`/`bash`/`grep`/`find`/`ls`，其中 `bash` 由 `src/kernel/runtime/bg_jobs.ts` 原位增强为**非破坏性前台转后台 + 反应式唤醒**模型：默认前台等待 45s / 上限 180s 超时自动无缝转入后台并同步落盘 `bg_jobs/bg_<N>.log`，仅显式 `<30s` 短探活超时强杀，支持 `background=true` 立即后台启动，默认无武断 600s TTL 斩杀线；当 Agent 在后台作业运行期暂停等待时，由 Pi 原生 `agent_before_settle` 零 Token 静默等待并在作业退出瞬间原地唤醒，同时经 `peek=1` 零副作用心跳确保绝不阻塞 `warmConclude`、`abort` 或队友消息，见 [ADR-0017](../adr/0017-non-destructive-bash-backgrounding.md) 与 [ADR-0019](../adr/0019-reactive-bg-wakeup-model-profiles-and-fork-cache.md)），仅叠加：
- 单一多路复用 `pty`（`open`/`send`/`read`/`close`/`list`，宽终端 `-x 220 -J` 防折行，支持 `control_key` 白名单控制键 `C-c`/`C-d`/`Escape` 等与 `no_enter` 无换行发送；`scope="shared"` 隧道跨 Worker 保活，仅在全题 `/close` 时由 `killSharedPtyServer` 回收）；
- 目标验收工具：`submit_flag`（Benchmark 模式）或 `record_finding`（`mission` 自主评估模式，彻底剥离 Flag 语义）；
- 顶层专属 `delegate`（Depth=1 同步委派）与可选 Pi 内置 QuickJS `codemode`。

### 消息组装与单条 `tool_result` 的 5 环加工链
- **Lead 会话**：非流式 OpenAI Chat Completions（`system → user → assistant(tool_calls) → tool(JSON)`），多轮原样回传 `reasoning_content` 兼容思考模型；单轮最多执行 8 个并行工具调用；若未调工具吐纯文本且仍有活 Worker（或尚未派生任何 Worker），L0 注入纠正 `user` 消息防早停。
- **Worker 会话**：L0 与 Pi 1.11.0 经 stdin/stdout 字节级 LF（`0x0a`）JSONL RPC 通信（`prompt` / `steer` / `abort` / `agent_settled`）；关闭期校验 stdin 可写并挂载 `stdin.on("error")` 杜绝并发中止触发 `ERR_STREAM_WRITE_AFTER_END`。运行中热纠偏 `steer_worker` 将 `[LEAD LIVE STEER]` + 指令 + `attach_files` 切片直接注入在途会话。
- **5 环扩展管道（加载顺序锁死在 `src/kernel/runtime/pi_runner.ts`，绝不可调换，参见 [PM-001](../postmortems/001-extension-pipeline-order-and-token-isolation.md)）**：

```mermaid
flowchart LR
    RAW["工具原始输出"]
    --> E1["1. pty_tool\n宽终端回显"]
    --> E2["2. flag-sniffer / finding-recorder\n最先见未截断原文\n解码提旗/资产 (跳过静态 read)"]
    --> E3["3. output-and-pacing\n顶层长 sleep/停滞轮询守卫\n去 ANSI/CR -> 裁剪归档/HTML骨架\n尾部追加 [Budget] & [TEAM SYNC]"]
    --> E4["4. doom-loop-breaker\n纯物理逐字死循环熔断\n连续 4x 同命令+同输出才介入\n零正则/进展猜测"]
    --> E5["5. env-and-scope-guard\n执行前拦安全边界 + 进程隔离兜底 + 非破坏性后台 bash\n接管 project_trust / 原生同会话压缩(预裁剪+重注+熔断)\n输出最末包 <untrusted_tool_output> + 可信尾注 [BG JOB DONE]"]
```

> 动态预算（`[Budget: XmYs left | Ctx: Ak/Bk | Flags: C/T]`）与经门禁校验的增量团队广播（`[TEAM SYNC]`）**只在第 3 环追加到 `tool_result` 尾部**，确保静态 System Prompt 与历史前缀零字节变化。

---

## 5. 上下文是怎么压缩的（四级压缩与缓存保活）

`env-and-scope-guard` 在第 5 环深度接管 Pi 1.11.0 原生 `session_before_compact` / `session_compact`，与 L1 归档整形及 L2 代理粘性掩码组成**无半路硬杀的四级缓存友好压缩体系**（取舍见 [ADR-0003](../adr/0003-prefix-cache-first-and-four-tier-compression.md) 与 [ADR-0014](../adr/0014-native-in-session-compaction-over-mid-turn-abort.md)）：

| 压缩级别 | 触发条件与实现 | 具体策略 | 为什么不伤效果 / 缓存 |
| :--- | :--- | :--- | :--- |
| **L1 · 单条输出级** | `> 16KB` 或 `> 300` 行（`output-and-pacing.ts`） | 先剥离上游可信 L0 通知（`[FLAG ACCEPTED]` 等），跳过 L0 控制面工具（`team_*`/`delegate` 等）；其余超大输出完整落盘 `artifacts/<wid>/step_XXXX_<tool>.log`（超 50KB 优先复制 Pi `fullOutputPath`），正文缩为「头 80 + 尾 140 行 + 归档指针」（单行按头尾 6000 字符切片防翻倍；HTML 提炼语义骨架），并无损保留 `image` 等非文本块。 | 保留中等体量源码、原生多模态图像、收旗通知与 `team_wait` 分页报告完整性，同时超大输出零丢失随时可 `read`/`grep`。 |
| **L2 · 会话内历史级** | `prompt_tokens` 越过动态水位 `W` 后按真台阶递增（`computeNextMaskThreshold`: `step = clamp(0.5×W, min(W, 40k), 120k)`，`llm_proxy.ts` **粘性水位线观测掩码**） | 单调推进 `(lastWatermark, cutIndex)` 至倒数第 8 条（Execution Worker）或倒数第 6 条（Lead 长会话）`tool` 消息前；将 `cutIndex` 前 `>= 600` 字符的旧 `tool` 消息折为 `[masked-observation: N chars omitted; ...]`（Worker 保留 Flag/UID/私钥/`[TEAM SYNC]`；Lead 仅强制豁免 `[FLAG ACCEPTED]`/`[SYSTEM]` 并保留无损 `[Ref: path:start-end]` 切片句柄）；**`team_fork` 子队友注册时直接继承父会话的 `(cutIndex, lastWatermark)`**，首轮即字节级对齐父会话掩码前缀吃满 KV-Cache（见 [ADR-0019](../adr/0019-reactive-bg-wakeup-model-profiles-and-fork-cache.md)）。 | 两台阶间所有轮次**绝对复用同一 `cutIndex`**（即使掩码后未降回 `W` 以下也不会每轮滚动前推），前缀哈希稳定不破 KV-Cache；完整保留全部 `assistant` 推理链与最近工具原文，大幅推迟 L3 触发。 |
| **L3 · 原生同会话压缩级** | 自然回合边界越过目标水位（由 `pi_runner.ts` 写入隔离 `settings.json` 的 `reserveTokens` 映射 `contextResetTokens`：1M→650k、262k→204k、128k→102k）或意外溢出自愈（`compaction_policy.ts` + `env-and-scope-guard.ts`） | **绝不半空中 `worker.abort()` 硬杀**：压缩前先对旧 `toolResult` 做确定性预折叠封顶（保留 `[Ref: ...]` 指针防摘要调用溢出）→ 注入安全领域结构化增量摘要指令（`x-fruit-compaction: 1` 绕过 L2 掩码且不污染水位）→ 保留最近 `6k–32k` 原文尾窗 → 从 L0 `GET /internal/compaction-state` 幂等重注实时客观态（靶机/凭据/活 PTY/Team Lead 热池与任务板）→ 写入一等 `CompactionEntry` 后通知 L0 清零 L2 旧水位；仅当连续失败 2 次或达 8 次上限触发熔断器时才降级应急换段。 | Lead 与 Teammate 均在**同一活进程内无缝跨越上下文天花板**，保留近期正在调试的完整原文现场与全部活跃队友感知，压缩后新前缀立刻重建 95%+ KV-Cache，且完全兼容 `--fork`。 |
| **L4 · 跨 Agent 交接级** | 轨迹导出与 Lead 查阅/派工（`evidence_index.ts`） | 运行中仅 O(1) 尾读最近 6 步至 `artifacts/live_<wid>.md`；结束导出 `exec_live_<wid>.md`；Lead 单次 `read_file` 上限 200 行，`focus_files`/`attach_files` 仅挂载精确行切片或尾 100 行。 | 避免整份历史轨迹二次灌入新 Worker 上下文。 |

---

## 6. Agent 协作循环与双轨调度

### 题内团队协作（默认 `--orchestration team` Collab V2 见 [agent-collaboration.md](agent-collaboration.md) 与 [ADR-0008](../adr/0008-collab-v2-full-capability-lead-warm-pool-and-native-fork.md)；旧版 V1 `lead` 已退役）

- **Collab V2 核心流**：全能型 Pi Lead 亲手处理单链与快检；多面/多假设时经 `team_spawn`（支持 `mode="clean", read_only=true` 物理只读并行调研，两阶段 `Promise.all` 真并发启动）或 `team_fork(source="self")`（支持单分支与 `branches: [...]` 批量并行分叉）原地分叉热保活队友；`promptAndWait` 动态追踪单一 `getDeadlineMs` 截止源且 `maxTurns` 前 1 轮软收尾、唤醒自动追加额度；队友完成后进入零成本 `idle` 态并直报 4 锚点结果，Lead 增量先验后信并通过 `team_message` 原地追问；后台长跑期间由心跳感知反应式 `AUTO-WAKE` 零 Token 静默等待。
- **统一内核与专用形态**：
  - 单任务完整执行闭环沉淀为平台无关的 **`TaskSessionEngine`（`src/kernel/runtime/task_session.ts`）+ `ArenaAdapter`（`src/kernel/core/arena_adapter.ts`）**，统一托管 `team` / `deep` / `waves` 三类编排，并支持外部提前切题中止（`externalAbortSignal`）与实时指令注入（`onCollabHooksReady`）；
  - **赛事平台接入层（`src/arenas/`，[ADR-0023](../adr/0023-pluggable-arena-adapter-registry.md) · [Arena Adapters Guide](../guides/arena-adapters.md)）**：`ArenaAdapter` 仅保留平台无关契约；具体赛事实现与选择/凭据解析集中在 `src/arenas/registry.ts`（`--arena` > `FRUIT_ARENA` > `FRUIT_ARENA_MODULE` > 默认 `tsecbench`；`FRUIT_ARENA_BASE_URL` / `FRUIT_ARENA_TOKEN` 通用回退）。接入新比赛可外挂一个 `.mjs` 适配器模块（导出 `createArenaAdapter(ctx)` 或 `ArenaAdapter` 对象）或用 `registerArenaAdapter` 注册内置适配器，内核与策略零改动；`mission` 本地静态目标经 `src/arenas/static.ts` 适配。
  - `--orchestration deep`（长程连续模式，`src/strategy/deep.ts`）：单主控 `PiRpcWorker` 直接持有完整执行工具与 650k/1M 连续上下文（启用原生 `delegate` single/parallel/chain，关闭粗粒度 `stall_reset` 强杀），触达 650k 窗口时温热交接续航，Pass 2 执行纯净无偏见视角重置；
  - `--orchestration waves`（`src/kernel/runtime/wave_runner.ts`）保留为经典批处理模式（`Stage 1 → 温热 Conclude → 文件探索型 Judge Reasoner → Parallel Waves`）；
  - `mission` 复用同一 `TaskSessionEngine` 脱离评测平台独立运行，原生支持 `--orchestration <team|deep|waves>`（默认 `team`）并诚实报告 `completed_no_findings`；`ask` 提供零工具纯只读侧问通道（上下文裹 `<untrusted_workspace_context>`）。

### 跨题双轨调度与幂等生命周期（`scheduler.ts` + `task_session.ts` + `lifecycle.ts`）
- **Pass 1 / Pass 2 双轨**：最多占 `maxConcurrency` 个容器槽；单旗题遇阻且仍有未开始题目排队时 Park 让槽，**多旗题（`flag_count > 1`）绝不中途 `/close`** 并随进展动态续命；Pass 2 对未拿齐 Flag 题目复攻，配置 `FRUIT_SNIPER_MODELS` 时自动强制路由跨家族 Sniper 模型池。
- **诚实单窗预算与客观补偿（`attempt_control.ts` + `task_session.ts`）**：单旗/常规任务严格按显式单次预算窗口运行，不基于正则里程碑做隐式续命或机械 `stall_reset` 强杀；仅保留**宿主机休眠时钟跳变补偿（`compensateWallClockJump`）**与**多旗题外部平台真实 Flag 验收后的时间窗顺延（`extendMultiFlagDeadline`）**，受全局 `totalBudgetSec` 约束；进展评估交由 Agent 自主判断与稀疏语义 Critic 静默门控（见 [ADR-0013](../adr/0013-honest-budget-window-and-semantic-critic-gate.md)）。
- **四层生命周期与三维正交终态**：`Run → Mission/Challenge → Attempt → Worker`；每个 Attempt 独立记录 `ExecutionState × TerminationReason × ObjectiveResult`（区分策略停止 `strategy_stop` 与外部 `cancelled`）；资源由单点幂等 `AttemptLease` 统一托管，远端 `/close` 失败绝不伪装成 `confirmed`。资源归属判断与跨运行隔离见 [ADR-0009](../adr/0009-ownership-and-accounting.md)（历史 `runs/` 中的旧 `progress_end_class` 字段仅保留只读离线兼容，不改变外部验收裁决）。

---

## 7. L0 本地代理、流式护栏与三层安全边界

所有 Agent 的模型请求统一经本地 `http://127.0.0.1:<proxyPort>/v1` 转发（`llm_proxy.ts` + `sse_bridge.ts` + `stream_guards.ts`，取舍见 [ADR-0005](../adr/0005-three-layer-scope-policy-and-clean-room.md) 与 [ADR-0007](../adr/0007-local-llm-proxy-stream-guards-and-accounting.md)）：

- **多角色路由、认证绑定与首字节前无损 Failover（`llm_proxy.ts` + `proxy_helpers.ts`）**：`/v1/*` 严格白名单仅放行 `POST /v1/chat/completions`（生产入口开启 `requireV1Auth`，已注册 `workerToken` 密码学绑定真实身份防止伪造 `x-fruit-worker-id` 毒化上下文水位）；按 `x-fruit-role`（Lead 与 Reasoner 共走 `reasoner` 路由，Lead 携带每槽唯一 `s<slot>-p<pass>-lead` 并由 `registerChallengeLog` 绑定题级日志防多槽串题）与 `x-fruit-lane-index` 透明路由主模型（双 Key 轮询）、Planner/Advisor、跨家族 Sniper、独立视觉通道（`/internal/vision`，强验真实图像魔数与单次 fd 读取）与 Hosted `.tsecbench.gw` 降级；`sse_bridge.ts` 延迟写出 HTTP 响应头至首个真实内容分片到达（暂存开场 `role`-only 空帧），遇 `401/402/429/5xx` 或 Header/流静默超时自动无损切 Fallback，且流中异常断开绝不冲刷半截 `tool_calls`。
- **四道确定性流式护栏**：① Keepalive 感知静默超时（`: keepalive` 不重置计时器）；② `ReasoningLoopGuard`（思考复读熔断）与 `RunawayToolInputGuard`（参数脱缰熔断）；③ 按请求内声明 `tools` Schema 确定性自愈工具名/参数别名与标量类型（`Object.create(null)` + `Object.hasOwn` 彻底防御原型链污染），并在纯文本收尾时还原泄漏的 DeepSeek DSML / Qwen `<tool_call>`；④ 调度层叠加 `isAnnouncedNextStep()` 自动续推口头预告早停（[PM-004](../postmortems/004-premature-conclude-and-false-doom-loops.md)）。
- **物理密钥洁净室、规范主机校验与三层安全边界（`scope_policy.ts` + `host_canonical.ts` + `scope_cross_run.ts` + `offline_guard.ts`）**：真实密钥仅留 L0 内存，子进程经 `stripSensitiveEnv` + `BashSpawnHook` 双重剥离并随 POSIX 独立进程组（`detached: true` + `-pid` 清理）回收孙进程；Worker 凭据外置在 `challengeDir/.control/<wid>.json`（`0700`），所有 `/internal/*` IPC 强验随机 `x-fruit-worker-token`；`host_canonical.ts` 统一规范化 IPv4-mapped IPv6（`[::ffff:127.0.0.1]`/`[::ffff:7f00:1]`）、八进制/十六进制/整数变形 IPv4、尾根域点与 `*.localhost`；`offline_guard.ts` 对外联目标执行 DNS Pinning 杜绝重绑定。作用域分三层 Fail-Closed：
  - **Layer 1 `runtime_baseline`（永不可关）**：L0 代理端口、控制面密钥变量名、`.control/`（含 `lstatSync + readlinkSync` 悬空软链逐跳解析）、云元数据端点（含 AWS IPv6 IMDS `fd00:ec2::254`）与本机代理 Fake-IP（`198.18.0.0/15`）；放行非代理高位回环端口供隧道/OOB 使用；封锁跨 run / 跨挑战目录（含复合 `cd ../..` 子句追踪）与 `/proc/(<pid>|self|thread-self)/(cwd|root|environ|cmdline|fd)` 旁路，并在文件工具与 `bash`/`pty` 上统一阻断 `challengeDir` 外的宿主机 `$HOME` 越界读写（只读工具放行 Fruit 自带 `src/tools/` 与按需参考卡片 `src/skills/`）、阻断读取框架内部文件（`.control/`/`.pinwhy/`/`mailbox.jsonl`/`trace.jsonl`/`llm_proxy.jsonl`/`.pi-sessions/`/`.pi-agent/`），以及对 `ro/`、`assets.json` 与兄弟 `workers/<other>/` / `artifacts/` 的并发写保护（`isPeerWorkerWritePath`）；
  - **Layer 2 `env_constraint`（默认全开）**：平台 API（`/api/v1/ranges`、`.tsecbench.gw`）、宿主机管理端口（`2375`/`2376`/`6443`/`10250`）与私网默认网桥网关（`.1`/`.254`；仅在显式客户端 IP 伪造头中的无端口私网 IP 上豁免误杀，不豁免 Layer 1/3）；
  - **Layer 3 `authorization_policy`（Deny Overrides）**：`extraForbidden`（含邻槽 IP）永远优先于 `allowedHosts`；`clean` 模式额外物理封锁兄弟 `workers/<other>` 与 `.pinwhy/`。

---

## 8. 源头自观测与已知演进边界

- **源头确定性遥测与零 OOM 流式扫描（`jsonl_stream.ts` + `report.ts` + `diagnostics.ts`）**：`evidence_index`、`diagnostics`、`report`、`runtime_health` 与 `delegation` 统一复用 `jsonl_stream.ts` 的 128KB 分块流式扫描与有界行读取（辅以 `(mtimeMs, size)` 增量缓存），彻底消除大 Trace 导致的事件循环卡顿或 OOM；`llm_proxy.jsonl` 原样记录 `finish_reason`/`pass`/`cached_tokens`/`guards`，`events.jsonl` 持久化结构化控制面事件（含 `progress` 快照/续期与 `attempt_end` 终态进展分类）；在线与离线同源统计 **Active / Wall / Queue** 三时间并生成 `Harness Diagnostics` 参数体检表（含 progress 续期与 `APPROACHING`/`STALLED` 复盘统计）与 `effective_profile` 快照（完整契约见 [Reference](../reference/configuration-and-cli.md)）。
- **当前架构已知演进边界**：
  1. Lead 已具备按目标规模与进展动态缩放的轮次/派工预算、空闲池读节奏软门禁、L2 无损指针掩码与 `lead_handoff.md` + 快照首轮内联，但跨 Pass 容器重置后仍需重建靶机内网隧道；
  2. Worker 间零直连是有意取舍，未来若尝试强协同须用消融实验证明收益高于群体思维成本；
  3. 如何进一步自动验证多 Worker 碎片线索的跨假设合流质量，仍是持续迭代重点。
