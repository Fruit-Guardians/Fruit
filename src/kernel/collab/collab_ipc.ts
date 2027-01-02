/**
 * Collab V2 事件等待总线与 `/internal/collab/*` 权限路由（从 `collab_runtime.ts` 拆出，保持微内核单文件精简与职责单一）：
 * - `CollabEventBus`：与 `CollabMailbox` 共享单一消费状态（若事件绑定了 `message_seq` 且对应信箱消息已投递，
 *   则该事件自动视为已消费，彻底消除被动收信与 `waitEvents` 间的双重消费/重复交付）；
 * - 按页逐条确认事件（`peekUnread` + `markDelivered`），配合预算分页绝不把截断遗漏的报告误标已读；
 * - `routeCollabInternalRequest`：按角色（Lead / team / clean）与跨 Pass 唯一主体（`principal`）鉴权分发 IPC 请求。
 */
import type {
  CollabEventRecord,
  CollabForkSpec,
  CollabMemberSnapshot,
  CollabMemberStatus,
  CollabSpawnSpec,
  ManagedTeamMember,
} from "./collab_context.js";
import { exportLiveWorkerTailArtifact } from "../state/evidence_index.js";
import type { PiRpcWorker } from "../runtime/pi_runner.js";
import {
  estimateMessagePayloadChars,
  formatTeamInboxBlock,
  type CollabMailbox,
  type CollabMessageKind,
  type CollabMessageRecord,
} from "./collab_mailbox.js";
import type { CollabTaskRecord, SharedTaskBoard } from "./collab_tasks.js";

export type WaitWakeReason = "events" | "all_settled" | "all_flags_captured" | "timeout" | "no_running_workers";

/** 有界异步超时结果：显式区分正常完成、超时与异常，杜绝 Promise<void> 正常返回 undefined 与超时/报错混淆 */
export type BoundedTimeoutResult<T> =
  | { status: "ok"; value: T }
  | { status: "timeout" }
  | { status: "error"; error: unknown };

/** 带 `.unref()` 的有界异步超时封装，确保 `team_close` 全阶段严格收敛在端到端预算内且保留真实结局 */
export function withBoundedTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<BoundedTimeoutResult<T>> {
  const ms = Math.max(10, Math.floor(timeoutMs));
  return new Promise<BoundedTimeoutResult<T>>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve({ status: "timeout" });
      }
    }, ms);
    timer.unref?.();
    promise.then(
      (value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ status: "ok", value });
        }
      },
      (error: unknown) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ status: "error", error });
        }
      },
    );
  });
}

export type CloseMemberResult = {
  ok: boolean;
  worker_id: string;
  status: CollabMemberStatus;
  close_error?: string;
  artifact_path?: string;
  message: string;
};

/** 构造诚实的成员关闭结果（仅 `closed` 才返回 ok=true，`close_unconfirmed` 显式暴露错误并保留追踪） */
export function buildCloseMemberResponse(
  member: ManagedTeamMember,
  fallbackReason: string,
  includeTrace = true,
): CloseMemberResult {
  const status: CollabMemberStatus = member.status;
  const confirmed = status === "closed";
  const traceSuffix = includeTrace && member.artifactPath ? ` Trace at ${member.artifactPath}.` : "";
  return {
    ok: confirmed,
    worker_id: member.workerId,
    status,
    ...(member.closeError ? { close_error: member.closeError } : {}),
    artifact_path: member.artifactPath,
    message: confirmed
      ? `Closed '${member.workerId}' (${member.closeReason ?? fallbackReason}).${traceSuffix}`
      : `Close unconfirmed for '${member.workerId}' (${member.closeError ?? "cleanup_not_confirmed"}); process tracking retained.${traceSuffix}`,
  };
}

/**
 * 确认式执行单个物理 Worker 清理（状态机：running/idle -> closing -> closed | close_unconfirmed）：
 * - 仅当 `cleanupWorker(w)` 返回 `ok` 且 `!w.isRunning()` 时进入 `closed`；
 * - 超时/异常/仍存活必须进入 `close_unconfirmed`，保留物理热池占槽与 Lease/Watchdog 追踪；
 * - 若超时后在途清理稍晚自然收敛且 `!w.isRunning()`，异步转正为 `closed` 并触发 `onLateConfirmed`。
 */
