import type { RunOverview, FindingReviewRecord, GlobalFindingItem } from "../shared/types";

export const states = {
  running: { label: "进行中", chip: "blue" },
  awaiting: { label: "待确认", chip: "yellow" },
  completed: { label: "已完成", chip: "lime" },
  partial: { label: "部分完成", chip: "yellow" },
  cancelled: { label: "已取消", chip: "soft" },
  interrupted: { label: "已中断", chip: "yellow" },
  error: { label: "执行异常", chip: "rose" },
  unknown: { label: "状态未明", chip: "neutral" },
} as const;
export type TaskState = keyof typeof states;
export const stopLabels: Record<string, string> = {
  normal: "正常结束",
  objective_met: "目标已达成",
  converged: "已收敛",
  strategy_stop: "策略结束",
  budget_exhausted: "预算耗尽",
  max_waves: "达到轮次上限",
  cancelled: "已取消",
  error: "执行异常",
};
export const releaseLabels: Record<string, string> = {
  not_started: "未开始",
  releasing: "释放中",
  confirmed: "已确认释放",
  failed: "未确认释放",
};

// 历史记录可能没有 live_status。由明确的停止原因区分取消、中断与失败，不根据发现数量推断终态。
export function taskState(
  r: Pick<RunOverview, "status" | "missionOutcome" | "terminationReason" | "awaitingResult">,
): TaskState {
  if (r.terminationReason === "cancelled") return "cancelled";
  if (r.terminationReason === "error" || r.missionOutcome === "error") return "error";
  if (r.terminationReason === "budget_exhausted" || r.missionOutcome === "partial_budget_exhausted")
    return "partial";
  if (r.status === "interrupted") return "interrupted";
  if (r.status === "running") return "running";
  if (r.awaitingResult && !r.missionOutcome) return "awaiting";
  if (
    r.status === "completed" ||
    r.missionOutcome === "completed_with_findings" ||
    r.missionOutcome === "completed_no_findings"
  )
    return "completed";
  return "unknown";
}

export function taskResult(r: RunOverview) {
  if (r.releaseStatus === "failed") return "资源释放未确认";
  const state = taskState(r);
  if (state === "partial") return "预算耗尽";
  if (state === "error" || state === "interrupted") return "查看异常记录";
  if (state === "cancelled") return "任务已取消";
  if (state === "running") return "等待最终结果";
  if (state === "awaiting") return "尚未收到终态";
  if (r.verifiedFindings) return `${r.verifiedFindings} 项已验证`;
  if (r.missionOutcome === "completed_no_findings") return "无已验证发现";
  return r.hasReport ? "报告已生成" : "暂无评估结论";
}

export function reviewCounts(findings: GlobalFindingItem[], reviews: Record<string, FindingReviewRecord>) {
  const counts = new Map<string, number>();
  for (const f of findings) {
    const status = reviews[f.id]?.status;
    if (!status || status === "pending") counts.set(f.runId, (counts.get(f.runId) ?? 0) + 1);
  }
  return counts;
}

// 仅呈现原报告中明确标注的范围；未知模板不从观测资产反推权限。
export function reportedScope(report?: string) {
  const section = report?.split(/^## 2\. 显式授权范围（Authorization Scope）\s*$/m);
  if (section?.length !== 2) return [];
  const entries: { label: string; value: string }[] = [];
  for (const line of section[1].split(/^## /m, 1)[0].split(/\r?\n/)) {
    const match = line.match(
      /^- \*\*(授权目标|授权主机白名单|显式禁止名单|本地只读代码源)(?: \(`\w+`\))?\*\*: (.+)$/,
    );
    if (match) entries.push({ label: match[1], value: match[2].replaceAll("`", "") });
  }
  return entries;
}
