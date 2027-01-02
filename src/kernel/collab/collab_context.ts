/**
 * Collab V2 上下文组装与原生 `--fork` 会话裁剪器（从 collab_runtime.ts 拆出保持单职责精简）：
 * - `prepareCleanForkSnapshot`：确定性裁剪源 Pi 会话末尾未闭环的在途 `assistant(toolCall)`，
 *   防止分叉 `"self"`（Lead 自身）或运行中队友时触发下游 400 协议错误；
 * - `buildTeammateInitialPrompt` / `buildForkBranchPrompt`：组装新派生与分叉队友的初始任务上下文。
 */
import fs from "node:fs";
import path from "node:path";
import {
  isHarnessInternalRef,
  type CollabMessageRecord,
  type CollabMode,
  type CollabTaskRecord,
  type WorkerTurnOutcome,
} from "./collab_mailbox.js";
import { judgeReadFileRef } from "../state/evidence_index.js";
import { renderLiveWorkingMemoryBlock } from "../state/live_memory.js";
import type { PiRpcWorker } from "../runtime/pi_runner.js";
import { listSharedPtySessions } from "../runtime/pty_tool.js";
import type { SessionCheckpointTracker } from "../runtime/session_tree.js";
import { extractFruitGuardReason, isFruitGuardAbortMessage } from "../llm/stream_guards.js";
import type { ChallengeStateStore } from "../state/state_store.js";
import type { Challenge, PreflightResult } from "../core/types.js";

export type { WorkerTurnOutcome };
export type CollabMemberStatus = "running" | "idle" | "closing" | "closed" | "close_unconfirmed" | "error";

export interface CollabMemberSnapshot {
  worker_id: string;
  title: string;
  mode: CollabMode;
  read_only?: boolean;
  status: CollabMemberStatus;
  tier: "fast" | "sniper";
  turns: number;
  elapsed_sec: number;
  context_tokens: number;
  parent_worker_id?: string;
  current_task_id?: string;
  last_turn_outcome?: WorkerTurnOutcome;
  last_report_preview?: string;
  last_report_truncated?: boolean;
  last_report_path?: string;
  last_action?: string;
  live_trace_path?: string;
  artifact_path?: string;
  artifact_lines?: number;
  session_file?: string;
  close_error?: string;
}

export type CollabEventKind =
  | "worker_idle"
  | "worker_message"
  | "worker_closed"
  | "worker_error"
  | "worker_loop_alert"
  | "task_unblocked"
  | "flag_accepted"
  | "finding_recorded"
  | "external_directive"
  | "credential"
  | "pivot"
  | "all_flags_captured";

export interface CollabEventRecord {
  seq: number;
  ts: number;
  kind: CollabEventKind;
  worker_id?: string;
  summary: string;
  final_report?: string;
  /** 成员回合的真实终态（completed / max_turns / aborted / empty），严禁把异常停机包装为正常完成 */
  turn_outcome?: WorkerTurnOutcome;
  truncated?: boolean;
  raw_chars?: number;
  full_report_path?: string;
  message?: CollabMessageRecord;
  /** 关联的 CollabMailbox 消息序号：使被动收信与 waitEvents 共享同一份消费状态（消除双事实源） */
  message_seq?: number;
  task_id?: string;
  artifact_path?: string;
}