export async function confirmMemberCleanup(params: {
  member: ManagedTeamMember;
  worker: PiRpcWorker | undefined;
  timeoutMs: number;
  cleanupWorker: (worker: PiRpcWorker) => Promise<void>;
  onLateConfirmed?: (member: ManagedTeamMember) => void;
  manageClosingFlag?: boolean;
}): Promise<CollabMemberStatus> {
  const { member, worker, timeoutMs, cleanupWorker, onLateConfirmed, manageClosingFlag = true } = params;
  const epoch = (member.cleanupEpoch ?? 0) + 1;
  member.cleanupEpoch = epoch;
  member.status = "closing";
  if (manageClosingFlag) member.closing = true;
  try {
    if (!worker) {
      member.status = "closed";
      member.closeError = undefined;
      return "closed";
    }
    const cleanupPromise = Promise.resolve().then(() => cleanupWorker(worker));
    const res = await withBoundedTimeout(cleanupPromise, timeoutMs);
    if (res.status === "ok" && !worker.isRunning()) {
      member.status = "closed";
      member.closeError = undefined;
      return "closed";
    }
    member.status = "close_unconfirmed";
    member.closeError =
      res.status === "timeout"
        ? `cleanup_timeout_after_${Math.max(10, Math.floor(timeoutMs))}ms`
        : res.status === "error"
          ? `cleanup_error: ${res.error instanceof Error ? res.error.message : String(res.error)}`.slice(0, 200)
          : "worker_still_running_after_cleanup";
    if (res.status === "timeout") {
      // 以 cleanupEpoch 替代 `!member.closing`，避免 cleanupPromise 在 finally 重置 closing 前的微任务落地时误丢转正回调
      void cleanupPromise.then(
        () => {
          if (member.status === "close_unconfirmed" && member.cleanupEpoch === epoch && !worker.isRunning()) {
            member.status = "closed";
            member.closeError = undefined;
            onLateConfirmed?.(member);
          }
        },
        () => undefined,
      );
    }
    return "close_unconfirmed";
  } finally {
    if (manageClosingFlag) member.closing = false;
  }
}

function estimateEventPayloadChars(ev: CollabEventRecord): number {
  return (ev.summary?.length ?? 0) + (ev.final_report?.length ?? 0) + (ev.message?.content.length ?? 0) + 220;
}

/**
 * 统一预算分页消费（R2-2 + EventBus/Mailbox 单一消费态）：
 * 仅把 `maxChars` 预算内实际完整装下的事件与未读消息标记为已消费，
 * 溢出事件及其关联 `message_seq` 保持未读留待下一页，绝不因截断丢报告，亦不跨渠道重复交付。
 */
export function collectBudgetedLeadUpdates(params: {
  events: CollabEventBus;
  mailbox: CollabMailbox;
  maxChars: number;
  metaOverheadChars: number;
}): {
  events: CollabEventRecord[];
  unreadMessages: CollabMessageRecord[];
  hasMorePending: boolean;
  remainingPendingCount: number;
} {
  const { events, mailbox, maxChars, metaOverheadChars } = params;
  const itemBudget = Math.max(3_600, maxChars - metaOverheadChars);

  const pendingEvents = events.peekUnread();
  const takenEvents: CollabEventRecord[] = [];
  let usedChars = 0;
  for (const ev of pendingEvents) {
    const est = estimateEventPayloadChars(ev);
    if (takenEvents.length > 0 && usedChars + est > itemBudget) break;
    takenEvents.push(ev);
    usedChars += est;
  }
  if (takenEvents.length > 0) {
    events.markDelivered(takenEvents.map((e) => e.seq));
    for (const ev of takenEvents) {
      if (ev.message_seq !== undefined) mailbox.markMessageDelivered("lead", ev.message_seq);
    }
  }

  // 滞留到下一页的溢出事件对应的 message_seq 不可被本页 unread_messages 偷跑或提前标已读
  const deferredEventMsgSeqs = new Set(
    pendingEvents
      .slice(takenEvents.length)
      .map((e) => e.message_seq)
      .filter((s): s is number => typeof s === "number"),
  );
  const remainingMail = mailbox.peekUnread("lead").filter((m) => !deferredEventMsgSeqs.has(m.seq));
  const takenMessages: CollabMessageRecord[] = [];
  for (const m of remainingMail) {
    const est = estimateMessagePayloadChars(m);
    if ((takenEvents.length > 0 || takenMessages.length > 0) && usedChars + est > itemBudget) break;
    takenMessages.push(m);
    usedChars += est;
    mailbox.markMessageDelivered("lead", m.seq);
  }

  const remainingPendingCount =
    (pendingEvents.length - takenEvents.length) + (remainingMail.length - takenMessages.length);
  return {
    events: takenEvents,
    unreadMessages: takenMessages,
    hasMorePending: remainingPendingCount > 0,
    remainingPendingCount,
  };
}

