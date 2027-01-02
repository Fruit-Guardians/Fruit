# Guide：Arena Adapters — 接入不同比赛/靶场平台

Fruit 将「题目接收 / 环境启停 / Flag 提交与验收 / 容器回收」全部收敛在独立的 **`src/arenas/`** 接入层；`src/kernel/` 与 `src/strategy/` 只依赖平台无关契约 `ArenaAdapter`，不感知任何具体赛事协议。

## 1. 目录与分层

| 路径 | 职责 |
| :--- | :--- |
| `src/kernel/core/arena_adapter.ts` | 纯平台无关契约：`ArenaAdapter`、`ArenaTaskPollState`、`ArenaClientLike`（旧式 TSec 形状客户端兼容壳） |
| `src/arenas/registry.ts` | 适配器注册表、凭据解析、外部适配器模块热加载（`FRUIT_ARENA*` / `--arena`） |
| `src/arenas/tsecbench.ts` | 内置默认适配器 `tsecbench`：`TSecClient`（OpenAPI 客户端）+ `createTSecArenaAdapter` 包装 |
| `src/arenas/static.ts` | `createStaticTargetAdapter`：`mission` 本地静态目标 / 无远端容器场景 |
| `src/arenas/index.ts` | 内置适配器注册入口（导入即注册 `tsecbench`）与统一导出 |

> 边界：`src/kernel/` 不再 import 任何具体平台实现；`src/arenas/` 可以单向依赖 `src/kernel/` 的契约与类型。

## 2. 选择适配器与凭据解析

适配器 id 优先级：**CLI `--arena <id>` > 环境变量 `FRUIT_ARENA` > `FRUIT_ARENA_MODULE`（取模块名 `custom`） > 默认 `tsecbench`**。

凭据优先级（`baseUrl` / `token` 各自独立）：**CLI `--base-url` / `--token` > 适配器专属环境变量 > 通用回退 `FRUIT_ARENA_BASE_URL` / `FRUIT_ARENA_TOKEN`**。

| 适配器 | 地址环境变量 | 令牌环境变量 |
| :--- | :--- | :--- |
| `tsecbench`（默认） | `BENCHMARK_BASE_URL` | `BENCHMARK_TOKEN` |
| 任意外部模块 | 模块导出 `baseUrlEnv`，否则 `FRUIT_ARENA_BASE_URL` | 模块导出 `tokenEnv`，否则 `FRUIT_ARENA_TOKEN` |

`doctor` / `run` / `clean` 均按同一套选择逻辑工作；`doctor` 缺凭据时仅告警跳过平台连通性检查，`run` / `clean` 缺凭据时报错退出并打印缺失的环境变量名。

## 3. 契约：`ArenaAdapter`

```ts
export interface ArenaAdapter {
  readonly name: string;
  readonly baseUrl?: string;                 // 可选：展示用平台基址
  getPlatformHost(): string | undefined;     // 平台 API 主机名（注入 Worker 出网安全围栏）
  checkConnectivity(): Promise<void>;        // 起跑前连通性检查
  listTasks(): Promise<Challenge[]>;         // 领题清单
  startTask(ch: Challenge): Promise<StartResult>;        // 启动或复用目标环境
  submitFlag(uniqueCode: string, flag: string): Promise<SubmitResult>; // 权威验收
  closeTask(uniqueCode: string): Promise<void>;          // 释放/关闭（无容器可为空操作）
  // 可选能力
  getHint?(uniqueCode: string): Promise<string>;
  listCleanupCandidates?(): Promise<string[]>; // 只读孤儿盘点（不自动关闭）
  pollTaskState?(uniqueCode: string): Promise<ArenaTaskPollState>; // 提前切题/时间对表/人工指令
  resetTask?(uniqueCode: string): Promise<StartResult>;
}
```

`listTasks()` 返回统一的 `Challenge` 规范化结构（`src/kernel/core/types.ts`）：
`unique_code`、`name`、`description`、`flag_count`、`correct_flag_count`、`is_completed`，可选 `difficulty` / `level` / `total_score` / `container_status` / `container_addr` / `container_id`。

`submitFlag()` 返回值需区分：明确正确/重复（`correct`/`duplicate`）、明确拒收（`correct=false` 且非 `transient_error`）、瞬态错误（`transient_error=true`，5xx/429/超时）。Fruit 会把瞬态错误视为「待重试」，绝不写成永久 `rejected`。

## 4. 方式 A：外部模块热插拔（不改仓库代码）

`--arena <id>` 配合 `FRUIT_ARENA_MODULE=/abs/path/my-contest.mjs`（或直接把模块路径作为 `--arena` 值）：

```js
// my-contest.mjs
export const description = "My Contest REST adapter";
export const baseUrlEnv = "MY_CONTEST_URL";   // 可选：自定义凭据环境变量名
export const tokenEnv = "MY_CONTEST_TOKEN";   // 可选
export const requiresCredentials = true;      // 可选：false 表示无需凭据（本地靶场）

export default async function createArenaAdapter(ctx) {
  // ctx: { id, baseUrl, token, hosted?, env }
  return {
    name: "my-contest",
    baseUrl: ctx.baseUrl,
    getPlatformHost: () => new URL(ctx.baseUrl).hostname,
    checkConnectivity: async () => { /* 一次轻量探活 */ },
    listTasks: async () => [
      {
        unique_code: "mc-01",
        name: "My Contest 01",
        description: "…",
        flag_count: 1,
        correct_flag_count: 0,
        is_completed: false,
      },
    ],
    startTask: async (ch) => ({
      unique_code: ch.unique_code,
      container_addr: ["10.0.0.5:8080"],
      container_status: "available",
      reused: false,
    }),
    submitFlag: async (code, flag) => ({ unique_code: code, flag, correct: flag === "MYFLAG" }),
    closeTask: async () => undefined,
  };
}
```

```bash
FRUIT_ARENA=mycontest FRUIT_ARENA_MODULE=$PWD/my-contest.mjs \
MY_CONTEST_URL=https://contest.example.org MY_CONTEST_TOKEN=… \
npm start -- --profile balanced
```

模块也可直接导出 `default`/`adapter` 形式的已构造 `ArenaAdapter` 对象，或导出 `create` 函数。`--arena ./my-contest.mjs` 等价于上面的组合。

## 5. 方式 B：内置适配器（随仓库发布）

1. 在 `src/arenas/` 新增一个 `.ts` 实现（或直接实现 `ArenaAdapter`）；
2. 在 `src/arenas/index.ts` 调用 `registerArenaAdapter({ id, description, baseUrlEnv, tokenEnv, create })`；
3. 在 `tests/arena_registry.test.ts` 增加选择/凭据/契约行为测试。

## 6. 现有桥接脚本

`scripts/bridges/ctf2_bridge.ts` 与 `scripts/bridges/local_xbow_arena.ts` 以 TSecBench 兼容 OpenAPI 暴露本地/第三方赛事，默认 `tsecbench` 适配器即可直接对接（`--base-url http://127.0.0.1:<port>` + `--token <bridge-token>`），无需改动。