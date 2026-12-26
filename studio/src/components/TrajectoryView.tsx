import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  ChevronsDownUp,
  ChevronsUpDown,
  MessageSquare,
  Terminal,
  User,
} from "lucide-react";
import { Chip } from "@/components/base/badges/chip";
import { Button } from "@/components/base/buttons/button";
import { SearchField } from "@/components/base/search-field/search-field";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "@/components/base/segmented-control/segmented-control";
import { Select, SelectItem } from "@/components/base/select/select";
import type {
  TargetDetail,
  TrajectoryStep,
  TrajectoryToolCall,
} from "../../shared/types";
import { fmtDuration, fmtTime, fmtTokens } from "../api";

export interface TrajectoryJumpRequest {
  ts?: number;
  workerId?: string;
  label?: string;
  nonce: number;
}

export interface TrajectoryMarker {
  ts: number;
  kind: "flag" | "checkpoint";
  label: string;
}

interface TrajectoryViewProps {
  trajectory: TargetDetail["trajectory"];
  jumpRequest?: TrajectoryJumpRequest | null;
  timelineMarkers?: TrajectoryMarker[];
}

type InspectorSelection =
  | { kind: "step"; step: TrajectoryStep }
  | { kind: "tool"; step: TrajectoryStep; tool: TrajectoryToolCall };

