/**
 * Worker 执行控制与 Conclude 回退执行器（单职责模块，从 challenge_ipc.ts 拆出）：
 * - 确定性归因温热 Conclude 失败原因；
 * - 处理「宣布下一步但忘调工具」的确定性续推；
 * - 编排温热 Conclude -> 无状态 Fallback Conclude 的统一执行与遥测打点。
 */
import type { PiRpcWorker } from "./pi_runner.js";
import type { RunEventKind } from "./report.js";
import type { ChallengeStateStore } from "./state_store.js";
import {
  ANNOUNCED_NEXT_STEP_NUDGE,
  isAnnouncedNextStep,
  MAX_ANNOUNCED_CONTINUES,
} from "./stream_guards.js";
import {
  evaluateProgressRenewalGate,
  type ProgressSnapshot,
  type ProgressTracker,
} from "./progress_snapshot.js";
import type { Challenge, ChallengeDomain, ProfileConfig, ProgressVerdict, ReasonDecision, StrategyHooks } from "./types.js";
import type { LogLevel } from "./ui.js";

/**
 * 确定性归因温热 Conclude 失败类型（纯只读观测，基于当前 Worker 内存态直接判断，不依赖事后正则猜测）。
 */
export function classifyWarmConcludeOutcome(
  worker: Pick<PiRpcWorker, "isRunning" | "getLastStopReason" | "didLastMessageCallTools" | "getLastMessageText">,
  error?: unknown,
): "timeout" | "truncated" | "worker_exited" | "tool_drift" | "empty" | "parse_error" {
  const errMsg = error instanceof Error ? error.message : error ? String(error) : "";
  if (/timed?\s*out|timeout/i.test(errMsg)) return "timeout";
  if (worker.getLastStopReason() === "length") return "truncated";
  if (!worker.isRunning()) return "worker_exited";
  if (worker.didLastMessageCallTools()) return "tool_drift";
  if (!worker.getLastMessageText().trim()) return "empty";
  return "parse_error";
}

/**
 * 「宣布下一步但忘调工具」确定性续推（上限 MAX_ANNOUNCED_CONTINUES=3 次）：
 * 仅在自然 stop、无 tool_call、未触发 abort 且文本匹配计划声明时自动注入轻推，防模型半途停摆。
 */
export async function runWorkerWithAnnouncedContinue(opts: {
  worker: PiRpcWorker;
  initialMessage: string;
  challenge: Challenge;
  store: ChallengeStateStore;
  getDeadlineMs: () => number;
  computePromptBudgetMs: () => number;
  log: (level: LogLevel, scope: string, message: string, structured?: { kind: RunEventKind; data?: Record<string, unknown> }) => void;
}): Promise<void> {
  const { worker, challenge: ch, store } = opts;
  let msg = opts.initialMessage;
  for (let cont = 0; cont <= MAX_ANNOUNCED_CONTINUES; cont++) {
    await worker.promptAndWait(msg, opts.computePromptBudgetMs());
    if (
      cont >= MAX_ANNOUNCED_CONTINUES ||
      (ch.flag_count > 0 && store.acceptedFlagCount() >= ch.flag_count) ||
      !worker.isRunning() ||
      worker.wasAbortRequested() ||
      opts.getDeadlineMs() - Date.now() <= 30_000 ||
      worker.didLastMessageCallTools() ||
      worker.getLastStopReason() !== "stop" ||
      !isAnnouncedNextStep(worker.getLastMessageText())
    ) {
      break;
    }
    opts.log(
      "INFO",
      ch.unique_code,
      `[AUTO-CONTINUE] ${worker.workerId} announced next step without tool call (${cont + 1}/${MAX_ANNOUNCED_CONTINUES}) -> nudging`,
      { kind: "guard", data: { guard: "auto_continue", worker: worker.workerId, attempt: cont + 1, max: MAX_ANNOUNCED_CONTINUES } },
    );
    msg = ANNOUNCED_NEXT_STEP_NUDGE;
  }
}

/**
 * 温热总结 + 兜底回退执行器（含确定性源头遥测）：
 * 优先在原 Pi 会话上吃满 KV-Cache 提纯，失败/空回退时由无状态 Fallback 提取；
 * 同时将真实失败原因（truncated/timeout/tool_drift/parse_error/empty）、输出 token 与门禁降级数写入结构化事件。
 */
