/**
 * 持续在线 Lead 活协作编排 Agent（Persistent Live Lead Orchestrator）：
 * - 彻底打破「Phase A -> Reasoner -> Promise.all(Wave)」固定批处理流水线；
 * - Lead 本身不持有 bash/write，只在整题生命周期内维持一条前缀缓存友好的长会话，
 *   自主组合只读查证（list_dir / read_file / grep_files）与实时进程池原语
 *   （spawn_workers / wait_events / steer_worker / stop_worker / finish_session）；
 * - 发现多方向/多面时可一次并发派发多个 Worker；任一 Worker 结束或 L0 捕获硬事件时立刻唤醒，
 *   由 Lead 翻看一手 Artifact 后决定动态 steer 活队友、止损废分支或派专人接力；
 * - 终态权威永远由外部平台验收（external_acceptance）决定，模型无法伪造完成。
 */
import fs from "node:fs";
import path from "node:path";
import {
  buildChallengeFileIndex,
  judgeGrepFiles,
  judgeListDir,
  judgeReadFile,
} from "../kernel/evidence_index.js";
import type {
  LiveLeadContext,
  LiveLeadResult,
  LiveWorkerSpawnSpec,
} from "../kernel/types.js";
import { isFlagGoalComplete, sleep } from "../kernel/utils.js";

/** 单旗深度黑盒题含查阅 Artifact + 多次 wait/steer，80 轮易在时间充裕时被硬切，基础预算提升至 140 轮 */
const BASE_LEAD_TURNS = 140;
const EXTRA_TURNS_PER_FLAG = 40;
const MAX_BASE_LEAD_TURNS = 280;
const PROGRESS_BONUS_LEAD_TURNS = 30;
const HARD_CAP_LEAD_TURNS = 360;

const LEAD_HEADERS_TIMEOUT_MS = 120_000;
const LEAD_STREAM_IDLE_TIMEOUT_MS = 120_000;
const LEAD_STREAM_TOTAL_TIMEOUT_MS = 420_000;
const LEAD_LLM_RETRY_BACKOFF_MS = [1500, 4000];

/**
 * 按任务目标规模计算 Lead 编排轮次预算：
 * - 单目标提供 140 轮防长链黑盒题被读盘/等待轮次提前腰斩；多目标按目标数线性放大至 260 轮；
 * - 外部平台每新增确认一枚目标，追加 +30 轮进度顺延（总硬上限 320），与 `attempt_control.ts` 时间顺延对齐。
 */
export function computeLeadTurnBudget(flagCount: number): {
  baseMaxTurns: number;
  progressBonusTurns: number;
  hardCapTurns: number;
} {
  const safeCount = Math.max(1, Math.floor(flagCount || 1));
  const baseMaxTurns = Math.min(MAX_BASE_LEAD_TURNS, BASE_LEAD_TURNS + (safeCount - 1) * EXTRA_TURNS_PER_FLAG);
  return {
    baseMaxTurns,
    progressBonusTurns: PROGRESS_BONUS_LEAD_TURNS,
    hardCapTurns: Math.max(baseMaxTurns, HARD_CAP_LEAD_TURNS),
  };
}

/**
 * 统一消费 Lead Chat Completions 响应（兼容 SSE 流式与普通 JSON）：
 * - 生产路径发送 `stream: true` 经 L0 代理流式回传：只要上游持续吐出思考/文本/工具分片，活动重置空闲超时就不会误杀深度思考回合（彻底修复非流式 120s 硬超时 `lead_error`）；
 * - 若上游或测试桩返回 `application/json`，自动无缝降级解析，保持完全向后兼容。
 */
