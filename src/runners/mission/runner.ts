/**
 * 真实安全任务自主执行引擎（`src/runners/mission/runner.ts`）：
 * - 独立于评测平台与 Flag 语义，基于通用 `TaskSessionEngine` + `createStaticTargetAdapter` 执行单目标安全评估；
 * - 原生解锁全部四种内核编排模式：`team`（Collab V2 全能型 Lead + 热池 + `--fork`）、`lead`（活协作池）、
 *   `deep`（650k 单主控连续会话）与 `waves`（传统波次接力）；
 * - 严守三层安全边界：显式授权 `allowedHosts`（Fail-Closed）与 `deniedHosts`（Deny Overrides）仅从用户入参派生；
 * - 严守证据门禁与单一事实源：所有 `record_finding` 上报均经 `ChallengeStateStore.recordValidatedNode`
 *   校验并落盘至 Pinwhy 原生 `finding` / 降级 `hypothesis` 节点，未发现漏洞诚实报告 `completed_no_findings`。
 */
import fs from "node:fs";
import path from "node:path";
import { createStaticTargetAdapter } from "../../arenas/static.js";
import type { ReleaseStatus, TerminationReason } from "../../kernel/runtime/lifecycle.js";
import type { LocalLlmProxy } from "../../kernel/llm/llm_proxy.js";
import { OfflineEgressProxy } from "../../kernel/security/offline_guard.js";
import { appendRunEvent } from "../../kernel/observability/report.js";
import { ChallengeStateStore } from "../../kernel/state/state_store.js";
import { runTaskSession } from "../../kernel/runtime/task_session.js";
import type { Challenge, ProfileConfig, StrategyHooks } from "../../kernel/core/types.js";
import type { LogLevel } from "../../kernel/observability/ui.js";
import { buildMissionSystemPrompt, buildMissionTeamLeadSystemPrompt } from "../../strategy/mission_prompt.js";
import { formatDomainToolsForBriefing, probeToolCapabilities } from "../../strategy/preflight/capabilities.js";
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
  strategy?: Pick<
    StrategyHooks,
    "warmConclude" | "fallbackConclude" | "reason" | "runDeepSession" | "runTeamSession"
  >;
  piBinary?: string;
  externalAbortSignal?: AbortSignal;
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

  // 复用 ChallengeStateStore 的 Pinwhy 持久化与资产注册能力（flag_count=0：诚实声明非夺旗任务）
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
  // 靶机 Epoch 统一由 runTaskSession 通过 StaticTargetAdapter 注册一次，避免 Pass 1 启动即重复递增到 epoch=2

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

  const verifiedFindings: RecordedFinding[] = [];
  const unverifiedLeads: RecordedFinding[] = [];
  const recordedByKey = new Map<string, { item: RecordedFinding; inVerified: boolean }>();
  const CONFIDENCE_RANK: Record<FindingConfidence, number> = {
    suspected: 0,
    "static-confirmed": 1,
    confirmed: 2,
    reproduced: 3,
  };
  const SEVERITY_RANK: Record<FindingSeverity, number> = {
    info: 0,
    low: 1,
    medium: 2,
    high: 3,
    critical: 4,
  };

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

  const caps = probeToolCapabilities();
  const envParts = formatDomainToolsForBriefing(spec.domain, caps, {
    hasNetworkTargets: spec.targets.length > 0,
  });
  const briefing = [
    `Mission Goal: ${spec.goal}`,
    `Authorized Targets: ${spec.targets.length > 0 ? spec.targets.join(", ") : "(local repository audit only)"}`,
    `Explicit Allowed Hosts: ${spec.allowedHosts.length > 0 ? spec.allowedHosts.join(", ") : "(none — offline repo audit)"}`,
    ...(spec.deniedHosts.length > 0 ? [`Explicitly Denied Hosts (Deny Overrides): ${spec.deniedHosts.join(", ")}`] : []),
    ...(envParts.length > 0 ? [`Environment: ${envParts.join(" | ")}`] : []),
    ...(stagedRepoRel ? [`Read-Only Staged Codebase: ${stagedRepoRel} (inside ${store.roDir})`] : []),
    "Use record_finding(...) whenever you confirm a real vulnerability with first-hand evidence.",
  ].join("\n");

  const missionProfile: ProfileConfig = {
    ...deps.profile,
    singleFlagWebTimeoutSec: spec.budgetSec,
    singleFlagBinaryTimeoutSec: spec.budgetSec,
    totalBudgetSec: spec.budgetSec + 60,
    endgameGraceSec: 15,
    orchestration: spec.orchestration ?? deps.profile.orchestration,
  };
  const explicitDomainSop = spec.domain !== "general";
  const isOfflineMission = Boolean(envConstraints.blockPublicInternet);
  const missionSystemPrompt = buildMissionSystemPrompt(spec.domain, {
    injectDomainSop: explicitDomainSop,
    offline: isOfflineMission,
  });

  appendRunEvent(deps.runDir, {
    ts: startMs,
    level: "START",
    scope: spec.missionId,
    message: `mission start (${spec.domain})`,
    kind: "attempt_start",
    data: { pass: 1, mode: "mission", domain: spec.domain, targets: spec.targets.length },
  });

  let terminationReason: TerminationReason = "normal";
  let releaseStatus: ReleaseStatus = "not_started";
  let wavesExecuted = 0;
  let errorMessage: string | undefined;

  try {
    const session = await runTaskSession({
      challenge: storeSpec,
      adapter: createStaticTargetAdapter({ name: "mission", task: storeSpec, targets: spec.targets }),
      proxy: deps.proxy,
      profile: missionProfile,
      runsDir: deps.runDir,
      slotId: 1,
      pass: 1,
      mode: "mission",
      benchmarkStartMs: startMs,
      strategy: deps.strategy,
      piBinary: deps.piBinary,
      store,
      allowedHosts: spec.allowedHosts,
      extraForbiddenHosts: spec.deniedHosts,
      environmentConstraints: envConstraints,
      ...(offlineProxyPort ? { offlineProxyPort } : {}),
      domainOverride: spec.domain,
      systemPromptOverride: missionSystemPrompt,
      leadSystemPromptOverride: buildMissionTeamLeadSystemPrompt(spec.domain, {
        injectDomainSop: explicitDomainSop,
        offline: isOfflineMission,
      }),
      preflightOverride: {
        ready: true,
        domain: spec.domain,
        briefing,
        downloadedFiles: stagedRepoRel ? [stagedRepoRel] : [],
      },
      stage1PromptOverride: ({ workerId }) =>
        [
          `# Authorized Security Mission: ${spec.missionId}`,
          briefing,
          `Read-only inputs dir: ${store.roDir}${stagedRepoRel ? ` (staged repo at ${stagedRepoRel})` : ""}`,
          `Your isolated writable workspace: ${store.ensureWorkerDir(workerId)}`,
          "",
          "Methodically investigate the authorized scope, verify concrete security issues with first-hand evidence, and call record_finding(...) for each verified finding. If no vulnerability exists, summarize the verified surfaces honestly.",
        ].join("\n"),
      maxWavesOverride: spec.maxWaves,
      maxWaveWorkersOverride: spec.maxWaveWorkers,
      externalAbortSignal: deps.externalAbortSignal,
      log: (level, scope, msg) => emitLog(level, scope, msg),
      recordEvent: (level, scope, msg, kind, data) =>
        appendRunEvent(deps.runDir, { ts: Date.now(), level, scope, message: msg, kind, data }),
      onCustomAsset: async (payload, workerId, targetStore) => {
        if (payload.kind !== "finding" || typeof payload.title !== "string") {
          return { handled: false };
        }
        const title = payload.title.trim();
        const target = String(payload.target ?? "").trim();
        const dedupKey = `${title.toLowerCase()}::${target.toLowerCase()}`;
        const existing = recordedByKey.get(dedupKey);
        const severity = String(payload.severity ?? "medium") as FindingSeverity;
        const confidence = String(payload.confidence ?? "suspected") as FindingConfidence;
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
          confidence === "reproduced" || confidence === "confirmed" || confidence === "static-confirmed"
            ? "confirmed"
            : "open";
        // 若同 (title, target) 已被实证收录且新提交既未提升置信度也未提升严重度，直接幂等返回重复回执，避免污染图谱与统计
        if (
          existing?.inVerified &&
          (CONFIDENCE_RANK[confidence] ?? 0) <= (CONFIDENCE_RANK[existing.item.confidence] ?? 0) &&
          (SEVERITY_RANK[severity] ?? 0) <= (SEVERITY_RANK[existing.item.severity] ?? 0)
        ) {
          return {
            handled: true,
            result: {
              accepted: true,
              id: existing.item.id,
              downgraded: existing.item.downgraded,
              duplicate: true,
            },
          };
        }
        const res = targetStore.recordValidatedNode({
          type: "finding",
          title,
          detail,
          status: statusForGate,
          confidence,
          evidence_artifact: evidenceArtifact,
          ...(existing ? { to: existing.item.id, relation: "derived-from" } : {}),
          author: workerId,
        });
        const nodeId = res.node.id;
        const effectiveConfidence: FindingConfidence = res.downgraded ? "suspected" : confidence;
        const isNowVerified = !res.downgraded && effectiveConfidence !== "suspected";

        if (existing) {
          const prevRank = CONFIDENCE_RANK[existing.item.confidence] ?? 0;
          const nextRank = CONFIDENCE_RANK[effectiveConfidence] ?? 0;
          const prevSevRank = SEVERITY_RANK[existing.item.severity] ?? 0;
          const nextSevRank = SEVERITY_RANK[severity] ?? 0;
          const promotesToVerified = !existing.inVerified && isNowVerified;
          const upgradesVerified =
            existing.inVerified && isNowVerified && (nextRank > prevRank || nextSevRank > prevSevRank);

          if (!promotesToVerified && !upgradesVerified) {
            return {
              handled: true,
              result: {
                accepted: true,
                id: existing.item.id,
                downgraded: existing.item.downgraded,
                duplicate: true,
              },
            };
          }

          // 幂等升级：若先前是 suspected 或降级线索，将其从 unverifiedLeads 晋升至 verifiedFindings，严禁静默吞掉真漏洞
          if (promotesToVerified) {
            const leadIdx = unverifiedLeads.indexOf(existing.item);
            if (leadIdx !== -1) unverifiedLeads.splice(leadIdx, 1);
            existing.inVerified = true;
            verifiedFindings.push(existing.item);
          }
          existing.item.id = nodeId;
          existing.item.severity = nextSevRank >= prevSevRank ? severity : existing.item.severity;
          existing.item.confidence = effectiveConfidence;
          if (summary) existing.item.summary = summary;
          if (reproduction) existing.item.reproduction = reproduction;
          if (evidenceArtifact) existing.item.evidence_artifact = evidenceArtifact;
          existing.item.downgraded = false;
          existing.item.downgradedReason = undefined;
          existing.item.source = workerId;
          existing.item.ts = Date.now();

          emitLog(
            "DONE",
            spec.missionId,
            `[FINDING UPGRADED ${nodeId}] [${existing.item.severity.toUpperCase()} / ${effectiveConfidence}] ${title} @ ${target}`,
          );
          return {
            handled: true,
            result: { accepted: true, id: nodeId, downgraded: false, upgraded: true, verifiedCount: verifiedFindings.length },
            poolEvent: {
              kind: "finding_recorded",
              summary: `[${existing.item.severity.toUpperCase()}] ${title} @ ${target}`,
            },
          };
        }

        const item: RecordedFinding = {
          id: nodeId,
          title,
          severity,
          confidence: effectiveConfidence,
          target,
          summary,
          reproduction,
          evidence_artifact: evidenceArtifact,
          downgraded: res.downgraded,
          downgradedReason: res.downgraded ? (res.downgradedReason ?? "missing valid evidence_artifact") : undefined,
          source: workerId,
          ts: Date.now(),
        };
        recordedByKey.set(dedupKey, { item, inVerified: isNowVerified });
        if (!isNowVerified) {
          unverifiedLeads.push(item);
          return {
            handled: true,
            result: { accepted: true, id: nodeId, downgraded: res.downgraded },
          };
        }
        verifiedFindings.push(item);
        emitLog("DONE", spec.missionId, `[FINDING ${nodeId}] [${severity.toUpperCase()}] ${title} @ ${target}`);
        return {
          handled: true,
          result: { accepted: true, id: nodeId, downgraded: false, verifiedCount: verifiedFindings.length },
          poolEvent: {
            kind: "finding_recorded",
            summary: `[${severity.toUpperCase()}] ${title} @ ${target}`,
          },
        };
      },
    });

    terminationReason = session.terminationReason;
    releaseStatus = session.releaseStatus;
    wavesExecuted = session.wavesExecuted;
    if (session.workerErrors.length > 0) {
      errorMessage = session.workerErrors.join("; ");
    }
  } catch (err) {
    terminationReason = "error";
    releaseStatus = "confirmed";
    errorMessage = err instanceof Error ? err.message : String(err);
    emitLog("ERROR", spec.missionId, `Mission error: ${errorMessage}`);
  } finally {
    await offlineGuard?.stop().catch(() => undefined);
  }

  const elapsedSec = Math.max(0, Math.round((Date.now() - startMs) / 1000));
  const usage = deps.proxy.getChallengeUsage(spec.missionId);
  const assets = store.getAssets();

  const assessmentOutcome: MissionAssessmentOutcome =
    terminationReason === "error"
      ? "error"
      : terminationReason === "cancelled"
        ? "cancelled"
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
    level: terminationReason === "error" ? "ERROR" : terminationReason === "cancelled" ? "WARN" : "DONE",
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
          : assessmentOutcome === "partial_budget_exhausted" ||
              (assessmentOutcome === "cancelled" && verifiedFindings.length > 0)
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
