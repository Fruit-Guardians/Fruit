/**
 * 执行期活工作记忆桥（Pinwhy Live Working Memory — 零 Worker 记账、零额外 LLM 调用、全量过 EvidenceGate）：
 *
 * 为什么需要？
 * - 此前 Pinwhy 图谱仅在 `preflight` 与 Pass/Segment 末尾 `conclude.ts` 写入，在长达 50–150 轮的
 *   单 Pass 深挖与多人协作期间实质上是“事后墓碑”——同会话 Compaction、新派生队友、Rewind 回溯和
 *   第 28 轮稀疏 Critic 都读不到刚被全队证实的硬事实与已排死路。
 *
 * 核心不变量：
 * 1. **Worker 零记账**：不向模型新增任何图谱写入工具；仅在 3 个低频高信噪比结构化边界由 L0 被动吸收
 *    （队友 4 锚点 `idle_report`、`team_tasks` 终态、稀疏 Critic JSON `exhausted_paths`；刻意不做自由 Markdown 压缩正文正则反解析）；
 * 2. **零幻觉污染**：写入前必须提取到真实工作区锚点或已检文件证据，并统一经 `store.recordValidatedNode()`
 *    过 `EvidenceGate` 核验且做归一化去重；无真实锚点的口头声称直接跳过，绝不刷假事实；
 * 3. **零 Prefix Cache 破坏 & 严守 `clean` 隔离**：仅在 Compaction 重注、新 `team` 队友初始提示、
 *    Rewind 重注与 Critic 体检 4 个天然边界投影 `<= 1200` 字符紧凑活视图；`mode="clean"` 严禁注入。
 */
import fs from "node:fs";
import path from "node:path";
import { replay } from "../../../src/vendor/pinwhy-core/lib/core.js";
import {
  isDuplicateMemoryTitle,
  projectActivePinwhy,
  type ActivePinwhyView,
} from "./pinwhy_projection.js";
import { isHarnessInternalRef } from "../security/scope_cross_run.js";
import { canonicalizePriorEpochText } from "./snapshot_renderer.js";
import type { ChallengeStateStore } from "./state_store.js";

export { projectActivePinwhy, type ActivePinwhyView };

/** L0 压缩重注段唯一锚点标记（单一事实源，供 compaction_policy 与 live_memory 共享且零循环依赖） */
export const REHYDRATION_SECTION_MARKER = "## Live Runtime State (Rehydrated by L0)";

export interface LiveMemoryTaskRecord {
  id: string;
  title: string;
  status: string;
  result_summary?: string;
  evidence_paths?: string[];
}

const MAX_LIVE_MEMORY_FACTS = 8;
const MAX_LIVE_MEMORY_DEAD_ENDS = 6;
const DEFAULT_LIVE_MEMORY_MAX_CHARS = 1_200;

