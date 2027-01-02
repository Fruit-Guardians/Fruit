import type { PiThinkingLevel } from "./model_profile.js";

/**
 * L0 受控的原地动态升档/降档策略状态机（Phase 2，纯确定性无副作用）：
 *
 * 设计约束（Small & Sharp + 物理洁净室不变量）：
 * 1. 仅由 L0 控制面在真实已证实卡点信号（`doom_steer` 逐字死循环 / `critic_needs_second_opinion` 稀疏体检停滞）
 *    下触发，绝不暴露为 Worker 自由调用的工具（防不可信模型自抬算力烧预算）；
 * 2. 优先选择配置好的独立强模型进行原地 `set_model` 有界破局窗口（默认最多 2 次、每次 4 轮），
 *    无独立强模型时退化为同模型 `set_thinking_level` 深度思考升档（100% 保持同模型 KV-Cache）；
 * 3. 配额耗尽、取得客观成果（新 Flag / Finding）、或剩余时间不足时确定性自动回落到主模型/基线思考深度；
 * 4. 可经 `FRUIT_ENABLE_ESCALATION=0` 一键关闭，所有升档/回落行为均通过结构化返回值交由 L0 落盘审计。
 */

const THINKING_LADDER: readonly PiThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];

export type EscalationTriggerReason = "doom_steer" | "critic_needs_second_opinion" | "manual_lead";

export type EscalationAction =
  | {
      action: "escalate_model";
      modelId: string;
      thinkingLevel: PiThinkingLevel;
      turns: number;
      reason: EscalationTriggerReason;
      attempt: number;
    }
  | {
      action: "escalate_thinking";
      thinkingLevel: PiThinkingLevel;
      turns: number;
      reason: EscalationTriggerReason;
      attempt: number;
    }
  | {
      action: "skip";
      why: "disabled" | "already_escalated" | "cap_reached" | "low_budget" | "no_higher_tier";
    };

export type DeescalationAction =
  | { action: "none" }
  | {
      action: "deescalate";
      mode: "model" | "thinking";
      restoreModelId?: string;
      restoreThinkingLevel?: PiThinkingLevel;
      why: "quota_exhausted" | "objective_progress";
    };

export interface InPlaceEscalationOptions {
  primaryModelId: string;
  escalationModelId?: string;
  primaryThinkingLevel?: PiThinkingLevel;
  /** 主模型是否支持思考深度切换 */
  primarySupportsReasoning: boolean;
  /** 强模型推荐思考深度（默认 high） */
  escalationThinkingLevel?: PiThinkingLevel;
  /** 单 Worker 最多允许原地升档次数（默认 2） */
  maxEscalations?: number;
  /** 每次强模型破局窗口轮次上限（默认 4） */
  modelEscalationTurns?: number;
  /** 每次同模型思考升档轮次上限（默认 3） */
  thinkingEscalationTurns?: number;
  /** 剩余时间低于该阈值时不触发升档（默认 90s） */
  minRemainingMs?: number;
  /** 环境变量覆写源（默认 process.env） */
  env?: NodeJS.ProcessEnv;
}

export interface EscalationStatusSnapshot {
  activeMode: "none" | "model" | "thinking";
  activeRemainingTurns: number;
  escalationsUsed: number;
  maxEscalations: number;
  currentModelId: string;
  currentThinkingLevel?: PiThinkingLevel;
  lastReason?: EscalationTriggerReason;
}

/** 推导同模型下一档思考深度（最高升至 high；若基线已是 high 且允许 xhigh 则仅在显式允许时升至 xhigh） */
export function resolveNextThinkingLevel(
  current: PiThinkingLevel | undefined,
  supportsReasoning: boolean,
  allowXHigh = false,
): PiThinkingLevel | undefined {
  if (!supportsReasoning) return undefined;
  const cur: PiThinkingLevel = current ?? "medium";
  const idx = THINKING_LADDER.indexOf(cur);
  if (idx < 0) return "high";
  const ceilingIdx = allowXHigh ? THINKING_LADDER.indexOf("xhigh") : THINKING_LADDER.indexOf("high");
  if (idx >= ceilingIdx) return undefined;
  // 若当前为 off/minimal/low，一步升到 high（跨过无效微调档位）
  if (idx < THINKING_LADDER.indexOf("medium")) return "high";
  return THINKING_LADDER[Math.min(ceilingIdx, idx + 1)];
}

function parseBoundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw?.trim()) return fallback;
  const n = Number(raw.trim());
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export class InPlaceEscalationController {
  private readonly primaryModelId: string;
  private readonly escalationModelId?: string;
  private readonly primaryThinkingLevel?: PiThinkingLevel;
  private readonly escalationThinkingLevel: PiThinkingLevel;
  private readonly primarySupportsReasoning: boolean;
  private readonly maxEscalations: number;
  private readonly modelEscalationTurns: number;
  private readonly thinkingEscalationTurns: number;
  private readonly minRemainingMs: number;
  private readonly enabled: boolean;
  private readonly allowXHigh: boolean;

  private activeMode: "none" | "model" | "thinking" = "none";
  private activeRemainingTurns = 0;
  private escalationsUsed = 0;
  private currentModelId: string;
  private currentThinkingLevel?: PiThinkingLevel;
  private lastReason?: EscalationTriggerReason;

  constructor(opts: InPlaceEscalationOptions) {
    const env = opts.env ?? process.env;
    const rawEnable = (env.FRUIT_ENABLE_ESCALATION ?? "true").trim().toLowerCase();
    this.enabled = rawEnable !== "0" && rawEnable !== "false" && rawEnable !== "off";
    this.primaryModelId = opts.primaryModelId.trim();
    const esc = opts.escalationModelId?.trim();
    this.escalationModelId = esc && esc !== this.primaryModelId ? esc : undefined;
    this.primaryThinkingLevel = opts.primaryThinkingLevel;
    this.primarySupportsReasoning = opts.primarySupportsReasoning;
    this.escalationThinkingLevel = opts.escalationThinkingLevel ?? "high";
    this.maxEscalations = opts.maxEscalations ?? parseBoundedInt(env.FRUIT_ESCALATION_MAX, 2, 0, 6);
    this.modelEscalationTurns = opts.modelEscalationTurns ?? parseBoundedInt(env.FRUIT_ESCALATION_TURNS, 4, 1, 12);
    this.thinkingEscalationTurns = opts.thinkingEscalationTurns ?? parseBoundedInt(env.FRUIT_ESCALATION_THINKING_TURNS, 3, 1, 10);
    this.minRemainingMs = opts.minRemainingMs ?? 90_000;
    this.allowXHigh = (env.FRUIT_ESCALATION_ALLOW_XHIGH ?? "").trim().toLowerCase() === "true" || (env.FRUIT_ESCALATION_ALLOW_XHIGH ?? "").trim() === "1";
    this.currentModelId = this.primaryModelId;
    this.currentThinkingLevel = opts.primaryThinkingLevel;
  }

  getSnapshot(): EscalationStatusSnapshot {
    return {
      activeMode: this.activeMode,
      activeRemainingTurns: this.activeRemainingTurns,
      escalationsUsed: this.escalationsUsed,
      maxEscalations: this.maxEscalations,
      currentModelId: this.currentModelId,
      currentThinkingLevel: this.currentThinkingLevel,
      lastReason: this.lastReason,
    };
  }

  /** 请求一次有界原地升档：严格按预算、配额和可用高阶档位决定动作，不自行发任何网络或 RPC 调用 */
  requestEscalation(reason: EscalationTriggerReason, remainingMs: number): EscalationAction {
    if (!this.enabled || this.maxEscalations <= 0) return { action: "skip", why: "disabled" };
    if (this.activeMode !== "none") return { action: "skip", why: "already_escalated" };
    if (this.escalationsUsed >= this.maxEscalations) return { action: "skip", why: "cap_reached" };
    if (remainingMs < this.minRemainingMs) return { action: "skip", why: "low_budget" };

    if (this.escalationModelId) {
      this.activeMode = "model";
      this.activeRemainingTurns = this.modelEscalationTurns;
      this.escalationsUsed += 1;
      this.currentModelId = this.escalationModelId;
      this.currentThinkingLevel = this.escalationThinkingLevel;
      this.lastReason = reason;
      return {
        action: "escalate_model",
        modelId: this.escalationModelId,
        thinkingLevel: this.escalationThinkingLevel,
        turns: this.modelEscalationTurns,
        reason,
        attempt: this.escalationsUsed,
      };
    }

    const nextThinking = resolveNextThinkingLevel(
      this.primaryThinkingLevel,
      this.primarySupportsReasoning,
      this.allowXHigh,
    );
    if (nextThinking) {
      this.activeMode = "thinking";
      this.activeRemainingTurns = this.thinkingEscalationTurns;
      this.escalationsUsed += 1;
      this.currentThinkingLevel = nextThinking;
      this.lastReason = reason;
      return {
        action: "escalate_thinking",
        thinkingLevel: nextThinking,
        turns: this.thinkingEscalationTurns,
        reason,
        attempt: this.escalationsUsed,
      };
    }

    return { action: "skip", why: "no_higher_tier" };
  }

  /** 若 RPC 切换实际失败，立即回滚状态机，避免消耗配额或残留假激活状态 */
  rollbackFailedEscalation(): void {
    if (this.activeMode === "none") return;
    this.activeMode = "none";
    this.activeRemainingTurns = 0;
    this.escalationsUsed = Math.max(0, this.escalationsUsed - 1);
    this.currentModelId = this.primaryModelId;
    this.currentThinkingLevel = this.primaryThinkingLevel;
  }

  /** 每回合结束递减升档配额；取得客观进展或配额归零时返回确定性回落指令 */
  onTurnEnd(madeObjectiveProgress = false): DeescalationAction {
    if (this.activeMode === "none") return { action: "none" };
    if (madeObjectiveProgress) {
      return this.finishDeescalation("objective_progress");
    }
    this.activeRemainingTurns -= 1;
    if (this.activeRemainingTurns <= 0) {
      return this.finishDeescalation("quota_exhausted");
    }
    return { action: "none" };
  }

  private finishDeescalation(why: "quota_exhausted" | "objective_progress"): DeescalationAction {
    const mode = this.activeMode;
    if (mode === "none") return { action: "none" };
    this.activeMode = "none";
    this.activeRemainingTurns = 0;
    this.currentModelId = this.primaryModelId;
    this.currentThinkingLevel = this.primaryThinkingLevel;
    return {
      action: "deescalate",
      mode,
      ...(mode === "model" ? { restoreModelId: this.primaryModelId } : {}),
      restoreThinkingLevel: this.primaryThinkingLevel,
      why,
    };
  }
}

