/**
 * 面向调参的离线健康度聚合模块（纯只读、Fail-Open）：
 * 消费内核源头写入的 `llm_proxy.jsonl`（含 finish_reason / pass）与 `events.jsonl`（含 kind / data），
 * 精准量化上下文窗口、输出截断、时间窗节奏、Conclude 提纯、门禁降级、护栏熔断与模型工具格式稳定性，
 * 供 `report.ts` 嵌入 `summary.md` 与 `live_status.json`。
 */
import fs from "node:fs";
import path from "node:path";
import { scanJsonlFile } from "../core/jsonl_stream.js";
import { RunAccounting, accountingMarkdown } from "../accounting/run_accounting.js";
import { newRuntimeHealth, readRuntimeHealth, healthMarkdown, type RuntimeHealth } from "../accounting/runtime_health.js";
import type { RunEventRecord, RunSummaryMeta } from "./report.js";
import type { ChallengeRunSummary, LlmUsageRecord } from "../core/types.js";
import { formatDuration, formatTokens } from "./ui.js";

export interface RoleLlmStats {
  requests: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  cacheHitPct: number;
  lengthTruncations: number;
  minTruncCompTokens: number | null;
  maxTruncCompTokens: number | null;
  truncatedCodes: string[];
  errors: number;
  retries: number;
  fallbacks: number;
}

export interface RunDiagnostics {
  accounting: ReturnType<RunAccounting["finish"]>;
  runtimeHealth?: RuntimeHealth;
  context: {
    peakTokensP50: number | null;
    peakTokensP95: number | null;
    peakTokensMax: number | null;
    resetLimit: number | null;
    ctxResetCount: number;
    compactionCount: number;
  };
  llmByRole: Record<string, RoleLlmStats>;
  streamGuards: Record<string, number>;
  pacing: {
    attempts: number;
    pass2Attempts: number;
    totalActiveSec: number | null;
    solvedMedianSec: number | null;
    solvedP90Sec: number | null;
    unsolvedPass1AvgSec: number | null;
    unsolvedPass1MaxSec: number | null;
    exitReasons: Record<string, number>;
    reasonerDoneIncompleteCodes: string[];
  };
  conclude: {
    warmOutcomes: Record<string, number>;
    fallbackOutcomes: Record<string, number>;
    nonOkCodes: Record<string, string[]>;
    factsWritten: number;
    downgraded: number;
    downgradeRatePct: number | null;
  };
  reasoner: {
    calls: number;
    markDead: number;
    reopened: number;
    actions: Record<string, number>;
  };
  lead: {
    sessions: number;
    spawns: number;
    maxConcurrent: number;
    steersDelivered: number;
    earlyStops: number;
    filesInspected: number;
    claimConflicts: number;
    statuses: Record<string, number>;
  };
  team?: {
    sessions: number;
    spawns: number;
    forks: number;
    messages: number;
    idleReports: number;
    resumes: number;
  };
  progress?: {
    snapshots: number;
    renewals: number;
    endClasses: Record<string, number>;
    maxLastProgressAgeSec: number | null;
    stalledCodes: string[];
    approachingCodes: string[];
  };
  guards: {
    counts: Record<string, number>;
    flagAccepted: number;
    flagRejected: number;
    flagDuplicate: number;
    flagCircuitOpen: Array<{ code: string; source: string }>;
  };
  delegates: Record<string, { calls: number; ok: number; avgMs: number; flagsFound: number }>;
  alerts: string[];
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx];
}

function pushUniqueCap(arr: string[], item: string, cap = 6): void {
  if (!arr.includes(item) && arr.length < cap) arr.push(item);
}

interface CachedProxyChallengeStats {
  mtimeMs: number;
  size: number;
  totalReqs: number;
  byRole: Record<string, RoleLlmStats>;
  peakByWorker: Array<[string, number]>;
  streamGuards: Record<string, number>;
}

const MAX_PROXY_STATS_CACHE = 500;
const proxyStatsCache = new Map<string, CachedProxyChallengeStats>();

function createEmptyRoleStats(): RoleLlmStats {
  return {
    requests: 0,
    promptTokens: 0,
    cachedTokens: 0,
    completionTokens: 0,
    cacheHitPct: 0,
    lengthTruncations: 0,
    minTruncCompTokens: null,
    maxTruncCompTokens: null,
    truncatedCodes: [],
    errors: 0,
    retries: 0,
    fallbacks: 0,
  };
}

