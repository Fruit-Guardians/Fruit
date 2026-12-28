/**
 * Collab V2 策略分层双向信箱与共享 DAG 任务板（L0 纯确定性核心模块）：
 * - `CollabMailbox`：将全部跨 Agent 消息追加持久化至 `challengeDir/mailbox.jsonl`，
 *   物理强制 `mode="clean"` 单线隔离（仅允许与 `lead` 双向通信），并对非 Lead 成员实施聊天风暴限流；
 * - `SharedTaskBoard`：直接投影到 `ChallengeStateStore` 的 Pinwhy `intent` 节点（严守单一事实源），
 *   维护 `blocked_by` 依赖边自动解锁与显式 `claimable` 自治认领开关（默认 `false`，避免探索任务盲目抢单）。
 */
import fs from "node:fs";
import path from "node:path";
import { judgeReadFileRef } from "./evidence_index.js";
import type { ChallengeStateStore } from "./state_store.js";

export type CollabMode = "team" | "clean";

export type CollabMessageKind =
  | "update"
  | "finding"
  | "question"
  | "directive"
  | "handoff"
  | "idle_report";

export interface CollabMessageRecord {
  seq: number;
  id: string;
  ts: number;
  from: string;
  to: string;
  kind: CollabMessageKind;
  content: string;
  attachments?: string[];
  urgent?: boolean;
  task_id?: string;
}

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

export interface CollabMemberMeta {
  memberId: string;
  title: string;
  mode: CollabMode;
}

const MAX_CONSECUTIVE_MSG_ONLY = 3;
const MAX_OUTBOUND_PER_MEMBER = 24;
const MAX_MESSAGE_CHARS = 3_200;

/**
 * 持久化双向信箱（`challengeDir/mailbox.jsonl`）：
 * - 统一管理成员路由权限、未读游标与防聊天风暴限流；
 * - 所有发出的消息即时落盘，供人类审计、CLI `inspect` 与 Studio 实时还原团队对话流。
 */
export class CollabMailbox {
  private readonly mailboxPath: string;
  private readonly members = new Map<string, CollabMemberMeta>();
  private readonly messages: CollabMessageRecord[] = [];
  private readonly readCursors = new Map<string, number>();
  private readonly consecutiveMsgOnly = new Map<string, number>();
  private readonly outboundCounts = new Map<string, number>();
  private seq = 0;

  constructor(challengeDir: string) {
    fs.mkdirSync(challengeDir, { recursive: true });
    this.mailboxPath = path.join(challengeDir, "mailbox.jsonl");
    this.members.set("lead", { memberId: "lead", title: "Team Lead", mode: "team" });
  }

  getMailboxPath(): string {
    return this.mailboxPath;
  }

  registerMember(meta: CollabMemberMeta): void {
    this.members.set(meta.memberId, meta);
    // 新成员从当前序列号起步，避免被加入前已过时的历史广播刷屏
    if (!this.readCursors.has(meta.memberId)) {
      this.readCursors.set(meta.memberId, this.seq);
    }
  }

  getMember(memberId: string): CollabMemberMeta | undefined {
    return this.members.get(memberId);
  }

  /** 成员执行了实质非通信工具调用时清零连续纯聊计数 */
  recordConcreteWork(memberId: string): void {
    this.consecutiveMsgOnly.set(memberId, 0);
  }

  /** 列出对指定观察者可见的团队花名册（clean 成员只看见 lead 与自己，防止偏见串扰） */
  listVisibleRoster(viewerId: string): CollabMemberMeta[] {
    const viewer = this.members.get(viewerId);
    if (viewer?.mode === "clean") {
      return [this.members.get("lead")!, viewer].filter(Boolean);
    }
    return Array.from(this.members.values()).filter(
      (m) => m.mode === "team" || viewerId === "lead",
    );
  }

  getMessageCount(): number {
    return this.messages.length;
  }

