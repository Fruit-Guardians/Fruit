import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PacingAndSyncResponse } from "../kernel/types.js";
import {
  callInternal,
  extractTextContent,
  loadWorkerConfig,
  replaceTextInContent,
  splitTrustedL0Footer,
} from "./common.js";

/** L1 工具输出整形阈值：适配长上下文推理窗口，保留中等体量源码/日志完整信息，同时对超大输出做无损归档与整形 */
export const OUTPUT_MAX_BYTES = 16_384;
export const OUTPUT_MAX_LINES = 300;
const HEAD_LINES = 80;
const TAIL_LINES = 140;
const LONG_LINE_SLICE_CHARS = 6_000;

/** L0 控制面工具自带分页/长度预算，严禁对其执行 HTML 骨架化或 300 行截断（防止破坏 `team_wait` 24k 分页报告 JSON） */
const CONTROL_PLANE_TOOLS = new Set([
  "team_wait",
  "team_spawn",
  "team_fork",
  "team_message",
  "team_close",
  "team_tasks",
  "send_message",
  "delegate",
  "submit_flag",
  "record_finding",
]);

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]/g;
const HTML_SHAPABLE_TOOLS = new Set(["bash", "pty"]);
const INLINE_JS_SIGNAL_RE =
  /(?:fetch\s*\(|XMLHttpRequest|api\/|token|auth|eval\s*\(|innerHTML|document\.cookie|location\.|window\.)/i;

/**
 * 精准判定 bash/pty 响应是否真的是 HTML 文档（仅用于决定是否启用 HTML 语义骨架化）：
 * - 绝不对 `read`/`grep`/`find`/`ls` 等文件检索工具触发，避免源码/配置文件中出现 `<html>`/`<form>` 被剥掉尖括号与行号；
 * - 若带 HTTP 响应头，优先尊重 `Content-Type`（非 html 响应如 JSON/JS/纯文本直接跳过）；
 * - 否则仅当正文开头 1KB 内确实出现文档级 HTML 声明（`<!doctype html` / `<html` / `<head...<body`）且非 JSON/grep 输出时才判定为 HTML。
 */
function isLikelyHtmlDocument(text: string): boolean {
  let body = text;
  if (/^HTTP\/\d(?:\.\d)?\s+\d{3}\b/i.test(text.trimStart())) {
    const splitMatch = /\r?\n\r?\n/.exec(text);
    if (splitMatch && splitMatch.index > 0) {
      const headers = text.slice(0, splitMatch.index);
      const ctMatch = /^content-type\s*:\s*([^\r\n]+)/im.exec(headers);
      if (ctMatch) {
        const ct = ctMatch[1].toLowerCase();
        if (!ct.includes("html") && !ct.includes("xhtml")) return false;
        body = text.slice(splitMatch.index + splitMatch[0].length);
        return /(?:<!doctype\s+html|<html\b|<body\b|<form\b|<head\b)/i.test(body.slice(0, 2048));
      }
      body = text.slice(splitMatch.index + splitMatch[0].length);
    }
  }
  const head = body.trimStart().slice(0, 1024);
  if (!head) return false;
  // 排除 JSON 与 `path:line:` grep 结果，防止嵌套 HTML 字符串被误骨架化
  if (head.startsWith("{") || head.startsWith("[")) return false;
  if (/^[^\s:<>]{1,180}:\d+[:|-]/.test(head)) return false;
  return /^(?:<!--[\s\S]{0,200}-->\s*)*(?:<!doctype\s+html\b|<html\b|<head\b|<body\b)/i.test(head) ||
    /<head\b[\s\S]{0,512}<body\b/i.test(head);
}

function normalizeTerminalOutput(raw: string): string {
  const noAnsi = raw.replace(ANSI_RE, "");
  return noAnsi
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line;
      const segs = line.split("\r").filter((s) => s.length > 0);
      return segs.length > 0 ? segs[segs.length - 1] : "";
    })
    .join("\n");
}