/** 按 (mtimeMs, size) 缓存单题 `llm_proxy.jsonl` 流式聚合结果，消除运行期频繁刷盘的 O(N²) 重扫 */
function readChallengeProxyStats(proxyPath: string, code: string): CachedProxyChallengeStats | null {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(proxyPath);
    if (!st.isFile()) return null;
  } catch {
    return null;
  }
  const hit = proxyStatsCache.get(proxyPath);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    return hit;
  }

  let totalReqs = 0;
  const byRole: Record<string, RoleLlmStats> = {};
  const peakMap = new Map<string, number>();
  const streamGuards: Record<string, number> = {};

  scanJsonlFile<LlmUsageRecord>(proxyPath, (rec) => {
    totalReqs += 1;
    const role = rec.role || "executor";
    const rs = (byRole[role] ??= createEmptyRoleStats());
    rs.requests += 1;
    rs.promptTokens += rec.prompt_tokens ?? 0;
    rs.cachedTokens += rec.cached_tokens ?? 0;
    rs.completionTokens += rec.completion_tokens ?? 0;
    rs.retries += rec.retries ?? 0;
    if (rec.fallback) rs.fallbacks += 1;
    if ((rec.status ?? 0) >= 400 || rec.error) rs.errors += 1;

    if (rec.finish_reason === "length") {
      rs.lengthTruncations += 1;
      const comp = rec.completion_tokens ?? 0;
      if (comp > 0) {
        rs.minTruncCompTokens = rs.minTruncCompTokens === null ? comp : Math.min(rs.minTruncCompTokens, comp);
        rs.maxTruncCompTokens = rs.maxTruncCompTokens === null ? comp : Math.max(rs.maxTruncCompTokens, comp);
      }
      pushUniqueCap(rs.truncatedCodes, code);
    }

    if (role !== "reasoner" && role !== "advisor" && (rec.prompt_tokens ?? 0) > 0 && rec.workerId) {
      const wKey = `${code}::${rec.workerId}`;
      peakMap.set(wKey, Math.max(peakMap.get(wKey) ?? 0, rec.prompt_tokens));
    }

    for (const g of rec.guards ?? []) {
      streamGuards[g] = (streamGuards[g] ?? 0) + 1;
    }
  });

  const entry: CachedProxyChallengeStats = {
    mtimeMs: st.mtimeMs,
    size: st.size,
    totalReqs,
    byRole,
    peakByWorker: Array.from(peakMap.entries()),
    streamGuards,
  };
  if (proxyStatsCache.size >= MAX_PROXY_STATS_CACHE) {
    const oldest = proxyStatsCache.keys().next().value;
    if (oldest !== undefined) proxyStatsCache.delete(oldest);
  }
  proxyStatsCache.set(proxyPath, entry);
  return entry;
}

/**
 * 聚合单次 Run 目录下的全量确定性遥测并生成面向参数调优的健康度诊断与告警列表。
 */
