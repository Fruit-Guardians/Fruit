import { useState } from "react";
import {
  Activity,
  AlertCircle,
  ArrowRight,
  ChevronDown,
  Clock3,
  Clipboard,
  FileClock,
  WifiOff,
} from "lucide-react";
import { Button } from "@/components/base/buttons/button";
import { Chip } from "@/components/base/badges/chip";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "@/components/base/segmented-control/segmented-control";
import { toast } from "@/components/base/toast/toast";
import type { MissionEvent, MissionEventType, RunOverview, TargetDetail } from "../../shared/types";
import { fmtDuration } from "../api";
import { releaseLabels, stopLabels, taskState, states } from "../missionStatus";
import { useScrollMemory, useTabState } from "../restore";
import type { Tab } from "../workspace";

const labels: Record<MissionEventType, string> = {
  start: "执行开始",
  end: "执行结束",
  cleanup: "资源清理异常",
  guard: "运行保护触发",
  summary: "阶段总结",
  fallback: "总结回退",
  reset: "上下文重置",
  worker: "执行进程异常",
  error: "执行错误",
  warning: "运行警告",
  finding: "结果已记录",
  info: "运行记录",
};
const colors = { error: "rose", warning: "yellow", info: "soft" } as const;
const severity = { error: "错误", warning: "提醒", info: "记录" };
const time = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

function eventLabel(e: MissionEvent) {
  return [
    labels[e.type],
    e.stop && stopLabels[e.stop],
    e.release && releaseLabels[e.release],
    e.elapsed !== undefined && fmtDuration(e.elapsed),
  ]
    .filter(Boolean)
    .join(" · ");
}

function diagnosis(run: RunOverview | undefined, detail: TargetDetail) {
  const notes: string[] = [];
  const state = run ? taskState(run) : "unknown";
  const events = detail.activity?.events ?? [];
  const last = events.at(-1);
  const end = events.findLast((e) => e.type === "end");
  if (
    run?.releaseStatus === "failed" ||
    end?.release === "failed" ||
    events.some((e) => e.type === "cleanup")
  )
    notes.push("记录中有资源释放异常。核对结束事件和资源状态，确认是否已清理。");
  if (state === "awaiting")
    notes.push(
      last?.type === "end"
        ? "已有结束事件，但缺少最终结果文件。"
        : "已记录任务启动，尚未收到最终结果。仅凭开始记录无法确认进程仍在运行。",
    );
  if (state === "interrupted") notes.push("任务中断，已生成的结果可能不完整。");
  else if (state === "partial") notes.push("时间预算耗尽。报告仅覆盖实际完成的部分。");
  else if (state === "cancelled") notes.push("任务已取消。取消和执行失败分开统计。");
  else if (state === "error")
    notes.push(
      events.some((e) => e.type === "worker")
        ? "检测到执行进程错误，查看下方对应时间点。"
        : "任务以异常结束，现有记录不足以确定根因。",
    );
  if (end?.stop && run?.terminationReason && end.stop !== run.terminationReason)
    notes.push("结束事件与结果文件中的停止原因不一致，请核对原始记录。");
  if (detail.telemetry.errorRequests > 0)
    notes.push(`模型请求中有 ${detail.telemetry.errorRequests} 次失败。请求失败并不代表整项任务失败。`);
  return notes;
}

export function ActivityPreview({
  detail,
  run,
  open,
}: {
  detail: TargetDetail;
  run?: RunOverview;
  open: () => void;
}) {
  const events = detail.activity?.events ?? [];
  const last = events.at(-1);
  const notes = diagnosis(run, detail);
  return (
    <section className="panel-box px-5 py-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-body-semibold">
          <Activity size={16} className="text-accent-500" />
          运行动态
        </h2>
        <button className="studio-link" onClick={open}>
          查看时间线
          <ArrowRight size={14} />
        </button>
      </div>
      <p className="mt-2 text-sm text-text-secondary">
        {last ? `${time.format(last.ts)} · ${eventLabel(last)}` : "暂时没有可用的任务事件"}
      </p>
      {notes[0] && <p className="mt-2 text-sm text-text-primary">{notes[0]}</p>}
    </section>
  );
}

