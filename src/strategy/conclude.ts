import type { PiRpcWorker } from "../kernel/pi_runner.js";
import type { ChallengeStateStore } from "../kernel/state_store.js";
import type { ConcludeReport } from "../kernel/types.js";
import { readTailText } from "../kernel/utils.js";
import { isFrameworkMetaNoise, type ScopeCheckContext } from "../kernel/verifier_gate.js";

const CONCLUDE_INSTRUCTION = `STOP calling any tools. Do NOT run commands.
Based strictly on what you directly observed in this session, output ONLY a single valid JSON object (no extra prose) matching this exact schema:
{
  "confirmed_facts": [{ "title": "short fact", "detail": "concise specifics", "evidence_artifact": "path to artifact log or verbatim response snippet" }],
  "credentials": [{ "kind": "password|token|jwt|ssh_key|cookie", "principal": "user", "secret": "value", "scope": "target/service" }],
  "internal_hosts": [{ "ip": "172.x.x.x", "source": "how discovered", "ports": [8080] }],
  "pivots": [{ "host": "172.x.x.x", "access": "unauth|user|root|pivot_only", "via": "direct|socks5://127.0.0.1:10808", "pty_session": "shared pty name if open", "reachable_subnets": ["192.168.10.0/24"], "flags_claimed": 1, "note": "role/service" }],
  "dead_ends": [{ "title": "specific tried method ruled out", "detail": "why ruled out", "evidence_artifact": "artifact path or response proof", "excluded_scope": "exact payloads/params/encodings/conditions tested — NEVER claim an entire endpoint/vulnerability class is dead from partial trials", "failure_class": "access_denied|unmet_precondition|no_observable_effect|input_rejected", "target_scope": "affected service/host/endpoint/component identifier" }],
  "blocking_anomalies": [{ "title": "unexplained expected-vs-observed discrepancy", "detail": "why this blocks progress", "expected": "expected behavior", "observed": "observed behavior", "evidence_artifact": "artifact path or response proof" }],
  "open_leads": [{ "title": "promising next angle", "detail": "concrete next step" }],
  "artifact_refs": ["relative or absolute artifact paths created"]
}
Rules:
- Every confirmed_fact and dead_end MUST include a real evidence_artifact (file path or verbatim response digest). Claims without evidence will be automatically downgraded to hypotheses.
- Every dead_end MUST include excluded_scope describing the exact tested payloads/parameters/encoding/conditions; missing or over-broad scope will be auto-downgraded to an open hypothesis instead of poisoning the graph.
- Every dead_end MUST include failure_class (one of access_denied, unmet_precondition, no_observable_effect, input_rejected) and target_scope (the affected service/host/endpoint/component identifier), never inferred from wording quirks.
- Use blocking_anomalies ONLY for mechanism-level blockers that satisfy ALL three: (1) a prerequisite action or bypass is observably in effect (processed/written, boundary passed, or valid input accepted); (2) downstream did not produce the expected effect matching that prerequisite (empty result, state not applied, or still rejected by a downstream check); (3) which layer (decoding, routing, state binding, validation, or downstream service) causes the discrepancy is not yet localized. Ordinary 404/403, missing credentials, or normal dictionary misses are NOT blocking_anomalies; record them as regular dead_ends with excluded_scope.
- Only list verified live hosts (with open ports/services or foothold) in internal_hosts/pivots; never list Docker bridge default gateways (.1 or .254), unresponsive scan IPs, or anonymous/pre-auth captcha cookies.`;

export function parseConcludeJson(raw: string): ConcludeReport | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;

  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;

  try {
    const obj = JSON.parse(candidate.slice(start, end + 1)) as Partial<ConcludeReport>;
    return {
      confirmed_facts: Array.isArray(obj.confirmed_facts) ? obj.confirmed_facts : [],
      credentials: Array.isArray(obj.credentials) ? obj.credentials : [],
      internal_hosts: Array.isArray(obj.internal_hosts) ? obj.internal_hosts : [],
      pivots: Array.isArray(obj.pivots) ? obj.pivots : [],
      dead_ends: Array.isArray(obj.dead_ends) ? obj.dead_ends : [],
      blocking_anomalies: Array.isArray(obj.blocking_anomalies) ? obj.blocking_anomalies : [],
      open_leads: Array.isArray(obj.open_leads) ? obj.open_leads : [],
      artifact_refs: Array.isArray(obj.artifact_refs) ? obj.artifact_refs : [],
    };
  } catch {
    return null;
  }
}