export function buildRunDiagnostics(
  runsDir: string,
  summaries: ChallengeRunSummary[],
  meta: RunSummaryMeta = {},
): RunDiagnostics {
  const absDir = path.resolve(runsDir);
  const peakByWorker = new Map<string, number>();
  const llmByRole: Record<string, RoleLlmStats> = {};
  const streamGuards: Record<string, number> = {};
  let totalLlmReqs = 0;

  const ensureRole = (role: string): RoleLlmStats => {
    if (!llmByRole[role]) {
      llmByRole[role] = createEmptyRoleStats();
    }
    return llmByRole[role];
  };

  // 1. 流式 + 增量缓存扫描所有题目目录的 llm_proxy.jsonl（兼容历史无 finish_reason 日志）
  const codeSet = new Set<string>(summaries.map((s) => s.unique_code));
  if (fs.existsSync(absDir) && fs.statSync(absDir).isDirectory()) {
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (entry.isDirectory() && fs.existsSync(path.join(absDir, entry.name, "llm_proxy.jsonl"))) {
        codeSet.add(entry.name);
      }
    }
  }

  for (const code of Array.from(codeSet).sort()) {
    const proxyPath = path.join(absDir, code, "llm_proxy.jsonl");
    const stats = readChallengeProxyStats(proxyPath, code);
    if (!stats) continue;
    totalLlmReqs += stats.totalReqs;
    for (const [role, src] of Object.entries(stats.byRole)) {
      const dst = ensureRole(role);
      dst.requests += src.requests;
      dst.promptTokens += src.promptTokens;
      dst.cachedTokens += src.cachedTokens;
      dst.completionTokens += src.completionTokens;
      dst.lengthTruncations += src.lengthTruncations;
      if (src.minTruncCompTokens !== null) {
        dst.minTruncCompTokens =
          dst.minTruncCompTokens === null
            ? src.minTruncCompTokens
            : Math.min(dst.minTruncCompTokens, src.minTruncCompTokens);
      }
      if (src.maxTruncCompTokens !== null) {
        dst.maxTruncCompTokens =
          dst.maxTruncCompTokens === null
            ? src.maxTruncCompTokens
            : Math.max(dst.maxTruncCompTokens, src.maxTruncCompTokens);
      }
      for (const tc of src.truncatedCodes) pushUniqueCap(dst.truncatedCodes, tc);
      dst.errors += src.errors;
      dst.retries += src.retries;
      dst.fallbacks += src.fallbacks;
    }
    for (const [wKey, peak] of stats.peakByWorker) {
      peakByWorker.set(wKey, Math.max(peakByWorker.get(wKey) ?? 0, peak));
    }
    for (const [g, count] of Object.entries(stats.streamGuards)) {
      streamGuards[g] = (streamGuards[g] ?? 0) + count;
    }
  }

  for (const rs of Object.values(llmByRole)) {
    rs.cacheHitPct = rs.promptTokens > 0 ? Number(((rs.cachedTokens / rs.promptTokens) * 100).toFixed(1)) : 0;
  }

  // 2. 消费结构化 events.jsonl（仅处理带 kind+data 的新事件，零启发式猜测）
  const exitReasons: Record<string, number> = {};
  const reasonerDoneIncompleteCodes: string[] = [];
  const pass1UnsolvedElapsed: number[] = [];
  const warmOutcomes: Record<string, number> = {};
  const fallbackOutcomes: Record<string, number> = {};
  const nonOkCodes: Record<string, string[]> = {};
  const reasonerActions: Record<string, number> = {};
  const leadStatuses: Record<string, number> = {};
  const guardCounts: Record<string, number> = {};
  const flagCircuitOpen: Array<{ code: string; source: string }> = [];
  const delegateAccum = new Map<string, { calls: number; ok: number; totalMs: number; flagsFound: number }>();

  let attempts = 0;
  let pass2Attempts = 0;
  let totalActiveSec = 0;
  let hasAttemptElapsed = false;
  let factsWritten = 0;
  let downgraded = 0;
  let reasonerCalls = 0;
  let reasonerMarkDead = 0;
  let reasonerReopened = 0;
  let leadSessions = 0;
  let leadSpawns = 0;
  let leadMaxConcurrent = 0;
  let leadSteersDelivered = 0;
  let leadEarlyStops = 0;
  let leadFilesInspected = 0;
  let leadClaimConflicts = 0;
  let teamSessions = 0;
  let teamSpawns = 0;
  let teamForks = 0;
  let teamMessages = 0;
  let teamIdleReports = 0;
  let teamResumes = 0;
  let progressSnapshots = 0;
  let progressRenewals = 0;
  const progressEndClasses: Record<string, number> = {};
  let maxLastProgressAgeSec: number | null = null;
  const stalledCodes: string[] = [];
  const approachingCodes: string[] = [];
  let flagAccepted = 0;
  let flagRejected = 0;
  let flagDuplicate = 0;

  const health = newRuntimeHealth();
  const ledger = new RunAccounting();
  const expectedMail = new Set<string>();
  const eventsPath = path.join(absDir, "events.jsonl");
  scanJsonlFile<RunEventRecord>(eventsPath, (ev) => {
    ledger.observe(ev);
    if (!ev.kind || !ev.data) return;
    const d = ev.data;
    if (ev.kind === "attempt_end") {
      attempts += 1;
      const pass = Number(d.pass ?? 1);
      if (pass >= 2) pass2Attempts += 1;
      const reason = String(d.exit_reason ?? "unknown");
      exitReasons[reason] = (exitReasons[reason] ?? 0) + 1;
      const elapsed = Number(d.elapsed_sec);
      if (Number.isFinite(elapsed) && elapsed >= 0) {
        totalActiveSec += elapsed;
        hasAttemptElapsed = true;
      }
      const accepted = Number(d.accepted ?? 0);
      const expected = Number(d.expected ?? 1);
      if (pass === 1 && accepted < expected && Number.isFinite(elapsed) && elapsed >= 0) {
        pass1UnsolvedElapsed.push(elapsed);
      }
      if (
        (reason === "reasoner_done" || reason === "reasoner_claimed_done_unverified") &&
        accepted < expected
      ) {
        pushUniqueCap(reasonerDoneIncompleteCodes, ev.scope);
      }
      const endClass = typeof d.progress_end_class === "string" ? d.progress_end_class : undefined;
      if (endClass) {
        progressEndClasses[endClass] = (progressEndClasses[endClass] ?? 0) + 1;
        if (endClass === "STALLED") pushUniqueCap(stalledCodes, ev.scope);
        else if (endClass === "APPROACHING") pushUniqueCap(approachingCodes, ev.scope);
      }
      const ageSec = Number(d.last_progress_age_sec);
      if (Number.isFinite(ageSec) && ageSec >= 0) {
        maxLastProgressAgeSec = maxLastProgressAgeSec === null ? ageSec : Math.max(maxLastProgressAgeSec, ageSec);
      }
    } else if (ev.kind === "progress") {
      progressSnapshots += 1;
      if (d.granted === true) progressRenewals += 1;
    } else if (ev.kind === "conclude") {
      const mode = String(d.mode ?? "warm");
      const outcome = String(d.outcome ?? "unknown");
      if (mode === "fallback") {
        fallbackOutcomes[outcome] = (fallbackOutcomes[outcome] ?? 0) + 1;
      } else {
        if (outcome === "parse_error") health.warmParseErrors++;
        if (typeof d.trigger === "string" && d.trigger.startsWith("team_close:")) {
          health.closeSummaries++;
          if (outcome !== "ok") health.closeFailures++;
        }
        warmOutcomes[outcome] = (warmOutcomes[outcome] ?? 0) + 1;
        if (outcome !== "ok") {
          nonOkCodes[outcome] ??= [];
          pushUniqueCap(nonOkCodes[outcome], ev.scope);
        }
      }
      factsWritten += Number(d.facts ?? 0) || 0;
      downgraded += Number(d.downgraded ?? 0) || 0;
    } else if (ev.kind === "reasoner") {
      reasonerCalls += 1;
      const action = String(d.action ?? "unknown");
      reasonerActions[action] = (reasonerActions[action] ?? 0) + 1;
      reasonerMarkDead += Number(d.mark_dead ?? 0) || 0;
      reasonerReopened += Number(d.reopened ?? 0) || 0;
    } else if (ev.kind === "lead") {
      const act = String(d.action ?? "");
      if (act === "lead_finish") {
        leadSessions += 1;
        const st = String(d.status ?? "unknown");
        leadStatuses[st] = (leadStatuses[st] ?? 0) + 1;
        leadSpawns += Number(d.total_spawns ?? 0) || 0;
        leadMaxConcurrent = Math.max(leadMaxConcurrent, Number(d.max_concurrent ?? 0) || 0);
        leadSteersDelivered += Number(d.steers_delivered ?? 0) || 0;
        leadEarlyStops += Number(d.early_stops ?? 0) || 0;
        leadFilesInspected += Number(d.files_inspected ?? 0) || 0;
        if (d.claim_conflict) leadClaimConflicts += 1;
      }
    } else if (ev.kind === "team") {
      const act = String(d.action ?? "");
      if (act === "team_message" || act === "worker_idle") expectedMail.add(ev.scope);
      if (act === "team_spawn") teamSpawns += 1;
      else if (act === "team_fork") teamForks += 1;
      else if (act === "team_message") teamMessages += 1;
      else if (act === "worker_idle") teamIdleReports += 1;
      else if (act === "worker_resume") teamResumes += 1;
      else if (d.exit_reason !== undefined) teamSessions += 1;
    } else if (ev.kind === "flag") {
      const st = String(d.status ?? "");
      if (st === "accepted") flagAccepted += 1;
      else if (st === "rejected") flagRejected += 1;
      else if (st === "duplicate") flagDuplicate += 1;
      else if (st === "circuit_open") {
        flagCircuitOpen.push({ code: ev.scope, source: String(d.source ?? "unknown") });
      }
    } else if (ev.kind === "guard") {
      const g = String(d.guard ?? "unknown");
      guardCounts[g] = (guardCounts[g] ?? 0) + 1;
    } else if (ev.kind === "delegate") {
      const role = String(d.role ?? "unknown");
      const cur = delegateAccum.get(role) ?? { calls: 0, ok: 0, totalMs: 0, flagsFound: 0 };
      cur.calls += 1;
      if (d.ok) cur.ok += 1;
      cur.totalMs += Number(d.duration_ms ?? 0) || 0;
      cur.flagsFound += Number(d.flags_found ?? 0) || 0;
      delegateAccum.set(role, cur);
    }
  });

  // 终态才读 Trace，避免每次实时刷新重复扫描。只使用运行目录的真实子目录，不信任日志里的路径。
  const terminal = meta.status !== "running";
  if (terminal) {
    const pending = new Set([...codeSet, ...expectedMail]);
    try {
      for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dir = path.join(absDir, entry.name);
        if (!pending.has(entry.name) && !fs.existsSync(path.join(dir, "trace.jsonl"))) continue;
        readRuntimeHealth(dir, health, expectedMail.has(entry.name));
        pending.delete(entry.name);
      }
    } catch {
      // 不可读的目录按缺失统计，不能影响成绩单写入。
    }
    health.missingTraces += pending.size;
    for (const code of pending) if (expectedMail.has(code)) health.missingMailboxes++;
  }

  const solvedTimes = summaries
    .filter((s) => s.accepted_flags >= s.flag_count && s.flag_count > 0 && s.elapsed_sec >= 0)
    .map((s) => s.elapsed_sec);
  // 严禁把离线重建的跨 Pass 总跨度（lastTs - firstTs）当成 Pass 1 耗时，仅使用源头 attempt_end(pass=1) 真实值
  const unsolvedPass1AvgSec =
    pass1UnsolvedElapsed.length > 0
      ? Math.round(pass1UnsolvedElapsed.reduce((a, b) => a + b, 0) / pass1UnsolvedElapsed.length)
      : null;
  const unsolvedPass1MaxSec = pass1UnsolvedElapsed.length > 0 ? Math.max(...pass1UnsolvedElapsed) : null;

  const workerPeaks = Array.from(peakByWorker.values());
  const eff = meta.effectiveProfile ?? {};
  const resetLimit =
    typeof eff.contextResetTokens === "number" && eff.contextResetTokens > 0 ? eff.contextResetTokens : null;
  const webTimeout =
    typeof eff.singleFlagWebTimeoutSec === "number" && eff.singleFlagWebTimeoutSec > 0
      ? eff.singleFlagWebTimeoutSec
      : null;

  const peakTokensP50 = percentile(workerPeaks, 0.5);
  const peakTokensP95 = percentile(workerPeaks, 0.95);
  const peakTokensMax = workerPeaks.length > 0 ? Math.max(...workerPeaks) : null;
  const ctxResetCount = guardCounts.ctx_reset ?? 0;
  const compactionCount = guardCounts.in_session_compaction ?? 0;
  const downgradeRatePct =
    factsWritten > 0 ? Number(((downgraded / factsWritten) * 100).toFixed(1)) : null;

  const delegates: RunDiagnostics["delegates"] = {};
  for (const [role, st] of delegateAccum.entries()) {
    delegates[role] = {
      calls: st.calls,
      ok: st.ok,
      avgMs: st.calls > 0 ? Math.round(st.totalMs / st.calls) : 0,
      flagsFound: st.flagsFound,
    };
  }

  // 3. 确定性调参告警（每条告警直接指向具体参数/模块与受影响题号）
  const alerts: string[] = [];
  if (flagCircuitOpen.length > 0) {
    const items = flagCircuitOpen.slice(0, 6).map((x) => `${x.code}(${x.source})`).join(", ");
    alerts.push(`🚨 [flag-sniffer] 自动提交熔断触发 ${flagCircuitOpen.length} 次：${items}`);
  }
  const warmTrunc = warmOutcomes.truncated ?? 0;
  const concludeRole = llmByRole.conclude;
  const truncCount = Math.max(warmTrunc, concludeRole?.lengthTruncations ?? 0);
  if (truncCount > 0) {
    const codes = (nonOkCodes.truncated?.length ? nonOkCodes.truncated : concludeRole?.truncatedCodes ?? []).join(", ");
    const tokRange =
      concludeRole?.minTruncCompTokens !== null && concludeRole?.minTruncCompTokens !== undefined
        ? `${concludeRole.minTruncCompTokens}${concludeRole.maxTruncCompTokens !== concludeRole.minTruncCompTokens ? `..${concludeRole.maxTruncCompTokens}` : ""} tok`
        : "finish_reason=length";
    alerts.push(`⚠️ [max_tokens] Conclude 输出截断 ${truncCount} 次（${tokRange}${codes ? `，题号: ${codes}` : ""}）`);
  }
  if ((warmOutcomes.timeout ?? 0) > 0) {
    const codes = (nonOkCodes.timeout ?? []).join(", ");
    alerts.push(`⚠️ [warmConclude] 温热总结超时 ${warmOutcomes.timeout} 次（120s 窗口仍不足或上游卡顿${codes ? `，题号: ${codes}` : ""}）`);
  }
  if ((warmOutcomes.tool_drift ?? 0) > 0) {
    const codes = (nonOkCodes.tool_drift ?? []).join(", ");
    alerts.push(`⚠️ [warmConclude] 总结阶段模型仍调用工具 ${warmOutcomes.tool_drift} 次（${codes || "见 events.jsonl"}）`);
  }
  if (reasonerDoneIncompleteCodes.length > 0) {
    alerts.push(`⚠️ [reasoner] 未拿齐 Flag 却提前声明 done：${reasonerDoneIncompleteCodes.join(", ")}`);
  }
  if (resetLimit !== null && peakTokensP95 !== null && (peakTokensP95 >= resetLimit * 0.85 || ctxResetCount > 0)) {
    alerts.push(
      `⚠️ [contextResetTokens] 峰值上下文 P95=${formatTokens(peakTokensP95)} / Max=${formatTokens(peakTokensMax ?? peakTokensP95)}（阈值 ${formatTokens(resetLimit)}，触发 ctx_reset ${ctxResetCount} 次）`,
    );
  }
  const execRole = llmByRole.executor;
  if (execRole && execRole.requests >= 10 && execRole.cacheHitPct < 70) {
    alerts.push(`⚠️ [prefix-cache] Executor 缓存命中率仅 ${execRole.cacheHitPct}%（< 70%），需排查前缀漂移`);
  }
  const toolRepairs = (streamGuards.tool_healed ?? 0) + (streamGuards.leaked_tool_recovered ?? 0);
  if (totalLlmReqs >= 10 && toolRepairs >= 5 && toolRepairs / totalLlmReqs > 0.05) {
    const pct = ((toolRepairs / totalLlmReqs) * 100).toFixed(1);
    alerts.push(`⚠️ [model-tool-format] 工具格式自愈/泄漏还原 ${toolRepairs} 次（占 ${pct}%），当前模型工具调用稳定性偏低`);
  }
  if (webTimeout !== null && unsolvedPass1AvgSec !== null && pass1UnsolvedElapsed.length >= 3 && unsolvedPass1AvgSec >= webTimeout * 0.85) {
    alerts.push(
      `⚠️ [singleFlagWebTimeoutSec] 未解题 Pass 1 平均耗时 ${unsolvedPass1AvgSec}s（接近上限 ${webTimeout}s），可评估收紧时间窗`,
    );
  }
  if (downgraded >= 10 && downgradeRatePct !== null && downgradeRatePct >= 40) {
    alerts.push(
      `⚠️ [VerifierGate] 证据门禁降级率 ${downgradeRatePct}%（${downgraded}/${factsWritten}，Reasoner markDead=${reasonerMarkDead}）`,
    );
  }

  return {
    accounting: ledger.finish(absDir, meta),
    ...(terminal ? { runtimeHealth: health } : {}),
    context: { peakTokensP50, peakTokensP95, peakTokensMax, resetLimit, ctxResetCount, compactionCount },
    llmByRole,
    streamGuards,
    pacing: {
      attempts,
      pass2Attempts,
      totalActiveSec: hasAttemptElapsed ? totalActiveSec : null,
      solvedMedianSec: percentile(solvedTimes, 0.5),
      solvedP90Sec: percentile(solvedTimes, 0.9),
      unsolvedPass1AvgSec,
      unsolvedPass1MaxSec,
      exitReasons,
      reasonerDoneIncompleteCodes,
    },
    conclude: {
      warmOutcomes,
      fallbackOutcomes,
      nonOkCodes,
      factsWritten,
      downgraded,
      downgradeRatePct,
    },
    reasoner: { calls: reasonerCalls, markDead: reasonerMarkDead, reopened: reasonerReopened, actions: reasonerActions },
    lead: {
      sessions: leadSessions,
      spawns: leadSpawns,
      maxConcurrent: leadMaxConcurrent,
      steersDelivered: leadSteersDelivered,
      earlyStops: leadEarlyStops,
      filesInspected: leadFilesInspected,
      claimConflicts: leadClaimConflicts,
      statuses: leadStatuses,
    },
    ...(teamSessions > 0 || teamSpawns > 0 || teamForks > 0 || teamMessages > 0
      ? {
          team: {
            sessions: teamSessions,
            spawns: teamSpawns,
            forks: teamForks,
            messages: teamMessages,
            idleReports: teamIdleReports,
            resumes: teamResumes,
          },
        }
      : {}),
    ...(progressSnapshots > 0 || progressRenewals > 0 || Object.keys(progressEndClasses).length > 0
      ? {
          progress: {
            snapshots: progressSnapshots,
            renewals: progressRenewals,
            endClasses: progressEndClasses,
            maxLastProgressAgeSec,
            stalledCodes,
            approachingCodes,
          },
        }
      : {}),
    guards: { counts: guardCounts, flagAccepted, flagRejected, flagDuplicate, flagCircuitOpen },
    delegates,
    alerts,
  };
}

