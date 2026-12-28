/**
 * Collab V2 共享 DAG 任务板（纯粹的 Pinwhy `intent` 单一事实源投影）：
 * - 零内存影子表：所有任务状态、负责人、依赖边（`blocked_by`）、`claimable` 开关、结果摘要与证据路径
 *   均直接持久化于 `.pinwhy/events.jsonl` 的原生 `intent` 节点；新建实例可 100% 还原当前完整任务板；
 * - 严格 DAG 约束：只要存在未 `done` 的前置依赖，对外状态恒为 `blocked`，且禁止被直接创建/流转为 `in_progress` 或 `done`；
 * - 严格 L0 权限边界：`clean` 成员禁入；仅 Lead 可 `create` / 改派 `owner` / 改 `claimable`；
 *   非 Lead 队友仅可更新自己名下（`owner === senderId`）的任务。
 */
import {
  addNode,
  patchNode,
  replay,
  type PinwhyNode,
} from "../../vendor/pinwhy-core/lib/core.js";
import type { ChallengeStateStore } from "./state_store.js";

export type CollabTaskStatus = "open" | "in_progress" | "blocked" | "done" | "abandoned";

export interface CollabTaskRecord {
  id: string;
  title: string;
  description: string;
  status: CollabTaskStatus;
  owner?: string;
  blocked_by: string[];
  claimable: boolean;
  result_summary?: string;
  evidence_paths?: string[];
  created_ts: number;
  updated_ts: number;
}

export interface CollabTaskRosterEntry {
  memberId: string;
  title: string;
  mode: "team" | "clean";
}

function readStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((x) => String(x).trim()).filter(Boolean);
}

function pinwhyStatusToRaw(status: unknown): "open" | "in_progress" | "done" | "abandoned" {
  if (status === "active") return "in_progress";
  if (status === "done") return "done";
  if (status === "dead") return "abandoned";
  return "open";
}

function rawStatusToPinwhy(status: "open" | "in_progress" | "done" | "abandoned"): "open" | "active" | "done" | "dead" {
  if (status === "in_progress") return "active";
  if (status === "done") return "done";
  if (status === "abandoned") return "dead";
  return "open";
}

/**
 * 共享 DAG 任务板（零影子状态，完全投影自 Pinwhy `.pinwhy/events.jsonl`）：
 * 每次读取直接从 Pinwhy 持久化事件日志回放 `collabTask === true` 的 `intent` 节点，
 * 每次变更直接通过 `addNode` / `patchNode` 原子落盘，绝不吞掉真实持久化错误。
 */
export class SharedTaskBoard {
  private readonly challengeDir: string;

  constructor(store: ChallengeStateStore) {
    this.challengeDir = store.challengeDir;
  }

  private loadTaskNodes(): Map<string, PinwhyNode> {
    const g = replay(this.challengeDir);
    const out = new Map<string, PinwhyNode>();
    for (const node of Object.values(g.nodes)) {
      if (node.type === "intent" && node.collabTask === true) {
        out.set(node.id, node);
      }
    }
    return out;
  }

  private getUnmetDependencies(node: PinwhyNode, allTasks: Map<string, PinwhyNode>): string[] {
    const blockedBy = readStringArray(node.taskBlockedBy);
    return blockedBy.filter((depId) => {
      const dep = allTasks.get(depId);
      return dep !== undefined && dep.status !== "done";
    });
  }

  private toPublicRecord(node: PinwhyNode, allTasks: Map<string, PinwhyNode>): CollabTaskRecord {
    const rawStatus = pinwhyStatusToRaw(node.status);
    const blockedBy = readStringArray(node.taskBlockedBy);
    const isBlocked =
      (rawStatus === "open" || rawStatus === "in_progress") &&
      this.getUnmetDependencies(node, allTasks).length > 0;
    const owner = typeof node.assignee === "string" && node.assignee.trim() ? node.assignee.trim() : undefined;
    const resultSummary =
      typeof node.taskResultSummary === "string" && node.taskResultSummary.trim()
        ? node.taskResultSummary.trim()
        : undefined;
    const evidencePaths = readStringArray(node.taskEvidencePaths);
    const description =
      typeof node.taskDescription === "string" && node.taskDescription.trim()
        ? node.taskDescription.trim()
        : (node.detail ?? node.title);
    const updatedTs = typeof node.updated === "number" && Number.isFinite(node.updated) ? node.updated : node.ts;

    return {
      id: node.id,
      title: node.title,
      description,
      status: isBlocked ? "blocked" : rawStatus,
      ...(owner ? { owner } : {}),
      blocked_by: blockedBy,
      claimable: Boolean(node.taskClaimable),
      ...(resultSummary ? { result_summary: resultSummary } : {}),
      ...(evidencePaths.length > 0 ? { evidence_paths: evidencePaths } : {}),
      created_ts: node.ts,
      updated_ts: updatedTs,
    };
  }

