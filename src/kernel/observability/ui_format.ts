/**
 * 终端渲染纯格式化原语（从 `ui.ts` 拆出，保持零第三方依赖与单文件精简）：
 * - ANSI 视觉宽度计算、安全单行清洗、首尾保留中间省略（`middleTruncateToWidth`，解决同前缀题号撞脸）；
 * - 圆角盒框（`╭─╮│╰─╯`）定宽排版、语义色温映射（域标签 / 上下文水位 / 缓存命中率 / 车道状态点）；
 * - 工具动作去噪（自动折叠 `cd ./ && ` 冗余前缀）与原始平台 JSON 报错摘要压缩。
 */
import path from "node:path";
import type { ChallengeDomain } from "../core/types.js";

export const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
  gray: "\x1b[90m",
} as const;

// eslint-disable-next-line no-control-regex
export const ANSI_SEQ_RE = /\x1b\[[0-9;?]*[a-zA-Z]/g;

/** 计算单个 Unicode 码点的终端列宽（CJK 全角与常见 Emoji 记为 2 列，其余记为 1 列） */
export function charCellWidth(cp: number): number {
  if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return 0;
  if (cp === 0x200d || cp === 0xfe0e || cp === 0xfe0f) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x9fff) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** 计算字符串剥离 ANSI 后的终端视觉宽度 */
export function displayWidth(str: string): number {
  const plain = str.replace(ANSI_SEQ_RE, "");
  let w = 0;
  for (const ch of plain) {
    w += charCellWidth(ch.codePointAt(0) ?? 0);
  }
  return w;
}

/** 将多行/控制字符压平为单行，并按终端视觉列宽安全截断 */
export function sanitizeInlineText(raw: string, maxCols?: number): string {
  // eslint-disable-next-line no-control-regex
  const flat = raw.replace(ANSI_SEQ_RE, "").replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!maxCols || maxCols <= 0) return flat;
  return truncateToWidth(flat, maxCols);
}

