/**
 * 真实安全任务自主执行引擎（`src/runners/mission/runner.ts`）：
 * - 独立于 TSecBench 刷题编排与 Flag 语义，直接组合 Kernel 运行时原语与 Strategy 策略模块执行单目标安全评估；
 * - 严守三层安全边界：显式授权 `allowedHosts`（Fail-Closed）与 `deniedHosts`（Deny Overrides）仅从用户入参派生，
 *   模型推理与靶机响应绝不可扩大权限；
 * - 严守证据门禁与单一事实源：所有 `record_finding` 上报均经 `ChallengeStateStore.recordValidatedNode`（底层走 `evidence_gate.ts`）
 *   校验并落盘至 Pinwhy 原生 `finding` / 降级 `hypothesis` 节点；
 * - 资源释放走单点幂等 `AttemptLease`（绝不依赖远端容器 API，仍完整托管残留 Worker 与共享 PTY 清理）。
 */
import fs from "node:fs";
import path from "node:path";
import {
  createAttemptBudget,
  runConcludeWithFallback,
  runWorkerWithAnnouncedContinue,
} from "../../kernel/attempt_control.js";
import { createDelegateHandler } from "../../kernel/delegation.js";
import { exportWorkerTraceArtifact } from "../../kernel/evidence_index.js";
import {
  AttemptLease,
  type ReleaseStatus,
  type StoppableWorker,
  type TerminationReason,
} from "../../kernel/lifecycle.js";
import type { LocalLlmProxy } from "../../kernel/llm_proxy.js";
import { OfflineEgressProxy } from "../../kernel/offline_guard.js";
import { PiRpcWorker } from "../../kernel/pi_runner.js";
import { appendRunEvent } from "../../kernel/report.js";
import { ChallengeStateStore } from "../../kernel/state_store.js";
import type { Challenge, ProfileConfig, StrategyHooks } from "../../kernel/types.js";
import type { LogLevel } from "../../kernel/ui.js";
import { buildWaveExplorerPrompt } from "../../kernel/wave_context.js";
import { buildMissionSystemPrompt } from "../../strategy/mission_prompt.js";
import { persistMissionArtifacts } from "./report.js";
import type {
  FindingConfidence,
  FindingSeverity,
  MissionAssessmentOutcome,
  MissionRunResult,
  MissionSpec,
  RecordedFinding,
} from "./types.js";

/** 从用户显式传入的 URL/host:port 提取标准化主机名（用于构建不可被模型篡改的 allowedHosts） */
/** 从自由文本（任务描述/目标）中提取显式 `http://` 或 `https://` 目标 URL，自动剥离尾部中英文标点并拒收含凭据的 `user:pass@host` */
export function extractExplicitTargetsFromText(text: string): string[] {
  if (!text) return [];
  // 严格按 RFC 3986 ASCII URL 字符集匹配，遇中文字符或中文标点（如「，」「；」）立即截断
  const matches = text.match(/https?:\/\/[a-zA-Z0-9._~:/?#[\]@!$&'()*+,;=%-]+/gi) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of matches) {
    const cleaned = raw.replace(/[,.;:!?)\]}'"]+$/g, "").trim();
    if (!cleaned) continue;
    try {
      const u = new URL(cleaned);
      if (u.username || u.password) continue;
      const normalized = u.toString();
      if (!seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
      }
    } catch {
      // 忽略无效 URL 片段
    }
  }
  return out;
}

export function extractExplicitHosts(rawTargets: string[]): string[] {
  const hosts = new Set<string>();
  for (const raw of rawTargets) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const u = new URL(trimmed.includes("://") ? trimmed : `http://${trimmed}`);
      const h = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
      if (h) hosts.add(h);
    } catch {
      const m = /^(\[?[a-zA-Z0-9.:-]+\]?)(?::\d+)?/.exec(trimmed);
      if (m?.[1]) hosts.add(m[1].replace(/^\[|\]$/g, "").toLowerCase());
    }
  }
  return Array.from(hosts);
}

