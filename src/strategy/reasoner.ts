import fs from "node:fs";
import path from "node:path";
import { patchNode, replay } from "../../src/vendor/pinwhy-core/lib/core.js";
import {
  buildChallengeFileIndex,
  judgeGrepFiles,
  judgeListDir,
  judgeReadFile,
} from "../kernel/state/evidence_index.js";
import type { ChallengeStateStore } from "../kernel/state/state_store.js";
import type {
  Challenge,
  DelegateContextMode,
  ProgressVerdict,
  ReasonDecision,
  ReasonIntentSpec,
  ReasonRunMeta,
} from "../kernel/core/types.js";
import { isFlagGoalComplete, sleep } from "../kernel/core/utils.js";
import { normalizeFailureClass } from "../kernel/state/evidence_gate.js";

const MAX_JUDGE_INSPECT_ROUNDS = 5;

export const JUDGE_READONLY_TOOLS = [
  {
    type: "function",
    function: {
      name: "list_dir",
      description: "List files and subdirectories inside the challenge directory (e.g. '.', 'ro', 'artifacts', 'workers').",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative directory path inside challenge dir (default '.')." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a slice of any file inside the challenge directory (execution traces, pinwhy_snapshot.md, assets.json, ro/*, worker logs).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path inside challenge dir." },
          start_line: { type: "number", description: "1-based start line (default 1)." },
          end_line: { type: "number", description: "1-based end line (default start_line + 199)." },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "grep_files",
      description: "Search for a regex or keyword across files inside the challenge directory.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Case-insensitive regex or text pattern." },
          path: { type: "string", description: "Optional relative file or directory to scope the search (default '.')." },
        },
        required: ["pattern"],
      },
    },
  },
];

const REASONER_SYSTEM_PROMPT = `You are an Autonomous Progress Judge, Uncorrelated Critic & Team Orchestrator.
You are given an OBJECTIVE FILE INDEX of the challenge directory (original ro/ inputs, latest first-hand execution traces artifacts/exec_*.md, assets.json, artifacts/pinwhy_snapshot.md, and worker outputs).
You have read-only tools (list_dir, read_file, grep_files) to inspect ANY files you choose before making your judgment.

Your 5 mandates:
1. FIRST-HAND PROGRESS JUDGMENT ("progress_verdict"): Inspect the latest execution records and evidence files yourself rather than trusting bare counters or script filenames. Judge honestly:
   - "breakthrough": verified substantive technical advance proven by first-hand observations (cite concrete file/output in "evidence_basis"). Set "grant_time_extension": true ONLY if a genuine breakthrough is close to capturing the flag and needs extra budget.
   - "narrowing": meaningful hypothesis elimination or narrowed surface, but no decisive exploit/foothold yet.
   - "stagnant": spinning in circles, repeating errors, writing unverified scratch scripts without real impact, or trapped in a wrong framing.
2. CONTEXT ASSEMBLY & ORCHESTRATION ("intents"): Decide how many workers to run next (1 for "focus", 2-3 orthogonal lanes for "expand") and customize each worker's context:
   - "context_mode": "shared_facts" (inherit verified snapshot to push a clear breakthrough) OR "clean" (fresh unanchored eyes — blank initial context without prior unverified hypotheses/dead-ends; ideal when prior framing looks stagnant or biased!) OR "assets_only" (anti-anchor: only hard assets, highest capability, blocking anomalies and scoped tried methods — no broad dead-end narrative).
   - "boundaries": explicit scope boundaries (what NOT to touch/overlap).
   - "focus_files": exact relative paths (from ro/ or artifacts/) you inspected and want injected into that worker's initial prompt.
3. GRAPH CONSOLIDATION: Only list an open hypothesis in "consolidate.markDead" WITH an explicit "evidence_artifact" (confirmed fact ID "f3: ..." or artifact proof), "excluded_scope" describing the exact payloads/parameters/conditions tested, "failure_class" (access_denied|unmet_precondition|no_observable_effect|input_rejected), and "target_scope" (service/host/endpoint/component entity). Bare IDs, missing evidence, or missing structured scope are rejected by VerifierGate.
4. ANTI-PREMATURE FALSIFICATION: Reopen any dead-end prematurely closed after a single 403/500/404/empty-result without alternate vectors, respecting per-prerequisite-tier revival limits.
5. AUTHORITY & SHARED-STATE SAFETY: External platform acceptance is the ONLY completion authority — NEVER return action "done" while flags remain uncaptured (use "park" + "investment": "stop" if genuinely exhausted). NEVER propose concurrent destructive intents on a shared live container.

After inspecting the files you need, output ONLY a single valid JSON object matching:
{
  "progress_verdict": "breakthrough" | "narrowing" | "stagnant",
  "evidence_basis": "concrete file path + first-hand observation supporting progress_verdict",
  "grant_time_extension": false,
  "action": "hot_fork" | "continue" | "park",
  "investment": "stop" | "focus" | "expand",
  "consolidate": { "markDead": [{ "id": "hy1", "evidence_artifact": "f3: refuted by confirmed fact", "reason": "short reason", "excluded_scope": "exact payloads/params/conditions tested", "failure_class": "access_denied|unmet_precondition|no_observable_effect|input_rejected", "target_scope": "service/host/endpoint/component entity" }], "mergeSummary": "optional 1-line synthesis" },
  "intents": [{
    "title": "short intent",
    "detail": "exact non-destructive task",
    "category": "auth_logic",
    "tier": "fast" | "sniper",
    "context_mode": "shared_facts" | "clean" | "assets_only",
    "boundaries": "what NOT to overlap or touch",
    "focus_files": ["ro/app.py"],
    "derivedFrom": ["f1"]
  }],
  "reopenedDeadEnds": ["hy2"],
  "rationale": "1-2 sentence justification"
}`;

