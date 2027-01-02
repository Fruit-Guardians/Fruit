/**
 * 长程连续上下文编排器（`--orchestration deep`）：
 * - 由单个长寿命主 Pi 会话直接持有完整执行工具面（bash/read/write/edit/pty/submit_flag/delegate/codemode）
 *   与完整 650k/1M 连续上下文窗口，消除 Lead↔Worker 二手转述与频繁重启带来的工作记忆割裂；
 * - 放开原生 Depth=1 `delegate`（含 single/parallel/chain），需要多线并行或独立视角复核时由主会话按需派生子任务；
 * - 禁用粗粒度正则 `stall_reset` 强杀，让 `contextResetTokens`（650k）与真实时间预算成为生命周期边界；
 * - Pass 2 执行「纯净视角重置」：绝不灌入 Pass 1 失败叙事与未验证假设，仅挂载当前 Epoch 客观环境、已验基建与已收 Flag 账本，打破确认偏误。
 */
import path from "node:path";
import { collectObjectivePassArtifacts, exportWorkerTraceArtifact } from "../kernel/state/evidence_index.js";
import { listSharedPtySessions } from "../kernel/runtime/pty_tool.js";
import type { ChallengeStateStore } from "../kernel/state/state_store.js";
import type { Challenge, DeepSessionContext, DeepSessionResult, PreflightResult } from "../kernel/core/types.js";
import { isFlagGoalComplete } from "../kernel/core/utils.js";

const MAX_DEEP_SEGMENTS = 3;
const DEEP_WORKER_MAX_TURNS = 200;
const MIN_REMAINING_START_MS = 30_000;
const MIN_REMAINING_CTX_RELAY_MS = 60_000;
const MIN_REMAINING_CLEAN_RETRY_MS = 180_000;

export interface DeepPromptOptions {
  challenge: Challenge;
  store: ChallengeStateStore;
  preflight: PreflightResult;
  workerId: string;
  pass: 1 | 2;
  segment: number;
  /** true 表示上一分段因命中 650k contextResetTokens 正常接力，需挂载精炼已确认事实快照与轨迹指针 */
  isContextResetRelay: boolean;
  previousArtifactPath?: string;
}

/**
 * 组装长程连续会话的初始提示词：
 * - Pass 1 首段：客观预检简报 + 长程连续作业与按需 `delegate` 协作原则；
 * - Pass 2 首段 / 自主早停重试段（纯净视角重置）：严格隔离上一轮主观假设与失败叙事，
 *   仅提供当前 Epoch 客观目标、`ro/` 文件清单、已验收 Flag 账本与客观基建，并在末尾提供可选 `artifacts/` 指针；
 * - 650k 上下文阈值接力段（`isContextResetRelay = true`）：挂载精炼事实快照与上一段轨迹指针实现无损续航。
 */