export function ingestConcludeReport(
  report: ConcludeReport,
  store: ChallengeStateStore,
  scopeCtx: ScopeCheckContext,
  workerId: string,
  reason: string,
): { factsWritten: number; downgradedCount: number; credsWritten: number } {
  let factsWritten = 0;
  let downgradedCount = 0;
  let credsWritten = 0;

  for (const f of report.confirmed_facts) {
    if (!f?.title || isFrameworkMetaNoise(`${f.title} ${f.detail ?? ""}`)) continue;
    const res = store.recordValidatedNode({
      type: "fact",
      title: f.title,
      detail: f.detail,
      status: "confirmed",
      evidence_artifact: f.evidence_artifact,
      author: workerId,
    });
    factsWritten += 1;
    if (res.downgraded) downgradedCount += 1;
  }

  for (const d of report.dead_ends) {
    if (!d?.title || isFrameworkMetaNoise(`${d.title} ${d.detail ?? ""}`)) continue;
    const res = store.recordValidatedNode({
      type: "hypothesis",
      title: d.title,
      detail: d.detail,
      status: "dead",
      evidence_artifact: d.evidence_artifact,
      excluded_scope: d.excluded_scope,
      failure_class: d.failure_class,
      target_scope: d.target_scope,
      author: workerId,
    });
    if (res.downgraded) downgradedCount += 1;
  }

  for (const a of report.blocking_anomalies ?? []) {
    if (!a?.title || isFrameworkMetaNoise(`${a.title} ${a.detail ?? ""}`)) continue;
    const anomalyDetail = [
      a.expected ? `Expected: ${a.expected}` : "",
      a.observed ? `Observed: ${a.observed}` : "",
      a.detail ?? "",
    ]
      .filter(Boolean)
      .join("\n");
    store.recordValidatedNode({
      type: "finding",
      title: `[BLOCKING] ${a.title}`,
      detail: anomalyDetail,
      status: "open",
      confidence: "suspected",
      evidence_artifact: a.evidence_artifact,
      author: workerId,
    });
  }

  for (const lead of report.open_leads) {
    if (!lead?.title || isFrameworkMetaNoise(`${lead.title} ${lead.detail ?? ""}`)) continue;
    store.recordValidatedNode({
      type: "hypothesis",
      title: lead.title,
      detail: lead.detail,
      status: "open",
      confidence: "suspected",
      author: workerId,
    });
  }

  for (const cred of report.credentials) {
    if (!cred?.secret) continue;
    if (
      store.upsertCredential(
        {
          kind: cred.kind || "token",
          principal: cred.principal || "unknown",
          secret: cred.secret,
          scope: cred.scope || "target_0",
          source: `conclude:${workerId}`,
        },
        workerId,
      )
    ) {
      credsWritten += 1;
    }
  }

  for (const host of report.internal_hosts) {
    if (!host?.ip) continue;
    store.upsertInternalHost(
      {
        ip: host.ip,
        source: host.source || `conclude:${workerId}`,
        ports: host.ports,
      },
      workerId,
      scopeCtx,
    );
  }

  for (const pivot of report.pivots ?? []) {
    if (!pivot?.host) continue;
    store.upsertPivot(
      {
        host: pivot.host,
        access: pivot.access,
        via: pivot.via,
        pty_session: pivot.pty_session,
        reachable_subnets: pivot.reachable_subnets,
        flags_claimed: pivot.flags_claimed,
        note: pivot.note,
      },
      workerId,
      scopeCtx,
    );
  }

  store.addGlobalCheckpoint(
    `Conclude(${workerId}, reason=${reason}): ${factsWritten} facts (${downgradedCount} downgraded), ${credsWritten} new creds, ${report.open_leads.length} open leads.`,
    reason,
  );

  return { factsWritten, downgradedCount, credsWritten };
}

