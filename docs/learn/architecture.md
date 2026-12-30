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

执行与编排共享的所有持久化状态，全部由 L0 经 `ChallengeStateStore`（`src/kernel/state_store.ts`）**独占写入**，形成双投影单一事实源（详见 [ADR-0004](../adr/0004-single-source-of-truth-and-evidence-gate.md)）：

- **认知因果图谱（Pinwhy，`.pinwhy/events.jsonl`）**：零依赖离线事件溯源图谱（`vendor/pinwhy-core/`），原生承载 `goal`、`fact`、`hypothesis`、`intent`、`finding` 节点与 `derived-from` 边，并支持 `consolidateGraph()` 幂等去重；
- **结构化硬资产（`AssetRegistry`，`assets.json`）**：确定性持久化靶机 `instance_epoch` 逻辑别名、服务、端点、去噪凭据（自动剔除匿名/验证码/过期 Cookie）、已验证内网主机、单调权限递进的 `pivots` 立足点、里程碑与 Flag；
- **一手原始证据目录（`artifacts/`）**：存放 Worker 超长输出归档、运行中实时尾部日志（`live_<wid>.md`）、结束后导出的一手执行轨迹（`exec_live_<wid>.md`）与压缩图谱快照（`pinwhy_snapshot.md`）。

三条硬机制防止记忆污染或膨胀：
1. **统一证据门禁（`src/kernel/evidence_gate.ts`）**：任何 `type="fact"` 或声称 `confirmed` / `static-confirmed` / `dead` / `refuted` / `reproduced` 的写入，必须携带可核验的 `evidence_artifact`（经 `realpathSync` 校验落在 `challengeDir` 内且非内部控制/遥测文件的普通文件，或具体实测标记；`platform:` 直通仅信任内核作者），否则自动降级为 `hypothesis(open, suspected)`；`isFrameworkMetaNoise()` 拦截 `SIGTERM`/流截断等框架诊断文本；关停假设必须统一走 `retireHypothesis()`，严禁裸调 `patchNode` 绕过门禁（[PM-005](../postmortems/005-control-plane-semantics-and-accounting-drift.md)）。
2. **Cold-Graph 冷热分区（`src/kernel/snapshot_renderer.ts`）**：向 Agent 渲染紧凑图谱快照（`renderCompactSnapshot(budget)`）时，只从活跃 `intent(open/active)` 与 `finding` 沿出边上溯标记 `HOT` 节点，遇 `dead`/`refuted`/`superseded` 即止——绝不从根 `goal` 出发，避免历史冷事实挤爆预算；重开靶机换 IP/端口（含 `host:port` 与 `[ipv6]:port`）时按边界精确改写旧地址（[PM-003](../postmortems/003-epoch-ip-drift-and-cold-graph-overheating.md)）。
3. **目标进展与知识增长解耦（`src/kernel/mission_accounting.ts` + `src/kernel/dead_end_revival.ts`）**：严格区分 `goalScore`（仅统计当前 Epoch 的已验 Flag/里程碑/立足点/凭据/验证主机与已验证原语，显式排除未验证 `pocs` 脚本名）与 `knowledgeScore`（事实/端点），并以能力阶梯（`computeCapabilityProfile`）去重同层重复变体；死路写入强制要求结构化 `excluded_scope` / `failure_class` / `target_scope`，仅在能力阶梯真实跃迁且失败类型/实体相关时按能力层级有界复活（每层最多 3 条）。

---

## 3. 上下文是怎么组装的（Context Assembly）

在派生任何 Agent 之前，L0 先执行 ≤25s 的确定性**起始环境适配与就绪检查**（`src/strategy/preflight/`）：验证已分配网络目标的 TCP 就绪态与客观传输协议（HTTP/HTTPS 仅 1 次根路径探活、被动 TLS+SNI 握手探测、明文 TCP 与无连接 `udp://` 识别，**不做硬编码路径/SourceMap 扫描**；纯黑盒目标全部不可达时返回 `ready: false` 由调度器拦截空转，白盒已物化 `ro/` 附件时降级带告警放行以免慢启动容器误杀），下载题面声明附件并经 Python `zipfile`/`tarfile` 防穿越解包器（支持 UTF-8/GBK 中文文件名容错、加密压缩包非交互静态标注、符号链接/硬链接与累计字节炸弹拦截，覆盖 `.zip`/`.tar.gz`/`.tar.xz`/`.xz`/`.7z`/`.rar`）物化入只读目录 `ro/`；同时由 `capabilities.ts` 在进程级实测本机可用 CLI、Python 库与微传感器（`oob.py`/`httpdiff.py`/`browse.py`），复用 `inferDomain` 并在无强客观信号时保持中性默认域 `general`（绝不盲目默认 `web` 误灌 Web SOP 或隐藏其他领域工具），生成 ≤1.8KB 纯客观环境简报。

