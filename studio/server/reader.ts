/**
 * Fruit Studio 只读数据面解析器（Sidecar Reader）：
 * - 零依赖 Fruit 内核代码，仅以只读方式解析 `runs/<run-id>/` 下的标准落盘 JSON / JSONL 产物；
 * - 对不同版本 Fruit 产生的历史目录（缺字段、大文件 trace.jsonl、无 live_status.json）做防御性容错；
 * - 严格路径逃逸校验，绝不允许读取 `runsDir` 之外的宿主机文件。
 */
import fs from "node:fs";
import path from "node:path";
import {hasMissionStart, readMissionActivity} from './mission_events.js';
import type {
  ActiveLaneItem,
  ArtifactEntry,
  CachePulsePoint,
  DashboardData,
  DashboardTokenBucket,
  DiffCategory,
  GlobalAssetsData,
  GlobalFindingItem,
  MissionFindingDetail,
  MissionResultSummary,
  PinwhyCheckpointRecord,
  PinwhyEdgeRecord,
  PinwhyGraphData,
  PinwhyNodeRecord,
  RunDetail,
  RunDiffData,
  RunDiffRow,
  RunEventItem,
  RunOverview,
  RunTriageData,
  SkillCardItem,
  SwarmLaneSpan,
  SystemConfigData,
  TargetAssets,
  TargetDetail,
  TargetSummary,
  TargetTelemetry,
  TelemetryByKey,
  TraceLaneEvent,
  TrajectoryStep,
  TrajectoryToolCall,
  TriageReason,
  TriageTargetItem,
} from "../shared/types.js";

const MAX_TRACE_TAIL_BYTES = 2 * 1024 * 1024;
const MAX_PROXY_BYTES = 4 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 256 * 1024;

export function assertSafeSubpath(rootDir: string, ...segments: string[]): string {
  const root = path.resolve(rootDir);
  const candidate = path.resolve(root, ...segments);
  if (candidate !== root && !candidate.startsWith(root + path.sep)) {
    throw new Error("Path traversal blocked");
  }
  if (fs.existsSync(candidate)) {
    const realRoot = fs.realpathSync(root);
    const realCand = fs.realpathSync(candidate);
    if (realCand !== realRoot && !realCand.startsWith(realRoot + path.sep)) {
      throw new Error("Symlink escape blocked");
    }
  }
  return candidate;
}

function readJsonSafe<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf-8")) as T;
  } catch {
    return null;
  }
}

function readTailUtf8(filePath: string, maxBytes: number): { text: string; truncated: boolean } {
  if (!fs.existsSync(filePath)) return { text: "", truncated: false };
  const stat = fs.statSync(filePath);
  if (stat.size <= maxBytes) {
    return { text: fs.readFileSync(filePath, "utf-8"), truncated: false };
  }
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const length=fs.readSync(fd, buf, 0, maxBytes, stat.size - maxBytes);
    const str = buf.toString("utf-8",0,length);
    const nl = str.indexOf("\n");
    return { text: nl >= 0 ? str.slice(nl + 1) : str, truncated: true };
  } finally {
    fs.closeSync(fd);
  }
}

function isRunDirectory(dirPath: string): boolean {
  if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) return false;
  if (
    fs.existsSync(path.join(dirPath, "live_status.json")) ||
    fs.existsSync(path.join(dirPath, "summary.md")) ||
    fs.existsSync(path.join(dirPath, "events.jsonl"))
  ) {
    return true;
  }
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    return entries.some(
      (e) => e.isDirectory() && fs.existsSync(path.join(dirPath, e.name, "assets.json")),
    );
  } catch {
    return false;
  }
}

interface RawLiveStatus {
  mode?: "benchmark" | "mission";
  updated_at?: string;
  status?: string;
  profile?: string;
  model?: string;
  wall_elapsed_sec?: number;
  mission_outcome?: string;
  termination_reason?: string;
  release_status?: string;
  verified_findings?: number;
  unverified_leads?: number;
  summaries?: Array<Partial<TargetSummary>>;
}

interface RawMissionResult {
  missionId?: string;
  goal?: string;
  domain?: string;
  assessmentOutcome?: string;
  terminationReason?: string;
  releaseStatus?: string;
  elapsedSec?: number;
  promptTokens?: number;
  cachedTokens?: number;
  completionTokens?: number;
  wavesExecuted?: number;
  verifiedFindings?: Array<{
    id?: string;
    title?: string;
    severity?: "critical" | "high" | "medium" | "low" | "info";
    target?: string;
    summary?: string;
    evidencePath?: string;
    evidence_artifact?: string;
    reproducer?: string;
    source?: string;
    ts?: number;
  }>;
  unverifiedLeads?: Array<{ title?: string; detail?: string; summary?: string } | string>;
}

function inferDomainFromCode(code: string, assets?: Partial<TargetAssets> | null): string {
  const c = code.toLowerCase();
  if ((assets?.flag_count ?? 1) > 1 || c.startsWith("b-")) return "intranet_pivot";
  if (c.startsWith("d-")) return "cloud_k8s";
  if (c.startsWith("e1-") || c.startsWith("e2-") || c.startsWith("e3-")) return "waf_evasion";
  if (c.startsWith("f1-") || c.startsWith("f2-") || c.includes("pwn") || c.includes("bin")) {
    return "binary_pwn";
  }
  return "web";
}

function normalizeAssets(code: string, raw: Record<string, unknown> | null): TargetAssets {
  const obj = raw ?? {};
  return {
    unique_code: String(obj.unique_code ?? code),
    instance_epoch: Number(obj.instance_epoch ?? 1),
    flag_count: Number(obj.flag_count ?? 1),
    targets: Array.isArray(obj.targets) ? (obj.targets as TargetAssets["targets"]) : [],
    services: Array.isArray(obj.services) ? (obj.services as TargetAssets["services"]) : [],
    endpoints: Array.isArray(obj.endpoints) ? (obj.endpoints as TargetAssets["endpoints"]) : [],
    credentials: Array.isArray(obj.credentials) ? (obj.credentials as TargetAssets["credentials"]) : [],
    internal_hosts: Array.isArray(obj.internal_hosts)
      ? (obj.internal_hosts as TargetAssets["internal_hosts"])
      : [],
    pivots: Array.isArray(obj.pivots) ? (obj.pivots as TargetAssets["pivots"]) : [],
    forbidden_hosts: Array.isArray(obj.forbidden_hosts)
      ? (obj.forbidden_hosts as string[])
      : [],
    flags: Array.isArray(obj.flags) ? (obj.flags as TargetAssets["flags"]) : [],
    milestones: Array.isArray(obj.milestones) ? (obj.milestones as TargetAssets["milestones"]) : [],
    primitives: Array.isArray(obj.primitives) ? (obj.primitives as TargetAssets["primitives"]) : [],
    pocs: Array.isArray(obj.pocs) ? (obj.pocs as string[]) : [],
  };
}

function readProxyQuickTotals(proxyPath: string): {
  prompt: number;
  cached: number;
  completion: number;
  model?: string;
} {
  const { text } = readTailUtf8(proxyPath, MAX_PROXY_BYTES);
  if (!text) return { prompt: 0, cached: 0, completion: 0 };
  let prompt = 0;
  let cached = 0;
  let completion = 0;
  let model: string | undefined;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as Record<string, unknown>;
      prompt += Number(rec.prompt_tokens ?? 0);
      cached += Number(rec.cached_tokens ?? 0);
      completion += Number(rec.completion_tokens ?? 0);
      if (!model && typeof rec.model === "string") model = rec.model;
    } catch {
      // Ignore partial line
    }
  }
  return { prompt, cached, completion, model };
}

function buildTargetSummary(
  runDir: string,
  code: string,
  liveEntry?: Partial<TargetSummary>,
  runMode?: "benchmark" | "mission",
): TargetSummary {
  const targetDir = path.join(runDir, code);
  const assetsRaw = readJsonSafe<Record<string, unknown>>(path.join(targetDir, "assets.json"));
  const assets = normalizeAssets(code, assetsRaw);
  const missionRes = readJsonSafe<RawMissionResult>(path.join(targetDir, "mission_result.json"));
  const hasPinwhy = fs.existsSync(path.join(targetDir, ".pinwhy", "events.jsonl"));

  const isMission = runMode === 'mission' || liveEntry?.mode === 'mission' || missionRes !== null ||
    (!runMode && !liveEntry && hasMissionStart(path.join(runDir,'events.jsonl'),code));

  // 防御性清洗：历史遗留哨兵值（如 Number.MAX_SAFE_INTEGER）绝不允许污染 Studio 统计
  const rawAssetFlagCount =
    Number.isFinite(assets.flag_count) && assets.flag_count >= 0 && assets.flag_count <= 10_000
      ? assets.flag_count
      : 0;
  const acceptedFromAssets = assets.flags.filter((f) => f.status === "accepted").length;
  const acceptedFlags = isMission
    ? 0
    : Math.max(Number(liveEntry?.accepted_flags ?? 0), acceptedFromAssets);
  const flagCount = isMission
    ? 0
    : Math.max(Number(liveEntry?.flag_count ?? 0), rawAssetFlagCount || 1);

  let promptTokens = Number(liveEntry?.prompt_tokens ?? missionRes?.promptTokens ?? 0);
  let cachedTokens = Number(liveEntry?.cached_tokens ?? missionRes?.cachedTokens ?? 0);
  let completionTokens = Number(liveEntry?.completion_tokens ?? missionRes?.completionTokens ?? 0);
  if (promptTokens === 0 && fs.existsSync(path.join(targetDir, "llm_proxy.jsonl"))) {
    const totals = readProxyQuickTotals(path.join(targetDir, "llm_proxy.jsonl"));
    promptTokens = totals.prompt;
    cachedTokens = totals.cached;
    completionTokens = totals.completion;
  }

  let updatedAt: number | undefined;
  try {
    const assetStat = fs.statSync(path.join(targetDir, "assets.json"));
    updatedAt = assetStat.mtimeMs;
  } catch {
    // Ignore missing assets.json
  }

  const missionOutcome = liveEntry?.mission_outcome ?? missionRes?.assessmentOutcome;
  const verifiedFindingsCount =
    typeof liveEntry?.verified_findings === "number"
      ? liveEntry.verified_findings
      : Array.isArray(missionRes?.verifiedFindings)
        ? missionRes.verifiedFindings.length
        : undefined;
  const unverifiedLeadsCount =
    typeof liveEntry?.unverified_leads === "number"
      ? liveEntry.unverified_leads
      : Array.isArray(missionRes?.unverifiedLeads)
        ? missionRes.unverifiedLeads.length
        : undefined;

  return {
    unique_code: code,
    name: String(liveEntry?.name ?? missionRes?.goal ?? code),
    domain: String(liveEntry?.domain ?? missionRes?.domain ?? inferDomainFromCode(code, assets)),
    ...(isMission ? { mode: "mission" as const } : { mode: "benchmark" as const }),
    ...(missionOutcome ? { mission_outcome: missionOutcome } : {}),
    ...(isMission ? {termination_reason:missionRes?.terminationReason,release_status:missionRes?.releaseStatus}:{}),
    ...(verifiedFindingsCount !== undefined ? { verified_findings: verifiedFindingsCount } : {}),
    ...(unverifiedLeadsCount !== undefined ? { unverified_leads: unverifiedLeadsCount } : {}),
    flag_count: flagCount,
    accepted_flags: acceptedFlags,
    elapsed_sec: Number(liveEntry?.elapsed_sec ?? missionRes?.elapsedSec ?? 0),
    prompt_tokens: promptTokens,
    cached_tokens: cachedTokens,
    completion_tokens: completionTokens,
    resets: Number(liveEntry?.resets ?? missionRes?.wavesExecuted ?? 0),
    hot_forked: Boolean(liveEntry?.hot_forked ?? false),
    failure_tags: Array.isArray(liveEntry?.failure_tags) ? liveEntry.failure_tags : [],
    has_pinwhy: hasPinwhy,
    has_pivots: assets.pivots.length > 0,
    credentials_count: assets.credentials.length,
    internal_hosts_count: assets.internal_hosts.length,
    pocs_count: assets.pocs.length,
    updated_at: updatedAt,
  };
}

