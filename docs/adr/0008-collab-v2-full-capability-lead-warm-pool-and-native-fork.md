# ADR-0008：Collab V2 — 全能型 Pi Lead、三态热保活池、原生 `--fork` 与策略分层双向信箱

- **状态**：Accepted
- **日期**：2026-12-28
- **代码锚点**：`src/kernel/collab_mailbox.ts`、`src/kernel/collab_runtime.ts`、`src/pi-extensions/team-collab.ts`、`src/pi-extensions/team-member.ts`、`src/strategy/team.ts`、`src/kernel/pi_runner.ts`
- **架构文档**：[docs/learn/agent-collaboration.md](../learn/agent-collaboration.md)
- **验证测试**：`tests/collab_v2.test.ts`

## 背景（Context）
ADR-0001 引入的无 `bash` 只读 Lead + `LiveWorkerPool` 虽然打破了固定批处理 Waves 的慢尾阻塞，但在高复杂度实战（如 BCTF 2026 长程推理题）中暴露了四类结构性瓶颈：
1. **传话税过高**：Lead 没有执行工具，单链深度任务也要把侦察和验证外包给冷启动 Worker，上下文被割裂在多个短命进程中（实测 Worker 上下文 P50 仅 47k，不足 DeepSeek 1M 窗口的 5%）；
2. **用完即杀、无法热复用**：Worker 结束当前回合就被销毁，Lead 想追问一句或让其顺着发现深挖只能冷重启新 Worker，丢失全部工作记忆与 KV-Cache；
3. **Worker 哑巴化与 Lead 盲视进度**：Worker 不知向谁负责，结束时的自然语言结论未直达 Lead，Lead 只能隔着 `live_<wid>.md` 命令行日志反推思路；
4. **Pi 原生会话分叉未利用**：`--no-session` 丢弃了 Pi 1.11.0 原生 `--session-dir` / `--fork` 能力，无法实现字节级前缀复用的零传话分支并行。

## 决策（Decision）
引入 **Collab V2（`--orchestration team`，设为 `config/profiles.yaml` 新默认模式）**，在保留 `lead` / `deep` / `waves` 供 A/B 对照的前提下，构建统一的下一代多智能体协作内核：
1. **全能型 Pi Lead**：Lead 本身即长寿命 `PiRpcWorker`（持全套执行工具 + `650k/1M` 上下文 + `team-collab.ts` 团队编排工具），单链可直接亲手推进，多面随时拉起团队并行；
2. **三态热保活池（`running ↔ idle → closed`）**：Worker 回合结束进入零算力 `idle` 态原地保活（释放 `maxActiveWorkers` 并发执行槽，受独立 `maxWarmWorkers` 上限与 LRU 淘汰约束），收到消息后经 Pi RPC `prompt` 原地醒来吃满 KV-Cache；
3. **原生上下文分叉（`team_fork`）**：为 Team Lead 与 Teammate 启用 `--session-dir` 会话持久化；分叉时先经 `prepareCleanForkSnapshot()` 确定性裁掉源会话末尾未闭环的在途 `toolCall`（防止分叉 `"self"` 或 `running` 队友时触发 400 协议错误），再用 Pi 原生 `--fork` 拉起新队友，首轮即命中 95%+ KV-Cache；
4. **策略分层双向信箱（`mailbox.jsonl`）+ 被动收信**：
   - `mode="team"` 队友可点对点 `send_message` 互通（受聊天风暴限流保护）；`mode="clean"` 队友物理锁死仅与 `"lead"` 单线通信且隔离兄弟目录与 `.pinwhy/`，兼顾高效协同与反确认偏误；
   - `running` 成员的新消息只在下一条 `tool_result` 尾部以 `<team_inbox>` 无损注入（零 Prefix Cache 破坏，`urgent: true` 才走 `steer`）；`idle` 成员立即唤醒；Worker 回合结束自动将 `lastAssistantText` 作为 `worker_idle` 直报 Lead；
5. **共享 DAG 任务板**：直接投影在 Pinwhy 原生 `intent` 节点上（单一事实源），支持 `blocked_by` 依赖自动解锁；默认 `claimable: false` 由 Lead 拍板派活，仅显式标记 `claimable: true` 的独立批量任务允许 `team` 队友自治认领。

## 放弃的备选（Alternatives Considered）
- **继续在无 `bash` Lead 上打补丁**：无法消除 Lead 没手导致的单链传话税，也无法支持 Lead 原地 `fork("self")` 分叉并行。
- **全员无条件 Peer-to-Peer 自由广播 + 默认全自治抢单**：探索型任务中假设变化极快，无隔离群聊易导致确认偏误传染，盲目自认领会在已作废假设上浪费大量算力。
- **另建独立 `tasks.json` 与第二套重型多智能体框架**：违背单一事实源与零冗余原则，增加状态漂移和维护成本。

## 后果与演进边界（Consequences）
- **收益**：同一架构无缝覆盖「单主控深挖」与「多队友热协作 + 零传话分叉并行」两类场景；Lead 与 Worker 沟通回归自然语言一手汇报 + 文件指针核验，彻底消除机械进度猜谜。
- **已知代价与边界**：热保活 `idle` 进程会占用少量常驻 Node/Pi 内存，由 `maxWarmWorkers`（默认 8）与 LRU 自动回收控顶；保留 `--orchestration lead` / `deep` / `waves` 便于线上 A/B 对比，待稳定验证后再评估是否精简旧 `lead` 路径。
