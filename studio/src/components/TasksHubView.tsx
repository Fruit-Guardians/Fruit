import { useState } from "react";
import { ChevronRight, FileText, FolderOpen, Plus, Search } from "lucide-react";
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
  const [query, setQuery] = useState("");
  const [running, setRunning] = useState(false);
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
    <div className="flex-1 overflow-y-auto p-4 md:p-8">
      <div className="mx-auto max-w-5xl space-y-5">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="mr-auto text-2xl font-semibold">
            {reports ? "报告中心" : "任务"}{" "}
            <span className="text-base text-text-tertiary">{rows.length}</span>
          </h1>
          {!reports && (
            <button className="studio-action" onClick={onNew}>
              <Plus size={16} />
              新建任务
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-4 text-sm text-text-secondary">
          <label className="studio-action">
            <Search size={15} />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="min-w-0 max-w-full outline-none"
              placeholder="搜索名称、编号或结论"
            />
          </label>
          {!reports && (
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={running} onChange={(e) => setRunning(e.target.checked)} />
              仅进行中
            </label>
          )}
          <button className="studio-link ml-auto" onClick={onBench}>
            查看评测批次 <ChevronRight size={14} />
          </button>
        </div>
        <section className="panel-box divide-y divide-separator-border">
          {!rows.length && (
            <div className="flex flex-col items-center gap-3 p-12 text-center text-sm text-text-secondary">
              <Icon size={26} />
              {query || running
                ? "没有匹配的记录"
                : reports
                  ? "还没有任务报告。生成后可在这里阅读和下载。"
                  : "还没有日常任务。评测记录保留在开发者区域。"}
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
                <span className="shrink-0 text-xs text-text-secondary">
                  {r.status === "running"
                    ? "进行中"
                    : r.status === "interrupted"
                      ? "已中断"
                      : formatMissionOutcome(r.missionOutcome).label}
                </span>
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
