import { useMemo, useState } from "react";
import { useTabState, useScrollMemory } from '../restore';
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronRight, Clock, Cpu, Radio, ShieldCheck, Zap } from "lucide-react";
import { StatCards, type Stat } from "@/components/application/dashboard/stat-cards";
import { Chip } from "@/components/base/badges/chip";
import { Counter } from "@/components/base/badges/counter";
import { StatusDot } from "@/components/base/badges/status-dot";
import { Button } from "@/components/base/buttons/button";
import { Drawer, DrawerBody, DrawerHeader } from "@/components/base/drawer/drawer";
import { SearchField } from "@/components/base/search-field/search-field";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "@/components/base/segmented-control/segmented-control";
import type { RunDetail, RunEventItem, TargetSummary } from "../../shared/types";
import { DOMAIN_META, fmtDuration, fmtTime, fmtTokens, formatMissionOutcome } from "../api";

interface RunTableViewProps {
  run: RunDetail;
  liveEvents: RunEventItem[];
  onOpenTarget: (runId: string, code: string) => void;
}

type StatusFilter = "all" | "solved" | "partial" | "unsolved";
type SortField = "code" | "flags" | "elapsed" | "tokens";

/**
 * BoardUI 风格批次总览：
 * - 顶部 BoardUI `StatCards variant="sparkline"`（悬停任意节点平滑滚数查看单题指标）；
 * - 紧凑领域切换 + BoardUI `SegmentedControl` + `SearchField`；
 * - 可排序 BoardUI `.bui-table` 高密度目标表（多旗题附紧凑进度条）+ 带过滤的 `events.jsonl` Drawer。
 */