export async function readLeadChatCompletionResponse(
  res: Response,
  opts?: { idleTimeoutMs?: number; totalTimeoutMs?: number; onTimeout?: (reason: string) => void },
): Promise<Record<string, unknown>> {
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("text/event-stream") || !res.body) {
    return (await res.json()) as Record<string, unknown>;
  }

  const idleTimeoutMs = opts?.idleTimeoutMs ?? LEAD_STREAM_IDLE_TIMEOUT_MS;
  const totalTimeoutMs = opts?.totalTimeoutMs ?? LEAD_STREAM_TOTAL_TIMEOUT_MS;
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");

  let timedOutReason = "";
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let totalTimer: ReturnType<typeof setTimeout> | null = null;
  let rejectOnTimeout!: (err: Error) => void;
  const timeoutPromise = new Promise<never>((_, reject) => {
    rejectOnTimeout = reject;
  });

  const cancelStream = (reason: string) => {
    if (timedOutReason) return;
    timedOutReason = reason;
    opts?.onTimeout?.(reason);
    void reader.cancel(new Error(reason)).catch(() => undefined);
    rejectOnTimeout(new Error(reason));
  };
  const armIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => cancelStream(`lead_stream_idle_timeout_${idleTimeoutMs}ms`), idleTimeoutMs);
    idleTimer.unref();
  };
  totalTimer = setTimeout(() => cancelStream(`lead_stream_total_timeout_${totalTimeoutMs}ms`), totalTimeoutMs);
  totalTimer.unref();
  armIdleTimer();

  const contentParts: string[] = [];
  const reasoningContentParts: string[] = [];
  const reasoningParts: string[] = [];
  let finishReason: string | undefined;
  let sawAnyChunk = false;

  interface AccToolCall {
    id: string;
    type: string;
    name: string;
    arguments: string;
  }
  const toolCallMap = new Map<number, AccToolCall>();
  let lastToolIdx = -1;
  let lineBuf = "";

  const processLine = (rawLine: string): boolean => {
    const line = rawLine.replace(/\r$/, "").trim();
    if (!line || !line.startsWith("data:")) return false;
    const payload = line.slice(5).trim();
    if (!payload) return false;
    if (payload === "[DONE]") {
      sawAnyChunk = true;
      return true;
    }
    let chunk: Record<string, unknown>;
    try {
      chunk = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      return false;
    }
    sawAnyChunk = true;
    const choices = Array.isArray(chunk.choices) ? (chunk.choices as Array<Record<string, unknown>>) : [];
    const c0 = choices[0];
    if (!c0) return false;
    if (typeof c0.finish_reason === "string" && c0.finish_reason) {
      finishReason = c0.finish_reason;
    }
    const delta = (c0.delta && typeof c0.delta === "object" ? c0.delta : c0.message) as
      | Record<string, unknown>
      | undefined;
    if (!delta) return false;

    if (typeof delta.content === "string") contentParts.push(delta.content);
    if (typeof delta.reasoning_content === "string") reasoningContentParts.push(delta.reasoning_content);
    if (typeof delta.reasoning === "string") reasoningParts.push(delta.reasoning);

    if (Array.isArray(delta.tool_calls)) {
      for (const rawTc of delta.tool_calls as Array<Record<string, unknown>>) {
        const fn = (rawTc.function && typeof rawTc.function === "object" ? rawTc.function : {}) as Record<
          string,
          unknown
        >;
        let idx: number;
        if (typeof rawTc.index === "number" && Number.isFinite(rawTc.index)) {
          idx = rawTc.index;
        } else if (rawTc.id || fn.name || lastToolIdx < 0) {
          idx = lastToolIdx + 1;
        } else {
          idx = lastToolIdx;
        }
        lastToolIdx = Math.max(lastToolIdx, idx);
        const cur = toolCallMap.get(idx) ?? { id: "", type: "function", name: "", arguments: "" };
        if (typeof rawTc.id === "string" && rawTc.id) cur.id = rawTc.id;
        if (typeof rawTc.type === "string" && rawTc.type) cur.type = rawTc.type;
        if (typeof fn.name === "string" && fn.name) cur.name += fn.name;
        if (typeof fn.arguments === "string" && fn.arguments) cur.arguments += fn.arguments;
        toolCallMap.set(idx, cur);
      }
    }
    return false;
  };

  try {
    let done = false;
    while (!done) {
      const { value, done: readerDone } = await Promise.race([reader.read(), timeoutPromise]);
      if (timedOutReason) throw new Error(timedOutReason);
      if (readerDone) break;
      if (value && value.byteLength > 0) {
        armIdleTimer();
        lineBuf += decoder.decode(value, { stream: true });
        let nlIdx = lineBuf.indexOf("\n");
        while (nlIdx !== -1) {
          const line = lineBuf.slice(0, nlIdx);
          lineBuf = lineBuf.slice(nlIdx + 1);
          if (processLine(line)) {
            done = true;
            break;
          }
          nlIdx = lineBuf.indexOf("\n");
        }
      }
    }
    if (timedOutReason) throw new Error(timedOutReason);
    lineBuf += decoder.decode();
    if (lineBuf.trim()) {
      for (const rem of lineBuf.split("\n")) {
        if (processLine(rem)) break;
      }
    }
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    if (totalTimer) clearTimeout(totalTimer);
    try {
      reader.releaseLock();
    } catch {
      // Ignore if reader already cancelled
    }
  }

  if (!sawAnyChunk) {
    throw new Error("lead_stream_empty_eof");
  }

  const orderedToolCalls = Array.from(toolCallMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([idx, tc]) => ({
      id: tc.id || `lead_stream_tc_${idx}`,
      type: tc.type || "function",
      function: {
        name: tc.name,
        arguments: tc.arguments || "{}",
      },
    }));

  const msg: Record<string, unknown> = {
    role: "assistant",
    content: contentParts.length > 0 ? contentParts.join("") : orderedToolCalls.length > 0 ? null : "",
    ...(reasoningContentParts.length > 0 ? { reasoning_content: reasoningContentParts.join("") } : {}),
    ...(reasoningParts.length > 0 ? { reasoning: reasoningParts.join("") } : {}),
    ...(orderedToolCalls.length > 0 ? { tool_calls: orderedToolCalls } : {}),
  };

  return {
    choices: [{ index: 0, message: msg, ...(finishReason ? { finish_reason: finishReason } : {}) }],
  };
}

