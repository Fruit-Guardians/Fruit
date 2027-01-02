# Reference：CLI、配置档、环境变量与落盘契约

本页是 Fruit 所有**命令参数、配置档、环境变量、`runs/` 落盘结构与事件契约的唯一权威事实源（One Home Per Fact）**。工作原理见 [Learn](../learn/architecture.md)。

---

## CLI 命令与全量参数（`src/runners/cli.ts`）

| 命令 | 支持参数 | 用途 |
| :--- | :--- | :--- |
| `npm start -- [opts]` | `--profile <eco\|balanced\|max\|debug>` `--orchestration <team\|deep\|waves>` `--max-live-workers <N>` `--max-concurrency <N>` `--only <c1,c2>` `--resume <runs/id>` `--run-id <id>` `--runs-dir <dir>` `--arena <id>` `--base-url <url>` `--token <tok>` `--offline` / `--no-internet` `--plain` | 运行评测批次（默认 `balanced` + Collab V2 `team` 全能型 Lead，可选 `deep` / `waves`；旧 `--orchestration lead` 自动告警映射至 `team`；`--offline` 严格禁止 Worker 出公网）；`--arena` 选择赛事平台适配器（默认 `tsecbench`，可传 `src/arenas/` 内置 id 或外部适配器模块路径，见 [Arena Adapters Guide](../guides/arena-adapters.md)） |
| `npm run mission -- [opts]` | `--target <u1,u2>` `--repo <path>` `--goal "<text>"` `--domain <name>` `--orchestration <team\|deep\|waves>` `--max-live-workers <N>` `--allow-host <h1,h2>` `--deny-host <h1,h2>` `--budget-sec <N>` `--max-waves <N>` `--allow-private-gateways` `--offline` `--profile <name>` `--run-id <id>` `--runs-dir <dir>` `--mission-id <id>` | 脱离评测平台的自主安全评估（显式 Fail-Closed 作用域，默认 `team`，兼容 `deep` / `waves`） |
| `npm run ask -- [opts]` | `--question "<text>"` `--model <id>` `--profile <name>`，或通过 stdin 传入 JSON `{ question, history?, contextSummary?, model? }` | 零工具纯只读分析通道（供 CLI 与 Studio Chat 调用） |
| `npm run doctor` | `[--arena <id>] [--base-url <url>] [--token <tok>] [--plain]` | 起跑前体检（Node 22、Pi/codemode、tmux、基于 `config/tools.yaml` 的实测工具链/同名冲突/Tier 1 缺口、OS 沙箱、LLM 与所选赛事适配器 `Arena[<id>]` 连通性） |
| `npm run clean-orphans` | `[--arena <id>] [--base-url <url>] [--token <tok>]` | 只读列出活跃/启动中候选及跳过原因；不发送关闭请求（经所选赛事适配器 `listCleanupCandidates`） |
| `npm run report -- <runs/id>` | `[--plain]` | 基于 `events.jsonl` 与 `llm_proxy.jsonl` 同源离线重建 `summary.md` 与 `live_status.json` |
| `npm run inspect -- <runs/id/code>` | `[--limit <N>] [--all]` | 输出单题时间线、`finish_reason` 分布、护栏计数与图谱摘要 |
| `npm run evolve -- <runs/id>` | — | 基于全批次 Trace 生成策略复盘与演化建议简报 |
| `npm run verify` / `verify:all` | — | `hygiene + typecheck + build + npm test`（`verify:all` 额外执行 Studio typecheck 与测试） |

---

## 内置 Profile 配置档（`config/profiles.yaml`）

