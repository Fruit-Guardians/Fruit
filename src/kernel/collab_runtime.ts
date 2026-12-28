/**
 * Collab V2 热保活协作运行时（L0 核心控制面）：
 * - 三态进程池（`running ↔ idle → closed`）：回合结束不杀进程，原地 `idle` 保活零算力待命并释放 `maxActiveWorkers` 并发执行槽，
 *   受独立 `maxWarmWorkers` 上限与 LRU 自动淘汰约束；
 * - 原生上下文分叉（`team_fork`）：调用 `prepareCleanForkSnapshot()` 确定性裁剪源会话末尾未闭环的在途 `toolCall`，
 *   通过 Pi 1.11.0 原生 `--fork <snapshot>` 启动新队友，首轮即命中 95%+ KV-Cache；
 * - 零机械认知裁决：Worker 结束自动把自身完整自然语言结项回复作为 `worker_idle` 直递 Lead，
 *   L0 只汇报纯客观运行态（`status / turns / elapsed_sec / context_tokens / last_action / artifact_path`）。
 */
import fs from "node:fs";
import path from "node:path";
import {
  buildForkBranchPrompt,
  buildTeammateInitialPrompt,
  prepareCleanForkSnapshot,
  type CollabEventKind,
  type CollabEventRecord,
  type CollabForkSpec,
  type CollabMemberSnapshot,
  type CollabMemberStatus,
  type CollabRuntimeOptions,
  type CollabSpawnSpec,
} from "./collab_context.js";
import {
  CollabMailbox,
  formatTeamInboxBlock,
  SharedTaskBoard,
  type CollabMessageKind,
  type CollabMessageRecord,
  type CollabMode,
  type CollabTaskRecord,
} from "./collab_mailbox.js";
import {
  countSafeFileLines,
  exportLiveWorkerTailArtifact,
  exportWorkerTraceArtifact,
} from "./evidence_index.js";
import type { PiRpcWorker } from "./pi_runner.js";

export { buildForkBranchPrompt, buildTeammateInitialPrompt, prepareCleanForkSnapshot };
export type {
  CollabEventKind,
  CollabEventRecord,
  CollabForkSpec,
  CollabMemberSnapshot,
  CollabMemberStatus,
  CollabRuntimeOptions,
  CollabSpawnSpec,
};

interface ManagedTeamMember {
  /** 团队内短别名（如 w1、w2），供 Lead/队友对话与花名册阅读 */
  workerId: string;
  /** 全局唯一运行时进程 ID（如 s1-p1-w1），彻底避免多槽并发与跨 Pass 在代理/trace 中的冲突 */
  runtimeWorkerId: string;
  title: string;
  mode: CollabMode;
  tier: "fast" | "sniper";
  status: CollabMemberStatus;
  worker?: PiRpcWorker;
  workerDir: string;
  sessionDir: string;
  sessionFile?: string;
  parentWorkerId?: string;
  currentTaskId?: string;
  startedAtMs: number;
  lastActiveAtMs: number;
  /** 单调活跃序号：彻底消除同毫秒内完成回合时 LRU 淘汰顺序不确定的问题 */
  lastActiveSeq: number;
  turns: number;
  lastAction?: string;
  lastReport?: string;
  liveTracePath?: string;
  artifactPath?: string;
  artifactLines?: number;
  closeRequested: boolean;
  closeReason?: string;
  pendingWakeMessages: string[];
  activeTurnPromise: Promise<void> | null;
}

/**
 * Collab V2 统一运行时（单题作用域）：
 * 托管 Lead + 全部热保活 Teammate 进程、持久化双向信箱、共享 DAG 任务板与原生 `--fork` 上下文分叉。
 */
export class CollabRuntime {
  readonly maxActiveWorkers: number;
  readonly maxWarmWorkers: number;
  readonly maxTotalSpawns: number;
  readonly mailbox: CollabMailbox;
  readonly taskBoard: SharedTaskBoard;

  private readonly opts: CollabRuntimeOptions;
  private readonly members = new Map<string, ManagedTeamMember>();
  private readonly runtimeIdToAlias = new Map<string, string>();
  private readonly pendingWakeQueue: string[] = [];
  private readonly eventQueue: CollabEventRecord[] = [];
  private readonly waiters = new Set<() => void>();
  private leadWorker: PiRpcWorker | null = null;
  private leadSessionFile?: string;
  private eventSeq = 0;
  private activitySeq = 0;
  private readCursor = 0;
  private spawnSeq = 0;
  private forkCount = 0;
  private resumeCount = 0;
  private shuttingDown = false;

  constructor(opts: CollabRuntimeOptions) {
    this.opts = opts;
    this.maxActiveWorkers = Math.max(1, Math.min(8, opts.maxActiveWorkers));
    this.maxWarmWorkers = Math.max(this.maxActiveWorkers, opts.maxWarmWorkers ?? Math.max(8, this.maxActiveWorkers + 3));
    const scaledSpawns = 24 + Math.max(0, (opts.challenge.flag_count || 1) - 1) * 8;
    this.maxTotalSpawns = Math.max(this.maxActiveWorkers, opts.maxTotalSpawns ?? scaledSpawns);
    this.mailbox = new CollabMailbox(opts.challengeDir);
    this.taskBoard = new SharedTaskBoard(opts.store);
  }

