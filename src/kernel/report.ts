/**
 * 运行成绩单与状态持久化模块：
 * - 每次单题结束或中断退出时原子写入 `summary.md`（人类可读 Scorecard）与 `live_status.json`（机器可读实时进度）；
 * - 支持通过 `reconstructSummariesFromRunDir` 从历史运行目录离线重建汇总，服务于 `npm run report` 与 `--resume`。
 */
import fs from "node:fs";
import path from "node:path";
import type {
  AssetRegistry,
  ChallengeDomain,
  ChallengeRunSummary,
  FailureTag,
  LlmUsageRecord,
} from "./types.js";

export interface RunSummaryMeta {
  profile?: string;
  model?: string;
  wallElapsedSec?: number;
  status?: "running" | "completed" | "interrupted";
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
      : "None";

  const lines: string[] = [
    `# Fruit Run Summary`,
    "",
    `- **Status**: ${meta.status ?? "completed"}${meta.profile ? ` (profile=\`${meta.profile}\`, model=\`${meta.model ?? "unknown"}\`)` : ""}`,
    `- **Score**: ${capturedFlags}/${totalFlags} Flags (**${scorePct}%**) — ${solvedCount}/${summaries.length} challenges solved`,
    `- **Timing**: Avg ${avgSec}s/challenge${meta.wallElapsedSec !== undefined ? ` | Wall ${meta.wallElapsedSec}s` : ""}`,
    `- **Prompt Cache Hit Rate**: ${cacheRate}% (${totalCached.toLocaleString()} / ${totalPrompt.toLocaleString()} prompt tokens; ${totalCompletion.toLocaleString()} completion)`,
    `- **Failure Breakdown**: ${tagBreakdown}`,
    "",
    `| Code | Domain | Flags | Time (s) | Resets | Hot-Fork | Tokens | Failure Tags |`,
    `| :--- | :--- | :--- | ---: | ---: | :---: | ---: | :--- |`,
  ];

  for (const s of summaries) {
    const tok = s.prompt_tokens + s.completion_tokens;
    lines.push(
      `| ${s.unique_code} | ${s.domain} | ${s.accepted_flags}/${s.flag_count} | ${s.elapsed_sec} | ${s.resets} | ${s.hot_forked ? "Yes" : "No"} | ${tok.toLocaleString()} | ${s.failure_tags.join(", ") || "-"} |`,
    );
  }

  fs.mkdirSync(runsDir, { recursive: true });
  const outPath = path.join(runsDir, "summary.md");
  writeFileAtomic(outPath, `${lines.join("\n")}\n`);

  const liveStatus = {
    updated_at: new Date().toISOString(),
    status: meta.status ?? "completed",
    profile: meta.profile,
    model: meta.model,
    wall_elapsed_sec: meta.wallElapsedSec,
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
    summaries,
  };
  writeFileAtomic(path.join(runsDir, "live_status.json"), `${JSON.stringify(liveStatus, null, 2)}\n`);

  return outPath;
}

/**
 * 从已落盘的 `runs/<run-id>` 目录（`assets.json` + `llm_proxy.jsonl` + `.control/` + `trace.jsonl`）
 * 离线重建 `ChallengeRunSummary[]`，供 `fruit report` 与 `--resume` 断点续跑复用。
 */
export function reconstructSummariesFromRunDir(runDir: string): ChallengeRunSummary[] {
  const absDir = path.resolve(runDir);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) return [];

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
      if (failureTags.length === 0) {
        failureTags.push("LOOP_STUCK");
      }
    }

    const elapsedSec =
      Number.isFinite(firstTs) && lastTs >= firstTs ? Math.max(1, Math.round((lastTs - firstTs) / 1000)) : 0;
    const resets = Math.max(0, Array.from(workerIds).filter((w) => /-ex\d+$/.test(w)).length);

    out.push({
      unique_code: assets.unique_code || dir.name,
      name: assets.unique_code || dir.name,
      domain,
      flag_count: flagCount,
      accepted_flags: acceptedFlags,
      elapsed_sec: elapsedSec,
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
