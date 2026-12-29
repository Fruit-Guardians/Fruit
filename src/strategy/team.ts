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
import { CollabRuntime } from "../kernel/collab_runtime.js";
import { buildChallengeFileIndex, exportWorkerTraceArtifact } from "../kernel/evidence_index.js";
import { listSharedPtySessions } from "../kernel/pty_tool.js";
import type { ChallengeStateStore } from "../kernel/state_store.js";
import { isAnnouncedNextStep } from "../kernel/stream_guards.js";
import type { Challenge, PreflightResult, TeamSessionContext, TeamSessionResult } from "../kernel/types.js";
import { isFlagGoalComplete } from "../kernel/utils.js";
import { buildTeamLeadSystemPrompt } from "./pacing.js";

const MAX_LEAD_SEGMENTS = 3;
const LEAD_MAX_TURNS = 240;
const MAX_AUTO_WAKE_CYCLES = 24;
const MIN_REMAINING_START_MS = 30_000;
const MIN_REMAINING_RELAY_MS = 60_000;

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
}

/**
 * 组装全能型 Pi Lead 的初始提示词：
 * - Pass 1 首段：客观预检 + 工作区文件索引 + Collab V2 全能团队协作契约；
 * - Pass 2 首段：纯净视角重置，刻意剥离 Pass 1 主观假设与死胡同叙事，仅提供客观已验账本、当前 Epoch 基建与可选 `artifacts/` 指针；
 * - 650k 上下文接力段：挂载精炼已确认事实快照与上一段轨迹指针实现无损续航。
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
    lines.push(
      "",
      "## Context Window Relay Snapshot",
      "Your previous Lead segment reached the context ceiling and handed off cleanly.",
      ...(previousArtifactPath ? [`Previous segment raw trace pointer: ${previousArtifactPath}`] : []),
      "",
      store.renderCompactSnapshot(4500),
      "",
      "Continue directly from verified facts and artifacts above without repeating completed baseline steps.",
    );
  } else if (isCleanReset) {
    lines.push(
      "",
      "## Clean Fresh-Perspective Reset (Pass 2)",
      "Pass 1 did not capture all required flags. Prior unverified hypotheses, narratives, and Pass 1 workspaces/artifacts are intentionally isolated so you are not anchored to a dead end.",
      `Analyze the target and ${store.roDir} independently from first principles. Your own Pass 2 teammates' workspaces and reports remain accessible to you.`,
    );
  }

  lines.push(
    "",
    fileIndex,
    "",
    "## Team Lead Operating Model (Collab V2)",
    isOpenAssessment
      ? "- You have FULL direct execution tools (`bash`, `read`, `write`, `edit`, `grep`, `find`, `pty`, `codemode`, `record_finding`) AND persistent Team Orchestration tools (`team_spawn`, `team_fork`, `team_message`, `team_wait`, `team_close`, `team_tasks`)."
      : "- You have FULL direct execution tools (`bash`, `read`, `write`, `edit`, `grep`, `find`, `pty`, `codemode`, `submit_flag`) AND persistent Team Orchestration tools (`team_spawn`, `team_fork`, `team_message`, `team_wait`, `team_close`, `team_tasks`).",
    "- **Work directly when a task is single-threaded and fast**: do initial recon, inspect key source files, or verify a direct lead yourself with zero telephone-game overhead.",
    "- **Fork yourself (`team_fork(source='self', ...)`) when branching**: after gathering shared baseline context, fork yourself into a `team` mode teammate onto competing hypotheses or parallel modules so the branch inherits completed prior turns directly without telephone-game loss (for clean-room isolation, use `team_spawn(mode='clean')`).",
    "- **Spawn fresh teammates (`team_spawn`) when you need orthogonal exploration**: use `mode='team'` (default) for collaborative teammates that can coordinate directly and share `team_tasks`; use `mode='clean'` for an isolated fresh-eyes worker quarantined from prior assumptions (talks only to Lead).",
    "- **Persistent warm reuse**: when a teammate finishes a turn, it enters `idle` (zero cost, warm context preserved) and delivers its full natural-language report directly into your inbox. Use `team_message` to ask follow-up questions or assign the next step to the SAME warm teammate, or `team_close` to retire it.",
    "- **Passive inbox delivery**: while you execute your own tools, unread teammate reports/messages arrive automatically at the tail of your tool results as `<team_inbox>`. Use `team_wait` when you want to wait for active teammates to report back.",
    "- **Shared DAG task board (`team_tasks`)**: track multi-part work and `blocked_by` dependencies; mark independent batch tasks `claimable=true` only when teammates should self-claim the next unblocked item automatically.",
    isOpenAssessment
      ? "- **First-hand verification**: record every empirically verified finding via `record_finding(...)` with concrete evidence; if no vulnerability exists, conclude honestly."
      : "- **External acceptance authority**: verify and submit every candidate flag via `submit_flag` immediately.",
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
    externalAbortSignal: ctx.externalAbortSignal,
    getDeadlineMs: ctx.getDeadlineMs,
    getWorkerContextTokens: ctx.getWorkerContextTokens,
    spawnWorker: (wid, wOpts) => ctx.spawnWorker(wid, wOpts),
    cleanupWorker: (w) => ctx.cleanupWorker(w),
    onWorkerErrorTag: ctx.onWorkerErrorTag,
    onCollabEventLog: (action, data) => {
      ctx.recordEvent("INFO", ch.unique_code, `team:${action}`, "team", { pass, action, ...data });
    },
  });

  ctx.bindRuntimeHooks?.({
    onExternalEvent: (kind, summary, workerId) => runtime.notifyExternalEvent(kind, summary, workerId),
  });

  let exitReason = "completed";
  let lastArtifactPath: string | undefined;
  let lastSegmentHitCtxReset = false;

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

      ctx.consumeContextResetFlag();
      const leadId = seg === 0 ? `s${slotId}-p${pass}-lead` : `s${slotId}-p${pass}-lead-${seg + 1}`;
      const leadDir = store.ensureWorkerDir(leadId);
      const leadSessionDir = path.join(leadDir, ".pi-sessions");
      fs.mkdirSync(leadSessionDir, { recursive: true });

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
        isContextResetRelay: seg > 0 && lastSegmentHitCtxReset,
        previousArtifactPath: lastArtifactPath,
      });

      ctx.onUiPhase(pass === 2 ? "Team (P2)" : "Team (P1)", seg === 0 ? "full-cap lead" : `ctx-reset relay #${seg + 1}`);
      ctx.log("INFO", ch.unique_code, `[TEAM] starting full-capability Lead ${leadId}`);

      const leadRole: "executor" | "sniper" = pass === 2 && ctx.pass2ForceSniper ? "sniper" : "executor";
      const leadWorker = await ctx.spawnWorker(leadId, {
        role: leadRole,
        maxTurns: LEAD_MAX_TURNS,
        isolatePeerWorkers,
        sessionDir: leadSessionDir,
        collabRole: "lead",
        collabMode: "team",
        systemPromptOverride: ctx.leadSystemPromptOverride ?? buildTeamLeadSystemPrompt(preflight.domain),
        getBudgetSuffix: () => {
          const s = runtime.getStats();
          return `Team: ${s.active} active, ${Math.max(0, s.warm - s.active)} idle (cap ${runtime.maxActiveWorkers})`;
        },
        onCollab: (subPath, body) => runtime.handleInternalRequest("lead", subPath, body),
      });
      runtime.attachLeadWorker(leadWorker);

      try {
        let nextMessage: string | null = prompt;
        let autoWakeCount = 0;
        let announcedContinues = 0;
        let leadTurnError: string | undefined;

        while (nextMessage !== null) {
          const remMs = Math.max(15_000, ctx.getDeadlineMs() - Date.now() - 8_000);
          if (remMs <= 15_000 || allFlagsCaptured() || ctx.externalAbortSignal?.aborted) break;

          const msgToSend = nextMessage;
          nextMessage = null;

          try {
            // 直接沿用题目真实剩余预算 remMs（不再用 900_000ms 15 分钟假封顶腰斩长会话）
            await leadWorker.promptAndWait(msgToSend, remMs);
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

          // 1. 口头预告下一步却未调工具时，在原热会话自动续推
          if (
            !leadWorker.didLastMessageCallTools() &&
            announcedContinues < 3 &&
            isAnnouncedNextStep(leadWorker.getLastMessageText()) &&
            ctx.getDeadlineMs() - Date.now() > 45_000
          ) {
            announcedContinues += 1;
            nextMessage = "Proceed immediately with the concrete next action using your tools.";
            continue;
          }

          // 2. 自动续接：后台仍有 running 队友，或存在尚未被 Lead 消费的队友汇报/事件时，唤醒同一热 Lead 会话
          // 关键不变量（P1-4）：仅判断 hasRunningMembers 会漏掉在 Lead 生成最终文本期间刚刚进入 idle 的最后一份报告
          if (
            (runtime.hasRunningMembers() || runtime.hasPendingLeadUpdates()) &&
            autoWakeCount < MAX_AUTO_WAKE_CYCLES &&
            ctx.getDeadlineMs() - Date.now() > 35_000
          ) {
            autoWakeCount += 1;
            // 关键不变量（R2-2）：按 max_chars 预算分页拉取，严禁对已标记消费的报告再做尾部截断；溢出报告保留未读由下轮续收
            const waited = await runtime.waitEvents({ mode: "any", timeout_sec: 120, max_chars: 9_500 });
            if (ctx.externalAbortSignal?.aborted) {
              exitReason = "cancelled";
              break;
            }
            if (allFlagsCaptured()) {
              exitReason = "solved";
              break;
            }
            const moreHint = waited.has_more_pending
              ? ` | more_pending=${waited.remaining_pending_count} (will auto-deliver next turn or on team_wait)`
              : "";
            nextMessage = [
              `[TEAM AUTO-WAKE #${autoWakeCount} | woke_by=${waited.woke_by}${moreHint}]`,
              JSON.stringify(
                {
                  events: waited.events,
                  unread_messages: waited.unread_messages,
                  has_more_pending: waited.has_more_pending,
                  remaining_pending_count: waited.remaining_pending_count,
                  members: waited.members,
                  tasks: waited.tasks,
                  external_acceptance: waited.external_acceptance,
                },
                null,
                2,
              ),
              "",
              "Review the teammate updates above and decide your next move (execute directly, team_message an idle teammate, team_fork, team_spawn, team_close, or finish if all avenues are exhausted).",
            ].join("\n");
            continue;
          }
        }

        const hitCtxReset = ctx.consumeContextResetFlag();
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
        if (hitCtxReset && seg + 1 < MAX_LEAD_SEGMENTS && remainingAfter > MIN_REMAINING_RELAY_MS) {
          lastSegmentHitCtxReset = true;
          ctx.log("RESET", ch.unique_code, `[TEAM] Lead ${leadId} hit context ceiling -> relaying into segment ${seg + 2}`);
          continue;
        }

        exitReason = remainingAfter <= MIN_REMAINING_RELAY_MS ? "timeout" : "completed";
        break;
      } finally {
        await ctx.cleanupWorker(leadWorker);
      }
    }
  } finally {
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
