import { useMemo } from "react";
import { useTabState, useScrollMemory } from "../restore";
import {
  Activity,
  CheckCircle2,
  ChevronRight,
  ClipboardCheck,
  FileText,
  FolderKanban,
  Layers3,
  AlertCircle,
  Plus,
  Clock3,
  ArrowUpRight,
} from "lucide-react";
import { Button } from "@/components/base/buttons/button";
import { Chip } from "@/components/base/badges/chip";
import { Counter } from "@/components/base/badges/counter";
import { SearchField } from "@/components/base/search-field/search-field";
import { Select, SelectItem } from "@/components/base/select/select";
import type { RunOverview } from "../../shared/types";
import type { Project } from "../../shared/projects";
import { fmtDateTime, fmtDuration } from "../api";
import { states, taskState, taskResult, type TaskState } from "../missionStatus";

type Filter = "all" | TaskState | "review" | "attention";
const metrics = [
  { key: "running", icon: Activity, title: "进行中", color: "blue" },
  { key: "review", icon: ClipboardCheck, title: "待人工复核", color: "amber" },
  { key: "completed", icon: CheckCircle2, title: "已完成", color: "teal" },
  { key: "attention", icon: AlertCircle, title: "异常或中断", color: "rose" },
] as const;
const options = {
  all: "全部状态",
  review: "待人工复核",
  attention: "异常或中断",
  ...Object.fromEntries(Object.entries(states).map(([key, value]) => [key, value.label])),
};

