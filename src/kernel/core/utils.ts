import fs from "node:fs";
import path from "node:path";

/**
 * 内核共享基础工具（单一事实源，禁止在各模块重复实现）：
 * - 敏感环境变量识别与物理洁净室剥离（供 PiRpcWorker 与 BashSpawnHook 共用）
 * - 异步等待 sleep
 * - 有界文件尾部读取（供崩溃兜底总结与失败归因共用）
 * - 原子写文件（临时文件 + rename，失败自动清理临时文件，避免中途崩溃留下半截或孤儿 `.tmp` 文件）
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
  "FRUIT_VISION_API_KEY",
  "FRUIT_WORKER_CONFIG",
  "FRUIT_WORKER_TOKEN",
  "PISEC_PLANNER_API_KEY",
  "PISEC_WORKER_CONFIG",
  "PISEC_WORKER_TOKEN",
] as const;

let atomicTmpSeq = 0;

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
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  atomicTmpSeq = (atomicTmpSeq + 1) % 1_000_000;
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${atomicTmpSeq}`;
  try {
    fs.writeFileSync(tmp, content, "utf-8");
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

/**
 * 统一判定夺旗类外部验收目标是否已全部完成（单一事实源）：
 * 仅当 `flagCount > 0` 且 `acceptedFlags >= flagCount` 时返回 true；
 * 防止无 Flag 语义的开放式安全评估（`flagCount === 0`）因 `0 >= 0` 误触发短路或假完成。
 */
export function isFlagGoalComplete(acceptedFlags: number, flagCount: number): boolean {
  return flagCount > 0 && acceptedFlags >= flagCount;
}