export function parseReasonDecision(raw: string): ReasonDecision | null {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;

  try {
    const obj = JSON.parse(candidate.slice(start, end + 1)) as Partial<ReasonDecision>;
    const action =
      obj.action === "hot_fork" ||
      obj.action === "continue" ||
      obj.action === "park" ||
      obj.action === "done"
        ? obj.action
        : "continue";
    const investment =
      obj.investment === "stop" || obj.investment === "focus" || obj.investment === "expand"
        ? obj.investment
        : undefined;
    const progress_verdict: ProgressVerdict | undefined =
      obj.progress_verdict === "breakthrough" ||
      obj.progress_verdict === "narrowing" ||
      obj.progress_verdict === "stagnant"
        ? obj.progress_verdict
        : undefined;
    const evidence_basis =
      typeof obj.evidence_basis === "string" ? obj.evidence_basis.trim().slice(0, 320) : undefined;
    const grant_time_extension = typeof obj.grant_time_extension === "boolean" ? obj.grant_time_extension : undefined;
    const consolidate =
      obj.consolidate && typeof obj.consolidate === "object"
        ? {
            markDead: Array.isArray(obj.consolidate.markDead)
              ? obj.consolidate.markDead
                  .map((rawItem) => {
                    const item: unknown = rawItem;
                    if (typeof item === "string") return item;
                    if (item && typeof item === "object" && typeof (item as Record<string, unknown>).id === "string") {
                      const rec = item as Record<string, unknown>;
                      const failureClass = normalizeFailureClass(rec.failure_class);
                      return {
                        id: String(rec.id),
                        ...(typeof rec.evidence_artifact === "string"
                          ? { evidence_artifact: rec.evidence_artifact }
                          : {}),
                        ...(typeof rec.reason === "string" ? { reason: rec.reason } : {}),
                        ...(typeof rec.excluded_scope === "string" && rec.excluded_scope.trim()
                          ? { excluded_scope: rec.excluded_scope.trim() }
                          : {}),
                        ...(failureClass ? { failure_class: failureClass } : {}),
                        ...(typeof rec.target_scope === "string" && rec.target_scope.trim()
                          ? { target_scope: rec.target_scope.trim() }
                          : {}),
                      };
                    }
                    return null;
                  })
                  .filter((x): x is NonNullable<typeof x> => x !== null)
              : undefined,
            mergeSummary:
              typeof obj.consolidate.mergeSummary === "string"
                ? obj.consolidate.mergeSummary.slice(0, 240)
                : undefined,
          }
        : undefined;

    const intents: ReasonIntentSpec[] = Array.isArray(obj.intents)
      ? obj.intents
          .filter((it): it is ReasonIntentSpec => Boolean(it && typeof it === "object" && typeof it.title === "string"))
          .map((it) => {
            const cm: DelegateContextMode | undefined =
              it.context_mode === "clean" || it.context_mode === "shared_facts" || it.context_mode === "assets_only"
                ? it.context_mode
                : undefined;
            const focusFiles = Array.isArray(it.focus_files)
              ? it.focus_files.filter((p): p is string => typeof p === "string" && p.trim().length > 0).slice(0, 6)
              : undefined;
            return {
              title: String(it.title),
              detail: String(it.detail ?? it.title),
              derivedFrom: Array.isArray(it.derivedFrom) ? it.derivedFrom.map(String) : undefined,
              category: typeof it.category === "string" ? it.category : undefined,
              tier: it.tier === "fast" || it.tier === "sniper" ? it.tier : undefined,
              ...(cm ? { context_mode: cm } : {}),
              ...(typeof it.boundaries === "string" && it.boundaries.trim()
                ? { boundaries: it.boundaries.trim().slice(0, 240) }
                : {}),
              ...(focusFiles?.length ? { focus_files: focusFiles } : {}),
            };
          })
      : [];

    return {
      action,
      investment,
      ...(progress_verdict ? { progress_verdict } : {}),
      ...(evidence_basis ? { evidence_basis } : {}),
      ...(grant_time_extension !== undefined ? { grant_time_extension } : {}),
      consolidate,
      intents,
      reopenedDeadEnds: Array.isArray(obj.reopenedDeadEnds) ? obj.reopenedDeadEnds.map(String) : [],
      rationale: String(obj.rationale ?? ""),
    };
  } catch {
    return null;
  }
}

