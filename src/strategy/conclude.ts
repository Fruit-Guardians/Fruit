import { scanJsonlFile } from "../kernel/core/jsonl_stream.js";
import { buildColdSummaryRequestParams } from "../kernel/llm/model_profile.js";
import type { PiRpcWorker } from "../kernel/runtime/pi_runner.js";
import {
  formatActivePinwhyIndexForConclude,
  isDuplicateMemoryTitle,
  projectActivePinwhy,
} from "../kernel/state/pinwhy_projection.js";
import type { ChallengeStateStore } from "../kernel/state/state_store.js";
import type { ConcludeReport } from "../kernel/core/types.js";
import { readTailText } from "../kernel/core/utils.js";
import { isFrameworkMetaNoise, type ScopeCheckContext } from "../kernel/state/verifier_gate.js";

const CONCLUDE_INSTRUCTION = `STOP calling any tools. Do NOT run commands.
Based strictly on what you directly observed in this session, output ONLY a single valid JSON object (no extra prose) matching this exact schema:
{
  "confirmed_facts": [{ "title": "short NEW fact", "detail": "concise specifics", "evidence_artifact": "path to artifact log or verbatim response snippet", "supersedes": ["optional old fact id e.g. f4 if this replaces/refines it"] }],
  "credentials": [{ "kind": "password|token|jwt|ssh_key|cookie", "principal": "user", "secret": "value", "scope": "target/service" }],
  "internal_hosts": [{ "ip": "172.x.x.x", "source": "how discovered", "ports": [8080] }],
  "pivots": [{ "host": "172.x.x.x", "access": "unauth|user|root|pivot_only", "via": "direct|socks5://127.0.0.1:10808", "pty_session": "shared pty name if open", "reachable_subnets": ["192.168.10.0/24"], "flags_claimed": 1, "note": "role/service" }],
  "dead_ends": [{ "title": "specific tried method ruled out", "detail": "why ruled out", "evidence_artifact": "artifact path or response proof", "excluded_scope": "exact payloads/params/encodings/conditions tested — NEVER claim an entire endpoint/vulnerability class is dead from partial trials", "failure_class": "access_denied|unmet_precondition|no_observable_effect|input_rejected|verified_mitigated", "target_scope": "affected service/host/endpoint/component identifier" }],
  "blocking_anomalies": [{ "title": "unexplained expected-vs-observed discrepancy", "detail": "why this blocks progress", "expected": "expected behavior", "observed": "observed behavior", "evidence_artifact": "artifact path or response proof" }],
  "resolved_blockers": [{ "id": "existing open blocker id e.g. fd2", "reason": "concise root cause / resolution observed this session", "evidence_artifact": "artifact path or verbatim proof" }],
  "open_leads": [{ "title": "promising next angle", "detail": "concrete next step" }],
  "artifact_refs": ["path/to/reusable_script_or_disasm — optional 1-line objective purpose (e.g. client script, disassembly)"]
}
Rules:
- DELTA ONLY: If an Existing Active Pinwhy Index is listed below, emit ONLY newly discovered facts/dead_ends/blockers—do NOT re-copy unchanged facts as "(carried)" duplicates. Use "supersedes" only when replacing an older fact with a more accurate/contradicting measurement, and "resolved_blockers" whenever a previously open [BLOCKING] anomaly was solved or explained.
- Every confirmed_fact and dead_end MUST include a real evidence_artifact (file path or verbatim response digest). Claims without evidence will be automatically downgraded to hypotheses.
- Every dead_end MUST include excluded_scope describing the exact tested payloads/parameters/encoding/conditions; missing or over-broad scope will be quarantined as a dead end (never re-opened as an open lead) instead of poisoning the graph.
- Every dead_end MUST include failure_class (one of access_denied, unmet_precondition, no_observable_effect, input_rejected, verified_mitigated) and target_scope (the affected service/host/endpoint/component identifier), never inferred from wording quirks.
- Use blocking_anomalies ONLY for target-side mechanism blockers that satisfy ALL three: (1) a prerequisite action or bypass is observably in effect; (2) downstream did not produce the expected effect matching that prerequisite; (3) which layer causes the discrepancy is not yet localized. NEVER report harness/LLM/stream/conclude errors, team pool status, or ordinary 404/403 misses.
- Only list verified REMOTE live hosts (with open ports/services or foothold) in internal_hosts/pivots—NEVER record local test Docker containers, rejected decoy flags, or binary magic constants as credentials/pivots.`;