export interface CollabRuntimeOptions {
  challenge: Challenge;
  challengeDir: string;
  store: ChallengeStateStore;
  preflight: PreflightResult;
  slotId: number;
  pass: 1 | 2;
  maxActiveWorkers: number;
  maxWarmWorkers?: number;
  maxTotalSpawns?: number;
  /** 单次 team_close 端到端硬预算（默认 22000ms，严控在 30s+ IPC 超时以内） */
  closeBudgetMs?: number;
  pass2ForceSniper?: boolean;
  /** Lead 实际使用的静态 System Prompt，供 Lead 同态分叉分支逐字节继承保 Token-0 KV-Cache */
  leadSystemPrompt?: string;
  /** 可选外部控制面中止信号（触发时立即唤醒阻塞的 team_wait 并阻断新派生） */
  externalAbortSignal?: AbortSignal;
  getDeadlineMs: () => number;
  getWorkerContextTokens: (workerId: string) => number;
  resetWorkerMaskState?: (workerId: string) => void;
  spawnWorker: (
    workerId: string,
    opts: {
      role: "executor" | "sniper";
      laneIndex: number;
      isolatePeerWorkers: boolean;
      workerDir: string;
      maxTurns: number;
      sessionDir: string;
      forkFromSessionPath?: string;
      resumeSessionPath?: string;
      inheritMaskFromWorkerId?: string;
      hasExternalWake?: () => boolean;
      onBackgroundHeartbeat?: (activeBgJobs: number) => void;
      collabRole: "member";
      collabMode: CollabMode;
      readOnly?: boolean;
      forkHomomorphicTools?: boolean;
      forkSourceCwd?: string;
      systemPromptOverride?: string;
      onBindEscalation?: (
        trigger: (reason: "critic_needs_second_opinion" | "manual_lead") => Promise<boolean>,
      ) => void;
      onCollab: (subPath: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>;
      onToolActivity: (toolName: string, action: string) => void;
    },
  ) => Promise<PiRpcWorker>;
  /** 保留可选签名以兼容历史调用；`closeMember` 已做减法直接归档轨迹与清理进程，不再跑竞态 LLM 总结 */
  concludeWorker?: (worker: PiRpcWorker, wid: string, reason: string, timeoutMs?: number) => Promise<void>;
  cleanupWorker: (worker: PiRpcWorker) => Promise<void>;
  onWorkerErrorTag?: () => void;
  onCollabEventLog?: (action: string, data: Record<string, unknown>) => void;
}

export interface CollabSpawnSpec {
  title: string;
  task: string;
  mode?: CollabMode;
  read_only?: boolean;
  tier?: "fast" | "sniper";
  boundaries?: string;
  focus_files?: string[];
  task_id?: string;
  max_turns?: number;
}

export interface NormalizedSpawnItem {
  index: number;
  raw: CollabSpawnSpec;
  title: string;
  task: string;
  mode: CollabMode;
  tier: "fast" | "sniper";
  readOnly: boolean;
  maxTurns: number;
  error?: string;
}

/** 批量规整 `team_spawn` 入参，集中处理裁剪、默认值与只读标志，供运行时两阶段并发扇出复用 */
export function normalizeSpawnSpecs(
  specs: CollabSpawnSpec[],
  maxBatch: number,
  forceSniper: boolean,
): NormalizedSpawnItem[] {
  return specs.slice(0, maxBatch).map((raw, index) => {
    const title = String(raw.title ?? raw.task ?? "Teammate").trim().slice(0, 120) || "Teammate";
    const task = String(raw.task ?? raw.title ?? "").trim();
    const mode: CollabMode = raw.mode === "clean" ? "clean" : "team";
    const tier: "fast" | "sniper" = forceSniper || raw.tier === "sniper" ? "sniper" : "fast";
    const readOnly = Boolean(raw.read_only);
    const maxTurns = Math.max(8, Math.min(200, Number(raw.max_turns) || 150));
    return {
      index,
      raw,
      title,
      task,
      mode,
      tier,
      readOnly,
      maxTurns,
      ...(task ? {} : { error: "Empty task description." }),
    };
  });
}

export interface StalledMemberInfo {
  worker_id: string;
  title: string;
  silent_sec: number;
  turns: number;
  last_action?: string;
}

/**
 * 识别真实静默卡死的运行中队友（综合成员活跃时间戳与底层 Pi 进程心跳）：
 * 仅在连续无心跳/无工具输出超过 `stallThresholdMs` 时上报告警，避免健康长程任务触发无效空轮询唤醒。
 */
export function collectStalledRunningMembers(
  members: Iterable<ManagedTeamMember>,
  stallThresholdMs: number,
  nowMs = Date.now(),
): StalledMemberInfo[] {
  const stalled: StalledMemberInfo[] = [];
  for (const m of members) {
    if (m.status !== "running" || m.closeRequested || m.closing) continue;
    const workerBeat = typeof m.worker?.getLastHeartbeat === "function" ? m.worker.getLastHeartbeat() : 0;
    const lastBeat = Math.max(m.lastActiveAtMs, workerBeat);
    const silentMs = Math.max(0, nowMs - lastBeat);
    if (silentMs >= stallThresholdMs) {
      const turns = Math.max(m.turns, m.worker ? (m.priorTurns ?? 0) + m.worker.getTurnCount() : m.turns);
      stalled.push({
        worker_id: m.workerId,
        title: m.title,
        silent_sec: Math.max(1, Math.round(silentMs / 1000)),
        turns,
        ...(m.lastAction ? { last_action: m.lastAction } : {}),
      });
    }
  }
  return stalled;
}

/**
 * 为 Lead 上下文接力段（`lead-1 -> lead-2`）渲染当前活跃/热保活队友花名册与未完共享任务：
 * 防止 Lead 触发上下文上限换段后丢失正在运行的队友列表、最新汇报锚点与共享任务进度。
 */
export function formatRelayTeamRosterBlock(
  members: CollabMemberSnapshot[],
  tasks: CollabTaskRecord[],
): string {
  const liveOrWarm = members.filter((m) => m.status !== "closed");
  const recentClosed = members
    .filter((m) => m.status === "closed" && (m.last_report_preview || m.artifact_path))
    .slice(-4);
  const displayMembers = [...liveOrWarm, ...recentClosed].slice(0, 12);
  const pendingTasks = tasks.filter((t) => t.status !== "done").slice(0, 12);
  if (displayMembers.length === 0 && pendingTasks.length === 0) return "";

  const lines: string[] = [];
  if (displayMembers.length > 0) {
    lines.push("## Live & Warm Team Roster (Preserved Across Relay)");
    for (const m of displayMembers) {
      const flags = [m.status, `mode=${m.mode}`, ...(m.read_only ? ["read_only"] : []), `tier=${m.tier}`, `${m.turns}t`].join(", ");
      const details: string[] = [];
      if (m.status === "running" && m.last_action) details.push(`action=${m.last_action.slice(0, 90)}`);
      if (m.last_turn_outcome) details.push(`outcome=${m.last_turn_outcome}`);
      if (m.last_report_preview) details.push(`report="${m.last_report_preview.replace(/\s+/g, " ").slice(0, 180)}"`);
      if (m.last_report_path) details.push(`full_report=${m.last_report_path}`);
      if (m.artifact_path) details.push(`trace=${m.artifact_path}`);
      lines.push(`- \`${m.worker_id}\` [${flags}] **${m.title}**${details.length > 0 ? ` — ${details.join(" | ")}` : ""}`);
    }
  }
  if (pendingTasks.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push("## Active Shared Task Board");
    for (const t of pendingTasks) {
      const deps = t.blocked_by.length > 0 ? `, blocked_by=${t.blocked_by.join(",")}` : "";
      lines.push(`- [${t.id}] (${t.status}${t.owner ? `, owner=${t.owner}` : ""}${deps}) ${t.title}`);
    }
  }
  return lines.join("\n");
}

export interface CollabForkSpec {
  source: string; // "self" | "lead" | "<worker_id>"
  title: string;
  task: string;
  mode?: CollabMode;
  tier?: "fast" | "sniper";
  boundaries?: string;
  task_id?: string;
  max_turns?: number;
}

/**
 * 为 Pi 原生 `--fork` 生成干净的回合边界快照：
 * 当源进程（如正在执行 `team_fork(source="self")` 的 Lead，或运行中的 Teammate）尚存在未收到 `toolResult` 的
 * 在途 `assistant(toolCall)` 时，确定性裁掉该未闭环尾部，避免分叉进程首轮请求触发上游 400 协议错误；
 * 同时完整保留 `type === "session"` 头与所有已闭环历史消息，最大化 KV-Cache 前缀命中。
 */
export function prepareCleanForkSnapshot(
  sourceSessionFile: string,
  destSnapshotPath: string,
): { ok: true; path: string; entriesKept: number; entriesTrimmed: number; sourceCwd?: string } | { ok: false; error: string } {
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
    return { ok: false, error: `Failed to read source session: ${err instanceof Error ? err.message : String(err)}` };
  }