  /**
   * 写入一条跨 Agent 消息并执行策略校验与防聊天风暴限流：
   * - `clean` 隔离边界：`clean` 成员只能发给 `"lead"`；非 `"lead"` 成员也不能私聊 `clean` 成员；
   * - `"all"` 广播仅投递给 `mode="team"` 成员（`clean` 成员物理屏蔽广播）；
   * - `idle_report`（回合自然结项直报）不受聊天风暴限流影响，保证每轮结论必达 Lead。
   */
  postMessage(input: {
    from: string;
    to: string;
    kind: CollabMessageKind;
    content: string;
    attachments?: string[];
    urgent?: boolean;
    task_id?: string;
    bypassRateLimit?: boolean;
  }): { ok: true; message: CollabMessageRecord; recipients: string[] } | { ok: false; error: string } {
    const from = input.from.trim();
    const to = input.to.trim();
    const content = input.content.trim().slice(0, MAX_MESSAGE_CHARS);
    if (!from || !to) return { ok: false, error: "Both 'from' and 'to' are required." };
    if (!content) return { ok: false, error: "Message content cannot be empty." };
    if (from === to) return { ok: false, error: "Cannot send a message to yourself." };

    const sender = this.members.get(from);
    if (!sender) return { ok: false, error: `Unknown sender '${from}'.` };

    // 策略边界 1：clean 洁净室成员物理锁死仅可向 lead 发消息，防止确认偏误横向传染
    if (sender.mode === "clean" && to !== "lead") {
      return {
        ok: false,
        error: `Isolation policy: clean-mode member '${from}' may only message 'lead' (got '${to}').`,
      };
    }

    let recipients: string[] = [];
    if (to === "all") {
      recipients = Array.from(this.members.values())
        .filter((m) => m.memberId !== from && m.mode === "team")
        .map((m) => m.memberId);
    } else {
      const target = this.members.get(to);
      if (!target) {
        return { ok: false, error: `Unknown recipient '${to}'.` };
      }
      // 策略边界 2：非 lead 成员不能向 clean 洁净室成员投递消息
      if (target.mode === "clean" && from !== "lead") {
        return {
          ok: false,
          error: `Isolation policy: '${target.memberId}' is running in clean mode and only accepts messages from 'lead'.`,
        };
      }
      recipients = [target.memberId];
    }

    // 聊天风暴限流（仅约束非 lead 的主动消息；idle_report 结项直报始终豁免）
    if (from !== "lead" && input.kind !== "idle_report" && !input.bypassRateLimit) {
      const consec = this.consecutiveMsgOnly.get(from) ?? 0;
      if (consec >= MAX_CONSECUTIVE_MSG_ONLY) {
        return {
          ok: false,
          error: `Chat-storm guard: '${from}' sent ${consec} consecutive messages without running concrete tools. Execute concrete work before sending another message.`,
        };
      }
      const totalOut = this.outboundCounts.get(from) ?? 0;
      if (totalOut >= MAX_OUTBOUND_PER_MEMBER) {
        return {
          ok: false,
          error: `Chat-storm guard: '${from}' reached outbound message cap (${MAX_OUTBOUND_PER_MEMBER}). Complete your turn and deliver your final report.`,
        };
      }
      this.consecutiveMsgOnly.set(from, consec + 1);
      this.outboundCounts.set(from, totalOut + 1);
    }

    const cleanAttachments = (input.attachments ?? [])
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 4);

    const record: CollabMessageRecord = {
      seq: ++this.seq,
      id: `msg-${this.seq}`,
      ts: Date.now(),
      from,
      to,
      kind: input.kind,
      content,
      ...(cleanAttachments.length > 0 ? { attachments: cleanAttachments } : {}),
      ...(input.urgent ? { urgent: true } : {}),
      ...(input.task_id ? { task_id: input.task_id } : {}),
    };

    this.messages.push(record);
    try {
      fs.appendFileSync(this.mailboxPath, `${JSON.stringify(record)}\n`, "utf-8");
    } catch {
      // 落盘失败不阻断内存路由
    }

    return { ok: true, message: record, recipients };
  }

  /** 将指定消息对某接收者标记为已读（例如 urgent steer 直投后避免在 tool_result 尾部重复注入） */
  markReadUpTo(recipientId: string, seq: number): void {
    const cur = this.readCursors.get(recipientId) ?? 0;
    if (seq > cur) this.readCursors.set(recipientId, seq);
  }

  /** 拉取并标记已读某成员的未读消息队列 */
  drainUnread(recipientId: string): CollabMessageRecord[] {
    const member = this.members.get(recipientId);
    if (!member) return [];
    const cursor = this.readCursors.get(recipientId) ?? 0;
    const unread = this.messages.filter((m) => {
      if (m.seq <= cursor || m.from === recipientId) return false;
      if (m.to === recipientId) return true;
      if (m.to === "all" && member.mode === "team") return true;
      return false;
    });
    if (unread.length > 0) {
      this.readCursors.set(recipientId, unread[unread.length - 1].seq);
    }
    return unread;
  }

  /** 获取最近 N 条全部消息（用于复盘/诊断，不移动任何游标） */
  getRecentMessages(limit = 20): CollabMessageRecord[] {
    return this.messages.slice(-Math.max(1, limit));
  }
}

