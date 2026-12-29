import { randomUUID } from "node:crypto";
import { createTSecArenaAdapter, type ArenaAdapter } from "./arena_adapter.js";
import { classifySlotError } from "./attempt_control.js";
import type { ObjectiveResult, ReleaseStatus, StoppableWorker, TerminationReason } from "./lifecycle.js";
import type { LocalLlmProxy } from "./llm_proxy.js";
import {
  formatAttemptCompletionLine,
  mergeAttemptWithPriorFailures,
  mergeFailedAttemptsSummary,
} from "./mission_accounting.js";
import { appendRunEvent, type RunEventKind } from "./report.js";
import { runTaskSession } from "./task_session.js";
import type { TSecClient } from "./tsec_client.js";
import type { Challenge, ChallengeRunSummary, ProfileConfig, StrategyHooks } from "./types.js";
import type { LogLevel, TerminalUI } from "./ui.js";
import { isFlagGoalComplete, sleep } from "./utils.js";
import type { KernelWatchdog } from "./watchdog.js";

export interface SchedulerOptions {
  runId?: string;
  /** 平台无关适配器（推荐）；若未传入则自动把 `client` 包装为 TSecBench 适配器 */
  adapter?: ArenaAdapter;
  /** 兼容既有调用方的 TSecClient 注入 */
  client?: TSecClient;
  proxy: LocalLlmProxy;
  watchdog: KernelWatchdog;
  profile: ProfileConfig;
  runsDir: string;
  onlyCodes?: string[];
  skipCodes?: Set<string>;
  strategy?: StrategyHooks;
  piBinary?: string;
  slotRetryDelayMs?: number;
  /** 平台 502/503/504/429 背压时的跨槽共享指数退避基数（默认 15000ms） */
  platformBackoffBaseMs?: number;
  /** 平台背压退避单次上限（默认 120000ms） */
  platformBackoffMaxMs?: number;
  /** 单题因平台 503 等背压可重排队的最大次数（默认 6 次，覆盖数分钟平台抖动） */
  maxPlatformRetries?: number;
  ui?: TerminalUI;
  onChallengeComplete?: (summary: ChallengeRunSummary, allSoFar: ChallengeRunSummary[]) => void;
}

interface AttemptIdentity {
  run_id: string;
  attempt_id: string;
  lead_interruption?: "settle_timeout" | "interrupted";
}

interface QueuedTask {
  challenge: Challenge;
  pass: 1 | 2;
  hintInjected?: boolean;
  retries?: number;
}

