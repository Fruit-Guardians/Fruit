# Fruit 实战深度审计与架构演进报告（2026-12-30）

> **定位**：基于 2026-12-30 在 CTF² 竞技场的真实长跑、高分狙击与多组并发/超时对照实验，从一手 Trace、代理遥测（`llm_proxy.jsonl`）、控制面事件（`events.jsonl`）与宿主机资源监控中提炼出**硬数据支撑的问题清单**与**面向「近乎完美架构」的演进蓝图**。
> **状态**：双线任务已于 `16:57 (+08:00)` 安全停止，残留靶机容器（`xianzhi_xss`）已回收（HTTP 200），后台无残留进程。

---

## 一、今日战果与实时基线快照

| 指标 | 今日 13:50 启动前 | 今日 16:57 停机时 | 净变化 |
| :--- | ---: | ---: | ---: |
| **总分** | `52,126` | **`52,765`** | **`+639` 分** |
| **已解题数** | `361` 题 | **`402` 题** | **`+41` 题** |
| **平台排名** | `#24` | `#26`（前 20 线约 `54,100`） | 距前 20 差 **`1,335` 分** |
| **高分战果** | 日常练习场 235 题 | 新增 **`Pin1`（500 分 Easy Web，26s 一血）** + **`Sculptor`（100 分 Crypto Hard，4 解，12m37s）** | **`+600` 分** |
| **1 分题战果** | — | `DASBOOK` + `BUUCTF-Basic` + `N1BOOK` 合计 | **`+39` 分** |
| **宿主资源（停机快照）** | Swap `0 MB` / 空闲 `60%` / `runs/` `291 MB` | Swap `3.51 GB / 5.12 GB` / 空闲 `73%` / `runs/` `424 MB` | 磁盘受控，高并发下 Swap 有明显爬升 |

---

## 二、意外打出的黄金 A/B 对照实验（最重要的数据结论）

今天我们在完全相同的 `DASBOOK` 和 `BUUCTF-Basic` 题库上，先后跑了 **A 组（低并发 + 长窗口 `eco`）** 与 **B 组（高并发 + 短窗口 `debug`）**，得到了一组极其反直觉但决定后续优化方向的硬数据：

| 实验组 | Run ID | 题库 / 类型 | 模型 & 并发 | 单题超时 | 解题率 | 墙钟吞吐 | `incomplete_stream` 掉流率 | 核心诊断 |
| :--- | :--- | :--- | :--- | ---: | ---: | ---: | ---: | :--- |
| **A1** | `ctf2-1pt-sta-dasbook-b1` | DASBOOK（静） | `qwen4` / **2 槽** | 20m | **85.3%** (29/34) | **20.5 题/h** | **6.9%** (51/743) | **最优区间**：中位解题仅 `1m08s`，P90 `8m35s` |
| **B1** | `ctf2-fast-sta-dasbook-b1` | DASBOOK（静） | `qwen4` / **4 槽** | 3m | **29.6%** (13/44) | **12.6 题/h** | **34.6%** (352/1018) | **负优化**：掉流率飙升 5×，触发 60 次超时 |
| **A2** | `ctf2-1pt-dyn-buubasic-b1/b2` | BUUCTF-Basic（动） | `qwen4` / **1 槽** | 20m | **94.4%** (17/18) | **17.4 题/h** | **1.3%** (3/232) | 极度稳健，均时 `175s` |
| **B2** | `ctf2-fast-dyn-buubasic-b1` | BUUCTF-Basic（动） | `qwen4` / **1 槽**（叠加静 4 槽） | 3m | **36.8%** (7/19) | **4.2 题/h** | **18.4%** (78/423) | **吞吐暴跌 4×**：被静态 4 槽拖垮共享上游代理 |
| **B3** | `ctf2-fast-sta-n1book-b1` | N1BOOK（静） | `qwen4` / **4 槽** | 3m | **36.0%** (9/25) | **15.4 题/h** | **31.9%** (205/642) | 33 次超时 + 23 次 `clean_isolation_block` |
| **B4** | `ctf2-fast-sta-buuctf-b1` | BUUCTF（静） | `qwen4` / **4 槽** | 3m | **0.0%** (0/28) | **0.0 题/h** | **36.1%** (139/385) | 27 次超时；4 个抽查题全部方向正确却被 3m 拦腰截断 |
| **C1** | `ctf2-hv-dyn-pin1` | 日常高分（动） | `deepseek` / **1 槽** | 30m | **50.0%** (1/2) | **`+500` 分/h** | **31.2%** (101/324) | `Pin1`(500pt) 26s 拿下；`WebForge` 满跑 1h 未破 |
| **C2** | `ctf2-hv-sta-3x100` | 日常高分（静） | `deepseek` / **3 槽** | 30m | **33.3%** (1/3) | **`+150` 分/h** | **36.1%** (95/263) | `Sculptor`(100pt) 12m37s 靠 `fork=1` 拿下；`vision` 调 31 次（7 错） |

