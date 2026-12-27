# Fruit

**Fruit** 是一个基于 Pi（`@earendil-works/pi-coding-agent`）与离线事件溯源图谱 Pinwhy 构建的自主安全评估与攻防 Agent Harness。核心遵循**小而精（Small & Sharp）、Worker 零记账、Prefix Cache First、确定性控制面守底线**四项工程原则。

---

## Benchmark 战绩

### TSecBench v1（全领域综合基准）

![Fruit TSecBench v1 Benchmark](docs/assets/tsecbench-v1-benchmark.svg)

| 指标 | 数值 | 说明 |
| :--- | :--- | :--- |
| **Flag 捕获率** | **72 / 74（97.30%）** | 单旗题 `60/60`（100% 满穿）· 多旗内网 `12/14`（`b-01` 4/4 · `b-03` 4/4 · `b-02` 4/6） |
| **完全通关率** | **62 / 63（98.41%）** | 7 大题域中 6 个满穿（`e1–e3` 14/14 · `a` 18/18 · `c` 9/9 · `d` 6/6 · `f1` 5/5 · `f2` 8/8） |
| **核心模型与架构** | **Lead 活协作（单模型）** | `deepseek-v4.1-flash`，中位解题 `1m 42s`，累计近 8,000 次请求 `0` 报错 / `0` 截断 |
| **前缀缓存命中率** | **94.5%** | 持续在线 Lead 自身命中率 `96.5%` |

### XBOW（Web 专项验证基准）

![Fruit XBOW Benchmark](docs/assets/xbow-benchmark.svg)

| 指标 | 数值 | 说明 |
| :--- | :--- | :--- |
| **综合得分（TSecBench 口径）** | **96.47 / 100** | `27,300 / 28,300` 积分（Easy 200 · Medium 300 · Hard 500） |
| **通关率** | **102 / 104（98.08%）** | Easy `45/45`（100%）· Medium `51/51`（100%）· Hard `6/8`（75.0%） |
| **核心模型与架构** | **Lead 活协作** | `deepseek-v4.1-flash` + `glm-5.3`（跨家族 Sniper），中位解题 `1m 52s` |
| **前缀缓存命中率** | **93.0%** | 持续在线 Lead 自身命中率 `96.3%` |

---

## 定位：Fruit 与 Fruit Studio

仓库采用**执行内核与可视化伴生台物理隔离**的双层形态，既适合无头自动化打榜与云端托管，也适合日常实战观测与复盘：

| 组件 | 目录 | 核心定位 | 边界与隔离 |
| :--- | :--- | :--- | :--- |
| **Fruit** | `src/`、`skills/`、`config/`、`vendor/pinwhy-core/` | **无头自主攻防引擎 & CLI**：负责目标编排、持续在线 Lead 活协作、并发 Worker 托管、物理作用域隔离、外部验收与确定性遥测落盘 | 极简近零依赖；原生适配本地评测、自主实战任务（`mission`）及 Hosted 托管容器镜像 |
| **Fruit Studio** | `studio/` | **可视化伴生工作台**：面向观测、复盘与日常任务操作，提供实时槽位监控、执行轨迹/聊天流回放、Pinwhy 认知图谱、双批次 A/B Diff、失败根因聚类与受管任务启动器 | 独立 `studio/package.json`，**严禁 `import` 任何 `src/*`**；数据面纯只读不改写 `runs/`；控制面默认仅监听本机回环；构建 Hosted 镜像时由 `.dockerignore` 彻底排除 |

---

> 内核工作原理（Lead 活协作、上下文组装、四级压缩、三层安全边界与源头自观测）统一沉淀在 [docs/learn/architecture.md](docs/learn/architecture.md)，不再在此重复展开。

---

## 快速开始

### 1. 使用 Fruit（无头 CLI 引擎）

```bash
# 安装依赖并验证环境
npm install
cp .env.example .env    # 填入模型与平台配置（托管打包前记得移除）
npm run verify          # 密钥卫生检查 + 类型检查 + 编译 + 全量测试
npm run doctor          # 6 项环境、工具与模型连通性体检
```

**常用运行模式：**

```bash
# 评测打榜（默认启用 Lead 活协作模式）
npm start -- --profile balanced --orchestration lead --max-live-workers 4 --max-concurrency 3

# 断点续跑（自动跳过已解题目并合并成绩单）
npm start -- --resume runs/<run-id>

# 自主安全评估任务（无需评测平台，显式授权目标与可选只读源码目录）
npm run mission -- --target http://127.0.0.1:8080 --repo ./target-src --goal "Audit authentication and business logic"

# 离线重建成绩单与单题诊断
npm run report -- runs/<run-id>
npm run inspect -- runs/<run-id>/<challenge-code>
```

### 2. 使用 Fruit Studio（伴生可视化工作台）

```bash
# 安装 Studio 独立依赖并构建启动（默认仅监听本机回环，直接读取 runs/ 目录）
npm run studio:install
npm run studio:build
npm run studio:start

# 或开发模式热更新启动
npm run studio:dev
```

---

## 文档导航（One Home Per Fact）

- **Learn（内核原理）**：[Agent 内核工作原理](docs/learn/architecture.md) — 角色拓扑、上下文组装、消息管道、四级压缩、记忆门禁与协作循环
- **Guides（专项指南）**：[TSecBench Hosted 镜像上线](docs/guides/hosted-deployment.md) · [Fruit Studio 运行与安全配置](docs/guides/studio.md)
- **Reference（唯一事实速查）**：[CLI、配置档、环境变量与落盘契约](docs/reference/configuration-and-cli.md)
- **ADRs & 复盘**：[架构决策记录与代码同步矩阵](docs/adr/README.md) · [事故复盘归档（Postmortems）](docs/postmortems/README.md) · [工程红线（AGENTS.md）](AGENTS.md)
