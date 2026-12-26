import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowLeftRight,
  GitBranch,
  Terminal,
} from "lucide-react";
import { Chip } from "@/components/base/badges/chip";
import { Counter } from "@/components/base/badges/counter";
import { StatusDot } from "@/components/base/badges/status-dot";
import { Button } from "@/components/base/buttons/button";
import { SearchField } from "@/components/base/search-field/search-field";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "@/components/base/segmented-control/segmented-control";
import { Select, SelectItem } from "@/components/base/select/select";
import { Spinner } from "@/components/base/spinner/spinner";
import type {
  DiffCategory,
  RunDiffData,
  RunOverview,
  RunTriageData,
  TriageReason,
} from "../../shared/types";
import { DOMAIN_META, fmtDuration, fmtTokens, studioApi } from "../api";
import type { TargetTab } from "./TargetWorkbench";

const DIFF_BADGE: Record<
  DiffCategory,
  { label: string; color: "lime" | "rose" | "blue" | "yellow" | "neutral" }
> = {
  fixed: { label: "新增达标", color: "lime" },
  improved: { label: "进展提升", color: "blue" },
  regressed: { label: "发生回归", color: "rose" },
  degraded: { label: "进展回退", color: "yellow" },
  same_solved: { label: "保持达标", color: "neutral" },
  same_unsolved: { label: "共同未达标", color: "neutral" },
  base_only: { label: "仅 Base", color: "neutral" },
  head_only: { label: "仅 Head", color: "neutral" },
};

/**
 * 双批次 A/B Diff 对比面板（嵌入在「运行对比」页面的 Diff 标签下）：
 * 对齐两个批次的每一道题，第一时间定位新增修复、发生回归与代价波动。
 */
