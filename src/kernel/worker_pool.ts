/**
 * L0 实时并发 Worker 池（Live Worker Pool）：
 * 为持续在线的 Lead 编排 Agent 提供确定性进程托管原语（spawn / wait / steer / stop），
 * 将「什么时候派人、派多少人、给谁什么上下文、何时中途纠偏或止损」完全交还给 Lead，
 * 同时由 L0 严守并发上限、物理隔离（clean 模式）、外部验收事件唤醒、热总结落盘与零僵尸进程回收。
 */
import type { ChallengeStateStore } from "./state_store.js";
import type {
  Challenge,
  DelegateContextMode,
  FrontierCoverageSummary,
  LivePoolEvent,
  LivePoolHandle,
  LiveWorkerSpawnSpec,
  LiveWorkerStatusSnapshot,
  PreflightResult,
  WorkerExecutionReceipt,
} from "./types.js";
import type { PiRpcWorker } from "./pi_runner.js";
import {
  countSafeFileLines,
  exportLiveWorkerTailArtifact,
  exportWorkerTraceArtifact,
  extractWorkerExecutionReceipt,
  formatReceiptHighlight,
  judgeReadFileRef,
  writeLeadHandoffArtifact,
} from "./evidence_index.js";
import { buildFrontierCoverage, buildLiveWorkerPrompt, formatConciseResultPreview } from "./wave_context.js";

export { buildLiveWorkerPrompt };

export interface LiveWorkerSpawnCallbacks {
  spawnWorker: (
    workerId: string,
    opts: {
      role: "executor" | "sniper";
      laneIndex: number;
      isolatePeerWorkers: boolean;
      stallTurnLimit: number;
      maxTurns: number;
    },
  ) => Promise<PiRpcWorker>;
  runWorker: (worker: PiRpcWorker, initialPrompt: string) => Promise<void>;
  concludeWorker: (worker: PiRpcWorker, wid: string, reason: string) => Promise<void>;
  cleanupWorker: (worker: PiRpcWorker) => Promise<void>;
  onWorkerErrorTag?: () => void;
  onPoolEventLog?: (action: string, data: Record<string, unknown>) => void;
}

export interface LiveWorkerPoolOptions {
  challenge: Challenge;
  challengeDir: string;
  store: ChallengeStateStore;
  preflight: PreflightResult;
  slotId: number;
  pass: 1 | 2;
  maxActiveWorkers: number;
  maxTotalSpawns?: number;
  defaultStallTurns: number;
  /** 单 Worker 无新进展的墙钟早醒阈值（秒，默认 240s；检测慢轮询/长 sleep 盲区） */
  wallIdleAlertSec?: number;
  getDeadlineMs: () => number;
  pass2ForceSniper?: boolean;
  callbacks: LiveWorkerSpawnCallbacks;
}

interface ManagedWorkerEntry {
  workerId: string;
  workerDir: string;
  title: string;
  tier: "fast" | "sniper";
  contextMode: DelegateContextMode;
  startedAtMs: number;
  lastProgressAtMs: number;
  status: "running" | "completed" | "stopped" | "error";
  worker?: PiRpcWorker;
  intentId?: string;
  stopRequested: boolean;
  stopReason?: string;
  /** 若由 Lead 同步调用 stop_worker 回收，结果已直接返回给 Lead，避免再向 eventQueue 推重复唤醒事件 */
  suppressFinishEvent?: boolean;
  artifactPath?: string;
  artifactLines?: number;
  liveTracePath?: string;
  receipt?: WorkerExecutionReceipt;
  startCounts: { facts: number; creds: number; milestones: number; pivots: number; flags: number };
  hadProgress: boolean;
  finishReason?: string;
  lastAction?: string;
  recentActions: string[];
  lastResultPreview?: string;
  turns: number;
  turnsSinceMilestone: number;
  doomSteers: number;
  halfwayAlerted: boolean;
  wallIdleAlerted: boolean;
  donePromise: Promise<void>;
}

export class LiveWorkerPool implements LivePoolHandle {
  readonly maxActiveWorkers: number;
  readonly maxTotalSpawns: number;
  private readonly opts: LiveWorkerPoolOptions;
  private readonly entries = new Map<string, ManagedWorkerEntry>();
  private readonly eventQueue: LivePoolEvent[] = [];
  private readonly waiters = new Set<() => void>();
  private eventSeq = 0;
  private readCursor = 0;
  private spawnSeq = 0;
  private maxConcurrentObserved = 0;
  private steersDelivered = 0;
  private earlyStops = 0;
  private consecutiveZeroProgressFinishes = 0;
  private recentZeroProgressTitles: string[] = [];
  private shuttingDown = false;

  constructor(opts: LiveWorkerPoolOptions) {
    this.opts = opts;
    this.maxActiveWorkers = Math.max(1, Math.min(8, opts.maxActiveWorkers));
    // 多目标任务按目标数自动放大总派工上限（单目标 24，每增 1 枚目标 +8），与 Lead 动态轮次预算对齐
    const scaledDefaultSpawns = 24 + Math.max(0, (opts.challenge.flag_count || 1) - 1) * 8;
    this.maxTotalSpawns = Math.max(this.maxActiveWorkers, opts.maxTotalSpawns ?? scaledDefaultSpawns);
  }