/** 将用户指定的本地代码目录以只读拷贝方式挂载进 `ro/repo`（避免修改用户源仓库，同时跳过 .git/node_modules 等重目录） */
/**
 * 递归安全复制代码目录：显式跳过重型目录（.git/node_modules 等）以及位于源目录内部的 `roDir`/`runs` 子树，
 * 彻底消除 Node `fs.cpSync` 遇「源目录包含目标输出目录」直接抛出 `ERR_FS_CP_EINVAL` 的问题。
 */
function copyRepoTreeSafely(
  srcDir: string,
  destDir: string,
  skipDirNames: Set<string>,
  excludeAbsPaths: Set<string>,
): void {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (skipDirNames.has(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    if (excludeAbsPaths.has(path.resolve(srcPath))) continue;
    if (entry.isSymbolicLink()) continue;
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyRepoTreeSafely(srcPath, destPath, skipDirNames, excludeAbsPaths);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

export function stageReadOnlyRepo(repoPath: string, roDir: string): string {
  const absRepo = path.resolve(repoPath);
  if (!fs.existsSync(absRepo)) {
    throw new Error(`Repository path does not exist: ${absRepo}`);
  }
  const realRepo = fs.realpathSync(absRepo);
  const absRoDir = path.resolve(roDir);
  const dest = path.join(absRoDir, path.basename(realRepo));
  fs.mkdirSync(absRoDir, { recursive: true });
  const stat = fs.statSync(realRepo);
  if (stat.isFile()) {
    fs.copyFileSync(realRepo, dest);
    return dest;
  }
  const realRoDir = fs.realpathSync(absRoDir);
  const isSelfContained = realRoDir === realRepo || realRoDir.startsWith(realRepo + path.sep);
  const SKIP_DIRS = new Set([
    ".git",
    "node_modules",
    "dist",
    "build",
    "target",
    "__pycache__",
    ".venv",
    ".studio",
    ...(isSelfContained ? ["runs"] : []),
  ]);
  const excludeAbs = new Set<string>([realRoDir, path.resolve(dest)]);
  if (isSelfContained) {
    let cursor = realRoDir;
    while (cursor !== realRepo && cursor.startsWith(realRepo + path.sep)) {
      excludeAbs.add(cursor);
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }
  copyRepoTreeSafely(realRepo, dest, SKIP_DIRS, excludeAbs);
  return dest;
}

export interface RunMissionDependencies {
  proxy: LocalLlmProxy;
  profile: ProfileConfig;
  runDir: string;
  runId: string;
  strategy?: Pick<StrategyHooks, "warmConclude" | "fallbackConclude" | "reason">;
  piBinary?: string;
  log?: (level: LogLevel, scope: string, message: string) => void;
}

export async function runSecurityMission(
  spec: MissionSpec,
  deps: RunMissionDependencies,
): Promise<MissionRunResult> {
  if (spec.targets.length === 0 && !spec.repoPath) {
    throw new Error("Mission requires at least one explicit --target or --repo path.");
  }

  const startMs = Date.now();
  const missionDir = path.join(deps.runDir, spec.missionId);
  const reportPath = path.join(missionDir, "report.md");
  const resultJsonPath = path.join(missionDir, "mission_result.json");
  fs.mkdirSync(missionDir, { recursive: true });

  // 复用 ChallengeStateStore 的 Pinwhy 持久化与资产注册能力（flag_count=0：诚实声明非夺旗任务，杜绝 MAX_SAFE_INTEGER 哨兵泄漏）
  const storeSpec: Challenge = {
    unique_code: spec.missionId,
    name: spec.goal.slice(0, 80),
    description: spec.goal,
    flag_count: 0,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(missionDir, storeSpec);
  store.addGoal(spec.goal, `Targets: ${spec.targets.join(", ") || "local repo"}`);
  if (spec.targets.length > 0) {
    store.registerContainerEpoch(spec.targets, false);
  }

  const emitLog = (level: LogLevel, scope: string, message: string) => {
    appendRunEvent(deps.runDir, { ts: Date.now(), level, scope, message });
    if (deps.log) deps.log(level, scope, message);
    else console.log(`[Fruit][${scope}] ${message}`);
  };

  let stagedRepoRel: string | undefined;
  if (spec.repoPath) {
    const dest = stageReadOnlyRepo(spec.repoPath, store.roDir);
    stagedRepoRel = path.relative(missionDir, dest);
  }

  const runningMissions = new Set<string>();
  const activeTargetIpsByMission = new Map<string, Set<string>>();
  const activeWorkersByMission = new Map<string, Set<StoppableWorker>>();
  const verifiedFindings: RecordedFinding[] = [];
  const unverifiedLeads: RecordedFinding[] = [];
  const recordedKeys = new Set<string>();
  const doomReasons = new Set<string>();
  const intentionalAbortWorkers = new Set<string>();
  const workerExecutionErrors: string[] = [];

  const lease = new AttemptLease({
    missionCode: spec.missionId,
    slotId: 1,
    runningMissions,
    activeTargetIpsByMission,
    activeWorkersByMission,
    closeContainer: async () => undefined,
    untrackContainer: () => undefined,
    onStopSurvivingWorker: async (w) => {
      const piWorker = w as PiRpcWorker;
      await piWorker.shutdown();
      if (piWorker.isRunning()) {
        throw new Error(`Surviving worker ${piWorker.workerId} still running after shutdown`);
      }
      deps.proxy.unregisterWorker(piWorker.workerToken);
    },
  });

  const budget = createAttemptBudget({
    profile: {
      ...deps.profile,
      singleFlagWebTimeoutSec: spec.budgetSec,
      singleFlagBinaryTimeoutSec: spec.budgetSec,
      totalBudgetSec: spec.budgetSec + 60,
      endgameGraceSec: 15,
    },
    domain: spec.domain,
    isMultiFlag: false,
    startMs,
    benchmarkStartMs: startMs,
  });

  const systemPrompt = buildMissionSystemPrompt(spec.domain);
  const envConstraints = spec.environmentConstraints ?? {
    blockPlatformApis: true,
    blockInfraPorts: true,
    blockPrivateGateways: true,
  };
  let offlineGuard: OfflineEgressProxy | null = null;
  let offlineProxyPort: number | undefined;
  if (envConstraints.blockPublicInternet) {
    offlineGuard = new OfflineEgressProxy({
      llmProxyPort: deps.proxy.getPort(),
      allowedHosts: spec.allowedHosts,
      extraForbidden: spec.deniedHosts,
      environmentConstraints: envConstraints,
      onBlock: ({ host, method, reason }) => {
        appendRunEvent(deps.runDir, {
          ts: Date.now(),
          level: "WARN",
          scope: spec.missionId,
          message: `[GUARD] offline_egress_block (${method} ${host}): ${reason}`,
          kind: "guard",
          data: { guard: "offline_egress_block", host, method, detail: reason.slice(0, 120) },
        });
      },
    });
    offlineProxyPort = await offlineGuard.start();
  }

  let terminationReason: TerminationReason = "normal";
  let releaseStatus: ReleaseStatus = "not_started";
  let wavesExecuted = 0;
  let errorMessage: string | undefined;

  const cleanupWorker = async (worker: PiRpcWorker): Promise<void> => {
    // 必须先确认子进程退出，才可从 Lease 摘除并注销代理令牌，防止进程泄漏
    await worker.shutdown();
    if (worker.isRunning()) {
      throw new Error(`Worker ${worker.workerId} still running after shutdown`);
    }
    lease.detachWorker(worker);
    deps.proxy.unregisterWorker(worker.workerToken);
  };

  const spawnMissionWorker = async (
    workerId: string,
    opts?: {
      isSubagent?: boolean;
      isolatePeerWorkers?: boolean;
      maxTurns?: number;
      role?: "executor" | "subagent" | "sniper";
      laneIndex?: number;
      systemPromptOverride?: string;
    },
  ): Promise<PiRpcWorker> => {
    const isSubagent = Boolean(opts?.isSubagent);
    const workerDir = store.ensureWorkerDir(workerId);
    const worker = new PiRpcWorker({
      workerId,
      challengeCode: spec.missionId,
      challengeDir: missionDir,
      runDir: deps.runDir,
      workerDir,
      roDir: store.roDir,
      artifactsDir: store.artifactsDir,
      proxyPort: deps.proxy.getPort(),
      modelId: deps.profile.model,
      role: opts?.role ?? "executor",
      laneIndex: opts?.laneIndex,
      enableCodemode: Boolean(deps.profile.enableCodemode),
      mode: "mission",
      systemPrompt: opts?.systemPromptOverride ?? systemPrompt,
      allowedTargets: spec.targets,
      allowedHosts: spec.allowedHosts,
      forbiddenHosts: spec.deniedHosts,
      environmentConstraints: envConstraints,
      ...(offlineProxyPort ? { offlineProxyPort } : {}),
      domain: spec.domain,
      maxNoProgressTurns:
        spec.domain === "binary_pwn" || spec.domain === "java_audit"
          ? deps.profile.maxTurnsBinary
          : deps.profile.maxTurnsWeb,
      isSubagent,
      isolatePeerWorkers: Boolean(opts?.isolatePeerWorkers),
      maxTurns: opts?.maxTurns,
      piBinary: deps.piBinary,
    });

    const handleDelegate = !isSubagent
      ? createDelegateHandler({
          workerId,
          challenge: storeSpec,
          store,
          profile: deps.profile,
          systemPrompt,
          proxyPort: deps.proxy.getPort(),
          proxyAuthToken: deps.proxy.getInternalLlmToken(),
          getDeadlineMs: () => budget.getDeadlineMs(),
          log: (level, scope, msg) => emitLog(level, scope, msg),
          recordEvent: (level, scope, msg, kind, data) =>
            appendRunEvent(deps.runDir, { ts: Date.now(), level, scope, message: msg, kind, data }),
          onAction: () => undefined,
          spawnSubagent: async (subId, subOpts) =>
            spawnMissionWorker(subId, {
              isSubagent: true,
              isolatePeerWorkers: subOpts.isolatePeerWorkers,
              maxTurns: subOpts.maxTurns,
              role: "subagent",
              systemPromptOverride: subOpts.systemPromptOverride,
            }),
          cleanupSubagent: (subWorker) => cleanupWorker(subWorker),
        })
      : undefined;

    deps.proxy.registerWorker({
      workerId,
      workerToken: worker.workerToken,
      challengeCode: spec.missionId,
      challengeDir: missionDir,
      proxyLogPath: store.proxyLogPath,
      pass: 1,
      deadlineMs: budget.getDeadlineMs(),
      getDeadlineMs: () => budget.getDeadlineMs(),
      contextResetTokens: deps.profile.contextResetTokens,
      onFlag: async () => ({ accepted: false, duplicate: false, completed: false }),
      onAsset: async (payload) => {
        if (payload.kind === "finding" && typeof payload.title === "string") {
          const title = payload.title.trim();
          const target = String(payload.target ?? "").trim();
          const dedupKey = `${title.toLowerCase()}::${target.toLowerCase()}`;
          if (recordedKeys.has(dedupKey)) {
            return { accepted: true };
          }
          const severity = (String(payload.severity ?? "medium") as FindingSeverity);
          const confidence = (String(payload.confidence ?? "suspected") as FindingConfidence);
          const summary = String(payload.summary ?? "").trim();
          const reproduction = String(payload.reproduction ?? "").trim();
          const evidenceArtifact = String(payload.evidence_artifact ?? "").trim();

          const detail = [
            target ? `Target: ${target}` : "",
            summary,
            reproduction ? `Reproduction:\n${reproduction}` : "",
          ]
            .filter(Boolean)
            .join("\n\n");

          const statusForGate =
            confidence === "reproduced" || confidence === "confirmed" ? "confirmed" : "open";
          const res = store.recordValidatedNode({
            type: "finding",
            title,
            detail,
            status: statusForGate,
            confidence,
            evidence_artifact: evidenceArtifact,
            author: workerId,
          });
          const nodeId = res.node.id;
          recordedKeys.add(dedupKey);
          const item: RecordedFinding = {
            id: nodeId,
            title,
            severity,
            confidence: res.downgraded ? "suspected" : confidence,
            target,
            summary,
            reproduction,
            evidence_artifact: evidenceArtifact,
            downgraded: res.downgraded,
            downgradedReason: res.downgraded ? "missing valid evidence_artifact" : undefined,
            source: workerId,
            ts: Date.now(),
          };
          if (res.downgraded || confidence === "suspected") {
            unverifiedLeads.push(item);
          } else {
            verifiedFindings.push(item);
            emitLog("DONE", spec.missionId, `[FINDING ${nodeId}] [${severity.toUpperCase()}] ${title} @ ${target}`);
          }
          return { accepted: true, id: nodeId, downgraded: res.downgraded } as unknown as {
            accepted: boolean;
            reason?: string;
          };
        }
        if (payload.kind === "doom_loop_stop") {
          doomReasons.add(String(payload.reason ?? "stalled"));
          intentionalAbortWorkers.add(workerId);
          void worker.abort();
          return { accepted: true };
        }
        if (payload.kind === "http_obs" && typeof payload.path === "string") {
          store.upsertEndpoint({
            target_alias: "target_0",
            method: String(payload.method ?? "GET").toUpperCase(),
            path: payload.path,
            status: typeof payload.status === "number" ? payload.status : undefined,
            note: typeof payload.vulnClass === "string" ? `tested:${payload.vulnClass}` : undefined,
          });
          return { accepted: true };
        }
        if (payload.kind === "telemetry_guard" && typeof payload.guard === "string") {
          appendRunEvent(deps.runDir, {
            ts: Date.now(),
            level: "INFO",
            scope: spec.missionId,
            message: `[GUARD] ${payload.guard} (${workerId})`,
            kind: "guard",
            data: { guard: payload.guard, worker: workerId, detail: payload.detail },
          });
          return { accepted: true };
        }
        return { accepted: true };
      },
      onDelegate: !isSubagent ? handleDelegate : undefined,
      onContextThreshold: !isSubagent
        ? () => {
            intentionalAbortWorkers.add(workerId);
            void worker.abort();
          }
        : undefined,
      getTeamSync: () => store.drainTeamSync(workerId),
      getFlagStatus: () => ({ collected: 0, total: 1, completed: false }),
    });

    lease.attachWorker(worker);
    try {
      await worker.start();
    } catch (err) {
      await cleanupWorker(worker).catch(() => undefined);
      throw err;
    }
    return worker;
  };

  appendRunEvent(deps.runDir, {
    ts: startMs,
    level: "START",
    scope: spec.missionId,
    message: `mission start (${spec.domain})`,
    kind: "attempt_start",
    data: { pass: 1, mode: "mission", domain: spec.domain, targets: spec.targets.length },
  });

  try {
    lease.begin();
    if (spec.allowedHosts.length > 0) {
      lease.setTargetIps(new Set(spec.allowedHosts));
    }

    const w1 = await spawnMissionWorker("m1-w1", { maxTurns: 40 });
    let recentArtifacts: string[] = [];
    try {
      const initialPrompt = [
        `# Authorized Security Mission: ${spec.missionId}`,
        `Objective: ${spec.goal}`,
        `Domain: ${spec.domain}`,
        `Authorized targets: ${spec.targets.length > 0 ? spec.targets.join(", ") : "(local codebase audit only)"}`,
        `Explicit allowedHosts: ${spec.allowedHosts.length > 0 ? spec.allowedHosts.join(", ") : "(none)"}`,
        ...(spec.deniedHosts.length > 0 ? [`Explicit deniedHosts (DO NOT TOUCH): ${spec.deniedHosts.join(", ")}`] : []),
        `Read-only inputs dir: ${store.roDir}${stagedRepoRel ? ` (staged repo at ${stagedRepoRel})` : ""}`,
        `Your isolated writable workspace: ${store.ensureWorkerDir(w1.workerId)}`,
        "",
        "Methodically investigate the authorized scope, verify concrete security issues with first-hand evidence, and call record_finding(...) for each verified finding. If no vulnerability exists, summarize the verified surfaces honestly.",
      ].join("\n");

      let phaseAFailed = false;
      await runWorkerWithAnnouncedContinue({
        worker: w1,
        initialMessage: initialPrompt,
        challenge: storeSpec,
        store,
        getDeadlineMs: () => budget.getDeadlineMs(),
        computePromptBudgetMs: () => budget.computePromptBudgetMs(),
        log: (level, scope, msg) => emitLog(level, scope, msg),
      }).catch(async (err) => {
        // 区分主动停损中断（doom-loop / ctx-reset）与真实执行异常，绝不把执行异常吞掉伪装成 completed_no_findings
        if (!intentionalAbortWorkers.has(w1.workerId)) {
          phaseAFailed = true;
          const errText = err instanceof Error ? err.message : String(err);
          workerExecutionErrors.push(`phase_a(${w1.workerId}): ${errText}`);
          emitLog("ERROR", spec.missionId, `Phase A worker error (${w1.workerId}): ${errText}`);
        }
        if (w1.isRunning()) await w1.abort();
      });

      await runConcludeWithFallback({
        worker: w1,
        wid: w1.workerId,
        reason: phaseAFailed ? "mission_phase_a_error" : "mission_phase_a_complete",
        pass: 1,
        challenge: storeSpec,
        store,
        strategy: deps.strategy,
        recordEvent: (level, scope, msg, kind, data) =>
          appendRunEvent(deps.runDir, { ts: Date.now(), level, scope, message: msg, kind, data }),
      });
      const art = exportWorkerTraceArtifact({
        challengeDir: missionDir,
        artifactsDir: store.artifactsDir,
        tracePath: store.tracePath,
        workerId: w1.workerId,
        label: "mission_phase_a",
      });
      if (art) recentArtifacts = [art];
      if (phaseAFailed) {
        terminationReason = budget.getDeadlineMs() - Date.now() <= 25_000 ? "budget_exhausted" : "error";
        errorMessage = workerExecutionErrors.join("; ");
      }
    } finally {
      await cleanupWorker(w1);
    }

    // 可选多波次深挖：仅当 Phase A 未异常中断时，由 Reasoner 审阅一手证据决定是否继续深入未覆盖面
    let staleWaves = 0;
    while (
      terminationReason === "normal" &&
      wavesExecuted < spec.maxWaves &&
      staleWaves < 2 &&
      budget.getDeadlineMs() - Date.now() > 25_000 &&
      deps.strategy?.reason
    ) {
      const decision = await deps.strategy.reason(storeSpec, store, false, {
        pass: 1,
        wave: wavesExecuted,
        stagnantWaves: staleWaves,
        remainingSec: Math.max(0, Math.round((budget.getDeadlineMs() - Date.now()) / 1000)),
        recentArtifacts,
      });
      if (decision.action === "done" || decision.action === "park" || decision.investment === "stop") {
        terminationReason = "converged";
        break;
      }
      if (decision.progress_verdict === "stagnant") {
        staleWaves += 1;
        if (staleWaves >= 2) {
          terminationReason = "converged";
          break;
        }
      } else if (decision.progress_verdict === "breakthrough") {
        staleWaves = 0;
      }

      wavesExecuted += 1;
      const k = Math.max(1, Math.min(spec.maxWaveWorkers, Math.max(1, decision.intents.length)));
      const waveArts: string[] = [];
      await Promise.all(
        Array.from({ length: k }, async (_, idx) => {
          const wid = `m1-w${wavesExecuted}-ex${idx + 1}`;
          const intent = store.claimNextOpenIntent(wid);
          const { prompt, isCleanMode } = buildWaveExplorerPrompt({
            challenge: storeSpec,
            challengeDir: missionDir,
            store,
            wid,
            idx,
            k,
            wave: wavesExecuted,
            wantsSniper: false,
            isWorkSteal: false,
            intent,
          });
          const w = await spawnMissionWorker(wid, {
            isolatePeerWorkers: isCleanMode,
            laneIndex: idx,
            maxTurns: 30,
          });
          try {
            await runWorkerWithAnnouncedContinue({
              worker: w,
              initialMessage: prompt,
              challenge: storeSpec,
              store,
              getDeadlineMs: () => budget.getDeadlineMs(),
              computePromptBudgetMs: () => budget.computePromptBudgetMs(),
              log: (level, scope, msg) => emitLog(level, scope, msg),
            }).catch(async (err) => {
              if (!intentionalAbortWorkers.has(wid)) {
                const errText = err instanceof Error ? err.message : String(err);
                workerExecutionErrors.push(`wave_${wavesExecuted}(${wid}): ${errText}`);
                emitLog("ERROR", spec.missionId, `Wave ${wavesExecuted} worker error (${wid}): ${errText}`);
              }
              if (w.isRunning()) await w.abort();
            });
            await runConcludeWithFallback({
              worker: w,
              wid,
              reason: `mission_wave_${wavesExecuted}_done`,
              pass: 1,
              challenge: storeSpec,
              store,
              strategy: deps.strategy,
              recordEvent: (level, scope, msg, kind, data) =>
                appendRunEvent(deps.runDir, { ts: Date.now(), level, scope, message: msg, kind, data }),
            });
            const a = exportWorkerTraceArtifact({
              challengeDir: missionDir,
              artifactsDir: store.artifactsDir,
              tracePath: store.tracePath,
              workerId: wid,
              label: `mission_wave_${wavesExecuted}`,
            });
            if (a) waveArts.push(a);
            if (intent) store.finishIntent(intent.id, "done", `Completed by ${wid}`);
          } finally {
            await cleanupWorker(w);
          }
        }),
      );
      recentArtifacts = waveArts;
    }

    if (workerExecutionErrors.length > 0 && terminationReason === "normal") {
      terminationReason = budget.getDeadlineMs() - Date.now() <= 25_000 ? "budget_exhausted" : "error";
      errorMessage = workerExecutionErrors.join("; ");
    } else if (budget.getDeadlineMs() - Date.now() <= 25_000 && terminationReason === "normal") {
      terminationReason = "budget_exhausted";
    }
  } catch (err) {
    terminationReason = "error";
    errorMessage = err instanceof Error ? err.message : String(err);
    emitLog("ERROR", spec.missionId, `Mission error: ${errorMessage}`);
  } finally {
    const rel = await lease.release();
    releaseStatus = rel.status;
    await offlineGuard?.stop().catch(() => undefined);
  }

  const elapsedSec = Math.max(0, Math.round((Date.now() - startMs) / 1000));
  const usage = deps.proxy.getChallengeUsage(spec.missionId);
  const assets = store.getAssets();

  const assessmentOutcome: MissionAssessmentOutcome =
    terminationReason === "error"
      ? "error"
      : terminationReason === "budget_exhausted"
        ? "partial_budget_exhausted"
        : verifiedFindings.length > 0
          ? "completed_with_findings"
          : "completed_no_findings";

  const result: MissionRunResult = {
    missionId: spec.missionId,
    runId: deps.runId,
    missionDir,
    goal: spec.goal,
    domain: spec.domain,
    executionState: "finished",
    terminationReason,
    assessmentOutcome,
    releaseStatus,
    verifiedFindings,
    unverifiedLeads,
    confirmedFactsCount: store.confirmedFactCount(),
    endpointsCount: assets.endpoints.length,
    credentialsCount: assets.credentials.length,
    wavesExecuted,
    elapsedSec,
    promptTokens: usage.prompt,
    cachedTokens: usage.cached,
    completionTokens: usage.completion,
    reportPath,
    resultJsonPath,
    ...(errorMessage ? { errorMessage } : {}),
  };

  persistMissionArtifacts(deps.runDir, spec, result, store, {
    model: deps.profile.model,
    plannerModel: deps.profile.plannerModel,
  });

  appendRunEvent(deps.runDir, {
    ts: Date.now(),
    level: terminationReason === "error" ? "ERROR" : "DONE",
    scope: spec.missionId,
    message: `mission ${assessmentOutcome} (verified=${verifiedFindings.length}, leads=${unverifiedLeads.length})`,
    kind: "attempt_end",
    data: {
      pass: 1,
      mode: "mission",
      execution_state: "finished",
      exit_reason: terminationReason,
      termination_reason: terminationReason,
      objective_result:
        assessmentOutcome === "completed_with_findings" || assessmentOutcome === "completed_no_findings"
          ? "met"
          : assessmentOutcome === "partial_budget_exhausted"
            ? "partial"
            : "unknown",
      assessment_outcome: assessmentOutcome,
      release_status: releaseStatus,
      verified_findings: verifiedFindings.length,
      unverified_leads: unverifiedLeads.length,
      elapsed_sec: elapsedSec,
    },
  });

  return result;
}
