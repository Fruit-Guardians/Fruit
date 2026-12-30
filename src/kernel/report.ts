/**
 * 运行成绩单与状态持久化模块：
 * - 每次单题结束或中断退出时原子写入 `summary.md`（人类可读 Scorecard）与 `live_status.json`（机器可读实时进度）；
 * - 支持通过 `reconstructSummariesFromRunDir` 从历史运行目录离线重建汇总，服务于 `npm run report` 与 `--resume`。
 */
import fs from "node:fs";
import path from "node:path";
import { replay as replayPinwhy } from "../../vendor/pinwhy-core/lib/core.js";
import {
  buildRunDiagnostics,
  formatRunDiagnosticsMarkdown,
  type RoleLlmStats,
  type RunDiagnostics,
} from "./diagnostics.js";
export { buildRunDiagnostics, formatRunDiagnosticsMarkdown, type RoleLlmStats, type RunDiagnostics };
import type {
  AssetRegistry,
  ChallengeDomain,
  ChallengeRunSummary,
  FailureTag,
  LlmUsageRecord,
} from "./types.js";
import {
  formatDuration,
  formatTokens,
  formatToolAction,
  sanitizeInlineText,
  shortWorkerLabel,
} from "./ui.js";

export interface RunSummaryMeta {
  profile?: string;
  model?: string;
  plannerModel?: string;
  gitSha?: string;
  effectiveProfile?: Record<string, unknown>;
  wallElapsedSec?: number;
  status?: "running" | "completed" | "interrupted" | "unknown";
  currentRunId?: string;
  scoreScope?: "batch" | "resume" | "directory";
}

/** L0 控制面结构化观测事件类型（全部向后兼容纯文本 events.jsonl，不干扰任何 Agent 执行路径） */
export type RunEventKind =
  | "run_end"
  | "attempt_start"
  | "attempt_end"
  | "conclude"
  | "reasoner"
  | "lead"
  | "team"
  | "deep"
  | "flag"
  | "guard"
  | "progress"
  | "delegate";

export interface RunEventRecord {
  ts: number;
  level: string;
  scope: string;
  message: string;
  kind?: RunEventKind;
  data?: Record<string, unknown>;
}

/**
 * 以 JSONL 追加持久化 L0 控制面事件（`runs/<run-id>/events.jsonl`），
 * 保证屏幕滚动后或未重定向 stdout 时，调度决策/重置/委派/失败时间线仍完整可回溯。
 */
export function appendRunEvent(runsDir: string, record: RunEventRecord): void {
  try {
    fs.mkdirSync(runsDir, { recursive: true });
    fs.appendFileSync(path.join(runsDir, "events.jsonl"), `${JSON.stringify(record)}\n`);
  } catch {
    // 观测落盘绝不中断主调度流程
  }
}

/**
 * 原子文件写入（临时文件 + rename），确保 Ctrl+C / SIGTERM 不会留下写坏的半成品报告。
 */
export function writeFileAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, "utf-8");
  fs.renameSync(tmpPath, filePath);
}