  interface ParsedEntry {
    raw: string;
    obj: Record<string, unknown>;
  }
  const parsed: ParsedEntry[] = [];
  for (const line of rawLines) {
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      parsed.push({ raw: line, obj });
    } catch {
      // Skip malformed trailing partial line if source was mid-flush
    }
  }
  if (parsed.length === 0 || parsed[0].obj.type !== "session") {
    return { ok: false, error: "Source session file missing valid session header." };
  }

  // 从尾部回溯验证：越过末尾 toolResult 与尾随 user（如中断/steer 残帧）定位最近一条 assistant 消息，
  // 若其声明了 toolCall/tool_use 但存在未闭环 callId，连同其后半截记录一并裁除，杜绝 400 协议错
  let endIdx = parsed.length;
  while (endIdx > 1) {
    let lastMsgIdx = endIdx - 1;
    while (lastMsgIdx > 0 && parsed[lastMsgIdx].obj.type !== "message") {
      lastMsgIdx -= 1;
    }
    if (lastMsgIdx <= 0) break;

    const matchedToolCallIds = new Set<string>();
    let scan = lastMsgIdx;
    while (scan > 0) {
      const e = parsed[scan].obj;
      if (e.type !== "message") {
        scan -= 1;
        continue;
      }
      const msg = (e.message ?? {}) as Record<string, unknown>;
      if (msg.role === "toolResult") {
        const cid = String(msg.toolCallId ?? msg.tool_call_id ?? "");
        if (cid) matchedToolCallIds.add(cid);
        scan -= 1;
        continue;
      }
      if (msg.role === "user") {
        scan -= 1;
        continue;
      }
      break;
    }

    if (scan <= 0) break;
    const anchorMsg = (parsed[scan].obj.message ?? {}) as Record<string, unknown>;
    if (anchorMsg.role !== "assistant") break;

    const content = Array.isArray(anchorMsg.content) ? (anchorMsg.content as Array<Record<string, unknown>>) : [];
    const requiredIds = content
      .filter((b) => b && (b.type === "toolCall" || b.type === "tool_use"))
      .map((b) => String(b.id ?? ""))
      .filter(Boolean);

    const allMatched = requiredIds.every((id) => matchedToolCallIds.has(id));
    if (allMatched) break;

    // 存在未闭环的在途 toolCall：回退裁掉该条 assistant 及其后的半截/尾随记录
    endIdx = scan;
  }

  fs.mkdirSync(path.dirname(destSnapshotPath), { recursive: true });
  const kept = parsed.slice(0, endIdx);
  fs.writeFileSync(destSnapshotPath, `${kept.map((p) => p.raw).join("\n")}\n`, { mode: 0o600 });
  const rawCwd = typeof parsed[0].obj.cwd === "string" ? parsed[0].obj.cwd.trim() : "";
  return {
    ok: true,
    path: destSnapshotPath,
    entriesKept: kept.length,
    entriesTrimmed: parsed.length - kept.length,
    ...(rawCwd ? { sourceCwd: rawCwd } : {}),
  };
}