export async function runConcludeWithFallback(opts: {
  worker: PiRpcWorker;
  wid: string;
  reason: string;
  timeoutMs?: number;
  pass: number;
  challenge: Challenge;
  store: ChallengeStateStore;
  strategy?: StrategyHooks;
  recordEvent: (level: LogLevel, scope: string, message: string, kind: RunEventKind, data?: Record<string, unknown>) => void;
}): Promise<void> {
  const { worker, wid, reason, timeoutMs, pass, challenge: ch, store, strategy, recordEvent } = opts;
  const allFlagsCaptured = () => ch.flag_count > 0 && store.acceptedFlagCount() >= ch.flag_count;
  if (allFlagsCaptured()) return;
  let report: Awaited<ReturnType<NonNullable<StrategyHooks["warmConclude"]>>> = null;
  if (worker.isRunning() && strategy?.warmConclude) {
    const t0 = Date.now();
    const dg0 = store.getDowngradedCount();
    let warmErr: unknown;
    try {
      report = await strategy.warmConclude(worker, store, reason, timeoutMs);
    } catch (e) {
      warmErr = e;
    }
    const outcome = report ? "ok" : classifyWarmConcludeOutcome(worker, warmErr);
    recordEvent("INFO", ch.unique_code, `conclude warm(${wid})=${outcome}`, "conclude", {
      worker: wid,
      pass,
      mode: "warm",
      trigger: reason,
      outcome,
      stop_reason: worker.getLastStopReason() || null,
      output_tokens: worker.getLastOutputTokens(),
      duration_ms: Date.now() - t0,
      facts: report ? report.confirmed_facts.length : 0,
      downgraded: store.getDowngradedCount() - dg0,
    });
  }
  // team_close 紧预算关停受 30s IPC 契约约束，跳过最长 120s 的冷 fallback（完整原始轨迹已由 refreshArtifacts 落盘）
  if (!report && !allFlagsCaptured() && strategy?.fallbackConclude && !reason.startsWith("team_close:")) {
    const t0 = Date.now();
    const dg0 = store.getDowngradedCount();
    const fb = await strategy.fallbackConclude(wid, store, `${reason}:warm_conclude_empty`).catch(() => null);
    recordEvent("INFO", ch.unique_code, `conclude fallback(${wid})=${fb ? "ok" : "failed"}`, "conclude", {
      worker: wid,
      pass,
      mode: "fallback",
      trigger: reason,
      outcome: fb ? "ok" : "failed",
      duration_ms: Date.now() - t0,
      facts: fb ? fb.confirmed_facts.length : 0,
      downgraded: store.getDowngradedCount() - dg0,
    });
  }
}

export interface ProgressRenewalResult {
  evaluated: boolean;
  trigger?: string;
  granted: boolean;
  reason: string;
  snapshot?: ProgressSnapshot;
}

/**
 * 单次 Attempt 时间预算与动态续期控制器（纯确定性计算）：
 * 统一计算初始截止时刻、硬上限、多旗进展续期、单旗高信号里程碑安全续期（上限 2 次）与单轮提示预算；
 * 同时提供基于确定性进展快照的预算检查点续期（70% / 90% / 初始到期点），受单题硬上限与全局总预算双闸约束。
 */