  attachLeadWorker(worker: PiRpcWorker): void {
    this.leadWorker = worker;
    this.leadSessionFile = worker.getSessionFile();
  }

  getStats(): { spawns: number; forks: number; resumes: number; messages: number; active: number; warm: number } {
    return {
      spawns: this.spawnSeq,
      forks: this.forkCount,
      resumes: this.resumeCount,
      messages: this.mailbox.getMessageCount(),
      active: this.runningMembers().length,
      warm: this.warmMembers().length,
    };
  }

  private runningMembers(): ManagedTeamMember[] {
    return Array.from(this.members.values()).filter((m) => m.status === "running" && !m.closeRequested);
  }

  private warmMembers(): ManagedTeamMember[] {
    return Array.from(this.members.values()).filter(
      (m) => (m.status === "running" || m.status === "idle") && !m.closeRequested,
    );
  }

  hasRunningMembers(): boolean {
    return this.runningMembers().length > 0;
  }

  private pushEvent(ev: Omit<CollabEventRecord, "seq" | "ts">): void {
    this.eventQueue.push({ seq: ++this.eventSeq, ts: Date.now(), ...ev });
    if (this.eventQueue.length > 300) {
      this.eventQueue.splice(0, this.eventQueue.length - 300);
    }
    for (const wake of Array.from(this.waiters)) {
      wake();
    }
  }

  /** 由 L0 外部验收 / 凭据 / 物理逐字循环告警回调触发，立即唤醒等待中的 Lead */
  notifyExternalEvent(
    kind: "flag_accepted" | "all_flags_captured" | "milestone" | "credential" | "pivot" | "worker_loop_alert",
    summary: string,
    workerId?: string,
  ): void {
    const alias = workerId ? this.runtimeIdToAlias.get(workerId) ?? workerId : undefined;
    this.pushEvent({ kind, summary, worker_id: alias });
    if (kind === "all_flags_captured" || this.opts.store.acceptedFlagCount() >= this.opts.challenge.flag_count) {
      for (const m of this.members.values()) {
        if (m.status === "running" && m.worker?.isRunning()) {
          m.closeRequested = true;
          m.closeReason = "all_flags_captured";
          void m.worker.abort();
        }
      }
    }
  }

  listMemberSnapshots(): CollabMemberSnapshot[] {
    const now = Date.now();
    return Array.from(this.members.values()).map((m) => ({
      worker_id: m.workerId,
      title: m.title,
      mode: m.mode,
      status: m.status,
      tier: m.tier,
      turns: m.worker ? Math.max(m.turns, m.worker.getTurnCount()) : m.turns,
      elapsed_sec: Math.max(0, Math.round((now - m.startedAtMs) / 1000)),
      context_tokens: this.opts.getWorkerContextTokens(m.runtimeWorkerId),
      ...(m.parentWorkerId ? { parent_worker_id: m.parentWorkerId } : {}),
      ...(m.currentTaskId ? { current_task_id: m.currentTaskId } : {}),
      ...(m.lastReport ? { last_report_preview: m.lastReport.slice(0, 320) } : {}),
      ...(m.lastAction ? { last_action: m.lastAction } : {}),
      ...(m.status === "running" && m.liveTracePath ? { live_trace_path: m.liveTracePath } : {}),
      ...(m.artifactPath ? { artifact_path: m.artifactPath } : {}),
      ...(typeof m.artifactLines === "number" ? { artifact_lines: m.artifactLines } : {}),
      ...(m.sessionFile ? { session_file: m.sessionFile } : {}),
    }));
  }

  /** 超出热进程池上限时，按严格单调活跃序（LRU）优雅回收最久未活动的 idle 成员（保留磁盘 session.jsonl） */
  private async ensureWarmCapacity(): Promise<void> {
    while (this.warmMembers().length >= this.maxWarmWorkers) {
      const oldestIdle = Array.from(this.members.values())
        .filter((m) => m.status === "idle" && !m.closeRequested)
        .sort((a, b) => a.lastActiveSeq - b.lastActiveSeq)[0];
      if (!oldestIdle) break;
      await this.closeMember(oldestIdle.workerId, "lru_warm_eviction");
    }
  }

  private touchMember(member: ManagedTeamMember): void {
    member.lastActiveAtMs = Date.now();
    member.lastActiveSeq = ++this.activitySeq;
  }

  private refreshArtifacts(member: ManagedTeamMember): void {
    const artPath = exportWorkerTraceArtifact({
      challengeDir: this.opts.challengeDir,
      artifactsDir: this.opts.store.artifactsDir,
      tracePath: this.opts.store.tracePath,
      workerId: member.runtimeWorkerId,
      label: "team",
    });
    if (artPath) {
      member.artifactPath = artPath;
      member.artifactLines = countSafeFileLines(this.opts.challengeDir, artPath);
    }
  }

