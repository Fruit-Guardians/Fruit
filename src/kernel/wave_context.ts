/**
 * 波次探索上下文组装器（单职责模块，从 challenge_ipc.ts 拆出）：
 * 负责解析判断 Agent 下发的 `[context_mode / boundaries / focus_files]` 配方并构造 Explorer 初始 Prompt，
 * 保证 `clean` 独立视角模式物理隔离 Pinwhy 历史偏见与兄弟 workers/ 目录。
 */
import { isCleanIsolatedPath, isHarnessInternalRef } from "./collab_mailbox.js";
import { readSafeFocusAttachments } from "./delegation.js";
import { judgeReadFileRef } from "./evidence_index.js";
import { listSharedPtySessions } from "./pty_tool.js";
import type { ChallengeStateStore } from "./state_store.js";
import type {
  Challenge,
  DelegateContextMode,
  FrontierCoverageSummary,
  LiveWorkerSpawnSpec,
  PreflightResult,
} from "./types.js";

export interface IntentContextSpec {
  contextMode: DelegateContextMode;
  boundaries?: string;
  focusFiles: string[];
}

/**
 * 从 Pinwhy intent 的 detail 元数据标签解析判断 Agent 指定的上下文配方（context_mode / boundaries / focus_files）。
 */
export function extractIntentContextSpec(detail?: string): IntentContextSpec {
  const raw = String(detail ?? "");
  const modeMatch = /\[context_mode=(clean|shared_facts|assets_only)\]/i.exec(raw);
  const parsedMode = modeMatch?.[1]?.toLowerCase();
  const contextMode: DelegateContextMode =
    parsedMode === "clean" ? "clean" : parsedMode === "assets_only" ? "assets_only" : "shared_facts";
  const boundMatch = /\[boundaries=([^\]]+)\]/i.exec(raw);
  const filesMatch = /\[focus_files=([^\]]+)\]/i.exec(raw);
  const focusFiles = filesMatch?.[1]
    ? filesMatch[1].split(",").map((s) => s.trim()).filter(Boolean)
    : [];
  return {
    contextMode,
    boundaries: boundMatch?.[1]?.trim() || undefined,
    focusFiles,
  };
}

/** 组装 Stage 1（Pass 1 首轮快速突击）初始提示词 */
export function buildStage1InitialPrompt(opts: {
  challenge: Challenge;
  store: ChallengeStateStore;
  workerId: string;
  briefing: string;
}): string {
  const { challenge: ch, store, workerId, briefing } = opts;
  return [
    `Challenge: ${ch.unique_code} — ${ch.name}`,
    `Target flags to capture: ${ch.flag_count}`,
    `Read-only shared files (attachments/SourceMaps): ${store.roDir}`,
    `Your isolated writable workspace: ${store.ensureWorkerDir(workerId)}`,
    "",
    "## Preflight Briefing",
    briefing,
    "",
    "Begin investigation and capture all flags.",
  ].join("\n");
}

/**
 * 按判断 Agent 指定的上下文配方组装波次 Explorer 初始提示：
 * - `clean` 模式：剥离 Pinwhy 历史假设/死胡同快照，仅注入客观目标、显式边界与聚焦文件（并屏蔽兄弟 workers/）；
 * - `shared_facts` 模式：挂载聚焦 Pinwhy 快照 + 边界 + 聚焦文件。
 */
export function buildWaveExplorerPrompt(opts: {
  challenge: Challenge;
  challengeDir: string;
  store: ChallengeStateStore;
  wid: string;
  idx: number;
  k: number;
  wave: number;
  wantsSniper: boolean;
  isWorkSteal: boolean;
  intent?: { id: string; title?: string; detail?: string } | null;
}): { prompt: string; isCleanMode: boolean } {
  const { challenge: ch, challengeDir, store, wid, idx, k, wave, wantsSniper, isWorkSteal, intent } = opts;
  const ctxSpec = extractIntentContextSpec(intent?.detail);
  const isCleanMode = ctxSpec.contextMode === "clean";
  const focusBlock = readSafeFocusAttachments(challengeDir, ctxSpec.focusFiles, {
    blockPeerWorkers: isCleanMode,
  }).textBlock;
  const snapshot = isCleanMode
    ? ""
    : store.renderCompactSnapshot(6000, intent?.id, ctxSpec.contextMode === "assets_only" ? "assets_only" : "full");
  const prompt = [
    `Challenge: ${ch.unique_code} — ${ch.name} (Parallel Explorer ${idx + 1}/${k}, Wave ${wave}, mode=${ctxSpec.contextMode}${wantsSniper ? ", Sniper" : ""}${isWorkSteal ? ", Work-Steal" : ""})`,
    `Read-only shared files: ${store.roDir}`,
    `Your isolated writable workspace: ${store.ensureWorkerDir(wid)}`,
    `Active targets: ${store.getActiveTargets().join(", ")}`,
    ...(ctxSpec.boundaries ? [`Boundaries (do NOT touch/overlap): ${ctxSpec.boundaries}`] : []),
    ...(snapshot ? ["", snapshot] : []),
    ...(focusBlock ? ["", "## Judge-Selected Focus Files", focusBlock] : []),
    "",
    intent
      ? `## Your Assigned Intent [${intent.id}]\nTitle: ${intent.title}\nTask: ${intent.detail ?? intent.title}\n${isCleanMode ? "You are running in CLEAN unanchored mode: analyze independently from first-hand observations and ro/ inputs without relying on prior assumptions." : "Focus strictly on this non-destructive angle without modifying shared target credentials/services."}`
      : "Continue on an unexplored angle to capture remaining flags.",
  ].join("\n");
  return { prompt, isCleanMode };
}

