import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Chip } from "@heroui/react";
import { Zap } from "lucide-react";
import type { TargetTelemetry } from "../../shared/types";
import { fmtTime, fmtTokens } from "../api";

interface TelemetryViewProps {
  telemetry: TargetTelemetry;
}

/**
 * Fruit 独创 · KV-Cache 逐请求脉冲曲线（Prefix Cache Pulse）：
 * 直观呈现从第 1 次到第 N 次请求中 Cached vs Uncached Token 的动态走势，一眼看清热总结保缓存与重置跌落点。
 */
export function TelemetryView({ telemetry }: TelemetryViewProps) {
  const guardEntries = Object.entries(telemetry.guards);

  return (
    <div className="space-y-4">
      <section className="fruit-card grid grid-cols-2 divide-y divide-[var(--fruit-border)] lg:grid-cols-4 lg:divide-x lg:divide-y-0">
        <div className="p-4">
          <div className="text-[11px] font-medium text-[var(--fruit-text-muted)]">模型请求总数</div>
          <div className="font-mono-tabular mt-1.5 text-2xl font-bold">
            {telemetry.totalRequests}
          </div>
          <div className="mt-1.5 text-[11px] text-[var(--fruit-text-muted)]">
            异常 {telemetry.errorRequests} · 重试 {telemetry.retries} · 切备 {telemetry.fallbacks}
          </div>
        </div>

        <div className="p-4">
          <div className="text-[11px] font-medium text-[var(--fruit-text-muted)]">KV-Cache 命中率</div>
          <div className="font-mono-tabular mt-1.5 text-2xl font-bold text-emerald-700 dark:text-emerald-400">
            {telemetry.cacheRatePct}%
          </div>
          <div className="font-mono-tabular mt-1.5 text-[11px] text-[var(--fruit-text-muted)]">
            命中 {fmtTokens(telemetry.cachedTokens)} / 总输入 {fmtTokens(telemetry.promptTokens)}
          </div>
        </div>

        <div className="p-4">
          <div className="text-[11px] font-medium text-[var(--fruit-text-muted)]">平均 TTFT / P95</div>
          <div className="font-mono-tabular mt-1.5 text-2xl font-bold">
            {(telemetry.avgTtftMs / 1000).toFixed(2)}s
          </div>
          <div className="font-mono-tabular mt-1.5 text-[11px] text-[var(--fruit-text-muted)]">
            P95 {(telemetry.p95TotalMs / 1000).toFixed(2)}s · 输出 {fmtTokens(telemetry.completionTokens)}
          </div>
        </div>

        <div className="p-4">
          <div className="text-[11px] font-medium text-[var(--fruit-text-muted)]">流式 Guard 熔断</div>
          <div className="font-mono-tabular mt-1.5 text-2xl font-bold text-[var(--fruit-text)]">
            {guardEntries.reduce((s, [, c]) => s + c, 0)}
          </div>
          <div className="mt-1.5 flex flex-wrap gap-1">
            {guardEntries.length === 0 ? (
              <span className="text-[11px] text-emerald-700 dark:text-emerald-400">全程零异常熔断</span>
            ) : (
              guardEntries.map(([g, count]) => (
                <Chip key={g} size="sm" variant="soft" color="warning">
                  {g}: {count}
                </Chip>
              ))
            )}
          </div>
        </div>
      </section>

      {/* Fruit 专属：逐请求 KV-Cache 脉冲面积曲线 */}
      {telemetry.pulse.length > 1 && (
        <section className="fruit-card p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Zap className="h-4 w-4 text-emerald-600" />
              <h3 className="text-sm font-semibold">逐请求 Prefix Cache 脉冲曲线</h3>
              <span className="text-xs text-[var(--fruit-text-muted)]">
                最近 {telemetry.pulse.length} 次推理调用
              </span>
            </div>
            <div className="flex items-center gap-4 text-[11px] text-[var(--fruit-text-muted)]">
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full bg-emerald-500" /> 缓存命中 Tokens
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-full bg-sky-500" /> 未命中新输入
              </span>
            </div>
          </div>

          <div className="h-[230px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={telemetry.pulse} margin={{ top: 6, right: 12, left: -8, bottom: 2 }}>
                <defs>
                  <linearGradient id="fruitCachedGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#10b981" stopOpacity={0.35} />
                    <stop offset="95%" stopColor="#10b981" stopOpacity={0.02} />
                  </linearGradient>
                  <linearGradient id="fruitUncachedGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#0ea5e9" stopOpacity={0.32} />
                    <stop offset="95%" stopColor="#0ea5e9" stopOpacity={0.02} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#ecebe6" />
                <XAxis
                  dataKey="seq"
                  tickFormatter={(v: number) => `#${v}`}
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
                <Tooltip
                  contentStyle={{
                    backgroundColor: "var(--fruit-surface)",
                    borderColor: "var(--fruit-border)",
                    borderRadius: "12px",
                    fontSize: "12px",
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
                  strokeWidth={2}
                  fill="url(#fruitCachedGrad)"
                  isAnimationActive={false}
                />
                <Area
                  type="monotone"
                  dataKey="uncachedTokens"
                  stackId="1"
                  stroke="#0ea5e9"
                  strokeWidth={1.6}
                  fill="url(#fruitUncachedGrad)"
                  isAnimationActive={false}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </section>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="fruit-card p-4">
          <h3 className="mb-3 text-xs font-semibold">按角色统计</h3>
          <table className="w-full text-left text-xs">
            <thead className="border-b border-[var(--fruit-border)] text-[11px] text-[var(--fruit-text-muted)]">
              <tr>
                <th className="py-1.5 font-medium">角色</th>
                <th className="py-1.5 text-right font-medium">请求</th>
                <th className="py-1.5 text-right font-medium">输入</th>
                <th className="py-1.5 text-right font-medium">缓存率</th>
                <th className="py-1.5 text-right font-medium">平均 TTFT</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--fruit-border)] font-mono-tabular">
              {telemetry.byRole.map((r) => (
                <tr key={r.key}>
                  <td className="py-2 font-sans font-medium">{r.key}</td>
                  <td className="py-2 text-right">{r.requests}</td>
                  <td className="py-2 text-right">{fmtTokens(r.promptTokens)}</td>
                  <td className="py-2 text-right text-emerald-700 dark:text-emerald-400">
                    {r.cacheRatePct}%
                  </td>
                  <td className="py-2 text-right text-[var(--fruit-text-muted)]">{r.avgTtftMs}ms</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="fruit-card p-4">
          <h3 className="mb-3 text-xs font-semibold">按 Worker 统计</h3>
          <div className="max-h-64 overflow-auto pr-2">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[var(--fruit-border)] text-[11px] text-[var(--fruit-text-muted)]">
                <tr>
                  <th className="py-1.5 pr-2 font-medium">Worker</th>
                  <th className="py-1.5 pr-2 text-right font-medium">请求</th>
                  <th className="py-1.5 pr-2 text-right font-medium">输入</th>
                  <th className="py-1.5 pr-2 text-right font-medium">缓存率</th>
                  <th className="py-1.5 pr-1 text-right font-medium">异常</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--fruit-border)] font-mono-tabular">
                {telemetry.byWorker.map((w) => (
                  <tr key={w.key}>
                    <td className="max-w-[140px] truncate py-2 pr-2 font-medium">{w.key}</td>
                    <td className="py-2 pr-2 text-right">{w.requests}</td>
                    <td className="py-2 pr-2 text-right">{fmtTokens(w.promptTokens)}</td>
                    <td className="py-2 pr-2 text-right text-emerald-700 dark:text-emerald-400">
                      {w.cacheRatePct}%
                    </td>
                    <td className={`py-2 pr-1 text-right ${w.errors > 0 ? "text-rose-600" : "text-[var(--fruit-text-faint)]"}`}>
                      {w.errors}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <div className="fruit-card p-4">
        <h3 className="mb-3 text-xs font-semibold">
          最近调用明细 ({telemetry.recentCalls.length})
        </h3>
        <div className="max-h-64 overflow-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-[var(--fruit-border)] text-[11px] text-[var(--fruit-text-muted)]">
              <tr>
                <th className="whitespace-nowrap py-1.5 pr-3 font-medium">时间</th>
                <th className="whitespace-nowrap py-1.5 pr-3 font-medium">Worker</th>
                <th className="whitespace-nowrap py-1.5 pr-3 font-medium">角色</th>
                <th className="whitespace-nowrap py-1.5 pr-3 font-medium">模型</th>
                <th className="whitespace-nowrap py-1.5 pr-3 text-right font-medium">状态</th>
                <th className="whitespace-nowrap py-1.5 pr-3 text-right font-medium">输入 / 命中</th>
                <th className="whitespace-nowrap py-1.5 text-right font-medium">耗时</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--fruit-border)] font-mono-tabular">
              {telemetry.recentCalls.map((c, idx) => (
                <tr key={`${c.ts}-${idx}`}>
                  <td className="whitespace-nowrap py-1.5 pr-3 text-[var(--fruit-text-faint)]">
                    {fmtTime(c.ts)}
                  </td>
                  <td className="whitespace-nowrap py-1.5 pr-3">{c.workerId}</td>
                  <td className="whitespace-nowrap py-1.5 pr-3 font-sans">{c.role}</td>
                  <td className="max-w-[200px] truncate py-1.5 pr-3 text-[var(--fruit-text-muted)]">
                    {c.model}
                  </td>
                  <td
                    className={`whitespace-nowrap py-1.5 pr-3 text-right font-semibold ${
                      c.status >= 200 && c.status < 300 ? "text-emerald-600" : "text-rose-600"
                    }`}
                  >
                    {c.status || "ERR"}
                  </td>
                  <td className="whitespace-nowrap py-1.5 pr-3 text-right">
                    {fmtTokens(c.promptTokens)} / {fmtTokens(c.cachedTokens)}
                  </td>
                  <td className="whitespace-nowrap py-1.5 text-right text-[var(--fruit-text-muted)]">
                    {c.totalMs}ms
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