const LEAD_SYSTEM_PROMPT = `You are the Lead Orchestrator of an autonomous offensive security studio.
You do NOT have a shell or bash tool. Instead, you collaborate with real execution workers through a live worker pool and inspect objective files directly.

Core Operating Philosophy (Live Studio Collaboration — NOT Rigid Batches):
1. ADAPTIVE CONCURRENCY (No fixed script, no blind over-spawning, no serial reading stalls):
   - If ro/ has source code, binaries, or artifacts, inspect key files first by BATCHING up to 6–8 independent list_dir / grep_files / read_file calls in a SINGLE turn (use grep_files to jump to exact lines instead of paging 200 lines at a time).
   - Never spend many consecutive turns serially reading files while 0 workers are active: dispatch your first 1–2 focused workers early so execution runs in parallel while you continue inspecting remaining files.
   - Expand to 3–max_concurrent_workers once multiple endpoints, services, or competing hypotheses emerge; when multiple distinct services, modules, or hypotheses ARE already visible, fan out parallel workers immediately with explicit non-overlapping boundaries.
   - On multi-flag challenges (accepted_flags < flag_count) when lead_budget.idle_slots >= 2, do NOT leave slots idle behind a single slow/polling worker—keep 2–3 orthogonal workers active in parallel (including clean-context workers whenever a shared_facts line stalls).
2. LIVE EVENT-DRIVEN COLLABORATION, RECEIPTS & CROSS-WORKER SYNTHESIS:
   - Prefer wait_events(mode="any", timeout_sec=60..120) so you wake immediately on worker_finished, worker_loop_alert (verbatim command+output loop), flag_accepted, milestone, credential, or pivot.
   - Every worker_finished event includes a deterministic receipt (tested_surfaces, unique_anomalies, created_files, delta_findings, artifact_path/lines), and wait_events returns a global frontier_coverage map. Use unique_anomalies across DIFFERENT workers to synthesize cross-worker insights instead of repeating already-tested surfaces!
   - Every running worker in wait_events reports objective runtime telemetry: turns, elapsed_sec, context_tokens, exact_loop_steers (if any), last_result_preview, and live_trace_path (artifacts/live_<wid>.md — latest 6 steps while running).
   - You—not L0 heuristics—own progress judgment: inspect live_trace_path / exec_live_*.md directly whenever you want to assess a worker's reasoning, then steer_worker onto a verified clue or stop_worker to free the slot for a genuinely different direction!
3. POINTER-FIRST CONTEXT ASSEMBLY (Pass Raw Evidence, Do Not Paraphrase From Memory):
   - read_file returns copyable slice handles like [Ref: artifacts/exec_live_s1-p1-w1.md:180-240].
   - Both focus_files (in spawn_workers) and attach_files (in steer_worker) accept exact line-slice refs "path:start-end" (or plain "path", which auto-mounts the tail 100 lines for exec_live_*.md).
   - Whenever spawning a shared_facts relay/sniper worker or steering a teammate with verified findings, ALWAYS attach the exact [Ref: path:start-end] slice(s) instead of retyping raw responses, code, or headers from memory!
   - Use context_mode="clean" (isolated peer dirs & .pinwhy/) for independent hypotheses; use context_mode="shared_facts" + focus_files for relay exploitation or multi-flag pivoting.
4. HONEST AUTHORITY & CONVERGENCE:
   - External acceptance (external_acceptance.accepted_flags >= flag_count) is the ONLY proof of completion. Never declare status="done" unless accepted_flags >= flag_count.
   - If all flags are accepted, call finish_session(status="done", rationale=...) immediately.
   - If remaining time is low or all genuinely distinct attack vectors have been tested without breakthrough, call finish_session(status="park" or "exhausted", rationale=...) cleanly.
   - You may call multiple read-only tools or spawn_workers in a single turn to stay crisp and responsive.`;

