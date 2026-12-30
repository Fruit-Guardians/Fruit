import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  createAttemptBudget,
  runConcludeWithFallback,
  runWorkerWithAnnouncedContinue as execWorkerWithAnnouncedContinue,
} from "./attempt_control.js";
import { createWorkerIpcCallbacks } from "./challenge_ipc.js";
import { createDelegateHandler } from "./delegation.js";
import {
  AttemptLease,
  mapExitReasonToTerminationReason,
  resolveObjectiveResult,
  type ObjectiveResult,
  type ReleaseStatus,
  type StoppableWorker,
  type TerminationReason,
} from "./lifecycle.js";
import type { LocalLlmProxy } from "./llm_proxy.js";
import {
  computeFailureTags,
  formatAttemptCompletionLine,
  inferDomain,
  mergeAttemptWithPriorFailures,
  mergeFailedAttemptsSummary,
  readAcceptedFlagsFromDisk,
} from "./mission_accounting.js";
import { PiRpcWorker } from "./pi_runner.js";
import { classifyProgressAtEnd, ProgressTracker } from "./progress_snapshot.js";
import { appendRunEvent, type RunEventKind } from "./report.js";
import { PlatformRetryController } from "./slot_retry.js";
import {
  collectSiblingTargetIps,
  DEFAULT_SYSTEM_PROMPT,
  extractHostname,
  type AttemptIdentity,
  type QueuedTask,
  type SchedulerOptions,
  type SpawnWorkerOpts,
} from "./scheduler_support.js";
export type { SchedulerOptions };
import { ChallengeStateStore } from "./state_store.js";
import type { TSecClient } from "./tsec_client.js";
import type {
  Challenge,
  ChallengeRunSummary,
  FailureTag,
  ProfileConfig,
  ProgressEndClass,
  ProgressVerdict,
  StrategyHooks,
} from "./types.js";
import {
  formatToolAction,
  shortWorkerLabel,
  type LogLevel,
  type TerminalUI,
} from "./ui.js";
import { sleep } from "./utils.js";
import type { KernelWatchdog } from "./watchdog.js";
import { executeLeadSessionOnPool, type LiveWorkerPool } from "./worker_pool.js";
import { runLegacyWavesLoop } from "./wave_runner.js";

/**
 * L0 核心调度器：事件驱动的双轨并发调度引擎（默认 3 槽并发）。
 *
 * 架构与生命周期编排：
 * - 双轨队列：Pass 1 先扫单旗题（快速拿分），再打多旗纵向渗透题；Pass 1 未攻克的题自动泊入 Pass 2 复攻队列。
 * - 单题状态机：Preflight（零主动探测） -> Phase A 快速突击（K=1，停滞驱动退出）
 *   -> Phase B 温热 Conclude（同会话吃满 KV-Cache） -> Phase C 收敛驱动的正交多路波次循环（Reason/Critic <-> K=2..3 并发探索 + Work-Stealing）。
 * - 核心不变量：
 *   1. 多旗题（flag_count > 1）推进期间绝不中途 `/close` 容器，在同一活靶机上热分叉多路 Worker，并通过里程碑动态续期。
 *   2. 跨槽位隔离：实时汇总其他活跃槽位的靶机 IP 注入 `forbiddenHosts`，防止并发槽位误扫邻槽靶机。
 *   3. 收敛门禁（Pinwhy Gate）：客观连续停滞（`staleWaves >= 1`）与 Reasoner 审阅巩固后图谱的 `investment="stop"` 必须双重吻合才提前止损。
 */
export class DualTrackScheduler {
  private readonly opts: SchedulerOptions;
  private readonly benchmarkStartMs = Date.now();
  private readonly activeWorkersByChallenge = new Map<string, Set<StoppableWorker>>();
  private readonly runningChallenges = new Set<string>();

  private activeTargetIpsByChallenge = new Map<string, Set<string>>();
  /** 跨槽共享的平台背压冷却与 409 容量等待状态机 */
  private readonly platformRetry: PlatformRetryController;

  constructor(opts: SchedulerOptions) {
    this.opts = opts;
    const backoffBaseMs = Math.max(10, opts.platformBackoffBaseMs ?? 15_000);
    const capacityBaseMs = Math.max(10, opts.capacityBackoffBaseMs ?? 30_000);
    this.platformRetry = new PlatformRetryController({
      backoffBaseMs,
      backoffMaxMs: Math.max(backoffBaseMs, opts.platformBackoffMaxMs ?? 120_000),
      maxPlatformRetries: Math.max(1, opts.maxPlatformRetries ?? 6),
      capacityBaseMs,
      capacityMaxMs: Math.max(capacityBaseMs, opts.capacityBackoffMaxMs ?? 180_000),
      maxCapacityWaits: Math.max(1, opts.maxCapacityWaits ?? 8),
      slotRetryDelayMs: opts.slotRetryDelayMs ?? 2000,
    });
  }

  // 汇总其他活跃槽位正在攻打的靶机 IP（排除本题目自身 IP），防止并发运行时跨槽误扫
  private getSiblingTargetIps(excludeCode: string): string[] {
    return collectSiblingTargetIps(this.activeTargetIpsByChallenge, excludeCode);
  }

  private log(
    level: LogLevel,
    scope: string,
    message: string,
    structured?: { kind: RunEventKind; data?: Record<string, unknown> },
  ): void {
    appendRunEvent(this.opts.runsDir, { ts: Date.now(), level, scope, message, ...structured });
    if (this.opts.ui) {
      this.opts.ui.logEvent(level, scope, message);
      return;
    }
    if (level === "ERROR") console.error(`[Fruit][${scope}] ${message}`);
    else console.log(`[Fruit][${scope}] ${message}`);
  }

  /** 仅写入 events.jsonl 的静默结构化观测（不输出终端、不干扰 Agent） */
  private recordEvent(level: LogLevel, scope: string, message: string, kind: RunEventKind, data?: Record<string, unknown>): void {
    appendRunEvent(this.opts.runsDir, { ts: Date.now(), level, scope, message, kind, data });
  }

  private remainingGlobalSec(): number {
    return Math.max(0, this.opts.profile.totalBudgetSec - Math.floor((Date.now() - this.benchmarkStartMs) / 1000));
  }

