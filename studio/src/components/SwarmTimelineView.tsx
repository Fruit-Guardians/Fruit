import { useMemo, useState } from "react";
import { Chip } from "@heroui/react";
import {
  AlertTriangle,
  Bot,
  ChevronDown,
  ChevronRight,
  Clock,
  Layers,
  Terminal,
  Wrench,
} from "lucide-react";
import type { SwarmLaneSpan, TargetTelemetry, TraceLaneEvent } from "../../shared/types";
import { fmtDuration, fmtTime, fmtTokens } from "../api";

interface SwarmTimelineViewProps {
  workers: string[];
  events: TraceLaneEvent[];
  telemetry: TargetTelemetry;
}

function roleColor(role: string): { bar: string; badge: string; label: string } {
  switch (role) {
    case "sniper":
      return {
        bar: "bg-gradient-to-r from-amber-500 to-orange-500",
        badge: "bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300",
        label: "Sniper",
      };
    case "reasoner":
      return {
        bar: "bg-gradient-to-r from-violet-500 to-indigo-500",
        badge: "bg-violet-50 text-violet-800 border-violet-200 dark:bg-violet-950/60 dark:text-violet-300",
        label: "Reasoner",
      };
    case "advisor":
    case "subagent":
      return {
        bar: "bg-gradient-to-r from-sky-500 to-cyan-500",
        badge: "bg-sky-50 text-sky-800 border-sky-200 dark:bg-sky-950/60 dark:text-sky-300",
        label: role === "advisor" ? "Advisor" : "Subagent",
      };
    case "conclude":
      return {
        bar: "bg-gradient-to-r from-teal-500 to-emerald-500",
        badge: "bg-teal-50 text-teal-800 border-teal-200 dark:bg-teal-950/60 dark:text-teal-300",
        label: "Conclude",
      };
    default:
      return {
        bar: "bg-gradient-to-r from-emerald-600 to-teal-500",
        badge: "bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300",
        label: "Executor",
      };
  }
}

/**
 * Fruit 独创 · 蜂群波次时空泳道（Swarm Wave Timeline）+ 交互会话流：
 * 直接基于 `llm_proxy.jsonl` 的全周期时间戳还原该目标所有并发 Worker、Reasoner、Conclude 与 Subagent 的真实时空分布。
 */
