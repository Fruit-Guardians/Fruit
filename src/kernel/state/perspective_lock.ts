/**
 * Pass 2 单模型兜底视角锁（L0 强制）：
 * - 当 Pass 2 没有可用异构模型时，L0 根据 Pass 1 的全量尝试账本判定是否主攻黑盒 HTTP
 *   fuzz/注入；若成立，强制把 Pass 2 第一张单子锁在业务逻辑流/权限状态转换/本地产物与源码解析；
 * - 在锁任务被 peer 以证据标为 done 之前，`env-and-scope-guard` 在 tool_call 层硬拦截
 *   黑盒 fuzz/注入工具命令（ffuf/sqlmap/nuclei/...），不是只靠提示词自觉。
 */
import type { AttemptAsset, Pass2PerspectiveLock } from "../core/types.js";

export const BLACKBOX_FUZZ_TOOLS = [
  "ffuf",
  "gobuster",
  "feroxbuster",
  "dirsearch",
  "dirb",
  "wfuzz",
  "sqlmap",
  "nuclei",
  "nikto",
  "whatweb",
  "wpscan",
  "hydra",
  "medusa",
  "masscan",
  "nmap",
] as const;

const BLACKBOX_VULN_CLASSES = new Set([
  "sqli",
  "xss",
  "ssti",
  "lfi",
  "cmdi",
  "ssrf",
  "jwt",
  "verb_tamper",
]);

const BLACKBOX_TOOL_RE = /\b(?:ffuf|gobuster|feroxbuster|dirsearch|dirb|wfuzz|sqlmap|nuclei|nikto|whatweb|wpscan|hydra|medusa|masscan|nmap)\b/i;
const BLACKBOX_CURL_PAYLOAD_RE =
  /\b(?:curl|wget)\b[\s\S]*(?:union\s+select|or\s+1=1|sleep\s*\(|benchmark\s*\(|<script|onerror\s*=|javascript:|\.\.\/|etc\/passwd|%27|\$\{jndi:|__class__|\{\{)/i;

/** 判定一条 bash/pty 命令是否属于 L0 视角锁要拦截的黑盒 fuzz/注入探测 */
export function isBlackboxFuzzCommand(command: string): boolean {
  if (!command) return false;
  return BLACKBOX_TOOL_RE.test(command) || BLACKBOX_CURL_PAYLOAD_RE.test(command);
}

/**
 * 从 Pass 1 全量尝试账本推导视角锁：
 * - 至少 4 条 HTTP 尝试且黑盒类探测占比 >= 50% 才判定 Pass 1 主攻黑盒；
 * - 返回确定性的锁定维度与必须完成的任务标题，供 pass2_swarm 建任务与提示词注入。
 */
export function derivePass2PerspectiveLock(
  attempts: AttemptAsset[],
  opts?: { minAttempts?: number; minBlackboxRatio?: number },
): Pass2PerspectiveLock | undefined {
  const total = attempts.length;
  const minAttempts = Math.max(1, opts?.minAttempts ?? 4);
  const minRatio = typeof opts?.minBlackboxRatio === "number" ? opts.minBlackboxRatio : 0.5;
  if (total < minAttempts) return undefined;
  const blackbox = attempts.filter((a) => {
    const cls = String(a.vuln_class ?? "").toLowerCase();
    if (cls && BLACKBOX_VULN_CLASSES.has(cls)) return true;
    const src = String(a.source ?? "").toLowerCase();
    return cls.length > 0 || src.includes("sniffer") || Boolean(a.method);
  }).length;
  if (blackbox / total < minRatio) return undefined;
  return {
    mode: "logic_source_first",
    reason: `Pass 1 logged ${total} HTTP probe attempt(s) (${blackbox} black-box style) before Pass 2; L0 locks the first Pass 2 task away from repeating the same black-box fuzz/injection loop.`,
    requiredDimension:
      "Business-logic flow, auth/permission state transitions, local artifacts, and source/static parsing",
    blockedTools: [...BLACKBOX_FUZZ_TOOLS],
    pass1Attempts: total,
    blackboxAttempts: blackbox,
    taskTitle: "[L0 PERSPECTIVE LOCK] Business-logic / auth-state / local-source review",
  };
}