export interface ReasonerContext {
  proxyPort: number;
  proxyAuthToken?: string;
  modelId: string;
  hasUnstartedChallenges: boolean;
  meta?: ReasonRunMeta;
}

export interface JudgeToolCall {
  id: string;
  function?: { name?: string; arguments?: string };
}

export function executeJudgeReadOnlyTool(
  challengeDir: string,
  name: string,
  rawArgs: string,
  inspectedPaths: Set<string>,
): string {
  let args: Record<string, unknown> = {};
  try {
    args = (JSON.parse(rawArgs || "{}") as Record<string, unknown>) ?? {};
  } catch {
    args = {};
  }
  if (name === "list_dir") {
    const p = typeof args.path === "string" ? args.path : ".";
    inspectedPaths.add(`ls:${p}`);
    return judgeListDir(challengeDir, p);
  }
  if (name === "read_file") {
    const p = typeof args.path === "string" ? args.path : "";
    if (!p) return "Error: read_file requires 'path'.";
    inspectedPaths.add(p);
    return judgeReadFile(
      challengeDir,
      p,
      typeof args.start_line === "number" ? args.start_line : undefined,
      typeof args.end_line === "number" ? args.end_line : undefined,
    );
  }
  if (name === "grep_files") {
    const pat = typeof args.pattern === "string" ? args.pattern : "";
    const p = typeof args.path === "string" ? args.path : ".";
    if (!pat) return "Error: grep_files requires 'pattern'.";
    inspectedPaths.add(`grep:${p}`);
    return judgeGrepFiles(challengeDir, pat, p);
  }
  return `Error: unknown read-only tool '${name}'. Available: list_dir, read_file, grep_files.`;
}

