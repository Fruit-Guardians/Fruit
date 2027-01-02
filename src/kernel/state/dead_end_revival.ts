/**
 * 客观前置状态阶梯与结构化死胡同复活（单一事实源，供 `state_store.ts` 调用）：
 * - `computeCapabilityProfile`：仅基于当前 Epoch 真实客观硬资产（已验收 Flag、已确认立足点 Pivot、有效凭据桶与内网子网）
 *   计算状态层级，彻底不依赖脆弱的终端正则里程碑打分；
 * - `computeReopenTier` / `reopenDeadEndByTier` / `reopenBlockedDeadEnds`：仅在客观前置状态真实跃迁且结构化
 *   `failure_class` / `target_scope` 相关时按层级有界复活（每层最多 3 条）。
 */
import crypto from "node:crypto";
import { patchNode, replay } from "../../../src/vendor/pinwhy-core/lib/core.js";
import { hasValidEvidenceArtifact, normalizeFailureClass } from "./evidence_gate.js";
import type { AssetRegistry, FailureClass } from "../core/types.js";

const PIVOT_ACCESS_WEIGHT: Record<string, number> = {
  discovered: 2,
  unauth: 5,
  pivot_only: 10,
  user: 20,
  root: 35,
};

/** 客观状态阶梯：仅按已验收 Flag、立足点权限、去重凭据桶与内网子网计分，不受脆弱正则输出噪声干扰 */
export function computeCapabilityProfile(
  assets: AssetRegistry,
  acceptedFlags: number,
): { level: number; score: number } {
  const epoch = assets.instance_epoch;
  let level = acceptedFlags > 0 ? 4 : 0;
  let score = acceptedFlags * 100;
  const activePivots = (assets.pivots ?? []).filter((p) => p.epoch === epoch);
  if (activePivots.length > 0) {
    const bestAccess = activePivots.reduce((best, p) => Math.max(best, PIVOT_ACCESS_WEIGHT[p.access] ?? 0), 0);
    score += bestAccess;
    if (bestAccess >= 20) level = Math.max(level, 3);
    else if (bestAccess >= 5) level = Math.max(level, 1);
  }
  const credBuckets = new Set(
    assets.credentials
      .filter((c) => c.epoch === epoch || c.epoch === undefined)
      .map((c) => `${c.kind}@${c.scope.trim().toLowerCase()}`),
  );
  if (credBuckets.size > 0) level = Math.max(level, 1);
  score += Math.min(4, credBuckets.size) * 6;
  const subnets = new Set(
    assets.internal_hosts
      .filter((h) => h.epoch === epoch)
      .map((h) => h.ip.split(".").slice(0, 3).join(".")),
  );
  if (subnets.size > 0) level = Math.max(level, 2);
  score += Math.min(3, subnets.size) * 6;
  return { level, score };
}

/** 由当前客观硬资产派生「前置状态层级指纹」，权限/资产每跃迁一层允许再评估一次相关死胡同 */
export function computeReopenTier(assets: AssetRegistry, acceptedFlags: number): string {
  const epoch = assets.instance_epoch;
  const pivots = Array.from(new Set((assets.pivots ?? []).filter((p) => p.epoch === epoch).map((p) => p.access))).sort();
  const creds = Array.from(
    new Set(assets.credentials.filter((c) => c.epoch === epoch || c.epoch === undefined).map((c) => `${c.kind}@${c.scope}`)),
  ).sort();
  const subnets = Array.from(
    new Set(
      assets.internal_hosts
        .filter((h) => h.epoch === epoch)
        .map((h) => h.ip.split(".").slice(0, 3).join(".")),
    ),
  ).sort();
  const raw = `f${acceptedFlags}|pv:${pivots.join(",")}|c:${creds.length}|h:${subnets.length}`;
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 10);
}

/** 手动复活单条死胡同，与解锁复活同样按前置状态层级计次（同层级最多一次） */
export function reopenDeadEndByTier(
  challengeDir: string,
  assets: AssetRegistry,
  acceptedFlags: number,
  nodeId: string,
  by = "reasoner",
): boolean {
  const g = replay(challengeDir);
  const existing = g.nodes[nodeId];
  if (!existing || (existing.status !== "dead" && existing.status !== "refuted")) return false;
  if (String(existing.detail ?? "").includes("[VerifierGate] Quarantined")) return false;
  const tier = computeReopenTier(assets, acceptedFlags);
  if (String(existing.detail ?? "").includes(`[ReopenedTier=${tier}]`)) return false;
  try {
    const marker = `[reopened-once] [ReopenedTier=${tier}]`;
    const nextDetail = existing.detail ? `${existing.detail}\n${marker}` : marker;
    patchNode(nodeId, { status: "open", detail: nextDetail }, challengeDir, { by });
    return true;
  } catch {
    return false;
  }
}

