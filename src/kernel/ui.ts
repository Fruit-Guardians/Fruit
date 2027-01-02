/**
 * 零依赖终端渲染器（现代圆角卡片 Inline 活体仪表盘，保留原生终端滚屏，不做全屏 TUI）：
 * - 交互式 TTY：上方流式沉淀去噪后的高价值里程碑/终态事件（18 列中间省略题号，告别同前缀撞脸），
 *   底部用 DEC Synchronized Output（`CSI ?2026h/l`）原子刷新圆角卡片总览 + 多车道槽位树
 *   （含领域色标、语义色温上下文水位、缓存命中率、自适应 `max_tokens` 指示、车道状态点与真实命令摘要）；
 * - 抗残影不变量：所有渲染行均经 ANSI 感知视觉宽度截断（兼容全角/CJK/Emoji），并监听 `resize` 事件，
 *   确保任意终端宽度下绝不发生意外折行导致光标回退错位（ghosting）；
 * - 非 TTY / Hosted / `--plain`：零 ANSI 转义符，输出清晰单行事件流、缩进树形战况心跳与对齐终态成绩单。
 */
import type { AdaptiveMaxTokensSummary } from "./adaptive_tokens.js";
import type { ChallengeDomain, ChallengeRunSummary } from "./types.js";
import {
  ANSI,
  buildBoxBottom,
  buildBoxDivider,
  buildBoxRow,
  buildBoxTop,
  compactEventMessage,
  displayWidth,
  domainAnsiColor,
  extractHost,
  formatDuration,
  formatScopeCol,
  formatTokens,
  formatToolAction,
  maskSecret,
  middleTruncateToWidth,
  nowClock,
  padLeft,
  padRight,
  renderBareBar,
  renderProgressBar,
  sanitizeInlineText,
  shortDomainTag,
  shortPath,
  shortWorkerLabel,
  truncateAnsiToWidth,
  truncateToWidth,
} from "./ui_format.js";

export {
  compactEventMessage,
  displayWidth,
  formatDuration,
  formatScopeCol,
  formatTokens,
  formatToolAction,
  maskSecret,
  middleTruncateToWidth,
  renderProgressBar,
  sanitizeInlineText,
  shortDomainTag,
  shortWorkerLabel,
  truncateAnsiToWidth,
  truncateToWidth,
};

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
  adaptiveMaxTokens?: AdaptiveMaxTokensSummary;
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
  contextWindow?: number;
  contextResetTokens?: number;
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

const SYNC_START = "\x1b[?2026h";
const SYNC_END = "\x1b[?2026l";

function formatGraphMini(stats?: GraphMiniStats): string {
  if (!stats) return "";
  const parts = [`F:${stats.facts}`];
  if (stats.credentials > 0) parts.push(`C:${stats.credentials}`);
  if ((stats.internalHosts ?? 0) > 0) parts.push(`H:${stats.internalHosts}`);
  return `graph ${parts.join(" ")}`;
}

function formatCompactPhase(phase?: string): string {
  if (!phase) return "Run";
  return phase.replace(/\s*\(K=(\d+)\)/, " K=$1").replace(/\s*\((P\d+)\)/, " $1");
}

function ctxHeatColor(ctxTokens: number, resetTokens: number): string {
  if (resetTokens <= 0) return ANSI.gray;
  const ratio = ctxTokens / resetTokens;
  if (ratio >= 0.85) return ANSI.red;
  if (ratio >= 0.7) return ANSI.yellow;
  return ANSI.gray;
}

function laneStatusGlyph(action: string, colorize: (code: string, text: string) => string): string {
  const lower = action.toLowerCase();
  if (lower.includes("waiting on bg_jobs") || lower.includes("bg_jobs")) {
    return colorize(ANSI.cyan, "◌");
  }
  if (lower === "idle" || lower.startsWith("idle ") || lower.startsWith("team_wait")) {
    return colorize(ANSI.gray, "○");
  }
  return colorize(ANSI.green, "●");
}