| 字段 | `eco` | `balanced`（默认） | `max` | `debug` |
| :--- | :---: | :---: | :---: | :---: |
| `model` / `plannerModel` | `deepseek-flash` / `deepseek-flash` | `deepseek-flash` / `deepseek-flash` | `deepseek-flash` / `deepseek-v4-pro` | `deepseek-flash` / `deepseek-flash` |
| `orchestration` / `maxLiveWorkers` | `team` / `3` | `team` / `5` | `team` / `6` | `team` / `4` |
| `maxConcurrency` | `3` | `3` | `3` | `2` |
| `hotForkWorkers` / `pass2Workers`（Waves） | `1` / `1` | `2` / `3` | `3` / `4` | `2` / `3` |
| `singleFlagWebTimeoutSec` / `Binary` | `1200` / `1800` | `1800` / `2400` | `1800` / `2400` | `180` / `240` |
| `multiFlagInitial` / `Bonus` / `MaxTimeoutSec` | `1800` / `600` / `3600` | `2400` / `720` / `4200` | `2400` / `720` / `4200` | `300` / `120` / `600` |
| `maxTurnsWeb` / `maxTurnsBinary` | `12` / `18` | `14` / `20` | `16` / `24` | `10` / `14` |
| `contextResetTokens` / `enableCodemode` | `650000` / `true` | `650000` / `true` | `650000` / `true` | `650000` / `true` |
| `totalBudgetSec` / `endgameNoNewSec` / `endgameGraceSec` | `28200` / `600` / `300` | `28200` / `600` / `300` | `28200` / `600` / `300` | `3600` / `120` / `60` |
| `allowHint` | `"false"` | `"false"` | `"false"` | `"false"` |

> 若仅通过 `DEEPSEEK_MODEL` 切换主模型且未配置独立 `FRUIT_PLANNER_BASE_URL`，`plannerModel` 自动跟随 `DEEPSEEK_MODEL`。

---

## 工具清单单一事实源（`config/tools.yaml`）

Fruit 全部可探测 CLI、Python 库、唯一保留的无头浏览器助手 `src/tools/browse.py`、跨平台字典目录与 `doctor` 的 Tier 1 能力缺口规则统一在 [config/tools.yaml](../../config/tools.yaml) 中维护：
- **分级准入**：`tier: 1` 为模型离线无法手搓的引擎/离线权重/框架知识库/协议栈，`tier: 2` 为每类只留 1 个的高频标准 CLI/库；每条均记录 `why` 与 `hosted` 边界（`why` 绝不灌入 LLM Prompt）。
- **三处联动**：`src/strategy/preflight/capabilities.ts`（运行时探测、Verified-or-Hidden 冲突过滤、多 Python 差集与 Tier 1 优先排序）、`scripts/setup_tools.sh`（跨平台零 `sudo`、零 `/opt` 安装到 `~/.local`）与 `tests/state_and_graph.test.ts`（`hosted: true` 条目与 `docker/Dockerfile.hosted` 静态防漂移校验）全部直接消费此文件。

---

## 环境变量参考

### Engine 环境变量（样本见 `.env.example`）