export function writeRunSummary(
  runsDir: string,
  summaries: ChallengeRunSummary[],
  meta: RunSummaryMeta = {},
): string {
  const totalFlags = summaries.reduce((acc, s) => acc + s.flag_count, 0);
  const capturedFlags = summaries.reduce((acc, s) => acc + s.accepted_flags, 0);
  const solvedCount = summaries.filter((s) => s.accepted_flags >= s.flag_count && s.flag_count > 0).length;
  const totalPrompt = summaries.reduce((acc, s) => acc + s.prompt_tokens, 0);
  const totalCached = summaries.reduce((acc, s) => acc + s.cached_tokens, 0);
  const totalCompletion = summaries.reduce((acc, s) => acc + s.completion_tokens, 0);
  const cacheRate = totalPrompt > 0 ? ((totalCached / totalPrompt) * 100).toFixed(1) : "0.0";
  const scorePct = totalFlags > 0 ? ((capturedFlags / totalFlags) * 100).toFixed(2) : "0.00";
  const avgSec =
    summaries.length > 0
      ? Math.round(summaries.reduce((acc, s) => acc + s.elapsed_sec, 0) / summaries.length)
      : 0;
  const totalActiveSec = summaries.reduce((acc, s) => acc + s.elapsed_sec, 0);

  const tagCounts: Record<string, number> = {};
  for (const s of summaries) {
    for (const tag of s.failure_tags) {
      tagCounts[tag] = (tagCounts[tag] ?? 0) + 1;
    }
  }
  const tagBreakdown =
    Object.keys(tagCounts).length > 0
      ? Object.entries(tagCounts)
          .sort((a, b) => b[1] - a[1])
          .map(([k, v]) => `\`${k}\`: ${v}`)
          .join(", ")
      : "无已记录标签（不代表运行无异常）";

  const diagnostics = buildRunDiagnostics(runsDir, summaries, meta);

  const isTeamTable =
    meta.effectiveProfile?.orchestration === "team" || (diagnostics.team?.sessions ?? 0) > 0;
  const lines: string[] = [
    `# Fruit Run Summary`,
    "",
    `- **Status**: ${meta.status ?? "completed"}${meta.profile ? ` (profile=\`${meta.profile}\`, model=\`${meta.model ?? "unknown"}\`)` : ""}`,
    `- **统计范围**：${meta.scoreScope === "directory" ? "目录重建" : meta.scoreScope === "resume" ? "本批及续跑合并" : "本批汇总"} ${summaries.length} 题；运行对账按目录累计。`,
    `- **Score**: ${capturedFlags}/${totalFlags} Flags (**${scorePct}%**) — ${solvedCount}/${summaries.length} challenges solved`,
    `- **Timing**: Active ${formatDuration(totalActiveSec)} (Avg ${avgSec}s/challenge)${meta.wallElapsedSec !== undefined ? ` | Wall ${formatDuration(meta.wallElapsedSec)}` : ""}`,
    `- **Prompt Cache Hit Rate**: ${cacheRate}% (${totalCached.toLocaleString()} / ${totalPrompt.toLocaleString()} prompt tokens; ${totalCompletion.toLocaleString()} completion)`,
    `- **Failure Tags**: ${tagBreakdown}`,
    "",
    isTeamTable
      ? `| Code | Domain | Flags | Time (s) | Teammates | Parallel | Tokens | Failure Tags |`
      : `| Code | Domain | Flags | Time (s) | Resets | Hot-Fork | Tokens | Failure Tags |`,
    `| :--- | :--- | :--- | ---: | ---: | :---: | ---: | :--- |`,
  ];

  for (const s of summaries) {
    const tok = s.prompt_tokens + s.completion_tokens;
    lines.push(
      `| ${s.unique_code} | ${s.domain} | ${s.accepted_flags}/${s.flag_count} | ${s.elapsed_sec} | ${s.resets} | ${s.hot_forked ? "Yes" : "No"} | ${tok.toLocaleString()} | ${s.failure_tags.join(", ") || "-"} |`,
    );
  }

  if (diagnostics.accounting.starts || summaries.length > 0 || diagnostics.runtimeHealth || Object.keys(diagnostics.llmByRole).length > 0) {
    lines.push(...formatRunDiagnosticsMarkdown(diagnostics, meta));
  }

  fs.mkdirSync(runsDir, { recursive: true });
  const outPath = path.join(runsDir, "summary.md");
  writeFileAtomic(outPath, `${lines.join("\n")}\n`);

  const liveStatus = {
    score_scope: meta.scoreScope ?? "batch",
    updated_at: new Date().toISOString(),
    status: meta.status ?? "completed",
    profile: meta.profile,
    model: meta.model,
    planner_model: meta.plannerModel,
    git_sha: meta.gitSha,
    effective_profile: meta.effectiveProfile,
    wall_elapsed_sec: meta.wallElapsedSec,
    total_active_sec: totalActiveSec,
    challenges_attempted: summaries.length,
    challenges_solved: solvedCount,
    flags_captured: capturedFlags,
    flags_total: totalFlags,
    score_pct: Number(scorePct),
    prompt_tokens: totalPrompt,
    cached_tokens: totalCached,
    completion_tokens: totalCompletion,
    cache_hit_rate_pct: Number(cacheRate),
    failure_breakdown: tagCounts,
    diagnostics,
    summaries,
  };
  writeFileAtomic(path.join(runsDir, "live_status.json"), `${JSON.stringify(liveStatus, null, 2)}\n`);

  return outPath;
}

interface ReconciledTiming {
  activeSec: number;
  attempts: number;
  wallSpanSec: number;
  queueSec: number;
  resets: number;
}

/**
 * 从 `runs/<run-id>/events.jsonl` 统一核算每道题的真实跨 Pass 占槽时间（Active time）、
 * 轮次与轮间排队时间（Queue time），确保在线报告与离线 `npm run report` 重建口径 100% 一致：
 * - 优先消费结构化 `attempt_end`（精确记录每轮 `elapsed_sec` 与 `waves`）；
 * - 兼容历史日志（按时间戳配对 `START` 与带比值的 `DONE/WARN`，绝不把两轮间排队时间误算为占槽时间）。
 */
export function reconcileAttemptTimingFromEvents(runDir: string): Map<string, ReconciledTiming> {
  const result = new Map<string, ReconciledTiming>();
  const eventsPath = path.join(path.resolve(runDir), "events.jsonl");
  if (!fs.existsSync(eventsPath)) return result;

  const structured = new Map<
    string,
    { activeSec: number; attempts: number; resets: number; firstTs: number; lastTs: number }
  >();
  const legacyBounds = new Map<string, Array<{ ts: number; isStart: boolean }>>();

  let lines: string[];
  try {
    lines = fs.readFileSync(eventsPath, "utf-8").split("\n");
  } catch {
    return result;
  }

  for (const line of lines) {
    if (!line.trim()) continue;
    let ev: RunEventRecord;
    try {
      ev = JSON.parse(line) as RunEventRecord;
    } catch {
      continue;
    }
    const code = ev.scope;
    const ts = typeof ev.ts === "number" && Number.isFinite(ev.ts) ? ev.ts : 0;
    if (!code) continue;

    if (ev.kind === "attempt_start" && ts > 0) {
      const cur = structured.get(code) ?? { activeSec: 0, attempts: 0, resets: 0, firstTs: Infinity, lastTs: 0 };
      cur.firstTs = Math.min(cur.firstTs, ts);
      structured.set(code, cur);
    } else if (ev.kind === "attempt_end" && ev.data) {
      const elapsed = Number(ev.data.elapsed_sec);
      if (Number.isFinite(elapsed) && elapsed >= 0) {
        const cur = structured.get(code) ?? { activeSec: 0, attempts: 0, resets: 0, firstTs: Infinity, lastTs: 0 };
        cur.activeSec += Math.round(elapsed);
        cur.attempts += 1;
        cur.resets += Math.max(0, Number(ev.data.waves ?? 0) || 0);
        if (ts > 0) {
          cur.firstTs = Math.min(cur.firstTs, Math.max(0, ts - Math.round(elapsed) * 1000));
          cur.lastTs = Math.max(cur.lastTs, ts);
        }
        structured.set(code, cur);
      }
    }

    const isStart = ev.level === "START";
    const isEnd = (ev.level === "DONE" || ev.level === "WARN") && /^\d+\/\d+\s*·/.test(ev.message ?? "");
    if ((isStart || isEnd) && ts > 0) {
      const list = legacyBounds.get(code) ?? [];
      list.push({ ts, isStart });
      legacyBounds.set(code, list);
    }
  }

  const allCodes = new Set([...structured.keys(), ...legacyBounds.keys()]);
  for (const code of allCodes) {
    const st = structured.get(code);
    if (st && st.attempts > 0) {
      const rawSpan =
        Number.isFinite(st.firstTs) && st.lastTs >= st.firstTs
          ? Math.round((st.lastTs - st.firstTs) / 1000)
          : st.activeSec;
      const wallSpanSec = Math.max(st.activeSec, rawSpan);
      result.set(code, {
        activeSec: st.activeSec,
        attempts: st.attempts,
        wallSpanSec,
        queueSec: Math.max(0, wallSpanSec - st.activeSec),
        resets: st.resets,
      });
      continue;
    }

    const bounds = legacyBounds.get(code);
    if (!bounds || bounds.length === 0) continue;
    // 同毫秒先结束再开始，确保跨轮无缝衔接时不误配
    bounds.sort((a, b) => a.ts - b.ts || Number(a.isStart) - Number(b.isStart));
    let activeMs = 0;
    let attempts = 0;
    let openStart: number | null = null;
    let firstStart = Infinity;
    let lastEnd = 0;
    for (const b of bounds) {
      if (b.isStart) {
        openStart = b.ts;
        firstStart = Math.min(firstStart, b.ts);
      } else if (openStart !== null) {
        activeMs += Math.max(0, b.ts - openStart);
        attempts += 1;
        lastEnd = Math.max(lastEnd, b.ts);
        openStart = null;
      }
    }
    if (attempts > 0) {
      const activeSec = Math.round(activeMs / 1000);
      const rawSpan =
        Number.isFinite(firstStart) && lastEnd >= firstStart ? Math.round((lastEnd - firstStart) / 1000) : activeSec;
      const wallSpanSec = Math.max(activeSec, rawSpan);
      result.set(code, {
        activeSec,
        attempts,
        wallSpanSec,
        queueSec: Math.max(0, wallSpanSec - activeSec),
        resets: 0,
      });
    }
  }

  return result;
}

/**
 * 从已落盘的 `runs/<run-id>` 目录（`events.jsonl` + `assets.json` + `llm_proxy.jsonl` + `.control/` + `trace.jsonl`）
 * 离线重建 `ChallengeRunSummary[]`，供 `fruit report` 与 `--resume` 断点续跑复用。
 */
export function reconstructSummariesFromRunDir(runDir: string): ChallengeRunSummary[] {
  const absDir = path.resolve(runDir);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) return [];

  const timingByCode = reconcileAttemptTimingFromEvents(absDir);
  const entries = fs
    .readdirSync(absDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  const out: ChallengeRunSummary[] = [];

  for (const dir of entries) {
    const chDir = path.join(absDir, dir.name);
    const assetsPath = path.join(chDir, "assets.json");
    if (!fs.existsSync(assetsPath)) continue;

    let assets: AssetRegistry;
    try {
      assets = JSON.parse(fs.readFileSync(assetsPath, "utf-8")) as AssetRegistry;
    } catch {
      continue;
    }

    const flagCount = Math.max(1, Number(assets.flag_count ?? 1));
    const acceptedFlags = (assets.flags ?? []).filter((f) => f.status === "accepted").length;

    let promptTokens = 0;
    let cachedTokens = 0;
    let completionTokens = 0;
    let firstTs = Number.POSITIVE_INFINITY;
    let lastTs = 0;
    const workerIds = new Set<string>();

    const proxyPath = path.join(chDir, "llm_proxy.jsonl");
    if (fs.existsSync(proxyPath)) {
      for (const line of fs.readFileSync(proxyPath, "utf-8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line) as LlmUsageRecord;
          promptTokens += rec.prompt_tokens ?? 0;
          cachedTokens += rec.cached_tokens ?? 0;
          completionTokens += rec.completion_tokens ?? 0;
          if (rec.ts) {
            firstTs = Math.min(firstTs, rec.ts);
            lastTs = Math.max(lastTs, rec.ts);
          }
          if (rec.workerId) workerIds.add(rec.workerId);
        } catch {
          // Ignore malformed lines
        }
      }
    }

    let domain: ChallengeDomain = flagCount > 1 ? "intranet_pivot" : "web";
    const workersDir = path.join(chDir, "workers");
    let hotForked = false;
    if (fs.existsSync(workersDir)) {
      const wDirs = fs.readdirSync(workersDir).filter((w) => !w.startsWith("."));
      hotForked = wDirs.some((w) => /-ex\d+$/.test(w));
      for (const w of wDirs) {
        const controlCfg = path.join(chDir, ".control", `${w}.json`);
        const fruitCfg = path.join(workersDir, w, ".fruit-worker.json");
        const legacyCfg = path.join(workersDir, w, ".pisec-worker.json");
        const cfgPath = fs.existsSync(controlCfg)
          ? controlCfg
          : fs.existsSync(fruitCfg)
            ? fruitCfg
            : legacyCfg;
        if (fs.existsSync(cfgPath)) {
          try {
            const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf-8")) as { domain?: ChallengeDomain };
            if (cfg.domain) {
              domain = cfg.domain;
              break;
            }
          } catch {
            // Ignore
          }
        }
      }
    }

    const failureTags: FailureTag[] = [];
    if (acceptedFlags < flagCount) {
      if ((assets.services ?? []).some((s) => s.waf_detected)) {
        failureTags.push("WAF_BLOCK");
      }
      const tracePath = path.join(chDir, "trace.jsonl");
      if (fs.existsSync(tracePath)) {
        try {
          const st = fs.statSync(tracePath);
          const readLen = Math.min(st.size, 32_768);
          const fd = fs.openSync(tracePath, "r");
          try {
            const buf = Buffer.alloc(readLen);
            fs.readSync(fd, buf, 0, readLen, Math.max(0, st.size - readLen));
            const tail = buf.toString("utf-8");
            if (/DOOM-LOOP/i.test(tail)) failureTags.push("LOOP_STUCK");
            if (/command not found|No module named/i.test(tail)) failureTags.push("TOOL_GAP");
          } finally {
            fs.closeSync(fd);
          }
        } catch {
          // Ignore
        }
      }
      // 未通过验收不等于死循环；缺少证据时保留空标签。
    }

    const code = assets.unique_code || dir.name;
    const timing = timingByCode.get(code) ?? timingByCode.get(dir.name);
    const fallbackElapsedSec =
      Number.isFinite(firstTs) && lastTs >= firstTs ? Math.max(1, Math.round((lastTs - firstTs) / 1000)) : 0;
    const elapsedSec = timing ? timing.activeSec : fallbackElapsedSec;
    const resets =
      timing && timing.resets > 0
        ? timing.resets
        : Math.max(0, Array.from(workerIds).filter((w) => /-ex\d+$/.test(w)).length);

    out.push({
      unique_code: code,
      name: code,
      domain,
      flag_count: flagCount,
      accepted_flags: acceptedFlags,
      elapsed_sec: elapsedSec,
      ...(timing
        ? { attempts: timing.attempts, wall_span_sec: timing.wallSpanSec, queue_sec: timing.queueSec }
        : {}),
      prompt_tokens: promptTokens,
      cached_tokens: cachedTokens,
      completion_tokens: completionTokens,
      resets,
      hot_forked: hotForked,
      failure_tags: failureTags,
    });
  }

  return out;
}

function formatIsoClock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

/**
 * 单题只读排障透视器（供 `npm run inspect -- <runs/run-id/code>` 使用）：
 * 聚合单题 `assets.json`、`llm_proxy.jsonl`、`trace.jsonl`、`.pinwhy`、`workers/<wid>/stderr.log`
 * 以及运行级 `../events.jsonl`，在 1 秒内输出完整因果时间线、护栏/重试遥测与认知图谱结论。
 */
export function formatChallengeInspectReport(
  challengeDir: string,
  options: { limit?: number; all?: boolean } = {},
): string {
  const absDir = path.resolve(challengeDir);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    throw new Error(`Challenge directory not found: ${absDir}`);
  }
  const assetsPath = path.join(absDir, "assets.json");
  if (!fs.existsSync(assetsPath)) {
    throw new Error(`assets.json not found in ${absDir} (expected a single challenge dir like runs/<run-id>/<code>)`);
  }

  const assets = JSON.parse(fs.readFileSync(assetsPath, "utf-8")) as AssetRegistry;
  const code = assets.unique_code || path.basename(absDir);
  const flagCount = Math.max(1, Number(assets.flag_count ?? 1));
  const acceptedFlags = (assets.flags ?? []).filter((f) => f.status === "accepted").length;

  // 1. 聚合 llm_proxy.jsonl 遥测、错误、重试与流式护栏触发统计
  let reqCount = 0;
  let errCount = 0;
  let retryCount = 0;
  let fallbackCount = 0;
  let promptTok = 0;
  let cachedTok = 0;
  let compTok = 0;
  let ttftSum = 0;
  let ttftCount = 0;
  let maxTtft = 0;
  let peakPromptTok = 0;
  let firstTs = Number.POSITIVE_INFINITY;
  let lastTs = 0;
  const guardCounts = new Map<string, number>();
  const finishCounts = new Map<string, number>();
  const proxyErrors: Array<{ ts: number; workerId: string; status: number; err: string }> = [];

  const proxyPath = path.join(absDir, "llm_proxy.jsonl");
  if (fs.existsSync(proxyPath)) {
    for (const line of fs.readFileSync(proxyPath, "utf-8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line) as LlmUsageRecord;
        reqCount += 1;
        promptTok += rec.prompt_tokens ?? 0;
        cachedTok += rec.cached_tokens ?? 0;
        compTok += rec.completion_tokens ?? 0;
        if (rec.role !== "reasoner" && rec.role !== "advisor") {
          peakPromptTok = Math.max(peakPromptTok, rec.prompt_tokens ?? 0);
        }
        if (rec.finish_reason) {
          finishCounts.set(rec.finish_reason, (finishCounts.get(rec.finish_reason) ?? 0) + 1);
        }
        retryCount += rec.retries ?? 0;
        if (rec.fallback) fallbackCount += 1;
        if (rec.status >= 400 || rec.error) {
          errCount += 1;
          proxyErrors.push({
            ts: rec.ts ?? 0,
            workerId: rec.workerId ?? "?",
            status: rec.status ?? 0,
            err: sanitizeInlineText(rec.error ?? `http_${rec.status}`, 80),
          });
        }
        if ((rec.ttft_ms ?? 0) > 0) {
          ttftSum += rec.ttft_ms;
          ttftCount += 1;
          maxTtft = Math.max(maxTtft, rec.ttft_ms);
        }
        if (rec.ts) {
          firstTs = Math.min(firstTs, rec.ts);
          lastTs = Math.max(lastTs, rec.ts);
        }
        for (const g of rec.guards ?? []) {
          guardCounts.set(g, (guardCounts.get(g) ?? 0) + 1);
        }
      } catch {
        // Ignore malformed lines
      }
    }
  }

  // 2. 扫描 workers/ 目录与崩溃 stderr.log
  const workersDir = path.join(absDir, "workers");
  const workerNames: string[] = [];
  const stderrWarnings: string[] = [];
  if (fs.existsSync(workersDir)) {
    for (const w of fs.readdirSync(workersDir).filter((n) => !n.startsWith(".")).sort()) {
      workerNames.push(w);
      const errFile = path.join(workersDir, w, "stderr.log");
      if (fs.existsSync(errFile)) {
        const snippet = sanitizeInlineText(fs.readFileSync(errFile, "utf-8").slice(-240), 100);
        stderrWarnings.push(`${w}: ${snippet}`);
      }
    }
  }

  // 3. 回放 Pinwhy 图谱
  let facts: Array<{ id: string; title: string }> = [];
  let openHyps = 0;
  let deadEnds = 0;
  let intents: Array<{ id: string; status: string; title: string }> = [];
  const timeline: Array<{ ts: number; tag: string; detail: string }> = [];

  if (fs.existsSync(path.join(absDir, ".pinwhy"))) {
    try {
      const g = replayPinwhy(absDir);
      for (const n of Object.values(g.nodes)) {
        if (n.type === "fact" || n.status === "confirmed") {
          facts.push({ id: n.id, title: sanitizeInlineText(String(n.title ?? ""), 88) });
        } else if (n.type === "intent") {
          intents.push({
            id: n.id,
            status: String(n.status ?? "open"),
            title: sanitizeInlineText(String(n.title ?? ""), 72),
          });
        } else if (n.status === "dead" || n.status === "refuted") {
          deadEnds += 1;
        } else if (n.type === "hypothesis" && n.status === "open") {
          openHyps += 1;
        }
      }
      for (const cp of Object.values(g.checkpoints ?? {})) {
        timeline.push({
          ts: cp.ts ?? 0,
          tag: `CHECKPOINT`,
          detail: sanitizeInlineText(cp.summary ?? "", 96),
        });
      }
    } catch {
      // Ignore unreadable graph
    }
  }

  // 4. 合并父目录 events.jsonl（仅筛当前题）与 trace.jsonl（快速跳过旧版流式碎片）
  const parentEventsPath = path.join(path.dirname(absDir), "events.jsonl");
  if (fs.existsSync(parentEventsPath)) {
    for (const line of fs.readFileSync(parentEventsPath, "utf-8").split("\n")) {
      if (!line.trim() || !line.includes(code)) continue;
      try {
        const ev = JSON.parse(line) as RunEventRecord;
        if (ev.scope === code) {
          timeline.push({
            ts: ev.ts ?? 0,
            tag: ev.kind ? `${ev.kind.toUpperCase()}` : `EVENT:${ev.level}`,
            detail: sanitizeInlineText(ev.message ?? "", 96),
          });
        }
      } catch {
        // Ignore
      }
    }
  }

  const tracePath = path.join(absDir, "trace.jsonl");
  if (fs.existsSync(tracePath)) {
    for (const line of fs.readFileSync(tracePath, "utf-8").split("\n")) {
      if (!line.trim()) continue;
      // 快速路径：跳过历史大文件中的逐 token 碎片，避免 JSON.parse 耗时
      if (line.includes('"message_update"') || line.includes('"tool_execution_update"')) continue;
      try {
        const rec = JSON.parse(line) as Record<string, unknown>;
        const t = String(rec.type ?? "");
        const wid = shortWorkerLabel(String(rec.workerId ?? "?"));
        if (t === "tool_execution_start") {
          const toolName = String(rec.toolName ?? rec.name ?? "tool");
          const act = formatToolAction(toolName, rec.args as Record<string, unknown> | undefined, absDir);
          timeline.push({
            ts: Number(rec.ts ?? 0),
            tag: `TOOL(${wid})`,
            detail: sanitizeInlineText(act, 92),
          });
        } else if (t === "agent_settled") {
          timeline.push({
            ts: Number(rec.ts ?? 0),
            tag: `SETTLED(${wid})`,
            detail: "worker turn settled",
          });
        }
      } catch {
        // Ignore
      }
    }
  }

  const mailboxPath = path.join(absDir, "mailbox.jsonl");
  let mailboxCount = 0;
  if (fs.existsSync(mailboxPath)) {
    for (const line of fs.readFileSync(mailboxPath, "utf-8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const m = JSON.parse(line) as { ts?: number; from?: string; to?: string; kind?: string; content?: string };
        mailboxCount += 1;
        timeline.push({
          ts: Number(m.ts ?? 0),
          tag: `MAIL(${m.from ?? "?"}->${m.to ?? "?"})`,
          detail: `[${m.kind ?? "msg"}] ${sanitizeInlineText(m.content ?? "", 82)}`,
        });
      } catch {
        // Ignore
      }
    }
  }

  for (const pe of proxyErrors) {
    timeline.push({
      ts: pe.ts,
      tag: `LLM_ERR(${shortWorkerLabel(pe.workerId)})`,
      detail: `HTTP ${pe.status}: ${pe.err}`,
    });
  }

  timeline.sort((a, b) => a.ts - b.ts);
  const limit = options.all ? timeline.length : Math.max(10, options.limit ?? 50);
  const omittedCount = Math.max(0, timeline.length - limit);
  const shownTimeline = omittedCount > 0 ? timeline.slice(-limit) : timeline;

  const elapsedSec =
    Number.isFinite(firstTs) && lastTs >= firstTs ? Math.max(1, Math.round((lastTs - firstTs) / 1000)) : 0;
  const cachePct = promptTok > 0 ? ((cachedTok / promptTok) * 100).toFixed(1) : "0.0";
  const avgTtft = ttftCount > 0 ? Math.round(ttftSum / ttftCount) : 0;
  const guardSummary =
    guardCounts.size > 0
      ? Array.from(guardCounts.entries())
          .map(([k, v]) => `${k}:${v}`)
          .join(", ")
      : "none";
  const finishSummary =
    finishCounts.size > 0
      ? Array.from(finishCounts.entries())
          .map(([k, v]) => `${k}:${v}`)
          .join(", ")
      : "n/a";

  const out: string[] = [
    `Inspect: ${code}  (${acceptedFlags}/${flagCount} flags · ${formatDuration(elapsedSec)} · epoch ${assets.instance_epoch})`,
    "─".repeat(78),
    `LLM       ${reqCount} reqs · ${errCount} err · ${retryCount} retries · ${fallbackCount} fallbacks · TTFT avg ${avgTtft}ms / max ${maxTtft}ms`,
    `Tokens    ${formatTokens(promptTok)} prompt (${cachePct}% cache, peak ctx ${formatTokens(peakPromptTok)}) · ${formatTokens(compTok)} comp`,
    `Finish    ${finishSummary}`,
    `Guards    ${guardSummary}`,
    `Workers   ${workerNames.length} (${workerNames.join(", ") || "none"})`,
    `Assets    targets=${assets.targets.filter((t) => t.active).length} · endpoints=${assets.endpoints.length} · creds=${assets.credentials.length} · hosts=${assets.internal_hosts.length} · milestones=${(assets.milestones ?? []).length} · primitives=${(assets.primitives ?? []).length} · pocs=${assets.pocs.length}`,
    `Pinwhy    facts=${facts.length} · openHyp=${openHyps} · deadEnds=${deadEnds} · intents=${intents.length}${mailboxCount > 0 ? ` · mailbox=${mailboxCount} msgs` : ""}`,
  ];

  if (stderrWarnings.length > 0) {
    out.push("", "## Worker Crash Stderr", ...stderrWarnings.map((w) => `  ! ${w}`));
  }

  if ((assets.milestones ?? []).length > 0) {
    out.push(
      "",
      "## Milestones",
      ...(assets.milestones ?? []).slice(-8).map((m) => `  ◆ [${m.kind}] ${sanitizeInlineText(m.summary, 84)}`),
    );
  }

  if (intents.length > 0) {
    out.push(
      "",
      "## Pinwhy Intents",
      ...intents.slice(-8).map((i) => `  - [${i.id}/${i.status}] ${i.title}`),
    );
  }

  if (facts.length > 0) {
    out.push(
      "",
      `## Top Confirmed Facts (${Math.min(facts.length, 6)}/${facts.length})`,
      ...facts.slice(-6).map((f) => `  · [${f.id}] ${f.title}`),
    );
  }

  out.push(
    "",
    `## Timeline (${shownTimeline.length}/${timeline.length} events${omittedCount > 0 ? `, showing last ${limit}; pass --all for full` : ""})`,
  );
  for (const ev of shownTimeline) {
    const clk = ev.ts > 0 ? formatIsoClock(ev.ts) : "--:--:--";
    out.push(`  ${clk}  ${ev.tag.padEnd(16)}  ${ev.detail}`);
  }
  out.push("");

  return out.join("\n");
}
