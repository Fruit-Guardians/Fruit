/**
 * 真实安全任务评估报告生成器：
 * - 生成面向人类审阅的 `report.md` 与机器可读 `mission_result.json`（均采用原子写入）；
 * - 同步落盘兼容 Fruit Studio L1 观测台的 `summary.md` 与 `live_status.json`，
 *   让真实安全任务开箱即可在 Studio 中浏览轨迹、Pinwhy 认知图谱、资产拓扑与遥测指标。
 */
import path from "node:path";
import type { ChallengeStateStore } from "../../kernel/state/state_store.js";
import { formatDuration, formatTokens } from "../../kernel/observability/ui.js";
import { atomicWriteFileSync } from "../../kernel/core/utils.js";
import type { MissionRunResult, MissionSpec, RecordedFinding } from "./types.js";

const SEVERITY_ORDER: Record<RecordedFinding["severity"], number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

const OUTCOME_LABEL: Record<MissionRunResult["assessmentOutcome"], string> = {
  completed_with_findings: "评估完成（已验证安全发现）",
  completed_no_findings: "评估完成（范围内未发现经实证的漏洞）",
  partial_budget_exhausted: "部分完成（时间/波次预算耗尽）",
  cancelled: "任务被外部取消/中断",
  error: "执行异常中断",
};

export function renderMissionMarkdownReport(
  spec: MissionSpec,
  result: MissionRunResult,
  store: ChallengeStateStore,
): string {
  const assets = store.getAssets();
  const cachePct =
    result.promptTokens > 0 ? Math.round((result.cachedTokens / result.promptTokens) * 100) : 0;

  const lines: string[] = [
    `# Fruit 自主安全评估报告 — ${spec.missionId}`,
    "",
    "## 1. 评估结论与执行状态（三维度分离）",
    "",
    `- **任务目标**: ${spec.goal}`,
    `- **评估领域**: \`${spec.domain}\` · **配置档**: \`${spec.profileName}\``,
    `- **执行状态 (\`ExecutionState\`)**: \`${result.executionState}\``,
    `- **停止原因 (\`TerminationReason\`)**: \`${result.terminationReason}\``,
    `- **资源释放 (\`ReleaseStatus\`)**: \`${result.releaseStatus}\``,
    `- **安全评估结论**: **${OUTCOME_LABEL[result.assessmentOutcome]}** (\`${result.assessmentOutcome}\`)`,
    `- **实证漏洞数**: ${result.verifiedFindings.length}（另记录未证实线索/降级假设 ${result.unverifiedLeads.length} 条）`,
    `- **耗时与算力**: ${formatDuration(result.elapsedSec)} · ${result.wavesExecuted} 轮深挖 · ${formatTokens(result.promptTokens)} prompt (${cachePct}% cache) / ${formatTokens(result.completionTokens)} output`,
    "",
    "## 2. 显式授权范围（Authorization Scope）",
    "",
    `- **授权目标**: ${spec.targets.length > 0 ? spec.targets.map((t) => `\`${t}\``).join(", ") : "（仅本地源码审计）"}`,
    `- **授权主机白名单 (\`allowedHosts\`)**: ${spec.allowedHosts.length > 0 ? spec.allowedHosts.map((h) => `\`${h}\``).join(", ") : "（无在线网络目标）"}`,
    `- **显式禁止名单 (\`deniedHosts\`)**: ${spec.deniedHosts.length > 0 ? spec.deniedHosts.map((h) => `\`${h}\``).join(", ") : "无"}`,
    ...(spec.repoPath ? [`- **本地只读代码源**: \`${spec.repoPath}\`（已只读挂载至 \`ro/\`）`] : []),
    "",
    "## 3. 已验证安全发现（Verified Findings）",
    "",
  ];

  const sortedFindings = [...result.verifiedFindings].sort(
    (a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9),
  );

  if (sortedFindings.length === 0) {
    lines.push(
      result.assessmentOutcome === "completed_no_findings"
        ? "> 在本次显式授权范围与预算内，未复现或证实明确的安全漏洞。这不代表执行失败；以下记录了本次覆盖的观测面与待跟进线索。"
        : "> 本次运行未产出通过证据门禁（`evidence_gate`）的已验证安全发现。",
      "",
    );
  } else {
    sortedFindings.forEach((f, idx) => {
      lines.push(
        `### ${idx + 1}. [${f.severity.toUpperCase()} / ${f.confidence}] ${f.title}`,
        "",
        `- **节点编号**: \`${f.id}\` · **影响位置**: \`${f.target || "unspecified"}\` · **来源**: \`${f.source}\``,
        `- **根因与影响**: ${f.summary}`,
        `- **一手证据**: \`${f.evidence_artifact}\``,
        "",
        "**复现步骤 / PoC**:",
        "```text",
        f.reproduction || "(see evidence artifact)",
        "```",
        "",
      );
    });
  }

  if (result.unverifiedLeads.length > 0) {
    lines.push("## 4. 未证实线索与门禁降级假设（Unverified Leads）", "");
    for (const lead of result.unverifiedLeads) {
      lines.push(
        `- **[${lead.severity.toUpperCase()} · ${lead.id}] ${lead.title}** @ \`${lead.target || "n/a"}\` — ${lead.summary}${lead.downgradedReason ? ` *(门禁降级原因: ${lead.downgradedReason})*` : ""}`,
      );
    }
    lines.push("");
  }

  lines.push("## 5. 覆盖面与沉淀资产", "");
  lines.push(
    `- 已确认事实（Pinwhy Facts）: ${result.confirmedFactsCount}`,
    `- 观测到的 HTTP 端点: ${assets.endpoints.length}`,
    `- 观测到的凭据: ${assets.credentials.length}`,
    `- 观测到的内网主机/跳板: ${assets.internal_hosts.length} / ${(assets.pivots ?? []).length}`,
  );
  if (assets.endpoints.length > 0) {
    lines.push("", "### 已观测端点（前 25 条）", "");
    for (const ep of assets.endpoints.slice(0, 25)) {
      lines.push(
        `- \`${ep.method} ${ep.path}\`${ep.status ? ` (HTTP ${ep.status})` : ""}${ep.note ? ` — ${ep.note}` : ""}`,
      );
    }
  }

  if (result.errorMessage) {
    lines.push("", "## 6. 异常信息", "", `> ${result.errorMessage}`);
  }

  return `${lines.join("\n")}\n`;
}