> **核心结论**：本机网关（`http://127.0.0.1:3425/v1`）存在明显的**并发悬崖**——总并发 `1–2` 槽时几乎零掉流（`0.6%–6.9%`），一旦达到 `3–5` 槽，SSE 掉流率非线性跃升至 **`32%–36%`**。把并发加倍再配 `3 分钟` 硬超时，不仅没有提速，反而因为大量时间耗在掉流重试和半路截断上，让总吞吐**倒退 40%–75%**。

---

## 三、深度排查：本轮暴露的 8 类真实问题（附一手证据）

### P0 · 严重影响得分与吞吐（必须优先解决）

#### 1. 上游并发掉流雪崩 × 墙钟硬超时叠加（`incomplete_stream` 吞噬预算）
- **一手证据**：抽查 `runs/ctf2-fast-sta-buuctf-b1/PCHAL-2026-5091/llm_proxy.jsonl`：
  - 第 1 次请求成功（`2.7s`，`tool_calls`）；
  - 随后连续 **6 次 `incomplete_stream`**（分别耗时 `7.1s / 24.6s / 36.4s / 3.5s / 37.2s / 13.2s`，累计白烧 **`122 秒`**）；
  - 紧接着 `180s` 墙钟超时触发，直接进入温热 Conclude。整道题 **只执行了 1 轮有效动作**就被判失败。
- **根因**：
  1. `src/kernel/llm/llm_proxy.ts` 目前无出站并发上限与自适应限流（AIMD），多槽并行时互相踩踏；
  2. 调度器的单题超时是纯墙钟时间，**未扣除上游掉流/429 重试等待时间**。

#### 2. `debug`（3 分钟）截断大量「即将解出」的题，缺少「快扫中间档（7–8 分钟）」
- **一手证据**：抽查 `ctf2-fast-sta-buuctf-b1`（`0/28`，27 次超时）的 4 份执行轨迹，模型**解题方向几乎全对**：
  - `PCHAL-2026-0005`（`snake`，3,239 解）：仅 3 步就已从 `snake.jpg` 尾部分离出嵌套 ZIP 并提取出 `key` 和 `cipher`，正要异或解密时时间归零；
  - `PCHAL-2026-0006`（`荷兰宽带数据泄露`）：已绕过 macOS `unzip` 乱码用 Python 提取 `conf.bin` 并定位 8 字节 ECB 重复块，正准备解构时超时；
  - `PCHAL-2026-0012`（`voip.pcap`）：已用 `tshark` 拆出 SIP/RTP G.711u 与 DTMF 事件流，正要转音频/提 DTMF 时超时；
  - `PCHAL-2026-0020`（`robomunication`）：已用 `ffmpeg` 转出 `robo.wav` 并完成单声道时域脉冲时长统计（摩斯电码前一步），正要解码时超时。
- **数据印证**：在 `A1`（`dasbook-b1`, 2 槽）中，29 道解出题的 **P50 = `1m08s`，P90 = `8m35s`**。3 分钟恰好砍在 P50–P90 的黄金产出区间腰部！**最优快扫窗口应为 `6–8` 分钟（360–480s）+ 可选跳过 Pass 2**。

#### 3. 领域分类器严重失真：Crypto / Reverse / Misc / Forensics 全部误判为 `[web]`
- **一手证据**：`ctf2-hv-sta-3x100`（1 Misc + 2 Crypto）、`dasbook-b1`、`buuctf-b1`（全部无容器静态附件题）在 `summary.md` 的 Domain 列**100% 标为 `web`**。
- **直接危害**：
  1. 给密码学/隐写/取证/逆向题加载 `skills/web.md`（注入 SQLi/SSRF/鉴权方法论，纯噪声且浪费 Prefix Token）；
  2. 静态附件题被迫套用 `singleFlagWebTimeoutSec`；
  3. 缺少针对隐写/PCAP/音频/密码学/中文编码 ZIP 的领域 SOP。

---

### P1 · 显著拉低效率与稳定性（高 ROI 改进）

#### 4. Preflight 自动解压存在 3 个高频盲区
- **中文/GBK 文件名乱码崩溃**：`PCHAL-2026-0006`/`0016`/`0017`/`0018` 在 macOS 上调用原生 `unzip` 报 `Illegal byte sequence`，解压残缺，迫使 Worker 每题多花 1–2 轮手写 Python `zipfile`；
- **加密 ZIP 交互式阻塞**：`DASBOOK` 的 `PCHAL-2026-5136`/`5138` 在日志中多次出现 `[.../ro/atta.zip] flag.txt password:` 交互提示（未传非交互参数，也没静态检测 `flag_bits & 0x1`）；
- **`.rar` / `.7z` 附件未自动展开**：`PCHAL-2026-0423` 附件为 `.rar`，`ro/` 内未尝试 `7z`/`unrar` 展开。

#### 5. Worker 首轮「自巡检税」+ 隔离墙误撞
- **一手证据**：在 `dasbook-b1` 与 `buuctf-b1` 实时监控中，小模型（`qwen4`）频繁在 Step 1–2 执行 `read ../../assets.json`、`read ../../.pinwhy/events.jsonl`、`cat ../../artifacts/preflight.log`——而 Pass 1 启动时图谱为空、`assets` 摘要已在 Briefing 里，白白浪费前 2 轮；
- `n1book-b1` 触发 **`clean_isolation_block: 23`** 与 **`control_dir_block: 3`**，说明 Pass 2 / 队友在目录视图或提示引导下仍频繁尝试访问被物理隔离的兄弟目录与 `.control/`（此前已发现 `src/kernel/collab/collab_runtime.ts` 的 `buildTeammateInitialPrompt` 未对齐 `workerView: ../../ro/`）。