  /** 由 L0 IPC 回调在运行时主动推送外部验收/里程碑/凭据事件，立刻唤醒正在 wait 的 Lead */
  notifyExternalEvent(
    kind: LivePoolEvent["kind"],
    summary: string,
    workerId?: string,
  ): void {
    // 多目标任务已有验收目标时，重复看到已有 flag_file 不应清零连续零进展计数，否则会屏蔽 representation_reset_hint
    const isRedundantFlagFile =
      kind === "milestone" &&
      this.opts.challenge.flag_count > 1 &&
      this.opts.store.acceptedFlagCount() > 0 &&
      /\bflag_file\b/i.test(summary);
    if (
      !isRedundantFlagFile &&
      (kind === "flag_accepted" || kind === "all_flags_captured" || kind === "milestone" || kind === "credential" || kind === "pivot")
    ) {
      this.consecutiveZeroProgressFinishes = 0;
      this.recentZeroProgressTitles = [];
      if (workerId) {
        const entry = this.entries.get(workerId);
        if (entry) {
          entry.hadProgress = true;
          entry.lastProgressAtMs = Date.now();
          entry.wallIdleAlerted = false;
        }
      }
    }
    this.pushEvent({ kind, summary, worker_id: workerId });
    if (kind === "all_flags_captured" || this.opts.store.acceptedFlagCount() >= this.opts.challenge.flag_count) {
      for (const entry of this.entries.values()) {
        if (entry.status === "running" && entry.worker?.isRunning()) {
          entry.stopRequested = true;
          entry.stopReason = "all_flags_captured";
          void entry.worker.abort();
        }
      }
    }
  }

  /**
   * 墙钟维度早醒检测（补齐按轮次计数对长 `sleep`/慢轮询的盲区）：
   * 若活 Worker 持续无实质进展超过 wallIdleAlertSec（默认 240s），或处于 sleep 轮询超 150s，
   * 立刻推送 worker_struggling 唤醒 Lead 止损或利用空闲槽并行开新路。
   */
  private checkWallClockStruggling(nowMs = Date.now()): void {
    if (this.opts.store.acceptedFlagCount() >= this.opts.challenge.flag_count) return;
    const wallSec = Math.max(1, this.opts.wallIdleAlertSec ?? 240);
    const sleepPollSec = Math.min(wallSec, Math.max(1, Math.round(wallSec * 0.625)));
    for (const entry of this.activeEntries()) {
      if (entry.wallIdleAlerted) continue;
      const idleSec = (nowMs - entry.lastProgressAtMs) / 1000;
      const isSleepPolling =
        /\bsleep\s+\d+/.test(entry.lastAction ?? "") ||
        entry.recentActions.some((a) => /\bsleep\s+\d+/.test(a));
      const thresholdSec = isSleepPolling ? sleepPollSec : wallSec;
      if (idleSec >= thresholdSec) {
        entry.wallIdleAlerted = true;
        const livePath = this.refreshLiveTail(entry);
        const idleSlots = Math.max(0, this.maxActiveWorkers - this.activeEntries().length);
        const reasonTag = isSleepPolling ? "sleep polling" : `${entry.turnsSinceMilestone} turns`;
        this.pushEvent({
          kind: "worker_struggling",
          worker_id: entry.workerId,
          summary: `${entry.workerId} (${entry.title}) ran ${Math.round(idleSec)}s w/o new progress (${reasonTag}; idle_slots=${idleSlots})${livePath ? ` — inspect ${livePath} to steer, stop, or fan out orthogonal workers` : ""}`,
          artifact_path: livePath,
        });
      }
    }
  }

  /** 记录运行中 Worker 的最新工具动作与轮次（更新轮次时绝不用空值或 turn_end 覆盖真实动作），并在半程停滞时主动早唤醒 Lead */
  updateWorkerActivity(workerId: string, action?: string, turns?: number): void {
    const entry = this.entries.get(workerId);
    if (!entry) return;
    if (action && action !== "turn_end") {
      const compact = action.slice(0, 110);
      entry.lastAction = compact;
      entry.recentActions.push(compact);
      if (entry.recentActions.length > 3) {
        entry.recentActions.splice(0, entry.recentActions.length - 3);
      }
    }
    if (typeof turns === "number" && turns > entry.turns) {
      const delta = turns - entry.turns;
      entry.turns = turns;
      entry.turnsSinceMilestone += delta;
      const halfway = Math.max(10, Math.floor(this.opts.defaultStallTurns / 2));
      if (
        entry.status === "running" &&
        !entry.halfwayAlerted &&
        entry.turnsSinceMilestone >= halfway &&
        this.opts.store.acceptedFlagCount() < this.opts.challenge.flag_count
      ) {
        entry.halfwayAlerted = true;
        const livePath = this.refreshLiveTail(entry);
        this.pushEvent({
          kind: "worker_struggling",
          worker_id: workerId,
          summary: `${workerId} (${entry.title}) reached ${entry.turnsSinceMilestone}/${this.opts.defaultStallTurns} turns w/o milestone${entry.lastResultPreview ? ` (${entry.lastResultPreview})` : ""}${livePath ? ` — inspect ${livePath} to steer or stop` : ""}`,
          artifact_path: livePath,
        });
      }
    }
    this.checkWallClockStruggling();
  }