export function readRunEvents(runDir: string, limit = 200): RunEventItem[] {
  const evPath = path.join(runDir, "events.jsonl");
  const { text } = readTailUtf8(evPath, 512 * 1024);
  if (!text) return [];
  const items: RunEventItem[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line) as Partial<RunEventItem>;
      if (typeof obj.message === "string") {
        items.push({
          ts: Number(obj.ts ?? 0),
          level: String(obj.level ?? "INFO"),
          scope: String(obj.scope ?? "run"),
          message: obj.message,
        });
      }
    } catch {
      // Ignore malformed line
    }
  }
  return items.slice(-limit);
}

export function buildRunOverview(runsDir: string, runId: string): {
  overview: RunOverview;
  targets: TargetSummary[];
} {
  const runDir = assertSafeSubpath(runsDir, runId);
  const live = readJsonSafe<RawLiveStatus>(path.join(runDir, "live_status.json"));

  const liveMap = new Map<string, Partial<TargetSummary>>();
  for (const s of live?.summaries ?? []) {
    if (s.unique_code) liveMap.set(s.unique_code, s);
  }

  // 合并 live_status.json 与目录中实际存在的目标目录（避免中断或手动单跑目标漏显示）
  const codeSet = new Set<string>(liveMap.keys());
  try {
    for (const entry of fs.readdirSync(runDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const sub = path.join(runDir, entry.name);
      if (
        fs.existsSync(path.join(sub, "assets.json")) ||
        fs.existsSync(path.join(sub, ".pinwhy", "events.jsonl"))
      ) {
        codeSet.add(entry.name);
      }
    }
  } catch {
    // Ignore unreadable run dir
  }

  const targets = Array.from(codeSet)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map((code) => buildTargetSummary(runDir, code, liveMap.get(code), live?.mode));

  const isMissionRun =
    live?.mode === "mission" || (targets.length > 0 && targets.every((t) => t.mode === "mission"));

  let flagsCaptured = 0;
  let flagsTotal = 0;
  let targetsSolved = 0;
  let targetsPartial = 0;
  let promptTokens = 0;
  let cachedTokens = 0;
  let completionTokens = 0;
  let missionVerifiedFindings = 0;
  let missionUnverifiedLeads = 0;
  const failureBreakdown: Record<string, number> = {};
  const domainMap = new Map<
    string,
    { domain: string; total: number; solved: number; flagsCaptured: number; flagsTotal: number }
  >();

  for (const t of targets) {
    const missionCompleted =
      t.mode === "mission" &&
      (t.mission_outcome === "completed_with_findings" || t.mission_outcome === "completed_no_findings");
    const missionPartial = t.mode === "mission" && t.mission_outcome === "partial_budget_exhausted";
    if (t.mode === "mission") {
      missionVerifiedFindings += t.verified_findings ?? 0;
      missionUnverifiedLeads += t.unverified_leads ?? 0;
      if (missionCompleted) targetsSolved += 1;
      else if (missionPartial) targetsPartial += 1;
    } else {
      flagsCaptured += t.accepted_flags;
      flagsTotal += t.flag_count;
      if (t.accepted_flags >= t.flag_count && t.flag_count > 0) targetsSolved += 1;
      else if (t.accepted_flags > 0) targetsPartial += 1;
    }

    promptTokens += t.prompt_tokens;
    cachedTokens += t.cached_tokens;
    completionTokens += t.completion_tokens;

    for (const tag of t.failure_tags) {
      failureBreakdown[tag] = (failureBreakdown[tag] ?? 0) + 1;
    }

    const dom = domainMap.get(t.domain) ?? {
      domain: t.domain,
      total: 0,
      solved: 0,
      flagsCaptured: 0,
      flagsTotal: 0,
    };
    dom.total += 1;
    if (t.mode === "mission") {
      if (missionCompleted) dom.solved += 1;
    } else {
      if (t.accepted_flags >= t.flag_count && t.flag_count > 0) dom.solved += 1;
      dom.flagsCaptured += t.accepted_flags;
      dom.flagsTotal += t.flag_count;
    }
    domainMap.set(t.domain, dom);
  }

  let updatedAt = live?.updated_at;
  if (!updatedAt) {
    try {
      updatedAt = new Date(fs.statSync(runDir).mtimeMs).toISOString();
    } catch {
      updatedAt = new Date().toISOString();
    }
  }

  const eventPath = path.join(runDir,'events.jsonl');
  const eventStat = isMissionRun ? fs.lstatSync(eventPath,{throwIfNoEntry:false}) : undefined;
  const activityAt=eventStat?.isFile()?eventStat.mtimeMs:undefined;
  const awaitingResult=isMissionRun && !live?.status && !targets[0]?.mission_outcome && !!activityAt;
  if (awaitingResult && activityAt) updatedAt=new Date(activityAt).toISOString();
  const rawStatus = live?.status;
  const status: RunOverview["status"] =
    rawStatus === "running" || rawStatus === "completed" || rawStatus === "interrupted"
      ? rawStatus
      : "unknown";

  const overview: RunOverview = {
    runId,
    title: isMissionRun ? targets[0]?.name : undefined,
    ...(isMissionRun ? {activityAt,awaitingResult}:{}),
    targetCode: isMissionRun && targets.length === 1 ? targets[0].unique_code : undefined,
    // 只把实际存在的原生报告计入工作空间，评测成绩单仍按需生成。
    hasReport: isMissionRun && Boolean(missionReportPath(runDir, targets)),
    mode: isMissionRun ? "mission" : "benchmark",
    ...(isMissionRun && (live?.mission_outcome || targets[0]?.mission_outcome)
      ? { missionOutcome: live?.mission_outcome ?? targets[0]?.mission_outcome }
      : {}),
    ...(isMissionRun
      ? {
          terminationReason:live?.termination_reason ?? targets[0]?.termination_reason,
          releaseStatus:live?.release_status ?? targets[0]?.release_status,
          verifiedFindings: live?.verified_findings ?? missionVerifiedFindings,
          unverifiedLeads: live?.unverified_leads ?? missionUnverifiedLeads,
        }
      : {}),
    status,
    profile: live?.profile,
    model: live?.model,
    updatedAt,
    wallElapsedSec: live?.wall_elapsed_sec ?? (isMissionRun && targets.length===1 ? targets[0].elapsed_sec : undefined),
    targetsTotal: targets.length,
    targetsSolved,
    targetsPartial,
    flagsCaptured,
    flagsTotal,
    scorePct: isMissionRun
      ? targets.length > 0
        ? Number(((targetsSolved / targets.length) * 100).toFixed(1))
        : 0
      : flagsTotal > 0
        ? Number(((flagsCaptured / flagsTotal) * 100).toFixed(1))
        : 0,
    promptTokens,
    cachedTokens,
    completionTokens,
    cacheHitRatePct:
      promptTokens > 0 ? Number(((cachedTokens / promptTokens) * 100).toFixed(1)) : 0,
    failureBreakdown,
    domainBreakdown: Array.from(domainMap.values()).sort((a, b) => b.total - a.total),
  };

  return { overview, targets };
}

export function listRuns(runsDir: string, targetsByRun?: Map<string,TargetSummary[]>): RunOverview[] {
  if (!fs.existsSync(runsDir)) return [];
  const entries = fs.readdirSync(runsDir, { withFileTypes: true });
  const runs: RunOverview[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    const full = path.join(runsDir, e.name);
    if (!isRunDirectory(full)) continue;
    try {
      const { overview, targets } = buildRunOverview(runsDir, e.name);
      if (overview.targetsTotal > 0 || fs.existsSync(path.join(full, "live_status.json"))) {
        targetsByRun?.set(e.name,targets);
        runs.push(overview);
      }
    } catch {
      // Skip malformed run directories
    }
  }
  return runs.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

/**
 * 探测正在运行的活跃槽位（仅对运行中且近期有磁盘落盘活动的目标生效，避免历史批次误报）。
 */
function extractActiveLanes(
  runDir: string,
  overview: RunOverview,
  targets: TargetSummary[],
): ActiveLaneItem[] {
  if (overview.status !== "running") return [];
  const now = Date.now();
  const ACTIVE_WINDOW_MS = 12 * 60 * 1000;
  const lanes: ActiveLaneItem[] = [];

  for (const t of targets) {
    if (t.flag_count > 0 && t.accepted_flags >= t.flag_count) continue;
    const targetDir = path.join(runDir, t.unique_code);
    const tracePath = path.join(targetDir, "trace.jsonl");
    if (!fs.existsSync(tracePath)) continue;
    const st = fs.statSync(tracePath);
    if (now - st.mtimeMs > ACTIVE_WINDOW_MS) continue;

    const { text } = readTailUtf8(tracePath, 64 * 1024);
    let workerId = "worker";
    let lastTool: string | undefined;
    let lastSummary = "执行探测与分析中...";
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line.trim()) continue;
      if (
        line.includes('"type":"message_update"') ||
        line.includes('"type":"tool_execution_update"')
      ) {
        continue;
      }
      try {
        const rec = JSON.parse(line) as Record<string, unknown>;
        if (typeof rec.workerId === "string" && rec.workerId) workerId = rec.workerId;
        if (rec.type === "tool_execution_start") {
          lastTool = String(rec.toolName ?? rec.name ?? "tool");
          lastSummary = summarizeToolArgs(lastTool, rec.args);
          break;
        }
        if (rec.type === "tool_execution_end") {
          lastTool = String(rec.toolName ?? rec.name ?? "tool");
          const out = extractResultText(rec.result)
            .replace(/<\/?untrusted_tool_output[^>]*>/g, "")
            .trim();
          const first = out.split("\n").find((l) => l.trim());
          if (first) lastSummary = first.slice(0, 120);
          break;
        }
      } catch {
        continue;
      }
    }

    const cacheRatePct =
      t.prompt_tokens > 0 ? Math.round((t.cached_tokens / t.prompt_tokens) * 100) : 0;
    lanes.push({
      targetCode: t.unique_code,
      domain: t.domain,
      workerId,
      lastTool,
      lastSummary,
      acceptedFlags: t.accepted_flags,
      flagCount: t.flag_count,
      elapsedSec: t.elapsed_sec,
      cacheRatePct,
      updatedAt: st.mtimeMs,
    });
  }

  return lanes.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 8);
}

