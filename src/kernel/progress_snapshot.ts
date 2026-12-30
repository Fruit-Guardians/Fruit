/**
 * L0 确定性进展快照与预算续期门禁（Progress Snapshot & Renewal Gate）：
 * - 只从内核可核对的单一事实源（ChallengeStateStore / assets.json / Pinwhy 节点计数）计算增量，
 *   绝不采信模型自述，也不新增常驻 LLM 监控循环；
 * - 周期性 / 预算检查点产出的 `progress_snapshot.json` 同时记录窗口增量与 `lastProgressAgeSec`，
 *   供在线预算续期与离线诊断共同复用；
 * - 续期是纯确定性门禁：reasoner 只能否决（stagnant），说 breakthrough / grant_time_extension
 *   但缺少确定性增量证据时不得单独批准续期。
 */
import fs from "node:fs";
import path from "node:path";
import { replay } from "../../vendor/pinwhy-core/lib/core.js";
import { computeChallengeProgress } from "./mission_accounting.js";
import type { ChallengeStateStore } from "./state_store.js";
import type { ProgressEndClass, ProgressVerdict } from "./types.js";
import { atomicWriteFileSync } from "./utils.js";

export const DEFAULT_PROGRESS_WINDOW_SEC = 600;

export interface ProgressVector {
  accepted_flags: number;
  confirmed_facts: number;
  hypotheses_refuted: number;
  open_hypotheses: number;
  endpoints: number;
  credentials: number;
  pivots: number;
  internal_hosts: number;
  milestones: number;
  primitives: number;
  capability_level: number;
  capability_score: number;
  goal_score: number;
  knowledge_score: number;
}

export interface ProgressWindowDelta {
  confirmed_facts: number;
  endpoints: number;
  credentials: number;
  pivots: number;
  internal_hosts: number;
  milestones: number;
  primitives: number;
  accepted_flags: number;
  hypotheses_refuted: number;
  open_hypotheses_delta: number;
  capability_score_delta: number;
  goal_score_delta: number;
  knowledge_score_delta: number;
  /** 窗口内能力阶梯有效跃迁（按同层去重/边际衰减后的高价值增量），纯事实、端点与同层重复不计入 */
  high_value_increments: number;
}

export interface ProgressSnapshot {
  ts: number;
  window_sec: number;
  vector: ProgressVector;
  window_delta: ProgressWindowDelta;
  high_value_increments: number;
  last_progress_age_sec: number;
  last_progress_ts: number | null;
}

const CAPABILITY_KIND_WEIGHT: Record<string, number> = {
  auth_session: 15,
  file_leak: 25,
  rce_or_shell: 40,
  flag_file: 50,
};
const PIVOT_ACCESS_WEIGHT: Record<string, number> = {
  discovered: 2,
  unauth: 5,
  pivot_only: 10,
  user: 20,
  root: 35,
};
const CAPABILITY_KIND_LEVEL: Record<string, number> = {
  auth_session: 1,
  file_leak: 2,
  rce_or_shell: 3,
  flag_file: 4,
};

/** 能力阶梯：同 kind/scope/子网只计一次，避免同层变体、普通账号和噪声端点刷新续期计时器 */
function computeCapabilityProfile(assets: ReturnType<ChallengeStateStore["getAssets"]>, acceptedFlags: number): {
  level: number;
  score: number;
} {
  const epoch = assets.instance_epoch;
  const milestoneKinds = new Set((assets.milestones ?? []).filter((m) => m.epoch === epoch).map((m) => m.kind));
  const primitiveKinds = new Set((assets.primitives ?? []).filter((p) => p.epoch === epoch).map((p) => p.kind));
  const kinds = new Set<string>([...milestoneKinds, ...primitiveKinds]);
  let level = 0;
  let score = acceptedFlags * 100;
  for (const kind of kinds) {
    level = Math.max(level, CAPABILITY_KIND_LEVEL[kind] ?? 0);
    score += CAPABILITY_KIND_WEIGHT[kind] ?? 0;
  }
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
  score += Math.min(4, credBuckets.size) * 6;
  const subnets = new Set(
    assets.internal_hosts
      .filter((h) => h.epoch === epoch)
      .map((h) => h.ip.split(".").slice(0, 3).join(".")),
  );
  score += Math.min(3, subnets.size) * 6;
  return { level, score };
}