/** 构造新派生 Teammate 的初始提示词（明确告知成员身份、协作模式、团队花名册与结项直报机制） */
export function buildTeammateInitialPrompt(opts: {
  challenge: Challenge;
  challengeDir: string;
  store: ChallengeStateStore;
  preflight: PreflightResult;
  workerId: string;
  workerDir: string;
  spec: CollabSpawnSpec;
  mode: CollabMode;
  tier: "fast" | "sniper";
  roster: Array<{ memberId: string; title: string; mode: CollabMode }>;
  tasks: CollabTaskRecord[];
}): string {
  const { challenge, challengeDir, store, preflight, workerId, workerDir, spec, mode, tier, roster, tasks } = opts;
  const isClean = mode === "clean";
  const isReadOnly = Boolean(spec.read_only);
  const isOpenAssessment = challenge.flag_count <= 0;
  const lines: string[] = [
    isOpenAssessment
      ? `Mission: ${challenge.unique_code} — ${challenge.name} (open security assessment)`
      : `Challenge: ${challenge.unique_code} — ${challenge.name} (${store.acceptedFlagCount()}/${challenge.flag_count} flags accepted)`,
    `Your Teammate ID: ${workerId} | Collaboration Mode: ${mode}${isReadOnly ? " (read_only)" : ""} | Tier: ${tier}`,
    `Read-only shared files: ${store.roDir}`,
    isReadOnly
      ? `Capability Scope: READ-ONLY RESEARCH (tools strictly limited to read/grep/find/ls + send_message${!isClean ? "/team_tasks" : ""}; bash/write/edit/pty disabled)`
      : `Your isolated writable workspace: ${workerDir}`,
    "",
    "## Preflight Briefing",
    preflight.briefing,
    "",
    `## Assigned Mission: ${spec.title}`,
    spec.task,
  ];

  if (spec.task_id) lines.push(`Assigned Task ID: ${spec.task_id}`);
  if (spec.boundaries?.trim()) {
    lines.push("", `## Scope Boundaries (DO NOT duplicate or touch)\n${spec.boundaries.trim()}`);
  }

  if (spec.focus_files?.length) {
    const excerpts: string[] = [];
    for (const rel of spec.focus_files.slice(0, 6)) {
      if (isHarnessInternalRef(challengeDir, rel, workerDir)) continue;
      const content = judgeReadFileRef(challengeDir, rel, 100, workerDir);
      if (!content.startsWith("Error:")) excerpts.push(content);
    }
    if (excerpts.length > 0) {
      lines.push("", "## Lead-Provided Focus Excerpts", ...excerpts);
    }
  }

  // 客观基建（当前 Epoch 已验凭据、立足点与共享 PTY）与主观推理彻底解耦
  const assets = store.getAssets();
  const curEpoch = assets.instance_epoch;
  const validCreds = assets.credentials.filter((c) => c.epoch === curEpoch).slice(-4);
  const activePivots = (assets.pivots ?? []).filter((p) => p.epoch === curEpoch).slice(-4);
  const sharedPtys = listSharedPtySessions(challenge.unique_code).slice(0, 4);
  if (validCreds.length > 0 || activePivots.length > 0 || sharedPtys.length > 0) {
    lines.push("", "## Verified Objective Infrastructure (Current Epoch)");
    for (const c of validCreds) {
      lines.push(`- Cred [${c.kind}]: principal=${c.principal} secret=${c.secret.slice(0, 80)} scope=${c.scope}`);
    }
    for (const p of activePivots) {
      lines.push(`- Pivot ${p.host} (${p.access}${p.via ? `, via=${p.via}` : ""}${p.pty_session ? `, pty=${p.pty_session}` : ""})`);
    }
    if (sharedPtys.length > 0) {
      lines.push(`- Live shared PTY sessions (pty scope='shared'): ${sharedPtys.map((s) => s.name).join(", ")}`);
    }
  }

  const reportContract = [
    "",
    "## Final Report Contract (4 Anchors)",
    "Structure your final message concisely around these 4 anchors so Lead can verify immediately without re-searching:",
    "1. **Verdict**: confirmed / ruled-out / partial / blocked (1-2 sentences).",
    "2. **Exact Anchors**: cite concrete `path:start-end` line slices (and/or reproducible command + verbatim key output) backing every claim.",
    "3. **Artifacts**: exact workspace paths of scripts, PoCs, or logs created (or `none`).",
    "4. **Unresolved / Next**: open edge cases, blockers, or the highest-value next action for Lead.",
  ];

  if (!isClean) {
    const liveMemory = renderLiveWorkingMemoryBlock(store, 1200);
    if (liveMemory) {
      lines.push("", liveMemory);
    }
    if (roster.length > 0) {
      lines.push("", "## Active Team Roster", ...roster.map((r) => `- ${r.memberId}: ${r.title} (${r.mode})`));
    }
    if (tasks.length > 0) {
      lines.push(
        "",
        "## Shared Task Board",
        ...tasks.slice(0, 12).map((t) => `- [${t.id}] (${t.status}${t.owner ? `, owner=${t.owner}` : ""}${t.claimable ? ", claimable" : ""}) ${t.title}`),
      );
    }
    lines.push(
      "",
      "## Team Collaboration Protocol",
      "- You are a persistent teammate coordinated by Lead. When you finish your current turn, your final response is delivered directly to Lead and your session stays warm (idle) so Lead can follow up with you immediately.",
      "- While working, you may call `send_message(to='lead' | '<peer_id>' | 'all', kind, content, attachments?)` asynchronously to share major breakthroughs or ask a teammate directly without stopping your work.",
      "- If you need Lead to answer a blocking question before continuing, call `send_message(to='lead', kind='question', ...)` and finish your turn—you will wake up automatically in this same warm context when Lead replies.",
      ...(isReadOnly
        ? [
            "- You are in READ-ONLY mode: perform zero-side-effect codebase/config/log inspection only, cite exact `path:start-end` anchors for every claim, and never claim runtime behavior you did not directly read—Lead will execute verification and actions.",
          ]
        : [
            isOpenAssessment
              ? "- Record each empirically verified vulnerability with `record_finding(...)` and concrete first-hand evidence."
              : "- Use `submit_flag` immediately whenever you obtain a candidate flag.",
          ]),
      ...reportContract,
    );
  } else {
    lines.push(
      "",
      "## Clean-Room Independent Protocol",
      "- You are running in CLEAN mode for cognitive de-anchoring: your session starts with blank context, no peer chatter, and no unverified .pinwhy/ hypotheses.",
      "- Investigate from first principles and raw observations. You may message ONLY `lead` via `send_message(to='lead', ...)`. Non-internal workspace files (such as `../../ro/` or Lead-shared scripts/disassembly) remain read-only accessible; write strictly inside your own workspace directory.",
      ...(isReadOnly
        ? [
            "- You are physically restricted to READ-ONLY tools (`read/grep/find/ls` + `send_message`): perform zero-side-effect static/log/config analysis, never guess unread code, and deliver exact `path:start-end` anchors so Lead can verify and act immediately.",
          ]
        : [
            isOpenAssessment
              ? "- When you finish your turn, your final response is delivered verbatim to Lead and your session remains warm for follow-ups. Record verified findings via `record_finding(...)`."
              : "- When you finish your turn, your final response is delivered verbatim to Lead and your session remains warm for follow-ups. Verify any candidate flag with `submit_flag`.",
          ]),
      ...reportContract,
    );
  }

  return lines.join("\n");
}