export function getRunDetail(runsDir: string, runId: string): RunDetail {
  const runDir = assertSafeSubpath(runsDir, runId);
  const { overview, targets } = buildRunOverview(runsDir, runId);
  const recentEvents = readRunEvents(runDir, 200);
  const activeLanes = extractActiveLanes(runDir, overview, targets);
  const hasSummaryMd = fs.existsSync(path.join(runDir, "summary.md"));
  return { ...overview, targets, recentEvents, activeLanes, hasSummaryMd };
}

/**
 * 零依赖回放 `.pinwhy/events.jsonl` 认知图谱事件流，还原节点、有向依赖边、Checkpoint 与 HOT 热区标注。
 */
export function replayPinwhyEvents(eventsPath: string): PinwhyGraphData {
  const empty: PinwhyGraphData = {
    nodes: [],
    edges: [],
    checkpoints: [],
    counts: {
      total: 0,
      goals: 0,
      facts: 0,
      hypotheses: 0,
      intents: 0,
      findings: 0,
      dead: 0,
      hot: 0,
      downgraded: 0,
      reopened: 0,
    },
  };
  if (!fs.existsSync(eventsPath)) return empty;

  const nodesMap = new Map<string, PinwhyNodeRecord>();
  const edgesMap = new Map<string, PinwhyEdgeRecord>();
  const checkpoints: PinwhyCheckpointRecord[] = [];
  let seqCounter = 0;

  const content = fs.readFileSync(eventsPath, "utf-8");
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (ev.op === "node" && ev.node && typeof ev.node === "object") {
      const n = ev.node as Record<string, unknown>;
      const id = String(n.id ?? "");
      if (!id) continue;
      seqCounter += 1;
      const detail = typeof n.detail === "string" ? n.detail : undefined;
      const evMatch = detail ? /\[Evidence\]\s*([^\n]+)/.exec(detail) : null;
      nodesMap.set(id, {
        id,
        seq: seqCounter,
        type: String(n.type ?? "fact"),
        title: String(n.title ?? id),
        detail,
        status: n.status !== undefined ? (n.status as string | null) : "open",
        confidence: n.confidence !== undefined ? (n.confidence as string | null) : null,
        author: typeof n.author === "string" ? n.author : undefined,
        assignee: typeof n.assignee === "string" ? n.assignee : undefined,
        ts: Number(n.ts ?? 0),
        hot: false,
        reopened: Boolean(detail && detail.includes("[reopened-once]")),
        downgraded: Boolean(detail && detail.includes("[VerifierGate]")),
        evidence: evMatch?.[1]?.trim(),
      });
    } else if (ev.op === "patch" && typeof ev.id === "string") {
      // 兼容 pinwhy-core 原生 `{ op: "patch", id, set: {...} }` 与历史 `{ patch: {...} }` 两种结构，杜绝静默丢弃状态演进
      const rawPatch =
        ev.set && typeof ev.set === "object"
          ? (ev.set as Record<string, unknown>)
          : ev.patch && typeof ev.patch === "object"
            ? (ev.patch as Record<string, unknown>)
            : null;
      const existing = rawPatch ? nodesMap.get(ev.id) : undefined;
      if (!existing || !rawPatch) continue;
      const p = rawPatch;
      if (typeof p.title === "string") existing.title = p.title;
      if (typeof p.detail === "string") {
        existing.detail = p.detail;
        existing.reopened = existing.reopened || p.detail.includes("[reopened-once]");
        existing.downgraded = existing.downgraded || p.detail.includes("[VerifierGate]");
        const evMatch = /\[Evidence\]\s*([^\n]+)/.exec(p.detail);
        if (evMatch?.[1]) existing.evidence = evMatch[1].trim();
      }
      if (p.status !== undefined) existing.status = p.status as string | null;
      if (p.confidence !== undefined) existing.confidence = p.confidence as string | null;
      if (typeof p.assignee === "string") existing.assignee = p.assignee;
    } else if (ev.op === "edge" && ev.edge && typeof ev.edge === "object") {
      const e = ev.edge as Record<string, unknown>;
      const id = String(e.id ?? `${e.from}->${e.to}:${e.kind}`);
      if (typeof e.from === "string" && typeof e.to === "string") {
        edgesMap.set(id, {
          id,
          from: e.from,
          to: e.to,
          kind: String(e.kind ?? "related"),
        });
      }
    } else if (ev.op === "checkpoint" && ev.checkpoint && typeof ev.checkpoint === "object") {
      const cp = ev.checkpoint as Record<string, unknown>;
      checkpoints.push({
        id: String(cp.id ?? `cp-${checkpoints.length + 1}`),
        summary: String(cp.summary ?? ""),
        trigger: typeof cp.trigger === "string" ? cp.trigger : undefined,
        // pinwhy-core 写入时间戳字段名为 `at`，兼容旧 `ts`
        ts: Number(cp.at ?? cp.ts ?? 0),
      });
    }
  }

  // 计算冷热分区 HOT 节点集合：从活跃 intent 与 finding 沿出边上溯，遇终结节点停止
  const adjOut = new Map<string, string[]>();
  for (const e of edgesMap.values()) {
    const arr = adjOut.get(e.from) ?? [];
    arr.push(e.to);
    adjOut.set(e.from, arr);
  }
  const hotIds = new Set<string>();
  const stack: string[] = [];
  for (const n of nodesMap.values()) {
    if (
      (n.type === "intent" && (n.status === "open" || n.status === "active")) ||
      n.type === "finding"
    ) {
      stack.push(n.id);
    }
  }
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (hotIds.has(cur)) continue;
    hotIds.add(cur);
    const node = nodesMap.get(cur);
    if (node && (node.status === "dead" || node.status === "refuted" || node.status === "superseded")) {
      continue;
    }
    for (const next of adjOut.get(cur) ?? []) {
      if (!hotIds.has(next)) stack.push(next);
    }
  }

  const nodes = Array.from(nodesMap.values()).sort((a, b) => a.seq - b.seq);
  const counts = {
    total: nodes.length,
    goals: 0,
    facts: 0,
    hypotheses: 0,
    intents: 0,
    findings: 0,
    dead: 0,
    hot: 0,
    downgraded: 0,
    reopened: 0,
  };
  for (const n of nodes) {
    n.hot = hotIds.has(n.id);
    if (n.hot) counts.hot += 1;
    if (n.downgraded) counts.downgraded += 1;
    if (n.reopened) counts.reopened += 1;
    if (n.type === "goal") counts.goals += 1;
    else if (n.type === "fact") counts.facts += 1;
    else if (n.type === "hypothesis") counts.hypotheses += 1;
    else if (n.type === "intent") counts.intents += 1;
    else if (n.type === "finding") counts.findings += 1;
    if (n.status === "dead" || n.status === "refuted") counts.dead += 1;
  }

  const edges = Array.from(edgesMap.values()).filter(
    (e) => nodesMap.has(e.from) && nodesMap.has(e.to),
  );
  checkpoints.sort((a, b) => b.ts - a.ts);

  return { nodes, edges, checkpoints, counts };
}

function summarizeToolArgs(toolName: string, args: unknown): string {
  if (!args || typeof args !== "object") return toolName;
  const a = args as Record<string, unknown>;
  if (toolName === "bash" && typeof a.command === "string") {
    // 剥离每个 Worker 固定注入的工作目录前缀 `cd /.../workers/<id> && `，让轨迹台账直显真实执行命令
    const normalized = a.command
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*&&\s*/, "");
    return normalized.slice(0, 180);
  }
  if (toolName === "pty") {
    const act = String(a.action ?? "");
    const sess = String(a.session ?? "default");
    const scope = a.scope === "shared" ? " [shared]" : "";
    const payload = typeof a.cmd === "string" ? a.cmd : typeof a.input === "string" ? a.input : "";
    return `${act}:${sess}${scope}${payload ? ` — ${payload.replace(/\s+/g, " ").slice(0, 110)}` : ""}`;
  }
  if ((toolName === "read" || toolName === "write" || toolName === "edit") && typeof a.path === "string") {
    return `${toolName} ${a.path}`;
  }
  if (toolName === "delegate") {
    if (typeof a.role === "string" && typeof a.task === "string") {
      return `${a.role}: ${a.task.slice(0, 120)}`;
    }
    if (Array.isArray(a.tasks)) return `parallel(${a.tasks.length} tasks)`;
    if (Array.isArray(a.chain)) return `chain(${a.chain.length} steps)`;
  }
  return JSON.stringify(a).slice(0, 140);
}

function extractResultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  const r = result as Record<string, unknown>;
  if (Array.isArray(r.content)) {
    return r.content
      .map((p) => (p && typeof p === "object" && "text" in p ? String((p as { text: unknown }).text) : ""))
      .filter(Boolean)
      .join("\n");
  }
  return JSON.stringify(r);
}