function formatKvPairs(map: Record<string, number>): string {
  const entries = Object.entries(map).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  return entries.length > 0 ? entries.map(([k, v]) => `\`${k}\`: ${v}`).join(" · ") : "none";
}

export function formatRunDiagnosticsMarkdown(diag: RunDiagnostics, meta: RunSummaryMeta = {}): string[] {
  const out: string[] = ["", "## Harness Diagnostics（参数与瓶颈体检）", ""];

  out.push(...accountingMarkdown(diag.accounting));
  if (diag.runtimeHealth) out.push(...healthMarkdown(diag.runtimeHealth));
  if (diag.alerts.length > 0) {
    out.push("### 调参告警", ...diag.alerts.map((a) => `- ${a}`), "");
  }

  if (meta.effectiveProfile || meta.gitSha) {
    const eff = meta.effectiveProfile ?? {};
    const cfgParts = [
      meta.gitSha ? `git=\`${meta.gitSha}\`` : "",
      eff.orchestration ? `orch=\`${eff.orchestration}\`` : "",
      eff.maxConcurrency ? `slots=${eff.maxConcurrency}` : "",
      eff.maxLiveWorkers ? `maxLive=${eff.maxLiveWorkers}` : "",
      eff.effectiveContextWindow ? `ctxWin=${formatTokens(Number(eff.effectiveContextWindow))}` : "",
      eff.effectiveMaxTokens ? `maxTok=${formatTokens(Number(eff.effectiveMaxTokens))}` : "",
      eff.contextResetTokens ? `ctxReset=${formatTokens(Number(eff.contextResetTokens))}` : "",
      typeof eff.effectiveMaskWatermarkTokens === "number"
        ? `maskWm=${eff.effectiveMaskWatermarkTokens === 0 ? "off" : formatTokens(eff.effectiveMaskWatermarkTokens)}`
        : "",
      eff.singleFlagWebTimeoutSec ? `webTimeout=${eff.singleFlagWebTimeoutSec}s` : "",
      eff.stage1StallTurns ? `stall=${eff.stage1StallTurns}/${eff.waveStallTurns ?? "?"}` : "",
      eff.hotForkWorkers ? `K=${eff.hotForkWorkers}/${eff.pass2Workers ?? "?"}` : "",
      eff.offline ? "offline=true" : "",
    ].filter(Boolean);
    if (cfgParts.length > 0) {
      out.push(`- **Effective Config**: ${cfgParts.join(" · ")}`);
    }
  }

  const ctx = diag.context;
  if (ctx.peakTokensMax !== null) {
    out.push(
      `- **Context Window**: Worker 峰值 P50=\`${formatTokens(ctx.peakTokensP50 ?? 0)}\` · P95=\`${formatTokens(ctx.peakTokensP95 ?? 0)}\` · Max=\`${formatTokens(ctx.peakTokensMax)}\`${ctx.resetLimit ? ` (limit \`${formatTokens(ctx.resetLimit)}\`)` : ""} · \`compactions\`: ${ctx.compactionCount} · \`ctx_reset\`: ${ctx.ctxResetCount}`,
    );
  }
  const roleEntries = Object.entries(diag.llmByRole).sort((a, b) => b[1].requests - a[1].requests);
  if (roleEntries.length > 0) {
    const roleSummary = roleEntries
      .map(
        ([role, r]) =>
          `\`${role}\` ${r.requests} reqs (${r.cacheHitPct}% cache${r.lengthTruncations > 0 ? `, **${r.lengthTruncations} length-trunc**` : ""}${r.errors > 0 ? `, ${r.errors} err` : ""})`,
      )
      .join(" · ");
    out.push(`- **LLM by Role**: ${roleSummary}`);
  }

  const p = diag.pacing;
  const pacingBits: string[] = [];
  if (p.solvedMedianSec !== null) {
    pacingBits.push(`已解中位 \`${formatDuration(p.solvedMedianSec)}\` / P90 \`${formatDuration(p.solvedP90Sec ?? p.solvedMedianSec)}\``);
  }
  if (p.unsolvedPass1AvgSec !== null) {
    pacingBits.push(`未解 Pass1 均值 \`${formatDuration(p.unsolvedPass1AvgSec)}\` / Max \`${formatDuration(p.unsolvedPass1MaxSec ?? p.unsolvedPass1AvgSec)}\``);
  }
  if (p.totalActiveSec !== null) {
    pacingBits.push(`累计尝试 \`${formatDuration(p.totalActiveSec)}\` (${p.attempts} attempts, ${p.pass2Attempts} pass2)`);
  }
  if (pacingBits.length > 0) {
    out.push(`- **Time Window & Pacing**: ${pacingBits.join(" · ")}`);
  }
  if (Object.keys(p.exitReasons).length > 0) {
    out.push(`- **Exit Reasons**: ${formatKvPairs(p.exitReasons)}`);
  }

  if (Object.keys(diag.conclude.warmOutcomes).length > 0 || Object.keys(diag.conclude.fallbackOutcomes).length > 0) {
    out.push(
      `- **Conclude**: warm (${formatKvPairs(diag.conclude.warmOutcomes)}) · fallback (${formatKvPairs(diag.conclude.fallbackOutcomes)}) · facts=${diag.conclude.factsWritten}, downgraded=${diag.conclude.downgraded}${diag.conclude.downgradeRatePct !== null ? ` (${diag.conclude.downgradeRatePct}%)` : ""}`,
    );
  }
  if (diag.reasoner.calls > 0) {
    out.push(
      `- **Reasoner**: ${diag.reasoner.calls} calls (${formatKvPairs(diag.reasoner.actions)}) · markDead=${diag.reasoner.markDead} · reopened=${diag.reasoner.reopened}`,
    );
  }
  if (diag.team && (diag.team.sessions > 0 || diag.team.spawns > 0 || diag.team.forks > 0)) {
    out.push(
      `- **Team Collaboration (Collab V2)**: ${diag.team.sessions} session(s) · spawns=${diag.team.spawns} · forks=${diag.team.forks} · msgs=${diag.team.messages} · idleReports=${diag.team.idleReports}${diag.team.resumes > 0 ? ` · resumes=${diag.team.resumes}` : ""}`,
    );
  }
  if (diag.progress) {
    const bits = [
      `snapshots=${diag.progress.snapshots}`,
      `renewals=${diag.progress.renewals}`,
      `end_classes (${formatKvPairs(diag.progress.endClasses)})`,
    ];
    if (diag.progress.maxLastProgressAgeSec !== null) {
      bits.push(`maxLastProgressAge=${diag.progress.maxLastProgressAgeSec}s`);
    }
    if (diag.progress.stalledCodes.length > 0) bits.push(`STALLED: ${diag.progress.stalledCodes.join(", ")}`);
    if (diag.progress.approachingCodes.length > 0) bits.push(`APPROACHING: ${diag.progress.approachingCodes.join(", ")}`);
    out.push(`- **Progress Snapshots & Renewals（仅观测，不参与验收）**: ${bits.join(" · ")}`);
  }
  if (diag.lead.sessions > 0) {
    out.push(
      `- **Lead Collaboration**: ${diag.lead.sessions} session(s) (${formatKvPairs(diag.lead.statuses)}) · spawns=${diag.lead.spawns} (maxConcurrent=${diag.lead.maxConcurrent}) · steers=${diag.lead.steersDelivered} · earlyStops=${diag.lead.earlyStops} · filesInspected=${diag.lead.filesInspected}${diag.lead.claimConflicts > 0 ? ` · **claimConflicts=${diag.lead.claimConflicts}**` : ""}`,
    );
  }

  const hasGuards = Object.keys(diag.guards.counts).length > 0 || Object.keys(diag.streamGuards).length > 0 || diag.guards.flagCircuitOpen.length > 0;
  if (hasGuards) {
    out.push(
      `- **Guards & Breakers**: control (${formatKvPairs(diag.guards.counts)}) · stream (${formatKvPairs(diag.streamGuards)}) · flag_circuit_open=${diag.guards.flagCircuitOpen.length}`,
    );
  }
  const delEntries = Object.entries(diag.delegates);
  if (delEntries.length > 0) {
    const delStr = delEntries
      .map(([r, st]) => `\`${r}\` ${st.ok}/${st.calls} (avg ${st.avgMs}ms, flags=${st.flagsFound})`)
      .join(" · ");
    out.push(`- **Delegates**: ${delStr}`);
  }

  return out;
}
