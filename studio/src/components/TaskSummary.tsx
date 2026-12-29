import {
  AlertCircle,
  ChevronRight,
  FileText,
  History,
  ShieldCheck,
  ClipboardCheck,
  FolderOpen,
} from "lucide-react";
import { Button } from "@/components/base/buttons/button";
import { Chip } from "@/components/base/badges/chip";
import type { RunOverview, TargetDetail, GlobalFindingItem, FindingReviewRecord } from "../../shared/types";
import type { Tab } from "../workspace";
import { fmtDateTime, fmtDuration, fmtBytes } from "../api";
import { taskState, taskResult, releaseLabels, reportedScope, stopLabels } from "../missionStatus";
import { useScrollMemory } from "../restore";
import { ActivityPreview } from "./MissionActivity";

export function TaskSummary({
  detail,
  run,
  findings,
  reviews,
  open,
  evidence,
}: {
  detail: TargetDetail;
  run?: RunOverview;
  findings: GlobalFindingItem[];
  reviews: Record<string, FindingReviewRecord>;
  open: (tab: Tab) => void;
  evidence: boolean;
}) {
  const { summary: t, missionResult: result } = detail;
  const scroll = useScrollMemory(`task:${detail.runId}:${t.unique_code}:${evidence}`);
  const scope = reportedScope(detail.nativeReport);
  const reviewed = findings
    .flatMap((f) => (reviews[f.id] ? [{ finding: f, review: reviews[f.id] }] : []))
    .sort((a, b) => b.review.updatedAt - a.review.updatedAt);
  const pending = findings.filter((f) => !reviews[f.id] || reviews[f.id].status === "pending").length;
  const stop = run?.terminationReason ?? result?.terminationReason;
  const release = run?.releaseStatus ?? result?.releaseStatus;
  const state = run ? taskState(run) : "unknown";
  const abnormal =
    state === "error" || state === "interrupted" || state === "partial" || state === "cancelled";
  const observed = result?.verifiedFindings ?? [];
  const leads = result?.unverifiedLeads ?? [];
  if (evidence)
    return (
      <div ref={scroll} className="min-h-0 flex-1 overflow-auto p-4 md:p-7">
        <div className="mx-auto max-w-4xl space-y-4">
          <h2 className="text-title-2-semibold">证据与来源</h2>
          <p className="text-sm text-text-secondary">
            下列路径来自任务报告。文件索引仅用于核对来源，不改变验证结论。
          </p>
          {!observed.length && (
            <p className="panel-box p-6 text-sm text-text-secondary">当前记录没有已验证发现的证据引用。</p>
          )}
          {observed.map((f) => {
            const entry = detail.artifacts.find((a) => a.relPath === f.evidencePath);
            return (
              <article key={f.id} className="panel-box space-y-3 p-5">
                <h3 className="text-body-semibold">{f.title}</h3>
                <p className="whitespace-pre-wrap break-words text-sm">{f.summary}</p>
                <div className="flex min-w-0 items-start gap-2 rounded-xl bg-background-secondary-default p-3 text-sm">
                  <FolderOpen size={16} className="mt-0.5 shrink-0" />
                  <code className="break-all">{f.evidencePath || "未记录文件路径"}</code>
                </div>
                <div className="flex flex-wrap gap-3 text-xs text-text-secondary">
                  {f.source && <span>来源 · {f.source}</span>}
                  {f.ts && <span>{fmtDateTime(f.ts)}</span>}
                  {entry && (
                    <span>
                      {fmtBytes(entry.sizeBytes)} · {fmtDateTime(entry.mtimeMs)}
                    </span>
                  )}
                </div>
              </article>
            );
          })}
          <Button variant="secondary" size="small" leadingIcon={History} onClick={() => open("trajectory")}>
            查看执行记录
          </Button>
        </div>
      </div>
    );
  return (
    <div ref={scroll} className="min-h-0 flex-1 overflow-auto bg-background-secondary-default p-4 md:p-7">
      <div className="mx-auto max-w-5xl space-y-4">
        {(abnormal || release === "failed") && (
          <section
            className="flex items-start gap-3 rounded-xl border border-separator-border bg-background-primary-default p-4"
            role="status"
          >
            <AlertCircle className="mt-0.5 shrink-0 text-status-rose-text" size={18} />
            <div className="space-y-1 text-sm">
              {abnormal && (
                <p>
                  {state === "partial"
                    ? "时间预算已耗尽"
                    : state === "cancelled"
                      ? "任务已取消"
                      : state === "error"
                        ? "执行发生异常"
                        : "执行已中断"}
                  ，本次记录仅覆盖已完成的部分。
                </p>
              )}
              {release === "failed" && <p>资源释放未确认，请核对运行记录。</p>}
              <button
                className="studio-link"
                onClick={() => open(t.mode === "mission" ? "activity" : "trajectory")}
              >
                查看异常记录
                <ChevronRight size={14} />
              </button>
            </div>
          </section>
        )}
        <section className="panel-box space-y-4 p-5">
          <h2 className="text-title-3-semibold">任务目标</h2>
          <p className="whitespace-pre-wrap break-words text-sm leading-7">{result?.goal || t.name}</p>
          <dl className="grid grid-cols-2 gap-4 border-t border-separator-border pt-4 text-sm lg:grid-cols-4">
            {[
              [
                "耗时",
                run?.awaitingResult && !t.elapsed_sec
                  ? "未记录"
                  : fmtDuration(result?.elapsedSec ?? t.elapsed_sec),
              ],
              ["停止原因", stop ? (stopLabels[stop] ?? stop) : state === "running" ? "执行中" : "未记录"],
              ["资源释放", release ? (releaseLabels[release] ?? release) : "未记录"],
              ["最近更新", fmtDateTime(run?.updatedAt ?? t.updated_at)],
            ].map(([label, value]) => (
              <div key={label}>
                <dt className="mb-1 text-xs text-text-secondary">{label}</dt>
                <dd className="break-words font-medium">{value}</dd>
              </div>
            ))}
          </dl>
          <div className="flex flex-wrap items-center gap-2">
            {run?.hasReport && (
              <Button size="small" leadingIcon={FileText} onClick={() => open("report")}>
                阅读报告
              </Button>
            )}
            <Button variant="secondary" size="small" leadingIcon={History} onClick={() => open("trajectory")}>
              执行记录
            </Button>
            {t.mode === "mission" && (
              <Button
                size="small"
                variant="secondary"
                leadingIcon={ClipboardCheck}
                onClick={() => open("findings")}
              >
                {pending ? `${pending} 项待复核` : "查看发现"}
              </Button>
            )}
          </div>
        </section>
        {t.mode === "mission" && (
          <>
            <ActivityPreview detail={detail} run={run} open={() => open("activity")} />
            <div className="grid gap-4 lg:grid-cols-2">
              <section className="panel-box min-w-0 space-y-3 p-5">
                <h2 className="text-body-semibold">评估结果</h2>
                <p className="text-sm text-text-secondary">
                  {run?.missionOutcome === "completed_no_findings" && !abnormal
                    ? "本次未形成已验证发现。这不表示所有范围均已覆盖。"
                    : run
                      ? taskResult(run)
                      : "暂无评估结论"}
                </p>
                <button className="project-row" onClick={() => open("evidence")}>
                  <FileText size={16} />
                  <span className="flex-1">已验证发现</span>
                  {t.verified_findings ?? observed.length}
                  <ChevronRight size={14} />
                </button>
                {leads.length > 0 ? (
                  <details>
                    <summary className="cursor-pointer text-sm text-text-secondary">
                      待核实线索 · {leads.length}
                    </summary>
                    {leads.map((l, i) => (
                      <div className="mt-3 break-words text-sm" key={i}>
                        <strong>{l.title}</strong>
                        <p className="mt-1 text-text-secondary">{l.detail}</p>
                      </div>
                    ))}
                  </details>
                ) : (
                  <p className="px-2 text-sm text-text-secondary">待核实线索 · {t.unverified_leads ?? 0}</p>
                )}
              </section>
              <section className="panel-box min-w-0 space-y-3 p-5">
                <h2 className="flex items-center gap-2 text-body-semibold">
                  <ShieldCheck size={17} />
                  授权范围{" "}
                  <Chip variant="caption" color="soft">
                    报告记录
                  </Chip>
                </h2>
                {scope.length ? (
                  scope.map(({ label, value }) => (
                    <div key={label} className="text-sm">
                      <p className="text-xs text-text-tertiary">{label}</p>
                      <p className="mt-1 break-all">{value}</p>
                    </div>
                  ))
                ) : (
                  <p className="text-sm text-text-secondary">
                    当前记录没有可展示的明确授权范围，不能从资产推断授权。
                  </p>
                )}
              </section>
            </div>
            <section className="panel-box p-5">
              <h2 className="mb-3 text-body-semibold">人工复核</h2>
              {!reviewed.length && <p className="text-sm text-text-secondary">尚无人工复核记录。</p>}
              {reviewed.map(({ finding: f, review: v }) => (
                <article key={f.id} className="space-y-2 border-t border-separator-border py-3 text-sm">
                  <div className="flex flex-wrap items-center gap-3">
                    <strong className="mr-auto">{f.title}</strong>
                    <Chip variant="caption" color={v.status === "confirmed" ? "lime" : "soft"}>
                      {v.status === "confirmed" ? "已确认" : v.status === "dismissed" ? "已驳回" : "待复核"}
                    </Chip>
                    <span className="text-xs text-text-secondary">{fmtDateTime(v.updatedAt)}</span>
                  </div>
                  {v.note && <p className="whitespace-pre-wrap break-words text-text-secondary">{v.note}</p>}
                </article>
              ))}
            </section>
          </>
        )}
        <p className="break-all text-xs text-text-tertiary">
          运行编号 · {detail.runId}　任务编号 · {t.unique_code}
        </p>
      </div>
    </div>
  );
}