export function readTargetLanes(
  tracePath: string,
  limit = 260,
): { workers: string[]; events: TraceLaneEvent[]; totalScanned: number } {
  const { text } = readTailUtf8(tracePath, MAX_TRACE_TAIL_BYTES);
  if (!text) return { workers: [], events: [], totalScanned: 0 };

  const workerSet = new Set<string>();
  const events: TraceLaneEvent[] = [];
  let seq = 0;
  let totalScanned = 0;

  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    totalScanned += 1;
    // 快速字符串初筛，跳过高频流式增量行以保性能
    if (
      line.includes('"type":"message_update"') ||
      line.includes('"type":"tool_execution_update"') ||
      line.includes('"type":"message_start"')
    ) {
      continue;
    }
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = String(rec.type ?? "");
    const workerId = String(rec.workerId ?? "main");
    workerSet.add(workerId);
    const ts = Number(rec.ts ?? 0);

    if (type === "tool_execution_start") {
      const toolName = String(rec.toolName ?? rec.name ?? "tool");
      seq += 1;
      events.push({
        seq,
        ts,
        workerId,
        kind: "tool_call",
        toolName,
        summary: summarizeToolArgs(toolName, rec.args),
        detail: rec.args ? JSON.stringify(rec.args, null, 2).slice(0, 2400) : undefined,
      });
    } else if (type === "tool_execution_end") {
      const toolName = String(rec.toolName ?? rec.name ?? "tool");
      const rawText = extractResultText(rec.result);
      const cleaned = rawText
        .replace(/<\/?untrusted_tool_output[^>]*>/g, "")
        .trim();
      const firstLine = cleaned.split("\n").find((l) => l.trim().length > 0) ?? "(empty output)";
      seq += 1;
      events.push({
        seq,
        ts,
        workerId,
        kind: "tool_result",
        toolName,
        summary: firstLine.slice(0, 180),
        detail: cleaned.slice(0, 3500),
        isError: Boolean(rec.isError),
        durationMs: typeof rec.durationMs === "number" ? rec.durationMs : undefined,
      });
    } else if (type === "message_end" && rec.message && typeof rec.message === "object") {
      const msg = rec.message as Record<string, unknown>;
      if (msg.role !== "assistant") continue;
      const stopReason = String(msg.stopReason ?? "");
      if (stopReason === "error" || msg.errorMessage) {
        seq += 1;
        events.push({
          seq,
          ts,
          workerId,
          kind: "error",
          summary: String(msg.errorMessage ?? "Assistant turn error").slice(0, 200),
          isError: true,
        });
        continue;
      }
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      const textParts: string[] = [];
      for (const b of blocks) {
        if (b && typeof b === "object" && (b as { type?: string }).type === "text") {
          textParts.push(String((b as { text?: string }).text ?? ""));
        }
      }
      const joined = textParts.join("\n").trim();
      if (joined) {
        seq += 1;
        events.push({
          seq,
          ts,
          workerId,
          kind: "assistant",
          summary: joined.replace(/\s+/g, " ").slice(0, 180),
          detail: joined.slice(0, 3000),
        });
      }
    }
  }

  return {
    workers: Array.from(workerSet),
    events: events.slice(-limit),
    totalScanned,
  };
}

type TrajectoryResult = TargetDetail["trajectory"];
const trajectoryCache = new Map<string, { sig: string; data: TrajectoryResult }>();

function extractUserText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (b && typeof b === "object" && "text" in b ? String((b as { text: unknown }).text) : ""))
    .filter(Boolean)
    .join("\n");
}

/**
 * 全量结构化轨迹重组器（对标 DeepSeek Harness Turn/Step Ledger）：
 * - 扫描整份 `trace.jsonl`（按行快速跳过 `message_update` / `tool_execution_update` 流式噪声），
 * - 按 `workerId` 与 `toolCallId` 将 `userPrompt`、`thinking`、`assistantText`、`usage`、`durationMs`
 *   以及成对的 `tool_execution_start` + `tool_execution_end` 重组为结构化 `TrajectoryStep[]`；
 * - 内置 `mtimeMs:size` 轻量 LRU 缓存，大文件二次读取 < 1ms。
 */
export function reconstructTrajectory(tracePath: string): TrajectoryResult {
  const empty: TrajectoryResult = {
    workers: [],
    steps: [],
    totalDurationMs: 0,
    totalToolCalls: 0,
    totalErrors: 0,
  };
  if (!fs.existsSync(tracePath)) return empty;
  const st = fs.statSync(tracePath);
  const sig = `${st.mtimeMs}:${st.size}`;
  const cached = trajectoryCache.get(tracePath);
  if (cached && cached.sig === sig) return cached.data;

  // 若单文件极端大于 80MB 则回退尾部读取防 OOM，正常 50MB 以内全量无损扫描
  const rawText =
    st.size <= 80 * 1024 * 1024
      ? fs.readFileSync(tracePath, "utf-8")
      : readTailUtf8(tracePath, 16 * 1024 * 1024).text;

  const steps: TrajectoryStep[] = [];
  const pendingUserByWorker = new Map<string, string>();
  const lastStepByWorker = new Map<string, TrajectoryStep>();
  const toolCallById = new Map<string, TrajectoryToolCall>();
  const workerStats = new Map<
    string,
    { workerId: string; steps: number; toolCalls: number; errors: number; totalTokens: number }
  >();

  const ensureWorker = (wid: string) => {
    let w = workerStats.get(wid);
    if (!w) {
      w = { workerId: wid, steps: 0, toolCalls: 0, errors: 0, totalTokens: 0 };
      workerStats.set(wid, w);
    }
    return w;
  };

  let totalDurationMs = 0;
  let totalToolCalls = 0;
  let totalErrors = 0;

  for (const line of rawText.split("\n")) {
    if (
      !line ||
      line.includes('"type":"message_update"') ||
      line.includes('"type":"tool_execution_update"') ||
      line.includes('"type":"message_start"')
    ) {
      continue;
    }
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = String(rec.type ?? "");
    const workerId = String(rec.workerId ?? "main");
    const ts = Number(rec.ts ?? 0);

    if (type === "message_end" && rec.message && typeof rec.message === "object") {
      const msg = rec.message as Record<string, unknown>;
      if (msg.role === "user") {
        const text = extractUserText(msg.content).trim();
        if (text) pendingUserByWorker.set(workerId, text.slice(0, 6000));
        continue;
      }
      if (msg.role !== "assistant") continue;

      const blocks = Array.isArray(msg.content) ? msg.content : [];
      const thinkingParts: string[] = [];
      const textParts: string[] = [];
      const declaredCalls: TrajectoryToolCall[] = [];

      for (const b of blocks) {
        if (!b || typeof b !== "object") continue;
        const blk = b as Record<string, unknown>;
        if (blk.type === "thinking" && typeof blk.thinking === "string" && blk.thinking.trim()) {
          thinkingParts.push(blk.thinking.trim());
        } else if (blk.type === "text" && typeof blk.text === "string" && blk.text.trim()) {
          textParts.push(blk.text.trim());
        } else if (blk.type === "toolCall") {
          const callId = String(blk.id ?? `call-${steps.length}-${declaredCalls.length}`);
          const toolName = String(blk.name ?? "tool");
          const args = blk.arguments ?? {};
          const tc: TrajectoryToolCall = {
            callId,
            toolName,
            summary: summarizeToolArgs(toolName, args),
            args,
            isError: false,
            startTs: ts,
          };
          declaredCalls.push(tc);
          toolCallById.set(callId, tc);
        }
      }

      const rawUsage = msg.usage && typeof msg.usage === "object"
        ? (msg.usage as Record<string, unknown>)
        : undefined;
      const usage = rawUsage
        ? {
            input: Number(rawUsage.input ?? 0),
            output: Number(rawUsage.output ?? 0),
            cacheRead: Number(rawUsage.cacheRead ?? 0),
            cacheWrite: Number(rawUsage.cacheWrite ?? 0),
            reasoning: Number(rawUsage.reasoning ?? 0),
            totalTokens: Number(rawUsage.totalTokens ?? 0),
          }
        : undefined;

      const durationMs = typeof msg.durationMs === "number" ? msg.durationMs : undefined;
      const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : undefined;
      const errorMessage = typeof msg.errorMessage === "string" ? msg.errorMessage : undefined;

      const userPrompt = pendingUserByWorker.get(workerId);
      if (userPrompt) pendingUserByWorker.delete(workerId);

      const step: TrajectoryStep = {
        stepNo: steps.length + 1,
        workerId,
        ts,
        model: typeof msg.model === "string" ? msg.model : undefined,
        stopReason,
        durationMs,
        ...(userPrompt ? { userPrompt } : {}),
        ...(thinkingParts.length ? { thinking: thinkingParts.join("\n\n").slice(0, 8000) } : {}),
        ...(textParts.length ? { assistantText: textParts.join("\n\n").slice(0, 6000) } : {}),
        ...(errorMessage ? { errorMessage } : {}),
        ...(usage ? { usage } : {}),
        toolCalls: declaredCalls,
      };
      steps.push(step);
      lastStepByWorker.set(workerId, step);

      const ws = ensureWorker(workerId);
      ws.steps += 1;
      ws.toolCalls += declaredCalls.length;
      ws.totalTokens += usage?.totalTokens ?? 0;
      if (stopReason === "error" || errorMessage) {
        ws.errors += 1;
        totalErrors += 1;
      }
      if (durationMs) totalDurationMs += durationMs;
      totalToolCalls += declaredCalls.length;
    } else if (type === "tool_execution_start") {
      const callId = String(rec.toolCallId ?? "");
      const existing = callId ? toolCallById.get(callId) : undefined;
      if (existing) {
        existing.startTs = ts || existing.startTs;
        if (rec.args !== undefined) {
          existing.args = rec.args;
          existing.summary = summarizeToolArgs(existing.toolName, rec.args);
        }
      } else {
        const toolName = String(rec.toolName ?? rec.name ?? "tool");
        const tc: TrajectoryToolCall = {
          callId: callId || `orphan-${steps.length}-${totalToolCalls}`,
          toolName,
          summary: summarizeToolArgs(toolName, rec.args),
          args: rec.args ?? {},
          isError: false,
          startTs: ts,
        };
        const parent = lastStepByWorker.get(workerId);
        if (parent) {
          parent.toolCalls.push(tc);
        } else {
          const orphanStep: TrajectoryStep = {
            stepNo: steps.length + 1,
            workerId,
            ts,
            toolCalls: [tc],
          };
          steps.push(orphanStep);
          lastStepByWorker.set(workerId, orphanStep);
          ensureWorker(workerId).steps += 1;
        }
        if (callId) toolCallById.set(callId, tc);
        ensureWorker(workerId).toolCalls += 1;
        totalToolCalls += 1;
      }
    } else if (type === "tool_execution_end") {
      const callId = String(rec.toolCallId ?? "");
      const tc = callId ? toolCallById.get(callId) : undefined;
      if (!tc) continue;
      const rawOut = extractResultText(rec.result)
        .replace(/<\/?untrusted_tool_output[^>]*>/g, "")
        .trim();
      tc.output = rawOut.slice(0, 12000);
      tc.isError = Boolean(rec.isError);
      tc.endTs = ts;
      tc.durationMs = typeof rec.durationMs === "number" ? rec.durationMs : undefined;
      if (tc.durationMs) totalDurationMs += tc.durationMs;
      if (tc.isError) {
        ensureWorker(workerId).errors += 1;
        totalErrors += 1;
      }
    }
  }

  const data: TrajectoryResult = {
    workers: Array.from(workerStats.values()),
    steps,
    totalDurationMs,
    totalToolCalls,
    totalErrors,
  };

  if (trajectoryCache.size >= 8) {
    const oldest = trajectoryCache.keys().next().value;
    if (oldest) trajectoryCache.delete(oldest);
  }
  trajectoryCache.set(tracePath, { sig, data });
  return data;
}

