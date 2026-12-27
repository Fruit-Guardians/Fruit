# Guide：运行与安全配置 Fruit Studio

本指南覆盖物理隔离伴生工作台 **Fruit Studio（`studio/`）** 的启动、核心用法与安全边界。物理隔离的架构决策背景见 [ADR-0006](../adr/0006-studio-physical-isolation.md)，完整环境变量见 [Reference](../reference/configuration-and-cli.md#studio-环境变量)。

---

## 启动与开发

在主仓库根目录执行（首次需安装 `studio/` 独立依赖，绝不影响根 `package.json`）：

```bash
# 生产构建并启动（单进程托管静态前端 + HTTP/SSE API，默认 http://127.0.0.1:4318）
npm run studio:install
npm run studio:build
npm run studio:start

# 或开发热更新模式（Vite 前端 5178 + 伴生 API 4318）
npm run studio:dev

# 仅跑 Studio 独立回归测试（13 项安全/工作区/SQLite 测试）
npm run studio:test
```

---

## 数据面与控制面边界

- **L1 只读数据面（`studio/server/reader.ts`）**：仅只读挂载 `runs/`，通过 `fs.watch` + SSE 推送实时槽位、轨迹、Pinwhy 原生图谱、Pivot 拓扑、双批次 A/B Diff 与失败根因聚类，**永不修改 `runs/` 下的 Engine 原始产物**。
- **本地工作区元数据库（`studio/server/workspace_db.ts`）**：人工复核（Findings Review）、Projects、Chat 会话与操作审计独立存储在 `<repo>/.studio/workspace.db`（Node 22 原生 `node:sqlite`，WAL 模式）。
- **L2 受管子进程控制面（`launcher.ts` + `chat_bridge.ts`）**：
  - 任务启动与只读侧问一律以 `child_process.spawn(..., { shell: false })` 拉起独立 Fruit CLI（`run`/`doctor`/`clean`/`ask`）；
  - 表单输入的 `BENCHMARK_TOKEN` 仅注入子进程内存环境变量（不落盘、不进命令行参数、不回传浏览器、日志实时脱敏）；
  - Studio 进程本身绝不读取 LLM API Key（侧问推理完全在 `fruit ask` 子进程内完成）。

---

## 安全监听规则（Fail-Closed）

`studio/server/security.ts` 在启动前与每次写请求强制校验：

1. **默认仅绑定回环**：`STUDIO_HOST=127.0.0.1`（允许 `127.0.0.1`/`localhost`/`::1`）。
2. **远程监听硬门禁**：绑定非回环地址时，**必须同时设置** `STUDIO_ALLOW_REMOTE=true` 与 `>= 16` 字符的 `STUDIO_AUTH_TOKEN`，否则拒绝启动。
3. **写操作防 CSRF / DNS Rebinding**：所有写接口（`/api/launcher/*`、`/api/projects*`、`/api/findings/review`、`/api/chat/*`）强制校验回环 `Host`/`Origin`、拒绝 `Sec-Fetch-Site: cross-site`，配置 `STUDIO_AUTH_TOKEN` 后强制恒定时间比对 `Authorization: Bearer <token>`。