  /** 释放并发执行槽后自动唤醒因满槽排队的 idle 成员 */
  private flushPendingWakeQueue(): void {
    while (this.pendingWakeQueue.length > 0 && this.runningMembers().length < this.maxActiveWorkers) {
      const nextId = this.pendingWakeQueue.shift()!;
      const m = this.members.get(nextId);
      if (m && m.status === "idle" && m.worker?.isRunning() && !m.closeRequested && !this.shuttingDown) {
        this.wakeMemberWithInbox(m);
      }
    }
  }

  /** 在后台启动成员的一个回合，结束后进入热 `idle` 态并把自然语言结项汇报直送 Lead */
  private startMemberTurn(member: ManagedTeamMember, promptMessage: string): void {
    member.status = "running";
    this.touchMember(member);
    const runTurn = async (): Promise<void> => {
      const w = member.worker;
      if (!w || !w.isRunning()) {
        member.status = "closed";
        return;
      }
      let currentPrompt: string | undefined = promptMessage;
      while (currentPrompt !== undefined) {
        const msgToSend = currentPrompt;
        currentPrompt = undefined;
        try {
          const remMs = Math.max(15_000, this.opts.getDeadlineMs() - Date.now() - 8_000);
          const reply = await w.promptAndWait(msgToSend, Math.min(900_000, remMs));
          member.turns = Math.max(member.turns, w.getTurnCount());
          this.touchMember(member);
          this.refreshArtifacts(member);

          const cleanReply = (reply || w.getLastAssistantText() || "(no final text response)").trim().slice(0, 3000);
          member.lastReport = cleanReply;

          if (this.shuttingDown || member.closeRequested || !w.isRunning()) {
            break;
          }

          // 回合自然结束：把 Worker 自己的一手自然语言结论作为 idle_report 写入信箱并推送 worker_idle 唤醒 Lead
          this.mailbox.postMessage({
            from: member.workerId,
            to: "lead",
            kind: "idle_report",
            content: cleanReply,
            task_id: member.currentTaskId,
            bypassRateLimit: true,
          });

          // 若在结算瞬间已有待唤醒消息排队，立刻衔接下一回合；否则转入零算力 idle 态原地保活
          if (member.pendingWakeMessages.length > 0 && !member.closeRequested && !this.shuttingDown) {
            currentPrompt = member.pendingWakeMessages.splice(0).join("\n\n");
            continue;
          }

          member.status = "idle";
          this.opts.onCollabEventLog?.("worker_idle", {
            worker_id: member.workerId,
            turns: member.turns,
            context_tokens: this.opts.getWorkerContextTokens(member.runtimeWorkerId),
            artifact_path: member.artifactPath ?? null,
          });
          this.pushEvent({
            kind: "worker_idle",
            worker_id: member.workerId,
            summary: `${member.workerId} (${member.title}) settled into idle after ${member.turns} turn(s) — full report delivered.`,
            final_report: cleanReply,
            task_id: member.currentTaskId,
            artifact_path: member.artifactPath,
          });
          this.flushPendingWakeQueue();
          return;
        } catch (err) {
          member.turns = Math.max(member.turns, w.getTurnCount());
          this.refreshArtifacts(member);
          if (!member.closeRequested && !this.shuttingDown) {
            const errMsg = err instanceof Error ? err.message : String(err);
            member.status = "error";
            member.lastReport = `Error: ${errMsg.slice(0, 400)}`;
            if (this.opts.store.acceptedFlagCount() < this.opts.challenge.flag_count) {
              this.opts.onWorkerErrorTag?.();
            }
            this.pushEvent({
              kind: "worker_error",
              worker_id: member.workerId,
              summary: `${member.workerId} (${member.title}) errored: ${errMsg.slice(0, 180)}`,
              artifact_path: member.artifactPath,
            });
            await this.opts.cleanupWorker(w).catch(() => undefined);
            this.flushPendingWakeQueue();
          }
          return;
        }
      }

      if (member.closeRequested && member.status === "running") member.status = "closed";
    };

    const p = runTurn().finally(() => {
      if (member.activeTurnPromise === p) member.activeTurnPromise = null;
    });
    member.activeTurnPromise = p;
    p.catch(() => undefined);
  }

  /** 唤醒 idle 成员：严格遵守 maxActiveWorkers 并发槽上限，满槽时入队等待空槽自动拉起 */
  private wakeMemberWithInbox(member: ManagedTeamMember): "woken_from_idle" | "queued_at_capacity" | "queued_running" | "no_unread" {
    if (member.status === "idle" && this.runningMembers().length >= this.maxActiveWorkers) {
      if (!this.pendingWakeQueue.includes(member.workerId)) this.pendingWakeQueue.push(member.workerId);
      return "queued_at_capacity";
    }
    const unread = this.mailbox.drainUnread(member.workerId);
    if (unread.length === 0) return "no_unread";
    const prompt = [
      formatTeamInboxBlock(unread, this.opts.challengeDir, { blockPeerWorkers: member.mode === "clean" }),
      "",
      "Respond to or act on the message(s) above using your warm session context. When done, provide a clear updated report.",
    ].join("\n");
    if (member.status === "idle" && member.worker?.isRunning() && !member.closeRequested && !this.shuttingDown) {
      this.opts.onCollabEventLog?.("worker_wake", { worker_id: member.workerId, messages: unread.length });
      this.startMemberTurn(member, prompt);
      return "woken_from_idle";
    }
    if (member.status === "running") {
      member.pendingWakeMessages.push(prompt);
      return "queued_running";
    }
    return "no_unread";
  }