随后各角色按「**静态前缀不变（保护 Prefix Cache）+ 按需装配动态载荷**」构造上下文：

### Lead 的上下文（`src/strategy/lead.ts`）
- **静态前缀**：`LEAD_SYSTEM_PROMPT` + 固定 8 工具 Schema（`list_dir` / `read_file` / `grep_files` / `spawn_workers` / `wait_events` / `steer_worker` / `stop_worker` / `finish_session`）。
- **初始 User 消息**：题目描述 + 外部验收计数 + 池容量/剩余时间 + Preflight 简报 + `buildChallengeFileIndex(..., { workerView })` **客观文件索引**（按 `workerDir` 对齐 `../../ro/`、`../../artifacts/`、`../../assets.json` 等相对路径、大小与行数，不灌正文，由 Lead 按需调用 `read` / `grep` 查阅）。

### Execution Worker 的上下文（`src/strategy/pacing.ts` + `src/kernel/worker_pool.ts`）
- **静态前缀**：`BASE_SYSTEM_PROMPT` + 领域方法论 `skills/<domain>.md`（硬限 `<= 1536` 字节，绝不含动态时间/状态）+ 固定工具 Schema。启动 Pi 时强传 `--no-session --no-skills --no-prompt-templates --no-context-files --no-extensions` 锁定洁净前缀。
- **初始 User 消息按 `context_mode` 三分**：
  - **`clean`（独立探索默认）**：注入目标头、`roDir`、独占 `workerDir`、Preflight 简报、任务目标、`boundaries` 与最多 6 份 `focus_files` 切片；**刻意不挂载 Pinwhy 主观图谱**并开启 `isolatePeerWorkers: true` 物理拦截兄弟 `workers/<other>` 与 `.pinwhy/`，但解耦透传当前 Epoch 的**客观基础设施**（已验有效凭据、立足点与共享 PTY 隧道名），实现零认知偏见 + 零重复登录/重搭隧道。
  - **`assets_only`（去锚定中间态）**：仅挂载客观硬资产、最高能力前沿、阻塞异常（`blocking_anomalies`）与带 `excluded_scope` 的已试手段，剔除低价值端点与泛化死路叙事。
  - **`shared_facts`（接力利用/多旗横移）**：额外挂载 `store.renderCompactSnapshot(2800)`（由第 2 节 Cold-Graph 渲染的已确认事实与硬资产快照）。
- **Pass 间交接卡（`artifacts/lead_handoff.md`）**：Pass 1 结束未通关时，L0 确定性落盘已派 Worker 回执精华、全局覆盖账本与 Lead 结语（`team` 模式同样落盘）；`lead` 与 `team` 的 Pass 2 首轮都自动挂载该交接卡，`team` 还执行“有差别继承”——保留已验证 `fact`、有效凭据/客观基建与死胡同清单，只隔离未验证 `hypothesis` 与主观叙事。
- **无损切片指针（`src/kernel/evidence_index.ts`）**：`read_file` 返回头自动带 `[Ref: <relPath>:<start>-<end>]`；`focus_files` 与 `attach_files` 统一经 `judgeReadFileRef()` 解析精确行切片，未标行号的 `exec_*.md` / `live_*.md` / `*.log` / `*.jsonl` 默认挂载**尾部 100 行**（避免头部截断丢掉关键结论）。

### Depth=1 Subagent 的上下文（`src/kernel/delegation.ts`）
- `scout` / `reverser`：独立 `PiRpcWorker`（`isSubagent=true`，物理剥离 `delegate` 与 `codemode`），按 `clean`/`shared_facts` + `boundaries` + 最多 6 份 `focus_paths`（文本合计 ≤4KB，`realpathSync` 防穿越且 `clean` 模式物理封锁 `workers/` 与 `.pinwhy/`）组装；`chain` 模式将前步摘要注入 `{previous}`。
- `advisor`：无工具单次直连强模型，支持 `focus_paths` 携带最多 3 张 ≤2MB 图片做多模态分析（失败自动纯文本降级）。

