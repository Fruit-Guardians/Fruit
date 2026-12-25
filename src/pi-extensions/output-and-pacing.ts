import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PacingAndSyncResponse } from "../kernel/types.js";
import { callInternal, extractTextContent, loadWorkerConfig } from "./common.js";

const MAX_BYTES = 4096;
const MAX_LINES = 120;
const HEAD_LINES = 40;
const TAIL_LINES = 60;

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
 * Pure deterministic output shaper:
 * - Strips ANSI codes and collapses carriage-return progress spam for bash/pty outputs
 * - Extracts a high-signal semantic skeleton for verbose HTML pages (>4KB / >120 lines)
 * - Falls back to head40 + tail60 truncation for non-HTML large outputs
 */
export function shapeToolOutput(
  toolName: string,
  rawText: string,
  archivedPath: string | null,
): { text: string; shaped: boolean } {
  const cleaned =
    toolName === "bash" || toolName === "pty" ? normalizeTerminalOutput(rawText) : rawText;

  const lines = cleaned.split("\n");
  const exceeds = Buffer.byteLength(cleaned, "utf-8") > MAX_BYTES || lines.length > MAX_LINES;
  if (!exceeds) {
    return { text: cleaned, shaped: cleaned !== rawText };
  }

  if (HTML_DETECT_RE.test(cleaned)) {
    return { text: extractHtmlSemanticSkeleton(cleaned, archivedPath), shaped: true };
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
 * Transparent Pi 1.11.0 Extension:
 * 1. Archives full outputs to `artifacts/<workerId>/step_<n>.log` (preferring Pi's `event.details.fullOutputPath`
 *    when >50KB so front-half lines are never lost), then shapes HTML or truncates >4KB / >120 lines.
 * 2. Polls GET /internal/pacing-and-sync and appends `[Budget: ...]` + 1-2 `[TEAM SYNC]` lines
 *    at the tail of `tool_result` (100% preserving static Prefix Cache).
 */
export default function outputAndPacing(pi: ExtensionAPI): void {
  const cfg = loadWorkerConfig();
  let stepCounter = 0;

  pi.on("tool_result", async (event) => {
    if (!cfg) return;
    stepCounter += 1;

    const workerArtifactsDir = path.join(cfg.artifactsDir, cfg.workerId);
    fs.mkdirSync(workerArtifactsDir, { recursive: true });
    const artifactFile = path.join(
      workerArtifactsDir,
      `step_${String(stepCounter).padStart(4, "0")}_${event.toolName}.log`,
    );

    const rawText = extractTextContent(event.content);
    const details = (event.details ?? {}) as Record<string, unknown>;
    const fullOutputPath = typeof details.fullOutputPath === "string" ? details.fullOutputPath : undefined;

    let savedPath: string | null = null;
    if (fullOutputPath && fs.existsSync(fullOutputPath)) {
      try {
        fs.copyFileSync(fullOutputPath, artifactFile);
        savedPath = artifactFile;
      } catch {
        // Fallback to writing current text
      }
    }

    const rawLines = rawText.split("\n");
    const exceeds = Buffer.byteLength(rawText, "utf-8") > MAX_BYTES || rawLines.length > MAX_LINES;
    if (exceeds && !savedPath) {
      fs.writeFileSync(artifactFile, rawText, "utf-8");
      savedPath = artifactFile;
    }

    const { text } = shapeToolOutput(event.toolName, rawText, savedPath);

    // Piggyback [Budget] and [TEAM SYNC] at tail of tool_result
    const pacing = await callInternal<PacingAndSyncResponse>(cfg, "/internal/pacing-and-sync", "GET");
    const footerLines: string[] = [];
    if (pacing) {
      footerLines.push(pacing.budgetLine);
      for (const line of pacing.teamSyncLines) {
        footerLines.push(line);
      }
      if (pacing.completed) {
        footerLines.push("[SYSTEM] All required flags have been captured. Stop immediately.");
      } else if (pacing.shouldConclude) {
        footerLines.push("[SYSTEM] Context/time threshold reached; finish current action cleanly.");
      } else if (!cfg.isSubagent && stepCounter === 10 && pacing.flagsCollected === 0) {
        footerLines.push(
          '[Hint] 10 tool steps with 0 flags — if stuck on one hypothesis, call delegate(role="advisor") or pivot to a different attack class.',
        );
      }
    }

    const finalText = footerLines.length > 0 ? `${text}\n\n${footerLines.join("\n")}` : text;
    return {
      content: [{ type: "text" as const, text: finalText }],
    };
  });
}
