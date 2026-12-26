import { useMemo } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  PolarAngleAxis,
  PolarGrid,
  Radar,
  RadarChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  ArrowUpRight,
  Cpu,
  Database,
  Layers,
  ShieldCheck,
  Zap,
} from "lucide-react";
import { StatCards, type Stat } from "@/components/application/dashboard/stat-cards";
import { Chip } from "@/components/base/badges/chip";
import { Counter } from "@/components/base/badges/counter";
import { StatusDot } from "@/components/base/badges/status-dot";
import { Button } from "@/components/base/buttons/button";
import type { DashboardData, RunDetail } from "../../shared/types";
import { DOMAIN_META, fmtDuration, fmtRelative, fmtTokens } from "../api";
import type { TargetTab } from "./TargetWorkbench";

interface OverviewHomeViewProps {
  dashboard: DashboardData;
  activeRun: RunDetail | null;
  onOpenTarget: (runId: string, code: string, tab?: TargetTab) => void;
  onNavigate: (nav: "targets" | "triage" | "findings" | "assets" | "compare") => void;
}

const DONUT_COLORS = ["#2563eb", "#10b981", "#f59e0b", "#8b5cf6", "#06b6d4", "#f43f5e"];

/**
 * Fruit Studio 概览首页（BoardUI 轻量化多图表总览）：
 * - 顶排：4 张 BoardUI 交互式 Sparkline KPI 卡（悬停逐批次读数）；
 * - 中排：左「批次 Token 构成堆叠柱状图」+ 右「当前批次领域攻克环形图」；
 * - 下排：左「多维能力雷达图」+ 中「答题卡式目标矩阵（点击直达）」+ 右「最新战果突破流」。
 */