/** 构造带活跃 Pinwhy ID 索引的 Delta Conclude 指令（空图时零额外字符；非空图时仅追加 ~300 tokens 索引防 Xerox 复印） */
export function buildConcludeInstruction(store: ChallengeStateStore): string {
  const indexBlock = formatActivePinwhyIndexForConclude(store.challengeDir);
  if (!indexBlock) return CONCLUDE_INSTRUCTION;
  return `${CONCLUDE_INSTRUCTION}\n\n${indexBlock}`;
}

/**
 * 确定性修复 LLM 输出 JSON 字符串内的常见语法瑕疵（仅在 `JSON.parse` 失败后作为兜底调用）：
 * 1) 去除对象/数组末尾悬空逗号；
 * 2) 转义字符串值内未转义的控制字符（换行/回车/制表符）与裸双引号（如 HTTP 403 响应体里的 `"Invalid Type"`），
 *    杜绝 1 个未转义引号毁掉整份 15KB 温热总结退化到 4KB 尾巴冷总结。
 */
function repairBrokenJsonStrings(rawJson: string): string {
  const noTrailingCommas = rawJson.replace(/,\s*([}\]])/g, "$1");
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < noTrailingCommas.length; i++) {
    const ch = noTrailingCommas[i];
    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
      continue;
    }
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      out += ch;
      escaped = true;
      continue;
    }
    if (ch === "\n") { out += "\\n"; continue; }
    if (ch === "\r") { out += "\\r"; continue; }
    if (ch === "\t") { out += "\\t"; continue; }
    if (ch === '"') {
      // 向后跳过空白，仅当紧跟 JSON 结构分隔符（, : ] } 或结束）时视作字符串闭合引号，否则视为内部裸引号转义
      let j = i + 1;
      while (j < noTrailingCommas.length && /\s/.test(noTrailingCommas[j])) j++;
      const next = noTrailingCommas[j];
      if (next === undefined || next === "," || next === ":" || next === "]" || next === "}") {
        inString = false;
        out += '"';
      } else {
        out += '\\"';
      }
      continue;
    }
    out += ch;
  }
  return out;
}

function toNormalizedConcludeReport(obj: Partial<ConcludeReport>): ConcludeReport {
  return {
    confirmed_facts: Array.isArray(obj.confirmed_facts) ? obj.confirmed_facts : [],
    credentials: Array.isArray(obj.credentials) ? obj.credentials : [],
    internal_hosts: Array.isArray(obj.internal_hosts) ? obj.internal_hosts : [],
    pivots: Array.isArray(obj.pivots) ? obj.pivots : [],
    dead_ends: Array.isArray(obj.dead_ends) ? obj.dead_ends : [],
    blocking_anomalies: Array.isArray(obj.blocking_anomalies) ? obj.blocking_anomalies : [],
    resolved_blockers: Array.isArray(obj.resolved_blockers) ? obj.resolved_blockers : [],
    open_leads: Array.isArray(obj.open_leads) ? obj.open_leads : [],
    artifact_refs: Array.isArray(obj.artifact_refs) ? obj.artifact_refs : [],
  };
}

