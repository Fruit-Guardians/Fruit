/**
 * Worker 隔离配置文件读取辅助（运行时底层基础设施）：
 * 读取 L0 控制面写入 `.control/<workerId>.json` 的非敏感运行配置，
 * 供 `pty_tool.ts` 与 `src/pi-extensions/*` 共同复用，避免 `kernel -> pi-extensions` 反向依赖。
 */
import fs from "node:fs";
import type { WorkerConfigFile } from "../core/types.js";

let cachedConfig: WorkerConfigFile | null | undefined;
let cachedPath: string | undefined;

export function loadWorkerConfig(): WorkerConfigFile | null {
  const cfgPath = process.env.FRUIT_WORKER_CONFIG;
  if (cachedConfig !== undefined && cachedPath === cfgPath) return cachedConfig;
  cachedPath = cfgPath;
  if (!cfgPath || !fs.existsSync(cfgPath)) {
    cachedConfig = null;
    return null;
  }
  try {
    cachedConfig = JSON.parse(fs.readFileSync(cfgPath, "utf-8")) as WorkerConfigFile;
    return cachedConfig;
  } catch {
    cachedConfig = null;
    return null;
  }
}
