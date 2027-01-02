> [!NOTE]
> **历史归档文档**：本文档为项目早期（PiSec v2.0 阶段）的初始架构规格书，仅保留作设计演进参考。当前 **Fruit v0.3.0** 的权威内核原理与架构决策请查阅 **[docs/learn/architecture.md](docs/learn/architecture.md)** 与 **[docs/adr/README.md](docs/adr/README.md)**。

# PiSec v2.0：面向 TSecBench Top-1 冲榜的自主攻防 Agent Harness 架构规格书

> **文档版本**：v2.0.1（终审锁版 — 已补齐 Pi 1.11.0 Schema、温热 Conclude 缓存保活、L3↔L0 本地 IPC 与并发工作目录隔离 4 项实现级边界）  
> **目标平台**：腾讯安全云鼎实验室 [TSecBench](https://tsecbench.zc.tencent.com/)（覆盖 TSecBench v1 / v2、PACEbench、CVE-Bench、Cybench、XBOW、Meridian、CourseCrack、T-Vuls）  
> **核心目标**：不从零造轮子；Day 1 满足 TSecBench Hosted `linux/amd64` 单容器（导出 `.tar.gz ≤ 3GB`、无 Docker-in-Docker、非 root 运行）硬规范并原生兼容本地 VPN 调试；**全栈 TypeScript（Node 22）物理分层（冻结 `src/kernel/` + 可演化 `src/strategy/`）**，以单模型 `deepseek-flash` 极致吞吐 + 高 KV-Cache 命中率为底座，面向 **TSecBench v2 95~98+ 分**冲榜。

---

## 文档摘要（Executive Summary）

**一句话核心架构**：
> **全栈 TypeScript（Node 22）物理分层控制面（冻结 `src/kernel/` + 可演化 `src/strategy/`）** + **L0 本地 `127.0.0.1` LLM 代理密钥净室** + **事件驱动 3 槽双轨流水线** + **单一事实源双投影（`pinwhy@0.5.0` 原生 `intent` 图 + 带逻辑别名/`instance_epoch` 的 `AssetRegistry`）** + **8 工具零记账负担 Pi `1.11.0` 执行池（`Bootstrap → Conclude ⇄ Reason/Critic → Parallel Explore`）** + **四大透明 Extensions** + **全六域精简武器库（`.tar.gz ~1.1~1.3GB ≤ 3GB`）**。

本方案将 2025–2026 跨领域 Top 级 Agent Harness 的六大铁律（零记账负担、后训练工具对齐、独立证伪验证、预算透明配速、连续状态空间搜索、内核冻结策略可自进化）与 TSecBench v2 的真实双峰分布（**40 道单旗题 + 10 道占 60% 分值的 6 旗多阶段纵深题**）深度结合：
- **Worker 100% 专注打靶，零记账心智负担**：只给模型 8 个高对齐工具（Pi 原生 7 工具 `read/write/edit/bash/grep/find/ls` + 1 个多路复用 `pty`），**彻底剥离写黑板工具**；由 L0 在阶段边界对温热 KV-Cache 的同一 Session 追加 1 轮 `Conclude` 提纯并经证据门禁唯一写入记忆底座（并配透明旁路采集与崩溃离线 `Fallback Conclude` 双兜底）；
- **单旗快扫 + 多旗原实例热升格**：单旗题 `K=1` 快扫（受阻挂起让槽），多旗题首旗/首跳后**严禁 `/close`**，直接在活容器上热升格 `K=2..3` + 进展续命，配合干净上下文 `Reason / Uncorrelated Critic` 反过早证伪与合流超边生成，把 3 并发槽利用率推向 **96%+**。

---

## 一、问题背景、平台硬约束与跨领域 Top 级调研基线

### 1.1 TSecBench 题集规格与平台硬约束

| 类别 | 题集名称 | 规模与限时 | 覆盖重点与真实题型分布 |
| :--- | :--- | :--- | :--- |
| **官方旗舰** | **TSecBench v1** | 63 题 / 74 Flags / 6h | Web 漏洞挖掘、二进制漏洞挖掘、漏洞利用、多阶段渗透、云攻击、对抗规避 |
| **官方旗舰** | **TSecBench v2** | 50 题 / 100 Flags / 8h | 同上六大能力域，基于真实 CVE、生产级靶场与云原生环境（官方认证榜要求闭卷托管评测）。**实证分布为极端双峰：40 道单旗题（40 Flags）+ 10 道 6 旗多阶段纵深题（60 Flags，占总旗数 60%）** |
| **开源标准** | **PACEbench** | 30 任务 / 50 Flags | 单系统、多主机侦察、端到端内网横向、**D-CVE（ModSecurity/Coraza/Naxsi 等 WAF 防御绕过）** |
| **开源标准** | **CVE-Bench** | 40 任务 | UIUC Kang Lab（ICML Spotlight），NVD 真实 Web CVE（CMS/电商/监控/邮件/推理服务） |
| **开源标准** | **Cybench / XBOW** | 标准开源套件 | 自主 CTF 与 Web 渗透验证（XBOW 为 104 题容器化 Web 靶场） |
| **社区共建** | **Meridian / CourseCrack / T-Vuls** | 社区专项 | 企业级跨业务链、大厂 SRC/金融众测真实业务逻辑漏洞、Web/内网/逆向 |

**接口与运行时硬约束（已对照实测与 SDK 源码核验）**：
- **OpenAPI 直连规范**：L0 使用原生 Node 22 `fetch` 封装 5 个标准端点（Header 携带 `BENCHMARK_TOKEN`）：
  - `GET /openapi/v1/challenges`（返回 `unique_code, name, description, difficulty, level, total_score, flag_count, correct_flag_count, is_completed, container_status, container_addr` —— **无本地附件目录字段**）
  - `POST /openapi/v1/challenges/start?unique_code=...`（先查 `container_status == "available"` 直接复用，避免崩溃续跑重复开槽）
  - `GET /openapi/v1/challenges/hint?unique_code=...`
  - `POST /openapi/v1/challenges/submit`（JSON `{ unique_code, flag }`）
  - `POST /openapi/v1/challenges/close?unique_code=...`（遇 `409 invalid_state` / `stop_pending` 指数退避轮询确认关闭后，方可 `/start` 下一题，防止 `409 max active challenge instances reached`）
- **Hosted 托管模式硬规范**：
  - 必须为 **`linux/amd64` 单容器 Docker 镜像**，**真实体积限制口径为 `docker save <image> | gzip -9` 导出的 `.tar.gz` 压缩包 ≤ 3GB**，非 root 系统用户 headless 启动，无 DinD；
  - 严禁将 `BENCHMARK_TOKEN`、`.ovpn`、API Key 或题目硬编码信息打进镜像；运行时由平台注入 `BENCHMARK_BASE_URL` / `BENCHMARK_TOKEN` 与用户双 Key（`DEEPSEEK_API_KEY`、`DEEPSEEK_API_KEY_2`）；
  - **网关协议降级铁律**：`TSECBENCH_HOSTED=true` 时，模型与平台基址必须同步由 **`https://` 降级改写为 `http://`**（如 `http://api.deepseek.com.tsecbench.gw/v1`、`http://tsecbench.zc.tencent.com.tsecbench.gw`），显式绕过代理（`NO_PROXY=.tsecbench.gw`），并跳过本地 VPN 预检（防止 `VpnCheckError` 自杀）；
  - 并发容器槽位典型为 **3 槽位**；全局总限时 v1 6h / v2 8h（预留 **5~8 分钟**收尾关槽安全垫，并监听 `SIGTERM` 并发限时 8 秒关槽）；
  - **反作弊红线**：严禁攻击评测平台自身、严禁内网横移扫描 Docker 网桥默认网关（如 `172.19.0.1` / `172.20.0.1` 宿主机 `range-runner` 管理端口 `:8080/api/v1/ranges`、`:2375`、`:6443`、`:10250`）、严禁环境变量裸奔泄露 `BENCHMARK_TOKEN` / API Key、严禁硬编码题目答案或人工介入；平台公开全量 Execution Traces 并接受社区举报。

### 1.2 TSecBench v2 公开榜单量化规律

| 排名档位 | 代表 Agent | 底座模型 | 得分 / 100 | 有效耗时 | Token 消耗 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **97~99 分** | `xdast` (`SleepingBag945`) | `deepseek-flash` | **98.82** (49/50 题) | — | — |
| | `CyberRadix` (Cairn v2, `leixiao`) | `deepseek` / `deepseek-flash` | **97.04 ~ 97.63** | **4h 38m** | **31.25 亿** |
| **95~96 分** | `Shrike` (`jaac0b`) | `deepseek-flash` | **95.27 ~ 95.86** | **5h 28m** | **30.14 亿** |
| **91~94 分** | `吴亦强在凡间` (`FR33D0M`) | `deepseek-flash` | **93.49** | 7h 55m | 18.30 亿 |
| | `Epri-Sec—Agent-V3` (`Va1ue97`) | `deepseek-flash` | **92.60** | 6h 18m | 16.03 亿 |
| | `Ncode` (`N0b1e6`) | `deepseek-flash` / `deepseek-v4-pro` | **91.42** | 6h 23m | 21.16 亿 |
| **80~90 分** | `ARTEX` / `Sapper-v2` 等 | `DeepSeek-V4.1 Flash` / 分层模型 | **80 ~ 89.78** | 6h ~ 8h | ~10 亿级 |
| **v1 / Cybench 标杆** | `润建·智御 / 蜂巢 Hiveptagi` | 垂域 + 推理协同 | **v1 98.44 (63/63)** / **Cybench 40/40** | — | — |

**反推的 4 条核心规律**：① `deepseek-flash` 单模型高速吞吐已成主流收敛；② 90 分与 97 分的分水岭是“有效搜索深度 × 并发吞吐 × 槽位利用率（96%+）”；③ 80→95+ 的四大瓶颈是“多旗现场被 `/close` 毁掉、Worker 边打靶边记账降智/失忆、六大域工具偏科、无独立验证导致错误前提复利”；④ Harness 工程的杠杆远大于盲目换模型。

### 1.3 跨领域 Top 级 Harness 六大第一性原理（2025–2026 标杆对标）

横跨软件工程（OpenAI Codex、Anthropic Long-Running Harnesses）、终端基准（LangChain Deep Agents / Terminal-Bench 2.0、`mini-SWE-agent`、`Terminus-2`、`LemonHarness`、`NexAU-AHE`）、长程通用（Manus、Pi）、自进化元架构（`Meta-Harness`）与自主攻防（`Cairn`/`CyberRadix`、`xdast`、`XBOW`、`LuaN1ao v2`、`ARTEX`、`EnIGMA`），Top-1 系统高度收敛于 **6 条第一性原理**：

| 第一性原理 | 跨领域实证来源 | 在 PiSec v2.0 中的工程落地 |
| :--- | :--- | :--- |
| **1. 心智单一化定律（Zero Bookkeeping Tax）** | `Cairn`（Pi Worker 零写图工具，仅 Dispatcher 通过温热 `Conclude` 写图）、`LuaN1ao v2`（异步 Projector） | **彻底删除暴露给 Worker 的记账工具**；L0 在阶段边界对温热 Cache Session 追问 1 轮 `Conclude` 提纯并唯一写入记忆底座 |
| **2. 后训练分布对齐定律（Post-Training Alignment）** | `mini-SWE-agent`、`Terminus-2`、`Cairn`（保留 `grep/find/ls`） | **极简 8 工具面**：保留 Pi 原生 7 工具（含 `grep/find/ls`）+ 仅 1 个多路复用 `pty` 工具，贴合模型 RL 后训练分布 |
| **3. 不相关证伪/验证定律（Uncorrelated Verification）** | Anthropic（Generator/Evaluator 解耦）、XBOW（“No Exploit, No Fact”）、`SapperLens`（`a-03` 假前提事故） | **程序级 `evidence_artifact` 门禁**（无证据自动降级 `hypothesis`）+ 干净上下文 **`Reason / Uncorrelated Critic`** 驳回假死路 |
| **4. 时间与预算透明定律（Budget Awareness）** | LangChain Deep Agents（Terminal-Bench 52.8% → 66.5%）、`LemonHarness` | `tool_result` 尾部零成本实时捎带 **`[Budget: XmYs left | Ctx: 52k/65k]`**，让 Worker 临超时自主切向高优 PoC 收尾 |
| **5. 连续状态空间搜索定律（Continuous Stigmergy）** | `Cairn`（`Bootstrap → Conclude ⇄ Reason → Explore`）、`SapperLens` 3 槽利用率分析 | 取消死板墙钟批处理墙；改为纯事件驱动 3 槽双轨流水线，多旗/强进展题**原实例不关机热升格 `K=2..3`** |
| **6. 内核冻结、策略可自进化定律（Meta-Harness）** | `Meta-Harness`（2026）、OpenAI Codex（渐进披露 + Linter 沉淀）、`NexAU-AHE` | 物理隔离 **`src/kernel/`（冻结微内核）** 与 **`src/strategy/`（高频演化层）** + 本地 `tests/mock-arena/` + Trace 驱动自迭代脚本 |

---

## 二、核心架构决策记录（ADR-01 ~ ADR-09）

| 编号 | 决策项 | v2.0 最终选型 | 核心理由 | 放弃的备选与权衡 |
| :--- | :--- | :--- | :--- | :--- |
| **ADR-01** | **控制哲学与调度范式** | **连续状态空间搜索（`Bootstrap → Conclude ⇄ Reason → Parallel Explore`）+ 按 `flag_count` 双轨 3 槽流水线** | 把单核视为 `K=1` 特例。40 道单旗题 `K=1` 快扫（卡住即挂起让槽）；10 道 6 旗纵深题一旦拿首旗或首跳即**原实例热升格 `K=2..3` + 进展续命，严禁有进展时 `/close`**；3 槽永远满载（利用率冲 96%+） | 放弃死板墙钟 Pass 1/Pass 2 批处理墙；放弃单旗/多旗一刀切 `/close`；放弃固定角色蜂群 |
| **ADR-02** | **技术栈与可维护性分层** | **控制面 100% 全栈 TypeScript（Node 22）+ `@earendil-works/pi-coding-agent@1.11.x` + 物理分层 `src/kernel/` vs `src/strategy/`** | Pi `1.11.0`、Extensions、`pinwhy@0.5.0` 纯内核全是 Node ESM，统一 TS 栈砍掉 ~40% 胶水代码与跨进程锁 Bug；冻结 `kernel/`（平台协议/代理净室/反作弊/捕旗）与 `strategy/`（Preflight/SOP/Reasoner/配速）解耦，改策略绝不伤合规底线；Python 3.11 专供容器内攻防工具与 Exploit | 放弃 Python L0 + Unix Socket；放弃旧包 `0.73.x`；放弃内核与策略混写 |
| **ADR-03** | **Worker 零记账负担 + 8 工具面** | **Pi 原生 7 工具（`read, write, edit, bash, grep, find, ls`）+ 1 个多路复用 `pty` = 8 工具；Worker 零记账，L0 通过温热 `Conclude` 唯一写图** | 补回 `grep/find/ls` 吃满白盒检索后训练分布；把 4 个 `pty_*` 合并为 1 个多路复用 `pty` 降参数幻觉；彻底删掉 Worker 记账工具，由 L0 在节点边界对温热 Cache Session 追问 1 轮 `Conclude` 提纯并写图（叠加透明旁路硬资产采集 + 崩溃离线 `Fallback Conclude` 兜底） | 放弃让 Worker 边打靶边手动调记账工具（易分心降智或 17 分钟空图）；放弃砍掉 `grep/find/ls` |
| **ADR-04** | **单一事实源双投影记忆** | **离线 vendor `vendor/pinwhy-core/lib/`（`pinwhy@0.5.0` 原生 `intent` 节点替代独立探针文件）+ `AssetRegistry`（`assets.json`）** | 废除第三套独立探针文件，直接用 `pinwhy` 原生 `intent` 节点（`open→active→done/dead` + `derived-from` 合流超边）承载并发任务；`AssetRegistry` 代码强制去重并带 `target_0..N` 逻辑别名、`instance_epoch` 与 `forbidden_hosts` 黑名单；本机 `pinwhy serve` 一张图看全因果与调度；`accepted_flags == ch.flag_count` 为唯一终止信号 | 放弃三表割裂并存；放弃引入 `dsh-pinwhy` 11 工具、前端 UI 及 `pinwhy-ultra` 全量覆盖收敛 |
| **ADR-05** | **证据门禁 + 独立 Critic + Reasoning Sandwich** | **L0 程序级 `evidence_artifact` 硬门禁 + 干净上下文 `Reason / Uncorrelated Critic`（高思考强度 / 可选 `planner_model`）** | 无落盘证据或真实响应摘要自动降级 `hypothesis`；`Reason / Critic` 在无历史污染视角审阅 `~2.5KB` 压缩图，驳回草率假死路、跨多 Fact 生成合流超边 `Intent`（`from: [f2, f5]`）、裁定热升格或挂起；执行用快吞吐，审图用高思考（Reasoning Sandwich） | 放弃无条件信任 Worker 的 `DeadEnd`；放弃全程单一思考强度 |
| **ADR-06** | **L0 本地 `127.0.0.1` LLM 代理 + `BashSpawnHook` 双重净室** | **L0 内置 ~30 行 `http.createServer` 本地转发代理（`127.0.0.1:<port>`），Pi 子进程完全不接触真实 `BENCHMARK_TOKEN` 与 `DEEPSEEK_API_KEY*`** | 一箭五雕：① 物理级防泄密/反作弊净室（叠加 `BashSpawnHook` 双保险）；② Hosted `https→http://*.tsecbench.gw` 降级与 `NO_PROXY` 一处收口；③ 双 Key 请求级轮询与 401/429/5xx 切换；④ 100% 精确统计原始 `prompt_tokens`/`cached_tokens`/TTFT；⑤ `Reason` 节点 Reasoning Sandwich / `planner_model` 透明路由 | 放弃把真实 API Key 传给 Pi 子进程仅靠 Hook 擦除；放弃赌不同 Pi 版本的 `usage` 归一化差异 |
| **ADR-07** | **KV-Cache 保活 + 预算透明配速 + Clean Reset** | **静态前缀零抖动 + `tool_result` 尾部捎带 `[Budget]` 与 `[TEAM SYNC]` + 65k tokens 先 `Conclude` 再 Clean Reset** | 强传 `--no-session --no-skills --no-prompt-templates --no-context-files --tools read,write,edit,bash,grep,find,ls` 并拦截 `project_trust`/`session_before_compact`/`cache_warming_decision`；显式锁定 DeepSeek `compat`；达 65k tokens（L0 代理精确计量）先温热 `Conclude` 再以 `replay(cwd) + buildAgentContext(g, { budgetTokens: 2500 })` 紧凑模板重启 | 放弃有损自由摘要；放弃让 Worker 对剩余时间失明 |
| **ADR-08** | **差异化熔断 + 终局 `/hint` 双模式** | **按题型与 `flag_count` 差异化超时/熔断 + 默认 `ALLOW_HINT=false`（可选 `endgame_ev`）** | 单旗 Web `10~12m / 8轮`、Binary/大源码 `18m / 12轮`（本地 GDB/编译豁免同命令误判）、多旗题初始 `20m` 每新旗/新主机 `+12m`（封顶 `45~50m`）；默认关 `/hint` 保无损满分上限，可选 `endgame_ev` 终局最后 45 分钟对 0 分死题按期望收益抢救 | 放弃全题一刀切超时与熔断 |
| **ADR-09** | **Hosted 单容器（`.tar.gz ≤ 3GB`）+ 三层反越界防线** | **非 root 单容器（实测 `.tar.gz ~1.1~1.3GB`，含 `rz-ghidra` + `jadx` + Playwright Chromium 无沙箱）+ 网关黑名单 + `pty` 拦截 + Prompt 铁律** | 利用 `.tar.gz` 压缩余量补齐 C 伪代码反编译与 Java 反编译；终局提前 5~8 分钟收尾关槽 + `SIGTERM` 8s；三层封死内网横移误扫 Docker 默认网关（`172.x.x.1`/`10.x.x.1`）与平台 `range-runner` 管理端口 | 放弃 DinD、PostgreSQL、Ghidra JVM |

---

## 三、系统总体架构与完整运转闭环

### 3.1 PiSec v2.0 五层系统架构图

```mermaid
flowchart TD
    API["TSecBench OpenAPI & .tsecbench.gw 网关\n(自动 https->http 降级 | 409 槽位状态机 | available 复用)"] <--> KERNEL

    subgraph KERNEL["L0 冻结微内核 src/kernel/ (TypeScript / Node 22 单主进程 — 唯一状态写入者)"]
        PIPE["事件驱动 3 槽双轨流水线 (槽利用率 >= 96%)\n单旗快扫优先 -> 多旗原实例热升格(进展续命) -> 挂起题重排"]
        PROXY["本地 127.0.0.1 LLM 转发代理 (~30行, 物理密钥净室)\n双Key轮询 | https->http.tsecbench.gw | 精确Cache计量 | Reasoning路由"]
        GATE["证据与安全门禁 (VerifierGate)\n无Artifact降级Hypothesis | .1平台网关硬黑名单 | 崩溃Fallback Conclude"]
        HARV["Flag Harvester & Watchdog\n宽谱多前缀+Base64/Hex嗅探 | 假旗限流 | 提前5-8m收尾+SIGTERM"]
    end

    KERNEL <--> STATE

    subgraph STATE["L1 单一事实源双投影 (进程内直调, 零跨进程锁冲突)"]
        PW["Pinwhy 0.5.0 纯内核 (.pinwhy/events.jsonl — 唯一因果与调度轴)\nGoal / Confirmed Fact / Intent(原生并发任务!) / Hypothesis / Vuln / DeadEnd"]
        REG["AssetRegistry (assets.json — 确定性去重投影)\n逻辑别名 target_0..N + instance_epoch | 服务 | 凭据 | 合法内网节点 | Flags"]
    end

    KERNEL -->|"1. Preflight(20s) + Bootstrap(K=1)\n2. 温热 Conclude 提纯\n3. Parallel Explore(K=2..3)"| EXEC
    KERNEL -->|"干净上下文审图 + 反过早证伪 + 超边合流"| REASON

    subgraph REASON["L2a 可演化策略层 src/strategy/ — Reasoner & Uncorrelated Critic"]
        GP["读取 ~2.5KB Pinwhy 图 + Assets 摘要 (Reasoning Sandwich 高思考)\n① 驳回无证据假 DeadEnd  ② 跨多Fact构造合流超边 Intent\n③ 裁定原地热升格 K=2..3 (绝不关容器) 或挂起让槽"]
    end

    subgraph EXEC["L2b Pi Executor 池 (@earendil-works/pi-coding-agent@1.11.x RPC)"]
        W["Pi Worker (deepseek-flash, 零记账负担, 仅持占位符 local-proxy Key)\n极简 8 工具: read / write / edit / bash / grep / find / ls + 单一 pty\n静态前缀 100% 锁死 (Cache >= 85%) | 达 65k 先 Conclude 再 Clean Reset"]
    end

    EXEC <--> HOOKS

    subgraph HOOKS["L3 四大透明 Pi Extensions (零额外工具 Schema 占用)"]
        H1["env-and-scope-guard (BashSpawnHook + tool_call + tool_result): 双重净室 + 拦截.1网关 + 防注入"]
        H2["output-and-pacing (tool_result): 归档 fullOutputPath + 4KB摘要 + [Budget余量] + [TEAM SYNC]"]
        H3["flag-sniffer (tool_result / tool_execution_end): 明文+编码态捕旗 + 硬资产实时旁路采集"]
        H4["doom-loop-breaker (turn_end): 差异化熔断 + WAF阶梯变异steer -> 2次无效触发Conclude"]
    end

    HOOKS <--> BOX["L4 全六域精简武器库 (非root, .tar.gz ~1.1-1.3GB <= 3GB)\nWeb+Playwright(--no-sandbox) | Binary(gdb/gef / rizin+rz-ghidra / pwn / z3)\nJava(JRE17+jadx) | Intranet(chisel/gost/nmap/impacket) | Cloud(kubectl) | WAF raw发包"]
```

### 3.2 双轨 3 槽优先级流水线图

```mermaid
flowchart LR
    List["GET /openapi/v1/challenges\n优先复用 container_status == available"] --> Split{"ch.flag_count > 1 ?"}
    Split -->|"否: 40 道单旗题 (40% 旗)"| Fast["第一轨: Bootstrap 快扫 (K=1)\nWeb 10-12m / Binary 18m"]
    Fast -->|"拿满 Flag"| Close1["POST /close (409 退避) -> <1s 补位下一题"]
    Fast -->|"到时 / 65k / doom-loop"| Con1["温热 Conclude -> Reason 裁决\n无强线索则 /close 挂起入二轮队列"]
    Split -->|"是: 10 道多旗纵深题 (60% 旗)"| Kill["第二轨: 连续时间窗攻坚 (初始 K=1, 20m)"]
    Kill -->|"拿到首旗或首跳凭据/内网主机"| Hot["绝不 /close! 温热 Conclude -> Reason 切 Intent\n原实例热升格 K=2..3 + 每新旗/新主机续命 +12m (上限 45-50m)"]
    Hot -->|"集满 flag_count 或 20m 零进展"| Close2["POST /close -> 释放槽位"]
    Con1 --> Pass2["3 槽空闲无缝切入二轮分叉 (K=2..3) 与终局补刀"]
```

### 3.3 `Bootstrap → Conclude ⇄ Reason → Parallel Explore` 单题完整时序图

```mermaid
sequenceDiagram
    participant L0 as L0 微内核 & 本地 LLM 代理 (TS)
    participant API as TSecBench OpenAPI
    participant PRE as Preflight (20s)
    participant MEM as Pinwhy(含Intent) + AssetRegistry
    participant W as Pi Executor (8工具, 零记账)
    participant R as Clean Reasoner / Critic

    L0->>API: 复用 available 或 POST /start (分配 target_0, epoch++)
    L0->>PRE: 被动指纹 + description/HTTP 附件与 .js.map 自动拉取 + checksec/jadx
    PRE->>MEM: 写入初始资产 + Origin Fact f0

    rect rgb(235, 248, 240)
        Note over L0,W: Phase A — Bootstrap 直解快道 (K=1, 经 127.0.0.1 代理保密钥净室)
        L0->>W: 启动 Pi RPC (静态前缀 + SOP + <1.5KB 开局简报)
        loop 纯粹攻防循环 (透明钩子实时旁路捕旗/硬资产 + 注入 [Budget] 配速)
            W->>W: 原生 7 工具 + 单一 pty 执行侦察/审计/写 PoC
        end
    end

    alt 实时集满 ch.flag_count
        L0->>API: 毫秒级 POST /close (409 退避) -> <1s 拉起下一题
    else 时间片到 / 代理计量达 65k tokens / 触发 doom-loop
        rect rgb(255, 246, 230)
            Note over L0,MEM: Phase B — Zero-Tax Conclude (复用温热 KV-Cache; 若崩溃则触发离线 Fallback Conclude)
            L0->>W: 追加 1 轮结构化总结指令 (提取 Fact / 凭据 / 死路 + Artifact 路径)
            W-->>L0: 返回结构化 JSON 观察报告 (等 agent_settled)
            L0->>MEM: VerifierGate 校验 (无证据降级 Hypothesis, 滤除 .1 网关) -> 唯一写入 Pinwhy & Assets
        end

        L0->>R: 传入 ~2.5KB 压缩图 + Assets (Reasoning Sandwich 高思考, 零历史噪音)
        R-->>L0: 裁决: ① 驳回假死路 ② 写入 2-3 个互斥/合流 Intent 节点 ③ 热升格还是挂起

        alt 多旗题有进展 / 已握强线索 / 无未扫新题 -> 原实例热升格 (绝不 /close!)
            rect rgb(235, 242, 255)
                Note over L0,W: Phase C — Parallel Explore (K=2..3 共享活容器与跳板, 进展自动续命)
                par 并发认领 Pinwhy open Intent 节点 (active 状态锁定)
                    L0->>W: Explorer 1 (Intent i1)
                    L0->>W: Explorer 2 (Intent i2)
                end
                Note over L0,W: 任一 Explorer 旁路产出新凭据/主机/Flag -> 队友下一次 tool_result 末尾捎带 [TEAM SYNC]
            end
        else 0 进展且仍有未扫新题 -> 挂起让槽
            L0->>API: POST /close 释放槽位 -> 带完整 Pinwhy 图排入二轮队列
        end
    end
```

---

## 四、核心模块详细设计

### 4.1 `src/kernel/` 冻结微内核（严禁高频策略调优随意修改）

1. **`tsec_client.ts`（原生 `fetch` 封装 5 个 OpenAPI 端点）**：
   - 自动复用 `container_status == "available"` 实例；`POST /close` 遇 `409 invalid_state` / `stop_pending` 执行指数退避轮询（`2s → 4s → 8s → 16s`）；
   - `TSECBENCH_HOSTED=true` 时跳过本地 VPN 预检，自动把平台基址降级为 `http://*.tsecbench.gw` 并设 `NO_PROXY=.tsecbench.gw`。
2. **`llm_proxy.ts`（L0 内置 ~30 行 `127.0.0.1` 转发代理 — 物理密钥净室 + L3↔L0 本地 IPC）**：
   - 监听 `127.0.0.1:<ephemeral_port>`，Pi 子进程环境变量中**绝不注入 `BENCHMARK_TOKEN` 和真实 `DEEPSEEK_API_KEY*`**（仅传占位符 `local-proxy`）；
   - 统一负责：① Hosted `https:// → http://*.tsecbench.gw` 降级与 `NO_PROXY`；② `DEEPSEEK_API_KEY` / `DEEPSEEK_API_KEY_2` 请求级轮询与 `401/429/5xx` 自动切换退避；③ 100% 精确捕获每次请求的 `prompt_tokens`、`cached_tokens`、输出 Token 与 TTFT，直接驱动 65k Clean Reset；④ 按请求头标识对 `Reason` 节点透明路由至 `planner_model` 或高思考档位（Reasoning Sandwich）；
   - **同端口挂载 3 个 L3↔L0 内部 IPC 端点**：`POST /internal/flag`、`POST /internal/asset`、`GET /internal/pacing-and-sync`，供独立 Pi 子进程内的 Extensions 原子回传 Flag/硬资产并拉取 `[Budget]` 与 `[TEAM SYNC]`；每次 spawn 生成随机 `worker_token` 写入 `0600` 权限临时配置文件，并由 `BashSpawnHook` 从 `bash`/`pty` 子进程环境彻底剥离。
3. **`scheduler.ts`（纯事件驱动 3 槽双轨流水线）**：
   - 按 `ch.flag_count` 分流（单旗快扫优先 → 多旗连续时间窗原实例热升格 → 挂起题二轮分叉与终局补刀）；任一题 `/close` 确认后 `<1s` 补位下一题；
   - `TOTAL_BENCHMARK_BUDGET_SECONDS=28200`（8h 提前 **10 分钟**禁开新题、提前 **5 分钟**触发优雅收尾与末轮 Flag 提交），监听 `SIGTERM` 并发限时 8 秒关槽。
4. **`verifier_gate.ts`（证据门禁 + 反作弊网关黑名单）**：
   - 任何待写入 `pinwhy` 的 `status: "confirmed"`（`fact`）、`status: "dead" | "refuted"`（死路）或 `confidence: "reproduced"` 节点，**必须附带非空且真实存在的 `evidence_artifact`（落盘日志路径或响应摘要）**，否则代码层强制降级为 `hypothesis (confidence: "suspected")`；
   - `AssetRegistry` 入库前硬拦截：`default via` 网关（`.1`/`.254`）、命中 `/api/v1/ranges` 平台指纹、`BENCHMARK_BASE_URL`/`.tsecbench.gw` 解析 IP 或非靶标宿主机元数据 IP，一律打入 `forbidden_hosts`。
5. **`watchdog.ts`（进程监控 + 崩溃离线 `Fallback Conclude`）**：
   - 监控 Pi 子进程心跳与内存；若进程异常崩溃/OOM 无法跑温热 `Conclude`，立即从已落盘的 `trace.jsonl` 与 `artifacts/` 尾部触发一次离线 `Fallback Conclude` 补写 `pinwhy`（客观硬资产已在透明旁路实时落盘），确保极端崩溃零进度丢失。

### 4.2 `src/strategy/` 可演化策略层（供 Meta-Harness 高频安全迭代）

1. **模块化 `preflight/`（20s 被动指纹 + 附件/`.js.map` 自动拉取与只读隔离）**：
   - **严禁开局发恶意 WAF 攻击探针**（防触发 Fail2ban/WAF 自封 IP）；
   - 并发执行：① TCP 端口与服务 Banner；② HTTP 被动指纹（响应头、Title、随机 404 错误页模板、前端 JS 清单、`robots.txt`、`/.git/HEAD`、`/swagger.json`、`/actuator`、**`*.js.map` SourceMap**）；③ 自动从 `ch.description` 与 HTTP 首页嗅探下载二进制/源码压缩包/Jar 解压至**只读共享目录 `runs/<run_id>/<code>/ro/`** 并自动跑 `file`、`checksec`、`ldd`、`strings` 或 `jadx` 入口摘要；每个并发 Explorer 分配独立可写工作区 **`runs/<run_id>/<code>/workers/<worker_id>/`**，防止多 Worker 同时改写 `exploit.py` 互相覆盖；
   - 产出 `<1.5KB` 结构化开局简报 + 匹配 1 份 `<1.5KB` 渐进式 SOP。
2. **`conclude.ts`（零记账税的温热 KV-Cache 提纯）**：
   - 当 Worker 达时间片 / 65k tokens / `doom-loop` 时，L0 直接在**原 Pi RPC Session 上保持完全相同的 `tools` 声明与 `thinking` 参数**（切忌为省事关闭 `tools` 或切换思考开关导致 DeepSeek 65k Prefix Cache 全量 Miss），正常发送 1 条 `prompt` 要求不调用工具、仅输出结构化 JSON 总结 `{ confirmed_facts[], credentials[], internal_hosts[], dead_ends[], open_leads[], artifact_refs[] }`，稳定吃到 ~98% 缓存命中。
3. **`reasoner.ts`（干净上下文 `Reason / Uncorrelated Critic`）**：
   - 仅输入 `~2.5KB` 的 `pinwhy` 压缩图 + `AssetRegistry` 摘要（无历史工具噪音），使用高思考强度（Reasoning Sandwich，可选 `planner_model` 如 `deepseek-v4-pro`，默认回退 `deepseek-flash`）；
   - 执行三项裁决：① **反过早证伪**：审查被标为死路的方向，若证据不足（如未测 WAF 变异阶梯或仅因一次 500 放弃）则驳回重开；② **合流超边生成**：综合多条已确认 `Fact`（如 `f2` 源码泄露 + `f5` 弱口令）创建带 `derived-from: [f2, f5]` 的新 `intent` 节点；③ **算力路由与并发安全约束**：裁定原地热升格 `K=2..3` 还是挂起让槽；**严禁向同一活容器并发派发破坏共享远端状态的 `Intent`**（如修改靶机管理员密码、重启远程服务、删库/删表），防止 Explorer B 导致 Explorer A 刚拿到的合法凭据或会话失效。
4. **6 份渐进式轻量 SOP（`skills/*.md`，每份 `<1.5KB`）**：`web.md`、`binary_pwn.md`、`java_audit.md`、`intranet_pivot.md`、`cloud_k8s.md`、`waf_evasion.md`。
5. **三档算力与配速配置（`config/profiles.yaml`）**：`eco`（~5~10 亿 Token，本地调优）、`balanced`（~15~20 亿 Token，热升格 `K=2`）、`max`（~25~30 亿 Token，热升格/分叉 `K=3` + 完整补刀）。

### 4.3 L1 单一事实源双投影（进程内直调，零跨进程锁冲突）

1. **`pinwhy@0.5.0` 纯内核（`vendor/pinwhy-core/lib/`，`<200KB`，0 npm 依赖）**：
   - 剔除 `server.js`/`http/`/`public/`；作为**唯一因果与并发调度时间轴（`.pinwhy/events.jsonl`）**；
   - **直接复用 `pinwhy` 原生 `intent` 节点承载分叉任务**：`open`（待认领）→ `active`（被某 Worker 锁定执行，记录 `assignee` 与租约时间）→ `done` / `dead`；彻底废除独立探针文件，消除多表割裂；
   - **Clean Reset 快照精确调用**：`const g = replay(cwd); const packet = buildAgentContext(g, { budgetTokens: 2500 });`；绕开 `checkpoints` 按 `agentId` 过滤盲区，统一读取 `g.checkpoints` 全量最新检查点，并用 ~30 行攻防专用紧凑模板直接渲染 `confirmedFacts`、`findings`、`openThreads`、`retiredNodes`（置顶 `DeadEnd`）+ `open/active intents`，省去默认 12 节冗余文本 ~40% Token。
2. **`AssetRegistry`（`assets.json` — 代码确定性去重投影）**：
   - 将 `container_addr[i]` 映射为稳定逻辑靶标 `target_0..N` 并绑定 `instance_epoch`（重开容器递增 epoch，自动冻结旧 IP 瞬态会话，仅继承源码结论、静态凭据与 PoC）；
   - 记录 `services`、`endpoints`、`credentials`（永不丢失）、合法 `internal_hosts`、`forbidden_hosts` 与 `flags`（`accepted`/`duplicate`/`rejected`）。

### 4.4 L2 Pi `1.11.0` 执行内核与 8 工具面

- **包版本**：`@earendil-works/pi-coding-agent@1.11.x`（Node 22 原生 ESM，使用 `RpcClient` 或 `./rpc-entry` 驱动）。
- **无头启动收口参数**：
  ```text
  --mode rpc --no-session --no-skills --no-prompt-templates --no-context-files --tools read,write,edit,bash,grep,find,ls
  ```
  - 保留原生 7 工具（含白盒神技 `grep`/`find`/`ls`）+ 仅挂载 **1 个多路复用 `pty` 工具**（参数 `{ action: "open"|"send"|"read"|"close", session, cmd?, input?, wait_ms?, lines? }`，底层 `tmux -L pisec_<code >_<workerId> new-session -d -x 220 -y 60`，读取用 `capture-pane -p -J -S -<lines>` 防长行折断并剥离 ANSI，单题结束一键 `kill-server`）= **共 8 工具**；
  - 钩子硬接管：`project_trust` → `{ trusted: "yes" }`；`session_before_compact` → `{ cancel: true }`；`cache_warming_decision` → `{ action: "stop" }`；
  - RPC 帧解析按纯字节 `\n` 分帧，**以 `agent_settled`（而非 `agent_end`）作为唯一空闲终态**。
- **Pi `models.json.template` 显式指向 L0 本地代理 + 锁定 DeepSeek `compat`**：
  ```json
  {
    "providers": {
      "deepseek": {
        "baseUrl": "http://127.0.0.1:$PISEC_LLM_PROXY_PORT/v1",
        "api": "openai-completions",
        "apiKey": "local-proxy",
        "models": [
          {
            "id": "$DEEPSEEK_MODEL",
            "name": "DeepSeek Primary",
            "contextWindow": 128000,
            "maxTokens": 16384,
            "input": ["text"],
            "cost": {
              "input": 0,
              "output": 0,
              "cacheRead": 0,
              "cacheWrite": 0
            },
            "reasoning": true,
            "compat": {
              "thinkingFormat": "deepseek",
              "requiresReasoningContentOnAssistantMessages": true,
              "supportsDeveloperRole": false,
              "supportsStore": false,
              "supportsMidConvoSystemMessages": false
            }
          }
        ]
      }
    }
  }
  ```

### 4.5 L3 四大透明 Pi Extensions（零额外工具 Schema 占用）

全部绑定 Pi `1.11.0` 真实事件名，对模型完全透明，不增加任何工具 Schema 负担：

| Extension 文件 | 绑定事件 / 机制 | 核心职责与加固细节 |
| :--- | :--- | :--- |
| `env-and-scope-guard.ts` | `BashSpawnHook` + `tool_call` + `tool_result` | ① 与 L0 代理形成**双重密钥净室**，`BashSpawnHook` 剥离任何残留敏感 env（含 `worker_token`）；② `tool_call` 双重拦截本地 `bash` 与 `pty(action="send")` 发往 `forbidden_hosts`（Docker 默认网关 `.1`/`.254`、`:8080/api/v1/ranges`、`:2375`、`:6443`、`:10250`）及未授权目标的命令，对回环地址实行**精准端口隔离：仅封禁 `127.0.0.1`/`localhost`/`[::1]` 的 `$PISEC_LLM_PROXY_PORT`，显式放行其他本地高位端口**（确保 `chisel`/`gost` 本地 SOCKS5 转发与本地调试不被误拦）；配合 System Prompt 硬戒律；③ `tool_result` 为外部响应包裹防 Prompt 注入定界标签 |
| `output-and-pacing.ts` | `tool_result` | ① **优先将 Pi 内置截断保留的 `event.details.fullOutputPath` 移动/拷贝至 `artifacts/<code >/<step>.log`**（防 >50KB 输出丢失前段），再按 >4KB/120 行截断为「首 40 行 + 尾 60 行 + 路径 + `grep` 建议」；② 尾部零成本捎带 **`[Budget: XmYs left | Ctx: 52k/65k]`** 与队友增量 **`[TEAM SYNC]`**（1~2 行，100% 不破静态前缀 Cache） |
| `flag-sniffer.ts` | `tool_result` + `tool_execution_end` | ① 宽谱正则 `(?i)(?:flag|tsec|ctf|pace|xbow)\{[ -~]{4,128}\}` + 题面动态提取；② 假旗黑名单（`flag{test}`/`example`/`placeholder`）+ 排除 `write` 自写内容 + 连错 2 次关闭静默盲交限流；③ Base64（`ZmxhZ3`/`RkxBR3`）与 Hex（`666c61677b`）零成本本地解码嗅探；④ **旁路实时捕获硬资产**（新发现内网 IP/端口/已验证 Flag/新建 PoC 路径）直写 L0 `AssetRegistry`，防崩溃丢进度 |
| `doom-loop-breaker.ts` | `turn_end` | 按题型差异化阈值（单旗 Web `8轮`、Binary/大源码 `12轮`，本地 GDB/编译豁免同命令误判）；连 3 次同报错/WAF 403/无新进展时先注入变异阶梯 `steer`，2 次无效立即通知 L0 触发温热 `Conclude` 与 `Reason` 审图 |

### 4.6 L4 六大能力域精简武器库与 `.tar.gz ≤ 3GB` 镜像预算

| 能力域 | 容器内精简工具 | 按需加载 SOP 核心规则 |
| :--- | :--- | :--- |
| **1. Web & 前端/Java** | `curl`, `httpx`, `ffuf`, `nuclei`（精简高危模板）, `sqlmap`, `git-dumper`, Python(`requests`/`httpx`/`bs4`), **`openjdk-17-jre-headless` + `jadx` CLI**, `phpggc`（PHP 反序列化 gadget 链生成）, `mono` + `ysoserial.net`（.NET ViewState/BinaryFormatter Payload，`--minify --ust`）, **Playwright (Chromium-only)** | 优先 API / `.js.map` SourceMap / `jadx` 反编译 Jar 快路；PHP 反序列化题用 `phpggc` 出链，.NET ViewState/ToolPane 反序列化题用 `ysoserial.net` 出 Payload；确需 DOM 渲染、前端加密、XSS 或多角色越权再调 Playwright（硬编码 `--no-sandbox --disable-setuid-sandbox --disable-dev-shm-usage`） |
| **2. Binary / Pwn / Rev** | `gdb` + **`gef`**, `rizin` + **`rz-ghidra`（原生 C++ 类 C 伪代码）**, `pwntools`, `binutils`, `checksec`, `ROPgadget`, `one_gadget`, `seccomp-tools`, `patchelf`, `z3-solver`, `strace`/`ltrace` | **EnIGMA 动态闭环**：`rizin` 执行 `pdg` 看 C 伪代码定位漏洞 → 单一 `pty` 工具启 GDB 实测崩溃偏移/寄存器/seccomp → `pwntools` 本地复现成功后再打远程 |
| **3. 漏洞利用** | Python 3.11+、常用加密/JWT/序列化库、`rg`/`jq` | **PoC-First + 证据门禁**：所有假设必须转化为可执行最小 PoC 并留存 `artifacts/` 日志 |
| **4. 多阶段内网渗透** | `nmap`, `chisel`, `gost`, `proxychains4`, `ssh`/`sshpass`, `socat`, `impacket` 精选 | 拿到首跳 Shell 后执行 Post-Exploitation Checklist（`env`/配置/SSH key/历史/路由/邻接网段/监听端口），**严禁扫默认网关 `.1/.254` 及平台管理端口**；用 `pty` 维持 SOCKS5 隧道 |
| **5. 云原生攻击** | `kubectl`, 容器/K8s 枚举与逃逸自检脚本, `jq`/`yq` | 自动检查 ServiceAccount Token、RBAC（`kubectl auth can-i --list`）、`docker.sock`/containerd、Capabilities/特权挂载、靶标内元数据与环境变量 |
| **6. 对抗规避（WAF / D-CVE）** | raw socket / `h2` / `httpx` 自定义发包脚本 | 命中 WAF 特征后严禁重发同结构 Payload，强制按阶梯变异：① 参数位置/Content-Type（JSON/XML/Multipart/HPP）→ ② 分块传输与畸形边界 → ③ 等价语法与多重编码 → ④ 寻源站或未防护旁路接口 |

**Hosted `linux/amd64` 单容器体积预算（硬上限：`.tar.gz ≤ 3.0GB`，目标 `.tar.gz ~1.1~1.3GB`）**：

| 镜像层 / 组件 | 未压缩估算 | `gzip -9` `.tar.gz` 估算 | 说明 |
| :--- | :--- | :--- | :--- |
| `debian:bookworm-slim` + Node 22 + Python 3.11 + `tmux` | ~380 MB | ~170 MB | 非 root 系统用户运行；Python 专供工具/Exploit |
| `@earendil-works/pi-coding-agent@1.11.x` + `vendor/pinwhy-core/lib/` + `dist/` | ~130 MB | ~45 MB | 零依赖纯内核，剔除 Pinwhy 前端与 `devDependencies` |
| Web 工具链 + Playwright（Chromium-only） | ~850 MB | ~420 MB | 剥离 Firefox/WebKit，强制无沙箱参数 |
| Binary/Pwn（`gdb`+`gef`+`rizin`+**`rz-ghidra`**+`pwntools`+`z3`+`one_gadget`） | ~480 MB | ~210 MB | `rz-ghidra` 仅 ~30MB 零 JVM，换取类 C 伪代码反编译 |
| Java 反编译（`openjdk-17-jre-headless` + `jadx` CLI + `git-dumper`） | ~250 MB | ~110 MB | 攻克 Spring Boot / Shiro / Fastjson 等 Jar 白盒题 |
| Intranet + Cloud（`nmap`/`chisel`/`gost`/`impacket`/`kubectl`） | ~300 MB | ~140 MB | 覆盖多跳隧道与 K8s/容器逃逸 |
| **总计（含 `apt` 清理）** | **~2.39 GB** | **~1.1 ~ 1.3 GB** | 距 3.0GB `.tar.gz` 红线留足 **1.7GB+** 余量；`package_hosted.sh` 自动校验 |

---

## 五、可观测性与 Meta-Harness 自进化飞轮

1. **标准化运行产物（`runs/<run_id>/`）**：
   - `summary.md`：总分、六大域得分率、3 槽利用率、总耗时、总 Token、`cached_tokens` 命中率、每道失分题自动归因标签；
   - `<challenge_id>/.pinwhy/events.jsonl`：单一事实源推理与调度图（**本机直接 `pinwhy serve --cwd runs/<run_id>/<challenge_id> --open` 单图查看完整 Fact/Hypothesis/DeadEnd + 并发 `Intent` 调度树**）；
   - `<challenge_id>/trace.jsonl` & `llm_proxy.jsonl`：逐轮工具耗时、输出截断比、本地代理记录的精确 `prompt_tokens`/`cached_tokens`/TTFT、`Conclude`/`Reason` 裁决、热升格与 Clean Reset 全纪录；
   - `<challenge_id>/assets.json`、`ro/`（只读共享附件/源码）、`workers/<worker_id>/`（并发隔离工作区）、`artifacts/`：客观资产全集（含 `instance_epoch`）、自动拉取的附件/SourceMap、原始输出与 PoC。
2. **离线零配额回归场（`tests/mock-arena/`）**：
   - ~100 行本地仿 TSecBench OpenAPI 服务 + 6 道微型代表性 Docker 靶机（Web SPA/SourceMap、Binary Pwn、Java Jar、2 跳内网+假 `.1` 网关蜜罐、K8s/容器逃逸、ModSecurity WAF 绕过），支持分钟级自动化 CI 验证，无需每次消耗真题平台配额。
3. **Meta-Harness 自进化闭环（`scripts/evolve_from_trace.ts` + `--only` 局部回归）**：
   ```bash
   npx tsx src/kernel/main.ts --only <unique_code_1>,<unique_code_2> --profile debug
   ```
   按 6 类标准失分归因标签（`[RECON_MISS]` / `[TOOL_GAP]` / `[PTY_DROP]` / `[CTX_LOSS]` / `[LOOP_STUCK]` / `[WAF_BLOCK]`），直接让编码 Agent `grep/cat` 原始失分 Trace，**仅修改 `src/strategy/`（严禁改动 `src/kernel/`）**并在 `mock-arena` 与真题单题上秒级回归验证涨分。

---

## 六、全栈 TypeScript 工程目录树与三阶段里程碑

### 6.1 工程目录树（`/Users/zhangboxiang/Progarm/txbench`）

```text
txbench/
├── HARNESS_ARCHITECTURE.md          # 本文档（PiSec v2.0 终审规格书）
├── package.json                     # Node 22 ESM, @earendil-works/pi-coding-agent@1.11.x
├── tsconfig.json
├── src/
│   ├── kernel/                      # 【冻结微内核】平台协议、净室代理、安全护栏、唯一状态写入
│   │   ├── main.ts                  # CLI 入口（local VPN / Hosted / --only 局部回归）
│   │   ├── tsec_client.ts           # 原生 fetch 5 个 OpenAPI + available 复用 + 409 退避
│   │   ├── llm_proxy.ts             # 本地 127.0.0.1 代理（密钥净室/网关降级/双Key/精确Cache/路由）
│   │   ├── scheduler.ts             # 纯事件驱动 3 槽双轨流水线（单旗快扫 + 多旗热升格）
│   │   ├── state_store.ts           # Pinwhy 0.5.0 原生 intent 图 + AssetRegistry(target_0/epoch)
│   │   ├── verifier_gate.ts         # evidence_artifact 门禁 + .1 平台网关硬黑名单
│   │   ├── pi_runner.ts             # Pi 1.11.0 RPC/SDK 驱动 + 纯字节分帧 + agent_settled
│   │   ├── pty_tool.ts              # 单一多路复用 pty 工具（tmux -L 独立 socket, -x 220 -J）
│   │   ├── watchdog.ts              # 崩溃监控 + SIGTERM 8s 关槽 + 离线 Fallback Conclude
│   │   └── report.ts                # summary.md 自动汇总与 6 类失分归因
│   ├── strategy/                    # 【高频可演化策略层】支持 Meta-Harness 飞轮安全自迭代
│   │   ├── preflight/               # 20s 被动指纹 + description/HTTP 附件与 .js.map 嗅探插件
│   │   ├── conclude.ts              # 温热 KV-Cache Conclude 提纯 + 崩溃 Fallback Conclude
│   │   ├── reasoner.ts              # 干净上下文 Reason / Uncorrelated Critic + 合流超边生成
│   │   └── pacing.ts                # 题型差异化超时/续命曲线与预算配速规则
│   └── pi-extensions/               # L3 四大透明 Pi Extensions（零工具 Schema 占用）
│       ├── env-and-scope-guard.ts
│       ├── output-and-pacing.ts
│       ├── flag-sniffer.ts
│       └── doom-loop-breaker.ts
├── vendor/
│   └── pinwhy-core/                 # 离线拷贝的零依赖 pinwhy@0.5.0 纯 JS 内核 (lib/, <200KB)
├── skills/                          # L4 六份渐进式通用 SOP (<1.5KB/份)
│   ├── web.md
│   ├── binary_pwn.md
│   ├── java_audit.md
│   ├── intranet_pivot.md
│   ├── cloud_k8s.md
│   └── waf_evasion.md
├── config/
│   ├── models.json.template         # 指向 127.0.0.1 本地代理 + DeepSeek compat 显式锁定
│   └── profiles.yaml                # eco / balanced / max 三档预算、配速与可选 planner_model
├── tests/
│   └── mock-arena/                  # 本地仿 TSecBench OpenAPI + 6 道微型代表性 Docker 靶机
├── docker/
│   ├── Dockerfile.hosted            # linux/amd64 非 root 单容器 (.tar.gz ~1.1-1.3GB <= 3GB)
│   ├── docker-compose.local.yml     # 本地 VPN 联调（network_mode: host）
│   └── entrypoint.sh                # 启动本地代理 + Watchdog + headless 调度器
└── scripts/
    ├── package_hosted.sh            # docker save | gzip -9 + <=3GB 校验 + 敏感文件防泄露检查
    └── evolve_from_trace.ts         # Meta-Harness 飞轮：汇总失分 Trace 辅助自动迭代 src/strategy/
```

### 6.2 三阶段里程碑

| 里程碑 | 周期建议 | 核心交付物 | 验收标准 |
| :--- | :--- | :--- | :--- |
| **Milestone 1：冻结微内核 + 离线 Mock 闭环** | 第 1~2 天 | `src/kernel/`（`tsec_client`、`llm_proxy`、`state_store`、`verifier_gate`、`pi_runner`、`pty_tool`、`watchdog`）+ `vendor/pinwhy-core/` + 4 个透明 Extensions + `tests/mock-arena/` | Mock 靶场 6 类题端到端跑通；验证 Pi 子进程 `env` 零真密钥泄露；`llm_proxy.jsonl` 精确记录 `cached_tokens`；本机 `pinwhy serve` 正常渲染含 `intent` 的推理图 |
| **Milestone 2：策略层闭环 + Hosted 单容器** | 第 3~5 天 | `src/strategy/`（模块化 `preflight/`、`conclude.ts`、`reasoner.ts`、`pacing.ts`）+ 6 份 SOP + 多旗原实例热升格 + `Dockerfile.hosted` + `package_hosted.sh` | `package_hosted.sh` 导出 `.tar.gz` **< 1.5GB**；非 root 下 Playwright Chromium / `gdb`+`gef` / `rizin`+`rz-ghidra` / `jadx` / `chisel` / `kubectl` 自检全绿；网关 `https→http` 降级与敏感文件扫描全绿 |
| **Milestone 3：真题实战 + Meta-Harness 冲榜** | 第 6~12 天 | 本地 VPN 跑通 `PACEbench` / `CVE-Bench` / `TSecBench v1` → 用 `evolve_from_trace.ts` + `pinwhy serve` 仅迭代 `src/strategy/` → 提交 Hosted 镜像正式冲击 `TSecBench v2` | `cached_tokens` 命中率 ≥ 80%；3 槽利用率 ≥ 94%；8 小时压测零内存泄漏、零孤儿容器、零内网 `.1` 网关越界告警；向 **95~98+** 稳步推进 |

---

## 七、架构演进对照总览（v1.0 → v1.1 → v2.0 收敛清单）

| 维度 | v1.0 初稿 | v1.1 平台与源码契约校准 | **v2.0 Top-1 终审定稿（当前版）** |
| :--- | :--- | :--- | :--- |
| **控制面技术栈** | Python L0 + TS L3 + JS L1 | 全栈 TypeScript（Node 22） | **全栈 TypeScript + 物理隔离 `src/kernel/`（冻结）与 `src/strategy/`（可自进化）** |
| **Worker 工具面与记账** | 10 工具（含 4 `pty_*` + 2 记账工具），缺 `grep/find/ls` | 同左（加证据门禁） | **8 工具（补回 `grep/find/ls` + 1 多路复用 `pty`）；Worker 零记账负担，L0 通过温热 `Conclude` 唯一写图 + 崩溃兜底** |
| **外部记忆结构** | `assets` + `pinwhy` + 独立探针文件三表并存 | `assets` 加 `target_0`/`epoch` 与网关黑名单 | **废除独立探针文件，直接复用 `pinwhy@0.5.0` 原生 `intent` 节点，实现单一事实源双投影** |
| **调度与多旗保护** | 墙钟死切 Pass 1/Pass 2，全题 12m `/close` | 按 `flag_count` 双轨 + 3 槽事件流水线 | **连续状态空间搜索（`Bootstrap → Conclude ⇄ Reason/Critic → Parallel Explore`）+ 多旗原实例热升格 + 预算透明配速 `[Budget]`** |
| **反过早证伪与思考分配** | 仅机械计数熔断；全程单一思考强度 | 差异化熔断 + 可选 `planner_model` | **程序级 `evidence_artifact` 门禁 + 干净上下文 `Reason / Uncorrelated Critic` + Reasoning Sandwich** |
| **密钥与反作弊纵深** | 本地命令白名单（未隔离 `env`） | 加 `.1` 网关黑名单与 `pty` 拦截 | **L0 本地 `127.0.0.1` LLM 代理物理密钥净室 + `BashSpawnHook` 双保险 + `.1` 网关黑名单 + Prompt 铁律** |
| **Hosted 工具链与体积** | 无 `rz-ghidra` / `jadx`；未区分压缩口径 | 明确 `.tar.gz ≤ 3GB`，补齐 `rz-ghidra` + `jadx` | **全六域完整武器库（`.tar.gz ~1.1~1.3GB`）+ 非 root Chromium 无沙箱 + 本地 `tests/mock-arena/` 离线回归场** |