export function createAttemptBudget(opts: {
  profile: ProfileConfig;
  domain: ChallengeDomain;
  isMultiFlag: boolean;
  startMs: number;
  benchmarkStartMs: number;
  onSingleFlagBonus?: (reason: string, bonusSec: number, used: number) => void;
  onHostSuspendCompensated?: (shiftSec: number) => void;
  progressTracker?: ProgressTracker;
  getReasonerVerdict?: () => ProgressVerdict | undefined;
  onProgressSnapshot?: (result: {
    trigger: string;
    snapshot: ProgressSnapshot;
    granted: boolean;
    reason: string;
  }) => void;
}) {
  const { profile, domain, isMultiFlag, startMs, benchmarkStartMs } = opts;
  const initialBudgetSec = isMultiFlag
    ? profile.multiFlagInitialTimeoutSec
    : domain === "binary_pwn" || domain === "reverse" || domain === "java_audit"
      ? profile.singleFlagBinaryTimeoutSec
      : profile.singleFlagWebTimeoutSec;
  const maxBudgetSec = isMultiFlag ? profile.multiFlagMaxTimeoutSec : initialBudgetSec * 2;
  let globalBudgetEndMs = benchmarkStartMs + Math.max(0, profile.totalBudgetSec - profile.endgameGraceSec) * 1000;
  let hardCapMs = Math.min(startMs + maxBudgetSec * 1000, globalBudgetEndMs);
  let deadlineMs = Math.min(startMs + initialBudgetSec * 1000, globalBudgetEndMs);
  // 以真实挂钟构造时刻作为基线，避免测试传入历史 startMs 时被误判为宿主机休眠跳变
  let lastWallNow = Date.now();
  const effectiveInitialSpanMs = Math.max(1, deadlineMs - startMs);
  // 留出 5%（上限 45s）提前量触发 expiry 检查点，确保位于 team 退出窗（23s）之前且严格晚于 90pct，杜绝到期续期永远触发不到
  const expiryLeadMs = Math.min(45_000, Math.floor(effectiveInitialSpanMs * 0.05));
  const checkpointDefs = [
    { key: "70pct", atMs: startMs + Math.floor(effectiveInitialSpanMs * 0.7) },
    { key: "90pct", atMs: startMs + Math.floor(effectiveInitialSpanMs * 0.9) },
    { key: "expiry", atMs: Math.max(startMs + 1, deadlineMs - expiryLeadMs) },
  ];
  const evaluatedCheckpoints = new Set<string>();
  const maxSingleFlagBonuses = 2;
  let singleFlagBonusesUsed = 0;

  /**
   * 宿主机休眠/挂起时钟跳变补偿：
   * 正常 5s 定时器周期下 `nowMs - lastWallNow` 仅数秒；若瞬间跳变 >30s（如笔记本合盖/Docker VM 挂起），
   * 将截止时刻、硬上限与未触发检查点顺延 `(delta - 5s)`，避免唤醒瞬间把活槽位误判超时秒杀。
   */
  const compensateWallClockJump = (nowMs = Date.now()): number => {
    const deltaMs = nowMs - lastWallNow;
    lastWallNow = nowMs;
    if (deltaMs <= 30_000) return 0;
    const shiftMs = deltaMs - 5_000;
    deadlineMs += shiftMs;
    hardCapMs += shiftMs;
    globalBudgetEndMs += shiftMs;
    for (const c of checkpointDefs) {
      if (!evaluatedCheckpoints.has(c.key)) c.atMs += shiftMs;
    }
    opts.onHostSuspendCompensated?.(Math.round(shiftMs / 1000));
    return shiftMs;
  };

  const grantSingleFlagBonus = (reason: string, fromMs = deadlineMs): boolean => {
    if (isMultiFlag || singleFlagBonusesUsed >= maxSingleFlagBonuses) return false;
    const bonusSec = profile.singleFlagProgressBonusSec ?? 600;
    const nextDeadlineMs = Math.min(hardCapMs, Math.max(deadlineMs, fromMs) + bonusSec * 1000);
    if (nextDeadlineMs <= deadlineMs) return false;
    singleFlagBonusesUsed += 1;
    deadlineMs = nextDeadlineMs;
    opts.onSingleFlagBonus?.(reason, bonusSec, singleFlagBonusesUsed);
    return true;
  };

  const evaluateAt = (trigger: string, nowMs: number): ProgressRenewalResult => {
    if (!opts.progressTracker) return { evaluated: false, granted: false, reason: "no_progress_tracker" };
    const snapshot = opts.progressTracker.record(nowMs);
    const headroomBaseMs = Math.max(deadlineMs, nowMs);
    const gate = evaluateProgressRenewalGate({
      snapshot,
      reasonerVerdict: opts.getReasonerVerdict?.(),
      isMultiFlag,
      bonusesUsed: singleFlagBonusesUsed,
      maxBonuses: maxSingleFlagBonuses,
      remainingHardCapMs: hardCapMs - headroomBaseMs,
      remainingGlobalMs: globalBudgetEndMs - headroomBaseMs,
    });
    const granted = gate.granted ? grantSingleFlagBonus(`progress:${trigger}`, nowMs) : false;
    const reason = gate.granted && !granted ? "bonus_cap_reached" : gate.reason;
    const result: ProgressRenewalResult = { evaluated: true, trigger, granted, reason, snapshot };
    opts.onProgressSnapshot?.({ trigger, snapshot, granted, reason });
    return result;
  };

  const evaluateProgressRenewal = (trigger: string, nowMs?: number): ProgressRenewalResult => {
    const effectiveNow = nowMs ?? Date.now();
    // 仅真实挂钟轮询触发休眠跳变补偿；调用方显式传入模拟时间点（nowMs）时保持确定性检查点语义
    if (nowMs === undefined) compensateWallClockJump(effectiveNow);
    if (!opts.progressTracker) return { evaluated: false, granted: false, reason: "no_progress_tracker" };
    const due = checkpointDefs.filter((c) => effectiveNow >= c.atMs && !evaluatedCheckpoints.has(c.key));
    if (due.length === 0) return { evaluated: false, granted: false, reason: "checkpoint_not_due" };
    for (const c of due) evaluatedCheckpoints.add(c.key);
    return evaluateAt(due[due.length - 1].key, effectiveNow);
  };

  /** 立即按同一确定性门禁评估（用于 judge breakthrough 续期请求：模型声明不构成证据） */
  const evaluateProgressRenewalNow = (trigger: string, nowMs = Date.now()): ProgressRenewalResult =>
    evaluateAt(trigger, nowMs);

  return {
    getDeadlineMs: () => {
      compensateWallClockJump();
      return deadlineMs;
    },
    getHardCapMs: () => hardCapMs,
    getGlobalBudgetEndMs: () => globalBudgetEndMs,
    compensateWallClockJump,
    extendMultiFlagDeadline: () => {
      if (!isMultiFlag) return;
      deadlineMs = Math.min(hardCapMs, deadlineMs + profile.multiFlagProgressBonusSec * 1000);
    },
    grantSingleFlagMilestoneBonus: (reason: string): boolean => grantSingleFlagBonus(reason),
    evaluateProgressRenewal,
    evaluateProgressRenewalNow,
    computePromptBudgetMs: (): number => {
      // 在每次取预算前顺带检查时钟跳变与预算检查点：到期前若窗口内有确定性进展则自动续期
      compensateWallClockJump();
      evaluateProgressRenewal("prompt");
      const rem = deadlineMs - Date.now();
      return rem > 60_000 ? Math.max(15_000, rem - 45_000) : Math.max(15_000, rem);
    },
  };
}