export function readTargetTelemetry(proxyPath: string): TargetTelemetry {
  const empty: TargetTelemetry = {
    totalRequests: 0,
    errorRequests: 0,
    retries: 0,
    fallbacks: 0,
    promptTokens: 0,
    cachedTokens: 0,
    completionTokens: 0,
    cacheRatePct: 0,
    avgTtftMs: 0,
    p95TotalMs: 0,
    guards: {},
    byRole: [],
    byWorker: [],
    byModel: [],
    pulse: [],
    swarmSpans: [],
    recentCalls: [],
  };
  const { text } = readTailUtf8(proxyPath, MAX_PROXY_BYTES);
  if (!text) return empty;

  type Acc = {
    requests: number;
    errors: number;
    prompt: number;
    cached: number;
    completion: number;
    ttftSum: number;
    totalSum: number;
  };
  const roleMap = new Map<string, Acc>();
  const workerMap = new Map<string, Acc>();
  const modelMap = new Map<string, Acc>();
  const spanMap = new Map<
    string,
    {
      workerId: string;
      role: string;
      startTs: number;
      endTs: number;
      requests: number;
      errors: number;
      promptTokens: number;
      cachedTokens: number;
      hasConclude: boolean;
    }
  >();
  const pulse: CachePulsePoint[] = [];
  const totalDurations: number[] = [];
  const guards: Record<string, number> = {};
  const recentCalls: TargetTelemetry["recentCalls"] = [];

  let totalRequests = 0;
  let errorRequests = 0;
  let retries = 0;
  let fallbacks = 0;
  let promptTokens = 0;
  let cachedTokens = 0;
  let completionTokens = 0;
  let ttftSum = 0;

  const bump = (map: Map<string, Acc>, key: string, status: number, p: number, c: number, comp: number, ttft: number, tot: number) => {
    const cur = map.get(key) ?? { requests: 0, errors: 0, prompt: 0, cached: 0, completion: 0, ttftSum: 0, totalSum: 0 };
    cur.requests += 1;
    if (status === 0 || status >= 400) cur.errors += 1;
    cur.prompt += p;
    cur.cached += c;
    cur.completion += comp;
    cur.ttftSum += ttft;
    cur.totalSum += tot;
    map.set(key, cur);
  };

  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const status = Number(rec.status ?? 0);
    const p = Number(rec.prompt_tokens ?? 0);
    const c = Number(rec.cached_tokens ?? 0);
    const comp = Number(rec.completion_tokens ?? 0);
    const ttft = Number(rec.ttft_ms ?? 0);
    const tot = Number(rec.total_ms ?? 0);
    const role = String(rec.role ?? "executor");
    const workerId = String(rec.workerId ?? "unknown");
    const model = String(rec.model ?? "unknown");

    totalRequests += 1;
    if (status === 0 || status >= 400 || rec.error) errorRequests += 1;
    retries += Number(rec.retries ?? 0);
    if (rec.fallback) fallbacks += 1;
    promptTokens += p;
    cachedTokens += c;
    completionTokens += comp;
    ttftSum += ttft;
    if (tot > 0) totalDurations.push(tot);

    if (Array.isArray(rec.guards)) {
      for (const g of rec.guards) {
        const gk = String(g);
        guards[gk] = (guards[gk] ?? 0) + 1;
      }
    }

    bump(roleMap, role, status, p, c, comp, ttft, tot);
    bump(workerMap, workerId, status, p, c, comp, ttft, tot);
    bump(modelMap, model, status, p, c, comp, ttft, tot);

    const ts = Number(rec.ts ?? 0);
    const isErr = status === 0 || status >= 400 || Boolean(rec.error);
    pulse.push({
      seq: totalRequests,
      ts,
      workerId,
      role,
      uncachedTokens: Math.max(0, p - c),
      cachedTokens: c,
      completionTokens: comp,
      cacheRatePct: p > 0 ? Number(((c / p) * 100).toFixed(1)) : 0,
      totalMs: tot,
      isError: isErr,
    });

    const spanKey = workerId;
    const prevSpan = spanMap.get(spanKey);
    if (!prevSpan) {
      spanMap.set(spanKey, {
        workerId,
        role,
        startTs: ts,
        endTs: ts + Math.max(tot, 1000),
        requests: 1,
        errors: isErr ? 1 : 0,
        promptTokens: p,
        cachedTokens: c,
        hasConclude: role === "conclude",
      });
    } else {
      if (ts > 0 && (prevSpan.startTs === 0 || ts < prevSpan.startTs)) prevSpan.startTs = ts;
      if (ts + tot > prevSpan.endTs) prevSpan.endTs = ts + tot;
      prevSpan.requests += 1;
      if (isErr) prevSpan.errors += 1;
      prevSpan.promptTokens += p;
      prevSpan.cachedTokens += c;
      if (role === "conclude") prevSpan.hasConclude = true;
      if (role === "sniper" || role === "advisor" || role === "reasoner") prevSpan.role = role;
    }

    recentCalls.push({
      ts,
      workerId,
      role,
      model,
      status,
      promptTokens: p,
      cachedTokens: c,
      completionTokens: comp,
      ttftMs: ttft,
      totalMs: tot,
      guards: Array.isArray(rec.guards) ? rec.guards.map(String) : undefined,
      error: typeof rec.error === "string" ? rec.error : undefined,
    });
  }

  const swarmSpans: SwarmLaneSpan[] = Array.from(spanMap.values())
    .sort((a, b) => a.startTs - b.startTs)
    .map((s) => ({
      ...s,
      cacheRatePct:
        s.promptTokens > 0 ? Number(((s.cachedTokens / s.promptTokens) * 100).toFixed(1)) : 0,
    }));

  const toRows = (map: Map<string, Acc>): TelemetryByKey[] =>
    Array.from(map.entries())
      .map(([key, a]) => ({
        key,
        requests: a.requests,
        errors: a.errors,
        promptTokens: a.prompt,
        cachedTokens: a.cached,
        completionTokens: a.completion,
        cacheRatePct: a.prompt > 0 ? Number(((a.cached / a.prompt) * 100).toFixed(1)) : 0,
        avgTtftMs: a.requests > 0 ? Math.round(a.ttftSum / a.requests) : 0,
        avgTotalMs: a.requests > 0 ? Math.round(a.totalSum / a.requests) : 0,
      }))
      .sort((a, b) => b.promptTokens - a.promptTokens);

  totalDurations.sort((a, b) => a - b);
  const p95Idx = Math.min(totalDurations.length - 1, Math.floor(totalDurations.length * 0.95));

  return {
    totalRequests,
    errorRequests,
    retries,
    fallbacks,
    promptTokens,
    cachedTokens,
    completionTokens,
    cacheRatePct: promptTokens > 0 ? Number(((cachedTokens / promptTokens) * 100).toFixed(1)) : 0,
    avgTtftMs: totalRequests > 0 ? Math.round(ttftSum / totalRequests) : 0,
    p95TotalMs: totalDurations.length > 0 ? Math.round(totalDurations[p95Idx]) : 0,
    guards,
    byRole: toRows(roleMap),
    byWorker: toRows(workerMap),
    byModel: toRows(modelMap),
    pulse: pulse.slice(-160),
    swarmSpans,
    recentCalls: recentCalls.slice(-80).reverse(),
  };
}

function listTargetArtifacts(targetDir: string, pocs: string[]): ArtifactEntry[] {
  const items: ArtifactEntry[] = [];
  const seen = new Set<string>();

  const pushFile = (fullPath: string, category: ArtifactEntry["category"]) => {
    try {
      const st = fs.statSync(fullPath);
      if (!st.isFile()) return;
      const rel = path.relative(targetDir, fullPath).replace(/\\/g, "/");
      if (rel.startsWith("..") || seen.has(rel)) return;
      seen.add(rel);
      items.push({ relPath: rel, category, sizeBytes: st.size, mtimeMs: st.mtimeMs });
    } catch {
      // Ignore missing file
    }
  };

  for (const poc of pocs) {
    const resolved = path.isAbsolute(poc) ? poc : path.resolve(targetDir, poc);
    if (resolved.startsWith(path.resolve(targetDir) + path.sep)) {
      pushFile(resolved, "poc");
    }
  }

  const walkShallow = (subDir: string, category: ArtifactEntry["category"], depth = 2) => {
    const abs = path.join(targetDir, subDir);
    if (!fs.existsSync(abs)) return;
    const visit = (dir: string, d: number) => {
      if (d < 0 || items.length >= 120) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith(".")) continue;
        const full = path.join(dir, e.name);
        if (e.isFile()) {
          if (e.name === "stderr.log") {
            pushFile(full, "stderr");
          } else if (
            category !== "worker_script" ||
            /\.(?:py|sh|js|ts|c|go|txt|log|md)$/i.test(e.name)
          ) {
            pushFile(full, category);
          }
        } else if (e.isDirectory() && d > 0) {
          visit(full, d - 1);
        }
      }
    };
    visit(abs, depth);
  };

  walkShallow("artifacts", "artifact", 2);
  walkShallow("ro", "ro", 2);
  walkShallow("workers", "worker_script", 1);

  return items.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 100);
}