| 变量 | 默认值 / 说明 |
| :--- | :--- |
| `FRUIT_ARENA` / `FRUIT_ARENA_MODULE` | 赛事平台适配器 id（默认 `tsecbench`；可选任意内置 id 或 `FRUIT_ARENA_MODULE=/abs/path/adapter.mjs` 外挂模块；`--arena` 参数优先级最高） |
| `FRUIT_ARENA_BASE_URL` / `FRUIT_ARENA_TOKEN` | 通用平台地址/令牌回退（任意适配器专属环境变量未设置时使用） |
| `BENCHMARK_BASE_URL` / `BENCHMARK_TOKEN` | TSecBench（`tsecbench` 适配器）平台地址与会话令牌 |
| `TSECBENCH_HOSTED` | `false`；`true` 时自动启用 `https → http://*.tsecbench.gw` 降级与 `NO_PROXY` |
| `DEEPSEEK_BASE_URL` / `DEEPSEEK_API_KEY` / `DEEPSEEK_API_KEY_2` / `DEEPSEEK_MODEL` | 主 OpenAI 兼容端点、双 Key 轮转与执行模型 ID |
| `FRUIT_PLANNER_BASE_URL` / `FRUIT_PLANNER_API_KEY` / `FRUIT_PLANNER_MODEL` | 可选独立强模型端点与模型（用于 `reasoner` / `lead` / `advisor`） |
| `FRUIT_ADVISOR_MODEL` | 单独覆盖 `advisor` 子智能体模型 |
| `FRUIT_SNIPER_MODEL` / `FRUIT_SNIPER_MODELS` | Sniper 模型或逗号分隔的跨家族轮转模型池 |
| `FRUIT_FALLBACK_BASE_URL` / `FRUIT_FALLBACK_API_KEY` / `FRUIT_FALLBACK_MODEL` | 首字节前无损 Failover 备用上游（遇 `401/402/429/5xx` 或 Header 超时切换） |
| `FRUIT_VISION_MODEL` / `FRUIT_VISION_BASE_URL` / `FRUIT_VISION_API_KEY` | 可选独立视觉理解通道（纯文本主模型调 `read` 看图时经 L0 `/internal/vision` 透明转发并记账，兼容 `--offline` 与密钥洁净室；省略 URL/Key 时复用主上游） |
| `FRUIT_MODEL_VISION` | `false`；主模型自身原生支持多模态图像输入时设 `true` 放开 `models.json` 的 `input: ["text", "image"]` |
| `FRUIT_PROFILE` / `FRUIT_ORCHESTRATION` / `FRUIT_MAX_LIVE_WORKERS` / `FRUIT_MAX_CONCURRENCY` | 覆盖 Profile、编排模式（`team\|deep\|waves`，默认 `team`；旧值 `lead` 自动告警映射至 `team`）、活队友上限与并发槽数 |
| `FRUIT_TEAM_LEAD_TIER` | 可选异构 Team Lead 路由（`executor` 默认 \| `sniper`）；设为 `sniper` 时 Pass 1 与 Mission 的 Team Lead 路由至强模型池，队友默认仍走低成本 `executor`（按需单路 `tier="sniper"` 升级） |
| `FRUIT_PASS2_MODEL` / `FRUIT_PASS2_HETEROGENEOUS_MODEL` | Pass 2 异构 peer 模型（默认取 Profile 的 `pass2HeterogeneousModel=minimax-m4`，至少 1 个 peer 走不同模型家族）；设为 `off`/`none` 关闭并回退 L0 视角锁 |
| `FRUIT_THINKING_LEVEL` | 覆盖 Pi CLI `--thinking` 推理深度（`off\|minimal\|low\|medium\|high\|xhigh\|max`；已识别的推理模型族默认 `high`，非思考模型默认关闭） |
| `FRUIT_MODEL_REASONING` / `FRUIT_THINKING_FORMAT` | 可选显式覆写隔离 `models.json` 的 `reasoning` 开关（`true\|false`）与 Pi `compat.thinkingFormat`（`deepseek\|qwen\|qwen-chat-template\|openai\|openrouter\|zai\|together\|string-thinking`），用于适配任意自定义/私有思考模型（见 [ADR-0019](../adr/0019-reactive-bg-wakeup-model-profiles-and-fork-cache.md)） |
| `FRUIT_ENABLE_CODEMODE` | 顶层 Worker 是否加载 Pi 内置 `codemode`（默认 `true`） |
| `FRUIT_OFFLINE` | `false`；`true`/`1`（或 `--offline`/`--no-internet`）启用离线评测模式：静态 `scope_policy` + L0 `OfflineEgressProxy` 双层封锁 Worker 公网外连，仅放行私网靶机、当前题显式活跃靶机（`allowedTargets`）与非代理回环 |
| `FRUIT_MAX_TOKENS` | 单轮输出 token 上限（所有模型统一默认 `16384`，不再按模型名砍半；仅 32k 极小窗口自动降为 `8192`；显式配置 `>= 1024` 始终优先） |
| `FRUIT_CONTEXT_WINDOW` | Pi `models.json` 与重置/掩码联动共用的模型物理上下文窗口（DeepSeek 默认 `1000000`，其他模型保守默认 `262144`；仅设 `FRUIT_CONTEXT_RESET_TOKENS` 时自动不低于 `1.2 × FRUIT_CONTEXT_RESET_TOKENS`） |
| `FRUIT_CONTEXT_RESET_TOKENS` / `FRUIT_MASK_WATERMARK_TOKENS` | 原生同会话压缩目标触发水位（映射至 Pi 隔离 `settings.json` 的 `compaction.reserveTokens` 与 `keepRecentTokens`，不再半空中 `abort()` 硬杀；下限 `16000`；未显式设置时按 `min(profile.contextResetTokens, floor(contextWindow × 0.78), contextWindow - maxTokens - 4096)` 自动收敛，如 1M→`650k`、262k→`204k`、128k→`102k`、64k→`45k`；见 [ADR-0014](../adr/0014-native-in-session-compaction-over-mid-turn-abort.md)）与粘性观测掩码水位线（默认随目标水位 `× 0.7` 纯比例联动，设 `0` 禁用） |
| `FRUIT_LLM_HEADERS_TIMEOUT_MS` / `FRUIT_LLM_STREAM_IDLE_TIMEOUT_MS` | 首响头超时（默认 `120000ms`）与 Keepalive 感知流静默超时（默认 `90000ms`） |
| `FRUIT_BASH_FG_TIMEOUT_SEC` / `FRUIT_BASH_BG_TTL_SEC` | `bash` 默认前台等待秒数（默认 `45s`，上限 `180s`；超时自动转后台写入 `bg_jobs/bg_<N>.log` 而非强杀，仅显式 `<30s` 短探活超时强杀）与可选后台作业 TTL（默认 `0` 不限时，绑定 Worker 生命周期；显式设 `>=30` 时启用固定秒数上限；见 [ADR-0017](../adr/0017-non-destructive-bash-backgrounding.md)） |
| `FRUIT_TOTAL_BUDGET_SEC` / `ALLOW_HINT` | 总限时覆盖（下限 `600s`，按比例缩放收尾安全垫）与终局 Hint 开关（`false` \| `endgame_ev`） |
| `NO_COLOR` / `CI` / `FRUIT_DEBUG` | 禁用 ANSI、自动退化纯文本日志、开启调试日志 |