function summarizeAttr(tag: string, attr: string): string | null {
  const re = new RegExp(`\\b${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const m = re.exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3] ?? "").trim() : null;
}

function extractHtmlSemanticSkeleton(text: string, archivedPath: string | null): string {
  const out: string[] = [];

  // Preserve leading HTTP status/header block if present
  let html = text;
  if (/^HTTP\/\d(?:\.\d)?\s+\d{3}\b/i.test(text.trimStart())) {
    const splitMatch = /\r?\n\r?\n/.exec(text);
    if (splitMatch && splitMatch.index > 0) {
      const headers = text.slice(0, splitMatch.index).trim().slice(0, 1200);
      out.push("## HTTP Headers", headers);
      html = text.slice(splitMatch.index + splitMatch[0].length);
    }
  }

  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.replace(/\s+/g, " ").trim();
  if (title) out.push(`Title: ${title.slice(0, 120)}`);

  // HTML comments (high CTF/AppSec signal)
  const comments: string[] = [];
  for (const m of html.matchAll(/<!--([\s\S]*?)-->/g)) {
    const c = m[1].replace(/\s+/g, " ").trim();
    if (c && !c.startsWith("[if ")) {
      comments.push(c.slice(0, 160));
      if (comments.length >= 6) break;
    }
  }
  if (comments.length) {
    out.push("## HTML Comments", ...comments.map((c) => `- <!-- ${c} -->`));
  }

  // Forms & inputs
  const formLines: string[] = [];
  for (const fm of html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)) {
    const attrs = fm[1] ?? "";
    const body = fm[2] ?? "";
    const method = (summarizeAttr(attrs, "method") || "GET").toUpperCase();
    const action = summarizeAttr(attrs, "action") || "(self)";
    const fields: string[] = [];
    for (const inp of body.matchAll(/<(?:input|textarea|select)\b([^>]*)>/gi)) {
      const ia = inp[1] ?? "";
      const name = summarizeAttr(ia, "name") || summarizeAttr(ia, "id") || "";
      const type = summarizeAttr(ia, "type") || "";
      const val = summarizeAttr(ia, "value");
      if (!name && !type) continue;
      const valPart = val !== null && val.length <= 40 ? `="${val}"` : "";
      fields.push(`${name || "(unnamed)"}${type ? `:${type}` : ""}${valPart}`);
      if (fields.length >= 16) break;
    }
    formLines.push(`- [${method}] ${action} fields=[${fields.join(", ")}]`);
    if (formLines.length >= 8) break;
  }
  if (formLines.length) {
    out.push("## Forms", ...formLines);
  }

  // Script sources & high-signal inline JS lines
  const scriptSrcs = new Set<string>();
  const inlineJsSignals: string[] = [];
  for (const sm of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attrs = sm[1] ?? "";
    const src = summarizeAttr(attrs, "src");
    if (src) {
      scriptSrcs.add(src);
    } else if (sm[2]) {
      for (const line of sm[2].split("\n")) {
        const trimmed = line.trim();
        if (trimmed && INLINE_JS_SIGNAL_RE.test(trimmed)) {
          inlineJsSignals.push(trimmed.slice(0, 160));
          if (inlineJsSignals.length >= 12) break;
        }
      }
    }
  }
  if (scriptSrcs.size > 0) {
    out.push("## Scripts", ...Array.from(scriptSrcs).slice(0, 15).map((s) => `- ${s}`));
  }
  if (inlineJsSignals.length > 0) {
    out.push("## Inline JS Signals", ...inlineJsSignals.map((l) => `- ${l}`));
  }

  // Anchor hrefs
  const hrefs = new Set<string>();
  for (const am of html.matchAll(/<a\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)) {
    const h = (am[1] ?? am[2] ?? "").trim();
    if (h && !h.startsWith("#") && !h.startsWith("mailto:")) {
      hrefs.add(h.slice(0, 120));
      if (hrefs.size >= 20) break;
    }
  }
  if (hrefs.size > 0) {
    out.push(`## Links (${hrefs.size})`, Array.from(hrefs).join(" | "));
  }

  // Tag-stripped visible text
  const stripped = html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 1000);
  if (stripped) {
    out.push("## Visible Text", stripped);
  }

  out.push(
    `[output-governor shaped HTML -> semantic skeleton; full output archived at ${archivedPath ?? "(not archived)"} — use grep/read to inspect]`,
  );
  return out.join("\n");
}

/**
 * 确定性工具输出整形器（Output Governor）：
 * - 对 bash/pty 输出剥离 ANSI 转义序列并折叠 `\r` 进度条刷屏；
 * - 超过 16KB 或 300 行时：若为 HTML 则提取高信号语义骨架（HTTP 头/标题/注释/表单/脚本/链接/正文）；
 *   非 HTML 则采用「头 80 行 + 尾 140 行」截断（超长单行文本按字符头尾切片防翻倍），并附带完整归档文件路径供按需 `grep/read`。
 */
