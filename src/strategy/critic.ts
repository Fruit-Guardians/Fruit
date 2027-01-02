/**
 * 稀疏反锚定独立评审器（Sparse Anti-Anchoring Critic，仅在软引导模式下工作）：
 * - 设计动机：当主 Lead 长时间陷入单一思路或跨 Pass 交接时，提供一份无上下文偏见、非强制的第二视角诊断卡，
 *   揭示隐含假设、标明已穷尽路径并给出 2 条正交候选方向，同时完整保留 Lead 的执行自主权（软引导、不限模型发挥）。
 * - 两个受控触发点（均 Fail-Open，绝不阻塞或打断主线）：
 *   1. Trigger A（`pass2_handoff`）：Pass 1 -> Pass 2 切入前短暂调用（硬超时 45s），将建议卡注入 Pass 2 初始提示；
 *   2. Trigger B（`stagnation`）：单 Pass 内满足 4 项保守停滞条件时后台异步运行（每 Pass 最多 1 次），
 *      产出后经 Lead 专属 `[TEAM SYNC]` 动态尾部送达，零 Prefix Cache 破坏。
 */
import fs from "node:fs";
import path from "node:path";
import { buildChallengeFileIndex } from "../kernel/state/evidence_index.js";
import { projectActivePinwhy } from "../kernel/state/pinwhy_projection.js";
import { canonicalizePriorEpochText } from "../kernel/state/snapshot_renderer.js";
import type { ChallengeStateStore } from "../kernel/state/state_store.js";
import type { Challenge, CriticRunInput, CriticRunResult, CriticVerdict, PreflightResult } from "../kernel/core/types.js";
import { executeJudgeReadOnlyTool, JUDGE_READONLY_TOOLS, type JudgeToolCall } from "./reasoner.js";

const MAX_CRITIC_TOOL_ROUNDS = 3;
export const DEFAULT_CRITIC_TIMEOUT_MS = 90_000;
export const DEFAULT_ASYNC_CRITIC_TIMEOUT_MS = 120_000;
/** 建议卡软引导总长上限（实测 1200 字会频繁腰斩第 3 段 first_check 命令；2400 字足以完整保留 2 条正交方向与可执行首步命令） */
export const MAX_CRITIC_BRIEF_CHARS = 2400;

export interface CriticHypothesis {
  hypothesis: string;
  first_check: string;
}

export interface CriticReport {
  /** 语义体检结论：Trigger B 判定 `on_track` 时静默放行，不向正在稳步推进的 Lead 注入冗余提示 */
  verdict: CriticVerdict;
  hidden_assumptions: string[];
  exhausted_paths: string[];
  orthogonal_hypotheses: CriticHypothesis[];
  dispatch_hint: string;
}

export interface SparseCriticContext {
  proxyPort: number;
  proxyAuthToken?: string;
  modelId: string;
  /** 可选覆盖总墙钟硬超时（毫秒，默认 45000ms） */
  timeoutMs?: number;
}

const CRITIC_SYSTEM_PROMPT = `You are an independent, unanchored second-opinion technical reviewer (Sparse Critic).
You are invoked ONLY when a primary Lead agent is starting a fresh second pass or reaches a periodic workload cadence check-in.
Your role is strictly ADVISORY (soft guidance): you do NOT command or restrict the Lead; you help surface blind spots and orthogonal ideas while the Lead retains full autonomy.

You have read-only tools (list_dir, read_file, grep_files) to inspect challenge files, ro/ sources, assets.json, or execution logs (up to 3 inspection rounds).
First judge semantically from concrete workspace evidence:
- On a cadence check-in (trigger=stagnation): if the Lead is demonstrably making steady, verified progress toward the goal without tunnel vision, set "verdict": "on_track" and leave arrays empty so you stay completely silent and do not distract the Lead.
- If the Lead is repeating unproductive steps, anchored on an unverified assumption, missing an obvious orthogonal angle, OR on trigger=pass2_handoff (where Pass 1 already failed to finish), set "verdict": "needs_second_opinion" and focus on:
1. hidden_assumptions (1-2 concise items): unverified premises prior attempts silently treated as true.
2. exhausted_paths (1-3 concise items): concrete failed/unproductive approaches or disproved hypotheses to avoid repeating (do NOT list completed productive analysis steps here).
3. orthogonal_hypotheses (exactly 1-2 items): genuinely distinct, untested technical angles with a concrete, fast first_check (command/file/endpoint).
4. dispatch_hint (1 short sentence): soft suggestion on whether Lead should test directly or spawn an unanchored team_spawn(mode='clean') teammate.

Rules:
- Never cite expired prior-epoch IPs; always reference current active targets or logical target_0..N aliases.
- Keep every item ultra-dense and concrete (no filler prose).
- Output ONLY a single valid JSON object matching:
{
  "verdict": "on_track | needs_second_opinion",
  "hidden_assumptions": ["short assumption 1"],
  "exhausted_paths": ["short exhausted path 1"],
  "orthogonal_hypotheses": [
    { "hypothesis": "distinct angle 1", "first_check": "concrete 1-step check" },
    { "hypothesis": "distinct angle 2", "first_check": "concrete 1-step check" }
  ],
  "dispatch_hint": "optional soft dispatch suggestion"
}`;

