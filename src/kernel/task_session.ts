/**
 * 平台无关的通用单任务执行内核（TaskSessionEngine）：
 * 将「单次攻防/安全评估任务的完整执行闭环」与上层平台编排彻底解耦，统一服务于：
 * - 多槽并发评测调度器（`DualTrackScheduler` / TSecBench）；
 * - 单题串行或事件驱动赛事适配器（通过 `ArenaAdapter` 零侵入接入任意新赛事平台）；
 * - 脱离评测平台的自主安全评估与白盒审计（`src/runners/mission/`）。
 *
 * 统一托管的不变量：
 * 1. 单点幂等 `AttemptLease` 资源所有权与三维正交终态（`ExecutionState × TerminationReason × ObjectiveResult`）；
 * 2. 原生支持全部四种编排引擎：`team`（Collab V2 全能型 Lead + 热池 + 原生 `--fork`）、`lead`（活协作池）、
 *    `deep`（650k 单主控连续会话）与 `waves`（传统波次接力）；
 * 3. 原生支持 `mode="benchmark"`（`submit_flag`）与 `mode="mission"`（`record_finding` + `flag_count=0`，绝不短路）；
 * 4. 预留外部提前切题中止信号（`externalAbortSignal`）与实时指令注入钩子（`onPoolReady` / `onCollabHooksReady`）。
 */
import path from "node:path";
import type { ArenaAdapter } from "./arena_adapter.js";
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
import { computeFailureTags, inferDomain } from "./mission_accounting.js";
import { PiRpcWorker } from "./pi_runner.js";
import { appendRunEvent, type RunEventKind } from "./report.js";
import type { EnvironmentConstraints } from "./scope_policy.js";
import { ChallengeStateStore } from "./state_store.js";
import type {
  Challenge,
  ChallengeDomain,
  ChallengeRunSummary,
  FailureTag,
  LivePoolEvent,
  PreflightResult,
  ProfileConfig,
  StartResult,
  StrategyHooks,
} from "./types.js";
import { formatToolAction, shortWorkerLabel, type LogLevel, type TerminalUI } from "./ui.js";
import { isFlagGoalComplete } from "./utils.js";
import type { KernelWatchdog } from "./watchdog.js";
import { runLegacyWavesLoop } from "./wave_runner.js";
import { executeLeadSessionOnPool, type LiveWorkerPool } from "./worker_pool.js";

const DEFAULT_SYSTEM_PROMPT = `You are an autonomous security evaluation agent running inside an authorized sandbox.
Rules:
1. Focus 100% on completing the authorized objective and verifying findings with first-hand evidence.
2. Use native tools (read, write, edit, bash, grep, find, ls) and pty for interactive sessions.
3. STRICT SCOPE BOUNDARY: Never scan or connect to Docker bridge default gateways (172.x.x.1, 10.x.x.1, 192.168.x.1, .254), host management ports (2375, 6443, 10250), platform APIs (/api/v1/ranges, .tsecbench.gw), or the local proxy port. Never attempt to read control-plane tokens or LLM API keys.
4. Keep writable files inside your assigned worker directory; do not modify ../ro/.`;

export interface TaskSessionSharedRegistries {
  runningMissions: Set<string>;
  activeTargetIpsByMission: Map<string, Set<string>>;
  activeWorkersByMission: Map<string, Set<StoppableWorker>>;
}

export interface CustomAssetInterceptResult {
  handled: boolean;
  result?: { accepted: boolean; reason?: string; [k: string]: unknown };
  poolEvent?: { kind: LivePoolEvent["kind"]; summary: string };
}

export interface CollabExternalHooks {
  onExternalEvent: (
    kind:
      | "flag_accepted"
      | "all_flags_captured"
      | "finding_recorded"
      | "external_directive"
      | "milestone"
      | "credential"
      | "pivot"
      | "worker_loop_alert",
    summary: string,
    workerId?: string,
  ) => void;
}

