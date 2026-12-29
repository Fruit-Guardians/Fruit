/**
 * Collab V2 策略分层双向信箱与洁净室路径隔离守卫（L0 纯确定性核心模块）：
 * - `CollabMailbox`：将全部跨 Agent 消息追加持久化至 `challengeDir/mailbox.jsonl`，
 *   启动时扫描既有 `mailbox.jsonl` 继承单调序号基线，杜绝跨 Pass 重生重复 `msg-1`；
 * - 逐条投递与二阶段在途租约（R2-3）：使用 `deliveredSeqs` + `inFlightSeqs` 协同管理，
 *   `urgent` steer 发起前先 `claimInFlight` 避免并发 `inbox` 重复消费，成功 `commitInFlight`、失败 `releaseInFlight`；
 * - 预算分页消费（R2-2）：`drainUnreadBudgeted` 仅确认本页实际装得下的消息，溢出消息保留未读不丢失；
 * - `isCleanIsolatedPath`：经 `path.resolve + realpathSync` 规范化封锁 `workers/`、`.pinwhy/`、`.control/` 与 `mailbox.jsonl`。
 */
import fs from "node:fs";
import path from "node:path";
import { judgeReadFileRef } from "./evidence_index.js";

export { SharedTaskBoard, type CollabTaskRecord, type CollabTaskStatus } from "./collab_tasks.js";

export type CollabMode = "team" | "clean";

/** 成员回合的确定性结算状态：严禁将达到轮次上限、异常中断或空回复伪装为正常完成 */
export type WorkerTurnOutcome = "completed" | "max_turns" | "aborted" | "empty";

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
  /** 发送者跨 Pass 全局唯一主体 ID（如 s1-p1-w1 / lead:p1），用于历史审计与 Studio 归属区分 */
  from_principal?: string;
  to: string;
  kind: CollabMessageKind;
  content: string;
  attachments?: string[];
  urgent?: boolean;
  task_id?: string;
  /** 仅用于 idle_report：区分自然结束、轮次打满、中断与空回复 */
  turn_outcome?: WorkerTurnOutcome;
  /** 模型末轮原始 stopReason（如 stop / aborted / error） */
  stop_reason?: string;
  /** 消息或报告正文超出 inline 上限被截断时必为 true，配合 raw_chars 与 full_report_path 保证零静默截断 */
  truncated?: boolean;
  raw_chars?: number;
  full_report_path?: string;
}

export interface CollabMemberMeta {
  memberId: string;
  /** 跨 Pass 唯一主体 ID（如 s1-p1-w1 / lead:p1） */
  principalId?: string;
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

const CLEAN_ISOLATED_ARTIFACT_RE = /^artifacts\/(?:exec_|live_|report_|msg_|pinwhy_snapshot\.md)/i;

/**
 * 规范化洁净室路径隔离守卫（Fail-Closed）：
 * 在剥离 `:start-end` 行号切片并完成 `path.resolve` + `realpathSync` 规范化后，
 * 拦截所有落在 `challengeDir` 之外，或指向 `workers/`、`.pinwhy/`、`.control/`、`mailbox.jsonl`、
 * 运行日志（`trace.jsonl` / `llm_proxy.jsonl` / `.pi-sessions/`）及既有 Agent 叙事产物的路径引用。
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
    posixRel === "mailbox.jsonl" ||
    posixRel === "trace.jsonl" ||
    posixRel === "llm_proxy.jsonl" ||
    /(?:^|\/)(?:\.pi-sessions|\.pi-agent)(?:\/|$)/i.test(posixRel) ||
    CLEAN_ISOLATED_ARTIFACT_RE.test(posixRel)
  ) {
    return true;
  }
  return false;
}

/** 启动时读取既有 `mailbox.jsonl` 最大 seq，保证同一 Challenge 跨 Pass 续跑时消息序号全局单调不冲突（R2-1） */
function readExistingMaxMailboxSeq(mailboxPath: string): number {
  if (!fs.existsSync(mailboxPath)) return 0;
  try {
    const raw = fs.readFileSync(mailboxPath, "utf-8");
    let maxSeq = 0;
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as { seq?: unknown; id?: unknown };
        if (typeof parsed.seq === "number" && Number.isFinite(parsed.seq) && parsed.seq > maxSeq) {
          maxSeq = parsed.seq;
        } else if (typeof parsed.id === "string") {
          const m = /^msg-(\d+)$/.exec(parsed.id);
          if (m && Number(m[1]) > maxSeq) maxSeq = Number(m[1]);
        }
      } catch {
        // 忽略尾行残缺 JSON
      }
    }
    return maxSeq;
  } catch {
    return 0;
  }
}

