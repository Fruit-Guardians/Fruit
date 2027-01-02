# ADR-0020：同态 Fork 前缀缓存、L0 受控原地升档与空闲态会话树回溯

- **状态**：Accepted
- **日期**：2027-01-02
- **代码锚点**：`src/pi-extensions/team-tool-schemas.ts`、`src/pi-extensions/team-collab.ts`、`src/pi-extensions/team-member.ts`、`src/kernel/llm/model_escalation.ts`、`src/kernel/runtime/session_tree.ts`、`src/kernel/llm/model_profile.ts`、`src/kernel/llm/llm_proxy.ts`、`src/kernel/runtime/pi_runner.ts`、`src/kernel/collab/collab_runtime.ts`、`src/kernel/runtime/task_session.ts`、`src/kernel/runtime/pty_tool.ts`、`src/strategy/team.ts`
- **验证测试**：`tests/session_tree_and_escalation.test.ts`（含 3 组真实 Pi 1.12 RPC E2E）

## 背景（Context）

对历史 69 次真实生产 `team_fork(source="self")` 记录（横跨 4 个模型族）的实测基线显示：
1. **Fork 首轮 KV-Cache 几乎全量击穿**：平均 Turn-1 `cached_tokens / prompt_tokens` 仅 **3.6%**（累计浪费 ~580 万 uncached prefill tokens），而同批两个前缀一致的兄弟分支首轮可命中 **99.8%**。根因有三层：Lead 与分叉成员的 `systemPrompt` 不同、`tools[]` JSON Schema 不同（`team_*` vs `send_message`），以及 Pi 1.12 在 `messages[0]` 末尾注入的 `<cwd>` 标签因目录名不同（`s1-p1-lead` vs `s1-p1-w1`）导致整段前缀失效；
2. **单会话算力僵化**：Worker 出生即绑死单一模型与思考档位，遭遇真实逐字死循环（`doom_steer`）或长局停滞（稀疏 Critic 判 `needs_second_opinion`）时，缺乏在原进程、原上下文内短暂升档破局再自动回落的能力；
3. **死路污染难以精准切除**：Pi 1.12 原生同会话压缩（ADR-0014）擅长压缩早期历史、保留近期原文；当队友在最近一段跟进中遭遇 `guard_aborted` / `thinking_exhausted` 污染时，恰恰需要保留更早的干净摸底基线、切除尾部污染并诚实重注外部副作用（磁盘文件、靶机状态、活 PTY）。

同时，所有演进必须严守 [ADR-0005](0005-three-layer-scope-policy-and-clean-room.md) 的独立进程边界、物理密钥洁净室、Depth=1 隔离与 Worker 零记账原则。

## 决策（Decision）

1. **Phase 1：Lead-Forked 同态前缀缓存（零缓存断层 + 双层物理 Depth=1）**
   - 抽离纯静态单一事实源 `src/pi-extensions/team-tool-schemas.ts`（`TEAM_LEAD_TOOL_SPECS`），供 `team-collab.ts`（Lead）与 `team-member.ts`（仅当 `forkHomomorphicTools === true` 且非 `clean`/非 `readOnly`）按完全一致顺序注册 6 个 `team_*` Schema；
   - `CollabRuntime.forkMember()` 对源自 Lead（及链式派生自 Lead-forked 成员）的分支自动开启 `forkHomomorphicTools=true`，并传递 Lead 静态 `systemPrompt` 与源会话头 `sourceCwd`（`team-member.ts` 在 `before_agent_start` 对齐 `systemPromptOptions.cwd` 以保 `messages[0]` 逐字节一致，工具实际运行 cwd 仍物理隔离于本 Worker 的 `workerDir`）；
   - **Depth=1 双层物理锁死**：成员仍严禁加载 `team-collab.ts`；`team-member.ts` 对 `team_spawn`/`team_fork`/`team_wait`/`team_close` 本地静态拒答（零 L0 IPC），`team_message` 剥离 `urgent`，`team_tasks` 拒绝 `create`；L0 `collab_ipc.ts` 与 `collab_runtime.ts` 同步独立二次拦截；
   - 普通 `team_spawn`（含 `clean`、`read_only` 与非 Lead 分叉）保持原有极简工具面不变。

