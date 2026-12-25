import { useMemo, useState } from "react";
import { Chip, Tooltip } from "@heroui/react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip as RechartsTooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  Activity,
  ArrowUpRight,
  Flame,
  Grid2x2,
  Layers,
  List,
  ShieldCheck,
  Sparkles,
  Zap,
} from "lucide-react";
import type { DashboardData, RunDetail, RunEventItem, TargetSummary } from "../../shared/types";
import { DOMAIN_META, fmtDuration, fmtRelative, fmtTokens } from "../api";

interface CockpitViewProps {
  dashboard: DashboardData;
  activeRun: RunDetail | null;
  liveEvents: RunEventItem[];
  onOpenTarget: (runId: string, code: string) => void;
  onNavigate: (page: "tasks" | "findings" | "assets" | "logs") => void;
}

export function CockpitView({
  dashboard,
  activeRun,
  liveEvents,
  onOpenTarget,
  onNavigate,
}: CockpitViewProps) {
  const [matrixMode, setMatrixMode] = useState<"matrix" | "list">("matrix");
  const [domainFilter, setDomainFilter] = useState<string>("all");

  const targets = activeRun?.targets ?? [];

  const groupedByDomain = useMemo(() => {
    const map = new Map<string, TargetSummary[]>();
    for (const t of targets) {
      if (domainFilter !== "all" && t.domain !== domainFilter) continue;
      const arr = map.get(t.domain) ?? [];
      arr.push(t);
      map.set(t.domain, arr);
    }
    return Array.from(map.entries()).sort((a, b) => b[1].length - a[1].length);
  }, [targets, domainFilter]);

  const activeFlags = activeRun?.flagsCaptured ?? dashboard.totalFlagsCaptured;
  const activeFlagsTotal = activeRun?.flagsTotal ?? dashboard.totalFlagsCount;
  const activeScorePct = activeRun?.scorePct ?? (activeFlagsTotal > 0 ? Number(((activeFlags / activeFlagsTotal) * 100).toFixed(1)) : 0);
  const activeCachePct = activeRun?.cacheHitRatePct ?? dashboard.overallCacheRatePct;
  const activePrompt = activeRun?.promptTokens ?? dashboard.totalPromptTokens;
  const activeCached = activeRun?.cachedTokens ?? dashboard.totalCachedTokens;
  const activeCompletion = activeRun?.completionTokens ?? dashboard.totalCompletionTokens;
  const activeSolved = activeRun?.targetsSolved ?? dashboard.solvedTargetsCount;
  const activeTotal = activeRun?.targetsTotal ?? dashboard.totalTargetsCount;

  const activityFeed = useMemo(() => {
    const runEvs = activeRun?.recentEvents ?? [];
    const merged = [...liveEvents.slice().reverse(), ...runEvs.slice().reverse()];
    if (merged.length > 0) return merged.slice(0, 14);
    return dashboard.recentActivity.slice(0, 14);
  }, [activeRun, liveEvents, dashboard.recentActivity]);

  const runFindings = useMemo(() => {
    if (!activeRun) return dashboard.recentFindings.slice(0, 10);
    const matched = dashboard.recentFindings.filter((f) => f.runId === activeRun.runId);
    return (matched.length > 0 ? matched : dashboard.recentFindings).slice(0, 10);
  }, [activeRun, dashboard.recentFindings]);

  const chartData = useMemo(
    () =>
      dashboard.tokenChart
        .filter((b) => b.total >= 1_000_000)
        .slice(-5)
        .map((b) => ({
          ...b,
          short:
            b.runId.length <= 12
              ? b.runId
              : b.runId.replace(/^tsecbench-/, "tsec-").replace(/^overnight-/, "").slice(0, 12),
        })),
    [dashboard.tokenChart],
  );

  return (
    <div className="space-y-5">
      {/* Fruit 专属顶部森绿微光战局横幅 */}
      <section className="fruit-hero-banner p-6">
        <div className="flex flex-col justify-between gap-6 lg:flex-row lg:items-center">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <Chip size="sm" variant="soft" color="success">
                {activeRun ? activeRun.runId : "全局聚合"}
              </Chip>
              {activeRun?.model && (
                <span className="font-mono-tabular rounded-full border border-[var(--fruit-border)] bg-[var(--fruit-surface)] px-2.5 py-0.5 text-[11px] text-[var(--fruit-text-secondary)]">
                  {activeRun.model}
                </span>
              )}
              {activeRun?.profile && (
                <span className="rounded-full bg-[var(--fruit-subtle)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--fruit-text-muted)]">
                  档位 · {activeRun.profile}
                </span>
              )}
            </div>
            <h1 className="text-[24px] font-bold tracking-tight text-[var(--fruit-text)]">
              自主攻防战局驾驶舱
            </h1>
            <p className="text-xs text-[var(--fruit-text-muted)]">
              共挂载 {dashboard.totalRunsCount} 个运行批次 · {dashboard.totalTargetsCount} 个评估目标 · 严格只读零内核侵入
            </p>
          </div>

          {/* 4 组高辨识度核心数字 */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-2xl border border-[var(--fruit-border)] bg-[var(--fruit-surface)]/90 px-4 py-3">
              <div className="text-[11px] font-medium text-[var(--fruit-text-muted)]">交付达成率</div>
              <div className="font-mono-tabular mt-1 flex items-baseline gap-1.5">
                <span className="text-2xl font-bold text-[var(--fruit-forest)]">
                  {activeScorePct}%
                </span>
                <span className="text-xs text-[var(--fruit-text-muted)]">
                  {activeFlags}/{activeFlagsTotal}
                </span>
              </div>
              <div className="mt-1 text-[10px] text-[var(--fruit-text-faint)]">
                全通 {activeSolved}/{activeTotal} 目标
              </div>
            </div>

            <div className="rounded-2xl border border-[var(--fruit-border)] bg-[var(--fruit-surface)]/90 px-4 py-3">
              <div className="flex items-center gap-1 text-[11px] font-medium text-[var(--fruit-text-muted)]">
                <Zap className="h-3 w-3 text-emerald-600" />
                Prefix 缓存命中
              </div>
              <div className="font-mono-tabular mt-1 text-2xl font-bold text-emerald-700 dark:text-emerald-400">
                {activeCachePct}%
              </div>
              <div className="font-mono-tabular mt-1 text-[10px] text-[var(--fruit-text-faint)]">
                省下 {fmtTokens(activeCached)} 输入
              </div>
            </div>

            <div className="rounded-2xl border border-[var(--fruit-border)] bg-[var(--fruit-surface)]/90 px-4 py-3">
              <div className="text-[11px] font-medium text-[var(--fruit-text-muted)]">累计 Token 吞吐</div>
              <div className="font-mono-tabular mt-1 text-2xl font-bold text-[var(--fruit-text)]">
                {fmtTokens(activePrompt + activeCompletion)}
              </div>
              <div className="font-mono-tabular mt-1 text-[10px] text-[var(--fruit-text-faint)]">
                入 {fmtTokens(activePrompt)} · 出 {fmtTokens(activeCompletion)}
              </div>
            </div>

            <div className="rounded-2xl border border-[var(--fruit-border)] bg-[var(--fruit-surface)]/90 px-4 py-3">
              <div className="text-[11px] font-medium text-[var(--fruit-text-muted)]">全局资产沉淀</div>
              <div className="font-mono-tabular mt-1 text-2xl font-bold text-[var(--fruit-text)]">
                {dashboard.totalAssetNodes}
              </div>
              <div className="mt-1 text-[10px] text-[var(--fruit-text-faint)]">
                凭据 {dashboard.totalCredentials} · 跳板 {dashboard.totalPivots}
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 主战区双栏：左 交互式战局热力矩阵（Fruit 独创） + 右 KV-Cache 经济图 & 实时脉搏 */}
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[1.45fr_1fr]">
        {/* Fruit 独创：交互式战局热力矩阵 */}
        <section className="fruit-card flex flex-col overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--fruit-border)] px-5 py-3.5">
            <div className="flex items-center gap-2">
              <Layers className="h-4 w-4 text-[var(--fruit-forest)]" />
              <h2 className="text-sm font-semibold">战场态势矩阵</h2>
              <span className="font-mono-tabular rounded-full bg-[var(--fruit-subtle)] px-2 py-0.5 text-[11px] text-[var(--fruit-text-muted)]">
                {targets.length} 目标
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {/* 领域微筛选 */}
              <div className="flex flex-wrap items-center gap-1">
                <button
                  type="button"
                  onClick={() => setDomainFilter("all")}
                  className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    domainFilter === "all"
                      ? "bg-[var(--fruit-forest)] text-white"
                      : "bg-[var(--fruit-subtle)] text-[var(--fruit-text-secondary)] hover:bg-[var(--fruit-hover)]"
                  }`}
                >
                  全部
                </button>
                {(activeRun?.domainBreakdown ?? []).map((d) => {
                  const meta = DOMAIN_META[d.domain] ?? { label: d.domain, dot: "bg-stone-400" };
                  const active = domainFilter === d.domain;
                  return (
                    <button
                      key={d.domain}
                      type="button"
                      onClick={() => setDomainFilter((cur) => (cur === d.domain ? "all" : d.domain))}
                      className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                        active
                          ? "bg-[var(--fruit-forest)] text-white"
                          : "bg-[var(--fruit-subtle)] text-[var(--fruit-text-secondary)] hover:bg-[var(--fruit-hover)]"
                      }`}
                    >
                      <span className={`h-1.5 w-1.5 rounded-full ${active ? "bg-white" : meta.dot}`} />
                      {meta.label}
                    </button>
                  );
                })}
              </div>

              {/* 矩阵 / 列表切换 */}
              <div className="inline-flex items-center rounded-xl bg-[var(--fruit-subtle)] p-0.5">
                <button
                  type="button"
                  onClick={() => setMatrixMode("matrix")}
                  className={`rounded-lg p-1.5 transition-all ${
                    matrixMode === "matrix"
                      ? "bg-[var(--fruit-surface)] text-[var(--fruit-text)] shadow-2xs"
                      : "text-[var(--fruit-text-muted)]"
                  }`}
                  title="态势瓷砖矩阵"
                >
                  <Grid2x2 className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setMatrixMode("list")}
                  className={`rounded-lg p-1.5 transition-all ${
                    matrixMode === "list"
                      ? "bg-[var(--fruit-surface)] text-[var(--fruit-text)] shadow-2xs"
                      : "text-[var(--fruit-text-muted)]"
                  }`}
                  title="紧凑明细表"
                >
                  <List className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>

          <div className="max-h-[540px] flex-1 overflow-y-auto p-5">
            {targets.length === 0 ? (
              <p className="py-16 text-center text-xs text-[var(--fruit-text-muted)]">
                当前批次暂无目标记录
              </p>
            ) : matrixMode === "matrix" ? (
              <div className="space-y-5">
                {groupedByDomain.map(([domain, list]) => {
                  const meta = DOMAIN_META[domain] ?? { label: domain, dot: "bg-stone-400" };
                  const solvedInDom = list.filter(
                    (t) => t.accepted_flags >= t.flag_count && t.flag_count > 0,
                  ).length;
                  const domPct = list.length > 0 ? Math.round((solvedInDom / list.length) * 100) : 0;

                  return (
                    <div key={domain}>
                      <div className="mb-2.5 flex items-center justify-between">
                        <div className="flex items-center gap-2 text-xs font-semibold">
                          <span className={`h-2 w-2 rounded-full ${meta.dot}`} />
                          <span>{meta.label}</span>
                          <span className="font-mono-tabular text-[11px] font-normal text-[var(--fruit-text-muted)]">
                            {solvedInDom}/{list.length} ({domPct}%)
                          </span>
                        </div>
                        <div className="h-1.5 w-28 overflow-hidden rounded-full bg-[var(--fruit-subtle)]">
                          <div
                            className="h-full rounded-full bg-emerald-500 transition-all"
                            style={{ width: `${domPct}%` }}
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-3 gap-2 sm:grid-cols-5 md:grid-cols-6 lg:grid-cols-7">
                        {list.map((t) => {
                          const solved = t.accepted_flags >= t.flag_count && t.flag_count > 0;
                          const partial = !solved && t.accepted_flags > 0;
                          const hasFailTag = t.failure_tags.length > 0;
                          const cachePct =
                            t.prompt_tokens > 0
                              ? Math.round((t.cached_tokens / t.prompt_tokens) * 100)
                              : 0;

                          const tileStyle = solved
                            ? "border-emerald-200 bg-emerald-50/75 text-emerald-950 hover:border-emerald-400 hover:bg-emerald-50 dark:border-emerald-800/80 dark:bg-emerald-950/40 dark:text-emerald-100"
                            : partial
                              ? "border-amber-200 bg-amber-50/80 text-amber-950 hover:border-amber-400 dark:border-amber-800/80 dark:bg-amber-950/40 dark:text-amber-100"
                              : hasFailTag
                                ? "border-rose-200/90 bg-rose-50/40 text-[var(--fruit-text)] hover:border-rose-400 dark:border-rose-900/70 dark:bg-rose-950/25"
                                : "border-[var(--fruit-border)] bg-[var(--fruit-canvas)] text-[var(--fruit-text-secondary)] hover:border-[var(--fruit-border-strong)]";

                          return (
                            <Tooltip key={t.unique_code} delay={120}>
                              <Tooltip.Trigger>
                                <button
                                  type="button"
                                  onClick={() => activeRun && onOpenTarget(activeRun.runId, t.unique_code)}
                                  className={`group relative flex w-full flex-col justify-between rounded-xl border px-2.5 py-2 text-left transition-all hover:-translate-y-[1px] hover:shadow-xs ${tileStyle}`}
                                >
                                  <div className="flex items-center justify-between gap-1">
                                    <span className="font-mono-tabular truncate text-[11px] font-semibold">
                                      {t.unique_code}
                                    </span>
                                    {t.flag_count > 1 && (
                                      <span className="font-mono-tabular text-[9px] font-bold opacity-70">
                                        ×{t.flag_count}
                                      </span>
                                    )}
                                  </div>
                                  <div className="font-mono-tabular mt-1.5 flex items-center justify-between text-[10px] opacity-75">
                                    <span>
                                      {t.accepted_flags}/{t.flag_count}
                                    </span>
                                    <span>{cachePct > 0 ? `${cachePct}%` : "—"}</span>
                                  </div>
                                </button>
                              </Tooltip.Trigger>
                              <Tooltip.Content className="rounded-xl bg-zinc-900 px-3 py-2 text-[11px] text-white shadow-lg">
                                <div className="font-mono-tabular font-semibold">
                                  {t.unique_code} · 交付 {t.accepted_flags}/{t.flag_count}
                                </div>
                                <div className="font-mono-tabular mt-0.5 text-zinc-300">
                                  耗时 {fmtDuration(t.elapsed_sec)} · {fmtTokens(t.prompt_tokens)} tok (缓存 {cachePct}%)
                                </div>
                                {t.failure_tags.length > 0 && (
                                  <div className="mt-1 text-rose-300">
                                    标签: {t.failure_tags.join(", ")}
                                  </div>
                                )}
                              </Tooltip.Content>
                            </Tooltip>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[var(--fruit-border)] text-[11px] text-[var(--fruit-text-muted)]">
                  <tr>
                    <th className="py-2 pr-3 font-medium">目标</th>
                    <th className="py-2 pr-3 font-medium">交付</th>
                    <th className="py-2 pr-3 text-right font-medium">耗时</th>
                    <th className="py-2 pr-3 text-right font-medium">输入 / 缓存</th>
                    <th className="py-2 text-right font-medium">资产</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--fruit-border)]">
                  {targets.map((t) => {
                    const cachePct =
                      t.prompt_tokens > 0 ? Math.round((t.cached_tokens / t.prompt_tokens) * 100) : 0;
                    return (
                      <tr
                        key={t.unique_code}
                        onClick={() => activeRun && onOpenTarget(activeRun.runId, t.unique_code)}
                        className="cursor-pointer transition-colors hover:bg-[var(--fruit-subtle)]/70"
                      >
                        <td className="font-mono-tabular py-2 pr-3 font-semibold">{t.unique_code}</td>
                        <td className="font-mono-tabular py-2 pr-3">
                          {t.accepted_flags}/{t.flag_count}
                        </td>
                        <td className="font-mono-tabular py-2 pr-3 text-right text-[var(--fruit-text-muted)]">
                          {fmtDuration(t.elapsed_sec)}
                        </td>
                        <td className="font-mono-tabular py-2 pr-3 text-right">
                          {fmtTokens(t.prompt_tokens)}{" "}
                          <span className="text-emerald-600">{cachePct}%</span>
                        </td>
                        <td className="font-mono-tabular py-2 text-right text-[11px] text-[var(--fruit-text-muted)]">
                          C:{t.credentials_count ?? 0} H:{t.internal_hosts_count ?? 0}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>

          <div className="flex items-center justify-between border-t border-[var(--fruit-border)] bg-[var(--fruit-canvas)]/70 px-5 py-2.5 text-[11px] text-[var(--fruit-text-muted)]">
            <div className="flex items-center gap-4">
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded border border-emerald-300 bg-emerald-100" />
                已通关
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded border border-amber-300 bg-amber-100" />
                部分进展
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded border border-rose-300 bg-rose-50" />
                停滞 / 熔断
              </span>
            </div>
            <button
              type="button"
              onClick={() => onNavigate("tasks")}
              className="inline-flex items-center gap-1 font-medium text-[var(--fruit-forest)] hover:underline"
            >
              进入完整任务表
              <ArrowUpRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </section>

        {/* 右侧：KV-Cache 跨批次经济柱状图 + 实时突破脉搏 */}
        <div className="flex flex-col gap-5">
          <section className="fruit-card p-5">
            <div className="mb-3 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-emerald-600" />
                <h2 className="text-sm font-semibold">Prefix Cache 经济账</h2>
              </div>
              <span className="font-mono-tabular rounded-full bg-[var(--fruit-mint-soft)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--fruit-forest)]">
                全局 {dashboard.overallCacheRatePct}% 命中
              </span>
            </div>

            <div className="mb-2 flex items-center gap-4 text-[11px] text-[var(--fruit-text-muted)]">
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full bg-emerald-500" /> 缓存读
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full bg-sky-500" /> 新输入
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full bg-violet-500" /> 输出
              </span>
            </div>

            <div className="h-[200px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={chartData} margin={{ top: 6, right: 12, left: -10, bottom: 2 }} barCategoryGap="38%">
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#ecebe6" />
                  <XAxis
                    dataKey="short"
                    interval={0}
                    tick={{ fontSize: 10, fill: "#707872" }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <YAxis
                    tickFormatter={(v: number) => fmtTokens(v)}
                    tick={{ fontSize: 10, fill: "#707872" }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <RechartsTooltip
                    cursor={{ fill: "rgba(15, 76, 58, 0.05)" }}
                    contentStyle={{
                      backgroundColor: "var(--fruit-surface)",
                      borderColor: "var(--fruit-border)",
                      borderRadius: "12px",
                      fontSize: "12px",
                    }}
                    formatter={(val: unknown, name: unknown) => [
                      fmtTokens(Number(val ?? 0)),
                      name === "cachedRead" ? "缓存命中" : name === "uncachedInput" ? "未命中输入" : "输出",
                    ]}
                  />
                  <Bar dataKey="uncachedInput" stackId="tok" fill="#0ea5e9" radius={[0, 0, 4, 4]} maxBarSize={36} isAnimationActive={false} />
                  <Bar dataKey="output" stackId="tok" fill="#8b5cf6" maxBarSize={36} isAnimationActive={false} />
                  <Bar dataKey="cachedRead" stackId="tok" fill="#10b981" radius={[6, 6, 0, 0]} maxBarSize={36} isAnimationActive={false} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </section>

          {/* 实时突破脉搏（战果 + 关键事件双视角切换） */}
          <section className="fruit-card flex flex-1 flex-col overflow-hidden">
            <div className="flex items-center justify-between border-b border-[var(--fruit-border)] px-5 py-3">
              <div className="flex items-center gap-2 text-sm font-semibold">
                <Flame className="h-4 w-4 text-amber-500" />
                最新战果与事件脉搏
              </div>
              <button
                type="button"
                onClick={() => onNavigate("findings")}
                className="inline-flex items-center gap-1 text-xs text-[var(--fruit-text-muted)] hover:text-[var(--fruit-forest)]"
              >
                全部战果
                <ArrowUpRight className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="max-h-[268px] divide-y divide-[var(--fruit-border)] overflow-y-auto px-5">
              {runFindings.slice(0, 6).map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => onOpenTarget(f.runId, f.targetCode)}
                  className="flex w-full items-center justify-between gap-3 py-2.5 text-left transition-colors hover:bg-[var(--fruit-subtle)]/50"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <ShieldCheck
                      className={`h-4 w-4 shrink-0 ${
                        f.kind === "flag"
                          ? "text-emerald-600"
                          : f.kind === "pivot"
                            ? "text-amber-600"
                            : "text-sky-600"
                      }`}
                    />
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold">{f.title}</div>
                      <div className="font-mono-tabular truncate text-[11px] text-[var(--fruit-text-muted)]">
                        {f.summary}
                      </div>
                    </div>
                  </div>
                  <span className="font-mono-tabular shrink-0 text-[10px] text-[var(--fruit-text-faint)]">
                    {fmtRelative(f.ts)}
                  </span>
                </button>
              ))}
              {activityFeed.slice(0, 4).map((ev, i) => (
                <div key={`${ev.ts}-${i}`} className="flex items-center justify-between gap-3 py-2.5 text-xs">
                  <div className="flex min-w-0 items-center gap-2">
                    <Activity className="h-3.5 w-3.5 shrink-0 text-[var(--fruit-text-muted)]" />
                    <span className="font-mono-tabular shrink-0 font-semibold">{ev.scope}</span>
                    <span className="truncate text-[11px] text-[var(--fruit-text-secondary)]">
                      {ev.message}
                    </span>
                  </div>
                  <span className="font-mono-tabular shrink-0 text-[10px] text-[var(--fruit-text-faint)]">
                    {fmtRelative(ev.ts)}
                  </span>
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
