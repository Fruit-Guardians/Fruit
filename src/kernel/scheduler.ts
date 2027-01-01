import { randomUUID } from "node:crypto";
import path from "node:path";
import { createTSecArenaAdapter, type ArenaAdapter } from "./arena_adapter.js";
import {
  resolveObjectiveResult,
  type ObjectiveResult,
  type ReleaseStatus,
  type StoppableWorker,
  type TerminationReason,
} from "./lifecycle.js";
import {
  formatAttemptCompletionLine,
  mergeAttemptWithPriorFailures,
  mergeFailedAttemptsSummary,
  readAcceptedFlagsFromDisk,
} from "./mission_accounting.js";
import { appendRunEvent, type RunEventKind } from "./report.js";
import {
  collectSiblingTargetIps,
  type AttemptIdentity,
  type QueuedTask,
  type SchedulerOptions,
} from "./scheduler_support.js";
import { PlatformRetryController } from "./slot_retry.js";
import { runTaskSession } from "./task_session.js";
import type { ChallengeRunSummary, ProgressEndClass } from "./types.js";
import type { LogLevel } from "./ui.js";
import { isFlagGoalComplete, sleep } from "./utils.js";

export type { SchedulerOptions };

/**
 * L0 核心跨题调度器：事件驱动的双轨并发调度引擎（默认 3 槽并发）。
 *
 * 职责严格收敛为「跨题队列编排 + 跨槽共享 503 背压/409 容量退避 + 多槽并发隔离 + Pass 1/Pass 2 双轨复攻 + 同源对账」；
 * 单道题的完整生命周期、资源归属门禁（ADR-0009）与四类编排模式（`team` / `lead` / `deep` / `waves`）
 * 统一委托给平台无关的 `TaskSessionEngine`（`src/kernel/task_session.ts`），平台通信统一经 `ArenaAdapter` 解耦。
 */
export class DualTrackScheduler {
  private readonly opts: SchedulerOptions;
  private readonly adapter: ArenaAdapter;
  private readonly benchmarkStartMs = Date.now();
  private readonly activeWorkersByChallenge = new Map<string, Set<StoppableWorker>>();
  private readonly runningChallenges = new Set<string>();
  private readonly activeTargetIpsByChallenge = new Map<string, Set<string>>();
  /** 跨槽共享的平台背压冷却与 409 容量等待状态机 */
  private readonly platformRetry: PlatformRetryController;

