# ADR-0023：可插拔赛事平台接入层（`src/arenas/` 注册表与外部适配器模块）

- **状态**：Accepted
- **日期**：2027-01-03
- **代码锚点**：`src/kernel/core/arena_adapter.ts`、`src/arenas/registry.ts`、`src/arenas/tsecbench.ts`、`src/arenas/static.ts`、`src/arenas/index.ts`、`src/kernel/security/hosted_gateway.ts`、`src/runners/cli.ts`
- **验证测试**：`tests/arena_registry.test.ts`、`tests/task_session_and_adapter.test.ts`

## 背景（Context）

ADR-0012 已把单任务执行内核与平台协议解耦为 `ArenaAdapter`，但仍有结构性耦合残留：

1. `src/kernel/core/arena_adapter.ts` 直接 `import type { TSecClient }` 并内置 `createTSecArenaAdapter`，`src/kernel/tsec_client.ts` 把一个具体赛事的 OpenAPI 客户端放进了微内核目录；
2. `src/kernel/llm/llm_proxy.ts` 从 `tsec_client.ts` 导入 Hosted 网关改写函数，`src/kernel/collab/challenge_ipc.ts` 依赖 `Pick<TSecClient, "submitFlag">`；
3. `src/runners/cli.ts` 在 `run` / `doctor` / `clean` 三处硬编码 `new TSecClient(...)` 与 `BENCHMARK_BASE_URL` / `BENCHMARK_TOKEN`，接入不同比赛（XBOW、PACEbench、CVE-Bench、内部赛事）必须改内核与 CLI 多处代码，无法热插拔。

## 决策（Decision）

1. **建立独立接入层 `src/arenas/`**：
   - `src/kernel/core/arena_adapter.ts` 只保留平台无关契约（`ArenaAdapter`、`ArenaTaskPollState`、旧式客户端结构 `ArenaClientLike` 及其包装 `createTSecArenaAdapter`），不再引用任何具体平台实现；
   - `TSecClient`（OpenAPI 客户端）迁至 `src/arenas/tsecbench.ts`，`createStaticTargetAdapter` 迁至 `src/arenas/static.ts`；
   - Hosted 网关 URL 改写（`rewriteHostedUrl`）提升为 `src/kernel/security/hosted_gateway.ts` 平台中立原语，LLM 代理与 TSecBench 适配器共用。
2. **注册表 + 可插拔选择（`src/arenas/registry.ts`）**：
   - `registerArenaAdapter({ id, description, baseUrlEnv, tokenEnv, requiresCredentials, create | adapter })` 注册适配器；`src/arenas/index.ts` 导入即注册内置默认 `tsecbench`（沿用 `BENCHMARK_BASE_URL` / `BENCHMARK_TOKEN`，保持 100% 向后兼容）；
   - 选择优先级：`--arena <id>` > `FRUIT_ARENA` > `FRUIT_ARENA_MODULE` > 默认 `tsecbench`；凭据优先级：CLI `--base-url`/`--token` > 适配器专属 env > 通用回退 `FRUIT_ARENA_BASE_URL` / `FRUIT_ARENA_TOKEN`；
   - 外部赛事无需改仓库：通过 `FRUIT_ARENA_MODULE=/abs/path/adapter.mjs`（或 `--arena ./adapter.mjs`）在运行期动态加载模块（导出 `createArenaAdapter(ctx)` / `create` / `default` 函数，或直接导出 `ArenaAdapter` 对象；可选导出 `baseUrlEnv` / `tokenEnv` / `requiresCredentials`）。
3. **CLI 全命令统一走注册表**：`run` / `doctor` / `clean` 均经 `createArenaAdapter(...)` 解析适配器与凭据（`run` 用 `adapter` 驱动 `KernelWatchdog` 与 `DualTrackScheduler`；`doctor` 缺凭据仅告警、显示 `Arena[<id>] API reachable`；`clean` 用 `listCleanupCandidates` 只读盘点）。
4. **兼容旧调用方**：`DualTrackScheduler({ client })` 与 `challenge_ipc.ts` 的 `client` 字段改为结构类型（`ArenaClientLike` / `{ submitFlag }`），无需具体平台导入；现有 TSecClient 形状的 fixtures/tests 不受影响。

## 放弃的备选（Alternatives Considered）

- **为每个比赛维护独立 Runner / CLI**：重复全部调度、安全边界与审计逻辑，内核升级必然漂移；放弃。
- **在 `config/*.yaml` 维护声明式 HTTP 映射 DSL**：对非标准 REST/认证/异步容器平台表达力不足且引入第二套配置语言；改为薄模块接口 + 注册表，表达力不受限且代码量极小。
- **让 `src/kernel/runtime/scheduler.ts` 直接 import `src/arenas/`**：破坏微内核单向依赖；改为内核保留结构类型包装，CLI/入口负责选择具体适配器。

## 后果（Consequences）

- 正面：新增比赛只需一个 `.mjs` 模块或 `src/arenas/` 下一个文件 + 一行 `registerArenaAdapter`；内核与策略零改动；`doctor` / `clean` / `run` 行为一致。
- 代价：适配器模块需自行规范化 `Challenge` 字段与瞬态错误语义（见 `docs/guides/arena-adapters.md`）。
- 边界：`scripts/bridges/ctf2_bridge.ts` 与 `scripts/bridges/local_xbow_arena.ts` 仍以 TSecBench 兼容 OpenAPI 暴露，经默认 `tsecbench` 适配器即可对接。

## 验证

- `tests/arena_registry.test.ts`：内置默认、凭据优先级、通用回退、外部模块热插拔（含自定义凭据 env 名）、错误提示、`requiresCredentials=false`。
- `npm run verify` 全绿。