---

## 4. 工具面与消息流转管道（Tool Surface & Message Pipeline）

### 后训练对齐的极简工具面
Execution Worker 保留 Pi 原生 7 工具（`read`/`write`/`edit`/`bash`/`grep`/`find`/`ls`），仅叠加：
- 单一多路复用 `pty`（`start`/`send`/`read`/`list`/`kill`，宽终端 `-x 220 -J` 防折行；`scope="shared"` 隧道跨 Worker 保活，仅在全题 `/close` 时由 `killSharedPtyServer` 回收）；
- 目标验收工具：`submit_flag`（Benchmark 模式）或 `record_finding`（`mission` 自主评估模式，彻底剥离 Flag 语义）；
- 顶层专属 `delegate`（Depth=1 同步委派）与可选 Pi 内置 QuickJS `codemode`。

### 消息组装与单条 `tool_result` 的 5 环加工链
- **Lead 会话**：非流式 OpenAI Chat Completions（`system → user → assistant(tool_calls) → tool(JSON)`），多轮原样回传 `reasoning_content` 兼容思考模型；单轮最多执行 8 个并行工具调用；若未调工具吐纯文本且仍有活 Worker（或尚未派生任何 Worker），L0 注入纠正 `user` 消息防早停。
- **Worker 会话**：L0 与 Pi 1.11.0 经 stdin/stdout 字节级 LF（`0x0a`）JSONL RPC 通信（`prompt` / `steer` / `abort` / `agent_settled`）；关闭期校验 stdin 可写并挂载 `stdin.on("error")` 杜绝并发中止触发 `ERR_STREAM_WRITE_AFTER_END`。运行中热纠偏 `steer_worker` 将 `[LEAD LIVE STEER]` + 指令 + `attach_files` 切片直接注入在途会话。
- **5 环扩展管道（加载顺序锁死在 `src/kernel/pi_runner.ts`，绝不可调换，参见 [PM-001](../postmortems/001-extension-pipeline-order-and-token-isolation.md)）**：

```mermaid
flowchart LR
    RAW["工具原始输出"]
    --> E1["1. pty_tool\n宽终端回显"]
    --> E2["2. flag-sniffer / finding-recorder\n最先见未截断原文\n解码提旗/里程碑 (跳过静态 read)"]
    --> E3["3. output-and-pacing\n去 ANSI/CR -> 裁剪归档/HTML骨架\n尾部追加 [Budget] & [TEAM SYNC]"]
    --> E4["4. doom-loop-breaker\n纯物理逐字死循环熔断\n连续 4x 同命令+同输出才介入\n零正则/进展猜测"]
    --> E5["5. env-and-scope-guard\n执行前拦安全边界 + 进程隔离兜底 + BashSpawnHook\n接管 project_trust / 禁内置 compact\n输出最末包 <untrusted_tool_output>"]
```

> 动态预算（`[Budget: XmYs left | Ctx: Ak/Bk | Flags: C/T]`）与经门禁校验的增量团队广播（`[TEAM SYNC]`）**只在第 3 环追加到 `tool_result` 尾部**，确保静态 System Prompt 与历史前缀零字节变化。

---

## 5. 上下文是怎么压缩的（四级压缩与缓存保活）

`env-and-scope-guard` 在第 5 环拦截 `session_before_compact` 并直接 `cancel`，**显式禁用 Pi 内置不可控摘要压缩**，改用四级确定性、缓存友好的压缩体系（取舍见 [ADR-0003](../adr/0003-prefix-cache-first-and-four-tier-compression.md)）：