export interface ManagedTeamMember {
  workerId: string;
  runtimeWorkerId: string;
  title: string;
  mode: CollabMode;
  readOnly?: boolean;
  /** 是否自 Lead 同态分叉派生（链式分叉与 LRU 热恢复均继承该标记以保持前缀缓存一致） */
  forkHomomorphicTools?: boolean;
  /** 分叉源会话头记录的 `<cwd>`（供链式分叉与 LRU 热恢复持续对齐 Token-0 前缀缓存） */
  forkSourceCwd?: string;
  tier: "fast" | "sniper";
  status: CollabMemberStatus;
  worker?: PiRpcWorker;
  workerDir: string;
  sessionDir: string;
  sessionFile?: string;
  parentWorkerId?: string;
  currentTaskId?: string;
  startedAtMs: number;
  lastActiveAtMs: number;
  lastActiveSeq: number;
  turns: number;
  /** 跨 LRU 重建累计的历史轮次、槽位序号与最大轮次预算 */
  priorTurns?: number;
  laneIndex?: number;
  maxTurns?: number;
  lastAction?: string;
  lastTurnOutcome?: WorkerTurnOutcome;
  lastReport?: string;
  lastReportTruncated?: boolean;
  lastReportPath?: string;
  liveTracePath?: string;
  artifactPath?: string;
  artifactLines?: number;
  closeRequested: boolean;
  closeReason?: string;
  closeError?: string;
  /** 清理纪元号：用于取代 `!member.closing`，彻底消除微任务时序丢弃晚到退出确认的竞态 */
  cleanupEpoch?: number;
  /** 物理关闭进行中标记：cleanupWorker 真正确认退出前仍计入物理热池上限 maxWarmWorkers（R2-5） */
  closing: boolean;
  closingPromise: Promise<void> | null;
  pendingWakeMessages: string[];
  activeTurnPromise: Promise<void> | null;
  /** Phase 3：空闲态基线检查点追踪器（用于污染回合后的受控会话树回溯） */
  checkpointTracker?: SessionCheckpointTracker;
}