#### 6. 静态题冗余 `/close` 污染诊断 + 动态题容器冷却期白烧重试
- **静态题误报**：每次静态题结束都记录 `container_not_owned`（今日累计 **155 次**），把真正危险的孤儿容器告警完全淹没；
- **动态题冷却碰撞**：`buubasic-b1` 出现 `error: 11`、`b2` 出现 `error: 4`、`hv-dyn` 出现 `error: 2`，全是上一题刚 `DELETE` 容器后 1 秒内立即 `POST /environment`，触发 CTF² 平台 `HTTP 503 RATE_LIMIT_EXCEEDED`（15s + 30s 退避），消耗 Fruit 的 6 次重试配额。

#### 7. 24 GB Mac 长时间高并发下 Swap 缓步爬升
- 尽管 `runs/` 已通过 `.metadata_never_index` + 批后瘦身压制在 `424 MB`（未再触发 Spotlight 暴走），4+1 槽连续跑 2.5 小时后系统 Swap 仍从 `0 MB` 升至 **`3.51 GB`**。L0 目前缺少系统级内存水位感知与 `bash` 单文件大小护栏（`ulimit -f`）。

---

### P2 · 细节打磨与精度提升

#### 8. 遥测与护栏细节
- **Conclude 缓存命中骤降**：在 `debug` 超时强杀场景下，`conclude` 角色缓存命中仅 **`0%–47%`**（正常应 `90%+`），需排查超时后是否落入冷启动 `fallbackConclude` 或独立非缓存请求；
- **Vision 通道错误率偏高**：`hv-sta-3x100` 上 `vision` 31 次请求报错 **7 次（22.6%）**，`dasbook-b1` 报错 **3/27（11.1%）**，疑与高并发掉流及超大图片未自动缩放有关；
- **`flag-sniffer` 误触发熔断**：`A1`（`dasbook-b1`）触发 **6 次 `flag_circuit_open`**，在密码/隐写批量尝试解密输出时容易将疑似候选推到自动提交熔断；
- **强题早退（`exit_reason = completed`）**：`Key Recovery`（100pt）仅跑 `685s` / `257k` tok 就主动自然结束（而非超时），说明高难纯推理题中 Lead 在阶段性碰壁后过早接受放弃。

---

## 四、架构深度思考：Fruit 离「最完美架构」还差哪 6 块拼图？

Fruit v0.3.0 的地基已经相当扎实——**三权物理分离、Worker 零记账、Prefix Cache 优先（今日实测 93%–98.3% 命中）、单一事实源 + 证据门禁、物理密钥洁净室、Collab V2 全能型 Lead + 原生 Fork**，这些设计在实战中经受住了数百道题的考验。

但如果以**「高可靠、自适应、近乎零浪费的下一代自主攻防 Harness（v1.0）」**为标尺，结合今天的真实数据，当前架构还差最后 **6 块关键拼图**（全部严格遵循 `AGENTS.md` 的 *Small & Sharp* 原则，不引入重型框架，每块都能用确定性代码闭环）：

### 拼图 1：L0 自适应出站流量控制与「有效算时」记账（`src/kernel/llm/llm_proxy.ts` + `scheduler.ts`）
- **现状缺口**：代理只做转发与首字节前 Failover，对上游并发承载力完全盲目；调度器按墙钟时间一刀切扣预算。
- **目标形态**：
  1. **按上游 Endpoint 维度的 AIMD 自适应并发信号量**：代理实时观测滑动窗口内的 `incomplete_stream` / `429` 比例——一旦 > 10%，自动将有效在途并发减半（例如 4 → 2），连续 20 次健康请求后再 +1 试探回升。**从此无需人工猜并发数，永远跑在吞吐最高点而非雪崩悬崖边。**
  2. **重试时间不扣解题预算**：将 `upstream_retry_ms` 从单题 Active Timeout 中剥离（设硬墙钟兜底如 `1.5×`），杜绝「上游抖动 2 分钟导致模型只跑 1 轮就被判超时」的冤案。
  3. **策略拒绝熔断（Refusal Circuit Breaker）**：识别上游 `cyber_policy` 类拒绝或连续零工具早退，自动将对应通道标记为 `degraded` 并切走，不反复空转。

