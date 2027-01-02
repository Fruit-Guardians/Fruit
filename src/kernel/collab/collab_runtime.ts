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
  buildForkBranchPrompt, buildIdleSettlementPayload, buildTeammateInitialPrompt,
  collectStalledRunningMembers, normalizeSpawnSpecs, prepareCleanForkSnapshot,
  resolveTeammateTurnRecovery, toCollabMemberSnapshot,
  type CollabForkSpec, type CollabMemberSnapshot, type CollabMemberStatus,
  type CollabRuntimeOptions, type CollabSpawnSpec, type ManagedTeamMember, type StalledMemberInfo,
} from "./collab_context.js";
import {
  buildCloseMemberResponse, buildWaitEventsResponse, CollabEventBus, confirmMemberCleanup,
  dispatchMailboxRecipients, routeCollabInternalRequest, withBoundedTimeout,
  type CloseMemberResult, type WaitEventsResponse, type WaitWakeReason,
} from "./collab_ipc.js";
import { isFlagGoalComplete } from "../core/utils.js";
import { CollabMailbox, formatTeamInboxBlock, type CollabMessageKind, type CollabMessageRecord, type CollabMode } from "./collab_mailbox.js";
import { SharedTaskBoard, type CollabTaskRecord } from "./collab_tasks.js";
import { countSafeFileLines, exportWorkerTraceArtifact } from "../state/evidence_index.js";
import { ingestTeammateReportToPinwhy } from "../state/live_memory.js";
import { captureWorkerBaselineCheckpoint, maybeRewindPollutedIdleWorker, SessionCheckpointTracker } from "../runtime/session_tree.js";
import type { PiRpcWorker } from "../runtime/pi_runner.js";