export function SwarmTimelineView({ workers, events, telemetry }: SwarmTimelineViewProps) {
  const [selectedWorker, setSelectedWorker] = useState<string>("all");
  const [expanded, setExpanded] = useState<Set<number>>(new Set());

  const spans = telemetry.swarmSpans;
  const { minTs, totalSpanMs } = useMemo(() => {
    const valid = spans.filter((s) => s.startTs > 0);
    if (valid.length === 0) return { minTs: 0, totalSpanMs: 1 };
    const min = Math.min(...valid.map((s) => s.startTs));
    const max = Math.max(...valid.map((s) => s.endTs));
    return { minTs: min, totalSpanMs: Math.max(1000, max - min) };
  }, [spans]);

  const filteredEvents = useMemo(
    () => (selectedWorker === "all" ? events : events.filter((e) => e.workerId === selectedWorker)),
    [events, selectedWorker],
  );

  const toggle = (seq: number) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(seq)) next.delete(seq);
      else next.add(seq);
      return next;
    });
  };

  return (
    <div className="space-y-4">
      {/* 上半部：Fruit 专属蜂群波次横向时空甘特图 */}
      <section className="fruit-card overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--fruit-border)] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Layers className="h-4 w-4 text-[var(--fruit-forest)]" />
            <h3 className="text-sm font-semibold">蜂群波次时空泳道</h3>
            <span className="font-mono-tabular rounded-full bg-[var(--fruit-subtle)] px-2 py-0.5 text-[11px] text-[var(--fruit-text-muted)]">
              {spans.length} 条泳道 · 全周期 {fmtDuration(totalSpanMs / 1000)}
            </span>
          </div>

          <div className="flex items-center gap-2 text-[11px] text-[var(--fruit-text-muted)]">
            {selectedWorker !== "all" && (
              <button
                type="button"
                onClick={() => setSelectedWorker("all")}
                className="rounded-lg bg-[var(--fruit-mint-soft)] px-2.5 py-1 font-medium text-[var(--fruit-forest)]"
              >
                清除泳道筛选 ({selectedWorker}) ×
              </button>
            )}
            <span className="inline-flex items-center gap-1">
              <Clock className="h-3.5 w-3.5" />
              点击泳道筛选下方交互轨迹
            </span>
          </div>
        </div>

        <div className="max-h-[380px] divide-y divide-[var(--fruit-border)] overflow-y-auto px-5 py-1.5">
          {spans.length === 0 ? (
            <p className="py-10 text-center text-xs text-[var(--fruit-text-muted)]">
              暂无 llm_proxy.jsonl 时序数据
            </p>
          ) : (
            spans.map((sp: SwarmLaneSpan) => {
              const leftPct = minTs > 0 ? Math.max(0, ((sp.startTs - minTs) / totalSpanMs) * 100) : 0;
              const widthPct = Math.max(2.5, ((sp.endTs - sp.startTs) / totalSpanMs) * 100);
              const rc = roleColor(sp.role);
              const active = selectedWorker === sp.workerId;

              return (
                <button
                  key={sp.workerId}
                  type="button"
                  onClick={() =>
                    setSelectedWorker((cur) => (cur === sp.workerId ? "all" : sp.workerId))
                  }
                  className={`grid w-full grid-cols-[190px_1fr_140px] items-center gap-4 py-2.5 text-left transition-colors ${
                    active ? "bg-[var(--fruit-mint-soft)]/60" : "hover:bg-[var(--fruit-subtle)]/40"
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span className={`shrink-0 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold ${rc.badge}`}>
                      {rc.label}
                    </span>
                    <span className="font-mono-tabular truncate text-xs font-semibold text-[var(--fruit-text)]">
                      {sp.workerId}
                    </span>
                  </div>

                  {/* 横向时间条 */}
                  <div
                    className="relative h-6 w-full rounded-lg bg-[var(--fruit-subtle)]/80"
                    title={`${sp.workerId} · ${sp.requests} 次请求 · 耗时 ${fmtDuration((sp.endTs - sp.startTs) / 1000)} · 缓存 ${sp.cacheRatePct}%`}
                  >
                    <div
                      className={`absolute top-1 bottom-1 flex items-center overflow-hidden rounded-md px-2 text-[10px] font-medium text-white shadow-2xs ${rc.bar}`}
                      style={{ left: `${Math.min(96, leftPct)}%`, width: `${Math.min(100 - leftPct, widthPct)}%` }}
                    >
                      {widthPct >= 14 && (
                        <span className="font-mono-tabular truncate">
                          {sp.requests} reqs · {fmtDuration((sp.endTs - sp.startTs) / 1000)}
                          {sp.hasConclude ? " · Warm Conclude" : ""}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="font-mono-tabular flex items-center justify-end gap-2 text-[11px]">
                    <span className="text-[var(--fruit-text-secondary)]">
                      {fmtTokens(sp.promptTokens)}
                    </span>
                    <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                      {sp.cacheRatePct}%
                    </span>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </section>

      {/* 下半部：精简交互流（气泡 + 可折叠工具卡） */}
      <section className="fruit-card overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--fruit-border)] px-5 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold">执行交互流</span>
            <Chip size="sm" variant="soft" color="default">
              {selectedWorker === "all" ? `全部 (${filteredEvents.length})` : `${selectedWorker} (${filteredEvents.length})`}
            </Chip>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {workers.slice(0, 6).map((w) => (
              <button
                key={w}
                type="button"
                onClick={() => setSelectedWorker((cur) => (cur === w ? "all" : w))}
                className={`font-mono-tabular rounded-lg px-2 py-1 text-[11px] font-medium transition-colors ${
                  selectedWorker === w
                    ? "bg-[var(--fruit-forest)] text-white"
                    : "bg-[var(--fruit-subtle)] text-[var(--fruit-text-secondary)] hover:bg-[var(--fruit-hover)]"
                }`}
              >
                {w}
              </button>
            ))}
          </div>
        </div>

        <div className="max-h-[460px] space-y-2.5 overflow-y-auto p-5">
          {filteredEvents.length === 0 ? (
            <p className="py-10 text-center text-xs text-[var(--fruit-text-muted)]">
              该泳道在近期 trace 窗口内暂无详细命令记录（可在上方甘特图查看其全周期统计）
            </p>
          ) : (
            filteredEvents.map((ev) => {
              const isOpen = expanded.has(ev.seq);
              if (ev.kind === "assistant") {
                return (
                  <div key={ev.seq} className="flex items-start gap-3">
                    <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-[var(--fruit-forest)] text-white">
                      <Bot className="h-3.5 w-3.5" />
                    </div>
                    <div className="max-w-[88%] rounded-2xl border border-[var(--fruit-border)] bg-[var(--fruit-canvas)] px-4 py-3 text-xs leading-relaxed">
                      <div className="font-mono-tabular mb-1 flex items-center gap-2 text-[10px] text-[var(--fruit-text-muted)]">
                        <span className="font-semibold text-[var(--fruit-forest)]">{ev.workerId}</span>
                        <span>{fmtTime(ev.ts)}</span>
                      </div>
                      <p className="whitespace-pre-wrap text-[var(--fruit-text)]">
                        {ev.detail || ev.summary}
                      </p>
                    </div>
                  </div>
                );
              }

              const isErr = ev.kind === "error" || ev.isError;
              return (
                <div
                  key={ev.seq}
                  className={`rounded-xl border transition-colors ${
                    isErr
                      ? "border-rose-200 bg-rose-50/50 dark:border-rose-900 dark:bg-rose-950/25"
                      : "border-[var(--fruit-border)] bg-[var(--fruit-surface)]"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => ev.detail && toggle(ev.seq)}
                    className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="text-[var(--fruit-text-faint)]">
                        {ev.detail ? (
                          isOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />
                        ) : (
                          <span className="inline-block w-3.5" />
                        )}
                      </span>
                      {isErr ? (
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-500" />
                      ) : ev.kind === "tool_call" ? (
                        <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--fruit-forest)]" />
                      ) : (
                        <Wrench className="h-3.5 w-3.5 shrink-0 text-sky-600" />
                      )}
                      <span className="font-mono-tabular shrink-0 rounded-md bg-[var(--fruit-subtle)] px-1.5 py-0.5 text-[10px] font-semibold">
                        {ev.toolName ?? ev.kind}
                      </span>
                      <span className="font-mono-tabular truncate text-xs text-[var(--fruit-text-secondary)]">
                        {ev.summary}
                      </span>
                    </div>

                    <div className="font-mono-tabular flex shrink-0 items-center gap-2 text-[10px] text-[var(--fruit-text-faint)]">
                      <span>{ev.workerId}</span>
                      {ev.durationMs !== undefined && <span>{ev.durationMs}ms</span>}
                      <span>{fmtTime(ev.ts)}</span>
                    </div>
                  </button>

                  {isOpen && ev.detail && (
                    <pre className="font-mono-tabular max-h-72 overflow-auto rounded-b-xl border-t border-[var(--fruit-border)] bg-zinc-950 p-3.5 text-[11px] leading-relaxed text-zinc-200">
                      {ev.detail}
                    </pre>
                  )}
                </div>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}
