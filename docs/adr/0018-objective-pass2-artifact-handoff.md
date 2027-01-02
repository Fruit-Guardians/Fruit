# ADR-0018：Pass 2 客观可复用产物指针与交接卡反锚定去内联

- **状态**：Accepted
- **日期**：2027-01-02
- **代码锚点**：`src/kernel/state/state_store.ts`、`src/kernel/state/evidence_index.ts`、`src/strategy/conclude.ts`、`src/strategy/team.ts`、`src/strategy/deep.ts`
- **验证测试**：`tests/progress_monitoring.test.ts`、`tests/harness_invariants.test.ts`、`tests/collab_v2.test.ts`

## 背景（Context）

在 `ADR-0016` 废除 `clean` 文件系统读监狱之后，Pass 1 → Pass 2 交接层暴露出两处明显矛盾：

1. **`team.ts` 保留了最差组合**：Pass 2 首轮 Prompt 一方面将高达 `4200` 字符的 `lead_handoff.md`（含 Pass 1 队友失败摘要与 Lead 结语）全文内联进首轮上下文，给本应保持全新视角的 Pass 2（尤其是跨家族 Sniper）强行注入锚定偏误；另一方面又沿用旧代码用正则撕掉所有 `(ref: ...)` 文件路径指针，并继续谎称 Pass 1 工作区被隔离——导致 Pass 2 既被失败叙事锚定，又无法直接按路径 `read` Pass 1 已经产出的反编译 `.asm` 或协议客户端脚本；
2. **`conclude.ts` 丢弃了 `artifact_refs`**：每次温热 `warmConclude` 都要求模型在 JSON 中列出高价值 `artifact_refs`，解析后却在 `ingestConcludeReport()` 中完全未消费。

## 决策（Decision）

1. **保留结构化 `warmConclude`（不以自由散文取代）**：
   - 保留 `warmConclude` JSON 负责硬资产入库（`credentials`/`internal_hosts`/`pivots`）与经 `verifier_gate` 校验的 `confirmed_facts`/`dead_ends`（带 `excluded_scope`/`failure_class`），绝不在 Pass 1 黄金收尾窗口强迫 Lead 停手写长篇散文 `HANDOFF.md` 或绕过证据门禁。
2. **真正消费 `artifact_refs` 并做确定性可复用产物索引（零新增 LLM 调用）**：
   - `ChallengeStateStore.recordArtifactRef()` 校验路径真实存在、为普通文件、严格落在 `challengeDir` 内且非 Layer 1 内部文件（`.control/`、`.pinwhy/`、`mailbox.jsonl`、`trace.jsonl`、`llm_proxy.jsonl`、`.pi-sessions/`、`assets.json`、`lead_handoff.md`），统一规范化为 POSIX 相对路径写入 `assets.json -> artifact_refs`；
   - `ingestConcludeReport()` 消费 `report.artifact_refs`（兼容 `"path — note"` 字符串与 `{ path, note }` 对象）；
   - `collectObjectivePassArtifacts()` 合并经校验的 `artifact_refs` 与确定性扫描 `workers/`（深度 ≤2，排除 `bg_jobs`/隐藏目录/自身目录）产出的源码/反编译文件（`.py`/`.c`/`.asm`/`.go`/`.rs`/`.java`/`.sage` 等），仅输出客观路径、体积/行数与简短标注。
3. **Pass 2 反锚定去内联 + 真实路径恢复 + 磁盘旧 Epoch IP 规范化**：
   - `buildTeamLeadInitialPrompt`（Pass 2）与 `buildDeepInitialPrompt`（Clean Reset）不再谎称 Pass 1 工作区不可读，也不再正则撕毁 `lead_handoff.md` 中的真实文件 `ref:` 指针；
   - Pass 2 首轮 Prompt **不再内联 4200 字 `lead_handoff.md` 失败长叙事**，改为默认只挂载：① 当前 Epoch 硬资产、② 经门禁的 Verified Facts / Confirmed Dead Ends、③ 精简的 `Reusable Pass 1 Artifacts & Scripts`（≤10 条，按 Pass 2 `workerDir` 换算相对路径，附“Pass 1 未通关，复用前务必核验”提示）、④ 1 行按需只读指针指向 `../../artifacts/lead_handoff.md`、⑤ 独立 Critic 反锚定简报；
   - 当 Pass 2 重开容器进入新 Epoch（`instance_epoch > 1`）时，原地原子改写 `artifacts/lead_handoff.md` 中的旧容器 IP（同时完整保留所有文件 `ref:` 指针），确保按需 `read` 也不受旧容器 IP 污染。

## 放弃的备选（Alternatives Considered）

- **用自由格式 `HANDOFF.md` 取代 JSON `warmConclude`**：会丢失结构化硬资产入库与 `verifier_gate` 证据门禁，抢占 Pass 1 末尾求解窗口，且把 Pass 1 极具说服力的错误推理叙事硬灌进 Pass 2 制造严重确认偏误。
- **把 `workers/` 下全部 Pass 1 文件倾倒进 Pass 2 `fileIndex`**：会产生几十条临时日志/噪声脚本淹没首轮 Prompt，不如优先呈现经 `conclude` 精选 + 代码后缀过滤的 ≤10 条高信号指针。

## 后果与演进边界（Consequences）

- **正面收益**：复杂逆向/密码/多服务题 Pass 2 可直接按相对路径 `read` 复用反编译源码与协议脚本（省去重造轮子时间），同时 Pass 2 首轮上下文更干净、反锚定更强，零新增 LLM 调用与零新增工具。
- **已知边界**：复用脚本仍坚持“先核验再信任”，Layer 2 并发写隔离（`isPeerWorkerWritePath`）确保 Pass 2 只能只读 Pass 1 产物、修改必须写入自身 `workerDir`。
