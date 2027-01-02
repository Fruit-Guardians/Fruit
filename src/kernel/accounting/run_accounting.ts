/** 仅供展示的目录对账。身份不足时只报告数量差，不补造终态、时长或图谱结论。 */
import fs from "node:fs";
import path from "node:path";
import { replay } from "../../../src/vendor/pinwhy-core/lib/core.js";
import type { RunEventRecord, RunSummaryMeta } from "../observability/report.js";

interface Balance {
  run?: string;
  open: number;
  ambiguous: boolean;
  seen: boolean;
}

interface CachedGraphTaskCounts {
  mtimeMs: number;
  size: number;
  done: number;
  active: number;
  unreadable: boolean;
}

/** 按 (.pinwhy/events.jsonl, mtimeMs, size) 缓存协作任务只读回放计数，避免长批次每题完结 O(N²) 重放历史全部图谱 */
const graphTaskCache = new Map<string, CachedGraphTaskCounts>();

function readGraphCollabTaskCounts(dir: string): { done: number; active: number; unreadable: boolean; exists: boolean } {
  const graphDir = path.join(dir, ".pinwhy");
  try {
    const stat = fs.lstatSync(graphDir, { throwIfNoEntry: false });
    if (!stat) return { done: 0, active: 0, unreadable: false, exists: false };
    const eventsFile = path.join(graphDir, "events.jsonl");
    const evStat = fs.lstatSync(eventsFile);
    if (!stat.isDirectory() || !evStat.isFile()) {
      return { done: 0, active: 0, unreadable: true, exists: true };
    }
    const cached = graphTaskCache.get(eventsFile);
    if (cached && cached.mtimeMs === evStat.mtimeMs && cached.size === evStat.size) {
      return { done: cached.done, active: cached.active, unreadable: cached.unreadable, exists: true };
    }
    const graph = replay(dir);
    if (Object.values(graph.integrity).some((n) => Number(n) > 0)) {
      const entry = { mtimeMs: evStat.mtimeMs, size: evStat.size, done: 0, active: 0, unreadable: true };
      graphTaskCache.set(eventsFile, entry);
      return { done: 0, active: 0, unreadable: true, exists: true };
    }
    let done = 0;
    let active = 0;
    for (const node of Object.values(graph.nodes)) {
      if (node.type !== "intent" || node.collabTask !== true) continue;
      if (node.status === "done") done += 1;
      if (node.status === "active") active += 1;
    }
    graphTaskCache.set(eventsFile, { mtimeMs: evStat.mtimeMs, size: evStat.size, done, active, unreadable: false });
    if (graphTaskCache.size > 1000) {
      const oldest = graphTaskCache.keys().next().value;
      if (oldest) graphTaskCache.delete(oldest);
    }
    return { done, active, unreadable: false, exists: true };
  } catch {
    return { done: 0, active: 0, unreadable: true, exists: true };
  }
}

export class RunAccounting {
  private readonly balances = new Map<string, Balance>();
  private readonly endedRuns = new Set<string>();
  private readonly codes = new Set<string>();
  private readonly teamEnded = new Set<string>();
  private readonly solved = new Set<string>();
  private readonly totals = {
    starts: 0, ends: 0, unmatchedEnds: 0, duplicateEvents: 0, lastEventMs: 0,
    leadInterruptions: 0, settleTimeouts: 0, leadConcludeOk: 0, releaseFailures: 0,
  };

