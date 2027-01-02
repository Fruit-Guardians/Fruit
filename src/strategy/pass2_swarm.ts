/**
 * Pass 2 多 Peer 洁净分发编排器（Sapper-style peer swarm，最多 4 个独立 peer）：
 * - Pass 2 不继承 Pass 1 的对话、Lead 叙事、历史脚本或 artifacts，只从「任务目标 + KG 快照」重塑；
 * - 最多分发 4 个独立 clean peer（各自独立工作区 + 独立 Pi 会话），通过共享 peer 信箱 / 任务板双向通信避免重复工作；
 * - 每个 peer 停滞时按需拉取一个空白的 Sparse Critic（不继承当前 peer 上下文）审其思路，建议经 [TEAM SYNC] 回流；
 * - 所有 peer 共享本 Attempt 的唯一容器与状态存储，绝不并发关闭或覆盖其他 peer 的目标环境。
 */
import fs from "node:fs";
import path from "node:path";
import { attemptLogPath, readAttemptLog } from "../kernel/state/attempt_coverage.js";
import { CollabMailbox, formatTeamInboxBlock, type CollabMessageKind } from "../kernel/collab/collab_mailbox.js";
import { SharedTaskBoard } from "../kernel/collab/collab_tasks.js";
import { renderPass2ColdLists } from "../kernel/state/pass2_cold_lists.js";
import { derivePass2PerspectiveLock } from "../kernel/state/perspective_lock.js";
import type { PiRpcWorker } from "../kernel/runtime/pi_runner.js";
import type { Pass2PerspectiveLock, Pass2SwarmContext, Pass2SwarmResult } from "../kernel/core/types.js";
import { atomicWriteFileSync, isFlagGoalComplete } from "../kernel/core/utils.js";
import { formatCriticTeamSyncNotice, MAX_CRITIC_BRIEF_CHARS } from "./critic.js";

export const MAX_PASS2_PEERS = 4;
const TURN_TOOL_BUDGET = 240;
const CRITIC_STAGNATION_TOOL_TURNS = 28;
const CRITIC_MIN_ELAPSED_MS = 8 * 60_000;
const CRITIC_MIN_REMAINING_MS = 5 * 60_000;
const PEER_IDLE_WAKE_MS = 25_000;

interface PeerState {
  id: string;
  index: number;
  title: string;
  worker?: PiRpcWorker;
  status: "starting" | "running" | "idle" | "done" | "error" | "closed";
  toolTicks: number;
  lastProgressTick: number;
  turns: number;
  firstStartedAtMs: number;
  lastActiveAtMs: number;
  wakeResolve?: () => void;
  advisories: string[];
  criticTriggered: boolean;
  loopPromise?: Promise<void>;
}

export interface Pass2PeerPromptInput {
  challenge: Pass2SwarmContext["challenge"];
  store: Pass2SwarmContext["store"];
  preflight: Pass2SwarmContext["preflight"];
  peerId: string;
  peerIds: string[];
  workerDir: string;
  roDir: string;
  /** 该 peer 的显式异构模型（如 minimax-m4）；空表示走默认模型 */
  peerModel?: string;
  /** 是否存在异构模型；存在时不再触发单模型视角锁 */
  heteroModel?: string;
  /** 运行时已创建的 L0 视角锁（单模型兜底） */
  perspectiveLock?: Pass2PerspectiveLock;
}

/** 解析 Pass 2 分发数量：profile.pass2Workers 决定，但硬上限 4，至少 1 个 */
export function resolvePass2PeerCount(profilePass2Workers?: number): number {
  const n = Math.floor(Number(profilePass2Workers ?? MAX_PASS2_PEERS));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(MAX_PASS2_PEERS, n);
}