export function parseConcludeJson(raw: string): ConcludeReport | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;

  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  const slice = candidate.slice(start, end + 1);

  try {
    return toNormalizedConcludeReport(JSON.parse(slice) as Partial<ConcludeReport>);
  } catch {
    try {
      return toNormalizedConcludeReport(JSON.parse(repairBrokenJsonStrings(slice)) as Partial<ConcludeReport>);
    } catch {
      return null;
    }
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

  // 关键顺序不变量：必须先落盘本轮新发现的硬资产（credentials / internal_hosts / pivots），再写入本轮 dead_ends！
  // 原因：upsertCredential/upsertPivot 会触发 reopenBlockedDeadEndsOnUnlock() 复活「历史轮次」在旧能力等级下的死胡同；
  // 若先写 dead_ends 再写同轮凭据，本轮已用该凭据验证过的死胡同会在几毫秒内被自己全部复活，导致 Pass 2 丢失全部死胡同白烧重跑。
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

  // 1. 先关闭本轮已解决的 [BLOCKING] 阻塞异常（保持事件链不可变，活跃视图立刻移除僵尸阻塞）
  let blockersResolved = 0;
  for (const rb of report.resolved_blockers ?? []) {
    if (!rb) continue;
    const id = typeof rb === "string" ? rb.trim() : String(rb.id ?? "").trim();
    const reasonText =
      typeof rb === "string"
        ? "Resolved during session"
        : [rb.reason ?? "", rb.evidence_artifact ? `[Evidence: ${rb.evidence_artifact}]` : ""].filter(Boolean).join(" ").trim();
    if (id && reasonText && store.resolveBlockingAnomaly(id, reasonText, workerId)) {
      blockersResolved += 1;
    }
  }

  // 读取当前活跃标题集合，执行确定性防 Xerox 复印去重（显式 supersedes 更新的除外）
  const activeView = projectActivePinwhy(store.challengeDir);
  const activeFactTitles = activeView.facts.map((n) => String(n.title ?? ""));
  const activeDeadTitles = activeView.deadEnds.map((n) => String(n.title ?? ""));
  const activeBlockerTitles = activeView.blockers.map((n) => String(n.title ?? ""));

  for (const f of report.confirmed_facts) {
    if (!f?.title || isFrameworkMetaNoise(`${f.title} ${f.detail ?? ""}`)) continue;
    const supersedeIds = Array.isArray(f.supersedes)
      ? f.supersedes.map((s) => String(s).trim()).filter(Boolean)
      : typeof f.supersedes === "string" && f.supersedes.trim()
        ? [f.supersedes.trim()]
        : [];
    if (supersedeIds.length === 0 && isDuplicateMemoryTitle(f.title, activeFactTitles)) continue;
    const res = store.recordValidatedNode({
      type: "fact",
      title: f.title,
      detail: f.detail,
      status: "confirmed",
      evidence_artifact: f.evidence_artifact,
      author: workerId,
    });
    factsWritten += 1;
    if (res.downgraded) {
      downgradedCount += 1;
    } else {
      activeFactTitles.push(f.title);
      // 安全不变量：仅当新事实本身通过 EvidenceGate（!downgraded）时才允许把旧事实标为 superseded，严禁无证据宣称淘汰已验事实
      for (const oldId of supersedeIds) {
        store.supersedeFact(oldId, res.node.id, f.title, workerId);
      }
    }
  }

  for (const d of report.dead_ends) {
    if (!d?.title || isFrameworkMetaNoise(`${d.title} ${d.detail ?? ""}`)) continue;
    if (isDuplicateMemoryTitle(d.title, activeDeadTitles)) continue;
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
    else activeDeadTitles.push(d.title);
  }

  for (const a of report.blocking_anomalies ?? []) {
    if (!a?.title || isFrameworkMetaNoise(`${a.title} ${a.detail ?? ""} ${a.observed ?? ""}`)) continue;
    const fullTitle = a.title.trim().startsWith("[BLOCKING") ? a.title.trim() : `[BLOCKING] ${a.title.trim()}`;
    if (isDuplicateMemoryTitle(fullTitle, activeBlockerTitles)) continue;
    const anomalyDetail = [
      a.expected ? `Expected: ${a.expected}` : "",
      a.observed ? `Observed: ${a.observed}` : "",
      a.detail ?? "",
    ]
      .filter(Boolean)
      .join("\n");
    store.recordValidatedNode({
      type: "finding",
      title: fullTitle,
      detail: anomalyDetail,
      status: "open",
      confidence: "suspected",
      evidence_artifact: a.evidence_artifact,
      author: workerId,
    });
    activeBlockerTitles.push(fullTitle);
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

  // 真实消费 artifact_refs（经 ChallengeStateStore 强验落盘且非内部文件后入账，供后续 Pass 按需复用脚本/反编译文件）
  for (const rawRef of report.artifact_refs ?? []) {
    if (!rawRef) continue;
    if (typeof rawRef === "object" && typeof rawRef.path === "string") {
      store.recordArtifactRef(rawRef.path, workerId, typeof rawRef.note === "string" ? rawRef.note : undefined);
      continue;
    }
    if (typeof rawRef === "string") {
      const m = /^([^\s—–|]+(?:\s+[^\s—–|]+)*?)\s+(?:—|–|--|\|)\s+(.+)$/.exec(rawRef.trim());
      if (m) store.recordArtifactRef(m[1], workerId, m[2]);
      else store.recordArtifactRef(rawRef, workerId);
    }
  }

  store.addGlobalCheckpoint(
    `Conclude(${workerId}, reason=${reason}): ${factsWritten} facts (${downgradedCount} downgraded), ${blockersResolved} blockers resolved, ${credsWritten} new creds, ${report.open_leads.length} open leads.`,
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
  // 若 Worker 刚触达 maxTurns，先放宽 2 轮额度，防止温热 Conclude 请求一发出去又被 turnBudgetLimit 再次 abort
  if (typeof worker.extendTurnBudget === "function") {
    worker.extendTurnBudget(2);
  }
  const isQuickClose = reason.startsWith("lead_stop:") || reason.startsWith("team_close:");
  const effectiveTimeoutMs = timeoutMs ?? (isQuickClose ? WARM_CONCLUDE_STOP_TIMEOUT_MS : WARM_CONCLUDE_TIMEOUT_MS);
  const abortRunningOnFailure = async (): Promise<void> => {
    if (typeof worker.isRunning === "function" && worker.isRunning() && typeof worker.abort === "function") {
      await Promise.race([
        worker.abort().catch(() => undefined),
        new Promise<void>((resolve) => { const t = setTimeout(resolve, 2_000); t.unref(); }),
      ]);
    }
  };
  let reply: string;
  try {
    reply = await worker.promptAndWait(buildConcludeInstruction(store), effectiveTimeoutMs);
  } catch (err) {
    // 温热总结超时或中断时必须立即 abort 在途 RPC 流，杜绝上游幽灵请求继续空跑占算力
    await abortRunningOnFailure();
    throw err;
  }
  let report = parseConcludeJson(reply);
  // 若温热总结因偶发 JSON 语法错误解析失败，吃满原会话前缀缓存再给 1 次极短 JSON 修正机会，避免盲退 4KB 尾巴丢失全盘记忆
  if (!report && !isQuickClose && reply.trim().length > 0 && ready()) {
    try {
      const retryReply = await worker.promptAndWait(
        "Your previous JSON output had a syntax error and failed JSON.parse(). Output ONLY a single strictly valid JSON object (escape all double quotes inside string values, no markdown fences, no prose).",
        Math.min(45_000, effectiveTimeoutMs),
      );
      report = parseConcludeJson(retryReply);
    } catch {
      await abortRunningOnFailure();
      // Fall through cleanly to null -> caller handles fallback
    }
  }
  if (!report) return null;
  ingestConcludeReport(report, store, scopeCtx, worker.workerId, reason);
  return report;
}

/**
 * 从多 Worker 共享的 `trace.jsonl` 按 `workerId` 精准抽取该 Worker 最近的结构化步骤尾部，
 * 避免并发团队/波次模式下盲切文件末尾 4KB 抓到其他队友的碎片 JSON。
 */
function extractWorkerScopedTraceTail(tracePath: string, workerId: string, maxChars = 10_000): string {
  const blocks: string[] = [];
  let totalChars = 0;
  try {
    scanJsonlFile<Record<string, unknown>>(
      tracePath,
      (rec) => {
        if (rec.workerId !== workerId) return;
        const t = String(rec.type ?? "");
        let line = "";
        if (t === "tool_execution_start") {
          line = `[CALL ${String(rec.toolName ?? rec.name ?? "tool")}] ${JSON.stringify(rec.args ?? {}).slice(0, 320)}`;
        } else if (t === "message_end") {
          const msg = rec.message as Record<string, unknown> | undefined;
          if (Array.isArray(msg?.content)) {
            const txt = msg.content
              .filter((b): b is { type: string; text: string } => typeof b === "object" && b !== null && (b as Record<string, unknown>).type === "text")
              .map((b) => b.text)
              .join("\n")
              .trim()
              .slice(0, 900);
            if (txt && !isFrameworkMetaNoise(txt) && !/STOP calling any tools\. Do NOT run commands\./i.test(txt)) {
              line = msg.role === "toolResult"
                ? `[RESULT ${String(msg.toolName ?? "tool")}] ${txt}`
                : msg.role === "assistant"
                  ? `[ASSISTANT] ${txt}`
                  : "";
            }
          }
        }
        if (line) {
          blocks.push(line);
          totalChars += line.length + 1;
          while (totalChars > maxChars && blocks.length > 1) {
            totalChars -= (blocks.shift()!.length + 1);
          }
        }
      },
      { preFilter: (raw) => raw.includes(workerId), followSymlinks: true },
    );
  } catch {
    // Fall back below if file unreadable
  }
  if (blocks.length > 0) return blocks.join("\n");
  return readTailText(tracePath, 16_384).slice(-4096);
}

/**
 * 崩溃/空回退兜底总结（Fallback Conclude）：
 * 当 Pi Worker 异常退出、OOM 或温热 Conclude 未能产出有效 JSON 时触发，
 * 按 `workerId` 精准抽取该 Worker 的结构化轨迹尾部抢救已观测事实与凭据，防止探索成果归零或串队友。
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
  const traceTail = extractWorkerScopedTraceTail(store.tracePath, workerId, 10_000);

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
        ...buildColdSummaryRequestParams(modelId, 4096),
        messages: [
          {
            role: "system",
            content: "You extract structured findings from a crashed security worker trace.",
          },
          {
            role: "user",
            content: `Worker ${workerId} exited unexpectedly (${crashReason}).\n\nRecent trace tail:\n${traceTail}\n\n${buildConcludeInstruction(store)}`,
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
