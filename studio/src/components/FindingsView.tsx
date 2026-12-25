import { useMemo, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import type { GlobalFindingItem } from "../../shared/types";
import { fmtDateTime } from "../api";
import { FruitSelect } from "./FruitSelect";

interface FindingsViewProps {
  findings: GlobalFindingItem[];
  onOpenTarget: (runId: string, code: string) => void;
}

export function FindingsView({ findings, onOpenTarget }: FindingsViewProps) {
  const [sevFilter, setSevFilter] = useState<"all" | "critical" | "high" | "medium">("all");
  const [kindFilter, setKindFilter] = useState<string>("all");

  const stats = useMemo(() => {
    const critical = findings.filter((f) => f.severity === "critical").length;
    const high = findings.filter((f) => f.severity === "high").length;
    const medium = findings.filter((f) => f.severity === "medium").length;
    const uniqueTargets = new Set(findings.map((f) => `${f.runId}/${f.targetCode}`)).size;
    return { total: findings.length, critical, high, medium, uniqueTargets };
  }, [findings]);

  const filtered = useMemo(
    () =>
      findings.filter((f) => {
        if (sevFilter !== "all" && f.severity !== sevFilter) return false;
        if (kindFilter !== "all" && f.kind !== kindFilter) return false;
        return true;
      }),
    [findings, sevFilter, kindFilter],
  );

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-[22px] font-semibold tracking-tight">发现</h1>
        <p className="mt-0.5 text-xs text-[var(--fruit-text-muted)]">
          跨任务确认战果、内网立足点与关键突破里程碑汇总
        </p>
      </div>

      <div className="grid grid-cols-2 gap-3.5 lg:grid-cols-5">
        <div className="fruit-card p-4">
          <div className="text-xs text-[var(--fruit-text-muted)]">发现总数</div>
          <div className="font-mono-tabular mt-2 text-[26px] font-bold leading-none">
            {stats.total}
          </div>
        </div>
        <div className="fruit-card p-4">
          <div className="text-xs text-[var(--fruit-text-muted)]">已验证战果 / 严重</div>
          <div className="font-mono-tabular mt-2 text-[26px] font-bold leading-none text-rose-600 dark:text-rose-400">
            {stats.critical}
          </div>
        </div>
        <div className="fruit-card p-4">
          <div className="text-xs text-[var(--fruit-text-muted)]">高危突破 / 跳板</div>
          <div className="font-mono-tabular mt-2 text-[26px] font-bold leading-none text-amber-600 dark:text-amber-400">
            {stats.high}
          </div>
        </div>
        <div className="fruit-card p-4">
          <div className="text-xs text-[var(--fruit-text-muted)]">中危会话 / 线索</div>
          <div className="font-mono-tabular mt-2 text-[26px] font-bold leading-none text-blue-600 dark:text-blue-400">
            {stats.medium}
          </div>
        </div>
        <div className="fruit-card p-4">
          <div className="text-xs text-[var(--fruit-text-muted)]">涉及目标</div>
          <div className="font-mono-tabular mt-2 text-[26px] font-bold leading-none">
            {stats.uniqueTargets}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center rounded-xl border border-[var(--fruit-border)] bg-[var(--fruit-surface)] p-0.5">
            {(
              [
                { id: "all", label: "全部" },
                { id: "critical", label: "严重 / 战果" },
                { id: "high", label: "高危" },
                { id: "medium", label: "中危" },
              ] as const
            ).map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => setSevFilter(s.id)}
                className={`rounded-lg px-3 py-1 text-xs font-medium transition-colors ${
                  sevFilter === s.id
                    ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                    : "text-[var(--fruit-text-secondary)] hover:text-[var(--fruit-text)]"
                }`}
              >
                {s.label}
              </button>
            ))}
          </div>

          <FruitSelect
            ariaLabel="按类型筛选"
            value={kindFilter}
            options={[
              { id: "all", label: "全部类型" },
              { id: "flag", label: "交付验证 (Flag)" },
              { id: "pivot", label: "内网跳板 (Pivot)" },
              { id: "milestone", label: "关键里程碑" },
            ]}
            onChange={setKindFilter}
            className="w-40"
          />
        </div>

        <span className="font-mono-tabular text-xs text-[var(--fruit-text-muted)]">
          共 {filtered.length} 条
        </span>
      </div>

      <section className="fruit-card overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-[var(--fruit-border)] text-[11px] text-[var(--fruit-text-muted)]">
              <tr>
                <th className="whitespace-nowrap py-3 pl-5 pr-3 font-medium">级别</th>
                <th className="whitespace-nowrap py-3 pr-3 font-medium">类型</th>
                <th className="whitespace-nowrap py-3 pr-3 font-medium">摘要</th>
                <th className="whitespace-nowrap py-3 pr-3 font-medium">所属任务 / 目标</th>
                <th className="whitespace-nowrap py-3 pr-5 text-right font-medium">时间</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--fruit-border)]">
              {filtered.map((item) => {
                const badge =
                  item.severity === "critical"
                    ? { bg: "bg-rose-50 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300", dot: "bg-rose-500", text: "严重" }
                    : item.severity === "high"
                      ? { bg: "bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300", dot: "bg-amber-500", text: "高危" }
                      : { bg: "bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300", dot: "bg-blue-500", text: "中危" };
                return (
                  <tr
                    key={item.id}
                    onClick={() => onOpenTarget(item.runId, item.targetCode)}
                    className="cursor-pointer transition-colors hover:bg-[var(--fruit-hover)]/50"
                  >
                    <td className="whitespace-nowrap py-3 pl-5 pr-3">
                      <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${badge.bg}`}>
                        <span className={`h-1.5 w-1.5 rounded-full ${badge.dot}`} />
                        {badge.text}
                      </span>
                    </td>
                    <td className="whitespace-nowrap py-3 pr-3">
                      <span className="rounded-md bg-[var(--fruit-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--fruit-text)]">
                        {item.kind === "flag" ? "Flag 交付" : item.kind === "pivot" ? "内网跳板" : "突破里程碑"}
                      </span>
                    </td>
                    <td className="max-w-[440px] py-3 pr-3">
                      <div className="truncate font-medium text-[var(--fruit-text)]">{item.title}</div>
                      <div className="font-mono-tabular truncate text-[11px] text-[var(--fruit-text-muted)]">
                        {item.summary}
                      </div>
                    </td>
                    <td className="whitespace-nowrap py-3 pr-3">
                      <span className="inline-flex items-center gap-1 text-[var(--fruit-text-secondary)]">
                        <span className="font-mono-tabular font-semibold text-[var(--fruit-text)]">
                          {item.targetCode}
                        </span>
                        <span className="text-[var(--fruit-text-faint)]">· {item.runId}</span>
                        <ArrowUpRight className="h-3 w-3 text-[var(--fruit-text-faint)]" />
                      </span>
                    </td>
                    <td className="font-mono-tabular whitespace-nowrap py-3 pr-5 text-right text-[var(--fruit-text-muted)]">
                      {fmtDateTime(item.ts)}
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