### Studio 环境变量

| 变量 | 默认值 / 说明 |
| :--- | :--- |
| `STUDIO_HOST` / `STUDIO_PORT` | 监听地址（默认 `127.0.0.1`）与端口（默认 `4318`） |
| `FRUIT_RUNS_DIR` | 只读挂载的 `runs/` 目录（默认 `../runs`，亦可用 `--runs-dir` 参数覆盖） |
| `STUDIO_DB_PATH` | 本地 SQLite 元数据路径（默认 `<repo>/.studio/workspace.db`） |
| `STUDIO_ALLOW_REMOTE` / `STUDIO_AUTH_TOKEN` | 非回环监听显式开关与 `>= 16` 字符 Bearer 令牌（须同时配置） |

---

## 落盘协议与事件契约（`runs/<run-id>/`）

```text
runs/<run-id>/
├── summary.md                 # 原子写入：总成绩单 + Harness Diagnostics 体检表
├── live_status.json           # 原子写入：实时槽位快照 + effective_profile + diagnostics + 累计指标
├── events.jsonl               # 全批次结构化事件流
└── <challenge-code>/
    ├── assets.json            # 硬资产单一事实源（targets/epoch, services, endpoints, creds, pivots, flags）
    ├── attempts.jsonl         # 全量 append-only 尝试日志（无 80 条截断；快照聚合为 (target, technique) 覆盖桶）
    ├── mailbox.jsonl          # Collab V2 持久化跨 Agent 双向信箱审计流
    ├── .pinwhy/events.jsonl   # Pinwhy 事件溯源图谱与共享 DAG 任务板（intent 节点）
    ├── .control/<wid>.json    # 0700 隔离凭据（Layer 1 全面封锁）
    ├── ro/                    # 只读附件（Preflight 下载或 mission --repo 拷贝）
    ├── workers/<wid>/         # Worker 独占可写目录（含隔离 .pi-agent/models.json 与按需生成的 bg_jobs/bg_*.log）
    ├── artifacts/             # exec_live_<wid>.md · live_<wid>.md · lead_handoff.md · pinwhy_snapshot.md · <wid>/step_*.log
    ├── trace.jsonl            # 全量 Pi RPC 事件流
    └── llm_proxy.jsonl        # 全量 L0 LLM 遥测（role, pass, model, prompt/cached/comp tokens, finish_reason, guards）
```

