import { patchNode, replay } from "../../vendor/pinwhy-core/lib/core.js";
import type { ChallengeStateStore } from "../kernel/state_store.js";
import type { Challenge, ReasonDecision } from "../kernel/types.js";
import { sleep } from "../kernel/utils.js";

const REASONER_SYSTEM_PROMPT = `You are an Uncorrelated Security Critic, Graph Consolidator & Investment Decider.
You see ONLY a freshly consolidated Pinwhy cognitive graph snapshot with zero raw tool noise.
Your 5 mandates:
1. GRAPH CONSOLIDATION: If an open hypothesis is refuted by a confirmed fact or verified observation, list it in "consolidate.markDead" WITH an explicit "evidence_artifact" (e.g. confirmed fact ID "f3: <why refuted>" or artifact path). Bare IDs without valid evidence are rejected by VerifierGate.
2. ANTI-PREMATURE FALSIFICATION: Audit Dead Ends. If a path was abandoned after a single 403/500 without alternate vectors/evasion (and has NOT already been reopened once), include its node ID in "reopenedDeadEnds".
3. EVIDENCE-BASED INVESTMENT DECISION ("investment"):
   - "focus": 1 clear high-leverage breakthrough path needs concentrated execution (saves parallel cost).
   - "expand": 2 to 3 genuinely ORTHOGONAL unexplored frontiers exist with concrete evidence ("hot_fork", distinct "category" values, assign "tier": "sniper" to the hardest/highest-leverage lead and "fast" to others).
   - "stop": ONLY when every independent frontier in Pinwhy is genuinely exhausted with zero evidence-backed leads left (never stop prematurely when concrete unexplored surfaces remain).
4. FOCUS ON CLEAR BREAKTHROUGH: If Live Milestones or Verified Primitives already show RCE/shell, flag file, or admin session, choose "continue" + "investment": "focus" with 1 focused intent.
5. AUTHORITY & SHARED-STATE SAFETY: External platform acceptance is the ONLY completion authority — NEVER return action "done" while flags remain uncaptured (use "park" + "investment": "stop" if exhausted). NEVER propose concurrent destructive intents on a shared live container.

Output ONLY a single valid JSON object matching:
{
  "action": "hot_fork" | "continue" | "park",
  "investment": "stop" | "focus" | "expand",
  "consolidate": { "markDead": [{ "id": "hy1", "evidence_artifact": "f3: refuted by confirmed fact", "reason": "short reason" }], "mergeSummary": "optional 1-line synthesis" },
  "intents": [{ "title": "short intent", "detail": "exact non-destructive task", "category": "auth_logic", "tier": "fast" | "sniper", "derivedFrom": ["f1"] }],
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
                      return {
                        id: String(rec.id),
                        ...(typeof rec.evidence_artifact === "string"
                          ? { evidence_artifact: rec.evidence_artifact }
                          : {}),
                        ...(typeof rec.reason === "string" ? { reason: rec.reason } : {}),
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
    return {
      action,
      investment,
      consolidate,
      intents: Array.isArray(obj.intents) ? obj.intents : [],
      reopenedDeadEnds: Array.isArray(obj.reopenedDeadEnds) ? obj.reopenedDeadEnds : [],
      rationale: String(obj.rationale ?? ""),
    };
  } catch {
    return null;
  }
}

export interface ReasonerContext {
  proxyPort: number;
  modelId: string;
  hasUnstartedChallenges: boolean;
}

/**
 * 无噪声战略评估器与去相关评论家（Clean-Context Reasoner & Uncorrelated Critic）：
 * - 先调用 `store.consolidateGraph()` 确定性巩固图谱并计算客观前沿指标，再以纯净快照调用强模型（`x-fruit-role: reasoner`）；
 * - 审核并清理过时假设、对被单次 403/500 过早判死的线索执行一次性复活（`[reopened-once]` 防循环），
 *   并产出下一波次投资策略（`expand` / `focus` / `stop`）及原生 Pinwhy `intent` 节点（附带 `derived-from` 溯源边）。
 */
export async function runReasoner(
  ch: Challenge,
  store: ChallengeStateStore,
  ctx: ReasonerContext,
): Promise<ReasonDecision> {
  const isMultiFlag = ch.flag_count > 1;
  const flagsCaptured = store.acceptedFlagCount();

  if (flagsCaptured >= ch.flag_count) {
    return { action: "done", investment: "stop", intents: [], rationale: "All flags captured." };
  }

  // 第 1 步：在读取图谱做投入/止损决策前，先做确定性图谱巩固（去重假设 + 晋升里程碑 + 计算前沿指纹）
  const metrics = store.consolidateGraph("pre_reason");
  const snapshot = store.renderCompactSnapshot(5500);

  const userPrompt = [
    `Challenge: ${ch.unique_code} (${ch.name})`,
    `Progress: ${flagsCaptured}/${ch.flag_count} flags | Multi-flag killchain: ${isMultiFlag} | Unstarted challenges remaining: ${ctx.hasUnstartedChallenges}`,
    `Consolidated Pinwhy Metrics: facts=${metrics.confirmedFacts} | deadEnds=${metrics.deadEnds} | openHypotheses=${metrics.openHypotheses} | openIntents=${metrics.openIntents} | milestones=${metrics.liveMilestones} | primitives=${metrics.verifiedPrimitives} | endpoints=${metrics.discoveredEndpoints}`,
    "",
    snapshot,
    "",
    isMultiFlag && flagsCaptured > 0
      ? "NOTE: This is a multi-flag killchain with live progress. Prefer 'hot_fork' on the live container rather than 'park'."
      : "Based strictly on the consolidated Pinwhy record above, decide investment ('expand' | 'focus' | 'stop') and action ('hot_fork' | 'continue' | 'park').",
  ].join("\n");

  // 针对 Reasoner 瞬态网络超时或网关 5xx 补 1 次轻量重试，避免单次抖动直接误判为 park
  let res: Response | null = null;
  let lastFetchErr = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const candidate = await fetch(`http://127.0.0.1:${ctx.proxyPort}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer local-proxy",
          "x-fruit-worker-id": "reasoner",
          "x-fruit-role": "reasoner",
          "x-fruit-challenge-code": ch.unique_code,
        },
        body: JSON.stringify({
          model: ctx.modelId,
          stream: false,
          messages: [
            { role: "system", content: REASONER_SYSTEM_PROMPT },
            { role: "user", content: userPrompt },
          ],
        }),
        signal: AbortSignal.timeout(120_000),
      });
      if (candidate.ok) {
        res = candidate;
        break;
      }
      lastFetchErr = `HTTP ${candidate.status}`;
      await candidate.text().catch(() => undefined);
    } catch (err) {
      lastFetchErr = err instanceof Error ? err.message : String(err);
    }
    if (attempt === 0) await sleep(1500);
  }

  if (!res) {
    return {
      action: isMultiFlag && flagsCaptured > 0 ? "hot_fork" : "park",
      intents: [],
      rationale: `Reasoner request failed after retry (${lastFetchErr}); falling back to default action.`,
    };
  }

  const body = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const content = body.choices?.[0]?.message?.content ?? "";
  const decision = parseReasonDecision(content) ?? {
    action: isMultiFlag && flagsCaptured > 0 ? "hot_fork" : "park",
    intents: [],
    rationale: "Failed to parse Reasoner JSON; falling back.",
  };

  // 统一走 ChallengeStateStore.retireHypothesis() 证据门禁关停假设，杜绝 Reasoner 绕过 VerifierGate 裸标 dead
  const gBefore = replay(store.challengeDir);
  for (const rawItem of (decision.consolidate?.markDead ?? []).slice(0, 6)) {
    const item = typeof rawItem === "string" ? { id: rawItem } : rawItem;
    if (!item?.id) continue;
    store.retireHypothesis(
      item.id,
      { evidence_artifact: item.evidence_artifact, reason: item.reason, by: "reasoner" },
      gBefore,
    );
  }

  // 落盘去相关 Critic 的死胡同复活决策（强制校验 [reopened-once] 标记，每条线索最多复活一次防无限打转）
  for (const nodeId of decision.reopenedDeadEnds ?? []) {
    const existing = gBefore.nodes[nodeId];
    if (existing && String(existing.detail ?? "").includes("[reopened-once]")) {
      continue;
    }
    try {
      const nextDetail = existing?.detail
        ? `${existing.detail}\n[reopened-once]`
        : "[reopened-once]";
      patchNode(nodeId, { status: "open", detail: nextDetail }, store.challengeDir, { by: "reasoner" });
    } catch {
      // Ignore unknown node IDs
    }
  }

  // Persist new native Pinwhy `intent` nodes with derived-from hyperedges
  for (const intent of decision.intents.slice(0, 3)) {
    if (!intent?.title) continue;
    const prefix = [
      intent.category ? `[category=${intent.category}]` : "",
      intent.tier ? `[tier=${intent.tier}]` : "",
    ]
      .filter(Boolean)
      .join(" ");
    const fullDetail = prefix ? `${prefix} ${intent.detail || intent.title}` : intent.detail || intent.title;
    store.createIntent(intent.title, fullDetail, intent.derivedFrom ?? []);
  }

  store.addGlobalCheckpoint(
    `Reasoner action=${decision.action}: created ${decision.intents.length} intent(s), reopened ${(decision.reopenedDeadEnds ?? []).length} dead-end(s). ${decision.rationale}`,
    "reason",
  );

  return decision;
}