export function getTargetDetail(runsDir: string, runId: string, code: string): TargetDetail {
  const runDir = assertSafeSubpath(runsDir, runId);
  const targetDir = assertSafeSubpath(runDir, code);
  if (!fs.existsSync(targetDir)) {
    throw new Error(`Target not found: ${runId}/${code}`);
  }

  const live = readJsonSafe<RawLiveStatus>(path.join(runDir, "live_status.json"));
  const liveEntry = live?.summaries?.find((s) => s.unique_code === code);
  const summary = buildTargetSummary(runDir, code, liveEntry, live?.mode);
  const assets = normalizeAssets(
    code,
    readJsonSafe<Record<string, unknown>>(path.join(targetDir, "assets.json")),
  );
  const pinwhy = replayPinwhyEvents(path.join(targetDir, ".pinwhy", "events.jsonl"));
  const telemetry = readTargetTelemetry(path.join(targetDir, "llm_proxy.jsonl"));
  const lanes = readTargetLanes(path.join(targetDir, "trace.jsonl"), 260);
  const trajectory = reconstructTrajectory(path.join(targetDir, "trace.jsonl"));
  const artifacts = listTargetArtifacts(targetDir, assets.pocs);
  const runEvents = readRunEvents(runDir, 400).filter((e) => e.scope === code);
  const activity=summary.mode==='mission'?readMissionActivity(path.join(runDir,'events.jsonl'),code):undefined;

  // Mission 单一事实源：读取 Engine 原生生成的 report.md 与 mission_result.json（如存在）
  let nativeReport: string | undefined;
  const nativeReportPath = path.join(targetDir, "report.md");
  if (fs.existsSync(nativeReportPath)) {
    try {
      const st = fs.statSync(nativeReportPath);
      if (st.isFile() && st.size > 0) {
        const fd = fs.openSync(nativeReportPath, "r");
        try {
          const readLen = Math.min(st.size, MAX_PREVIEW_BYTES);
          const buf = Buffer.allocUnsafe(readLen);
          fs.readSync(fd, buf, 0, readLen, 0);
          nativeReport = buf.toString("utf-8");
        } finally {
          fs.closeSync(fd);
        }
      }
    } catch {
      // Ignore unreadable native report
    }
  }

  let missionResult: MissionResultSummary | undefined;
  const rawMission = readJsonSafe<RawMissionResult>(path.join(targetDir, "mission_result.json"));
  if (rawMission) {
    const verifiedFindings: MissionFindingDetail[] = (rawMission.verifiedFindings ?? []).map(
      (f, idx) => ({
        id: String(f.id ?? `finding-${idx + 1}`),
        title: String(f.title ?? "Verified Finding"),
        severity: f.severity ?? "medium",
        target: f.target,
        summary: String(f.summary ?? ""),
        evidencePath: f.evidencePath ?? f.evidence_artifact,
        reproducer: f.reproducer,
        source: f.source,
        ts: f.ts,
      }),
    );
    const unverifiedLeads = (rawMission.unverifiedLeads ?? []).map((lead) =>
      typeof lead === "string"
        ? { title: lead }
        : { title: String(lead?.title ?? "Unverified Lead"), detail: lead?.detail ?? lead?.summary },
    );
    missionResult = {
      missionId: String(rawMission.missionId ?? code),
      goal: String(rawMission.goal ?? summary.name),
      domain: String(rawMission.domain ?? summary.domain),
      assessmentOutcome: String(
        rawMission.assessmentOutcome ?? summary.mission_outcome ?? "unknown",
      ),
      terminationReason: rawMission.terminationReason,
      releaseStatus: rawMission.releaseStatus,
      elapsedSec: Number(rawMission.elapsedSec ?? summary.elapsed_sec ?? 0),
      verifiedFindings,
      unverifiedLeads,
    };
  }

  return {
    runId,
    summary,
    assets,
    pinwhy,
    telemetry,
    lanes,
    trajectory,
    artifacts,
    runEvents,
    activity,
    ...(nativeReport ? { nativeReport } : {}),
    ...(missionResult ? { missionResult } : {}),
  };
}