/**
 * 判定槽位异常属于平台任务已终结、平台级背压/不可用（503/resource_unavailable 等），还是普通可重试瞬态故障：
 * - `isPlatformBackpressureErr` 必须与普通单题瞬态故障区分，供调度器触发跨槽共享指数退避冷却，
 *   防止平台短暂过载在几十秒内连续烧毁整条队列。
 * - `isPlatformCapacityErr` 单独识别“并发实例名额已满”（409 max active challenge instances reached）：
 *   它与 503 过载不同，也与 Pass 1→Pass 2 状态冲突不同——容量满时题目根本没启动（0 秒 0 token），
 *   强行快速重试两次只会把整条队列烧成 PLATFORM_ERROR。它需要更长的退避等待且不应消耗单题 attempt 机会。
 */
export function classifySlotError(msg: string): {
  isTaskFinishedErr: boolean;
  isRetryableSlotErr: boolean;
  isPlatformBackpressureErr: boolean;
  isPlatformCapacityErr: boolean;
} {
  const isTaskFinishedErr = /already finished|task[^\n]*finished/i.test(msg);
  const isPlatformCapacityErr =
    !isTaskFinishedErr &&
    /(?:max\s+active[^\n]*(?:challenge\s+)?instances?|max\s+active\s+containers|too many active\s+instances)/i.test(msg);
  const isPlatformBackpressureErr =
    !isTaskFinishedErr &&
    !isPlatformCapacityErr &&
    /(?:\b(?:429|502|503|504)\b|resource_unavailable|resource not ready|please retry later|service unavailable|too many requests)/i.test(
      msg,
    );
  const isRetryableSlotErr =
    !isTaskFinishedErr &&
    (isPlatformBackpressureErr ||
      isPlatformCapacityErr ||
      /(?:409|max active|abort|fetch failed|econnreset|etimedout|econnrefused|socket)/i.test(msg));
  return { isTaskFinishedErr, isRetryableSlotErr, isPlatformBackpressureErr, isPlatformCapacityErr };
}

export interface WaveGateEval {
  claimConflict: boolean;
  effectiveVerdict: ProgressVerdict | undefined;
  nextStaleWaves: number;
  nextMaxWaves: number;
  nextExtraWavesGranted: number;
  grantBreakthroughBonus: boolean;
  shouldBreak: boolean;
  exitReason?: string;
  shouldParkForPass2: boolean;
  logMessage?: string;
  logLevel?: "INFO" | "WARN";
}

/**
 * 纯函数评估单波次 Reasoner 决策门禁（外部验收权威、进展证据门禁、Pinwhy 收敛门禁与停损规则）：
 * 将状态转移规则从 `scheduler.ts` 循环中抽离，便于单测直接覆盖所有边界组合。
 */
