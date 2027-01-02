# ADR-0015：去静态领域猜桶强灌，改为中性底座、按需参考卡片与物理客观工具表

- **状态**：Accepted
- **日期**：2027-01-02
- **代码锚点**：`config/tools.yaml`、`src/kernel/accounting/mission_accounting.ts`、`src/kernel/security/scope_cross_run.ts`、`src/strategy/pacing.ts`、`src/strategy/mission_prompt.ts`、`src/strategy/preflight/capabilities.ts`、`src/strategy/preflight/index.ts`、`src/runners/mission/runner.ts`
- **验证测试**：`tests/phase0_baseline_contract.test.ts`、`tests/state_and_graph.test.ts`、`tests/security_boundaries.test.ts`、`tests/scheduler_and_strategy.test.ts`

## 背景（Context）

此前 Fruit 在起跑前通过 `inferDomain()` 关键词正则把整个任务硬塞进 1 个静态领域桶（`web` / `binary_pwn` / `reverse` / `java_audit` / `cloud_k8s` / `waf_evasion` / `intranet_pivot` / `general`），随后做两件强制耦合动作：
1. 把对应的那 1 张 `src/skills/<domain>.md` 直接强灌进不可变的 System Prompt；
2. 在 `formatDomainToolsForBriefing()` 中只按该单桶过滤并隐藏其他领域本机已安装的 CLI 工具。

在真实世界复合目标（Web + 后端源码 + 容器/K8s + 私有二进制）与实战评测中，该机制暴露出明显缺陷：
- 例如 `[REVERSE]` 静态逆向题仅因题面提及 `glibc`，即被 `inferDomain` 抢先判为 `binary_pwn`，全程 System Prompt 被强灌 ROP/shellcode 利用模板，误导起跑思路；
- 判为 `web` 后隐藏了本机真实安装的 `rizin`/`gdb`/`jadx`/`tshark` 等跨领域分析工具。

## 决策（Decision）

1. **中性通用 System Prompt + 渐进披露 `src/skills/` 参考卡片（Progressive Disclosure）**：
   - `buildStaticSystemPrompt` / `buildTeamLeadSystemPrompt` / `buildMissionSystemPrompt` / `buildMissionTeamLeadSystemPrompt` 默认保持**领域中性**，不再由正则猜测强灌单张 SOP；
   - 在静态 System Prompt 末尾附带静态 `<skills>` 渐进披露索引（由各 `src/skills/*.md` 顶部 YAML frontmatter 自动生成每卡 1 行场景引导与真实路径），并在 `scope_cross_run.ts` 的只读白名单中放行 `src/skills/` 读取（同时继续严禁写入）；
   - 仅当人类操作者显式指定领域（如 `mission --domain <non-general>` 传入 `injectDomainSop: true`）时，才主动注入对应 SOP 卡片；
   - 额外收益：同一运行内跨不同题型/目标的 System Prompt 前缀完全一致，进一步提升跨任务 Prefix Cache 复用潜力。
2. **工具通告严格按物理现实而非正则猜桶（`config/tools.yaml` + `capabilities.ts`）**：
   - 以 `config/tools.yaml` 为唯一工具清单事实源（区分 Tier 1 硬壁垒与 Tier 2 高频标准件，联动 `capabilities.ts`、`scripts/setup_tools.sh` 与 `Dockerfile.hosted` 漂移单测）；`formatDomainToolsForBriefing` 按当前域与 Tier 1 优先露出本机全部真实已安装的 CLI/Python 工具（上限 36 CLI / 24 Python），仅按真实物理条件过滤（如 `hasNetworkTargets === false` 时才省略无头浏览器、`network_only` 工具与字典）；
   - 遵循 **Verified-or-Hidden**：删除低效且增加认知摩擦的私有封装 `httpdiff.py`/`oob.py`，仅保留 `browse.py` 并实测 `--check`；对易同名冲突二进制（Foundry `chisel`、Python `httpx` CLI、缺 `php` 的 `phpggc`）执行轻量身份校验，冲突即隐藏；同步探测默认 `python3`、免 sudo `~/.local/share/fruit-tools/venv` 与 `python3.14`~`python3.11` 并精确标出各解释器额外库，消除跨平台与多 Python 盲区。
3. **`inferDomain()` 降级为纯统计/展示标签并修正优先级（`mission_accounting.ts`）**：
   - 显式方括号类别标签（`[REVERSE]`/`[PWN]`/`[CRYPTO]`/`[MISC]`/`[WEB]`）永远优先于正文偶发词（如 `glibc`）；
   - 无远程网络目标且无显式 `[PWN]` 时，绝不把 `glibc`/`elf`/`binary`/`gdb` 误判为 `binary_pwn`。

## 放弃的备选（Alternatives Considered）

1. **继续给 `inferDomain()` 叠更复杂的多层正则规则**：仍无法覆盖真实世界多域复合目标，且正则误判仍会毒化全程 System Prompt；放弃。
2. **直接把全部 `src/skills/*.md` 全部拼进 System Prompt**：浪费固定输入 Token 且引入大量无关噪声；放弃，改为按需渐进披露。

## 后果与演进边界（Consequences）

- 正面：彻底消除正则猜错域导致的起跑偏见与跨领域工具屏蔽；真实世界复合目标天然可用全套已装工具；`src/skills/*.md` 继续作为高密度可选参考库存在且零冗余 Token 开销。
- 边界：`domain` 仍保留在报告、UI 缩写标签和超时档位选择上，但不再反向束缚 Agent 的认知与工具视野。