export function buildDeepInitialPrompt(opts: DeepPromptOptions): {
  prompt: string;
  isolatePeerWorkers: boolean;
} {
  const { challenge: ch, store, preflight, workerId, pass, segment, isContextResetRelay, previousArtifactPath } = opts;
  const workerDir = store.ensureWorkerDir(workerId);
  const acceptedCount = store.acceptedFlagCount();
  const isOpenAssessment = ch.flag_count <= 0;
  const isCleanReset = (pass >= 2 && segment === 0) || (segment > 0 && !isContextResetRelay);

  const lines: string[] = [
    isOpenAssessment
      ? `Mission: ${ch.unique_code} — ${ch.name} (open security assessment)`
      : `Challenge: ${ch.unique_code} — ${ch.name} (${acceptedCount}/${ch.flag_count} flags accepted)`,
    `Mode: Deep Continuous Session (Pass ${pass}, Segment ${segment + 1}/${MAX_DEEP_SEGMENTS})`,
    `Read-only shared files: ${store.roDir}`,
    `Your isolated writable workspace: ${workerDir}`,
    `Active targets: ${store.getActiveTargets().join(", ") || "(see preflight briefing)"}`,
    "",
    "## Preflight Briefing",
    preflight.briefing,
  ];

  // 多旗题已拿到部分结果时，明确告知已验收的客观记录，避免重复劳动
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

  // 仅挂载当前 Epoch 的客观基础设施（已验凭据、立足点与共享 PTY），与主观推理彻底解耦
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
      "The previous continuous segment reached the context window ceiling and handed off cleanly.",
      ...(previousArtifactPath ? [`Previous segment raw trace pointer: ${previousArtifactPath}`] : []),
      "",
      store.renderCompactSnapshot(4500),
      "",
      "Continue directly from verified facts and artifacts above without re-running already completed baseline steps.",
    );
  } else if (isCleanReset) {
    const reusable = collectObjectivePassArtifacts({
      challengeDir: store.challengeDir,
      workersDir: store.workersDir,
      artifactRefs: store.getArtifactRefs(),
      excludeWorkerDir: workerDir,
      limit: 8,
    });
    lines.push(
      "",
      "## Clean Fresh-Perspective Reset",
      "A previous attempt did not collect all required flags. Prior hypotheses and subjective narratives have been intentionally omitted so you are not anchored to a dead end.",
      ".pinwhy/ and internal harness files remain isolated; prior attempt scripts/artifacts remain readable on disk ONLY if you choose to inspect and verify them (write only in your own workspace).",
      ...(previousArtifactPath
        ? [`Optional pointer: raw logs from earlier attempts exist under ${store.artifactsDir} (latest: ${previousArtifactPath}) ONLY if you choose to inspect them.`]
        : [`Optional pointer: raw logs from earlier attempts exist under ${store.artifactsDir} ONLY if you choose to inspect them.`]),
    );
    if (reusable.length > 0) {
      lines.push("", "## Reusable Prior Artifacts & Scripts (Optional Read-Only — Verify Before Trusting)");
      for (const item of reusable) {
        const rel = path.relative(workerDir, path.join(store.challengeDir, item.relPath)).split(path.sep).join("/");
        lines.push(`- \`${rel}\` (${item.meta})${item.note ? ` — ${item.note}` : ""}`);
      }
    }
  }

  lines.push(
    "",
    "## Deep Continuous Operating Contract",
    isOpenAssessment
      ? "- You have a long continuous context window and direct access to all local execution tools (`bash`, `read`, `write`, `edit`, `grep`, `find`, `pty`, `codemode`, `delegate`, `record_finding`)."
      : "- You have a long continuous context window and direct access to all local execution tools (`bash`, `read`, `write`, `edit`, `grep`, `find`, `pty`, `codemode`, `delegate`, `submit_flag`).",
    "- Work systematically from first-hand evidence: inspect available source/config/responses thoroughly, build clean reproducible scripts in your workspace, and verify each assumption empirically.",
    "- When multiple independent components or hypotheses warrant parallel work—or when you want an unanchored second opinion—use `delegate` (supports single, parallel `tasks: [...]`, or `chain: [...]`, including `advisor` / `reverser` / `scout`).",
    isOpenAssessment
      ? "- Record each empirically verified vulnerability with `record_finding(...)` and concrete first-hand evidence; if no vulnerability exists, conclude honestly."
      : "- External platform verification via `submit_flag` is the sole proof of completion; verify and submit every candidate flag immediately.",
  );

  return { prompt: lines.join("\n"), isolatePeerWorkers: isCleanReset };
}

/**
 * 执行 `--orchestration deep` 单题长程连续编排会话。
 */