  observe(ev: RunEventRecord): void {
    const t = this.totals;
    if (Number.isFinite(ev.ts) && ev.ts > t.lastEventMs && ev.ts <= 8.64e15) t.lastEventMs = ev.ts;
    const d = ev.data ?? {};
    const run = typeof d.run_id === "string" && d.run_id ? d.run_id : undefined;
    if (ev.kind === "run_end" && run && (d.status === "completed" || d.status === "interrupted")) {
      this.endedRuns.add(run);
    }
    if (ev.kind === "team" && typeof d.exit_reason === "string") this.teamEnded.add(ev.scope);
    if (ev.kind === "attempt_start") this.teamEnded.delete(ev.scope);
    if (ev.kind === "team" && d.action === "lead_interrupted") {
      t.leadInterruptions++;
      if (d.cause === "settle_timeout") t.settleTimeouts++;
    } else if (!ev.kind && ev.level === "WARN" && typeof ev.message === "string" &&
        /^\[TEAM\] Lead (s\d+-p\d+-lead(?:-\d+)?) turn interrupted: Worker \1 timed out waiting for agent_settled \(\d+ms\)$/.test(ev.message)) {
      // 兼容历史 L0 固定格式；不从模型、工具正文或总耗时推测原因。
      t.leadInterruptions++;
      t.settleTimeouts++;
    }
    if (ev.kind === "conclude" && d.outcome === "ok" &&
        typeof d.trigger === "string" && d.trigger.startsWith("team_lead_")) t.leadConcludeOk++;
    if (ev.kind !== "attempt_start" && ev.kind !== "attempt_end") return;
    if (typeof ev.scope !== "string" || !ev.scope) return;
    this.codes.add(ev.scope);
    const id = typeof d.attempt_id === "string" && d.attempt_id ? d.attempt_id : undefined;
    // 无完整身份的旧记录按组计算净差，不把后一次重试的结束指定给某一次开始。
    const key = JSON.stringify([ev.scope, d.pass ?? 1, run, id]);
    const b = this.balances.get(key) ?? { run, open: 0, ambiguous: false, seen: false };
    this.balances.set(key, b);
    if (ev.kind === "attempt_start") {
      t.starts++;
      if (run && id && b.seen) { t.duplicateEvents++; return; }
      if (b.open) b.ambiguous = true;
      b.open++;
      b.seen = true;
    } else {
      t.ends++;
      if (b.open) b.open--;
      else if (run && id && b.seen) t.duplicateEvents++;
      else t.unmatchedEnds++;
      if (d.release_status === "failed") t.releaseFailures++;
      if (typeof d.expected === "number" && d.expected > 0 &&
          typeof d.accepted === "number" && d.accepted >= d.expected) this.solved.add(ev.scope);
    }
  }

  finish(root: string, meta: RunSummaryMeta) {
    const result = {
      ...this.totals, eventChallenges: this.codes.size, unmatchedStarts: 0,
      inProgress: 0, missingEnds: 0, uncertain: 0, ambiguousGroups: 0,
      activeTasks: 0, activeOnSolved: 0, activeOnEnded: 0, doneTasks: 0, unreadableGraphs: 0,
    };
    for (const b of this.balances.values()) {
      if (b.ambiguous) result.ambiguousGroups++;
      result.unmatchedStarts += b.open;
      if (b.run && this.endedRuns.has(b.run)) result.missingEnds += b.open;
      else if (b.run && b.run === meta.currentRunId && meta.status === "running") result.inProgress += b.open;
      else result.uncertain += b.open;
    }
    // 只走真实子目录；事件中的 scope 不能决定文件路径。Pinwhy 只读回放，绝不替成员改状态。
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || !this.codes.has(entry.name)) continue;
        const dir = path.join(root, entry.name);
        const counts = readGraphCollabTaskCounts(dir);
        if (!counts.exists) continue;
        if (counts.unreadable) {
          result.unreadableGraphs++;
          continue;
        }
        result.doneTasks += counts.done;
        result.activeTasks += counts.active;
        if (counts.active > 0) {
          if (this.teamEnded.has(entry.name)) result.activeOnEnded += counts.active;
          if (this.solved.has(entry.name)) result.activeOnSolved += counts.active;
        }
      }
    } catch { result.unreadableGraphs++; }
    return result;
  }
}

export function accountingMarkdown(a: ReturnType<RunAccounting["finish"]>): string[] {
  const cutoff = a.lastEventMs ? new Date(a.lastEventMs).toISOString() : "未知";
  return [
    "### 目录对账（不改变验收结果）",
    `- 事件覆盖 ${a.eventChallenges} 题，最后事件 ${cutoff}。Attempt 开始 / 结束：${a.starts} / ${a.ends}。`,
    `- 未配对开始 ${a.unmatchedStarts}（进行中 ${a.inProgress}，已退出缺终态 ${a.missingEnds}，待核对 ${a.uncertain}）；无开始的结束 ${a.unmatchedEnds}，重复 ${a.duplicateEvents}，旧记录身份歧义 ${a.ambiguousGroups} 组。`,
    `- Lead 中断 ${a.leadInterruptions}（其中等待超时 ${a.settleTimeouts}）；Lead 总结成功 ${a.leadConcludeOk}；释放失败 ${a.releaseFailures}。各项独立计数。`,
    `- 协作任务 done ${a.doneTasks}，active ${a.activeTasks}（已验收题目下未结算 ${a.activeOnSolved}，末次团队已结束的题目下未结算 ${a.activeOnEnded}，两者可重叠）；不可核对图谱 ${a.unreadableGraphs}。active 不代表进程存活。`,
    "",
  ];
}
