/**
 * 平台无关的通用单任务执行内核（TaskSessionEngine）：
 * 将「单次攻防/安全评估任务的完整执行闭环」与上层平台编排彻底解耦，统一服务于：
 * - 多槽并发评测调度器（`DualTrackScheduler` / TSecBench）；
 * - 单题串行或事件驱动赛事适配器（通过 `ArenaAdapter` 零侵入接入任意新赛事平台）；
 * - 脱离评测平台的自主安全评估与白盒审计（`src/runners/mission/`）。
 *
 * 统一托管的不变量：
 * 1. 单点幂等 `AttemptLease` 资源所有权、确认关闭状态机（先确认 `!isRunning()` 再摘除追踪）与三维正交终态；
 * 2. 原生支持全部四种编排引擎：`team`（Collab V2）、`lead`（活协作池）、`deep`（650k 单主控）与 `waves`；
 * 3. 原生支持 `mode="benchmark"`（`submit_flag` + `ProgressTracker` 能力阶梯续期 + `preflight.ready` 就绪门禁）
 *    与 `mode="mission"`（`record_finding` + `flag_count=0`，绝不短路）；
 * 4. 完整透传离线出网隔离（`offlineProxyPort` / `offlineTargetRegistry`）、L0 内部鉴权（`proxyAuthToken`）
 *    与外部控制面钩子（`externalAbortSignal` / `onPoolReady` / `onCollabHooksReady`）。
 */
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
  type ReleaseStatus,
  type StoppableWorker,
} from "./lifecycle.js";
import { computeFailureTags, inferDomain } from "./mission_accounting.js";
import { PiRpcWorker } from "./pi_runner.js";
import { classifyProgressAtEnd, ProgressTracker } from "./progress_snapshot.js";
import { appendRunEvent, type RunEventKind } from "./report.js";
import {
  DEFAULT_SYSTEM_PROMPT,
  type CollabExternalHooks,
  type CustomAssetInterceptResult,
  type SpawnWorkerOpts,
  type TaskSessionOptions,
  type TaskSessionResult,
  type TaskSessionSharedRegistries,
} from "./scheduler_support.js";
import type { EnvironmentConstraints } from "./scope_policy.js";
import { ChallengeStateStore } from "./state_store.js";
import type {
  ChallengeDomain,
  FailureTag,
  PreflightResult,
  ProgressEndClass,
  ProgressVerdict,
} from "./types.js";
import { formatToolAction, shortWorkerLabel, type LogLevel } from "./ui.js";
import { isFlagGoalComplete } from "./utils.js";
import { runLegacyWavesLoop } from "./wave_runner.js";
import { executeLeadSessionOnPool, type LiveWorkerPool } from "./worker_pool.js";

export type {
  CollabExternalHooks,
  CustomAssetInterceptResult,
  TaskSessionOptions,
  TaskSessionResult,
  TaskSessionSharedRegistries,
};

/**
 * 平台无关的通用单任务攻坚内核：
 * 统一封装目标启动、只读侦察与就绪门禁、Worker 派生与 IPC、四类编排模式、温热总结与单点幂等释放。
 */