2. **Phase 2：L0 受控的原地动态升档/降档（独立进程 Pi RPC `set_model` + `set_thinking_level`）**
   - 新增纯确定性状态机 `src/kernel/llm/model_escalation.ts`（`InPlaceEscalationController`），仅由 L0 控制面在两个客观实证卡点信号（`doom_steer` 与稀疏 Critic `needs_second_opinion`）下触发，绝不暴露为 Worker 工具；
   - `writeIsolatedModelsJson()` 按 L0 可信白名单在 `models.json` 预置 `[primaryModel, escalationModel]`（各自独立 `compat`/`reasoning`/`contextWindow`）；`LocalLlmProxy` 仅对命中 L0 已配置强模型白名单的请求切换至 `plannerBaseUrl`/`plannerApiKey` 并记为 `role: "sniper"`，同时经 `sanitizeCrossFamilyHistoryForModel` 清洗跨模型族历史 `reasoning_content`；
   - 有界配额（默认每 Worker 最多 2 次，模型升档每次 ≤4 轮、同模型思考升档每次 ≤3 轮），配额耗尽或取得客观进展自动回落主模型/基线思考档位；支持 `FRUIT_ENABLE_ESCALATION=0` 开关与全量 L0 审计事件。

3. **Phase 3：空闲态受控会话树回溯与外部副作用诚实重注（`src/kernel/runtime/session_tree.ts`）**
   - 严格区分语义：不替代并发 `--fork`（`prepareCleanForkSnapshot`），也不替代 `Compaction`；仅用于空闲态切除尾部污染分支，保留原死路 `.jsonl` 并通过 `parentSession` 维持不可变审计链；
   - `sliceSessionJsonlToCheckpoint()` 沿 `parentId` 树祖先链精确裁剪并自动剥离未闭环在途 `toolCall`，经 Pi RPC `switch_session` 原地切换并清零 L0 代理 L2 掩码切点；
   - `pty_tool.ts` 在 `session_shutdown` 跳过 `reason === "fork" | "resume"`，防止原地会话切换误杀活交互式 PTY；
   - 每次回溯强制注入 `[SESSION TREE REWIND]` 现实边界声明、放弃分支教训、检查点以来 `workerDir` 的真实磁盘增量（`diffWorkspaceFiles`）及当前 Epoch 客观基建，杜绝模型误判外部副作用被撤销；
   - `CollabRuntime` 自动为首个健康完成回合的队友记录基线检查点，仅在后续污染回合（`guard_aborted` / `thinking_exhausted`）后被唤醒时自动触发受控回溯（可通过 `FRUIT_ENABLE_REWIND=0` 关闭）。

## 放弃的备选（Alternatives Considered）

1. **将 `AgentSession` 迁入 L0 同进程以实现动态切换与回溯**：会合并 L0 密钥洁净室与不可信执行侧信任域，直接违背 [ADR-0005](0005-three-layer-scope-policy-and-clean-room.md)；放弃。
2. **向 Worker 暴露 `set_model` / `checkpoint` / `rewind` 新工具由模型自主调用**：膨胀工具面且允许不可信模型自行抬高算力烧预算、玩弄元状态机；放弃。
3. **仅改写历史 JSONL 中的 `team_*` 调用而不对齐 `tools[]` 与 `<cwd>`**：实测上游按 `(tools, messages[0], ...)` 哈希前缀缓存，只要 `tools[]` 或 `<cwd>` 存在 1 字节差异仍会触发 Token-0 全量击穿；放弃。

## 后果与演进边界（Consequences）

- **正面收益**：真实 Pi 1.12 RPC E2E 证明 Lead-forked 分支 `(tools, system, messages)` 逐字节 100% 一致；单活进程实现跨模型族安全升档与自动回落；空闲态回溯兼顾清理污染、保留活 PTY 与诚实重注外部副作用；全内核保持独立进程安全边界与单文件 `< 1000` 行约束。
- **已知边界**：原地切到异构强模型时该突发窗口本身无法共享主模型 KV-Cache（切回主模型且仍在 TTL 内时可继续命中主模型早期缓存），故严格用有界配额（≤4 轮/次、≤2 次/Worker）与实证触发门控约束成本。
