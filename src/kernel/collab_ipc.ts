/**
 * Collab V2 事件等待总线与 `/internal/collab/*` 权限路由（从 `collab_runtime.ts` 拆出，保持微内核单文件精简与职责单一）：
 * - `CollabEventBus`：维护事件队列、消费游标与等待者唤醒（`waitFor` 使用 `.unref()` 定时器防阻塞进程退出）；
 * - `routeCollabInternalRequest`：按角色（Lead / team / clean）严格分发并鉴权所有 `/internal/collab/*` 请求，
 *   物理锁死非 Lead 成员不可调用 `spawn` / `fork` / `wait` / `close`（Depth=1）。
 */
import type { CollabEventRecord, CollabForkSpec, CollabSpawnSpec } from "./collab_context.js";
import {
  formatTeamInboxBlock,
  type CollabMailbox,
  type CollabMessageKind,
} from "./collab_mailbox.js";
import type { SharedTaskBoard } from "./collab_tasks.js";

export type WaitWakeReason = "events" | "all_settled" | "all_flags_captured" | "timeout" | "no_running_workers";

/** 单题作用域内的协作事件队列与等待唤醒器 */
export class CollabEventBus {
  private readonly eventQueue: CollabEventRecord[] = [];
  private readonly waiters = new Set<() => void>();
  private eventSeq = 0;
  private readCursor = 0;

  push(ev: Omit<CollabEventRecord, "seq" | "ts">): void {
    this.eventQueue.push({ seq: ++this.eventSeq, ts: Date.now(), ...ev });
    if (this.eventQueue.length > 300) {
      this.eventQueue.splice(0, this.eventQueue.length - 300);
    }
    this.notifyAll();
  }

  hasUnread(): boolean {
    return this.eventQueue.some((e) => e.seq > this.readCursor);
  }

  drain(): CollabEventRecord[] {
    const unread = this.eventQueue.filter((e) => e.seq > this.readCursor);
    if (unread.length > 0) this.readCursor = unread[unread.length - 1].seq;
    return unread;
  }

  notifyAll(): void {
    for (const wake of Array.from(this.waiters)) wake();
  }

  clearWaiters(): void {
    this.notifyAll();
    this.waiters.clear();
  }

  wait(params: {
    mode: "any" | "all";
    waitMs: number;
    isSolved: () => boolean;
    hasRunningTargets: () => boolean;
    hasUnreadLeadMail: () => boolean;
  }): Promise<"events" | "all_settled" | "all_flags_captured" | "timeout"> {
    const { mode, waitMs, isSolved, hasRunningTargets, hasUnreadLeadMail } = params;
    return new Promise((resolve) => {
      let settled = false;
      const done = (r: "events" | "all_settled" | "all_flags_captured" | "timeout") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiters.delete(check);
        resolve(r);
      };
      const check = () => {
        if (isSolved()) {
          done("all_flags_captured");
          return;
        }
        if (mode === "any") {
          if (this.hasUnread() || hasUnreadLeadMail()) {
            done("events");
            return;
          }
          if (!hasRunningTargets()) {
            done("all_settled");
            return;
          }
        } else if (!hasRunningTargets()) {
          done("all_settled");
          return;
        }
      };
      const timer = setTimeout(() => done("timeout"), waitMs);
      timer.unref?.();
      this.waiters.add(check);
      check();
    });
  }
}

export interface CollabRouterTarget {
  challengeDir: string;
  mailbox: CollabMailbox;
  taskBoard: SharedTaskBoard;
  setMemberCurrentTask: (workerId: string, taskId: string) => void;
  pushTaskUnblocked: (depId: string, unlockedId: string, unlockedTitle: string) => void;
  onCollabEventLog?: (action: string, data: Record<string, unknown>) => void;
  sendMessage: (
    senderId: string,
    input: {
      to: string;
      kind?: CollabMessageKind;
      content: string;
      attachments?: string[];
      urgent?: boolean;
      task_id?: string;
    },
  ) => Promise<Record<string, unknown>>;
  spawnMembers: (specs: CollabSpawnSpec[]) => Promise<Record<string, unknown>>;
  forkMember: (spec: CollabForkSpec) => Promise<Record<string, unknown>>;
  waitEvents: (opts?: {
    mode?: "any" | "all";
    timeout_sec?: number;
    worker_ids?: string[];
  }) => Promise<Record<string, unknown>>;
  closeMember: (workerId: string, reason?: string) => Promise<Record<string, unknown>>;
}

/** 统一分发 `/internal/collab/*` 内部 IPC 请求并强制校验角色权限（Lead vs team vs clean） */
export async function routeCollabInternalRequest(
  target: CollabRouterTarget,
  senderId: string,
  subPath: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const isLead = senderId === "lead";
  const senderMeta = target.mailbox.getMember(senderId);

  if (subPath === "inbox") {
    const unread = target.mailbox.drainUnread(senderId);
    const formatted = formatTeamInboxBlock(unread, target.challengeDir, {
      blockPeerWorkers: senderMeta?.mode === "clean",
    });
    return { ok: true, count: unread.length, formatted, messages: unread };
  }

  if (subPath === "message") {
    return await target.sendMessage(senderId, {
      to: String(body.to ?? ""),
      kind: typeof body.kind === "string" ? (body.kind as CollabMessageKind) : undefined,
      content: String(body.content ?? ""),
      attachments: Array.isArray(body.attachments) ? body.attachments.map(String) : undefined,
      urgent: Boolean(body.urgent),
      task_id: typeof body.task_id === "string" ? body.task_id : undefined,
    });
  }

  if (subPath === "tasks") {
    return target.taskBoard.handleAction({
      senderId,
      isLead,
      senderMode: senderMeta?.mode,
      body,
      roster: target.mailbox.listVisibleRoster(senderId),
      onClaimed: (taskId) => target.setMemberCurrentTask(senderId, taskId),
      onUnblocked: (depId, unlocked) => target.pushTaskUnblocked(depId, unlocked.id, unlocked.title),
      onLog: (action, data) => target.onCollabEventLog?.(action, data),
    });
  }

  // 以下原语严格仅限 Lead 调用（物理锁死 Depth=1，队友绝不可递归派人/分叉/杀队友）
  if (!isLead) {
    return { ok: false, error: `Forbidden: '/internal/collab/${subPath}' is restricted to Lead.` };
  }

  if (subPath === "spawn") {
    const workers = Array.isArray(body.workers) ? (body.workers as CollabSpawnSpec[]) : [];
    return await target.spawnMembers(workers);
  }
  if (subPath === "fork") {
    return await target.forkMember(body as unknown as CollabForkSpec);
  }
  if (subPath === "wait") {
    return await target.waitEvents({
      mode: body.mode === "all" ? "all" : "any",
      timeout_sec: typeof body.timeout_sec === "number" ? body.timeout_sec : undefined,
      worker_ids: Array.isArray(body.worker_ids) ? body.worker_ids.map(String) : undefined,
    });
  }
  if (subPath === "close") {
    return await target.closeMember(
      String(body.worker_id ?? ""),
      typeof body.reason === "string" ? body.reason : "lead_closed",
    );
  }

  return { ok: false, error: `Unknown collab endpoint '${subPath}'.` };
}