export async function runTaskSession(opts: TaskSessionOptions): Promise<TaskSessionResult> {
  const ch = opts.challenge;
  const mode = opts.mode ?? "benchmark";
  const slotId = opts.slotId ?? 1;
  const pass = opts.pass ?? 1;
  const hasUnstartedChallenges = Boolean(opts.hasUnstartedChallenges);
  const startMs = Date.now();
  const benchmarkStartMs = opts.benchmarkStartMs ?? startMs;
  const challengeDir = opts.store?.challengeDir ?? path.join(opts.runsDir, ch.unique_code);
  const store = opts.store ?? new ChallengeStateStore(challengeDir, ch);
  const progressTracker = new ProgressTracker({ store, startedAtMs: startMs });
  const isFlagMode = mode === "benchmark" && ch.flag_count > 0;
  const isMultiFlag = ch.flag_count > 1;
  const failureTags = new Set<FailureTag>();

  const emitLog =
    opts.log ??
    ((level: LogLevel, scope: string, message: string, structured?: { kind: RunEventKind; data?: Record<string, unknown> }) => {
      appendRunEvent(opts.runsDir, { ts: Date.now(), level, scope, message, ...structured });
      if (opts.ui) {
        opts.ui.logEvent(level, scope, message);
        return;
      }
      if (level === "ERROR") console.error(`[Fruit][${scope}] ${message}`);
      else console.log(`[Fruit][${scope}] ${message}`);
    });

  const emitRecordEvent =
    opts.recordEvent ??
    ((level: LogLevel, scope: string, message: string, kind: RunEventKind, data?: Record<string, unknown>) => {
      appendRunEvent(opts.runsDir, { ts: Date.now(), level, scope, message, kind, data });
    });

  const shared: TaskSessionSharedRegistries = opts.sharedRegistries ?? {
    runningMissions: new Set<string>(),
    activeTargetIpsByMission: new Map<string, Set<string>>(),
    activeWorkersByMission: new Map<string, Set<StoppableWorker>>(),
  };

  let resets = 0;
  let wavesExecuted = 0;
  let hotForked = false;
  let shouldParkForPass2 = false;
  let peakCtxTokens = 0;
  let exitReason = "completed";
  let releaseStatus: ReleaseStatus = "not_started";
  let acquired = false;
  let slotTurnCount = 0;
  let effectiveDomain: ChallengeDomain = opts.domainOverride ?? inferDomain(ch);
  let contextResetCount = 0;
  let hadWorkerCrash = false;
  let hadToolGap = false;
  const doomReasons = new Set<string>();
  const intentionalAbortWorkers = new Set<string>();
  const workerErrors: string[] = [];
  const registeredOfflineHosts: string[] = [];
  let budgetTimer: NodeJS.Timeout | undefined;

  // 单点幂等资源租约：托管本 Attempt 申请的所有资源，确保初始化失败、运行中异常与正常结束只释放一次
  const lease = new AttemptLease({
    missionCode: ch.unique_code,
    slotId,
    runningMissions: shared.runningMissions,
    activeTargetIpsByMission: shared.activeTargetIpsByMission,
    activeWorkersByMission: shared.activeWorkersByMission,
    closeContainer: async (code) => {
      await opts.adapter.closeTask(code);
    },
    untrackContainer: (code) => opts.watchdog?.untrackContainer(code),
    clearUiSlot: (sid) => opts.ui?.clearSlot(sid),
    onStopSurvivingWorker: async (w) => {
      const piWorker = w as PiRpcWorker;
      // 必须先确认子进程真正退出，再解除 Watchdog、UI 与代理注册；未退出则抛错保留外层追踪
      await piWorker.shutdown();
      if (piWorker.isRunning()) {
        throw new Error(`Surviving worker ${piWorker.workerId} still running after shutdown`);
      }
      opts.watchdog?.untrackWorker(piWorker.workerId);
      opts.ui?.removeSlotLane(slotId, piWorker.workerId);
      opts.proxy.unregisterWorker(piWorker.workerToken);
    },
  });

  const onExternalAbort = () => {
    lease.abortAllWorkers();
  };
  opts.externalAbortSignal?.addEventListener("abort", onExternalAbort, { once: true });

  const allFlagsCaptured = () => isFlagGoalComplete(store.acceptedFlagCount(), ch.flag_count);

  try {
    if (pass === 1 && isFlagMode) {
      store.addGoal(`Capture ${ch.flag_count} flag(s) for ${ch.unique_code} (${ch.name})`, ch.description);
    }

    // 终局 Hint 门禁（仅夺旗模式 Pass 2 且显式开启 endgame_ev 时触发）
    if (
      isFlagMode &&
      pass === 2 &&
      !opts.hintInjected &&
      opts.profile.allowHint === "endgame_ev" &&
      opts.adapter.getHint &&
      (opts.remainingGlobalSec?.() ?? Number.POSITIVE_INFINITY) <= 2700 &&
      store.acceptedFlagCount() === 0
    ) {
      try {
        const hintText = await opts.adapter.getHint(ch.unique_code);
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
    opts.watchdog?.trackLease(lease);
    if (opts.externalAbortSignal?.aborted) {
      exitReason = "cancelled";
    } else {
      opts.ui?.updateSlot(slotId, {
        status: "active",
        challengeCode: ch.unique_code,
        phase: "Starting",
        turnCount: 0,
        contextTokens: 0,
        contextResetTokens: opts.profile.contextResetTokens,
        flagsCollected: store.acceptedFlagCount(),
        flagCount: ch.flag_count,
        startedAtMs: startMs,
        lastAction: "start target",
      });

      const started = await opts.adapter.startTask(ch);
      opts.onTaskStarted?.(started);
      // 遵循 ADR-0009 资源归属不变量：仅本客户端新建（reused === false）的实例才登记释放权，复用或未知归属实例绝不误关
      if (started.reused === false) {
        acquired = true;
        opts.watchdog?.trackContainer(ch.unique_code);
        lease.markContainerTracked();
      } else {
        emitRecordEvent("INFO", ch.unique_code, "container close skipped: not owned", "guard", {
          guard: "container_not_owned",
          pass,
        });
      }
      if (opts.watchdog?.isShuttingDown()) {
        throw new Error("scheduler_shutting_down");
      }
      if (started.container_addr.length > 0) {
        store.registerContainerEpoch(started.container_addr, Boolean(started.reused));
      }
      opts.proxy.registerChallengeLog(ch.unique_code, store.proxyLogPath, pass);

      const currentIps = new Set(
        (started.container_addr.length > 0 ? started.container_addr : (opts.allowedHosts ?? []))
          .map((a) => a.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split("/")[0].split(":")[0])
          .filter(Boolean),
      );
      lease.setTargetIps(currentIps);
      if (opts.offlineTargetRegistry) {
        for (const h of currentIps) {
          opts.offlineTargetRegistry.addAllowedHost(h);
          registeredOfflineHosts.push(h);
        }
      }

      opts.ui?.updateSlot(slotId, { phase: "Preflight", lastAction: "env readiness" });
      const preflight: PreflightResult = opts.externalAbortSignal?.aborted
        ? { ready: true, domain: effectiveDomain, briefing: "", downloadedFiles: [] }
        : opts.preflightOverride
          ? opts.preflightOverride
          : opts.strategy?.preflight
            ? await opts.strategy.preflight(ch, started, store)
            : {
                ready: true,
                domain: effectiveDomain,
                briefing: `Targets: ${started.container_addr.join(", ") || "(local)"}\nDescription: ${ch.description}`,
                downloadedFiles: [],
              };

      const syncSlotGraphStats = () => {
        const assets = store.getAssets();
        const epoch = assets.instance_epoch;
        // 每次图谱/回合变化都留一份内存进展采样，保证预算检查点的窗口增量准确
        const progressVector = progressTracker.record(Date.now(), { persist: false }).vector;
        opts.ui?.updateSlotGraphStats(slotId, {
          facts: progressVector.confirmed_facts,
          milestones: store.currentEpochMilestoneCount(),
          credentials: assets.credentials.filter((c) => c.epoch === epoch).length,
          internalHosts: assets.internal_hosts.filter((h) => h.epoch === epoch).length,
        });
      };

      effectiveDomain = opts.domainOverride ?? preflight.domain;
      opts.ui?.updateSlot(slotId, {
        domain: effectiveDomain,
        phase: pass === 1 ? "Bootstrap" : "Pass 2",
        lastAction: "thinking",
      });
      syncSlotGraphStats();

      const systemPrompt =
        opts.systemPromptOverride ??
        opts.strategy?.buildSystemPrompt?.(effectiveDomain) ??
        DEFAULT_SYSTEM_PROMPT;

      let lastReasonerVerdict: ProgressVerdict | undefined;
      const budget = createAttemptBudget({
        profile: opts.profile,
        domain: effectiveDomain,
        isMultiFlag,
        startMs,
        benchmarkStartMs,
        progressTracker,
        getReasonerVerdict: () => lastReasonerVerdict,
        onSingleFlagBonus: (reason, bonusSec, used) => {
          emitLog("INFO", ch.unique_code, `bonus (${reason}) -> +${bonusSec}s safety cap bonus (${used}/2)`);
        },
        onProgressSnapshot: (res) => {
          const d = res.snapshot.window_delta;
          emitRecordEvent(
            "INFO",
            ch.unique_code,
            `progress(${res.trigger}) highValue=${d.high_value_increments} goalΔ=${d.goal_score_delta} -> ${res.granted ? "renew" : res.reason}`,
            "progress",
            {
              ...(opts.attemptIdentity ?? {}),
              pass,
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
      let activeCollabHooks: CollabExternalHooks | null = null;
      const submittingFlags = new Set<string>();
      const platformHost = opts.adapter.getPlatformHost();
      const isOfflineMode = Boolean(
        opts.profile.offline || opts.offlineProxyPort || opts.environmentConstraints?.blockPublicInternet,
      );
      const effectiveEnvConstraints: EnvironmentConstraints | undefined = isOfflineMode
        ? { ...(opts.environmentConstraints ?? {}), blockPublicInternet: true }
        : opts.environmentConstraints;

      // 派生并注册单个 Pi Worker：统一组装隔离工作区、跨槽禁区、离线代理、Collab V2 参数与 L0 代理回调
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
        const siblingIps = opts.getSiblingTargetIps?.(ch.unique_code) ?? [];
        const forbiddenHosts = Array.from(
          new Set([...store.getAssets().forbidden_hosts, ...(opts.extraForbiddenHosts ?? []), ...siblingIps]),
        );

        const worker = new PiRpcWorker({
          workerId,
          challengeCode: ch.unique_code,
          challengeDir,
          runDir: opts.runsDir,
          workerDir,
          roDir: store.roDir,
          artifactsDir: store.artifactsDir,
          proxyPort: opts.proxy.getPort(),
          modelId: opts.profile.model,
          role: workerOpts?.role ?? "executor",
          laneIndex: workerOpts?.laneIndex,
          enableCodemode: Boolean(opts.profile.enableCodemode),
          mode,
          systemPrompt: workerOpts?.systemPromptOverride ?? systemPrompt,
          allowedTargets: store.getActiveTargets(),
          allowedHosts: opts.allowedHosts,
          forbiddenHosts,
          ...(effectiveEnvConstraints ? { environmentConstraints: effectiveEnvConstraints } : {}),
          ...(opts.offlineProxyPort ? { offlineProxyPort: opts.offlineProxyPort } : {}),
          domain: effectiveDomain,
          maxNoProgressTurns:
            effectiveDomain === "binary_pwn" || effectiveDomain === "java_audit"
              ? opts.profile.maxTurnsBinary
              : opts.profile.maxTurnsWeb,
          isSubagent,
          isolatePeerWorkers: Boolean(workerOpts?.isolatePeerWorkers),
          sessionDir: workerOpts?.sessionDir,
          forkFromSessionPath: workerOpts?.forkFromSessionPath,
          resumeSessionPath: workerOpts?.resumeSessionPath,
          collabRole: workerOpts?.collabRole,
          collabMode: workerOpts?.collabMode,
          ...(workerOpts?.readOnly ? { readOnly: true } : {}),
          maxTurns: workerOpts?.maxTurns,
          piBinary: opts.piBinary,
          onEvent: !isSubagent
            ? (rec) => {
                if (rec.type === "tool_execution_start") {
                  const toolName = String(rec.toolName ?? rec.name ?? "tool");
                  const action = formatToolAction(
                    toolName,
                    rec.args as Record<string, unknown> | undefined,
                    challengeDir,
                  );
                  opts.ui?.upsertSlotLane(slotId, {
                    workerId,
                    label: laneLabel,
                    tier: laneTier,
                    action,
                    contextTokens: opts.proxy.getWorkerContextTokens(workerId),
                  });
                  activeLivePool?.updateWorkerActivity(workerId, action);
                  workerOpts?.onToolActivity?.(toolName, action);
                } else if (rec.type === "message_end") {
                  const msg = rec.message as
                    | { role?: string; toolName?: string; isError?: boolean; content?: Array<{ type?: string; text?: string }> }
                    | undefined;
                  if (activeLivePool && msg?.role === "toolResult" && Array.isArray(msg.content)) {
                    const txt = msg.content
                      .filter((b) => b?.type === "text" && typeof b.text === "string")
                      .map((b) => b.text)
                      .join("\n");
                    if (txt) activeLivePool.recordToolResult(workerId, String(msg.toolName ?? "tool"), txt, Boolean(msg.isError));
                  }
                } else if (rec.type === "turn_end") {
                  slotTurnCount += 1;
                  turnsSinceMilestone += 1;
                  const ctxTok = opts.proxy.getWorkerContextTokens(workerId);
                  activeLivePool?.updateWorkerActivity(workerId, undefined, worker.getTurnCount(), ctxTok);
                  peakCtxTokens = Math.max(peakCtxTokens, ctxTok);
                  opts.ui?.updateSlot(slotId, { turnCount: slotTurnCount, contextTokens: ctxTok });
                  syncSlotGraphStats();
                  if (
                    workerOpts?.stallTurnLimit &&
                    !stallAbortFired &&
                    turnsSinceMilestone >= workerOpts.stallTurnLimit &&
                    !allFlagsCaptured()
                  ) {
                    stallAbortFired = true;
                    intentionalAbortWorkers.add(workerId);
                    emitLog(
                      "RESET",
                      ch.unique_code,
                      `${workerId} progress stall (${turnsSinceMilestone} turns w/o milestone) -> warm conclude`,
                      {
                        kind: "guard",
                        data: {
                          guard: "stall_reset",
                          worker: workerId,
                          turns: turnsSinceMilestone,
                          limit: workerOpts.stallTurnLimit,
                          pass,
                        },
                      },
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
            if ((code !== 0 || signal !== null) && !allFlagsCaptured()) {
              if (!isSubagent) hadWorkerCrash = true;
              void opts.watchdog?.notifyWorkerCrash(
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
                workerId,
                challenge: ch,
                store,
                profile: opts.profile,
                systemPrompt,
                proxyPort: opts.proxy.getPort(),
                proxyAuthToken: opts.proxy.getInternalLlmToken(),
                getDeadlineMs: () => budget.getDeadlineMs(),
                isCancelled: () =>
                  Boolean(opts.watchdog?.isShuttingDown() || opts.externalAbortSignal?.aborted || !worker.isRunning()),
                disableParallelFanout: opts.profile.orchestration === "lead" && Boolean(opts.strategy?.runLeadSession),
                log: (level, scope, msg) => emitLog(level, scope, msg),
                recordEvent: (level, scope, msg, kind, data) => emitRecordEvent(level, scope, msg, kind, data),
                onAction: (action) =>
                  opts.ui?.upsertSlotLane(slotId, {
                    workerId,
                    label: laneLabel,
                    tier: laneTier,
                    action,
                    contextTokens: opts.proxy.getWorkerContextTokens(workerId),
                  }),
                spawnSubagent: (subId, subOpts) =>
                  spawnAndRegisterWorker(subId, {
                    isSubagent: true,
                    isolatePeerWorkers: subOpts.isolatePeerWorkers,
                    role: "subagent",
                    maxTurns: subOpts.maxTurns,
                    systemPromptOverride: subOpts.systemPromptOverride,
                  }),
                cleanupSubagent: (subWorker) => cleanupWorker(subWorker),
              })
            : undefined;

        const { onFlag, onAsset } = createWorkerIpcCallbacks({
          worker,
          workerId,
          challenge: ch,
          effectiveDomain,
          isMultiFlag,
          store,
          submitFlag: (code, flag) => opts.adapter.submitFlag(code, flag),
          proxyPort: opts.proxy.getPort(),
          benchmarkHost: platformHost,
          siblingTargetIps: () => [...(opts.extraForbiddenHosts ?? []), ...(opts.getSiblingTargetIps?.(ch.unique_code) ?? [])],
          submittingFlags,
          doomReasons,
          log: (level, scope, msg, structured) => emitLog(level, scope, msg, structured),
          recordEvent: (level, scope, msg, kind, data) => {
            emitRecordEvent(level, scope, msg, kind, data);
            if (kind === "guard" && data?.guard === "doom_steer") {
              const detail = String(data.detail ?? "exact_loop");
              activeLivePool?.recordDoomSteer(workerId, detail);
              activeCollabHooks?.onExternalEvent("worker_loop_alert", `${workerId} hit verbatim loop (${detail})`, workerId);
            }
          },
          onFlagsUpdated: (collected) => {
            opts.ui?.updateSlot(slotId, { flagsCollected: collected });
            const evKind = isFlagGoalComplete(collected, ch.flag_count) ? "all_flags_captured" : "flag_accepted";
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
          extendMultiFlagDeadline,
          grantSingleFlagMilestoneBonus,
          abortAllChallengeWorkers,
        });

        opts.proxy.registerWorker({
          workerId,
          workerToken: worker.workerToken,
          challengeCode: ch.unique_code,
          challengeDir,
          proxyLogPath: store.proxyLogPath,
          pass,
          deadlineMs: budget.getDeadlineMs(),
          getDeadlineMs: () => budget.getDeadlineMs(),
          contextResetTokens: opts.profile.contextResetTokens,
          onFlag,
          onAsset: async (payload) => {
            if (opts.onCustomAsset) {
              const custom = await opts.onCustomAsset(payload, workerId, store);
              if (custom.handled) {
                if (custom.poolEvent) {
                  turnsSinceMilestone = 0;
                  activeLivePool?.notifyExternalEvent(custom.poolEvent.kind, custom.poolEvent.summary, workerId);
                  if (
                    custom.poolEvent.kind === "finding_recorded" ||
                    custom.poolEvent.kind === "external_directive" ||
                    custom.poolEvent.kind === "milestone" ||
                    custom.poolEvent.kind === "credential" ||
                    custom.poolEvent.kind === "pivot"
                  ) {
                    activeCollabHooks?.onExternalEvent(custom.poolEvent.kind, custom.poolEvent.summary, workerId);
                  }
                }
                syncSlotGraphStats();
                return custom.result ?? { accepted: true };
              }
            }
            if (payload.kind === "doom_loop_stop") {
              intentionalAbortWorkers.add(workerId);
            }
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
                emitLog("RESET", ch.unique_code, `CTX-RESET (${Math.round(ctxTokens / 1000)}k) aborting ${wid} for warm Conclude`, {
                  kind: "guard",
                  data: {
                    guard: "ctx_reset",
                    worker: wid,
                    ctx_tokens: ctxTokens,
                    limit: opts.profile.contextResetTokens,
                    pass,
                  },
                });
                contextResetCount += 1;
                // 仅非 member 主控（Lead / Deep / Wave）触发上限时才标记主会话接力，防止队友超限误触发 Lead 重置
                if (workerOpts?.collabRole !== "member") {
                  lastRunHitContextReset = true;
                }
                intentionalAbortWorkers.add(wid);
                void worker.abort();
              }
            : undefined,
          getTeamSync: () => store.drainTeamSync(workerId),
          getFlagStatus: () => ({
            collected: store.acceptedFlagCount(),
            total: isFlagMode ? ch.flag_count : 1,
            completed: allFlagsCaptured(),
          }),
          getBudgetSuffix: workerOpts?.getBudgetSuffix,
        });

        // 只要向 L0 代理注册即立刻纳入租约与看门狗管理，防止 spawn 成功但握手失败时遗留孤儿进程
        lease.attachWorker(worker);
        opts.watchdog?.trackWorker(worker);
        try {
          await worker.start();
        } catch (startErr) {
          await cleanupWorker(worker).catch(() => undefined);
          throw startErr;
        }
        if (!isSubagent) {
          opts.ui?.upsertSlotLane(slotId, {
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
        opts.watchdog?.untrackWorker(worker.workerId);
        opts.ui?.removeSlotLane(slotId, worker.workerId);
        opts.proxy.unregisterWorker(worker.workerToken);
        syncSlotGraphStats();
      };

      const concludeWithFallback = (worker: PiRpcWorker, wid: string, reason: string, timeoutMs?: number): Promise<void> =>
        runConcludeWithFallback({
          worker,
          wid,
          reason,
          timeoutMs,
          pass,
          challenge: ch,
          store,
          strategy: opts.strategy,
          recordEvent: (level, scope, msg, kind, data) => emitRecordEvent(level, scope, msg, kind, data),
        });

      const runWorkerWithAnnouncedContinue = (worker: PiRpcWorker, initialMessage: string): Promise<void> =>
        execWorkerWithAnnouncedContinue({
          worker,
          initialMessage,
          challenge: ch,
          store,
          getDeadlineMs: () => budget.getDeadlineMs(),
          computePromptBudgetMs,
          log: (level, scope, msg, structured) => emitLog(level, scope, msg, structured),
        });

      // --- 编排模式分流：就绪门禁 -> team / lead / deep / waves ---
      const workerCallbacks = {
        spawnWorker: spawnAndRegisterWorker,
        runWorker: runWorkerWithAnnouncedContinue,
        concludeWorker: concludeWithFallback,
        cleanupWorker,
        onWorkerErrorTag: () => {
          failureTags.add("LOOP_STUCK");
        },
      };
      const onUiPhase = (phase: string, lastAction: string) => opts.ui?.updateSlot(slotId, { phase, lastAction });
      const logFn = (level: LogLevel, scope: string, msg: string) => emitLog(level, scope, msg);
      const recFn = (level: LogLevel, scope: string, msg: string, kind: RunEventKind, data?: Record<string, unknown>) =>
        emitRecordEvent(level, scope, msg, kind, data);
      const pass2ForceSniper = pass === 2 && opts.proxy.getSniperModelCount() >= 1;
      const consumeContextResetFlag = () => {
        const hit = lastRunHitContextReset;
        lastRunHitContextReset = false;
        return hit;
      };

      if (opts.externalAbortSignal?.aborted) {
        exitReason = "cancelled";
      } else if (preflight.ready === false) {
        // 起始环境就绪门禁：当分配了网络目标却全部不可达（ready === false）时直接诚实拦截，不派 Agent 空转烧 Token
        const reason = preflight.notReadyReason ?? "target environment not ready";
        failureTags.add("PLATFORM_ERROR");
        exitReason = "error";
        shouldParkForPass2 = pass === 1;
        emitLog("WARN", ch.unique_code, `[BOOTSTRAP] ${reason} — skipping agent launch`, {
          kind: "guard",
          data: { ...(opts.attemptIdentity ?? {}), guard: "preflight_not_ready", reason, pass },
        });
      } else if (opts.profile.orchestration === "team" && opts.strategy?.runTeamSession) {
        const maxActiveWorkers = opts.profile.maxLiveWorkers ?? Math.max(4, opts.profile.pass2Workers + 1);
        const teamRes = await opts.strategy.runTeamSession({
          challenge: ch,
          challengeDir,
          store,
          preflight,
          slotId,
          pass,
          maxActiveWorkers,
          maxWarmWorkers: Math.max(8, maxActiveWorkers + 3),
          pass2ForceSniper,
          ...(opts.profile.teamLeadTier ? { teamLeadTier: opts.profile.teamLeadTier } : {}),
          offline: isOfflineMode,
          externalAbortSignal: opts.externalAbortSignal,
          leadSystemPromptOverride: opts.leadSystemPromptOverride,
          getDeadlineMs: () => budget.getDeadlineMs(),
          consumeContextResetFlag,
          evaluateBudgetCheckpoint: (trigger) => {
            budget.evaluateProgressRenewal(trigger);
          },
          getWorkerContextTokens: (wid) => opts.proxy.getWorkerContextTokens(wid),
          spawnWorker: (wid, wOpts) => spawnAndRegisterWorker(wid, { ...wOpts, stallTurnLimit: undefined }),
          concludeWorker: concludeWithFallback,
          cleanupWorker,
          onWorkerErrorTag: workerCallbacks.onWorkerErrorTag,
          onWorkerError: (msg) => workerErrors.push(msg),
          onUiPhase,
          log: logFn,
          recordEvent: recFn,
          bindRuntimeHooks: (hooks) => {
            activeCollabHooks = hooks;
            opts.onCollabHooksReady?.(hooks);
          },
        });
        ({ exitReason, shouldParkForPass2, hotForked } = teamRes);
        resets = Math.max(0, teamRes.spawns);
        wavesExecuted = resets;
      } else if (opts.profile.orchestration === "lead" && opts.strategy?.runLeadSession) {
        const leadRes = await executeLeadSessionOnPool({
          poolOptions: {
            challenge: ch,
            challengeDir,
            store,
            preflight,
            slotId,
            pass,
            pass2ForceSniper,
            maxActiveWorkers: opts.profile.maxLiveWorkers ?? Math.max(4, opts.profile.pass2Workers + 1),
            getDeadlineMs: () => budget.getDeadlineMs(),
            externalAbortSignal: opts.externalAbortSignal,
            callbacks: {
              ...workerCallbacks,
              spawnWorker: (wid, wOpts) => spawnAndRegisterWorker(wid, { ...wOpts, stallTurnLimit: undefined }),
            },
          },
          hasUnstartedChallenges,
          runLeadSession: opts.strategy.runLeadSession,
          setActivePool: (p) => {
            activeLivePool = p;
            opts.onPoolReady?.(p);
          },
          onUiPhase,
          log: logFn,
          recordEvent: recFn,
        });
        ({ exitReason, shouldParkForPass2, hotForked } = leadRes);
        resets = Math.max(0, leadRes.spawns - 1);
        wavesExecuted = resets;
      } else if (opts.profile.orchestration === "deep" && opts.strategy?.runDeepSession) {
        const deepRes = await opts.strategy.runDeepSession({
          challenge: ch,
          challengeDir,
          store,
          preflight,
          slotId,
          pass,
          pass2ForceSniper,
          externalAbortSignal: opts.externalAbortSignal,
          getDeadlineMs: () => budget.getDeadlineMs(),
          consumeContextResetFlag,
          ...workerCallbacks,
          onWorkerError: (msg) => workerErrors.push(msg),
          spawnWorker: (wid, wOpts) => spawnAndRegisterWorker(wid, { ...wOpts, stallTurnLimit: undefined }),
          onUiPhase,
          log: logFn,
          recordEvent: recFn,
        });
        ({ exitReason, shouldParkForPass2, hotForked } = deepRes);
        resets = Math.max(0, deepRes.segments - 1);
        wavesExecuted = resets;
      } else {
        const waveRes = await runLegacyWavesLoop({
          challenge: ch,
          challengeDir,
          store,
          preflight,
          profile: opts.profile,
          strategy: opts.strategy,
          slotId,
          pass,
          mode,
          isMultiFlag,
          hasUnstartedChallenges,
          sniperModelCount: opts.proxy.getSniperModelCount(),
          getDeadlineMs: () => budget.getDeadlineMs(),
          consumeContextResetFlag,
          grantSingleFlagMilestoneBonus,
          reportProgressVerdict: (verdict) => {
            lastReasonerVerdict = verdict;
          },
          evaluateProgressRenewalNow: (trigger) => {
            budget.evaluateProgressRenewalNow(trigger);
          },
          externalAbortSignal: opts.externalAbortSignal,
          intentionalAbortWorkers,
          workerErrors,
          stage1PromptOverride: opts.stage1PromptOverride,
          maxWavesOverride: opts.maxWavesOverride,
          maxWaveWorkersOverride: opts.maxWaveWorkersOverride,
          ...workerCallbacks,
          onUiPhase,
          log: logFn,
          recordEvent: recFn,
        });
        ({ exitReason, shouldParkForPass2, hotForked, resets, wavesExecuted } = waveRes);
      }
    }
  } finally {
    clearInterval(budgetTimer);
    opts.externalAbortSignal?.removeEventListener("abort", onExternalAbort);
    for (const h of registeredOfflineHosts) {
      opts.offlineTargetRegistry?.removeAllowedHost(h);
    }
    opts.proxy.unregisterChallengeLog(ch.unique_code);
    // 硬不变量：通过 AttemptLease 单点幂等释放（与 Watchdog 共享同一 releasePromise）；
    // 仅当全部释放确认成功后才按 lease 实例从 Watchdog 摘除，释放失败时诚实上报 unconfirmedResources。
    const releaseRes = await lease.release();
    releaseStatus = !acquired && releaseRes.status === "confirmed" ? "not_started" : releaseRes.status;
    opts.releaseStatusSink?.set(ch.unique_code, releaseStatus);
    if (releaseRes.status === "confirmed") {
      opts.watchdog?.untrackLease(lease);
    }
    if (releaseRes.errors.length > 0) {
      emitRecordEvent(
        "WARN",
        ch.unique_code,
        `teardown ${releaseRes.status}: ${releaseRes.errors.join("; ").slice(0, 160)}`,
        "guard",
        {
          guard: "attempt_teardown_error",
          release_status: releaseRes.status,
          unconfirmed_resources: releaseRes.unconfirmedResources,
          errors: releaseRes.errors,
        },
      );
    }
  }

  // 终态复盘观测：仅对未完成的 completed/timeout 记录距最近一次实质进展的时间与分类，
  // 仅写入摘要与事件供诊断，不改变 accepted_flags 或外部验收裁决（ADR-0002）。
  let lastProgressAgeSec: number | undefined;
  let progressEndClass: ProgressEndClass | undefined;
  if (isFlagMode && !allFlagsCaptured() && (exitReason === "completed" || exitReason === "timeout")) {
    const endSnapshot = progressTracker.record(Date.now());
    lastProgressAgeSec = endSnapshot.last_progress_age_sec;
    progressEndClass = classifyProgressAtEnd(lastProgressAgeSec);
  }
  const finalFailureTags = isFlagMode
    ? computeFailureTags(
        failureTags,
        store,
        ch.flag_count,
        doomReasons,
        contextResetCount,
        hadWorkerCrash,
        hadToolGap,
      )
    : [];
  const usage = opts.proxy.getChallengeUsage(ch.unique_code);
  const topMilestone = (store.getAssets().milestones ?? [])
    .filter((m) => m.epoch === store.getAssets().instance_epoch)
    .at(-1)?.kind;
  const terminationReason = mapExitReasonToTerminationReason(exitReason);
  const objectiveResult = resolveObjectiveResult(store.acceptedFlagCount(), ch.flag_count, exitReason === "error");

  return {
    summary: {
      unique_code: ch.unique_code,
      name: ch.name,
      domain: effectiveDomain,
      flag_count: ch.flag_count,
      accepted_flags: store.acceptedFlagCount(),
      elapsed_sec: Math.round((Date.now() - startMs) / 1000),
      prompt_tokens: usage.prompt,
      cached_tokens: usage.cached,
      completion_tokens: usage.completion,
      resets,
      hot_forked: hotForked,
      failure_tags: finalFailureTags,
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
    wavesExecuted,
    workerErrors,
    store,
    ...(lastProgressAgeSec !== undefined ? { lastProgressAgeSec, progressEndClass } : {}),
  };
}
