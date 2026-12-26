/**
 * Fruit Studio 只读对话与任务侧问桥接层（Chat Bridge）：
 * - 严格遵守零内核耦合与物理密钥洁净室：不 import `src/*`，不在 Studio 进程内读取 LLM API Key；
 *   推理一律通过 `child_process.spawn(..., { shell: false })` 调用独立 Engine CLI (`fruit ask`)，
 *   由 Engine 侧以无工具（tool-free）模式完成只读分析；
 * - 严格只读：仅通过 `reader.ts` 读取 `runs/` 落盘证据组装上下文，绝不改写运行目录、不中断在途任务、不授予执行权限。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type {
  ChatCitation,
  ChatMessageRecord,
  ChatSessionSummary,
} from "../shared/types.js";
import { buildDashboardData, getRunDetail, getTargetDetail } from "./reader.js";
import type { WorkspaceDb } from "./workspace_db.js";

export interface EngineAskInput {
  question: string;
  history: Array<{ role: "user" | "assistant"; content: string }>;
  contextSummary: string;
}

export interface EngineAskOutput {
  ok: boolean;
  answer?: string;
  model?: string;
  promptTokens?: number;
  completionTokens?: number;
  error?: string;
}

export type AskExecutor = (input: EngineAskInput) => Promise<EngineAskOutput>;

function resolveFruitAskCommand(fruitRoot: string): { cmd: string; args: string[] } {
  const distCli = path.join(fruitRoot, "dist", "runners", "cli.js");
  if (fs.existsSync(distCli)) {
    return { cmd: process.execPath, args: [distCli, "ask"] };
  }
  const tsxBin = path.join(fruitRoot, "node_modules", ".bin", "tsx");
  const srcCli = path.join(fruitRoot, "src", "runners", "cli.ts");
  if (fs.existsSync(tsxBin) && fs.existsSync(srcCli)) {
    return { cmd: tsxBin, args: [srcCli, "ask"] };
  }
  return { cmd: process.execPath, args: ["--import", "tsx", srcCli, "ask"] };
}

export function spawnFruitAsk(fruitRoot: string, input: EngineAskInput): Promise<EngineAskOutput> {
  return new Promise((resolve) => {
    const { cmd, args } = resolveFruitAskCommand(fruitRoot);
    const child = spawn(cmd, args, {
      cwd: fruitRoot,
      env: process.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const finish = (out: EngineAskOutput) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(out);
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore kill error
      }
      finish({ ok: false, error: "Engine read-only ask timed out (75s)" });
    }, 75_000);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", (err) => {
      finish({ ok: false, error: `Failed to spawn Fruit Engine ask: ${err.message}` });
    });
    child.on("close", (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf-8").trim();
      const stderr = Buffer.concat(stderrChunks).toString("utf-8").trim();
      const lines = stdout.split("\n").map((l) => l.trim()).filter(Boolean);
      const lastLine = lines[lines.length - 1] ?? "";
      if (lastLine) {
        try {
          const parsed = JSON.parse(lastLine) as EngineAskOutput;
          if (typeof parsed.ok === "boolean") {
            finish(parsed);
            return;
          }
        } catch {
          // Fall through to error handling
        }
      }
      finish({
        ok: false,
        error: stderr.slice(0, 300) || `Fruit Engine ask exited with code ${code ?? "unknown"}`,
      });
    });

    try {
      child.stdin.write(JSON.stringify(input));
      child.stdin.end();
    } catch (err) {
      finish({
        ok: false,
        error: `Failed to send payload to Fruit Engine ask: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });
}

export function buildReadOnlyContext(
  runsDir: string,
  scope?: { runId?: string; targetCode?: string; workspace?: boolean },
): { contextSummary: string; citations: ChatCitation[] } {
  const citations: ChatCitation[] = [];

  // 1. 单目标/任务级侧问上下文
  if (scope?.runId && scope?.targetCode) {
    try {
      const detail = getTargetDetail(runsDir, scope.runId, scope.targetCode);
      const { summary, assets, pinwhy, telemetry, missionResult, nativeReport } = detail;
      citations.push({
        runId: scope.runId,
        targetCode: scope.targetCode,
        label: `${scope.targetCode} (${summary.mode === "mission" ? "自主评估" : summary.domain})`,
      });

      const lines: string[] = [
        `# Target Context: ${scope.runId}/${scope.targetCode}`,
        `- Mode: ${summary.mode ?? "benchmark"} | Domain: ${summary.domain} | Elapsed: ${summary.elapsed_sec}s`,
        summary.mode === "mission"
          ? `- Mission Outcome: ${summary.mission_outcome ?? "unknown"} | Verified Findings: ${summary.verified_findings ?? 0} | Unverified Leads: ${summary.unverified_leads ?? 0}`
          : `- Benchmark Progress: ${summary.accepted_flags}/${summary.flag_count} accepted`,
        `- Telemetry: ${telemetry.totalRequests} requests (${telemetry.errorRequests} errors), ${telemetry.promptTokens} prompt tokens (${telemetry.cacheRatePct}% cache hit)`,
      ];

      if (missionResult) {
        lines.push(`- Goal: ${missionResult.goal}`);
        if (missionResult.verifiedFindings.length > 0) {
          lines.push("", "## Verified Findings");
          for (const f of missionResult.verifiedFindings.slice(0, 20)) {
            lines.push(
              `- [${f.severity.toUpperCase()}] ${f.title}${f.target ? ` @ ${f.target}` : ""}: ${f.summary}${f.evidencePath ? ` (evidence: ${f.evidencePath})` : ""}`,
            );
          }
        }
        if (missionResult.unverifiedLeads.length > 0) {
          lines.push("", "## Unverified Leads (NOT confirmed)");
          for (const l of missionResult.unverifiedLeads.slice(0, 15)) {
            lines.push(`- ${l.title}${l.detail ? `: ${l.detail}` : ""}`);
          }
        }
      }

      if (assets.primitives.length > 0) {
        lines.push("", "## Verified Primitives");
        for (const p of assets.primitives.slice(0, 10)) {
          lines.push(`- [${p.kind}] ${p.summary}`);
        }
      }

      const keyNodes = pinwhy.nodes
        .filter((n) => n.type === "fact" || n.type === "finding" || n.status === "confirmed" || n.status === "open")
        .slice(0, 25);
      if (keyNodes.length > 0) {
        lines.push("", "## Pinwhy Knowledge Graph Highlights");
        for (const n of keyNodes) {
          lines.push(
            `- (${n.type}/${n.status ?? "none"}) ${n.title}${n.detail ? ` — ${n.detail.slice(0, 220)}` : ""}`,
          );
        }
      }

      if (assets.targets.length > 0 || assets.internal_hosts.length > 0 || assets.pivots.length > 0) {
        lines.push("", "## Discovered Assets (Secrets Masked)");
        for (const t of assets.targets.slice(0, 10)) {
          lines.push(`- Target ${t.alias}: ${t.addr}${t.active ? " (active)" : ""}`);
        }
        for (const h of assets.internal_hosts.slice(0, 10)) {
          lines.push(`- Internal Host: ${h.ip}${h.ports?.length ? ` ports=[${h.ports.join(",")}]` : ""}`);
        }
        for (const p of assets.pivots.slice(0, 10)) {
          lines.push(`- Pivot: ${p.host} [${p.access}]${p.via ? ` via ${p.via}` : ""}`);
        }
      }

      if (nativeReport) {
        lines.push("", "## Native Report Excerpt", nativeReport.slice(0, 6000));
      }

      return { contextSummary: lines.join("\n"), citations };
    } catch {
      return {
        contextSummary: `Target ${scope.runId}/${scope.targetCode} was not found in runs directory.`,
        citations: [],
      };
    }
  }

  // 2. 批次级只读上下文
  if (scope?.runId) {
    try {
      const run = getRunDetail(runsDir, scope.runId);
      const lines: string[] = [
        `# Run Context: ${run.runId}`,
        `- Mode: ${run.mode ?? "benchmark"} | Status: ${run.status} | Model: ${run.model ?? "unknown"}`,
        run.mode === "mission"
          ? `- Outcome: ${run.missionOutcome ?? "unknown"} | Verified Findings: ${run.verifiedFindings ?? 0}`
          : `- Progress: ${run.targetsSolved}/${run.targetsTotal} targets (${run.flagsCaptured}/${run.flagsTotal}, ${run.scorePct}%)`,
        "",
        "## Targets",
      ];
      for (const t of run.targets.slice(0, 20)) {
        citations.push({ runId: run.runId, targetCode: t.unique_code, label: t.unique_code });
        lines.push(
          t.mode === "mission"
            ? `- ${t.unique_code} (${t.domain}): outcome=${t.mission_outcome ?? "unknown"}, verified=${t.verified_findings ?? 0}, elapsed=${t.elapsed_sec}s`
            : `- ${t.unique_code} (${t.domain}): ${t.accepted_flags}/${t.flag_count}, elapsed=${t.elapsed_sec}s, tags=[${t.failure_tags.join(",")}]`,
        );
      }
      return { contextSummary: lines.join("\n"), citations: citations.slice(0, 8) };
    } catch {
      return { contextSummary: `Run ${scope.runId} not found.`, citations: [] };
    }
  }

  // 普通对话不隐式附带任何项目资料，工作空间摘要仅在用户主动选择时提供。
  if (!scope?.workspace) return { contextSummary: "", citations: [] };
  const dash = buildDashboardData(runsDir);
  const lines: string[] = [
    "# Fruit Workspace Overview (Read-Only)",
    `- Total Runs: ${dash.totalRunsCount} (Active: ${dash.activeRunsCount})`,
    `- Verified mission findings: ${dash.missionFindings.length}`,
    "",
    "## Recent Runs",
  ];
  for (const r of dash.runs.slice(0, 10)) {
    lines.push(
      r.mode === "mission"
        ? `- [Mission] ${r.runId} (${r.status}): outcome=${r.missionOutcome ?? "unknown"}, verified=${r.verifiedFindings ?? 0}, model=${r.model ?? "default"}`
        : `- [Benchmark] ${r.runId} (${r.status}): ${r.targetsSolved}/${r.targetsTotal} (${r.scorePct}%), model=${r.model ?? "default"}`,
    );
  }
  if (dash.missionFindings.length > 0) {
    lines.push("", "## Recent mission findings");
    const seenCite = new Set<string>();
    for (const f of dash.missionFindings.slice(0, 15)) {
      lines.push(
        `- [${f.severity.toUpperCase()}][${f.kind}] ${f.runId}/${f.targetCode} — ${f.title}: ${f.summary.slice(0, 160)}`,
      );
      const ck = `${f.runId}/${f.targetCode}`;
      if (!seenCite.has(ck) && citations.length < 6) {
        seenCite.add(ck);
        citations.push({ runId: f.runId, targetCode: f.targetCode, label: `${f.targetCode} · ${f.title.slice(0, 24)}` });
      }
    }
  }
  return { contextSummary: lines.join("\n"), citations };
}

export class StudioChatService {
  private readonly db: WorkspaceDb;
  private readonly runsDir: string;
  private readonly executor: AskExecutor;

  constructor(opts: {
    db: WorkspaceDb;
    runsDir: string;
    fruitRoot: string;
    executor?: AskExecutor;
  }) {
    this.db = opts.db;
    this.runsDir = opts.runsDir;
    this.executor = opts.executor ?? ((input) => spawnFruitAsk(opts.fruitRoot, input));
  }

  async askInSession(
    sessionId: string,
    question: string,
    actor = "local-user",
    workspace = false,
  ): Promise<{
    session: ChatSessionSummary;
    userMessage: ChatMessageRecord;
    assistantMessage: ChatMessageRecord;
  }> {
    const trimmed = question.trim();
    if (!trimmed) {
      throw new Error("Question cannot be empty");
    }
    if (trimmed.length > 8000) {
      throw new Error("Question exceeds 8000 characters");
    }

    const existing = this.db.getChatSession(sessionId);
    if (!existing) {
      throw new Error(`Chat session not found: ${sessionId}`);
    }

    const history = existing.messages.slice(-12).map((m) => ({
      role: m.role,
      content: m.content,
    }));

    const { contextSummary, citations } = buildReadOnlyContext(this.runsDir, {
      runId: existing.session.runId,
      targetCode: existing.session.targetCode,
      workspace,
    });

    // 先通过 Engine 只读通道求值，再原子落库用户提问与助手答复（避免失败时留下孤立未答消息）
    const out = await this.executor({
      question: trimmed,
      history,
      contextSummary,
    });

    if (!out.ok || !out.answer) {
      this.db.recordAudit({
        actor,
        action: "chat.ask_failed",
        resource: sessionId,
        detail: { error: out.error ?? "unknown" },
      });
      throw new Error(out.error || "Engine read-only ask failed");
    }

    const userMessage = this.db.appendChatMessage({
      sessionId,
      role: "user",
      content: trimmed,
      updateTitleIfDefault: true,
    });

    const assistantMessage = this.db.appendChatMessage({
      sessionId,
      role: "assistant",
      content: out.answer,
      citations,
      model: out.model,
    });

    this.db.recordAudit({
      actor,
      action: "chat.ask",
      resource: sessionId,
      detail: {
        runId: existing.session.runId ?? null,
        targetCode: existing.session.targetCode ?? null,
        model: out.model ?? null,
        citationCount: citations.length,
      },
    });

    const updated = this.db.getChatSession(sessionId)!;
    return {
      session: updated.session,
      userMessage,
      assistantMessage,
    };
  }
}