export function shapeToolOutput(
  toolName: string,
  rawText: string,
  archivedPath: string | null,
): { text: string; shaped: boolean } {
  const cleaned =
    toolName === "bash" || toolName === "pty" ? normalizeTerminalOutput(rawText) : rawText;

  const lines = cleaned.split("\n");
  const exceeds = Buffer.byteLength(cleaned, "utf-8") > OUTPUT_MAX_BYTES || lines.length > OUTPUT_MAX_LINES;
  if (!exceeds) {
    return { text: cleaned, shaped: cleaned !== rawText };
  }

  if (HTML_SHAPABLE_TOOLS.has(toolName) && isLikelyHtmlDocument(cleaned)) {
    return { text: extractHtmlSemanticSkeleton(cleaned, archivedPath), shaped: true };
  }

  // 当总行数不足 HEAD+TAIL 但字节数超限时（如压缩 JS / 单行大 JSON），改用字符头尾切片避免内容重复翻倍
  if (lines.length <= HEAD_LINES + TAIL_LINES) {
    const headStr = cleaned.slice(0, LONG_LINE_SLICE_CHARS);
    const tailStr = cleaned.slice(-LONG_LINE_SLICE_CHARS);
    const omittedChars = Math.max(0, cleaned.length - LONG_LINE_SLICE_CHARS * 2);
    const truncated = [
      headStr,
      `\n... [output-governor truncated ${omittedChars} chars in long-line output; full output archived at ${archivedPath ?? "(not archived)"} — use grep/read to inspect] ...\n`,
      tailStr,
    ].join("\n");
    return { text: truncated, shaped: true };
  }

  const head = lines.slice(0, HEAD_LINES).join("\n");
  const tail = lines.slice(-TAIL_LINES).join("\n");
  const omitted = Math.max(0, lines.length - HEAD_LINES - TAIL_LINES);
  const truncated = [
    head,
    `\n... [output-governor truncated ${omitted} lines; full output archived at ${archivedPath ?? "(not archived)"} — use grep/read to inspect] ...\n`,
    tail,
  ].join("\n");
  return { text: truncated, shaped: true };
}

/**
 * Pi 1.11.0 透明扩展（执行链第 2 环，紧随 `flag-sniffer` 之后）：
 * 1. 全量归档与整形：将超大输出归档至 `artifacts/<workerId>/step_<n>.log`（超 50KB 时优先复制 Pi 的 `fullOutputPath` 防前半段丢失），再执行 HTML 骨架化或头尾截断；
 * 2. 零缓存破坏节奏注入：轮询 `GET /internal/pacing-and-sync`，仅在 `tool_result` 尾部追加 `[Budget: ...]` 与增量 `[TEAM SYNC]`，绝不改动 System Prompt 破坏 KV-Cache。
 */
/**
 * 扫描既有归档目录中的最大 step 序号作为起点：
 * 防止同一 `workerId` 经 LRU `--session` 透明恢复重启新 Pi 进程后，从 `step_0001` 重头编号覆盖历史证据文件（P2-10）。
 */
export function resolveNextArtifactStepOffset(workerArtifactsDir: string): number {
  try {
    if (!fs.existsSync(workerArtifactsDir)) return 0;
    let maxStep = 0;
    for (const entry of fs.readdirSync(workerArtifactsDir)) {
      const m = /^step_(\d+)_.*\.log$/.exec(entry);
      if (m) {
        const num = Number(m[1]);
        if (Number.isFinite(num) && num > maxStep) maxStep = num;
      }
    }
    return maxStep;
  } catch {
    return 0;
  }
}

/**
 * 扫描顶层命令并展开显式内联 shell 调用（`bash/sh/zsh/dash/ash -c '...'` / `"..."`），同时剥离其余非 shell 引号字面量：
 * - 防止 `timeout 400 bash -c 'while ! ...; do sleep 5; done'` 借引号躲过轮询守卫；
 * - 保留 `echo "bash -c 'sleep 30'"`、`python3 -c 'time.sleep(60)'` 等非 shell 引号字面量被直接剥离，杜绝误伤。
 */
