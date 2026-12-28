/**
 * Collab V2 热保活协作运行时（L0 核心控制面）：
 * - 原子容量准入（`withCapacityLock` + 同步预留 + 物理关闭态计数 `closing`）：关闭中进程在 `cleanupWorker`
 *   真正退出前仍计入 `maxWarmWorkers`，新请求需等待 `closingPromise` 收敛后再准入（R2-5）；
 * - 统一单消费态与预算分页（R2-2 + EventBus/Mailbox 合一）：`worker_idle` 与 `worker_message` 绑定 `message_seq`，
 *   被动收信与 `waitEvents` 共享同一份消费集合；`waitEvents` 按字符预算分页交付，溢出项保持未读绝不截断丢报告；
 * - 二阶段在途 `steer` 租约（R2-3）：`urgent` 发送前 `claimInFlight`，成功 `commitInFlight`、失败 `releaseInFlight`；
 * - 强一致任务绑定与端到端关闭预算（R2-4 / R2-9）：握手后任务绑定失败立刻回滚清理且返回失败；`closeMember` 全阶段共享单截止预算。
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
  CollabEventBus,
  collectBudgetedLeadUpdates,
  routeCollabInternalRequest,
  withBoundedTimeout,
  type WaitWakeReason,
} from "./collab_ipc.js";
import {
  CollabMailbox,
  formatTeamInboxBlock,
  type CollabMessageKind,
  type CollabMessageRecord,
  type CollabMode,
} from "./collab_mailbox.js";
import { SharedTaskBoard, type CollabTaskRecord } from "./collab_tasks.js";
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
  workerId: string;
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
  lastActiveSeq: number;
  turns: number;
  lastAction?: string;
  lastReport?: string;
  liveTracePath?: string;
  artifactPath?: string;
  artifactLines?: number;
  closeRequested: boolean;
  closeReason?: string;
  /** 物理关闭进行中标记：cleanupWorker 真正完成前仍计入物理热池上限 maxWarmWorkers（R2-5） */
  closing: boolean;
  closingPromise: Promise<void> | null;
  pendingWakeMessages: string[];
  activeTurnPromise: Promise<void> | null;
}

const DEFAULT_CLOSE_BUDGET_MS = 22_000;
const DEFAULT_WAIT_MAX_CHARS = 9_500;

/** Collab V2 统一运行时（单题作用域）：托管 Lead + 热保活 Teammate 进程池、信箱、任务板与原生 `--fork` */
export class CollabRuntime {
  readonly maxActiveWorkers: number;
  readonly maxWarmWorkers: number;
  readonly maxTotalSpawns: number;
  readonly mailbox: CollabMailbox;
  readonly taskBoard: SharedTaskBoard;

  private readonly opts: CollabRuntimeOptions;
  private readonly closeBudgetMs: number;
  private readonly leadPrincipal: string;
  private readonly events: CollabEventBus;
  private readonly members = new Map<string, ManagedTeamMember>();
  private readonly runtimeIdToAlias = new Map<string, string>();
  private readonly pendingWakeQueue: string[] = [];
  private readonly inFlightLaunches = new Set<Promise<void>>();

  private capacityLock: Promise<void> = Promise.resolve();
  private reservedActiveSlots = 0;
  private reservedWarmSlots = 0;
  private usedSpawnQuota = 0;
  private workerIdSeq = 0;
  private launchedFreshSpawns = 0;
  private launchedForks = 0;
  private resumeCount = 0;
  private activitySeq = 0;
  private leadWorker: PiRpcWorker | null = null;
  private leadSessionFile?: string;
  private shuttingDown = false;

  constructor(opts: CollabRuntimeOptions) {
    this.opts = opts;
    this.closeBudgetMs = Math.max(150, opts.closeBudgetMs ?? DEFAULT_CLOSE_BUDGET_MS);
    this.leadPrincipal = `lead:s${opts.slotId}-p${opts.pass}`;
    this.maxActiveWorkers = Math.max(1, Math.min(8, opts.maxActiveWorkers));
    this.maxWarmWorkers = Math.max(this.maxActiveWorkers, opts.maxWarmWorkers ?? Math.max(8, this.maxActiveWorkers + 3));
    const scaledSpawns = 24 + Math.max(0, (opts.challenge.flag_count || 1) - 1) * 8;
    this.maxTotalSpawns = Math.max(this.maxActiveWorkers, opts.maxTotalSpawns ?? scaledSpawns);
    this.mailbox = new CollabMailbox(opts.challengeDir, { leadPrincipal: this.leadPrincipal });
    // EventBus 与 Mailbox 共享单一消费态：被动收信一旦读走某条 message_seq，对应事件立即视为已消费
    this.events = new CollabEventBus((msgSeq) => this.mailbox.isDelivered("lead", msgSeq));
    this.taskBoard = new SharedTaskBoard(opts.store);
  }

  attachLeadWorker(worker: PiRpcWorker): void {
    this.leadWorker = worker;
    this.leadSessionFile = worker.getSessionFile();
  }

