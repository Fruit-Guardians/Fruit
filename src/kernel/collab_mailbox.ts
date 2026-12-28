/**
 * Collab V2 策略分层双向信箱与洁净室路径隔离守卫（L0 纯确定性核心模块）：
 * - `CollabMailbox`：将全部跨 Agent 消息追加持久化至 `challengeDir/mailbox.jsonl`，
 *   采用**逐条已投递序号集合**（而非单高水位游标），彻底消除紧急 `steer` 跳过并吞掉更早未读普通消息的缺陷；
 * - 物理强制 `mode="clean"` 单线隔离（仅允许与 `lead` 双向通信），并对非 Lead 成员实施聊天风暴限流；
 * - `isCleanIsolatedPath`：在 `path.resolve + realpathSync` 规范化之后判定路径是否落入兄弟 `workers/`、
 *   `.pinwhy/`、`.control/` 或 `mailbox.jsonl`，防止相对路径穿越（`foo/../workers/...`）与符号链接绕过。
 */
import fs from "node:fs";
import path from "node:path";
import { judgeReadFileRef } from "./evidence_index.js";

export { SharedTaskBoard, type CollabTaskRecord, type CollabTaskStatus } from "./collab_tasks.js";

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

export interface CollabMemberMeta {
  memberId: string;
  title: string;
  mode: CollabMode;
}

const MAX_CONSECUTIVE_MSG_ONLY = 3;
const MAX_OUTBOUND_PER_MEMBER = 24;
const MAX_MESSAGE_CHARS = 3_200;

/** 将可能不存在末级文件的目标路径沿最近存在祖先做 `realpathSync` 规范化，用于防符号链接与 `..` 穿越 */
function resolveCanonicalTargetPath(absPath: string): string {
  const normalized = path.resolve(absPath);
  const missingTail: string[] = [];
  let probe = normalized;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    missingTail.unshift(path.basename(probe));
    probe = parent;
  }
  try {
    const realBase = fs.realpathSync(probe);
    return missingTail.length > 0 ? path.join(realBase, ...missingTail) : realBase;
  } catch {
    return normalized;
  }
}

/**
 * 规范化洁净室路径隔离守卫（Fail-Closed）：
 * 在剥离 `:start-end` 行号切片并完成 `path.resolve` + `realpathSync` 规范化后，
 * 拦截所有落在 `challengeDir` 之外，或指向 `workers/`、`.pinwhy/`、`.control/`、`mailbox.jsonl` 的路径引用。
 */
export function isCleanIsolatedPath(challengeDir: string, rawRef: string): boolean {
  const trimmed = rawRef.trim();
  if (!trimmed) return true;
  const filePart = trimmed.replace(/:\d+(?:-\d+)?$/, "").trim();
  if (!filePart) return true;

  const realRoot = resolveCanonicalTargetPath(challengeDir);
  const candidateAbs = path.isAbsolute(filePart) ? filePart : path.resolve(realRoot, filePart);
  const canonicalTarget = resolveCanonicalTargetPath(candidateAbs);

  const rel = path.relative(realRoot, canonicalTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return true;
  }
  const posixRel = rel.split(path.sep).join("/");
  if (
    posixRel === "workers" ||
    posixRel.startsWith("workers/") ||
    posixRel === ".pinwhy" ||
    posixRel.startsWith(".pinwhy/") ||
    posixRel === ".control" ||
    posixRel.startsWith(".control/") ||
    posixRel === "mailbox.jsonl"
  ) {
    return true;
  }
  return false;
}

/**
 * 持久化双向信箱（`challengeDir/mailbox.jsonl`）：
 * - 使用 `joinedAtSeq` + `deliveredSeqs: Set<number>` 逐条确认投递，绝不因非连续 `steer` 丢失早先普通消息；
 * - 统一管理成员路由权限与防聊天风暴限流；所有发出消息即时落盘供 `inspect` 与 Studio 还原。
 */
