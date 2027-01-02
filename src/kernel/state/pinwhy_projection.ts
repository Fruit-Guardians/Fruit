/**
 * Pinwhy 单一活跃认知状态投影（纯只读、零副作用、全消费者唯一事实解释口径）：
 *
 * 设计铁律（ADR-0021）：
 * 「记忆系统最重要的能力，不是记住更多，而是准确区分发生过什么、现在什么仍然成立，以及凭什么相信它。」
 * - `.pinwhy/events.jsonl` 保持 100% 不可变追加审计链（发生过什么）；
 * - 本模块提供唯一确定性只读投影 `projectActivePinwhy()`（现在什么仍然成立），
 *   供 `live_memory`、`snapshot_renderer`、`team`（Pass 2）、`critic` 与 `conclude` 共享完全一致的过滤语义，
 *   杜绝 4 套消费者各自手写 `replay()` 导致的口径分裂。
 */
import { replay, type PinwhyNode } from "../../../src/vendor/pinwhy-core/lib/core.js";
import { isFrameworkMetaNoise } from "./evidence_gate.js";

export const BOOTSTRAP_TITLE_RE = /^Environment bootstrap\b/i;

export function isBlockingAnomalyNode(n: { title?: unknown; tags?: unknown }): boolean {
  return (
    String(n.title ?? "").trim().startsWith("[BLOCKING") ||
    (Array.isArray(n.tags) && n.tags.includes("blocking_anomaly"))
  );
}

/** 归一化标题去重键（移除装饰标点与 `(carried)` 后缀，防止跨段复印造成 Xerox 重复节点） */
export function normalizeMemoryTitleKey(rawTitle: string): string {
  return rawTitle
    .replace(/\(\s*carried[^)]*\)/gi, " ")
    .replace(/^\[(?:BLOCKING|f\d+|fd\d+|hy\d+|i\d+)\]\s*/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "into", "via", "not",
  "pass", "verified", "confirmed", "found", "check", "test", "using", "local", "remote",
]);

function extractSignatureTokens(normTitle: string): Set<string> {
  const words = normTitle.match(/[a-z0-9_]{3,}|[\u4e00-\u9fa5]{2,}|\d+/g) ?? [];
  const out = new Set<string>();
  for (const w of words) {
    if (!STOP_WORDS.has(w)) out.add(w);
  }
  return out;
}

/** 提取标题中的数字/十六进制字面量指纹：不同偏移、端口、状态码、阶段号（如 0x78 vs 0x88、round 1 vs 2）绝不误判为近似重复 */
function extractNumericFingerprint(normTitle: string): string {
  const nums = normTitle.match(/\b(?:0x[0-9a-f]+|\d+)\b/gi) ?? [];
  return Array.from(new Set(nums.map((n) => n.toLowerCase()))).sort().join(",");
}

/**
 * 确定性防复印（Anti-Xerox）去重判定：
 * - 归一化标题完全相等（含去除 `(carried)` 尾巴）即判重；
 * - 仅当数字/十六进制指纹完全一致且有效词元 >= 4、词元 Jaccard >= 0.80 时判为近似重复，绝不误并不同偏移/阶段/状态码的独立事实。
 */
export function isDuplicateMemoryTitle(candidateTitle: string, existingTitles: Iterable<string>): boolean {
  const candNorm = normalizeMemoryTitleKey(candidateTitle);
  if (!candNorm) return true;
  const candTokens = extractSignatureTokens(candNorm);
  const candNums = extractNumericFingerprint(candNorm);
  for (const existing of existingTitles) {
    const existNorm = normalizeMemoryTitleKey(existing);
    if (!existNorm) continue;
    if (candNorm === existNorm) return true;
    if (candNums !== extractNumericFingerprint(existNorm)) continue;
    if (candTokens.size >= 4) {
      const existTokens = extractSignatureTokens(existNorm);
      if (existTokens.size >= 4) {
        let inter = 0;
        for (const t of candTokens) {
          if (existTokens.has(t)) inter += 1;
        }
        const union = candTokens.size + existTokens.size - inter;
        if (union > 0 && inter / union >= 0.80) return true;
      }
    }
  }
  return false;
}

export interface ActivePinwhyView {
  /** 当前仍成立的已证实事实（排除 bootstrap、collabTask、superseded、done 与框架元噪声） */
  facts: PinwhyNode[];
  /** 当前仍未解决的机制级阻塞异常（`status === "open"` 的 `[BLOCKING]` finding；已 `done` 关闭的不出现） */
  blockers: PinwhyNode[];
  /** 当前仍有效的已排除死路（排除 collabTask、superseded、done 与元噪声） */
  deadEnds: PinwhyNode[];
  /** 非阻塞类的其他活跃 finding / vuln */
  findings: PinwhyNode[];
  /** 未决假设与开放线索（排除 collabTask 与已关闭/已取代节点） */
  openHypotheses: PinwhyNode[];
  /** 活跃意图节点（供兼容遗留快照与任务展示） */
  activeIntents: PinwhyNode[];
  /** 原始最新回放图谱（供调用方按需读取 checkpoints 或 edges） */
  rawGraph: ReturnType<typeof replay>;
  counts: {
    totalNodes: number;
    activeFacts: number;
    openBlockers: number;
    resolvedBlockers: number;
    activeDeadEnds: number;
    supersededFacts: number;
  };
}