/** 单题作用域内的协作事件队列与等待唤醒器（与 Mailbox 共享单消费态 + 逐条确认） */
export class CollabEventBus {
  private readonly eventQueue: CollabEventRecord[] = [];
  private readonly deliveredEventSeqs = new Set<number>();
  private readonly waiters = new Set<() => void>();
  private readonly isLinkedMessageDelivered?: (messageSeq: number) => boolean;
  private eventSeq = 0;

  constructor(isLinkedMessageDelivered?: (messageSeq: number) => boolean) {
    this.isLinkedMessageDelivered = isLinkedMessageDelivered;
  }

  private isConsumed(ev: CollabEventRecord): boolean {
    if (this.deliveredEventSeqs.has(ev.seq)) return true;
    if (ev.message_seq !== undefined && this.isLinkedMessageDelivered?.(ev.message_seq)) {
      return true;
    }
    return false;
  }

  push(ev: Omit<CollabEventRecord, "seq" | "ts">): void {
    this.eventQueue.push({ seq: ++this.eventSeq, ts: Date.now(), ...ev });
    if (this.eventQueue.length > 300) {
      this.eventQueue.splice(0, this.eventQueue.length - 300);
    }
    this.notifyAll();
  }

  peekUnread(): CollabEventRecord[] {
    return this.eventQueue.filter((e) => !this.isConsumed(e));
  }

  hasUnread(): boolean {
    return this.eventQueue.some((e) => !this.isConsumed(e));
  }

  /** 仅标记本页实际交付给 Lead 的事件序号为已消费 */
  markDelivered(seqs: number[]): void {
    for (const s of seqs) this.deliveredEventSeqs.add(s);
  }

  drain(): CollabEventRecord[] {
    const unread = this.peekUnread();
    this.markDelivered(unread.map((e) => e.seq));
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
    externalAbortSignal?: AbortSignal;
  }): Promise<"events" | "all_settled" | "all_flags_captured" | "timeout"> {
    const { mode, waitMs, isSolved, hasRunningTargets, hasUnreadLeadMail, externalAbortSignal } = params;
    return new Promise((resolve) => {
      let settled = false;
      const onExternalAbort = () => done("timeout");
      const done = (r: "events" | "all_settled" | "all_flags_captured" | "timeout") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiters.delete(check);
        externalAbortSignal?.removeEventListener("abort", onExternalAbort);
        resolve(r);
      };
      const check = () => {
        if (isSolved()) {
          done("all_flags_captured");
          return;
        }
        if (externalAbortSignal?.aborted) {
          done("timeout");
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
      externalAbortSignal?.addEventListener("abort", onExternalAbort, { once: true });
      this.waiters.add(check);
      check();
    });
  }
}

export type WaitEventsResponse = {
  woke_by: WaitWakeReason;
  events: CollabEventRecord[];
  unread_messages: CollabMessageRecord[];
  has_more_pending: boolean;
  remaining_pending_count: number;
  members: CollabMemberSnapshot[];
  tasks: CollabTaskRecord[];
  external_acceptance: { accepted_flags: number; flag_count: number; remaining_sec: number };
};