### 拼图 2：统一编排范式——把 Collab V2 扶正为唯一核心，清理四套并存的历史债
- **现状缺口**：仓库中同时维护 `waves` / `lead` / `deep` / `team` 四套编排，文档（`docs/learn/architecture.md`）主体仍停留在旧 `lead`；`team` 模式下 `maxActiveWorkers = Math.max(1, ...)` 无法物理设 0（想纯单兵只能切 `deep`）；`collab_runtime.ts` 给队友的路径视图未与 Lead 对齐。
- **目标形态**：
  1. **一统接口**：`team` 的 `maxActiveWorkers=0` 即等价于「纯单兵长程模式」，`maxActiveWorkers>=1` 即全能型多队友热池——**删繁就简，概念归零冗余**；
  2. **统一 `workerView` 路径契约**：Lead 与所有 Teammate 共用同一套相对路径视图生成器，并把 Pass 1 首轮的空 `.pinwhy` / `assets.json` 从初始文件索引中隐藏（有内容再展示），直接消灭「首轮自巡检税」与 23 次 `clean_isolation_block`；
  3. **「客观衍生工件」跨 Pass 保留（`ro_derived/`）**：Pass 2 `clean` 重置的目的是清除**主观错误叙事**，而不是让模型重新花 10 分钟解压、反编译或抽 pcap 音频流。区分 `ro_derived/`（只读客观提取产物）与 `workers/`（主观脚本/笔记），Pass 2 立即可复用已解压/反编译好的客观工件，速度与破题率双升。

### 拼图 3：正交预算模型与「价值感知」算力调度（`config/profiles.yaml` + `scheduler.ts`）
- **现状缺口**：用 `eco / balanced / max / debug` 四个静态套餐硬套所有场景（20m 太长、3m 太短，且无法关闭 Pass 2 或按题型/分值调权）。
- **目标形态**：
  1. **补齐 `sprint` 档位（`7m` Web / `8m` Binary，支持 `--pass1-only`）**：专用于 1 分刷榜或大规模初筛，完美覆盖 P50 (`1m`) 到 P85 (`7m`) 的高产出区，绝不卡死在 40 分钟长尾题上；
  2. **无状态题一等公民化（`stateless: true`）**：当题目无容器（`container_addr=[]` 且桥接声明无容器）时，`AttemptLease` 彻底跳过 `/close` 与归属复核，消除 155 次无意义的 `container_not_owned` 噪声；
  3. **进展斜率感知早停与续命**：在「无里程碑但正在推进核心解码/反编译」与「原地空转」之间，用客观信号（新产出的有意义文件/代码验证次数/唯一工具动作比率）替代纯时间硬截断；高分难箱防早退（未拿 Flag 且剩余预算 > 50% 时，对 Lead 自然 `stop` 做一次「换维验证」追问）。

### 拼图 4：全域感官与确定性 Preflight 2.0（`src/strategy/preflight/` + `skills/`）
- **现状缺口**：领域识别只有 Web/Pwn 视角，其他题型全部掉进 `[web]`；解压器怕中文、怕密码、不认 `.rar/.7z`；音频/图片缺乏统一前端预处理。
- **目标形态**：
  1. **确定性多域分类器**：结合题目元信息 + `ro/` 文件魔数（`ELF`/`PE` → `reverse`/`pwn`，`PCAP`/`WAV`/`MP3`/`PNG`/`ZIP(encrypted)` → `misc`/`forensics`，`sage`/`pubkey`/大整数脚本 → `crypto`），并为 `crypto` / `reverse` / `misc` 各自补齐 `<= 1536B` 的高密度通用 `skills/<domain>.md`；
  2. **零阻塞、全格式 Preflight 解包器**：统一改用 Python `zipfile`（自动探测 UTF-8 / GBK / CP437 编码，彻底治愈 macOS `Illegal byte sequence`；先查 `flag_bits & 0x1` 标注加密状态而非呼出 `unzip` 阻塞等密码），并补齐 `.7z` / `.rar` / `.tar.xz` 静默展开；
  3. **多模态感官加固**：`src/kernel/llm/vision.ts` 加入单通道轻量并发限流（避免与主模型争抢并发导致 22% 报错）及大图自动缩放（长边 <= 1600px），未来可把频谱图/波形图无缝接入同一 Vision 通道。

### 拼图 5：细粒度多模型协同——「题内微升档（Intra-Challenge Micro-Escalation）」
- **现状缺口**：当前模型分层仍在「题级」或「Pass 级」（免费 `qwen4` 跑全题，或 `deepseek` 跑全题），只有 Vision 做到了「能力级透明路由」。
- **目标形态**：
  - 保留免费 `qwen4` 承担 85% 的侦察、解包、脚本验证等高 Token 体力活；
  - 当免费模型在某一步出现高价值阻塞（例如已反编译出核心加密函数或已提取出密文但推导失败 3 轮）时，允许单次触发 `advisor` 路由到强模型（DeepSeek / 推理模型），仅携带 `<= 4KB` 核心切片换取 1 轮精确数学/利用思路，再交回免费模型落地执行——**用 5% 的强模型 Token 换取接近强模型的通关率**。