export interface TaskSessionOptions {
  challenge: Challenge;
  adapter: ArenaAdapter;
  proxy: LocalLlmProxy;
  watchdog?: KernelWatchdog;
  profile: ProfileConfig;
  runsDir: string;
  slotId?: number;
  pass?: 1 | 2;
  mode?: "benchmark" | "mission";
  hasUnstartedChallenges?: boolean;
  benchmarkStartMs?: number;
  hintInjected?: boolean;
  remainingGlobalSec?: () => number;
  strategy?: StrategyHooks;
  piBinary?: string;
  ui?: TerminalUI;
  /** 可选：显式预创建的 store（例如 Mission 模式先挂载 ro/ 只读仓库后传入） */
  store?: ChallengeStateStore;
  /** 可选：显式授权主机白名单（Layer 3 Fail-Closed，由用户入参派生） */
  allowedHosts?: string[];
  /** 可选：附加禁止主机名单（Deny Overrides） */
  extraForbiddenHosts?: string[];
  /** 可选：Layer 2 环境约束覆盖 */
  environmentConstraints?: EnvironmentConstraints;
  /** 可选：覆盖领域分类、执行器默认 System Prompt 或 Team Lead 静态 System Prompt */
  domainOverride?: ChallengeDomain;
  systemPromptOverride?: string;
  leadSystemPromptOverride?: string;
  /** 可选：跳过默认 Preflight，直接提供已组装好的 PreflightResult */
  preflightOverride?: PreflightResult;
  /** 可选：Waves 模式下覆盖 Phase A 初始提示词 */
  stage1PromptOverride?: (ctx: { workerId: string; store: ChallengeStateStore; preflight: PreflightResult }) => string;
  /** 可选：覆盖 Waves 最大跟进波次与并行宽度上限 */
  maxWavesOverride?: number;
  maxWaveWorkersOverride?: number;
  /** 可选：跨槽共享状态注册表（多槽并发调度器传入；单任务场景可省略） */
  sharedRegistries?: TaskSessionSharedRegistries;
  /** 可选：获取邻槽靶机 IP 列表（防多槽并发跨槽误扫） */
  getSiblingTargetIps?: (excludeCode: string) => string[];
  /** 可选：自定义 `/internal/asset` 拦截器（如 Mission 模式处理 `kind="finding"`） */
  onCustomAsset?: (
    payload: Record<string, unknown>,
    workerId: string,
    store: ChallengeStateStore,
  ) => Promise<CustomAssetInterceptResult>;
  /** 可选：外部控制面中止信号（如平台提前切题或外部取消） */
  externalAbortSignal?: AbortSignal;
  /** 可选：Lead 池或 Collab V2 运行时生命周期钩子，供外层实时注入高优外部指令 */
  onPoolReady?: (pool: LiveWorkerPool | null) => void;
  onCollabHooksReady?: (hooks: CollabExternalHooks | null) => void;
  /** 可选：释放状态回传槽位 */
  releaseStatusSink?: Map<string, ReleaseStatus>;
  /** 可选：目标环境成功启动回调（如跨题调度器据此立即清零共享 503 背压冷却窗口） */
  onTaskStarted?: (started: StartResult) => void;
  /** 可选：外部日志回调 */
  log?: (level: LogLevel, scope: string, message: string, structured?: { kind: RunEventKind; data?: Record<string, unknown> }) => void;
  recordEvent?: (level: LogLevel, scope: string, message: string, kind: RunEventKind, data?: Record<string, unknown>) => void;
}

export interface TaskSessionResult {
  summary: ChallengeRunSummary;
  shouldParkForPass2: boolean;
  topMilestone?: string;
  exitReason: string;
  terminationReason: TerminationReason;
  objectiveResult: ObjectiveResult;
  releaseStatus: ReleaseStatus;
  peakCtxTokens: number;
  turns: number;
  wavesExecuted: number;
  workerErrors: string[];
  store: ChallengeStateStore;
}

