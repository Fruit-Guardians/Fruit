# 架构决策记录（Architecture Decision Records）

本目录记录 Fruit 在 `src/kernel/`、`src/strategy/`、`src/pi-extensions/` 与 `studio/` 上的关键架构取舍——重点沉淀 **为什么这么做（Why）、放弃了什么备选、以及代码锚点**，避免后续演进时反复踩坑或破坏不变量。

## ADR 索引

| 编号 | 决策主题 | 状态 | 核心代码锚点 |
| :--- | :--- | :--- | :--- |
| [0001](0001-live-lead-pool-over-batch-waves.md) | 用持续在线 Lead + `LiveWorkerPool` 取代固定批处理 Waves | Superseded by 0008 | 原 `lead.ts` / `worker_pool.ts` 已退役；保留 `deep.ts`, `evidence_index.ts` |
| [0002](0002-worker-zero-bookkeeping-and-authority-separation.md) | Worker 零记账、外部验收唯一权威与禁止 Worker 间私聊 | Accepted | `src/strategy/conclude.ts`, `src/kernel/runtime/scheduler.ts`, `src/kernel/runtime/lifecycle.ts` |
| [0003](0003-prefix-cache-first-and-four-tier-compression.md) | Prefix Cache First 与四级确定性上下文压缩 | Partially Superseded by 0014 | 保留静态前缀与 L1/L2 粘性掩码（`llm_proxy.ts`、`output-and-pacing.ts`）；L3 见 0014 |
| [0004](0004-single-source-of-truth-and-evidence-gate.md) | Pinwhy + `assets.json` 双投影、统一证据门禁与进展/知识解耦 | Accepted | `src/kernel/state/state_store.ts`, `src/kernel/state/evidence_gate.ts`, `src/kernel/state/snapshot_renderer.ts`, `src/kernel/accounting/mission_accounting.ts` |
| [0005](0005-three-layer-scope-policy-and-clean-room.md) | 双重密钥洁净室、三层 Fail-Closed 安全边界、原生 OS 执行沙箱与 5 环扩展顺序 | Accepted | `src/kernel/security/os_sandbox.ts`, `src/kernel/security/scope_policy.ts`, `src/kernel/runtime/pi_runner.ts`, `src/pi-extensions/` |
| [0006](0006-studio-physical-isolation.md) | Fruit Studio 物理隔离架构（L1 只读数据面 + L2 受管启动器） | Accepted | `studio/server/index.ts`, `studio/server/security.ts`, `studio/server/launcher.ts`, `studio/server/workspace_db.ts` |
| [0007](0007-local-llm-proxy-stream-guards-and-accounting.md) | L0 本地 LLM 代理、确定性流式护栏与同源三时间记账 | Accepted | `src/kernel/llm/llm_proxy.ts`, `src/kernel/llm/sse_bridge.ts`, `src/kernel/llm/stream_guards.ts`, `src/kernel/observability/diagnostics.ts` |
| [0008](0008-collab-v2-full-capability-lead-warm-pool-and-native-fork.md) | Collab V2：全能型 Pi Lead、三态热保活池、原生 `--fork` 与策略分层双向信箱 | Accepted | `src/kernel/collab/collab_mailbox.ts`, `src/kernel/collab/collab_runtime.ts`, `src/pi-extensions/team-collab.ts`, `src/pi-extensions/team-member.ts`, `src/strategy/team.ts` |
| [0009](0009-ownership-and-accounting.md) | 跨运行资源归属与只读团队对账 | Accepted | `src/arenas/tsecbench.ts`、`scheduler.ts`、`run_accounting.ts` |
| [0010](0010-platform-capacity-wait-and-close-inventory-retry.md) | 平台并发容量等待与清理清单复核重试 | Accepted | `attempt_control.ts`、`scheduler.ts`、`src/arenas/tsecbench.ts` |
| [0011](0011-deterministic-progress-snapshot-and-budget-renewal.md) | 确定性进展快照、预算检查点续期与 Team Pass 2 有差别继承 | Partially Superseded by 0013 | 保留第 3 节 Pass 2 继承（`team.ts`、`conclude.ts`）；第 1/2/4 节已由 0013 移除 |
| [0012](0012-platform-agnostic-task-session-and-arena-adapter.md) | 平台无关单任务攻坚内核（`TaskSessionEngine`）与统一适配器契约（`ArenaAdapter`） | Accepted | `src/kernel/core/arena_adapter.ts`, `src/kernel/runtime/task_session.ts`, `src/kernel/runtime/scheduler.ts`, `src/runners/mission/runner.ts` |
| [0013](0013-honest-budget-window-and-semantic-critic-gate.md) | 移除正则里程碑与单旗隐式续命，改为诚实单窗与语义静默门控 Critic | Accepted | `src/kernel/runtime/attempt_control.ts`, `src/kernel/runtime/task_session.ts`, `src/pi-extensions/flag-sniffer.ts`, `src/strategy/critic.ts`, `src/strategy/team.ts` |
| [0014](0014-native-in-session-compaction-over-mid-turn-abort.md) | 以 Pi 原生同会话压缩取代半空中 `CTX-RESET abort` 硬杀 | Accepted | `src/kernel/runtime/compaction_policy.ts`, `src/kernel/runtime/pi_runner.ts`, `src/pi-extensions/env-and-scope-guard.ts`, `src/kernel/llm/llm_proxy.ts`, `src/kernel/runtime/task_session.ts` |
| [0015](0015-domain-neutral-prompt-and-progressive-playbooks.md) | 去静态领域猜桶强灌，改为中性底座、按需参考卡片与物理客观工具表 | Accepted | `src/kernel/accounting/mission_accounting.ts`, `src/kernel/security/scope_cross_run.ts`, `src/strategy/pacing.ts`, `src/strategy/preflight/capabilities.ts` |
| [0016](0016-orthogonal-isolation-without-clean-read-jail.md) | 废除 `clean` 文件系统读监狱，拆分为三层正交隔离边界 | Accepted | `src/kernel/security/scope_policy.ts`, `src/kernel/collab/collab_mailbox.ts`, `src/pi-extensions/env-and-scope-guard.ts` |
| [0017](0017-non-destructive-bash-backgrounding.md) | 非破坏性前台转后台 `bash` 执行原语与零轮询结果送达 | Accepted | `src/kernel/runtime/bg_jobs.ts`, `src/pi-extensions/env-and-scope-guard.ts`, `src/pi-extensions/common.ts` |
| [0018](0018-objective-pass2-artifact-handoff.md) | Pass 2 客观可复用产物指针与交接卡反锚定去内联 | Accepted | `src/kernel/state/state_store.ts`, `src/kernel/state/evidence_index.ts`, `src/strategy/conclude.ts`, `src/strategy/team.ts`, `src/strategy/deep.ts` |
| [0019](0019-reactive-bg-wakeup-model-profiles-and-fork-cache.md) | 后台 `bash` 反应式唤醒、通用推理模型画像、Fork L2 缓存继承与 PTY 控制键 | Accepted | `src/kernel/runtime/bg_jobs.ts`, `src/pi-extensions/env-and-scope-guard.ts`, `src/kernel/llm/model_profile.ts`, `src/kernel/llm/llm_proxy.ts`, `src/kernel/runtime/pty_tool.ts` |
| [0020](0020-homomorphic-fork-cache-escalation-and-rewind.md) | 同态 Fork 前缀缓存、L0 受控原地升档与空闲态会话树回溯 | Accepted | `src/pi-extensions/team-tool-schemas.ts`, `src/kernel/llm/model_escalation.ts`, `src/kernel/runtime/session_tree.ts`, `src/kernel/runtime/pi_runner.ts`, `src/kernel/llm/llm_proxy.ts`, `src/kernel/collab/collab_runtime.ts` |
| [0021](0021-live-pinwhy-working-memory-and-single-model-thinking-elasticity.md) | 执行期活工作记忆（Live Pinwhy）、热冷分离预算护栏与双轮稀疏 Critic | Accepted | `src/kernel/state/live_memory.ts`, `src/kernel/state/pinwhy_projection.ts`, `src/kernel/llm/llm_proxy.ts`, `src/kernel/llm/model_profile.ts`, `src/kernel/security/scope_cross_run.ts`, `src/strategy/conclude.ts`, `src/strategy/team.ts` |
| [0022](0022-pass2-clean-peer-swarm.md) | Pass 2 多 Peer 洁净分发（三张冷清单、异构模型/视角锁、最多 4 peer、通信去重、稀疏 Critic、死胡同隔离与覆盖桶账本） | Accepted | `src/strategy/pass2_swarm.ts`, `src/kernel/state/pass2_cold_lists.ts`, `src/kernel/state/perspective_lock.ts`, `src/kernel/state/attempt_coverage.ts`, `src/kernel/runtime/task_session.ts`, `src/kernel/collab/collab_tasks.ts`, `src/pi-extensions/team-member.ts` |
| [0023](0023-pluggable-arena-adapter-registry.md) | 可插拔赛事平台接入层：`src/arenas/` 注册表、外部适配器模块（`--arena` / `FRUIT_ARENA` / `FRUIT_ARENA_MODULE`）与内核去平台化 | Accepted | `src/kernel/core/arena_adapter.ts`, `src/arenas/registry.ts`, `src/arenas/tsecbench.ts`, `src/arenas/static.ts`, `src/arenas/index.ts`, `src/kernel/security/hosted_gateway.ts`, `src/runners/cli.ts` |