export function TasksHubView({
  runs,
  projects,
  pending,
  reports,
  onNew,
  onOpen,
  onReport,
  onBench,
  onReview,
  onActivity,
  checkFailed,
}: {
  checkFailed: boolean;
  onActivity: (run: RunOverview) => void;
  runs: RunOverview[];
  projects: Project[];
  pending: Map<string, number>;
  reports: boolean;
  onNew: () => void;
  onOpen: (run: RunOverview) => void;
  onReport: (run: RunOverview) => void;
  onBench: () => void;
  onReview: (run: RunOverview) => void;
}) {
  const key = reports ? "reports" : "tasks";
  const [query, setQuery] = useTabState(key + ":query", "");
  const [filter, setFilter] = useTabState<Filter>(key + ":state", "all");
  const [project, setProject] = useTabState(key + ":project", "all");
  const scroll = useScrollMemory(key);
  const links = useMemo(() => {
    const map = new Map<string, Project[]>();
    for (const p of projects)
      for (const id of p.runs) {
        const linked = map.get(id);
        if (linked) linked.push(p);
        else map.set(id, [p]);
      }
    return map;
  }, [projects]);
  const source = reports ? runs.filter((r) => r.hasReport) : runs;
  const phrase = query.trim().toLowerCase();
  const visible = source.filter((r) => {
    const owners = links.get(r.runId) ?? [];
    if (project === "none" ? owners.length : project !== "all" && !owners.some((p) => p.id === project))
      return false;
    return (
      !phrase ||
      [
        r.title,
        r.runId,
        r.model,
        taskResult(r),
        states[taskState(r)].label,
        ...owners.map((p) => p.name),
      ].some((s) => s?.toLowerCase().includes(phrase))
    );
  });
  function matches(r: RunOverview, scope: Filter) {
    const state = taskState(r);
    if (scope === "attention")
      return state === "interrupted" || state === "error" || r.releaseStatus === "failed";
    if (scope === "review") return pending.has(r.runId);
    return scope === "all" || state === scope;
  }
  const rows = visible.filter((r) => matches(r, filter));
  function clear() {
    setQuery("");
    setFilter("all");
    setProject("all");
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto" ref={scroll}>
      <div className="mx-auto max-w-[1300px] space-y-6 px-4 py-6 md:px-7 md:py-8 xl:px-10">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1.5">
            <h1 className="flex items-center gap-2 text-title-1-semibold tracking-tight">
              {reports ? "报告中心" : "任务中心"}
              <Counter>{source.length}</Counter>
            </h1>
            <p className="text-sm text-text-secondary">
              {reports
                ? "查看已生成的任务报告，追溯对应的执行记录。"
                : source.length
                  ? "按任务查看执行状态、待复核结果与报告。"
                  : "从一项任务开始，跟踪进度和交付结果。"}
            </p>
          </div>
          {checkFailed && (
            <span role="status" className="text-xs text-status-rose-text">
              自动更新暂时不可用，正在重连
            </span>
          )}
          {!reports && (
            <Button className="min-[900px]:hidden" leadingIcon={Plus} onClick={onNew}>
              新建任务
            </Button>
          )}
        </div>
        {!reports && source.length > 0 && (
          <section aria-label="按任务筛选" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {metrics.map(({ key: scope, icon: Icon, color, title }) => (
              <button
                key={scope}
                data-hue={color}
                aria-pressed={filter === scope}
                onClick={() => setFilter(filter === scope ? "all" : scope)}
                className="task-metric"
              >
                <span className="flex items-center gap-2 text-sm font-medium text-text-secondary">
                  <Icon size={17} />
                  {title}
                </span>
                <span className="mt-3 flex items-end justify-between">
                  <strong className="text-2xl font-semibold tabular-nums">
                    {visible.filter((r) => matches(r, scope)).length}
                  </strong>
                  <ArrowUpRight size={15} />
                </span>
              </button>
            ))}
          </section>
        )}
        {!source.length ? (
          <section className="project-intro task-empty" data-hue="blue">
            <div className="project-folders" aria-hidden="true">
              <span data-hue="violet">
                <FolderKanban size={32} />
              </span>
              <span data-hue="blue">
                <ClipboardCheck size={36} />
              </span>
              <span data-hue="teal">
                <FileText size={32} />
              </span>
            </div>
            <h2 className="text-title-2-semibold">{reports ? "还没有任务报告" : "创建第一项任务"}</h2>
            <p className="max-w-md text-sm leading-6 text-text-secondary">
              {reports
                ? "报告生成后会自动出现在这里。"
                : "填写任务目标和授权范围。已有的评测批次保留在开发者区域。"}
            </p>
            {!reports && (
              <Button
                className="hidden min-[900px]:inline-flex"
                variant="secondary"
                leadingIcon={Plus}
                onClick={onNew}
              >
                新建任务
              </Button>
            )}
            <button className="studio-link" onClick={onBench}>
              查看评测批次
              <ChevronRight size={14} />
            </button>
          </section>
        ) : (
          <section className="panel-box overflow-hidden">
            <div className="flex flex-wrap items-center gap-2 p-4">
              <SearchField
                aria-label="搜索任务"
                className="w-full sm:mr-auto sm:w-64"
                size="small"
                placeholder="搜索任务、编号或项目"
                value={query}
                onChange={setQuery}
                clearLabel="清除搜索"
              />
              {projects.length > 0 && (
                <Select
                  size="sm"
                  variant="compact"
                  aria-label="按项目筛选"
                  className="w-[46%] sm:w-40"
                  selectedKey={project}
                  onSelectionChange={(v) => {
                    if (v) setProject(String(v));
                  }}
                >
                  <SelectItem id="all" textValue="全部项目">
                    全部项目
                  </SelectItem>
                  <SelectItem id="none" textValue="未关联项目">
                    未关联项目
                  </SelectItem>
                  {projects.map((p) => (
                    <SelectItem key={p.id} id={p.id} textValue={p.name}>
                      {p.name}
                    </SelectItem>
                  ))}
                </Select>
              )}
              <Select
                size="sm"
                variant="compact"
                aria-label="按状态筛选"
                className="w-[48%] sm:w-36"
                selectedKey={filter}
                onSelectionChange={(v) => {
                  if (v) setFilter(String(v) as Filter);
                }}
              >
                {Object.entries(options).map(([id, label]) => (
                  <SelectItem id={id} key={id} textValue={label}>
                    {label}
                  </SelectItem>
                ))}
              </Select>
            </div>
            {!reports && filter === "attention" && (
              <p className="px-4 pb-3 text-xs text-text-secondary">
                包含执行异常、执行中断以及资源释放未确认的任务。
              </p>
            )}
            {!rows.length ? (
              <div className="project-empty">
                <Layers3 size={24} />
                没有匹配的记录
                <Button size="small" variant="secondary" onClick={clear}>
                  清除筛选
                </Button>
              </div>
            ) : (
              <div className="divide-y divide-separator-border">
                <div
                  aria-hidden="true"
                  className="mission-grid hidden bg-background-secondary-default px-5 py-2.5 text-xs text-text-secondary lg:grid"
                >
                  <span>任务 / 项目</span>
                  <span>执行状态</span>
                  <span>结果与复核</span>
                  <span>耗时</span>
                  <span>更新时间</span>
                  <span>查看</span>
                </div>
                {rows.map((r) => {
                  const meta = states[taskState(r)];
                  const count = pending.get(r.runId);
                  const owners = links
                    .get(r.runId)
                    ?.map((p) => p.name)
                    .join("、");
                  return (
                    <div
                      key={r.runId}
                      className="mission-grid relative grid items-center gap-y-2 px-4 py-4 hover:bg-background-secondary-default lg:px-5"
                    >
                      <button
                        className="mission-title flex min-w-0 items-center gap-3 text-left"
                        title={r.title || r.runId}
                        onClick={() => (reports ? onReport(r) : onOpen(r))}
                      >
                        <span className="hidden rounded-xl border border-separator-border bg-background-primary-default p-2 text-text-secondary sm:block">
                          {reports ? <FileText size={16} /> : <FolderKanban size={16} />}
                        </span>
                        <span className="min-w-0 flex-1">
                          <strong className="block truncate text-sm font-medium">{r.title || r.runId}</strong>
                          <span className="mt-1 block truncate text-xs text-text-secondary">
                            {owners || r.runId}
                          </span>
                        </span>
                      </button>
                      <div className="justify-self-end lg:justify-self-start">
                        <Chip color={meta.chip} variant="caption">
                          {meta.label}
                        </Chip>
                      </div>
                      <div className="min-w-0 text-xs text-text-secondary">
                        {r.targetCode &&
                        (["error", "partial", "interrupted", "awaiting", "running"].includes(taskState(r)) ||
                          r.releaseStatus === "failed") ? (
                          <button
                            className="relative z-[1] block max-w-full truncate text-accent-500 hover:underline"
                            onClick={() => onActivity(r)}
                          >
                            {taskResult(r)}
                          </button>
                        ) : (
                          <span className="block truncate">{taskResult(r)}</span>
                        )}
                        {!!count && (
                          <button
                            className="relative z-[1] mt-1 font-medium text-accent-500 hover:underline"
                            onClick={() => onReview(r)}
                          >
                            {count} 项待复核
                          </button>
                        )}
                      </div>
                      <span className="flex items-center gap-1 justify-self-end text-xs tabular-nums text-text-secondary lg:justify-self-start">
                        <Clock3 className="lg:hidden" size={12} />
                        {r.awaitingResult && !r.wallElapsedSec ? "—" : fmtDuration(r.wallElapsedSec ?? 0)}
                      </span>
                      <span className="text-xs tabular-nums text-text-secondary">
                        {fmtDateTime(r.updatedAt)}
                      </span>
                      {r.hasReport ? (
                        <button
                          className="studio-link relative z-[1] justify-self-end lg:justify-self-start"
                          aria-label={`阅读报告 ${r.title || r.runId}`}
                          onClick={() => onReport(r)}
                        >
                          报告
                          <ArrowUpRight size={13} />
                        </button>
                      ) : (
                        <ChevronRight className="justify-self-end text-text-tertiary" size={15} />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}
        {!!source.length && (
          <footer className="flex flex-wrap items-center justify-between gap-3 text-xs text-text-secondary">
            <span>显示 {rows.length} 项 · 待复核按任务统计，可与执行状态重叠</span>
            <button className="studio-link" onClick={onBench}>
              查看评测批次
              <ChevronRight size={14} />
            </button>
          </footer>
        )}
      </div>
    </div>
  );
}
