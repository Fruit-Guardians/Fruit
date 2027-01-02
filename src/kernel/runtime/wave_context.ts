/**
 * 波次探索上下文组装器（单职责模块，从 challenge_ipc.ts 拆出）：
 * 负责解析判断 Agent 下发的 `[context_mode / boundaries / focus_files]` 配方并构造 Explorer 初始 Prompt，
 * 保证 `clean` 独立视角模式物理隔离 Pinwhy 历史偏见与兄弟 workers/ 目录。
 */
import { readSafeFocusAttachments } from "../collab/delegation.js";
import type { ChallengeStateStore } from "../state/state_store.js";
import type {
  Challenge,
  DelegateContextMode,
} from "../core/types.js";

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