/**
 * 为 Lead 动态派发的 Worker 组装初始提示词：
 * - `clean` 模式：刻意不挂载 Pinwhy 主观图谱并开启物理目录隔离防确认偏误，
 *   但解耦透传当前 Epoch 的客观基础设施（已验凭据、立足点与共享 PTY 隧道名），避免重复登录/重搭隧道；
 * - `shared_facts` 模式：挂载压缩后的已确认事实快照与 Lead 精选的精确切片摘录，用于接力攻坚。
 */
export function buildLiveWorkerPrompt(opts: {
  challenge: Challenge;
  challengeDir: string;
  store: ChallengeStateStore;
  preflight: PreflightResult;
  workerId: string;
  spec: LiveWorkerSpawnSpec;
  tier: "fast" | "sniper";
}): { prompt: string; isCleanMode: boolean } {
  const { challenge, challengeDir, store, preflight, workerId, spec, tier } = opts;
  const contextMode: DelegateContextMode =
    spec.context_mode === "shared_facts" || spec.context_mode === "assets_only" ? spec.context_mode : "clean";
  const isCleanMode = contextMode === "clean";
  const isOpenAssessment = challenge.flag_count <= 0;
  const workerDir = store.ensureWorkerDir(workerId);

  const lines: string[] = [
    isOpenAssessment
      ? `Mission: ${challenge.unique_code} — ${challenge.name} (open security assessment)`
      : `Challenge: ${challenge.unique_code} — ${challenge.name} (${store.acceptedFlagCount()}/${challenge.flag_count} flags accepted)`,
    `Worker ID: ${workerId} | Role Tier: ${tier} | Context Mode: ${contextMode}`,
    `Read-only shared files (attachments/SourceMaps): ${store.roDir}`,
    `Your isolated writable workspace: ${workerDir}`,
    "",
    "## Preflight Briefing",
    preflight.briefing,
    "",
    `## Assigned Mission: ${spec.title}`,
    spec.task,
  ];

  if (spec.boundaries?.trim()) {
    lines.push("", `## Explicit Scope Boundaries (DO NOT duplicate or touch)\n${spec.boundaries.trim()}`);
  }

  if (spec.focus_files?.length) {
    const excerpts: string[] = [];
    for (const rel of spec.focus_files.slice(0, 6)) {
      if (isHarnessInternalRef(challengeDir, rel)) continue;
      if (isCleanMode && isCleanIsolatedPath(challengeDir, rel)) continue;
      const content = judgeReadFileRef(challengeDir, rel, 100);
      if (!content.startsWith("Error:")) {
        excerpts.push(content);
      }
    }
    if (excerpts.length > 0) {
      lines.push("", "## Lead-Curated Focus Files (First-Hand Excerpts)", ...excerpts);
    }
  }

  const verificationHint = isOpenAssessment
    ? "Record each empirically verified security finding with `record_finding(...)` and concrete first-hand evidence."
    : "Verify any candidate flag with `submit_flag`.";

  if (isCleanMode) {
    // 客观基建与主观偏见解耦：clean 模式严禁挂载 Pinwhy 主观推理/假设，但可挂载当前 Epoch 的已验凭据与共享 PTY 隧道名
    const assets = store.getAssets();
    const curEpoch = assets.instance_epoch;
    const validCreds = assets.credentials.filter((c) => c.epoch === curEpoch).slice(-4);
    const activePivots = (assets.pivots ?? []).filter((p) => p.epoch === curEpoch).slice(-4);
    const sharedPtys = listSharedPtySessions(challenge.unique_code).slice(0, 4);
    if (validCreds.length > 0 || activePivots.length > 0 || sharedPtys.length > 0) {
      const infraLines: string[] = ["", "## Verified Objective Access Infrastructure (No Prior Hypotheses)"];
      for (const c of validCreds) {
        infraLines.push(`- Cred [${c.kind}]: principal=${c.principal} secret=${c.secret.slice(0, 80)} scope=${c.scope}`);
      }
      for (const p of activePivots) {
        infraLines.push(`- Pivot ${p.host} (${p.access}${p.via ? `, via=${p.via}` : ""}${p.pty_session ? `, pty=${p.pty_session}` : ""})`);
      }
      if (sharedPtys.length > 0) {
        infraLines.push(`- Live shared PTY sessions (reusable via pty scope='shared'): ${sharedPtys.map((s) => s.name).join(", ")}`);
      }
      lines.push(...infraLines);
    }
    lines.push(
      "",
      "## Independent Clean Context",
      `You are running in CLEAN context mode with peer worker directories and .pinwhy/ physically isolated. Test your assigned hypothesis from first principles and raw evidence only. Lead coordinates multi-worker parallelism—do not call parallel delegate({tasks:[...]}); reserve delegate for single advisor/reverser help when stuck. ${verificationHint}`,
    );
  } else if (contextMode === "assets_only") {
    lines.push(
      "",
      "## Anti-Anchor Verified Assets & Blocking Anomalies",
      store.renderCompactSnapshot(3200, undefined, "assets_only"),
      "",
      "Use only hard assets, capability frontier, blocking anomalies and scoped tried methods above; do not rely on broad prior dead-end narratives. Explain blocking anomalies with minimal differential experiments before expanding fuzzing; do not call parallel delegate({tasks:[...]}) and submit any verified flag with `submit_flag`.",
    );
  } else {
    lines.push(
      "",
      "## Shared Confirmed Facts & Assets Snapshot",
      store.renderCompactSnapshot(2800),
      "",
      `Build directly on verified facts/credentials/pivots above, avoid already-refuted dead ends, do not call parallel delegate({tasks:[...]}) (Lead manages parallelism), and ${isOpenAssessment ? "record each verified finding with `record_finding(...)`." : "submit any verified flag with `submit_flag`."}`,
    );
  }

  return { prompt: lines.join("\n"), isCleanMode };
}