  /** 记录运行中 Worker 的最新工具结果微摘要，零额外 LLM 成本为 Lead 提供实时透视 */
  recordToolResult(workerId: string, toolName: string, rawText: string, isError?: boolean): void {
    const entry = this.entries.get(workerId);
    if (!entry) return;
    entry.lastResultPreview = formatConciseResultPreview(toolName, rawText, isError);
  }

  /** 里程碑重置该 Worker 的无进展计数与半程告警标记（多目标已有验收时 flag_file 不重置全局停滞计数） */
  recordMilestone(workerId: string, milestoneKind?: string): void {
    const entry = this.entries.get(workerId);
    if (!entry) return;
    const isRedundantFlagFile =
      milestoneKind === "flag_file" &&
      this.opts.challenge.flag_count > 1 &&
      this.opts.store.acceptedFlagCount() > 0;
    entry.turnsSinceMilestone = 0;
    entry.halfwayAlerted = false;
    if (!isRedundantFlagFile) {
      entry.lastProgressAtMs = Date.now();
      entry.wallIdleAlerted = false;
      entry.hadProgress = true;
      this.consecutiveZeroProgressFinishes = 0;
      this.recentZeroProgressTitles = [];
    }
  }

  /** Worker 触发 doom_steer（重复命令/WAF 撞墙）时立刻推一条 worker_struggling 早唤醒 Lead 介入会诊 */
  recordDoomSteer(workerId: string, reason: string): void {
    const entry = this.entries.get(workerId);
    if (!entry || entry.status !== "running") return;
    entry.doomSteers += 1;
    const livePath = this.refreshLiveTail(entry);
    this.pushEvent({
      kind: "worker_struggling",
      worker_id: workerId,
      summary: `${workerId} (${entry.title}) hit doom_steer (${reason}, #${entry.doomSteers})${livePath ? ` — inspect ${livePath} to steer or stop` : ""}`,
      artifact_path: livePath,
    });
  }

  private refreshLiveTail(entry: ManagedWorkerEntry): string | undefined {
    const p = exportLiveWorkerTailArtifact({
      challengeDir: this.opts.challengeDir,
      artifactsDir: this.opts.store.artifactsDir,
      tracePath: this.opts.store.tracePath,
      workerId: entry.workerId,
      maxSteps: 6,
    });
    if (p) entry.liveTracePath = p;
    return entry.liveTracePath;
  }

  private pushEvent(ev: Omit<LivePoolEvent, "seq" | "ts">): void {
    this.eventQueue.push({ seq: ++this.eventSeq, ts: Date.now(), ...ev });
    if (this.eventQueue.length > 200) {
      this.eventQueue.splice(0, this.eventQueue.length - 200);
    }
    for (const wake of Array.from(this.waiters)) {
      wake();
    }
  }

  private activeEntries(): ManagedWorkerEntry[] {
    // 已被 Lead 显式请求 stop 的 Worker 立即让出逻辑并发配额，避免收尾阶段卡住新 Worker 派生
    return Array.from(this.entries.values()).filter((e) => e.status === "running" && !e.stopRequested);
  }

  getExternalStatus(): { accepted_flags: number; flag_count: number; remaining_sec: number } {
    return {
      accepted_flags: this.opts.store.acceptedFlagCount(),
      flag_count: this.opts.challenge.flag_count,
      remaining_sec: Math.max(0, Math.round((this.opts.getDeadlineMs() - Date.now()) / 1000)),
    };
  }

  getStats(): { totalSpawns: number; maxConcurrent: number; steersDelivered: number; earlyStops: number } {
    return {
      totalSpawns: this.spawnSeq,
      maxConcurrent: this.maxConcurrentObserved,
      steersDelivered: this.steersDelivered,
      earlyStops: this.earlyStops,
    };
  }

  listWorkers(): LiveWorkerStatusSnapshot[] {
    return this.buildWorkerSnapshots(false);
  }

  /** 为 wait_events 生成精简快照：活 Worker 保留全部体征，已结束 Worker 压缩为单行回执防 Shared Echo 与 O(N^2) 膨胀 */
  private buildWorkerSnapshots(compactFinished: boolean): LiveWorkerStatusSnapshot[] {
    const now = Date.now();
    return Array.from(this.entries.values()).map((e) => {
      const base: LiveWorkerStatusSnapshot = {
        worker_id: e.workerId,
        title: e.title,
        status: e.status,
        tier: e.tier,
        context_mode: e.contextMode,
        turns: e.worker ? Math.max(e.turns, e.worker.getTurnCount()) : e.turns,
        elapsed_sec: Math.max(0, Math.round((now - e.startedAtMs) / 1000)),
        ...(e.artifactPath ? { artifact_path: e.artifactPath } : {}),
        ...(typeof e.artifactLines === "number" ? { artifact_lines: e.artifactLines } : {}),
        ...(e.finishReason ? { finish_reason: e.finishReason } : {}),
      };
      if (e.status === "running" || !compactFinished) {
        return {
          ...base,
          turns_since_milestone: e.turnsSinceMilestone,
          ...(e.doomSteers > 0 ? { doom_steers: e.doomSteers } : {}),
          ...(e.lastAction ? { last_action: e.lastAction } : {}),
          ...(e.recentActions.length > 0 ? { recent_actions: [...e.recentActions] } : {}),
          ...(e.lastResultPreview ? { last_result_preview: e.lastResultPreview } : {}),
          ...(e.status === "running" && e.liveTracePath ? { live_trace_path: e.liveTracePath } : {}),
          ...(e.receipt ? { receipt_highlight: formatReceiptHighlight(e.receipt) } : {}),
        };
      }
      return {
        ...base,
        ...(e.receipt ? { receipt_highlight: formatReceiptHighlight(e.receipt) } : {}),
      };
    });
  }

