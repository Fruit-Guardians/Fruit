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

/**
 * 单次 Attempt 时间预算与动态续期控制器（纯确定性计算）：
 * 统一计算初始截止时刻、硬上限、多旗进展续期、单旗高信号里程碑安全续期（上限 2 次）与单轮提示预算。
 */
export function createAttemptBudget(opts: {
  profile: ProfileConfig;
  domain: ChallengeDomain;
  isMultiFlag: boolean;
  startMs: number;
  benchmarkStartMs: number;
  onSingleFlagBonus?: (reason: string, bonusSec: number, used: number) => void;
}) {
  const { profile, domain, isMultiFlag, startMs, benchmarkStartMs } = opts;
  const initialBudgetSec = isMultiFlag
    ? profile.multiFlagInitialTimeoutSec
    : domain === "binary_pwn" || domain === "java_audit"
      ? profile.singleFlagBinaryTimeoutSec
      : profile.singleFlagWebTimeoutSec;
  const maxBudgetSec = isMultiFlag ? profile.multiFlagMaxTimeoutSec : initialBudgetSec * 2;
  let deadlineMs = Math.min(
    startMs + initialBudgetSec * 1000,
    benchmarkStartMs + (profile.totalBudgetSec - profile.endgameGraceSec) * 1000,
  );
  const hardCapMs = startMs + maxBudgetSec * 1000;
  let singleFlagBonusesUsed = 0;

  return {
    getDeadlineMs: () => deadlineMs,
    extendMultiFlagDeadline: () => {
      if (!isMultiFlag) return;
      deadlineMs = Math.min(hardCapMs, deadlineMs + profile.multiFlagProgressBonusSec * 1000);
    },
    grantSingleFlagMilestoneBonus: (reason: string) => {
      if (isMultiFlag || singleFlagBonusesUsed >= 2) return;
      singleFlagBonusesUsed += 1;
      const bonusSec = profile.singleFlagProgressBonusSec ?? 600;
      deadlineMs = Math.min(hardCapMs, deadlineMs + bonusSec * 1000);
      opts.onSingleFlagBonus?.(reason, bonusSec, singleFlagBonusesUsed);
    },
    computePromptBudgetMs: (): number => {
      const rem = deadlineMs - Date.now();
      return rem > 60_000 ? Math.max(15_000, rem - 45_000) : Math.max(15_000, rem);
    },
  };
}

/**
 * 判定槽位异常属于平台任务已终结、平台级背压/不可用（503/resource_unavailable 等），还是普通可重试瞬态故障：
 * - `isPlatformBackpressureErr` 必须与普通单题瞬态故障区分，供调度器触发跨槽共享指数退避冷却，
 *   防止平台短暂过载在几十秒内连续烧毁整条队列。
 */
export function classifySlotError(msg: string): {
  isTaskFinishedErr: boolean;
  isRetryableSlotErr: boolean;
  isPlatformBackpressureErr: boolean;
} {
  const isTaskFinishedErr = /already finished|task[^\n]*finished/i.test(msg);
  const isPlatformBackpressureErr =
    !isTaskFinishedErr &&
    /(?:\b(?:429|502|503|504)\b|resource_unavailable|resource not ready|please retry later|service unavailable|too many requests)/i.test(
      msg,
    );
  const isRetryableSlotErr =
    !isTaskFinishedErr &&
    (isPlatformBackpressureErr ||
      /(?:409|max active|abort|fetch failed|econnreset|etimedout|econnrefused|socket)/i.test(msg));
  return { isTaskFinishedErr, isRetryableSlotErr, isPlatformBackpressureErr };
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
