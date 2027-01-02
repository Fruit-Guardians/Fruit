/**
 * 赛事平台接入层（`src/arenas/`）统一出口：
 * - 导入即注册内置适配器（当前为 `tsecbench`，兼容 `BENCHMARK_BASE_URL` / `BENCHMARK_TOKEN`）；
 * - 新赛事平台优先通过 `registerArenaAdapter` 在仓库内注册，或以 `FRUIT_ARENA_MODULE` 外挂模块接入，
 *   无需触碰 `src/kernel/` 与 `src/strategy/`。
 */
import { createTSecArenaAdapter } from "../kernel/core/arena_adapter.js";
import { registerArenaAdapter } from "./registry.js";
import { TSecClient } from "./tsecbench.js";

export * from "./registry.js";
export { createStaticTargetAdapter } from "./static.js";
export { TSecClient, type TSecClientOptions } from "./tsecbench.js";

// 内置 TSecBench 适配器：沿用 BENCHMARK_* 环境变量，保持对既有平台脚本与 Hosted 镜像的 100% 兼容
registerArenaAdapter({
  id: "tsecbench",
  description: "TSecBench OpenAPI 平台（默认；BENCHMARK_BASE_URL / BENCHMARK_TOKEN，Hosted 网关自动降级）",
  baseUrlEnv: "BENCHMARK_BASE_URL",
  tokenEnv: "BENCHMARK_TOKEN",
  create: ({ baseUrl, token, hosted }) =>
    createTSecArenaAdapter(new TSecClient({ baseUrl, token, hosted })),
});