export function computeProgressVector(store: ChallengeStateStore): ProgressVector {
  const assets = store.getAssets();
  const epoch = assets.instance_epoch;
  const graph = replay(store.challengeDir);
  const nodes = Object.values(graph.nodes);
  const progress = computeChallengeProgress(store);
  const accepted = store.acceptedFlagCount();
  const capability = computeCapabilityProfile(assets, accepted);
  return {
    accepted_flags: accepted,
    confirmed_facts: nodes.filter((n) => n.type === "fact" || n.status === "confirmed").length,
    hypotheses_refuted: nodes.filter((n) => n.status === "dead" || n.status === "refuted").length,
    open_hypotheses: nodes.filter((n) => n.type === "hypothesis" && n.status === "open").length,
    endpoints: assets.endpoints.length,
    credentials: assets.credentials.filter((c) => c.epoch === epoch || c.epoch === undefined).length,
    pivots: (assets.pivots ?? []).filter((p) => p.epoch === epoch).length,
    internal_hosts: assets.internal_hosts.filter((h) => h.epoch === epoch).length,
    milestones: (assets.milestones ?? []).filter((m) => m.epoch === epoch).length,
    primitives: (assets.primitives ?? []).filter((p) => p.epoch === epoch).length,
    capability_level: capability.level,
    capability_score: capability.score,
    goal_score: progress.goalScore,
    knowledge_score: progress.knowledgeScore,
  };
}

function diffVectors(current: ProgressVector, base: ProgressVector): ProgressWindowDelta {
  const delta: ProgressWindowDelta = {
    confirmed_facts: Math.max(0, current.confirmed_facts - base.confirmed_facts),
    endpoints: Math.max(0, current.endpoints - base.endpoints),
    credentials: Math.max(0, current.credentials - base.credentials),
    pivots: Math.max(0, current.pivots - base.pivots),
    internal_hosts: Math.max(0, current.internal_hosts - base.internal_hosts),
    milestones: Math.max(0, current.milestones - base.milestones),
    primitives: Math.max(0, current.primitives - base.primitives),
    accepted_flags: Math.max(0, current.accepted_flags - base.accepted_flags),
    hypotheses_refuted: Math.max(0, current.hypotheses_refuted - base.hypotheses_refuted),
    open_hypotheses_delta: current.open_hypotheses - base.open_hypotheses,
    capability_score_delta: current.capability_score - base.capability_score,
    goal_score_delta: current.goal_score - base.goal_score,
    knowledge_score_delta: current.knowledge_score - base.knowledge_score,
    high_value_increments: 0,
  };
  // 只有能力阶梯真实跃迁才计入；同层重复原语/账号/端点或纯知识增长不刷新续期
  delta.high_value_increments = delta.capability_score_delta > 0 ? 1 : 0;
  return delta;
}

function sameVector(a: ProgressVector, b: ProgressVector): boolean {
  return (
    a.accepted_flags === b.accepted_flags &&
    a.confirmed_facts === b.confirmed_facts &&
    a.hypotheses_refuted === b.hypotheses_refuted &&
    a.open_hypotheses === b.open_hypotheses &&
    a.endpoints === b.endpoints &&
    a.credentials === b.credentials &&
    a.pivots === b.pivots &&
    a.internal_hosts === b.internal_hosts &&
    a.milestones === b.milestones &&
    a.primitives === b.primitives &&
    a.capability_level === b.capability_level &&
    a.capability_score === b.capability_score &&
    a.goal_score === b.goal_score &&
    a.knowledge_score === b.knowledge_score
  );
}

function hasProgressIncrement(prev: ProgressVector, cur: ProgressVector): boolean {
  return cur.accepted_flags > prev.accepted_flags || cur.capability_score > prev.capability_score;
}

/** 仅从带可信时间戳的内核事实源推导最近一次实质进展时间，不信任模型文本或叙述 */
function latestProgressTimestamp(store: ChallengeStateStore): number | null {
  const assets = store.getAssets();
  const epoch = assets.instance_epoch;
  const candidates: number[] = [];
  for (const f of assets.flags) if (f.status === "accepted") candidates.push(f.ts);
  for (const m of assets.milestones ?? []) if (m.epoch === epoch) candidates.push(m.ts);
  for (const c of assets.credentials) if (c.epoch === epoch || c.epoch === undefined) candidates.push(c.ts);
  for (const p of assets.pivots ?? []) if (p.epoch === epoch) candidates.push(p.ts);
  for (const h of assets.internal_hosts) if (h.epoch === epoch) candidates.push(h.ts);
  // 同 kind 的原语只取首次出现时间，避免同层原语变体反复刷新最近进展时间
  const firstPrimitiveByKind = new Map<string, number>();
  for (const p of assets.primitives ?? []) {
    if (p.epoch !== epoch) continue;
    const prev = firstPrimitiveByKind.get(p.kind);
    if (prev === undefined || p.ts < prev) firstPrimitiveByKind.set(p.kind, p.ts);
  }
  for (const ts of firstPrimitiveByKind.values()) candidates.push(ts);
  const max = candidates.length > 0 ? Math.max(...candidates) : 0;
  return max > 0 ? max : null;
}

export class ProgressTracker {
  private readonly store: ChallengeStateStore;
  private readonly windowMs: number;
  private readonly startedAtMs: number;
  private readonly samples: Array<{ ts: number; vector: ProgressVector }> = [];
  private lastProgressTs: number | null;

