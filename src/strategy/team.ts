/**
 * Collab V2 全能型 Pi Lead 协作编排器（`--orchestration team`）：
 * - Lead 本身是一个长寿命全能力 `PiRpcWorker`（直持 bash/read/write/pty/codemode/submit_flag + 650k/1M 上下文 + `team-collab.ts`）；
 * - 简单/单链深度任务可直接亲手推进（零传话税）；多面/多假设任务随时 `team_spawn` 或 `team_fork(source="self")` 原地分叉热队友，
 *   通过 `mailbox.jsonl` 双向通信与热 `idle` 态原地复用，兼顾深度、吞吐与 KV-Cache 效率；
 * - 若 Lead 停下时后台仍有 `running` 队友，自动等待下一批事件并原地唤醒同一热 Lead 会话继续决策；
 * - Pass 2 执行纯净视角重置（仅挂载客观环境、已验基建与已收 Flag 账本，不灌入 Pass 1 未验证叙事）。
 */
import fs from "node:fs";
import path from "node:path";
import {
  formatRelayTeamRosterBlock,
  type CollabMemberSnapshot,
  type StalledMemberInfo,
} from "../kernel/collab/collab_context.js";
import type { WaitEventsResponse } from "../kernel/collab/collab_ipc.js";
import { CollabRuntime } from "../kernel/collab/collab_runtime.js";
import type { CollabTaskRecord } from "../kernel/collab/collab_tasks.js";
import {
  buildChallengeFileIndex,
  collectObjectivePassArtifacts,
  exportWorkerTraceArtifact,
  writeLeadHandoffArtifact,
} from "../kernel/state/evidence_index.js";
import { ingestCriticExhaustedToPinwhy } from "../kernel/state/live_memory.js";
import { projectActivePinwhy } from "../kernel/state/pinwhy_projection.js";
import { listSharedPtySessions } from "../kernel/runtime/pty_tool.js";
import { canonicalizePriorEpochText } from "../kernel/state/snapshot_renderer.js";
import type { ChallengeStateStore } from "../kernel/state/state_store.js";
import {
  extractFruitGuardReason,
  isAnnouncedNextStep,
  isFruitGuardAbortMessage,
} from "../kernel/llm/stream_guards.js";
import type { Challenge, PreflightResult, TeamSessionContext, TeamSessionResult } from "../kernel/core/types.js";
import { atomicWriteFileSync, isFlagGoalComplete } from "../kernel/core/utils.js";
import { formatCriticTeamSyncNotice } from "./critic.js";
import { buildTeamLeadSystemPrompt } from "./pacing.js";

const MAX_LEAD_SEGMENTS = 3;
const LEAD_MAX_TURNS = 240;
/** 真实事件/卡死/收尾的反应式自动唤醒上限（健康长跑的心跳空切片不计入该额度） */
const MAX_AUTO_WAKE_CYCLES = 64;
const DEFAULT_AUTO_WAKE_POLL_SLICE_SEC = 60;
const DEFAULT_AUTO_WAKE_STALL_THRESHOLD_MS = 300_000;
const BUDGET_WRAP_UP_WINDOW_MS = 90_000;
const MIN_REMAINING_START_MS = 30_000;
const MIN_REMAINING_RELAY_MS = 60_000;
/** Trigger B 异步语义体检 Critic 的纯物理节律默认值（每 Pass 最多 2 次，二次须再过完整节律与冷却窗；是否打扰 Lead 由 Critic 语义 verdict 决定） */
const DEFAULT_CRITIC_STAGNATION_TURNS = 28;
const DEFAULT_CRITIC_MIN_ELAPSED_MS = 8 * 60_000;
const DEFAULT_CRITIC_MIN_REMAINING_MS = 5 * 60_000;
const MAX_STAGNATION_CRITICS_PER_PASS = 2;

/**
 * 拼装 Lead 尾部 `[Budget: ...]` 团队状态（纯客观遥测，零 Prefix Cache 破坏）：
 * 不再基于固定轮数或正则里程碑每轮刷屏催促分兵；何时分兵由 Lead 自主决定，盲区体检由稀疏 Critic 语义静默门控。
 */
export function formatLeadBudgetSuffix(opts: {
  active: number;
  warm: number;
  maxActiveWorkers: number;
}): string {
  const idle = Math.max(0, opts.warm - opts.active);
  return `Team: ${opts.active} active, ${idle} idle (cap ${opts.maxActiveWorkers})`;
}

export interface TeamLeadPromptOptions {
  challenge: Challenge;
  challengeDir: string;
  store: ChallengeStateStore;
  preflight: PreflightResult;
  workerDir: string;
  pass: 1 | 2;
  segment: number;
  maxActiveWorkers: number;
  maxWarmWorkers: number;
  isContextResetRelay: boolean;
  previousArtifactPath?: string;
  /** 可选：Trigger A 独立稀疏 Critic 产出的非强制软引导建议卡（仅 Pass 2 首段注入） */
  criticBrief?: string;
  /** Lead 上下文接力换段时注入当前仍在池中的队友与任务板快照，防止换段丢失在途协作状态 */
  liveMembers?: CollabMemberSnapshot[];
  sharedTasks?: CollabTaskRecord[];
}

/**
 * 组装全能型 Pi Lead 的初始提示词（单一事实源原则：静态行为与协作规约仅存于 System Prompt，此处仅承载客观任务上下文）：
 * - Pass 1 首段：客观预检简报 + 工作区文件索引；
 * - Pass 2 首段：纯净视角重置，刻意剥离 Pass 1 主观假设与死胡同叙事，仅提供客观已验账本、当前 Epoch 基建与可选 `artifacts/` 指针；
 * - 650k 上下文接力段：挂载精炼已确认事实快照、在途队友池/任务板与上一段轨迹指针实现无损续航。
 */
