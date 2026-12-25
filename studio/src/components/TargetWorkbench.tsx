import { useMemo, useState } from "react";
import { Button, Chip } from "@heroui/react";
import {
  Activity,
  ArrowLeft,
  Check,
  Copy,
  FileText,
  GitBranch,
  Layers,
  Network,
} from "lucide-react";
import type { TargetDetail } from "../../shared/types";
import { DOMAIN_META, fmtDuration, fmtTokens } from "../api";
import { PinwhyGraphView } from "./PinwhyGraphView";
import { PivotTopologyView } from "./PivotTopologyView";
import { SwarmTimelineView } from "./SwarmTimelineView";
import { TelemetryView } from "./TelemetryView";

interface TargetWorkbenchProps {
  detail: TargetDetail;
  onBack: () => void;
}

function buildTargetMarkdown(detail: TargetDetail): string {
  const { summary, assets, pinwhy, telemetry } = detail;
  const lines: string[] = [
    `# 目标渗透评估报告 — ${summary.unique_code}`,
    "",
    `- **领域**: ${summary.domain} | **交付进度**: ${summary.accepted_flags}/${summary.flag_count}`,
    `- **耗时**: ${fmtDuration(summary.elapsed_sec)} | **LLM**: ${fmtTokens(telemetry.promptTokens)} prompt（缓存 ${telemetry.cacheRatePct}%，${telemetry.totalRequests} 次请求）`,
    "",
    "## 目标入口",
    ...assets.targets.map((t) => `- \`${t.alias}\`: \`${t.addr}\` (epoch ${t.epoch}${t.active ? ", active" : ""})`),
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
        .map((f) => `- **[${f.id}] ${f.title}**${f.detail ? `\n  ${f.detail.replace(/\n/g, "\n  ")}` : ""}`),
    );
  }
  if (assets.primitives.length > 0) {
    lines.push(
      "",
      "## 已验证利用原语",
      ...assets.primitives.map((p) => `- **${p.kind}**: ${p.summary}\n  \`\`\`bash\n  ${p.command}\n  \`\`\``),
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

export function TargetWorkbench({ detail, onBack }: TargetWorkbenchProps) {
  const { summary, assets, pinwhy, telemetry, lanes, artifacts } = detail;
  const [activeTab, setActiveTab] = useState<"swarm" | "graph" | "pulse" | "assets" | "report">("swarm");
  const [copiedReport, setCopiedReport] = useState(false);

  const solved = summary.accepted_flags >= summary.flag_count && summary.flag_count > 0;
  const meta = DOMAIN_META[summary.domain] ?? {
    label: summary.domain,
    dot: "bg-stone-400",
    badge: "bg-stone-100 text-stone-700",
  };
  const markdown = useMemo(() => buildTargetMarkdown(detail), [detail]);

  const cachePct =
    telemetry.cacheRatePct ||
    (summary.prompt_tokens ? Math.round((summary.cached_tokens / summary.prompt_tokens) * 100) : 0);

  const tabs = [
    { id: "swarm", label: "蜂群泳道", count: telemetry.swarmSpans.length || lanes.workers.length, icon: Layers },
    { id: "graph", label: "Pinwhy 回放", count: pinwhy.counts.total, icon: GitBranch },
    { id: "pulse", label: "缓存脉冲", count: telemetry.totalRequests, icon: Activity },
    { id: "assets", label: "拓扑与资产", count: assets.internal_hosts.length + assets.credentials.length, icon: Network },
    { id: "report", label: "评估报告", count: null, icon: FileText },
  ] as const;

  const copyReport = () => {
    void navigator.clipboard.writeText(markdown);
    setCopiedReport(true);
    setTimeout(() => setCopiedReport(false), 1800);
  };

  return (
    <div className="space-y-4">
      <div className="fruit-card flex flex-wrap items-center justify-between gap-3 px-5 py-3.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <Button
            size="sm"
            variant="outline"
            onPress={onBack}
            className="h-8 rounded-xl border-[var(--fruit-border)] px-2.5 text-xs"
          >
            <ArrowLeft className="mr-1 h-3.5 w-3.5" />
            返回
          </Button>
          <h1 className="font-mono-tabular text-[18px] font-bold tracking-tight">
            {summary.unique_code}
          </h1>
          <Chip size="sm" variant="soft" color="default">
            {meta.label}
          </Chip>
          <Chip
            size="sm"
            variant="soft"
            color={solved ? "success" : summary.accepted_flags > 0 ? "warning" : "default"}
          >
            交付 {summary.accepted_flags}/{summary.flag_count}
          </Chip>
          {summary.failure_tags.map((tag) => (
            <Chip key={tag} size="sm" variant="soft" color="danger">
              {tag}
            </Chip>
          ))}
        </div>

        {/* 优雅分段胶囊导航 */}
        <div className="inline-flex items-center rounded-xl bg-[var(--fruit-subtle)] p-1">
          {tabs.map((t) => {
            const Icon = t.icon;
            const active = activeTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setActiveTab(t.id)}
                className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-medium transition-all ${
                  active
                    ? "bg-[var(--fruit-surface)] text-[var(--fruit-forest)] shadow-2xs"
                    : "text-[var(--fruit-text-muted)] hover:text-[var(--fruit-text)]"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{t.label}</span>
                {t.count !== null && (
                  <span className="font-mono-tabular text-[10px] opacity-70">{t.count}</span>
                )}
              </button>
            );
          })}
        </div>

        <div className="font-mono-tabular hidden items-center gap-2 text-xs text-[var(--fruit-text-muted)] xl:flex">
          <span className="rounded-lg bg-[var(--fruit-mint-soft)] px-2.5 py-1 font-semibold text-[var(--fruit-forest)]">
            缓存 {cachePct}%
          </span>
          <span className="rounded-lg bg-[var(--fruit-subtle)] px-2.5 py-1">
            {fmtTokens(telemetry.promptTokens || summary.prompt_tokens)} tok
          </span>
        </div>
      </div>

      {activeTab === "swarm" && (
        <SwarmTimelineView workers={lanes.workers} events={lanes.events} telemetry={telemetry} />
      )}

      {activeTab === "graph" && (
        <PinwhyGraphView runId={detail.runId} targetCode={summary.unique_code} pinwhy={pinwhy} />
      )}

      {activeTab === "pulse" && <TelemetryView telemetry={telemetry} />}

      {activeTab === "assets" && (
        <PivotTopologyView
          runId={detail.runId}
          targetCode={summary.unique_code}
          assets={assets}
          artifacts={artifacts}
        />
      )}

      {activeTab === "report" && (
        <section className="fruit-card overflow-hidden">
          <div className="flex items-center justify-between border-b border-[var(--fruit-border)] px-5 py-3">
            <span className="text-xs font-semibold">Markdown 渗透评估报告</span>
            <Button
              size="sm"
              variant="outline"
              onPress={copyReport}
              className="h-8 rounded-xl border-[var(--fruit-border)] px-3 text-xs"
            >
              {copiedReport ? (
                <>
                  <Check className="mr-1 h-3.5 w-3.5 text-emerald-600" />
                  已复制
                </>
              ) : (
                <>
                  <Copy className="mr-1 h-3.5 w-3.5" />
                  复制全文
                </>
              )}
            </Button>
          </div>
          <pre className="font-mono-tabular max-h-[calc(100vh-300px)] overflow-auto bg-[var(--fruit-canvas)] p-5 text-xs leading-relaxed whitespace-pre-wrap text-[var(--fruit-text-secondary)]">
            {markdown}
          </pre>
        </section>
      )}
    </div>
  );
}