  constructor(opts: { store: ChallengeStateStore; startedAtMs: number; windowSec?: number }) {
    this.store = opts.store;
    this.startedAtMs = opts.startedAtMs;
    this.windowMs = Math.max(1, opts.windowSec ?? DEFAULT_PROGRESS_WINDOW_SEC) * 1000;
    this.samples.push({ ts: this.startedAtMs, vector: computeProgressVector(this.store) });
    this.lastProgressTs = latestProgressTimestamp(this.store);
  }

  /** 产出确定性快照（可每回合 / 预算检查点调用；persist=false 用于高频内存采样） */
  record(nowMs = Date.now(), opts: { persist?: boolean } = {}): ProgressSnapshot {
    const now = Math.max(nowMs, this.startedAtMs);
    const current = computeProgressVector(this.store);
    const prev = this.samples[this.samples.length - 1];
    if (hasProgressIncrement(prev.vector, current)) {
      const latestTs = latestProgressTimestamp(this.store);
      const candidate = Math.max(this.lastProgressTs ?? 0, latestTs ?? 0, prev.ts);
      this.lastProgressTs = candidate > 0 ? Math.min(now, candidate) : now;
    }
    if (prev.ts === now) {
      prev.vector = current;
    } else if (!sameVector(prev.vector, current) || prev.ts !== now) {
      this.samples.push({ ts: now, vector: current });
      if (this.samples.length > 2000) this.samples.shift();
    }

    const cutoff = now - this.windowMs;
    let baseline = this.samples[0];
    for (const s of this.samples) {
      if (s.ts <= cutoff) baseline = s;
      else break;
    }
    const delta = diffVectors(current, baseline.vector);
    const effectiveProgressTs = this.lastProgressTs ?? this.startedAtMs;
    const ageSec = Math.max(0, Math.floor((now - effectiveProgressTs) / 1000));
    const snapshot: ProgressSnapshot = {
      ts: now,
      window_sec: Math.round(this.windowMs / 1000),
      vector: current,
      window_delta: delta,
      high_value_increments: delta.high_value_increments,
      last_progress_age_sec: ageSec,
      last_progress_ts: this.lastProgressTs,
    };
    if (opts.persist !== false) {
      try {
        fs.mkdirSync(this.store.artifactsDir, { recursive: true });
        atomicWriteFileSync(
          path.join(this.store.artifactsDir, "progress_snapshot.json"),
          `${JSON.stringify(snapshot, null, 2)}\n`,
        );
      } catch {
        // 观测落盘失败绝不阻断主调度
      }
    }
    return snapshot;
  }
}

export interface ProgressRenewalGateInput {
  snapshot: ProgressSnapshot;
  reasonerVerdict?: ProgressVerdict;
  /** reasoner 的 grant_time_extension / breakthrough 声明：只能作为线索，不能单独批准续期 */
  grantTimeExtensionRequested?: boolean;
  isMultiFlag: boolean;
  bonusesUsed: number;
  maxBonuses: number;
  remainingHardCapMs: number;
  remainingGlobalMs: number;
}

export interface ProgressRenewalGateResult {
  granted: boolean;
  reason: string;
}

/**
 * 纯函数续期门禁：
 * - 模型只有否决权（reasoner stagnant 一票否决）；
 * - 必须同时满足窗口内 ≥1 个高价值增量与 goalScore 实际前进（纯 knowledgeScore 增长不触发）；
 * - 受单题硬上限、全局 totalBudgetSec 与续期次数上限三重约束。
 */
export function evaluateProgressRenewalGate(input: ProgressRenewalGateInput): ProgressRenewalGateResult {
  if (input.isMultiFlag) return { granted: false, reason: "multi_flag_mode" };
  if (input.reasonerVerdict === "stagnant") return { granted: false, reason: "reasoner_stagnant_veto" };
  const d = input.snapshot.window_delta;
  if (d.knowledge_score_delta > 0 && d.goal_score_delta <= 0) {
    return { granted: false, reason: "knowledge_only_no_goal_delta" };
  }
  if (d.high_value_increments < 1) {
    return {
      granted: false,
      reason: input.grantTimeExtensionRequested ? "model_claim_without_evidence" : "no_high_value_increment",
    };
  }
  if (d.goal_score_delta <= 0) return { granted: false, reason: "knowledge_only_no_goal_delta" };
  if (input.bonusesUsed >= input.maxBonuses) return { granted: false, reason: "bonus_cap_reached" };
  if (input.remainingHardCapMs <= 0) return { granted: false, reason: "single_flag_hard_cap" };
  if (input.remainingGlobalMs <= 0) return { granted: false, reason: "global_budget_exhausted" };
  return { granted: true, reason: "verified_progress" };
}

/** 终态复盘分类（纯观测维度，不参与外部验收裁决） */
export function classifyProgressAtEnd(lastProgressAgeSec: number): ProgressEndClass {
  if (lastProgressAgeSec < 300) return "APPROACHING";
  if (lastProgressAgeSec > 900) return "STALLED";
  return "ACTIVE";
}