export function toCollabMemberSnapshot(
  m: ManagedTeamMember,
  nowMs: number,
  contextTokens: number,
): CollabMemberSnapshot {
  const liveTurns = m.worker ? (m.priorTurns ?? 0) + m.worker.getTurnCount() : m.turns;
  return {
    worker_id: m.workerId,
    title: m.title,
    mode: m.mode,
    ...(m.readOnly ? { read_only: true } : {}),
    status: m.status,
    tier: m.tier,
    turns: Math.max(m.turns, liveTurns),
    elapsed_sec: Math.max(0, Math.round((nowMs - m.startedAtMs) / 1000)),
    context_tokens: contextTokens,
    ...(m.parentWorkerId ? { parent_worker_id: m.parentWorkerId } : {}),
    ...(m.currentTaskId ? { current_task_id: m.currentTaskId } : {}),
    ...(m.lastTurnOutcome ? { last_turn_outcome: m.lastTurnOutcome } : {}),
    ...(m.lastReport ? { last_report_preview: m.lastReport.slice(0, 320) } : {}),
    ...(m.lastReportTruncated ? { last_report_truncated: true } : {}),
    ...(m.lastReportPath ? { last_report_path: m.lastReportPath } : {}),
    ...(m.lastAction ? { last_action: m.lastAction } : {}),
    ...(m.status === "running" && m.liveTracePath ? { live_trace_path: m.liveTracePath } : {}),
    ...(m.artifactPath ? { artifact_path: m.artifactPath } : {}),
    ...(typeof m.artifactLines === "number" ? { artifact_lines: m.artifactLines } : {}),
    ...(m.sessionFile ? { session_file: m.sessionFile } : {}),
    ...(m.status === "close_unconfirmed" && m.closeError ? { close_error: m.closeError } : {}),
  };
}

