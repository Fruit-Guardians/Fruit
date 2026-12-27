# ADR-0006：Fruit Studio 与主引擎物理隔离架构

- **状态**：Accepted
- **日期**：2026-12-27
- **代码锚点**：`studio/server/index.ts`、`studio/server/security.ts`、`studio/server/launcher.ts`、`studio/server/workspace_db.ts`、`studio/server/chat_bridge.ts`
- **验证测试**：`studio/tests/security.test.ts`、`studio/tests/workspace_phase_c.test.ts`、`studio/tests/projects.test.ts`、`tests/ask_runner.test.ts`

## 背景（Context）
日常实战与复盘需要可视化观测、轨迹回放、Pinwhy 图谱、双批次 A/B Diff、失败聚类与任务启动器；但如果把 React 前端和服务端依赖直接并入主仓库，会破坏 Fruit 的两大硬约束：
1. 主引擎极简近零依赖与 Hosted 单容器 `.tar.gz <= 3GB` 体积限制；
2. 评测落盘目录 `runs/` 必须保持不可变证据完整性，绝不能被 UI 操作污染。

## 决策（Decision）
将 Fruit Studio 建设为**物理隔离伴生台（`studio/`）**：
1. **零代码耦合**：独立 `studio/package.json` 与 `tsconfig`，**严禁 `import` 任何 `src/*`**；根 `tsconfig.json` 与 `.dockerignore` 彻底排除 `studio/`。
2. **存储边界分离**：L1 数据面（`reader.ts`）对 `runs/` 严格只读（含路径逃逸校验与 `fs.watch` SSE）；Findings 复核、Projects、Chat 会话与操作审计独立落在 `<repo>/.studio/workspace.db`（Node 22 原生 `node:sqlite`）。
3. **进程与密钥隔离**：L2 任务启动（`launcher.ts`）与只读侧问（`chat_bridge.ts`）均以 `spawn(..., { shell: false })` 拉起独立 Fruit CLI（`run`/`doctor`/`clean`/`ask`），Studio 进程永不读取 LLM API Key，表单 Token 仅进子进程内存且实时脱敏。
4. **Fail-Closed 网络边界（`security.ts`）**：默认仅绑定 `127.0.0.1:4318`，非回环监听必须同时配置 `STUDIO_ALLOW_REMOTE=true` 与 `>= 16` 字符 `STUDIO_AUTH_TOKEN`，写操作强验 `Host`/`Origin`/`Sec-Fetch-Site`/Bearer 令牌。

## 放弃的备选（Alternatives Considered）
- **在主进程内嵌 Web UI 服务器**：会给无头 Hosted 运行引入前端依赖与额外攻击面。
- **直接读写 `runs/` 中的 `assets.json` 保存人工复核状态**：会破坏原始评测证据不可变性与离线 `npm run report` 可复现性。

## 后果与演进边界（Consequences）
- **收益**：主引擎与 Hosted 镜像零膨胀；Studio 崩挂或升级绝不影响正在跑榜的 Fruit 内核进程。
- **已知代价与边界**：Engine 变更 `runs/` 落盘结构时需同步校验 `studio/server/reader.ts` 的容错解析与 `studio/tests/` 契约测试。