/** 按终端列宽安全截断纯文本，超出时补单字符 `…` */
export function truncateToWidth(str: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  if (displayWidth(str) <= maxCols) return str;
  if (maxCols === 1) return "…";
  let out = "";
  let w = 0;
  for (const ch of str) {
    const cw = charCellWidth(ch.codePointAt(0) ?? 0);
    if (w + cw > maxCols - 1) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

/**
 * 中间省略定宽裁剪：优先保留前后特征（如 `PCHAL-2026-932234` 在窄列缩为 `PCHAL…32234`），
 * 避免同前缀题号在事件流与状态栏中全部撞脸成 `PCHAL-2027…`。
 */
export function middleTruncateToWidth(str: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  if (displayWidth(str) <= maxCols) return str;
  if (maxCols <= 4) return truncateToWidth(str, maxCols);
  const chars = Array.from(str);
  const leftBudget = Math.max(1, Math.floor((maxCols - 1) * 0.45));
  const rightBudget = Math.max(1, maxCols - 1 - leftBudget);

  let left = "";
  let lw = 0;
  for (const ch of chars) {
    const cw = charCellWidth(ch.codePointAt(0) ?? 0);
    if (lw + cw > leftBudget) break;
    left += ch;
    lw += cw;
  }

  let right = "";
  let rw = 0;
  for (let i = chars.length - 1; i >= 0; i--) {
    const ch = chars[i];
    const cw = charCellWidth(ch.codePointAt(0) ?? 0);
    if (rw + cw > rightBudget) break;
    right = ch + right;
    rw += cw;
  }
  return `${left}…${right}`;
}

/** 定宽格式化题号/作用域列：默认 18 列完整容纳标准题号，超长时采用中间省略保前后缀 */
export function formatScopeCol(scope: string, width = 18): string {
  const fitted = middleTruncateToWidth(scope, width);
  const pad = Math.max(0, width - displayWidth(fitted));
  return fitted + " ".repeat(pad);
}

/** ANSI 感知定宽裁剪：保证任意着色行绝不超过终端列宽，防止折行导致底部栏残影 */
export function truncateAnsiToWidth(str: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  if (displayWidth(str) <= maxCols) return str;
  let out = "";
  let w = 0;
  let hasAnsi = false;
  let i = 0;
  const limit = Math.max(1, maxCols - 1);
  while (i < str.length) {
    if (str[i] === "\x1b" && str[i + 1] === "[") {
      const m = /^\x1b\[[0-9;?]*[a-zA-Z]/.exec(str.slice(i));
      if (m) {
        out += m[0];
        hasAnsi = true;
        i += m[0].length;
        continue;
      }
    }
    const cp = str.codePointAt(i) ?? 0;
    const ch = String.fromCodePoint(cp);
    const cw = charCellWidth(cp);
    if (w + cw > limit) break;
    out += ch;
    w += cw;
    i += ch.length;
  }
  return hasAnsi ? `${out}…${ANSI.reset}` : `${out}…`;
}

export function padRight(str: string, len: number): string {
  const w = displayWidth(str);
  if (w >= len) return truncateToWidth(str, len);
  return str + " ".repeat(len - w);
}

export function padLeft(str: string, len: number): string {
  const w = displayWidth(str);
  if (w >= len) return truncateToWidth(str, len);
  return " ".repeat(len - w) + str;
}

export function formatDuration(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${String(m).padStart(2, "0")}m${String(rem).padStart(2, "0")}s`;
  return `${rem}s`;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function maskSecret(raw?: string): string {
  const s = (raw ?? "").trim();
  if (!s) return "(unset)";
  if (s.length <= 8) return "***";
  return `${s.slice(0, 4)}...${s.slice(-4)}`;
}

export function renderProgressBar(
  done: number,
  total: number,
  width = 16,
  useColor = false,
): string {
  const ratio = total > 0 ? Math.min(1, Math.max(0, done / total)) : 0;
  const filled = Math.round(ratio * width);
  const empty = Math.max(0, width - filled);
  const barFilled = "█".repeat(filled);
  const barEmpty = "░".repeat(empty);
  if (!useColor) return `[${barFilled}${barEmpty}]`;
  return `[${ANSI.green}${barFilled}${ANSI.gray}${barEmpty}${ANSI.reset}]`;
}

export function renderBareBar(done: number, total: number, width: number, useColor: boolean): string {
  const ratio = total > 0 ? Math.min(1, Math.max(0, done / total)) : 0;
  const filled = Math.round(ratio * width);
  const empty = Math.max(0, width - filled);
  const barFilled = "█".repeat(filled);
  const barEmpty = "░".repeat(empty);
  return useColor ? `${ANSI.green}${barFilled}${ANSI.gray}${barEmpty}${ANSI.reset}` : `${barFilled}${barEmpty}`;
}

export function shortDomainTag(domain?: ChallengeDomain): string {
  switch (domain) {
    case "general":
      return "gen";
    case "binary_pwn":
      return "pwn";
    case "reverse":
      return "rev";
    case "java_audit":
      return "java";
    case "intranet_pivot":
      return "pivot";
    case "cloud_k8s":
      return "cloud";
    case "waf_evasion":
      return "waf";
    case "web":
      return "web";
    default:
      return "gen";
  }
}

export function domainAnsiColor(domain?: ChallengeDomain): string {
  switch (domain) {
    case "web":
      return ANSI.cyan;
    case "reverse":
      return ANSI.magenta;
    case "binary_pwn":
      return ANSI.red;
    case "java_audit":
      return ANSI.yellow;
    case "intranet_pivot":
      return ANSI.yellow;
    case "cloud_k8s":
      return ANSI.blue;
    case "waf_evasion":
      return ANSI.magenta;
    default:
      return ANSI.gray;
  }
}

export function shortWorkerLabel(workerId: string): string {
  const stripped = workerId.replace(/^s\d+-p\d+-(?:w\d+-)?/, "");
  return stripped || workerId;
}

export function shortPath(p: string): string {
  const rel = path.relative(process.cwd(), p);
  return rel && !rel.startsWith("..") ? rel : p;
}

export function extractHost(urlStr: string): string {
  try {
    return new URL(urlStr).host;
  } catch {
    return urlStr;
  }
}

export function nowClock(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

/** 构造圆角盒框的顶栏、内容行、分隔栏与底栏（严格定宽裁剪，绝不溢出折行） */
export function buildBoxTop(title: string, width: number, borderColor: (s: string) => string): string {
  // 宽度核算："╭─ "(3) + title(used) + " "(1) + "─".repeat(fill) + "╮"(1) === used + fill + 5 <= width
  const innerMax = Math.max(4, width - 6);
  const clipped = truncateAnsiToWidth(title, innerMax);
  const used = displayWidth(clipped);
  const fill = Math.max(1, width - 5 - used);
  return `${borderColor("╭─ ")}${clipped}${borderColor(` ${"─".repeat(fill)}╮`)}`;
}

export function buildBoxRow(content: string, width: number, borderColor: (s: string) => string): string {
  const innerMax = Math.max(4, width - 4);
  const clipped = truncateAnsiToWidth(content, innerMax);
  const pad = Math.max(0, innerMax - displayWidth(clipped));
  return `${borderColor("│ ")}${clipped}${" ".repeat(pad)}${borderColor(" │")}`;
}

export function buildBoxDivider(width: number, borderColor: (s: string) => string): string {
  return borderColor(`├${"─".repeat(Math.max(2, width - 2))}┤`);
}

export function buildBoxBottom(width: number, borderColor: (s: string) => string): string {
  return borderColor(`╰${"─".repeat(Math.max(2, width - 2))}╯`);
}

/**
 * 将 Pi RPC `tool_execution_start` 原始参数提炼为单行可读动作摘要，
 * 自动折叠冗长工作区绝对路径（`.../ro/` -> `ro/`）与无信息量的 `cd ./ && ` 前缀。
 */
export function formatToolAction(
  toolName: string,
  args?: Record<string, unknown>,
  challengeDir?: string,
): string {
  const shortenPaths = (s: string): string => {
    let out = s;
    if (challengeDir) {
      const escaped = challengeDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = out.replace(new RegExp(`${escaped}/workers/[^/\\s]+/?`, "g"), "./");
      out = out.replace(new RegExp(`${escaped}/`, "g"), "");
      out = out.replace(new RegExp(`${escaped}(?=[\\s;&|]|$)`, "g"), ".");
    }
    return out;
  };

  if (!args || typeof args !== "object") return toolName;

  if (toolName === "bash") {
    const raw = typeof args.command === "string" ? sanitizeInlineText(shortenPaths(args.command), 96) : "";
    // 剥离高频无意义工作目录样板（`cd ./ && ` / `cd ./; ` / `cd ./ `），让真实命令第一时间可见
    const cleaned = raw.replace(/^cd\s+\.\/?(?:\s*&&|\s*;|\s+)/, "").trim();
    const cmd = truncateToWidth(cleaned || raw, 72);
    return cmd ? `bash: ${cmd}` : "bash";
  }
  if (toolName === "pty") {
    const sess = typeof args.session === "string" && args.session ? args.session : "default";
    const act = typeof args.action === "string" ? args.action : "run";
    const body =
      typeof args.input === "string" && args.input
        ? args.input
        : typeof args.cmd === "string" && args.cmd
          ? args.cmd
          : typeof args.control_key === "string" && args.control_key
            ? `^${args.control_key}`
            : act;
    return `pty(${sess}): ${sanitizeInlineText(shortenPaths(body), 60)}`;
  }
  if (toolName === "read" || toolName === "write" || toolName === "edit" || toolName === "ls") {
    const p = typeof args.path === "string" ? sanitizeInlineText(shortenPaths(args.path), 64) : "";
    return p ? `${toolName}: ${p}` : toolName;
  }
  if (toolName === "grep" || toolName === "find") {
    const pattern = typeof args.pattern === "string" ? args.pattern : typeof args.query === "string" ? args.query : "";
    const p = typeof args.path === "string" ? shortenPaths(args.path) : "";
    const detail = sanitizeInlineText([pattern ? `"${pattern}"` : "", p].filter(Boolean).join(" "), 64);
    return detail ? `${toolName}: ${detail}` : toolName;
  }
  if (toolName === "delegate") {
    if (Array.isArray(args.tasks) && args.tasks.length > 0) {
      const roles = args.tasks
        .map((t) => (typeof t === "object" && t ? String((t as Record<string, unknown>).role ?? "") : ""))
        .filter(Boolean)
        .join("+");
      return `↳ parallel(${args.tasks.length}): ${roles || "subagents"}`;
    }
    if (Array.isArray(args.chain) && args.chain.length > 0) {
      return `↳ chain(${args.chain.length})`;
    }
    const role = typeof args.role === "string" ? args.role : "subagent";
    const task = typeof args.task === "string" ? sanitizeInlineText(args.task, 58) : "";
    return task ? `↳ ${role}: ${task}` : `↳ ${role}`;
  }
  if (toolName === "codemode") {
    const code = typeof args.code === "string" ? sanitizeInlineText(args.code, 64) : "";
    return code ? `codemode: ${code}` : "codemode";
  }
  return toolName;
}

/**
 * 压缩控制台事件流里的冗长嵌套 JSON 报错（如 CTF²/平台 503/409 双重转义 JSON），
 * 仅提炼可读状态码与错误码，不改动正常事件文本与事件日志文件（events.jsonl 仍保真）。
 */
export function compactEventMessage(raw: string): string {
  const flat = sanitizeInlineText(raw);
  const httpJsonMatch = /^(.*?HTTP\s+\d{3})\s+(\{.+)$/.exec(flat);
  if (!httpJsonMatch) return flat;
  const prefix = httpJsonMatch[1].trim();
  const jsonPart = httpJsonMatch[2].trim();
  try {
    const parsed = JSON.parse(jsonPart) as Record<string, unknown>;
    const code = typeof parsed.code === "string" ? parsed.code.trim() : "";
    let detail = typeof parsed.message === "string" ? parsed.message.trim() : "";
    if (detail.startsWith("{")) {
      try {
        const inner = JSON.parse(detail) as { error?: { code?: string; message?: string }; message?: string };
        detail = inner.error?.message || inner.error?.code || inner.message || "";
      } catch {
        // Keep outer code only
      }
    }
    const reason = [code, detail && detail.toLowerCase() !== code.toLowerCase() ? detail : ""]
      .filter(Boolean)
      .join(": ");
    return reason ? `${prefix} (${truncateToWidth(reason, 72)})` : prefix;
  } catch {
    return truncateToWidth(flat, 120);
  }
}
