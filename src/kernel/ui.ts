/**
 * 零依赖终端渲染器（增强型 Inline 活体仪表盘，保留原生终端滚屏，不做全屏 TUI）：
 * - 交互式 TTY：上方流式沉淀高价值里程碑/终态事件，底部用 DEC Synchronized Output（`CSI ?2026h/l`）
 *   原子刷新双行战况总览 + 多车道槽位树（含领域标签、图谱微指标 F/M/C/H、真实命令摘要）；
 * - 抗残影不变量：所有渲染行均经 ANSI 感知视觉宽度截断（兼容全角/CJK/Emoji），并监听 `resize` 事件，
 *   确保任意终端宽度下绝不发生意外折行导致光标回退错位（ghosting）；
 * - 非 TTY / Hosted / `--plain`：零 ANSI 转义符，输出严格单行清洗的事件流与多行缩进纯文本战况心跳。
 */
import path from "node:path";
import type { ChallengeDomain, ChallengeRunSummary } from "./types.js";

export type LogLevel =
  | "INFO"
  | "START"
  | "FLAG"
  | "DONE"
  | "WARN"
  | "ERROR"
  | "RESET"
  | "DELEGATE"
  | "MILESTONE";

export interface LaneDisplayState {
  workerId: string;
  label: string;
  tier?: "fast" | "sniper";
  action: string;
  contextTokens?: number;
}

export interface GraphMiniStats {
  facts: number;
  milestones: number;
  credentials: number;
  internalHosts?: number;
}

export interface SlotDisplayState {
  slotId: number;
  status: "idle" | "active";
  challengeCode?: string;
  domain?: ChallengeDomain;
  phase?: string;
  turnCount?: number;
  contextTokens?: number;
  contextResetTokens?: number;
  flagsCollected?: number;
  flagCount?: number;
  startedAtMs?: number;
  lastAction?: string;
  lanes?: Record<string, LaneDisplayState>;
  graphStats?: GraphMiniStats;
}

export interface LlmHealthSnapshot {
  retries: number;
  fallbacks: number;
  lastError?: string;
}

export interface BannerMeta {
  version: string;
  profile: string;
  model: string;
  plannerModel: string;
  heterogeneousPlanner: boolean;
  visionModel?: string;
  maxConcurrency: number;
  hosted: boolean;
  offline?: boolean;
  runsDir: string;
  upstreamBaseUrl: string;
  benchmarkBaseUrl: string;
  resumedCount?: number;
}

export interface TerminalUIOptions {
  maxConcurrency: number;
  totalBudgetSec: number;
  plain?: boolean;
  stream?: NodeJS.WritableStream;
  heartbeatIntervalMs?: number;
  getUsage?: () => { prompt: number; cached: number; completion: number; requests: number };
  getLlmHealth?: () => LlmHealthSnapshot;
}

export interface DashboardRenderSnapshot {
  cols: number;
  interactive: boolean;
  elapsedSec: number;
  totalBudgetSec: number;
  completedChallenges: number;
  solvedChallenges: number;
  totalChallenges: number;
  capturedFlags: number;
  totalFlags: number;
  avgSolvedOrDoneSec: number;
  queuePrimary: number;
  queuePass2: number;
  usage: { prompt: number; cached: number; completion: number; requests: number };
  llmHealth: LlmHealthSnapshot;
  slots: SlotDisplayState[];
  nowMs?: number;
}

const ANSI = {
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
};