export function evaluateWaveDecision(opts: {
  decision: ReasonDecision;
  pass: 1 | 2;
  wave: number;
  maxWaves: number;
  extraWavesGranted: number;
  staleWaves: number;
  lastRunHitContextReset: boolean;
  acceptedFlags: number;
  expectedFlags: number;
  remainingMs: number;
}): WaveGateEval {
  const { decision, pass, wave, lastRunHitContextReset, acceptedFlags, expectedFlags, remainingMs } = opts;
  const claimConflict = decision.action === "done" && acceptedFlags < expectedFlags;
  const rawVerdict = decision.progress_verdict;
  const effectiveVerdict: ProgressVerdict | undefined =
    rawVerdict === "breakthrough" && (decision.evidence_basis ?? "").trim().length < 10
      ? "narrowing"
      : rawVerdict;

  let nextStaleWaves = opts.staleWaves;
  let nextMaxWaves = opts.maxWaves;
  let nextExtraWavesGranted = opts.extraWavesGranted;
  let grantBreakthroughBonus = false;
  let logMessage: string | undefined;
  let logLevel: "INFO" | "WARN" | undefined;

  if (effectiveVerdict === "breakthrough") {
    nextStaleWaves = 0;
    grantBreakthroughBonus = Boolean(decision.grant_time_extension);
    if (wave >= nextMaxWaves && nextExtraWavesGranted < 2 && remainingMs > 90_000) {
      nextExtraWavesGranted += 1;
      nextMaxWaves += 1;
      logLevel = "INFO";
      logMessage = `[JUDGE-GATE] Breakthrough verified -> granting extra wave (${nextExtraWavesGranted}/2)`;
    }
  } else if (effectiveVerdict === "narrowing") {
    // 有效排雷与缩小攻击面属于非停滞进展，必须重置连续停滞计数，防止隔波单一 stagnant 误触发早停
    nextStaleWaves = 0;
  } else if (effectiveVerdict === "stagnant" && wave > 0) {
    nextStaleWaves += 1;
    if (nextStaleWaves >= 2) {
      return {
        claimConflict, effectiveVerdict, nextStaleWaves, nextMaxWaves, nextExtraWavesGranted,
        grantBreakthroughBonus, shouldBreak: true, exitReason: "converged", shouldParkForPass2: false,
        logLevel: "INFO", logMessage: `[CONVERGED] Judge assessed ${nextStaleWaves} consecutive stagnant waves -> concluding`,
      };
    }
  }

  if (wave >= nextMaxWaves) {
    return {
      claimConflict, effectiveVerdict, nextStaleWaves, nextMaxWaves, nextExtraWavesGranted,
      grantBreakthroughBonus, shouldBreak: true, exitReason: "max_waves", shouldParkForPass2: false,
      logLevel, logMessage,
    };
  }

  if (decision.action === "done") {
    return {
      claimConflict, effectiveVerdict, nextStaleWaves, nextMaxWaves, nextExtraWavesGranted,
      grantBreakthroughBonus, shouldBreak: true,
      exitReason: claimConflict ? "reasoner_claimed_done_unverified" : "solved",
      shouldParkForPass2: claimConflict && pass === 1,
      logLevel: claimConflict ? "WARN" : logLevel,
      logMessage: claimConflict
        ? `[AUTHORITY-GATE] Reasoner claimed done with ${acceptedFlags}/${expectedFlags} accepted -> preserving Pass 2`
        : logMessage,
    };
  }

  if (decision.investment === "stop" && wave >= 1 && nextStaleWaves >= 1) {
    return {
      claimConflict, effectiveVerdict, nextStaleWaves, nextMaxWaves, nextExtraWavesGranted,
      grantBreakthroughBonus, shouldBreak: true, exitReason: "pinwhy_gate_stop",
      shouldParkForPass2: pass === 1,
      logLevel: "INFO",
      logMessage: `[PINWHY-GATE] Consolidated graph exhausted (investment=stop, staleWaves=${nextStaleWaves}) -> stopping`,
    };
  }

  const isContextResetContinuation = wave === 0 && lastRunHitContextReset;
  if (decision.action === "park" && !isContextResetContinuation) {
    return {
      claimConflict, effectiveVerdict, nextStaleWaves, nextMaxWaves, nextExtraWavesGranted,
      grantBreakthroughBonus, shouldBreak: true, exitReason: "reasoner_park",
      shouldParkForPass2: pass === 1, logLevel, logMessage,
    };
  }

  return {
    claimConflict, effectiveVerdict, nextStaleWaves, nextMaxWaves, nextExtraWavesGranted,
    grantBreakthroughBonus, shouldBreak: false, shouldParkForPass2: false, logLevel, logMessage,
  };
}
