import path from "node:path";
import type { ChallengeDomain, ChallengeRunSummary } from "./types.js";

export type LogLevel = "INFO" | "START" | "FLAG" | "DONE" | "WARN" | "ERROR" | "RESET" | "DELEGATE";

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
}

export interface BannerMeta {
  version: string;
  profile: string;
  model: string;
  plannerModel: string;
  heterogeneousPlanner: boolean;
  maxConcurrency: number;
  hosted: boolean;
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
  getUsage?: () => { prompt: number; cached: number; completion: number; requests: number };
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

function nowClock(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

function padRight(str: string, len: number): string {
  if (str.length >= len) return str.slice(0, len);
  return str + " ".repeat(len - str.length);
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

/**
 * Minimal, zero-dependency ANSI/UTF-8 terminal UI (Pi / Vitest aesthetic).
 * - Interactive TTY: crisp 2-line header, semantic symbol event stream, airy active-slot footer.
 * - Non-TTY / Hosted / --plain: zero ANSI escape codes, clean timestamped lines + 60s heartbeat.
 */
export class TerminalUI {
  private readonly interactive: boolean;
  private readonly stream: NodeJS.WritableStream;
  private readonly maxConcurrency: number;
  private readonly totalBudgetSec: number;
  private readonly getUsage?: TerminalUIOptions["getUsage"];
  private readonly startMs = Date.now();

  private slots = new Map<number, SlotDisplayState>();
  private completedByCode = new Map<string, ChallengeRunSummary>();
  private totalChallenges = 0;
  private totalFlags = 0;
  private completedChallenges = 0;
  private capturedFlags = 0;
  private lastFooterLines = 0;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(options: TerminalUIOptions) {
    this.stream = options.stream ?? process.stdout;
    const isTty = Boolean((this.stream as NodeJS.WriteStream).isTTY);
    this.interactive =
      isTty &&
      !options.plain &&
      !process.env.NO_COLOR &&
      process.env.TSECBENCH_HOSTED !== "true";
    this.maxConcurrency = Math.max(1, options.maxConcurrency);
    this.totalBudgetSec = options.totalBudgetSec;
    this.getUsage = options.getUsage;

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

  private writeRaw(text: string): void {
    this.stream.write(text);
  }

  private clearFooter(): void {
    if (!this.interactive || this.lastFooterLines <= 0) return;
    this.writeRaw(`\x1b[${this.lastFooterLines}A\x1b[J`);
    this.lastFooterLines = 0;
  }

  private renderFooter(): void {
    if (!this.interactive || this.stopped) return;
    const elapsedSec = Math.floor((Date.now() - this.startMs) / 1000);
    const bar = renderProgressBar(this.completedChallenges, this.totalChallenges, 14, true);

    const usage = this.getUsage?.() ?? { prompt: 0, cached: 0, completion: 0, requests: 0 };
    const cachePct = usage.prompt > 0 ? Math.round((usage.cached / usage.prompt) * 100) : 0;
    const totalTok = usage.prompt + usage.completion;
    const tokPart =
      totalTok > 0
        ? `  ·  ${formatTokens(totalTok)} tok${cachePct > 0 ? ` (${cachePct}% cache)` : ""}`
        : "";

    const width = Math.min(Math.max((this.stream as NodeJS.WriteStream).columns ?? 80, 68), 96);
    const divider = this.c(ANSI.gray, "─".repeat(width));
    const headerLine =
      `${bar} ${this.c(ANSI.bold, `${this.completedChallenges}/${this.totalChallenges}`)}` +
      `  ·  Flags ${this.c(ANSI.green, `${this.capturedFlags}/${this.totalFlags}`)}` +
      `  ·  ${formatDuration(elapsedSec)}` +
      this.c(ANSI.gray, tokPart);

    const lines: string[] = [divider, headerLine];
    const activeSlots = Array.from(this.slots.values()).filter((s) => s.status === "active");

    if (activeSlots.length === 0) {
      lines.push(this.c(ANSI.gray, "  idle"));
    } else {
      for (const s of activeSlots) {
        const slotElapsed = s.startedAtMs ? formatDuration((Date.now() - s.startedAtMs) / 1000) : "0s";
        const ctxTokens = s.contextTokens ?? 0;
        const resetTokens = s.contextResetTokens ?? 200000;
        const ctxK = Math.round(ctxTokens / 1000);
        const resetK = Math.round(resetTokens / 1000);
        const ctxStr = ctxTokens >= resetTokens * 0.5 ? `${ctxK}k/${resetK}k` : `${ctxK}k`;
        const flagPart =
          (s.flagCount ?? 1) > 1 ? ` · F:${s.flagsCollected ?? 0}/${s.flagCount}` : "";
        const meta = `${s.phase ?? "Run"} · T${s.turnCount ?? 0} · ${ctxStr}${flagPart}`;
        const actionStr = s.lastAction ? `  ▸ ${s.lastAction.slice(0, 22)}` : "";
        lines.push(
          `  ${this.c(ANSI.cyan, String(s.slotId))}  ` +
            `${this.c(ANSI.bold, padRight(s.challengeCode ?? "-", 13))}  ` +
            `${padRight(meta, 26)}  ` +
            `${this.c(ANSI.gray, padRight(slotElapsed, 6))}` +
            `${this.c(ANSI.dim, actionStr)}`,
        );
      }
    }

    this.writeRaw(`${lines.join("\n")}\n`);
    this.lastFooterLines = lines.length;
  }

  start(): void {
    if (this.timer || this.stopped) return;
    if (this.interactive) {
      this.renderFooter();
      this.timer = setInterval(() => {
        this.clearFooter();
        this.renderFooter();
      }, 1000);
      this.timer.unref();
    } else {
      this.timer = setInterval(() => {
        const elapsedSec = Math.floor((Date.now() - this.startMs) / 1000);
        const active = Array.from(this.slots.values())
          .filter((s) => s.status === "active")
          .map((s) => `${s.challengeCode}(${s.phase ?? "run"},T${s.turnCount ?? 0})`)
          .join(", ");
        this.writeRaw(
          `[${nowClock()}] · progress ${this.completedChallenges}/${this.totalChallenges} · flags ${this.capturedFlags}/${this.totalFlags} · ${formatDuration(elapsedSec)} · active: ${active || "none"}\n`,
        );
      }, 60_000);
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
    this.clearFooter();
    if (this.interactive) {
      this.writeRaw("\x1b[?25h");
    }
  }

  setTotals(totalChallenges: number, totalFlags: number): void {
    this.totalChallenges = totalChallenges;
    this.totalFlags = totalFlags;
  }

  recordCompleted(summary: ChallengeRunSummary): void {
    // Idempotent per-challenge update so Pass 1 -> Pass 2 never inflates progress above totalChallenges
    this.completedByCode.set(summary.unique_code, summary);
    this.completedChallenges = this.completedByCode.size;
    let flags = 0;
    for (const s of this.completedByCode.values()) {
      flags += s.accepted_flags;
    }
    this.capturedFlags = flags;
  }

  updateSlot(slotId: number, patch: Partial<SlotDisplayState>): void {
    const prev = this.slots.get(slotId) ?? { slotId, status: "idle" as const };
    this.slots.set(slotId, { ...prev, ...patch, slotId });
  }

  clearSlot(slotId: number): void {
    this.slots.set(slotId, { slotId, status: "idle" });
  }

  printBanner(meta: BannerMeta): void {
    this.clearFooter();
    const parts1 = [
      this.c(ANSI.bold, `Fruit v${meta.version}`),
      `${meta.profile} (${meta.maxConcurrency} ${meta.maxConcurrency === 1 ? "slot" : "slots"})`,
      meta.model,
    ];
    if (meta.heterogeneousPlanner || (meta.plannerModel && meta.plannerModel !== meta.model)) {
      parts1.push(`planner ${meta.plannerModel}`);
    }
    if (meta.hosted) parts1.push("Hosted");

    const parts2 = [
      `run ${shortPath(meta.runsDir)}`,
      `target ${extractHost(meta.benchmarkBaseUrl)}`,
    ];
    if (meta.resumedCount && meta.resumedCount > 0) {
      parts2.push(`resume (-${meta.resumedCount} solved)`);
    }

    const sep = this.c(ANSI.gray, "  ·  ");
    this.writeRaw(`\n${parts1.join(sep)}\n${this.c(ANSI.gray, parts2.join("  ·  "))}\n\n`);
    if (this.timer) this.renderFooter();
  }

  logEvent(level: LogLevel, scope: string, message: string): void {
    this.clearFooter();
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
    };
    const { sym, color } = symMap[level];
    const line = this.interactive
      ? `${this.c(ANSI.gray, ts)}  ${this.c(color, sym)} ${this.c(ANSI.bold, padRight(scope, 13))}  ${message}\n`
      : `[${ts}] ${sym} ${padRight(scope, 13)} ${message}\n`;
    this.writeRaw(line);
    if (this.timer && !this.stopped) this.renderFooter();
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
    const avgSec =
      summaries.length > 0
        ? Math.round(summaries.reduce((a, s) => a + s.elapsed_sec, 0) / summaries.length)
        : 0;
    const wallSec = elapsedSec ?? Math.floor((Date.now() - this.startMs) / 1000);

    const tagCounts = new Map<string, number>();
    for (const s of summaries) {
      for (const t of s.failure_tags) {
        tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);
      }
    }

    const bar = renderProgressBar(capturedFlags, totalFlags, 16, this.interactive);
    const rule = this.c(ANSI.gray, "─".repeat(72));
    const lines = [
      "",
      rule,
      `${this.c(ANSI.bold, "Fruit Summary")}  ·  ${bar}  ${this.c(ANSI.green, `${capturedFlags}/${totalFlags} Flags (${scorePct}%)`)}  ·  Solved ${solvedChallenges}/${summaries.length}  ·  ${formatDuration(wallSec)}`,
      this.c(
        ANSI.gray,
        `Tokens  ${formatTokens(totalPrompt)} prompt (${cacheRate}% cache) · ${formatTokens(totalComp)} comp  ·  Avg ${formatDuration(avgSec)}/task`,
      ),
    ];
    if (tagCounts.size > 0) {
      const tagLine = Array.from(tagCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `${k}:${v}`)
        .join("  ");
      lines.push(this.c(ANSI.yellow, `Failures  ${tagLine}`));
    }
    lines.push(this.c(ANSI.gray, `Report  ${shortPath(summaryPath)}`), rule, "");
    this.writeRaw(lines.join("\n"));
  }
}