/** 组装 `waitEvents` 分页响应：先刷新运行中队友实时轨迹指针，再按字符预算消费事件与信箱 */
export function buildWaitEventsResponse(params: {
  wokeBy: WaitWakeReason;
  runningMembers: ManagedTeamMember[];
  challengeDir: string;
  artifactsDir: string;
  tracePath: string;
  getMembers: () => CollabMemberSnapshot[];
  tasks: CollabTaskRecord[];
  acceptedFlags: number;
  flagCount: number;
  deadlineMs: number;
  maxChars: number;
  events: CollabEventBus;
  mailbox: CollabMailbox;
}): WaitEventsResponse {
  for (const m of params.runningMembers) {
    const livePath = exportLiveWorkerTailArtifact({
      challengeDir: params.challengeDir,
      artifactsDir: params.artifactsDir,
      tracePath: params.tracePath,
      workerId: m.runtimeWorkerId,
      maxSteps: 6,
    });
    if (livePath) m.liveTracePath = livePath;
  }
  const members = params.getMembers();
  const external_acceptance = {
    accepted_flags: params.acceptedFlags,
    flag_count: params.flagCount,
    remaining_sec: Math.max(0, Math.round((params.deadlineMs - Date.now()) / 1000)),
  };
  const metaOverheadChars = JSON.stringify({ members, tasks: params.tasks, external_acceptance }).length + 250;
  const page = collectBudgetedLeadUpdates({
    events: params.events,
    mailbox: params.mailbox,
    maxChars: params.maxChars,
    metaOverheadChars,
  });
  const effectiveWokeBy: WaitWakeReason =
    params.wokeBy === "no_running_workers" && (page.events.length > 0 || page.unreadMessages.length > 0)
      ? "events"
      : params.wokeBy;
  return {
    woke_by: effectiveWokeBy,
    events: page.events,
    unread_messages: page.unreadMessages,
    has_more_pending: page.hasMorePending,
    remaining_pending_count: page.remainingPendingCount,
    members,
    tasks: params.tasks,
    external_acceptance,
  };
}

export interface CollabRouterTarget {
  challengeDir: string;
  mailbox: CollabMailbox;
  taskBoard: SharedTaskBoard;
  resolvePrincipal: (alias: string) => string;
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
    max_chars?: number;
  }) => Promise<Record<string, unknown>>;
  closeMember: (workerId: string, reason?: string) => Promise<Record<string, unknown>>;
}

