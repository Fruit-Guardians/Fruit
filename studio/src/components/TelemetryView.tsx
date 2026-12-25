import { useMemo } from "react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Activity, Clock, ShieldAlert, Zap } from "lucide-react";
import { StatCards, type Stat } from "@/components/application/dashboard/stat-cards";
import { Chip } from "@/components/base/badges/chip";
import type { TargetTelemetry } from "../../shared/types";
import { fmtTime, fmtTokens } from "../api";

interface TelemetryViewProps {
  telemetry: TargetTelemetry;
  onJumpToTrajectory?: (req: { ts?: number; workerId?: string; label?: string }) => void;
}

/**
 * KV-Cache 逐请求脉冲曲线与推理遥测台（BoardUI Sparkline KPI + .bui-table）：
 * - 顶部 4 张交互式 Sparkline 卡片可逐次调用回溯缓存命中率、输入规模与耗时波动；
 * - 深浅色自适应 Recharts 面积图 + 按角色/Worker/明细三表。
 */
export function TelemetryView({ telemetry, onJumpToTrajectory }: TelemetryViewProps) {
  const guardEntries = Object.entries(telemetry.guards);
  const guardTotal = guardEntries.reduce((s, [, c]) => s + c, 0);

  const sparkStats = useMemo<Stat[]>(() => {
    const sample = telemetry.pulse.slice(-30);
    const labels = sample.map((p) => `#${p.seq}`);
    const cacheSeries = sample.map((p) => Math.round(p.cacheRatePct));
    const inputSeries = sample.map((p) => Math.round((p.cachedTokens + p.uncachedTokens) / 1000));
    const durSeries = sample.map((p) => Math.round(p.totalMs / 100) / 10);

    return [
      {
        icon: Activity,
        label: "模型请求总数",
        value: String(telemetry.totalRequests),
        delta: telemetry.errorRequests > 0 ? `${telemetry.errorRequests} 异常` : "0 异常",
        deltaColor: telemetry.errorRequests > 0 ? "rose" : "lime",
        series: inputSeries.length > 1 ? inputSeries : undefined,
        seriesLabels: labels,
        format: (v) => `${v}k in`,
      },
      {
        icon: Zap,
        label: "KV-Cache 命中率",
        value: `${telemetry.cacheRatePct}%`,
        delta: `${fmtTokens(telemetry.cachedTokens)}`,
        deltaColor: telemetry.cacheRatePct >= 80 ? "lime" : "neutral",
        series: cacheSeries.length > 1 ? cacheSeries : undefined,
        seriesLabels: labels,
        format: (v) => `${v}%`,
      },
      {
        icon: Clock,
        label: "平均 TTFT / P95",
        value: `${(telemetry.avgTtftMs / 1000).toFixed(2)}s`,
        delta: `P95 ${(telemetry.p95TotalMs / 1000).toFixed(1)}s`,
        deltaColor: "neutral",
        series: durSeries.length > 1 ? durSeries : undefined,
        seriesLabels: labels,
        format: (v) => `${v.toFixed(1)}s`,
      },
      {
        icon: ShieldAlert,
        label: "流式 Guard 熔断",
        value: String(guardTotal),
        delta: telemetry.retries > 0 ? `重试 ${telemetry.retries}` : "零熔断",
        deltaColor: guardTotal > 0 ? "rose" : "lime",
      },
    ];
  }, [telemetry, guardTotal]);

  return (
    <div className="space-y-4">
      <StatCards
        variant="sparkline"
        chart="line"
        stats={sparkStats}
        className="bg-background-primary-default shadow-card"
      />

      {guardEntries.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border-table bg-background-primary-default px-4 py-2.5 text-caption-1-medium shadow-card">
          <span className="text-text-tertiary">Guard 触发明细：</span>
          {guardEntries.map(([g, count]) => (
            <Chip key={g} variant="caption" color="yellow" className="font-mono-tabular py-0.5">
              {g}: {count}
            </Chip>
          ))}
        </div>
      )}

      {telemetry.pulse.length > 1 && (
        <section className="panel-box p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h3 className="text-body-medium text-text-primary">逐请求 Prefix Cache 脉冲曲线</h3>
              <span className="font-mono-tabular text-caption-1-medium text-text-tertiary">
                {telemetry.pulse.length} 次调用
              </span>
            </div>
            <div className="flex items-center gap-4 text-caption-1-medium text-text-tertiary">
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-emerald-500" /> 缓存命中
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-blue-500" /> 新输入
              </span>
            </div>
          </div>

          <div className="h-[224px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart
                data={telemetry.pulse}
                margin={{ top: 6, right: 12, left: -8, bottom: 2 }}
                onClick={(state) => {
                  const idx = Number((state as { activeTooltipIndex?: number })?.activeTooltipIndex);
                  const pt = Number.isInteger(idx) ? telemetry.pulse[idx] : undefined;
                  if (pt && onJumpToTrajectory) {
                    onJumpToTrajectory({
                      ts: pt.ts,
                      workerId: pt.workerId,
                      label: `调用 #${pt.seq} (${pt.cacheRatePct}% cache)`,
                    });
                  }
                }}
              >
                <defs>
                  <linearGradient id="studioCachedGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#10b981" stopOpacity={0.28} />
                    <stop offset="95%" stopColor="#10b981" stopOpacity={0.02} />
                  </linearGradient>
                  <linearGradient id="studioUncachedGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#3b82f6" stopOpacity={0.24} />
                    <stop offset="95%" stopColor="#3b82f6" stopOpacity={0.02} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="var(--color-separator-border)" />
                <XAxis
                  dataKey="seq"
                  tickFormatter={(v: number) => `#${v}`}
                  tick={{ fontSize: 10, fill: "var(--color-text-tertiary)" }}
                  axisLine={false}
                  tickLine={false}
                />
                <YAxis
                  tickFormatter={(v: number) => fmtTokens(v)}
                  tick={{ fontSize: 10, fill: "var(--color-text-tertiary)" }}
                  axisLine={false}
                  tickLine={false}
                />
                <Tooltip
                  contentStyle={{
                    backgroundColor: "var(--color-background-primary-default)",
                    borderColor: "var(--color-separator-border)",
                    borderRadius: "10px",
                    fontSize: "12px",
                    color: "var(--color-text-primary)",
                  }}
                  labelFormatter={(seq: unknown) => `第 #${String(seq)} 次调用`}
                  formatter={(val: unknown, name: unknown) => [
                    fmtTokens(Number(val ?? 0)),
                    name === "cachedTokens" ? "缓存命中" : "新输入",
                  ]}
                />
                <Area
                  type="monotone"
                  dataKey="cachedTokens"
                  stackId="1"
                  stroke="#10b981"
                  strokeWidth={1.8}
                  fill="url(#studioCachedGrad)"
                  isAnimationActive={false}
                />
                <Area
                  type="monotone"
                  dataKey="uncachedTokens"
                  stackId="1"
                  stroke="#3b82f6"
                  strokeWidth={1.5}
                  fill="url(#studioUncachedGrad)"
                  isAnimationActive={false}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </section>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="overflow-hidden rounded-2xl border border-border-table bg-background-primary-default shadow-card">
          <div className="px-4 py-2.5 text-body-2-semibold text-text-primary">按角色统计</div>
          <div className="overflow-x-auto">
            <table className="bui-table bui-table-sm">
              <thead>
                <tr>
                  <th className="ps-4">角色</th>
                  <th className="text-end">请求</th>
                  <th className="text-end">输入</th>
                  <th className="text-end">缓存率</th>
                  <th className="pe-4 text-end">平均 TTFT</th>
                </tr>
              </thead>
              <tbody className="font-mono-tabular">
                {telemetry.byRole.map((r) => (
                  <tr key={r.key}>
                    <td className="ps-4 font-sans font-medium">{r.key}</td>
                    <td className="text-end">{r.requests}</td>
                    <td className="text-end">{fmtTokens(r.promptTokens)}</td>
                    <td className="text-end text-status-lime-text">{r.cacheRatePct}%</td>
                    <td className="pe-4 text-end text-text-tertiary">{r.avgTtftMs}ms</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="overflow-hidden rounded-2xl border border-border-table bg-background-primary-default shadow-card">
          <div className="px-4 py-2.5 text-body-2-semibold text-text-primary">按 Worker 统计</div>
          <div className="max-h-64 overflow-auto">
            <table className="bui-table bui-table-sm">
              <thead>
                <tr>
                  <th className="ps-4">Worker</th>
                  <th className="text-end">请求</th>
                  <th className="text-end">输入</th>
                  <th className="text-end">缓存率</th>
                  <th className="pe-4 text-end">异常</th>
                </tr>
              </thead>
              <tbody className="font-mono-tabular">
                {telemetry.byWorker.map((w) => (
                  <tr key={w.key}>
                    <td className="max-w-[160px] truncate ps-4 font-medium">{w.key}</td>
                    <td className="text-end">{w.requests}</td>
                    <td className="text-end">{fmtTokens(w.promptTokens)}</td>
                    <td className="text-end text-status-lime-text">{w.cacheRatePct}%</td>
                    <td
                      className={`pe-4 text-end ${
                        w.errors > 0 ? "text-status-rose-text" : "text-text-disabled"
                      }`}
                    >
                      {w.errors}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      <section className="overflow-hidden rounded-2xl border border-border-table bg-background-primary-default shadow-card">
        <div className="flex items-center justify-between px-4 py-2.5">
          <span className="text-body-2-semibold text-text-primary">
            最近调用明细 ({telemetry.recentCalls.length})
          </span>
          {onJumpToTrajectory && (
            <span className="text-caption-1-regular text-text-tertiary">
              点击任意调用或曲线点，直达对应轨迹步骤
            </span>
          )}
        </div>
        <div className="max-h-72 overflow-auto">
          <table className="bui-table bui-table-sm">
            <thead>
              <tr>
                <th className="ps-4">时间</th>
                <th>Worker</th>
                <th>角色</th>
                <th>模型</th>
                <th className="text-end">状态</th>
                <th className="text-end">输入 / 命中</th>
                <th className="pe-4 text-end">耗时</th>
              </tr>
            </thead>
            <tbody className="font-mono-tabular">
              {telemetry.recentCalls.map((c, idx) => (
                <tr
                  key={`${c.ts}-${idx}`}
                  onClick={() =>
                    onJumpToTrajectory?.({
                      ts: c.ts,
                      workerId: c.workerId,
                      label: `${c.role} · ${fmtTime(c.ts)}`,
                    })
                  }
                  title={onJumpToTrajectory ? "点击跳转到对应轨迹步骤" : undefined}
                  className={onJumpToTrajectory ? "cursor-pointer hover:bg-background-primary-hover" : undefined}
                >
                  <td className="ps-4 whitespace-nowrap text-text-tertiary">{fmtTime(c.ts)}</td>
                  <td className="whitespace-nowrap">{c.workerId}</td>
                  <td className="whitespace-nowrap font-sans">{c.role}</td>
                  <td className="max-w-[200px] truncate text-text-tertiary">{c.model}</td>
                  <td className="whitespace-nowrap text-end">
                    <Chip
                      variant="caption"
                      color={c.status >= 200 && c.status < 300 ? "lime" : "rose"}
                      className="py-0.5"
                    >
                      {c.status || "ERR"}
                    </Chip>
                  </td>
                  <td className="whitespace-nowrap text-end">
                    {fmtTokens(c.promptTokens)} / {fmtTokens(c.cachedTokens)}
                  </td>
                  <td className="pe-4 whitespace-nowrap text-end text-text-tertiary">
                    {c.totalMs}ms
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
