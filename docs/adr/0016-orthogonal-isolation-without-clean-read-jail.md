# ADR-0016：废除 `clean` 文件系统读监狱，拆分为三层正交隔离边界

- **状态**：Accepted（修订 [ADR-0005](0005-three-layer-scope-policy-and-clean-room.md) 与 [ADR-0008](0008-collab-v2-full-capability-lead-warm-pool-and-native-fork.md) 中 `clean` 模式的磁盘只读拦截规则）
- **日期**：2027-01-02
- **代码锚点**：`src/kernel/security/scope_policy.ts`、`src/kernel/collab/collab_mailbox.ts`、`src/kernel/collab/collab_context.ts`、`src/kernel/collab/delegation.ts`、`src/kernel/llm/vision.ts`、`src/pi-extensions/env-and-scope-guard.ts`
- **验证测试**：`tests/collab_v2.test.ts`、`tests/harness_invariants.test.ts`、`tests/security_boundaries.test.ts`

## 背景（Context）

此前 Fruit 在 `mode="clean"`（含 Pass 2 首段 Lead）中开启了约 200 行正则驱动的「文件系统读监狱」（`hasPeerIsolatedCommandReference` + `isPeerIsolatedFilePath` + `isCleanIsolatedPath`），试图物理封锁队友读取兄弟 `workers/` 与 `artifacts/` 目录。

实跑取证（跨多批 `runs/` 共 **589 次 `clean_isolation_block`**）与横向调研（Claude Code、Anthropic Multi-Agent Research、OpenAI Codex、OpenCode、Oh My Pi、Cognition）揭示了根本性架构误判：
1. **大量误杀自家客观产出**：Lead 反编译出来的 `workers/s1-p1-lead/main.asm`、`full.asm`、`decode.py`、`exploit.py` 在交给 `clean + read_only` 队友独立审计时被全部拦死；Pass 2 Lead 想复用 Pass 1 脚本同样撞墙；
2. **混淆了三个正交关注点**：业内没有任何成熟 Agent 构建队友间文件系统读监狱——安全防作弊、并发写冲突、与认知去锚定本来是三层完全正交的机制。

## 决策（Decision）

将三层边界彻底解耦并做内核大减法：

1. **Layer 1 · 统一内核与安全洁净室（读 + 写 + bash，所有 Worker 永不可关）**：
   - 将 `.pinwhy/` 与 `mailbox.jsonl` 正式并入统一的 `isHarnessInternalPath`、`isHarnessInternalRef` 与 `HARNESS_INTERNAL_CMD_RE`；
   - 无论 `team` 还是 `clean` 模式，均物理禁止直读或篡改 `.control/`、`.pinwhy/`、`mailbox.jsonl`、`trace.jsonl`、`llm_proxy.jsonl`、`.pi-sessions/`、`.pi-agent/`，以及跨 run、宿主机 `$HOME`（除只读 `src/tools/`、`src/skills/`）与写保护 `ro/`、`assets.json`。
2. **Layer 2 · 统一并发写隔离（`isPeerWorkerWritePath`，对齐 Cognition / Worktree）**：
   - 对**所有 Worker** 统一禁止 `write`/`edit` 落入其他 Worker 的 `workers/<other>/` 或 `artifacts/` 目录，仅允许在自己的 `workerDir` 内自由写入（`read_only=true` 队友继续物理剥离写工具），彻底杜绝并发覆盖冲突。
3. **Layer 3 · `mode="clean"` 回归纯粹的认知与通信隔离（对齐 Claude Code / Anthropic Research）**：
   - 空白新上下文（`team_fork` 继续禁止 `mode="clean"`），不灌 `.pinwhy/` 主观图谱与 Pass 1 未验证假设；
   - 信箱物理单线（`CollabMailbox` 仅允许与 `lead` 通信，屏蔽 P2P 与 `all` 广播）；
   - 默认文件索引不主动灌入前人草稿与历史 Pass 叙事；
   - **彻底删除 `hasPeerIsolatedCommandReference`、`isPeerIsolatedFilePath`、`isCleanIsolatedPath` 与 `clean_isolation_block` 读监狱**：Lead 显式交办或按需查阅的工作区内非内部客观文件（如 `workers/s1-p1-lead/main.asm`、`exploit.py`）直接丝滑可读。

## 放弃的备选（Alternatives Considered）

1. **继续给 `hasPeerIsolatedCommandReference` 补白名单正则或新增 `shared/` 强制拷贝约定**：治标不治本，仍需 Lead 记得额外拷贝文件，且继续维护上百行脆弱的 bash 路径猜词正则；放弃。

## 后果与演进边界（Consequences）

- 正面：`scope_policy.ts` 净减 164 行（回落至 ~829 行）；彻底清零 `clean_isolation_block` 队友误杀；Layer 1 安全底线反而因统一封死 `.pinwhy/` 与 `mailbox.jsonl` 更加严密，同时并发写隔离升级为全模式覆盖。
- 边界：`assets.json`（已移除正则里程碑，仅含客观靶机/凭据/Pivot/旗帜）继续保持只读可读、禁止写入。