/**
 * L0 核心跨题调度器：事件驱动的双轨并发调度引擎（默认 3 槽并发）。
 *
 * 职责严格收敛为「跨题队列编排 + 跨槽共享 503 背压退避 + 多槽并发隔离 + Pass 1/Pass 2 双轨复攻 + 同源对账」；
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
  /** 跨槽共享的平台背压冷却窗口（遇 503/resource_unavailable 时阻断所有空闲槽位继续轰炸平台） */
  private platformCooldownUntilMs = 0;
  private consecutivePlatformBackpressure = 0;

  constructor(opts: SchedulerOptions) {
    this.opts = opts;
    if (opts.adapter) {
      this.adapter = opts.adapter;
    } else if (opts.client) {
      this.adapter = createTSecArenaAdapter(opts.client);
    } else {
      throw new Error("DualTrackScheduler requires either `adapter` or `client`.");
    }
  }

  // 汇总其他活跃槽位正在攻打的靶机 IP（排除本题目自身 IP），防止并发运行时跨槽误扫
  private getSiblingTargetIps(excludeCode: string): string[] {
    const ownIps = this.activeTargetIpsByChallenge.get(excludeCode) ?? new Set<string>();
    const siblingIps = new Set<string>();
    for (const [code, ips] of this.activeTargetIpsByChallenge.entries()) {
      if (code === excludeCode) continue;
      for (const ip of ips) {
        if (!ownIps.has(ip)) siblingIps.add(ip);
      }
    }
    return Array.from(siblingIps);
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
    const elapsed = Math.floor((Date.now() - this.benchmarkStartMs) / 1000);
    return Math.max(0, this.opts.profile.totalBudgetSec - elapsed);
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
    const platformBackoffBaseMs = Math.max(10, this.opts.platformBackoffBaseMs ?? 15_000);
    const platformBackoffMaxMs = Math.max(platformBackoffBaseMs, this.opts.platformBackoffMaxMs ?? 120_000);
    const maxPlatformRetries = Math.max(1, this.opts.maxPlatformRetries ?? 6);
    this.platformCooldownUntilMs = 0;
    this.consecutivePlatformBackpressure = 0;
    let platformTaskFinished = false;

    // 跨槽共享冷却门禁：平台触发 503/过载后，所有空闲槽位统一等待冷却结束再领题，避免并发雪崩烧空队列
    const waitPlatformCooldown = async (): Promise<boolean> => {
      while (Date.now() < this.platformCooldownUntilMs) {
        if (platformTaskFinished) return false;
        const remGlobalMs = (this.remainingGlobalSec() - this.opts.profile.endgameNoNewSec) * 1000;
        if (remGlobalMs <= 0) return false;
        const waitMs = Math.min(this.platformCooldownUntilMs - Date.now(), remGlobalMs, 5_000);
        if (waitMs <= 0) break;
        await sleep(waitMs);
      }
      return !platformTaskFinished && this.remainingGlobalSec() > this.opts.profile.endgameNoNewSec;
    };

    const nextTask = (): QueuedTask | null => {
      if (platformTaskFinished) return null;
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
            delayedPass2Queue.push({ challenge: task.challenge, pass: 2 });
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

          this.log("ERROR", `slot-${slotId}`, `${code}: ${msg}`);
          this.recordEvent("ERROR", code, msg.slice(0, 160), "attempt_end", {
            ...identity,
            pass: task.pass,
            execution_state: "finished",
            exit_reason: "error",
            termination_reason: "error",
            objective_result: "unknown",
            release_status: releaseStatus,
            elapsed_sec: errElapsedSec,
            accepted: 0,
            expected: task.challenge.flag_count,
          });

          const { isTaskFinishedErr, isRetryableSlotErr, isPlatformBackpressureErr } = classifySlotError(msg);
          if (isTaskFinishedErr) {
            platformTaskFinished = true;
            primaryQueue.length = 0;
            delayedPass2Queue.length = 0;
            this.log("WARN", `slot-${slotId}`, "Platform task already finished — halting queue gracefully.");
          }

          let requeued = false;
          if (isRetryableSlotErr) {
            // 启动错误不能证明其他活跃实例是孤儿；禁止在这里按账户批量关闭（ADR-0009）。
            const retries = (task.retries ?? 0) + 1;
            const retryLimit = isPlatformBackpressureErr ? maxPlatformRetries : 2;
            const hasGlobalBudget = this.remainingGlobalSec() > this.opts.profile.endgameNoNewSec;
            if (retries <= retryLimit && hasGlobalBudget) {
              requeued = true;
              const targetQueue = task.pass === 1 ? primaryQueue : delayedPass2Queue;
              if (isPlatformBackpressureErr) {
                // 仅当当前尚未处于有效冷却窗口时推进退避阶梯，防止多槽并发同波 503 重复跳级
                const nowMs = Date.now();
                let delayMs = Math.max(0, this.platformCooldownUntilMs - nowMs);
                if (nowMs >= this.platformCooldownUntilMs) {
                  this.consecutivePlatformBackpressure += 1;
                  const exp = Math.min(this.consecutivePlatformBackpressure - 1, 4);
                  delayMs = Math.min(platformBackoffMaxMs, platformBackoffBaseMs * 2 ** exp);
                  this.platformCooldownUntilMs = nowMs + delayMs;
                }
                targetQueue.push({ ...task, retries });
                this.opts.ui?.setQueueCounts(primaryQueue.length, delayedPass2Queue.length);
                this.log(
                  "WARN",
                  `slot-${slotId}`,
                  `Platform backpressure -> cooling down ${Math.max(1, Math.round(delayMs / 1000))}s, re-queueing ${code} to tail (retry ${retries}/${retryLimit})`,
                );
              } else {
                this.log("WARN", `slot-${slotId}`, `Re-queueing ${code} (retry ${retries}/${retryLimit})`);
                targetQueue.unshift({ ...task, retries });
                this.opts.ui?.setQueueCounts(primaryQueue.length, delayedPass2Queue.length);
                await sleep(this.opts.slotRetryDelayMs ?? 2000);
              }
            }
          }

          if (!requeued) {
            // 将异常重试累计耗时与尝试次数诚实并入在线摘要，确保在线报告与离线 report.ts 重建口径完全一致
            const failSec = pendingFailedSecByCode.get(code) ?? 0;
            const failAttempts = pendingFailedAttemptsByCode.get(code) ?? 0;
            pendingFailedSecByCode.delete(code);
            pendingFailedAttemptsByCode.delete(code);
            const failureTag =
              isPlatformBackpressureErr || releaseStatus === "not_started" ? "PLATFORM_ERROR" : "PTY_DROP";
            const mergedFailed = mergeFailedAttemptsSummary({
              prev: summariesByCode.get(code),
              challenge: task.challenge,
              failedElapsedSec: failSec,
              failedAttempts: failAttempts,
              firstStartMs: firstStartMsByCode.get(code) ?? attemptStartMs,
              nowMs: Date.now(),
              failureTag,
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
      sharedRegistries: {
        runningMissions: this.runningChallenges,
        activeTargetIpsByMission: this.activeTargetIpsByChallenge,
        activeWorkersByMission: this.activeWorkersByChallenge,
      },
      getSiblingTargetIps: (excludeCode) => this.getSiblingTargetIps(excludeCode),
      releaseStatusSink,
      onTaskStarted: () => {
        // 任意题目容器成功启动即说明平台调度已恢复，立即清零共享背压计数与冷却窗口
        this.consecutivePlatformBackpressure = 0;
        this.platformCooldownUntilMs = 0;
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
    };
  }
}