function stripQuotesUnwrappingInlineShell(src: string, depth = 0): string {
  const inlineShellRe = /(?:^|[;&|\n(){}\s])(?:\/(?:usr\/)?bin\/)?(?:ba|z|da|a)?sh\s+-[a-zA-Z]*c\s*$/;
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let j = i + 1;
      let inner = "";
      while (j < src.length) {
        if (quote === '"' && src[j] === "\\" && j + 1 < src.length) {
          inner += src[j + 1];
          j += 2;
          continue;
        }
        if (src[j] === quote) break;
        inner += src[j];
        j += 1;
      }
      const hasClosing = j < src.length && src[j] === quote;
      const preceding = out.slice(-48);
      if (hasClosing && depth < 2 && inlineShellRe.test(preceding)) {
        const cleanedInner = inner.replace(/https?:\/\/[^\s"'`<>|;&)]+/gi, " ");
        out += ` ${stripQuotesUnwrappingInlineShell(cleanedInner, depth + 1)} `;
      } else {
        out += " ";
      }
      i = hasClosing ? j + 1 : src.length;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * 剥离 heredoc 正文、HTTP URL 与单/双引号字符串（展开顶层 `sh/bash -c` 内联脚本），仅保留顶层 shell 骨架供 sleep 轮询守卫检测（Issue #6）：
 * 严禁误伤脚本内的 `time.sleep(...)`、heredoc 写入或数据字面量。
 */
function stripNonTopLevelShellText(command: string): string {
  const lines = command.split("\n");
  const kept: string[] = [];
  let closingDelim: string | null = null;
  for (const line of lines) {
    if (closingDelim !== null) {
      if (line.trim() === closingDelim) closingDelim = null;
      continue;
    }
    kept.push(line);
    const m = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1(?=\s|$|[;&|)])/.exec(line);
    if (m?.[2]) closingDelim = m[2];
  }
  return stripQuotesUnwrappingInlineShell(kept.join("\n")).replace(/https?:\/\/[^\s"'`<>|;&)]+/gi, " ");
}

function parseSleepDurationSec(raw: string): number {
  const m = /^(\d+(?:\.\d+)?)(s|m|h|d)?$/i.exec(raw.trim());
  if (!m) return 0;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val < 0) return 0;
  const unit = (m[2] ?? "s").toLowerCase();
  if (unit === "m") return val * 60;
  if (unit === "h") return val * 3600;
  if (unit === "d") return val * 86400;
  return val;
}

export interface SleepCommandAnalysis {
  totalSleepSec: number;
  busyWaitLoop: boolean;
  skeleton: string;
}

/** 分析顶层 shell 命令的 sleep 总时长、忙等循环与去数值归一化骨架 */
export function analyzeShellSleepCommand(command: string): SleepCommandAnalysis {
  const top = stripNonTopLevelShellText(command);
  let totalSleepSec = 0;
  let maxSingleSleepSec = 0;
  for (const m of top.matchAll(/(?:^|[;&|\n(){}\s])sleep\s+(\d+(?:\.\d+)?[smhd]?)(?=$|[\s;&|)])/gi)) {
    const sec = parseSleepDurationSec(m[1] ?? "");
    totalSleepSec += sec;
    if (sec > maxSingleSleepSec) maxSingleSleepSec = sec;
  }

  let busyWaitLoop = false;
  // 仅当 sleep 确实位于 while/until ... do ... (done) 循环体内部时才判定为忙等循环，绝不误伤循环 done 之后的无关短 sleep
  const loopRe = /\b(?:while|until)\b[\s\S]*?\bdo\b((?:(?!\bdone\b)[\s\S])*?)(?:\bdone\b|$)/gi;
  for (const lm of top.matchAll(loopRe)) {
    const loopBody = lm[1] ?? "";
    for (const sm of loopBody.matchAll(/(?:^|[;&|\n(){}\s])sleep\s+(\d+(?:\.\d+)?[smhd]?)(?=$|[\s;&|)])/gi)) {
      if (parseSleepDurationSec(sm[1] ?? "") >= 3) {
        busyWaitLoop = true;
        break;
      }
    }
    if (busyWaitLoop) break;
  }
  const seqFor = /\bfor\b[\s\S]{0,80}\bseq\s+(?:(\d+)\s+)?(\d+)\b[\s\S]*?\bdo\b((?:(?!\bdone\b)[\s\S])*?)(?:\bdone\b|$)/i.exec(top);
  if (seqFor) {
    const start = seqFor[1] ? Number(seqFor[1]) : 1;
    const end = Number(seqFor[2]);
    const body = seqFor[3] ?? "";
    const stepMatch = /(?:^|[;&|\n(){}\s])sleep\s+(\d+(?:\.\d+)?[smhd]?)(?=$|[\s;&|)])/i.exec(body);
    const stepSleep = stepMatch ? parseSleepDurationSec(stepMatch[1] ?? "") : 0;
    const iters = Math.max(0, end - start + 1);
    if (iters * stepSleep >= 25) busyWaitLoop = true;
  }

  const skeleton = top
    .replace(/\bsleep\s+\d+(?:\.\d+)?[smhd]?/gi, "sleep N")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  return { totalSleepSec, busyWaitLoop, skeleton };
}