/** 统一分发 `/internal/collab/*` 内部 IPC 请求并强制校验角色权限（Lead vs team vs clean + 跨 Pass 主体） */
export async function routeCollabInternalRequest(
  target: CollabRouterTarget,
  senderId: string,
  subPath: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const isLead = senderId === "lead";
  const senderMeta = target.mailbox.getMember(senderId);

  if (subPath === "inbox") {
    const { messages: unread, remainingCount } = target.mailbox.drainUnreadBudgeted(senderId, 10_000);
    const formatted = formatTeamInboxBlock(unread, target.challengeDir, {
      blockPeerWorkers: senderMeta?.mode === "clean",
      remainingCount,
    });
    return {
      ok: true,
      count: unread.length,
      has_more: remainingCount > 0,
      remaining_count: remainingCount,
      formatted,
      messages: unread,
    };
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
      senderPrincipal: target.resolvePrincipal(senderId),
      resolvePrincipal: (alias) => target.resolvePrincipal(alias),
      isLead,
      senderMode: senderMeta?.mode,
      body,
      roster: target.mailbox.listVisibleRoster(senderId),
      onClaimed: (taskId) => target.setMemberCurrentTask(senderId, taskId),
      onUnblocked: (depId, unlocked) => target.pushTaskUnblocked(depId, unlocked.id, unlocked.title),
      onLog: (action, data) => target.onCollabEventLog?.(action, data),
    });
  }

  if (!isLead) {
    return { ok: false, error: `Forbidden: '/internal/collab/${subPath}' is restricted to Lead.` };
  }

  if (subPath === "spawn") {
    const workers = Array.isArray(body.workers) ? (body.workers as CollabSpawnSpec[]) : [];
    return await target.spawnMembers(workers);
  }
  if (subPath === "fork") {
    if (Array.isArray(body.branches) && body.branches.length > 0) {
      const specs = (body.branches as CollabForkSpec[]).slice(0, 4);
      const forked = await Promise.all(specs.map((s) => target.forkMember(s)));
      return { ok: forked.some((f) => f.ok), forked };
    }
    return await target.forkMember(body as unknown as CollabForkSpec);
  }
  if (subPath === "wait") {
    return await target.waitEvents({
      mode: body.mode === "all" ? "all" : "any",
      timeout_sec: typeof body.timeout_sec === "number" ? body.timeout_sec : undefined,
      worker_ids: Array.isArray(body.worker_ids) ? body.worker_ids.map(String) : undefined,
      max_chars: typeof body.max_chars === "number" ? body.max_chars : undefined,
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

/**
 * 将已落盘信箱消息投递至各可达接收者（R2-3 二阶段在途 urgent steer 租约）：
 * - 发送前校验 `canAcceptCommands` + `claimInFlight`；
 * - 发送完成后二次复核接收者实时状态：若发送途中已转为 `idle`，立即释放租约并从 `idle` 唤醒消费；若已死亡/关闭，释放租约并计入 `undelivered`。
 */
export async function dispatchMailboxRecipients(params: {
  senderId: string;
  msg: CollabMessageRecord;
  recipients: string[];
  challengeDir: string;
  mailbox: CollabMailbox;
  events: CollabEventBus;
  members: Map<string, ManagedTeamMember>;
  resumeEvicted: (member: ManagedTeamMember) => Promise<boolean>;
  wakeWithInbox: (member: ManagedTeamMember) => string;
}): Promise<{ delivered: string[]; undelivered: string[] }> {
  const { senderId, msg, recipients, challengeDir, mailbox, events, members, resumeEvicted, wakeWithInbox } = params;
  const urgent = Boolean(msg.urgent);
  const delivered: string[] = [];
  const undelivered: string[] = [];

  for (const rcpt of recipients) {
    if (rcpt === "lead") {
      events.push({
        kind: "worker_message",
        worker_id: senderId,
        summary: `[${msg.kind}] ${senderId} -> lead: ${msg.content.slice(0, 180)}`,
        message: msg,
        message_seq: msg.seq,
        task_id: msg.task_id,
        ...(msg.truncated ? { truncated: true, raw_chars: msg.raw_chars, full_report_path: msg.full_report_path } : {}),
      });
      delivered.push("lead:notified");
      continue;
    }
    const target = members.get(rcpt);
    if (!target || target.status === "error" || target.status === "closing" || target.status === "close_unconfirmed" || target.closing) {
      undelivered.push(`${rcpt}:offline`);
      continue;
    }
    if (target.status === "closed") {
      if (senderId === "lead" && target.closeReason === "lru_warm_eviction" && (await resumeEvicted(target))) {
        delivered.push(`${rcpt}:resumed_from_session`);
      } else {
        undelivered.push(`${rcpt}:offline`);
      }
      continue;
    }
    if (target.status === "idle" && target.worker?.isRunning()) {
      delivered.push(`${rcpt}:${wakeWithInbox(target)}`);
    } else if (target.status === "running" && target.worker?.isRunning()) {
      if (urgent) {
        if (!mailbox.claimInFlight(rcpt, msg.seq)) {
          delivered.push(`${rcpt}:already_delivered`);
          continue;
        }
        const steerText = formatTeamInboxBlock([msg], challengeDir, { blockPeerWorkers: target.mode === "clean" });
        try {
          if (typeof target.worker.canAcceptCommands === "function" && !target.worker.canAcceptCommands()) {
            throw new Error("worker_not_accepting_commands");
          }
          await target.worker.steer(steerText);
          const latest = members.get(rcpt);
          if (
            !latest ||
            latest.status === "error" ||
            latest.status === "closed" ||
            latest.status === "closing" ||
            latest.status === "close_unconfirmed" ||
            !latest.worker?.isRunning()
          ) {
            mailbox.releaseInFlight(rcpt, msg.seq);
            undelivered.push(`${rcpt}:offline`);
          } else if (latest.status === "idle" && !latest.closeRequested && !latest.closing) {
            mailbox.releaseInFlight(rcpt, msg.seq);
            delivered.push(`${rcpt}:${wakeWithInbox(latest)}`);
          } else {
            mailbox.commitInFlight(rcpt, msg.seq);
            delivered.push(`${rcpt}:steered_live`);
          }
        } catch {
          mailbox.releaseInFlight(rcpt, msg.seq);
          const latest = members.get(rcpt);
          if (latest && latest.status === "idle" && latest.worker?.isRunning() && !latest.closeRequested && !latest.closing) {
            wakeWithInbox(latest);
          }
          delivered.push(`${rcpt}:steer_failed_queued`);
        }
      } else {
        delivered.push(`${rcpt}:queued_for_next_tool_result`);
      }
    } else if (target.status === "running") {
      delivered.push(`${rcpt}:queued_for_next_tool_result`);
    } else {
      undelivered.push(`${rcpt}:offline`);
    }
  }
  return { delivered, undelivered };
}