  async runAll(): Promise<ChallengeRunSummary[]> {
    const runId = this.opts.runId ?? randomUUID();
    await this.opts.client.checkConnectivity();
    let challenges = await this.opts.client.listChallenges();
    if (this.opts.onlyCodes?.length) {
      const allow = new Set(this.opts.onlyCodes);
      challenges = challenges.filter((c) => allow.has(c.unique_code));
    }
    challenges = challenges.filter((c) => !c.is_completed);
    if (this.opts.skipCodes?.size) {
      const before = challenges.length;
      challenges = challenges.filter((c) => !this.opts.skipCodes!.has(c.unique_code));
      const skipped = before - challenges.length;
      if (skipped > 0) {
        this.log("INFO", "resume", `Skipped ${skipped} already-solved challenge(s)`);
      }
    }

    const totalFlags = challenges.reduce((acc, c) => acc + c.flag_count, 0);
    this.opts.ui?.setTotals(challenges.length, totalFlags);

    // 默认按平台返回顺序 FIFO 领题（谁排到谁进，不事前人为臆测快慢，也不把多旗题强行压到队尾）
    const primaryQueue: QueuedTask[] = challenges.map((challenge): QueuedTask => ({ challenge, pass: 1 }));
    const delayedPass2Queue: QueuedTask[] = [];
    const summariesByCode = new Map<string, ChallengeRunSummary>();
    const firstStartMsByCode = new Map<string, number>();
    const pendingFailedSecByCode = new Map<string, number>();
    const pendingFailedAttemptsByCode = new Map<string, number>();
    const lastReleaseStatusByCode = new Map<string, ReleaseStatus>();
    this.opts.ui?.setQueueCounts(primaryQueue.length, delayedPass2Queue.length);

    const maxSlots = Math.max(1, this.opts.profile.maxConcurrency);
    this.platformRetry.resetAll();
    let platformTaskFinished = false;

    // 跨槽共享冷却门禁：平台触发 503/过载或并发名额已满后，所有空闲槽位统一等待冷却结束再领题，避免并发雪崩烧空队列
    const waitPlatformCooldown = async (): Promise<boolean> => {
      while (this.platformRetry.hasActiveCooldown()) {
        if (platformTaskFinished || this.opts.watchdog.isShuttingDown()) return false;
        const remGlobalMs = (this.remainingGlobalSec() - this.opts.profile.endgameNoNewSec) * 1000;
        if (remGlobalMs <= 0) return false;
        const waitMs = Math.min(this.platformRetry.msUntilCooldownEnd(), remGlobalMs, 5_000);
        if (waitMs <= 0) break;
        await sleep(waitMs);
      }
      return (
        !platformTaskFinished &&
        !this.opts.watchdog.isShuttingDown() &&
        this.remainingGlobalSec() > this.opts.profile.endgameNoNewSec
      );
    };

    const nextTask = (): QueuedTask | null => {
      if (platformTaskFinished || this.opts.watchdog.isShuttingDown()) return null;
      if (this.remainingGlobalSec() <= this.opts.profile.endgameNoNewSec) return null;
      let picked: QueuedTask | null = null;
      if (primaryQueue.length > 0) picked = primaryQueue.shift()!;
      else if (delayedPass2Queue.length > 0) picked = delayedPass2Queue.shift()!;
      this.opts.ui?.setQueueCounts(primaryQueue.length, delayedPass2Queue.length);
      return picked;
    };

    // 快照只在终态事件落盘后刷新；写报告失败不能产生第二条 attempt_end。
    const refreshSummary = (summary: ChallengeRunSummary) => {
      try {
        this.opts.onChallengeComplete?.(summary, Array.from(summariesByCode.values()));
      } catch {
        this.log("WARN", summary.unique_code, "summary refresh failed");
      }
    };

    const slotLoop = async (slotId: number): Promise<void> => {
      while (true) {
        if (!(await waitPlatformCooldown())) return;
        const task = nextTask();
        if (!task) return;
        const hasUnstarted = primaryQueue.length > 0;
        const attemptStartMs = Date.now();
        // 同一题同一 Pass 可重复排队；题号、槽位和时间戳均不构成稳定身份。
        const identity: AttemptIdentity = { run_id: runId, attempt_id: randomUUID() };
        if (!firstStartMsByCode.has(task.challenge.unique_code)) {
          firstStartMsByCode.set(task.challenge.unique_code, attemptStartMs);
        }
        try {
          const startMeta = [
            `slot-${slotId}`,
            task.pass > 1 ? `pass ${task.pass}` : "",
            task.challenge.flag_count > 1 ? `${task.challenge.flag_count} flags` : "",
          ]
            .filter(Boolean)
            .join(" · ");
          this.log("START", task.challenge.unique_code, startMeta, { kind: "attempt_start", data: { ...identity, pass: task.pass, slot: slotId, flag_count: task.challenge.flag_count } });
          const {
            summary,
            shouldParkForPass2,
            topMilestone,
            exitReason,
            terminationReason,
            objectiveResult,
            releaseStatus,
            peakCtxTokens,
            turns,
            lastProgressAgeSec,
            progressEndClass,
          } = await this.runChallenge(task, slotId, hasUnstarted, lastReleaseStatusByCode, identity);
          const attemptElapsedSec = summary.elapsed_sec;
          const priorFailedSec = pendingFailedSecByCode.get(task.challenge.unique_code) ?? 0;
          const priorFailedAttempts = pendingFailedAttemptsByCode.get(task.challenge.unique_code) ?? 0;
          pendingFailedSecByCode.delete(task.challenge.unique_code);
          pendingFailedAttemptsByCode.delete(task.challenge.unique_code);

          const mergedSummary = mergeAttemptWithPriorFailures({
            prevSummary: summariesByCode.get(task.challenge.unique_code),
            priorFailedSec,
            priorFailedAttempts,
            current: summary,
            firstStartMs: firstStartMsByCode.get(task.challenge.unique_code) ?? attemptStartMs,
            nowMs: Date.now(),
          });
          summariesByCode.set(task.challenge.unique_code, mergedSummary);
          this.opts.ui?.recordCompleted(mergedSummary);

          const willPark = shouldParkForPass2 && task.pass === 1 && summary.accepted_flags < task.challenge.flag_count;
          if (willPark) {
            delayedPass2Queue.push({ challenge: { ...task.challenge, container_status: undefined, container_addr: [] }, pass: 2 });
            this.opts.ui?.setQueueCounts(primaryQueue.length, delayedPass2Queue.length);
          }

          this.log(
            summary.accepted_flags >= summary.flag_count ? "DONE" : "WARN",
            task.challenge.unique_code,
            formatAttemptCompletionLine({ summary, attemptElapsedSec, topMilestone, willPark }),
            {
              kind: "attempt_end",
              data: {
                ...identity,
                pass: task.pass,
                execution_state: "finished",
                exit_reason: exitReason,
                termination_reason: terminationReason,
                objective_result: objectiveResult,
                release_status: releaseStatus,
                elapsed_sec: attemptElapsedSec,
                waves: summary.resets,
                peak_ctx_tokens: peakCtxTokens,
                turns,
                accepted: summary.accepted_flags,
                expected: task.challenge.flag_count,
                parked: willPark,
                ...(lastProgressAgeSec !== undefined
                  ? { last_progress_age_sec: lastProgressAgeSec, progress_end_class: progressEndClass }
                  : {}),
              },
            },
          );
          refreshSummary(mergedSummary);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const code = task.challenge.unique_code;
          const errElapsedSec = Math.max(0, Math.round((Date.now() - attemptStartMs) / 1000));
          const releaseStatus = lastReleaseStatusByCode.get(code) ?? "not_started";
          pendingFailedSecByCode.set(code, (pendingFailedSecByCode.get(code) ?? 0) + errElapsedSec);
          pendingFailedAttemptsByCode.set(code, (pendingFailedAttemptsByCode.get(code) ?? 0) + 1);
          const actualUsage = this.opts.proxy.getChallengeUsage(code);
          const actualAccepted = readAcceptedFlagsFromDisk(
            path.join(this.opts.runsDir, code),
            summariesByCode.get(code)?.accepted_flags ?? 0,
          );
          const isShuttingDown = this.opts.watchdog.isShuttingDown();

          this.log("ERROR", `slot-${slotId}`, `${code}: ${msg}`);
          this.recordEvent("ERROR", code, msg.slice(0, 160), "attempt_end", {
            ...identity, pass: task.pass, execution_state: "finished",
            exit_reason: isShuttingDown ? "cancelled" : "error",
            termination_reason: isShuttingDown ? "cancelled" : "error",
            objective_result: resolveObjectiveResult(actualAccepted, task.challenge.flag_count, true),
            release_status: releaseStatus, elapsed_sec: errElapsedSec,
            accepted: actualAccepted, expected: task.challenge.flag_count,
          });

          // 启动错误不能证明其他活跃实例是孤儿；禁止在这里按账户批量关闭。
          const retryPlan = this.platformRetry.planRequeue({
            msg,
            code,
            pass: task.pass,
            retries: task.retries ?? 0,
            capacityWaits: task.capacityWaits ?? 0,
            hasGlobalBudget: !this.opts.watchdog.isShuttingDown() && this.remainingGlobalSec() > this.opts.profile.endgameNoNewSec,
          });
          if (retryPlan.haltsQueue) {
            platformTaskFinished = true;
            primaryQueue.length = 0;
            delayedPass2Queue.length = 0;
            this.log("WARN", `slot-${slotId}`, "Platform task already finished — halting queue gracefully.");
          }
          let requeued = false;
          if (retryPlan.requeue) {
            requeued = true;
            const targetQueue = task.pass === 1 ? primaryQueue : delayedPass2Queue;
            const nextTaskState = { ...task, ...retryPlan.requeue.patch };
            if (retryPlan.requeue.position === "tail") targetQueue.push(nextTaskState);
            else targetQueue.unshift(nextTaskState);
            this.opts.ui?.setQueueCounts(primaryQueue.length, delayedPass2Queue.length);
            this.log("WARN", `slot-${slotId}`, retryPlan.requeue.message);
            if (retryPlan.requeue.sleepMs) await sleep(retryPlan.requeue.sleepMs);
          }

          if (!requeued) {
            // 将异常重试累计耗时与尝试次数诚实并入在线摘要，确保在线报告与离线 report.ts 重建口径完全一致
            const failSec = pendingFailedSecByCode.get(code) ?? 0;
            const failAttempts = pendingFailedAttemptsByCode.get(code) ?? 0;
            pendingFailedSecByCode.delete(code);
            pendingFailedAttemptsByCode.delete(code);
            const failureTag =
              retryPlan.isPlatformBackpressureErr || releaseStatus === "not_started" ? "PLATFORM_ERROR" : "PTY_DROP";
            const mergedFailed = mergeFailedAttemptsSummary({
              prev: summariesByCode.get(code), challenge: task.challenge, failedElapsedSec: failSec,
              failedAttempts: failAttempts, firstStartMs: firstStartMsByCode.get(code) ?? attemptStartMs,
              nowMs: Date.now(), failureTag, acceptedFlags: actualAccepted, usage: actualUsage,
            });
            summariesByCode.set(code, mergedFailed);
            this.opts.ui?.recordCompleted(mergedFailed);
            refreshSummary(mergedFailed);
          }
        }
      }
    };

    await Promise.all(Array.from({ length: maxSlots }, (_, i) => slotLoop(i + 1)));
    return Array.from(summariesByCode.values());
  }