| 压缩级别 | 触发条件与实现 | 具体策略 | 为什么不伤效果 / 缓存 |
| :--- | :--- | :--- | :--- |
| **L1 · 单条输出级** | `> 16KB` 或 `> 300` 行（`output-and-pacing.ts`） | 先剥离上游可信 L0 通知（`[FLAG ACCEPTED]` 等），跳过 L0 控制面工具（`team_*`/`delegate` 等）；其余超大输出完整落盘 `artifacts/<wid>/step_XXXX_<tool>.log`（超 50KB 优先复制 Pi `fullOutputPath`），正文缩为「头 80 + 尾 140 行 + 归档指针」（单行按头尾 6000 字符切片防翻倍；HTML 提炼语义骨架），并无损保留 `image` 等非文本块。 | 保留中等体量源码、原生多模态图像、收旗通知与 `team_wait` 分页报告完整性，同时超大输出零丢失随时可 `read`/`grep`。 |
| **L2 · 会话内历史级** | `prompt_tokens` 每跨 `+200k` 台阶（`llm_proxy.ts` **粘性水位线观测掩码**） | 单调推进 `(lastWatermark, cutIndex)` 至倒数第 8 条（Execution Worker）或倒数第 6 条（Lead 长会话）`tool` 消息前；将 `cutIndex` 前 `>= 600` 字符的旧 `tool` 消息折为 `[masked-observation: N chars omitted; ...]`（Worker 保留 Flag/UID/私钥/`[TEAM SYNC]`；Lead 仅强制豁免 `[FLAG ACCEPTED]`/`[SYSTEM]` 并保留无损 `[Ref: path:start-end]` 切片句柄，防止长会话被旧读切片撑爆）。 | 两台阶间所有轮次**复用同一 `cutIndex`**，前缀哈希稳定不破 KV-Cache；完整保留全部 `assistant` 推理链与最近工具原文。 |
| **L3 · 会话终结/超限级** | 达 `contextResetTokens`（默认 650k，DeepSeek 1M 窗口）、停滞或结束（`conclude.ts` + `pi_runner.ts`） | 先 `abort` + `waitForIdleAfterAbort(2500)` 等 RPC 空闲收敛；在**原会话、同 `cutIndex`、同 `tools` Schema** 上跑 1 轮温热 `warmConclude`（默认 120s / 主动止损 15s 超时，吃满缓存）提纯 JSON（失败则 `fallbackConclude` 尾扫 `trace.jsonl`）→ 经门禁入库 → 销毁进程并干净重启。 | 用「结构化验证记忆 + Clean Reset」替代无限拉长单会话；仅 `executor`/`sniper` 计入上下文阈值，防 `reasoner`/`advisor` 污染计数（[PM-002](../postmortems/002-proxy-context-pollution-and-keepalive-stalls.md)）。 |
| **L4 · 跨 Agent 交接级** | 轨迹导出与 Lead 查阅/派工（`evidence_index.ts`） | 运行中仅 O(1) 尾读最近 6 步至 `artifacts/live_<wid>.md`；结束导出 `exec_live_<wid>.md`；Lead 单次 `read_file` 上限 200 行，`focus_files`/`attach_files` 仅挂载精确行切片或尾 100 行。 | 避免整份历史轨迹二次灌入新 Worker 上下文。 |

---

## 6. Agent 协作循环与双轨调度

### 题内活协作（稳定默认 `--orchestration lead` 见 [ADR-0001](../adr/0001-live-lead-pool-over-batch-waves.md)；下一代 `--orchestration team` Collab V2 见 [agent-collaboration.md](agent-collaboration.md) 与 [ADR-0008](../adr/0008-collab-v2-full-capability-lead-warm-pool-and-native-fork.md)）

```mermaid
sequenceDiagram
    participant Lead as Lead (长会话)
    participant Pool as LiveWorkerPool (L0)
    participant W1 as Worker 1 (clean)
    participant W2 as Worker 2 (shared_facts)

    Lead->>Pool: spawn_workers(单面 1-2 个起步，多面扩至 maxLiveWorkers)
    Lead->>Pool: wait_events(mode="any", timeout_sec=60..120)
    alt 触发物理逐字死循环 (exact_loop)
        W1-->>Pool: worker_loop_alert + 刷新 artifacts/live_w1.md (最近 6 步)
        Pool-->>Lead: 早醒 + 客观运行态(turns / elapsed_sec / context_tokens / last_result_preview)
        Lead->>Pool: steer_worker(热纠偏+切片) 或 stop_worker(提前止损)
    else 完成 / 里程碑 / Flag
        W1-->>Pool: worker_finished (温热 Conclude -> exec_live_w1.md + artifact_lines)
        Pool-->>Lead: 唤醒
        Lead->>Pool: spawn_workers([W2(shared_facts, focus_files=["...:180-240"])])
    end
    Lead->>Pool: finish_session -> [AUTHORITY-GATE] 校验外部验收
```