/**
 * 将未读信箱消息格式化为紧凑 `<team_inbox>` 注入块：
 * 显式标注发送者与消息类型，并经 `judgeReadFileRef` 解析安全文件切片（自动封锁 `.control/`），
 * 仅追加在 `tool_result` 尾部或作为 `idle` 唤醒 `prompt`，严格保护 KV-Cache 前缀。
 */
export function formatTeamInboxBlock(
  messages: CollabMessageRecord[],
  challengeDir: string,
  opts?: { blockPeerWorkers?: boolean },
): string {
  if (messages.length === 0) return "";
  const lines: string[] = [`<team_inbox count="${messages.length}">`];
  for (const m of messages) {
    const header = `[${m.id} | from=${m.from} -> to=${m.to} | kind=${m.kind}${m.urgent ? " | URGENT" : ""}${m.task_id ? ` | task=${m.task_id}` : ""}]`;
    lines.push(header, m.content);
    if (m.attachments?.length) {
      for (const ref of m.attachments.slice(0, 3)) {
        // clean 模式下同样阻止借附件指针窥探兄弟 workers/ 或 .pinwhy/
        if (
          opts?.blockPeerWorkers &&
          (/^(?:\.\/)?workers(?:\/|$)/.test(ref) || /^(?:\.\/)?\.pinwhy(?:\/|$)/.test(ref))
        ) {
          continue;
        }
        const excerpt = judgeReadFileRef(challengeDir, ref, 60);
        if (!excerpt.startsWith("Error:")) {
          lines.push(excerpt);
        }
      }
    }
    lines.push("");
  }
  lines.push("</team_inbox>");
  return lines.join("\n").trim();
}

interface InternalTaskEntry {
  id: string;
  title: string;
  description: string;
  rawStatus: "open" | "in_progress" | "done" | "abandoned";
  owner?: string;
  blocked_by: string[];
  claimable: boolean;
  result_summary?: string;
  evidence_paths?: string[];
  created_ts: number;
  updated_ts: number;
}

/**
 * 共享 DAG 任务板（投影于 `ChallengeStateStore` 的 Pinwhy `intent` 单一事实源）：
 * - 每条任务在 Pinwhy 中落盘对应原生 `intent` 节点，绝不另建重复的 `tasks.json`；
 * - 动态计算 `blocked` 态（任意前置依赖未 `done` 即为 `blocked`），依赖满足后自动解锁并通知 Lead；
 * - 默认 `claimable: false` 由 Lead 统筹派活，显式标 `claimable: true` 时允许 `team` 队友自治认领。
 */
export class SharedTaskBoard {
  private readonly store: ChallengeStateStore;
  private readonly tasks = new Map<string, InternalTaskEntry>();

  constructor(store: ChallengeStateStore) {
    this.store = store;
  }

  private toPublicRecord(entry: InternalTaskEntry): CollabTaskRecord {
    const isBlocked =
      entry.rawStatus === "open" &&
      entry.blocked_by.some((depId) => {
        const dep = this.tasks.get(depId);
        return dep !== undefined && dep.rawStatus !== "done";
      });
    return {
      id: entry.id,
      title: entry.title,
      description: entry.description,
      status: isBlocked ? "blocked" : entry.rawStatus,
      ...(entry.owner ? { owner: entry.owner } : {}),
      blocked_by: [...entry.blocked_by],
      claimable: entry.claimable,
      ...(entry.result_summary ? { result_summary: entry.result_summary } : {}),
      ...(entry.evidence_paths?.length ? { evidence_paths: [...entry.evidence_paths] } : {}),
      created_ts: entry.created_ts,
      updated_ts: entry.updated_ts,
    };
  }

