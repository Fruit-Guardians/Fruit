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
 * 3. 原生支持 `mode="benchmark"`（`submit_flag` + 诚实单一预算窗口 + `preflight.ready` 就绪门禁）
 *    与 `mode="mission"`（`record_finding` + `flag_count=0`，绝不短路）；
 * 4. 完整透传离线出网隔离（`offlineProxyPort` / `offlineTargetRegistry`）、L0 内部鉴权（`proxyAuthToken`）
 *    与外部控制面钩子（`externalAbortSignal` / `onCollabHooksReady`）。
 */
import path from "node:path";
import {
  createAttemptBudget,
  runConcludeWithFallback,
  runWorkerWithAnnouncedContinue as execWorkerWithAnnouncedContinue,
} from "./attempt_control.js";
import { createWorkerIpcCallbacks } from "../collab/challenge_ipc.js";
import { buildCompactionRehydrationBlock } from "./compaction_policy.js";
import { createDelegateHandler } from "../collab/delegation.js";
import {
  AttemptLease,
  mapExitReasonToTerminationReason,
  resolveObjectiveResult,
  type ReleaseStatus,
  type StoppableWorker,
} from "./lifecycle.js";
import { computeFailureTags, inferDomain } from "../accounting/mission_accounting.js";
import {
  applyInPlaceDeescalationOnTurnEnd,
  applyInPlaceEscalation,
  InPlaceEscalationController,
  type EscalationAuditEvent,
  type EscalationTriggerReason,
} from "../llm/model_escalation.js";
import { resolveModelReasoningProfile, resolveThinkingLevel } from "../llm/model_profile.js";
import { PiRpcWorker } from "./pi_runner.js";
import { resolveEffectiveContextResetTokens } from "../llm/proxy_helpers.js";
import { listSharedPtySessions } from "./pty_tool.js";
import { appendRunEvent, type RunEventKind } from "../observability/report.js";
import {
  DEFAULT_SYSTEM_PROMPT,
  type CollabExternalHooks,
  type CustomAssetInterceptResult,
  type SpawnWorkerOpts,
  type TaskSessionOptions,
  type TaskSessionResult,
  type TaskSessionSharedRegistries,
} from "./scheduler_support.js";
import type { EnvironmentConstraints } from "../security/scope_policy.js";
import { ChallengeStateStore } from "../state/state_store.js";
import type {
  ChallengeDomain,
  FailureTag,
  PreflightResult,
} from "../core/types.js";
import { formatToolAction, shortWorkerLabel, type LogLevel } from "../observability/ui.js";
import { isFlagGoalComplete } from "../core/utils.js";
import { runLegacyWavesLoop } from "./wave_runner.js";

export type {
  CollabExternalHooks,
  CustomAssetInterceptResult,
  TaskSessionOptions,
  TaskSessionResult,
  TaskSessionSharedRegistries,
};