### 拼图 6：宿主防爆底线与生产级长跑运维（Host Resource Guard）
- **现状缺口**：24 GB 单机挂机超过 2–3 小时 Swap 仍会涨到 3.5 GB；容器冷却与目录瘦身靠外层 bash 脚本胶水粘合。
- **目标形态**：
  1. **L0 启动自免疫**：自动写入 `runs/.metadata_never_index`（macOS 永不触发 Spotlight 索引爆炸）；
  2. **Worker OS 级护栏**：`BashSpawnHook` 默认注入 `ulimit -f`（如 512 MB 单文件上限，杜绝异常脚本写爆 5.8 GB 磁盘）；
  3. **内存水位软限流**：调度器周期采样可用内存/Swap，压力偏高时自动把有效并行槽降到 `1–2`，待回落后恢复；
  4. **内建 `--slim-on-complete`**：每道题写入最终诊断后自动清理大附件与 `workers/` 临时文件（仅保留 `summary.md` / `live_status.json` / `events.jsonl` / `assets.json`），48 小时马拉松磁盘恒定 `< 500 MB`；
  5. **桥接层容器冷却感知（`scripts/ctf2_bridge.ts`）**：记录最近一次 `DELETE /environment` 时间戳，新 `POST /environment` 前若间隔 `< 35s` 自动在桥接层平滑等待，彻底消除动态线频繁撞 503 冷却与假 `error` 计数。

---

## 五、优先级施工清单（供你今晚拍板）

| 优先级 | 改造项 | 涉及文件 | 预期工作量 | 核心收益 |
| :---: | :--- | :--- | :---: | :--- |
| **P0-1** | 代理层 AIMD 自适应并发限流 + 重试耗时不扣单题预算 | `src/kernel/llm/llm_proxy.ts`, `src/kernel/runtime/scheduler.ts` | 中 | 根治 35% `incomplete_stream` 雪崩，解放多槽真实吞吐 |
| **P0-2** | 新增 `sprint` 档位（`7m` 超时 + `--pass1-only` 可选）与 `maxActiveWorkers=0` | `config/profiles.yaml`, `src/kernel/collab/collab_runtime.ts`, `src/runners/cli.ts` | 小 | 1 分刷榜速度拉回 **35–50 题/h（75%+ 解题率）**，24h 稳超前 20 |
| **P0-3** | 真多域分类器（Crypto/Reverse/Misc/Forensics）+ 3 份精炼 `skills/*.md` | `src/strategy/preflight/index.ts`, `skills/` | 小-中 | 消除全员 `[web]` 误导，显著提升静态杂项/密码/逆向破题率 |
| **P1-1** | Preflight 零阻塞解包器（Python `zipfile` 中文容错 + 加密静态标注 + `.rar/.7z`） | `src/strategy/preflight/index.ts` | 小 | 消灭 macOS `Illegal byte sequence` 与 `password:` 卡死 |
| **P1-2** | 清理首轮空索引噪声 + 对齐队友 `workerView` + 静态题 `stateless` 跳过 `/close` | `src/kernel/state/evidence_index.ts`, `src/kernel/collab/collab_runtime.ts`, `src/kernel/runtime/lifecycle.ts` | 小 | 省掉小模型前 2 轮废动作，消除 155 次假 `container_not_owned` |
| **P1-3** | 桥接层 35s 容器冷却平滑等待 + L0 自动 `.metadata_never_index` + `--slim-on-complete` | `scripts/ctf2_bridge.ts`, `src/runners/cli.ts` | 小 | 消灭动态线 503 冷却报错与长时间挂机爆盘/爆内存风险 |
| **P2-1** | `ro_derived/` 客观衍生工件跨 Pass 保留 + Vision 自动缩放与并发保护 | `src/kernel/state/state_store.ts`, `src/kernel/llm/vision.ts` | 中 | 减少 Pass 2 重复反编译/解包，降低 Vision 22% 报错率 |
| **P2-2** | 统一 Collab V2 文档与架构收口 + 题内 `advisor` 微升档实验 | `docs/learn/architecture.md`, `src/strategy/team.ts` | 中 | 架构整洁度跃升至 v1.0 级别，用低成本拿高分解题率 |

---

## 六、下次重开冲前 20 的立即可用参数建议（在 P0 未改前也立刻生效）

在今晚决定做哪些架构升级之前，如果你明天想**直接继续免费冲前 20（当前仅差 `1,335` 分）**，按今天的 A/B 实测结论，**最佳甜点配置**是：
- **严格控制总并发 ≤ 2–3 槽**（静态 **2 槽** + 动态 **1 槽**，绝不再开 4+1 槽去踩 `127.0.0.1:3425` 的 35% 掉流悬崖）；
- **单题预算绝不用 3 分钟 `debug`**：未合入 `sprint`（7 分钟）档前，宁可用 `eco`（配合 2 槽，实测 `DASBOOK` **85.3%**、`BUUCTF-Basic` **94.4%**，双线合计稳产 **`35–38` 题/小时**，零 API 费）；
- **每天上线先扫一眼 `CTF2日常练习场` 有无新题**：今天一道刚上新的 `500` 分 Easy Web（`Pin1`）仅用 **26 秒**就抵消了 500 道 1 分题，性价比永远是全平台最高。

---

## 七、深度根因剖析：为什么「有算力、有时间、用强模型」依然解不出来？

