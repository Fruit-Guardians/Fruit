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
const HTML_DETECT_RE = /(?:<!doctype\s+html|<html\b|<form\b|<body\b)/i;
const INLINE_JS_SIGNAL_RE =
  /(?:fetch\s*\(|XMLHttpRequest|api\/|token|auth|eval\s*\(|innerHTML|document\.cookie|location\.|window\.)/i;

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

  if (HTML_DETECT_RE.test(cleaned)) {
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

export default function outputAndPacing(pi: ExtensionAPI): void {
  const cfg = loadWorkerConfig();
  let stepCounter = cfg ? resolveNextArtifactStepOffset(path.join(cfg.artifactsDir, cfg.workerId)) : 0;

  pi.on("tool_result", async (event) => {
    if (!cfg) return;

    const rawText = extractTextContent(event.content);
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