/** 组装 Pass 2 peer 初始提示：只包含目标、环境客观简报与 KG 快照，不注入任何 Pass 1 历史/叙事/脚本指针 */
export function buildPass2PeerPrompt(input: Pass2PeerPromptInput): string {
  const { challenge: ch, store, preflight, peerId, peerIds, workerDir, roDir } = input;
  const accepted = store.acceptedFlagCount();
  const assets = store.getAssets();
  const coldLists = renderPass2ColdLists({
    challengeDir: store.challengeDir,
    assets,
    acceptedFlags: accepted,
  });
  const derivedLock =
    input.perspectiveLock ??
    (input.heteroModel
      ? undefined
      : derivePass2PerspectiveLock(
          // 视角锁依据 Pass 1 历史尝试推导，必须跨 Epoch（Pass 2 新容器会递增 instance_epoch）
          readAttemptLog(attemptLogPath(store.challengeDir), "all", assets.instance_epoch, assets.attempts ?? []),
        ));
  const lines: string[] = [
    `Challenge: ${ch.unique_code} — ${ch.name}`,
    `Goal: capture ${ch.flag_count} flag(s) (currently ${accepted}/${ch.flag_count} accepted) for the authorized TSecBench target.`,
    `Role: Pass 2 Peer ${peerId} (${peerIds.length} independent clean-context peers total)`,
    `Model route: ${input.peerModel ? `${input.peerModel} (heterogeneous peer model family)` : "default profile model"}`,
    `Read-only shared inputs: ${roDir}`,
    `Your isolated writable workspace: ${workerDir}`,
    `Active targets: ${store.getActiveTargets().join(", ") || "(see cold lists)"}`,
    "",
    "## Clean-Context Reset (Pass 2)",
    "You deliberately inherit NO Pass 1 conversation, Lead narrative, unverified hypotheses, handoff, worker artifacts, or workspace files. You receive ONLY the objective goal and the three cold lists below (hard assets / untouched surface / dead ends). Do not ask for or reconstruct Pass 1 narrative; re-derive your own plan from first principles.",
    "",
    "## Environment Briefing",
    preflight.briefing.slice(0, 2200),
    "",
    "## Pass 2 Cold Lists (No Pass 1 Narrative)",
    coldLists,
    ...(derivedLock
      ? [
          "",
          "## L0 Perspective Lock (Hard-Enforced First Phase)",
          derivedLock.reason,
          `- FIRST TASK (mandatory): claim the L0 lock task${derivedLock.taskId ? ` [${derivedLock.taskId}]` : ` titled '${derivedLock.taskTitle}'`} via team_tasks(action='list') + team_tasks(action='claim') and work ONLY on: ${derivedLock.requiredDimension}.`,
          `- Until that L0 task is marked done with concrete evidence and result_summary via team_tasks(action='update', ...), L0 blocks black-box fuzz/injection commands (${derivedLock.blockedTools.join(", ")}).`,
          "- After the L0 lock task is done, proceed with normal hypotheses while keeping peer messages and shared task claims current.",
        ]
      : []),
    "",
    "## Pass 2 Peer Collaboration Contract",
    `Peers: ${peerIds.join(", ")}. You are peers, not a hierarchy; communicate directly with them to avoid duplicate work.`,
    "- Before starting a substantial direction, check `team_tasks(action='list')` and claim it with `team_tasks(action='create', title='...', description='...')` (creates a task owned by you), or announce your plan via `send_message(to='all', kind='update', content='...')`.",
    "- If a peer already created/claimed the same hypothesis or already reported a verified fact/dead-end, do NOT repeat it from scratch — reuse its result or ask a targeted question.",
    "- Immediately broadcast verified primitives, credentials, endpoints, and confirmed dead ends via `send_message(to='all', kind='finding'|'update', content='...')`; attach concrete evidence paths when useful.",
    "- Update your own task with `team_tasks(action='update', task_id='...', status='done'|'abandoned', result_summary='...', evidence_paths=[...])` when finished/blocked.",
    "- Keep messages concise and evidence-backed; do not dump long chain-of-thought.",
    "- Only read your own workspace and `ro/`; do not read previous Pass worker directories, artifacts, `.pinwhy`, `mailbox.jsonl`, or trace files.",
    "- Submit every verified candidate flag immediately with `submit_flag`; never wait for peers to do it for you.",
  ];
  return lines.join("\n");
}