- **四条受控协作通道**：
  1. **纵向切片派工（`Lead → Worker`）**：`spawn_workers` 指定 `context_mode`、`boundaries`、`focus_files` 与 `tier`（`fast`/`sniper`）；单题总派生上限按目标数动态缩放（`24 + (flag_count - 1) × 8`），Lead 轮次上限同步缩放（`min(280, 140 + (flag_count - 1) × 40)`，每新增验收 1 枚目标再顺延 `+30` 至硬上限 `360`）；Pass 2 首轮内联 `lead_handoff.md`（<=3.6KB）与 `Pinwhy + Assets` 精炼快照；L0 不再对 Lead 的文件查阅施加机械轮次门禁，也不再对 Worker 施加正则 `stall_reset` 强杀；
  2. **客观运行态感知 + 确定性回执（`Worker ↔ L0 ↔ Lead`）**：L0 仅向 Lead 暴露纯客观运行态（`turns`、`elapsed_sec`、`context_tokens`、`last_result_preview`、`live_trace_path`）与客观事件（`worker_finished`、`worker_loop_alert`、外部验收/凭据/立足点/里程碑），把「是否有进展、是否纠偏或止损」完全交给 Lead 自主判断；Worker 结束或 `stop_worker` 时，L0 零 LLM 成本提取结构化 **`worker_receipt`**（实测路由、独有异常 `unique_anomalies`、新建脚本、门禁入库增量），同时在 `wait_events` 中压缩历史已结束 Worker 为单行索引、附带全局 **`frontier_coverage`** 覆盖账本与 `lead_budget.idle_slots`；快照顶部为多目标任务置顶 `Accepted Objectives` 台账，同时被动 HTTP 嗅探过滤非目标外部公网域名防污染 `Discovered Endpoints`；
  3. **横向去耦合同步（`Worker ↔ Worker`）**：**刻意禁止 Worker 间直接私聊**（防信息级联与群体思维），跨 Worker 仅通过经门禁校验的 `[TEAM SYNC]` 游标广播、第 2 节共享底座与 `pty(scope="shared")` 保活隧道协作；
  4. **局部同步委派（`Worker → Depth=1 Subagent`）**：`delegate` 支持 `single` / `chain({previous})`（Waves 模式下另支持 `parallel(2..3)`；**Lead 模式下禁止 Worker 内部 `parallel` 扇出**，将横向并发统一收归 Lead 防双层并发打爆靶机），并发上限 3、单 Worker 累计上限 10，返回摘要与原始观测 Artifact 指针。
- **兼容与专用形态**：
  - 单任务完整执行闭环已沉淀为平台无关的 **`TaskSessionEngine`（`src/kernel/task_session.ts`）+ `ArenaAdapter`（`src/kernel/arena_adapter.ts`）**，统一托管 `team` / `lead` / `deep` / `waves` 四类编排，并支持外部提前切题中止（`externalAbortSignal`）与实时指令注入（`injectExternalDirective`）；
  - `--orchestration deep`（长程连续模式，`src/strategy/deep.ts`）：单主控 `PiRpcWorker` 直接持有完整执行工具与 650k/1M 连续上下文（启用原生 `delegate` single/parallel/chain，关闭粗粒度 `stall_reset` 强杀），触达 650k 窗口时温热交接续航，Pass 2 执行纯净无偏见视角重置；
  - `--orchestration waves`（`src/kernel/wave_runner.ts`）保留为经典批处理模式（`Stage 1 → 温热 Conclude → 文件探索型 Judge Reasoner → Parallel Waves`）；
  - `mission` 复用同一 `TaskSessionEngine` 脱离评测平台独立运行，原生支持 `--orchestration <team|lead|deep|waves>` 并诚实报告 `completed_no_findings`；`ask` 提供零工具纯只读侧问通道（上下文裹 `<untrusted_workspace_context>`）。

