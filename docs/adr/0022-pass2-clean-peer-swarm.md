# ADR-0022：Pass 2 多 Peer 洁净分发与 Peer 协作总线

- **状态**：Accepted
- **日期**：2027-01-02
- **代码锚点**：`src/strategy/pass2_swarm.ts`、`src/kernel/runtime/task_session.ts`、`src/kernel/collab/collab_tasks.ts`、`src/pi-extensions/team-member.ts`、`src/strategy/index.ts`
- **验证测试**：`tests/pass2_swarm.test.ts`

## 背景（Context）

Pass 1 失败后沿用 Pass 1 Lead 的会话/交接叙事进入 Pass 2，会产生明显的“隧道效应”：上下文积累越久，模型越倾向沿着既有错误路继续深挖而不重新发散。同时单一 Pass 2 只能串行试错，难以覆盖多个独立假设，且不同 Pass 2 之间无法感知彼此已经验证的发现/已认领方向，导致重复工作。

## 决策（Decision）

1. **Pass 1 → Pass 2 三张冷清单重置（零叙事）**：Pass 2 peer 不继承 Pass 1 对话、Lead 叙事、`lead_handoff.md`、worker 脚本/artifacts 或 checkpoint；初始提示只注入客观目标、环境简报与三张冷清单（`pass2_cold_lists.ts`）：① 手里的硬筹码（凭据/立足点/内网主机/原语/里程碑/PoC 文件）；② Pass 1 未碰或仅碰 1-2 次的攻击面（低覆盖端点、未试 HTTP 方法、非 HTTP 端口、静态冷文件、冷门参数）；③ 死胡同与硬禁区。`Confirmed Facts`、`Open Leads`、`Checkpoint` 不再进入 Pass 2 提示。
2. **最多 4 个独立 Peer + 异构模型/视角锁**：`team` 编排在 `pass === 2` 时由 `strategy.runPass2SwarmSession` 执行；分发数量为 `min(4, profile.pass2Workers)`（至少 1），每个 peer 独立工作区/会话、独立 `collabRole="peer"`（物理禁用 delegate）。至少 1 个 peer（p1）通过 `modelId` 路由到异构模型家族（默认 `pass2HeterogeneousModel=minimax-m4`，`FRUIT_PASS2_MODEL=off` 可关闭）；无异构模型时 L0 依据 Pass 1 尝试账本创建 `[L0 PERSPECTIVE LOCK]` 共享任务，把 Pass 2 第一张单子锁在业务逻辑/权限状态/本地产物/源码解析，并由 `env-and-scope-guard.ts` 在任务 done 前硬拦截 ffuf/sqlmap/nuclei 等黑盒 fuzz 工具。
3. **Peer 通信与去重**：复用 `CollabMailbox`（追加 `mailbox.jsonl`，跨 peer 未读分页）与 `SharedTaskBoard`（Pinwhy `intent` 唯一事实源）；peer 可使用 `send_message(to=<peerId>|'all')` 和 `team_tasks(action='list'|'create'|'claim'|'update')`。`allowPeerCreate` 仅对 Pass 2 peer 开放创建归属自己的任务，普通 teammate 仍仅 Lead 可创建。
4. **稀疏 Critic 保留**：每个 peer 达到无进展阈值（默认 28 tool calls / 8m / 剩余 >5m，可用阈值覆盖测试）时，按需触发一次空白只读 `runSparseCritic(trigger="stagnation")`，其建议经 `getExtraTeamSync` / 回合续写注入该 peer；Critic 不继承 peer 上下文、不常驻、每 peer 至多一次。
5. **堵住图谱假线索与账本溢出**：`evidence_gate.ts` 中缺字段/缺证据的 `dead_end/refuted` 一律隔离保留为 `dead/refuted`（`quarantined: true`），绝不再降级为 `open hypothesis` 喂给 Pass 2；尝试改为 `attempts.jsonl` 全量 append-only，快照只展示按 `(target=endpoint, technique=method[:vuln_class])` 聚合的覆盖桶，移除 80 条上限。
6. **共享同一目标资源**：多 peer 在同一 `TaskSession`/`AttemptLease` 与同一目标容器内运行，避免并发 start/close 容器、并发写 `assets.json` 或重复关闭平台资源。

## 放弃的备选（Alternatives Considered）

- **Pass 2 多次调度为独立 `runTaskSession` 并发**：会造成同题多容器竞争、首个结束误关共享容器以及 `ChallengeStateStore` 内存副本互相覆盖；放弃。
- **继续继承 Pass 1 交接卡**：会保留锚定叙事，直接违背防隧道效应目标；放弃（`team.ts` 的 legacy 路径仅保留兼容）。
- **让 peer 共享完整会话/直接读彼此工作区**：会重新制造隧道效应并破坏 clean-room 隔离；仅允许结构化消息、发现广播与共享任务板。

## 后果与演进边界（Consequences）

- 正面：Pass 2 从目标+KG 重新发散，多 peer 并行覆盖不同假设；通信与任务板显式去重；稀疏 Critic 提供无锚第二视角。
- 代价：Pass 2 的 token 峰值随 peer 数量上升（上限 4），由既有总预算/窗口统一约束；peer 创建任务权限仅限 Pass 2 新角色，不改普通 teammate 合同。
- 边界：legacy `runTeamOrchestrator(pass=2)` 与 Trigger A 保留给未提供 `runPass2SwarmSession` 的注入/测试路径；默认 `createDefaultStrategyHooks` 走新 swarm 路径。