export {
  buildForkBranchPrompt, buildTeammateInitialPrompt, prepareCleanForkSnapshot,
  type CollabEventKind, type CollabEventRecord, type CollabForkSpec, type CollabMemberSnapshot,
  type CollabMemberStatus, type CollabRuntimeOptions, type CollabSpawnSpec, type StalledMemberInfo,
} from "./collab_context.js";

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
  private reportSeq = 0;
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
      spawns: this.launchedFreshSpawns + this.launchedForks, forks: this.launchedForks,
      resumes: this.resumeCount, messages: this.mailbox.getMessageCount(),
      active: this.runningMembers().length, warm: this.liveWarmMembers().length,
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

  /** 物理存活热进程集合（含 closing 与尚未确认退出的 close_unconfirmed 进程，严守物理上限 maxWarmWorkers） */
  private liveWarmMembers(): ManagedTeamMember[] {
    return Array.from(this.members.values()).filter(
      (m) => m.closing || m.status === "closing" || m.status === "close_unconfirmed" || ((m.status === "running" || m.status === "idle") && !m.closeRequested),
    );
  }

  private effectiveActiveCount(): number { return this.runningMembers().length + this.reservedActiveSlots; }
  hasRunningMembers(): boolean { return this.runningMembers().length > 0; }
  /** 单一消费态检测：只要存在未消费事件或 Lead 未读信箱（含分页溢出项），Lead 就不可提前结束 */
  hasPendingLeadUpdates(): boolean { return this.events.hasUnread() || this.mailbox.hasUnread("lead"); }

  notifyExternalEvent(
    kind:
      | "flag_accepted"
      | "all_flags_captured"
      | "finding_recorded"
      | "external_directive"
      | "credential"
      | "pivot"
      | "worker_loop_alert",
    summary: string,
    workerId?: string,
  ): void {
    const alias = workerId ? this.runtimeIdToAlias.get(workerId) ?? workerId : undefined;
    // external_directive 同步写入 Lead 信箱并以 message_seq 绑定事件总线，保证忙时被动收信与阻塞 waitEvents 均单次直达
    const ctrlMsg = kind === "external_directive" ? this.mailbox.postControlMessageToLead(summary) : null;
    this.events.push({
      kind,
      summary,
      worker_id: alias,
      ...(ctrlMsg ? { message_seq: ctrlMsg.seq, message: ctrlMsg } : {}),
    });
    if (kind === "all_flags_captured" || isFlagGoalComplete(this.opts.store.acceptedFlagCount(), this.opts.challenge.flag_count)) {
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
    return Array.from(this.members.values()).map((m) =>
      toCollabMemberSnapshot(m, now, this.opts.getWorkerContextTokens(m.runtimeWorkerId)),
    );
  }

  /** 返回当前静默超过 `stallThresholdMs` 的运行中队友，供反应式 AUTO-WAKE 精准区分“健康长跑”与“真实卡死” */
  listStalledRunningMembers(stallThresholdMs: number, nowMs = Date.now()): StalledMemberInfo[] {
    return collectStalledRunningMembers(this.members.values(), stallThresholdMs, nowMs);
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

  /** 仅在 `withCapacityLock` 内调用：优先收敛关闭中/已退出的未确认成员，再按单调 LRU 淘汰 idle 成员（跳过单次淘汰失败继续尝试候选） */
  private async ensureWarmCapacityLocked(): Promise<void> {
    const failedEvicts = new Set<string>();
    while (this.liveWarmMembers().length + this.reservedWarmSlots > this.maxWarmWorkers) {
      const closingMember = Array.from(this.members.values()).find((m) => m.closing && m.closingPromise);
      if (closingMember?.closingPromise) {
        await closingMember.closingPromise;
        continue;
      }
      // 若曾有 close_unconfirmed 成员的 OS 进程此刻已退出，先重跑完整 cleanupWorker 释放热槽与 Lease/Watchdog 追踪
      const exitedUnconfirmed = Array.from(this.members.values()).find(
        (m) => m.status === "close_unconfirmed" && !failedEvicts.has(m.workerId) && (!m.worker || !m.worker.isRunning()),
      );
      if (exitedUnconfirmed) {
        const recheck = await this.closeMember(exitedUnconfirmed.workerId, exitedUnconfirmed.closeReason ?? "recheck_exited");
        if (recheck.status !== "closed") failedEvicts.add(exitedUnconfirmed.workerId);
        continue;
      }
      const oldestIdle = Array.from(this.members.values())
        .filter((m) => m.status === "idle" && !m.closeRequested && !m.closing && !failedEvicts.has(m.workerId))
        .sort((a, b) => a.lastActiveSeq - b.lastActiveSeq)[0];
      if (!oldestIdle) break;
      oldestIdle.priorTurns = Math.max(oldestIdle.priorTurns ?? 0, oldestIdle.turns);
      const evictRes = await this.closeMember(oldestIdle.workerId, "lru_warm_eviction");
      if (evictRes.status !== "closed") failedEvicts.add(oldestIdle.workerId);
    }
  }

  private flushPendingWakeQueue(): void {
    while (this.pendingWakeQueue.length > 0 && this.effectiveActiveCount() < this.maxActiveWorkers) {
      const m = this.members.get(this.pendingWakeQueue.shift()!);
      if (m && m.status === "idle" && m.worker?.isRunning() && !m.closeRequested && !m.closing && !this.shuttingDown) this.wakeMemberWithInbox(m);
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
    extra?: { forkFromSessionPath?: string; resumeSessionPath?: string; inheritMaskFromWorkerId?: string },
  ) {
    return {
      role: (member.tier === "sniper" ? "sniper" : "executor") as "executor" | "sniper",
      laneIndex,
      isolatePeerWorkers: member.mode === "clean",
      workerDir: member.workerDir,
      maxTurns,
      sessionDir: member.sessionDir,
      ...extra,
      hasExternalWake: () => this.mailbox.hasUnread(member.workerId),
      onBackgroundHeartbeat: (activeBgJobs: number) => {
        member.lastAction = `waiting on bg_jobs (${activeBgJobs} running)`;
        this.touchMember(member);
      },
      collabRole: "member" as const,
      collabMode: member.mode,
      ...(member.readOnly ? { readOnly: true } : {}),
      ...(member.forkHomomorphicTools ? { forkHomomorphicTools: true, ...(this.opts.leadSystemPrompt ? { systemPromptOverride: this.opts.leadSystemPrompt } : {}) } : {}),
      ...(member.forkSourceCwd ? { forkSourceCwd: member.forkSourceCwd } : {}),
      onCollab: (subPath: string, body: Record<string, unknown>) => this.handleInternalRequest(member.workerId, subPath, body),
      onToolActivity: (toolName: string, action: string) => {
        member.lastAction = action.slice(0, 110);
        this.touchMember(member);
        if (toolName !== "send_message" && toolName !== "team_message" && toolName !== "team_tasks") this.mailbox.recordConcreteWork(member.workerId);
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
        if (!this.shuttingDown && !member.closeRequested) {
          member.status = "error";
          member.lastReport = "Error: worker exited before turn started";
          const cleanupSt = await this.finalizeWorkerCleanup(member, w, this.closeBudgetMs);
          if (cleanupSt === "closed") member.status = "error";
          this.flushPendingWakeQueue();
          this.events.push({ kind: "worker_error", worker_id: member.workerId, summary: `${member.workerId} exited before turn started`, artifact_path: member.artifactPath });
        } else {
          await this.finalizeWorkerCleanup(member, w, this.closeBudgetMs);
          this.events.notifyAll();
        }
        return;
      }
      let currentPrompt: string | undefined = await maybeRewindPollutedIdleWorker({
        worker: w, tracker: member.checkpointTracker, lastTurnOutcome: member.lastTurnOutcome, lastReport: member.lastReport,
        challenge: this.opts.challenge, store: this.opts.store, workerDir: member.workerDir, sessionDir: member.sessionDir,
        incomingPrompt: promptMessage, resetMaskState: this.opts.resetWorkerMaskState,
        onRewound: (rw) => {
          member.sessionFile = rw.newSessionFile ?? member.sessionFile;
          this.opts.onCollabEventLog?.("session_rewind", {
            worker_id: member.workerId, entries_kept: rw.entriesKept, entries_discarded: rw.entriesDiscarded,
            workspace_delta: rw.workspaceDeltaCount ?? 0,
          });
        },
      });
      const recovery = { guardRetries: 0, partialLengthRetries: 0, zeroThinkingRetries: 0 };
      while (currentPrompt !== undefined) {
        const msgToSend = currentPrompt;
        currentPrompt = undefined;
        try {
          // 动态绑定 getDeadlineMs 单一截止时间源：里程碑/进展续期延长截止时间时自动续等，绝不误杀
          const minDeadline = Date.now() + 15_000;
          const reply = await w.promptAndWait(msgToSend, () => Math.max(minDeadline, this.opts.getDeadlineMs() - 8_000));
          member.turns = Math.max(member.turns, (member.priorTurns ?? 0) + w.getTurnCount());
          this.touchMember(member);
          this.refreshArtifacts(member);
          const lastMsgText = typeof w.getLastMessageText === "function" ? w.getLastMessageText() : reply;
          const stopReason = typeof w.getLastStopReason === "function" ? w.getLastStopReason() : "";
          // 用当轮真实 lastMessageText 判定 thinking_exhausted/guard_aborted/empty，避免 Turn 1 旧开场白掩盖尾轮零输出截断
          const rawReply = lastMsgText || (stopReason === "length" ? "" : (reply || w.getLastAssistantText() || ""));
          const settlement = buildIdleSettlementPayload({
            workerId: member.workerId, runtimeWorkerId: member.runtimeWorkerId, title: member.title, turns: member.turns, rawReply, stopReason,
            hitMaxTurns: typeof w.didHitMaxTurns === "function" ? w.didHitMaxTurns() : false,
            abortRequested: typeof w.wasAbortRequested === "function" ? w.wasAbortRequested() : false,
            challengeDir: this.opts.challengeDir, artifactsDir: this.opts.store.artifactsDir, reportSeq: ++this.reportSeq,
          });
          member.lastTurnOutcome = settlement.turnOutcome; member.lastReport = settlement.inlineReport;
          member.lastReportTruncated = settlement.truncated; member.lastReportPath = settlement.fullReportPath;
          if (this.shuttingDown || member.closeRequested || !w.isRunning()) break;

          // Issue #2/#5：命中流护栏中止或 length 截断时先执行有界原地纠偏，避免静默落入假完成态
          const rec = resolveTeammateTurnRecovery({
            turnOutcome: settlement.turnOutcome, stopReason: settlement.stopReason, rawReply,
            didCallTools: typeof w.didLastMessageCallTools === "function" ? w.didLastMessageCallTools() : false,
            remainingMs: this.opts.getDeadlineMs() - Date.now(), state: recovery,
          });
          if (rec) {
            this.opts.onCollabEventLog?.(rec.action, { worker_id: member.workerId, mode: rec.mode });
            currentPrompt = rec.prompt;
            continue;
          }

          // P1-3：与 member.status = "idle" 之间零 await，原子排空尾部到达的未读消息原地续跑（触达 max_turns 时不再续跑）
          const trailingUnread = settlement.turnOutcome === "max_turns" ? [] : this.mailbox.drainUnread(member.workerId);
          const continuation: string[] = settlement.turnOutcome === "max_turns" ? [] : [...member.pendingWakeMessages.splice(0)];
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

          if (settlement.turnOutcome === "completed") {
            if (member.checkpointTracker) await captureWorkerBaselineCheckpoint(w, member.checkpointTracker, member.workerDir, "baseline");
            ingestTeammateReportToPinwhy(this.opts.store, {
              workerId: member.workerId, title: member.title, reportText: settlement.inlineReport,
              turnOutcome: settlement.turnOutcome, workerDir: member.workerDir,
            });
          }
          // 写入规范信箱记录并绑定 message_seq + 真实 turn_outcome + 无损截断指针
          const posted = this.mailbox.postMessage({
            from: member.workerId, to: "lead", kind: "idle_report", content: settlement.inlineReport,
            task_id: member.currentTaskId, bypassRateLimit: true, turn_outcome: settlement.turnOutcome,
            stop_reason: settlement.stopReason, truncated: settlement.truncated, raw_chars: settlement.rawChars,
            full_report_path: settlement.fullReportPath,
          });
          member.status = "idle";
          // 先排空 pendingWakeQueue 再推送事件，确保 waitEvents(mode="all") 不会在队首刚要被唤醒的窗口误判 all_settled
          this.flushPendingWakeQueue();
          this.opts.onCollabEventLog?.("worker_idle", {
            worker_id: member.workerId, turns: member.turns, turn_outcome: settlement.turnOutcome,
            stop_reason: settlement.stopReason ?? null, truncated: settlement.truncated, raw_chars: settlement.rawChars,
            full_report_path: settlement.fullReportPath ?? null,
            context_tokens: this.opts.getWorkerContextTokens(member.runtimeWorkerId), artifact_path: member.artifactPath ?? null,
          });
          this.events.push({
            kind: "worker_idle", worker_id: member.workerId, summary: settlement.summary, final_report: settlement.inlineReport,
            turn_outcome: settlement.turnOutcome,
            ...(settlement.truncated ? { truncated: true, raw_chars: settlement.rawChars, full_report_path: settlement.fullReportPath } : {}),
            message_seq: posted.ok ? posted.message.seq : undefined, task_id: member.currentTaskId, artifact_path: member.artifactPath,
          });
          return;
        } catch (err) {
          member.turns = Math.max(member.turns, (member.priorTurns ?? 0) + w.getTurnCount());
          this.refreshArtifacts(member);
          if (!member.closeRequested && !this.shuttingDown && !this.opts.externalAbortSignal?.aborted) {
            const errMsg = err instanceof Error ? err.message : String(err);
            const isBudgetExpiry = this.opts.getDeadlineMs() - Date.now() <= 20_000;
            member.status = "error";
            member.lastReport = `Error: ${errMsg.slice(0, 400)}`;
            // 正常预算到期绝不误标 LOOP_STUCK，仅真实运行期异常才上报错误标签
            if (!isBudgetExpiry && !isFlagGoalComplete(this.opts.store.acceptedFlagCount(), this.opts.challenge.flag_count)) {
              this.opts.onWorkerErrorTag?.();
            }
            const cleanupStatus = await this.finalizeWorkerCleanup(member, w, this.closeBudgetMs);
            if (cleanupStatus === "closed") member.status = "error";
            this.flushPendingWakeQueue();
            this.events.push({
              kind: "worker_error", worker_id: member.workerId,
              summary: `${member.workerId} (${member.title}) errored: ${errMsg.slice(0, 180)}`,
              artifact_path: member.artifactPath,
            });
          }
          return;
        }
      }
      if (member.closeRequested && member.status === "running" && !member.closing) {
        member.status = w.isRunning() ? "close_unconfirmed" : "closed";
        this.events.notifyAll();
      } else if (!this.shuttingDown && !member.closeRequested && member.status === "running" && !w.isRunning()) {
        // 进程在 promptAndWait 返回窗口意外退出：立即清理并转为 error，杜绝幽灵 running 拖死 Lead AUTO-WAKE
        await this.finalizeWorkerCleanup(member, w, this.closeBudgetMs);
        member.status = "error";
        this.flushPendingWakeQueue();
        this.events.push({ kind: "worker_error", worker_id: member.workerId, summary: `${member.workerId} (${member.title}) exited unexpectedly`, artifact_path: member.artifactPath });
      }
    };

    const p = runTurn().finally(() => { if (member.activeTurnPromise === p) member.activeTurnPromise = null; });
    member.activeTurnPromise = p;
    p.catch(() => undefined);
  }

  private wakeMemberWithInbox(
    member: ManagedTeamMember,
  ): "woken_from_idle" | "queued_at_capacity" | "queued_running" | "no_unread" {
    if (this.shuttingDown || member.closeRequested || member.closing) return "no_unread";
    const canWakeIdle = member.status === "idle" && Boolean(member.worker?.isRunning());
    const canQueueRunning = member.status === "running";
    if (!canWakeIdle && !canQueueRunning) return "no_unread";
    if (canWakeIdle && this.effectiveActiveCount() >= this.maxActiveWorkers) {
      if (!this.pendingWakeQueue.includes(member.workerId)) this.pendingWakeQueue.push(member.workerId);
      return "queued_at_capacity";
    }
    // 先校验状态前置条件再消费信箱，防止 closing/closed 成员把未读消息凭空吞掉
    const unread = this.mailbox.drainUnread(member.workerId);
    if (unread.length === 0) return "no_unread";
    const prompt = [
      formatTeamInboxBlock(unread, this.opts.challengeDir, { blockPeerWorkers: member.mode === "clean" }),
      "",
      "Respond to or act on the message(s) above using your warm session context. When done, provide a clear updated report.",
    ].join("\n");
    if (canWakeIdle) {
      // 唤醒 idle 队友时追加新一轮额度，根治前序触达 max_turns 后唤醒 1 轮秒死
      member.worker?.extendTurnBudget?.(Math.min(60, Math.max(25, Math.round((member.maxTurns ?? 80) * 0.5))));
      this.opts.onCollabEventLog?.("worker_wake", { worker_id: member.workerId, messages: unread.length });
      this.startMemberTurn(member, prompt);
      return "woken_from_idle";
    }
    member.pendingWakeMessages.push(prompt);
    return "queued_running";
  }

  /** 原子校验容量、预留槽位并注册新成员占位（`spawnMembers` 与 `forkMember` 统一准入点） */
  private admitNewMemberSlot(opts: {
    title: string;
    mode: CollabMode; tier: "fast" | "sniper"; readOnly?: boolean; forkHomomorphicTools?: boolean; parentWorkerId?: string; taskId?: string;
  }): Promise<{ ok: true; member: ManagedTeamMember; seq: number } | { ok: false; error: string }> {
    return this.withCapacityLock(async () => {
      if (this.shuttingDown || this.opts.externalAbortSignal?.aborted) return { ok: false, error: "Runtime is shutting down." };
      if (isFlagGoalComplete(this.opts.store.acceptedFlagCount(), this.opts.challenge.flag_count)) {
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
        if (isFlagGoalComplete(this.opts.store.acceptedFlagCount(), this.opts.challenge.flag_count)) {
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
          ...(opts.readOnly ? { readOnly: true } : {}),
          ...(opts.forkHomomorphicTools ? { forkHomomorphicTools: true } : {}),
          status: "running", workerDir, sessionDir, parentWorkerId: opts.parentWorkerId,
          currentTaskId: opts.taskId, startedAtMs: now, lastActiveAtMs: now, lastActiveSeq: ++this.activitySeq,
          turns: 0, closeRequested: false, closing: false, closingPromise: null,
          pendingWakeMessages: [], activeTurnPromise: null, checkpointTracker: new SessionCheckpointTracker(),
        };
        this.members.set(workerId, member);
        this.runtimeIdToAlias.set(runtimeWorkerId, workerId);
        this.mailbox.registerMember({ memberId: workerId, principalId: runtimeWorkerId, title: opts.title, mode: opts.mode });
        committed = true;
        return { ok: true, member, seq };
      } finally {
        this.reservedActiveSlots -= 1;
        this.reservedWarmSlots -= 1;
        if (!committed) {
          this.usedSpawnQuota = Math.max(0, this.usedSpawnQuota - 1);
          this.flushPendingWakeQueue();
        }
      }
    });
  }

  /** 启动已获准入的成员：握手遇 shutdown 或任务绑定失败（R2-4）均立刻清理进程、回滚配额并返回明确错误 */
  private launchAdmittedMember(params: {
    member: ManagedTeamMember;
    seq: number;
    maxTurns: number;
    forkFromSessionPath?: string;
    inheritMaskFromWorkerId?: string;
    initialPrompt: string;
    isFork: boolean;
  }): Promise<{ ok: true; member: ManagedTeamMember } | { ok: false; error: string }> {
    const { member, seq, maxTurns, forkFromSessionPath, inheritMaskFromWorkerId, initialPrompt, isFork } = params;
    return this.trackLaunch(
      (async (): Promise<{ ok: true; member: ManagedTeamMember } | { ok: false; error: string }> => {
        if (this.shuttingDown || member.closeRequested) {
          member.status = "closed";
          member.currentTaskId = undefined;
          this.usedSpawnQuota = Math.max(0, this.usedSpawnQuota - 1);
          return { ok: false, error: "Runtime shut down before spawning teammate." };
        }
        const laneIndex = (seq - 1) % this.maxActiveWorkers;
        member.laneIndex = laneIndex;
        member.maxTurns = maxTurns;
        let spawnedWorker: PiRpcWorker | null = null;
        try {
          spawnedWorker = await this.opts.spawnWorker(
            member.runtimeWorkerId,
            this.buildSpawnOpts(member, laneIndex, maxTurns, {
              forkFromSessionPath,
              ...(inheritMaskFromWorkerId ? { inheritMaskFromWorkerId } : {}),
            }),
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
          member.closeReason = member.closeReason ?? "shutdown_during_spawn";
          member.currentTaskId = undefined;
          this.usedSpawnQuota = Math.max(0, this.usedSpawnQuota - 1);
          await this.finalizeWorkerCleanup(member, spawnedWorker, this.closeBudgetMs);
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
            member.closeReason = "task_bind_failed";
            member.currentTaskId = undefined;
            this.usedSpawnQuota = Math.max(0, this.usedSpawnQuota - 1);
            await this.finalizeWorkerCleanup(member, spawnedWorker, this.closeBudgetMs);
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

  /** 两阶段真正并发扇出：先在 `withCapacityLock` 下原子准入全部有效槽位（确保配额一致且同批兄弟互见），再 `Promise.all` 并行启动所有 Pi 进程 */
  async spawnMembers(specs: CollabSpawnSpec[]): Promise<{
    spawned: Array<{ ok: boolean; worker_id?: string; title: string; mode?: CollabMode; read_only?: boolean; error?: string }>;
    active_count: number;
    warm_count: number;
    total_spawns: number;
  }> {
    const batch = normalizeSpawnSpecs(specs, this.maxActiveWorkers, Boolean(this.opts.pass2ForceSniper));
    const spawned: Array<{ ok: boolean; worker_id?: string; title: string; mode?: CollabMode; read_only?: boolean; error?: string }> = new Array(batch.length);
    const admittedBatch: Array<{ item: (typeof batch)[number]; member: ManagedTeamMember; seq: number }> = [];

    for (const item of batch) {
      if (item.error) { spawned[item.index] = { ok: false, title: item.title, error: item.error }; continue; }
      const admitted = await this.admitNewMemberSlot({
        title: item.title, mode: item.mode, tier: item.tier, readOnly: item.readOnly, taskId: item.raw.task_id,
      });
      if (!admitted.ok) {
        spawned[item.index] = { ok: false, title: item.title, mode: item.mode, ...(item.readOnly ? { read_only: true } : {}), error: admitted.error };
        continue;
      }
      admittedBatch.push({ item, member: admitted.member, seq: admitted.seq });
    }

    await Promise.all(
      admittedBatch.map(async ({ item, member, seq }) => {
        const initialPrompt = buildTeammateInitialPrompt({
          challenge: this.opts.challenge, challengeDir: this.opts.challengeDir, store: this.opts.store,
          preflight: this.opts.preflight, workerId: member.workerId, workerDir: member.workerDir,
          spec: { ...item.raw, title: item.title, task: item.task, mode: item.mode, tier: item.tier, read_only: item.readOnly },
          mode: item.mode, tier: item.tier,
          roster: this.mailbox.listVisibleRoster(member.workerId), tasks: this.taskBoard.listTasks(),
        });
        const launched = await this.launchAdmittedMember({ member, seq, maxTurns: item.maxTurns, initialPrompt, isFork: false });
        if (launched.ok) {
          this.opts.onCollabEventLog?.("team_spawn", {
            worker_id: member.workerId, title: item.title, mode: item.mode, tier: item.tier,
            read_only: item.readOnly, task_id: member.currentTaskId ?? null,
          });
          spawned[item.index] = { ok: true, worker_id: member.workerId, title: item.title, mode: item.mode, ...(item.readOnly ? { read_only: true } : {}) };
        } else {
          spawned[item.index] = { ok: false, title: item.title, mode: item.mode, ...(item.readOnly ? { read_only: true } : {}), error: launched.error };
        }
      }),
    );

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
    // 自 Lead 派生（或链式派生自 Lead-forked 队友）启用同态前缀契约，保住首轮 90%+ Token-0 KV-Cache
    const forkHomomorphicTools = sourceId === "lead" || Boolean(this.members.get(sourceId)?.forkHomomorphicTools);
    const admitted = await this.admitNewMemberSlot({ title, mode: "team", tier, forkHomomorphicTools, parentWorkerId: sourceId, taskId: spec.task_id });
    if (!admitted.ok) return { ok: false, error: admitted.error };

    const { member, seq } = admitted;
    const snap = prepareCleanForkSnapshot(sourceSession, path.join(member.workerDir, ".fork-source.jsonl"));
    if (!snap.ok) {
      member.status = "error"; this.usedSpawnQuota = Math.max(0, this.usedSpawnQuota - 1);
      this.flushPendingWakeQueue(); return { ok: false, error: snap.error };
    }
    // 继承最早根源的 `<cwd>`（链式分叉时沿用父成员的 forkSourceCwd，否则取快照头 cwd），确保 messages[0] 逐字节一致
    member.forkSourceCwd = this.members.get(sourceId)?.forkSourceCwd ?? snap.sourceCwd;
    const parentRuntimeWorkerId =
      sourceId === "lead" ? (this.leadWorker?.workerId ?? this.leadPrincipal) : this.members.get(sourceId)?.runtimeWorkerId;
    const launched = await this.launchAdmittedMember({
      member, seq, maxTurns: Math.max(8, Math.min(200, Number(spec.max_turns) || 150)),
      forkFromSessionPath: snap.path, inheritMaskFromWorkerId: parentRuntimeWorkerId, isFork: true,
      initialPrompt: buildForkBranchPrompt({
        workerId: member.workerId, sourceId, mode: "team", workerDir: member.workerDir,
        title, task, boundaries: spec.boundaries, taskId: member.currentTaskId, forkHomomorphicTools,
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
            this.buildSpawnOpts(member, member.laneIndex ?? 0, member.maxTurns ?? 150, { resumeSessionPath: member.sessionFile }),
          );
        } catch {
          member.status = "closed";
          member.closeReason = "lru_warm_eviction";
          this.flushPendingWakeQueue();
          return false;
        }
        if (this.shuttingDown || member.closeRequested) {
          member.worker = w;
          member.closeReason = member.closeReason ?? "shutdown_during_resume";
          await this.finalizeWorkerCleanup(member, w, this.closeBudgetMs);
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

  private isMemberPermanentlyOffline(m: ManagedTeamMember, senderId: string): boolean {
    if (m.status === "error" || m.status === "closing" || m.status === "close_unconfirmed" || m.closing) return true;
    return m.status === "closed" && !(senderId === "lead" && m.closeReason === "lru_warm_eviction");
  }

  /** 发送跨 Agent 消息：先验可达性杜绝零送达死信（P1-3），urgent 走二阶段在途租约防重复与丢消息（R2-3） */
  async sendMessage(
    senderId: string,
    input: { to: string; kind?: CollabMessageKind; content: string; attachments?: string[]; urgent?: boolean; task_id?: string },
  ): Promise<{
    ok: boolean; message_id?: string; delivered?: string[]; undelivered?: string[];
    truncated?: boolean; raw_chars?: number; full_report_path?: string; error?: string;
  }> {
    const targetKey = input.to.trim();
    if (targetKey && targetKey !== "all" && targetKey !== "lead") {
      const direct = this.members.get(targetKey);
      if (direct && this.isMemberPermanentlyOffline(direct, senderId)) {
        return { ok: false, undelivered: [`${direct.workerId}:offline`], error: `Recipient '${direct.workerId}' is ${direct.closing ? "closing" : direct.status} and cannot receive messages.` };
      }
    }
    const excludeRecipients = new Set(
      Array.from(this.members.values())
        .filter((m) => (targetKey === "all" && m.status === "closed") || this.isMemberPermanentlyOffline(m, senderId))
        .map((m) => m.workerId),
    );
    const kind: CollabMessageKind =
      input.kind === "finding" || input.kind === "question" || input.kind === "directive" ||
      input.kind === "handoff" || input.kind === "update"
        ? input.kind
        : senderId === "lead" ? "directive" : "update";
    const urgent = Boolean(input.urgent && senderId === "lead");
    const posted = this.mailbox.postMessage({
      from: senderId, to: targetKey, kind, content: input.content,
      attachments: input.attachments, urgent, task_id: input.task_id, excludeRecipients,
    });
    if (!posted.ok) return { ok: false, error: posted.error };

    const msg = posted.message;
    this.opts.onCollabEventLog?.("team_message", {
      id: msg.id, from: msg.from, to: msg.to, kind: msg.kind, urgent,
      ...(msg.truncated ? { truncated: true, raw_chars: msg.raw_chars, full_report_path: msg.full_report_path ?? null } : {}),
    });

    const { delivered, undelivered } = await dispatchMailboxRecipients({
      senderId,
      msg,
      recipients: posted.recipients,
      challengeDir: this.opts.challengeDir,
      mailbox: this.mailbox,
      events: this.events,
      members: this.members,
      resumeEvicted: (m) => this.resumeEvictedMember(m),
      wakeWithInbox: (m) => this.wakeMemberWithInbox(m),
    });
    if (delivered.length === 0) {
      return { ok: false, message_id: msg.id, delivered: [], undelivered, error: "Message persisted in mailbox.jsonl but zero recipients were reachable for delivery." };
    }
    return {
      ok: true, message_id: msg.id, delivered,
      ...(undelivered.length > 0 ? { undelivered } : {}),
      ...(msg.truncated ? { truncated: true, raw_chars: msg.raw_chars, full_report_path: msg.full_report_path } : {}),
    };
  }

  /**
   * Lead 阻塞等待协作事件（预算分页 + 单消费态）：
   * 仅把本页在 `max_chars` 内实际完整装下的事件与未读消息标记为已消费，溢出项保留未读供下次拉取（R2-2）。
   * `timeout_ms` 仅供内部反应式调度器传入细粒度心跳检测切片；外部 `team_wait` 工具沿用 `timeout_sec`（5..240s）。
   */
  async waitEvents(opts?: {
    mode?: "any" | "all"; timeout_sec?: number; timeout_ms?: number; worker_ids?: string[]; max_chars?: number;
  }): Promise<WaitEventsResponse> {
    const mode = opts?.mode === "all" ? "all" : "any";
    const filterIds = opts?.worker_ids?.length ? new Set(opts.worker_ids) : null;
    const isSolved = () => isFlagGoalComplete(this.opts.store.acceptedFlagCount(), this.opts.challenge.flag_count);
    const hasRunningTargets = () =>
      this.runningMembers().some((m) => !filterIds || filterIds.has(m.workerId)) ||
      this.pendingWakeQueue.some((id) => !filterIds || filterIds.has(id));

    const finish = (wokeBy: WaitWakeReason) =>
      buildWaitEventsResponse({
        wokeBy, runningMembers: this.runningMembers(), challengeDir: this.opts.challengeDir,
        artifactsDir: this.opts.store.artifactsDir, tracePath: this.opts.store.tracePath,
        getMembers: () => this.listMemberSnapshots(), tasks: this.taskBoard.listTasks(),
        acceptedFlags: this.opts.store.acceptedFlagCount(), flagCount: this.opts.challenge.flag_count,
        deadlineMs: this.opts.getDeadlineMs(), maxChars: Math.max(4_000, opts?.max_chars ?? DEFAULT_WAIT_MAX_CHARS),
        events: this.events, mailbox: this.mailbox,
      });

    if (isSolved()) return finish("all_flags_captured");
    if (this.opts.externalAbortSignal?.aborted) return finish("timeout");
    if (mode === "any" && this.hasPendingLeadUpdates()) return finish("events");
    if (!hasRunningTargets()) return finish(this.hasPendingLeadUpdates() ? "events" : "no_running_workers");

    const remMs = Math.max(opts?.timeout_ms !== undefined ? 50 : 2_000, this.opts.getDeadlineMs() - Date.now() - 10_000);
    const reqMs = opts?.timeout_ms !== undefined
      ? Math.max(50, Math.min(240_000, opts.timeout_ms))
      : Math.max(5_000, Math.min(240_000, (opts?.timeout_sec ?? 90) * 1000));
    const wokeReason = await this.events.wait({
      mode, waitMs: Math.min(reqMs, remMs), isSolved, hasRunningTargets,
      hasUnreadLeadMail: () => this.mailbox.hasUnread("lead"),
      externalAbortSignal: this.opts.externalAbortSignal,
    });
    return finish(wokeReason);
  }

  private async finalizeWorkerCleanup(
    member: ManagedTeamMember, worker: PiRpcWorker | undefined, timeoutMs: number, manageClosingFlag = true,
  ): Promise<CollabMemberStatus> {
    // 串行化单成员的所有物理清理路径（error 回调 / closeMember / shutdownAll），严禁对同一 Worker 并发双调 cleanupWorker
    if (manageClosingFlag && member.closingPromise) {
      await member.closingPromise;
      return member.status;
    }
    const runCleanup = () =>
      confirmMemberCleanup({
        member, worker, timeoutMs, cleanupWorker: (w) => this.opts.cleanupWorker(w), manageClosingFlag,
        onLateConfirmed: (m) => {
          this.opts.onCollabEventLog?.("team_close_confirmed_late", { worker_id: m.workerId, reason: m.closeReason ?? null });
          this.flushPendingWakeQueue();
          this.events.notifyAll();
        },
      });
    if (!manageClosingFlag) return runCleanup();
    let status: CollabMemberStatus = "close_unconfirmed";
    let p!: Promise<void>;
    p = (async () => {
      try { status = await runCleanup(); } finally {
        if (member.closingPromise === p) member.closingPromise = null;
      }
    })();
    member.closingPromise = p;
    await p;
    return status;
  }

  /**
   * 显式关闭并归档指定成员（严格状态机：running/idle -> closing -> closed | close_unconfirmed）：
   * 仅当 `cleanupWorker` 确认退出（ok 且 !isRunning）才能进入 `closed`；即使 `close_unconfirmed` 进程已退出也须完整跑完 `cleanupWorker`。
   */
  async closeMember(workerId: string, reason = "lead_closed"): Promise<CloseMemberResult> {
    const member = this.members.get(workerId);
    if (!member) return { ok: false, worker_id: workerId, status: "closed", message: `Unknown worker '${workerId}'.` };
    if (member.closing && member.closingPromise) {
      await member.closingPromise;
      return buildCloseMemberResponse(member, reason, false);
    }
    if (member.status === "closed") {
      return { ok: true, worker_id: workerId, status: "closed", artifact_path: member.artifactPath, message: `Worker '${workerId}' is already closed.` };
    }
    const wasRunning = member.status === "running";
    member.closeRequested = true; member.closeReason = reason.slice(0, 120);
    member.closeError = undefined; member.status = "closing"; member.closing = true;
    const deadlineMs = Date.now() + this.closeBudgetMs;
    const remainingMs = () => Math.max(10, deadlineMs - Date.now());
    const doClose = async (): Promise<void> => {
      try {
        const w = member.worker;
        if (w && w.isRunning()) {
          if (wasRunning) await withBoundedTimeout(w.abort(), Math.min(Math.max(40, Math.floor(this.closeBudgetMs * 0.35)), remainingMs()));
          if (member.activeTurnPromise) await withBoundedTimeout(member.activeTurnPromise, Math.min(Math.max(40, Math.floor(this.closeBudgetMs * 0.35)), remainingMs()));
        }
        await this.finalizeWorkerCleanup(member, w, remainingMs(), false);
      } finally {
        this.refreshArtifacts(member);
        member.closing = false; member.closingPromise = null;
        this.opts.onCollabEventLog?.("team_close", {
          worker_id: workerId, reason: member.closeReason, status: member.status,
          ...(member.closeError ? { close_error: member.closeError } : {}), artifact_path: member.artifactPath ?? null,
        });
        this.flushPendingWakeQueue(); this.events.notifyAll();
      }
    };
    const p = doClose(); member.closingPromise = p;
    await p;
    return buildCloseMemberResponse(member, reason, true);
  }

  handleInternalRequest(senderId: string, subPath: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return routeCollabInternalRequest({
      challengeDir: this.opts.challengeDir, mailbox: this.mailbox, taskBoard: this.taskBoard,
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
    }, senderId, subPath, body);
  }

  async shutdownAll(): Promise<void> {
    this.shuttingDown = true;
    for (const m of this.members.values()) { m.closeRequested = true; m.closeReason = m.closeReason ?? "session_end"; }
    if (this.inFlightLaunches.size > 0) await Promise.allSettled(Array.from(this.inFlightLaunches));
    const pendingCloses = Array.from(this.members.values()).map((m) => m.closingPromise).filter((p): p is Promise<void> => p !== null);
    if (pendingCloses.length > 0) await Promise.allSettled(pendingCloses);
    const toClose = Array.from(this.members.values()).filter(
      (m) => m.status === "running" || m.status === "idle" || m.status === "closing" || m.status === "close_unconfirmed" || Boolean(m.worker?.isRunning()),
    );
    await Promise.all(toClose.map(async (m) => {
      const w = m.worker;
      const deadlineMs = Date.now() + this.closeBudgetMs;
      if (w && w.isRunning()) {
        await withBoundedTimeout(w.abort(), Math.min(Math.max(40, Math.floor(this.closeBudgetMs * 0.35)), Math.max(10, deadlineMs - Date.now())));
      }
      await this.finalizeWorkerCleanup(m, w, Math.max(10, deadlineMs - Date.now()));
      this.refreshArtifacts(m);
    }));
    this.pendingWakeQueue.length = 0;
    this.events.clearWaiters();
  }
}