  createTask(input: {
    title: string;
    description?: string;
    owner?: string;
    blocked_by?: string[];
    claimable?: boolean;
  }): CollabTaskRecord {
    const title = input.title.trim().slice(0, 120) || "Untitled task";
    const description = (input.description ?? title).trim().slice(0, 600);
    const blockedBy = Array.from(new Set((input.blocked_by ?? []).map((s) => s.trim()).filter(Boolean))).filter((id) =>
      this.tasks.has(id),
    );
    const claimable = Boolean(input.claimable);
    const now = Date.now();
    const detail = [
      description,
      blockedBy.length > 0 ? `[blocked_by=${blockedBy.join(",")}]` : "",
      claimable ? "[claimable=true]" : "",
    ]
      .filter(Boolean)
      .join(" ");

    const intent = this.store.createIntent(title, detail);
    const entry: InternalTaskEntry = {
      id: intent.id,
      title,
      description,
      rawStatus: input.owner ? "in_progress" : "open",
      owner: input.owner,
      blocked_by: blockedBy,
      claimable,
      created_ts: now,
      updated_ts: now,
    };
    this.tasks.set(entry.id, entry);
    return this.toPublicRecord(entry);
  }

  getTask(taskId: string): CollabTaskRecord | undefined {
    const e = this.tasks.get(taskId);
    return e ? this.toPublicRecord(e) : undefined;
  }

  listTasks(): CollabTaskRecord[] {
    return Array.from(this.tasks.values()).map((e) => this.toPublicRecord(e));
  }

  updateTask(
    taskId: string,
    patch: {
      status?: "open" | "in_progress" | "done" | "abandoned";
      owner?: string;
      result_summary?: string;
      evidence_paths?: string[];
      claimable?: boolean;
    },
  ): { ok: true; task: CollabTaskRecord; unblocked: CollabTaskRecord[] } | { ok: false; error: string } {
    const entry = this.tasks.get(taskId);
    if (!entry) return { ok: false, error: `Unknown task '${taskId}'.` };

    const previouslyBlocked = new Set<string>();
    for (const t of this.tasks.values()) {
      if (this.toPublicRecord(t).status === "blocked") previouslyBlocked.add(t.id);
    }

    if (patch.status) entry.rawStatus = patch.status;
    if (patch.owner !== undefined) entry.owner = patch.owner || undefined;
    if (patch.result_summary !== undefined) entry.result_summary = patch.result_summary.trim().slice(0, 800);
    if (patch.evidence_paths !== undefined) {
      entry.evidence_paths = patch.evidence_paths.map((s) => s.trim()).filter(Boolean).slice(0, 6);
    }
    if (typeof patch.claimable === "boolean") entry.claimable = patch.claimable;
    entry.updated_ts = Date.now();

    if (patch.status === "done" || patch.status === "abandoned") {
      try {
        this.store.finishIntent(
          entry.id,
          patch.status === "done" ? "done" : "dead",
          entry.result_summary || `${patch.status} by ${entry.owner ?? "lead"}`,
        );
      } catch {
        // Ignore duplicate finish transitions
      }
    }

    const unblocked: CollabTaskRecord[] = [];
    if (entry.rawStatus === "done") {
      for (const t of this.tasks.values()) {
        if (previouslyBlocked.has(t.id)) {
          const pub = this.toPublicRecord(t);
          if (pub.status === "open") unblocked.push(pub);
        }
      }
    }

    return { ok: true, task: this.toPublicRecord(entry), unblocked };
  }

  /** 仅允许认领显式标记 `claimable=true` 且全部前置依赖已满足的任务 */
  claimNextClaimable(workerId: string): CollabTaskRecord | null {
    for (const entry of this.tasks.values()) {
      if (!entry.claimable || entry.rawStatus !== "open") continue;
      const pub = this.toPublicRecord(entry);
      if (pub.status !== "open") continue;
      entry.rawStatus = "in_progress";
      entry.owner = workerId;
      entry.updated_ts = Date.now();
      return this.toPublicRecord(entry);
    }
    return null;
  }

  /** 统一处理 `/internal/collab/tasks` 请求与权限校验，解耦运行时路由逻辑 */
  handleAction(opts: {
    senderId: string;
    isLead: boolean;
    senderMode?: CollabMode;
    body: Record<string, unknown>;
    roster: CollabMemberMeta[];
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
      const res = this.updateTask(taskId, {
        status:
          body.status === "open" || body.status === "in_progress" || body.status === "done" || body.status === "abandoned"
            ? body.status
            : undefined,
        owner: typeof body.owner === "string" ? body.owner : undefined,
        result_summary: typeof body.result_summary === "string" ? body.result_summary : undefined,
        evidence_paths: Array.isArray(body.evidence_paths) ? body.evidence_paths.map(String) : undefined,
        claimable: typeof body.claimable === "boolean" ? body.claimable : undefined,
      });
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