const LEAD_TOOLS = [
  {
    type: "function",
    function: {
      name: "list_dir",
      description: "List files and directories inside the challenge workspace (e.g., '.', 'ro', 'artifacts', 'workers').",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path inside challengeDir (default '.')." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a line slice of any file inside challengeDir (e.g. 'artifacts/exec_live_s1-p1-w1.md', 'artifacts/pinwhy_snapshot.md', 'assets.json', 'ro/app.py').",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path inside challengeDir." },
          start_line: { type: "integer", description: "1-based start line (default 1)." },
          end_line: { type: "integer", description: "1-based end line inclusive (max 200 lines per call)." },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "grep_files",
      description: "Search text/regex across files inside challengeDir (e.g. 'ro', 'artifacts', 'workers').",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Case-insensitive regex or substring pattern." },
          path: { type: "string", description: "Relative directory or file path (default '.')." },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "spawn_workers",
      description: "Spawn 1 or more execution workers to run concurrently right now. Each worker runs asynchronously in the live pool; call wait_events afterwards to monitor them.",
      parameters: {
        type: "object",
        properties: {
          workers: {
            type: "array",
            minItems: 1,
            maxItems: 6,
            items: {
              type: "object",
              properties: {
                title: { type: "string", description: "Short mission label (<=80 chars)." },
                task: { type: "string", description: "Concrete, actionable investigation or exploitation brief." },
                context_mode: {
                  type: "string",
                  enum: ["clean", "shared_facts"],
                  description: "'clean' isolates peer workers & .pinwhy/ bias (default for independent hypotheses); 'shared_facts' mounts confirmed facts & assets (best for follow-up/pivoting).",
                },
                boundaries: { type: "string", description: "Explicit scope boundaries / what NOT to duplicate." },
                focus_files: {
                  type: "array",
                  items: { type: "string" },
                  description: "Recommended for shared_facts handoffs: file refs in challengeDir, supporting exact line slices 'path:start-end' (e.g. 'artifacts/exec_live_s1-p1-w1.md:180-240' or 'ro/app.py:1-120'). Plain trace paths auto-mount the last 100 lines.",
                },
                tier: {
                  type: "string",
                  enum: ["fast", "sniper"],
                  description: "'fast' for recon/broad exploration, 'sniper' for hard exploitation/deep analysis.",
                },
                max_turns: { type: "integer", description: "Turn cap for this worker (6..180, default 120)." },
              },
              required: ["title", "task"],
            },
          },
        },
        required: ["workers"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "wait_events",
      description: "Wait for live pool events (worker_finished, worker_loop_alert, flag_accepted, milestone, credential/pivot, or timeout). Returns events, objective worker telemetry (turns, elapsed_sec, context_tokens, last_result_preview, live_trace_path), and external flag acceptance counts.",
      parameters: {
        type: "object",
        properties: {
          mode: {
            type: "string",
            enum: ["any", "all"],
            description: "'any' (default, recommended) wakes on the very next event; 'all' waits until all targeted active workers finish.",
          },
          timeout_sec: { type: "integer", description: "Max seconds to wait before checking in (10..240, default 90)." },
          worker_ids: {
            type: "array",
            items: { type: "string" },
            description: "Optional subset of worker_ids to wait on.",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "steer_worker",
      description: "Send a live mid-flight directive (and optional verified file excerpts) to a currently running worker without killing its context.",
      parameters: {
        type: "object",
        properties: {
          worker_id: { type: "string", description: "Target running worker_id." },
          instruction: { type: "string", description: "Concise, high-signal new direction or verified finding to act on." },
          attach_files: {
            type: "array",
            items: { type: "string" },
            description: "File refs to attach as verbatim evidence excerpts; supports exact line slices 'path:start-end' (e.g. 'artifacts/exec_live_s1-p1-w1.md:180-240'). Prefer attaching raw slices over paraphrasing.",
          },
        },
        required: ["worker_id", "instruction"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "stop_worker",
      description: "Gracefully stop an unproductive running worker, archive its execution trace, and immediately free its concurrency slot.",
      parameters: {
        type: "object",
        properties: {
          worker_id: { type: "string", description: "Target running worker_id to stop." },
          reason: { type: "string", description: "Concise reason for stopping." },
        },
        required: ["worker_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "finish_session",
      description: "End the Lead orchestration session cleanly when all flags are accepted, or when avenues are exhausted / Pass 2 parking is optimal.",
      parameters: {
        type: "object",
        properties: {
          status: {
            type: "string",
            enum: ["done", "park", "exhausted"],
            description: "Use 'done' ONLY when external_acceptance confirms accepted_flags >= flag_count; otherwise 'park' (Pass 1) or 'exhausted'.",
          },
          rationale: { type: "string", description: "Evidence-backed summary of what was verified or why stopping." },
        },
        required: ["status", "rationale"],
      },
    },
  },
] as const;

interface LeadToolCall {
  id: string;
  function?: { name?: string; arguments?: string };
}

function refreshPinwhySnapshotFile(ctx: LiveLeadContext): void {
  try {
    ctx.store.consolidateGraph("lead_snapshot");
    fs.mkdirSync(ctx.store.artifactsDir, { recursive: true });
    fs.writeFileSync(
      path.join(ctx.store.artifactsDir, "pinwhy_snapshot.md"),
      ctx.store.renderCompactSnapshot(8000),
      "utf-8",
    );
  } catch {
    // 快照落盘失败不阻断 Lead 编排主循环
  }
}

export async function runLeadOrchestrator(
  ctx: LiveLeadContext,
  llmCfg: { proxyPort: number; modelId: string; proxyAuthToken?: string },
): Promise<LiveLeadResult> {
  const { challenge: ch, store, preflight, pool } = ctx;
  const inspectedPaths = new Set<string>();

  if (isFlagGoalComplete(store.acceptedFlagCount(), ch.flag_count)) {
    return { status: "done", rationale: "All flags already accepted.", files_inspected: [], turns: 0 };
  }

  refreshPinwhySnapshotFile(ctx);
  const initialFileIndex = buildChallengeFileIndex(store.challengeDir);
  const extInit = pool.getExternalStatus();

  const budgetCfg = computeLeadTurnBudget(ch.flag_count);
  let maxTurns = budgetCfg.baseMaxTurns;
  let lastAcceptedFlags = extInit.accepted_flags;

  // Pass 2（或断点续跑）若存在上一轮落盘的交接卡 artifacts/lead_handoff.md，首轮直接挂载前沿避免重复侦察
  const handoffFile = path.join(store.artifactsDir, "lead_handoff.md");
  let priorHandoffBlock = "";
  if (fs.existsSync(handoffFile)) {
    try {
      const rawHandoff = fs.readFileSync(handoffFile, "utf-8").trim().slice(0, 3600);
      if (rawHandoff) {
        priorHandoffBlock = ["", "## Prior Pass Lead Handoff (Verified Frontier — Do Not Repeat Dead Ends)", rawHandoff].join("\n");
      }
    } catch {
      // Ignore unreadable handoff file
    }
  }

  // Pass 2 或存在历史沉淀时，首轮直接内联精炼 Pinwhy + Assets 快照，消除 Lead 串行翻读数十份旧文件的动机
  const assetsInit = store.getAssets();
  const hasPriorState =
    ctx.pass >= 2 ||
    Boolean(priorHandoffBlock) ||
    assetsInit.flags.length > 0 ||
    assetsInit.credentials.length > 0 ||
    (assetsInit.milestones?.length ?? 0) > 0;
  const priorSnapshotBlock = hasPriorState
    ? ["", "## Verified Prior State Snapshot (Pinwhy + Assets)", store.renderCompactSnapshot(2800)].join("\n")
    : "";

  const isOpenAssessment = ch.flag_count <= 0;
  const initialUserPrompt = [
    `${isOpenAssessment ? "Mission" : "Challenge"}: ${ch.unique_code} — ${ch.name}`,
    `Description: ${ch.description}`,
    isOpenAssessment
      ? `Assessment Mode: Open Security Assessment (record empirically verified findings via record_finding) | Pass: ${ctx.pass}`
      : `External Acceptance: ${extInit.accepted_flags}/${extInit.flag_count} flags accepted | Pass: ${ctx.pass} | Multi-flag: ${ch.flag_count > 1} | Unstarted challenges remaining: ${ctx.hasUnstartedChallenges}`,
    `Live Pool Capacity: max_concurrent_workers=${pool.maxActiveWorkers} | max_total_spawns=${pool.maxTotalSpawns} | max_lead_turns=${maxTurns} | remaining_sec=${extInit.remaining_sec}s`,
    "",
    "## Preflight Briefing (Passive)",
    preflight.briefing,
    ...(priorHandoffBlock ? [priorHandoffBlock] : []),
    ...(priorSnapshotBlock ? [priorSnapshotBlock] : []),
    "",
    initialFileIndex,
    "",
    "You are now live. Batch parallel read_file/grep_files calls when inspecting files, dispatch 1+ workers early with spawn_workers (you can keep inspecting files while workers run), and coordinate dynamically with wait_events / steer_worker / stop_worker.",
  ].join("\n");

  const messages: Array<Record<string, unknown>> = [
    { role: "system", content: LEAD_SYSTEM_PROMPT },
    { role: "user", content: initialUserPrompt },
  ];

  const leadWorkerId = ctx.slotId ? `s${ctx.slotId}-p${ctx.pass}-lead` : `lead-p${ctx.pass}`;

  const callLeadLlm = async (): Promise<{ ok: boolean; body?: Record<string, unknown>; err?: string }> => {
    let lastErr = "";
    const maxAttempts = LEAD_LLM_RETRY_BACKOFF_MS.length + 1;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const headersAbort = new AbortController();
      const headersTimer = setTimeout(() => headersAbort.abort(new Error("lead_headers_timeout")), LEAD_HEADERS_TIMEOUT_MS);
      headersTimer.unref();
      try {
        const res = await fetch(`http://127.0.0.1:${llmCfg.proxyPort}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${llmCfg.proxyAuthToken || "local-proxy"}`,
            "x-fruit-worker-id": leadWorkerId,
            "x-fruit-role": "reasoner",
            "x-fruit-challenge-code": ch.unique_code,
          },
          body: JSON.stringify({
            model: llmCfg.modelId,
            // 启用流式 SSE 经 L0 代理流转，既继承全套确定性流式护栏，又避免长思考回合在非流式模式下触达 120s 硬超时
            stream: true,
            messages,
            tools: LEAD_TOOLS,
            tool_choice: "auto",
          }),
          signal: headersAbort.signal,
        });
        clearTimeout(headersTimer);
        if (res.ok) {
          const body = await readLeadChatCompletionResponse(res, {
            onTimeout: (reason) => headersAbort.abort(new Error(reason)),
          });
          return { ok: true, body };
        }
        lastErr = `HTTP ${res.status}`;
        await res.text().catch(() => undefined);
      } catch (err) {
        clearTimeout(headersTimer);
        lastErr = err instanceof Error ? err.message : String(err);
      }
      if (attempt < LEAD_LLM_RETRY_BACKOFF_MS.length && pool.getExternalStatus().remaining_sec > 20) {
        await sleep(LEAD_LLM_RETRY_BACKOFF_MS[attempt]);
      } else {
        break;
      }
    }
    return { ok: false, err: lastErr };
  };

  let turns = 0;
  let consecutiveNoToolTurns = 0;

  while (turns < maxTurns) {
    const extNow = pool.getExternalStatus();
    if (isFlagGoalComplete(extNow.accepted_flags, extNow.flag_count)) {
      return {
        status: "done",
        rationale: "All flags confirmed by external platform acceptance.",
        files_inspected: Array.from(inspectedPaths),
        turns,
      };
    }
    if (ctx.externalAbortSignal?.aborted) {
      return {
        status: "exhausted",
        rationale: "Session interrupted by external control signal.",
        files_inspected: Array.from(inspectedPaths),
        turns,
      };
    }
    // 外部平台每新增确认一枚目标，自动顺延 Lead 编排轮次上限，避免正破冰推进时被轮次硬切
    if (extNow.accepted_flags > lastAcceptedFlags) {
      const deltaFlags = extNow.accepted_flags - lastAcceptedFlags;
      lastAcceptedFlags = extNow.accepted_flags;
      const nextMaxTurns = Math.min(budgetCfg.hardCapTurns, maxTurns + deltaFlags * budgetCfg.progressBonusTurns);
      if (nextMaxTurns > maxTurns) {
        maxTurns = nextMaxTurns;
        ctx.onLeadEvent?.("lead_budget_extended", {
          accepted_flags: extNow.accepted_flags,
          flag_count: extNow.flag_count,
          max_turns: maxTurns,
        });
      }
    }
    if (extNow.remaining_sec <= 15) {
      return {
        status: "timeout",
        rationale: "Challenge time budget exhausted.",
        files_inspected: Array.from(inspectedPaths),
        turns,
      };
    }

    turns += 1;
    const resp = await callLeadLlm();
    if (!resp.ok || !resp.body) {
      // 若 Lead 请求异常但仍有活 Worker 在跑，先等一轮活事件避免白白浪费正在执行的探索
      if (pool.listWorkers().some((w) => w.status === "running")) {
        await pool.waitEvents({ mode: "all", timeout_sec: 45 });
      }
      return {
        status: isFlagGoalComplete(store.acceptedFlagCount(), ch.flag_count) ? "done" : "error",
        rationale: `Lead LLM error: ${resp.err ?? "unknown"}`,
        files_inspected: Array.from(inspectedPaths),
        turns,
      };
    }

    const choices = Array.isArray(resp.body.choices)
      ? (resp.body.choices as Array<{
          message?: {
            content?: string;
            reasoning_content?: string;
            reasoning?: string;
            tool_calls?: LeadToolCall[];
          };
        }>)
      : [];
    const msg = choices[0]?.message;
    const toolCalls = Array.isArray(msg?.tool_calls) ? msg!.tool_calls : [];

    // 思考模型多轮工具调用必须原样回传 reasoning_content，防止 DeepSeek/GLM 思考端点报 400 或破坏前缀缓存
    const buildAssistantMsg = (withTools: boolean): Record<string, unknown> => {
      const out: Record<string, unknown> = withTools
        ? { role: "assistant", content: msg?.content ?? null, tool_calls: toolCalls }
        : { role: "assistant", content: String(msg?.content ?? "") };
      if (typeof msg?.reasoning_content === "string") {
        out.reasoning_content = msg.reasoning_content;
      } else if (typeof msg?.reasoning === "string") {
        out.reasoning = msg.reasoning;
      }
      return out;
    };

    if (toolCalls.length === 0) {
      consecutiveNoToolTurns += 1;
      const textContent = String(msg?.content ?? "");
      messages.push(buildAssistantMsg(false));

      const activeNow = pool.listWorkers().filter((w) => w.status === "running").length;
      if (activeNow > 0 && consecutiveNoToolTurns <= 2) {
        messages.push({
          role: "user",
          content: `${activeNow} worker(s) are still running. Do NOT stop with plain text — call wait_events, read_file, steer_worker, stop_worker, spawn_workers, or finish_session.`,
        });
        continue;
      }
      if (pool.getStats().totalSpawns === 0 && consecutiveNoToolTurns === 1) {
        messages.push({
          role: "user",
          content: "You have not spawned any execution workers yet. Use spawn_workers to dispatch 1+ workers against the target, or call finish_session if genuinely impossible.",
        });
        continue;
      }
      return {
        status: isFlagGoalComplete(store.acceptedFlagCount(), ch.flag_count)
          ? "done"
          : isOpenAssessment
            ? "done"
            : ctx.pass === 1
              ? "park"
              : "exhausted",
        rationale: textContent.slice(0, 240) || "Lead stopped without further tool calls.",
        files_inspected: Array.from(inspectedPaths),
        turns,
      };
    }

    consecutiveNoToolTurns = 0;
    messages.push(buildAssistantMsg(true));

    let finishedResult: LiveLeadResult | null = null;
    const boundedCalls = toolCalls.slice(0, 8);

    const buildLeadBudgetSnapshot = () => {
      const extCur = pool.getExternalStatus();
      const st = pool.getStats();
      const activeCur = pool.listWorkers().filter((w) => w.status === "running").length;
      return {
        turn: turns,
        max_turns: maxTurns,
        total_spawns: st.totalSpawns,
        max_total_spawns: pool.maxTotalSpawns,
        active_workers: activeCur,
        idle_slots: Math.max(0, pool.maxActiveWorkers - activeCur),
        remaining_sec: extCur.remaining_sec,
      };
    };

    for (const tc of boundedCalls) {
      const fnName = String(tc.function?.name ?? "");
      let args: Record<string, unknown> = {};
      try {
        args = (JSON.parse(String(tc.function?.arguments ?? "{}")) as Record<string, unknown>) ?? {};
      } catch {
        args = {};
      }

      let toolOutput = "";
      if (fnName === "list_dir") {
        const p = typeof args.path === "string" ? args.path : ".";
        inspectedPaths.add(`ls:${p}`);
        toolOutput = judgeListDir(store.challengeDir, p);
      } else if (fnName === "read_file") {
        const p = typeof args.path === "string" ? args.path : "";
        if (!p) {
          toolOutput = "Error: read_file requires 'path'.";
        } else {
          inspectedPaths.add(p);
          toolOutput = judgeReadFile(
            store.challengeDir,
            p,
            typeof args.start_line === "number" ? args.start_line : undefined,
            typeof args.end_line === "number" ? args.end_line : undefined,
          );
        }
      } else if (fnName === "grep_files") {
        const pat = typeof args.pattern === "string" ? args.pattern : "";
        const p = typeof args.path === "string" ? args.path : ".";
        if (!pat) {
          toolOutput = "Error: grep_files requires 'pattern'.";
        } else {
          inspectedPaths.add(`grep:${p}`);
          toolOutput = judgeGrepFiles(store.challengeDir, pat, p);
        }
      } else if (fnName === "spawn_workers") {
        const rawWorkers = Array.isArray(args.workers) ? (args.workers as LiveWorkerSpawnSpec[]) : [];
        if (rawWorkers.length === 0) {
          toolOutput = JSON.stringify({ error: "workers array must contain at least 1 worker spec." });
        } else {
          const res = await pool.spawnWorkers(rawWorkers);
          toolOutput = JSON.stringify({ ...res, lead_budget: buildLeadBudgetSnapshot() });
        }
      } else if (fnName === "wait_events") {
        const mode = args.mode === "all" ? "all" : "any";
        const timeoutSec = typeof args.timeout_sec === "number" ? args.timeout_sec : undefined;
        const workerIds = Array.isArray(args.worker_ids)
          ? args.worker_ids.filter((id): id is string => typeof id === "string")
          : undefined;
        const res = await pool.waitEvents({ mode, timeout_sec: timeoutSec, worker_ids: workerIds });
        refreshPinwhySnapshotFile(ctx);
        toolOutput = JSON.stringify({ ...res, lead_budget: buildLeadBudgetSnapshot() });
      } else if (fnName === "steer_worker") {
        const wid = typeof args.worker_id === "string" ? args.worker_id : "";
        const instruction = typeof args.instruction === "string" ? args.instruction : "";
        const attachFiles = Array.isArray(args.attach_files)
          ? args.attach_files.filter((p): p is string => typeof p === "string")
          : undefined;
        if (!wid || !instruction) {
          toolOutput = JSON.stringify({ ok: false, message: "steer_worker requires worker_id and instruction." });
        } else {
          const res = await pool.steerWorker({ worker_id: wid, instruction, attach_files: attachFiles });
          toolOutput = JSON.stringify(res);
        }
      } else if (fnName === "stop_worker") {
        const wid = typeof args.worker_id === "string" ? args.worker_id : "";
        const reason = typeof args.reason === "string" ? args.reason : undefined;
        if (!wid) {
          toolOutput = JSON.stringify({ ok: false, message: "stop_worker requires worker_id." });
        } else {
          const res = await pool.stopWorker({ worker_id: wid, reason });
          refreshPinwhySnapshotFile(ctx);
          toolOutput = JSON.stringify(res);
        }
      } else if (fnName === "finish_session") {
        const rawStatus = String(args.status ?? "park");
        const status: LiveLeadResult["status"] =
          rawStatus === "done" || rawStatus === "park" || rawStatus === "exhausted" ? rawStatus : "park";
        const rationale = String(args.rationale ?? "").slice(0, 320);
        ctx.onLeadEvent?.("lead_finish_requested", { status, rationale });
        toolOutput = JSON.stringify({
          acknowledged: true,
          status,
          external_acceptance: pool.getExternalStatus(),
        });
        finishedResult = {
          status,
          rationale,
          files_inspected: Array.from(inspectedPaths),
          turns,
        };
      } else {
        toolOutput = `Error: unknown tool '${fnName}'.`;
      }

      messages.push({
        role: "tool",
        tool_call_id: tc.id || `lead_tc_${turns}`,
        content: toolOutput,
      });
    }

    if (finishedResult) {
      store.addGlobalCheckpoint(
        `Lead finished (status=${finishedResult.status}, turns=${turns}, inspected=${inspectedPaths.size}, spawns=${pool.getStats().totalSpawns}): ${finishedResult.rationale}`,
        "lead",
      );
      return finishedResult;
    }
  }

  // 若触达最大编排轮次时池内仍有刚派出的活 Worker，先等待一轮收口避免白白掐断最后一路探索
  if (
    !isFlagGoalComplete(store.acceptedFlagCount(), ch.flag_count) &&
    pool.getExternalStatus().remaining_sec > 25 &&
    pool.listWorkers().some((w) => w.status === "running")
  ) {
    await pool.waitEvents({ mode: "all", timeout_sec: 120 });
  }

  return {
    status: isFlagGoalComplete(store.acceptedFlagCount(), ch.flag_count) ? "done" : "exhausted",
    rationale: `Reached max Lead turns (${maxTurns}).`,
    files_inspected: Array.from(inspectedPaths),
    turns,
  };
}