export function MissionActivityView({
  detail,
  run,
  open,
  connection,
}: {
  detail: TargetDetail;
  run?: RunOverview;
  open: (t: Tab) => void;
  connection: string;
}) {
  const { activity, telemetry } = detail;
  const slot = `activity:${detail.runId}:${detail.summary.unique_code}`;
  const [mode, choose] = useTabState(slot + ":filter", "all");
  const [count, show] = useState(30);
  const scroll = useScrollMemory(slot);
  const events = activity?.events ?? [];
  const errors = events.filter((e) => e.severity === "error");
  const warnings = events.filter((e) => e.severity === "warning");
  const list = mode === "errors" ? errors : mode === "warnings" ? warnings : events;
  const notes = diagnosis(run, detail);
  const state = states[run ? taskState(run) : "unknown"];
  const latest = events.at(-1);
  async function copySummary() {
    const text = [
      `任务状态 · ${state.label}`,
      `最近事件 · ${latest ? time.format(latest.ts) : "未记录"}`,
      `错误事件 ${errors.length}，提醒 ${warnings.length}`,
      ...notes,
      ...errors
        .slice(-5)
        .map((e) => `${new Date(e.ts).toISOString()} ${eventLabel(e)} (events.jsonl +${e.offset})`),
    ].join("\n");
    try {
      await navigator.clipboard.writeText(text);
      toast.success("已复制诊断摘要，不含日志正文");
    } catch {
      toast.error("无法访问剪贴板");
    }
  }
  return (
    <div ref={scroll} className="min-h-0 flex-1 overflow-auto bg-background-secondary-default p-4 md:p-7">
      <div className="mx-auto max-w-5xl space-y-4">
        <section className="panel-box space-y-4 p-5">
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="text-title-3-semibold">运行检查</h2>
            <Chip color={state.chip} variant="caption">
              {state.label}
            </Chip>
            <Button
              size="xs"
              variant="secondary"
              className="ml-auto"
              leadingIcon={Clipboard}
              onClick={copySummary}
            >
              复制诊断摘要
            </Button>
          </div>
          <div className="grid grid-cols-2 gap-4 border-y border-separator-border py-4 text-xs text-text-secondary sm:grid-cols-4">
            {(
              [
                ["最近事件", latest ? time.format(latest.ts) : "暂无"],
                ["错误事件", errors.length],
                ["失败请求 / 总请求", `${telemetry.errorRequests} / ${telemetry.totalRequests}`],
                ["重试请求", telemetry.retries],
              ] as const
            ).map(([key, value]) => (
              <div key={key}>
                {key}
                <div className="mt-1 text-sm font-medium tabular-nums text-text-primary">{value}</div>
              </div>
            ))}
          </div>
          {notes.map((note) => (
            <p key={note} className="flex gap-2 text-sm leading-6">
              <AlertCircle size={16} className="mt-1 shrink-0 text-text-secondary" />
              {note}
            </p>
          ))}
          <div className="flex flex-wrap gap-2">
            <Button
              size="small"
              variant="secondary"
              leadingIcon={FileClock}
              onClick={() => open("trajectory")}
            >
              执行记录
            </Button>
            <Button size="small" variant="secondary" leadingIcon={Activity} onClick={() => open("telemetry")}>
              请求与用量
            </Button>
          </div>
        </section>
        <section className="panel-box p-4 md:p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="flex items-center gap-2 text-body-semibold">
              <Clock3 size={16} />
              时间线
            </h2>
            <SegmentedControl
              aria-label="按事件等级筛选"
              selectedKeys={[mode]}
              onSelectionChange={(keys) => {
                choose(String([...keys][0]));
                show(30);
              }}
            >
              <SegmentedControlItem id="all">全部 {events.length}</SegmentedControlItem>
              <SegmentedControlItem id="errors">错误 {errors.length}</SegmentedControlItem>
              <SegmentedControlItem id="warnings">提醒 {warnings.length}</SegmentedControlItem>
            </SegmentedControl>
          </div>
          <p className="my-3 flex flex-wrap items-center gap-2 text-xs leading-5 text-text-secondary">
            {connection === "重连中" && <WifiOff size={14} />}
            {connection} · 按写入顺序倒序排列
            {activity?.truncated ? " · 仅统计最近记录（最多 400 条 / 512 KiB）" : ""}
            {activity?.invalid ? ` · 已跳过 ${activity.invalid} 条格式异常的记录` : ""}
          </p>
          {!list.length && (
            <p className="px-3 py-8 text-center text-sm text-text-secondary">
              {events.length ? "没有符合筛选条件的事件" : "暂无事件。未记录的阶段不会根据耗时推测。"}
            </p>
          )}
          {list
            .slice(-count)
            .reverse()
            .map((e) => (
              <details key={`${e.ts}:${e.offset}`} className="group border-t border-separator-border text-sm">
                <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 py-3.5 marker:hidden">
                  <time className="text-xs tabular-nums text-text-tertiary sm:w-28">{time.format(e.ts)}</time>
                  <Chip variant="caption" color={colors[e.severity]}>
                    {severity[e.severity]}
                  </Chip>
                  <span className="min-w-0 flex-1 basis-40">{eventLabel(e)}</span>
                  <ChevronDown size={14} className="text-text-tertiary group-open:rotate-180" />
                </summary>
                <div className="mb-3 space-y-1 rounded-xl bg-background-secondary-default p-3 text-xs leading-5 text-text-secondary">
                  <p>记录时间 · {new Date(e.ts).toISOString()}</p>
                  <p>来源 · events.jsonl，字节偏移 {e.offset}</p>
                  <p>仅展示事件分类和位置，未展开原始日志内容。</p>
                </div>
              </details>
            ))}
          {list.length > count && (
            <Button size="small" variant="secondary" onClick={() => show(count + 30)}>
              显示更早记录
            </Button>
          )}
        </section>
      </div>
    </div>
  );
}