export async function runDeepOrchestrator(ctx: DeepSessionContext): Promise<DeepSessionResult> {
  const { challenge: ch, challengeDir, store, preflight, slotId, pass } = ctx;
  const isFlagMode = ch.flag_count > 0;
  const allFlagsCaptured = () => isFlagGoalComplete(store.acceptedFlagCount(), ch.flag_count);
  let segmentsRun = 0;
  let hotForked = false;
  let exitReason = "completed";
  let lastSegmentHitContextReset = false;
  let lastArtifactPath: string | undefined;

  for (let seg = 0; seg < MAX_DEEP_SEGMENTS; seg++) {
    if (ctx.externalAbortSignal?.aborted) {
      exitReason = "cancelled";
      break;
    }
    if (allFlagsCaptured()) {
      exitReason = "solved";
      break;
    }
    const remainingBefore = ctx.getDeadlineMs() - Date.now();
    if (remainingBefore <= MIN_REMAINING_START_MS) {
      exitReason = "timeout";
      break;
    }

    // 重置 contextReset 标志位，确保只捕获本分段触发的 650k 上下文阈值事件
    ctx.consumeContextResetFlag();

    const workerId = `s${slotId}-p${pass}-d${seg + 1}`;
    const role: "executor" | "sniper" = pass === 2 && ctx.pass2ForceSniper ? "sniper" : "executor";
    const { prompt, isolatePeerWorkers } = buildDeepInitialPrompt({
      challenge: ch,
      store,
      preflight,
      workerId,
      pass,
      segment: seg,
      isContextResetRelay: seg > 0 && lastSegmentHitContextReset,
      previousArtifactPath: lastArtifactPath,
    });

    const phaseLabel = pass === 2 ? "Deep (P2)" : "Deep (P1)";
    const actionLabel =
      seg === 0
        ? "continuous run"
        : lastSegmentHitContextReset
          ? `ctx-reset relay #${seg + 1}`
          : `clean reset #${seg + 1}`;
    ctx.onUiPhase(phaseLabel, actionLabel);
    ctx.log("INFO", ch.unique_code, `[DEEP] starting ${workerId} (role=${role}, clean=${isolatePeerWorkers})`);

    const worker = await ctx.spawnWorker(workerId, {
      role,
      maxTurns: DEEP_WORKER_MAX_TURNS,
      isolatePeerWorkers,
    });
    segmentsRun += 1;

    let segError: string | undefined;
    try {
      await ctx.runWorker(worker, prompt).catch(async (err) => {
        if (!allFlagsCaptured()) ctx.onWorkerErrorTag();
        const isBudgetExpiry = ctx.getDeadlineMs() - Date.now() <= 25_000;
        if (!isBudgetExpiry && !ctx.externalAbortSignal?.aborted) {
          segError = `deep_seg${seg + 1}(${workerId}): ${err instanceof Error ? err.message : String(err)}`;
        }
        if (worker.isRunning()) await worker.abort();
      });

      const hitCtxReset = ctx.consumeContextResetFlag();
      if (ctx.externalAbortSignal?.aborted) {
        exitReason = "cancelled";
        break;
      }
      if (allFlagsCaptured()) {
        exitReason = "solved";
        break;
      }
      // 开放式评估模式（flag_count=0）遇非上下文重置/非预算耗尽的中途执行崩溃时诚实报 error，绝不伪装为 completed_no_findings
      if (!isFlagMode && segError && !hitCtxReset) {
        ctx.onWorkerError?.(segError);
        exitReason = "error";
        break;
      }

      ctx.onUiPhase("Conclude", `deep seg ${seg + 1} summary`);
      const concludeTag = hitCtxReset ? `deep_seg${seg + 1}_ctx_reset` : `deep_seg${seg + 1}_complete`;
      await ctx.concludeWorker(worker, workerId, concludeTag);

      lastArtifactPath =
        exportWorkerTraceArtifact({
          challengeDir,
          artifactsDir: store.artifactsDir,
          tracePath: store.tracePath,
          workerId,
          label: `deep_p${pass}_s${seg + 1}`,
        }) ?? lastArtifactPath;

      const remainingAfter = ctx.getDeadlineMs() - Date.now();
      if (hitCtxReset && seg + 1 < MAX_DEEP_SEGMENTS && remainingAfter > MIN_REMAINING_CTX_RELAY_MS) {
        // 仅在真正触达 650k 上下文窗口边界时连续接力，保留已确认事实与原始轨迹指针
        lastSegmentHitContextReset = true;
        hotForked = true;
        ctx.log("RESET", ch.unique_code, `[DEEP] ${workerId} hit context ceiling -> relaying into segment ${seg + 2}`);
        continue;
      }

      if (isFlagMode && seg === 0 && remainingAfter > MIN_REMAINING_CLEAN_RETRY_MS) {
        // 首段自主收敛但剩余预算充裕时，执行 1 次纯净无偏见视角重置再查一遍
        lastSegmentHitContextReset = false;
        hotForked = true;
        ctx.log(
          "INFO",
          ch.unique_code,
          `[DEEP] ${workerId} settled with ${Math.round(remainingAfter / 1000)}s left -> launching clean second-look segment`,
        );
        continue;
      }

      exitReason = remainingAfter <= MIN_REMAINING_CTX_RELAY_MS ? "timeout" : "completed";
      break;
    } finally {
      await ctx.cleanupWorker(worker);
    }
  }

  // 外部平台验收是唯一终态权威；Pass 1 未拿齐全部 Flag 时统一泊车进入 Pass 2 纯净重置
  if (ctx.externalAbortSignal?.aborted) {
    exitReason = "cancelled";
  } else if (allFlagsCaptured()) {
    exitReason = "solved";
  }
  const shouldParkForPass2 = isFlagMode && pass === 1 && !allFlagsCaptured();

  ctx.recordEvent(
    "INFO",
    ch.unique_code,
    `deep pass=${pass} segments=${segmentsRun} flags=${store.acceptedFlagCount()}/${ch.flag_count} exit=${exitReason}`,
    "deep",
    {
      pass,
      segments: segmentsRun,
      accepted_flags: store.acceptedFlagCount(),
      flag_count: ch.flag_count,
      exit_reason: exitReason,
      park_for_pass2: shouldParkForPass2,
    },
  );

  return {
    exitReason,
    shouldParkForPass2,
    segments: segmentsRun,
    hotForked,
  };
}
