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
| **Fruit** | `src/`、`src/skills/`、`config/`、`src/vendor/pinwhy-core/` | 无头自主攻防引擎 & CLI，近零依赖，适配本地打榜、自主实战（`mission`）与 Hosted 容器部署 |
| **Fruit Studio** | `studio/` | 物理隔离的可视化伴生台（实时监控、轨迹回放、Pinwhy 图谱、A/B Diff、受管启动器）；严禁 `import src/*`，Hosted 打包时彻底排除 |

`src/` 五层单向依赖（下层绝不反向 import 上层）：

| 层 | 目录 | 职责 |
| :--- | :--- | :--- |
| 接入层 | `src/arenas/` | 赛事/靶场适配器注册表（`--arena` / `FRUIT_ARENA` / `FRUIT_ARENA_MODULE` 外挂 `.mjs`）；内置 `tsecbench` 与 `static`。详见 [Arena Adapters Guide](docs/guides/arena-adapters.md) |
| 产品入口 | `src/runners/` | CLI 装配根（`run` / `doctor` / `clean` / `report` / `inspect`）与 `mission` / `ask` |
| 策略层 | `src/strategy/` + `src/skills/` | 可演化编排与提示词（Team / Pass 2 Swarm / Deep / Waves / Preflight / Critic） |
| 执行扩展 | `src/pi-extensions/` | Worker 透明拦截与协作（scope guard / flag sniffer / team-* / delegate） |
| 微内核 | `src/kernel/` | 平台无关运行时契约与确定性控制面（调度、TaskSession、LLM 代理、状态存储、安全边界、`arena_adapter.ts` 契约） |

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
- **指南**：[赛事平台接入（Arena Adapters）](docs/guides/arena-adapters.md) · [TSecBench Hosted 上线](docs/guides/hosted-deployment.md) · [Fruit Studio 配置](docs/guides/studio.md)
- **参考**：[CLI、配置档与落盘契约](docs/reference/configuration-and-cli.md)
- **治理**：[ADR 同步矩阵](docs/adr/README.md) · [事故复盘](docs/postmortems/README.md) · [工程红线（AGENTS.md）](AGENTS.md)