export function estimateMessagePayloadChars(msg: CollabMessageRecord): number {
  return msg.content.length + 180 + (msg.attachments?.length ?? 0) * 80;
}

/**
 * 持久化双向信箱（`challengeDir/mailbox.jsonl`）：
 * - 跨 Pass 全局单调 `seq`，历史 `mailbox.jsonl` 审计绝不产生重复 `msg-1`；
 * - 使用 `deliveredSeqs` + `inFlightSeqs` 双集合实现「逐条确认 + 紧急 steer 在途互斥」，防吞消息与重复投递；
 * - 支持按字符预算分页消费，绝不把截断丢失的消息提前标记已读。
 */
export class CollabMailbox {
  private readonly challengeDir: string;
  private readonly artifactsDir: string;
  private readonly mailboxPath: string;
  private readonly members = new Map<string, CollabMemberMeta>();
  private readonly messages: CollabMessageRecord[] = [];
  private readonly joinedAtSeq = new Map<string, number>();
  private readonly deliveredSeqs = new Map<string, Set<number>>();
  private readonly inFlightSeqs = new Map<string, Set<number>>();
  private readonly consecutiveMsgOnly = new Map<string, number>();
  private readonly outboundCounts = new Map<string, number>();
  private seq: number;

  constructor(challengeDir: string, opts?: { leadPrincipal?: string }) {
    fs.mkdirSync(challengeDir, { recursive: true });
    this.challengeDir = challengeDir;
    this.artifactsDir = path.join(challengeDir, "artifacts");
    this.mailboxPath = path.join(challengeDir, "mailbox.jsonl");
    this.seq = readExistingMaxMailboxSeq(this.mailboxPath);
    this.members.set("lead", {
      memberId: "lead",
      principalId: opts?.leadPrincipal ?? "lead",
      title: "Team Lead",
      mode: "team",
    });
    this.joinedAtSeq.set("lead", this.seq);
    this.deliveredSeqs.set("lead", new Set());
    this.inFlightSeqs.set("lead", new Set());
  }

  getMailboxPath(): string {
    return this.mailboxPath;
  }

  registerMember(meta: CollabMemberMeta): void {
    this.members.set(meta.memberId, meta);
    if (!this.joinedAtSeq.has(meta.memberId)) {
      this.joinedAtSeq.set(meta.memberId, this.seq);
    }
    if (!this.deliveredSeqs.has(meta.memberId)) {
      this.deliveredSeqs.set(meta.memberId, new Set());
    }
    if (!this.inFlightSeqs.has(meta.memberId)) {
      this.inFlightSeqs.set(meta.memberId, new Set());
    }
  }

  getMember(memberId: string): CollabMemberMeta | undefined {
    return this.members.get(memberId);
  }

  recordConcreteWork(memberId: string): void {
    this.consecutiveMsgOnly.set(memberId, 0);
  }

  listVisibleRoster(viewerId: string): CollabMemberMeta[] {
    const viewer = this.members.get(viewerId);
    if (viewer?.mode === "clean") {
      return [this.members.get("lead")!, viewer].filter(Boolean);
    }
    return Array.from(this.members.values()).filter((m) => m.mode === "team" || viewerId === "lead");
  }

  getMessageCount(): number {
    return this.messages.length;
  }