  /** 汇总跨 Worker 全局覆盖账本（Stigmergy 地图），防重复试探并高亮独有异常 */
  buildFrontierSummary(): FrontierCoverageSummary | undefined {
    return buildFrontierCoverage(
      this.opts.store,
      this.opts.challenge.unique_code,
      Array.from(this.entries.values()).map((e) => ({
        workerId: e.workerId,
        anomalies: e.receipt?.unique_anomalies ?? [],
      })),
    );
  }

  /** 导出 Handoff 所需全量条目摘要 */
  getHandoffWorkerRecords() {
    return Array.from(this.entries.values()).map((e) => ({
      worker_id: e.workerId,
      title: e.title,
      tier: e.tier,
      status: e.status,
      turns: e.turns,
      artifact_path: e.artifactPath,
      artifact_lines: e.artifactLines,
      receipt: e.receipt,
    }));
  }

  private collectDeltaFindingsAndReceipt(entry: ManagedWorkerEntry): WorkerExecutionReceipt {
    const assets = this.opts.store.getAssets();
    const curEpoch = assets.instance_epoch;
    const deltaFindings: string[] = [];
    const newCreds = assets.credentials.filter((c) => c.epoch === curEpoch).slice(entry.startCounts.creds);
    for (const c of newCreds) deltaFindings.push(`cred(${c.kind}:${c.principal})`);
    const newMs = (assets.milestones ?? []).filter((m) => m.epoch === curEpoch).slice(entry.startCounts.milestones);
    for (const m of newMs) deltaFindings.push(`milestone(${m.kind}: ${m.summary.slice(0, 60)})`);
    const newPivots = (assets.pivots ?? []).filter((p) => p.epoch === curEpoch).slice(entry.startCounts.pivots);
    for (const p of newPivots) deltaFindings.push(`pivot(${p.host}:${p.access})`);
    const factDelta = Math.max(0, this.opts.store.confirmedFactCount() - entry.startCounts.facts);
    if (factDelta > 0) deltaFindings.push(`+${factDelta} confirmed fact(s)`);
    if (newCreds.length > 0 || newMs.length > 0 || newPivots.length > 0 || this.opts.store.acceptedFlagCount() > entry.startCounts.flags) {
      entry.hadProgress = true;
    }
    const receipt = extractWorkerExecutionReceipt({
      challengeDir: this.opts.challengeDir,
      tracePath: this.opts.store.tracePath,
      workerDir: entry.workerDir,
      workerId: entry.workerId,
      artifactPath: entry.artifactPath,
      artifactLines: entry.artifactLines,
      deltaFindings,
    });
    entry.receipt = receipt;
    return receipt;
  }