/**
 * 前置状态解锁复活：完全依赖结构化 `failure_class` / `target_scope` / `evaluated_tier`，
 * 不解析页面报错文案；只在能力阶梯真实高于评估时刻、且失败类型或实体与本次解锁相关时，
 * 每个能力层级最多复活相关度最高的 3 条死胡同。
 */
export function reopenBlockedDeadEnds(
  challengeDir: string,
  assets: AssetRegistry,
  acceptedFlags: number,
  reason: string,
  unlock?: { tokens?: string[]; failureClasses?: FailureClass[] },
): { reopened: number; tier: string } {
  const g = replay(challengeDir);
  const tier = computeReopenTier(assets, acceptedFlags);
  const capability = computeCapabilityProfile(assets, acceptedFlags);
  const triggerTokens = new Set<string>(
    [reason, ...(unlock?.tokens ?? [])]
      .flatMap((s) => s.toLowerCase().match(/[a-z0-9._/@:-]{2,}/g) ?? []),
  );
  const unlockedClasses = new Set<FailureClass>(unlock?.failureClasses ?? []);
  const candidates: Array<{ node: (typeof g.nodes)[string]; priority: number; ts: number }> = [];
  for (const n of Object.values(g.nodes)) {
    if (n.status !== "dead" && n.status !== "refuted") continue;
    // 被证据门禁隔离的缺字段 dead_end 绝不因后续能力解锁自动变回 open
    if (String(n.detail ?? "").includes("[VerifierGate] Quarantined")) continue;
    if (String(n.detail ?? "").includes(`[ReopenedTier=${tier}]`)) continue;
    const evaluatedTier = String(n.evaluated_tier ?? n.excluded_tier ?? "");
    if (evaluatedTier === tier) continue;
    const failureClass = normalizeFailureClass(n.failure_class);
    const targetScope = String(n.target_scope ?? "").trim().toLowerCase();
    if (!failureClass || targetScope.length < 2) continue;
    const evaluatedScore = Number(n.evaluated_score ?? 0);
    const evaluatedLevel = Number(n.evaluated_level ?? 0);
    if (!(capability.score > evaluatedScore || capability.level > evaluatedLevel)) continue;
    const classMatch = unlockedClasses.has(failureClass);
    const scopeMatch =
      triggerTokens.size > 0 &&
      Array.from(triggerTokens).some(
        (token) => targetScope.includes(token) || token.includes(targetScope),
      );
    if (!classMatch && !scopeMatch) continue;
    candidates.push({
      node: n,
      priority: (scopeMatch ? 3 : 0) + (classMatch ? 2 : 0),
      ts: Number(n.ts ?? 0),
    });
  }
  candidates.sort((a, b) => b.priority - a.priority || b.ts - a.ts);
  let reopened = 0;
  for (const { node } of candidates.slice(0, 3)) {
    try {
      const marker = `[reopened-once] [ReopenedTier=${tier}]`;
      const nextDetail = node.detail ? `${node.detail}\n${marker}` : marker;
      patchNode(node.id, { status: "open", detail: nextDetail }, challengeDir, { by: "kernel" });
      reopened += 1;
    } catch {
      // Ignore patch failures
    }
  }
  return { reopened, tier };
}

/**
 * 统一受控的假设关停实现（由 `ChallengeStateStore.retireHypothesis` 委托调用）：
 * 强制校验有效 `evidence_artifact`（确认事实 `f<N>` 或 `hasValidEvidenceArtifact`）以及结构化
 * `excluded_scope` / `failure_class` / `target_scope`，落盘能力阶梯指纹以便后续跃迁时有界复活。
 */