export class Pass2SwarmRuntime {
  private readonly opts: Pass2SwarmContext;
  readonly mailbox: CollabMailbox;
  readonly taskBoard: SharedTaskBoard;
  private readonly peers = new Map<string, PeerState>();
  private readonly peerIds: string[];
  private readonly startedAtMs = Date.now();
  private readonly criticMinTurns: number;
  private readonly criticMinElapsedMs: number;
  private readonly criticMinRemainingMs: number;
  private progressMark = 0;
  private stop = false;
  private abortedByExternal = false;
  private messageCount = 0;
  private onOuterAbort?: () => void;
  private readonly heteroModel?: string;
  private perspectiveLock?: Pass2PerspectiveLock;
  private perspectiveLockTaskId?: string;

  constructor(opts: Pass2SwarmContext) {
    this.opts = opts;
    const count = resolvePass2PeerCount(opts.maxPeers);
    this.peerIds = Array.from(
      { length: count },
      (_, i) => `s${opts.slotId}-p2-p${i + 1}`,
    );
    this.mailbox = new CollabMailbox(opts.challengeDir, { leadPrincipal: "lead:p2-swarm" });
    for (const id of this.peerIds) {
      this.mailbox.registerMember({
        memberId: id,
        principalId: id,
        title: `Pass 2 Peer ${id.split("-").pop()}`,
        mode: "team",
      });
    }
    this.taskBoard = new SharedTaskBoard(opts.store);
    this.heteroModel = opts.pass2HeterogeneousModel?.trim() || undefined;
    // 主分支已移除里程碑资产（ADR-0013），Pass 2 peer 进度标尺改用「已验收 Flag + 已确认事实」增量
    this.progressMark = opts.store.confirmedFactCount() + opts.store.acceptedFlagCount();
    this.criticMinTurns = Math.max(1, opts.criticStagnationTurns ?? CRITIC_STAGNATION_TOOL_TURNS);
    this.criticMinElapsedMs = Math.max(0, opts.criticStagnationMinElapsedMs ?? CRITIC_MIN_ELAPSED_MS);
    this.criticMinRemainingMs = Math.max(0, opts.criticStagnationMinRemainingMs ?? CRITIC_MIN_REMAINING_MS);
  }

  private allFlagsCaptured(): boolean {
    return isFlagGoalComplete(this.opts.store.acceptedFlagCount(), this.opts.challenge.flag_count);
  }

  private remainingMs(): number {
    return Math.max(0, this.opts.getDeadlineMs() - Date.now());
  }

  private log(level: "INFO" | "WARN" | "RESET" | "ERROR", message: string, data?: Record<string, unknown>): void {
    this.opts.log(level, this.opts.challenge.unique_code, message);
    if (data) {
      this.opts.recordEvent(level, this.opts.challenge.unique_code, message, "team", { pass: 2, ...data });
    }
  }

  /**
   * 单模型兜底：若未配置异构 Pass 2 peer 模型且 Pass 1 大量黑盒探测，L0 创建可认领的
   * perspective-lock 任务并挂到所有 peer 的 worker 配置，env-and-scope-guard 在任务 done 前
   * 硬拦截黑盒 fuzz/注入命令。异构模型在场时不启用（避免不必要地锁住跨家族新视角）。
   */
  private setupPerspectiveLock(): void {
    if (this.heteroModel) return;
    const assets = this.opts.store.getAssets();
    // 同上：锁定维度由 Pass 1 历史尝试决定，跨 Epoch 聚合
    const attempts = readAttemptLog(
      attemptLogPath(this.opts.challengeDir),
      "all",
      assets.instance_epoch,
      assets.attempts ?? [],
    );
    const lock = derivePass2PerspectiveLock(attempts);
    if (!lock) return;
    const existing = this.taskBoard.listTasks().find((t) => t.title.startsWith("[L0 PERSPECTIVE LOCK]"));
    const task =
      existing ??
      this.taskBoard.createTask({
        title: lock.taskTitle,
        description: `${lock.requiredDimension}. Complete this locked dimension with concrete evidence, then mark the L0 lock task done to unlock black-box fuzzing. Reason: ${lock.reason}`,
        claimable: true,
      });
    this.perspectiveLock = { ...lock, taskId: task.id };
    this.perspectiveLockTaskId = task.id;
    this.log("INFO", `[PASS2][LOCK] L0 perspective lock task [${task.id}] created for ${attempts.length} Pass 1 attempts`, {
      action: "pass2_perspective_lock",
      task_id: task.id,
      pass1_attempts: lock.pass1Attempts,
      blackbox_attempts: lock.blackboxAttempts,
      blocked_tools: lock.blockedTools,
    });
  }