  async spawnWorkers(specs: LiveWorkerSpawnSpec[]): Promise<{
    spawned: Array<{ ok: boolean; worker_id?: string; title: string; error?: string }>;
    active_count: number;
    total_spawns: number;
  }> {
    const spawned: Array<{ ok: boolean; worker_id?: string; title: string; error?: string }> = [];
    for (const rawSpec of specs.slice(0, this.maxActiveWorkers)) {
      const title = String(rawSpec.title ?? rawSpec.task ?? "Worker").trim().slice(0, 120) || "Worker";
      const task = String(rawSpec.task ?? rawSpec.title ?? "").trim();
      if (!task) {
        spawned.push({ ok: false, title, error: "Empty task description." });
        continue;
      }
      if (this.shuttingDown) {
        spawned.push({ ok: false, title, error: "Pool is shutting down." });
        continue;
      }
      if (this.opts.store.acceptedFlagCount() >= this.opts.challenge.flag_count) {
        spawned.push({ ok: false, title, error: "All flags already accepted." });
        continue;
      }
      if (this.opts.getDeadlineMs() - Date.now() <= 20_000) {
        spawned.push({ ok: false, title, error: "Insufficient challenge time remaining (<20s)." });
        continue;
      }
      if (this.spawnSeq >= this.maxTotalSpawns) {
        spawned.push({ ok: false, title, error: `Total spawn limit reached (${this.maxTotalSpawns}).` });
        continue;
      }
      if (this.activeEntries().length >= this.maxActiveWorkers) {
        spawned.push({
          ok: false,
          title,
          error: `Max concurrent active workers reached (${this.maxActiveWorkers}). Stop or wait for an active worker first.`,
        });
        continue;
      }

      const seq = ++this.spawnSeq;
      const workerId = `s${this.opts.slotId}-p${this.opts.pass}-w${seq}`;
      const tier: "fast" | "sniper" =
        this.opts.pass2ForceSniper || rawSpec.tier === "sniper" ? "sniper" : "fast";
      const contextMode: DelegateContextMode =
        rawSpec.context_mode === "shared_facts" ? "shared_facts" : "clean";
      const maxTurns = Math.max(6, Math.min(45, Number(rawSpec.max_turns) || 28));

      const intent = this.opts.store.createIntent(
        title,
        `[context_mode=${contextMode}] [tier=${tier}] ${task.slice(0, 320)}`,
      );
      const { prompt, isCleanMode } = buildLiveWorkerPrompt({
        challenge: this.opts.challenge,
        challengeDir: this.opts.challengeDir,
        store: this.opts.store,
        preflight: this.opts.preflight,
        workerId,
        spec: { ...rawSpec, title, task, context_mode: contextMode, tier },
        tier,
      });

      const assetsNow = this.opts.store.getAssets();
      const curEpoch = assetsNow.instance_epoch;
      const nowSpawn = Date.now();
      const entry: ManagedWorkerEntry = {
        workerId,
        workerDir: this.opts.store.ensureWorkerDir(workerId),
        title,
        tier,
        contextMode,
        startedAtMs: nowSpawn,
        lastProgressAtMs: nowSpawn,
        status: "running",
        intentId: intent.id,
        stopRequested: false,
        startCounts: {
          facts: this.opts.store.confirmedFactCount(),
          creds: assetsNow.credentials.filter((c) => c.epoch === curEpoch).length,
          milestones: (assetsNow.milestones ?? []).filter((m) => m.epoch === curEpoch).length,
          pivots: (assetsNow.pivots ?? []).filter((p) => p.epoch === curEpoch).length,
          flags: this.opts.store.acceptedFlagCount(),
        },
        hadProgress: false,
        recentActions: [],
        turns: 0,
        turnsSinceMilestone: 0,
        doomSteers: 0,
        halfwayAlerted: false,
        wallIdleAlerted: false,
        donePromise: Promise.resolve(),
      };
      this.entries.set(workerId, entry);
      const activeNow = this.activeEntries().length;
      this.maxConcurrentObserved = Math.max(this.maxConcurrentObserved, activeNow);

      try {
        const w = await this.opts.callbacks.spawnWorker(workerId, {
          role: tier === "sniper" ? "sniper" : "executor",
          laneIndex: (seq - 1) % this.maxActiveWorkers,
          isolatePeerWorkers: isCleanMode,
          stallTurnLimit: this.opts.defaultStallTurns,
          maxTurns,
        });
        entry.worker = w;
        this.opts.callbacks.onPoolEventLog?.("lead_spawn", {
          worker_id: workerId,
          title,
          context_mode: contextMode,
          tier,
          focus_files: rawSpec.focus_files?.length ?? 0,
          active_count: activeNow,
        });

        // 后台异步执行 Worker，完成/中止/异常后统一温热总结、归档一手轨迹并唤醒 Lead
        entry.donePromise = (async () => {
          let finishReason = "completed";
          let hadError = false;
          try {
            await this.opts.callbacks.runWorker(w, prompt);
          } catch (err) {
            hadError = true;
            finishReason = err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120);
            if (!entry.stopRequested && this.opts.store.acceptedFlagCount() < this.opts.challenge.flag_count) {
              this.opts.callbacks.onWorkerErrorTag?.();
            }
            if (w.isRunning()) await w.abort().catch(() => undefined);
          } finally {
            entry.turns = Math.max(entry.turns, w.getTurnCount());
            // 先瞬时归档一手轨迹（<5ms），再跑温热总结，确保 stop_worker 绝不会因总结耗时丢失 artifact_path
            const artPath = exportWorkerTraceArtifact({
              challengeDir: this.opts.challengeDir,
              artifactsDir: this.opts.store.artifactsDir,
              tracePath: this.opts.store.tracePath,
              workerId,
              label: "live",
            });
            if (artPath) {
              entry.artifactPath = artPath;
              entry.artifactLines = countSafeFileLines(this.opts.challengeDir, artPath);
            }
            const allSolved = this.opts.store.acceptedFlagCount() >= this.opts.challenge.flag_count;
            if (!allSolved && !this.shuttingDown && (!entry.stopRequested || entry.turns >= 2)) {
              await this.opts.callbacks
                .concludeWorker(w, workerId, entry.stopRequested ? `lead_stop:${entry.stopReason ?? "stopped"}` : "live_worker_done")
                .catch(() => undefined);
            }
            await this.opts.callbacks.cleanupWorker(w).catch(() => undefined);

            const receipt = this.collectDeltaFindingsAndReceipt(entry);
            entry.status = entry.stopRequested ? "stopped" : hadError ? "error" : "completed";
            entry.finishReason = entry.stopRequested ? entry.stopReason ?? "lead_stopped" : finishReason;
            if (entry.hadProgress) {
              this.consecutiveZeroProgressFinishes = 0;
              this.recentZeroProgressTitles = [];
            } else if (!allSolved && !this.shuttingDown) {
              this.consecutiveZeroProgressFinishes += 1;
              this.recentZeroProgressTitles.push(title);
              if (this.recentZeroProgressTitles.length > 4) this.recentZeroProgressTitles.shift();
            }
            if (entry.intentId) {
              try {
                this.opts.store.finishIntent(
                  entry.intentId,
                  "done",
                  `${entry.status}${entry.stopReason ? ` (${entry.stopReason})` : ""} by ${workerId} (${entry.turns} turns)`,
                );
              } catch {
                // Ignore intent state update failure during teardown
              }
            }
            if (!entry.suppressFinishEvent) {
              const lineNote = typeof entry.artifactLines === "number" ? ` (${entry.artifactLines} lines)` : "";
              this.pushEvent({
                kind: "worker_finished",
                worker_id: workerId,
                summary: `${workerId} (${title}) ${entry.status} after ${entry.turns} turn(s)${entry.artifactPath ? ` — inspect ${entry.artifactPath}${lineNote}` : ""}`,
                artifact_path: entry.artifactPath,
                receipt,
              });
            }
          }
        })();
        entry.donePromise.catch(() => undefined);
        spawned.push({ ok: true, worker_id: workerId, title });
      } catch (err) {
        entry.status = "error";
        entry.finishReason = err instanceof Error ? err.message : String(err);
        spawned.push({ ok: false, title, error: entry.finishReason });
      }
    }