function clampStr(v: unknown, maxLen: number): string {
  if (typeof v !== "string") return "";
  return v.replace(/\s+/g, " ").trim().slice(0, maxLen);
}

/** 宽容解析 Critic 返回的 JSON 报告，过滤空白条目并强制长度上界 */
export function parseCriticReport(raw: string): CriticReport | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;

  try {
    const obj = JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;

    const rawVerdict = typeof obj.verdict === "string" ? obj.verdict.trim().toLowerCase() : "";
    const verdict: CriticVerdict = rawVerdict === "on_track" ? "on_track" : "needs_second_opinion";

    const hidden_assumptions = Array.isArray(obj.hidden_assumptions)
      ? obj.hidden_assumptions.map((x) => clampStr(x, 280)).filter(Boolean).slice(0, 2)
      : [];
    const exhausted_paths = Array.isArray(obj.exhausted_paths)
      ? obj.exhausted_paths.map((x) => clampStr(x, 260)).filter(Boolean).slice(0, 3)
      : [];
    const orthogonal_hypotheses: CriticHypothesis[] = Array.isArray(obj.orthogonal_hypotheses)
      ? obj.orthogonal_hypotheses
          .map((item) => {
            if (typeof item === "string") {
              const h = clampStr(item, 280);
              return h ? { hypothesis: h, first_check: "" } : null;
            }
            if (!item || typeof item !== "object") return null;
            const rec = item as Record<string, unknown>;
            const hypothesis = clampStr(rec.hypothesis ?? rec.angle ?? rec.title, 280);
            const first_check = clampStr(rec.first_check ?? rec.check ?? rec.step, 320);
            if (!hypothesis) return null;
            return { hypothesis, first_check };
          })
          .filter((x): x is CriticHypothesis => x !== null)
          .slice(0, 2)
      : [];
    const dispatch_hint = clampStr(obj.dispatch_hint, 240);

    if (verdict === "on_track") {
      return {
        verdict: "on_track",
        hidden_assumptions: [],
        exhausted_paths: [],
        orthogonal_hypotheses: [],
        dispatch_hint: "",
      };
    }

    if (
      hidden_assumptions.length === 0 &&
      exhausted_paths.length === 0 &&
      orthogonal_hypotheses.length === 0 &&
      !dispatch_hint
    ) {
      return null;
    }
    return { verdict, hidden_assumptions, exhausted_paths, orthogonal_hypotheses, dispatch_hint };
  } catch {
    return null;
  }
}