  postMessage(input: {
    from: string;
    to: string;
    kind: CollabMessageKind;
    content: string;
    attachments?: string[];
    urgent?: boolean;
    task_id?: string;
    bypassRateLimit?: boolean;
    turn_outcome?: WorkerTurnOutcome;
    stop_reason?: string;
    truncated?: boolean;
    raw_chars?: number;
    full_report_path?: string;
    /** 广播 to='all' 时需要排除的不可达/已永久关闭成员，防止产出零有效收件人的假成功死信 */
    excludeRecipients?: Set<string>;
  }): { ok: true; message: CollabMessageRecord; recipients: string[] } | { ok: false; error: string } {
    const from = input.from.trim();
    const to = input.to.trim();
    const rawContent = input.content.trim();
    if (!from || !to) return { ok: false, error: "Both 'from' and 'to' are required." };
    if (!rawContent) return { ok: false, error: "Message content cannot be empty." };
    if (from === to) return { ok: false, error: "Cannot send a message to yourself." };

    const sender = this.members.get(from);
    if (!sender) return { ok: false, error: `Unknown sender '${from}'.` };

    if (sender.mode === "clean" && to !== "lead") {
      return {
        ok: false,
        error: `Isolation policy: clean-mode member '${from}' may only message 'lead' (got '${to}').`,
      };
    }

    let recipients: string[] = [];
    if (to === "all") {
      recipients = Array.from(this.members.values())
        .filter((m) => m.memberId !== from && m.mode === "team" && !input.excludeRecipients?.has(m.memberId))
        .map((m) => m.memberId);
      // P1-3 硬不变量：广播若无任何可达的 team 成员，严禁写入死信并返回 ok=true，直接给出可执行纠偏提示
      if (recipients.length === 0) {
        const reachableClean = Array.from(this.members.values())
          .filter((m) => m.memberId !== from && m.mode === "clean" && !input.excludeRecipients?.has(m.memberId))
          .map((m) => m.memberId);
        if (from === "lead" && reachableClean.length > 0) {
          return {
            ok: false,
            error: `No eligible team-mode recipients for to='all'. Active clean-mode member(s) [${reachableClean.join(", ")}] are excluded from broadcasts; message each clean member explicitly by worker_id.`,
          };
        }
        return {
          ok: false,
          error: "No eligible active team-mode recipients for to='all'.",
        };
      }
    } else {
      const target = this.members.get(to);
      if (!target) return { ok: false, error: `Unknown recipient '${to}'.` };
      if (target.mode === "clean" && from !== "lead") {
        return {
          ok: false,
          error: `Isolation policy: '${target.memberId}' is running in clean mode and only accepts messages from 'lead'.`,
        };
      }
      recipients = [target.memberId];
    }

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

    const nextSeq = ++this.seq;
    let content = rawContent;
    let truncated = Boolean(input.truncated);
    let rawChars = input.raw_chars ?? rawContent.length;
    let fullReportPath = input.full_report_path;

    // P1-4 硬不变量：任何超出 inline 上限的消息/报告绝不静默截断，必落盘完整全文并回传 truncated/raw_chars/full_report_path
    if (rawContent.length > MAX_MESSAGE_CHARS) {
      truncated = true;
      rawChars = Math.max(rawChars, rawContent.length);
      content = rawContent.slice(0, MAX_MESSAGE_CHARS);
      if (!fullReportPath) {
        try {
          fs.mkdirSync(this.artifactsDir, { recursive: true });
          const safeFrom = (sender.principalId ?? from).replace(/[^a-zA-Z0-9._-]/g, "_");
          const absPath = path.join(this.artifactsDir, `msg_${nextSeq}_${safeFrom}.md`);
          fs.writeFileSync(absPath, rawContent, "utf-8");
          fullReportPath = path.relative(this.challengeDir, absPath);
        } catch {
          // 落盘失败仍保留 truncated + raw_chars 诚实标识
        }
      }
    }

    const record: CollabMessageRecord = {
      seq: nextSeq,
      id: `msg-${nextSeq}`,
      ts: Date.now(),
      from,
      ...(sender.principalId ? { from_principal: sender.principalId } : {}),
      to,
      kind: input.kind,
      content,
      ...(cleanAttachments.length > 0 ? { attachments: cleanAttachments } : {}),
      ...(input.urgent ? { urgent: true } : {}),
      ...(input.task_id ? { task_id: input.task_id } : {}),
      ...(input.turn_outcome ? { turn_outcome: input.turn_outcome } : {}),
      ...(input.stop_reason ? { stop_reason: input.stop_reason } : {}),
      ...(truncated ? { truncated: true, raw_chars: rawChars } : {}),
      ...(fullReportPath ? { full_report_path: fullReportPath } : {}),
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
   * 外部控制面向 Lead 投递高优指令（不注册虚拟成员，绝不污染 `listVisibleRoster` 或 `to='all'` 广播）：
   * 写入 `mailbox.jsonl` 后返回记录，由 `CollabRuntime` 以 `message_seq` 关联 `CollabEventBus`，
   * 保证无论 Lead 正在跑工具（被动 `<team_inbox>`）还是阻塞等待（`team_wait`/自动唤醒），都能精确单次送达。
   */
  postControlMessageToLead(rawText: string): CollabMessageRecord | null {
    const cleaned = rawText.trim();
    if (!cleaned) return null;
    const nextSeq = ++this.seq;
    let content = cleaned;
    let truncated = false;
    let fullReportPath: string | undefined;
    if (cleaned.length > MAX_MESSAGE_CHARS) {
      truncated = true;
      content = cleaned.slice(0, MAX_MESSAGE_CHARS);
      try {
        fs.mkdirSync(this.artifactsDir, { recursive: true });
        const absPath = path.join(this.artifactsDir, `msg_${nextSeq}_control.md`);
        fs.writeFileSync(absPath, cleaned, "utf-8");
        fullReportPath = path.relative(this.challengeDir, absPath);
      } catch {
        // 落盘失败仍保留 truncated 标记
      }
    }
    const record: CollabMessageRecord = {
      seq: nextSeq,
      id: `msg-${nextSeq}`,
      ts: Date.now(),
      from: "control",
      to: "lead",
      kind: "directive",
      content,
      ...(truncated ? { truncated: true, raw_chars: cleaned.length } : {}),
      ...(fullReportPath ? { full_report_path: fullReportPath } : {}),
    };
    this.messages.push(record);
    try {
      fs.appendFileSync(this.mailboxPath, `${JSON.stringify(record)}\n`, "utf-8");
    } catch {
      // Ignore append error
    }
    return record;
  }

  isDelivered(recipientId: string, seq: number): boolean {
    return this.deliveredSeqs.get(recipientId)?.has(seq) ?? false;
  }

  /** 逐条确认指定消息已成功投递（绝不影响更早未读消息） */
  markMessageDelivered(recipientId: string, seq: number): void {
    this.inFlightSeqs.get(recipientId)?.delete(seq);
    let set = this.deliveredSeqs.get(recipientId);
    if (!set) {
      set = new Set();
      this.deliveredSeqs.set(recipientId, set);
    }
    set.add(seq);
  }

  /** 二阶段在途租约：发起 urgent steer 前先声明在途，防止并发 inbox 消费导致同一条消息被双通道重复投递（R2-3） */
  claimInFlight(recipientId: string, seq: number): boolean {
    if (this.deliveredSeqs.get(recipientId)?.has(seq)) return false;
    let inFlight = this.inFlightSeqs.get(recipientId);
    if (!inFlight) {
      inFlight = new Set();
      this.inFlightSeqs.set(recipientId, inFlight);
    }
    if (inFlight.has(seq)) return false;
    inFlight.add(seq);
    return true;
  }

  /** steer RPC 成功后提交在途租约为已投递 */
  commitInFlight(recipientId: string, seq: number): void {
    this.markMessageDelivered(recipientId, seq);
  }

  /** steer RPC 失败后释放租约，使消息立刻回到未读视图供 tool_result 或回合结算补投 */
  releaseInFlight(recipientId: string, seq: number): void {
    this.inFlightSeqs.get(recipientId)?.delete(seq);
  }

  /** 无副作用查看指定成员当前可投递的未读消息（自动跳过已投递与在途 steer 租约中的消息） */
  peekUnread(recipientId: string): CollabMessageRecord[] {
    const member = this.members.get(recipientId);
    if (!member) return [];
    const joinedAt = this.joinedAtSeq.get(recipientId) ?? 0;
    const delivered = this.deliveredSeqs.get(recipientId);
    const inFlight = this.inFlightSeqs.get(recipientId);
    return this.messages.filter((m) => {
      if (m.seq <= joinedAt || m.from === recipientId) return false;
      if (delivered?.has(m.seq) || inFlight?.has(m.seq)) return false;
      if (m.to === recipientId) return true;
      if (m.to === "all" && member.mode === "team") return true;
      return false;
    });
  }

  hasUnread(recipientId: string): boolean {
    return this.peekUnread(recipientId).length > 0;
  }

  /** 按字符预算分页消费未读消息：只标记本页实际交付的消息已读，溢出消息留待下一页（R2-2） */
  drainUnreadBudgeted(
    recipientId: string,
    maxChars = 10_000,
  ): { messages: CollabMessageRecord[]; remainingCount: number } {
    const unread = this.peekUnread(recipientId);
    if (unread.length === 0) return { messages: [], remainingCount: 0 };

    const taken: CollabMessageRecord[] = [];
    let usedChars = 0;
    for (const m of unread) {
      const est = estimateMessagePayloadChars(m);
      if (taken.length > 0 && usedChars + est > maxChars) break;
      taken.push(m);
      usedChars += est;
      this.markMessageDelivered(recipientId, m.seq);
    }
    return { messages: taken, remainingCount: unread.length - taken.length };
  }

  /** 拉取并逐条标记已投递某成员的全部未读消息 */
  drainUnread(recipientId: string): CollabMessageRecord[] {
    return this.drainUnreadBudgeted(recipientId, Number.POSITIVE_INFINITY).messages;
  }

  getRecentMessages(limit = 20): CollabMessageRecord[] {
    return this.messages.slice(-Math.max(1, limit));
  }
}

/**
 * 将未读信箱消息格式化为紧凑 `<team_inbox>` 注入块：
 * 显式标注发送者与消息类型，并经规范化路径守卫 + `judgeReadFileRef` 解析安全文件切片（自动封锁 `.control/`）。
 */
export function formatTeamInboxBlock(
  messages: CollabMessageRecord[],
  challengeDir: string,
  opts?: { blockPeerWorkers?: boolean; remainingCount?: number },
): string {
  if (messages.length === 0) return "";
  const moreAttr = opts?.remainingCount && opts.remainingCount > 0 ? ` remaining="${opts.remainingCount}"` : "";
  const lines: string[] = [`<team_inbox count="${messages.length}"${moreAttr}>`];
  for (const m of messages) {
    const outcomeTag = m.turn_outcome ? ` | outcome=${m.turn_outcome}` : "";
    const truncTag = m.truncated ? ` | TRUNCATED(${m.content.length}/${m.raw_chars ?? "?"})` : "";
    const header = `[${m.id} | from=${m.from} -> to=${m.to} | kind=${m.kind}${outcomeTag}${truncTag}${m.urgent ? " | URGENT" : ""}${m.task_id ? ` | task=${m.task_id}` : ""}]`;
    lines.push(header, m.content);
    if (m.truncated) {
      lines.push(
        m.full_report_path
          ? `[Truncated: showing ${m.content.length}/${m.raw_chars ?? "?"} chars; full text archived at ${m.full_report_path}]`
          : `[Truncated: showing ${m.content.length}/${m.raw_chars ?? "?"} chars]`,
      );
    }
    if (m.attachments?.length) {
      let included = 0;
      for (const ref of m.attachments) {
        if (included >= 3) break;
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
  if (opts?.remainingCount && opts.remainingCount > 0) {
    lines.push(`[Note: ${opts.remainingCount} additional unread message(s) queued for next turn/wait.]`);
  }
  lines.push("</team_inbox>");
  return lines.join("\n").trim();
}
