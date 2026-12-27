import { useTabState, useScrollMemory } from "../restore";
import { ChevronRight, FileText, FolderOpen, Plus } from "lucide-react";
import { Button } from "@/components/base/buttons/button";
import { Chip } from "@/components/base/badges/chip";
import { Counter } from "@/components/base/badges/counter";
import { SearchField } from "@/components/base/search-field/search-field";
import { Switch } from "@/components/base/switch/switch";
import type { RunOverview } from "../../shared/types";
import { fmtDateTime, formatMissionOutcome } from "../api";

export function TasksHubView({
  runs,
  reports,
  onNew,
  onOpen,
  onReport,
  onBench,
}: {
  runs: RunOverview[];
  reports: boolean;
  onNew: () => void;
  onOpen: (run: RunOverview) => void;
  onReport: (run: RunOverview) => void;
  onBench: () => void;
}) {
  const key = reports ? "reports" : "tasks";
  const [query, setQuery] = useTabState(key + ":query", "");
  const [running, setRunning] = useTabState(key + ":running", false);
  const scroll = useScrollMemory(key);
  const rows = runs.filter(
    (r) =>
      (!reports || r.hasReport) &&
      (!running || r.status === "running") &&
      `${r.title} ${r.runId} ${r.model} ${formatMissionOutcome(r.missionOutcome).label}`
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const Icon = reports ? FileText : FolderOpen;
  return (
    <div ref={scroll} className="flex-1 overflow-y-auto p-4 md:p-8">
      <div className="mx-auto max-w-5xl space-y-5">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="mr-auto flex items-center gap-2 text-title-2-semibold">
            {reports ? "报告中心" : "任务"} <Counter>{rows.length}</Counter>
          </h1>
          {!reports && (
            <Button leadingIcon={Plus} onClick={onNew}>
              新建任务
            </Button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-3 text-body-medium text-text-secondary">
          <SearchField
            size="small"
            placeholder="搜索名称、编号或结论"
            clearLabel="清除搜索"
            className="w-full sm:w-64"
            value={query}
            onChange={setQuery}
          />
          {!reports && (
            <Switch size="sm" isSelected={running} onChange={setRunning}>
              仅进行中
            </Switch>
          )}
          <button className="studio-link ml-auto" onClick={onBench}>
            查看评测批次 <ChevronRight size={14} />
          </button>
        </div>
        <section className="panel-box divide-y divide-separator-border">
          {!rows.length && (
            <div className="flex flex-col items-center gap-3 p-12 text-center text-sm text-text-secondary">
              <span className="grid size-12 place-items-center rounded-2xl border border-separator-border bg-background-primary-default text-accent-500 shadow-dropdown">
                <Icon size={23} />
              </span>
              {query || running ? (
                <>
                  没有匹配的记录
                  <Button
                    variant="secondary"
                    size="small"
                    onClick={() => {
                      setQuery("");
                      setRunning(false);
                    }}
                  >
                    清除筛选
                  </Button>
                </>
              ) : reports ? (
                "还没有任务报告。生成后可在这里阅读和下载。"
              ) : (
                "还没有日常任务。评测记录保留在开发者区域。"
              )}
            </div>
          )}
          {rows.map((r) => (
            <div key={r.runId} className="flex items-center gap-3 p-4">
              <button
                className="flex min-w-0 flex-1 items-center gap-3 text-left"
                onClick={() => (reports ? onReport(r) : onOpen(r))}
              >
                <Icon size={18} className="hidden shrink-0 text-text-tertiary sm:block" />
                <span className="min-w-0 flex-1">
                  <strong className="block truncate text-sm font-medium">{r.title || r.runId}</strong>
                  <span className="mt-1 block truncate text-xs text-text-tertiary">
                    {fmtDateTime(r.updatedAt)} · {r.runId}
                  </span>
                </span>
                <Chip
                  variant="caption"
                  color={
                    r.status === "running"
                      ? "blue"
                      : r.status === "interrupted"
                        ? "yellow"
                        : formatMissionOutcome(r.missionOutcome).chip
                  }
                >
                  {r.status === "running"
                    ? "进行中"
                    : r.status === "interrupted"
                      ? "已中断"
                      : formatMissionOutcome(r.missionOutcome).label}
                </Chip>
                {(r.verifiedFindings ?? 0) > 0 && (
                  <span className="hidden text-xs md:block">{r.verifiedFindings} 项发现</span>
                )}
                <ChevronRight size={16} />
              </button>
              {!reports && r.hasReport && (
                <button className="studio-link" onClick={() => onReport(r)}>
                  报告
                </button>
              )}
            </div>
          ))}
        </section>
      </div>
    </div>
  );
}