- **结构化 `events.jsonl` 事件类型（`RunEventKind`）**：`attempt_start`、`attempt_end`（含 `termination_reason` / `objective_result` / `release_status`）、`conclude`（含 `outcome`: `ok|timeout|truncated|tool_drift|worker_exited|empty|parse_error`）、`reasoner`、`lead`、`team`、`deep`、`flag`、`guard`、`delegate`（离线诊断对历史目录中的旧 `progress` 事件保持只读兼容）。
- **诚实单窗预算契约（[ADR-0013](../adr/0013-honest-budget-window-and-semantic-critic-gate.md)）**：单旗/常规任务严格按配置的单次窗口运行，不再有隐式里程碑续期；仅保留宿主机休眠时钟补偿与多旗任务外部平台真实 Flag 验收后的顺延（受 `multiFlagMaxTimeoutSec` 与全局 `totalBudgetSec` 约束）。
- **三时间记账口径**：`elapsed_sec`（Active 跨 Pass 累计占槽）、`wall_span_sec`（首尾自然跨度）、`queue_sec`（`max(0, wall_span_sec - elapsed_sec)` 轮间排队）。
- **Mission 模式附加产物**：`mission_report.md`、`mission_result.json`。

### 终态战报：运行健康度

**运行对账**（[ADR-0009](../adr/0009-ownership-and-accounting.md)）：`score_scope` 区分本批汇总（`batch`）、续跑合并（`resume`）与离线目录重建（`directory`）。离线缺少可信终态时显示 `unknown`，不把旧的 running 推断为完成。运行中与离线均在 `diagnostics.accounting` 返回目录累计值及最后事件时间 `lastEventMs`（毫秒；0 表示未知），不以快照题数代替目录事件覆盖数。
- `attempt_start/end` 增加每次运行的 `run_id` 和每次尝试的 `attempt_id`。同一目录中的不同进程、续跑与重试不共享身份。`run_end` 只证明对应实例已结束。未配对开始分为当前运行进行中、已结束缺终态、待核对。旧记录重叠时只报告净差与歧义组数。
- `team.action=lead_interrupted` 记录执行中断，`attempt_end.lead_interruption` 保留原因；总结成功、资源释放与目标验收另算。未取得远程释放权时不将本地清理成功记为远程释放成功。
- 协作任务只读回放 Pinwhy。已验收题目下的 active 和末次团队已结束题目下的 active 可能重叠；不是进程数。统计只输出计数，不包含消息正文、地址或凭证。
- 平台并发容量已满（`409 max active challenge instances reached`）与普通 409 状态冲突、503 背压分别处理：容量满走跨槽共享退避等待（独立 `capacityWaits`，默认 8 次、退避 30s→180s，不消耗单题 `retries`），耗尽仍诚实记为 `PLATFORM_ERROR`；`closeOwned` 的实例清单复核失败按 `closeBackoffMs` 阶梯重试（见 [ADR-0010](../adr/0010-platform-capacity-wait-and-close-inventory-retry.md)）。

终态（含中断）和离线重建在 `summary.md`、`live_status.json → diagnostics.runtimeHealth` 增加同源计数。运行中不扫描大 Trace。验收结果、失败标签与运行异常是三个独立维度，未通过验收不再自动推断为 `LOOP_STUCK`。

- `retryStarts` 只数客户端 `auto_retry_start`，含 `addressUnavailable` 和 `incompleteStreams` 子类，不能与代理请求相加。
- `sendResults` 只数返回投递列表的消息调用，`emptyDeliveries` 为空列表次数；非空也不代表接收者已读。
- `idleReports` 按信箱完整身份关联不晚于报告的最近一次未消费结算；`stoppedIdle` / `abortedIdle` / `unknownIdle` 区分自然停止、中断、其他或缺证。此为日志关联而非任务完成判定。
- `closeSummaries` / `closeFailures` 仅覆盖成员关闭触发的温热总结与非成功结果；`warmParseErrors` 覆盖所有温热总结，可能重叠。
- `traces`、`missingTraces`、`missingMailboxes` 和 `skippedRecords` 标明 Trace、预期信箱覆盖与跳过的异常记录；数据不全时计数只代表已观测部分。旧版缺少关联身份的报告归入未知。
