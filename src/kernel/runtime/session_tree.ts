/**
 * 空闲态受控会话树回溯与外部副作用重注模块（Phase 3，严格遵守 Small & Sharp 与真实副作用诚实性）：
 *
 * 核心不变量：
 * 1. **与 Compaction 语义互补**：Compaction 压缩早期历史、保留最近原文；Rewind 仅在明确死路/污染时
 *    丢弃「最近走死的一段对话噪音」，保留更早的干净摸底基线；
 * 2. **绝不伪造“时光倒流”**：会话树只能回退模型看到的对话历史，不能回退磁盘与靶机的外部副作用。
 *    每次回溯强制注入：放弃分支教训 + 检查点以来 `workerDir` 的真实磁盘文件增量 + 当前 Epoch 客观基建
 *    （靶机、已验 Flag、有效凭据/Pivot、活共享 PTY），杜绝模型误以为外部状态已撤销；
 * 3. **仅空闲态 + 有界配额 + 不可变审计链**：运行中/压缩中严格拒绝回溯；单 Worker 限次防震荡；
 *    旧分支 `.jsonl` 完整保留在磁盘并通过 `parentSession` 链接供事后复盘。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { listSharedPtySessions } from "./pty_tool.js";
import { renderLiveWorkingMemoryBlock } from "../state/live_memory.js";
import type { ChallengeStateStore } from "../state/state_store.js";
import type { Challenge } from "../core/types.js";

export interface WorkspaceFileStat {
  size: number;
  mtimeMs: number;
}

export interface SessionBaselineCheckpoint {
  entryId: string;
  sessionFile: string;
  turnCount: number;
  recordedAtMs: number;
  workspaceFiles: Record<string, WorkspaceFileStat>;
  label?: string;
}

export interface RewindableWorker {
  workerId: string;
  getSessionFile(): string | undefined;
  getTurnCount(): number;
  getSessionEntries(since?: string): Promise<{ entries: Array<Record<string, unknown>>; leafId: string | null } | null>;
  forkSessionAt(entryId: string): Promise<{ ok: boolean; cancelled?: boolean; text?: string; error?: string }>;
  switchSession(sessionPath: string): Promise<{ ok: boolean; cancelled?: boolean; error?: string }>;
}

const IGNORED_WORKSPACE_ENTRIES = new Set([
  ".pi-agent",
  ".pi-sessions",
  ".fork-source.jsonl",
  ".rewind-base.jsonl",
  "bg_jobs",
  "stderr.log",
]);

/** 扫描 Worker 私有工作区的非内部文件快照（最多 200 项、深度 3，用于回溯后向模型诚实报告磁盘增量） */
export function snapshotWorkspaceFiles(workerDir: string, maxFiles = 200): Record<string, WorkspaceFileStat> {
  const out: Record<string, WorkspaceFileStat> = {};
  if (!workerDir || !fs.existsSync(workerDir)) return out;

  const walk = (dir: string, relPrefix: string, depth: number) => {
    if (depth > 3 || Object.keys(out).length >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (Object.keys(out).length >= maxFiles) break;
      if (depth === 0 && IGNORED_WORKSPACE_ENTRIES.has(ent.name)) continue;
      if (ent.name.startsWith(".rewind-") && ent.name.endsWith(".jsonl")) continue;
      const abs = path.join(dir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(abs, rel, depth + 1);
      } else if (ent.isFile()) {
        try {
          const st = fs.statSync(abs);
          out[rel] = { size: st.size, mtimeMs: Math.floor(st.mtimeMs) };
        } catch {
          // Ignore transient file race
        }
      }
    }
  };
  walk(workerDir, "", 0);
  return out;
}