    return {
      spawned,
      active_count: this.activeEntries().length,
      total_spawns: this.spawnSeq,
    };
  }

  async waitEvents(opts?: {
    mode?: "any" | "all";
    timeout_sec?: number;
    worker_ids?: string[];
  }): Promise<{
    woke_by: "events" | "all_done" | "all_flags_captured" | "timeout" | "no_active_workers";
    events: LivePoolEvent[];
    workers: LiveWorkerStatusSnapshot[];
    external_acceptance: { accepted_flags: number; flag_count: number; remaining_sec: number };
    frontier_coverage?: FrontierCoverageSummary;
    representation_reset_hint?: string;
  }> {
    const mode = opts?.mode === "all" ? "all" : "any";
    const targetIds = opts?.worker_ids?.length ? new Set(opts.worker_ids) : null;

    const drainUnread = (): LivePoolEvent[] => {
      const unread = this.eventQueue.filter((e) => e.seq > this.readCursor);
      if (unread.length > 0) {
        this.readCursor = unread[unread.length - 1].seq;
      }
      return unread;
    };

    const hasRunningTargets = (): boolean =>
      this.activeEntries().some((e) => !targetIds || targetIds.has(e.workerId));

    const finishWait = (
      wokeBy: "events" | "all_done" | "all_flags_captured" | "timeout" | "no_active_workers",
      events: LivePoolEvent[],
    ) => {
      // 每次唤醒 Lead 前为仍在运行的活 Worker 增量刷新最近 6 步实时轨迹，供 Lead 直接 read_file 透视
      for (const e of this.activeEntries()) {
        this.refreshLiveTail(e);
      }
      this.opts.callbacks.onPoolEventLog?.("lead_wait", {
        mode,
        woke_by: wokeBy,
        events_count: events.length,
        active_count: this.activeEntries().length,
      });
      const frontier = this.buildFrontierSummary();
      const ext = this.getExternalStatus();
      const repResetHint =
        ext.accepted_flags < ext.flag_count && this.consecutiveZeroProgressFinishes >= 3
          ? `${this.consecutiveZeroProgressFinishes} consecutive workers finished with zero new milestones/credentials/flags (${this.recentZeroProgressTitles.slice(-3).join(" | ")}). Challenge your current problem framing: inspect unique_anomalies/untested surfaces in frontier_coverage, pivot to an orthogonal attack class, or dispatch a clean sniper worker.`
          : undefined;
      return {
        woke_by: wokeBy,
        events,
        workers: this.buildWorkerSnapshots(true),
        external_acceptance: ext,
        ...(frontier ? { frontier_coverage: frontier } : {}),
        ...(repResetHint ? { representation_reset_hint: repResetHint } : {}),
      };
    };

    if (this.opts.store.acceptedFlagCount() >= this.opts.challenge.flag_count) {
      return finishWait("all_flags_captured", drainUnread());
    }

    this.checkWallClockStruggling();

    // 零丢事件保证：若在 Lead 翻文件期间已有新事件到达，mode="any" 立刻返回
    if (mode === "any") {
      const pending = drainUnread();
      if (pending.length > 0) return finishWait("events", pending);
    }

    if (!hasRunningTargets()) {
      const pending = drainUnread();
      return finishWait(pending.length > 0 ? "events" : "no_active_workers", pending);
    }

    const remMs = Math.max(2_000, this.opts.getDeadlineMs() - Date.now() - 12_000);
    const requestedMs = Math.max(5_000, Math.min(240_000, (opts?.timeout_sec ?? 90) * 1000));
    const waitMs = Math.min(requestedMs, remMs);

    const wokeReason = await new Promise<"events" | "all_done" | "all_flags_captured" | "timeout">((resolve) => {
      let settled = false;
      const done = (r: "events" | "all_done" | "all_flags_captured" | "timeout") => {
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
          const hasNew = this.eventQueue.some((e) => e.seq > this.readCursor);
          if (hasNew) {
            done("events");
            return;
          }
          if (!hasRunningTargets()) {
            done("all_done");
            return;
          }
        } else {
          if (!hasRunningTargets()) {
            done("all_done");
            return;
          }
        }
      };
      const timer = setTimeout(() => done("timeout"), waitMs);
      timer.unref?.();
      this.waiters.add(check);
      check();
    });

    this.checkWallClockStruggling();
    return finishWait(wokeReason, drainUnread());
  }

  async steerWorker(opts: {
    worker_id: string;
    instruction: string;
    attach_files?: string[];
  }): Promise<{ ok: boolean; worker_id: string; status: string; message: string }> {
    const entry = this.entries.get(opts.worker_id);
    if (!entry) {
      return { ok: false, worker_id: opts.worker_id, status: "unknown", message: `Unknown worker_id '${opts.worker_id}'.` };
    }
    if (entry.status !== "running" || !entry.worker?.isRunning()) {
      return {
        ok: false,
        worker_id: opts.worker_id,
        status: entry.status,
        message: `Worker ${opts.worker_id} is no longer running (status=${entry.status}${entry.artifactPath ? `, artifact=${entry.artifactPath}` : ""}). Spawn a new worker if follow-up is needed.`,
      };
    }

    const blocks: string[] = [
      "[LEAD LIVE STEER — New verified intelligence from Lead Orchestrator]",
      opts.instruction.trim(),
    ];
    let attachedCount = 0;
    for (const rel of (opts.attach_files ?? []).slice(0, 4)) {
      const excerpt = judgeReadFileRef(this.opts.challengeDir, rel, 80);
      if (!excerpt.startsWith("Error:")) {
        blocks.push("", excerpt);
        attachedCount += 1;
      }
    }

    try {
      await entry.worker.steer(blocks.join("\n"));
      this.steersDelivered += 1;
      this.opts.callbacks.onPoolEventLog?.("lead_steer", {
        worker_id: opts.worker_id,
        attach_files: attachedCount,
        delivered: true,
      });
      return {
        ok: true,
        worker_id: opts.worker_id,
        status: "running",
        message: `Live steer delivered to ${opts.worker_id} (attached ${attachedCount} file excerpt(s)).`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.opts.callbacks.onPoolEventLog?.("lead_steer", {
        worker_id: opts.worker_id,
        attach_files: attachedCount,
        delivered: false,
      });
      return { ok: false, worker_id: opts.worker_id, status: entry.status, message: `Steer failed: ${msg}` };
    }
  }

  async stopWorker(opts: {
    worker_id: string;
    reason?: string;
  }): Promise<{
    ok: boolean;
    worker_id: string;
    status: string;
    artifact_path?: string;
    receipt?: WorkerExecutionReceipt;
    message: string;
  }> {
    const entry = this.entries.get(opts.worker_id);
    if (!entry) {
      return { ok: false, worker_id: opts.worker_id, status: "unknown", message: `Unknown worker_id '${opts.worker_id}'.` };
    }
    if (entry.status !== "running") {
      return {
        ok: true,
        worker_id: opts.worker_id,
        status: entry.status,
        artifact_path: entry.artifactPath,
        message: `Worker ${opts.worker_id} already finished (${entry.status}).`,
      };
    }

    entry.stopRequested = true;
    entry.suppressFinishEvent = true;
    entry.stopReason = (opts.reason ?? "lead_stopped").slice(0, 120);
    this.earlyStops += 1;
    await entry.worker?.abort().catch(() => undefined);
    await Promise.race([
      entry.donePromise,
      new Promise<void>((r) => {
        const t = setTimeout(r, 18_000);
        t.unref?.();
      }),
    ]);
    // 兜底：若底层进程收尾超时，仍同步补导出轨迹并落定 stopped 状态，保证 Lead 拿到 artifact 且不卡槽
    if (!entry.artifactPath) {
      const artPath = exportWorkerTraceArtifact({
        challengeDir: this.opts.challengeDir,
        artifactsDir: this.opts.store.artifactsDir,
        tracePath: this.opts.store.tracePath,
        workerId: opts.worker_id,
        label: "live",
      });
      if (artPath) {
        entry.artifactPath = artPath;
        entry.artifactLines = countSafeFileLines(this.opts.challengeDir, artPath);
      }
    }
    if (entry.status === "running") {
      entry.status = "stopped";
      entry.finishReason = entry.stopReason;
    }
    const receipt = entry.receipt ?? this.collectDeltaFindingsAndReceipt(entry);
    this.opts.callbacks.onPoolEventLog?.("lead_stop", {
      worker_id: opts.worker_id,
      reason: entry.stopReason,
      artifact_path: entry.artifactPath ?? null,
    });
    const lineNote = typeof entry.artifactLines === "number" ? ` (${entry.artifactLines} lines)` : "";
    return {
      ok: true,
      worker_id: opts.worker_id,
      status: entry.status,
      artifact_path: entry.artifactPath,
      receipt,
      message: `Stopped ${opts.worker_id}.${entry.artifactPath ? ` Trace archived at ${entry.artifactPath}${lineNote}.` : ""}`,
    };
  }

  /** 终态强制回收：中止并等待全部残留 Worker 干净退出，杜绝僵尸进程泄漏 */
  async shutdownAll(): Promise<void> {
    this.shuttingDown = true;
    for (const entry of this.entries.values()) {
      if (entry.status === "running") {
        entry.stopRequested = true;
        entry.stopReason = entry.stopReason ?? "session_end";
        await entry.worker?.abort().catch(() => undefined);
      }
    }
    await Promise.race([
      Promise.allSettled(Array.from(this.entries.values()).map((e) => e.donePromise)),
      new Promise<void>((r) => {
        const t = setTimeout(r, 20_000);
        t.unref?.();
      }),
    ]);
  }
}