export const INLINE_IDLE_REPORT_MAX_CHARS = 3_000;

/**
 * 确定性判定成员回合的真实结束状态与无损报告载荷（P1-1 + P1-4）：
 * - 严格区分 `completed` / `max_turns` / `aborted` / `empty`，绝不将达到轮次上限或被中断的回合伪装成正常完成；
 * - 超出 3000 字符 inline 上限时将完整原文无损落盘至 `artifacts/report_<runtimeWorkerId>_<seq>.md` 并显式标明截断元数据。
 */
export function buildIdleSettlementPayload(params: {
  workerId: string;
  runtimeWorkerId: string;
  title: string;
  turns: number;
  rawReply: string;
  hitMaxTurns: boolean;
  stopReason: string;
  abortRequested: boolean;
  challengeDir: string;
  artifactsDir: string;
  reportSeq: number;
}): {
  turnOutcome: WorkerTurnOutcome;
  stopReason?: string;
  inlineReport: string;
  truncated: boolean;
  rawChars: number;
  fullReportPath?: string;
  summary: string;
} {
  const trimmed = params.rawReply.trim();
  const stopReason = params.stopReason.trim();
  const guardAborted = isFruitGuardAbortMessage(trimmed);
  const thinkingExhausted = stopReason === "length" && !trimmed;
  let turnOutcome: WorkerTurnOutcome;
  if (params.hitMaxTurns) {
    turnOutcome = "max_turns";
  } else if (guardAborted) {
    turnOutcome = "guard_aborted";
  } else if (thinkingExhausted) {
    turnOutcome = "thinking_exhausted";
  } else if (stopReason === "aborted" || stopReason === "error" || params.abortRequested) {
    turnOutcome = "aborted";
  } else if (!trimmed) {
    turnOutcome = "empty";
  } else {
    turnOutcome = "completed";
  }

  const effectiveText = trimmed || "(no final text response)";
  const rawChars = trimmed.length;
  let inlineReport = effectiveText;
  let truncated = false;
  let fullReportPath: string | undefined;

  if (effectiveText.length > INLINE_IDLE_REPORT_MAX_CHARS) {
    truncated = true;
    inlineReport = effectiveText.slice(0, INLINE_IDLE_REPORT_MAX_CHARS);
    try {
      fs.mkdirSync(params.artifactsDir, { recursive: true });
      const safeWid = params.runtimeWorkerId.replace(/[^a-zA-Z0-9._-]/g, "_");
      const absPath = path.join(params.artifactsDir, `report_${safeWid}_${params.reportSeq}.md`);
      fs.writeFileSync(absPath, effectiveText, "utf-8");
      fullReportPath = path.relative(params.challengeDir, absPath);
    } catch {
      // 落盘失败仍保留 truncated + rawChars 诚实标识
    }
  }

  const truncNote = truncated
    ? ` (truncated ${inlineReport.length}/${rawChars} chars; full text at ${fullReportPath ?? "artifacts/"})`
    : "";

  let summary: string;
  if (turnOutcome === "max_turns") {
    summary = `${params.workerId} (${params.title}) hit max_turns cap (${params.turns} turns, aborted mid-run — NOT completed)${truncNote}.`;
  } else if (turnOutcome === "guard_aborted") {
    summary = `${params.workerId} (${params.title}) stopped by L0 stream guard (${extractFruitGuardReason(trimmed)} — NOT completed)${truncNote}.`;
  } else if (turnOutcome === "thinking_exhausted") {
    summary = `${params.workerId} (${params.title}) exhausted max_tokens inside internal thinking with 0 visible output (NOT completed — avoid waking same stuck context without changing angle).`;
  } else if (turnOutcome === "aborted") {
    summary = `${params.workerId} (${params.title}) stopped via abort (stop_reason=${stopReason || "aborted"} — NOT completed)${truncNote}.`;
  } else if (turnOutcome === "empty") {
    summary = `${params.workerId} (${params.title}) settled with no final text response after ${params.turns} turn(s).`;
  } else {
    summary = `${params.workerId} (${params.title}) completed turn after ${params.turns} turn(s)${truncNote}.`;
  }

  return {
    turnOutcome,
    ...(stopReason ? { stopReason } : {}),
    inlineReport,
    truncated,
    rawChars,
    ...(fullReportPath ? { fullReportPath } : {}),
    summary,
  };
}

export interface TeammateRecoveryState {
  guardRetries: number;
  partialLengthRetries: number;
  zeroThinkingRetries: number;
}