  private abortAllPeers(): void {
    for (const p of this.peers.values()) {
      if (p.worker?.isRunning()) void p.worker.abort().catch(() => undefined);
    }
  }

  private notifyPeer(peer: PeerState): void {
    if (peer.wakeResolve) {
      const resolve = peer.wakeResolve;
      peer.wakeResolve = undefined;
      resolve();
    }
  }

  private rosterSummary(): string {
    return Array.from(this.peers.values())
      .map((p) => `${p.id}[${p.status},${p.toolTicks}t]`)
      .join(", ");
  }

  private maybeTriggerCritic(peer: PeerState): void {
    if (
      !this.opts.runSparseCritic ||
      peer.criticTriggered ||
      this.stop ||
      this.allFlagsCaptured() ||
      this.opts.externalAbortSignal?.aborted
    ) {
      return;
    }
    const turnsSinceProgress = peer.toolTicks - peer.lastProgressTick;
    const elapsedMs = Date.now() - this.startedAtMs;
    const remainingMs = this.remainingMs();
    if (
      turnsSinceProgress < this.criticMinTurns ||
      elapsedMs < this.criticMinElapsedMs ||
      remainingMs <= this.criticMinRemainingMs
    ) {
      return;
    }
    peer.criticTriggered = true;
    const recentSummary = [
      `Pass 2 peer ${peer.id} (${peer.title}): ${turnsSinceProgress} tool calls without new milestone/flag (${Math.round(elapsedMs / 1000)}s elapsed, ${Math.round(remainingMs / 1000)}s remaining).`,
      `Peers: ${this.rosterSummary()}.`,
      `Shared task board: ${this.taskBoard.listTasks().filter((t) => t.status !== "done" && t.status !== "abandoned").slice(0, 8).map((t) => `[${t.id}](${t.status},${t.owner ?? "?"}) ${t.title}`).join("; ") || "(none)"}.`,
    ].join("\n");

    void this.opts
      .runSparseCritic({ trigger: "stagnation", pass: 2, recentSummary })
      .then((cRes) => {
        if (this.stop || this.allFlagsCaptured() || this.opts.externalAbortSignal?.aborted) return;
        if (cRes.ok && cRes.briefMarkdown) {
          let relArtifact: string | undefined;
          try {
            fs.mkdirSync(this.opts.store.artifactsDir, { recursive: true });
            const safeId = peer.id.replace(/[^a-zA-Z0-9._-]/g, "_");
            const fileName = `critic_brief_p2_stagnation_${safeId}.md`;
            atomicWriteFileSync(path.join(this.opts.store.artifactsDir, fileName), `${cRes.briefMarkdown}\n`);
            relArtifact = `artifacts/${fileName}`;
          } catch {
            // Archive failure is non-blocking
          }
          const notice = formatCriticTeamSyncNotice(cRes.briefMarkdown, relArtifact, MAX_CRITIC_BRIEF_CHARS);
          peer.advisories.push(notice);
          this.notifyPeer(peer);
          this.log("INFO", `[PASS2][CRITIC] blank reviewer advisory queued for ${peer.id} (${cRes.briefMarkdown.length} chars)`, {
            action: "pass2_critic_brief",
            trigger: "stagnation",
            worker_id: peer.id,
            ok: true,
            chars: cRes.briefMarkdown.length,
            duration_ms: cRes.durationMs,
            files_inspected: cRes.filesInspected.length,
          });
        } else {
          this.log("INFO", `[PASS2][CRITIC] blank reviewer returned no advisory for ${peer.id}`, {
            action: "pass2_critic_brief",
            trigger: "stagnation",
            worker_id: peer.id,
            ok: false,
            reason: cRes.reason ?? "empty",
            duration_ms: cRes.durationMs,
          });
        }
      })
      .catch(() => undefined);
  }