/**
 * 平台无关的通用单任务攻坚内核：
 * 统一封装目标启动、只读侦察与就绪门禁、Worker 派生与 IPC、编排模式（team / deep / waves）、温热总结与单点幂等释放。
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
  let verifiedFindingsCount = 0;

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
        opts.ui?.updateSlotGraphStats(slotId, {
          facts: store.confirmedFactCount(),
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

      const budget = createAttemptBudget({
        profile: opts.profile,
        domain: effectiveDomain,
        isMultiFlag,
        startMs,
        benchmarkStartMs,
        onHostSuspendCompensated: (shiftSec) => {
          emitLog("WARN", ch.unique_code, `[BUDGET] Host suspend detected -> shifted attempt deadline +${shiftSec}s`, {
            kind: "guard",
            data: { ...(opts.attemptIdentity ?? {}), guard: "host_suspend_compensated", shift_sec: shiftSec, pass },
          });
        },
      });
      const { extendMultiFlagDeadline, computePromptBudgetMs } = budget;
      budgetTimer = setInterval(() => {
        try {
          budget.compensateWallClockJump();
        } catch {
          // 休眠补偿轮询失败绝不能打断调度
        }
      }, 5_000);
      budgetTimer.unref?.();

      const abortAllChallengeWorkers = () => lease.abortAllWorkers();
      let lastRunHitContextReset = false;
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
        const siblingIps = opts.getSiblingTargetIps?.(ch.unique_code) ?? [];
        const forbiddenHosts = Array.from(
          new Set([...store.getAssets().forbidden_hosts, ...(opts.extraForbiddenHosts ?? []), ...siblingIps]),
        );

        const workerRole = workerOpts?.role ?? "executor";
        const effectiveModelId =
          workerOpts?.modelId ??
          (typeof opts.proxy.resolveModelForRole === "function"
            ? opts.proxy.resolveModelForRole(workerRole, opts.profile.model, workerOpts?.laneIndex ?? 0)
            : opts.profile.model);
        const escalationModelId =
          !isSubagent && workerRole === "executor" && typeof opts.proxy.getEscalationModel === "function"
            ? opts.proxy.getEscalationModel(effectiveModelId, workerOpts?.laneIndex ?? 0)
            : undefined;
        const effectiveContextResetTokens = resolveEffectiveContextResetTokens(
          opts.profile.contextResetTokens,
          effectiveModelId,
          process.env,
        );
        const primaryProfile = resolveModelReasoningProfile(effectiveModelId, process.env);
        const primaryThinking = resolveThinkingLevel(effectiveModelId);
        const escalationCtrl = !isSubagent
          ? new InPlaceEscalationController({
              primaryModelId: effectiveModelId,
              escalationModelId,
              primaryThinkingLevel: primaryThinking,
              primarySupportsReasoning: primaryProfile.reasoning,
              primarySupportsReasoningEffort: primaryProfile.compat.supportsReasoningEffort,
              escalationThinkingLevel: escalationModelId
                ? (resolveThinkingLevel(escalationModelId) ?? "high")
                : "high",
            })
          : null;
        let lastFlagCountAtWorkerTurn = store.acceptedFlagCount();
        let lastFindingsCountAtWorkerTurn = verifiedFindingsCount;
        let lastOutcomeTurnAtWorker = 0;
        const emitEscalationAudit = (ev: EscalationAuditEvent) => {
          if (ev.type === "escalated") {
            emitLog(
              "INFO",
              ch.unique_code,
              `[ESCALATE] ${shortWorkerLabel(workerId)} in-place ${ev.mode} -> ${ev.modelId ?? ev.thinkingLevel} (${ev.turns}t, reason=${ev.reason})`,
              {
                kind: "guard",
                data: {
                  ...(opts.attemptIdentity ?? {}),
                  guard: "in_place_escalation",
                  worker: workerId,
                  mode: ev.mode,
                  model: ev.modelId ?? effectiveModelId,
                  thinking: ev.thinkingLevel,
                  turns: ev.turns,
                  reason: ev.reason,
                  attempt: ev.attempt,
                  pass,
                },
              },
            );
          } else {
            emitRecordEvent(
              "INFO",
              ch.unique_code,
              `[ESCALATE] ${shortWorkerLabel(workerId)} restored (${ev.why})`,
              "guard",
              {
                ...(opts.attemptIdentity ?? {}),
                guard: "in_place_deescalation",
                worker: workerId,
                mode: ev.mode,
                why: ev.why,
                pass,
              },
            );
          }
        };

        const worker = new PiRpcWorker({
          workerId,
          challengeCode: ch.unique_code,
          challengeDir,
          runDir: opts.runsDir,
          workerDir,
          roDir: store.roDir,
          artifactsDir: store.artifactsDir,
          proxyPort: opts.proxy.getPort(),
          modelId: effectiveModelId,
          ...(escalationModelId ? { extraModels: [escalationModelId] } : {}),
          role: workerRole,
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
            effectiveDomain === "binary_pwn" || effectiveDomain === "reverse" || effectiveDomain === "java_audit"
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
          ...(workerOpts?.perspectiveLockTaskId ? { perspectiveLockTaskId: workerOpts.perspectiveLockTaskId } : {}),
          ...(workerOpts?.forkHomomorphicTools ? { forkHomomorphicTools: true } : {}),
          ...(workerOpts?.forkSourceCwd ? { forkSourceCwd: workerOpts.forkSourceCwd } : {}),
          maxTurns: workerOpts?.maxTurns,
          contextResetTokens: effectiveContextResetTokens,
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
                  workerOpts?.onToolActivity?.(toolName, action);
                } else if (rec.type === "turn_end") {
                  slotTurnCount += 1;
                  const ctxTok = opts.proxy.getWorkerContextTokens(workerId);
                  peakCtxTokens = Math.max(peakCtxTokens, ctxTok);
                  opts.ui?.updateSlot(slotId, { turnCount: slotTurnCount, contextTokens: ctxTok });
                  syncSlotGraphStats();
                  if (escalationCtrl) {
                    const nowFlags = store.acceptedFlagCount();
                    const progressed = nowFlags > lastFlagCountAtWorkerTurn || verifiedFindingsCount > lastFindingsCountAtWorkerTurn;
                    lastFlagCountAtWorkerTurn = nowFlags;
                    lastFindingsCountAtWorkerTurn = verifiedFindingsCount;
                    if (progressed) lastOutcomeTurnAtWorker = worker.getTurnCount();
                    void applyInPlaceDeescalationOnTurnEnd(worker, escalationCtrl, progressed, emitEscalationAudit);
                  }
                } else if (rec.type === "agent_end") {
                  opts.ui?.upsertSlotLane(slotId, {
                    workerId,
                    label: laneLabel,
                    tier: laneTier,
                    action: "idle",
                    contextTokens: opts.proxy.getWorkerContextTokens(workerId),
                  });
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

        if (escalationCtrl && workerOpts?.onBindEscalation) {
          workerOpts.onBindEscalation((reason: EscalationTriggerReason) =>
            applyInPlaceEscalation(
              worker,
              escalationCtrl,
              reason,
              budget.getDeadlineMs() - Date.now(),
              emitEscalationAudit,
            ),
          );
        }

        const handleDelegate =
          !isSubagent && workerOpts?.collabRole !== "lead" && workerOpts?.collabRole !== "member" && workerOpts?.collabRole !== "peer"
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
          allowedHosts: opts.allowedHosts,
          environmentConstraints: opts.environmentConstraints,
          siblingTargetIps: () => [...(opts.extraForbiddenHosts ?? []), ...(opts.getSiblingTargetIps?.(ch.unique_code) ?? [])],
          submittingFlags,
          doomReasons,
          log: (level, scope, msg, structured) => emitLog(level, scope, msg, structured),
          recordEvent: (level, scope, msg, kind, data) => {
            emitRecordEvent(level, scope, msg, kind, data);
            if (kind === "guard" && data?.guard === "doom_steer") {
              const detail = String(data.detail ?? "exact_loop");
              activeCollabHooks?.onExternalEvent("worker_loop_alert", `${workerId} hit verbatim loop (${detail})`, workerId);
              if (escalationCtrl && !allFlagsCaptured()) {
                void applyInPlaceEscalation(
                  worker,
                  escalationCtrl,
                  "doom_steer",
                  budget.getDeadlineMs() - Date.now(),
                  emitEscalationAudit,
                );
              }
            }
          },
          onFlagsUpdated: (collected) => {
            opts.ui?.updateSlot(slotId, { flagsCollected: collected });
            const evKind = isFlagGoalComplete(collected, ch.flag_count) ? "all_flags_captured" : "flag_accepted";
            const evSummary = `Platform accepted flag (${collected}/${ch.flag_count}) via ${workerId}`;
            activeCollabHooks?.onExternalEvent(evKind, evSummary, workerId);
          },
          onGraphChanged: syncSlotGraphStats,
          extendMultiFlagDeadline,
          abortAllChallengeWorkers,
        });

        opts.proxy.registerWorker({
          workerId,
          workerToken: worker.workerToken,
          challengeCode: ch.unique_code,
          challengeDir,
          proxyLogPath: store.proxyLogPath,
          pass,
          ...(workerOpts?.modelId ? { modelOverride: workerOpts.modelId } : {}),
          deadlineMs: budget.getDeadlineMs(),
          getDeadlineMs: () => budget.getDeadlineMs(),
          contextResetTokens: effectiveContextResetTokens,
          ...(workerOpts?.inheritMaskFromWorkerId ? { inheritMaskFromWorkerId: workerOpts.inheritMaskFromWorkerId } : {}),
          isAbortRequested: () => worker.wasAbortRequested(),
          ...(workerOpts?.hasExternalWake ? { hasExternalWake: workerOpts.hasExternalWake } : {}),
          onBackgroundHeartbeat: (activeBgJobs: number) => {
            workerOpts?.onBackgroundHeartbeat?.(activeBgJobs);
            if (!isSubagent) {
              opts.ui?.upsertSlotLane(slotId, {
                workerId,
                label: laneLabel,
                tier: laneTier,
                action: `waiting on bg_jobs (${activeBgJobs} running)`,
                contextTokens: opts.proxy.getWorkerContextTokens(workerId),
              });
            }
          },
          onFlag,
          onAsset: async (payload) => {
            if (opts.onCustomAsset) {
              const custom = await opts.onCustomAsset(payload, workerId, store);
              if (custom.handled) {
                const customRes = (custom.result ?? {}) as { verifiedCount?: number };
                if (typeof customRes.verifiedCount === "number" && Number.isFinite(customRes.verifiedCount)) {
                  verifiedFindingsCount = customRes.verifiedCount;
                }
                if (custom.poolEvent) {
                  activeCollabHooks?.onExternalEvent(custom.poolEvent.kind, custom.poolEvent.summary, workerId);
                }
                syncSlotGraphStats();
                return custom.result ?? { accepted: true };
              }
            }
            if (payload.kind === "doom_loop_stop") {
              intentionalAbortWorkers.add(workerId);
            }
            // Pi 原生同会话压缩完成：清零 L2 掩码切点并按需触发压缩后停滞升档（不靠脆弱正则反解析自由 Markdown 摘要）
            if (payload.kind === "compaction_done") {
              const tokensBefore = Number(payload.tokensBefore ?? 0);
              const reason = String(payload.reason ?? "threshold");
              opts.proxy.resetWorkerMaskState(workerId);
              if (escalationCtrl && !allFlagsCaptured() && worker.getTurnCount() - lastOutcomeTurnAtWorker >= 20) {
                void applyInPlaceEscalation(worker, escalationCtrl, "post_compaction_stagnation", budget.getDeadlineMs() - Date.now(), emitEscalationAudit);
              }
              emitLog(
                "INFO",
                ch.unique_code,
                `COMPACT (${Math.round(tokensBefore / 1000)}k, ${reason}) completed in-session on ${workerId}`,
                {
                  kind: "guard",
                  data: {
                    guard: "in_session_compaction",
                    worker: workerId,
                    reason,
                    tokens_before: tokensBefore,
                    pass,
                  },
                },
              );
              return { accepted: true };
            }
            // 仅当原生压缩连续失败熔断或达到单进程次数上限时，才降级为应急安全换段（防止无限压缩死循环）
            if (payload.kind === "compaction_circuit_open") {
              const reason = String(payload.reason ?? "circuit_open");
              const tokensBefore = Number(payload.tokensBefore ?? 0);
              emitLog(
                "RESET",
                ch.unique_code,
                `COMPACT-BREAKER (${reason}, ${Math.round(tokensBefore / 1000)}k) aborting ${workerId} for fallback relay`,
                {
                  kind: "guard",
                  data: {
                    guard: "ctx_reset",
                    worker: workerId,
                    reason: `compaction_circuit_open:${reason}`,
                    ctx_tokens: tokensBefore,
                    limit: opts.profile.contextResetTokens,
                    pass,
                  },
                },
              );
              contextResetCount += 1;
              // 仅非 member/peer 主控（Lead / Deep / Wave）触发上限时才标记主会话接力，防止队友超限误触发 Lead 重置
              if (workerOpts?.collabRole !== "member" && workerOpts?.collabRole !== "peer") {
                lastRunHitContextReset = true;
              }
              intentionalAbortWorkers.add(workerId);
              void worker.abort();
              return { accepted: true };
            }
            const res = await onAsset(payload);
            const kind = String(payload.kind ?? "");
            if (res.accepted && (kind === "credential" || kind === "pivot")) {
              activeCollabHooks?.onExternalEvent(kind, `Verified ${kind} observed on ${workerId}`, workerId);
            }
            return res;
          },
          onDelegate: !isSubagent && workerOpts?.collabRole !== "member" && workerOpts?.collabRole !== "peer" ? handleDelegate : undefined,
          onCollab: workerOpts?.onCollab,
          getCompactionState: () =>
            buildCompactionRehydrationBlock({
              challenge: ch,
              store,
              sharedPtys: listSharedPtySessions(ch.unique_code),
              teamRosterBlock: workerOpts?.getCompactionTeamContext?.(),
            }),
          getTeamSync: () => {
            const base = store.drainTeamSync(workerId);
            const extra = workerOpts?.getExtraTeamSync?.() ?? [];
            return extra.length > 0 ? [...base, ...extra] : base;
          },
          getFlagStatus: () => ({
            collected: isFlagMode ? store.acceptedFlagCount() : verifiedFindingsCount,
            total: isFlagMode ? ch.flag_count : 0,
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
      } else if (opts.profile.orchestration === "team" && pass === 2 && opts.strategy?.runPass2SwarmSession) {
        const maxPeers = Math.max(1, Math.min(4, opts.profile.pass2Workers || 4));
        const swarmRes = await opts.strategy.runPass2SwarmSession({
          challenge: ch,
          challengeDir,
          store,
          preflight,
          slotId,
          pass: 2,
          maxPeers,
          pass2ForceSniper,
          ...(opts.profile.pass2HeterogeneousModel
            ? { pass2HeterogeneousModel: opts.profile.pass2HeterogeneousModel }
            : {}),
          offline: isOfflineMode,
          externalAbortSignal: opts.externalAbortSignal,
          getDeadlineMs: () => budget.getDeadlineMs(),
          getWorkerContextTokens: (wid) => opts.proxy.getWorkerContextTokens(wid),
          spawnWorker: (wid, wOpts) => spawnAndRegisterWorker(wid, wOpts),
          cleanupWorker,
          onWorkerErrorTag: workerCallbacks.onWorkerErrorTag,
          onWorkerError: (msg) => workerErrors.push(msg),
          onUiPhase,
          log: logFn,
          recordEvent: recFn,
          ...(opts.strategy?.runSparseCritic
            ? {
                runSparseCritic: (input) => opts.strategy!.runSparseCritic!(ch, store, preflight, input),
              }
            : {}),
          bindRuntimeHooks: (hooks) => {
            activeCollabHooks = hooks;
            opts.onCollabHooksReady?.(hooks);
          },
        });
        exitReason = swarmRes.exitReason;
        shouldParkForPass2 = false;
        hotForked = swarmRes.hotForked;
        resets = Math.max(0, swarmRes.peers - 1);
        wavesExecuted = resets;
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
          getWorkerContextTokens: (wid) => opts.proxy.getWorkerContextTokens(wid),
          resetWorkerMaskState: (wid) => opts.proxy.resetWorkerMaskState(wid),
          spawnWorker: (wid, wOpts) => spawnAndRegisterWorker(wid, wOpts),
          concludeWorker: concludeWithFallback,
          cleanupWorker,
          onWorkerErrorTag: workerCallbacks.onWorkerErrorTag,
          onWorkerError: (msg) => workerErrors.push(msg),
          onUiPhase,
          log: logFn,
          recordEvent: recFn,
          ...(opts.strategy?.runSparseCritic
            ? {
                runSparseCritic: (input) => opts.strategy!.runSparseCritic!(ch, store, preflight, input),
              }
            : {}),
          bindRuntimeHooks: (hooks) => {
            activeCollabHooks = hooks;
            opts.onCollabHooksReady?.(hooks);
          },
        });
        ({ exitReason, shouldParkForPass2, hotForked } = teamRes);
        resets = Math.max(0, teamRes.spawns);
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
          spawnWorker: (wid, wOpts) => spawnAndRegisterWorker(wid, wOpts),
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
    },
    shouldParkForPass2,
    exitReason,
    terminationReason,
    objectiveResult,
    releaseStatus,
    peakCtxTokens,
    turns: slotTurnCount,
    wavesExecuted,
    workerErrors,
    store,
  };
}