/** 常规温热总结等待窗口（深度思考长上下文会话在 60s 下易超时退化到冷 fallback，放宽至 120s 保护 KV-Cache） */
export const WARM_CONCLUDE_TIMEOUT_MS = 120_000;
/** Lead 主动止损分支的紧预算温热总结窗口，避免死分支长时间卡住并发槽收尾 */
export const WARM_CONCLUDE_STOP_TIMEOUT_MS = 15_000;

/**
 * Phase B — 零税温热 KV-Cache 总结（Warm Conclude）：
 * 在原 Pi RPC 会话上以完全相同的 `tools` 与 `thinking` 参数发送 1 条纯文本 JSON 提纯指令，
 * 使前缀缓存命中率保持在 ~95%+，提取事实/凭据/内网主机/死胡同并经 `verifier_gate` 入库 Pinwhy。
 */
export async function runWarmConclude(
  worker: PiRpcWorker,
  store: ChallengeStateStore,
  scopeCtx: ScopeCheckContext,
  reason: string,
  timeoutMs?: number,
): Promise<ConcludeReport | null> {
  const ready = () => (typeof worker.canAcceptCommands === "function" ? worker.canAcceptCommands() : worker.isRunning());
  if (!ready()) return null;
  if (worker.wasAbortRequested()) {
    await worker.waitForIdleAfterAbort(2_500);
    if (!ready()) return null;
  }
  const isQuickClose = reason.startsWith("lead_stop:") || reason.startsWith("team_close:");
  const effectiveTimeoutMs = timeoutMs ?? (isQuickClose ? WARM_CONCLUDE_STOP_TIMEOUT_MS : WARM_CONCLUDE_TIMEOUT_MS);
  const reply = await worker.promptAndWait(CONCLUDE_INSTRUCTION, effectiveTimeoutMs);
  const report = parseConcludeJson(reply);
  if (!report) return null;
  ingestConcludeReport(report, store, scopeCtx, worker.workerId, reason);
  return report;
}

/**
 * 崩溃/空回退兜底总结（Fallback Conclude）：
 * 当 Pi Worker 异常退出、OOM 或温热 Conclude 未能产出有效 JSON 时触发，
 * 截取 `trace.jsonl` 尾部直接调用 L0 本地代理抢救已观测事实与凭据，防止探索成果归零。
 */
export async function runFallbackConclude(
  proxyPort: number,
  modelId: string,
  store: ChallengeStateStore,
  scopeCtx: ScopeCheckContext,
  workerId: string,
  crashReason: string,
  proxyAuthToken?: string,
): Promise<ConcludeReport | null> {
  const traceTail = readTailText(store.tracePath, 16_384).slice(-4096);

  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${proxyAuthToken || "local-proxy"}`,
        "x-fruit-worker-id": workerId,
        "x-fruit-role": "conclude",
        "x-fruit-challenge-code": store.getAssets().unique_code,
      },
      body: JSON.stringify({
        model: modelId,
        stream: false,
        messages: [
          {
            role: "system",
            content: "You extract structured findings from a crashed security worker trace.",
          },
          {
            role: "user",
            content: `Worker ${workerId} exited unexpectedly (${crashReason}).\n\nRecent trace tail:\n${traceTail}\n\n${CONCLUDE_INSTRUCTION}`,
          },
        ],
      }),
      signal: AbortSignal.timeout(120_000),
    });
  } catch {
    return null;
  }

  if (!res.ok) return null;
  const body = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = body.choices?.[0]?.message?.content ?? "";
  const report = parseConcludeJson(content);
  if (!report) return null;
  ingestConcludeReport(report, store, scopeCtx, workerId, `fallback_crash:${crashReason}`);
  return report;
}
