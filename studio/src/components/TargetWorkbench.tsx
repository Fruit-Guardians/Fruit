import { lazy, useMemo, useState } from "react";
import type { TargetDetail } from "../../shared/types";
import { fmtDuration, fmtTokens } from "../api";
import type { TrajectoryJumpRequest, TrajectoryMarker } from "./TrajectoryView";

const PinwhyNativeView = lazy(() =>
  import("./PinwhyNativeView").then((m) => ({ default: m.PinwhyNativeView })),
);
const PivotTopologyView = lazy(() =>
  import("./PivotTopologyView").then((m) => ({ default: m.PivotTopologyView })),
);
const TelemetryView = lazy(() => import("./TelemetryView").then((m) => ({ default: m.TelemetryView })));
const TrajectoryView = lazy(() => import("./TrajectoryView").then((m) => ({ default: m.TrajectoryView })));

export type TargetTab = "trajectory" | "pinwhy" | "assets" | "telemetry";

interface TargetWorkbenchProps {
  detail: TargetDetail;
  activeTab: TargetTab;
  onSelectTab: (tab: TargetTab) => void;
}

export function buildTargetMarkdown(detail: TargetDetail): string {
  // Mission 单一事实源：优先直接返回 Engine 原生生成的 report.md
  if (detail.nativeReport && detail.nativeReport.trim().length > 0) {
    return detail.nativeReport;
  }
  const { summary, assets, pinwhy, telemetry } = detail;
  if (summary.mode === "mission") return "任务报告尚未生成。";
  const statusLine = `- **领域**: ${summary.domain} | **目标达成**: ${summary.accepted_flags}/${summary.flag_count}`;
  const lines: string[] = [
    `# 自主安全评估报告 — ${summary.unique_code}`,
    "",
    statusLine,
    `- **耗时**: ${fmtDuration(summary.elapsed_sec)} | **LLM**: ${fmtTokens(telemetry.promptTokens)} prompt（缓存 ${telemetry.cacheRatePct}%，${telemetry.totalRequests} 次请求）`,
    "",
    "## 目标入口",
    ...assets.targets.map(
      (t) => `- \`${t.alias}\`: \`${t.addr}\` (epoch ${t.epoch}${t.active ? ", active" : ""})`,
    ),
  ];

  if (assets.pivots.length > 0) {
    lines.push(
      "",
      "## 内网跳板拓扑",
      ...assets.pivots.map(
        (p) =>
          `- **${p.host}** [${p.access}]${p.via ? ` via \`${p.via}\`` : ""}${p.pty_session ? ` pty=\`${p.pty_session}\`` : ""}${p.note ? ` — ${p.note}` : ""}`,
      ),
    );
  }
  if (assets.credentials.length > 0) {
    lines.push(
      "",
      "## 捕获凭据",
      ...assets.credentials.map((c) => `- [${c.kind}] \`${c.principal}\` @ \`${c.scope}\``),
    );
  }
  const confirmedFacts = pinwhy.nodes.filter((n) => n.type === "fact" || n.status === "confirmed");
  if (confirmedFacts.length > 0) {
    lines.push(
      "",
      "## 已确认事实",
      ...confirmedFacts
        .slice(0, 30)
        .map((f) => `- **[${f.id}] ${f.title}**${f.detail ? `\n  ${f.detail.replace(/\n/g, "\n  ")}` : ""}`),
    );
  }
  if (assets.primitives.length > 0) {
    lines.push(
      "",
      "## 已验证利用原语",
      ...assets.primitives.map(
        (p) => `- **${p.kind}**: ${p.summary}\n  \`\`\`bash\n  ${p.command}\n  \`\`\``,
      ),
    );
  }
  if (assets.flags.length > 0) {
    lines.push(
      "",
      "## 已验收目标成果",
      ...assets.flags.map((f) => `- \`${f.flag_value}\` (${f.status}, source=${f.source})`),
    );
  }
  return `${lines.join("\n")}\n`;
}

/**
 * 单目标工作台容器：
 * - 轨迹与 Pinwhy 占满 100% 剩余视口高度，杜绝外层双滚动与无效底边留白；
 */
export function TargetWorkbench({ detail, activeTab, onSelectTab }: TargetWorkbenchProps) {
  const { summary, assets, pinwhy, telemetry, trajectory, artifacts } = detail;
  const [jumpRequest, setJumpRequest] = useState<TrajectoryJumpRequest | null>(null);

  // 汇集目标验收与 Pinwhy 决策检查点，标注到轨迹的耗时分布条上
  const timelineMarkers = useMemo<TrajectoryMarker[]>(() => {
    const out: TrajectoryMarker[] = [];
    for (const f of assets.flags) {
      if (f.status === "accepted" && f.ts > 0) {
        out.push({ ts: f.ts, kind: "flag", label: `目标验收 (${f.source})` });
      }
    }
    for (const cp of pinwhy.checkpoints) {
      if (cp.ts > 0) {
        out.push({
          ts: cp.ts,
          kind: "checkpoint",
          label: `${cp.trigger ?? "checkpoint"}: ${cp.summary.slice(0, 60)}`,
        });
      }
    }
    return out;
  }, [assets.flags, pinwhy.checkpoints]);

  const handleJumpToTrajectory = (req: { ts?: number; workerId?: string; label?: string }) => {
    setJumpRequest({ ...req, nonce: Date.now() });
    onSelectTab("trajectory");
  };

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      {activeTab === "trajectory" && (
        <div className="min-h-0 flex-1 overflow-hidden">
          <TrajectoryView
            trajectory={trajectory}
            jumpRequest={jumpRequest}
            timelineMarkers={timelineMarkers}
          />
        </div>
      )}

      {activeTab === "pinwhy" && (
        <div className="min-h-0 flex-1 overflow-hidden">
          <PinwhyNativeView
            runId={detail.runId}
            targetCode={summary.unique_code}
            pinwhy={pinwhy}
            onJumpToTrajectory={handleJumpToTrajectory}
          />
        </div>
      )}

      {activeTab === "assets" && (
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
          <div className="mx-auto max-w-[1360px]">
            <PivotTopologyView
              runId={detail.runId}
              targetCode={summary.unique_code}
              assets={assets}
              artifacts={artifacts}
            />
          </div>
        </div>
      )}

      {activeTab === "telemetry" && (
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
          <div className="mx-auto max-w-[1360px]">
            <TelemetryView telemetry={telemetry} onJumpToTrajectory={handleJumpToTrajectory} />
          </div>
        </div>
      )}
    </div>
  );
}