export function buildTeamLeadInitialPrompt(opts: TeamLeadPromptOptions): {
  prompt: string;
  isolatePeerWorkers: boolean;
} {
  const {
    challenge: ch,
    challengeDir,
    store,
    preflight,
    workerDir,
    pass,
    segment,
    maxActiveWorkers,
    maxWarmWorkers,
    isContextResetRelay,
    previousArtifactPath,
  } = opts;
  const acceptedCount = store.acceptedFlagCount();
  const isOpenAssessment = ch.flag_count <= 0;
  const isCleanReset = pass >= 2 && segment === 0;
  const fileIndex = buildChallengeFileIndex(challengeDir, {
    excludeInternalLogs: true,
    workerView: { workerDir },
    ...(isCleanReset ? { cleanResetPass: pass } : {}),
  });

  const lines: string[] = [
    isOpenAssessment
      ? `Mission: ${ch.unique_code} — ${ch.name} (open security assessment)`
      : `Challenge: ${ch.unique_code} — ${ch.name} (${acceptedCount}/${ch.flag_count} flags accepted)`,
    `Role: Full-Capability Team Lead (Pass ${pass}, Segment ${segment + 1}/${MAX_LEAD_SEGMENTS})`,
    `Read-only shared files: ${store.roDir}`,
    `Your isolated writable workspace: ${workerDir}`,
    `Active targets: ${store.getActiveTargets().join(", ") || "(see preflight briefing)"}`,
    `Team Pool Capacity: max_running=${maxActiveWorkers} | max_warm(running+idle)=${maxWarmWorkers}`,
    "",
    "## Preflight Briefing",
    preflight.briefing,
  ];

  const acceptedFlags = store
    .getAssets()
    .flags.filter((f) => f.status === "accepted")
    .map((f) => f.flag_value);
  if (acceptedFlags.length > 0) {
    lines.push(
      "",
      `## Already Accepted Flags (${acceptedFlags.length}/${ch.flag_count})`,
      ...acceptedFlags.map((f) => `- ${f}`),
    );
  }

  const assets = store.getAssets();
  const curEpoch = assets.instance_epoch;
  const validCreds = assets.credentials.filter((c) => c.epoch === curEpoch).slice(-6);
  const activePivots = (assets.pivots ?? []).filter((p) => p.epoch === curEpoch).slice(-6);
  const sharedPtys = listSharedPtySessions(ch.unique_code).slice(0, 6);
  if (validCreds.length > 0 || activePivots.length > 0 || sharedPtys.length > 0) {
    lines.push("", "## Verified Objective Infrastructure (Current Epoch)");
    for (const c of validCreds) {
      lines.push(`- Cred [${c.kind}]: principal=${c.principal} secret=${c.secret.slice(0, 80)} scope=${c.scope}`);
    }
    for (const p of activePivots) {
      lines.push(`- Pivot ${p.host} (${p.access}${p.via ? `, via=${p.via}` : ""}${p.pty_session ? `, pty=${p.pty_session}` : ""})`);
    }
    if (sharedPtys.length > 0) {
      lines.push(`- Live shared PTY sessions (pty scope='shared'): ${sharedPtys.map((s) => s.name).join(", ")}`);
    }
  }

  if (isContextResetRelay) {
    const relayTeamBlock = formatRelayTeamRosterBlock(opts.liveMembers ?? [], opts.sharedTasks ?? []);
    lines.push(
      "",
      "## Context Window Relay Snapshot",
      "Your previous Lead segment reached the context ceiling and handed off cleanly.",
      ...(previousArtifactPath ? [`Previous segment raw trace pointer: ${previousArtifactPath}`] : []),
      "",
      store.renderCompactSnapshot(4500),
      ...(relayTeamBlock
        ? [
            "",
            relayTeamBlock,
            "",
            "Live/idle teammates listed above remain alive in your warm pool—do NOT re-spawn duplicates; inspect their reports or follow up via `team_message`.",
          ]
        : []),
      "",
      "Continue directly from verified facts and artifacts above without repeating completed baseline steps.",
    );
  } else if (isCleanReset) {
    // 有差别继承 + 反锚定按需交接（ADR-0016 / ADR-0018）：
    // - 默认仅内联客观已验事实、有效凭据、确认死胡同与可复用文件路径索引（<=10 条，绝不内联 4KB Pass 1 失败长叙事）；
    // - 磁盘上的 Pass 1 产物与 `artifacts/lead_handoff.md` 保留可读指针（不再正则撕毁路径），并同步对旧 Epoch 容器 IP 做规范化改写。
    lines.push(
      "",
      "## Clean Fresh-Perspective Reset (Pass 2)",
      "Pass 1 did not capture all required flags. Unverified Pass 1 hypotheses and subjective narratives are intentionally omitted from this initial prompt so you are not anchored to a dead end.",
      "Verified facts, valid credentials, objective infrastructure, and confirmed dead-ends from Pass 1 are preserved below — do not waste budget re-learning them.",
      `Analyze the target and ${store.roDir} independently from first principles. Pass 1 workspace scripts/artifacts remain readable on disk if you choose to inspect or reuse them (write ONLY inside your own workspace), but remember Pass 1 failed to solve — verify any reused script, offset, or assumption before trusting it.`,
    );

    // 统一经单一只读投影 projectActivePinwhy() 消费当前仍成立的事实、未解阻塞与带范围死路（零 superseded/已解僵尸/元噪声）
    const activeView = projectActivePinwhy(challengeDir);
    const openBlockers = activeView.blockers.slice(0, 4);
    if (openBlockers.length > 0) {
      lines.push("", "## Open Blocking Anomalies Preserved from Pass 1 (Unresolved)");
      for (const b of openBlockers) {
        const rawLine = `- [${b.id}] ${String(b.title ?? "").slice(0, 180)}${b.detail ? ` — ${String(b.detail).slice(0, 320)}` : ""}`;
        lines.push(canonicalizePriorEpochText(rawLine, assets));
      }
    }
    const verifiedFacts = activeView.facts.slice(0, 12);
    if (verifiedFacts.length > 0) {
      lines.push("", "## Verified Facts Preserved from Pass 1 (Confirmed — Do Not Re-Verify)");
      if ((assets.instance_epoch ?? 1) > 1) {
        lines.push(
          "- Note: Container restarted on Pass 2 (new epoch); prior-epoch target IPs below have been canonicalized to current targets, and passwords/sessions mutated during Pass 1 may require re-applying the proven exploit/auth mechanism.",
        );
      }
      for (const f of verifiedFacts) {
        const rawLine = `- [${f.id}] ${String(f.title ?? "").slice(0, 180)}${f.detail ? ` — ${String(f.detail).slice(0, 500)}` : ""}`;
        lines.push(canonicalizePriorEpochText(rawLine, assets));
      }
    }
    const deadEnds = activeView.deadEnds.slice(0, 12);
    if (deadEnds.length > 0) {
      lines.push("", "## Confirmed Dead Ends (Do NOT Repeat)");
      for (const d of deadEnds) {
        const scope = String(d.excluded_scope ?? "").trim();
        const rawLine = `- [${d.id}] ${String(d.title ?? "").slice(0, 180)}${scope ? ` [scope=${scope.slice(0, 120)}]` : ""}${d.detail ? ` — ${String(d.detail).slice(0, 500)}` : ""}`;
        lines.push(canonicalizePriorEpochText(rawLine, assets));
      }
    }

    const toWorkerRel = (relFromChallenge: string): string =>
      path.relative(workerDir, path.join(challengeDir, relFromChallenge)).split(path.sep).join("/");

    const reusableArtifacts = collectObjectivePassArtifacts({
      challengeDir,
      workersDir: store.workersDir,
      artifactRefs: store.getArtifactRefs(),
      excludeWorkerDir: workerDir,
      limit: 10,
    });
    if (reusableArtifacts.length > 0) {
      lines.push("", "## Reusable Pass 1 Artifacts & Scripts (Optional Read-Only — Verify Before Trusting)");
      for (const item of reusableArtifacts) {
        const notePart = item.note ? ` — ${canonicalizePriorEpochText(item.note, assets)}` : "";
        lines.push(`- \`${toWorkerRel(item.relPath)}\` (${item.meta})${notePart}`);
      }
    }

    try {
      const handoffPath = path.join(store.artifactsDir, "lead_handoff.md");
      if (fs.existsSync(handoffPath)) {
        const rawOnDisk = fs.readFileSync(handoffPath, "utf-8");
        // 若 Pass 2 重开容器进入新 Epoch，原地规范化交接卡中的旧容器 IP（保留所有真实文件 ref 指针），确保按需 read 零旧 IP 污染
        if ((assets.instance_epoch ?? 1) > 1 && rawOnDisk.trim()) {
          const canonicalized = canonicalizePriorEpochText(rawOnDisk, assets);
          if (canonicalized !== rawOnDisk) {
            atomicWriteFileSync(handoffPath, canonicalized);
          }
        }
        const handoffRel = toWorkerRel("artifacts/lead_handoff.md");
        const handoffLines = rawOnDisk ? rawOnDisk.split("\n").length : 0;
        const handoffKb = (Buffer.byteLength(rawOnDisk, "utf-8") / 1024).toFixed(1);
        lines.push(
          "",
          "## Prior Pass Lead Handoff (Optional On-Demand Reference — Do NOT Anchor Primary Plan)",
          `- Full Pass 1 worker receipts, artifact pointers, and tested frontier are archived at \`${handoffRel}\` (${handoffKb}KB, ${handoffLines}L).`,
          "- Read it on demand ONLY if you want to check already-exhausted avenues; form your own primary strategy from first principles.",
        );
      }
    } catch {
      // 交接卡不可读不阻断 Pass 2 启动
    }
    if (opts.criticBrief?.trim()) {
      lines.push(
        "",
        "## Optional Independent Critic Brief (Advisory — Lead Retains Full Autonomy)",
        canonicalizePriorEpochText(opts.criticBrief.trim(), assets),
      );
    }
  }

  // 团队协作行为规约已由静态 System Prompt `<collaboration>` 单处承载，此处不再重复灌入 ~350 tokens 规则段
  lines.push(
    "",
    fileIndex,
    "",
    isOpenAssessment
      ? "Begin the authorized security assessment from the targets and files above."
      : "Begin investigation from the targets and files above.",
  );

  return { prompt: lines.join("\n"), isolatePeerWorkers: isCleanReset };
}