  createTask(input: {
    title: string;
    description?: string;
    owner?: string;
    blocked_by?: string[];
    claimable?: boolean;
  }): CollabTaskRecord {
    const existing = this.loadTaskNodes();
    const title = input.title.trim().slice(0, 120) || "Untitled task";
    const description = (input.description ?? title).trim().slice(0, 600);
    const blockedBy = Array.from(new Set((input.blocked_by ?? []).map((s) => s.trim()).filter(Boolean))).filter((id) =>
      existing.has(id),
    );
    const hasUnmetDeps = blockedBy.some((depId) => existing.get(depId)?.status !== "done");
    const claimable = Boolean(input.claimable);
    const owner = input.owner?.trim() || null;
    // 关键不变量（P2-9）：存在未完成前置依赖时，即便预填了 owner 也不得进入 active/in_progress，必须保持 open(对外显示 blocked)
    const initialStatus: "open" | "active" = owner && !hasUnmetDeps ? "active" : "open";
    const detail = [
      description,
      blockedBy.length > 0 ? `[blocked_by=${blockedBy.join(",")}]` : "",
      claimable ? "[claimable=true]" : "",
    ]
      .filter(Boolean)
      .join(" ");

    const res = addNode(
      {
        type: "intent",
        title,
        detail,
        status: initialStatus,
        author: "lead",
        extra: {
          collabTask: true,
          taskDescription: description,
          assignee: owner,
          taskBlockedBy: blockedBy,
          taskClaimable: claimable,
          taskResultSummary: null,
          taskEvidencePaths: [],
        },
      },
      this.challengeDir,
    );

    const updatedMap = this.loadTaskNodes();
    const createdNode = updatedMap.get(res.node.id) ?? res.node;
    return this.toPublicRecord(createdNode, updatedMap);
  }

  getTask(taskId: string): CollabTaskRecord | undefined {
    const all = this.loadTaskNodes();
    const node = all.get(taskId);
    return node ? this.toPublicRecord(node, all) : undefined;
  }

  listTasks(): CollabTaskRecord[] {
    const all = this.loadTaskNodes();
    return Array.from(all.values())
      .sort((a, b) => a.ts - b.ts)
      .map((node) => this.toPublicRecord(node, all));
  }