/** 计算检查点之后磁盘上实际新增或被修改的文件列表 */
export function diffWorkspaceFiles(
  before: Record<string, WorkspaceFileStat>,
  after: Record<string, WorkspaceFileStat>,
): Array<{ path: string; status: "created" | "modified"; size: number }> {
  const delta: Array<{ path: string; status: "created" | "modified"; size: number }> = [];
  for (const [rel, cur] of Object.entries(after)) {
    const prev = before[rel];
    if (!prev) {
      delta.push({ path: rel, status: "created", size: cur.size });
    } else if (prev.size !== cur.size || prev.mtimeMs !== cur.mtimeMs) {
      delta.push({ path: rel, status: "modified", size: cur.size });
    }
  }
  return delta.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * 将 Pi 1.12 持久化会话 JSONL 沿 `parentId` 树祖先链精确裁剪至 `checkpointEntryId`（含该节点）：
 * - 严格保持树语义（即使原文件已存在分支，也只保留从根到检查点的单条祖先路径）；
 * - 末尾如落到未闭环 `assistant(toolCall)` 则自动回退至最近闭环节点，杜绝上游 HTTP 400；
 * - 新会话头显式写入 `parentSession: sourceSessionFile` 与新 `id`，完整保留原死路文件供审计。
 */
export function sliceSessionJsonlToCheckpoint(
  sourceSessionFile: string,
  checkpointEntryId: string,
  destPath: string,
): { ok: true; path: string; entriesKept: number; entriesDiscarded: number } | { ok: false; error: string } {
  if (!sourceSessionFile || !fs.existsSync(sourceSessionFile)) {
    return { ok: false, error: `Source session file not found: ${sourceSessionFile || "(empty)"}` };
  }
  let rawLines: string[];
  try {
    rawLines = fs
      .readFileSync(sourceSessionFile, "utf-8")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  } catch (err) {
    return { ok: false, error: `Failed to read session file: ${err instanceof Error ? err.message : String(err)}` };
  }

  const parsed: Array<{ raw: string; obj: Record<string, unknown> }> = [];
  for (const line of rawLines) {
    try {
      parsed.push({ raw: line, obj: JSON.parse(line) as Record<string, unknown> });
    } catch {
      // Skip malformed trailing partial line
    }
  }
  if (parsed.length === 0 || parsed[0].obj.type !== "session") {
    return { ok: false, error: "Invalid session JSONL header." };
  }

  const byId = new Map<string, { raw: string; obj: Record<string, unknown> }>();
  for (let i = 1; i < parsed.length; i++) {
    const id = typeof parsed[i].obj.id === "string" ? (parsed[i].obj.id as string) : "";
    if (id) byId.set(id, parsed[i]);
  }
  if (!byId.has(checkpointEntryId)) {
    return { ok: false, error: `Checkpoint entry '${checkpointEntryId}' not found in session file.` };
  }

  // 沿 parentId 回溯构造从根到 checkpointEntryId 的精确祖先链
  const chain: Array<{ raw: string; obj: Record<string, unknown> }> = [];
  const visited = new Set<string>();
  let curId: string | null = checkpointEntryId;
  while (curId && !visited.has(curId)) {
    visited.add(curId);
    const node = byId.get(curId);
    if (!node) break;
    chain.push(node);
    curId = typeof node.obj.parentId === "string" ? (node.obj.parentId as string) : null;
  }
  chain.reverse();

  // 确保尾部不残留未收到 toolResult 的在途 assistant(toolCall)
  let endIdx = chain.length;
  while (endIdx > 0) {
    let lastMsgIdx = endIdx - 1;
    while (lastMsgIdx >= 0 && chain[lastMsgIdx].obj.type !== "message") lastMsgIdx -= 1;
    if (lastMsgIdx < 0) break;

    const matchedIds = new Set<string>();
    let scan = lastMsgIdx;
    while (scan >= 0) {
      const e = chain[scan].obj;
      if (e.type !== "message") { scan -= 1; continue; }
      const msg = (e.message ?? {}) as Record<string, unknown>;
      if (msg.role === "toolResult") {
        const cid = String(msg.toolCallId ?? msg.tool_call_id ?? "");
        if (cid) matchedIds.add(cid);
        scan -= 1;
        continue;
      }
      if (msg.role === "user") { scan -= 1; continue; }
      break;
    }
    if (scan < 0) break;
    const anchor = (chain[scan].obj.message ?? {}) as Record<string, unknown>;
    if (anchor.role !== "assistant") break;
    const blocks = Array.isArray(anchor.content) ? (anchor.content as Array<Record<string, unknown>>) : [];
    const reqIds = blocks
      .filter((b) => b && (b.type === "toolCall" || b.type === "tool_use"))
      .map((b) => String(b.id ?? ""))
      .filter(Boolean);
    if (reqIds.every((id) => matchedIds.has(id))) break;
    endIdx = scan;
  }

  const keptChain = chain.slice(0, endIdx);
  const newHeader: Record<string, unknown> = {
    ...parsed[0].obj,
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    parentSession: sourceSessionFile,
  };
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const linesOut = [JSON.stringify(newHeader), ...keptChain.map((n) => n.raw)];
  fs.writeFileSync(destPath, `${linesOut.join("\n")}\n`, { mode: 0o600 });
  return {
    ok: true,
    path: destPath,
    entriesKept: keptChain.length,
    entriesDiscarded: Math.max(0, parsed.length - 1 - keptChain.length),
  };
}

/** 单 Worker 受控检查点与有界回溯状态机 */
export class SessionCheckpointTracker {
  private readonly enabled: boolean;
  private readonly maxRewinds: number;
  private readonly minTurnsSinceCheckpoint: number;
  private baseline: SessionBaselineCheckpoint | null = null;
  private rewindsUsed = 0;

  constructor(opts?: { maxRewinds?: number; minTurnsSinceCheckpoint?: number; env?: NodeJS.ProcessEnv }) {
    const env = opts?.env ?? process.env;
    const rawEnable = (env.FRUIT_ENABLE_REWIND ?? "true").trim().toLowerCase();
    this.enabled = rawEnable !== "0" && rawEnable !== "false" && rawEnable !== "off";
    const envMax = Number(env.FRUIT_MAX_REWINDS ?? "");
    this.maxRewinds =
      opts?.maxRewinds ?? (Number.isFinite(envMax) && envMax >= 0 ? Math.min(4, Math.floor(envMax)) : 2);
    this.minTurnsSinceCheckpoint = Math.max(1, opts?.minTurnsSinceCheckpoint ?? 2);
  }

  getBaseline(): SessionBaselineCheckpoint | null {
    return this.baseline;
  }

  getRewindsUsed(): number {
    return this.rewindsUsed;
  }

  /** 记录或更新干净基线检查点（含当时磁盘快照）；若已有基线则默认保留最早干净基线除非显式 force */
  recordBaseline(cp: SessionBaselineCheckpoint, force = false): boolean {
    if (!this.enabled) return false;
    if (this.baseline && !force) return false;
    this.baseline = cp;
    return true;
  }

  canRewind(currentTurnCount: number, ignoreMinTurns = false): { ok: true; baseline: SessionBaselineCheckpoint } | { ok: false; why: string } {
    if (!this.enabled || this.maxRewinds <= 0) return { ok: false, why: "disabled" };
    if (!this.baseline) return { ok: false, why: "no_baseline_checkpoint" };
    if (this.rewindsUsed >= this.maxRewinds) return { ok: false, why: "rewind_cap_reached" };
    if (!ignoreMinTurns && currentTurnCount - this.baseline.turnCount < this.minTurnsSinceCheckpoint) {
      return { ok: false, why: "insufficient_turns_since_checkpoint" };
    }
    return { ok: true, baseline: this.baseline };
  }

  markRewound(): void {
    this.rewindsUsed += 1;
  }
}

/** 构造带外部副作用重注的回溯续跑提示（严防模型误以为磁盘/靶机也时光倒流） */
export function buildRewindContinuationPrompt(opts: {
  challenge: Challenge;
  store: ChallengeStateStore;
  workerDir: string;
  checkpointLabel?: string;
  abandonedLesson: string;
  workspaceDelta: Array<{ path: string; status: "created" | "modified"; size: number }>;
  nextDirective: string;
}): string {
  const lines: string[] = [
    `[SESSION TREE REWIND] Conversation history was rewound to clean checkpoint${opts.checkpointLabel ? ` (${opts.checkpointLabel})` : ""} to clear dead-end noise.`,
    "IMPORTANT REALITY BOUNDARY: ONLY conversational turns after the checkpoint were discarded. Disk files, target-side state mutations, credentials, live PTY sessions, and accepted flags were NOT rolled back.",
    "",
    "## Abandoned Branch Lesson (Do NOT Repeat)",
    opts.abandonedLesson.trim() || "(Previous branch stalled or was ruled out.)",
  ];

  if (opts.workspaceDelta.length > 0) {
    lines.push("", "## Workspace Files Already On Disk Since Checkpoint");
    for (const f of opts.workspaceDelta.slice(0, 15)) {
      lines.push(`- \`${f.path}\` (${f.status}, ${f.size}B)`);
    }
  }

  const assets = opts.store.getAssets();
  const curEpoch = assets.instance_epoch;
  const accepted = assets.flags.filter((f) => f.status === "accepted").map((f) => f.flag_value);
  const creds = assets.credentials.filter((c) => c.epoch === curEpoch).slice(-4);
  const pivots = (assets.pivots ?? []).filter((p) => p.epoch === curEpoch).slice(-4);
  const sharedPtys = listSharedPtySessions(opts.challenge.unique_code).slice(0, 4);
  if (accepted.length > 0 || creds.length > 0 || pivots.length > 0 || sharedPtys.length > 0) {
    lines.push("", "## Current Verified Objective Infrastructure (Live State)");
    if (accepted.length > 0) lines.push(`- Accepted flags (${accepted.length}/${opts.challenge.flag_count}): ${accepted.join(", ")}`);
    for (const c of creds) lines.push(`- Cred [${c.kind}]: principal=${c.principal} secret=${c.secret.slice(0, 80)} scope=${c.scope}`);
    for (const p of pivots) lines.push(`- Pivot ${p.host} (${p.access}${p.via ? `, via=${p.via}` : ""})`);
    if (sharedPtys.length > 0) lines.push(`- Live shared PTYs: ${sharedPtys.map((s) => s.name).join(", ")}`);
  }

  const liveMemory = renderLiveWorkingMemoryBlock(opts.store, 1000);
  if (liveMemory) {
    lines.push("", liveMemory);
  }

  lines.push("", "## New Direction From Clean Baseline", opts.nextDirective.trim());
  return lines.join("\n");
}

export interface RewindExecutionResult {
  ok: boolean;
  error?: string;
  entriesKept?: number;
  entriesDiscarded?: number;
  newSessionFile?: string;
  workspaceDeltaCount?: number;
  continuationPrompt?: string;
}

/**
 * 执行空闲态原子会话树回溯：
 * 1) 校验配额与基线；
 * 2) 从源会话 JSONL 沿树祖先链切出干净检查点文件（保留原死路文件供审计）并通过 Pi RPC `switch_session` 原地切换；
 * 3) 清零 L0 代理的 L2 掩码水位；
 * 4) 扫描磁盘增量并生成携带真实副作用重注的续跑提示。
 */
export async function rewindWorkerToCheckpoint(opts: {
  worker: RewindableWorker;
  tracker: SessionCheckpointTracker;
  challenge: Challenge;
  store: ChallengeStateStore;
  workerDir: string;
  sessionDir: string;
  abandonedLesson: string;
  nextDirective: string;
  ignoreMinTurns?: boolean;
  resetMaskState?: (workerId: string) => void;
}): Promise<RewindExecutionResult> {
  const gate = opts.tracker.canRewind(opts.worker.getTurnCount(), opts.ignoreMinTurns);
  if (!gate.ok) return { ok: false, error: gate.why };

  const liveSession = opts.worker.getSessionFile() ?? gate.baseline.sessionFile;
  const destFile = path.join(opts.sessionDir, `rewind-${Date.now()}-${opts.tracker.getRewindsUsed() + 1}.jsonl`);
  // 若检查点保存在更早的会话文件（例如多次回溯时），优先从包含该 entryId 的文件裁剪
  let sliced = sliceSessionJsonlToCheckpoint(liveSession, gate.baseline.entryId, destFile);
  if (!sliced.ok && gate.baseline.sessionFile !== liveSession) {
    sliced = sliceSessionJsonlToCheckpoint(gate.baseline.sessionFile, gate.baseline.entryId, destFile);
  }
  if (!sliced.ok) return { ok: false, error: sliced.error };

  const sw = await opts.worker.switchSession(sliced.path);
  if (!sw.ok) {
    try { fs.unlinkSync(sliced.path); } catch { /* ignore cleanup */ }
    return { ok: false, error: sw.error ?? (sw.cancelled ? "rewind_cancelled" : "switch_session_failed") };
  }

  opts.tracker.markRewound();
  opts.resetMaskState?.(opts.worker.workerId);
  const currentWs = snapshotWorkspaceFiles(opts.workerDir);
  const workspaceDelta = diffWorkspaceFiles(gate.baseline.workspaceFiles, currentWs);
  const continuationPrompt = buildRewindContinuationPrompt({
    challenge: opts.challenge,
    store: opts.store,
    workerDir: opts.workerDir,
    checkpointLabel: gate.baseline.label,
    abandonedLesson: opts.abandonedLesson,
    workspaceDelta,
    nextDirective: opts.nextDirective,
  });

  return {
    ok: true,
    entriesKept: sliced.entriesKept,
    entriesDiscarded: sliced.entriesDiscarded,
    newSessionFile: sliced.path,
    workspaceDeltaCount: workspaceDelta.length,
    continuationPrompt,
  };
}

/** 捕获空闲 Worker 的首个健康基线检查点（Fail-Open：无持久化会话或无有效 leafId 时静默跳过） */
export async function captureWorkerBaselineCheckpoint(
  worker: RewindableWorker,
  tracker: SessionCheckpointTracker,
  workerDir: string,
  label = "baseline",
): Promise<boolean> {
  if (tracker.getBaseline()) return false;
  const sessionFile = worker.getSessionFile();
  if (!sessionFile || typeof worker.getSessionEntries !== "function") return false;
  const res = await worker.getSessionEntries().catch(() => null);
  if (!res?.leafId) return false;
  return tracker.recordBaseline({
    entryId: res.leafId,
    sessionFile,
    turnCount: worker.getTurnCount(),
    recordedAtMs: Date.now(),
    workspaceFiles: snapshotWorkspaceFiles(workerDir),
    label,
  });
}

/**
 * 若空闲队友上一回合以污染态（`guard_aborted` / `thinking_exhausted`）结束且存在干净基线检查点，
 * 在新一轮唤醒前自动将其回溯到干净基线并附带真实磁盘增量与死路教训，避免在污染尾部继续空转。
 */
export async function maybeRewindPollutedIdleWorker(opts: {
  worker: RewindableWorker;
  tracker?: SessionCheckpointTracker;
  lastTurnOutcome?: string;
  lastReport?: string;
  challenge: Challenge;
  store: ChallengeStateStore;
  workerDir: string;
  sessionDir: string;
  incomingPrompt: string;
  resetMaskState?: (workerId: string) => void;
  onRewound?: (res: RewindExecutionResult) => void;
}): Promise<string> {
  if (
    !opts.tracker ||
    (opts.lastTurnOutcome !== "guard_aborted" && opts.lastTurnOutcome !== "thinking_exhausted")
  ) {
    return opts.incomingPrompt;
  }
  const lesson = [
    `Previous follow-up branch ended abnormally (${opts.lastTurnOutcome}).`,
    opts.lastReport ? `Tail observation: ${opts.lastReport.slice(0, 320)}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const res = await rewindWorkerToCheckpoint({
    worker: opts.worker,
    tracker: opts.tracker,
    challenge: opts.challenge,
    store: opts.store,
    workerDir: opts.workerDir,
    sessionDir: opts.sessionDir,
    abandonedLesson: lesson,
    nextDirective: opts.incomingPrompt,
    ignoreMinTurns: true,
    resetMaskState: opts.resetMaskState,
  });
  if (!res.ok || !res.continuationPrompt) return opts.incomingPrompt;
  opts.onRewound?.(res);
  return res.continuationPrompt;
}