/** 优先在换行边界截断文本，避免把可执行命令或反引号代码块腰斩在半截；单行超长时退化为字符截断 */
function truncateAtLineBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const suffix = "\n...";
  const cutBudget = Math.max(0, maxChars - suffix.length);
  const head = text.slice(0, cutBudget);
  const lastNl = head.lastIndexOf("\n");
  // 若换行截断能保留至少 60% 预算且至少保留 2 行，优先整行截断以保护命令完整性
  if (lastNl >= Math.floor(cutBudget * 0.6) && head.slice(0, lastNl).includes("\n")) {
    return `${head.slice(0, lastNl).trimEnd()}${suffix}`;
  }
  return `${text.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

/** 将结构化 Critic 报告渲染为严格 <= maxChars（默认 2400 字）的软引导 Markdown 建议卡 */
export function formatCriticBriefMarkdown(
  report: CriticReport,
  maxChars = MAX_CRITIC_BRIEF_CHARS,
): string {
  const lines: string[] = [
    "_Advisory second opinion (soft guidance — Lead retains full autonomy to adopt, adapt, or ignore)._",
  ];
  if (report.hidden_assumptions.length > 0) {
    lines.push("- **Hidden assumptions to question**:");
    for (const a of report.hidden_assumptions) lines.push(`  - ${a}`);
  }
  if (report.exhausted_paths.length > 0) {
    lines.push("- **Likely exhausted paths**:");
    for (const p of report.exhausted_paths) lines.push(`  - ${p}`);
  }
  if (report.orthogonal_hypotheses.length > 0) {
    lines.push("- **Orthogonal untested angles**:");
    for (const h of report.orthogonal_hypotheses) {
      lines.push(`  - ${h.hypothesis}${h.first_check ? ` -> first check: \`${h.first_check}\`` : ""}`);
    }
  }
  if (report.dispatch_hint) {
    lines.push(`- **Optional dispatch hint**: ${report.dispatch_hint}`);
  }
  return truncateAtLineBoundary(lines.join("\n").trim(), maxChars);
}

/** 将 Critic 简报格式化为 Lead 专属单条 `[TEAM SYNC]` 动态尾部通知（零 Prefix Cache 破坏，严格控长） */
export function formatCriticTeamSyncNotice(
  briefMarkdown: string,
  artifactRelPath?: string,
  maxChars = MAX_CRITIC_BRIEF_CHARS,
): string {
  const refSuffix = artifactRelPath ? `\n(Archived at ${artifactRelPath})` : "";
  const header = "[TEAM SYNC] [CRITIC ADVISORY — optional second opinion; Lead retains full autonomy]\n";
  const bodyBudget = Math.max(120, maxChars - header.length - refSuffix.length);
  const body = truncateAtLineBoundary(briefMarkdown, bodyBudget);
  return `${header}${body}${refSuffix}`;
}

function buildCriticUserPrompt(
  ch: Challenge,
  store: ChallengeStateStore,
  preflight: PreflightResult,
  input: CriticRunInput,
): string {
  const assets = store.getAssets();
  const curEpoch = assets.instance_epoch;
  const activeTargets = store.getActiveTargets();
  const activeView = projectActivePinwhy(store.challengeDir);

  const openBlockers = activeView.blockers
    .slice(0, 5)
    .map((b) =>
      canonicalizePriorEpochText(
        `- [${b.id}] ${String(b.title ?? "").slice(0, 140)}${b.detail ? ` — ${String(b.detail).slice(0, 220)}` : ""}`,
        assets,
      ),
    );

  const verifiedFacts = activeView.facts
    .slice(0, 10)
    .map((f) =>
      canonicalizePriorEpochText(
        `- [${f.id}] ${String(f.title ?? "").slice(0, 140)}${f.detail ? ` — ${String(f.detail).slice(0, 260)}` : ""}`,
        assets,
      ),
    );

  const deadEnds = activeView.deadEnds
    .slice(0, 10)
    .map((d) => {
      const scope = String(d.excluded_scope ?? "").trim();
      return canonicalizePriorEpochText(
        `- [${d.id}] ${String(d.title ?? "").slice(0, 140)}${scope ? ` [scope=${scope.slice(0, 90)}]` : ""}${d.detail ? ` — ${String(d.detail).slice(0, 220)}` : ""}`,
        assets,
      );
    });

  const validCreds = assets.credentials
    .filter((c) => c.epoch === curEpoch)
    .slice(-5)
    .map((c) => `- Cred [${c.kind}] principal=${c.principal} scope=${c.scope}`);
  const recentEndpoints = assets.endpoints
    .slice(-12)
    .map((e) => `${e.method} ${e.path}${e.status ? `(${e.status})` : ""}`);

  let priorHandoff = "";
  if (input.trigger === "pass2_handoff") {
    try {
      const handoffPath = path.join(store.artifactsDir, "lead_handoff.md");
      if (fs.existsSync(handoffPath)) {
        priorHandoff = canonicalizePriorEpochText(
          fs.readFileSync(handoffPath, "utf-8").trim().slice(0, 1800),
          assets,
        );
      }
    } catch {
      // Handoff optional
    }
  }

  const fileIndex = buildChallengeFileIndex(store.challengeDir, { excludeInternalLogs: true }).slice(0, 2600);

  const isOpenAssessment = ch.flag_count <= 0;
  const verifiedFindingsCount = isOpenAssessment
    ? activeView.findings.filter((n) => n.status === "confirmed").length
    : 0;
  const sections: string[] = [
    isOpenAssessment
      ? `Trigger: ${input.trigger} | Mission: ${ch.unique_code} (${ch.name}) | Pass: ${input.pass} | Verified Findings: ${verifiedFindingsCount} (open security assessment)`
      : `Trigger: ${input.trigger} | Challenge: ${ch.unique_code} (${ch.name}) | Pass: ${input.pass} | Flags: ${store.acceptedFlagCount()}/${ch.flag_count}`,
    ...(isOpenAssessment ? [`Mission Goal: ${ch.description.slice(0, 400)}`] : []),
    `Current Active Targets (epoch ${curEpoch}): ${activeTargets.join(", ") || "(local/static)"}`,
    "",
    "## Preflight Summary",
    canonicalizePriorEpochText(preflight.briefing.slice(0, 2200), assets),
  ];

  if (validCreds.length > 0 || recentEndpoints.length > 0) {
    sections.push("", "## Current Epoch Assets");
    if (validCreds.length > 0) sections.push(...validCreds);
    if (recentEndpoints.length > 0) sections.push(`- Observed endpoints: ${recentEndpoints.join(", ")}`);
  }
  if (openBlockers.length > 0) {
    sections.push("", "## Open Blocking Anomalies", ...openBlockers);
  }
  if (verifiedFacts.length > 0) {
    sections.push("", "## Confirmed Facts", ...verifiedFacts);
  }
  if (deadEnds.length > 0) {
    sections.push("", "## Confirmed Dead Ends", ...deadEnds);
  }
  if (priorHandoff) {
    sections.push("", "## Prior Pass Handoff Summary", priorHandoff);
  }
  if (input.recentSummary?.trim()) {
    sections.push(
      "",
      "## Recent Stagnation Context",
      canonicalizePriorEpochText(input.recentSummary.trim().slice(0, 1200), assets),
    );
  }

  sections.push(
    "",
    fileIndex,
    "",
    ...(input.trigger === "pass2_handoff"
      ? [
          "Note: Pass 2 Lead starts with a clean blank context (de-anchored from Pass 1 narrative, while ro/ and verified artifacts remain readable on disk); base all first_check commands on ro/, current active targets, or fresh verifiable commands.",
        ]
      : []),
    "Optionally inspect up to 3 relevant files (e.g. ro/* or recent execution traces) if helpful, then output ONLY the compact JSON brief.",
  );
  return sections.join("\n");
}

/**
 * 运行稀疏反锚定 Critic（严格受总超时与中止信号保护，任何故障均 Fail-Open 返回 `ok: false`）。
 */
export async function runSparseCritic(
  ch: Challenge,
  store: ChallengeStateStore,
  preflight: PreflightResult,
  input: CriticRunInput,
  ctx: SparseCriticContext,
): Promise<CriticRunResult> {
  const startedAt = Date.now();
  const defaultTimeout = input.trigger === "stagnation" ? DEFAULT_ASYNC_CRITIC_TIMEOUT_MS : DEFAULT_CRITIC_TIMEOUT_MS;
  const timeoutMs = Math.max(2_000, ctx.timeoutMs ?? defaultTimeout);
  const inspectedPaths = new Set<string>();

  if (input.signal?.aborted) {
    return { ok: false, reason: "aborted", durationMs: 0, filesInspected: [] };
  }

  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  input.signal?.addEventListener("abort", onParentAbort, { once: true });
  const wallTimer = setTimeout(() => controller.abort(), timeoutMs);
  wallTimer.unref?.();

  try {
    const userPrompt = buildCriticUserPrompt(ch, store, preflight, input);
    const messages: Array<Record<string, unknown>> = [
      { role: "system", content: CRITIC_SYSTEM_PROMPT },
      { role: "user", content: userPrompt },
    ];

    let finalContent = "";
    let lastErr = "";

    for (let round = 0; round <= MAX_CRITIC_TOOL_ROUNDS; round++) {
      if (controller.signal.aborted) {
        return {
          ok: false,
          reason: input.signal?.aborted ? "aborted" : "timeout",
          durationMs: Date.now() - startedAt,
          filesInspected: Array.from(inspectedPaths),
        };
      }
      const allowTools = round < MAX_CRITIC_TOOL_ROUNDS;
      if (!allowTools) {
        messages.push({
          role: "user",
          content: "Inspection budget reached. Output ONLY the compact JSON advisory brief now.",
        });
      }

      let body: Record<string, unknown> | undefined;
      try {
        const payload: Record<string, unknown> = {
          model: ctx.modelId,
          stream: false,
          messages,
          ...(allowTools ? { tools: JUDGE_READONLY_TOOLS, tool_choice: "auto" } : {}),
        };
        const resp = await fetch(`http://127.0.0.1:${ctx.proxyPort}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${ctx.proxyAuthToken || "local-proxy"}`,
            "x-fruit-worker-id": "critic",
            "x-fruit-role": "reasoner",
            "x-fruit-challenge-code": ch.unique_code,
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        if (!resp.ok) {
          lastErr = `HTTP ${resp.status}`;
          await resp.text().catch(() => undefined);
          break;
        }
        body = (await resp.json()) as Record<string, unknown>;
      } catch (err) {
        lastErr = controller.signal.aborted
          ? input.signal?.aborted
            ? "aborted"
            : "timeout"
          : err instanceof Error
            ? err.message
            : String(err);
        break;
      }

      const choices = Array.isArray(body.choices)
        ? (body.choices as Array<{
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
        // 必须先截断上限再写入 assistantMsg.tool_calls，避免发出未配对的 tool_call_id 触发 HTTP 400
        const boundedCalls = toolCalls.slice(0, 4);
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
            tool_call_id: tc.id || `critic_tc_${round}`,
            content: toolOut,
          });
        }
        continue;
      }

      finalContent = String(msg?.content ?? "");
      break;
    }

    if (!finalContent) {
      return {
        ok: false,
        reason: lastErr || "empty_response",
        durationMs: Date.now() - startedAt,
        filesInspected: Array.from(inspectedPaths),
      };
    }

    const report = parseCriticReport(finalContent);
    if (!report) {
      return {
        ok: false,
        reason: "parse_error",
        durationMs: Date.now() - startedAt,
        filesInspected: Array.from(inspectedPaths),
      };
    }

    // Trigger B 节律体检若语义判定 Lead 正在稳步推进（on_track），直接静默放行、绝不向 Lead 注入冗余建议卡
    if (input.trigger === "stagnation" && report.verdict === "on_track") {
      return {
        ok: true,
        verdict: "on_track",
        durationMs: Date.now() - startedAt,
        filesInspected: Array.from(inspectedPaths),
      };
    }

    // 二次防线：对 Critic 产出的建议文本再过一次当前 Epoch 主机规范化，杜绝旧容器 IP 残留
    const briefMarkdown = canonicalizePriorEpochText(
      formatCriticBriefMarkdown(report, MAX_CRITIC_BRIEF_CHARS),
      store.getAssets(),
    );

    return {
      ok: true,
      verdict: "needs_second_opinion",
      briefMarkdown,
      exhaustedPaths: report.exhausted_paths.map((p) => canonicalizePriorEpochText(p, store.getAssets())),
      durationMs: Date.now() - startedAt,
      filesInspected: Array.from(inspectedPaths),
    };
  } finally {
    clearTimeout(wallTimer);
    input.signal?.removeEventListener("abort", onParentAbort);
  }
}