export function retireHypothesisNode(
  challengeDir: string,
  assets: AssetRegistry,
  acceptedFlags: number,
  nodeId: string,
  opts: {
    evidence_artifact?: string;
    reason?: string;
    by?: string;
    excluded_scope?: string;
    failure_class?: FailureClass | string;
    target_scope?: string;
  },
  preloadedGraph?: ReturnType<typeof replay>,
): { retired: boolean; downgraded?: boolean; reason?: string } {
  const g = preloadedGraph ?? replay(challengeDir);
  const existing = g.nodes[nodeId];
  if (!existing || existing.type !== "hypothesis" || existing.status !== "open") {
    return { retired: false, reason: "not_open_hypothesis" };
  }
  const ev = (opts.evidence_artifact ?? "").trim();
  const by = opts.by ?? "reasoner";
  const excludedScope = (opts.excluded_scope ?? String(existing.excluded_scope ?? "")).trim();
  const failureClass =
    normalizeFailureClass(opts.failure_class) ?? normalizeFailureClass(existing.failure_class);
  const targetScope = (opts.target_scope ?? String(existing.target_scope ?? "")).trim().slice(0, 160);
  let hasValidEvidence = false;

  if (ev.length > 0) {
    const factRef = /\b(f\d+)\b/i.exec(ev);
    if (factRef) {
      const refNode = g.nodes[factRef[1].toLowerCase()] ?? g.nodes[factRef[1]];
      if (refNode && (refNode.type === "fact" || refNode.status === "confirmed")) {
        hasValidEvidence = true;
      }
    }
    if (!hasValidEvidence) {
      hasValidEvidence = hasValidEvidenceArtifact(ev, String(existing.title ?? nodeId), opts.reason, challengeDir, by);
    }
  }

  if (!hasValidEvidence) return { retired: false, downgraded: true, reason: "missing_valid_evidence" };
  if (excludedScope.length < 4) return { retired: false, downgraded: true, reason: "missing_excluded_scope" };
  if (!failureClass) return { retired: false, downgraded: true, reason: "missing_failure_class" };
  if (targetScope.length < 2) return { retired: false, downgraded: true, reason: "missing_target_scope" };

  const capability = computeCapabilityProfile(assets, acceptedFlags);
  const noteLine = `[Evidence] ${ev} [By: ${by}] [excluded_scope=${excludedScope}] [failure_class=${failureClass}] [target_scope=${targetScope}]${opts.reason ? ` — ${opts.reason}` : ""}`;
  const nextDetail = existing.detail ? `${existing.detail}\n${noteLine}` : noteLine;
  try {
    patchNode(
      nodeId,
      {
        status: "dead",
        detail: nextDetail,
        excluded_scope: excludedScope,
        failure_class: failureClass,
        target_scope: targetScope,
        evaluated_tier: computeReopenTier(assets, acceptedFlags),
        evaluated_score: capability.score,
        evaluated_level: capability.level,
        tags: ["exhausted_method"],
      },
      challengeDir,
      { by },
    );
    return { retired: true };
  } catch {
    return { retired: false, reason: "patch_failed" };
  }
}

/** 显式关闭已查明/解决的机制级阻塞异常（保持事件链不可变，活跃视图立刻清零僵尸阻塞） */
export function resolveBlockingAnomalyNode(
  challengeDir: string,
  nodeId: string,
  resolutionNote: string,
  by = "conclude",
): boolean {
  const cleanId = nodeId.trim();
  const note = resolutionNote.trim();
  if (!cleanId || !note) return false;
  const g = replay(challengeDir);
  const existing = g.nodes[cleanId];
  if (!existing) return false;
  const isBlocking =
    String(existing.title ?? "").trim().startsWith("[BLOCKING") ||
    (Array.isArray(existing.tags) && existing.tags.includes("blocking_anomaly"));
  if (!isBlocking || existing.status !== "open") return false;
  const nextDetail = `${existing.detail ? `${existing.detail}\n` : ""}[Resolved by ${by}] ${note.slice(0, 360)}`;
  try {
    patchNode(cleanId, { status: "done", detail: nextDetail }, challengeDir, { by });
    return true;
  } catch {
    return false;
  }
}

/** 将已被更精确新事实取代的旧事实标记为 `superseded`（保留完整审计历史，活跃投影不再输出旧版冲突陈述） */
export function supersedeFactNode(
  challengeDir: string,
  nodeId: string,
  replacedById: string,
  reason: string,
  by = "conclude",
): boolean {
  const cleanId = nodeId.trim();
  if (!cleanId || cleanId === replacedById) return false;
  const g = replay(challengeDir);
  const existing = g.nodes[cleanId];
  if (!existing || existing.type !== "fact" || existing.collabTask === true) return false;
  if (existing.status === "superseded" || existing.status === "dead") return false;
  const note = reason.trim().slice(0, 240);
  const nextDetail = `${existing.detail ? `${existing.detail}\n` : ""}[Superseded by ${replacedById} (${by})]${note ? ` ${note}` : ""}`;
  try {
    patchNode(cleanId, { status: "superseded", detail: nextDetail }, challengeDir, { by });
    return true;
  } catch {
    return false;
  }
}