  updateTask(
    taskId: string,
    patch: {
      status?: "open" | "in_progress" | "done" | "abandoned";
      owner?: string | null;
      result_summary?: string;
      evidence_paths?: string[];
      claimable?: boolean;
    },
    actor = "lead",
  ): { ok: true; task: CollabTaskRecord; unblocked: CollabTaskRecord[] } | { ok: false; error: string } {
    const beforeMap = this.loadTaskNodes();
    const node = beforeMap.get(taskId);
    if (!node) return { ok: false, error: `Unknown task '${taskId}'.` };

    const unmetDeps = this.getUnmetDependencies(node, beforeMap);
    if ((patch.status === "in_progress" || patch.status === "done") && unmetDeps.length > 0) {
      return {
        ok: false,
        error: `Task '${taskId}' is blocked by unfinished dependencies (${unmetDeps.join(", ")}) and cannot transition to '${patch.status}'.`,
      };
    }

    const previouslyBlocked = new Set<string>();
    for (const t of beforeMap.values()) {
      if (this.toPublicRecord(t, beforeMap).status === "blocked") {
        previouslyBlocked.add(t.id);
      }
    }

    const setPayload: Record<string, unknown> = {};
    if (patch.status) {
      setPayload.status = rawStatusToPinwhy(patch.status);
    }
    if (patch.owner !== undefined) {
      setPayload.assignee = patch.owner ? patch.owner.trim() : null;
    }
    if (patch.result_summary !== undefined) {
      const summary = patch.result_summary.trim().slice(0, 800);
      setPayload.taskResultSummary = summary || null;
      const baseDesc =
        typeof node.taskDescription === "string" && node.taskDescription.trim()
          ? node.taskDescription.trim()
          : (node.detail ?? node.title);
      setPayload.detail = summary ? `${baseDesc}\n[Result] ${summary}` : baseDesc;
    }
    if (patch.evidence_paths !== undefined) {
      setPayload.taskEvidencePaths = patch.evidence_paths.map((s) => s.trim()).filter(Boolean).slice(0, 6);
    }
    if (typeof patch.claimable === "boolean") {
      setPayload.taskClaimable = patch.claimable;
    }

    if (Object.keys(setPayload).length > 0) {
      try {
        patchNode(taskId, setPayload, this.challengeDir, { by: actor });
      } catch (err) {
        // 严禁吞掉真实持久化异常：必须把底层写盘/冲突错误如实上抛给调用方
        return {
          ok: false,
          error: `Failed to persist task update for '${taskId}': ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    const afterMap = this.loadTaskNodes();
    const updatedNode = afterMap.get(taskId);
    if (!updatedNode) {
      return { ok: false, error: `Task '${taskId}' disappeared after persistence reload.` };
    }
    const updatedTask = this.toPublicRecord(updatedNode, afterMap);

    const unblocked: CollabTaskRecord[] = [];
    if (updatedTask.status === "done") {
      for (const t of afterMap.values()) {
        if (previouslyBlocked.has(t.id)) {
          const pub = this.toPublicRecord(t, afterMap);
          if (pub.status === "open") unblocked.push(pub);
        }
      }
    }

    return { ok: true, task: updatedTask, unblocked };
  }

  /** 仅允许认领显式标记 `claimable=true` 且全部前置依赖已满足的任务，并原子写回 Pinwhy */
  claimNextClaimable(workerId: string): CollabTaskRecord | null {
    const all = this.loadTaskNodes();
    const sorted = Array.from(all.values()).sort((a, b) => a.ts - b.ts);
    for (const node of sorted) {
      if (!node.taskClaimable || node.status !== "open") continue;
      if (this.getUnmetDependencies(node, all).length > 0) continue;
      patchNode(node.id, { status: "active", assignee: workerId }, this.challengeDir, { by: workerId });
      const after = this.loadTaskNodes();
      const updated = after.get(node.id);
      return updated ? this.toPublicRecord(updated, after) : null;
    }
    return null;
  }

  /** 统一处理 `/internal/collab/tasks` 请求与 L0 强制权限边界（含任务归属与字段级 ACL） */
  handleAction(opts: {
    senderId: string;
    isLead: boolean;
    senderMode?: "team" | "clean";
    body: Record<string, unknown>;
    roster: CollabTaskRosterEntry[];
    onClaimed?: (taskId: string) => void;
    onUnblocked?: (taskId: string, unlocked: CollabTaskRecord) => void;
    onLog?: (action: string, data: Record<string, unknown>) => void;
  }): Record<string, unknown> {
    const { senderId, isLead, senderMode, body, roster } = opts;
    if (!isLead && senderMode === "clean") {
      return { ok: false, error: "Clean-mode members do not have access to the shared task board." };
    }
    const action = String(body.action ?? "list");
    if (action === "list") {
      return { ok: true, tasks: this.listTasks(), roster };
    }
    if (action === "create") {
      if (!isLead) return { ok: false, error: "Only Lead may create shared tasks." };
      const task = this.createTask({
        title: String(body.title ?? ""),
        description: typeof body.description === "string" ? body.description : undefined,
        owner: typeof body.owner === "string" ? body.owner : undefined,
        blocked_by: Array.isArray(body.blocked_by) ? body.blocked_by.map(String) : undefined,
        claimable: Boolean(body.claimable),
      });
      opts.onLog?.("task_create", { task_id: task.id, title: task.title, claimable: task.claimable });
      return { ok: true, task };
    }
    if (action === "claim") {
      if (isLead) return { ok: false, error: "Lead assigns tasks via create/update; claim is for team members." };
      const claimed = this.claimNextClaimable(senderId);
      if (!claimed) return { ok: false, error: "No unblocked claimable tasks currently available." };
      opts.onClaimed?.(claimed.id);
      opts.onLog?.("task_claim", { task_id: claimed.id, worker_id: senderId });
      return { ok: true, task: claimed };
    }
    if (action === "update") {
      const taskId = String(body.task_id ?? "");
      const existing = this.getTask(taskId);
      if (!existing) return { ok: false, error: `Unknown task '${taskId}'.` };

      // 关键权限边界（P1-5）：非 Lead 队友仅可更新自己名下任务，且严禁篡改 owner 或 claimable
      if (!isLead) {
        if (existing.owner !== senderId) {
          return {
            ok: false,
            error: `Permission denied: task '${taskId}' is owned by '${existing.owner ?? "unassigned"}', not '${senderId}'.`,
          };
        }
        if (typeof body.owner === "string" && body.owner.trim() !== senderId) {
          return {
            ok: false,
            error: "Permission denied: only Lead may reassign task ownership.",
          };
        }
        if (typeof body.claimable === "boolean") {
          return {
            ok: false,
            error: "Permission denied: only Lead may modify task claimable flag.",
          };
        }
      }

      const res = this.updateTask(
        taskId,
        {
          status:
            body.status === "open" || body.status === "in_progress" || body.status === "done" || body.status === "abandoned"
              ? body.status
              : undefined,
          owner: isLead && typeof body.owner === "string" ? body.owner : undefined,
          result_summary: typeof body.result_summary === "string" ? body.result_summary : undefined,
          evidence_paths: Array.isArray(body.evidence_paths) ? body.evidence_paths.map(String) : undefined,
          claimable: isLead && typeof body.claimable === "boolean" ? body.claimable : undefined,
        },
        senderId,
      );
      if (!res.ok) return res;
      for (const unlocked of res.unblocked) {
        opts.onUnblocked?.(taskId, unlocked);
      }
      opts.onLog?.("task_update", {
        task_id: taskId,
        status: res.task.status,
        by: senderId,
        unblocked: res.unblocked.length,
      });
      return { ok: true, task: res.task, unblocked: res.unblocked };
    }
    return { ok: false, error: `Unknown tasks action '${action}'.` };
  }
}