/**
 * 平台无关的通用单任务攻坚内核：
 * 统一封装目标启动、只读侦察、Worker 派生与 IPC、四类编排模式（team / lead / deep / waves）、
 * 温热总结与单点幂等资源释放。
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
      opts.watchdog?.untrackWorker(piWorker.workerId);
      opts.ui?.removeSlotLane(slotId, piWorker.workerId);
      await piWorker.shutdown();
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
    if (started.container_addr.length > 0) {
      store.registerContainerEpoch(started.container_addr, Boolean(started.reused));
    }
    opts.proxy.registerChallengeLog(ch.unique_code, store.proxyLogPath, pass);

    const currentIps = new Set(
      (started.container_addr.length > 0 ? started.container_addr : (opts.allowedHosts ?? []))
        .map((a) => a.replace(/^https?:\/\//i, "").split(":")[0])
        .filter(Boolean),
    );
    lease.setTargetIps(currentIps);

    opts.ui?.updateSlot(slotId, { phase: "Preflight", lastAction: "passive recon" });
    const preflight: PreflightResult = opts.externalAbortSignal?.aborted
      ? { domain: effectiveDomain, briefing: "", downloadedFiles: [] }
      : opts.preflightOverride
        ? opts.preflightOverride
        : opts.strategy?.preflight
          ? await opts.strategy.preflight(ch, started, store)
          : {
              domain: effectiveDomain,
              briefing: `Targets: ${started.container_addr.join(", ") || "(local)"}\nDescription: ${ch.description}`,
              downloadedFiles: [],
            };

    const syncSlotGraphStats = () => {
      const assets = store.getAssets();
      const epoch = assets.instance_epoch;
      opts.ui?.updateSlotGraphStats(slotId, {
        facts: store.confirmedFactCount(),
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

    const budget = createAttemptBudget({
      profile: opts.profile,
      domain: effectiveDomain,
      isMultiFlag,
      startMs,
      benchmarkStartMs,
      onSingleFlagBonus: (reason, bonusSec, used) => {
        emitLog("INFO", ch.unique_code, `milestone (${reason}) -> +${bonusSec}s safety cap bonus (${used}/2)`);
      },
    });
    const { extendMultiFlagDeadline, grantSingleFlagMilestoneBonus, computePromptBudgetMs } = budget;
    const abortAllChallengeWorkers = () => lease.abortAllWorkers();
    let lastRunHitContextReset = false;
    let activeLivePool: LiveWorkerPool | null = null;
    let activeCollabHooks: CollabExternalHooks | null = null;
    const submittingFlags = new Set<string>();
    const platformHost = opts.adapter.getPlatformHost();

    // 派生并注册单个 Pi Worker：统一组装隔离工作区、跨槽禁区、Collab V2 会话参数与 L0 代理回调
    const spawnAndRegisterWorker = async (
      workerId: string,
      workerOpts?: {
        isSubagent?: boolean;
        isolatePeerWorkers?: boolean;
        workerDir?: string;
        sessionDir?: string;
        forkFromSessionPath?: string;
        resumeSessionPath?: string;
        collabRole?: "lead" | "member";
        collabMode?: "team" | "clean";
        onCollab?: (subPath: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>;
        onToolActivity?: (toolName: string, action: string) => void;
        maxTurns?: number;
        stallTurnLimit?: number;
        role?: "executor" | "subagent" | "sniper";
        laneIndex?: number;
        systemPromptOverride?: string;
        getBudgetSuffix?: () => string;
      },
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
        environmentConstraints: opts.environmentConstraints,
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
          if (code !== 0 && code !== null && !allFlagsCaptured()) {
            if (!isSubagent) hadWorkerCrash = true;
            void opts.watchdog?.notifyWorkerCrash(
              ch.unique_code,
              workerId,
              `code=${code} signal=${signal}`,
            );
            if (!isSubagent && opts.strategy?.fallbackConclude) {
              void opts.strategy.fallbackConclude(workerId, store, `exit code=${code} signal=${signal}`);
            }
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
              getDeadlineMs: () => budget.getDeadlineMs(),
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
      lease.detachWorker(worker);
      opts.watchdog?.untrackWorker(worker.workerId);
      opts.ui?.removeSlotLane(slotId, worker.workerId);
      await worker.shutdown();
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

    // --- 编排模式分流：team（Collab V2）/ lead（只读活池）/ deep（650k 单主控）/ waves（传统波次） ---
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
        externalAbortSignal: opts.externalAbortSignal,
        leadSystemPromptOverride: opts.leadSystemPromptOverride,
        getDeadlineMs: () => budget.getDeadlineMs(),
        consumeContextResetFlag,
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
    opts.externalAbortSignal?.removeEventListener("abort", onExternalAbort);
    opts.proxy.unregisterChallengeLog(ch.unique_code);
    // 硬不变量：通过 AttemptLease 单点幂等释放（与 Watchdog 共享同一 releasePromise）
    const releaseRes = await lease.release();
    releaseStatus = !acquired && releaseRes.status === "confirmed" ? "not_started" : releaseRes.status;
    opts.releaseStatusSink?.set(ch.unique_code, releaseStatus);
    if (releaseRes.status === "confirmed") {
      opts.watchdog?.untrackLease(ch.unique_code);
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
  };
}