export interface EscalatableWorker {
  workerId: string;
  setModel(modelId: string, provider?: string): Promise<boolean>;
  setThinkingLevel(level: PiThinkingLevel): Promise<boolean>;
}

export type EscalationAuditEvent =
  | {
      type: "escalated";
      mode: "model" | "thinking";
      modelId?: string;
      thinkingLevel: PiThinkingLevel;
      turns: number;
      reason: EscalationTriggerReason;
      attempt: number;
    }
  | {
      type: "deescalated";
      mode: "model" | "thinking";
      restoreModelId?: string;
      restoreThinkingLevel?: PiThinkingLevel;
      why: "quota_exhausted" | "objective_progress";
    };

/** 执行一次 L0 受控原地升档（先切模型再设思考深度；RPC 失败立即回滚配额，绝不残留假状态） */
export async function applyInPlaceEscalation(
  worker: EscalatableWorker,
  controller: InPlaceEscalationController,
  reason: EscalationTriggerReason,
  remainingMs: number,
  onAudit?: (ev: EscalationAuditEvent) => void,
): Promise<boolean> {
  const act = controller.requestEscalation(reason, remainingMs);
  if (act.action === "skip") return false;
  if (act.action === "escalate_model") {
    const ok = await worker.setModel(act.modelId);
    if (!ok) {
      controller.rollbackFailedEscalation();
      return false;
    }
    await worker.setThinkingLevel(act.thinkingLevel).catch(() => false);
    onAudit?.({
      type: "escalated",
      mode: "model",
      modelId: act.modelId,
      thinkingLevel: act.thinkingLevel,
      turns: act.turns,
      reason: act.reason,
      attempt: act.attempt,
    });
    return true;
  }
  const ok = await worker.setThinkingLevel(act.thinkingLevel);
  if (!ok) {
    controller.rollbackFailedEscalation();
    return false;
  }
  onAudit?.({
    type: "escalated",
    mode: "thinking",
    thinkingLevel: act.thinkingLevel,
    turns: act.turns,
    reason: act.reason,
    attempt: act.attempt,
  });
  return true;
}

/** 回合结束时检查并执行有界升档回落（恢复主模型与基线思考深度） */
export async function applyInPlaceDeescalationOnTurnEnd(
  worker: EscalatableWorker,
  controller: InPlaceEscalationController,
  madeObjectiveProgress: boolean,
  onAudit?: (ev: EscalationAuditEvent) => void,
): Promise<boolean> {
  const act = controller.onTurnEnd(madeObjectiveProgress);
  if (act.action === "none") return false;
  if (act.restoreModelId) {
    await worker.setModel(act.restoreModelId).catch(() => false);
  }
  if (act.restoreThinkingLevel) {
    await worker.setThinkingLevel(act.restoreThinkingLevel).catch(() => false);
  }
  onAudit?.({
    type: "deescalated",
    mode: act.mode,
    restoreModelId: act.restoreModelId,
    restoreThinkingLevel: act.restoreThinkingLevel,
    why: act.why,
  });
  return true;
}