### 跨题双轨调度与幂等生命周期（`scheduler.ts` + `task_session.ts` + `lifecycle.ts`）
- **Pass 1 / Pass 2 双轨**：最多占 `maxConcurrency` 个容器槽；单旗题遇阻且仍有未开始题目排队时 Park 让槽，**多旗题（`flag_count > 1`）绝不中途 `/close`** 并随进展动态续命；Pass 2 对未拿齐 Flag 题目复攻，配置 `FRUIT_SNIPER_MODELS` 时自动强制路由跨家族 Sniper 模型池。
- **确定性进展快照与预算检查点续期（`progress_snapshot.ts` + `attempt_control.ts`）**：L0 仅从 `ChallengeStateStore` / `assets.json` / Pinwhy 节点计数增量生成 `progress_snapshot.json`（窗口 W 内的 confirmed fact、端点、凭据、pivot、里程碑、原语、refuted hypothesis 与 `lastProgressAgeSec`），不依赖任何常驻 LLM 监控。单旗题在初始预算 70% / 90% / 到期点评估续期：窗口内必须有 ≥1 个目标相关高价值增量且 `goalScore` 实际增长（纯 `knowledgeScore` 增长不触发）；reasoner `stagnant` 具一票否决权，`breakthrough` / `grant_time_extension` 无确定性证据不得单独批准；续期受单题硬上限、全局 `totalBudgetSec` 双闸与 2 次上限约束。`team` 模式通过 `evaluateBudgetCheckpoint` 接入同一套预算控制器（见 [ADR-0011](../adr/0011-deterministic-progress-snapshot-and-budget-renewal.md)）。
- **四层生命周期与三维正交终态**：`Run → Mission/Challenge → Attempt → Worker`；每个 Attempt 独立记录 `ExecutionState × TerminationReason × ObjectiveResult`（区分策略停止 `strategy_stop` 与外部 `cancelled`）；资源由单点幂等 `AttemptLease` 统一托管，远端 `/close` 失败绝不伪装成 `confirmed`。资源归属判断与跨运行隔离见 [ADR-0009](../adr/0009-ownership-and-accounting.md)。未完成的 `completed`/`timeout` 终态仅在摘要/事件追加 `last_progress_age_sec` 与 `progress_end_class`（`APPROACHING` `<300s`、`ACTIVE`、`STALLED` `>900s`）作为复盘观测，不改变外部验收裁决（ADR-0002）。

---

## 7. L0 本地代理、流式护栏与三层安全边界

所有 Agent 的模型请求统一经本地 `http://127.0.0.1:<proxyPort>/v1` 转发（`llm_proxy.ts` + `sse_bridge.ts` + `stream_guards.ts`，取舍见 [ADR-0005](../adr/0005-three-layer-scope-policy-and-clean-room.md) 与 [ADR-0007](../adr/0007-local-llm-proxy-stream-guards-and-accounting.md)）：