export function RunDiffPanel({
  runs,
  defaultHeadRunId,
  onOpenTarget,
}: {
  runs: RunOverview[];
  defaultHeadRunId: string;
  onOpenTarget: (runId: string, code: string, tab?: TargetTab) => void;
}) {
  const [headRunId, setHeadRunId] = useState<string>(defaultHeadRunId || runs[0]?.runId || "");
  const [baseRunId, setBaseRunId] = useState<string>(() => {
    const other = runs.find((r) => r.runId !== (defaultHeadRunId || runs[0]?.runId));
    return other?.runId ?? runs[0]?.runId ?? "";
  });
  const [catFilter, setCatFilter] = useState<"all" | "changed" | "fixed" | "regressed" | "unsolved">(
    "all",
  );
  const [query, setQuery] = useState("");
  const [diff, setDiff] = useState<RunDiffData | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!baseRunId || !headRunId) return;
    setLoading(true);
    setErr(null);
    void studioApi
      .getRunDiff(baseRunId, headRunId)
      .then(setDiff)
      .catch((e) => setErr(e instanceof Error ? e.message : "加载 Diff 失败"))
      .finally(() => setLoading(false));
  }, [baseRunId, headRunId]);

  const filteredRows = useMemo(() => {
    if (!diff) return [];
    const q = query.trim().toLowerCase();
    return diff.rows.filter((r) => {
      if (catFilter === "changed") {
        if (!["fixed", "regressed", "improved", "degraded"].includes(r.category)) return false;
      } else if (catFilter === "fixed") {
        if (r.category !== "fixed" && r.category !== "improved") return false;
      } else if (catFilter === "regressed") {
        if (r.category !== "regressed" && r.category !== "degraded") return false;
      } else if (catFilter === "unsolved") {
        if (r.category !== "same_unsolved") return false;
      }
      if (q && !`${r.unique_code} ${r.domain}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [diff, catFilter, query]);

  const swapRuns = () => {
    setBaseRunId(headRunId);
    setHeadRunId(baseRunId);
  };

  if (runs.length < 2) {
    return (
      <div className="panel-box py-14 text-center text-body-2-medium text-text-tertiary">
        至少需要 2 个历史批次才能执行 A/B Diff 对比
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* 基准 vs 对比批次选择条 */}
      <div className="panel-box flex flex-wrap items-end justify-between gap-3 p-4">
        <div className="flex flex-wrap items-end gap-2.5">
          <div className="w-60">
            <div className="mb-1 text-caption-1-medium text-text-tertiary">基准批次 (Base)</div>
            <Select
              aria-label="选择基准批次"
              size="sm"
              variant="compact"
              selectedKey={baseRunId}
              onSelectionChange={(k) => k !== null && setBaseRunId(String(k))}
            >
              {runs.map((r) => (
                <SelectItem key={r.runId} id={r.runId} textValue={r.runId}>
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className="font-mono-tabular truncate">{r.runId}</span>
                    <span className="font-mono-tabular text-[10.5px] text-text-tertiary">
                      {r.flagsCaptured}/{r.flagsTotal}
                    </span>
                  </div>
                </SelectItem>
              ))}
            </Select>
          </div>

          <Button
            variant="secondary"
            size="small"
            iconOnly
            leadingIcon={ArrowLeftRight}
            aria-label="互换基准与对比批次"
            onClick={swapRuns}
          />

          <div className="w-60">
            <div className="mb-1 text-caption-1-medium text-text-tertiary">对比批次 (Head)</div>
            <Select
              aria-label="选择对比批次"
              size="sm"
              variant="compact"
              selectedKey={headRunId}
              onSelectionChange={(k) => k !== null && setHeadRunId(String(k))}
            >
              {runs.map((r) => (
                <SelectItem key={r.runId} id={r.runId} textValue={r.runId}>
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className="font-mono-tabular truncate">{r.runId}</span>
                    <span className="font-mono-tabular text-[10.5px] text-text-tertiary">
                      {r.flagsCaptured}/{r.flagsTotal}
                    </span>
                  </div>
                </SelectItem>
              ))}
            </Select>
          </div>
        </div>

        <SearchField
          size="small"
          shape="pill"
          placeholder="搜索目标编号..."
          value={query}
          onChange={setQuery}
          className="w-48"
        />
      </div>

      {err && (
        <div className="rounded-xl border border-separator-border bg-status-rose-background px-4 py-2.5 text-body-2-medium text-status-rose-text">
          {err}
        </div>
      )}

      {loading && !diff ? (
        <div className="flex h-48 items-center justify-center gap-2 text-body-2-medium text-text-tertiary">
          <Spinner size="sm" />
          正在计算双批次 Diff...
        </div>
      ) : diff ? (
        <>
          {/* 4 格 Diff 摘要 */}
          <section className="grid grid-cols-2 overflow-hidden rounded-2xl border border-border-table bg-background-primary-default shadow-card lg:grid-cols-4">
            <div className="border-b border-separator-border p-4 lg:border-b-0">
              <div className="text-caption-1-medium text-text-tertiary">新增修复 / 进步</div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="font-mono-tabular text-title-2-semibold text-status-lime-text">
                  +{diff.summary.fixedCount + diff.summary.improvedCount}
                </span>
                <span className="text-caption-1-regular text-text-tertiary">
                  共同 {diff.summary.commonTargets} 项任务
                </span>
              </div>
            </div>

            <div className="border-s border-b border-separator-border p-4 lg:border-b-0">
              <div className="text-caption-1-medium text-text-tertiary">发生回归 / 回退</div>
              <div className="mt-1 flex items-baseline gap-2">
                <span
                  className={`font-mono-tabular text-title-2-semibold ${
                    diff.summary.regressedCount + diff.summary.degradedCount > 0
                      ? "text-status-rose-text"
                      : "text-text-primary"
                  }`}
                >
                  -{diff.summary.regressedCount + diff.summary.degradedCount}
                </span>
                <span className="text-caption-1-regular text-text-tertiary">
                  共同未达标 {diff.summary.bothUnsolvedCount}
                </span>
              </div>
            </div>

            <div className="border-separator-border p-4 lg:border-s">
              <div className="text-caption-1-medium text-text-tertiary">目标达成变化</div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="font-mono-tabular text-title-2-semibold text-text-primary">
                  {diff.summary.deltaFlags >= 0 ? `+${diff.summary.deltaFlags}` : diff.summary.deltaFlags}
                </span>
                <Chip
                  variant="caption"
                  color={
                    diff.summary.deltaScorePct > 0
                      ? "lime"
                      : diff.summary.deltaScorePct < 0
                        ? "rose"
                        : "neutral"
                  }
                  className="font-mono-tabular py-0.5"
                >
                  {diff.summary.deltaScorePct >= 0
                    ? `+${diff.summary.deltaScorePct}%`
                    : `${diff.summary.deltaScorePct}%`}
                </Chip>
              </div>
            </div>

            <div className="border-s border-separator-border p-4">
              <div className="text-caption-1-medium text-text-tertiary">KV-Cache / Token 变化</div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="font-mono-tabular text-title-2-semibold text-text-primary">
                  {diff.summary.deltaCacheRatePct >= 0
                    ? `+${diff.summary.deltaCacheRatePct}%`
                    : `${diff.summary.deltaCacheRatePct}%`}
                </span>
                <span className="font-mono-tabular text-caption-1-medium text-text-tertiary">
                  {diff.summary.deltaPromptTokens >= 0 ? "+" : "-"}
                  {fmtTokens(Math.abs(diff.summary.deltaPromptTokens))}
                </span>
              </div>
            </div>
          </section>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <SegmentedControl
              aria-label="筛选 Diff 变化类型"
              selectedKeys={[catFilter]}
              onSelectionChange={(keys) => {
                const k = Array.from(keys)[0];
                if (k) setCatFilter(String(k) as typeof catFilter);
              }}
            >
              <SegmentedControlItem id="all" className="py-0.5 text-body-2-medium">
                全部 ({diff.rows.length})
              </SegmentedControlItem>
              <SegmentedControlItem id="changed" className="py-0.5 text-body-2-medium">
                有变化 ({diff.summary.fixedCount + diff.summary.improvedCount + diff.summary.regressedCount + diff.summary.degradedCount})
              </SegmentedControlItem>
              <SegmentedControlItem id="fixed" className="py-0.5 text-body-2-medium">
                新增修复 ({diff.summary.fixedCount + diff.summary.improvedCount})
              </SegmentedControlItem>
              <SegmentedControlItem id="regressed" className="py-0.5 text-body-2-medium">
                发生回归 ({diff.summary.regressedCount + diff.summary.degradedCount})
              </SegmentedControlItem>
              <SegmentedControlItem id="unsolved" className="py-0.5 text-body-2-medium">
                共同未达标 ({diff.summary.bothUnsolvedCount})
              </SegmentedControlItem>
            </SegmentedControl>
          </div>

          <section className="overflow-hidden rounded-2xl border border-border-table bg-background-primary-default shadow-card">
            <div className="overflow-x-auto">
              <table className="bui-table bui-table-sm">
                <thead>
                  <tr>
                    <th className="ps-4">目标</th>
                    <th>变化</th>
                    <th>Base ({diff.baseRun.runId})</th>
                    <th>Head ({diff.headRun.runId})</th>
                    <th className="text-end">耗时差</th>
                    <th className="text-end">Token 差</th>
                    <th className="pe-4 text-end">直达对比</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredRows.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-12 text-center text-body-2-medium text-text-tertiary">
                        该分组下无匹配目标
                      </td>
                    </tr>
                  ) : (
                    filteredRows.map((row) => {
                      const badge = DIFF_BADGE[row.category];
                      return (
                        <tr key={row.unique_code} className="hover:bg-background-primary-hover">
                          <td className="ps-4 whitespace-nowrap">
                            <span className="font-mono-tabular font-semibold text-text-primary">
                              {row.unique_code}
                            </span>
                            <span className="ms-2 text-caption-1-regular text-text-tertiary">
                              {DOMAIN_META[row.domain]?.label ?? row.domain}
                            </span>
                          </td>
                          <td className="whitespace-nowrap">
                            <Chip variant="caption" color={badge.color} className="py-0.5">
                              {badge.label}
                            </Chip>
                          </td>
                          <td className="font-mono-tabular whitespace-nowrap text-text-secondary">
                            {row.base ? `${row.base.accepted_flags}/${row.base.flag_count}` : "—"}
                          </td>
                          <td className="font-mono-tabular whitespace-nowrap font-medium text-text-primary">
                            {row.head ? `${row.head.accepted_flags}/${row.head.flag_count}` : "—"}
                          </td>
                          <td className="font-mono-tabular whitespace-nowrap text-end text-caption-1-medium text-text-tertiary">
                            {row.base && row.head
                              ? `${row.deltaElapsedSec >= 0 ? "+" : "-"}${fmtDuration(Math.abs(row.deltaElapsedSec))}`
                              : "—"}
                          </td>
                          <td className="font-mono-tabular whitespace-nowrap text-end text-caption-1-medium text-text-tertiary">
                            {row.base && row.head
                              ? `${row.deltaTokens >= 0 ? "+" : "-"}${fmtTokens(Math.abs(row.deltaTokens))}`
                              : "—"}
                          </td>
                          <td className="pe-4 whitespace-nowrap text-end">
                            <div className="inline-flex items-center gap-1.5">
                              {row.base && (
                                <Button
                                  variant="secondary"
                                  size="xs"
                                  onClick={() => onOpenTarget(diff.baseRun.runId, row.unique_code, "pinwhy")}
                                >
                                  Base
                                </Button>
                              )}
                              {row.head && (
                                <Button
                                  variant="secondary"
                                  size="xs"
                                  onClick={() => onOpenTarget(diff.headRun.runId, row.unique_code, "pinwhy")}
                                >
                                  Head
                                </Button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </>
      ) : null}
    </div>
  );
}

/**
 * 失败根因聚类与自动诊断视图（Failure Triage）：
 * 自动聚类当前批次所有未满分题，并提炼每题前 3 个关键转折点，支持一键直达轨迹 / Pinwhy / 遥测。
 */
export function TriageBoardView({
  runId,
  onOpenTarget,
}: {
  runId: string;
  onOpenTarget: (runId: string, code: string, tab?: TargetTab) => void;
}) {
  const [data, setData] = useState<RunTriageData | null>(null);
  const [loading, setLoading] = useState(false);
  const [reasonFilter, setReasonFilter] = useState<"all" | TriageReason>("all");
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (!runId) return;
    setLoading(true);
    void studioApi
      .getRunTriage(runId)
      .then(setData)
      .catch(() => setData(null))
      .finally(() => setLoading(false));
  }, [runId]);

  const filteredItems = useMemo(() => {
    if (!data) return [];
    const q = query.trim().toLowerCase();
    return data.items.filter((it) => {
      if (reasonFilter !== "all" && it.primaryReason !== reasonFilter) return false;
      if (q) {
        const hay = `${it.unique_code} ${it.primaryLabel} ${it.turningPoints.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [data, reasonFilter, query]);

  if (loading && !data) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 text-body-2-medium text-text-tertiary">
        <Spinner size="sm" />
        正在聚类分析未达标任务根因...
      </div>
    );
  }

  if (!data) {
    return (
      <div className="flex flex-1 items-center justify-center text-body-2-medium text-text-tertiary">
        暂无异常诊断数据
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
      <div className="mx-auto max-w-[1360px] space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-title-3-semibold text-text-primary">异常与阻断根因聚类</h1>
            <Chip variant="caption" color="soft" className="font-mono-tabular">
              {data.runId}
            </Chip>
            <Counter>{data.unsolvedCount} 未达标</Counter>
            {data.partialCount > 0 && (
              <Chip variant="caption" color="yellow" className="py-0.5">
                其中 {data.partialCount} 项有部分进展
              </Chip>
            )}
          </div>

          <SearchField
            size="small"
            shape="pill"
            placeholder="过滤任务或诊断线索..."
            value={query}
            onChange={setQuery}
            className="w-56"
          />
        </div>

        {data.unsolvedCount === 0 ? (
          <div className="panel-box flex flex-col items-center justify-center gap-2 py-16 text-text-secondary">
            <StatusDot color="green" halo />
            <p className="text-body-medium text-text-primary">当前批次全部任务已达标完成</p>
          </div>
        ) : (
          <>
            {/* 根因聚类筛选条 */}
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                variant={reasonFilter === "all" ? "primary" : "secondary"}
                size="small"
                onClick={() => setReasonFilter("all")}
              >
                全部未达标 ({data.unsolvedCount})
              </Button>
              {data.clusters.map((c) => {
                const active = reasonFilter === c.reason;
                return (
                  <Button
                    key={c.reason}
                    variant={active ? "primary" : "secondary"}
                    size="small"
                    onClick={() => setReasonFilter(active ? "all" : c.reason)}
                  >
                    <span>{c.label}</span>
                    <span className="font-mono-tabular ms-1 text-[11px] opacity-80">{c.count}</span>
                  </Button>
                );
              })}
            </div>

            {/* 逐题诊断病历卡列表 */}
            <div className="space-y-3">
              {filteredItems.map((it) => (
                <article
                  key={it.unique_code}
                  className="panel-box p-4 transition-colors hover:border-border-button-hover"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <AlertTriangle className="size-4 text-status-yellow-text" />
                      <span className="font-mono-tabular text-body-semibold text-text-primary">
                        {it.unique_code}
                      </span>
                      <Chip variant="caption" color="soft" className="py-0.5">
                        {DOMAIN_META[it.domain]?.label ?? it.domain}
                      </Chip>
                      <Chip
                        variant="caption"
                        color={it.accepted_flags > 0 ? "yellow" : "rose"}
                        className="font-mono-tabular py-0.5"
                      >
                        目标 {it.accepted_flags}/{it.flag_count}
                      </Chip>
                      <Chip variant="caption" color="blue" className="py-0.5">
                        {it.primaryLabel}
                      </Chip>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        variant="secondary"
                        size="xs"
                        leadingIcon={Terminal}
                        onClick={() => onOpenTarget(data.runId, it.unique_code, "trajectory")}
                      >
                        轨迹
                      </Button>
                      <Button
                        variant="secondary"
                        size="xs"
                        leadingIcon={GitBranch}
                        onClick={() => onOpenTarget(data.runId, it.unique_code, "pinwhy")}
                      >
                        Pinwhy
                      </Button>
                      <Button
                        variant="secondary"
                        size="xs"
                        leadingIcon={Activity}
                        onClick={() => onOpenTarget(data.runId, it.unique_code, "telemetry")}
                      >
                        遥测
                      </Button>
                    </div>
                  </div>

                  {/* 关键指标行 */}
                  <div className="font-mono-tabular mt-2 flex flex-wrap items-center gap-4 text-caption-1-medium text-text-tertiary">
                    <span>耗时 {fmtDuration(it.elapsed_sec)}</span>
                    <span>输入 {fmtTokens(it.prompt_tokens)} ({it.cache_rate_pct}% 缓存)</span>
                    <span>门禁降级 {it.downgradedCount}</span>
                    <span>模型异常 {it.errorRequests}</span>
                    <span>Guard 熔断 {it.guardTotal}</span>
                  </div>

                  {/* 自动提纯的 3 个关键转折点 */}
                  <ul className="mt-2.5 space-y-1 border-t border-separator-border pt-2.5 text-body-2-regular text-text-secondary">
                    {it.turningPoints.map((pt, idx) => (
                      <li key={idx} className="flex items-start gap-2 leading-relaxed">
                        <span className="mt-[7px] size-1.5 shrink-0 rounded-full bg-accent-500" />
                        <span>{pt}</span>
                      </li>
                    ))}
                  </ul>
                </article>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
