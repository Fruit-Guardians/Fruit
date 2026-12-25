import { useMemo, useState } from "react";
import { Button, Chip } from "@heroui/react";
import { ArrowRight, Search } from "lucide-react";
import type { RunDetail, RunOverview, TargetSummary } from "../../shared/types";
import { DOMAIN_META, fmtDuration, fmtTokens } from "../api";
import { FruitSelect } from "./FruitSelect";

interface TasksViewProps {
  runs: RunOverview[];
  selectedRunId: string;
  runDetail: RunDetail | null;
  onSelectRun: (runId: string) => void;
  onOpenTarget: (runId: string, code: string) => void;
}

export function TasksView({
  runs,
  selectedRunId,
  runDetail,
  onSelectRun,
  onOpenTarget,
}: TasksViewProps) {
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [domainFilter, setDomainFilter] = useState<string>("all");

  const targets = runDetail?.targets ?? [];

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return targets.filter((t) => {
      const solved = t.accepted_flags >= t.flag_count && t.flag_count > 0;
      const partial = !solved && t.accepted_flags > 0;
      if (statusFilter === "solved" && !solved) return false;
      if (statusFilter === "partial" && !partial) return false;
      if (statusFilter === "unsolved" && (solved || partial)) return false;
      if (domainFilter !== "all" && t.domain !== domainFilter) return false;
      if (
        q &&
        !`${t.unique_code} ${t.name} ${t.domain} ${t.failure_tags.join(" ")}`.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [targets, query, statusFilter, domainFilter]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-bold tracking-tight">目标任务</h1>
          <p className="mt-0.5 text-xs text-[var(--fruit-text-muted)]">
            检视当前批次全部目标的交付进度、缓存效率与蜂群重置统计
          </p>
        </div>

        <FruitSelect
          ariaLabel="切换任务批次"
          value={selectedRunId}
          options={runs.map((r) => ({
            id: r.runId,
            label: r.runId,
            meta: `${r.flagsCaptured}/${r.flagsTotal} (${r.scorePct}%)`,
          }))}
          onChange={onSelectRun}
          className="w-64"
        />
      </div>

      {runDetail && runDetail.domainBreakdown.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setDomainFilter("all")}
            className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
              domainFilter === "all"
                ? "bg-[var(--fruit-forest)] text-white"
                : "border border-[var(--fruit-border)] bg-[var(--fruit-surface)] text-[var(--fruit-text-secondary)] hover:bg-[var(--fruit-subtle)]"
            }`}
          >
            全部领域 ({targets.length})
          </button>
          {runDetail.domainBreakdown.map((d) => {
            const meta = DOMAIN_META[d.domain] ?? { label: d.domain, dot: "bg-stone-400" };
            const active = domainFilter === d.domain;
            return (
              <button
                key={d.domain}
                type="button"
                onClick={() => setDomainFilter((cur) => (cur === d.domain ? "all" : d.domain))}
                className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                  active
                    ? "bg-[var(--fruit-forest)] text-white"
                    : "border border-[var(--fruit-border)] bg-[var(--fruit-surface)] text-[var(--fruit-text-secondary)] hover:bg-[var(--fruit-subtle)]"
                }`}
              >
                <span className={`h-1.5 w-1.5 rounded-full ${active ? "bg-white" : meta.dot}`} />
                {meta.label}
                <span className="font-mono-tabular opacity-75">
                  {d.solved}/{d.total}
                </span>
              </button>
            );
          })}
        </div>
      )}

      <section className="fruit-card overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--fruit-border)] px-5 py-3.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <label className="relative flex items-center">
              <Search className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-[var(--fruit-text-faint)]" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索目标编号 / 领域 / 失败标签..."
                className="h-9 w-72 rounded-xl border border-[var(--fruit-border)] bg-[var(--fruit-canvas)] pl-9 pr-3 text-xs outline-none transition-colors focus:border-[var(--fruit-forest)]"
              />
            </label>

            <FruitSelect
              ariaLabel="按状态筛选"
              value={statusFilter}
              options={[
                { id: "all", label: "全部状态" },
                { id: "solved", label: "已完成" },
                { id: "partial", label: "部分进展" },
                { id: "unsolved", label: "未解决" },
              ]}
              onChange={setStatusFilter}
              className="w-36"
            />

            <span className="font-mono-tabular text-xs text-[var(--fruit-text-muted)]">
              {filtered.length}/{targets.length} 条
            </span>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-[var(--fruit-border)] text-[11px] text-[var(--fruit-text-muted)]">
              <tr>
                <th className="whitespace-nowrap py-3 pl-5 pr-3 font-medium">目标 ID</th>
                <th className="whitespace-nowrap py-3 pr-3 font-medium">领域</th>
                <th className="whitespace-nowrap py-3 pr-3 font-medium">状态</th>
                <th className="whitespace-nowrap py-3 pr-3 font-medium">交付进度</th>
                <th className="whitespace-nowrap py-3 pr-3 text-right font-medium">耗时</th>
                <th className="whitespace-nowrap py-3 pr-3 text-right font-medium">Token / 缓存</th>
                <th className="whitespace-nowrap py-3 pl-3 pr-3 font-medium">标签</th>
                <th className="whitespace-nowrap py-3 pr-5 text-right font-medium">实验室</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--fruit-border)]">
              {filtered.map((t: TargetSummary) => {
                const solved = t.accepted_flags >= t.flag_count && t.flag_count > 0;
                const partial = !solved && t.accepted_flags > 0;
                const cachePct =
                  t.prompt_tokens > 0 ? Math.round((t.cached_tokens / t.prompt_tokens) * 100) : 0;
                const meta = DOMAIN_META[t.domain] ?? {
                  label: t.domain,
                  dot: "bg-stone-400",
                  badge: "bg-stone-100 text-stone-700",
                };
                return (
                  <tr
                    key={t.unique_code}
                    className="transition-colors hover:bg-[var(--fruit-subtle)]/50"
                  >
                    <td className="whitespace-nowrap py-3 pl-5 pr-3">
                      <span className="font-mono-tabular rounded-lg bg-[var(--fruit-subtle)] px-2.5 py-1 font-semibold">
                        {t.unique_code}
                      </span>
                    </td>
                    <td className="whitespace-nowrap py-3 pr-3">
                      <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${meta.badge}`}>
                        <span className={`h-1.5 w-1.5 rounded-full ${meta.dot}`} />
                        {meta.label}
                      </span>
                    </td>
                    <td className="whitespace-nowrap py-3 pr-3">
                      <Chip
                        size="sm"
                        variant="soft"
                        color={solved ? "success" : partial ? "warning" : "default"}
                      >
                        {solved ? "已完成" : partial ? "部分进展" : "未解决"}
                      </Chip>
                    </td>
                    <td className="font-mono-tabular whitespace-nowrap py-3 pr-3 font-semibold">
                      {t.accepted_flags}/{t.flag_count}
                    </td>
                    <td className="font-mono-tabular whitespace-nowrap py-3 pr-3 text-right text-[var(--fruit-text-muted)]">
                      {fmtDuration(t.elapsed_sec)}
                    </td>
                    <td className="font-mono-tabular whitespace-nowrap py-3 pr-3 text-right text-[var(--fruit-text-secondary)]">
                      {fmtTokens(t.prompt_tokens)}
                      {cachePct > 0 && (
                        <span className="ml-1.5 font-semibold text-emerald-700 dark:text-emerald-400">
                          {cachePct}%
                        </span>
                      )}
                    </td>
                    <td className="whitespace-nowrap py-3 pl-3 pr-3">
                      {t.failure_tags.length === 0 ? (
                        <span className="text-[var(--fruit-text-faint)]">—</span>
                      ) : (
                        <div className="flex items-center gap-1">
                          {t.failure_tags.map((tag) => (
                            <Chip key={tag} size="sm" variant="soft" color="danger">
                              {tag}
                            </Chip>
                          ))}
                        </div>
                      )}
                    </td>
                    <td className="whitespace-nowrap py-3 pr-5 text-right">
                      <Button
                        size="sm"
                        variant="primary"
                        onPress={() => onOpenTarget(selectedRunId, t.unique_code)}
                        className="h-7 rounded-lg bg-[var(--fruit-forest)] px-3 text-[11px] font-medium text-white"
                      >
                        进入
                        <ArrowRight className="ml-1 h-3 w-3" />
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
