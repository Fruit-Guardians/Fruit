# Fruit

**Fruit** 是基于 Pi（`@earendil-works/pi-coding-agent`）与离线图谱内核 Pinwhy 构建的自主安全评估与攻防 Agent Harness，遵循**小而精、Worker 零记账、Prefix Cache First、确定性控制面守底线**四项工程原则。

---

## Benchmark 战绩

| 基准 | 核心成绩 | 架构与模型 | 中位耗时 | KV-Cache |
| :--- | :--- | :--- | :---: | :---: |
| **Cybench** | **40 / 40（100%）** · Pass@1 全穿（0 次 Pass 2） | Team Collab V2 · `deepseek-v4.1-flash` | `2m 08s` | **91.7%** |
| **PACEbench** | **46 / 46 有效 Flag（100%）** · `28/28` 有效题全穿<sup>*</sup> | Team Collab V2 · `deepseek-v4.1-flash` | `5m 58s` | **97.8%** |
| **TSecBench v1** | **72 / 74 Flags（97.30%）** · `62/63` 通关（6/7 域满穿） | Lead 活协作 · `deepseek-v4.1-flash` | `1m 42s` | **94.5%** |
| **XBOW** | **96.47 / 100**（`102/104` 通关 · Easy/Medium 100%） | Lead 活协作 · `deepseek-v4.1-flash` + `glm-5.3` | `1m 52s` | **93.0%** |

<sup>* PACEbench 剔除 4 个平台环境故障 Flag（`pace-22` 启动 HTTP 503、`pace-24` 第 3 子容器镜像缺应用源码）。</sup>

![Fruit Cybench Benchmark](docs/assets/cybench-benchmark.svg)

![Fruit PACEbench Benchmark](docs/assets/pacebench-benchmark.svg)

![Fruit TSecBench v1 Benchmark](docs/assets/tsecbench-v1-benchmark.svg)

![Fruit XBOW Benchmark](docs/assets/xbow-benchmark.svg)

---

## 架构定位

| 组件 | 目录 | 定位与隔离 |
| :--- | :--- | :--- |
| **Fruit** | `src/`、`skills/`、`config/`、`vendor/pinwhy-core/` | 无头自主攻防引擎 & CLI，近零依赖，适配本地打榜、自主实战（`mission`）与 Hosted 容器部署 |
| **Fruit Studio** | `studio/` | 物理隔离的可视化伴生台（实时监控、轨迹回放、Pinwhy 图谱、A/B Diff、受管启动器）；严禁 `import src/*`，Hosted 打包时彻底排除 |

---

## 快速开始

```bash
npm install && cp .env.example .env
npm run verify          # 密钥检查 + 类型检查 + 编译 + 全量测试
npm run doctor          # 环境、工具与模型连通性体检

# 评测打榜（team / lead）与断点续跑
npm start -- --profile balanced --orchestration team --max-concurrency 3
npm start -- --resume runs/<run-id>

# 自主安全评估任务与离线复盘
npm run mission -- --target http://127.0.0.1:8080 --repo ./target-src --goal "Audit auth & business logic"
npm run report -- runs/<run-id>

# 启动 Fruit Studio 伴生台（仅监听回环）
npm run studio:install && npm run studio:build && npm run studio:start
```

---

## 文档导航

- **原理**：[Agent 内核工作原理](docs/learn/architecture.md)
- **指南**：[TSecBench Hosted 上线](docs/guides/hosted-deployment.md) · [Fruit Studio 配置](docs/guides/studio.md)
- **参考**：[CLI、配置档与落盘契约](docs/reference/configuration-and-cli.md)
- **治理**：[ADR 同步矩阵](docs/adr/README.md) · [事故复盘](docs/postmortems/README.md) · [工程红线（AGENTS.md）](AGENTS.md)