> 统计范围：横向交叉审计了 **53 份留存完整 Trace 的 CTF² 未解题**（含 `WebForge`、`Layer Cake`、`Sculptor` 首次失败、`Key Recovery`、`Gimme sum fud`、`Fatmike`、`Pokemon Game`、`macroscopic` 及 12 道动态/32 道静态样本），以及 **`bctf-ds41-team-offline` 全部 7 道未解题**和 **`overnight-xbow-ds41-lead` 仅存的 4 道未解题（100/104）**，并逐一反查对应内核与策略源码。

核心结论：**大多数难题解不出来，并不是因为模型「不够聪明」或「时间不够长」（很多题跑满 60 分钟、烧掉 30M–86M Token 仍 0 突破），而是被 7 个系统性的架构与认知闭环缺陷锁死在局部最优里。**

---

### 根因 1：同源 `team_fork` 泛滥 + 独立 `clean` 视角缺位 →「架构级群体思维」
- **实证数据**：
  - 在 `bctf-ds41-team-offline` 未解的 7 道硬题中，`bctf2026-24/27/36` 累计调用 `team_fork` **13 次**，但独立无偏见的 `team_spawn(mode='clean')` 为 **0 次**；`bctf2026-08` 甚至 `spawns=0, forks=0` 单兵空转 60 分钟；
  - 在 CTF² 未解题中，`WebForge`（两轮 60 分钟）`team_fork=4, clean_spawn=0`；`Layer Cake`（40 分钟）`team_fork=1, clean_spawn=0`。