  /** 将当前 Runtime 内短别名解析为跨 Pass 全局唯一权限主体（R2-1） */
  resolvePrincipal(alias: string): string {
    if (alias === "lead") return this.leadPrincipal;
    return this.members.get(alias)?.runtimeWorkerId ?? `s${this.opts.slotId}-p${this.opts.pass}-${alias}`;
  }

  /** 返回客观统计：spawns 为成功启动总队友数（含 fork）；warm 包含仍在物理退出的 closing 进程 */
  getStats(): { spawns: number; forks: number; resumes: number; messages: number; active: number; warm: number } {
    return {
      spawns: this.launchedFreshSpawns + this.launchedForks,
      forks: this.launchedForks,
      resumes: this.resumeCount,
      messages: this.mailbox.getMessageCount(),
      active: this.runningMembers().length,
      warm: this.liveWarmMembers().length,
    };
  }

  private withCapacityLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.capacityLock.then(fn, fn);
    this.capacityLock = next.then(() => undefined, () => undefined);
    return next;
  }

  private runningMembers(): ManagedTeamMember[] {
    return Array.from(this.members.values()).filter((m) => m.status === "running" && !m.closeRequested && !m.closing);
  }

  /** 物理存活热进程集合（含正在等待 abort/cleanupWorker 退出的 closing 进程，严守物理上限 maxWarmWorkers） */
  private liveWarmMembers(): ManagedTeamMember[] {
    return Array.from(this.members.values()).filter(
      (m) => m.closing || ((m.status === "running" || m.status === "idle") && !m.closeRequested),
    );
  }

  private effectiveActiveCount(): number {
    return this.runningMembers().length + this.reservedActiveSlots;
  }

  hasRunningMembers(): boolean {
    return this.runningMembers().length > 0;
  }

  /** 单一消费态检测：只要存在未消费事件或 Lead 未读信箱（含分页溢出项），Lead 就不可提前结束 */
  hasPendingLeadUpdates(): boolean {
    return this.events.hasUnread() || this.mailbox.hasUnread("lead");
  }

  notifyExternalEvent(
    kind: "flag_accepted" | "all_flags_captured" | "milestone" | "credential" | "pivot" | "worker_loop_alert",
    summary: string,
    workerId?: string,
  ): void {
    const alias = workerId ? this.runtimeIdToAlias.get(workerId) ?? workerId : undefined;
    this.events.push({ kind, summary, worker_id: alias });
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

  /** 仅在 `withCapacityLock` 内调用：优先等待正在关闭的进程物理退出，再按单调 LRU 淘汰最老 idle 成员（R2-5） */
  private async ensureWarmCapacityLocked(): Promise<void> {
    while (this.liveWarmMembers().length + this.reservedWarmSlots > this.maxWarmWorkers) {
      const closingMember = Array.from(this.members.values()).find((m) => m.closing && m.closingPromise);
      if (closingMember?.closingPromise) {
        await closingMember.closingPromise;
        continue;
      }
      const oldestIdle = Array.from(this.members.values())
        .filter((m) => m.status === "idle" && !m.closeRequested && !m.closing)
        .sort((a, b) => a.lastActiveSeq - b.lastActiveSeq)[0];
      if (!oldestIdle) break;
      await this.closeMember(oldestIdle.workerId, "lru_warm_eviction");
    }
  }

  private flushPendingWakeQueue(): void {
    while (this.pendingWakeQueue.length > 0 && this.effectiveActiveCount() < this.maxActiveWorkers) {
      const nextId = this.pendingWakeQueue.shift()!;
      const m = this.members.get(nextId);
      if (m && m.status === "idle" && m.worker?.isRunning() && !m.closeRequested && !m.closing && !this.shuttingDown) {
        this.wakeMemberWithInbox(m);
      }
    }
  }

  private trackLaunch<T>(promise: Promise<T>): Promise<T> {
    const settled = promise.then(() => undefined, () => undefined);
    this.inFlightLaunches.add(settled);
    void settled.finally(() => { this.inFlightLaunches.delete(settled); });
    return promise;
  }

  private buildSpawnOpts(
    member: ManagedTeamMember,
    laneIndex: number,
    maxTurns: number,
    extra?: { forkFromSessionPath?: string; resumeSessionPath?: string },
  ) {
    return {
      role: (member.tier === "sniper" ? "sniper" : "executor") as "executor" | "sniper",
      laneIndex,
      isolatePeerWorkers: member.mode === "clean",
      workerDir: member.workerDir,
      maxTurns,
      sessionDir: member.sessionDir,
      ...extra,
      collabRole: "member" as const,
      collabMode: member.mode,
      onCollab: (subPath: string, body: Record<string, unknown>) => this.handleInternalRequest(member.workerId, subPath, body),
      onToolActivity: (toolName: string, action: string) => {
        member.lastAction = action.slice(0, 110);
        this.touchMember(member);
        if (toolName !== "send_message" && toolName !== "team_tasks") this.mailbox.recordConcreteWork(member.workerId);
      },
    };
  }

  /** 在后台启动成员回合，回合自然结束前原子排空尾部未读信箱（根治 running -> idle 滞留窗） */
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
          // 遵循真实题目剩余预算，不再施加 900s(15m) 假上限提前腰斩长程深度会话
          const reply = await w.promptAndWait(msgToSend, remMs);
          member.turns = Math.max(member.turns, w.getTurnCount());
          this.touchMember(member);
          this.refreshArtifacts(member);
          const cleanReply = (reply || w.getLastAssistantText() || "(no final text response)").trim().slice(0, 3000);
          member.lastReport = cleanReply;
          if (this.shuttingDown || member.closeRequested || !w.isRunning()) break;

          // P1-3：与 member.status = "idle" 之间零 await，原子排空尾部到达的未读消息原地续跑
          const trailingUnread = this.mailbox.drainUnread(member.workerId);
          const continuation: string[] = [...member.pendingWakeMessages.splice(0)];
          if (trailingUnread.length > 0) {
            continuation.push(
              [
                formatTeamInboxBlock(trailingUnread, this.opts.challengeDir, { blockPeerWorkers: member.mode === "clean" }),
                "",
                "New message(s) arrived before your turn settled. Act on or respond to them in your warm session and provide an updated report.",
              ].join("\n"),
            );
          }
          if (continuation.length > 0) {
            currentPrompt = continuation.join("\n\n");
            continue;
          }

          // 写入规范信箱记录，并将 message_seq 绑定到 worker_idle 事件，实现单一消费态
          const posted = this.mailbox.postMessage({
            from: member.workerId, to: "lead", kind: "idle_report",
            content: cleanReply, task_id: member.currentTaskId, bypassRateLimit: true,
          });
          member.status = "idle";
          this.opts.onCollabEventLog?.("worker_idle", {
            worker_id: member.workerId, turns: member.turns,
            context_tokens: this.opts.getWorkerContextTokens(member.runtimeWorkerId),
            artifact_path: member.artifactPath ?? null,
          });
          this.events.push({
            kind: "worker_idle", worker_id: member.workerId,
            summary: `${member.workerId} (${member.title}) settled into idle after ${member.turns} turn(s) — full report delivered.`,
            final_report: cleanReply,
            message_seq: posted.ok ? posted.message.seq : undefined,
            task_id: member.currentTaskId, artifact_path: member.artifactPath,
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
            if (this.opts.store.acceptedFlagCount() < this.opts.challenge.flag_count) this.opts.onWorkerErrorTag?.();
            this.events.push({
              kind: "worker_error", worker_id: member.workerId,
              summary: `${member.workerId} (${member.title}) errored: ${errMsg.slice(0, 180)}`,
              artifact_path: member.artifactPath,
            });
            await this.opts.cleanupWorker(w).catch(() => undefined);
            this.flushPendingWakeQueue();
          }
          return;
        }
      }
      if (member.closeRequested && member.status === "running" && !member.closing) member.status = "closed";
    };

    const p = runTurn().finally(() => { if (member.activeTurnPromise === p) member.activeTurnPromise = null; });
    member.activeTurnPromise = p;
    p.catch(() => undefined);
  }

  private wakeMemberWithInbox(
    member: ManagedTeamMember,
  ): "woken_from_idle" | "queued_at_capacity" | "queued_running" | "no_unread" {
    if (member.status === "idle" && this.effectiveActiveCount() >= this.maxActiveWorkers) {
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
    if (member.status === "idle" && member.worker?.isRunning() && !member.closeRequested && !member.closing && !this.shuttingDown) {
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

  /** 原子校验容量、预留槽位并注册新成员占位（`spawnMembers` 与 `forkMember` 统一准入点） */
  private admitNewMemberSlot(opts: {
    title: string;
    mode: CollabMode;
    tier: "fast" | "sniper";
    parentWorkerId?: string;
    taskId?: string;
  }): Promise<{ ok: true; member: ManagedTeamMember; seq: number } | { ok: false; error: string }> {
    return this.withCapacityLock(async () => {
      if (this.shuttingDown) return { ok: false, error: "Runtime is shutting down." };
      if (this.opts.store.acceptedFlagCount() >= this.opts.challenge.flag_count) {
        return { ok: false, error: "All required flags already accepted." };
      }
      if (this.opts.getDeadlineMs() - Date.now() <= 20_000) {
        return { ok: false, error: "Insufficient time remaining (<20s)." };
      }
      if (opts.taskId) {
        const existingTask = this.taskBoard.getTask(opts.taskId);
        if (!existingTask) return { ok: false, error: `Unknown task '${opts.taskId}'.` };
        if (existingTask.status === "blocked") {
          return { ok: false, error: `Task '${opts.taskId}' is blocked by unfinished dependencies (${existingTask.blocked_by.join(", ")}).` };
        }
      }
      if (this.usedSpawnQuota >= this.maxTotalSpawns) {
        return { ok: false, error: `Total spawn limit reached (${this.maxTotalSpawns}).` };
      }
      if (this.effectiveActiveCount() >= this.maxActiveWorkers) {
        return { ok: false, error: `Max active running workers reached (${this.maxActiveWorkers}). Wait for a worker to go idle or close one first.` };
      }

      this.reservedActiveSlots += 1;
      this.reservedWarmSlots += 1;
      this.usedSpawnQuota += 1;
      let committed = false;
      try {
        await this.ensureWarmCapacityLocked();
        if (this.shuttingDown) return { ok: false, error: "Runtime is shutting down." };
        if (this.opts.store.acceptedFlagCount() >= this.opts.challenge.flag_count) {
          return { ok: false, error: "All required flags already accepted." };
        }
        if (this.liveWarmMembers().length + this.reservedWarmSlots > this.maxWarmWorkers) {
          return { ok: false, error: `Max warm workers reached (${this.maxWarmWorkers}) with no idle worker available to evict.` };
        }
        const seq = ++this.workerIdSeq;
        const workerId = `w${seq}`;
        const runtimeWorkerId = `s${this.opts.slotId}-p${this.opts.pass}-${workerId}`;
        const workerDir = this.opts.store.ensureWorkerDir(runtimeWorkerId);
        const sessionDir = path.join(workerDir, ".pi-sessions");
        fs.mkdirSync(sessionDir, { recursive: true });
        const now = Date.now();
        const member: ManagedTeamMember = {
          workerId, runtimeWorkerId, title: opts.title, mode: opts.mode, tier: opts.tier,
          status: "running", workerDir, sessionDir, parentWorkerId: opts.parentWorkerId,
          currentTaskId: opts.taskId, startedAtMs: now, lastActiveAtMs: now, lastActiveSeq: ++this.activitySeq,
          turns: 0, closeRequested: false, closing: false, closingPromise: null,
          pendingWakeMessages: [], activeTurnPromise: null,
        };
        this.members.set(workerId, member);
        this.runtimeIdToAlias.set(runtimeWorkerId, workerId);
        this.mailbox.registerMember({ memberId: workerId, principalId: runtimeWorkerId, title: opts.title, mode: opts.mode });
        committed = true;
        return { ok: true, member, seq };
      } finally {
        this.reservedActiveSlots -= 1;
        this.reservedWarmSlots -= 1;
        if (!committed) this.usedSpawnQuota = Math.max(0, this.usedSpawnQuota - 1);
      }
    });
  }

  /** 启动已获准入的成员：握手遇 shutdown 或任务绑定失败（R2-4）均立刻清理进程、回滚配额并返回明确错误 */
  private launchAdmittedMember(params: {
    member: ManagedTeamMember;
    seq: number;
    maxTurns: number;
    forkFromSessionPath?: string;
    initialPrompt: string;
    isFork: boolean;
  }): Promise<{ ok: true; member: ManagedTeamMember } | { ok: false; error: string }> {
    const { member, seq, maxTurns, forkFromSessionPath, initialPrompt, isFork } = params;
    return this.trackLaunch(
      (async (): Promise<{ ok: true; member: ManagedTeamMember } | { ok: false; error: string }> => {
        if (this.shuttingDown || member.closeRequested) {
          member.status = "closed";
          member.currentTaskId = undefined;
          this.usedSpawnQuota = Math.max(0, this.usedSpawnQuota - 1);
          return { ok: false, error: "Runtime shut down before spawning teammate." };
        }
        let spawnedWorker: PiRpcWorker | null = null;
        try {
          spawnedWorker = await this.opts.spawnWorker(
            member.runtimeWorkerId,
            this.buildSpawnOpts(member, (seq - 1) % this.maxActiveWorkers, maxTurns, { forkFromSessionPath }),
          );
        } catch (err) {
          member.status = "error";
          member.currentTaskId = undefined;
          this.usedSpawnQuota = Math.max(0, this.usedSpawnQuota - 1);
          this.flushPendingWakeQueue();
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
        if (this.shuttingDown || member.closeRequested) {
          member.worker = spawnedWorker;
          member.status = "closed";
          member.closeReason = member.closeReason ?? "shutdown_during_spawn";
          member.currentTaskId = undefined;
          this.usedSpawnQuota = Math.max(0, this.usedSpawnQuota - 1);
          await this.opts.cleanupWorker(spawnedWorker).catch(() => undefined);
          return { ok: false, error: "Runtime shut down while spawning teammate." };
        }

        // 关键不变量（R2-4）：任务在握手期间若变为 blocked 或持久化失败，严禁吞错启动，立刻回滚并回收新进程
        if (member.currentTaskId) {
          const upd = this.taskBoard.updateTask(
            member.currentTaskId,
            { status: "in_progress", owner: member.workerId, owner_principal: member.runtimeWorkerId },
            this.leadPrincipal,
          );
          if (!upd.ok) {
            member.worker = spawnedWorker;
            member.status = "closed";
            member.closeReason = "task_bind_failed";
            member.currentTaskId = undefined;
            this.usedSpawnQuota = Math.max(0, this.usedSpawnQuota - 1);
            await this.opts.cleanupWorker(spawnedWorker).catch(() => undefined);
            this.flushPendingWakeQueue();
            return { ok: false, error: upd.error };
          }
        }

        member.worker = spawnedWorker;
        member.sessionFile = spawnedWorker.getSessionFile();
        if (isFork) this.launchedForks += 1;
        else this.launchedFreshSpawns += 1;

        this.startMemberTurn(member, initialPrompt);
        return { ok: true, member };
      })(),
    );
  }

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
      if (!task) { spawned.push({ ok: false, title, error: "Empty task description." }); continue; }
      const tier: "fast" | "sniper" = this.opts.pass2ForceSniper || raw.tier === "sniper" ? "sniper" : "fast";
      const admitted = await this.admitNewMemberSlot({ title, mode, tier, taskId: raw.task_id });
      if (!admitted.ok) { spawned.push({ ok: false, title, mode, error: admitted.error }); continue; }

      const { member, seq } = admitted;
      const initialPrompt = buildTeammateInitialPrompt({
        challenge: this.opts.challenge, challengeDir: this.opts.challengeDir, store: this.opts.store,
        preflight: this.opts.preflight, workerId: member.workerId, workerDir: member.workerDir,
        spec: { ...raw, title, task, mode, tier }, mode, tier,
        roster: this.mailbox.listVisibleRoster(member.workerId), tasks: this.taskBoard.listTasks(),
      });
      const launched = await this.launchAdmittedMember({
        member, seq, maxTurns: Math.max(8, Math.min(200, Number(raw.max_turns) || 150)), initialPrompt, isFork: false,
      });
      if (launched.ok) {
        this.opts.onCollabEventLog?.("team_spawn", { worker_id: member.workerId, title, mode, tier, task_id: member.currentTaskId ?? null });
        spawned.push({ ok: true, worker_id: member.workerId, title, mode });
      } else {
        spawned.push({ ok: false, title, mode, error: launched.error });
      }
    }
    return {
      spawned, active_count: this.runningMembers().length,
      warm_count: this.liveWarmMembers().length, total_spawns: this.launchedFreshSpawns + this.launchedForks,
    };
  }

  async forkMember(spec: CollabForkSpec): Promise<{
    ok: boolean; worker_id?: string; source?: string; entries_kept?: number; entries_trimmed?: number; error?: string;
  }> {
    if (spec.mode === "clean") {
      return {
        ok: false,
        error: "Isolation policy: team_fork inherits prior session history and only supports mode='team'. Use team_spawn(mode='clean') for cognitive isolation.",
      };
    }
    const sourceRaw = String(spec.source ?? "self").trim();
    const sourceId = sourceRaw === "self" ? "lead" : sourceRaw;
    const title = String(spec.title ?? spec.task ?? "Forked Teammate").trim().slice(0, 120) || "Forked Teammate";
    const task = String(spec.task ?? "").trim();
    if (!task) return { ok: false, error: "Fork 'task' cannot be empty." };

    const sourceSession =
      sourceId === "lead" ? this.leadWorker?.getSessionFile() ?? this.leadSessionFile : this.members.get(sourceId)?.sessionFile;
    if (!sourceSession) return { ok: false, error: `Source '${sourceRaw}' has no persisted session file available to fork.` };

    const tier: "fast" | "sniper" = this.opts.pass2ForceSniper || spec.tier === "sniper" ? "sniper" : "fast";
    const admitted = await this.admitNewMemberSlot({ title, mode: "team", tier, parentWorkerId: sourceId, taskId: spec.task_id });
    if (!admitted.ok) return { ok: false, error: admitted.error };

    const { member, seq } = admitted;
    const snap = prepareCleanForkSnapshot(sourceSession, path.join(member.workerDir, ".fork-source.jsonl"));
    if (!snap.ok) {
      member.status = "error";
      this.usedSpawnQuota = Math.max(0, this.usedSpawnQuota - 1);
      this.flushPendingWakeQueue();
      return { ok: false, error: snap.error };
    }
    const launched = await this.launchAdmittedMember({
      member, seq, maxTurns: Math.max(8, Math.min(200, Number(spec.max_turns) || 150)),
      forkFromSessionPath: snap.path, isFork: true,
      initialPrompt: buildForkBranchPrompt({
        workerId: member.workerId, sourceId, mode: "team", workerDir: member.workerDir,
        title, task, boundaries: spec.boundaries, taskId: member.currentTaskId,
      }),
    });
    if (!launched.ok) return { ok: false, error: launched.error };

    this.opts.onCollabEventLog?.("team_fork", {
      worker_id: member.workerId, source: sourceId, mode: "team",
      entries_kept: snap.entriesKept, entries_trimmed: snap.entriesTrimmed,
    });
    return { ok: true, worker_id: member.workerId, source: sourceId, entries_kept: snap.entriesKept, entries_trimmed: snap.entriesTrimmed };
  }

  private async resumeEvictedMember(member: ManagedTeamMember): Promise<boolean> {
    if (!member.sessionFile || !fs.existsSync(member.sessionFile) || !this.mailbox.hasUnread(member.workerId)) return false;

    const admitted = await this.withCapacityLock(async () => {
      if (this.shuttingDown || member.closing || member.status !== "closed" || member.closeReason !== "lru_warm_eviction") return false;
      if (this.effectiveActiveCount() >= this.maxActiveWorkers) return false;
      this.reservedActiveSlots += 1;
      this.reservedWarmSlots += 1;
      try {
        await this.ensureWarmCapacityLocked();
        if (this.shuttingDown || member.status !== "closed" || member.closing) return false;
        if (this.liveWarmMembers().length + this.reservedWarmSlots > this.maxWarmWorkers) return false;
        member.closeRequested = false;
        member.closeReason = undefined;
        member.status = "running";
        this.touchMember(member);
        return true;
      } finally {
        this.reservedActiveSlots -= 1;
        this.reservedWarmSlots -= 1;
      }
    });
    if (!admitted) return false;

    return this.trackLaunch(
      (async () => {
        if (this.shuttingDown || member.closeRequested) { member.status = "closed"; return false; }
        let w: PiRpcWorker | null = null;
        try {
          w = await this.opts.spawnWorker(
            member.runtimeWorkerId,
            this.buildSpawnOpts(member, 0, 150, { resumeSessionPath: member.sessionFile }),
          );
        } catch {
          member.status = "closed";
          member.closeReason = "lru_warm_eviction";
          this.flushPendingWakeQueue();
          return false;
        }
        if (this.shuttingDown || member.closeRequested) {
          member.worker = w;
          member.status = "closed";
          member.closeReason = member.closeReason ?? "shutdown_during_resume";
          await this.opts.cleanupWorker(w).catch(() => undefined);
          return false;
        }
        const unread = this.mailbox.drainUnread(member.workerId);
        member.worker = w;
        member.sessionFile = w.getSessionFile() ?? member.sessionFile;
        if (unread.length === 0) {
          member.status = "idle";
          this.flushPendingWakeQueue();
          return true;
        }
        this.resumeCount += 1;
        this.opts.onCollabEventLog?.("worker_resume", { worker_id: member.workerId, session_file: member.sessionFile });
        this.startMemberTurn(
          member,
          [
            formatTeamInboxBlock(unread, this.opts.challengeDir, { blockPeerWorkers: member.mode === "clean" }),
            "",
            "Your session was transparently resumed from disk. Continue with full prior context and report back when done.",
          ].join("\n"),
        );
        return true;
      })(),
    );
  }

  /** 发送跨 Agent 消息：urgent 走二阶段在途租约（claim -> steer -> commit/release），彻底防重复与丢消息（R2-3） */
  async sendMessage(
    senderId: string,
    input: { to: string; kind?: CollabMessageKind; content: string; attachments?: string[]; urgent?: boolean; task_id?: string },
  ): Promise<{ ok: boolean; message_id?: string; delivered?: string[]; error?: string }> {
    const kind: CollabMessageKind =
      input.kind === "finding" || input.kind === "question" || input.kind === "directive" ||
      input.kind === "handoff" || input.kind === "update"
        ? input.kind
        : senderId === "lead" ? "directive" : "update";
    const urgent = Boolean(input.urgent && senderId === "lead");
    const posted = this.mailbox.postMessage({
      from: senderId, to: input.to, kind, content: input.content,
      attachments: input.attachments, urgent, task_id: input.task_id,
    });
    if (!posted.ok) return { ok: false, error: posted.error };

    const msg = posted.message;
    this.opts.onCollabEventLog?.("team_message", { id: msg.id, from: msg.from, to: msg.to, kind: msg.kind, urgent });

    const delivered: string[] = [];
    for (const rcpt of posted.recipients) {
      if (rcpt === "lead") {
        this.events.push({
          kind: "worker_message", worker_id: senderId,
          summary: `[${msg.kind}] ${senderId} -> lead: ${msg.content.slice(0, 180)}`,
          message: msg, message_seq: msg.seq, task_id: msg.task_id,
        });
        delivered.push("lead:notified");
        continue;
      }
      const target = this.members.get(rcpt);
      if (!target || target.status === "error" || target.closing) { delivered.push(`${rcpt}:offline`); continue; }
      if (target.status === "closed") {
        if (senderId === "lead" && target.closeReason === "lru_warm_eviction" && (await this.resumeEvictedMember(target))) {
          delivered.push(`${rcpt}:resumed_from_session`);
        } else {
          delivered.push(`${rcpt}:offline`);
        }
        continue;
      }
      if (target.status === "idle" && target.worker?.isRunning()) {
        delivered.push(`${rcpt}:${this.wakeMemberWithInbox(target)}`);
      } else if (target.status === "running" && target.worker?.isRunning()) {
        if (urgent) {
          // 关键不变量（R2-3）：发起 steer RPC 前同步 claimInFlight，并发 inbox 消费绝不会重复投递同一条消息
          if (!this.mailbox.claimInFlight(rcpt, msg.seq)) {
            delivered.push(`${rcpt}:already_delivered`);
            continue;
          }
          const steerText = formatTeamInboxBlock([msg], this.opts.challengeDir, { blockPeerWorkers: target.mode === "clean" });
          try {
            await target.worker.steer(steerText);
            this.mailbox.commitInFlight(rcpt, msg.seq);
            delivered.push(`${rcpt}:steered_live`);
          } catch {
            this.mailbox.releaseInFlight(rcpt, msg.seq);
            // 若 steer 失败时目标恰好已结算为 idle，立即补唤醒防滞留
            const latest = this.members.get(rcpt);
            if (latest && latest.status === "idle" && latest.worker?.isRunning() && !latest.closeRequested && !latest.closing) {
              this.wakeMemberWithInbox(latest);
            }
            delivered.push(`${rcpt}:steer_failed_queued`);
          }
        } else {
          delivered.push(`${rcpt}:queued_for_next_tool_result`);
        }
      } else if (target.status === "running") {
        delivered.push(`${rcpt}:queued_for_next_tool_result`);
      }
    }
    return { ok: true, message_id: msg.id, delivered };
  }

  /**
   * Lead 阻塞等待协作事件（预算分页 + 单消费态）：
   * 仅把本页在 `max_chars` 内实际完整装下的事件与未读消息标记为已消费，溢出项保留未读供下次拉取（R2-2）。
   */
  async waitEvents(opts?: { mode?: "any" | "all"; timeout_sec?: number; worker_ids?: string[]; max_chars?: number }): Promise<{
    woke_by: WaitWakeReason;
    events: CollabEventRecord[];
    unread_messages: CollabMessageRecord[];
    has_more_pending: boolean;
    remaining_pending_count: number;
    members: CollabMemberSnapshot[];
    tasks: CollabTaskRecord[];
    external_acceptance: { accepted_flags: number; flag_count: number; remaining_sec: number };
  }> {
    const mode = opts?.mode === "all" ? "all" : "any";
    const filterIds = opts?.worker_ids?.length ? new Set(opts.worker_ids) : null;
    const isSolved = () => this.opts.store.acceptedFlagCount() >= this.opts.challenge.flag_count;
    const hasRunningTargets = () => this.runningMembers().some((m) => !filterIds || filterIds.has(m.workerId));

    const finish = (wokeBy: WaitWakeReason) => {
      for (const m of this.runningMembers()) {
        const livePath = exportLiveWorkerTailArtifact({
          challengeDir: this.opts.challengeDir, artifactsDir: this.opts.store.artifactsDir,
          tracePath: this.opts.store.tracePath, workerId: m.runtimeWorkerId, maxSteps: 6,
        });
        if (livePath) m.liveTracePath = livePath;
      }

      const members = this.listMemberSnapshots();
      const tasks = this.taskBoard.listTasks();
      const external_acceptance = {
        accepted_flags: this.opts.store.acceptedFlagCount(),
        flag_count: this.opts.challenge.flag_count,
        remaining_sec: Math.max(0, Math.round((this.opts.getDeadlineMs() - Date.now()) / 1000)),
      };
      const maxChars = Math.max(4_000, opts?.max_chars ?? DEFAULT_WAIT_MAX_CHARS);
      const metaOverheadChars = JSON.stringify({ members, tasks, external_acceptance }).length + 250;
      const page = collectBudgetedLeadUpdates({
        events: this.events,
        mailbox: this.mailbox,
        maxChars,
        metaOverheadChars,
      });
      const effectiveWokeBy: WaitWakeReason =
        wokeBy === "no_running_workers" && (page.events.length > 0 || page.unreadMessages.length > 0) ? "events" : wokeBy;

      return {
        woke_by: effectiveWokeBy,
        events: page.events,
        unread_messages: page.unreadMessages,
        has_more_pending: page.hasMorePending,
        remaining_pending_count: page.remainingPendingCount,
        members,
        tasks,
        external_acceptance,
      };
    };

    if (isSolved()) return finish("all_flags_captured");
    if (mode === "any" && this.hasPendingLeadUpdates()) return finish("events");
    if (!hasRunningTargets()) return finish(this.hasPendingLeadUpdates() ? "events" : "no_running_workers");

    const remMs = Math.max(2_000, this.opts.getDeadlineMs() - Date.now() - 10_000);
    const reqMs = Math.max(5_000, Math.min(240_000, (opts?.timeout_sec ?? 90) * 1000));
    const wokeReason = await this.events.wait({
      mode, waitMs: Math.min(reqMs, remMs), isSolved, hasRunningTargets,
      hasUnreadLeadMail: () => this.mailbox.hasUnread("lead"),
    });
    return finish(wokeReason);
  }

  /**
   * 显式关闭并归档指定成员（共享端到端硬预算 closeBudgetMs + 物理退出期间占热池计数）：
   * - R2-5：关闭全过程保持 `member.closing = true` 直至 `cleanupWorker` 完成，防止物理进程数突破 `maxWarmWorkers`；
   * - R2-9：abort / activeTurn / conclude / cleanup 共享同一 `closeDeadlineMs`，严格收敛在 IPC 超时以内。
   */
  async closeMember(
    workerId: string,
    reason = "lead_closed",
  ): Promise<{ ok: boolean; worker_id: string; status: CollabMemberStatus; artifact_path?: string; message: string }> {
    const member = this.members.get(workerId);
    if (!member) return { ok: false, worker_id: workerId, status: "closed", message: `Unknown worker '${workerId}'.` };
    if (member.closing && member.closingPromise) {
      await member.closingPromise;
      return {
        ok: true, worker_id: workerId, status: "closed", artifact_path: member.artifactPath,
        message: `Closed '${workerId}' (${member.closeReason ?? reason}).`,
      };
    }
    if (member.status === "closed") {
      return { ok: true, worker_id: workerId, status: "closed", artifact_path: member.artifactPath, message: `Worker '${workerId}' is already closed.` };
    }

    member.closeRequested = true;
    member.closeReason = reason.slice(0, 120);
    member.closing = true;
    const deadlineMs = Date.now() + this.closeBudgetMs;
    const remainingMs = () => Math.max(10, deadlineMs - Date.now());

    const doClose = async (): Promise<void> => {
      try {
        const w = member.worker;
        if (w && w.isRunning()) {
          if (member.status === "running") {
            await withBoundedTimeout(w.abort(), Math.min(Math.max(40, Math.floor(this.closeBudgetMs * 0.2)), remainingMs()));
          }
          if (member.activeTurnPromise) {
            await withBoundedTimeout(member.activeTurnPromise, Math.min(Math.max(40, Math.floor(this.closeBudgetMs * 0.2)), remainingMs()));
          }
          const allSolved = this.opts.store.acceptedFlagCount() >= this.opts.challenge.flag_count;
          const cleanupReserveMs = Math.max(40, Math.floor(this.closeBudgetMs * 0.2));
          const concludeAllowanceMs = Math.min(10_000, remainingMs() - cleanupReserveMs);
          if (!allSolved && !this.shuttingDown && member.turns >= 2 && reason !== "lru_warm_eviction" && concludeAllowanceMs >= 80) {
            await withBoundedTimeout(
              this.opts.concludeWorker(w, member.runtimeWorkerId, `team_close:${member.closeReason}`, concludeAllowanceMs),
              concludeAllowanceMs,
            );
          }
          await withBoundedTimeout(this.opts.cleanupWorker(w), remainingMs());
        }
      } finally {
        this.refreshArtifacts(member);
        member.status = "closed";
        member.closing = false;
        member.closingPromise = null;
        this.opts.onCollabEventLog?.("team_close", {
          worker_id: workerId, reason: member.closeReason, artifact_path: member.artifactPath ?? null,
        });
        this.flushPendingWakeQueue();
      }
    };

    const p = doClose();
    member.closingPromise = p;
    await p;
    return {
      ok: true, worker_id: workerId, status: "closed", artifact_path: member.artifactPath,
      message: `Closed '${workerId}' (${member.closeReason}).${member.artifactPath ? ` Trace at ${member.artifactPath}.` : ""}`,
    };
  }

  handleInternalRequest(senderId: string, subPath: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return routeCollabInternalRequest(
      {
        challengeDir: this.opts.challengeDir,
        mailbox: this.mailbox,
        taskBoard: this.taskBoard,
        resolvePrincipal: (alias) => this.resolvePrincipal(alias),
        setMemberCurrentTask: (wid, taskId) => { const m = this.members.get(wid); if (m) m.currentTaskId = taskId; },
        pushTaskUnblocked: (depId, unlockedId, unlockedTitle) =>
          this.events.push({ kind: "task_unblocked", task_id: unlockedId, summary: `Task [${unlockedId}] '${unlockedTitle}' is now unblocked (dependency [${depId}] completed).` }),
        onCollabEventLog: this.opts.onCollabEventLog,
        sendMessage: (sid, input) => this.sendMessage(sid, input),
        spawnMembers: (specs) => this.spawnMembers(specs),
        forkMember: (spec) => this.forkMember(spec),
        waitEvents: (opts) => this.waitEvents(opts),
        closeMember: (wid, reason) => this.closeMember(wid, reason),
      },
      senderId,
      subPath,
      body,
    );
  }

  async shutdownAll(): Promise<void> {
    this.shuttingDown = true;
    for (const m of this.members.values()) {
      m.closeRequested = true;
      m.closeReason = m.closeReason ?? "session_end";
    }
    if (this.inFlightLaunches.size > 0) {
      await Promise.allSettled(Array.from(this.inFlightLaunches));
    }
    const pendingCloses = Array.from(this.members.values())
      .map((m) => m.closingPromise)
      .filter((p): p is Promise<void> => p !== null);
    if (pendingCloses.length > 0) {
      await Promise.allSettled(pendingCloses);
    }
    const toClose = Array.from(this.members.values()).filter(
      (m) => m.status === "running" || m.status === "idle" || Boolean(m.worker?.isRunning()),
    );
    await Promise.all(
      toClose.map(async (m) => {
        const w = m.worker;
        if (w && w.isRunning()) {
          await w.abort().catch(() => undefined);
          await this.opts.cleanupWorker(w).catch(() => undefined);
        }
        this.refreshArtifacts(m);
        m.status = "closed";
        m.closing = false;
      }),
    );
    this.pendingWakeQueue.length = 0;
    this.events.clearWaiters();
  }
}