---

## 代码变更与文档同步矩阵（防文档漂移）

改动代码时按下列映射同步更新唯一权威文档（遵循 **One Home Per Fact**，不在别处复制）：

| 改动区域 | 必须检查同步的文档 | 何时必须新增 / 修订 ADR |
| :--- | :--- | :--- |
| `src/strategy/team.ts`、`src/kernel/collab/collab_runtime.ts`、`src/kernel/collab/collab_mailbox.ts`、`src/pi-extensions/team-*.ts`、`src/kernel/collab/delegation.ts` | [Agent Collaboration](../learn/agent-collaboration.md)、[Learn](../learn/architecture.md) | 变更团队协作拓扑、热池状态机、`--fork` 策略、信箱投递、共享任务板或 Depth=1 委派契约 |
| `src/kernel/llm/llm_proxy.ts`、`sse_bridge.ts`、`stream_guards.ts`、`pi_runner.ts` | [Learn](../learn/architecture.md)、[Reference](../reference/configuration-and-cli.md) | 变更压缩水位线/策略、扩展加载顺序、Failover 或流控契约 |
| `src/kernel/state/state_store.ts`、`evidence_gate.ts`、`scope_policy.ts` | [Learn](../learn/architecture.md) | 变更图谱存储契约、证据门禁或三层安全策略 |
| `src/arenas/`、`src/kernel/core/arena_adapter.ts`、`src/runners/cli.ts`、`config/profiles.yaml`、`.env.example`、`report.ts` | [Arena Adapters Guide](../guides/arena-adapters.md) · [Reference](../reference/configuration-and-cli.md) | 新增赛事平台接入契约、修改凭据解析或新增运行模式 / 落盘协议时 |
| `docker/`、`scripts/package_hosted.sh` | [Hosted Guide](../guides/hosted-deployment.md) | 变更托管容器基座或打包硬约束时 |
| `studio/` | [Studio Guide](../guides/studio.md) | 变更 Studio 隔离边界、持久化方案或鉴权模型时 |
| 修复真实线上/评测事故 | [Postmortems](../postmortems/README.md) | 若同时改变架构取舍，双向链接对应 ADR |

---

## 新建 ADR 模板

文件命名：`docs/adr/NNNN-short-kebab-title.md`

```markdown
# ADR-NNNN：简短明确的决策标题

- **状态**：Proposed | Accepted | Superseded by ADR-XXXX
- **日期**：YYYY-MM-DD
- **代码锚点**：`src/...`
- **验证测试**：`tests/...`

## 背景（Context）
促使做出此决策的真实问题、约束与观测事实。

## 决策（Decision）
具体的架构设计与落地边界。

## 放弃的备选（Alternatives Considered）
列出 1–3 个曾认真考虑的方案及放弃原因。

## 后果与演进边界（Consequences）
- 正面收益；
- 已知代价或刻意留白的边界（供未来重构评估）。
```
