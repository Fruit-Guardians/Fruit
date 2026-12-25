import fs from "node:fs";

/**
 * Canonical shared kernel utilities (Single Source of Truth):
 * - Sensitive env key detection & clean-room stripping (used by PiRpcWorker & BashSpawnHook)
 * - Async sleep helper
 * - Bounded tail-file reader (used by fallback conclude & failure attribution)
 * - Atomic file writer (tmp + rename)
 */

const SENSITIVE_ENV_PREFIXES = [
  "BENCHMARK_TOKEN",
  "DEEPSEEK_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "FRUIT_PLANNER_API_KEY",
  "FRUIT_FALLBACK_API_KEY",
  "FRUIT_SNIPER_API_KEY",
  "FRUIT_WORKER_CONFIG",
  "FRUIT_WORKER_TOKEN",
  "PISEC_PLANNER_API_KEY",
  "PISEC_WORKER_CONFIG",
  "PISEC_WORKER_TOKEN",
] as const;

export function isSensitiveEnvKey(key: string): boolean {
  if (key.startsWith("FRUIT_") && key.endsWith("_API_KEY")) return true;
  return SENSITIVE_ENV_PREFIXES.some((p) => key === p || key.startsWith(`${p}_`));
}

export function stripSensitiveEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (!isSensitiveEnvKey(k)) {
      clean[k] = v;
    }
  }
  return clean;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function readTailText(filePath: string, maxBytes: number): string {
  if (!fs.existsSync(filePath)) return "";
  try {
    const st = fs.statSync(filePath);
    if (st.size <= 0) return "";
    const readLen = Math.min(st.size, maxBytes);
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, Math.max(0, st.size - readLen));
      return buf.toString("utf-8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

export function atomicWriteFileSync(filePath: string, content: string): void {
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, content, "utf-8");
  fs.renameSync(tmp, filePath);
}