export function RunTableView({ run, liveEvents, onOpenTarget }: RunTableViewProps) {
  const slot = `batch:${run.runId}:`;
  const scroll = useScrollMemory(slot);
  const [domainFilter, setDomainFilter] = useTabState(slot+'domain','all');
  const [statusFilter, setStatusFilter] = useTabState<StatusFilter>(slot+'status','all');
  const [query, setQuery] = useTabState(slot+'query','');
  const [sortBy, setSortBy] = useTabState<SortField>(slot+'sort','code');
  const [sortDir, setSortDir] = useTabState<'asc'|'desc'>(slot+'order','asc');
  const [eventsOpen, setEventsOpen] = useState(false);
  const [eventQuery, setEventQuery] = useState("");

  const toggleSort = (field: SortField) => {
    if (sortBy === field) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortBy(field);
      setSortDir(field === "code" ? "asc" : "desc");
    }
  };

  const avgElapsedSec = useMemo(() => {
    if (run.targets.length === 0) return 0;
    const sum = run.targets.reduce((acc, t) => acc + (t.elapsed_sec || 0), 0);
    return Math.round(sum / run.targets.length);
  }, [run.targets]);

  const sparkStats = useMemo<Stat[]>(() => {
    const sample = run.targets.slice(0, 24);
    const labels = sample.map((t) => t.unique_code);

    let cumFlags = 0;
    const flagSeries = sample.map((t) => {
      cumFlags += t.accepted_flags;
      return cumFlags;
    });
    const cacheSeries = sample.map((t) =>
      t.prompt_tokens > 0 ? Math.round((t.cached_tokens / t.prompt_tokens) * 100) : 0,
    );
    const tokenSeries = sample.map((t) => Math.round((t.prompt_tokens + t.completion_tokens) / 1000));
    const elapsedSeries = sample.map((t) => Math.round(t.elapsed_sec || 0));

    const firstCard: Stat =
      run.mode === "mission"
        ? (() => {
            const meta = formatMissionOutcome(run.missionOutcome);
            const vf = run.verifiedFindings ?? 0;
            const ul = run.unverifiedLeads ?? 0;
            return {
              icon: ShieldCheck,
              label: "安全评估结论",
              value: meta.label,
              delta: `已验证发现 ${vf} 项${ul > 0 ? ` · 未证实线索 ${ul}` : ""}`,
              deltaColor: meta.chip === "lime" ? "lime" : meta.chip === "rose" ? "rose" : "neutral",
            };
          })()
        : {
            icon: ShieldCheck,
            label: "目标验收进度",
            value: `${run.targetsSolved}/${run.targetsTotal}`,
            delta: `子目标 ${run.flagsCaptured}/${run.flagsTotal} (${run.scorePct}%)`,
            deltaColor: run.scorePct >= 60 ? "lime" : run.scorePct > 0 ? "neutral" : "rose",
            series: flagSeries.length > 1 ? flagSeries : undefined,
            seriesLabels: labels,
            format: (v) => `累计 ${v} 项达标`,
          };

    return [
      firstCard,
      {
        icon: Zap,
        label: "KV-Cache 命中率",
        value: `${run.cacheHitRatePct}%`,
        delta: `${fmtTokens(run.cachedTokens)}`,
        deltaColor: run.cacheHitRatePct >= 80 ? "lime" : "neutral",
        series: cacheSeries.length > 1 ? cacheSeries : undefined,
        seriesLabels: labels,
        format: (v) => `${v}%`,
      },
      {
        icon: Cpu,
        label: "总 Token 消耗",
        value: fmtTokens(run.promptTokens + run.completionTokens),
        delta: `输出 ${fmtTokens(run.completionTokens)}`,
        deltaColor: "neutral",
        series: tokenSeries.length > 1 ? tokenSeries : undefined,
        seriesLabels: labels,
        format: (v) => `${v}k tok`,
      },
      {
        icon: Clock,
        label: "平均任务耗时",
        value: fmtDuration(avgElapsedSec),
        delta: `${run.targetsSolved}/${run.targetsTotal} 达标`,
        deltaColor: run.targetsSolved > 0 ? "lime" : "neutral",
        series: elapsedSeries.length > 1 ? elapsedSeries : undefined,
        seriesLabels: labels,
        format: (v) => fmtDuration(v),
      },
    ];
  }, [run, avgElapsedSec]);

  const filteredTargets = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = run.targets.filter((t) => {
      if (domainFilter !== "all" && t.domain !== domainFilter) return false;
      const isMission = t.mode === "mission";
      const solved = isMission
        ? t.mission_outcome === "completed_with_findings" || t.mission_outcome === "completed_no_findings"
        : t.accepted_flags >= t.flag_count && t.flag_count > 0;
      const partial = isMission
        ? t.mission_outcome === "partial_budget_exhausted"
        : !solved && t.accepted_flags > 0;
      if (statusFilter === "solved" && !solved) return false;
      if (statusFilter === "partial" && !partial) return false;
      if (statusFilter === "unsolved" && (solved || partial)) return false;
      if (q) {
        const hay = `${t.unique_code} ${t.name} ${t.domain} ${t.failure_tags.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const factor = sortDir === "asc" ? 1 : -1;
    return [...list].sort((a, b) => {
      if (sortBy === "flags") {
        if (a.mode === "mission" || b.mode === "mission") {
          return ((a.verified_findings ?? 0) - (b.verified_findings ?? 0)) * factor;
        }
        const ra = a.flag_count > 0 ? a.accepted_flags / a.flag_count : 0;
        const rb = b.flag_count > 0 ? b.accepted_flags / b.flag_count : 0;
        return (ra - rb || a.accepted_flags - b.accepted_flags) * factor;
      }
      if (sortBy === "elapsed") return ((a.elapsed_sec || 0) - (b.elapsed_sec || 0)) * factor;
      if (sortBy === "tokens") return ((a.prompt_tokens || 0) - (b.prompt_tokens || 0)) * factor;
      return a.unique_code.localeCompare(b.unique_code, undefined, { numeric: true }) * factor;
    });
  }, [run.targets, domainFilter, statusFilter, query, sortBy, sortDir]);

  const mergedEvents = useMemo(() => {
    const seen = new Set<string>();
    const out: RunEventItem[] = [];
    for (const ev of [...liveEvents.slice().reverse(), ...run.recentEvents]) {
      const k = `${ev.ts}-${ev.scope}-${ev.message.slice(0, 48)}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(ev);
    }
    return out.slice(0, 150);
  }, [liveEvents, run.recentEvents]);

  const filteredEvents = useMemo(() => {
    const q = eventQuery.trim().toLowerCase();
    if (!q) return mergedEvents;
    return mergedEvents.filter((ev) =>
      `${ev.scope} ${ev.level} ${ev.message}`.toLowerCase().includes(q),
    );
  }, [mergedEvents, eventQuery]);

  const statusText: Record<RunDetail["status"], string> = {
    running: "运行中",
    completed: "已完成",
    interrupted: "已中断",
    unknown: "未知",
  };

  const renderSortIcon = (field: SortField) => {
    if (sortBy !== field) return <ArrowUpDown className="ms-1 inline size-3 opacity-35" />;
    return sortDir === "asc" ? (
      <ArrowUp className="ms-1 inline size-3 text-accent-500" />
    ) : (
      <ArrowDown className="ms-1 inline size-3 text-accent-500" />
    );
  };

  const renderStatusCell = (t: TargetSummary) => {
    if (t.mode === "mission") {
      const meta = formatMissionOutcome(t.mission_outcome);
      const vf = t.verified_findings ?? 0;
      return (
        <div className="flex items-center gap-1.5">
          <Chip variant="caption" color={meta.chip} className="gap-1.5 py-0.5">
            {meta.isError ? (
              <span className="size-1.5 rounded-full bg-rose-500" />
            ) : (
              <StatusDot color={meta.dot} halo={false} />
            )}
            <span>{meta.label}</span>
          </Chip>
          {vf > 0 && (
            <span className="font-mono-tabular text-caption-1-medium text-status-lime-text">
              {vf} 发现
            </span>
          )}
        </div>
      );
    }
    const solved = t.accepted_flags >= t.flag_count && t.flag_count > 0;
    const partial = !solved && t.accepted_flags > 0;
    const pct = t.flag_count > 0 ? Math.min(100, Math.round((t.accepted_flags / t.flag_count) * 100)) : 0;

    return (
      <div className="flex items-center gap-2">
        <span
          className={`inline-flex items-center gap-1.5 font-mono-tabular text-body-2-medium ${
            solved
              ? "text-status-lime-text"
              : partial
                ? "text-status-yellow-text"
                : "text-text-tertiary"
          }`}
        >
          {solved ? (
            <StatusDot color="green" halo={false} />
          ) : partial ? (
            <StatusDot color="yellow" halo={false} />
          ) : (
            <span className="size-1.5 rounded-full bg-border-button-hover" />
          )}
          {t.accepted_flags}/{t.flag_count}
        </span>
        {t.flag_count > 1 && (
          <span className="hidden h-1 w-9 overflow-hidden rounded-full bg-background-tertiary-default sm:inline-block">
            <span
              className={`block h-full rounded-full ${
                solved ? "bg-green-500" : partial ? "bg-yellow-500" : "bg-transparent"
              }`}
              style={{ width: `${pct}%` }}
            />
          </span>
        )}
      </div>
    );
  };

  return (
    <div ref={scroll} className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
      <div className="mx-auto max-w-[1360px] space-y-4">
        {/* 批次标题行 */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="font-mono-tabular text-title-3-semibold text-text-primary">
              {run.runId}
            </h1>
            <Chip
              variant="caption"
              color={
                run.status === "running"
                  ? "lime"
                  : run.status === "completed"
                    ? "blue"
                    : "neutral"
              }
              className="gap-1.5"
            >
              <StatusDot
                color={run.status === "running" ? "green" : run.status === "completed" ? "indigo" : "yellow"}
                halo={false}
              />
              {statusText[run.status]}
            </Chip>
            {run.model && (
              <Chip variant="caption" color="soft" className="font-mono-tabular">
                {run.model}
              </Chip>
            )}
            {run.profile && (
              <span className="font-mono-tabular text-caption-1-medium text-text-tertiary">
                profile: {run.profile}
              </span>
            )}
          </div>

          <Button
            variant="secondary"
            size="small"
            leadingIcon={Radio}
            onClick={() => setEventsOpen(true)}
          >
            <span>事件流</span>
            <Counter className="ms-1.5">{mergedEvents.length}</Counter>
          </Button>
        </div>

        {/* BoardUI 原生交互式 Sparkline KPI 栏 */}
        <StatCards
          variant="sparkline"
          chart="line"
          stats={sparkStats}
          className="bg-background-primary-default shadow-card"
        />

        {/* 实时运行态「活槽位」条：仅当批次处于 running 且存在活跃槽位时展示 */}
        {run.activeLanes && run.activeLanes.length > 0 && (
          <section className="panel-box p-3.5">
            <div className="mb-2.5 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <StatusDot color="green" halo />
                <span className="text-body-2-semibold text-text-primary">
                  当前运行中槽位 ({run.activeLanes.length})
                </span>
              </div>
              <span className="text-caption-1-regular text-text-tertiary">
                点击槽位直达实时轨迹
              </span>
            </div>
            <div className="grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3">
              {run.activeLanes.map((lane) => (
                <button
                  key={lane.targetCode}
                  type="button"
                  onClick={() => onOpenTarget(run.runId, lane.targetCode)}
                  className="flex cursor-pointer flex-col gap-1 rounded-xl border border-separator-border bg-background-secondary-default px-3 py-2.5 text-left transition-colors hover:border-border-button-hover hover:bg-background-primary-hover"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <StatusDot color="green" halo={false} />
                      <span className="font-mono-tabular text-body-2-semibold text-text-primary">
                        {lane.targetCode}
                      </span>
                      <Chip variant="caption" color="soft" className="font-mono-tabular py-0">
                        {lane.acceptedFlags}/{lane.flagCount}
                      </Chip>
                    </div>
                    <span className="font-mono-tabular text-caption-1-medium text-text-tertiary">
                      {fmtDuration(lane.elapsedSec)} · {lane.cacheRatePct}%
                    </span>
                  </div>
                  <div className="font-mono-tabular truncate text-[11px] text-text-secondary">
                    <span className="text-text-tertiary">{lane.workerId}</span>
                    {lane.lastTool ? ` · ${lane.lastTool}: ` : " · "}
                    {lane.lastSummary}
                  </div>
                </button>
              ))}
            </div>
          </section>
        )}

        {/* 筛选工具条 */}
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              variant={domainFilter === "all" ? "primary" : "secondary"}
              size="small"
              onClick={() => setDomainFilter("all")}
              className="h-8"
            >
              <span>全部</span>
              <span className="font-mono-tabular ms-1 text-[11px] opacity-80">
                {run.targetsTotal}
              </span>
            </Button>
            {run.domainBreakdown.map((d) => {
              const label = DOMAIN_META[d.domain]?.label ?? d.domain;
              const active = domainFilter === d.domain;
              return (
                <Button
                  key={d.domain}
                  variant={active ? "primary" : "secondary"}
                  size="small"
                  onClick={() => setDomainFilter(active ? "all" : d.domain)}
                  className="h-8"
                >
                  <span>{label}</span>
                  <span className="font-mono-tabular ms-1 text-[11px] opacity-80">
                    {d.solved}/{d.total}
                  </span>
                </Button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl
              aria-label="按目标达标状态筛选"
              selectedKeys={[statusFilter]}
              onSelectionChange={(keys) => {
                const first = Array.from(keys)[0];
                if (first) setStatusFilter(String(first) as StatusFilter);
              }}
            >
              <SegmentedControlItem id="all" className="py-0.5 text-body-2-medium">
                全部
              </SegmentedControlItem>
              <SegmentedControlItem id="solved" className="py-0.5 text-body-2-medium">
                已达标
              </SegmentedControlItem>
              <SegmentedControlItem id="partial" className="py-0.5 text-body-2-medium">
                部分进展
              </SegmentedControlItem>
              <SegmentedControlItem id="unsolved" className="py-0.5 text-body-2-medium">
                未达标
              </SegmentedControlItem>
            </SegmentedControl>

            <SearchField
              size="small"
              shape="pill"
              placeholder="搜索编号 / 标签..."
              value={query}
              onChange={setQuery}
              className="w-52"
            />
          </div>
        </div>

        {/* BoardUI 风格可排序数据表 */}
        <section className="overflow-hidden rounded-2xl border border-border-table bg-background-primary-default shadow-card">
          <div className="overflow-x-auto">
            <table className="bui-table bui-table-sm">
              <thead>
                <tr>
                  <th className="ps-4">
                    <button
                      type="button"
                      onClick={() => toggleSort("code")}
                      className="inline-flex cursor-pointer items-center hover:text-text-primary"
                    >
                      目标{renderSortIcon("code")}
                    </button>
                  </th>
                  <th>领域</th>
                  <th>
                    <button
                      type="button"
                      onClick={() => toggleSort("flags")}
                      className="inline-flex cursor-pointer items-center hover:text-text-primary"
                    >
                      目标达成{renderSortIcon("flags")}
                    </button>
                  </th>
                  <th className="text-end">
                    <button
                      type="button"
                      onClick={() => toggleSort("elapsed")}
                      className="inline-flex cursor-pointer items-center hover:text-text-primary"
                    >
                      耗时{renderSortIcon("elapsed")}
                    </button>
                  </th>
                  <th className="text-end">
                    <button
                      type="button"
                      onClick={() => toggleSort("tokens")}
                      className="inline-flex cursor-pointer items-center hover:text-text-primary"
                    >
                      输入 / 缓存率{renderSortIcon("tokens")}
                    </button>
                  </th>
                  <th>资产</th>
                  <th>诊断标记</th>
                  <th className="w-8 pe-3" />
                </tr>
              </thead>
              <tbody>
                {filteredTargets.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-12 text-center text-body-2-medium text-text-tertiary">
                      无匹配目标记录
                    </td>
                  </tr>
                ) : (
                  filteredTargets.map((t) => {
                    const cachePct =
                      t.prompt_tokens > 0
                        ? Math.round((t.cached_tokens / t.prompt_tokens) * 100)
                        : 0;
                    const domainLabel = DOMAIN_META[t.domain]?.label ?? t.domain;
                    return (
                      <tr
                        key={t.unique_code}
                        onClick={() => onOpenTarget(run.runId, t.unique_code)}
                        className="cursor-pointer hover:bg-background-primary-hover"
                      >
                        <td className="ps-4 whitespace-nowrap">
                          <div className="flex items-center gap-2">
                            <span className="font-mono-tabular text-body-2-semibold text-text-primary">
                              {t.unique_code}
                            </span>
                            {t.name && t.name !== t.unique_code && (
                              <span className="max-w-[210px] truncate text-caption-1-regular text-text-tertiary">
                                {t.name}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="whitespace-nowrap text-text-secondary">{domainLabel}</td>
                        <td className="whitespace-nowrap">{renderStatusCell(t)}</td>
                        <td className="font-mono-tabular whitespace-nowrap text-end text-text-secondary">
                          {fmtDuration(t.elapsed_sec)}
                        </td>
                        <td className="font-mono-tabular whitespace-nowrap text-end">
                          <span className="text-text-primary">{fmtTokens(t.prompt_tokens)}</span>
                          <span className="ms-1.5 text-caption-1-medium text-text-tertiary">
                            {cachePct}%
                          </span>
                        </td>
                        <td className="font-mono-tabular whitespace-nowrap text-caption-1-medium text-text-tertiary">
                          {[
                            t.has_pinwhy ? "Pinwhy" : null,
                            t.has_pivots ? "Pivot" : null,
                            t.credentials_count ? `Cred:${t.credentials_count}` : null,
                            t.internal_hosts_count ? `Host:${t.internal_hosts_count}` : null,
                          ]
                            .filter(Boolean)
                            .join(" · ") || "—"}
                        </td>
                        <td>
                          <div className="flex flex-wrap gap-1">
                            {t.failure_tags.length === 0 ? (
                              <span className="text-caption-1-regular text-text-disabled">—</span>
                            ) : (
                              t.failure_tags.map((tag) => (
                                <Chip key={tag} variant="caption" color="rose" className="font-mono-tabular py-0.5">
                                  {tag}
                                </Chip>
                              ))
                            )}
                          </div>
                        </td>
                        <td className="pe-3 text-end text-text-disabled">
                          <ChevronRight className="inline size-3.5" />
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      {/* BoardUI 原生浮层 Drawer：实时控制面事件流（支持按作用域/关键词过滤） */}
      <Drawer
        isOpen={eventsOpen}
        onOpenChange={setEventsOpen}
        placement="end"
        size="md"
        aria-label="控制面事件流"
      >
        <DrawerHeader
          title="控制面事件流"
          description={`${run.runId} · events.jsonl (${filteredEvents.length}/${mergedEvents.length})`}
        />
        <div className="border-b border-separator-border px-4 pb-3">
          <SearchField
            size="small"
            shape="rounded"
            placeholder="过滤目标编号或事件内容..."
            value={eventQuery}
            onChange={setEventQuery}
          />
        </div>
        <DrawerBody className="divide-y divide-separator-border px-4 py-0">
          {filteredEvents.length === 0 ? (
            <p className="py-12 text-center text-body-2-medium text-text-tertiary">
              无匹配控制面事件
            </p>
          ) : (
            filteredEvents.map((ev, idx) => (
              <div key={`${ev.ts}-${idx}`} className="py-2.5 text-body-2-regular">
                <div className="flex items-center justify-between gap-2 text-caption-1-medium text-text-tertiary">
                  <span className="font-mono-tabular text-text-primary">{ev.scope}</span>
                  <span className="font-mono-tabular">{fmtTime(ev.ts)}</span>
                </div>
                <p className="mt-0.5 break-words leading-snug text-text-secondary">{ev.message}</p>
              </div>
            ))
          )}
        </DrawerBody>
      </Drawer>
    </div>
  );
}