  private onToolActivity(peer: PeerState, toolName: string, action: string): void {
    peer.toolTicks += 1;
    peer.lastActiveAtMs = Date.now();
    if (toolName !== "send_message" && toolName !== "team_tasks") {
      this.mailbox.recordConcreteWork(peer.id);
    }
    const mark = this.opts.store.confirmedFactCount() + this.opts.store.acceptedFlagCount();
    if (mark > this.progressMark) {
      this.progressMark = mark;
      for (const p of this.peers.values()) p.lastProgressTick = p.toolTicks;
    } else if (peer.lastProgressTick > peer.toolTicks) {
      peer.lastProgressTick = peer.toolTicks;
    }
    this.maybeTriggerCritic(peer);
    void action;
  }

  private postPeerMessage(
    senderId: string,
    input: { to: string; content: string; kind?: CollabMessageKind; attachments?: string[]; task_id?: string },
  ):
    | { ok: true; message_id: string; delivered: string[] }
    | { ok: false; error: string; undelivered?: string[] } {
    const to = input.to.trim();
    const content = input.content.trim();
    if (!to || !content) return { ok: false, error: "Both 'to' and message content are required." };
    const sender = this.peers.get(senderId);
    if (!sender) return { ok: false, error: `Unknown Pass 2 peer sender '${senderId}'.` };
    if (to === "lead") {
      return { ok: false, error: "There is no Lead in Pass 2; message a peer ID or 'all'." };
    }
    const allowedTargets = new Set(this.peerIds);
    if (to !== "all" && !allowedTargets.has(to)) {
      return { ok: false, error: `Unknown Pass 2 peer '${to}'. Peers: ${this.peerIds.join(", ")}.` };
    }
    if (to !== "all" && to === senderId) {
      return { ok: false, error: "Cannot send a message to yourself." };
    }
    const intendedPeers = to === "all" ? this.peerIds.filter((id) => id !== senderId) : [to];
    const reachable = intendedPeers.filter((id) => {
      const p = this.peers.get(id);
      return p && p.status !== "error" && p.status !== "closed" && p.status !== "done";
    });
    if (reachable.length === 0) {
      return { ok: false, error: "No reachable Pass 2 peer recipients for this message." };
    }
    let kind: CollabMessageKind = "update";
    if (
      input.kind === "finding" ||
      input.kind === "question" ||
      input.kind === "handoff" ||
      input.kind === "update"
    ) {
      kind = input.kind;
    }
    const posted = this.mailbox.postMessage({
      from: senderId,
      to,
      kind,
      content,
      attachments: input.attachments,
      task_id: input.task_id,
      excludeRecipients: new Set(this.peerIds.filter((id) => !reachable.includes(id))),
    });
    if (!posted.ok) return { ok: false, error: posted.error };
    this.messageCount += 1;
    const delivered: string[] = [];
    for (const recipientId of reachable) {
      const recipient = this.peers.get(recipientId);
      if (!recipient) continue;
      if (recipient.status === "idle") this.notifyPeer(recipient);
      delivered.push(recipientId);
    }
    this.log("INFO", `[PASS2] ${senderId} -> ${to} (${kind})`, {
      action: "pass2_peer_message",
      from: senderId,
      to,
      kind,
      message_id: posted.message.id,
      delivered,
    });
    return { ok: true, message_id: posted.message.id, delivered };
  }