/**
 * 队友侧流护栏中止（Issue #2）与 max_tokens 长度截断（Issue #5）的确定性原地纠偏决策：
 * - `[Fruit Guard: ...]`：至多 1 次短指令原地纠偏，避免一次思考复读直接静默结束队友；
 * - `stopReason === "length"` 有正文截断：至多 2 次续推；纯思考零输出：仅 1 次强制外化脚本纠偏，连续第 2 次立刻结算为 `thinking_exhausted` 通知 Lead。
 */
export function resolveTeammateTurnRecovery(params: {
  turnOutcome: WorkerTurnOutcome;
  stopReason?: string;
  rawReply: string;
  didCallTools: boolean;
  remainingMs: number;
  state: TeammateRecoveryState;
}): {
  prompt: string;
  action: "guard_abort_continue" | "length_continue";
  mode: string;
} | null {
  if (params.remainingMs <= 45_000 || params.didCallTools) return null;
  if (params.turnOutcome === "guard_aborted" && params.state.guardRetries < 1) {
    params.state.guardRetries += 1;
    const reason = extractFruitGuardReason(params.rawReply);
    return {
      action: "guard_abort_continue",
      mode: reason,
      prompt: `[GUARD RECOVERY] Your previous response was stopped by an L0 stream guard (${reason}). Stop repeating reasoning passages; immediately run 1 short concrete tool call or <=25-line script to verify your smallest hypothesis, or report what is proven and unresolved now.`,
    };
  }
  if (params.stopReason === "length") {
    if (params.rawReply.trim().length > 0 && params.state.partialLengthRetries < 2) {
      params.state.partialLengthRetries += 1;
      return {
        action: "length_continue",
        mode: "partial_text",
        prompt: "Your previous output hit max_tokens mid-response. Continue directly without repeating prior text—write smaller steps or issue your next tool call now.",
      };
    }
    if (params.rawReply.trim().length === 0 && params.state.zeroThinkingRetries < 1) {
      params.state.zeroThinkingRetries += 1;
      return {
        action: "length_continue",
        mode: "zero_output_thinking",
        prompt: "[THINKING BUDGET EXHAUSTED] You spent the entire max_tokens output limit inside internal thinking with 0 visible text and 0 tool calls. Stop mental calculation immediately: write a <=25-line Python/bash script to test your hypothesis empirically, or finish with a concise 4-anchor report.",
      };
    }
  }
  return null;
}

/** 构造原生 `--fork` 分叉分支的首条引导指令（紧接在继承的源会话历史前缀之后） */
export function buildForkBranchPrompt(opts: {
  workerId: string;
  sourceId: string;
  mode: CollabMode;
  workerDir: string;
  title: string;
  task: string;
  boundaries?: string;
  taskId?: string;
  forkHomomorphicTools?: boolean;
}): string {
  const toolRule = opts.forkHomomorphicTools
    ? "Do NOT repeat work already completed in the inherited context above. You are now a Depth=1 forked teammate (NOT Lead): use `team_message(to='lead', ...)` (and `team_tasks` for list/update) to coordinate, and do NOT call `team_spawn`, `team_fork`, `team_wait`, or `team_close`. Execute your assigned branch and end with a concise 4-anchor report: (1) Verdict, (2) Exact Anchors (`path:start-end` or reproducible cmd + verbatim output), (3) Artifacts, (4) Unresolved / Next."
    : "Do NOT repeat work already completed in the inherited context above. As a teammate you have `send_message` (and `team_tasks` in team mode), NOT `team_spawn`/`team_fork`. Execute your assigned branch and end with a concise 4-anchor report: (1) Verdict, (2) Exact Anchors (`path:start-end` or reproducible cmd + verbatim output), (3) Artifacts, (4) Unresolved / Next.";
  return [
    `[CONTEXT FORK] You are teammate '${opts.workerId}' (mode=${opts.mode}), forked directly from '${opts.sourceId}' with full prior context preserved.`,
    `Your new isolated writable workspace (effective cwd for all bash/file/pty tools; supersedes any earlier <cwd> in system metadata) is: ${opts.workerDir}`,
    ...(opts.boundaries?.trim() ? [`Scope boundaries (DO NOT overlap): ${opts.boundaries.trim()}`] : []),
    ...(opts.taskId ? [`Assigned Task ID: ${opts.taskId}`] : []),
    "",
    `## Forked Branch Mission: ${opts.title}`,
    opts.task,
    "",
    toolRule,
  ].join("\n");
}
