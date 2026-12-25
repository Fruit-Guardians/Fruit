import { useMemo, useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@/components/base/buttons/button";
import {
  Drawer,
  DrawerBody,
  DrawerFooter,
  DrawerHeader,
} from "@/components/base/drawer/drawer";
import type { TargetDetail } from "../../shared/types";
import { fmtDuration, fmtTokens } from "../api";
import { PinwhyNativeView } from "./PinwhyNativeView";
import { PivotTopologyView } from "./PivotTopologyView";
import { TelemetryView } from "./TelemetryView";
import { TrajectoryView, type TrajectoryJumpRequest, type TrajectoryMarker } from "./TrajectoryView";

export type TargetTab = "trajectory" | "pinwhy" | "assets" | "telemetry";

interface TargetWorkbenchProps {
  detail: TargetDetail;
  activeTab: TargetTab;
  onSelectTab: (tab: TargetTab) => void;
  showReportModal: boolean;
  onCloseReportModal: () => void;
}

export function buildTargetMarkdown(detail: TargetDetail): string {
  const { summary, assets, pinwhy, telemetry } = detail;
  const lines: string[] = [
    `# 目标渗透评估报告 — ${summary.unique_code}`,
    "",
    `- **领域**: ${summary.domain} | **交付进度**: ${summary.accepted_flags}/${summary.flag_count}`,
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
      ...assets.credentials.map(
        (c) => `- [${c.kind}] \`${c.principal}\` / \`${c.secret}\` @ \`${c.scope}\``,
      ),
    );
  }
  const confirmedFacts = pinwhy.nodes.filter((n) => n.type === "fact" || n.status === "confirmed");
  if (confirmedFacts.length > 0) {
    lines.push(
      "",
      "## 已确认事实",
      ...confirmedFacts
        .slice(0, 30)
        .map(
          (f) =>
            `- **[${f.id}] ${f.title}**${f.detail ? `\n  ${f.detail.replace(/\n/g, "\n  ")}` : ""}`,
        ),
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
      "## 交付结果",
      ...assets.flags.map((f) => `- \`${f.flag_value}\` (${f.status}, source=${f.source})`),
    );
  }
  return `${lines.join("\n")}\n`;
}

/**
 * 单目标工作台容器：
 * - 轨迹与 Pinwhy 占满 100% 剩余视口高度，杜绝外层双滚动与无效底边留白；
 * - 报告预览采用 BoardUI 原生浮层 `Drawer` 承接。
 */
export function TargetWorkbench({
  detail,
  activeTab,
  onSelectTab,
  showReportModal,
  onCloseReportModal,
}: TargetWorkbenchProps) {
  const { summary, assets, pinwhy, telemetry, trajectory, artifacts } = detail;
  const [copiedReport, setCopiedReport] = useState(false);
  const [jumpRequest, setJumpRequest] = useState<TrajectoryJumpRequest | null>(null);

  const markdown = useMemo(() => buildTargetMarkdown(detail), [detail]);

  // 汇集 Flag 捕获与 Pinwhy 决策检查点，标注到轨迹的耗时分布条上
  const timelineMarkers = useMemo<TrajectoryMarker[]>(() => {
    const out: TrajectoryMarker[] = [];
    for (const f of assets.flags) {
      if (f.status === "accepted" && f.ts > 0) {
        out.push({ ts: f.ts, kind: "flag", label: `Flag 交付 (${f.source})` });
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

  const copyReport = () => {
    void navigator.clipboard.writeText(markdown);
    setCopiedReport(true);
    setTimeout(() => setCopiedReport(false), 1800);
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
            <TelemetryView
              telemetry={telemetry}
              onJumpToTrajectory={handleJumpToTrajectory}
            />
          </div>
        </div>
      )}

      {/* BoardUI 原生浮层 Drawer：Markdown 渗透评估报告 */}
      <Drawer
        isOpen={showReportModal}
        onOpenChange={(open) => {
          if (!open) onCloseReportModal();
        }}
        placement="end"
        size="lg"
        aria-label="目标渗透评估报告"
      >
        <DrawerHeader
          title={`${summary.unique_code} · 评估报告`}
          description={`${summary.domain} · 交付 ${summary.accepted_flags}/${summary.flag_count}`}
        />
        <DrawerBody>
          <pre className="font-mono-tabular rounded-xl border border-separator-border bg-background-secondary-default p-4 text-xs leading-relaxed whitespace-pre-wrap text-text-secondary">
            {markdown}
          </pre>
        </DrawerBody>
        <DrawerFooter>
          <Button
            variant="secondary"
            size="small"
            leadingIcon={copiedReport ? Check : Copy}
            onClick={copyReport}
          >
            {copiedReport ? "已复制全文" : "复制 Markdown"}
          </Button>
          <Button variant="primary" size="small" onClick={onCloseReportModal}>
            关闭
          </Button>
        </DrawerFooter>
      </Drawer>
    </div>
  );
}