const SYNC_START = "\x1b[?2026h";
const SYNC_END = "\x1b[?2026l";
// eslint-disable-next-line no-control-regex
const ANSI_SEQ_RE = /\x1b\[[0-9;?]*[a-zA-Z]/g;

/** 计算单个 Unicode 码点的终端列宽（CJK 全角与常见 Emoji 记为 2 列，其余记为 1 列） */
function charCellWidth(cp: number): number {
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

function renderBareBar(done: number, total: number, width: number, useColor: boolean): string {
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

export function shortWorkerLabel(workerId: string): string {
  const stripped = workerId.replace(/^s\d+-p\d+-(?:w\d+-)?/, "");
  return stripped || workerId;
}

/**
 * 将 Pi RPC `tool_execution_start` 原始参数提炼为单行可读动作摘要，
 * 自动折叠冗长工作区绝对路径（`.../ro/` -> `ro/`），避免仪表盘只显示干瘪的 `bash`。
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
    }
    return out;
  };

  if (!args || typeof args !== "object") return toolName;

  if (toolName === "bash") {
    const cmd = typeof args.command === "string" ? sanitizeInlineText(shortenPaths(args.command), 72) : "";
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

function nowClock(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

function padRight(str: string, len: number): string {
  const w = displayWidth(str);
  if (w >= len) return truncateToWidth(str, len);
  return str + " ".repeat(len - w);
}

function shortPath(p: string): string {
  const rel = path.relative(process.cwd(), p);
  return rel && !rel.startsWith("..") ? rel : p;
}

function extractHost(urlStr: string): string {
  try {
    return new URL(urlStr).host;
  } catch {
    return urlStr;
  }
}

function formatGraphMini(stats?: GraphMiniStats): string {
  if (!stats) return "";
  const parts = [`F:${stats.facts}`, `M:${stats.milestones}`];
  if (stats.credentials > 0) parts.push(`C:${stats.credentials}`);
  if ((stats.internalHosts ?? 0) > 0) parts.push(`H:${stats.internalHosts}`);
  return `graph ${parts.join(" ")}`;
}

function formatCompactPhase(phase?: string): string {
  if (!phase) return "Run";
  return phase.replace(/\s*\(K=(\d+)\)/, " K=$1");
}

/**
 * 纯函数仪表盘渲染器：输入快照与终端列宽，输出严格定宽裁剪后的多行帧数组（零 I/O，便于单测）。
 */
export function renderDashboardLines(snap: DashboardRenderSnapshot): string[] {
  const c = (code: string, text: string) => (snap.interactive ? `${code}${text}${ANSI.reset}` : text);
  const cols = Math.max(48, snap.cols);
  const dividerWidth = Math.min(cols, 96);
  const divider = c(ANSI.gray, "─".repeat(dividerWidth));
  const nowMs = snap.nowMs ?? Date.now();

  const solvedPct =
    snap.completedChallenges > 0
      ? ((snap.solvedChallenges / snap.completedChallenges) * 100).toFixed(1)
      : "0.0";
  const bar = renderBareBar(snap.completedChallenges, snap.totalChallenges, 20, snap.interactive);
  const queuePart =
    snap.queuePrimary > 0 || snap.queuePass2 > 0
      ? `  ·  Q: ${snap.queuePrimary} p1${snap.queuePass2 > 0 ? ` / ${snap.queuePass2} p2` : ""}`
      : "";
  const statusLine1 =
    `  ${bar}  ${c(ANSI.bold, `${snap.completedChallenges}/${snap.totalChallenges}`)}` +
    ` ${c(ANSI.gray, `(${solvedPct}% solved)`)}` +
    `  ·  ${c(ANSI.green, `⚑ ${snap.capturedFlags}/${snap.totalFlags}`)}` +
    c(ANSI.gray, queuePart);

  const cachePct =
    snap.usage.prompt > 0 ? Math.round((snap.usage.cached / snap.usage.prompt) * 100) : 0;
  const totalTok = snap.usage.prompt + snap.usage.completion;
  const budgetPart = snap.totalBudgetSec > 0 ? ` / ${formatDuration(snap.totalBudgetSec)}` : "";
  const tokPart =
    totalTok > 0
      ? `tok ${formatTokens(totalTok)}${cachePct > 0 ? ` (${cachePct}% cache)` : ""}`
      : "tok 0";
  const avgPart = snap.avgSolvedOrDoneSec > 0 ? `avg ${formatDuration(snap.avgSolvedOrDoneSec)}/task` : "avg -";
  const llmPart =
    snap.llmHealth.fallbacks > 0
      ? c(ANSI.yellow, `llm fallback(${snap.llmHealth.fallbacks})`)
      : snap.llmHealth.retries > 0
        ? c(ANSI.yellow, `llm retry(${snap.llmHealth.retries})`)
        : c(ANSI.green, "llm ok");
  const statusLine2 =
    `  ⏱ ${formatDuration(snap.elapsedSec)}${c(ANSI.gray, budgetPart)}` +
    `  ·  ${tokPart}` +
    `  ·  ${c(ANSI.gray, avgPart)}` +
    `  ·  ${llmPart}`;

  const lines: string[] = [divider, statusLine1, statusLine2, divider];

  const activeSlots = snap.slots
    .filter((s) => s.status === "active")
    .sort((a, b) => a.slotId - b.slotId);

  if (activeSlots.length === 0) {
    lines.push(c(ANSI.gray, "  idle"));
  } else {
    for (const s of activeSlots) {
      const slotElapsed = s.startedAtMs ? formatDuration((nowMs - s.startedAtMs) / 1000) : "0s";
      const domainTag = `[${shortDomainTag(s.domain)}]`;
      const phaseStr = formatCompactPhase(s.phase);
      const turnStr = `T${s.turnCount ?? 0}`;

      const lanes = Object.values(s.lanes ?? {});
      const maxLaneCtx = lanes.reduce((acc, l) => Math.max(acc, l.contextTokens ?? 0), s.contextTokens ?? 0);
      const resetTokens = s.contextResetTokens ?? 500_000;
      const ctxK = Math.round(maxLaneCtx / 1000);
      const resetK = Math.round(resetTokens / 1000);
      const isMultiFlag = (s.flagCount ?? 1) > 1;
      const metricCol = isMultiFlag
        ? c(ANSI.green, padRight(`⚑ ${s.flagsCollected ?? 0}/${s.flagCount}`, 12))
        : c(ANSI.gray, padRight(`ctx ${ctxK}k/${resetK}k`, 12));
      const graphStr = formatGraphMini(s.graphStats);

      const slotHeader =
        `  ${c(ANSI.cyan, String(s.slotId))}  ` +
        `${c(ANSI.bold, padRight(s.challengeCode ?? "-", 11))} ` +
        `${c(ANSI.gray, padRight(domainTag, 8))} ` +
        `${padRight(phaseStr, 11)} ` +
        `${c(ANSI.gray, padRight(turnStr, 4))} ` +
        `${c(ANSI.gray, padRight(slotElapsed, 7))} ` +
        `${metricCol}` +
        (graphStr ? `  ${c(ANSI.dim, graphStr)}` : "");
      lines.push(slotHeader);

      if (lanes.length > 0) {
        const showTier = lanes.length > 1 || lanes.some((l) => l.tier === "sniper");
        lanes.forEach((lane, idx) => {
          const branch = idx === lanes.length - 1 ? "└─" : "├─";
          const tierBadge = showTier && lane.tier ? ` [${lane.tier}]` : "";
          const laneTag = padRight(`${lane.label}${tierBadge}`, 14);
          const actionText = sanitizeInlineText(lane.action || "thinking");
          const isDelegateAction = actionText.startsWith("↳");
          const renderedAction = isDelegateAction
            ? c(ANSI.cyan, actionText)
            : c(ANSI.dim, actionText);
          lines.push(`     ${c(ANSI.gray, `${branch} ${laneTag}`)} ${renderedAction}`);
        });
      } else if (s.lastAction) {
        const fallbackAction = sanitizeInlineText(s.lastAction);
        lines.push(`     ${c(ANSI.gray, "└─")} ${c(ANSI.gray, padRight("init", 14))} ${c(ANSI.dim, fallbackAction)}`);
      }
    }
  }

  return lines.map((line) => truncateAnsiToWidth(line, cols));
}

export class TerminalUI {
  private readonly interactive: boolean;
  private readonly stream: NodeJS.WritableStream;
  private readonly maxConcurrency: number;
  private readonly totalBudgetSec: number;
  private readonly heartbeatIntervalMs: number;
  private readonly getUsage?: TerminalUIOptions["getUsage"];
  private readonly getLlmHealth?: TerminalUIOptions["getLlmHealth"];
  private readonly startMs = Date.now();

  private slots = new Map<number, SlotDisplayState>();
  private completedByCode = new Map<string, ChallengeRunSummary>();
  private totalChallenges = 0;
  private totalFlags = 0;
  private completedChallenges = 0;
  private solvedChallenges = 0;
  private capturedFlags = 0;
  private queuePrimary = 0;
  private queuePass2 = 0;
  private lastFooterLines = 0;
  private timer: NodeJS.Timeout | null = null;
  private resizeListener: (() => void) | null = null;
  private stopped = false;

  constructor(options: TerminalUIOptions) {
    this.stream = options.stream ?? process.stdout;
    const isTty = Boolean((this.stream as NodeJS.WriteStream).isTTY);
    this.interactive =
      isTty &&
      !options.plain &&
      !process.env.NO_COLOR &&
      !process.env.CI &&
      process.env.TERM !== "dumb" &&
      process.env.TSECBENCH_HOSTED !== "true";
    this.maxConcurrency = Math.max(1, options.maxConcurrency);
    this.totalBudgetSec = options.totalBudgetSec;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 60_000;
    this.getUsage = options.getUsage;
    this.getLlmHealth = options.getLlmHealth;

    for (let i = 1; i <= this.maxConcurrency; i++) {
      this.slots.set(i, { slotId: i, status: "idle" });
    }
  }

  isInteractive(): boolean {
    return this.interactive;
  }

  private c(code: string, text: string): string {
    return this.interactive ? `${code}${text}${ANSI.reset}` : text;
  }

  private currentCols(): number {
    // 遵循终端真实列宽（最低 16 列防负值），避免窄窗格强设 48 列引发自动折行破坏行高计算
    const rawCols = (this.stream as NodeJS.WriteStream).columns;
    return typeof rawCols === "number" && rawCols > 0 ? Math.max(16, rawCols) : 96;
  }

  private currentMaxFooterRows(): number {
    const rawRows = (this.stream as NodeJS.WriteStream).rows;
    return typeof rawRows === "number" && rawRows > 0 ? Math.max(6, rawRows - 2) : 40;
  }

  private writeRaw(text: string): void {
    const s = this.stream as NodeJS.WriteStream;
    if (s.destroyed || s.writableEnded || s.writable === false) return;
    try {
      this.stream.write(text);
    } catch {
      // 输出管道断开（如 EPIPE）时主动停止刷新定时器，绝不因 UI 渲染异常拖垮主控制面
      if (this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
    }
  }

  private buildSnapshot(): DashboardRenderSnapshot {
    let elapsedSum = 0;
    for (const s of this.completedByCode.values()) {
      elapsedSum += s.elapsed_sec;
    }
    const avgSec = this.completedChallenges > 0 ? Math.round(elapsedSum / this.completedChallenges) : 0;
    return {
      cols: this.currentCols(),
      interactive: this.interactive,
      elapsedSec: Math.floor((Date.now() - this.startMs) / 1000),
      totalBudgetSec: this.totalBudgetSec,
      completedChallenges: this.completedChallenges,
      solvedChallenges: this.solvedChallenges,
      totalChallenges: this.totalChallenges,
      capturedFlags: this.capturedFlags,
      totalFlags: this.totalFlags,
      avgSolvedOrDoneSec: avgSec,
      queuePrimary: this.queuePrimary,
      queuePass2: this.queuePass2,
      usage: this.getUsage?.() ?? { prompt: 0, cached: 0, completion: 0, requests: 0 },
      llmHealth: this.getLlmHealth?.() ?? { retries: 0, fallbacks: 0 },
      slots: Array.from(this.slots.values()),
    };
  }

  private clearFooterSeq(): string {
    if (!this.interactive || this.lastFooterLines <= 0) return "";
    const seq = `\x1b[${this.lastFooterLines}A\x1b[J`;
    this.lastFooterLines = 0;
    return seq;
  }

  private renderFooterSeq(): string {
    if (!this.interactive || this.stopped) return "";
    const snap = this.buildSnapshot();
    let lines = renderDashboardLines(snap);
    const maxRows = this.currentMaxFooterRows();
    if (lines.length > maxRows) {
      const hidden = lines.length - (maxRows - 1);
      lines = [
        ...lines.slice(0, maxRows - 1),
        truncateAnsiToWidth(this.c(ANSI.gray, `  ... +${hidden} more line(s)`), snap.cols),
      ];
    }
    this.lastFooterLines = lines.length;
    return `${lines.join("\n")}\n`;
  }

  /** 用 DEC 2026 同步输出包裹「清旧帧 + 写事件（可选）+ 绘新帧」，彻底消除 1Hz 刷新闪烁 */
  private flushFrame(prependText = ""): void {
    if (!this.interactive) {
      if (prependText) this.writeRaw(prependText);
      return;
    }
    const clearSeq = this.clearFooterSeq();
    const nextFooter = this.timer && !this.stopped ? this.renderFooterSeq() : "";
    const chunk = `${clearSeq}${prependText}${nextFooter}`;
    if (!chunk) return;
    this.writeRaw(`${SYNC_START}${chunk}${SYNC_END}`);
  }

  private writePlainHeartbeat(): void {
    const snap = this.buildSnapshot();
    const solvedPct =
      snap.completedChallenges > 0
        ? ((snap.solvedChallenges / snap.completedChallenges) * 100).toFixed(1)
        : "0.0";
    const totalTok = snap.usage.prompt + snap.usage.completion;
    const cachePct =
      snap.usage.prompt > 0 ? Math.round((snap.usage.cached / snap.usage.prompt) * 100) : 0;
    const queueStr =
      snap.queuePrimary > 0 || snap.queuePass2 > 0
        ? ` · Q:${snap.queuePrimary}p1${snap.queuePass2 > 0 ? `/${snap.queuePass2}p2` : ""}`
        : "";
    const tokStr = totalTok > 0 ? ` · ${formatTokens(totalTok)} tok (${cachePct}%)` : "";

    const out: string[] = [
      `[${nowClock()}] ── status · ${snap.completedChallenges}/${snap.totalChallenges} (${solvedPct}% solved) · ⚑ ${snap.capturedFlags}/${snap.totalFlags}${queueStr} · ${formatDuration(snap.elapsedSec)}${tokStr}`,
    ];
    const active = snap.slots
      .filter((s) => s.status === "active")
      .sort((a, b) => a.slotId - b.slotId);
    const nowMs = Date.now();
    for (const s of active) {
      const slotElapsed = s.startedAtMs ? formatDuration((nowMs - s.startedAtMs) / 1000) : "0s";
      const lanes = Object.values(s.lanes ?? {});
      const laneDesc =
        lanes.length > 0
          ? lanes.map((l) => `${l.label}: ${sanitizeInlineText(l.action, 44)}`).join(" | ")
          : sanitizeInlineText(s.lastAction ?? "", 50);
      const graphStr = formatGraphMini(s.graphStats).replace(/^graph /, "");
      out.push(
        `              s${s.slotId} ${padRight(s.challengeCode ?? "-", 11)} [${shortDomainTag(s.domain)}] ${padRight(formatCompactPhase(s.phase), 10)} T${s.turnCount ?? 0} ${slotElapsed}${graphStr ? ` ${graphStr}` : ""}${laneDesc ? ` · ${laneDesc}` : ""}`,
      );
    }
    this.writeRaw(`${out.join("\n")}\n`);
  }

  start(): void {
    if (this.timer || this.stopped) return;
    if (this.interactive) {
      this.timer = setInterval(() => {
        this.flushFrame();
      }, 1000);
      this.timer.unref();
      this.flushFrame();

      const ttyStream = this.stream as NodeJS.WriteStream;
      if (typeof ttyStream.on === "function") {
        this.resizeListener = () => this.flushFrame();
        ttyStream.on("resize", this.resizeListener);
      }
    } else {
      this.timer = setInterval(() => {
        this.writePlainHeartbeat();
      }, this.heartbeatIntervalMs);
      this.timer.unref();
    }
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.resizeListener) {
      (this.stream as NodeJS.WriteStream).off?.("resize", this.resizeListener);
      this.resizeListener = null;
    }
    const clearSeq = this.clearFooterSeq();
    if (this.interactive) {
      this.writeRaw(`${clearSeq}\x1b[?25h`);
    }
  }

  setTotals(totalChallenges: number, totalFlags: number): void {
    this.totalChallenges = totalChallenges;
    this.totalFlags = totalFlags;
  }

  setQueueCounts(primary: number, pass2: number): void {
    this.queuePrimary = Math.max(0, primary);
    this.queuePass2 = Math.max(0, pass2);
  }

  recordCompleted(summary: ChallengeRunSummary): void {
    // 按题目 unique_code 幂等覆写，保证 Pass 1 -> Pass 2 复攻不会让进度计数超过 totalChallenges
    this.completedByCode.set(summary.unique_code, summary);
    this.completedChallenges = this.completedByCode.size;
    let flags = 0;
    let solved = 0;
    for (const s of this.completedByCode.values()) {
      flags += s.accepted_flags;
      if (s.accepted_flags >= s.flag_count && s.flag_count > 0) solved += 1;
    }
    this.capturedFlags = flags;
    this.solvedChallenges = solved;
  }

  updateSlot(slotId: number, patch: Partial<SlotDisplayState>): void {
    const prev = this.slots.get(slotId) ?? { slotId, status: "idle" as const };
    this.slots.set(slotId, { ...prev, ...patch, slotId });
  }

  upsertSlotLane(slotId: number, lane: LaneDisplayState): void {
    const prev = this.slots.get(slotId);
    if (!prev || prev.status !== "active") return;
    const lanes = { ...(prev.lanes ?? {}), [lane.workerId]: lane };
    this.slots.set(slotId, {
      ...prev,
      lanes,
      lastAction: lane.action,
      contextTokens: Math.max(prev.contextTokens ?? 0, lane.contextTokens ?? 0),
    });
  }

  removeSlotLane(slotId: number, workerId: string): void {
    const prev = this.slots.get(slotId);
    if (!prev?.lanes) return;
    const lanes = { ...prev.lanes };
    delete lanes[workerId];
    this.slots.set(slotId, { ...prev, lanes });
  }

  clearSlotLanes(slotId: number): void {
    const prev = this.slots.get(slotId);
    if (!prev) return;
    this.slots.set(slotId, { ...prev, lanes: {} });
  }

  updateSlotGraphStats(slotId: number, stats: GraphMiniStats): void {
    const prev = this.slots.get(slotId);
    if (!prev || prev.status !== "active") return;
    this.slots.set(slotId, { ...prev, graphStats: stats });
  }

  clearSlot(slotId: number): void {
    this.slots.set(slotId, { slotId, status: "idle" });
  }

  printBanner(meta: BannerMeta): void {
    const parts1 = [
      this.c(ANSI.bold, `Fruit v${meta.version}`),
      `${meta.profile} (${meta.maxConcurrency} ${meta.maxConcurrency === 1 ? "slot" : "slots"})`,
      meta.model,
      shortPath(meta.runsDir),
    ];

    const parts2 = [`target ${extractHost(meta.benchmarkBaseUrl)}`];
    if (meta.heterogeneousPlanner || (meta.plannerModel && meta.plannerModel !== meta.model)) {
      parts2.push(`planner ${meta.plannerModel}`);
    }
    if (meta.visionModel) parts2.push(`vision ${meta.visionModel}`);
    if (meta.hosted) parts2.push("Hosted");
    if (meta.offline) parts2.push("Offline (no-internet)");
    if (meta.resumedCount && meta.resumedCount > 0) {
      parts2.push(`resume (-${meta.resumedCount} solved)`);
    }

    const sep = this.c(ANSI.gray, "  ·  ");
    const bannerText = `\n${parts1.join(sep)}\n${this.c(ANSI.gray, parts2.join("  ·  "))}\n\n`;
    this.flushFrame(bannerText);
  }

  logEvent(level: LogLevel, scope: string, message: string): void {
    const ts = nowClock();
    const symMap: Record<LogLevel, { sym: string; color: string }> = {
      INFO: { sym: "·", color: ANSI.gray },
      START: { sym: "▸", color: ANSI.gray },
      FLAG: { sym: "⚑", color: `${ANSI.bold}${ANSI.green}` },
      DONE: { sym: "✓", color: ANSI.green },
      WARN: { sym: "✗", color: ANSI.yellow },
      ERROR: { sym: "✖", color: ANSI.red },
      RESET: { sym: "↻", color: ANSI.magenta },
      DELEGATE: { sym: "↳", color: ANSI.cyan },
      MILESTONE: { sym: "◆", color: ANSI.cyan },
    };
    const { sym, color } = symMap[level];
    const cleanMsg = sanitizeInlineText(message);
    const line = this.interactive
      ? `  ${this.c(ANSI.gray, ts)}  ${this.c(color, sym)} ${this.c(ANSI.bold, padRight(scope, 11))}  ${cleanMsg}\n`
      : `[${ts}] ${sym} ${padRight(scope, 11)} ${cleanMsg}\n`;
    this.flushFrame(line);
  }

  printFinalReport(summaries: ChallengeRunSummary[], summaryPath: string, elapsedSec?: number): void {
    this.stop();
    const totalFlags = summaries.reduce((a, s) => a + s.flag_count, 0);
    const capturedFlags = summaries.reduce((a, s) => a + s.accepted_flags, 0);
    const solvedChallenges = summaries.filter((s) => s.accepted_flags >= s.flag_count && s.flag_count > 0).length;
    const totalPrompt = summaries.reduce((a, s) => a + s.prompt_tokens, 0);
    const totalCached = summaries.reduce((a, s) => a + s.cached_tokens, 0);
    const totalComp = summaries.reduce((a, s) => a + s.completion_tokens, 0);
    const cacheRate = totalPrompt > 0 ? ((totalCached / totalPrompt) * 100).toFixed(1) : "0.0";
    const scorePct = totalFlags > 0 ? ((capturedFlags / totalFlags) * 100).toFixed(1) : "0.0";
    const solvedPct = summaries.length > 0 ? ((solvedChallenges / summaries.length) * 100).toFixed(1) : "0.0";
    const avgSec =
      summaries.length > 0
        ? Math.round(summaries.reduce((a, s) => a + s.elapsed_sec, 0) / summaries.length)
        : 0;
    const wallSec = elapsedSec ?? Math.floor((Date.now() - this.startMs) / 1000);

    const domainStats = new Map<string, { solved: number; total: number }>();
    const tagCounts = new Map<string, number>();
    for (const s of summaries) {
      const dTag = shortDomainTag(s.domain);
      const cur = domainStats.get(dTag) ?? { solved: 0, total: 0 };
      cur.total += 1;
      if (s.accepted_flags >= s.flag_count && s.flag_count > 0) cur.solved += 1;
      domainStats.set(dTag, cur);
      for (const t of s.failure_tags) {
        tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);
      }
    }

    const bar = renderProgressBar(capturedFlags, totalFlags, 16, this.interactive);
    const rule = this.c(ANSI.gray, "─".repeat(76));
    const lines = [
      "",
      rule,
      `${this.c(ANSI.bold, "Fruit Summary")}  ·  ${bar}  ${this.c(ANSI.green, `${capturedFlags}/${totalFlags} Flags (${scorePct}%)`)}  ·  Solved ${solvedChallenges}/${summaries.length} (${solvedPct}%)  ·  ${formatDuration(wallSec)}`,
    ];
    if (domainStats.size > 0) {
      const domainLine = Array.from(domainStats.entries())
        .sort((a, b) => b[1].total - a[1].total)
        .map(([k, v]) => `${k} ${v.solved}/${v.total}`)
        .join("  ·  ");
      lines.push(this.c(ANSI.gray, `Domains   ${domainLine}`));
    }
    lines.push(
      this.c(
        ANSI.gray,
        `Tokens    ${formatTokens(totalPrompt)} prompt (${cacheRate}% cache) · ${formatTokens(totalComp)} comp  ·  Avg ${formatDuration(avgSec)}/task`,
      ),
    );
    if (tagCounts.size > 0) {
      const tagLine = Array.from(tagCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `${k}:${v}`)
        .join("  ");
      lines.push(this.c(ANSI.yellow, `Failures  ${tagLine}`));
    }
    lines.push(this.c(ANSI.gray, `Report    ${shortPath(summaryPath)}`), rule, "");
    this.writeRaw(lines.join("\n"));
  }
}