  /** 派生 1..N 个新常驻队友（running 占并发执行槽；完成后转 idle 热保活） */
  async spawnMembers(specs: CollabSpawnSpec[]): Promise<{
    spawned: Array<{ ok: boolean; worker_id?: string; title: string; mode?: CollabMode; error?: string }>;
    active_count: number;
    warm_count: number;
    total_spawns: number;
  }> {
    const spawned: Array<{ ok: boolean; worker_id?: string; title: string; mode?: CollabMode; error?: string }> = [];
    for (const raw of specs.slice(0, this.maxActiveWorkers)) {
      const title = String(raw.title ?? raw.task ?? "Teammate").trim().slice(0, 120) || "Teammate";
      const task = String(raw.task ?? raw.title ?? "").trim();
      const mode: CollabMode = raw.mode === "clean" ? "clean" : "team";
      if (!task) {
        spawned.push({ ok: false, title, error: "Empty task description." });
        continue;
      }
      if (this.shuttingDown) {
        spawned.push({ ok: false, title, error: "Runtime is shutting down." });
        continue;
      }
      if (this.opts.store.acceptedFlagCount() >= this.opts.challenge.flag_count) {
        spawned.push({ ok: false, title, error: "All required flags already accepted." });
        continue;
      }
      if (this.opts.getDeadlineMs() - Date.now() <= 20_000) {
        spawned.push({ ok: false, title, error: "Insufficient time remaining (<20s)." });
        continue;
      }
      if (this.spawnSeq >= this.maxTotalSpawns) {
        spawned.push({ ok: false, title, error: `Total spawn limit reached (${this.maxTotalSpawns}).` });
        continue;
      }
      if (this.runningMembers().length >= this.maxActiveWorkers) {
        spawned.push({
          ok: false,
          title,
          error: `Max active running workers reached (${this.maxActiveWorkers}). Wait for a worker to go idle or close one first.`,
        });
        continue;
      }

      await this.ensureWarmCapacity();
      const seq = ++this.spawnSeq;
      const workerId = `w${seq}`;
      const tier: "fast" | "sniper" = this.opts.pass2ForceSniper || raw.tier === "sniper" ? "sniper" : "fast";
      const workerDir = this.opts.store.ensureWorkerDir(`s${this.opts.slotId}-p${this.opts.pass}-${workerId}`);
      this.mailbox.registerMember({ memberId: workerId, title, mode });
      const initialPrompt = buildTeammateInitialPrompt({
        challenge: this.opts.challenge,
        challengeDir: this.opts.challengeDir,
        store: this.opts.store,
        preflight: this.opts.preflight,
        workerId,
        workerDir,
        spec: { ...raw, title, task, mode, tier },
        mode,
        tier,
        roster: this.mailbox.listVisibleRoster(workerId),
        tasks: this.taskBoard.listTasks(),
      });

      const launched = await this.launchManagedMember({
        seq,
        workerId,
        workerDir,
        title,
        mode,
        tier,
        maxTurns: Math.max(8, Math.min(200, Number(raw.max_turns) || 150)),
        taskId: raw.task_id,
        initialPrompt,
      });
      if (launched.ok) {
        this.opts.onCollabEventLog?.("team_spawn", { worker_id: workerId, title, mode, tier, task_id: raw.task_id ?? null });
        spawned.push({ ok: true, worker_id: workerId, title, mode });
      } else {
        spawned.push({ ok: false, title, mode, error: launched.error });
      }
    }

    return {
      spawned,
      active_count: this.runningMembers().length,
      warm_count: this.warmMembers().length,
      total_spawns: this.spawnSeq,
    };
  }