/**
 * 调度器桥接函数：在 L0 LiveWorkerPool 上运行持续在线 Lead 编排会话，
 * 统一执行终态权威门禁（外部验收永远高于模型 done 声明）、结构化观测落盘与全量 Worker 回收。
 */
export async function executeLeadSessionOnPool(opts: {
  poolOptions: LiveWorkerPoolOptions;
  hasUnstartedChallenges: boolean;
  runLeadSession: NonNullable<import("./types.js").StrategyHooks["runLeadSession"]>;
  setActivePool: (pool: LiveWorkerPool | null) => void;
  onUiPhase: (phase: string, action: string) => void;
  log: (level: import("./ui.js").LogLevel, scope: string, msg: string) => void;
  recordEvent: (
    level: import("./ui.js").LogLevel,
    scope: string,
    msg: string,
    kind: import("./report.js").RunEventKind,
    data?: Record<string, unknown>,
  ) => void;
}): Promise<{
  exitReason: string;
  shouldParkForPass2: boolean;
  hotForked: boolean;
  spawns: number;
}> {
  const { poolOptions, hasUnstartedChallenges, runLeadSession, setActivePool, onUiPhase, log, recordEvent } = opts;
  const { challenge: ch, store, pass } = poolOptions;
  const pool = new LiveWorkerPool({
    ...poolOptions,
    callbacks: {
      ...poolOptions.callbacks,
      onPoolEventLog: (action, data) => {
        poolOptions.callbacks.onPoolEventLog?.(action, data);
        recordEvent("INFO", ch.unique_code, `${action}`, "lead", { pass, action, ...data });
        const activeNow = pool.listWorkers().filter((w) => w.status === "running").length;
        onUiPhase(activeNow > 0 ? `Lead (${activeNow} live)` : "Lead", action.replace(/^lead_/, ""));
      },
    },
  });
  setActivePool(pool);
  onUiPhase("Lead", "live orchestration");

  let exitReason = "completed";
  let shouldParkForPass2 = false;
  let hotForked = false;
  let spawns = 0;

  try {
    const res = await runLeadSession({
      challenge: ch,
      store,
      preflight: poolOptions.preflight,
      pool,
      slotId: poolOptions.slotId,
      pass,
      hasUnstartedChallenges,
      onLeadEvent: (action, data) => {
        recordEvent("INFO", ch.unique_code, action, "lead", { pass, action, ...(data ?? {}) });
      },
    });
    const stats = pool.getStats();
    spawns = stats.totalSpawns;
    hotForked = stats.maxConcurrent > 1;

    const accepted = store.acceptedFlagCount();
    const claimConflict = res.status === "done" && accepted < ch.flag_count;
    recordEvent("INFO", ch.unique_code, `lead_finish status=${res.status} spawns=${stats.totalSpawns} maxK=${stats.maxConcurrent}`, "lead", {
      pass,
      action: "lead_finish",
      status: res.status,
      turns: res.turns,
      files_inspected: res.files_inspected.length,
      total_spawns: stats.totalSpawns,
      max_concurrent: stats.maxConcurrent,
      steers_delivered: stats.steersDelivered,
      early_stops: stats.earlyStops,
      ...(claimConflict ? { claim_conflict: true } : {}),
    });

    if (accepted >= ch.flag_count) {
      exitReason = "solved";
    } else if (claimConflict) {
      log("WARN", ch.unique_code, `[AUTHORITY-GATE] Lead claimed done with ${accepted}/${ch.flag_count} accepted -> preserving Pass 2`);
      exitReason = "reasoner_claimed_done_unverified";
      if (pass === 1) shouldParkForPass2 = true;
    } else if (res.status === "park") {
      exitReason = "lead_park";
      if (pass === 1) shouldParkForPass2 = true;
    } else if (res.status === "timeout") {
      exitReason = "timeout";
      if (pass === 1) shouldParkForPass2 = true;
    } else if (res.status === "error") {
      exitReason = "lead_error";
      if (pass === 1) shouldParkForPass2 = true;
    } else {
      exitReason = "lead_exhausted";
      if (pass === 1) shouldParkForPass2 = true;
    }

    // Pass 未通关且已派出过 Worker 时，确定性落盘交接卡 artifacts/lead_handoff.md，让 Pass 2 Lead 首轮即从前沿接续
    if (accepted < ch.flag_count && stats.totalSpawns > 0) {
      writeLeadHandoffArtifact({
        challengeDir: poolOptions.challengeDir,
        artifactsDir: store.artifactsDir,
        pass,
        acceptedFlags: accepted,
        flagCount: ch.flag_count,
        leadStatus: res.status,
        rationale: res.rationale,
        workers: pool.getHandoffWorkerRecords(),
        frontier: pool.buildFrontierSummary(),
      });
    }
  } finally {
    await pool.shutdownAll();
    setActivePool(null);
  }

  return { exitReason, shouldParkForPass2, hotForked, spawns };
}
