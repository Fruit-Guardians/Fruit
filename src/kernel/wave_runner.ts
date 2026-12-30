/**
 * 传统 Waves 批处理编排执行器（从 scheduler.ts 拆出以保持微内核单文件精简）：
 * 保留用于 A/B 对照实验与向后兼容（Phase A 单路突击 → 温热 Conclude → Reasoner 判断 → Parallel Waves）。
 */
import { evaluateWaveDecision } from "./attempt_control.js";
import { exportWorkerTraceArtifact } from "./evidence_index.js";
import { computeChallengeProgress } from "./mission_accounting.js";
import type { PiRpcWorker } from "./pi_runner.js";
import type { RunEventKind } from "./report.js";
import type { ChallengeStateStore } from "./state_store.js";
import type { Challenge, PreflightResult, ProfileConfig, ProgressVerdict, StrategyHooks } from "./types.js";
import type { LogLevel } from "./ui.js";
import { isFlagGoalComplete } from "./utils.js";
import { buildStage1InitialPrompt, buildWaveExplorerPrompt } from "./wave_context.js";

export interface LegacyWavesRunnerOptions {
  challenge: Challenge;
  challengeDir: string;
  store: ChallengeStateStore;
  preflight: PreflightResult;
  profile: ProfileConfig;
  strategy?: StrategyHooks;
  slotId: number;
  pass: 1 | 2;
  mode?: "benchmark" | "mission";
  isMultiFlag: boolean;
  hasUnstartedChallenges: boolean;
  sniperModelCount: number;
  getDeadlineMs: () => number;
  consumeContextResetFlag: () => boolean;
  grantSingleFlagMilestoneBonus: (reason: string) => void;
  /** 将判断 Agent 的进展裁决上报给预算控制器（只作否决权，不单独批准续期） */
  reportProgressVerdict?: (verdict: ProgressVerdict | undefined) => void;
  /** 立即按确定性增量证据评估 judge breakthrough 续期（无确定性证据则拒绝） */
  evaluateProgressRenewalNow?: (trigger: string) => void;
  externalAbortSignal?: AbortSignal;
  intentionalAbortWorkers?: Set<string>;
  workerErrors?: string[];
  stage1PromptOverride?: (ctx: { workerId: string; store: ChallengeStateStore; preflight: PreflightResult }) => string;
  maxWavesOverride?: number;
  maxWaveWorkersOverride?: number;
  spawnWorker: (
    workerId: string,
    opts?: {
      role?: "executor" | "sniper";
      laneIndex?: number;
      isolatePeerWorkers?: boolean;
      stallTurnLimit?: number;
      maxTurns?: number;
    },
  ) => Promise<PiRpcWorker>;
  runWorker: (worker: PiRpcWorker, initialPrompt: string) => Promise<void>;
  concludeWorker: (worker: PiRpcWorker, wid: string, reason: string) => Promise<void>;
  cleanupWorker: (worker: PiRpcWorker) => Promise<void>;
  onWorkerErrorTag: () => void;
  onUiPhase: (phase: string, lastAction: string) => void;
  log: (level: LogLevel, scope: string, msg: string) => void;
  recordEvent: (level: LogLevel, scope: string, msg: string, kind: RunEventKind, data?: Record<string, unknown>) => void;
}

export interface LegacyWavesResult {
  exitReason: string;
  shouldParkForPass2: boolean;
  hotForked: boolean;
  resets: number;
  wavesExecuted: number;
}