export class CollabMailbox {
  private readonly mailboxPath: string;
  private readonly members = new Map<string, CollabMemberMeta>();
  private readonly messages: CollabMessageRecord[] = [];
  private readonly joinedAtSeq = new Map<string, number>();
  private readonly deliveredSeqs = new Map<string, Set<number>>();
  private readonly consecutiveMsgOnly = new Map<string, number>();
  private readonly outboundCounts = new Map<string, number>();
  private seq = 0;

  constructor(challengeDir: string) {
    fs.mkdirSync(challengeDir, { recursive: true });
    this.mailboxPath = path.join(challengeDir, "mailbox.jsonl");
    this.members.set("lead", { memberId: "lead", title: "Team Lead", mode: "team" });
    this.joinedAtSeq.set("lead", 0);
    this.deliveredSeqs.set("lead", new Set());
  }

  getMailboxPath(): string {
    return this.mailboxPath;
  }

  registerMember(meta: CollabMemberMeta): void {
    this.members.set(meta.memberId, meta);
    // 新成员仅消费加入之后的新消息，避免被历史广播刷屏
    if (!this.joinedAtSeq.has(meta.memberId)) {
      this.joinedAtSeq.set(meta.memberId, this.seq);
    }
    if (!this.deliveredSeqs.has(meta.memberId)) {
      this.deliveredSeqs.set(meta.memberId, new Set());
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

  /**
   * 仅确认某一条已实际成功投递的消息（例如 urgent steer 成功返回后）；
   * 严禁按高水位游标批量确认更早的未读普通消息。
   */
  markMessageDelivered(recipientId: string, seq: number): void {
    let set = this.deliveredSeqs.get(recipientId);
    if (!set) {
      set = new Set();
      this.deliveredSeqs.set(recipientId, set);
    }
    set.add(seq);
  }

  /** 无副作用查看指定成员当前全部未投递消息 */
  peekUnread(recipientId: string): CollabMessageRecord[] {
    const member = this.members.get(recipientId);
    if (!member) return [];
    const joinedAt = this.joinedAtSeq.get(recipientId) ?? 0;
    const delivered = this.deliveredSeqs.get(recipientId);
    return this.messages.filter((m) => {
      if (m.seq <= joinedAt || m.from === recipientId) return false;
      if (delivered?.has(m.seq)) return false;
      if (m.to === recipientId) return true;
      if (m.to === "all" && member.mode === "team") return true;
      return false;
    });
  }

  /** 快速检测指定成员是否存在未读消息（供 Lead 终态检查使用，不消费消息） */
  hasUnread(recipientId: string): boolean {
    return this.peekUnread(recipientId).length > 0;
  }

  /** 拉取并逐条标记已投递某成员的全部未读消息 */
  drainUnread(recipientId: string): CollabMessageRecord[] {
    const unread = this.peekUnread(recipientId);
    if (unread.length === 0) return [];
    let set = this.deliveredSeqs.get(recipientId);
    if (!set) {
      set = new Set();
      this.deliveredSeqs.set(recipientId, set);
    }
    for (const m of unread) {
      set.add(m.seq);
    }
    return unread;
  }

  /** 获取最近 N 条全部消息（用于复盘/诊断，不改变投递状态） */
  getRecentMessages(limit = 20): CollabMessageRecord[] {
    return this.messages.slice(-Math.max(1, limit));
  }
}

/**
 * 将未读信箱消息格式化为紧凑 `<team_inbox>` 注入块：
 * 显式标注发送者与消息类型，并经规范化路径守卫 + `judgeReadFileRef` 解析安全文件切片（自动封锁 `.control/`），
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
      let included = 0;
      for (const ref of m.attachments) {
        if (included >= 3) break;
        // clean 模式下经规范化真实路径守卫拦截兄弟 workers/、.pinwhy/、.control/ 与 mailbox.jsonl
        if (opts?.blockPeerWorkers && isCleanIsolatedPath(challengeDir, ref)) {
          continue;
        }
        const excerpt = judgeReadFileRef(challengeDir, ref, 60);
        if (!excerpt.startsWith("Error:")) {
          lines.push(excerpt);
          included += 1;
        }
      }
    }
    lines.push("");
  }
  lines.push("</team_inbox>");
  return lines.join("\n").trim();
}
