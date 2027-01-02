# ADR-0004：Pinwhy + assets.json 双投影、统一证据门禁与进展/知识解耦

- **状态**：Accepted
- **日期**：2026-12-27
- **代码锚点**：`src/kernel/state/state_store.ts`、`src/kernel/state/evidence_gate.ts`、`src/kernel/state/snapshot_renderer.ts`、`src/kernel/accounting/mission_accounting.ts`
- **验证测试**：`tests/harness_invariants.test.ts`（`P1-2`、`P1-3`、`P1-5`、`P1-8`、`P1-9`）、`tests/state_and_graph.test.ts`、`tests/mission_runner.test.ts`

## 背景（Context）
早期多状态文件并存（如独立 `probes.json` + 图谱 + 资产）容易失步；同时历史评测中出现三类认知退化：
1. Reasoner 绕过门禁裸调 `patchNode` 关停未证实死路，导致真实攻击面被过早证伪；
2. 进度分把单调累积的 `facts`/`endpoints` 和未验证的 `poc` 脚本文件名混入目标进展，引发「局部频频 Stall、全局永不收敛」矛盾；
3. 冷热分区从根 `goal` 出发，导致无关历史冷节点全部被加热挤爆快照预算（[PM-003](../postmortems/003-epoch-ip-drift-and-cold-graph-overheating.md)）。

## 决策（Decision）
1. **双投影单一事实源（L0 独占写入）**：因果图谱与原生 `intent` 任务统一存离线 `src/vendor/pinwhy-core`（`.pinwhy/events.jsonl`）；结构化硬资产（Epoch 靶机、服务、去噪凭据、单调 `pivots`、Flag）统一存 `assets.json`，禁止平行状态文件。
2. **统一证据门禁（`evidence_gate.ts`）**：所有 `confirmed`/`dead`/`refuted`/`reproduced` 写入必须携带可核验 `evidence_artifact`，否则降级 `hypothesis(open, suspected)`；Reasoner 关停假设必须走 `retireHypothesis()`；过滤 `SIGTERM`/流截断等框架元噪声。
3. **Cold-Graph 冷热分区 + 跨 Epoch 精确改写**：仅从活跃 `intent`/`finding` 沿依赖边上溯标记 `HOT`；重开容器换 IP 时按边界精确改写旧地址。
4. **双维度解耦**：拆分 `goalScore`（客观 Flag/里程碑/立足点/凭据/验证主机，排除 `pocs`）与 `knowledgeScore`（事实/端点），Waves 下由文件探索型 Judge Reasoner 自主核验一手文件输出 `progress_verdict`。

## 放弃的备选（Alternatives Considered）
- **引入向量数据库 / 外部图数据库**：增加部署复杂度与 Hosted 镜像体积，违背零第三方运行依赖与单一事实源原则。
- **仅靠调整 `progressScore` 权重系数**：只要单调递增的知识变量混在进展分里，数学上依然持续 `S_t > S_{t-1}`，治标不治本。

## 后果与演进边界（Consequences）
- **收益**：所有关键状态变更均可追溯来源与证据，图谱体积增长不再挤爆快照预算。
- **已知代价与边界**：历史提纯事实仍可能携带早期表征偏差（Representation Gap），因此需要与 `clean` 模式配合使用。