export async function runLegacyWavesLoop(opts: LegacyWavesRunnerOptions): Promise<LegacyWavesResult> {
  const { challenge: ch, challengeDir, store, preflight, profile, strategy, slotId, pass, isMultiFlag } = opts;
  const mode = opts.mode ?? "benchmark";
  const isFlagMode = mode === "benchmark" && ch.flag_count > 0;
  const allFlagsCaptured = () => isFlagGoalComplete(store.acceptedFlagCount(), ch.flag_count);
  const workerErrors = opts.workerErrors ?? [];
  let exitReason = "completed";
  let shouldParkForPass2 = false;
  let hotForked = false;
  let resets = 0;
  let wavesExecuted = 0;
  let phaseAFailed = false;
  let recentWaveArtifacts: string[] = [];
  let previousPlanSummary = "";

  if (pass === 1) {
    const w1 = await opts.spawnWorker(`s${slotId}-p1-w1`, {
      stallTurnLimit: isFlagMode ? (profile.stage1StallTurns ?? 60) : undefined,
      maxTurns: 45,
    });
    try {
      const initialPrompt = opts.stage1PromptOverride
        ? opts.stage1PromptOverride({ workerId: w1.workerId, store, preflight })
        : buildStage1InitialPrompt({
            challenge: ch,
            store,
            workerId: w1.workerId,
            briefing: preflight.briefing,
          });
      await opts.runWorker(w1, initialPrompt).catch(async (err) => {
        if (!allFlagsCaptured()) opts.onWorkerErrorTag();
        if (!opts.intentionalAbortWorkers?.has(w1.workerId) && !opts.externalAbortSignal?.aborted) {
          phaseAFailed = true;
          const errText = err instanceof Error ? err.message : String(err);
          workerErrors.push(`phase_a(${w1.workerId}): ${errText}`);
        }
        if (w1.isRunning()) await w1.abort();
      });
      if (!allFlagsCaptured() && !opts.externalAbortSignal?.aborted) {
        opts.onUiPhase("Conclude", "warm summary");
        await opts.concludeWorker(w1, w1.workerId, phaseAFailed ? "phase_a_error" : "phase_a_complete");
      }
      const phaseAArt = exportWorkerTraceArtifact({
        challengeDir,
        artifactsDir: store.artifactsDir,
        tracePath: store.tracePath,
        workerId: w1.workerId,
        label: mode === "mission" ? "mission_phase_a" : "phase_a",
      });
      if (phaseAArt) recentWaveArtifacts = [phaseAArt];
    } finally {
      await opts.cleanupWorker(w1);
    }
  }

  let maxWaves = opts.maxWavesOverride ?? (isMultiFlag ? 6 : pass === 2 ? 5 : 3);
  let extraWavesGranted = 0;
  let wave = 0;
  let staleWaves = 0;
  let prevFallbackGoal = computeChallengeProgress(store).goalScore;

  while (
    !(mode === "mission" && phaseAFailed) &&
    !opts.externalAbortSignal?.aborted &&
    !allFlagsCaptured() &&
    (wave < maxWaves ||
      (isFlagMode && wave === maxWaves && extraWavesGranted < 2 && opts.getDeadlineMs() - Date.now() > 90_000)) &&
    staleWaves < 2 &&
    opts.getDeadlineMs() - Date.now() > 25_000 &&
    strategy?.reason
  ) {
    opts.onUiPhase("Reason", "inspect files & judge");
    const decision = await strategy.reason(ch, store, opts.hasUnstartedChallenges, {
      pass,
      wave,
      stagnantWaves: staleWaves,
      remainingSec: Math.max(0, Math.round((opts.getDeadlineMs() - Date.now()) / 1000)),
      recentArtifacts: recentWaveArtifacts,
      previousPlanSummary: previousPlanSummary || undefined,
    });
    const lastRunHitContextReset = opts.consumeContextResetFlag();
    const gate = evaluateWaveDecision({
      decision,
      pass,
      wave,
      maxWaves,
      extraWavesGranted,
      staleWaves,
      lastRunHitContextReset,
      acceptedFlags: store.acceptedFlagCount(),
      expectedFlags: ch.flag_count,
      remainingMs: opts.getDeadlineMs() - Date.now(),
    });
    const effectiveVerdict = gate.effectiveVerdict;
    opts.reportProgressVerdict?.(effectiveVerdict);
    opts.recordEvent("INFO", ch.unique_code, `reasoner wave=${wave + 1} action=${decision.action} verdict=${effectiveVerdict ?? "legacy"}`, "reasoner", {
      pass,
      wave: wave + 1,
      action: decision.action,
      investment: decision.investment ?? null,
      progress_verdict: effectiveVerdict ?? null,
      files_inspected: decision.files_inspected?.length ?? 0,
      intents: decision.intents.length,
      mark_dead: (decision.consolidate?.markDead ?? []).length,
      reopened: (decision.reopenedDeadEnds ?? []).length,
      stale_waves: staleWaves,
      ...(gate.claimConflict ? { claim_conflict: true } : {}),
    });
    staleWaves = gate.nextStaleWaves;
    maxWaves = gate.nextMaxWaves;
    extraWavesGranted = gate.nextExtraWavesGranted;
    if (gate.grantBreakthroughBonus) {
      if (opts.evaluateProgressRenewalNow) opts.evaluateProgressRenewalNow("judge_breakthrough");
      else opts.grantSingleFlagMilestoneBonus("judge_breakthrough");
    }
    if (gate.logMessage) opts.log(gate.logLevel ?? "INFO", ch.unique_code, gate.logMessage);
    if (gate.shouldParkForPass2 && isFlagMode) shouldParkForPass2 = true;
    if (gate.shouldBreak) {
      if (gate.exitReason) exitReason = gate.exitReason;
      break;
    }
    const isContextResetContinuation = wave === 0 && lastRunHitContextReset;

    wave += 1;
    wavesExecuted = wave;
    resets += 1;
    previousPlanSummary = `Wave ${wave}: action=${decision.action}, investment=${decision.investment ?? "auto"}, intents=[${decision.intents.map((i) => i.title).join(" | ")}]`;

    const maxK = opts.maxWaveWorkersOverride ?? Math.max(1, pass === 2 ? profile.pass2Workers : profile.hotForkWorkers);
    const isFocusedSingle =
      decision.investment === "focus" ||
      (!decision.investment && decision.action === "continue") ||
      isContextResetContinuation;
    const frontierWidth = Math.max(decision.intents.length, store.openIntentCount());
    const k = isFocusedSingle ? 1 : frontierWidth > 0 ? Math.max(1, Math.min(maxK, frontierWidth)) : maxK;
    if (k > 1 || (isMultiFlag && decision.action === "hot_fork")) hotForked = true;
    opts.onUiPhase(`Wave ${wave} (K=${k})`, k > 1 ? "orthogonal race" : "focused strike");

    const useCrossFamilySniper = opts.sniperModelCount >= 2;
    const pass2FullSniper = pass === 2 && opts.sniperModelCount >= 1;
    const waveArtifacts: string[] = [];

    const runExplorer = async (idx: number): Promise<void> => {
      const baseWid = wave === 1 ? `s${slotId}-p${pass}-ex${idx + 1}` : `s${slotId}-p${pass}-w${wave}-ex${idx + 1}`;
      for (let laneRun = 0; laneRun < 2; laneRun++) {
        if (allFlagsCaptured() || opts.externalAbortSignal?.aborted) return;
        if (laneRun > 0 && opts.getDeadlineMs() - Date.now() <= 45_000) return;
        const wid = laneRun === 0 ? baseWid : `${baseWid}-s${laneRun + 1}`;
        const intent = store.claimNextOpenIntent(wid);
        if (laneRun > 0 && !intent) return;
        if (laneRun > 0 && intent) opts.log("INFO", ch.unique_code, `[SWARM] ${baseWid} work-stealing open intent [${intent.id}]: ${intent.title}`);
        const wantsSniper = pass2FullSniper || Boolean(intent?.detail?.includes("[tier=sniper]")) || (k >= 2 && (idx === k - 1 || useCrossFamilySniper));
        const { prompt: explorerPrompt, isCleanMode } = buildWaveExplorerPrompt({
          challenge: ch,
          challengeDir,
          store,
          wid,
          idx,
          k,
          wave,
          wantsSniper,
          isWorkSteal: laneRun > 0,
          intent,
        });
        const w = await opts.spawnWorker(wid, {
          role: wantsSniper ? "sniper" : "executor",
          laneIndex: idx,
          isolatePeerWorkers: isCleanMode,
          stallTurnLimit: isFlagMode ? (profile.waveStallTurns ?? 80) : undefined,
          maxTurns: 36,
        });
        try {
          await opts.runWorker(w, explorerPrompt).catch(async (err) => {
            if (!allFlagsCaptured()) opts.onWorkerErrorTag();
            if (!opts.intentionalAbortWorkers?.has(wid) && !opts.externalAbortSignal?.aborted) {
              const errText = err instanceof Error ? err.message : String(err);
              workerErrors.push(`wave_${wave}(${wid}): ${errText}`);
            }
            if (w.isRunning()) await w.abort();
          });
          if (!allFlagsCaptured() && !opts.externalAbortSignal?.aborted) {
            await opts.concludeWorker(w, wid, `wave_${wave}_explorer_${idx + 1}_r${laneRun + 1}_done`);
          }
          const artPath = exportWorkerTraceArtifact({
            challengeDir,
            artifactsDir: store.artifactsDir,
            tracePath: store.tracePath,
            workerId: wid,
            label: mode === "mission" ? `mission_wave_${wave}` : `wave_${wave}`,
          });
          if (artPath) waveArtifacts.push(artPath);
          if (intent) store.finishIntent(intent.id, "done", `Completed by ${wid}`);
        } finally {
          await opts.cleanupWorker(w);
        }
      }
    };

    await Promise.all(Array.from({ length: k }, (_, i) => runExplorer(i)));
    recentWaveArtifacts = waveArtifacts;

    if (!effectiveVerdict && isFlagMode) {
      const nextGoal = computeChallengeProgress(store).goalScore;
      if (nextGoal > prevFallbackGoal) {
        staleWaves = 0;
        prevFallbackGoal = nextGoal;
        if (wave >= maxWaves && extraWavesGranted < 2 && !allFlagsCaptured() && opts.getDeadlineMs() - Date.now() > 90_000) {
          extraWavesGranted += 1;
          maxWaves += 1;
        }
      } else {
        staleWaves += 1;
        if (staleWaves >= 2) {
          opts.log("INFO", ch.unique_code, `[CONVERGED] ${staleWaves} consecutive waves with zero objective progress -> concluding`);
        }
      }
    }
  }

  if (opts.externalAbortSignal?.aborted) {
    exitReason = "cancelled";
  } else if (allFlagsCaptured()) {
    exitReason = "solved";
  } else if (mode === "mission" && workerErrors.length > 0) {
    exitReason = opts.getDeadlineMs() - Date.now() <= 25_000 ? "timeout" : "error";
  } else if (exitReason === "completed") {
    if (isFlagMode) {
      exitReason =
        staleWaves >= 2
          ? "converged"
          : opts.getDeadlineMs() - Date.now() <= 25_000
            ? "timeout"
            : wave >= maxWaves
              ? "max_waves"
              : "stopped";
    } else {
      exitReason = opts.getDeadlineMs() - Date.now() <= 25_000 ? "timeout" : "completed";
    }
  }
  if (isFlagMode && pass === 1 && !allFlagsCaptured()) {
    shouldParkForPass2 = true;
  }

  return { exitReason, shouldParkForPass2, hotForked, resets, wavesExecuted };
}