  constructor(opts: SchedulerOptions) {
    this.opts = opts;
    if (opts.adapter) {
      this.adapter = opts.adapter;
    } else if (opts.client) {
      this.adapter = createTSecArenaAdapter(opts.client);
    } else {
      throw new Error("DualTrackScheduler requires either `adapter` or `client`.");
    }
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
  private recordEvent(
    level: LogLevel,
    scope: string,
    message: string,
    kind: RunEventKind,
    data?: Record<string, unknown>,
  ): void {
    appendRunEvent(this.opts.runsDir, { ts: Date.now(), level, scope, message, kind, data });
  }

  private remainingGlobalSec(): number {
    return Math.max(0, this.opts.profile.totalBudgetSec - Math.floor((Date.now() - this.benchmarkStartMs) / 1000));
  }

  async runAll(): Promise<ChallengeRunSummary[]> {
    const runId = this.opts.runId ?? randomUUID();
    if (this.adapter.checkConnectivity) {
      await this.adapter.checkConnectivity();
    }
    let challenges = await this.adapter.listTasks();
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
          this.log("START", task.challenge.unique_code, startMeta, {
            kind: "attempt_start",
            data: { ...identity, pass: task.pass, slot: slotId, flag_count: task.challenge.flag_count },
          });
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

          const willPark =
            shouldParkForPass2 &&
            task.pass === 1 &&
            !isFlagGoalComplete(summary.accepted_flags, task.challenge.flag_count);
          if (willPark) {
            delayedPass2Queue.push({
              challenge: { ...task.challenge, container_status: undefined, container_addr: [] },
              pass: 2,
            });
            this.opts.ui?.setQueueCounts(primaryQueue.length, delayedPass2Queue.length);
          }

          this.log(
            isFlagGoalComplete(summary.accepted_flags, summary.flag_count) ? "DONE" : "WARN",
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
            ...identity,
            pass: task.pass,
            execution_state: "finished",
            exit_reason: isShuttingDown ? "cancelled" : "error",
            termination_reason: isShuttingDown ? "cancelled" : "error",
            objective_result: resolveObjectiveResult(actualAccepted, task.challenge.flag_count, true),
            release_status: releaseStatus,
            elapsed_sec: errElapsedSec,
            accepted: actualAccepted,
            expected: task.challenge.flag_count,
          });

          // 启动错误不能证明其他活跃实例是孤儿；禁止在这里按账户批量关闭（ADR-0009），
          // 但允许对本进程已知释放未确认的 `unconfirmedContainers` 做归属内自愈对账，解开 409 容量死锁。
          const retryPlan = this.platformRetry.planRequeue({
            msg,
            code,
            pass: task.pass,
            retries: task.retries ?? 0,
            capacityWaits: task.capacityWaits ?? 0,
            hasGlobalBudget:
              !this.opts.watchdog.isShuttingDown() &&
              this.remainingGlobalSec() > this.opts.profile.endgameNoNewSec,
          });
          if (retryPlan.isPlatformCapacityErr && this.opts.watchdog.unconfirmedContainers.size > 0) {
            const rec = await this.opts.watchdog.reconcileUnconfirmedContainers();
            if (rec.reclaimed.length > 0) {
              this.log("WARN", `slot-${slotId}`, `Reclaimed ${rec.reclaimed.length} unconfirmed container(s): ${rec.reclaimed.join(", ")}`);
            }
          }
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
              prev: summariesByCode.get(code),
              challenge: task.challenge,
              failedElapsedSec: failSec,
              failedAttempts: failAttempts,
              firstStartMs: firstStartMsByCode.get(code) ?? attemptStartMs,
              nowMs: Date.now(),
              failureTag,
              acceptedFlags: actualAccepted,
              usage: actualUsage,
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
    const res = await runTaskSession({
      challenge: task.challenge,
      adapter: this.adapter,
      proxy: this.opts.proxy,
      watchdog: this.opts.watchdog,
      profile: this.opts.profile,
      runsDir: this.opts.runsDir,
      slotId,
      pass: task.pass,
      mode: "benchmark",
      hasUnstartedChallenges,
      benchmarkStartMs: this.benchmarkStartMs,
      hintInjected: task.hintInjected,
      remainingGlobalSec: () => this.remainingGlobalSec(),
      strategy: this.opts.strategy,
      piBinary: this.opts.piBinary,
      ui: this.opts.ui,
      offlineProxyPort: this.opts.offlineProxyPort,
      offlineTargetRegistry: this.opts.offlineTargetRegistry,
      attemptIdentity: identity,
      sharedRegistries: {
        runningMissions: this.runningChallenges,
        activeTargetIpsByMission: this.activeTargetIpsByChallenge,
        activeWorkersByMission: this.activeWorkersByChallenge,
      },
      getSiblingTargetIps: (excludeCode) => this.getSiblingTargetIps(excludeCode),
      releaseStatusSink,
      onTaskStarted: (started) => {
        // 任意题目容器成功启动即说明平台调度已恢复；若为全新启动则同步清零容量退避阶梯
        this.platformRetry.resetBackpressure(started.reused === false);
      },
      log: (level, scope, msg, structured) => this.log(level, scope, msg, structured),
      recordEvent: (level, scope, msg, kind, data) => {
        // 收尾成功与执行中断可同时成立；只追加审计字段，绝不改变目标判定。
        if (identity && kind === "team" && data?.action === "lead_interrupted") {
          identity.lead_interruption = data.cause === "settle_timeout" ? "settle_timeout" : "interrupted";
        }
        this.recordEvent(level, scope, msg, kind, identity ? { ...data, ...identity } : data);
      },
    });

    return {
      summary: res.summary,
      shouldParkForPass2: res.shouldParkForPass2,
      topMilestone: res.topMilestone,
      exitReason: res.exitReason,
      terminationReason: res.terminationReason,
      objectiveResult: res.objectiveResult,
      releaseStatus: res.releaseStatus,
      peakCtxTokens: res.peakCtxTokens,
      turns: res.turns,
      ...(res.lastProgressAgeSec !== undefined
        ? { lastProgressAgeSec: res.lastProgressAgeSec, progressEndClass: res.progressEndClass }
        : {}),
    };
  }
}