export function readTargetFilePreview(
  runsDir: string,
  runId: string,
  code: string,
  rawFilePath: string,
): { relPath: string; content: string; truncated: boolean; sizeBytes: number } {
  const targetDir = assertSafeSubpath(runsDir, runId, code);
  let candidate: string;
  if (path.isAbsolute(rawFilePath)) {
    // 兼容 Pinwhy evidence 里记录的绝对路径：仅允许落在当前 targetDir 内
    const resolved = path.resolve(rawFilePath);
    if (!resolved.startsWith(targetDir + path.sep)) {
      throw new Error("Path outside target directory blocked");
    }
    candidate = assertSafeSubpath(targetDir, path.relative(targetDir, resolved));
  } else {
    candidate = assertSafeSubpath(targetDir, rawFilePath);
  }

  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
    throw new Error("File not found");
  }
  const st = fs.statSync(candidate);
  const fd = fs.openSync(candidate, "r");
  try {
    const readLen = Math.min(st.size, MAX_PREVIEW_BYTES);
    const buf = Buffer.allocUnsafe(readLen);
    fs.readSync(fd, buf, 0, readLen, 0);
    return {
      relPath: path.relative(targetDir, candidate).replace(/\\/g, "/"),
      content: buf.toString("utf-8"),
      truncated: st.size > MAX_PREVIEW_BYTES,
      sizeBytes: st.size,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function missionReportPath(runDir: string, targets: TargetSummary[]): string | undefined {
  const files = [...targets.map(t => assertSafeSubpath(runDir, t.unique_code, "report.md")), assertSafeSubpath(runDir, "summary.md")];
  return files.find(file => {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    return stat?.isFile() && stat.size > 0;
  });
}

export function generateRunMarkdownReport(runsDir: string, runId: string): string {
  const runDir = assertSafeSubpath(runsDir, runId);
  const detail = getRunDetail(runsDir, runId);

  // 单一事实源：Mission 模式优先直接返回 MissionRunner 原生生成的 report.md（或 summary.md），绝不拼装假 Benchmark 成绩单
  if (detail.mode === "mission") {
    const file = missionReportPath(runDir, detail.targets);
    if (!file) throw new Error("任务报告尚未生成");
    return fs.readFileSync(file, "utf-8");
  }

  const lines: string[] = [
    `# Fruit Studio Assessment Report — ${detail.runId}`,
    "",
    `- **Status**: ${detail.status}${detail.model ? ` | **Model**: \`${detail.model}\`` : ""}${detail.profile ? ` | **Profile**: \`${detail.profile}\`` : ""}`,
    `- **Updated**: ${detail.updatedAt}`,
    `- **Deliverables**: ${detail.flagsCaptured}/${detail.flagsTotal} (**${detail.scorePct}%**) · ${detail.targetsSolved}/${detail.targetsTotal} targets completed`,
    `- **LLM Telemetry**: ${(detail.promptTokens / 1e6).toFixed(2)}M prompt tokens (**${detail.cacheHitRatePct}% KV-Cache hit**) · ${(detail.completionTokens / 1e6).toFixed(2)}M completion`,
    "",
    "## Domain Breakdown",
    "",
    "| Domain | Completed | Deliverables | Rate |",
    "| :--- | :---: | :---: | ---: |",
  ];
  for (const d of detail.domainBreakdown) {
    const pct = d.flagsTotal > 0 ? ((d.flagsCaptured / d.flagsTotal) * 100).toFixed(1) : "0.0";
    lines.push(`| ${d.domain} | ${d.solved}/${d.total} | ${d.flagsCaptured}/${d.flagsTotal} | ${pct}% |`);
  }
  lines.push(
    "",
    "## Target Results",
    "",
    "| Target | Domain | Progress | Elapsed (s) | Prompt Tok | Cache % | Failure Tags |",
    "| :--- | :--- | :---: | ---: | ---: | ---: | :--- |",
  );
  for (const t of detail.targets) {
    const cPct = t.prompt_tokens > 0 ? Math.round((t.cached_tokens / t.prompt_tokens) * 100) : 0;
    lines.push(
      `| ${t.unique_code} | ${t.domain} | ${t.accepted_flags}/${t.flag_count} | ${t.elapsed_sec} | ${t.prompt_tokens.toLocaleString()} | ${cPct}% | ${t.failure_tags.join(", ") || "-"} |`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/**
 * 聚合跨任务仪表盘数据（全局 KPI、Token 堆叠柱状图、模型统计、活动流与战果/发现列表）。
 */
export function buildDashboardData(runsDir: string, filterRunId?: string, benchmarkOnly = false): DashboardData {
  // 仅在同一请求内复用目录扫描结果，避免在聚合过程中读取到两个不同版本。
  const targetsByRun = new Map<string,TargetSummary[]>();
  const runs = listRuns(runsDir,targetsByRun);
  const allRuns = benchmarkOnly ? runs.filter(r => r.mode !== "mission") : runs;
  const selectedRuns = filterRunId
    ? allRuns.filter((r) => r.runId === filterRunId)
    : allRuns;

  const now = Date.now();
  let activeRunsCount = 0;
  let totalTargetsCount = 0;
  let solvedTargetsCount = 0;
  let totalFlagsCaptured = 0;
  let totalFlagsCount = 0;
  let totalAssetNodes = 0;
  let totalCredentials = 0;
  let totalPivots = 0;
  let totalPromptTokens = 0;
  let totalCachedTokens = 0;
  let totalCompletionTokens = 0;

  const modelMap = new Map<
    string,
    { runs: number; prompt: number; cached: number; completion: number }
  >();
  const tokenChart: DashboardTokenBucket[] = [];
  const recentActivity: RunEventItem[] = [];
  const recentFindings: GlobalFindingItem[] = [];
  const missionFindings: GlobalFindingItem[] = [];

  for (const r of selectedRuns) {
    if (r.status === "running" && now - Date.parse(r.updatedAt) < 30 * 60 * 1000) {
      activeRunsCount += 1;
    }
    totalTargetsCount += r.targetsTotal;
    solvedTargetsCount += r.targetsSolved;
    // 严格隔离 Benchmark 计分与 Mission 任务：仅 Benchmark 批次计入 Flag 验收聚合，杜绝跨模式口径污染
    if (r.mode !== "mission") {
      totalFlagsCaptured += r.flagsCaptured;
      totalFlagsCount += r.flagsTotal;
    }
    totalPromptTokens += r.promptTokens;
    totalCachedTokens += r.cachedTokens;
    totalCompletionTokens += r.completionTokens;

    const modelKey = r.model || "unknown";
    const mAcc = modelMap.get(modelKey) ?? { runs: 0, prompt: 0, cached: 0, completion: 0 };
    mAcc.runs += 1;
    mAcc.prompt += r.promptTokens;
    mAcc.cached += r.cachedTokens;
    mAcc.completion += r.completionTokens;
    modelMap.set(modelKey, mAcc);

    if (r.promptTokens + r.completionTokens > 0) {
      const uncachedInput = Math.max(0, r.promptTokens - r.cachedTokens);
      // 保留末尾关键区分段（如 slot2 / slot3 / qwen），避免柱状图 X 轴多条批次撞名
      const shortLabel =
        r.runId.length <= 14
          ? r.runId
          : `${r.runId.slice(0, 7)}…${r.runId.slice(-6)}`;
      tokenChart.push({
        label: shortLabel,
        runId: r.runId,
        model: modelKey,
        uncachedInput,
        cachedRead: r.cachedTokens,
        output: r.completionTokens,
        total: r.promptTokens + r.completionTokens,
        cacheRatePct: r.cacheHitRatePct,
      });
    }

    const runDir = assertSafeSubpath(runsDir, r.runId);
    for (const ev of readRunEvents(runDir, 40)) {
      recentActivity.push({ ...ev, runId: r.runId });
    }

    for (const t of targetsByRun.get(r.runId)!) {
      totalCredentials += t.credentials_count ?? 0;
      totalAssetNodes += (t.internal_hosts_count ?? 0) + 1;
      // 人工复核按任务完整读取，不能被首页最近活动的条数限制截断。
      if (t.mode === "mission") {
        const result = readJsonSafe<RawMissionResult>(path.join(runDir, t.unique_code, "mission_result.json"));
        // 旧报告可能缺少 ID。同前缀的不同发现不能共用一份人工复核，唯一的旧键保持兼容。
        const rows = (result?.verifiedFindings ?? []).filter(f => f?.title);
        const keys = rows.map(f => f.id || f.title!.slice(0,24));
        const counts = new Map<string,number>();
        for(const key of keys) counts.set(key,(counts.get(key)??0)+1);
        for (const [index,mf] of rows.entries()) {
          if (!mf.title) continue;
          const key = keys[index];
          const item: GlobalFindingItem = {
            id: counts.get(key)===1 ? `mission-finding-${r.runId}-${t.unique_code}-${key}` : `mission-entry-${JSON.stringify([r.runId,t.unique_code,mf.title,mf.source,index])}`,
            runId: r.runId, targetCode: t.unique_code, domain: t.domain,
            kind: "milestone", severity: mf.severity ?? "info", title: mf.title,
            summary: mf.summary || mf.target || "", source: mf.source || "mission",
            ts: mf.ts || t.updated_at || Date.parse(r.updatedAt),
          };
          missionFindings.push(item);
          recentFindings.push(item);
        }
      } else if (recentFindings.length < 180) {
        const assetsRaw = readJsonSafe<Record<string, unknown>>(path.join(runDir, t.unique_code, "assets.json"));
        const assets = normalizeAssets(t.unique_code, assetsRaw);
        totalPivots += assets.pivots.length;
        for (const f of assets.flags) {
          if (f.status !== "accepted") continue;
          recentFindings.push({
            id: `flag-${r.runId}-${t.unique_code}-${f.ts}`,
            runId: r.runId,
            targetCode: t.unique_code,
            domain: t.domain,
            kind: "flag",
            severity: "info",
            title: `交付验证通过 · ${t.unique_code}`,
            summary: f.flag_value,
            source: f.source,
            ts: f.ts || t.updated_at || Date.parse(r.updatedAt),
          });
        }

        for (const p of assets.pivots) {
          recentFindings.push({
            id: `pivot-${r.runId}-${t.unique_code}-${p.host}`,
            runId: r.runId,
            targetCode: t.unique_code,
            domain: t.domain,
            kind: "pivot",
            severity: p.access === "root" ? "critical" : "high",
            title: `内网立足点 ${p.host} [${p.access}]`,
            summary: p.note || p.via || "已建立横向跳板",
            source: p.pty_session ? `pty:${p.pty_session}` : "pivot",
            ts: p.ts || t.updated_at || Date.parse(r.updatedAt),
          });
        }

        for (const ms of assets.milestones.slice(-3)) {
          recentFindings.push({
            id: `ms-${r.runId}-${t.unique_code}-${ms.ts}-${ms.kind}`,
            runId: r.runId,
            targetCode: t.unique_code,
            domain: t.domain,
            kind: "milestone",
            severity: ms.kind === "rce_or_shell" || ms.kind === "flag_file" ? "high" : "medium",
            title: `${ms.kind} · ${t.unique_code}`,
            summary: ms.summary,
            source: ms.source,
            ts: ms.ts || t.updated_at || Date.parse(r.updatedAt),
          });
        }
      }
    }
  }

  recentActivity.sort((a, b) => b.ts - a.ts);
  recentFindings.sort((a, b) => b.ts - a.ts);

  const models = Array.from(modelMap.entries())
    .map(([model, a]) => ({
      model,
      runs: a.runs,
      promptTokens: a.prompt,
      cachedTokens: a.cached,
      completionTokens: a.completion,
      cacheRatePct: a.prompt > 0 ? Number(((a.cached / a.prompt) * 100).toFixed(1)) : 0,
    }))
    .sort((a, b) => b.promptTokens - a.promptTokens);

  return {
    activeRunsCount,
    totalRunsCount: allRuns.length,
    totalTargetsCount,
    solvedTargetsCount,
    totalFlagsCaptured,
    totalFlagsCount,
    totalAssetNodes,
    totalCredentials,
    totalPivots,
    totalPromptTokens,
    totalCachedTokens,
    totalCompletionTokens,
    overallCacheRatePct:
      totalPromptTokens > 0
        ? Number(((totalCachedTokens / totalPromptTokens) * 100).toFixed(1))
        : 0,
    models,
    tokenChart: tokenChart.slice(0, 10).reverse(),
    recentActivity: recentActivity.slice(0, 60),
    recentFindings: recentFindings.slice(0, 120),
    missionFindings: missionFindings.sort((a, b) => b.ts - a.ts),
    runs: allRuns,
  };
}

/**
 * 跨目标资产聚合视图（默认按指定 runId 或最新主批次聚合，避免多批次叠加过慢）。
 */
export function buildGlobalAssets(runsDir: string, runId?: string): GlobalAssetsData {
  const allRuns = listRuns(runsDir);
  const pickedRunId =
    runId && allRuns.some((r) => r.runId === runId)
      ? runId
      : (allRuns.find((r) => r.targetsTotal >= 5)?.runId ?? allRuns[0]?.runId ?? "");

  const out: GlobalAssetsData = {
    runId: pickedRunId,
    counts: { targets: 0, pivots: 0, internalHosts: 0, credentials: 0, endpoints: 0, pocs: 0 },
    targets: [],
    pivots: [],
    internalHosts: [],
    credentials: [],
    endpoints: [],
    pocs: [],
  };
  if (!pickedRunId) return out;

  const runDir = assertSafeSubpath(runsDir, pickedRunId);
  const { targets } = buildRunOverview(runsDir, pickedRunId);
  for (const t of targets) {
    const assets = normalizeAssets(
      t.unique_code,
      readJsonSafe<Record<string, unknown>>(path.join(runDir, t.unique_code, "assets.json")),
    );
    for (const ta of assets.targets.filter((x) => x.active)) {
      const svc = assets.services.find((s) => s.target_alias === ta.alias && s.epoch === ta.epoch);
      out.targets.push({
        runId: pickedRunId,
        targetCode: t.unique_code,
        domain: t.domain,
        alias: ta.alias,
        addr: ta.addr,
        active: ta.active,
        fingerprint: svc?.fingerprint,
      });
    }
    for (const p of assets.pivots) {
      out.pivots.push({ runId: pickedRunId, targetCode: t.unique_code, ...p });
    }
    for (const h of assets.internal_hosts) {
      out.internalHosts.push({ runId: pickedRunId, targetCode: t.unique_code, ...h });
    }
    for (const c of assets.credentials) {
      out.credentials.push({ runId: pickedRunId, targetCode: t.unique_code, ...c });
    }
    for (const ep of assets.endpoints.slice(0, 12)) {
      out.endpoints.push({ runId: pickedRunId, targetCode: t.unique_code, ...ep });
    }
    for (const poc of assets.pocs) {
      out.pocs.push({ runId: pickedRunId, targetCode: t.unique_code, path: poc });
    }
  }

  out.counts = {
    targets: out.targets.length,
    pivots: out.pivots.length,
    internalHosts: out.internalHosts.length,
    credentials: out.credentials.length,
    endpoints: out.endpoints.length,
    pocs: out.pocs.length,
  };
  return out;
}

/**
 * 只读读取 Fruit 仓库中的 `src/skills/*.md` 攻防方法论与 `config/profiles.yaml` 档位配置。
 */
export function readSystemConfig(runsDir: string): SystemConfigData {
  const fruitRoot = path.resolve(runsDir, "..");
  const skillsDir = path.join(fruitRoot, "src", "skills");
  const profilesPath = path.join(fruitRoot, "config", "profiles.yaml");
  const skills: SkillCardItem[] = [];

  if (fs.existsSync(skillsDir) && fs.statSync(skillsDir).isDirectory()) {
    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const full = path.join(skillsDir, entry.name);
      const buf = fs.readFileSync(full);
      skills.push({
        name: entry.name.replace(/\.md$/, ""),
        fileName: entry.name,
        bytes: buf.byteLength,
        limitBytes: 1536,
        content: buf.toString("utf-8"),
      });
    }
    skills.sort((a, b) => a.name.localeCompare(b.name));
  }

  let profilesYaml: string | null = null;
  if (fs.existsSync(profilesPath) && fs.statSync(profilesPath).isFile()) {
    profilesYaml = fs.readFileSync(profilesPath, "utf-8");
  }

  return {
    fruitRoot: skills.length > 0 || profilesYaml ? fruitRoot : null,
    skills,
    profilesYaml,
  };
}

/**
 * 双批次 A/B Diff 对比：按 unique_code 对齐两个批次，自动归类新增修复、发生回归、进步/退步与耗时代价差异。
 */
export function buildRunDiff(runsDir: string, baseRunId: string, headRunId: string): RunDiffData {
  const base = buildRunOverview(runsDir, baseRunId);
  const head = buildRunOverview(runsDir, headRunId);
  const baseMap = new Map(base.targets.map((t) => [t.unique_code, t]));
  const headMap = new Map(head.targets.map((t) => [t.unique_code, t]));
  const allCodes = Array.from(new Set([...baseMap.keys(), ...headMap.keys()])).sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true }),
  );

  const isSolved = (t: TargetSummary | null) =>
    Boolean(t && t.flag_count > 0 && t.accepted_flags >= t.flag_count);
  const cachePct = (t: TargetSummary | null) =>
    t && t.prompt_tokens > 0 ? Math.round((t.cached_tokens / t.prompt_tokens) * 100) : 0;

  let commonTargets = 0;
  let fixedCount = 0;
  let regressedCount = 0;
  let improvedCount = 0;
  let degradedCount = 0;
  let bothSolvedCount = 0;
  let bothUnsolvedCount = 0;
  let baseOnlyCount = 0;
  let headOnlyCount = 0;

  const rows: RunDiffRow[] = [];

  for (const code of allCodes) {
    const b = baseMap.get(code) ?? null;
    const h = headMap.get(code) ?? null;
    let category: DiffCategory;

    if (b && h) {
      commonTargets += 1;
      const bSolved = isSolved(b);
      const hSolved = isSolved(h);
      if (!bSolved && hSolved) {
        category = "fixed";
        fixedCount += 1;
      } else if (bSolved && !hSolved) {
        category = "regressed";
        regressedCount += 1;
      } else if (h.accepted_flags > b.accepted_flags) {
        category = "improved";
        improvedCount += 1;
      } else if (h.accepted_flags < b.accepted_flags) {
        category = "degraded";
        degradedCount += 1;
      } else if (bSolved && hSolved) {
        category = "same_solved";
        bothSolvedCount += 1;
      } else {
        category = "same_unsolved";
        bothUnsolvedCount += 1;
      }
    } else if (b) {
      category = "base_only";
      baseOnlyCount += 1;
    } else {
      category = "head_only";
      headOnlyCount += 1;
    }

    rows.push({
      unique_code: code,
      domain: h?.domain ?? b?.domain ?? "web",
      category,
      base: b,
      head: h,
      deltaFlags: (h?.accepted_flags ?? 0) - (b?.accepted_flags ?? 0),
      deltaElapsedSec: Math.round((h?.elapsed_sec ?? 0) - (b?.elapsed_sec ?? 0)),
      deltaTokens:
        (h ? h.prompt_tokens + h.completion_tokens : 0) -
        (b ? b.prompt_tokens + b.completion_tokens : 0),
      deltaCachePct: cachePct(h) - cachePct(b),
    });
  }

  const priority: Record<DiffCategory, number> = {
    regressed: 0,
    degraded: 1,
    fixed: 2,
    improved: 3,
    same_unsolved: 4,
    same_solved: 5,
    head_only: 6,
    base_only: 7,
  };
  rows.sort(
    (a, b) =>
      priority[a.category] - priority[b.category] ||
      a.unique_code.localeCompare(b.unique_code, undefined, { numeric: true }),
  );

  return {
    baseRun: base.overview,
    headRun: head.overview,
    summary: {
      commonTargets,
      fixedCount,
      regressedCount,
      improvedCount,
      degradedCount,
      bothSolvedCount,
      bothUnsolvedCount,
      baseOnlyCount,
      headOnlyCount,
      deltaFlags: head.overview.flagsCaptured - base.overview.flagsCaptured,
      deltaScorePct: Number((head.overview.scorePct - base.overview.scorePct).toFixed(1)),
      deltaCacheRatePct: Number(
        (head.overview.cacheHitRatePct - base.overview.cacheHitRatePct).toFixed(1),
      ),
      deltaPromptTokens: head.overview.promptTokens - base.overview.promptTokens,
    },
    rows,
  };
}