/**
 * 单一权威只读投影：将 `.pinwhy/events.jsonl` 还原为「此刻仍然成立」的干净认知视图。
 */
export function projectActivePinwhy(challengeDir: string): ActivePinwhyView {
  const rawGraph = replay(challengeDir);
  const allNodes = Object.values(rawGraph.nodes ?? {});
  const byNewest = (a: PinwhyNode, b: PinwhyNode) =>
    Number(b.updated ?? b.ts ?? 0) - Number(a.updated ?? a.ts ?? 0);

  const facts: PinwhyNode[] = [];
  const blockers: PinwhyNode[] = [];
  const deadEnds: PinwhyNode[] = [];
  const findings: PinwhyNode[] = [];
  const openHypotheses: PinwhyNode[] = [];
  const activeIntents: PinwhyNode[] = [];
  let resolvedBlockers = 0;
  let supersededFacts = 0;

  for (const n of allNodes) {
    const title = String(n.title ?? "").trim();
    const detail = String(n.detail ?? "");
    const status = String(n.status ?? "open");
    const isMetaNoise = isFrameworkMetaNoise(`${title} ${detail}`);

    if (n.type === "intent") {
      if (status === "open" || status === "active") activeIntents.push(n);
      continue;
    }
    if (n.collabTask === true) continue;
    if (n.type === "goal" || BOOTSTRAP_TITLE_RE.test(title)) continue;

    if (isBlockingAnomalyNode(n)) {
      if (status === "done" || status === "dead" || status === "refuted" || status === "superseded") {
        if (status === "done") resolvedBlockers += 1;
        continue;
      }
      if (!isMetaNoise) blockers.push(n);
      continue;
    }

    if (n.type === "fact") {
      if (status === "superseded") {
        supersededFacts += 1;
        continue;
      }
      if (status !== "open" && status !== "dead" && status !== "refuted" && !isMetaNoise) {
        facts.push(n);
      }
      continue;
    }

    if (n.type === "finding" || n.type === "vuln") {
      if (status !== "dead" && status !== "refuted" && status !== "superseded" && status !== "done" && !isMetaNoise) {
        findings.push(n);
      }
      continue;
    }

    if (status === "dead" || status === "refuted") {
      if (!isMetaNoise) deadEnds.push(n);
      continue;
    }

    if (status === "confirmed" && n.type !== "hypothesis") {
      if (!isMetaNoise) facts.push(n);
      continue;
    }

    if (n.type === "hypothesis" && status === "open" && !isMetaNoise) {
      openHypotheses.push(n);
    }
  }

  facts.sort(byNewest);
  blockers.sort(byNewest);
  deadEnds.sort(byNewest);
  findings.sort(byNewest);
  openHypotheses.sort(byNewest);
  activeIntents.sort(byNewest);

  return {
    facts,
    blockers,
    deadEnds,
    findings,
    openHypotheses,
    activeIntents,
    rawGraph,
    counts: {
      totalNodes: allNodes.length,
      activeFacts: facts.length,
      openBlockers: blockers.length,
      resolvedBlockers,
      activeDeadEnds: deadEnds.length,
      supersededFacts,
    },
  };
}

/**
 * 为温热/兜底 Conclude 生成极简活跃索引（<= 1600 chars，仅含 ID + 标题）：
 * 让模型明确知道图谱里已经记录了哪些事实与未解阻塞，只输出增量、关闭已解决阻塞或取代过期事实，彻底根治跨段 Xerox 复印。
 */
export function formatActivePinwhyIndexForConclude(challengeDir: string, maxChars = 1_600): string {
  let view: ActivePinwhyView;
  try {
    view = projectActivePinwhy(challengeDir);
  } catch {
    return "";
  }
  if (view.facts.length === 0 && view.blockers.length === 0 && view.deadEnds.length === 0) {
    return "";
  }
  const lines: string[] = [
    "Existing Active Pinwhy Index (DO NOT repeat these unchanged; emit ONLY new delta facts, mark resolved blockers in `resolved_blockers`, or supersede refined facts via `supersedes`):",
  ];
  if (view.blockers.length > 0) {
    lines.push("Open blockers (close via `resolved_blockers` if solved/explained this session):");
    for (const b of view.blockers.slice(0, 6)) {
      lines.push(`- [${b.id}] ${String(b.title ?? "").slice(0, 110)}`);
    }
  }
  if (view.facts.length > 0) {
    lines.push("Already confirmed facts (do NOT re-emit unless refining with `supersedes: [\"fN\"]`):");
    for (const f of view.facts.slice(0, 14)) {
      lines.push(`- [${f.id}] ${String(f.title ?? "").slice(0, 100)}`);
    }
  }
  if (view.deadEnds.length > 0) {
    lines.push("Already ruled-out dead ends (do NOT repeat):");
    for (const d of view.deadEnds.slice(0, 8)) {
      lines.push(`- [${d.id}] ${String(d.title ?? "").slice(0, 100)}`);
    }
  }
  const joined = lines.join("\n");
  return joined.length <= maxChars ? joined : `${joined.slice(0, maxChars - 24).trimEnd()}\n... (index truncated)`;
}