const ANCHOR_PATH_RE =
  /(?:`([^`\n]{2,180})`|((?:\.\.\/\.\.\/ro\/|ro\/|artifacts\/|workers\/[A-Za-z0-9._-]+\/)[A-Za-z0-9._/@:-]+))/g;

function collectExistingTitles(challengeDir: string): string[] {
  const titles: string[] = [];
  try {
    const graph = replay(challengeDir);
    for (const n of Object.values(graph.nodes)) {
      if (n.collabTask || n.status === "superseded" || n.status === "done") continue;
      if (typeof n.title === "string" && n.title.trim()) {
        titles.push(n.title);
      }
    }
  } catch {
    // 图谱为空或尚未初始化时返回空数组
  }
  return titles;
}

/** 将候选锚点引用规范化并校验其指向 challengeDir 内真实存在的非内部文件 */
function resolveVerifiedAnchorPath(
  rawRef: string,
  challengeDir: string,
  workerDir?: string,
): string | null {
  const cleaned = rawRef.trim().replace(/^["'`(<[]+|["'`>),.;:\]]+$/g, "");
  if (!cleaned || cleaned.length > 200 || /^https?:\/\//i.test(cleaned)) return null;
  const fileOnly = cleaned.replace(/:\d+(?:-\d+)?$/, "").trim();
  if (!fileOnly || fileOnly.includes(" ") || fileOnly === "none") return null;
  if (isHarnessInternalRef(challengeDir, fileOnly, workerDir)) return null;

  const candidates: string[] = [];
  if (path.isAbsolute(fileOnly)) {
    candidates.push(fileOnly);
  } else {
    if (workerDir) candidates.push(path.resolve(workerDir, fileOnly));
    candidates.push(path.resolve(challengeDir, fileOnly));
    if (fileOnly.startsWith("../../")) {
      candidates.push(path.resolve(challengeDir, fileOnly.slice(6)));
    }
  }
  for (const abs of candidates) {
    try {
      const st = fs.statSync(abs);
      if (st.isFile()) {
        const rel = path.relative(challengeDir, abs).split(path.sep).join("/");
        if (rel && !rel.startsWith("..") && !isHarnessInternalRef(challengeDir, rel)) {
          return cleaned.includes(":") && /:\d+(?:-\d+)?$/.test(cleaned)
            ? `${rel}${cleaned.slice(fileOnly.length)}`
            : rel;
        }
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

function extractVerifiedAnchorsFromText(
  text: string,
  challengeDir: string,
  workerDir?: string,
  limit = 4,
): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const re = new RegExp(ANCHOR_PATH_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const raw = (m[1] ?? m[2] ?? "").trim();
    if (!raw) continue;
    // 反引号里可能包含整条命令，逐词探测真实路径
    const tokens = raw.includes(" ") ? raw.split(/\s+/) : [raw];
    for (const tok of tokens) {
      const verified = resolveVerifiedAnchorPath(tok, challengeDir, workerDir);
      if (verified && !seen.has(verified)) {
        seen.add(verified);
        found.push(verified);
        if (found.length >= limit) return found;
      }
    }
  }
  return found;
}

function extractSection(report: string, headingRe: RegExp): string {
  const lines = report.split(/\r?\n/);
  let capturing = false;
  const buf: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!capturing) {
      if (headingRe.test(trimmed)) {
        capturing = true;
        const inlineRest = trimmed.replace(headingRe, "").trim();
        if (inlineRest) buf.push(inlineRest);
      }
      continue;
    }
    // 遇到下一个编号锚点或 Markdown 二/三级标题即停止（兼容 `(2)` / `2.` / `2)` / `###` / `**...**`）
    if (
      /^(?:#{1,4}\s+|(?:(?:\(\d+\)|\d+[.)]|[-*])\s*)?\*{0,2}(?:Verdict|Exact Anchors|Artifacts|Unresolved|Next)\*{0,2}\s*[:：-])/i.test(
        trimmed,
      )
    ) {
      break;
    }
    buf.push(line);
  }
  return buf.join("\n").trim();
}

export interface LiveMemoryIngestResult {
  factsAdded: number;
  deadEndsAdded: number;
  skipped: number;
}

/**
 * 边界 1：从队友已完成的 4 锚点 `idle_report` 自动沉淀已证事实或已排除死路（严格要求真实文件锚点 + 去重 + EvidenceGate）。
 */
export function ingestTeammateReportToPinwhy(
  store: ChallengeStateStore,
  opts: {
    workerId: string;
    title: string;
    reportText: string;
    turnOutcome?: string;
    workerDir?: string;
  },
): LiveMemoryIngestResult {
  if (opts.turnOutcome && opts.turnOutcome !== "completed") {
    return { factsAdded: 0, deadEndsAdded: 0, skipped: 1 };
  }
  const text = opts.reportText.trim();
  if (!text) return { factsAdded: 0, deadEndsAdded: 0, skipped: 1 };

  const verdictBlock = extractSection(
    text,
    /^(?:#{1,4}\s+)?(?:(?:\(\d+\)|\d+[.)]|[-*])\s*)?\*{0,2}Verdict\*{0,2}\s*[:：-]?\s*/i,
  );
  if (!verdictBlock) return { factsAdded: 0, deadEndsAdded: 0, skipped: 1 };

  const verdictHead = verdictBlock.split(/\r?\n/)[0].trim();
  const isRuledOut = /\b(?:ruled[\s-]?out|dead[\s-]?end|not\s+vulnerable|mitigated|disproved|refuted|false\s+positive)\b/i.test(verdictHead);
  const isConfirmed = !isRuledOut && /\b(?:confirmed|verified|proven|exploitable|found)\b/i.test(verdictHead);
  if (!isConfirmed && !isRuledOut) {
    return { factsAdded: 0, deadEndsAdded: 0, skipped: 1 };
  }

  const anchorsBlock = extractSection(
    text,
    /^(?:#{1,4}\s+)?(?:(?:\(\d+\)|\d+[.)]|[-*])\s*)?\*{0,2}Exact Anchors\*{0,2}\s*[:：-]?\s*/i,
  );
  const artifactsBlock = extractSection(
    text,
    /^(?:#{1,4}\s+)?(?:(?:\(\d+\)|\d+[.)]|[-*])\s*)?\*{0,2}Artifacts\*{0,2}\s*[:：-]?\s*/i,
  );
  const verifiedAnchors = extractVerifiedAnchorsFromText(
    `${anchorsBlock}\n${artifactsBlock}\n${verdictBlock}`,
    store.challengeDir,
    opts.workerDir,
    4,
  );
  if (verifiedAnchors.length === 0) {
    return { factsAdded: 0, deadEndsAdded: 0, skipped: 1 };
  }

  const summaryLine = verdictBlock.replace(/\s+/g, " ").trim().slice(0, 200);
  const nodeTitle = `${opts.title.trim().slice(0, 60)}: ${summaryLine}`.slice(0, 160);
  const existing = collectExistingTitles(store.challengeDir);
  if (isDuplicateMemoryTitle(nodeTitle, existing)) {
    return { factsAdded: 0, deadEndsAdded: 0, skipped: 1 };
  }

  const anchorStr = verifiedAnchors.join(", ");
  const detail = `${summaryLine} [anchors: ${anchorStr}]`.slice(0, 460);
  if (isConfirmed) {
    const res = store.recordValidatedNode({
      type: "fact",
      status: "confirmed",
      confidence: "confirmed",
      title: nodeTitle,
      detail,
      evidence_artifact: verifiedAnchors[0],
      author: opts.workerId,
    });
    return res.downgraded ? { factsAdded: 0, deadEndsAdded: 0, skipped: 1 } : { factsAdded: 1, deadEndsAdded: 0, skipped: 0 };
  }

  const res = store.recordValidatedNode({
    type: "hypothesis",
    status: "dead",
    confidence: "confirmed",
    title: nodeTitle,
    detail,
    evidence_artifact: verifiedAnchors[0],
    excluded_scope: opts.title.trim().slice(0, 120) || summaryLine.slice(0, 120),
    failure_class: "verified_mitigated",
    target_scope: verifiedAnchors[0],
    author: opts.workerId,
  });
  return res.downgraded ? { factsAdded: 0, deadEndsAdded: 0, skipped: 1 } : { factsAdded: 0, deadEndsAdded: 1, skipped: 0 };
}

/**
 * 边界 2：共享任务板（`team_tasks`）进入 `done` 或 `abandoned` 终态时，若带真实 `evidence_paths`，自动沉淀至 Pinwhy。
 */
export function ingestTaskTerminalToPinwhy(
  store: ChallengeStateStore,
  task: LiveMemoryTaskRecord,
  actor: string,
): LiveMemoryIngestResult {
  if (task.status !== "done" && task.status !== "abandoned") {
    return { factsAdded: 0, deadEndsAdded: 0, skipped: 1 };
  }
  const summary = (task.result_summary ?? "").trim();
  const rawPaths = task.evidence_paths ?? [];
  if (!summary || rawPaths.length === 0) {
    return { factsAdded: 0, deadEndsAdded: 0, skipped: 1 };
  }
  const verified = rawPaths
    .map((p) => resolveVerifiedAnchorPath(p, store.challengeDir))
    .filter((p): p is string => Boolean(p));
  if (verified.length === 0) {
    return { factsAdded: 0, deadEndsAdded: 0, skipped: 1 };
  }

  const nodeTitle = `[${task.id}] ${task.title.slice(0, 70)} — ${summary.slice(0, 90)}`.slice(0, 160);
  const existing = collectExistingTitles(store.challengeDir);
  if (isDuplicateMemoryTitle(nodeTitle, existing)) {
    return { factsAdded: 0, deadEndsAdded: 0, skipped: 1 };
  }

  const detail = `${summary.slice(0, 320)} [evidence: ${verified.slice(0, 3).join(", ")}]`;
  if (task.status === "done") {
    const res = store.recordValidatedNode({
      type: "fact",
      status: "confirmed",
      confidence: "confirmed",
      title: nodeTitle,
      detail,
      evidence_artifact: verified[0],
      author: actor,
    });
    return res.downgraded ? { factsAdded: 0, deadEndsAdded: 0, skipped: 1 } : { factsAdded: 1, deadEndsAdded: 0, skipped: 0 };
  }

  const res = store.recordValidatedNode({
    type: "hypothesis",
    status: "dead",
    confidence: "confirmed",
    title: nodeTitle,
    detail,
    evidence_artifact: verified[0],
    excluded_scope: task.title.slice(0, 120),
    failure_class: "verified_mitigated",
    target_scope: verified[0],
    author: actor,
  });
  return res.downgraded ? { factsAdded: 0, deadEndsAdded: 0, skipped: 1 } : { factsAdded: 0, deadEndsAdded: 1, skipped: 0 };
}

/**
 * 边界 3：稀疏 Critic 核验真实文件后给出的 `exhausted_paths` 沉淀至 Pinwhy（必须具备真实已检文件锚点）。
 */
export function ingestCriticExhaustedToPinwhy(
  store: ChallengeStateStore,
  exhaustedPaths: string[],
  filesInspected: string[],
  author = "sparse-critic",
): LiveMemoryIngestResult {
  if (!exhaustedPaths.length || !filesInspected.length) {
    return { factsAdded: 0, deadEndsAdded: 0, skipped: exhaustedPaths.length };
  }
  const fallbackAnchor = filesInspected
    .map((f) => resolveVerifiedAnchorPath(f, store.challengeDir))
    .find((f): f is string => Boolean(f));
  if (!fallbackAnchor) {
    return { factsAdded: 0, deadEndsAdded: 0, skipped: exhaustedPaths.length };
  }

  const existing = collectExistingTitles(store.challengeDir);
  let deadEndsAdded = 0;
  let skipped = 0;
  for (const raw of exhaustedPaths.slice(0, 3)) {
    const item = raw.trim();
    if (!item) continue;
    if (isDuplicateMemoryTitle(item, existing)) {
      skipped += 1;
      continue;
    }
    existing.push(item);
    const localAnchor = extractVerifiedAnchorsFromText(item, store.challengeDir, undefined, 1)[0] ?? fallbackAnchor;
    const res = store.recordValidatedNode({
      type: "hypothesis",
      status: "dead",
      confidence: "static-confirmed",
      title: item.slice(0, 150),
      detail: `${item.slice(0, 320)} [critic-verified via ${localAnchor}]`,
      evidence_artifact: localAnchor,
      excluded_scope: item.slice(0, 120),
      failure_class: "verified_mitigated",
      target_scope: localAnchor,
      author,
    });
    if (res.downgraded) skipped += 1;
    else deadEndsAdded += 1;
  }
  return { factsAdded: 0, deadEndsAdded, skipped };
}

/**
 * 紧凑活工作记忆只读投影（<= 1200 chars，用于 Compaction 重注、新 `team` 队友初始提示与 Rewind 重注）：
 * 统一复用 `projectActivePinwhy()` 单一解释口径（零 `superseded`/已解阻塞/`collabTask`/`bootstrap`/元噪声），
 * 并规范化跨 Epoch 旧 IP。
 */
export function renderLiveWorkingMemoryBlock(
  store: ChallengeStateStore,
  maxChars = DEFAULT_LIVE_MEMORY_MAX_CHARS,
): string {
  let view: ActivePinwhyView;
  try {
    view = projectActivePinwhy(store.challengeDir);
  } catch {
    return "";
  }
  const assets = store.getAssets();
  const facts = view.facts.slice(0, MAX_LIVE_MEMORY_FACTS);
  const blockers = view.blockers.slice(0, 3);
  const deadEnds = view.deadEnds.slice(0, MAX_LIVE_MEMORY_DEAD_ENDS);

  if (facts.length === 0 && blockers.length === 0 && deadEnds.length === 0) return "";

  const lines: string[] = [];
  if (blockers.length > 0) {
    lines.push("### Open Blocking Anomalies (Live Pinwhy)");
    for (const b of blockers) {
      const title = canonicalizePriorEpochText(String(b.title ?? "").replace(/\s+/g, " ").trim().slice(0, 140), assets);
      lines.push(`- [${b.id}] ${title}`);
    }
  }
  if (facts.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push("### Verified Team Facts (Live Pinwhy)");
    for (const f of facts) {
      const title = canonicalizePriorEpochText(String(f.title ?? "").replace(/\s+/g, " ").trim().slice(0, 140), assets);
      lines.push(`- [${f.id}] ${title}`);
    }
  }
  if (deadEnds.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push("### Confirmed Ruled-Out / Dead Ends (Do NOT Repeat)");
    for (const d of deadEnds) {
      const titleClean = String(d.title ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
      const scope = String(d.excluded_scope ?? "").replace(/\s+/g, " ").trim();
      const scopeRedundant =
        !scope ||
        scope.toLowerCase() === titleClean.toLowerCase() ||
        titleClean.toLowerCase().startsWith(scope.slice(0, 48).toLowerCase());
      const raw = `${titleClean}${!scopeRedundant ? ` [scope=${scope.slice(0, 60)}]` : ""}`;
      lines.push(`- [${d.id}] ${canonicalizePriorEpochText(raw, assets)}`);
    }
  }

  const joined = lines.join("\n").trim();
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, Math.max(120, maxChars - 36)).trimEnd()}\n... (live Pinwhy truncated)`;
}