const PRODUCTIVE_RESET_TOOLS = new Set([
  "write",
  "edit",
  "submit_flag",
  "record_finding",
  "team_spawn",
  "team_fork",
  "team_message",
]);

/**
 * 极简克制的两层确定性 sleep/轮询守卫（Issue #6）：
 * - 第一层：拦单条顶层 `sleep >= 25s` 或 `while/until/seq` 忙等循环（保留短 `sleep 1..15s` 与脚本内 `time.sleep`）；
 * - 第二层：近 5 轮滑窗拦「连续 >=3 轮 `sleep >= 5s` 累计 `>= 30s`」或「同归一化骨架 `>= 4` 次累计 `>= 20s`」，
 *   遇任何有效推进工具或收旗通知立刻清零，绝不误杀正常探索。
 */
export class SleepPollingTracker {
  private readonly history: Array<{ sleepSec: number; skeleton: string }> = [];

  reset(): void {
    this.history.length = 0;
  }

  evaluateBash(command: string): { blocked: boolean; reason?: string; detail?: string } {
    const info = analyzeShellSleepCommand(command);
    if (info.busyWaitLoop) {
      return {
        blocked: true,
        detail: `busy_wait_loop(sleep=${info.totalSleepSec}s)`,
        reason:
          "[PacingGuard BLOCKED] Long shell busy-wait loop with sleep is forbidden (wastes slot budget). Run long jobs with bash(background=true) or let foreground bash auto-background — you will receive an automatic [BG JOB DONE] / [BG JOB WAKEUP] notification when it finishes without polling.",
      };
    }
    if (info.totalSleepSec >= 25) {
      return {
        blocked: true,
        detail: `long_sleep(${info.totalSleepSec}s)`,
        reason: `[PacingGuard BLOCKED] Single bash command sleeps for ${info.totalSleepSec}s (>=25s cap). Do NOT sleep to wait for a background task — either work on another step or finish your turn and [BG JOB WAKEUP] will resume you automatically when it finishes.`,
      };
    }

    if (info.totalSleepSec <= 0) {
      this.history.length = 0;
      return { blocked: false };
    }

    this.history.push({ sleepSec: info.totalSleepSec, skeleton: info.skeleton });
    if (this.history.length > 5) this.history.shift();

    // 规则 2a：连续 >=3 轮均含顶层 sleep >= 5s 且累计 >= 30s（捕获 sleep 12 -> 11 -> 10 绕过精确哈希）
    let consecutiveCount = 0;
    let consecutiveSum = 0;
    for (let i = this.history.length - 1; i >= 0; i--) {
      if (this.history[i].sleepSec >= 5) {
        consecutiveCount += 1;
        consecutiveSum += this.history[i].sleepSec;
      } else {
        break;
      }
    }
    if (consecutiveCount >= 3 && consecutiveSum >= 30) {
      return {
        blocked: true,
        detail: `consecutive_sleep_poll(${consecutiveCount}x,${consecutiveSum}s)`,
        reason: `[PacingGuard BLOCKED] Repeated unproductive sleep polling detected (${consecutiveCount} consecutive bash sleeps totaling ${consecutiveSum}s without code/state changes). Stop polling with sleep; read bg_jobs/bg_*.log once, work on another angle, or finish your turn to wait silently for [BG JOB WAKEUP].`,
      };
    }

    // 规则 2b：近 5 轮中 >=4 次共享同一去数值归一化骨架且累计 sleep >= 20s
    let sameSkeletonCount = 0;
    let sameSkeletonSum = 0;
    for (const h of this.history) {
      if (h.skeleton === info.skeleton) {
        sameSkeletonCount += 1;
        sameSkeletonSum += h.sleepSec;
      }
    }
    if (sameSkeletonCount >= 4 && sameSkeletonSum >= 20) {
      return {
        blocked: true,
        detail: `repeat_sleep_skeleton(${sameSkeletonCount}x,${sameSkeletonSum}s)`,
        reason: `[PacingGuard BLOCKED] Repeated identical sleep-polling pattern (${sameSkeletonCount}x in last 5 turns, ${sameSkeletonSum}s total). Break the polling loop and change tactics or check root cause directly.`,
      };
    }

    return { blocked: false };
  }
}