function formatMs(ms?: number): string {
  if (!ms || ms <= 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function NumberedCodeBlock({ code, copyId, copiedId, onCopy }: {
  code: string;
  copyId: string;
  copiedId: string | null;
  onCopy: (id: string, text: string) => void;
}) {
  const lines = code.split("\n");
  return (
    <div className="overflow-hidden rounded-xl border border-separator-border bg-background-secondary-default">
      <div className="flex items-center justify-between border-b border-separator-border bg-background-primary-default/70 px-3 py-1.5 text-[11px] text-text-tertiary">
        <span className="font-mono-tabular">{lines.length} 行</span>
        <Button
          variant="secondary"
          size="xs"
          leadingIcon={copiedId === copyId ? Check : Copy}
          onClick={() => onCopy(copyId, code)}
        >
          {copiedId === copyId ? "已复制" : "复制"}
        </Button>
      </div>
      <div className="max-h-72 overflow-auto py-2 text-[11.5px] leading-5">
        {lines.map((line, idx) => (
          <div key={idx} className="flex px-3 hover:bg-black/[0.025] dark:hover:bg-white/[0.03]">
            <span className="font-mono-tabular w-8 shrink-0 select-none pr-3 text-right text-[10.5px] text-text-tertiary">
              {idx + 1}
            </span>
            <span className="font-mono-tabular whitespace-pre-wrap break-all text-text-primary">
              {line || " "}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * DeepSeek Harness (`ui-trajectory`) 风格代理执行轨迹 DevTools：
 * - 顶部：过滤栏（Worker / 类别 / 全文搜索）+ 累计步数/工具/异常/耗时统计；
 * - 中上：Timing Overview Bar（按相对耗时可视化每一步的推理与工具时长，点击直达对应步骤）；
 * - 主体：左侧 Turn/Step 结构化台账（合并 User Prompt、Thinking、Assistant、嵌套 Tool Calls），
 *         右侧 Record Inspector（Token/Cache/耗时元数据 + Formatted / Raw JSON 切换 + 行号代码与原始输出）。
 */
export function TrajectoryView({
  trajectory,
  jumpRequest,
  timelineMarkers = [],
}: TrajectoryViewProps) {
  const [workerFilter, setWorkerFilter] = useState<string>("all");
  const [kindFilter, setKindFilter] = useState<"all" | "tools" | "messages" | "errors">("all");
  const [query, setQuery] = useState("");
  const [collapsedSteps, setCollapsedSteps] = useState<Set<number>>(new Set());
  const [rawMode, setRawMode] = useState(false);
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [jumpNotice, setJumpNotice] = useState<string | null>(null);
  const stepRowRefs = useRef<Map<number, HTMLDivElement>>(new Map());

  const [selection, setSelection] = useState<InspectorSelection | null>(() => {
    const first = trajectory.steps[0];
    if (!first) return null;
    if (first.toolCalls[0]) return { kind: "tool", step: first, tool: first.toolCalls[0] };
    return { kind: "step", step: first };
  });

  // 响应来自 Pinwhy / 遥测视图的时间戳联动跳转：按时间与 Worker 精确匹配最近步骤并滚动高亮
  useEffect(() => {
    if (!jumpRequest || trajectory.steps.length === 0) return;
    const { ts, workerId, label } = jumpRequest;

    // 优先在同 Worker 内找最近时间戳步骤，找不到则放宽到全部步骤
    const pool =
      workerId && trajectory.steps.some((s) => s.workerId === workerId)
        ? trajectory.steps.filter((s) => s.workerId === workerId)
        : trajectory.steps;

    let best = pool[0];
    if (ts && ts > 0) {
      let bestDist = Infinity;
      for (const s of pool) {
        const d = Math.abs((s.ts || 0) - ts);
        if (d < bestDist) {
          bestDist = d;
          best = s;
        }
      }
    }
    if (!best) return;

    setWorkerFilter("all");
    setKindFilter("all");
    setQuery("");
    setCollapsedSteps((prev) => {
      const next = new Set(prev);
      next.delete(best.stepNo);
      return next;
    });
    setSelection(
      best.toolCalls[0]
        ? { kind: "tool", step: best, tool: best.toolCalls[0] }
        : { kind: "step", step: best },
    );
    setJumpNotice(`已联动定位至 Step #${best.stepNo}${label ? ` · ${label}` : ""}`);
    const scrollTimer = setTimeout(() => {
      stepRowRefs.current.get(best.stepNo)?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 60);
    const clearTimer = setTimeout(() => setJumpNotice(null), 4500);
    return () => {
      clearTimeout(scrollTimer);
      clearTimeout(clearTimer);
    };
  }, [jumpRequest, trajectory.steps]);

  // 将 Flag 与 Checkpoint 事件映射到最接近的 stepNo，用于在耗时分布条上标点
  const markersByStep = useMemo(() => {
    const map = new Map<number, TrajectoryMarker[]>();
    if (timelineMarkers.length === 0 || trajectory.steps.length === 0) return map;
    for (const m of timelineMarkers) {
      let bestStep = trajectory.steps[0];
      let bestDist = Infinity;
      for (const s of trajectory.steps) {
        const d = Math.abs((s.ts || 0) - m.ts);
        if (d < bestDist) {
          bestDist = d;
          bestStep = s;
        }
      }
      if (bestStep && bestDist < 10 * 60 * 1000) {
        const arr = map.get(bestStep.stepNo) ?? [];
        arr.push(m);
        map.set(bestStep.stepNo, arr);
      }
    }
    return map;
  }, [timelineMarkers, trajectory.steps]);

  const filteredSteps = useMemo(() => {
    const q = query.trim().toLowerCase();
    return trajectory.steps.filter((s) => {
      if (workerFilter !== "all" && s.workerId !== workerFilter) return false;
      if (kindFilter === "tools" && s.toolCalls.length === 0) return false;
      if (kindFilter === "messages" && !s.thinking && !s.assistantText && !s.userPrompt) return false;
      if (kindFilter === "errors" && !s.errorMessage && !s.toolCalls.some((t) => t.isError)) {
        return false;
      }
      if (q) {
        const hay = [
          s.workerId,
          s.userPrompt ?? "",
          s.thinking ?? "",
          s.assistantText ?? "",
          s.errorMessage ?? "",
          ...s.toolCalls.map((t) => `${t.toolName} ${t.summary} ${t.output ?? ""}`),
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [trajectory.steps, workerFilter, kindFilter, query]);

  const maxStepMs = useMemo(() => {
    let m = 1000;
    for (const s of filteredSteps) {
      const toolSum = s.toolCalls.reduce((acc, t) => acc + (t.durationMs ?? 0), 0);
      const total = (s.durationMs ?? 0) + toolSum;
      if (total > m) m = total;
    }
    return m;
  }, [filteredSteps]);

  const toggleCollapse = (stepNo: number) => {
    setCollapsedSteps((prev) => {
      const next = new Set(prev);
      if (next.has(stepNo)) next.delete(stepNo);
      else next.add(stepNo);
      return next;
    });
  };

  const allCollapsed = filteredSteps.length > 0 && collapsedSteps.size >= filteredSteps.length;
  const toggleCollapseAll = () => {
    if (allCollapsed) {
      setCollapsedSteps(new Set());
    } else {
      setCollapsedSteps(new Set(filteredSteps.map((s) => s.stepNo)));
    }
  };

  // 支持 j / k 快捷键在台账步骤间平滑漫游
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key !== "j" && e.key !== "k") return;
      if (filteredSteps.length === 0) return;
      const curStepNo = selection?.step.stepNo ?? filteredSteps[0].stepNo;
      const curIdx = filteredSteps.findIndex((s) => s.stepNo === curStepNo);
      const nextIdx =
        e.key === "j"
          ? Math.min(filteredSteps.length - 1, curIdx + 1)
          : Math.max(0, curIdx - 1);
      const target = filteredSteps[nextIdx];
      if (!target) return;
      e.preventDefault();
      setSelection(
        target.toolCalls[0]
          ? { kind: "tool", step: target, tool: target.toolCalls[0] }
          : { kind: "step", step: target },
      );
      stepRowRefs.current.get(target.stepNo)?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [filteredSteps, selection]);

  const jumpToStep = (s: TrajectoryStep) => {
    setSelection({ kind: "step", step: s });
    const el = stepRowRefs.current.get(s.stepNo);
    el?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };

  const handleCopy = (id: string, text: string) => {
    void navigator.clipboard.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1500);
  };

  const workerOptions: Array<{ id: string; label: string; meta?: string }> = useMemo(
    () => [
      { id: "all", label: `全部 Worker (${trajectory.workers.length})` },
      ...trajectory.workers.map((w) => ({
        id: w.workerId,
        label: w.workerId,
        meta: `${w.steps} 步 · ${w.toolCalls} 工具`,
      })),
    ],
    [trajectory.workers],
  );

  if (trajectory.steps.length === 0) {
    return (
      <div className="panel-box flex h-[480px] flex-col items-center justify-center gap-1.5 text-[var(--ink-muted)]">
        <Terminal className="h-6 w-6 text-[var(--ink-faint)]" />
        <p className="text-sm font-medium text-[var(--ink-primary)]">暂无可执行轨迹记录</p>
        <p className="text-xs">未在 trace.jsonl 中检测到有效推理步骤</p>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5 p-3">
      {/* 顶部 DevTools 工具栏（BoardUI Select + SegmentedControl + SearchField） */}
      <div className="panel-box flex flex-wrap items-center justify-between gap-2 px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <Select
            aria-label="按 Worker 筛选"
            size="sm"
            variant="compact"
            selectedKey={workerFilter}
            onSelectionChange={(key) => {
              if (key !== null) setWorkerFilter(String(key));
            }}
            className="w-52"
          >
            {workerOptions.map((opt) => (
              <SelectItem key={opt.id} id={opt.id} textValue={opt.label}>
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="truncate">{opt.label}</span>
                  {opt.meta && (
                    <span className="font-mono-tabular shrink-0 text-[10.5px] text-text-tertiary">
                      {opt.meta}
                    </span>
                  )}
                </div>
              </SelectItem>
            ))}
          </Select>

          <SegmentedControl
            aria-label="按步骤类别筛选"
            selectedKeys={[kindFilter]}
            onSelectionChange={(keys) => {
              const first = Array.from(keys)[0];
              if (first) setKindFilter(String(first) as typeof kindFilter);
            }}
          >
            <SegmentedControlItem id="all" className="py-0.5 text-body-2-medium">
              全部
            </SegmentedControlItem>
            <SegmentedControlItem id="tools" className="py-0.5 text-body-2-medium">
              工具
            </SegmentedControlItem>
            <SegmentedControlItem id="messages" className="py-0.5 text-body-2-medium">
              思考与回复
            </SegmentedControlItem>
            <SegmentedControlItem id="errors" className="py-0.5 text-body-2-medium">
              异常
            </SegmentedControlItem>
          </SegmentedControl>

          <SearchField
            size="small"
            shape="rounded"
            placeholder="搜索命令、思考、输出..."
            value={query}
            onChange={setQuery}
            className="w-56"
          />
        </div>

        <div className="font-mono-tabular flex items-center gap-3 text-[11px] text-[var(--ink-muted)]">
          <span>{filteredSteps.length} 步</span>
          <span>{trajectory.totalToolCalls} 次工具调用</span>
          <span>累计 {fmtDuration(trajectory.totalDurationMs / 1000)}</span>
          {trajectory.totalErrors > 0 && (
            <span className="font-medium text-rose-600">{trajectory.totalErrors} 异常</span>
          )}
        </div>
      </div>

      {/* Timing Overview Bar（按步次相对耗时总览条 + Flag/检查点事件标记） */}
      <div className="panel-box px-3 py-2">
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-[10.5px] text-[var(--ink-muted)]">
          <div className="flex items-center gap-2">
            <span>步次耗时分布（点击定位）</span>
            {jumpNotice && (
              <Chip variant="caption" color="blue" className="py-0">
                {jumpNotice}
              </Chip>
            )}
          </div>
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-xs bg-slate-400" /> 推理
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-xs bg-teal-600" /> 工具执行
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-xs bg-rose-500" /> 异常
            </span>
            {timelineMarkers.length > 0 && (
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-full bg-emerald-500" /> 目标验收 / 决策节点
              </span>
            )}
          </div>
        </div>
        <div className="flex h-6 w-full items-end gap-[2px] overflow-hidden rounded bg-[var(--surface-page)] px-1 py-0.5">
          {filteredSteps.slice(-120).map((s) => {
            const toolMs = s.toolCalls.reduce((acc, t) => acc + (t.durationMs ?? 0), 0);
            const llmMs = s.durationMs ?? 0;
            const total = llmMs + toolMs;
            const hPct = Math.max(18, Math.min(100, Math.round((total / maxStepMs) * 100)));
            const hasErr = Boolean(s.errorMessage || s.toolCalls.some((t) => t.isError));
            const isSel = selection?.step.stepNo === s.stepNo;
            const stepMarkers = markersByStep.get(s.stepNo);
            const hasFlag = stepMarkers?.some((m) => m.kind === "flag");
            const barColor = hasErr
              ? "bg-rose-500"
              : toolMs > llmMs
                ? "bg-teal-600/80"
                : "bg-slate-400/80";

            return (
              <button
                key={s.stepNo}
                type="button"
                onClick={() => jumpToStep(s)}
                title={[
                  `Step #${s.stepNo} (${s.workerId}) · 推理 ${formatMs(llmMs)} · 工具 ${formatMs(toolMs)}`,
                  ...(stepMarkers ? stepMarkers.map((m) => `★ ${m.label}`) : []),
                ].join("\n")}
                className="relative flex h-full min-w-[3px] flex-1 cursor-pointer items-end"
              >
                {stepMarkers && stepMarkers.length > 0 && (
                  <span
                    className={`absolute top-0 left-1/2 size-1.5 -translate-x-1/2 rounded-full ${
                      hasFlag ? "bg-emerald-500" : "bg-blue-500"
                    }`}
                  />
                )}
                <span
                  className={`w-full rounded-t-[2px] transition-opacity hover:opacity-100 ${barColor} ${
                    isSel ? "opacity-100 ring-1 ring-blue-600" : "opacity-65"
                  }`}
                  style={{ height: `${hPct}%` }}
                />
              </button>
            );
          })}
        </div>
      </div>

      {/* 主体：左 Turn/Step Ledger + 右 Record Inspector */}
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-2.5 lg:grid-cols-[1.05fr_1fr]">
        {/* 左侧步次台账 */}
        <section className="panel-box flex min-h-0 flex-col overflow-hidden">
          <div className="flex items-center justify-between border-b border-separator-border px-3.5 py-2 text-[11px] font-medium text-text-tertiary">
            <span>执行台账 (Turn / Step Ledger)</span>
            <div className="flex items-center gap-2">
              <span className="font-mono-tabular hidden text-[10.5px] sm:inline">j / k 切换步骤</span>
              <Button
                variant="secondary"
                size="xs"
                leadingIcon={allCollapsed ? ChevronsUpDown : ChevronsDownUp}
                onClick={toggleCollapseAll}
              >
                {allCollapsed ? "全部展开" : "全部折叠"}
              </Button>
            </div>
          </div>

          <div className="min-h-0 flex-1 divide-y divide-[var(--border-line)] overflow-y-auto">
            {filteredSteps.map((step) => {
              const isCollapsed = collapsedSteps.has(step.stepNo) && !query.trim();
              const stepSelected =
                selection?.kind === "step" && selection.step.stepNo === step.stepNo;
              const toolMsSum = step.toolCalls.reduce((a, t) => a + (t.durationMs ?? 0), 0);
              const totalMs = (step.durationMs ?? 0) + toolMsSum;
              const relWidth = Math.max(4, Math.min(100, Math.round((totalMs / maxStepMs) * 100)));
              const hasErr = Boolean(step.errorMessage || step.toolCalls.some((t) => t.isError));

              return (
                <div
                  key={step.stepNo}
                  ref={(el) => {
                    if (el) stepRowRefs.current.set(step.stepNo, el);
                  }}
                  className="bg-[var(--surface-card)]"
                >
                  {/* Step 头部行 */}
                  <div
                    onClick={() => setSelection({ kind: "step", step })}
                    className={`flex cursor-pointer items-center justify-between gap-2 px-3 py-2 transition-colors ${
                      stepSelected
                        ? "bg-blue-50/70 dark:bg-blue-950/35"
                        : "hover:bg-[var(--surface-hover)]/70"
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleCollapse(step.stepNo);
                        }}
                        className="rounded p-0.5 text-[var(--ink-faint)] hover:bg-[var(--surface-subtle)] hover:text-[var(--ink-primary)]"
                      >
                        {isCollapsed ? (
                          <ChevronRight className="h-3.5 w-3.5" />
                        ) : (
                          <ChevronDown className="h-3.5 w-3.5" />
                        )}
                      </button>

                      <span className="font-mono-tabular text-[11px] font-semibold text-[var(--ink-primary)]">
                        #{step.stepNo}
                      </span>
                      <button
                        type="button"
                        title="点击仅看该 Worker 或取消过滤"
                        onClick={(e) => {
                          e.stopPropagation();
                          setWorkerFilter((cur) => (cur === step.workerId ? "all" : step.workerId));
                        }}
                        className={`font-mono-tabular cursor-pointer rounded px-1.5 py-0.5 text-[10px] transition-colors ${
                          workerFilter === step.workerId
                            ? "bg-accent-500 text-white"
                            : "bg-[var(--surface-subtle)] text-[var(--ink-secondary)] hover:bg-background-tertiary-hover"
                        }`}
                      >
                        {step.workerId}
                      </button>
                      {step.userPrompt && (
                        <span className="inline-flex items-center gap-0.5 text-[10px] text-blue-600 dark:text-blue-400">
                          <User className="h-3 w-3" /> 注入
                        </span>
                      )}
                      {step.thinking && (
                        <span className="inline-flex items-center gap-0.5 text-[10px] text-[var(--ink-muted)]">
                          <Brain className="h-3 w-3" /> 思考
                        </span>
                      )}
                      {hasErr && <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-500" />}
                    </div>

                    <div className="flex shrink-0 items-center gap-2.5">
                      {step.usage && (
                        <span className="font-mono-tabular hidden text-[10.5px] text-[var(--ink-muted)] sm:inline">
                          {fmtTokens(step.usage.totalTokens)} tok
                          {step.usage.cacheRead > 0 && (
                            <span className="ml-1 text-emerald-700 dark:text-emerald-400">
                              ({Math.round((step.usage.cacheRead / Math.max(1, step.usage.input + step.usage.cacheRead)) * 100)}%)
                            </span>
                          )}
                        </span>
                      )}
                      <div className="hidden w-14 sm:block">
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-subtle)]">
                          <div
                            className={`h-full rounded-full ${hasErr ? "bg-rose-500" : "bg-slate-500"}`}
                            style={{ width: `${relWidth}%` }}
                          />
                        </div>
                      </div>
                      <span className="font-mono-tabular w-12 text-right text-[10.5px] text-[var(--ink-muted)]">
                        {formatMs(totalMs)}
                      </span>
                    </div>
                  </div>

                  {/* Step 内部摘要与嵌套 Tool Calls */}
                  {!isCollapsed && (
                    <div className="space-y-1 pb-2 pl-8 pr-3">
                      {step.errorMessage && (
                        <div className="rounded border border-rose-200 bg-rose-50/70 px-2.5 py-1 text-[11px] text-rose-700 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300">
                          {step.errorMessage}
                        </div>
                      )}

                      {(step.assistantText || step.thinking) && (
                        <button
                          type="button"
                          onClick={() => setSelection({ kind: "step", step })}
                          className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-[11.5px] text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)]"
                        >
                          <MessageSquare className="h-3 w-3 shrink-0 text-[var(--ink-faint)]" />
                          <span className="truncate">
                            {(step.assistantText || step.thinking || "").replace(/\s+/g, " ")}
                          </span>
                        </button>
                      )}

                      {step.toolCalls.map((tc) => {
                        const tcSelected =
                          selection?.kind === "tool" && selection.tool.callId === tc.callId;
                        return (
                          <button
                            key={tc.callId}
                            type="button"
                            onClick={() => setSelection({ kind: "tool", step, tool: tc })}
                            className={`flex w-full items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-left transition-colors ${
                              tcSelected
                                ? "border-blue-500 bg-blue-50/60 dark:border-blue-500 dark:bg-blue-950/40"
                                : "border-[var(--border-line)] bg-[var(--surface-page)] hover:border-[var(--border-strong)]"
                            }`}
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              <span
                                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                  tc.isError ? "bg-rose-500" : "bg-teal-600"
                                }`}
                              />
                              <span className="font-mono-tabular shrink-0 text-[11px] font-semibold text-[var(--ink-primary)]">
                                {tc.toolName}
                              </span>
                              <span className="font-mono-tabular truncate text-[11px] text-[var(--ink-secondary)]">
                                {tc.summary}
                              </span>
                            </div>
                            <span className="font-mono-tabular shrink-0 text-[10.5px] text-[var(--ink-muted)]">
                              {formatMs(tc.durationMs)}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>

        {/* 右侧 Record Inspector */}
        <section className="panel-box flex min-h-0 flex-col overflow-hidden">
          <div className="flex items-center justify-between border-b border-[var(--border-line)] px-4 py-2">
            <div className="flex items-center gap-2 text-xs font-semibold">
              <Code2 className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
              <span>
                {!selection
                  ? "记录检视器"
                  : selection.kind === "tool"
                    ? `Step #${selection.step.stepNo} · ${selection.tool.toolName}`
                    : `Step #${selection.step.stepNo} · 推理与对话`}
              </span>
            </div>

            <SegmentedControl
              aria-label="检视格式"
              selectedKeys={[rawMode ? "raw" : "formatted"]}
              onSelectionChange={(keys) => {
                const first = Array.from(keys)[0];
                setRawMode(first === "raw");
              }}
            >
              <SegmentedControlItem id="formatted" className="py-0.5 text-[11.5px]">
                Formatted
              </SegmentedControlItem>
              <SegmentedControlItem id="raw" className="font-mono-tabular py-0.5 text-[11.5px]">
                Raw JSON
              </SegmentedControlItem>
            </SegmentedControl>
          </div>

          {!selection ? (
            <div className="flex flex-1 items-center justify-center text-xs text-[var(--ink-muted)]">
              在左侧选择任意步骤或工具调用查看完整上下文
            </div>
          ) : (
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
              {/* 顶部精确元数据网格 */}
              <div className="grid grid-cols-2 gap-2 rounded-md border border-[var(--border-line)] bg-[var(--surface-page)] p-2.5 text-[11px] sm:grid-cols-4">
                <div>
                  <div className="text-[10px] text-[var(--ink-faint)]">Worker</div>
                  <div className="font-mono-tabular truncate font-medium">{selection.step.workerId}</div>
                </div>
                <div>
                  <div className="text-[10px] text-[var(--ink-faint)]">时间 / 耗时</div>
                  <div className="font-mono-tabular font-medium">
                    {fmtTime(selection.step.ts)} ·{" "}
                    {formatMs(
                      selection.kind === "tool"
                        ? selection.tool.durationMs
                        : selection.step.durationMs,
                    )}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] text-[var(--ink-faint)]">Input / Cache</div>
                  <div className="font-mono-tabular font-medium">
                    {selection.step.usage
                      ? `${fmtTokens(selection.step.usage.input)} / ${fmtTokens(selection.step.usage.cacheRead)}`
                      : "—"}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] text-[var(--ink-faint)]">Output / Reason</div>
                  <div className="font-mono-tabular font-medium">
                    {selection.step.usage
                      ? `${fmtTokens(selection.step.usage.output)} / ${fmtTokens(selection.step.usage.reasoning)}`
                      : selection.step.stopReason ?? "—"}
                  </div>
                </div>
              </div>

              {rawMode ? (
                <NumberedCodeBlock
                  code={JSON.stringify(
                    selection.kind === "tool" ? selection.tool : selection.step,
                    null,
                    2,
                  )}
                  copyId="raw-json"
                  copiedId={copiedId}
                  onCopy={handleCopy}
                />
              ) : selection.kind === "tool" ? (
                <div className="space-y-4">
                  <div>
                    <div className="mb-1.5 flex items-center justify-between text-xs font-medium text-[var(--ink-secondary)]">
                      <span>输入参数 ({selection.tool.toolName})</span>
                      <span className="font-mono-tabular text-[10.5px] text-[var(--ink-faint)]">
                        {selection.tool.callId}
                      </span>
                    </div>
                    {selection.tool.toolName === "bash" &&
                    typeof (selection.tool.args as { command?: unknown })?.command === "string" ? (
                      <NumberedCodeBlock
                        code={String((selection.tool.args as { command: string }).command)}
                        copyId={`cmd-${selection.tool.callId}`}
                        copiedId={copiedId}
                        onCopy={handleCopy}
                      />
                    ) : (
                      <NumberedCodeBlock
                        code={JSON.stringify(selection.tool.args, null, 2)}
                        copyId={`args-${selection.tool.callId}`}
                        copiedId={copiedId}
                        onCopy={handleCopy}
                      />
                    )}
                  </div>

                  <div>
                    <div className="mb-1.5 flex items-center justify-between text-xs font-medium text-text-secondary">
                      <span>执行输出</span>
                      <Chip
                        variant="caption"
                        color={selection.tool.isError ? "rose" : "lime"}
                        className="py-0.5"
                      >
                        {selection.tool.isError ? "执行异常" : "正常返回"}
                      </Chip>
                    </div>
                    <NumberedCodeBlock
                      code={selection.tool.output || "(无标准输出)"}
                      copyId={`out-${selection.tool.callId}`}
                      copiedId={copiedId}
                      onCopy={handleCopy}
                    />
                  </div>
                </div>
              ) : (
                <div className="space-y-4">
                  {selection.step.userPrompt && (
                    <div>
                      <div className="mb-1.5 flex items-center justify-between text-xs font-medium text-text-secondary">
                        <span>输入上下文 (User / System Prompt)</span>
                        {(selection.step.thinking || selection.step.assistantText) && (
                          <Button
                            variant="secondary"
                            size="xs"
                            onClick={() => setPromptExpanded((v) => !v)}
                          >
                            {promptExpanded ? "收起" : "展开全文"}
                          </Button>
                        )}
                      </div>
                      <pre
                        className={`font-mono-tabular overflow-auto rounded-xl border border-separator-border bg-background-secondary-default p-3 text-[11.5px] leading-relaxed whitespace-pre-wrap text-text-secondary ${
                          promptExpanded || (!selection.step.thinking && !selection.step.assistantText)
                            ? "max-h-72"
                            : "max-h-24"
                        }`}
                      >
                        {selection.step.userPrompt}
                      </pre>
                    </div>
                  )}

                  {selection.step.thinking && (
                    <div>
                      <div className="mb-1.5 text-xs font-medium text-[var(--ink-secondary)]">
                        模型思考过程 (Thinking)
                      </div>
                      <pre className="max-h-72 overflow-auto rounded-md border border-[var(--border-line)] bg-[var(--surface-page)] p-3 text-xs leading-relaxed whitespace-pre-wrap text-[var(--ink-secondary)]">
                        {selection.step.thinking}
                      </pre>
                    </div>
                  )}

                  {selection.step.assistantText && (
                    <div>
                      <div className="mb-1.5 text-xs font-medium text-[var(--ink-secondary)]">
                        助手输出 (Assistant)
                      </div>
                      <pre className="max-h-72 overflow-auto rounded-md border border-[var(--border-line)] bg-[var(--surface-card)] p-3 text-xs leading-relaxed whitespace-pre-wrap text-[var(--ink-primary)]">
                        {selection.step.assistantText}
                      </pre>
                    </div>
                  )}

                  {selection.step.toolCalls.length > 0 && (
                    <div>
                      <div className="mb-1.5 text-xs font-medium text-[var(--ink-secondary)]">
                        本步发起的工具调用 ({selection.step.toolCalls.length})
                      </div>
                      <div className="space-y-1.5">
                        {selection.step.toolCalls.map((tc) => (
                          <button
                            key={tc.callId}
                            type="button"
                            onClick={() =>
                              setSelection({ kind: "tool", step: selection.step, tool: tc })
                            }
                            className="flex w-full items-center justify-between rounded-md border border-[var(--border-line)] bg-[var(--surface-page)] px-3 py-2 text-left text-xs hover:border-[var(--border-strong)]"
                          >
                            <span className="font-mono-tabular truncate">
                              <strong>{tc.toolName}</strong> — {tc.summary}
                            </span>
                            <span className="font-mono-tabular ml-2 shrink-0 text-[11px] text-[var(--ink-muted)]">
                              {formatMs(tc.durationMs)}
                            </span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
