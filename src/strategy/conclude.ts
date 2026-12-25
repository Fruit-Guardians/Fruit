import type { PiRpcWorker } from "../kernel/pi_runner.js";
import type { ChallengeStateStore } from "../kernel/state_store.js";
import type { ConcludeReport } from "../kernel/types.js";
import { readTailText } from "../kernel/utils.js";
import type { ScopeCheckContext } from "../kernel/verifier_gate.js";

const CONCLUDE_INSTRUCTION = `STOP calling any tools. Do NOT run commands.
Based strictly on what you directly observed in this session, output ONLY a single valid JSON object (no extra prose) matching this exact schema:
{
  "confirmed_facts": [{ "title": "short fact", "detail": "concise specifics", "evidence_artifact": "path to artifact log or verbatim response snippet" }],
  "credentials": [{ "kind": "password|token|jwt|ssh_key|cookie", "principal": "user", "secret": "value", "scope": "target/service" }],
  "internal_hosts": [{ "ip": "172.x.x.x", "source": "how discovered", "ports": [8080] }],
  "dead_ends": [{ "title": "path ruled out", "detail": "why ruled out", "evidence_artifact": "artifact path or response proof" }],
  "open_leads": [{ "title": "promising next angle", "detail": "concrete next step" }],
  "artifact_refs": ["relative or absolute artifact paths created"]
}
Rules:
- Every confirmed_fact and dead_end MUST include a real evidence_artifact (file path or verbatim response digest). Claims without evidence will be automatically downgraded to hypotheses.
- Never list Docker bridge default gateways (.1 or .254) as internal_hosts.`;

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
      dead_ends: Array.isArray(obj.dead_ends) ? obj.dead_ends : [],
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
    if (!f?.title) continue;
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
    if (!d?.title) continue;
    const res = store.recordValidatedNode({
      type: "hypothesis",
      title: d.title,
      detail: d.detail,
      status: "dead",
      evidence_artifact: d.evidence_artifact,
      author: workerId,
    });
    if (res.downgraded) downgradedCount += 1;
  }

  for (const lead of report.open_leads) {
    if (!lead?.title) continue;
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

  store.addGlobalCheckpoint(
    `Conclude(${workerId}, reason=${reason}): ${factsWritten} facts (${downgradedCount} downgraded), ${credsWritten} new creds, ${report.open_leads.length} open leads.`,
    reason,
  );

  return { factsWritten, downgradedCount, credsWritten };
}

/**
 * Phase B — Zero-Tax Warm KV-Cache Conclude:
 * Sends 1 normal `prompt` on the EXISTING Pi RPC session keeping identical `tools` and `thinking`
 * configuration so DeepSeek's Prefix Cache stays ~98% warm!
 */
export async function runWarmConclude(
  worker: PiRpcWorker,
  store: ChallengeStateStore,
  scopeCtx: ScopeCheckContext,
  reason: string,
  timeoutMs = 45_000,
): Promise<ConcludeReport | null> {
  if (!worker.isRunning()) return null;
  const reply = await worker.promptAndWait(CONCLUDE_INSTRUCTION, timeoutMs);
  const report = parseConcludeJson(reply);
  if (!report) return null;
  ingestConcludeReport(report, store, scopeCtx, worker.workerId, reason);
  return report;
}

/**
 * Crash Fallback Conclude:
 * Triggered when a Pi worker exits abnormally / OOMs before warm Conclude can run.
 * Reads the tail of trace.jsonl and invokes L0's local LLM proxy directly to salvage facts.
 */
export async function runFallbackConclude(
  proxyPort: number,
  modelId: string,
  store: ChallengeStateStore,
  scopeCtx: ScopeCheckContext,
  workerId: string,
  crashReason: string,
): Promise<ConcludeReport | null> {
  const traceTail = readTailText(store.tracePath, 16_384).slice(-4096);

  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer local-proxy",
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