  async handleRequest(
    senderId: string,
    subPath: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.peers.has(senderId)) {
      return { ok: false, error: `Unknown Pass 2 peer '${senderId}'.` };
    }
    if (subPath === "inbox") {
      const { messages: unread, remainingCount } = this.mailbox.drainUnreadBudgeted(senderId, 10_000);
      const formatted = formatTeamInboxBlock(unread, this.opts.challengeDir, {
        blockPeerWorkers: true,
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
      return this.postPeerMessage(senderId, {
        to: String(body.to ?? ""),
        content: String(body.content ?? ""),
        kind: typeof body.kind === "string" ? (body.kind as CollabMessageKind) : undefined,
        attachments: Array.isArray(body.attachments) ? body.attachments.map(String) : undefined,
        task_id: typeof body.task_id === "string" ? body.task_id : undefined,
      });
    }
    if (subPath === "tasks") {
      return this.taskBoard.handleAction({
        senderId,
        senderPrincipal: senderId,
        isLead: false,
        senderMode: "team",
        allowPeerCreate: true,
        resolvePrincipal: (alias) => alias,
        body,
        roster: this.peerIds.map((id) => ({
          memberId: id,
          title: this.peers.get(id)?.title ?? "Pass 2 Peer",
          mode: "team" as const,
        })),
        onClaimed: (taskId) => {
          const p = this.peers.get(senderId);
          if (p) void taskId;
        },
        onLog: (action, data) =>
          this.log("INFO", `[PASS2] ${action} by ${senderId}`, {
            action: "pass2_task",
            task_action: action,
            worker_id: senderId,
            ...data,
          }),
      });
    }
    return { ok: false, error: `Forbidden: Pass 2 peer only supports inbox/message/tasks (got '${subPath}').` };
  }

  private buildPeerContinuationPrompt(peer: PeerState): string | undefined {
    const advisories = peer.advisories.splice(0, peer.advisories.length);
    const { messages: unread, remainingCount } = this.mailbox.drainUnreadBudgeted(peer.id, 10_000);
    if (advisories.length === 0 && unread.length === 0) return undefined;
    const parts: string[] = [];
    if (unread.length > 0) {
      parts.push(
        formatTeamInboxBlock(unread, this.opts.challengeDir, { blockPeerWorkers: true, remainingCount }),
      );
    }
    if (advisories.length > 0) parts.push(...advisories);
    parts.push(
      "Act on the peer update(s) / blank-reviewer advisory above in your warm clean-context session. Avoid duplicating work already claimed/verified by peers, update shared tasks, and keep messages concise and evidence-backed.",
    );
    return parts.join("\n\n");
  }

  private waitForPeerWake(peer: PeerState, ms: number): Promise<void> {
    if (this.stop || this.allFlagsCaptured() || this.opts.externalAbortSignal?.aborted || this.remainingMs() <= 20_000) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (peer.wakeResolve === done) peer.wakeResolve = undefined;
        resolve();
      };
      peer.wakeResolve = done;
      const timer = setTimeout(done, ms);
      timer.unref?.();
    });
  }

  private async runPeerLoop(peer: PeerState, initialPrompt: string): Promise<void> {
    let nextPrompt: string | undefined = initialPrompt;
    while (!this.stop && !this.allFlagsCaptured() && !this.opts.externalAbortSignal?.aborted && this.remainingMs() > 20_000) {
      const w = peer.worker;
      if (!w || !w.isRunning()) {
        peer.status = "done";
        break;
      }
      if (nextPrompt !== undefined) {
        peer.status = "running";
        peer.lastActiveAtMs = Date.now();
        try {
          await w.promptAndWait(nextPrompt, () => Math.max(Date.now() + 15_000, this.opts.getDeadlineMs() - 8_000));
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const budgetExpiry = this.remainingMs() <= 20_000 || this.allFlagsCaptured() || this.stop;
          if (!budgetExpiry) {
            this.opts.onWorkerErrorTag();
            this.opts.onWorkerError?.(`pass2_peer(${peer.id}): ${msg}`);
            this.log("WARN", `[PASS2] peer ${peer.id} interrupted: ${msg.slice(0, 160)}`, {
              action: "pass2_peer_interrupted",
              worker_id: peer.id,
            });
          }
          peer.status = w.isRunning() ? "idle" : "error";
          if (peer.status === "error") break;
        }
        peer.turns = Math.max(peer.turns, (w.getTurnCount ? w.getTurnCount() : 0) + 0);
        peer.lastActiveAtMs = Date.now();
        if (peer.worker?.isRunning() && peer.status === "running") peer.status = "idle";
      }
      nextPrompt = this.buildPeerContinuationPrompt(peer);
      if (nextPrompt) continue;
      await this.waitForPeerWake(peer, PEER_IDLE_WAKE_MS);
      if (this.stop || this.allFlagsCaptured() || this.opts.externalAbortSignal?.aborted || this.remainingMs() <= 20_000) {
        break;
      }
      nextPrompt = this.buildPeerContinuationPrompt(peer);
      if (!nextPrompt && peer.worker?.isRunning()) {
        nextPrompt =
          "No peer updates arrived yet. Continue your independent Pass 2 investigation — take the next concrete step or an orthogonal angle you have not tested, and broadcast/update shared tasks when you learn something.";
      }
    }
    peer.status = "done";
    this.notifyPeer(peer);
  }

  private async spawnPeer(peer: PeerState): Promise<void> {
    const workerDir = this.opts.store.ensureWorkerDir(peer.id);
    const sessionDir = path.join(workerDir, ".pi-sessions");
    fs.mkdirSync(sessionDir, { recursive: true });
    const heteroPeerModel = peer.index === 0 ? this.heteroModel : undefined;
    const worker = await this.opts.spawnWorker(peer.id, {
      role: heteroPeerModel ? "executor" : this.opts.pass2ForceSniper ? "sniper" : "executor",
      laneIndex: peer.index,
      maxTurns: TURN_TOOL_BUDGET,
      isolatePeerWorkers: true,
      workerDir,
      sessionDir,
      collabRole: "peer",
      collabMode: "team",
      ...(heteroPeerModel ? { modelId: heteroPeerModel } : {}),
      ...(this.perspectiveLockTaskId ? { perspectiveLockTaskId: this.perspectiveLockTaskId } : {}),
      onCollab: (subPath, body) => this.handleRequest(peer.id, subPath, body),
      onToolActivity: (toolName, action) => this.onToolActivity(peer, toolName, action),
      getExtraTeamSync: () => peer.advisories.splice(0, peer.advisories.length),
    });
    peer.worker = worker;
    peer.status = "idle";
    const initialPrompt = buildPass2PeerPrompt({
      challenge: this.opts.challenge,
      store: this.opts.store,
      preflight: this.opts.preflight,
      peerId: peer.id,
      peerIds: this.peerIds,
      workerDir,
      roDir: this.opts.store.roDir,
      ...(heteroPeerModel ? { peerModel: heteroPeerModel } : {}),
      ...(this.heteroModel ? { heteroModel: this.heteroModel } : {}),
      ...(this.perspectiveLock ? { perspectiveLock: this.perspectiveLock } : {}),
    });
    peer.loopPromise = this.runPeerLoop(peer, initialPrompt).catch((err) => {
      peer.status = "error";
      this.log("WARN", `[PASS2] peer ${peer.id} loop error: ${err instanceof Error ? err.message : String(err)}`, {
        action: "pass2_peer_loop_error",
        worker_id: peer.id,
      });
    });
  }

  async run(): Promise<Pass2SwarmResult> {
    if (this.allFlagsCaptured()) {
      return { exitReason: "solved", shouldParkForPass2: false, peers: 0, messages: 0, hotForked: false };
    }
    this.onOuterAbort = () => {
      this.abortedByExternal = true;
      this.stop = true;
      this.abortAllPeers();
      for (const p of this.peers.values()) this.notifyPeer(p);
    };
    if (this.opts.externalAbortSignal?.aborted) this.abortedByExternal = true;
    this.opts.externalAbortSignal?.addEventListener("abort", this.onOuterAbort, { once: true });
    this.opts.bindRuntimeHooks?.({
      onExternalEvent: (kind, summary, workerId) => {
        if (kind === "all_flags_captured" || this.allFlagsCaptured()) {
          this.stop = true;
          this.abortAllPeers();
          for (const p of this.peers.values()) this.notifyPeer(p);
        }
        void summary;
        void workerId;
      },
    });

    this.setupPerspectiveLock();
    for (let i = 0; i < this.peerIds.length; i++) {
      const id = this.peerIds[i];
      this.peers.set(id, {
        id,
        index: i,
        title: `Pass 2 Peer p${i + 1}`,
        status: "starting",
        toolTicks: 0,
        lastProgressTick: 0,
        turns: 0,
        firstStartedAtMs: Date.now(),
        lastActiveAtMs: Date.now(),
        advisories: [],
        criticTriggered: false,
      });
    }
    for (const peer of this.peers.values()) {
      const heteroPeerModel = peer.index === 0 ? this.heteroModel : undefined;
      if (heteroPeerModel) {
        this.log("INFO", `[PASS2][MODEL] ${peer.id} -> ${heteroPeerModel} (heterogeneous model family)`, {
          action: "pass2_peer_model",
          worker_id: peer.id,
          model: heteroPeerModel,
        });
      }
    }

    try {
      const spawnResults = await Promise.allSettled(
        Array.from(this.peers.values()).map((peer) => this.spawnPeer(peer)),
      );
      for (let i = 0; i < spawnResults.length; i++) {
        const peer = Array.from(this.peers.values())[i];
        const res = spawnResults[i];
        if (res.status === "rejected") {
          peer.status = "error";
          const msg = res.reason instanceof Error ? res.reason.message : String(res.reason);
          this.opts.onWorkerErrorTag();
          this.opts.onWorkerError?.(`pass2_peer(${peer.id}): ${msg}`);
          this.log("WARN", `[PASS2] spawn ${peer.id} failed: ${msg.slice(0, 160)}`, {
            action: "pass2_peer_spawn_failed",
            worker_id: peer.id,
          });
        }
      }
      const started = Array.from(this.peers.values()).filter((p) => p.status !== "error" && p.loopPromise);
      if (started.length === 0) {
        return { exitReason: "error", shouldParkForPass2: false, peers: 0, messages: this.messageCount, hotForked: false };
      }
      while (
        !this.stop &&
        !this.allFlagsCaptured() &&
        !this.opts.externalAbortSignal?.aborted &&
        this.remainingMs() > 20_000 &&
        Array.from(this.peers.values()).some((p) => p.status === "starting" || p.status === "running" || p.status === "idle")
      ) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 500);
          timer.unref?.();
        });
        if (this.opts.externalAbortSignal?.aborted) this.abortedByExternal = true;
      }
      this.stop = true;
      this.abortAllPeers();
      for (const p of this.peers.values()) this.notifyPeer(p);
      await Promise.allSettled(Array.from(this.peers.values()).map((p) => p.loopPromise).filter((x): x is Promise<void> => Boolean(x)));
    } finally {
      this.stop = true;
      this.abortAllPeers();
      await Promise.allSettled(
        Array.from(this.peers.values())
          .map(async (peer) => {
            const w = peer.worker;
            if (!w) return;
            try {
              await this.opts.cleanupWorker(w);
            } catch {
              // preserve worker for outer lease watchdog fallback
            } finally {
              peer.worker = undefined;
              if (peer.status !== "error") peer.status = "closed";
            }
          }),
      );
      this.opts.bindRuntimeHooks?.(null);
      this.opts.externalAbortSignal?.removeEventListener("abort", this.onOuterAbort!);
    }

    const allFlags = this.allFlagsCaptured();
    const exitReason = this.abortedByExternal
      ? "cancelled"
      : allFlags
        ? "solved"
        : this.remainingMs() <= 20_000
          ? "timeout"
          : "completed";
    return {
      exitReason,
      shouldParkForPass2: false,
      peers: this.peerIds.length,
      messages: this.messageCount,
      hotForked: this.peerIds.length > 1 || this.messageCount > 0,
    };
  }
}

export async function runPass2SwarmSession(opts: Pass2SwarmContext): Promise<Pass2SwarmResult> {
  const runtime = new Pass2SwarmRuntime(opts);
  return runtime.run();
}