/**
 * 自主查阅文件的进展判断与编排 Agent（File-Exploring Judge & Orchestrator）：
 * - 不再由代码预先截断并硬塞二手快照或用机械加减分算进度；
 * - L0 仅提供客观状态与完整文件索引（含 `ro/`、`artifacts/exec_*.md`、`artifacts/pinwhy_snapshot.md`、`assets.json`、`workers/`），
 *   由判断 Agent 通过只读工具（`list_dir` / `read_file` / `grep_files`，上限 5 轮）自主决定查阅哪些原始记录；
 * - 基于一手核验结果输出 `progress_verdict`（取代机械 `goalScore`）及每个下发 Worker 的 `context_mode / boundaries / focus_files`；
 * - 所有假设关停依然统一经 `store.retireHypothesis()` 过 `VerifierGate` 门禁。
 */
export async function runReasoner(
  ch: Challenge,
  store: ChallengeStateStore,
  ctx: ReasonerContext,
): Promise<ReasonDecision> {
  const isOpenAssessment = ch.flag_count <= 0;
  const isMultiFlag = ch.flag_count > 1;
  const flagsCaptured = store.acceptedFlagCount();

  if (isFlagGoalComplete(flagsCaptured, ch.flag_count)) {
    return {
      action: "done",
      investment: "stop",
      progress_verdict: "breakthrough",
      evidence_basis: "platform:all_flags_accepted",
      intents: [],
      rationale: "All flags captured.",
    };
  }

  // 第 1 步：巩固 Pinwhy 图谱，并将最新渲染快照写入 artifacts/pinwhy_snapshot.md 作为普通可查文件，不强塞进 Prompt
  const metrics = store.consolidateGraph("pre_reason");
  const graphSnapshot = isOpenAssessment ? replay(store.challengeDir) : null;
  const verifiedFindingCount = graphSnapshot
    ? Object.values(graphSnapshot.nodes).filter(
        (n) => n.type === "finding" && n.status === "confirmed" && !String(n.title ?? "").startsWith("[BLOCKING]"),
      ).length
    : 0;
  const unverifiedLeadCount = graphSnapshot
    ? Object.values(graphSnapshot.nodes).filter(
        (n) => n.type === "hypothesis" && n.status === "open",
      ).length
    : 0;
  try {
    fs.mkdirSync(store.artifactsDir, { recursive: true });
    fs.writeFileSync(
      path.join(store.artifactsDir, "pinwhy_snapshot.md"),
      store.renderCompactSnapshot(8000),
      "utf-8",
    );
  } catch {
    // Snapshot archival failure must not block reasoning
  }

  const fileIndex = buildChallengeFileIndex(store.challengeDir, {
    recentArtifacts: ctx.meta?.recentArtifacts,
  });

  const userPrompt = [
    isOpenAssessment
      ? `Mission: ${ch.unique_code} (${ch.name}) — Open Authorized Security Assessment (no flags)`
      : `Challenge: ${ch.unique_code} (${ch.name})`,
    ...(isOpenAssessment
      ? [
          `Mission Goal: ${ch.description}`,
          `Assessment Progress: verifiedFindings=${verifiedFindingCount} | openLeads=${unverifiedLeadCount} (finding zero vulnerabilities in a hardened target is valid, and finding one issue does NOT complete the assessment if major authorized surfaces remain untested)`,
        ]
      : [
          `External Acceptance Status: ${flagsCaptured}/${ch.flag_count} flags accepted | Multi-flag killchain: ${isMultiFlag} | Unstarted challenges remaining: ${ctx.hasUnstartedChallenges}`,
        ]),
    ...(ctx.meta
      ? [
          `Execution Context: pass=${ctx.meta.pass} | wave=${ctx.meta.wave} | consecutive_stagnant_waves=${ctx.meta.stagnantWaves} | remaining_sec=${ctx.meta.remainingSec}s`,
          ...(ctx.meta.previousPlanSummary ? [`Previous Plan: ${ctx.meta.previousPlanSummary}`] : []),
        ]
      : []),
    `Consolidated Pinwhy Metrics: facts=${metrics.confirmedFacts} | deadEnds=${metrics.deadEnds} | openHypotheses=${metrics.openHypotheses} | openIntents=${metrics.openIntents} | endpoints=${metrics.discoveredEndpoints}`,
    "",
    fileIndex,
    "",
    isOpenAssessment
      ? "Inspect whichever files you need (especially [LATEST WAVE] execution records, artifacts/pinwhy_snapshot.md, assets.json, or ro/*). Do NOT stop prematurely while major authorized surfaces remain unaudited; dispatch orthogonal investigation waves via 'hot_fork'/'continue' until coverage is complete or budget is nearly exhausted, then output your final JSON judgment."
      : isMultiFlag && flagsCaptured > 0
        ? "Inspect whichever files you need (especially [LATEST WAVE] execution records and artifacts/pinwhy_snapshot.md), then output your final JSON judgment. Note: multi-flag killchain with live progress — prefer 'hot_fork' on the live container rather than 'park'."
        : "Inspect whichever files you need (especially [LATEST WAVE] execution records, artifacts/pinwhy_snapshot.md, assets.json, or ro/*) to accurately judge real progress and assemble the optimal context for the next workers, then output your final JSON judgment.",
  ].join("\n");

  const messages: Array<Record<string, unknown>> = [
    { role: "system", content: REASONER_SYSTEM_PROMPT },
    { role: "user", content: userPrompt },
  ];
  const inspectedPaths = new Set<string>();

  const callJudgeLlm = async (allowTools: boolean): Promise<{ ok: boolean; body?: Record<string, unknown>; err?: string }> => {
    let lastErr = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const payload: Record<string, unknown> = {
          model: ctx.modelId,
          stream: false,
          messages,
          ...(allowTools ? { tools: JUDGE_READONLY_TOOLS, tool_choice: "auto" } : {}),
        };
        const candidate = await fetch(`http://127.0.0.1:${ctx.proxyPort}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${ctx.proxyAuthToken || "local-proxy"}`,
            "x-fruit-worker-id": "reasoner",
            "x-fruit-role": "reasoner",
            "x-fruit-challenge-code": ch.unique_code,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(120_000),
        });
        if (candidate.ok) {
          return { ok: true, body: (await candidate.json()) as Record<string, unknown> };
        }
        lastErr = `HTTP ${candidate.status}`;
        await candidate.text().catch(() => undefined);
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
      }
      if (attempt === 0) await sleep(1500);
    }
    return { ok: false, err: lastErr };
  };

  let finalContent = "";
  let fetchFailedErr = "";

  // 有界只读查阅循环：最多允许 5 轮自主翻看文件，最后 1 轮强制收敛输出 JSON 裁决
  for (let round = 0; round <= MAX_JUDGE_INSPECT_ROUNDS; round++) {
    const allowTools = round < MAX_JUDGE_INSPECT_ROUNDS;
    if (!allowTools) {
      messages.push({
        role: "user",
        content: "Inspection budget reached. Output ONLY the final JSON judgment object now.",
      });
    }
    const resp = await callJudgeLlm(allowTools);
    if (!resp.ok || !resp.body) {
      fetchFailedErr = resp.err ?? "unknown";
      break;
    }
    const choices = Array.isArray(resp.body.choices)
      ? (resp.body.choices as Array<{
          message?: {
            content?: string;
            reasoning_content?: string;
            reasoning?: string;
            tool_calls?: JudgeToolCall[];
          };
        }>)
      : [];
    const msg = choices[0]?.message;
    const toolCalls = allowTools && Array.isArray(msg?.tool_calls) ? msg!.tool_calls : [];

    if (toolCalls.length > 0) {
      // 必须先截断上限再写入 assistantMsg.tool_calls，确保每条 tool_call_id 都有精确对应的 role="tool" 回复，根治 HTTP 400
      const boundedCalls = toolCalls.slice(0, 6);
      const assistantMsg: Record<string, unknown> = {
        role: "assistant",
        content: msg?.content ?? null,
        tool_calls: boundedCalls,
      };
      if (typeof msg?.reasoning_content === "string") {
        assistantMsg.reasoning_content = msg.reasoning_content;
      } else if (typeof msg?.reasoning === "string") {
        assistantMsg.reasoning = msg.reasoning;
      }
      messages.push(assistantMsg);
      for (const tc of boundedCalls) {
        const fnName = String(tc.function?.name ?? "");
        const fnArgs = String(tc.function?.arguments ?? "{}");
        const toolOut = executeJudgeReadOnlyTool(store.challengeDir, fnName, fnArgs, inspectedPaths);
        messages.push({
          role: "tool",
          tool_call_id: tc.id || `judge_tc_${round}`,
          content: toolOut,
        });
      }
      continue;
    }

    finalContent = String(msg?.content ?? "");
    break;
  }

  // 规划器瞬时通信错误或 JSON 解析异常绝不能直接 park 杀死整道任务，降级为保活继续推进（Fail-Open）
  const fallbackAction: ReasonDecision["action"] = isMultiFlag && flagsCaptured > 0 ? "hot_fork" : "continue";
  if (!finalContent && fetchFailedErr) {
    return {
      action: fallbackAction,
      investment: "focus",
      progress_verdict: "narrowing",
      intents: [],
      files_inspected: Array.from(inspectedPaths),
      rationale: `Reasoner request failed after retry (${fetchFailedErr}); falling back to ${fallbackAction} instead of prematurely parking.`,
    };
  }

  const decision = parseReasonDecision(finalContent) ?? {
    action: fallbackAction,
    investment: "focus" as const,
    progress_verdict: "narrowing" as const,
    intents: [],
    rationale: `Failed to parse Reasoner JSON; falling back to ${fallbackAction}.`,
  };
  decision.files_inspected = Array.from(inspectedPaths);

  // 统一走 ChallengeStateStore.retireHypothesis() 证据门禁关停假设，杜绝 Reasoner 绕过 VerifierGate 裸标 dead
  const gBefore = replay(store.challengeDir);
  for (const rawItem of (decision.consolidate?.markDead ?? []).slice(0, 6)) {
    const item = typeof rawItem === "string" ? { id: rawItem } : rawItem;
    if (!item?.id) continue;
    store.retireHypothesis(
      item.id,
      {
        evidence_artifact: item.evidence_artifact,
        reason: item.reason,
        excluded_scope: item.excluded_scope,
        failure_class: item.failure_class,
        target_scope: item.target_scope,
        by: "reasoner",
      },
      gBefore,
    );
  }

  // 落盘去相关 Critic 的死胡同复活决策（强制校验 [reopened-once] 标记，每条线索最多复活一次防无限打转）
  for (const nodeId of decision.reopenedDeadEnds ?? []) {
    store.reopenDeadEndInCurrentTier(nodeId, "reasoner");
  }

  // 持久化原生 Pinwhy `intent` 节点，并编码判断 Agent 指定的上下文配方（context_mode / boundaries / focus_files）
  for (const intent of decision.intents.slice(0, 3)) {
    if (!intent?.title) continue;
    const prefix = [
      intent.category ? `[category=${intent.category}]` : "",
      intent.tier ? `[tier=${intent.tier}]` : "",
      intent.context_mode ? `[context_mode=${intent.context_mode}]` : "",
      intent.boundaries ? `[boundaries=${intent.boundaries.replace(/\]/g, ")")}]` : "",
      intent.focus_files?.length ? `[focus_files=${intent.focus_files.join(",")}]` : "",
    ]
      .filter(Boolean)
      .join(" ");
    const fullDetail = prefix ? `${prefix} ${intent.detail || intent.title}` : intent.detail || intent.title;
    store.createIntent(intent.title, fullDetail, intent.derivedFrom ?? []);
  }

  store.addGlobalCheckpoint(
    `Reasoner action=${decision.action} verdict=${decision.progress_verdict ?? "n/a"} (inspected=${inspectedPaths.size}): created ${decision.intents.length} intent(s), reopened ${(decision.reopenedDeadEnds ?? []).length} dead-end(s). ${decision.rationale}`,
    "reason",
  );

  return decision;
}