- **多角色路由、认证绑定与首字节前无损 Failover（`llm_proxy.ts` + `proxy_helpers.ts`）**：`/v1/*` 严格白名单仅放行 `POST /v1/chat/completions`（生产入口开启 `requireV1Auth`，已注册 `workerToken` 密码学绑定真实身份防止伪造 `x-fruit-worker-id` 毒化上下文水位）；按 `x-fruit-role`（Lead 与 Reasoner 共走 `reasoner` 路由，Lead 携带每槽唯一 `s<slot>-p<pass>-lead` 并由 `registerChallengeLog` 绑定题级日志防多槽串题）与 `x-fruit-lane-index` 透明路由主模型（双 Key 轮询）、Planner/Advisor、跨家族 Sniper、独立视觉通道（`/internal/vision`，强验真实图像魔数与单次 fd 读取）与 Hosted `.tsecbench.gw` 降级；`sse_bridge.ts` 延迟写出 HTTP 响应头至首个真实内容分片到达（暂存开场 `role`-only 空帧），遇 `401/402/429/5xx` 或 Header/流静默超时自动无损切 Fallback，且流中异常断开绝不冲刷半截 `tool_calls`。
- **四道确定性流式护栏**：① Keepalive 感知静默超时（`: keepalive` 不重置计时器）；② `ReasoningLoopGuard`（思考复读熔断）与 `RunawayToolInputGuard`（参数脱缰熔断）；③ 按请求内声明 `tools` Schema 确定性自愈工具名/参数别名与标量类型（`Object.create(null)` + `Object.hasOwn` 彻底防御原型链污染），并在纯文本收尾时还原泄漏的 DeepSeek DSML / Qwen `<tool_call>`；④ 调度层叠加 `isAnnouncedNextStep()` 自动续推口头预告早停（[PM-004](../postmortems/004-premature-conclude-and-false-doom-loops.md)）。
- **物理密钥洁净室、规范主机校验与三层安全边界（`scope_policy.ts` + `host_canonical.ts` + `scope_cross_run.ts` + `offline_guard.ts`）**：真实密钥仅留 L0 内存，子进程经 `stripSensitiveEnv` + `BashSpawnHook` 双重剥离并随 POSIX 独立进程组（`detached: true` + `-pid` 清理）回收孙进程；Worker 凭据外置在 `challengeDir/.control/<wid>.json`（`0700`），所有 `/internal/*` IPC 强验随机 `x-fruit-worker-token`；`host_canonical.ts` 统一规范化 IPv4-mapped IPv6（`[::ffff:127.0.0.1]`/`[::ffff:7f00:1]`）、八进制/十六进制/整数变形 IPv4、尾根域点与 `*.localhost`；`offline_guard.ts` 对外联目标执行 DNS Pinning 杜绝重绑定。作用域分三层 Fail-Closed：
  - **Layer 1 `runtime_baseline`（永不可关）**：L0 代理端口、控制面密钥变量名、`.control/`（含 `lstatSync + readlinkSync` 悬空软链逐跳解析）、云元数据端点（含 AWS IPv6 IMDS `fd00:ec2::254`）与本机代理 Fake-IP（`198.18.0.0/15`）；放行非代理高位回环端口供隧道/OOB 使用；封锁跨 run / 跨挑战目录（含复合 `cd ../..` 子句追踪）与 `/proc/(<pid>|self|thread-self)/(cwd|root|environ|cmdline|fd)` 旁路，并在 `write`/`edit` 上物理写保护只读输入 `ro/` 与 L0 独占状态/内部文件（`assets.json`/`.pinwhy/`/`mailbox.jsonl`/`.control/`/遥测与会话目录），全面覆盖文件工具与 `bash`/`pty`；
  - **Layer 2 `env_constraint`（默认全开）**：平台 API（`/api/v1/ranges`、`.tsecbench.gw`）、宿主机管理端口（`2375`/`2376`/`6443`/`10250`）与私网默认网桥网关（`.1`/`.254`）；
  - **Layer 3 `authorization_policy`（Deny Overrides）**：`extraForbidden`（含邻槽 IP）永远优先于 `allowedHosts`；`clean` 模式额外物理封锁兄弟 `workers/<other>` 与 `.pinwhy/`。

---

## 8. 源头自观测与已知演进边界

- **源头确定性遥测与零 OOM 流式扫描（`jsonl_stream.ts` + `report.ts` + `diagnostics.ts`）**：`evidence_index`、`diagnostics`、`report`、`runtime_health` 与 `delegation` 统一复用 `jsonl_stream.ts` 的 128KB 分块流式扫描与有界行读取（辅以 `(mtimeMs, size)` 增量缓存），彻底消除大 Trace 导致的事件循环卡顿或 OOM；`llm_proxy.jsonl` 原样记录 `finish_reason`/`pass`/`cached_tokens`/`guards`，`events.jsonl` 持久化结构化控制面事件（含 `progress` 快照/续期与 `attempt_end` 终态进展分类）；在线与离线同源统计 **Active / Wall / Queue** 三时间并生成 `Harness Diagnostics` 参数体检表（含 progress 续期与 `APPROACHING`/`STALLED` 复盘统计）与 `effective_profile` 快照（完整契约见 [Reference](../reference/configuration-and-cli.md)）。
- **当前架构已知演进边界**：
  1. Lead 已具备按目标规模与进展动态缩放的轮次/派工预算、空闲池读节奏软门禁、L2 无损指针掩码与 `lead_handoff.md` + 快照首轮内联，但跨 Pass 容器重置后仍需重建靶机内网隧道；
  2. Worker 间零直连是有意取舍，未来若尝试强协同须用消融实验证明收益高于群体思维成本；
  3. 如何进一步自动验证多 Worker 碎片线索的跨假设合流质量，仍是持续迭代重点。