/**
 * 执行 Collab V2 团队协作会话（`--orchestration team`）。
 */
export async function runTeamOrchestrator(ctx: TeamSessionContext): Promise<TeamSessionResult> {
  const { challenge: ch, challengeDir, store, preflight, slotId, pass } = ctx;
  const isFlagMode = ch.flag_count > 0;
  const allFlagsCaptured = () => isFlagGoalComplete(store.acceptedFlagCount(), ch.flag_count);
  const leadSystemPrompt =
    ctx.leadSystemPromptOverride ?? buildTeamLeadSystemPrompt(preflight.domain, { offline: ctx.offline });
  const runtime = new CollabRuntime({
    challenge: ch,
    challengeDir,
    store,
    preflight,
    slotId,
    pass,
    maxActiveWorkers: ctx.maxActiveWorkers,
    maxWarmWorkers: ctx.maxWarmWorkers,
    pass2ForceSniper: ctx.pass2ForceSniper,
    leadSystemPrompt,
    externalAbortSignal: ctx.externalAbortSignal,
    getDeadlineMs: ctx.getDeadlineMs,
    getWorkerContextTokens: ctx.getWorkerContextTokens,
    resetWorkerMaskState: ctx.resetWorkerMaskState,
    spawnWorker: (wid, wOpts) => ctx.spawnWorker(wid, wOpts),
    cleanupWorker: (w) => ctx.cleanupWorker(w),
    onWorkerErrorTag: ctx.onWorkerErrorTag,
    onCollabEventLog: (action, data) => {
      ctx.recordEvent("INFO", ch.unique_code, `team:${action}`, "team", { pass, action, ...data });
    },
  });

  let recordedFindingsCount = 0;
  ctx.bindRuntimeHooks?.({
    onExternalEvent: (kind, summary, workerId) => {
      if (kind === "finding_recorded") recordedFindingsCount += 1;
      runtime.notifyExternalEvent(kind, summary, workerId);
    },
  });

  let exitReason = "completed";
  let lastArtifactPath: string | undefined;
  let lastSegmentHitCtxReset = false;
  const passStartMs = Date.now();
  const passAbortController = new AbortController();
  const onOuterAbort = () => passAbortController.abort();
  if (ctx.externalAbortSignal?.aborted) {
    passAbortController.abort();
  } else {
    ctx.externalAbortSignal?.addEventListener("abort", onOuterAbort, { once: true });
  }
  const pendingLeadTeamSyncNotices: string[] = [];
  let stagnationCriticCount = 0;
  let stagnationCriticInFlight = false;
  let lastStagnationCriticAtMs = 0;
  const criticMinTurns = Math.max(1, ctx.criticStagnationTurns ?? DEFAULT_CRITIC_STAGNATION_TURNS);
  const criticMinElapsedMs = Math.max(0, ctx.criticStagnationMinElapsedMs ?? DEFAULT_CRITIC_MIN_ELAPSED_MS);
  const criticMinRemainingMs = Math.max(0, ctx.criticStagnationMinRemainingMs ?? DEFAULT_CRITIC_MIN_REMAINING_MS);

  try {
    for (let seg = 0; seg < MAX_LEAD_SEGMENTS; seg++) {
      if (ctx.externalAbortSignal?.aborted) {
        exitReason = "cancelled";
        break;
      }
      if (allFlagsCaptured()) {
        exitReason = "solved";
        break;
      }
      if (ctx.getDeadlineMs() - Date.now() <= MIN_REMAINING_START_MS) {
        exitReason = "timeout";
        break;
      }

      // Trigger A：Pass 1 -> Pass 2 切入前短暂触发独立稀疏 Critic（硬超时 + Fail-Open，绝不阻断 Pass 2 启动）
      let pass2CriticBrief: string | undefined;
      if (
        pass === 2 &&
        seg === 0 &&
        ctx.runSparseCritic &&
        !allFlagsCaptured() &&
        !passAbortController.signal.aborted &&
        ctx.getDeadlineMs() - Date.now() > MIN_REMAINING_RELAY_MS
      ) {
        ctx.onUiPhase("Critic (P2)", "anti-anchoring brief");
        try {
          const cRes = await ctx.runSparseCritic({
            trigger: "pass2_handoff",
            pass,
            signal: passAbortController.signal,
          });
          if (cRes.ok && cRes.briefMarkdown) {
            pass2CriticBrief = cRes.briefMarkdown;
            if (cRes.exhaustedPaths?.length) {
              ingestCriticExhaustedToPinwhy(store, cRes.exhaustedPaths, cRes.filesInspected);
            }
            try {
              fs.mkdirSync(store.artifactsDir, { recursive: true });
              atomicWriteFileSync(path.join(store.artifactsDir, "critic_brief_p2.md"), `${pass2CriticBrief}\n`);
            } catch {
              // Ignore archival failure
            }
            ctx.recordEvent("INFO", ch.unique_code, "team:critic_brief", "team", {
              pass,
              action: "critic_brief",
              trigger: "pass2_handoff",
              ok: true,
              chars: pass2CriticBrief.length,
              duration_ms: cRes.durationMs,
              files_inspected: cRes.filesInspected.length,
            });
            ctx.log(
              "INFO",
              ch.unique_code,
              `[TEAM][CRITIC] Pass 2 advisory brief ready (${pass2CriticBrief.length} chars, ${Math.round(cRes.durationMs / 1000)}s)`,
            );
          } else {
            ctx.recordEvent("INFO", ch.unique_code, "team:critic_brief", "team", {
              pass,
              action: "critic_brief",
              trigger: "pass2_handoff",
              ok: false,
              reason: cRes.reason ?? "empty",
              duration_ms: cRes.durationMs,
            });
          }
        } catch (err) {
          ctx.recordEvent("WARN", ch.unique_code, "team:critic_brief", "team", {
            pass,
            action: "critic_brief",
            trigger: "pass2_handoff",
            ok: false,
            reason: err instanceof Error ? err.message.slice(0, 120) : "error",
          });
        }
      }

      ctx.consumeContextResetFlag();
      const leadId = seg === 0 ? `s${slotId}-p${pass}-lead` : `s${slotId}-p${pass}-lead-${seg + 1}`;
      const leadDir = store.ensureWorkerDir(leadId);
      const leadSessionDir = path.join(leadDir, ".pi-sessions");
      fs.mkdirSync(leadSessionDir, { recursive: true });

      const isRelay = seg > 0 && lastSegmentHitCtxReset;
      const { prompt, isolatePeerWorkers } = buildTeamLeadInitialPrompt({
        challenge: ch,
        challengeDir,
        store,
        preflight,
        workerDir: leadDir,
        pass,
        segment: seg,
        maxActiveWorkers: runtime.maxActiveWorkers,
        maxWarmWorkers: runtime.maxWarmWorkers,
        isContextResetRelay: isRelay,
        previousArtifactPath: lastArtifactPath,
        ...(pass2CriticBrief ? { criticBrief: pass2CriticBrief } : {}),
        ...(isRelay
          ? { liveMembers: runtime.listMemberSnapshots(), sharedTasks: runtime.taskBoard.listTasks() }
          : {}),
      });

      ctx.onUiPhase(pass === 2 ? "Team (P2)" : "Team (P1)", seg === 0 ? "full-cap lead" : `ctx-reset relay #${seg + 1}`);
      ctx.log("INFO", ch.unique_code, `[TEAM] starting full-capability Lead ${leadId}`);

      const leadRole: "executor" | "sniper" =
        ctx.teamLeadTier === "sniper" || (pass === 2 && ctx.pass2ForceSniper) ? "sniper" : "executor";
      let leadToolTicks = 0;
      let lastOutcomeTick = 0;
      let lastStagnationCriticTick = 0;
      const leadEscalationRef: {
        trigger:
          | ((reason: "critic_needs_second_opinion" | "manual_lead") => Promise<boolean>)
          | null;
      } = { trigger: null };
      // 纯客观成果节律基线：仅响应外部验收 Flag 或 Agent 显式登记的 verified finding，不再依赖脆弱的正则里程碑
      let lastOutcomeMark = store.acceptedFlagCount() + recordedFindingsCount;
      const leadWorker = await ctx.spawnWorker(leadId, {
        role: leadRole,
        maxTurns: LEAD_MAX_TURNS,
        isolatePeerWorkers,
        sessionDir: leadSessionDir,
        collabRole: "lead",
        collabMode: "team",
        hasExternalWake: () => runtime.hasPendingLeadUpdates() || pendingLeadTeamSyncNotices.length > 0,
        systemPromptOverride: leadSystemPrompt,
        onBindEscalation: (fn) => { leadEscalationRef.trigger = fn; },
        getExtraTeamSync: () => pendingLeadTeamSyncNotices.splice(0),
        getCompactionTeamContext: () =>
          formatRelayTeamRosterBlock(runtime.listMemberSnapshots(), runtime.taskBoard.listTasks()),
        getBudgetSuffix: () => {
          leadToolTicks += 1;
          const outcomeMark = store.acceptedFlagCount() + recordedFindingsCount;
          if (outcomeMark > lastOutcomeMark) {
            lastOutcomeMark = outcomeMark;
            lastOutcomeTick = leadToolTicks;
          }
          const turnsSinceAnchor = leadToolTicks - Math.max(lastOutcomeTick, lastStagnationCriticTick);
          const nowMs = Date.now();
          const elapsedMs = nowMs - passStartMs;
          const elapsedSinceAnchorMs = stagnationCriticCount === 0 ? elapsedMs : nowMs - lastStagnationCriticAtMs;
          const remainingMs = Math.max(0, ctx.getDeadlineMs() - nowMs);
          const s = runtime.getStats();

          // Trigger B：单 Pass 内达到物理工作量节律（轮次 + 耗时冷却 + 剩余时间）时后台异步派发只读 Critic 做语义体检；
          // 支持长程难题至多 2 轮独立体检（第 2 轮须再经完整轮次与耗时冷却窗，且自动消费前序沉淀到 Pinwhy 的已排死路）。
          if (
            !stagnationCriticInFlight &&
            stagnationCriticCount < MAX_STAGNATION_CRITICS_PER_PASS &&
            ctx.runSparseCritic &&
            turnsSinceAnchor >= criticMinTurns &&
            elapsedSinceAnchorMs >= criticMinElapsedMs &&
            remainingMs > criticMinRemainingMs &&
            !allFlagsCaptured() &&
            !passAbortController.signal.aborted
          ) {
            stagnationCriticInFlight = true;
            stagnationCriticCount += 1;
            const criticRunSeq = stagnationCriticCount;
            lastStagnationCriticTick = leadToolTicks;
            lastStagnationCriticAtMs = nowMs;
            const memberBrief = runtime
              .listMemberSnapshots()
              .slice(-6)
              .map((m) => `- ${m.worker_id} [${m.status}, ${m.turns}t] ${m.title}${m.last_report_preview ? `: ${m.last_report_preview.slice(0, 120)}` : ""}`)
              .join("\n");
            const recentSummary = [
              `Check-in #${criticRunSeq}/${MAX_STAGNATION_CRITICS_PER_PASS} — Lead ${leadId}: ${turnsSinceAnchor} tool turns elapsed since last checkpoint/output (${Math.round(elapsedMs / 1000)}s total elapsed, ${Math.round(remainingMs / 1000)}s remaining).`,
              `Team stats: spawns=${s.spawns}, forks=${s.forks}, active=${s.active}, warm=${s.warm}.`,
              ...(memberBrief ? ["Recent teammates:", memberBrief] : []),
            ].join("\n");

            void ctx
              .runSparseCritic({
                trigger: "stagnation",
                pass,
                recentSummary,
                signal: passAbortController.signal,
              })
              .then((cRes) => {
                if (passAbortController.signal.aborted || allFlagsCaptured()) return;
                if (cRes.ok && cRes.exhaustedPaths?.length) {
                  ingestCriticExhaustedToPinwhy(store, cRes.exhaustedPaths, cRes.filesInspected);
                }
                if (cRes.ok && cRes.verdict === "on_track" && !cRes.briefMarkdown) {
                  // 语义判定 Lead 正在稳步推进：静默放行，不写建议卡、不打扰 Lead
                  ctx.recordEvent("INFO", ch.unique_code, "team:critic_brief", "team", {
                    pass,
                    action: "critic_brief",
                    trigger: "stagnation",
                    check_in: criticRunSeq,
                    ok: true,
                    verdict: "on_track",
                    injected: false,
                    duration_ms: cRes.durationMs,
                    files_inspected: cRes.filesInspected.length,
                  });
                } else if (cRes.ok && cRes.briefMarkdown) {
                  let relArtifact: string | undefined;
                  try {
                    fs.mkdirSync(store.artifactsDir, { recursive: true });
                    const fileName =
                      criticRunSeq === 1
                        ? `critic_brief_p${pass}_stagnation.md`
                        : `critic_brief_p${pass}_stagnation_${criticRunSeq}.md`;
                    atomicWriteFileSync(path.join(store.artifactsDir, fileName), `${cRes.briefMarkdown}\n`);
                    relArtifact = `artifacts/${fileName}`;
                  } catch {
                    // Ignore archival failure
                  }
                  pendingLeadTeamSyncNotices.push(formatCriticTeamSyncNotice(cRes.briefMarkdown, relArtifact));
                  // 稀疏 Critic 语义判定需要第二视角破局时，在原 Lead 会话原地授予有界强模型/深思考窗口（不启新进程、不丢上下文）
                  if (leadEscalationRef.trigger && !passAbortController.signal.aborted && !allFlagsCaptured()) {
                    void leadEscalationRef.trigger("critic_needs_second_opinion");
                  }
                  ctx.recordEvent("INFO", ch.unique_code, "team:critic_brief", "team", {
                    pass,
                    action: "critic_brief",
                    trigger: "stagnation",
                    check_in: criticRunSeq,
                    ok: true,
                    verdict: cRes.verdict ?? "needs_second_opinion",
                    injected: true,
                    chars: cRes.briefMarkdown.length,
                    duration_ms: cRes.durationMs,
                    files_inspected: cRes.filesInspected.length,
                  });
                  ctx.log(
                    "INFO",
                    ch.unique_code,
                    `[TEAM][CRITIC] Async advisory #${criticRunSeq} queued for Lead (${cRes.briefMarkdown.length} chars)`,
                  );
                } else {
                  ctx.recordEvent("INFO", ch.unique_code, "team:critic_brief", "team", {
                    pass,
                    action: "critic_brief",
                    trigger: "stagnation",
                    check_in: criticRunSeq,
                    ok: false,
                    reason: cRes.reason ?? "empty",
                    duration_ms: cRes.durationMs,
                  });
                }
              })
              .catch(() => undefined)
              .finally(() => {
                stagnationCriticInFlight = false;
              });
          }

          return formatLeadBudgetSuffix({
            active: s.active,
            warm: s.warm,
            maxActiveWorkers: runtime.maxActiveWorkers,
          });
        },
        onCollab: (subPath, body) => runtime.handleInternalRequest("lead", subPath, body),
      });
      runtime.attachLeadWorker(leadWorker);

      try {
        let nextMessage: string | null = prompt;
        let autoWakeCount = 0;
        let announcedContinues = 0;
        let guardAbortContinues = 0;
        let partialLengthContinues = 0;
        let zeroThinkingContinues = 0;
        let forceSegmentRelay = false;
        let relayTriggerLabel = "";
        let leadTurnError: string | undefined;
        let wrapUpWakeSent = false;
        const lastStallAlertAtByWorker = new Map<string, number>();
        const pollSliceMs = Math.max(
          50,
          Math.min(120_000, Math.round((ctx.autoWakePollSliceSec ?? DEFAULT_AUTO_WAKE_POLL_SLICE_SEC) * 1000)),
        );
        const stallThresholdMs = Math.max(50, ctx.autoWakeStallThresholdMs ?? DEFAULT_AUTO_WAKE_STALL_THRESHOLD_MS);

        while (nextMessage !== null) {
          const remMs = Math.max(15_000, ctx.getDeadlineMs() - Date.now() - 8_000);
          if (remMs <= 15_000 || allFlagsCaptured() || ctx.externalAbortSignal?.aborted) break;

          const msgToSend = nextMessage;
          nextMessage = null;

          try {
            // 传入动态截止时间回调而非静态毫秒数：兼容宿主机休眠时钟补偿与多旗外部验收顺延
            await leadWorker.promptAndWait(msgToSend, () => ctx.getDeadlineMs() - 8_000);
          } catch (err) {
            const isBudgetExpiry = ctx.getDeadlineMs() - Date.now() <= 20_000;
            const errText = err instanceof Error ? err.message : String(err);
            if (!isBudgetExpiry && !allFlagsCaptured() && !ctx.externalAbortSignal?.aborted) {
              ctx.onWorkerErrorTag();
              leadTurnError = `team_lead(${leadId}): ${errText}`;
            }
            if (leadWorker.isRunning()) await leadWorker.abort().catch(() => undefined);
            // 执行中断与随后的 Conclude 独立记账；剩余时间本身不能证明等待超时。
            const cause =
              err instanceof Error && /timed out waiting for agent_settled/.test(err.message)
                ? "settle_timeout"
                : "interrupted";
            ctx.recordEvent("WARN", ch.unique_code, "team:lead_interrupted", "team", {
              pass,
              action: "lead_interrupted",
              worker_id: leadId,
              cause,
            });
            ctx.log(isBudgetExpiry ? "INFO" : "WARN", ch.unique_code, `[TEAM] Lead ${leadId} stopped: ${cause}`);
            break;
          }

          if (ctx.externalAbortSignal?.aborted) {
            exitReason = "cancelled";
            break;
          }
          if (allFlagsCaptured()) {
            exitReason = "solved";
            break;
          }
          if (leadWorker.wasAbortRequested() || !leadWorker.isRunning()) break;

          const lastLeadText = leadWorker.getLastMessageText();
          const lastLeadStop = typeof leadWorker.getLastStopReason === "function" ? leadWorker.getLastStopReason() : "";
          const didLeadCallTools = leadWorker.didLastMessageCallTools();
          // 正常工具调用回合清零瞬态流护栏/截断重试计数，避免跨 20 分钟的两起孤立抖动累计拆毁整段热 Lead
          if (didLeadCallTools) {
            guardAbortContinues = 0;
            partialLengthContinues = 0;
            zeroThinkingContinues = 0;
          } else if (lastLeadStop !== "length" && !isFruitGuardAbortMessage(lastLeadText)) {
            zeroThinkingContinues = 0;
          }

          // 0a. Issue #2：识别 L0 流护栏合成的 `[Fruit Guard: ...]` + stop 帧，按可恢复中断原地纠偏，严禁误判为主动交卷提前结束 Pass
          if (!didLeadCallTools && isFruitGuardAbortMessage(lastLeadText) && ctx.getDeadlineMs() - Date.now() > 45_000) {
            const guardReason = extractFruitGuardReason(lastLeadText);
            if (guardAbortContinues < 2) {
              guardAbortContinues += 1;
              ctx.recordEvent("WARN", ch.unique_code, "team:guard_abort_continue", "team", {
                pass,
                action: "guard_abort_continue",
                worker_id: leadId,
                attempt: guardAbortContinues,
                guard_reason: guardReason,
              });
              nextMessage = `[GUARD RECOVERY #${guardAbortContinues}] Your previous response was stopped by an L0 stream guard (${guardReason}) before executing a tool call. Do NOT repeat long reasoning passages. Immediately run a short concrete tool call or <=25-line script to test your smallest hypothesis, or spawn a fresh clean teammate to pivot.`;
              continue;
            }
            if (seg + 1 < MAX_LEAD_SEGMENTS && ctx.getDeadlineMs() - Date.now() > MIN_REMAINING_RELAY_MS) {
              forceSegmentRelay = true;
              relayTriggerLabel = `guard_abort(${guardReason})`;
              break;
            }
          }

          // 0b. Issue #5：区分 stopReason="length" 的「有正文截断」与「纯思考零输出耗尽」：
          // 有正文则原地续写；纯思考零输出第 1 次强制外化短脚本，连续第 2 次直接换段跳出锚定死算上下文
          if (!didLeadCallTools && lastLeadStop === "length" && ctx.getDeadlineMs() - Date.now() > 45_000) {
            if (lastLeadText.trim().length > 0) {
              if (partialLengthContinues < 3) {
                partialLengthContinues += 1;
                ctx.recordEvent("INFO", ch.unique_code, "team:length_continue", "team", {
                  pass,
                  action: "length_continue",
                  worker_id: leadId,
                  mode: "partial_text",
                  attempt: partialLengthContinues,
                });
                nextMessage =
                  "Your previous response hit max_tokens mid-output. Continue directly without repeating prior text—write smaller file edits or issue your next tool call immediately.";
                continue;
              }
            } else {
              zeroThinkingContinues += 1;
              ctx.recordEvent("WARN", ch.unique_code, "team:length_continue", "team", {
                pass,
                action: "length_continue",
                worker_id: leadId,
                mode: "zero_output_thinking",
                attempt: zeroThinkingContinues,
              });
              if (zeroThinkingContinues === 1) {
                nextMessage =
                  "[THINKING BUDGET EXHAUSTED] You spent the entire max_tokens output budget inside internal thinking with 0 visible output and 0 tool calls. Stop mental calculation immediately: write a <=25-line Python/bash script to verify your current formula/hypothesis empirically, or spawn a clean teammate for a fresh angle.";
                continue;
              }
              if (seg + 1 < MAX_LEAD_SEGMENTS && ctx.getDeadlineMs() - Date.now() > MIN_REMAINING_RELAY_MS) {
                forceSegmentRelay = true;
                relayTriggerLabel = "zero_output_thinking";
                break;
              }
            }
          }

          // 1. 口头预告下一步却未调工具时，在原热会话自动续推；
          //    注意：只要仍有在途队友或待消费事件，优先让位给零 Token 反应式 AUTO-WAKE，绝不把「正在等待 w1/w2 返回」误催成多余动作。
          if (
            !didLeadCallTools &&
            lastLeadStop === "stop" &&
            !runtime.hasRunningMembers() &&
            !runtime.hasPendingLeadUpdates() &&
            announcedContinues < 3 &&
            isAnnouncedNextStep(lastLeadText) &&
            ctx.getDeadlineMs() - Date.now() > 45_000
          ) {
            announcedContinues += 1;
            nextMessage = "Proceed immediately with the concrete next action using your tools.";
            continue;
          }

          // 1b. 若后台异步 Trigger B Critic 建议卡刚好在 Lead 收尾无队友运行时送达，原地唤醒递送一次，避免整份二视角体检白丢
          if (
            pendingLeadTeamSyncNotices.length > 0 &&
            !runtime.hasRunningMembers() &&
            !runtime.hasPendingLeadUpdates() &&
            ctx.getDeadlineMs() - Date.now() > 45_000
          ) {
            const delivered = pendingLeadTeamSyncNotices.splice(0);
            nextMessage = [
              ...delivered,
              "",
              "An asynchronous independent Critic brief arrived just as you paused. Review its advisory angles—pursue any promising untested lead or confirm your final conclusion.",
            ].join("\n");
            continue;
          }

          // 2. 心跳感知反应式自动续接：
          // - 只要后台仍有 running 队友或存在未消费的队友报告/事件，就不提前结束 Lead；
          // - 内部按心跳切片静默等待：运行中队友只要保持工具活动/心跳正常，空超时切片零 Token 续等且不扣减唤醒额度；
          // - 仅在真实事件/消息到达、队友静默超过卡死阈值、或进入预算收尾窗口时立即唤醒同一热 Lead 会话。
          if (
            (runtime.hasRunningMembers() || runtime.hasPendingLeadUpdates()) &&
            autoWakeCount < MAX_AUTO_WAKE_CYCLES &&
            ctx.getDeadlineMs() - Date.now() > 35_000
          ) {
            let waited: WaitEventsResponse | null = null;
            let wakeReason = "";
            let stalledWorkers: StalledMemberInfo[] = [];

            while (
              (runtime.hasRunningMembers() || runtime.hasPendingLeadUpdates()) &&
              !allFlagsCaptured() &&
              !ctx.externalAbortSignal?.aborted
            ) {
              const remUntilCutoffMs = ctx.getDeadlineMs() - Date.now() - 10_000;
              if (remUntilCutoffMs <= 15_000) break;

              const sliceMs = Math.min(pollSliceMs, Math.max(50, remUntilCutoffMs));
              // 关键不变量（R2-2）：按 max_chars 预算分页拉取，严禁对已消费报告二次截断；溢出项保留未读供下轮续收
              const w = await runtime.waitEvents({ mode: "any", timeout_ms: sliceMs, max_chars: 9_500 });
              if (ctx.externalAbortSignal?.aborted || allFlagsCaptured()) {
                waited = w;
                wakeReason = w.woke_by;
                break;
              }

              const hasRealUpdate =
                w.woke_by !== "timeout" || w.events.length > 0 || w.unread_messages.length > 0;
              if (hasRealUpdate) {
                waited = w;
                wakeReason = w.woke_by;
                break;
              }

              const nowMs = Date.now();
              const allStalled = runtime.listStalledRunningMembers(stallThresholdMs, nowMs);
              for (const wid of Array.from(lastStallAlertAtByWorker.keys())) {
                if (!allStalled.some((s) => s.worker_id === wid)) lastStallAlertAtByWorker.delete(wid);
              }
              const newlyStalled = allStalled.filter((s) => nowMs - (lastStallAlertAtByWorker.get(s.worker_id) ?? 0) >= stallThresholdMs);
              if (newlyStalled.length > 0) {
                for (const s of newlyStalled) lastStallAlertAtByWorker.set(s.worker_id, nowMs);
                waited = w;
                wakeReason = "worker_stall";
                stalledWorkers = newlyStalled;
                break;
              }

              if (ctx.getDeadlineMs() - nowMs <= BUDGET_WRAP_UP_WINDOW_MS && !wrapUpWakeSent) {
                wrapUpWakeSent = true;
                waited = w;
                wakeReason = "budget_wrap_up";
                break;
              }
            }

            if (ctx.externalAbortSignal?.aborted) {
              exitReason = "cancelled";
              break;
            }
            if (allFlagsCaptured()) {
              exitReason = "solved";
              break;
            }
            if (!waited) break;

            autoWakeCount += 1;
            const moreHint = waited.has_more_pending
              ? ` | more_pending=${waited.remaining_pending_count} (will auto-deliver next turn or on team_wait)`
              : "";
            const wakePayload: Record<string, unknown> = {
              events: waited.events,
              unread_messages: waited.unread_messages,
              has_more_pending: waited.has_more_pending,
              remaining_pending_count: waited.remaining_pending_count,
              members: waited.members,
              tasks: waited.tasks,
              external_acceptance: waited.external_acceptance,
              ...(stalledWorkers.length > 0 ? { stalled_workers: stalledWorkers } : {}),
            };
            const wakeGuidance =
              wakeReason === "worker_stall"
                ? "Running teammate(s) exceeded the heartbeat silence threshold (see `stalled_workers`). Inspect `live_trace_path`, steer via `team_message(..., urgent=true)`, or retire/replace via `team_close` + `team_spawn`."
                : wakeReason === "budget_wrap_up"
                  ? "Entering final budget wrap-up window. Verify high-value anchors immediately, submit/record authoritative results, or synthesize your final summary."
                  : "Verify-Before-Trust: spot-check cited `path:start-end` anchors or commands from returning teammates directly (1-2 tool calls) before accepting or discarding them—siblings still `running` keep working in parallel. Follow up with warm `idle` teammates via `team_message`, execute concrete actions directly, or finish your turn without `team_wait` polling to auto-wake on the next arrival.";
            nextMessage = [
              `[TEAM AUTO-WAKE #${autoWakeCount} | woke_by=${wakeReason}${moreHint}]`,
              JSON.stringify(wakePayload, null, 2),
              "",
              wakeGuidance,
            ].join("\n");
            continue;
          }
        }

        const hitCtxReset = ctx.consumeContextResetFlag();
        const hitLeadMaxTurns = typeof leadWorker.didHitMaxTurns === "function" && leadWorker.didHitMaxTurns();
        if (hitLeadMaxTurns && !forceSegmentRelay) {
          forceSegmentRelay = true;
          relayTriggerLabel = "lead_max_turns";
        }
        if (ctx.externalAbortSignal?.aborted) {
          exitReason = "cancelled";
          break;
        }
        if (allFlagsCaptured()) {
          exitReason = "solved";
          break;
        }
        // 开放式评估模式（flag_count=0）遇 Lead 中途崩溃且非上下文重置时，诚实报 error 杜绝误报 completed_no_findings
        if (!isFlagMode && leadTurnError && !hitCtxReset) {
          ctx.onWorkerError?.(leadTurnError);
          exitReason = "error";
          break;
        }

        // 在 Conclude 消耗时间前快照剩余预算，防止正常完工后因 Conclude 耗时 15s 把干净收尾误判成 timeout
        const remainingBeforeConclude = ctx.getDeadlineMs() - Date.now();
        ctx.onUiPhase("Conclude", `team lead seg ${seg + 1} summary`);
        await ctx.concludeWorker(leadWorker, leadId, hitCtxReset ? `team_lead_seg${seg + 1}_ctx_reset` : `team_lead_seg${seg + 1}_complete`);
        lastArtifactPath =
          exportWorkerTraceArtifact({
            challengeDir,
            artifactsDir: store.artifactsDir,
            tracePath: store.tracePath,
            workerId: leadId,
            label: `team_lead_p${pass}_s${seg + 1}`,
          }) ?? lastArtifactPath;

        const remainingAfter = ctx.getDeadlineMs() - Date.now();
        if ((hitCtxReset || forceSegmentRelay) && seg + 1 < MAX_LEAD_SEGMENTS && remainingAfter > MIN_REMAINING_RELAY_MS) {
          lastSegmentHitCtxReset = true;
          ctx.log(
            "RESET",
            ch.unique_code,
            hitCtxReset
              ? `[TEAM] Lead ${leadId} hit context ceiling -> relaying into segment ${seg + 2}`
              : `[TEAM] Lead ${leadId} hit ${relayTriggerLabel} -> clean relay into segment ${seg + 2}`,
          );
          continue;
        }

        const endedByBudget =
          remainingBeforeConclude <= MIN_REMAINING_RELAY_MS ||
          (Boolean(leadTurnError) && remainingBeforeConclude <= BUDGET_WRAP_UP_WINDOW_MS);
        exitReason = endedByBudget ? "timeout" : "completed";
        break;
      } finally {
        await ctx.cleanupWorker(leadWorker);
      }
    }
  } finally {
    passAbortController.abort();
    ctx.externalAbortSignal?.removeEventListener("abort", onOuterAbort);
    await runtime.shutdownAll();
    ctx.bindRuntimeHooks?.(null);
  }

  if (ctx.externalAbortSignal?.aborted) {
    exitReason = "cancelled";
  } else if (allFlagsCaptured()) {
    exitReason = "solved";
  }
  const shouldParkForPass2 = isFlagMode && pass === 1 && !allFlagsCaptured();
  const stats = runtime.getStats();

  // Team 模式 Pass 1 未通关时确定性落盘交接卡（含客观可复用产物清单），供 Pass 2 按需只读查阅
  if (pass === 1 && store.acceptedFlagCount() < ch.flag_count) {
    const reusableArtifacts = collectObjectivePassArtifacts({
      challengeDir,
      workersDir: store.workersDir,
      artifactRefs: store.getArtifactRefs(),
      limit: 12,
    });
    writeLeadHandoffArtifact({
      challengeDir,
      artifactsDir: store.artifactsDir,
      pass,
      acceptedFlags: store.acceptedFlagCount(),
      flagCount: ch.flag_count,
      leadStatus: exitReason,
      rationale: `Team Lead Pass 1 finished (${exitReason}); teammates spawned=${stats.spawns}, forks=${stats.forks}, messages=${stats.messages}. Verified facts, credentials, dead-ends, and reusable artifact pointers are preserved for Pass 2.`,
      workers: runtime
        .listMemberSnapshots()
        .slice(-12)
        .map((m) => ({
          worker_id: m.worker_id,
          title: m.title,
          tier: m.tier,
          status: m.status,
          turns: m.turns,
          artifact_path: m.artifact_path,
          artifact_lines: m.artifact_lines,
          report_preview: m.last_report_preview,
          report_path: m.last_report_path,
        })),
      reusableArtifacts,
    });
  }

  ctx.recordEvent(
    "INFO",
    ch.unique_code,
    `team pass=${pass} spawns=${stats.spawns} forks=${stats.forks} msgs=${stats.messages} flags=${store.acceptedFlagCount()}/${ch.flag_count} exit=${exitReason}`,
    "team",
    {
      pass,
      spawns: stats.spawns,
      forks: stats.forks,
      messages: stats.messages,
      accepted_flags: store.acceptedFlagCount(),
      flag_count: ch.flag_count,
      exit_reason: exitReason,
      park_for_pass2: shouldParkForPass2,
    },
  );

  return {
    exitReason,
    shouldParkForPass2,
    spawns: stats.spawns,
    forks: stats.forks,
    messages: stats.messages,
    hotForked: stats.spawns > 0 || stats.forks > 0,
  };
}