/**
 * 原子持久化任务报告、机器可读结果与 Studio L1 兼容运行摘要。
 */
export function persistMissionArtifacts(
  runDir: string,
  spec: MissionSpec,
  result: MissionRunResult,
  store: ChallengeStateStore,
  meta: { model: string; plannerModel: string },
): void {
  const reportMd = renderMissionMarkdownReport(spec, result, store);
  atomicWriteFileSync(result.reportPath, reportMd);
  atomicWriteFileSync(result.resultJsonPath, `${JSON.stringify(result, null, 2)}\n`);

  // 同步写入 run 根目录 summary.md 与 live_status.json（使用 summaries 字段对齐 Studio Reader 契约，
  // 且保持 flag_count=0 诚实声明非夺旗模式，绝不伪造 Flag 计分污染 Benchmark 统计）
  const summaryRows = [
    {
      unique_code: spec.missionId,
      name: spec.goal.slice(0, 80),
      domain: spec.domain,
      mode: "mission" as const,
      flag_count: 0,
      accepted_flags: 0,
      mission_outcome: result.assessmentOutcome,
      verified_findings: result.verifiedFindings.length,
      unverified_leads: result.unverifiedLeads.length,
      elapsed_sec: result.elapsedSec,
      attempts: 1,
      wall_span_sec: result.elapsedSec,
      queue_sec: 0,
      prompt_tokens: result.promptTokens,
      cached_tokens: result.cachedTokens,
      completion_tokens: result.completionTokens,
      resets: result.wavesExecuted,
      hot_forked: result.wavesExecuted > 0,
      failure_tags: result.assessmentOutcome === "error" ? ["PTY_DROP"] : [],
    },
  ];
  const liveStatus = {
    mode: "mission" as const,
    status: result.assessmentOutcome === "error" || result.assessmentOutcome === "cancelled" ? "interrupted" : "completed",
    updated_at: new Date().toISOString(),
    profile: spec.profileName,
    model: meta.model,
    planner_model: meta.plannerModel,
    wall_elapsed_sec: result.elapsedSec,
    mission_outcome: result.assessmentOutcome,
    termination_reason: result.terminationReason,
    release_status: result.releaseStatus,
    verified_findings: result.verifiedFindings.length,
    unverified_leads: result.unverifiedLeads.length,
    summaries: summaryRows,
  };
  atomicWriteFileSync(path.join(runDir, "live_status.json"), `${JSON.stringify(liveStatus, null, 2)}\n`);
  atomicWriteFileSync(path.join(runDir, "summary.md"), reportMd);
}