  async runChallenge(
    task: QueuedTask,
    slotId: number,
    hasUnstartedChallenges = false,
    releaseStatusSink?: Map<string, ReleaseStatus>,
    identity?: AttemptIdentity,
  ): Promise<{
    summary: ChallengeRunSummary;
    shouldParkForPass2: boolean;
    topMilestone?: string;
    exitReason: string;
    terminationReason: TerminationReason;
    objectiveResult: ObjectiveResult;
    releaseStatus: ReleaseStatus;
    peakCtxTokens: number;
    turns: number;
    lastProgressAgeSec?: number;
    progressEndClass?: ProgressEndClass;
  }> {
    const ch = task.challenge;
    const startMs = Date.now();
    const challengeDir = path.join(this.opts.runsDir, ch.unique_code);
    const store = new ChallengeStateStore(challengeDir, ch);
    const progressTracker = new ProgressTracker({ store, startedAtMs: startMs });
    const isMultiFlag = ch.flag_count > 1;
    const failureTags = new Set<FailureTag>();

    let resets = 0;
    let hotForked = false;
    let shouldParkForPass2 = false;
    let peakCtxTokens = 0;
    let exitReason = "completed";
    let releaseStatus: ReleaseStatus = "not_started";
    let acquired = false;
    let slotTurnCount = 0;
    let effectiveDomain = inferDomain(ch);
    let contextResetCount = 0;
    let hadWorkerCrash = false;
    let hadToolGap = false;
    const doomReasons = new Set<string>();
    let budgetTimer: NodeJS.Timeout | undefined;

    // 单点幂等资源租约：托管本 Attempt 申请的所有资源，确保初始化失败、运行中异常与正常结束只释放一次
    const lease = new AttemptLease({
      missionCode: ch.unique_code,
      slotId,
      runningMissions: this.runningChallenges,
      activeTargetIpsByMission: this.activeTargetIpsByChallenge,
      activeWorkersByMission: this.activeWorkersByChallenge,
      closeContainer: async (code) => {
        await this.opts.client.closeWithRetry(code);
      },
      untrackContainer: (code) => this.opts.watchdog.untrackContainer(code),
      clearUiSlot: (sid) => this.opts.ui?.clearSlot(sid),
      onStopSurvivingWorker: async (w) => {
        const piWorker = w as PiRpcWorker;
        // 必须先确认子进程真正退出，再解除 Watchdog、UI 与代理注册；未退出则抛错保留外层追踪
        await piWorker.shutdown();
        if (piWorker.isRunning()) {
          throw new Error(`Surviving worker ${piWorker.workerId} still running after shutdown`);
        }
        this.opts.watchdog.untrackWorker(piWorker.workerId);
        this.opts.ui?.removeSlotLane(slotId, piWorker.workerId);
        this.opts.proxy.unregisterWorker(piWorker.workerToken);
      },
    });

    const registeredOfflineHosts: string[] = [];
    try {
      if (task.pass === 1) {
        store.addGoal(`Capture ${ch.flag_count} flag(s) for ${ch.unique_code} (${ch.name})`, ch.description);
      }

      // 终局 Hint 门禁：仅当显式开启 endgame_ev、进入 Pass 2 且全局剩余 <=45min 且 0 旗时才拉取
      if (
        task.pass === 2 &&
        !task.hintInjected &&
        this.opts.profile.allowHint === "endgame_ev" &&
        this.remainingGlobalSec() <= 2700 &&
        store.acceptedFlagCount() === 0
      ) {
        try {
          const hintText = await this.opts.client.getHint(ch.unique_code);
          store.recordValidatedNode({
            type: "hint",
            title: "Platform Endgame Hint",
            detail: hintText,
            status: "confirmed",
            evidence_artifact: "platform:/openapi/v1/challenges/hint",
            author: "kernel",
          });
        } catch {
          // Ignore unavailable hint
        }
      }

      lease.begin();
      this.opts.watchdog.trackLease(lease);
      this.opts.ui?.updateSlot(slotId, {
        status: "active",
        challengeCode: ch.unique_code,
        phase: "Starting",
        turnCount: 0,
        contextTokens: 0,
        contextResetTokens: this.opts.profile.contextResetTokens,
        flagsCollected: store.acceptedFlagCount(),
        flagCount: ch.flag_count,
        startedAtMs: startMs,
        lastAction: "start container",
      });
      const started = await this.opts.client.ensureStarted(ch);
      // 任意题目容器成功启动即说明平台调度已恢复；若为全新启动则同步清零容量退避阶梯
      this.platformRetry.resetBackpressure(started.reused === false);
      if (started.reused === false) {
        acquired = true;
        this.opts.watchdog.trackContainer(ch.unique_code);
        lease.markContainerTracked();
      } else {
        this.recordEvent("INFO", ch.unique_code, "container close skipped: not owned", "guard",
          { guard: "container_not_owned", pass: task.pass });
      }
      if (this.opts.watchdog.isShuttingDown()) {
        throw new Error("scheduler_shutting_down");
      }
      store.registerContainerEpoch(started.container_addr, Boolean(started.reused));
      this.opts.proxy.registerChallengeLog(ch.unique_code, store.proxyLogPath, task.pass);
      const currentIps = new Set(
        started.container_addr
          .map((a) => a.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split("/")[0].split(":")[0])
          .filter(Boolean),
      );
      lease.setTargetIps(currentIps);
      if (this.opts.offlineTargetRegistry) {
        for (const h of currentIps) {
          this.opts.offlineTargetRegistry.addAllowedHost(h);
          registeredOfflineHosts.push(h);
        }
      }

      this.opts.ui?.updateSlot(slotId, { phase: "Preflight", lastAction: "env readiness" });
      const preflight = this.opts.strategy?.preflight
        ? await this.opts.strategy.preflight(ch, started, store)
        : {
            ready: true,
            domain: inferDomain(ch),
            briefing: `Targets: ${started.container_addr.join(", ")}\nDescription: ${ch.description}`,
            downloadedFiles: [],
          };

      const syncSlotGraphStats = () => {
        const assets = store.getAssets();
        const epoch = assets.instance_epoch;
        // 每次图谱/回合变化都留一份内存进展采样，保证预算检查点的窗口增量准确
        const progressVector = progressTracker.record(Date.now(), { persist: false }).vector;
        this.opts.ui?.updateSlotGraphStats(slotId, {
          facts: progressVector.confirmed_facts,
          milestones: store.currentEpochMilestoneCount(),
          credentials: assets.credentials.filter((c) => c.epoch === epoch).length,
          internalHosts: assets.internal_hosts.filter((h) => h.epoch === epoch).length,
        });
      };

      effectiveDomain = preflight.domain;
      this.opts.ui?.updateSlot(slotId, {
        domain: effectiveDomain,
        phase: task.pass === 1 ? "Bootstrap" : "Pass 2",
        lastAction: "thinking",
      });
      syncSlotGraphStats();
      const systemPrompt =
        this.opts.strategy?.buildSystemPrompt?.(effectiveDomain) ?? DEFAULT_SYSTEM_PROMPT;

      let lastReasonerVerdict: ProgressVerdict | undefined;
      const budget = createAttemptBudget({
        profile: this.opts.profile,
        domain: effectiveDomain,
        isMultiFlag,
        startMs,
        benchmarkStartMs: this.benchmarkStartMs,
        progressTracker,
        getReasonerVerdict: () => lastReasonerVerdict,
        onSingleFlagBonus: (reason, bonusSec, used) => {
          this.log("INFO", ch.unique_code, `bonus (${reason}) -> +${bonusSec}s safety cap bonus (${used}/2)`);
        },
        onProgressSnapshot: (res) => {
          const d = res.snapshot.window_delta;
          this.recordEvent(
            "INFO",
            ch.unique_code,
            `progress(${res.trigger}) highValue=${d.high_value_increments} goalΔ=${d.goal_score_delta} -> ${res.granted ? "renew" : res.reason}`,
            "progress",
            {
              ...identity,
              pass: task.pass,
              trigger: res.trigger,
              granted: res.granted,
              reason: res.reason,
              window_sec: res.snapshot.window_sec,
              high_value_increments: d.high_value_increments,
              goal_score_delta: d.goal_score_delta,
              knowledge_score_delta: d.knowledge_score_delta,
              open_hypotheses_delta: d.open_hypotheses_delta,
              last_progress_age_sec: res.snapshot.last_progress_age_sec,
              window: d,
            },
          );
        },
      });
      const { extendMultiFlagDeadline, grantSingleFlagMilestoneBonus, computePromptBudgetMs } = budget;
      budgetTimer = setInterval(() => {
        try {
          budget.evaluateProgressRenewal("timer");
        } catch {
          // 预算检查点观测失败绝不能打断调度
        }
      }, 5_000);
      budgetTimer.unref?.();
      const abortAllChallengeWorkers = () => lease.abortAllWorkers();
      let lastRunHitContextReset = false;
      let activeLivePool: LiveWorkerPool | null = null;
      let activeCollabHooks: {
        onExternalEvent: (
          kind: "flag_accepted" | "all_flags_captured" | "milestone" | "credential" | "pivot" | "worker_loop_alert",
          summary: string,
          workerId?: string,
        ) => void;
      } | null = null;
      const submittingFlags = new Set<string>();

    // 派生并注册单个 Pi Worker：组装隔离工作区、跨槽禁区、L0 代理回调与停滞监控
    const spawnAndRegisterWorker = async (
      workerId: string,
      workerOpts?: SpawnWorkerOpts,
    ): Promise<PiRpcWorker> => {
      const isSubagent = Boolean(workerOpts?.isSubagent);
      const laneLabel = shortWorkerLabel(workerId);
      const laneTier: "fast" | "sniper" | undefined =
        workerOpts?.role === "sniper" ? "sniper" : workerOpts?.laneIndex !== undefined ? "fast" : undefined;
      const workerDir = workerOpts?.workerDir ?? store.ensureWorkerDir(workerId);
      let turnsSinceMilestone = 0;
      let stallAbortFired = false;
      const forbiddenHosts = Array.from(new Set([...store.getAssets().forbidden_hosts, ...this.getSiblingTargetIps(ch.unique_code)]));

      const isOfflineMode = Boolean(this.opts.profile.offline || this.opts.offlineProxyPort);
      const worker = new PiRpcWorker({
        workerId,
        challengeCode: ch.unique_code,
        challengeDir,
        runDir: this.opts.runsDir,
        workerDir,
        roDir: store.roDir,
        artifactsDir: store.artifactsDir,
        proxyPort: this.opts.proxy.getPort(),
        modelId: this.opts.profile.model,
        role: workerOpts?.role ?? "executor",
        laneIndex: workerOpts?.laneIndex,
        enableCodemode: Boolean(this.opts.profile.enableCodemode),
        systemPrompt: workerOpts?.systemPromptOverride ?? systemPrompt,
        allowedTargets: store.getActiveTargets(),
        forbiddenHosts,
        ...(isOfflineMode ? { environmentConstraints: { blockPublicInternet: true } } : {}),
        ...(this.opts.offlineProxyPort ? { offlineProxyPort: this.opts.offlineProxyPort } : {}),
        domain: effectiveDomain,
        maxNoProgressTurns:
          effectiveDomain === "binary_pwn" || effectiveDomain === "java_audit"
            ? this.opts.profile.maxTurnsBinary
            : this.opts.profile.maxTurnsWeb,
        isSubagent,
        isolatePeerWorkers: Boolean(workerOpts?.isolatePeerWorkers),
        sessionDir: workerOpts?.sessionDir,
        forkFromSessionPath: workerOpts?.forkFromSessionPath,
        resumeSessionPath: workerOpts?.resumeSessionPath,
        collabRole: workerOpts?.collabRole,
        collabMode: workerOpts?.collabMode,
        maxTurns: workerOpts?.maxTurns,
        piBinary: this.opts.piBinary,
        onEvent: !isSubagent
          ? (rec) => {
              if (rec.type === "tool_execution_start") {
                const toolName = String(rec.toolName ?? rec.name ?? "tool");
                const action = formatToolAction(
                  toolName,
                  rec.args as Record<string, unknown> | undefined,
                  challengeDir,
                );
                this.opts.ui?.upsertSlotLane(slotId, {
                  workerId, label: laneLabel, tier: laneTier, action,
                  contextTokens: this.opts.proxy.getWorkerContextTokens(workerId),
                });
                activeLivePool?.updateWorkerActivity(workerId, action);
                workerOpts?.onToolActivity?.(toolName, action);
              } else if (rec.type === "message_end") {
                const msg = rec.message as { role?: string; toolName?: string; isError?: boolean; content?: Array<{ type?: string; text?: string }> } | undefined;
                if (activeLivePool && msg?.role === "toolResult" && Array.isArray(msg.content)) {
                  const txt = msg.content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
                  if (txt) activeLivePool.recordToolResult(workerId, String(msg.toolName ?? "tool"), txt, Boolean(msg.isError));
                }
              } else if (rec.type === "turn_end") {
                slotTurnCount += 1;
                turnsSinceMilestone += 1;
                const ctxTok = this.opts.proxy.getWorkerContextTokens(workerId);
                activeLivePool?.updateWorkerActivity(workerId, undefined, worker.getTurnCount(), ctxTok);
                peakCtxTokens = Math.max(peakCtxTokens, ctxTok);
                this.opts.ui?.updateSlot(slotId, { turnCount: slotTurnCount, contextTokens: ctxTok });
                syncSlotGraphStats();
                if (
                  workerOpts?.stallTurnLimit &&
                  !stallAbortFired &&
                  turnsSinceMilestone >= workerOpts.stallTurnLimit &&
                  store.acceptedFlagCount() < ch.flag_count
                ) {
                  stallAbortFired = true;
                  this.log(
                    "RESET",
                    ch.unique_code,
                    `${workerId} progress stall (${turnsSinceMilestone} turns w/o milestone) -> warm conclude`,
                    { kind: "guard", data: { guard: "stall_reset", worker: workerId, turns: turnsSinceMilestone, limit: workerOpts.stallTurnLimit, pass: task.pass } },
                  );
                  void worker.abort();
                }
              }
            }
          : undefined,
        onExit: (code, signal, intentional) => {
          if (intentional) return;
          const stderr = worker.getStderr();
          if (/command not found|No module named/i.test(stderr)) {
            hadToolGap = true;
          }
          // 信号强杀（如 OOM SIGKILL 时 code===null, signal==="SIGKILL"）同样视为非正常崩溃；
          // 不在 onExit 中无 await 重复触发 fallbackConclude，避免与编排器主路径 runConcludeWithFallback 并发竞态
          if ((code !== 0 || signal !== null) && store.acceptedFlagCount() < ch.flag_count) {
            if (!isSubagent) hadWorkerCrash = true;
            void this.opts.watchdog.notifyWorkerCrash(
              ch.unique_code,
              workerId,
              `code=${code} signal=${signal}`,
            );
          }
        },
      });

      const handleDelegate =
        !isSubagent && workerOpts?.collabRole !== "lead" && workerOpts?.collabRole !== "member"
          ? createDelegateHandler({
            workerId, challenge: ch, store, profile: this.opts.profile, systemPrompt,
            proxyPort: this.opts.proxy.getPort(), proxyAuthToken: this.opts.proxy.getInternalLlmToken(),
            getDeadlineMs: () => budget.getDeadlineMs(),
            isCancelled: () => this.opts.watchdog.isShuttingDown() || !worker.isRunning(),
            disableParallelFanout: this.opts.profile.orchestration === "lead",
            log: (level, scope, msg) => this.log(level, scope, msg),
            recordEvent: (level, scope, msg, kind, data) => this.recordEvent(level, scope, msg, kind, data),
            onAction: (action) => this.opts.ui?.upsertSlotLane(slotId, {
              workerId, label: laneLabel, tier: laneTier, action,
              contextTokens: this.opts.proxy.getWorkerContextTokens(workerId),
            }),
            spawnSubagent: (subId, subOpts) => spawnAndRegisterWorker(subId, {
              isSubagent: true, isolatePeerWorkers: subOpts.isolatePeerWorkers, role: "subagent",
              maxTurns: subOpts.maxTurns, systemPromptOverride: subOpts.systemPromptOverride,
            }),
            cleanupSubagent: (subWorker) => cleanupWorker(subWorker),
          })
        : undefined;

      const { onFlag, onAsset } = createWorkerIpcCallbacks({
        worker, workerId, challenge: ch, effectiveDomain, isMultiFlag, store, client: this.opts.client,
        proxyPort: this.opts.proxy.getPort(), benchmarkHost: extractHostname(this.opts.client.baseUrl),
        siblingTargetIps: () => this.getSiblingTargetIps(ch.unique_code), submittingFlags, doomReasons,
        log: (level, scope, msg, structured) => this.log(level, scope, msg, structured),
        recordEvent: (level, scope, msg, kind, data) => {
          this.recordEvent(level, scope, msg, kind, data);
          if (kind === "guard" && data?.guard === "doom_steer") {
            const detail = String(data.detail ?? "exact_loop");
            activeLivePool?.recordDoomSteer(workerId, detail);
            activeCollabHooks?.onExternalEvent("worker_loop_alert", `${workerId} hit verbatim loop (${detail})`, workerId);
          }
        },
        onFlagsUpdated: (collected) => {
          this.opts.ui?.updateSlot(slotId, { flagsCollected: collected });
          const evKind = collected >= ch.flag_count ? "all_flags_captured" : "flag_accepted";
          const evSummary = `Platform accepted flag (${collected}/${ch.flag_count}) via ${workerId}`;
          activeLivePool?.notifyExternalEvent(evKind, evSummary, workerId);
          activeCollabHooks?.onExternalEvent(evKind, evSummary, workerId);
        },
        onGraphChanged: syncSlotGraphStats,
        onMilestoneResetStall: (mKind) => {
          turnsSinceMilestone = 0;
          const mSum = `Milestone (${mKind ?? "generic"}) observed on ${workerId}`;
          activeLivePool?.notifyExternalEvent("milestone", mSum, workerId);
          activeCollabHooks?.onExternalEvent("milestone", mSum, workerId);
        },
        extendMultiFlagDeadline, grantSingleFlagMilestoneBonus, abortAllChallengeWorkers,
      });

      this.opts.proxy.registerWorker({
        workerId,
        workerToken: worker.workerToken,
        challengeCode: ch.unique_code,
        challengeDir,
        proxyLogPath: store.proxyLogPath,
        pass: task.pass,
        deadlineMs: budget.getDeadlineMs(),
        getDeadlineMs: () => budget.getDeadlineMs(),
        contextResetTokens: this.opts.profile.contextResetTokens,
        onFlag,
        onAsset: async (payload) => {
          const res = await onAsset(payload);
          const kind = String(payload.kind ?? "");
          if (res.accepted && (kind === "credential" || kind === "pivot")) {
            activeLivePool?.notifyExternalEvent(kind, `Verified ${kind} observed on ${workerId}`, workerId);
            activeCollabHooks?.onExternalEvent(kind, `Verified ${kind} observed on ${workerId}`, workerId);
          }
          return res;
        },
        onDelegate: !isSubagent && workerOpts?.collabRole !== "member" ? handleDelegate : undefined,
        onCollab: workerOpts?.onCollab,
        onContextThreshold: !isSubagent
          ? (wid, ctxTokens) => {
              this.log("RESET", ch.unique_code, `CTX-RESET (${Math.round(ctxTokens / 1000)}k) aborting ${wid} for warm Conclude`, {
                kind: "guard",
                data: { guard: "ctx_reset", worker: wid, ctx_tokens: ctxTokens, limit: this.opts.profile.contextResetTokens, pass: task.pass },
              });
              contextResetCount += 1;
              // 仅非 member 主控（Lead / Deep / Wave）触发 650k 时才标记主会话接力，防止队友超限误触发 Lead 重置
              if (workerOpts?.collabRole !== "member") {
                lastRunHitContextReset = true;
              }
              void worker.abort();
            }
          : undefined,
        getTeamSync: () => store.drainTeamSync(workerId),
        getFlagStatus: () => ({
          collected: store.acceptedFlagCount(),
          total: ch.flag_count,
          completed: store.acceptedFlagCount() >= ch.flag_count,
        }),
        getBudgetSuffix: workerOpts?.getBudgetSuffix,
      });

      // 只要向 L0 代理注册即立刻纳入租约与看门狗管理，防止 spawn 成功但 get_state 握手失败时遗留子进程或代理注册
      lease.attachWorker(worker);
      this.opts.watchdog.trackWorker(worker);
      try {
        await worker.start();
      } catch (startErr) {
        await cleanupWorker(worker).catch(() => undefined);
        throw startErr;
      }
      if (!isSubagent) {
        this.opts.ui?.upsertSlotLane(slotId, {
          workerId,
          label: laneLabel,
          tier: laneTier,
          action: "thinking",
          contextTokens: 0,
        });
      }
      return worker;
    };

    const cleanupWorker = async (worker: PiRpcWorker): Promise<void> => {
      // 关键不变量：必须先确认 worker.shutdown() 真正退出（!isRunning），才可摘除 Lease、Watchdog 与代理注册；
      // 若 shutdown 超时、抛错或进程仍存活，必须保留追踪供外层 AttemptLease/Watchdog 兜底回收。
      await worker.shutdown();
      if (worker.isRunning()) {
        throw new Error(`Worker ${worker.workerId} still running after shutdown`);
      }
      lease.detachWorker(worker);
      this.opts.watchdog.untrackWorker(worker.workerId);
      this.opts.ui?.removeSlotLane(slotId, worker.workerId);
      this.opts.proxy.unregisterWorker(worker.workerToken);
      syncSlotGraphStats();
    };

    const concludeWithFallback = (worker: PiRpcWorker, wid: string, reason: string, timeoutMs?: number): Promise<void> =>
      runConcludeWithFallback({
        worker, wid, reason, timeoutMs, pass: task.pass, challenge: ch, store, strategy: this.opts.strategy,
        recordEvent: (level, scope, msg, kind, data) => this.recordEvent(level, scope, msg, kind, { ...data, ...identity }),
      });

    const runWorkerWithAnnouncedContinue = (worker: PiRpcWorker, initialMessage: string): Promise<void> =>
      execWorkerWithAnnouncedContinue({
        worker, initialMessage, challenge: ch, store,
        getDeadlineMs: () => budget.getDeadlineMs(), computePromptBudgetMs,
        log: (level, scope, msg, structured) => this.log(level, scope, msg, structured),
      });

    // --- 编排模式分流：team（Collab V2 默认）/ lead（纯只读活池）/ deep（单主控）/ waves（传统波次） ---
    const workerCallbacks = {
      spawnWorker: spawnAndRegisterWorker, runWorker: runWorkerWithAnnouncedContinue,
      concludeWorker: concludeWithFallback, cleanupWorker,
      onWorkerErrorTag: () => { failureTags.add("LOOP_STUCK"); },
    };
    const onUiPhase = (phase: string, lastAction: string) => this.opts.ui?.updateSlot(slotId, { phase, lastAction });
    const logFn = (level: LogLevel, scope: string, msg: string) => this.log(level, scope, msg);
    const recFn = (level: LogLevel, scope: string, msg: string, kind: RunEventKind, data?: Record<string, unknown>) => {
      // 收尾成功与执行中断可同时成立；只追加审计字段，绝不改变目标判定。
      if (identity && kind === "team" && data?.action === "lead_interrupted") {
        identity.lead_interruption = data.cause === "settle_timeout" ? "settle_timeout" : "interrupted";
      }
      this.recordEvent(level, scope, msg, kind, { ...data, ...identity });
    };
    const pass2ForceSniper = task.pass === 2 && this.opts.proxy.getSniperModelCount() >= 1;
    const consumeContextResetFlag = () => { const hit = lastRunHitContextReset; lastRunHitContextReset = false; return hit; };

    // 起始环境就绪门禁：当分配了网络目标却全部不可达（ready === false）时直接诚实拦截，不派 Agent 空转烧 Token
    if (preflight.ready === false) {
      const reason = preflight.notReadyReason ?? "target environment not ready";
      failureTags.add("PLATFORM_ERROR");
      exitReason = "error";
      shouldParkForPass2 = task.pass === 1;
      this.log("WARN", ch.unique_code, `[BOOTSTRAP] ${reason} — skipping agent launch`, {
        kind: "guard",
        data: { ...identity, guard: "preflight_not_ready", reason, pass: task.pass },
      });
    } else if (this.opts.profile.orchestration === "team" && this.opts.strategy?.runTeamSession) {
      const maxActiveWorkers = this.opts.profile.maxLiveWorkers ?? Math.max(4, this.opts.profile.pass2Workers + 1);
      const teamRes = await this.opts.strategy.runTeamSession({
        challenge: ch, challengeDir, store, preflight, slotId, pass: task.pass,
        maxActiveWorkers, maxWarmWorkers: Math.max(8, maxActiveWorkers + 3), pass2ForceSniper,
        offline: Boolean(this.opts.profile.offline || this.opts.offlineProxyPort),
        getDeadlineMs: () => budget.getDeadlineMs(), consumeContextResetFlag,
        evaluateBudgetCheckpoint: (trigger) => { budget.evaluateProgressRenewal(trigger); },
        getWorkerContextTokens: (wid) => this.opts.proxy.getWorkerContextTokens(wid),
        spawnWorker: (wid, wOpts) => spawnAndRegisterWorker(wid, { ...wOpts, stallTurnLimit: undefined }),
        concludeWorker: concludeWithFallback, cleanupWorker,
        onWorkerErrorTag: workerCallbacks.onWorkerErrorTag,
        onUiPhase, log: logFn, recordEvent: recFn,
        bindRuntimeHooks: (hooks) => { activeCollabHooks = hooks; },
      });
      ({ exitReason, shouldParkForPass2, hotForked } = teamRes);
      // teamRes.spawns 已为实际成功启动的总队友数（含 fork），不再重复叠加 teamRes.forks
      resets = Math.max(0, teamRes.spawns);
    } else if (this.opts.profile.orchestration === "lead" && this.opts.strategy?.runLeadSession) {
      const leadRes = await executeLeadSessionOnPool({
        poolOptions: {
          challenge: ch, challengeDir, store, preflight, slotId, pass: task.pass, pass2ForceSniper,
          maxActiveWorkers: this.opts.profile.maxLiveWorkers ?? Math.max(4, this.opts.profile.pass2Workers + 1),
          getDeadlineMs: () => budget.getDeadlineMs(),
          callbacks: {
            ...workerCallbacks,
            spawnWorker: (wid, wOpts) => spawnAndRegisterWorker(wid, { ...wOpts, stallTurnLimit: undefined }),
          },
        },
        hasUnstartedChallenges, runLeadSession: this.opts.strategy.runLeadSession,
        setActivePool: (p) => { activeLivePool = p; }, onUiPhase, log: logFn, recordEvent: recFn,
      });
      ({ exitReason, shouldParkForPass2, hotForked } = leadRes);
      resets = Math.max(0, leadRes.spawns - 1);
    } else if (this.opts.profile.orchestration === "deep" && this.opts.strategy?.runDeepSession) {
      const deepRes = await this.opts.strategy.runDeepSession({
        challenge: ch, challengeDir, store, preflight, slotId, pass: task.pass, pass2ForceSniper,
        getDeadlineMs: () => budget.getDeadlineMs(), consumeContextResetFlag,
        ...workerCallbacks,
        spawnWorker: (wid, wOpts) => spawnAndRegisterWorker(wid, { ...wOpts, stallTurnLimit: undefined }),
        onUiPhase, log: logFn, recordEvent: recFn,
      });
      ({ exitReason, shouldParkForPass2, hotForked } = deepRes);
      resets = Math.max(0, deepRes.segments - 1);
    } else {
      const waveRes = await runLegacyWavesLoop({
        challenge: ch, challengeDir, store, preflight, profile: this.opts.profile, strategy: this.opts.strategy,
        slotId, pass: task.pass, isMultiFlag, hasUnstartedChallenges,
        sniperModelCount: this.opts.proxy.getSniperModelCount(),
        getDeadlineMs: () => budget.getDeadlineMs(), consumeContextResetFlag, grantSingleFlagMilestoneBonus,
        reportProgressVerdict: (verdict) => { lastReasonerVerdict = verdict; },
        evaluateProgressRenewalNow: (trigger) => { budget.evaluateProgressRenewalNow(trigger); },
        ...workerCallbacks, onUiPhase, log: logFn, recordEvent: recFn,
      });
      ({ exitReason, shouldParkForPass2, hotForked, resets } = waveRes);
    }
    } finally {
      clearInterval(budgetTimer);
      for (const h of registeredOfflineHosts) {
        this.opts.offlineTargetRegistry?.removeAllowedHost(h);
      }
      this.opts.proxy.unregisterChallengeLog(ch.unique_code);
      // 硬不变量：通过 AttemptLease 单点幂等释放（与 Watchdog 共享同一 releasePromise）；
      // 仅当全部释放确认成功后才从 Watchdog 摘除 Lease，释放失败时诚实上报 unconfirmedResources。
      const releaseRes = await lease.release();
      releaseStatus = !acquired && releaseRes.status === "confirmed" ? "not_started" : releaseRes.status;
      releaseStatusSink?.set(ch.unique_code, releaseStatus);
      if (releaseRes.status === "confirmed") {
        this.opts.watchdog.untrackLease(lease);
      }
      if (releaseRes.errors.length > 0) {
        this.recordEvent("WARN", ch.unique_code, `teardown ${releaseRes.status}: ${releaseRes.errors.join("; ").slice(0, 160)}`, "guard", {
          guard: "attempt_teardown_error",
          release_status: releaseRes.status,
          unconfirmed_resources: releaseRes.unconfirmedResources,
          errors: releaseRes.errors,
        });
      }
    }

    // 终态复盘观测：仅对未完成的 completed/timeout 记录距最近一次实质进展的时间与分类，
    // 仅写入摘要与事件供诊断，不改变 accepted_flags 或外部验收裁决（ADR-0002）。
    let lastProgressAgeSec: number | undefined;
    let progressEndClass: ProgressEndClass | undefined;
    if (store.acceptedFlagCount() < ch.flag_count && (exitReason === "completed" || exitReason === "timeout")) {
      const endSnapshot = progressTracker.record(Date.now());
      lastProgressAgeSec = endSnapshot.last_progress_age_sec;
      progressEndClass = classifyProgressAtEnd(lastProgressAgeSec);
    }
    const finalFailureTags = computeFailureTags(
      failureTags, store, ch.flag_count, doomReasons, contextResetCount, hadWorkerCrash, hadToolGap,
    );
    const usage = this.opts.proxy.getChallengeUsage(ch.unique_code);
    const topMilestone = (store.getAssets().milestones ?? [])
      .filter((m) => m.epoch === store.getAssets().instance_epoch)
      .at(-1)?.kind;
    const terminationReason = mapExitReasonToTerminationReason(exitReason);
    const objectiveResult = resolveObjectiveResult(store.acceptedFlagCount(), ch.flag_count);
    return {
      summary: {
        unique_code: ch.unique_code, name: ch.name, domain: effectiveDomain,
        flag_count: ch.flag_count, accepted_flags: store.acceptedFlagCount(),
        elapsed_sec: Math.round((Date.now() - startMs) / 1000),
        prompt_tokens: usage.prompt, cached_tokens: usage.cached, completion_tokens: usage.completion,
        resets, hot_forked: hotForked, failure_tags: finalFailureTags,
        ...(lastProgressAgeSec !== undefined
          ? { last_progress_age_sec: lastProgressAgeSec, progress_end_class: progressEndClass }
          : {}),
      },
      shouldParkForPass2,
      topMilestone,
      exitReason,
      terminationReason,
      objectiveResult,
      releaseStatus,
      peakCtxTokens,
      turns: slotTurnCount,
      ...(lastProgressAgeSec !== undefined ? { lastProgressAgeSec, progressEndClass } : {}),
    };
  }
}