function formatAdaptiveMaxTokensBadge(
  summary: AdaptiveMaxTokensSummary | undefined,
  colorize: (code: string, text: string) => string,
): string {
  if (!summary || !summary.current) return "";
  const k = `${Math.round(summary.current / 1024)}k`;
  if (summary.adjusted === "up") return colorize(ANSI.cyan, `max_t ${k}↑`);
  if (summary.adjusted === "down") return colorize(ANSI.yellow, `max_t ${k}↓`);
  return colorize(ANSI.gray, `max_t ${k}`);
}

/**
 * 纯函数仪表盘渲染器：输入快照与终端列宽，输出严格定宽裁剪后的多行帧数组（零 I/O，便于单测）。
 * - 宽屏（>= 64 列）渲染圆角卡片盒框（`╭─╮│├─┤╰─╯`）；窄屏自动退化为紧凑无框布局，保证绝不折行残影。
 */
export function renderDashboardLines(snap: DashboardRenderSnapshot): string[] {
  const c = (code: string, text: string) => (snap.interactive ? `${code}${text}${ANSI.reset}` : text);
  const cols = Math.max(48, snap.cols);
  const useBox = cols >= 64;
  const boxWidth = Math.min(cols, 108);
  const border = (s: string) => c(ANSI.gray, s);
  const nowMs = snap.nowMs ?? Date.now();

  const solvedPct =
    snap.completedChallenges > 0
      ? ((snap.solvedChallenges / snap.completedChallenges) * 100).toFixed(1)
      : "0.0";
  const barWidth = boxWidth >= 90 ? 18 : 14;
  const bar = renderBareBar(snap.completedChallenges, snap.totalChallenges, barWidth, snap.interactive);
  const queuePart =
    snap.queuePrimary > 0 || snap.queuePass2 > 0
      ? ` · Q: ${snap.queuePrimary} p1${snap.queuePass2 > 0 ? ` / ${snap.queuePass2} p2` : ""}`
      : "";
  const titleLine =
    `${bar}  ${c(ANSI.bold, `${snap.completedChallenges}/${snap.totalChallenges}`)}` +
    ` ${c(ANSI.gray, `(${solvedPct}% solved)`)}` +
    ` · ${c(ANSI.green, `⚑ ${snap.capturedFlags}/${snap.totalFlags}`)}` +
    c(ANSI.gray, queuePart);

  const cachePct =
    snap.usage.prompt > 0 ? Math.round((snap.usage.cached / snap.usage.prompt) * 100) : 0;
  const cacheColor = cachePct >= 80 ? ANSI.green : cachePct >= 50 ? ANSI.yellow : ANSI.gray;
  const totalTok = snap.usage.prompt + snap.usage.completion;
  const budgetPart = snap.totalBudgetSec > 0 ? `/${formatDuration(snap.totalBudgetSec)}` : "";
  const tokPart =
    totalTok > 0
      ? `tok ${formatTokens(totalTok)}${cachePct > 0 ? ` ${c(cacheColor, `(${cachePct}% cache)`)}` : ""}`
      : "tok 0";
  const avgPart = snap.avgSolvedOrDoneSec > 0 ? `avg ${formatDuration(snap.avgSolvedOrDoneSec)}/task` : "avg -";
  const llmPart =
    snap.llmHealth.fallbacks > 0
      ? c(ANSI.yellow, `llm fallback(${snap.llmHealth.fallbacks})`)
      : snap.llmHealth.retries > 0
        ? c(ANSI.yellow, `llm retry(${snap.llmHealth.retries})`)
        : c(ANSI.green, "llm ok");
  const maxTokPart = formatAdaptiveMaxTokensBadge(snap.llmHealth.adaptiveMaxTokens, c);
  const telemetryLine =
    `⏱ ${formatDuration(snap.elapsedSec)}${c(ANSI.gray, budgetPart)}` +
    ` · ${tokPart}` +
    ` · ${c(ANSI.gray, avgPart)}` +
    ` · ${llmPart}` +
    (maxTokPart ? ` · ${maxTokPart}` : "");

  const lines: string[] = useBox
    ? [
        buildBoxTop(titleLine, boxWidth, border),
        buildBoxRow(telemetryLine, boxWidth, border),
        buildBoxDivider(boxWidth, border),
      ]
    : [border("─".repeat(boxWidth)), `  ${titleLine}`, `  ${telemetryLine}`, border("─".repeat(boxWidth))];

  const pushRow = (content: string): void => {
    lines.push(useBox ? buildBoxRow(content, boxWidth, border) : `  ${content}`);
  };

  const activeSlots = snap.slots
    .filter((s) => s.status === "active")
    .sort((a, b) => a.slotId - b.slotId);

  if (activeSlots.length === 0) {
    pushRow(c(ANSI.gray, "idle"));
  } else {
    // 槽位题号列宽按活跃题号动态收敛（6..18 列），既完整显示 PCHAL-2027-0150 又不浪费短题号空间
    const codeColWidth = Math.min(
      18,
      Math.max(6, ...activeSlots.map((s) => displayWidth(s.challengeCode ?? "-"))),
    );
    const domainColWidth = Math.max(5, ...activeSlots.map((s) => displayWidth(`[${shortDomainTag(s.domain)}]`)));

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
      const metricPart = isMultiFlag
        ? c(ANSI.green, `⚑ ${s.flagsCollected ?? 0}/${s.flagCount}`)
        : c(ctxHeatColor(maxLaneCtx, resetTokens), `ctx ${ctxK}k/${resetK}k`);
      const graphStr = formatGraphMini(s.graphStats);

      const slotHeader =
        `${c(ANSI.cyan, `s${s.slotId}`)} ` +
        `${c(ANSI.bold, formatScopeCol(s.challengeCode ?? "-", codeColWidth))} ` +
        `${c(domainAnsiColor(s.domain), padRight(domainTag, domainColWidth))} ` +
        `${padRight(phaseStr, 10)} ` +
        `${c(ANSI.gray, padRight(turnStr, 4))} ` +
        `${c(ANSI.gray, padRight(slotElapsed, 6))} ` +
        `${metricPart}` +
        (graphStr ? `  ${c(ANSI.dim, graphStr)}` : "");
      pushRow(slotHeader);

      if (lanes.length > 0) {
        const showTier = lanes.length > 1 || lanes.some((l) => l.tier === "sniper");
        const laneTagWidth = Math.min(
          16,
          Math.max(
            6,
            ...lanes.map((l) => displayWidth(`${l.label}${showTier && l.tier ? ` [${l.tier}]` : ""}`)),
          ),
        );
        lanes.forEach((lane, idx) => {
          const branch = idx === lanes.length - 1 ? "└─" : "├─";
          const tierBadge = showTier && lane.tier ? ` [${lane.tier}]` : "";
          const laneTag = padRight(`${lane.label}${tierBadge}`, laneTagWidth);
          const actionText = sanitizeInlineText(lane.action || "thinking");
          const glyph = laneStatusGlyph(actionText, c);
          const laneCtxPart =
            lane.contextTokens && lane.contextTokens > 0
              ? ` ${c(ctxHeatColor(lane.contextTokens, resetTokens), padLeft(`${Math.round(lane.contextTokens / 1000)}k`, 4))}`
              : "";
          const isDelegateAction = actionText.startsWith("↳");
          const renderedAction = isDelegateAction ? c(ANSI.cyan, actionText) : c(ANSI.dim, actionText);
          pushRow(`   ${c(ANSI.gray, `${branch} ${laneTag}`)} ${glyph}${laneCtxPart}  ${renderedAction}`);
        });
      } else if (s.lastAction) {
        const fallbackAction = sanitizeInlineText(s.lastAction);
        pushRow(`   ${c(ANSI.gray, "└─ init")} ${c(ANSI.gray, "○")}  ${c(ANSI.dim, fallbackAction)}`);
      }
    }
  }

  if (useBox) {
    lines.push(buildBoxBottom(boxWidth, border));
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
    const tokStr = totalTok > 0 ? ` · ${formatTokens(totalTok)} tok (${cachePct}% cache)` : "";
    const maxTokStr = snap.llmHealth.adaptiveMaxTokens
      ? ` · max_t ${Math.round(snap.llmHealth.adaptiveMaxTokens.current / 1024)}k${
          snap.llmHealth.adaptiveMaxTokens.adjusted === "up"
            ? "↑"
            : snap.llmHealth.adaptiveMaxTokens.adjusted === "down"
              ? "↓"
              : ""
        }`
      : "";

    const out: string[] = [
      `[${nowClock()}] ── status · ${snap.completedChallenges}/${snap.totalChallenges} (${solvedPct}% solved) · ⚑ ${snap.capturedFlags}/${snap.totalFlags}${queueStr} · ${formatDuration(snap.elapsedSec)}${tokStr}${maxTokStr}`,
    ];
    const active = snap.slots
      .filter((s) => s.status === "active")
      .sort((a, b) => a.slotId - b.slotId);
    const nowMs = Date.now();
    for (const s of active) {
      const slotElapsed = s.startedAtMs ? formatDuration((nowMs - s.startedAtMs) / 1000) : "0s";
      const lanes = Object.values(s.lanes ?? {});
      const maxCtx = lanes.reduce((acc, l) => Math.max(acc, l.contextTokens ?? 0), s.contextTokens ?? 0);
      const resetK = Math.round((s.contextResetTokens ?? 500_000) / 1000);
      const ctxPart = (s.flagCount ?? 1) > 1
        ? `⚑ ${s.flagsCollected ?? 0}/${s.flagCount}`
        : `ctx ${Math.round(maxCtx / 1000)}k/${resetK}k`;
      const graphStr = formatGraphMini(s.graphStats).replace(/^graph /, "");
      out.push(
        `              s${s.slotId} ${middleTruncateToWidth(s.challengeCode ?? "-", 18)} [${shortDomainTag(s.domain)}] ${formatCompactPhase(s.phase)} T${s.turnCount ?? 0} ${slotElapsed} ${ctxPart}${graphStr ? ` ${graphStr}` : ""}`,
      );
      if (lanes.length > 0) {
        lanes.forEach((l, idx) => {
          const branch = idx === lanes.length - 1 ? "└─" : "├─";
          const ctxTag = l.contextTokens && l.contextTokens > 0 ? ` [${Math.round(l.contextTokens / 1000)}k]` : "";
          out.push(`                 ${branch} ${l.label}${ctxTag}: ${sanitizeInlineText(l.action, 76)}`);
        });
      } else if (s.lastAction) {
        out.push(`                 └─ init: ${sanitizeInlineText(s.lastAction, 76)}`);
      }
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
    const titleParts = [
      this.c(`${ANSI.bold}${ANSI.cyan}`, `Fruit v${meta.version}`),
      `${meta.profile} (${meta.maxConcurrency} ${meta.maxConcurrency === 1 ? "slot" : "slots"})`,
      this.c(ANSI.bold, meta.model),
    ];
    const metaParts = [
      `target ${extractHost(meta.benchmarkBaseUrl)}`,
      shortPath(meta.runsDir),
    ];
    if (meta.contextWindow && meta.contextResetTokens) {
      metaParts.push(`ctx ${Math.round(meta.contextResetTokens / 1000)}k/${Math.round(meta.contextWindow / 1000)}k`);
    }
    if (meta.heterogeneousPlanner || (meta.plannerModel && meta.plannerModel !== meta.model)) {
      metaParts.push(this.c(ANSI.magenta, `planner ${meta.plannerModel}`));
    }
    if (meta.visionModel) metaParts.push(`vision ${meta.visionModel}`);
    if (meta.hosted) metaParts.push("Hosted");
    if (meta.offline) metaParts.push(this.c(ANSI.yellow, "OFFLINE"));
    if (meta.resumedCount && meta.resumedCount > 0) {
      metaParts.push(`resume (-${meta.resumedCount} solved)`);
    }

    const sep = this.c(ANSI.gray, " · ");
    const cols = this.currentCols();
    if (this.interactive && cols >= 64) {
      const boxW = Math.min(cols, 108);
      const border = (s: string) => this.c(ANSI.gray, s);
      const card = [
        "",
        buildBoxTop(titleParts.join(sep), boxW, border),
        buildBoxRow(this.c(ANSI.gray, metaParts.join(" · ")), boxW, border),
        buildBoxBottom(boxW, border),
        "",
      ].join("\n");
      this.flushFrame(`${card}\n`);
      return;
    }

    const bannerText = `\n${titleParts.join("  ·  ")}  ·  ${shortPath(meta.runsDir)}\n${metaParts.join("  ·  ")}\n\n`;
    this.flushFrame(bannerText);
  }

  logEvent(level: LogLevel, scope: string, message: string): void {
    const ts = nowClock();
    const symMap: Record<LogLevel, { sym: string; color: string }> = {
      INFO: { sym: "·", color: ANSI.gray },
      START: { sym: "▸", color: ANSI.cyan },
      FLAG: { sym: "⚑", color: `${ANSI.bold}${ANSI.green}` },
      DONE: { sym: "✓", color: ANSI.green },
      WARN: { sym: "✗", color: ANSI.yellow },
      ERROR: { sym: "✖", color: ANSI.red },
      RESET: { sym: "↻", color: ANSI.magenta },
      DELEGATE: { sym: "↳", color: ANSI.cyan },
      MILESTONE: { sym: "◆", color: ANSI.cyan },
    };
    const { sym, color } = symMap[level];
    const cleanMsg = compactEventMessage(message);
    const scopeCol = formatScopeCol(scope, 18);
    const line = this.interactive
      ? `  ${this.c(ANSI.gray, ts)}  ${this.c(color, sym)} ${this.c(ANSI.bold, scopeCol)}  ${cleanMsg}\n`
      : `[${ts}] ${sym} ${scopeCol} ${cleanMsg}\n`;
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
    const rule = this.c(ANSI.gray, "─".repeat(82));
    const lines = [
      "",
      rule,
      `${this.c(`${ANSI.bold}${ANSI.cyan}`, "Fruit Summary")}  ·  ${bar}  ${this.c(ANSI.green, `${capturedFlags}/${totalFlags} Flags (${scorePct}%)`)}  ·  Solved ${solvedChallenges}/${summaries.length} (${solvedPct}%)  ·  ${formatDuration(wallSec)}`,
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
    if (summaries.length > 0) {
      lines.push("");
      const maxRows = 30;
      const shown = summaries.slice(0, maxRows);
      for (const s of shown) {
        const solved = s.accepted_flags >= s.flag_count && s.flag_count > 0;
        const icon = solved ? this.c(ANSI.green, "✓") : this.c(ANSI.red, "✗");
        const code = formatScopeCol(s.unique_code, 18);
        const dom = this.c(domainAnsiColor(s.domain), padRight(shortDomainTag(s.domain), 5));
        const flagCol = padLeft(`${s.accepted_flags}/${s.flag_count}`, 4);
        const durCol = padLeft(formatDuration(s.elapsed_sec), 6);
        const totTok = s.prompt_tokens + s.completion_tokens;
        const tokCol = padLeft(formatTokens(totTok), 6);
        const cacheCol =
          s.prompt_tokens > 0 ? padLeft(`${Math.round((s.cached_tokens / s.prompt_tokens) * 100)}%`, 4) : "   -";
        const tags = s.failure_tags.length > 0 ? this.c(ANSI.yellow, s.failure_tags.join(",")) : this.c(ANSI.gray, "-");
        lines.push(`  ${icon}  ${this.c(ANSI.bold, code)}  ${dom}  ${flagCol}  ${durCol}  ${tokCol}  ${this.c(ANSI.gray, cacheCol)}  ${tags}`);
      }
      if (summaries.length > maxRows) {
        lines.push(this.c(ANSI.gray, `  ... +${summaries.length - maxRows} more challenge(s) in summary.md`));
      }
      lines.push("");
    }
    lines.push(this.c(ANSI.gray, `Report    ${shortPath(summaryPath)}`), rule, "");
    this.writeRaw(lines.join("\n"));
  }
}