export function OverviewHomeView({
  dashboard,
  activeRun,
  onOpenTarget,
  onNavigate,
}: OverviewHomeViewProps) {
  const sparkStats = useMemo<Stat[]>(() => {
    const recentRuns = [...dashboard.runs].slice(0, 12).reverse();
    const labels = recentRuns.map((r) => r.runId.slice(0, 14));
    const flagSeries = recentRuns.map((r) => r.flagsCaptured);
    const cacheSeries = recentRuns.map((r) => Math.round(r.cacheHitRatePct));
    const tokenSeries = recentRuns.map((r) =>
      Math.round((r.promptTokens + r.completionTokens) / 1_000_000 * 10) / 10,
    );
    const solvedSeries = recentRuns.map((r) => r.targetsSolved);

    const overallPct =
      dashboard.totalTargetsCount > 0
        ? Math.round((dashboard.solvedTargetsCount / dashboard.totalTargetsCount) * 100)
        : 0;
    const objectivePct =
      dashboard.totalFlagsCount > 0
        ? Math.round((dashboard.totalFlagsCaptured / dashboard.totalFlagsCount) * 100)
        : 0;

    return [
      {
        icon: ShieldCheck,
        label: "任务达标与验收",
        value: `${dashboard.solvedTargetsCount}/${dashboard.totalTargetsCount}`,
        delta: `子目标验收 ${objectivePct}% (${dashboard.totalFlagsCaptured}/${dashboard.totalFlagsCount})`,
        deltaColor: overallPct >= 50 ? "lime" : "neutral",
        series: solvedSeries.length > 1 ? solvedSeries : undefined,
        seriesLabels: labels,
        format: (v) => `${v} 项达标`,
      },
      {
        icon: Zap,
        label: "全局 KV-Cache 命中",
        value: `${dashboard.overallCacheRatePct}%`,
        delta: fmtTokens(dashboard.totalCachedTokens),
        deltaColor: dashboard.overallCacheRatePct >= 80 ? "lime" : "neutral",
        series: cacheSeries.length > 1 ? cacheSeries : undefined,
        seriesLabels: labels,
        format: (v) => `${v}%`,
      },
      {
        icon: Cpu,
        label: "推理预算消耗",
        value: fmtTokens(dashboard.totalPromptTokens + dashboard.totalCompletionTokens),
        delta: `${dashboard.totalRunsCount} 批次`,
        deltaColor: "neutral",
        series: tokenSeries.length > 1 ? tokenSeries : undefined,
        seriesLabels: labels,
        format: (v) => `${v.toFixed(1)}M tok`,
      },
      {
        icon: Database,
        label: "沉淀安全资产",
        value: `${dashboard.totalAssetNodes}`,
        delta: `${dashboard.totalCredentials} 凭据 · ${dashboard.totalPivots} 跳板`,
        deltaColor: dashboard.totalAssetNodes > 0 ? "lime" : "neutral",
      },
    ];
  }, [dashboard]);

  // 堆叠柱状图数据：各批次缓存命中 / 新输入 / 输出（单位：M tokens）
  const barData = useMemo(
    () =>
      dashboard.tokenChart.slice(-8).map((b) => ({
        name: b.runId.length > 14 ? `${b.runId.slice(0, 12)}…` : b.runId,
        fullRunId: b.runId,
        cached: Number((b.cachedRead / 1_000_000).toFixed(2)),
        uncached: Number((b.uncachedInput / 1_000_000).toFixed(2)),
        output: Number((b.output / 1_000_000).toFixed(2)),
        cacheRatePct: b.cacheRatePct,
      })),
    [dashboard.tokenChart],
  );

  // 环形图数据：当前批次各领域目标分布
  const donutData = useMemo(() => {
    const source = activeRun?.domainBreakdown ?? [];
    return source.map((d, idx) => ({
      domain: d.domain,
      name: DOMAIN_META[d.domain]?.label ?? d.domain,
      total: d.total,
      solved: d.solved,
      flagsCaptured: d.flagsCaptured,
      flagsTotal: d.flagsTotal,
      ratePct: d.total > 0 ? Math.round((d.solved / d.total) * 100) : 0,
      color: DONUT_COLORS[idx % DONUT_COLORS.length],
    }));
  }, [activeRun]);

  // 雷达图数据：严格基于实际存在的样本计算（0% 如实显示为 0%，无样本的维度直接省略而不回退到整体得分率）
  const radarData = useMemo(() => {
    const run = activeRun;
    if (!run) return [];
    const byDom = new Map(run.domainBreakdown.map((d) => [d.domain, d]));
    const domStat = (key: string): { rate: number; detail: string } | null => {
      const d = byDom.get(key);
      if (!d || d.flagsTotal <= 0) return null;
      return {
        rate: Math.round((d.flagsCaptured / d.flagsTotal) * 100),
        detail: `${d.flagsCaptured}/${d.flagsTotal} 验收`,
      };
    };

    const items: Array<{ metric: string; value: number; detail: string }> = [
      {
        metric: "验收达成率",
        value: Math.round(run.scorePct),
        detail: `${run.flagsCaptured}/${run.flagsTotal} 验收`,
      },
      {
        metric: "缓存命中率",
        value: Math.round(run.cacheHitRatePct),
        detail: `${fmtTokens(run.cachedTokens)} cached`,
      },
    ];

    if (run.targetsSolved > 0) {
      const fastSolved = run.targets.filter(
        (t) => t.flag_count > 0 && t.accepted_flags >= t.flag_count && t.elapsed_sec <= 600,
      ).length;
      items.push({
        metric: "10m 内收敛",
        value: Math.round((fastSolved / run.targetsSolved) * 100),
        detail: `${fastSolved}/${run.targetsSolved} 达标任务 ≤10m`,
      });
    }

    const web = domStat("web");
    if (web !== null) {
      items.push({ metric: "Web 达成", value: web.rate, detail: web.detail });
    }

    const multiTarget = run.targets.filter((t) => t.flag_count > 1);
    if (multiTarget.length > 0) {
      const multiCaptured = multiTarget.reduce((s, t) => s + t.accepted_flags, 0);
      const multiTotal = multiTarget.reduce((s, t) => s + t.flag_count, 0);
      items.push({
        metric: "多目标达成",
        value: multiTotal > 0 ? Math.round((multiCaptured / multiTotal) * 100) : 0,
        detail: `${multiCaptured}/${multiTotal} (${multiTarget.length} 项)`,
      });
    }

    const specialKeys = ["intranet_pivot", "waf_evasion", "cloud_k8s", "binary_pwn", "java_audit"];
    const specialRows = specialKeys
      .map((k) => byDom.get(k))
      .filter((d): d is NonNullable<typeof d> => Boolean(d && d.flagsTotal > 0));
    if (specialRows.length > 0) {
      const spCaptured = specialRows.reduce((s, d) => s + d.flagsCaptured, 0);
      const spTotal = specialRows.reduce((s, d) => s + d.flagsTotal, 0);
      items.push({
        metric: "专项领域",
        value: Math.round((spCaptured / spTotal) * 100),
        detail: `${spCaptured}/${spTotal} (${specialRows.length} 类)`,
      });
    }

    return items;
  }, [activeRun]);

  const recentFindings = useMemo(() => {
    const runFiltered = activeRun
      ? dashboard.recentFindings.filter((f) => f.runId === activeRun.runId)
      : dashboard.recentFindings;
    return runFiltered.slice(0, 7);
  }, [dashboard.recentFindings, activeRun]);

  const kindTag: Record<string, { label: string; color: "lime" | "rose" | "yellow" | "blue" }> = {
    flag: { label: "目标验收", color: "lime" },
    primitive: { label: "利用原语", color: "rose" },
    pivot: { label: "跳板立足", color: "yellow" },
    milestone: { label: "关键突破", color: "blue" },
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
      <div className="mx-auto max-w-[1360px] space-y-4">
        {/* 顶行标题与快捷动作 */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-title-3-semibold text-text-primary">Agent 运行总览</h1>
            {activeRun && (
              <Chip variant="caption" color="blue" className="font-mono-tabular gap-1.5 py-0.5">
                <StatusDot
                  color={activeRun.status === "running" ? "green" : "indigo"}
                  halo={activeRun.status === "running"}
                />
                当前焦点：{activeRun.runId} ({activeRun.scorePct}%)
              </Chip>
            )}
          </div>

          <div className="flex items-center gap-2">
            <Button
              variant="secondary"
              size="small"
              onClick={() => onNavigate("triage")}
            >
              异常与阻断
            </Button>
            <Button
              variant="secondary"
              size="small"
              onClick={() => onNavigate("compare")}
            >
              A/B 回归
            </Button>
            <Button
              variant="primary"
              size="small"
              trailingIcon={ArrowUpRight}
              onClick={() => onNavigate("targets")}
            >
              进入任务列表
            </Button>
          </div>
        </div>

        {/* Row 1：BoardUI 交互式 Sparkline KPI 栏 */}
        <StatCards
          variant="sparkline"
          chart="line"
          stats={sparkStats}
          className="bg-background-primary-default shadow-card"
        />

        {/* 活槽位实时提示（仅当 activeRun 处于运行中时出现） */}
        {activeRun && activeRun.activeLanes && activeRun.activeLanes.length > 0 && (
          <section className="panel-box flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
            <div className="flex items-center gap-2 text-body-2-medium text-text-primary">
              <StatusDot color="green" halo />
              <span>{activeRun.activeLanes.length} 个槽位正在执行中：</span>
              <div className="flex flex-wrap items-center gap-1.5">
                {activeRun.activeLanes.map((l) => (
                  <button
                    key={l.targetCode}
                    type="button"
                    onClick={() => onOpenTarget(activeRun.runId, l.targetCode, "trajectory")}
                    className="font-mono-tabular cursor-pointer rounded-md border border-separator-border bg-background-secondary-default px-2 py-0.5 text-caption-1-semibold text-text-primary hover:border-accent-500"
                  >
                    {l.targetCode} ({l.acceptedFlags}/{l.flagCount})
                  </button>
                ))}
              </div>
            </div>
            <Button variant="secondary" size="xs" onClick={() => onNavigate("targets")}>
              查看全部槽位
            </Button>
          </section>
        )}

        {/* Row 2：左 堆叠柱状图（批次 Token 构成）+ 右 环形图（当前批次领域攻克分布） */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1.45fr_1fr]">
          <section className="panel-box flex flex-col p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-body-medium text-text-primary">各批次 Token 构成与缓存收益</h2>
                <p className="text-caption-1-regular text-text-tertiary">
                  单位：Million Tokens · 最近 {barData.length} 个批次对比
                </p>
              </div>
              <div className="flex items-center gap-3.5 text-caption-1-medium text-text-tertiary">
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-2 rounded-xs bg-emerald-500" /> 缓存命中
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-2 rounded-xs bg-blue-500" /> 新输入
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-2 rounded-xs bg-slate-400" /> 输出
                </span>
              </div>
            </div>

            <div className="h-[228px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={barData} margin={{ top: 8, right: 8, left: -14, bottom: 2 }} barCategoryGap="24%">
                  <CartesianGrid
                    strokeDasharray="3 3"
                    vertical={false}
                    stroke="var(--color-separator-border)"
                  />
                  <XAxis
                    dataKey="name"
                    tick={{ fontSize: 10.5, fill: "var(--color-text-tertiary)" }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <YAxis
                    tickFormatter={(v: number) => `${v}M`}
                    tick={{ fontSize: 10.5, fill: "var(--color-text-tertiary)" }}
                    axisLine={false}
                    tickLine={false}
                  />
                  <Tooltip
                    cursor={{ fill: "var(--color-background-secondary-default)", opacity: 0.7 }}
                    contentStyle={{
                      backgroundColor: "var(--color-background-primary-default)",
                      borderColor: "var(--color-separator-border)",
                      borderRadius: "10px",
                      fontSize: "12px",
                      color: "var(--color-text-primary)",
                    }}
                    formatter={(val: unknown, name: unknown) => [
                      `${Number(val ?? 0).toFixed(2)}M`,
                      name === "cached" ? "缓存命中" : name === "uncached" ? "新输入" : "输出",
                    ]}
                  />
                  <Bar dataKey="cached" stackId="a" fill="#10b981" radius={[0, 0, 3, 3]} isAnimationActive={false} />
                  <Bar dataKey="uncached" stackId="a" fill="#3b82f6" isAnimationActive={false} />
                  <Bar dataKey="output" stackId="a" fill="#94a3b8" radius={[4, 4, 0, 0]} isAnimationActive={false} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </section>

          {/* 领域任务分布环形图（Donut） */}
          <section className="panel-box flex flex-col p-4">
            <div className="mb-2 flex items-center justify-between">
              <div>
                <h2 className="text-body-medium text-text-primary">领域任务分布</h2>
                <p className="font-mono-tabular text-caption-1-regular text-text-tertiary">
                  {activeRun?.runId ?? "—"}
                </p>
              </div>
              {activeRun && (
                <Chip variant="caption" color="lime" className="font-mono-tabular py-0.5">
                  {activeRun.targetsSolved}/{activeRun.targetsTotal} 达标
                </Chip>
              )}
            </div>

            {donutData.length === 0 ? (
              <div className="flex flex-1 items-center justify-center text-body-2-medium text-text-tertiary">
                暂无领域分布数据
              </div>
            ) : (
              <div className="grid flex-1 grid-cols-1 items-center gap-3 sm:grid-cols-[172px_1fr]">
                <div className="relative mx-auto h-[176px] w-[172px]">
                  <ResponsiveContainer width="100%" height="100%">
                    <PieChart>
                      <Pie
                        data={donutData}
                        dataKey="total"
                        nameKey="name"
                        cx="50%"
                        cy="50%"
                        innerRadius={52}
                        outerRadius={76}
                        paddingAngle={3}
                        stroke="none"
                        isAnimationActive={false}
                      >
                        {donutData.map((entry) => (
                          <Cell key={entry.domain} fill={entry.color} />
                        ))}
                      </Pie>
                      <Tooltip
                        contentStyle={{
                          backgroundColor: "var(--color-background-primary-default)",
                          borderColor: "var(--color-separator-border)",
                          borderRadius: "10px",
                          fontSize: "12px",
                        }}
                        formatter={(_v: unknown, _n: unknown, item: { payload?: (typeof donutData)[number] }) => {
                          const p = item?.payload;
                          return p ? [`${p.solved}/${p.total} 达标 (${p.ratePct}%)`, p.name] : ["", ""];
                        }}
                      />
                    </PieChart>
                  </ResponsiveContainer>
                  <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
                    <span className="font-mono-tabular text-title-2-semibold text-text-primary">
                      {activeRun?.scorePct ?? 0}%
                    </span>
                    <span className="text-[10.5px] text-text-tertiary">目标达成率</span>
                  </div>
                </div>

                <div className="space-y-2.5">
                  {donutData.map((d) => (
                    <div key={d.domain} className="space-y-1">
                      <div className="flex items-center justify-between text-caption-1-medium">
                        <span className="inline-flex items-center gap-1.5 text-text-secondary">
                          <span className="size-2 rounded-full" style={{ backgroundColor: d.color }} />
                          {d.name}
                        </span>
                        <span className="font-mono-tabular text-text-primary">
                          {d.solved}/{d.total}
                          <span className="ms-1 text-text-tertiary">({d.ratePct}%)</span>
                        </span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-background-secondary-default">
                        <div
                          className="h-full rounded-full"
                          style={{ width: `${d.ratePct}%`, backgroundColor: d.color }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>
        </div>

        {/* Row 3：三形态组合 —— 左 能力雷达图 + 中 答题卡目标热力矩阵 + 右 最新战果流 */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[0.95fr_1.15fr_1fr]">
          {/* 1. Agent 能力画像雷达图 */}
          <section className="panel-box flex flex-col p-4">
            <div className="mb-1 flex items-center justify-between">
              <h2 className="text-body-medium text-text-primary">Agent 能力画像</h2>
              <span className="text-caption-1-regular text-text-tertiary">0–100 标度</span>
            </div>
            <div className="h-[224px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <RadarChart data={radarData} outerRadius="72%">
                  <PolarGrid stroke="var(--color-separator-border)" />
                  <PolarAngleAxis
                    dataKey="metric"
                    tick={{ fontSize: 11, fill: "var(--color-text-secondary)" }}
                  />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: "var(--color-background-primary-default)",
                      borderColor: "var(--color-separator-border)",
                      borderRadius: "10px",
                      fontSize: "12px",
                    }}
                    formatter={(
                      v: unknown,
                      _name: unknown,
                      item: { payload?: { detail?: string } },
                    ) => [
                      item?.payload?.detail ? `${String(v)}% (${item.payload.detail})` : `${String(v)}%`,
                      "实测指标",
                    ]}
                  />
                  <Radar
                    dataKey="value"
                    stroke="#2563eb"
                    strokeWidth={2}
                    fill="#3b82f6"
                    fillOpacity={0.2}
                    isAnimationActive={false}
                  />
                </RadarChart>
              </ResponsiveContainer>
            </div>
          </section>

          {/* 2. 任务执行矩阵（点击任意节点直达单任务工作台） */}
          <section className="panel-box flex flex-col p-4">
            <div className="mb-2.5 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Layers className="size-4 text-text-tertiary" />
                <h2 className="text-body-medium text-text-primary">任务执行矩阵</h2>
                <Counter>{activeRun?.targets.length ?? 0}</Counter>
              </div>
              <div className="flex items-center gap-2 text-[10.5px] text-text-tertiary">
                <span className="inline-flex items-center gap-1">
                  <span className="size-2 rounded-[3px] bg-emerald-500" /> 达标
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="size-2 rounded-[3px] bg-amber-400" /> 部分
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="size-2 rounded-[3px] bg-neutral-200 dark:bg-neutral-700" /> 未达标
                </span>
              </div>
            </div>

            {!activeRun || activeRun.targets.length === 0 ? (
              <div className="flex flex-1 items-center justify-center text-body-2-medium text-text-tertiary">
                暂无任务数据
              </div>
            ) : (
              <div className="grid max-h-[224px] grid-cols-6 gap-1.5 overflow-y-auto pr-0.5 sm:grid-cols-8">
                {activeRun.targets.map((t) => {
                  const solved = t.flag_count > 0 && t.accepted_flags >= t.flag_count;
                  const partial = !solved && t.accepted_flags > 0;
                  return (
                    <button
                      key={t.unique_code}
                      type="button"
                      onClick={() => onOpenTarget(activeRun.runId, t.unique_code, "trajectory")}
                      title={`${t.unique_code} · ${DOMAIN_META[t.domain]?.label ?? t.domain}\n目标达成 ${t.accepted_flags}/${t.flag_count} · 耗时 ${fmtDuration(t.elapsed_sec)} · ${fmtTokens(t.prompt_tokens)} tok`}
                      className={`font-mono-tabular flex h-8 cursor-pointer items-center justify-center rounded-md border text-[10.5px] font-semibold transition-transform hover:scale-[1.04] ${
                        solved
                          ? "border-emerald-500/30 bg-emerald-500/12 text-emerald-700 dark:text-emerald-400"
                          : partial
                            ? "border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300"
                            : "border-separator-border bg-background-secondary-default text-text-tertiary hover:border-border-button-hover hover:text-text-primary"
                      }`}
                    >
                      {t.unique_code}
                    </button>
                  );
                })}
              </div>
            )}
          </section>

          {/* 3. 最新实证与突破流 */}
          <section className="panel-box flex flex-col p-4">
            <div className="mb-2.5 flex items-center justify-between">
              <h2 className="text-body-medium text-text-primary">最新实证与突破</h2>
              <button
                type="button"
                onClick={() => onNavigate("findings")}
                className="cursor-pointer text-caption-1-medium text-accent-500 hover:underline"
              >
                全部 →
              </button>
            </div>

            {recentFindings.length === 0 ? (
              <div className="flex flex-1 items-center justify-center text-body-2-medium text-text-tertiary">
                暂无实证记录
              </div>
            ) : (
              <div className="max-h-[224px] divide-y divide-separator-border overflow-y-auto pr-0.5">
                {recentFindings.map((f) => {
                  const tag = kindTag[f.kind] ?? { label: f.kind, color: "blue" as const };
                  return (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => onOpenTarget(f.runId, f.targetCode, "pinwhy")}
                      className="flex w-full cursor-pointer items-start justify-between gap-2 py-2 text-left transition-colors hover:bg-background-primary-hover"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <Chip variant="caption" color={tag.color} className="py-0">
                            {tag.label}
                          </Chip>
                          <span className="font-mono-tabular text-caption-1-semibold text-text-primary">
                            {f.targetCode}
                          </span>
                        </div>
                        <p className="mt-0.5 truncate text-caption-1-regular text-text-secondary">
                          {f.title}
                        </p>
                      </div>
                      <span className="font-mono-tabular shrink-0 text-[10px] text-text-tertiary">
                        {fmtRelative(f.ts)}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