  /** 统一注册并拉起一个热保活队友进程（供 spawnMembers 与 forkMember 共用） */
  private async launchManagedMember(params: {
    seq: number;
    workerId: string;
    workerDir: string;
    title: string;
    mode: CollabMode;
    tier: "fast" | "sniper";
    maxTurns: number;
    taskId?: string;
    parentWorkerId?: string;
    forkFromSessionPath?: string;
    initialPrompt: string;
  }): Promise<{ ok: true; member: ManagedTeamMember } | { ok: false; error: string }> {
    const { seq, workerId, workerDir, title, mode, tier, maxTurns, taskId, parentWorkerId, forkFromSessionPath, initialPrompt } = params;
    const runtimeWorkerId = `s${this.opts.slotId}-p${this.opts.pass}-${workerId}`;
    const sessionDir = path.join(workerDir, ".pi-sessions");
    fs.mkdirSync(sessionDir, { recursive: true });
    if (taskId) this.taskBoard.updateTask(taskId, { status: "in_progress", owner: workerId });

    const now = Date.now();
    const member: ManagedTeamMember = {
      workerId, runtimeWorkerId, title, mode, tier, status: "running", workerDir, sessionDir,
      parentWorkerId, currentTaskId: taskId, startedAtMs: now, lastActiveAtMs: now, lastActiveSeq: ++this.activitySeq,
      turns: 0, closeRequested: false, pendingWakeMessages: [], activeTurnPromise: null,
    };
    this.members.set(workerId, member);
    this.runtimeIdToAlias.set(runtimeWorkerId, workerId);

    try {
      const w = await this.opts.spawnWorker(runtimeWorkerId, {
        role: tier === "sniper" ? "sniper" : "executor",
        laneIndex: (seq - 1) % this.maxActiveWorkers,
        isolatePeerWorkers: mode === "clean",
        workerDir, maxTurns, sessionDir, forkFromSessionPath, collabRole: "member", collabMode: mode,
        onCollab: (subPath, body) => this.handleInternalRequest(workerId, subPath, body),
        onToolActivity: (toolName, action) => {
          member.lastAction = action.slice(0, 110);
          this.touchMember(member);
          if (toolName !== "send_message" && toolName !== "team_tasks") this.mailbox.recordConcreteWork(workerId);
        },
      });
      member.worker = w;
      member.sessionFile = w.getSessionFile();
      this.startMemberTurn(member, initialPrompt);
      return { ok: true, member };
    } catch (err) {
      member.status = "error";
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** 对因 LRU 热池淘汰关闭但保留磁盘 session.jsonl 的成员，通过 Pi `--session` 无损热恢复 */
  private async resumeEvictedMember(member: ManagedTeamMember): Promise<boolean> {
    if (!member.sessionFile || !fs.existsSync(member.sessionFile)) return false;
    if (this.runningMembers().length >= this.maxActiveWorkers) return false;
    await this.ensureWarmCapacity();
    const unread = this.mailbox.drainUnread(member.workerId);
    if (unread.length === 0) return false;
    const resumePrompt = [
      formatTeamInboxBlock(unread, this.opts.challengeDir, { blockPeerWorkers: member.mode === "clean" }),
      "",
      "Your session was transparently resumed from disk. Continue with full prior context and report back when done.",
    ].join("\n");
    member.closeRequested = false;
    member.closeReason = undefined;
    member.status = "running";
    try {
      const w = await this.opts.spawnWorker(member.runtimeWorkerId, {
        role: member.tier === "sniper" ? "sniper" : "executor",
        laneIndex: 0,
        isolatePeerWorkers: member.mode === "clean",
        workerDir: member.workerDir,
        maxTurns: 150,
        sessionDir: member.sessionDir,
        resumeSessionPath: member.sessionFile,
        collabRole: "member",
        collabMode: member.mode,
        onCollab: (subPath, body) => this.handleInternalRequest(member.workerId, subPath, body),
        onToolActivity: (toolName, action) => {
          member.lastAction = action.slice(0, 110);
          this.touchMember(member);
          if (toolName !== "send_message" && toolName !== "team_tasks") this.mailbox.recordConcreteWork(member.workerId);
        },
      });
      member.worker = w;
      member.sessionFile = w.getSessionFile() ?? member.sessionFile;
      this.resumeCount += 1;
      this.opts.onCollabEventLog?.("worker_resume", { worker_id: member.workerId, session_file: member.sessionFile });
      this.startMemberTurn(member, resumePrompt);
      return true;
    } catch {
      member.status = "closed";
      return false;
    }
  }

  /**
   * 原生上下文分叉（Pi `--fork`）：
   * 从 Lead 自身（`source="self"|"lead"`）或任意已有成员（含 `running`/`idle`/`closed`）裁剪干净回合边界快照并原地分叉，
   * 首轮即完整继承源上下文前缀并吃满 KV-Cache。
   */
  async forkMember(spec: CollabForkSpec): Promise<{
    ok: boolean;
    worker_id?: string;
    source?: string;
    entries_kept?: number;
    entries_trimmed?: number;
    error?: string;
  }> {
    const sourceRaw = String(spec.source ?? "self").trim();
    const sourceId = sourceRaw === "self" ? "lead" : sourceRaw;
    const title = String(spec.title ?? spec.task ?? "Forked Teammate").trim().slice(0, 120) || "Forked Teammate";
    const task = String(spec.task ?? "").trim();
    if (!task) return { ok: false, error: "Fork 'task' cannot be empty." };
    if (this.shuttingDown) return { ok: false, error: "Runtime is shutting down." };
    if (this.spawnSeq >= this.maxTotalSpawns) {
      return { ok: false, error: `Total spawn limit reached (${this.maxTotalSpawns}).` };
    }
    if (this.runningMembers().length >= this.maxActiveWorkers) {
      return { ok: false, error: `Max active running workers reached (${this.maxActiveWorkers}).` };
    }

    const sourceSession =
      sourceId === "lead"
        ? this.leadWorker?.getSessionFile() ?? this.leadSessionFile
        : this.members.get(sourceId)?.sessionFile;
    if (!sourceSession) {
      return { ok: false, error: `Source '${sourceRaw}' has no persisted session file available to fork.` };
    }

    await this.ensureWarmCapacity();

    const seq = ++this.spawnSeq;
    const workerId = `w${seq}`;
    const mode: CollabMode = spec.mode === "clean" ? "clean" : "team";
    const tier: "fast" | "sniper" = this.opts.pass2ForceSniper || spec.tier === "sniper" ? "sniper" : "fast";
    const workerDir = this.opts.store.ensureWorkerDir(`s${this.opts.slotId}-p${this.opts.pass}-${workerId}`);
    const snap = prepareCleanForkSnapshot(sourceSession, path.join(workerDir, ".fork-source.jsonl"));
    if (!snap.ok) return { ok: false, error: snap.error };

    this.mailbox.registerMember({ memberId: workerId, title, mode });
    const launched = await this.launchManagedMember({
      seq,
      workerId,
      workerDir,
      title,
      mode,
      tier,
      maxTurns: Math.max(8, Math.min(200, Number(spec.max_turns) || 150)),
      taskId: spec.task_id,
      parentWorkerId: sourceId,
      forkFromSessionPath: snap.path,
      initialPrompt: buildForkBranchPrompt({
        workerId,
        sourceId,
        mode,
        workerDir,
        title,
        task,
        boundaries: spec.boundaries,
        taskId: spec.task_id,
      }),
    });
    if (!launched.ok) return { ok: false, error: launched.error };

    this.forkCount += 1;
    this.opts.onCollabEventLog?.("team_fork", {
      worker_id: workerId,
      source: sourceId,
      mode,
      entries_kept: snap.entriesKept,
      entries_trimmed: snap.entriesTrimmed,
    });
    return {
      ok: true,
      worker_id: workerId,
      source: sourceId,
      entries_kept: snap.entriesKept,
      entries_trimmed: snap.entriesTrimmed,
    };
  }

  /** 发送跨 Agent 消息，并根据目标状态（running / idle / urgent / lead）按无损语义投递 */
  async sendMessage(
    senderId: string,
    input: {
      to: string;
      kind?: CollabMessageKind;
      content: string;
      attachments?: string[];
      urgent?: boolean;
      task_id?: string;
    },
  ): Promise<{ ok: boolean; message_id?: string; delivered?: string[]; error?: string }> {
    const kind: CollabMessageKind =
      input.kind === "finding" ||
      input.kind === "question" ||
      input.kind === "directive" ||
      input.kind === "handoff" ||
      input.kind === "update"
        ? input.kind
        : senderId === "lead"
          ? "directive"
          : "update";
    const urgent = Boolean(input.urgent && senderId === "lead");

    const posted = this.mailbox.postMessage({
      from: senderId,
      to: input.to,
      kind,
      content: input.content,
      attachments: input.attachments,
      urgent,
      task_id: input.task_id,
    });
    if (!posted.ok) return { ok: false, error: posted.error };

    const msg = posted.message;
    this.opts.onCollabEventLog?.("team_message", {
      id: msg.id,
      from: msg.from,
      to: msg.to,
      kind: msg.kind,
      urgent,
    });

    const delivered: string[] = [];
    for (const rcpt of posted.recipients) {
      if (rcpt === "lead") {
        this.pushEvent({
          kind: "worker_message",
          worker_id: senderId,
          summary: `[${msg.kind}] ${senderId} -> lead: ${msg.content.slice(0, 180)}`,
          message: msg,
          task_id: msg.task_id,
        });
        delivered.push("lead:notified");
        continue;
      }

      const target = this.members.get(rcpt);
      if (!target || target.status === "error") {
        delivered.push(`${rcpt}:offline`);
        continue;
      }
      if (target.status === "closed") {
        if (senderId === "lead" && target.closeReason === "lru_warm_eviction" && (await this.resumeEvictedMember(target))) {
          delivered.push(`${rcpt}:resumed_from_session`);
        } else {
          delivered.push(`${rcpt}:offline`);
        }
        continue;
      }

      if (target.status === "idle" && target.worker?.isRunning()) {
        const wakeStatus = this.wakeMemberWithInbox(target);
        delivered.push(`${rcpt}:${wakeStatus}`);
      } else if (target.status === "running" && target.worker?.isRunning()) {
        if (urgent) {
          // urgent=true 立刻走 Pi RPC steer 插队，并推进未读游标防止下轮重复注入
          const steerText = formatTeamInboxBlock([msg], this.opts.challengeDir, {
            blockPeerWorkers: target.mode === "clean",
          });
          this.mailbox.markReadUpTo(rcpt, msg.seq);
          await target.worker.steer(steerText).catch(() => undefined);
          delivered.push(`${rcpt}:steered_live`);
        } else {
          // 普通消息不打断在途工具执行，留待目标下一条 tool_result 尾部自动以 <team_inbox> 注入
          delivered.push(`${rcpt}:queued_for_next_tool_result`);
        }
      }
    }

    return { ok: true, message_id: msg.id, delivered };
  }

  /** Lead 阻塞等待协作事件（worker_idle / worker_message / task_unblocked / flag_accepted / timeout） */
  async waitEvents(opts?: {
    mode?: "any" | "all";
    timeout_sec?: number;
    worker_ids?: string[];
  }): Promise<{
    woke_by: "events" | "all_settled" | "all_flags_captured" | "timeout" | "no_running_workers";
    events: CollabEventRecord[];
    unread_messages: CollabMessageRecord[];
    members: CollabMemberSnapshot[];
    tasks: CollabTaskRecord[];
    external_acceptance: { accepted_flags: number; flag_count: number; remaining_sec: number };
  }> {
    const mode = opts?.mode === "all" ? "all" : "any";
    const filterIds = opts?.worker_ids?.length ? new Set(opts.worker_ids) : null;

    const drainEvents = (): CollabEventRecord[] => {
      const unread = this.eventQueue.filter((e) => e.seq > this.readCursor);
      if (unread.length > 0) this.readCursor = unread[unread.length - 1].seq;
      return unread;
    };

    const hasRunningTargets = (): boolean =>
      this.runningMembers().some((m) => !filterIds || filterIds.has(m.workerId));

    const finish = (
      wokeBy: "events" | "all_settled" | "all_flags_captured" | "timeout" | "no_running_workers",
      events: CollabEventRecord[],
    ) => {
      for (const m of this.runningMembers()) {
        const livePath = exportLiveWorkerTailArtifact({
          challengeDir: this.opts.challengeDir,
          artifactsDir: this.opts.store.artifactsDir,
          tracePath: this.opts.store.tracePath,
          workerId: m.runtimeWorkerId,
          maxSteps: 6,
        });
        if (livePath) m.liveTracePath = livePath;
      }
      // 去重：本批 waitEvents 已携带某成员的 worker_idle.final_report 时，不在 unread_messages 中重复回传同一段 idle_report
      const idleEventWorkers = new Set(events.filter((e) => e.kind === "worker_idle").map((e) => e.worker_id));
      const unreadMessages = this.mailbox
        .drainUnread("lead")
        .filter((m) => !(m.kind === "idle_report" && idleEventWorkers.has(m.from)));
      return {
        woke_by: wokeBy,
        events,
        unread_messages: unreadMessages,
        members: this.listMemberSnapshots(),
        tasks: this.taskBoard.listTasks(),
        external_acceptance: {
          accepted_flags: this.opts.store.acceptedFlagCount(),
          flag_count: this.opts.challenge.flag_count,
          remaining_sec: Math.max(0, Math.round((this.opts.getDeadlineMs() - Date.now()) / 1000)),
        },
      };
    };

    if (this.opts.store.acceptedFlagCount() >= this.opts.challenge.flag_count) {
      return finish("all_flags_captured", drainEvents());
    }

    if (mode === "any") {
      const pending = drainEvents();
      if (pending.length > 0) return finish("events", pending);
    }

    if (!hasRunningTargets()) {
      const pending = drainEvents();
      return finish(pending.length > 0 ? "events" : "no_running_workers", pending);
    }

    const remMs = Math.max(2_000, this.opts.getDeadlineMs() - Date.now() - 10_000);
    const reqMs = Math.max(5_000, Math.min(240_000, (opts?.timeout_sec ?? 90) * 1000));
    const waitMs = Math.min(reqMs, remMs);

    const wokeReason = await new Promise<"events" | "all_settled" | "all_flags_captured" | "timeout">((resolve) => {
      let settled = false;
      const done = (r: "events" | "all_settled" | "all_flags_captured" | "timeout") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiters.delete(check);
        resolve(r);
      };
      const check = () => {
        if (this.opts.store.acceptedFlagCount() >= this.opts.challenge.flag_count) {
          done("all_flags_captured");
          return;
        }
        if (mode === "any") {
          if (this.eventQueue.some((e) => e.seq > this.readCursor)) {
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

    return finish(wokeReason, drainEvents());
  }

  /** 显式关闭并归档指定成员（释放热进程槽；磁盘 session.jsonl 仍保留供后续参考） */
  async closeMember(
    workerId: string,
    reason = "lead_closed",
  ): Promise<{ ok: boolean; worker_id: string; status: CollabMemberStatus; artifact_path?: string; message: string }> {
    const member = this.members.get(workerId);
    if (!member) {
      return { ok: false, worker_id: workerId, status: "closed", message: `Unknown worker '${workerId}'.` };
    }
    if (member.status === "closed") {
      return {
        ok: true,
        worker_id: workerId,
        status: "closed",
        artifact_path: member.artifactPath,
        message: `Worker '${workerId}' is already closed.`,
      };
    }

    member.closeRequested = true;
    member.closeReason = reason.slice(0, 120);
    const w = member.worker;
    if (w && w.isRunning()) {
      if (member.status === "running") {
        await w.abort().catch(() => undefined);
      }
      if (member.activeTurnPromise) {
        await Promise.race([
          member.activeTurnPromise,
          new Promise<void>((r) => {
            const t = setTimeout(r, 8_000);
            t.unref?.();
          }),
        ]);
      }
      const allSolved = this.opts.store.acceptedFlagCount() >= this.opts.challenge.flag_count;
      if (!allSolved && !this.shuttingDown && member.turns >= 2 && reason !== "lru_warm_eviction") {
        await this.opts.concludeWorker(w, member.runtimeWorkerId, `team_close:${member.closeReason}`).catch(() => undefined);
      }
      await this.opts.cleanupWorker(w).catch(() => undefined);
    }

    this.refreshArtifacts(member);
    member.status = "closed";
    this.opts.onCollabEventLog?.("team_close", {
      worker_id: workerId,
      reason: member.closeReason,
      artifact_path: member.artifactPath ?? null,
    });
    this.flushPendingWakeQueue();
    return {
      ok: true,
      worker_id: workerId,
      status: "closed",
      artifact_path: member.artifactPath,
      message: `Closed '${workerId}' (${member.closeReason}).${member.artifactPath ? ` Trace at ${member.artifactPath}.` : ""}`,
    };
  }

  /** 统一路由 `/internal/collab/*` IPC 请求并强制执行角色权限（Lead vs team vs clean） */
  async handleInternalRequest(
    senderId: string,
    subPath: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const isLead = senderId === "lead";
    const senderMeta = this.mailbox.getMember(senderId);

    if (subPath === "inbox") {
      const unread = this.mailbox.drainUnread(senderId);
      const formatted = formatTeamInboxBlock(unread, this.opts.challengeDir, {
        blockPeerWorkers: senderMeta?.mode === "clean",
      });
      return { ok: true, count: unread.length, formatted, messages: unread };
    }

    if (subPath === "message") {
      return await this.sendMessage(senderId, {
        to: String(body.to ?? ""),
        kind: typeof body.kind === "string" ? (body.kind as CollabMessageKind) : undefined,
        content: String(body.content ?? ""),
        attachments: Array.isArray(body.attachments) ? body.attachments.map(String) : undefined,
        urgent: Boolean(body.urgent),
        task_id: typeof body.task_id === "string" ? body.task_id : undefined,
      });
    }

    if (subPath === "tasks") {
      return this.taskBoard.handleAction({
        senderId,
        isLead,
        senderMode: senderMeta?.mode,
        body,
        roster: this.mailbox.listVisibleRoster(senderId),
        onClaimed: (taskId) => {
          const m = this.members.get(senderId);
          if (m) m.currentTaskId = taskId;
        },
        onUnblocked: (depId, unlocked) => {
          this.pushEvent({
            kind: "task_unblocked",
            task_id: unlocked.id,
            summary: `Task [${unlocked.id}] '${unlocked.title}' is now unblocked (dependency [${depId}] completed).`,
          });
        },
        onLog: (action, data) => this.opts.onCollabEventLog?.(action, data),
      });
    }

    // 以下原语严格仅限 Lead 调用（物理锁死 Depth=1，队友绝不可递归派人/分叉/杀队友）
    if (!isLead) {
      return { ok: false, error: `Forbidden: '/internal/collab/${subPath}' is restricted to Lead.` };
    }

    if (subPath === "spawn") {
      const workers = Array.isArray(body.workers) ? (body.workers as CollabSpawnSpec[]) : [];
      return await this.spawnMembers(workers);
    }
    if (subPath === "fork") {
      return await this.forkMember(body as unknown as CollabForkSpec);
    }
    if (subPath === "wait") {
      return await this.waitEvents({
        mode: body.mode === "all" ? "all" : "any",
        timeout_sec: typeof body.timeout_sec === "number" ? body.timeout_sec : undefined,
        worker_ids: Array.isArray(body.worker_ids) ? body.worker_ids.map(String) : undefined,
      });
    }
    if (subPath === "close") {
      return await this.closeMember(
        String(body.worker_id ?? ""),
        typeof body.reason === "string" ? body.reason : "lead_closed",
      );
    }

    return { ok: false, error: `Unknown collab endpoint '${subPath}'.` };
  }

  /** 挑战结束时统一中止并回收全部 running + idle 队友，确保零僵尸进程泄漏 */
  async shutdownAll(): Promise<void> {
    this.shuttingDown = true;
    const toClose = Array.from(this.members.values()).filter((m) => m.status === "running" || m.status === "idle");
    await Promise.all(
      toClose.map(async (m) => {
        m.closeRequested = true;
        m.closeReason = m.closeReason ?? "session_end";
        const w = m.worker;
        if (w && w.isRunning()) {
          await w.abort().catch(() => undefined);
          await this.opts.cleanupWorker(w).catch(() => undefined);
        }
        this.refreshArtifacts(m);
        m.status = "closed";
      }),
    );
    for (const wake of Array.from(this.waiters)) wake();
    this.waiters.clear();
  }
}