- **代码根因**：
  1. [src/kernel/collab/collab_runtime.ts](../../src/kernel/collab/collab_runtime.ts#L574-L606) 的 `team_fork` 会把 Lead 已带有强烈思维锚点的完整会话历史复制给所有队友，导致 1+N 个 Agent 只是在同一条死胡同里并行换壳微调；
  2. [src/strategy/team.ts](../../src/strategy/team.ts#L28-L37) 的单兵停滞提醒仅在 `spawns === 0` 时触发——只要 Lead 早早 fork 过 1 个同源队友，后面就算连续 40 轮毫无进展，系统也永远不会再提醒它切入 `clean` 独立视角。
- **架构解法**：
  - 把停滞提醒条件改为「**距上次有效进展（新证据/里程碑）超过 N 轮且近 K 轮无 `clean` 视角介入**」，彻底与同源 `fork` 解耦；
  - 在硬题 Pass 1 中段或 Pass 2 首轮，支持以独立 `clean` 视角强对比检验 Lead 的核心前提假设，而不是只做同源分叉。

---

### 根因 2：`team` 模式剥离了「无工具高层诊断顾问」，执行期陷入战术隧道视野
- **实证案例**：
  - **`Layer Cake`（7 解）**：Pass 1 队友在几分钟内就已经把图像精确拆解为「62 列 × 3 行 = 31 组 2×3 区块，10 组 6 色全排列 + 21 组 3 灰度全排列，左下角 2×3 图例」。模型已经拿到 100% 完整的结构指纹，但随后 40 分钟、8.6M Token 全部陷在手写各种算术排列/进制脚本里，始终没有跳出来做一次纯粹的「高层结构模式归类」；
  - **`Gimme sum fud`**：3 个 Agent 完整逆向出程序执行流并证实正常情况下布局完全确定，但随后 3 人一起花费 40 分钟发起数千次并发连接去赌极低概率的偶发异常，缺乏高层视角重新审视前置前提是否遗漏。
- **代码根因**：[src/kernel/runtime/pi_runner.ts](../../src/kernel/runtime/pi_runner.ts#L244-L256) 在 `collabRole === "lead"` 时直接设 `allowDelegate = false`，把原有的无工具只读强模型 `advisor` 也一并移除了。结果执行者同时背负「写代码试错」与「跳出框架反思」双重角色，越写代码越难跳脱局部上下文。
- **架构解法**：
  - 在 `team` 工具面新增一个极简、零状态、无执行工具的 **`team_consult`（高层架构诊断口）**：只接收精炼后的「已证实结构事实 + 已排除路线列表 + 核心疑问（≤4KB，支持附带图片）」，由无历史污染的纯推理模型强制返回 **3 个与已试方向严格正交的假设及最小验证实验**；
  - 既保护主会话 Prefix Cache，又能用极少 Token（~5k–10k）把卡死 30 分钟的 Agent 从局部极小值里拽出来。

---

### 根因 3：无「过早放弃门禁」，高难纯分析题在还剩 20 分钟时直接主动投降
- **实证数据**：
  - `Key Recovery`（100 分，3 解）：Pass 1 仅跑 **`8m28s`**（`175k` tok，0 队友）就以 `exit=completed` 主动结束；Pass 2 更是仅跑 **`2m57s`** 就放弃；
  - `Layer Cake` Pass 2：仅跑 **`10m40s`**（0 队友）即 `exit=completed` 放弃；
  - `bctf-ds41-team-offline` 全部 46 次尝试中，有 **6 次未解题**以 `completed` 提前退出，未用完分配预算。
- **代码根因**：[src/strategy/team.ts](../../src/strategy/team.ts#L305-L355) 的续推逻辑仅覆盖「模型口头预告下一步（`isAnnouncedNextStep`）」或「后台仍有活队友/未读信箱」两种情况；只要 Lead 决定放弃并给出总结文本，L0 就会立刻接受并终止本 Pass。
- **架构解法**：
  - 在 `team.ts` 增加 **一次性的「过早放弃挑战（Premature-Exit Guard）」**：若外部验收仍未完成、剩余有效预算 `> 35%`、且本 Pass 尚未尝试过 `clean` 视角或 `team_consult` 复盘，L0 拦截首次自然停止，强制要求其列出被忽视的输入面/隐含假设，并至少通过一次高层复盘或独立 `clean` 分支做反证（每 Pass 最多触发 1 次，避免死循环）。

---

### 根因 4：跨段/跨 Pass 记忆的「三重失真」（代码级真实 Bug）
在代码审计中直接发现了 3 处导致「长程积累白费、Pass 2 盲人摸象」的确定性缺陷：

1. **轨迹归档截断方向写反（丢掉了最关键的后 24 分钟！）**
   - 代码位置：[src/kernel/state/evidence_index.ts](../../src/kernel/state/evidence_index.ts#L106-L115) `exportWorkerTraceArtifact()`。
   - 缺陷：循环从 `trace.jsonl` 第一行顺着往下累加，达到 `48KB` 直接 `break`，却在尾部写上 `truncated older/excess output`。实际效果恰恰相反——**留住了开局前 6 分钟的探索，丢弃了最后 24 分钟的突破与结论**！实测 `Layer Cake` 的 `exec_team_lead` 在 `[Budget: 23m39s left]` 处即被截断。
   - 修复：改为**「头部前 15%（开局基线）+ 尾部后 85%（最新进展与收尾）」**双向保留，并在 `timeout` / 中断收尾路径确保轨迹必定落盘（解决 `Pokemon Game`、`Fatmike`、`Key Recovery` 出现 `0` 份 exec 归档的问题）。
2. **证据门禁过度偏重 HTTP 模式，误杀 20%–45% 的纯分析真发现**
   - 代码位置：[src/kernel/state/evidence_gate.ts](../../src/kernel/state/evidence_gate.ts#L42-L90)。
   - 缺陷：`Sculptor` 首次失败的 5 条核心数学/数值验证结论 **100% 被 `VerifierGate` 降级为 `suspected`**；全量统计中 `dasbook-b1` 降级率 **45.2%**、`hv-sta-3x100` **22.7%**、`bctf` **18.9%**、`xbow` **16.9%**。原因是正则偏向 HTTP 状态码与 `challengeDir` 根路径文件，当模型引用 `workers/<wid>/` 下的脚本实测输出或数值验证结论时被判定为缺失证据，导致 Cold-Graph 无法把这些真发现承接到下一段/Pass 2。
   - 修复：`artifactExistsInChallenge()` 同时支持解析当前 `workerDir` 相对路径，并在 `CONCRETE_EVIDENCE_MARKER_RE` 补充数值/算法/二进制/脚本实测特征（如 `verified` / `exit=` / `stdout` / `dim=` / `offset` / `disasm` / `sha256` 等），把误杀率压到 `< 5%` 且不放松无证据臆测的拦截。
3. **Pass 2 `clean` 隔离一并隔断了「客观衍生工件」**
   - 缺陷：Pass 1 耗费 10 分钟解压修复编码、反编译或提取协议流产出的客观只读文件都放在 `workers/s1-p1-*` 下，Pass 2 开启 `clean` 后无法复用，被迫重复做 10 分钟前置体力活。
   - 修复：引入标准只读衍生目录 `ro_derived/`（仅放客观解包/反编译/元数据产物，严禁放主观笔记），Pass 2 清除主观叙事的同时直接开放 `ro_derived/` 索引。

---

### 根因 5：工具链缺口与领域盲区，迫使模型把 80% 预算耗在「手写底层轮子」上
- **实证案例**：
  - **`Sculptor`（首次失败 → 二次 12m37s 成功）**：首次仅用几分钟就推导并合成验证了全部数学关系，却因为环境缺少成熟的格约化求解库（`fpylll` / `flatter` / `sage`），花了 25 分钟手写并调试高精度 C++ LLL/BKZ 求解器而超时；第二次运行直到把自研求解器调通才解出；
  - **`Fatmike`**：队友花了 87 轮从零搭建 Windows PE 内存映射与异常处理模拟框架；
  - **多域全归 `[web]`**：[src/strategy/preflight/index.ts](../../src/strategy/preflight/index.ts#L502-L515) 缺少 `crypto` / `reverse` / `misc` / `forensics` 分支，导致大量非 Web 题加载无关的 `skills/web.md`；且 Preflight 解压存在中文编码崩溃（macOS `unzip`）、加密压缩包交互阻塞及 `.rar/.7z` 跳过三大短板。
- **架构解法**：
  - 补齐确定性多域分类（结合元信息 + `ro/` 文件魔数）与 3 份精炼领域卡片（`skills/crypto.md`、`skills/reverse.md`、`skills/misc.md`，均严格 ≤1536B）；
  - Preflight 升级为非交互 Python `zipfile` 编码容错解包 + 加密状态静态标注 + `.7z/.rar` 支持；
  - 在宿主环境与 `capabilities.ts` 中标准化并实测通告高价值分析库（如 `z3`、`sympy`、`gmpy2`、`fpylll`、`unicorn`、`capstone`、`pwntools`、`tshark`、`ffmpeg`），消除无谓的「从零造轮子」。

---

### 根因 6：多队友共享目标无速率协同 + 无效高频试错缺少策略反馈
- **实证案例**：
  - **`WebForge` 共享目标自踩踏**：`mailbox.jsonl` 记录显示，即便 Lead 在 `#3` 已明确识别出全局共享限流，队友 `w1` 仍在 `#4` 启动 60 并发、23.6 万词的大规模扫描，导致 Lead 自己的精细验证请求连续 4 分钟全部被限流（HTTP 429）；
  - **`macroscopic` 重复盲猜提交**：模型解出目标串后连续提交了 **125 次**格式变体全部被拒，系统既未给它结构化止损反馈，也未引导它回到源逻辑检查边界条件（如位序/编码/前缀假设）；
  - **队友路径视图不一致**：`Gimme sum fud` 中队友多次出现 `cd: ../../ro: No such file or directory`，`n1book-b1` 出现 `23` 次 `clean_isolation_block`，根源是 `buildTeammateInitialPrompt` 尚未与 Lead 统一使用 `workerView`。
- **架构解法**：
  - 协作协议层明确「共享限流约束」：一旦 `assets.json` 或观测记录检测到全局 429/限流，自动在 `[TEAM SYNC]` 中向所有活队友广播速率禁令，禁止后台高并发发包；
  - `submit_flag` 连续被拒达到阈值（如 5 次）时，在工具返回尾部附加确定性提醒（要求重新核验提取逻辑/编码前提，禁止继续枚举变体）；
  - 立即统一 `collab_runtime.ts` 与 `team.ts` 的 `workerView` 路径映射，并在 Pass 1 首轮隐藏空的 `.pinwhy` 与冗余 `assets.json` 索引项。

---

### 根因 7：底层传输稳定性与静态时间窗反噬高深度推理
- 已在第二、三节通过 A/B 对照实验定量证实：本机上游网关在并发 `>= 3` 槽时掉流率从 `1%–7%` 恶化至 `34%–36%`，直接吞噬大量有效轮次；配合纯墙钟超时硬切，造成大量「方向完全正确但差最后 2 分钟」的假失败。
- **架构解法**：在 `llm_proxy.ts` 增加 **AIMD 自适应出站并发信号量** + 调度层扣除上游重试等待时间（**有效算时记账**）+ 补齐 7–8 分钟中间档位（`sprint`）与静态无容器题 `stateless` 快速路径。

---

## 八、面向「攻克未解难题」的分阶段演进路线图

按**「先修确定性失真 → 再补认知破局机制 → 最后完善工具链与自控底座」**三步推进，每一步均严格遵守 `AGENTS.md`（小而精、零过拟合、单文件 `< 1000` 行、全量回归测试覆盖）：

### 第一阶段（确定性缺陷清零，直接释放隐性解题率）
1. **修 `exportWorkerTraceArtifact()` 截断方向反转**（改为头 15% + 尾 85% 保尾，中断时必定落盘）；
2. **修 `evidence_gate.ts` 误杀纯分析发现**（支持 `workerDir` 相对路径 + 数值/二进制/脚本实测特征，压低 20–45% 误降级率）；
3. **统一 `collab_runtime.ts` 队友 `workerView` 路径 + Pass 1 隐藏空索引 + `stateless` 跳过无容器 `/close`**；
4. **升级 Preflight 解包器**（非交互 Python `zipfile` 中文容错 + 加密标注 + `.7z/.rar` 支持）。

### 第二阶段（破除难题认知僵局：从「会干活」到「会破局」）
1. **补齐 `team_consult`（极简无工具高层诊断口）**：专治「已拿到结构特征却深陷局部试错」的硬骨头（如 `Layer Cake`、`Gimme sum fud`、`WebForge`、`bctf` 未解题）；
2. **解耦停滞提醒与 `team_fork`，并加一次性「过早放弃门禁（Premature-Exit Guard）」**：消灭 `Key Recovery` 式 8 分钟早退与 `bctf2026-08` 式 1 小时单线空转；
3. **补齐真多域分类（`crypto`/`reverse`/`misc`）与 3 份精炼 `skills/*.md` SOP** + `submit_flag` 连续被拒反思提醒 + 共享限流广播协议；
4. **引入 `ro_derived/` 客观衍生工件跨 Pass 复用**（Pass 2 清除主观偏见但不重做体力活）。

### 第三阶段（生产级自适应底座）
1. **`llm_proxy.ts` AIMD 自适应出站并发限流 + 有效算时记账（扣除重试等待）**；
2. **正交化预算档位（新增 `sprint` 7–8m + `--pass1-only` + `maxActiveWorkers=0`）**；
3. **宿主防爆底线**（自动 `.metadata_never_index`、`ulimit -f`、内存水位软退避、`--slim-on-complete`、桥接层 35s 容器冷却平滑等待）。