/** 汇总跨 Worker 全局覆盖账本（Stigmergy 地图），防重复试探并高亮独有异常 */
export function buildFrontierCoverage(
  store: ChallengeStateStore,
  challengeCode: string,
  workerAnomalies: Array<{ workerId: string; anomalies: string[] }>,
): FrontierCoverageSummary | undefined {
  const assets = store.getAssets();
  const curEpoch = assets.instance_epoch;
  const epCounts = new Map<string, { statuses: Set<number>; hits: number }>();
  for (const a of assets.attempts ?? []) {
    const k = `${a.method || "GET"} ${a.endpoint}`;
    const cur = epCounts.get(k) ?? { statuses: new Set<number>(), hits: 0 };
    if (typeof a.status === "number") cur.statuses.add(a.status);
    cur.hits += 1;
    epCounts.set(k, cur);
  }
  for (const ep of assets.endpoints ?? []) {
    const k = `${ep.method || "GET"} ${ep.path}`;
    const cur = epCounts.get(k) ?? { statuses: new Set<number>(), hits: 0 };
    if (typeof ep.status === "number") cur.statuses.add(ep.status);
    if (cur.hits === 0) cur.hits = 1;
    epCounts.set(k, cur);
  }
  const testedEndpoints = Array.from(epCounts.entries())
    .sort((a, b) => b[1].hits - a[1].hits)
    .slice(0, 12)
    .map(([k, v]) => `${k}${v.statuses.size > 0 ? ` [${Array.from(v.statuses).join(",")}]` : ""} (x${v.hits})`);

  const anomalies: string[] = [];
  const seenAnom = new Set<string>();
  for (const item of workerAnomalies) {
    for (const a of item.anomalies) {
      if (!seenAnom.has(a) && anomalies.length < 6) {
        seenAnom.add(a);
        anomalies.push(`${item.workerId}: ${a}`);
      }
    }
  }
  const verifiedCreds = assets.credentials.filter((c) => c.epoch === curEpoch).length;
  const sharedPtys = listSharedPtySessions(challengeCode).map((s) => s.name);
  if (testedEndpoints.length === 0 && anomalies.length === 0 && verifiedCreds === 0 && sharedPtys.length === 0) {
    return undefined;
  }
  return {
    tested_endpoints: testedEndpoints,
    anomalous_surfaces: anomalies,
    verified_credentials: verifiedCreds,
    shared_ptys: sharedPtys,
  };
}

/** 剥离不可信标签与 L0 预算尾部，提取 <=140 字的单行工具结果摘要供 Lead 实时判断活 Worker 状态 */
export function formatConciseResultPreview(toolName: string, rawText: string, isError?: boolean): string {
  const cleaned = rawText
    .replace(/^<untrusted_tool_output[^>]*>\s*/i, "")
    .replace(/\s*<\/untrusted_tool_output>[\s\S]*$/i, "")
    .replace(/\n\n\[(?:Budget:|TEAM SYNC|FLAG |DOOM-LOOP)[\s\S]*$/i, "")
    .trim();
  const lines = cleaned
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return `${toolName}: (empty${isError ? ", error" : ""})`;
  // 优先挑含 HTTP 状态码 / 报错 / 关键命中信息的行，否则取末行（最新输出）
  const signal =
    lines.find((l) => /(?:HTTP\/\d|status[=: ]+\d{3}|403|404|500|Traceback|Error:|Exception|FLAG|ACCEPTED|blocked)/i.test(l)) ??
    lines[lines.length - 1];
  const compact = signal.replace(/\s+/g, " ").slice(0, 120);
  return `${toolName}${isError ? "[err]" : ""}: ${compact}`;
}