export default function outputAndPacing(pi: ExtensionAPI): void {
  const cfg = loadWorkerConfig();
  let stepCounter = cfg ? resolveNextArtifactStepOffset(path.join(cfg.artifactsDir, cfg.workerId)) : 0;
  const sleepTracker = new SleepPollingTracker();

  pi.on("tool_call", async (event) => {
    if (!cfg) return;
    if (PRODUCTIVE_RESET_TOOLS.has(event.toolName)) {
      sleepTracker.reset();
      return;
    }
    if (event.toolName !== "bash") return;
    const inp = event.input as Record<string, unknown>;
    // 显式托管到后台的 bash(background=true) 不阻塞主槽位，直接豁免前台 sleep 轮询守卫（防止自相矛盾拦截）
    if (inp.background === true) return;
    const command = typeof inp.command === "string" ? inp.command : "";
    if (!command) return;
    const check = sleepTracker.evaluateBash(command);
    if (check.blocked) {
      void callInternal(cfg, "/internal/asset", "POST", {
        kind: "telemetry_guard",
        guard: "stagnant_sleep_poll_block",
        detail: check.detail ?? "sleep_poll",
      });
      return { block: true, reason: check.reason };
    }
  });

  pi.on("tool_result", async (event) => {
    if (!cfg) return;

    const rawText = extractTextContent(event.content);
    if (rawText.includes("[FLAG ACCEPTED]")) sleepTracker.reset();
    // 先剥离上游可信 L0 通知（如 flag-sniffer 追加的 [FLAG ACCEPTED]），防止大 HTML 骨架化或截断把它吃掉
    const { body: rawBody, footer: upstreamFooter } = splitTrustedL0Footer(rawText);
    const isControlPlaneTool = CONTROL_PLANE_TOOLS.has(event.toolName);

    let shapedBody = rawBody;
    if (!isControlPlaneTool) {
      stepCounter += 1;

      const workerArtifactsDir = path.join(cfg.artifactsDir, cfg.workerId);
      fs.mkdirSync(workerArtifactsDir, { recursive: true });
      const artifactFile = path.join(
        workerArtifactsDir,
        `step_${String(stepCounter).padStart(4, "0")}_${event.toolName}.log`,
      );

      const details = (event.details ?? {}) as Record<string, unknown>;
      const fullOutputPath = typeof details.fullOutputPath === "string" ? details.fullOutputPath : undefined;

      let savedPath: string | null = null;
      if (fullOutputPath && fs.existsSync(fullOutputPath)) {
        try {
          fs.copyFileSync(fullOutputPath, artifactFile);
          savedPath = artifactFile;
        } catch {
          // Fallback to writing current body
        }
      }

      const rawLines = rawBody.split("\n");
      const exceeds = Buffer.byteLength(rawBody, "utf-8") > OUTPUT_MAX_BYTES || rawLines.length > OUTPUT_MAX_LINES;
      if (exceeds && !savedPath) {
        fs.writeFileSync(artifactFile, rawBody, "utf-8");
        savedPath = artifactFile;
      }

      shapedBody = shapeToolOutput(event.toolName, rawBody, savedPath).text;
    }

    // Piggyback [Budget] and [TEAM SYNC] at tail of tool_result, keeping [Budget:] first and preserving upstream [FLAG ...] notices intact
    const pacing = await callInternal<PacingAndSyncResponse>(cfg, "/internal/pacing-and-sync", "GET");
    const footerLines: string[] = [];
    if (pacing) {
      footerLines.push(pacing.budgetLine);
      for (const line of pacing.teamSyncLines) {
        footerLines.push(line);
      }
    }
    if (upstreamFooter) {
      footerLines.push(upstreamFooter.replace(/^\n+/, ""));
    }
    if (pacing) {
      if (pacing.completed) {
        footerLines.push(
          cfg.mode === "mission"
            ? "[SYSTEM] Mission objective completed. Stop immediately."
            : "[SYSTEM] All required flags have been captured. Stop immediately.",
        );
      } else if (pacing.shouldConclude) {
        footerLines.push("[SYSTEM] Context/time threshold reached; finish current action cleanly.");
      }
    }

    const finalText = footerLines.length > 0 ? `${shapedBody}\n\n${footerLines.join("\n")}` : shapedBody;
    return {
      content: replaceTextInContent(event.content, finalText),
    };
  });
}