const TRIAGE_LABELS: Record<TriageReason, string> = {
  LOOP_STUCK: "探索循环 / 重复卡死",
  WAF_BLOCKED: "WAF / 强拦截阻断",
  GUARD_TRIP: "流式 Guard 异常熔断",
  VERIFIER_DOWNGRADE: "证据不足被门禁降级",
  TOOL_ERROR: "高频工具 / 模型调用报错",
  PARTIAL_PROGRESS: "多旗题部分推进未收口",
  NO_MILESTONE: "全程无有效突破里程碑",
  OTHER: "其他未完成原因",
};

/**
 * 失败根因聚类与自动诊断（只读提纯每道未满分题的关键转折点，加速策略迭代）。
 */
export function buildRunTriage(runsDir: string, runId: string): RunTriageData {
  const runDir = assertSafeSubpath(runsDir, runId);
  const { targets } = buildRunOverview(runsDir, runId);
  const items: TriageTargetItem[] = [];
  let partialCount = 0;

  for (const t of targets) {
    const solved = t.flag_count > 0 && t.accepted_flags >= t.flag_count;
    if (solved) continue;
    if (t.accepted_flags > 0) partialCount += 1;

    const targetDir = path.join(runDir, t.unique_code);
    const pinwhy = replayPinwhyEvents(path.join(targetDir, ".pinwhy", "events.jsonl"));
    const telemetry = readTargetTelemetry(path.join(targetDir, "llm_proxy.jsonl"));
    const guardTotal = Object.values(telemetry.guards).reduce((a, b) => a + b, 0);
    const cacheRatePct =
      telemetry.cacheRatePct ||
      (t.prompt_tokens > 0 ? Math.round((t.cached_tokens / t.prompt_tokens) * 100) : 0);

    const tagSet = new Set(t.failure_tags.map((x) => x.toUpperCase()));
    let primaryReason: TriageReason = "OTHER";
    if (tagSet.has("LOOP_STUCK") || tagSet.has("DOOM_LOOP")) {
      primaryReason = "LOOP_STUCK";
    } else if (tagSet.has("WAF_BLOCKED") || tagSet.has("WAF_LOOP")) {
      primaryReason = "WAF_BLOCKED";
    } else if (guardTotal >= 2) {
      primaryReason = "GUARD_TRIP";
    } else if (t.accepted_flags > 0) {
      primaryReason = "PARTIAL_PROGRESS";
    } else if (pinwhy.counts.downgraded >= 3) {
      primaryReason = "VERIFIER_DOWNGRADE";
    } else if (telemetry.errorRequests >= 3) {
      primaryReason = "TOOL_ERROR";
    } else if (tagSet.has("NO_MILESTONE") || pinwhy.counts.facts <= 3) {
      primaryReason = "NO_MILESTONE";
    }

    const turningPoints: string[] = [];
    const lastReasonCp =
      pinwhy.checkpoints.find((c) => c.trigger === "reason" || c.trigger?.includes("reason")) ??
      pinwhy.checkpoints[0];
    if (lastReasonCp?.summary) {
      turningPoints.push(`最后决策：${lastReasonCp.summary.replace(/\s+/g, " ").slice(0, 150)}`);
    }

    const downgradedNodes = pinwhy.nodes.filter((n) => n.downgraded);
    if (downgradedNodes.length > 0) {
      const sample = downgradedNodes
        .slice(0, 2)
        .map((n) => `${n.id}「${n.title.slice(0, 42)}」`)
        .join("、");
      turningPoints.push(`VerifierGate 降级 ${downgradedNodes.length} 项：${sample}`);
    }

    if (guardTotal > 0) {
      const topGuards = Object.entries(telemetry.guards)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([k, v]) => `${k}×${v}`)
        .join("，");
      turningPoints.push(`流式 Guard 熔断：${topGuards}`);
    }

    if (telemetry.errorRequests > 0) {
      const lastErr = telemetry.recentCalls.find(
        (c) => c.status === 0 || c.status >= 400 || c.error,
      );
      turningPoints.push(
        `模型调用异常 ${telemetry.errorRequests} 次${lastErr?.error ? `（最近：${lastErr.error.slice(0, 90)}）` : ""}`,
      );
    }

    if (turningPoints.length < 3 && t.failure_tags.length > 0) {
      turningPoints.push(`系统诊断标签：${t.failure_tags.join(" · ")}`);
    }
    if (turningPoints.length === 0) {
      turningPoints.push(
        `累计 ${telemetry.totalRequests} 次模型请求，已沉淀 ${pinwhy.counts.facts} 条事实 / ${pinwhy.counts.hypotheses} 条待验证假设`,
      );
    }

    items.push({
      unique_code: t.unique_code,
      domain: t.domain,
      accepted_flags: t.accepted_flags,
      flag_count: t.flag_count,
      elapsed_sec: t.elapsed_sec,
      prompt_tokens: t.prompt_tokens,
      cache_rate_pct: cacheRatePct,
      primaryReason,
      primaryLabel: TRIAGE_LABELS[primaryReason],
      failureTags: t.failure_tags,
      downgradedCount: pinwhy.counts.downgraded,
      errorRequests: telemetry.errorRequests,
      guardTotal,
      lastCheckpoint: lastReasonCp?.summary,
      turningPoints: turningPoints.slice(0, 3),
    });
  }

  const clusterMap = new Map<TriageReason, string[]>();
  for (const it of items) {
    const arr = clusterMap.get(it.primaryReason) ?? [];
    arr.push(it.unique_code);
    clusterMap.set(it.primaryReason, arr);
  }
  const clusters = Array.from(clusterMap.entries())
    .map(([reason, targetCodes]) => ({
      reason,
      label: TRIAGE_LABELS[reason],
      count: targetCodes.length,
      targets: targetCodes,
    }))
    .sort((a, b) => b.count - a.count);

  items.sort(
    (a, b) =>
      b.downgradedCount +
        b.errorRequests +
        b.guardTotal -
        (a.downgradedCount + a.errorRequests + a.guardTotal) ||
      b.prompt_tokens - a.prompt_tokens,
  );

  return {
    runId,
    totalTargets: targets.length,
    unsolvedCount: items.length,
    partialCount,
    clusters,
    items,
  };
}
