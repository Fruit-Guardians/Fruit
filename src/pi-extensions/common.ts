/**
 * Pi 透明扩展公共辅助层：
 * - 读取 L0 写入 `.control/<workerId>.json` 的隔离配置文件（含 `workerToken`、`proxyPort`、禁区与目录路径）；
 * - 封装带 `x-fruit-worker-token` 鉴权的本地 `/internal/*` IPC 调用（`callInternal`）以及统一文本内容提取。
 */
import fs from "node:fs";
import type { WorkerConfigFile } from "../kernel/types.js";

let cachedConfig: WorkerConfigFile | null | undefined;

export function loadWorkerConfig(): WorkerConfigFile | null {
  if (cachedConfig !== undefined) return cachedConfig;
  const cfgPath = process.env.FRUIT_WORKER_CONFIG || process.env.PISEC_WORKER_CONFIG;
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

export async function callInternal<T = Record<string, unknown>>(
  cfg: WorkerConfigFile,
  endpoint: string,
  method: "GET" | "POST",
  body?: unknown,
  timeoutMs?: number,
): Promise<T | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${cfg.proxyPort}${endpoint}`, {
      method,
      headers: {
        "x-fruit-worker-token": cfg.workerToken,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export function extractTextContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((c): c is { type: string; text: string } => typeof c === "object" && c !== null && (c as Record<string, unknown>).type === "text" && typeof (c as Record<string, unknown>).text === "string")
    .map((c) => c.text)
    .join("\n");
}
