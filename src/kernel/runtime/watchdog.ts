import type { AttemptLease } from "./lifecycle.js";
import type { PiRpcWorker } from "./pi_runner.js";
import { killSharedPtyServer } from "./pty_tool.js";

/** 看门狗仅需的最小远端回收句柄：兼容 `TSecClient`（`closeWithRetry`）与通用 `ArenaAdapter`（`closeTask`） */
export type WatchdogCloseHandle =
  | { closeWithRetry: (uniqueCode: string) => Promise<void> }
  | { closeTask: (uniqueCode: string) => Promise<void> };

export interface WatchdogCallbacks {
  onWorkerCrash?: (challengeCode: string, workerId: string, reason: string) => Promise<void>;
  onShutdownStart?: () => void;
  onShutdownComplete?: () => void;
}

/**
 * L0 确定性看门狗（Watchdog）：
 * - 优先通过共享的 `AttemptLease.release()` 协调清理（与正常/异常 `finally` 共享同一幂等 Promise，杜绝并发双关容器与重复清理）；
 * - 对未被 Lease 托管的独立 Worker/容器（或 Lease 报告释放未确认的远端容器）兜底关停与 `/close`，防止遗留孤儿容器；
 * - 捕获 `SIGTERM` / `SIGINT` 后在时间盒内幂等优雅退出。
 */
export class KernelWatchdog {
  private readonly closeHandle: WatchdogCloseHandle;
  private readonly callbacks: WatchdogCallbacks;
  private activeLeases = new Map<string, AttemptLease>();
  private activeContainers = new Set<string>();
  private activeWorkers = new Map<string, PiRpcWorker>();
  /** 关停完成后仍未确认释放的远端容器（诚实保留状态，绝不静默清空伪装已释放） */
  public readonly unconfirmedContainers = new Set<string>();
  /** 关停完成后仍未确认退出的 Worker 进程 ID（绝不静默清空伪装已退出） */
  public readonly unconfirmedWorkers = new Set<string>();
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;
  private signalHandlersInstalled = false;

  constructor(closeHandle: WatchdogCloseHandle, callbacks: WatchdogCallbacks = {}) {
    this.closeHandle = closeHandle;
    this.callbacks = callbacks;
  }

  private async closeRemoteContainer(code: string): Promise<void> {
    if ("closeTask" in this.closeHandle) {
      await this.closeHandle.closeTask(code);
    } else {
      await this.closeHandle.closeWithRetry(code);
    }
  }

  installSignalHandlers(): void {
    if (this.signalHandlersInstalled) return;
    this.signalHandlersInstalled = true;
    // 使用持续监听器拦截关停期间的重复 SIGTERM/SIGINT，避免二次信号直接强杀进程中断 `/close` 收尾
    const handle = () => {
      if (this.shuttingDown) return;
      void this.gracefulShutdown(8_000).finally(() => process.exit(0));
    };
    process.on("SIGTERM", handle);
    process.on("SIGINT", handle);
  }

  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  /** 按唯一 leaseId 追踪租约，避免同题 Pass 2 覆盖尚未确认释放的 Pass 1 租约 */
  trackLease(lease: AttemptLease): void {
    this.activeLeases.set(lease.leaseId, lease);
  }

  untrackLease(leaseOrMissionCode: AttemptLease | string): void {
    if (typeof leaseOrMissionCode !== "string") {
      this.activeLeases.delete(leaseOrMissionCode.leaseId);
      return;
    }
    for (const [id, lease] of this.activeLeases.entries()) {
      if (lease.missionCode === leaseOrMissionCode) {
        this.activeLeases.delete(id);
      }
    }
  }

  trackContainer(uniqueCode: string): void {
    this.activeContainers.add(uniqueCode);
  }

  untrackContainer(uniqueCode: string): void {
    this.activeContainers.delete(uniqueCode);
  }

  trackWorker(worker: PiRpcWorker): void {
    this.activeWorkers.set(worker.workerId, worker);
  }

  untrackWorker(workerId: string): void {
    this.activeWorkers.delete(workerId);
  }

  async notifyWorkerCrash(challengeCode: string, workerId: string, reason: string): Promise<void> {
    if (this.shuttingDown) return;
    if (this.callbacks.onWorkerCrash) {
      await this.callbacks.onWorkerCrash(challengeCode, workerId, reason);
    }
  }

  /**
   * ADR-0009 运行期自愈对账：仅针对本进程已登记且释放失败留存的 `unconfirmedContainers`
   * （跳过仍在活跃租约中的任务）重发 `/close`，彻底消除瞬态断网导致槽位永久 409 死锁，且绝不误杀外部/并发任务。
   */
  async reconcileUnconfirmedContainers(): Promise<{ attempted: string[]; reclaimed: string[]; remaining: string[] }> {
    const activeLeaseCodes = new Set(Array.from(this.activeLeases.values()).map((l) => l.missionCode));
    const candidates = Array.from(this.unconfirmedContainers).filter((c) => !activeLeaseCodes.has(c));
    const reclaimed: string[] = [];
    for (const code of candidates) {
      try {
        await this.closeRemoteContainer(code);
        this.unconfirmedContainers.delete(code);
        this.activeContainers.delete(code);
        reclaimed.push(code);
      } catch {
        // 仍未确认释放时诚实保留在 unconfirmedContainers
      }
    }
    return { attempted: candidates, reclaimed, remaining: Array.from(this.unconfirmedContainers) };
  }

  gracefulShutdown(timeoutMs = 8_000): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    this.callbacks.onShutdownStart?.();

    this.shutdownPromise = (async () => {
      const deadlineMs = Date.now() + Math.max(1_000, timeoutMs);
      const raceBounded = async (work: Promise<unknown>, budgetMs: number): Promise<void> => {
        const clamped = Math.max(50, budgetMs);
        let t: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            work,
            new Promise<void>((r) => {
              t = setTimeout(r, clamped);
              t.unref();
            }),
          ]);
        } finally {
          if (t) clearTimeout(t);
        }
      };

      // 1. 优先复用活跃 AttemptLease 的单一幂等 release()；仅对明确确认关闭容器的租约免除第 3 步兜底，
      //    若 Lease 未追踪容器或释放失败/超时，仍在第 3 步对 activeContainers 执行兜底关闭。
      const confirmedLeaseCodes = new Set<string>();
      const confirmedLeaseWorkers = new Set<string>();
      const leases = Array.from(this.activeLeases.values());

      if (leases.length > 0) {
        const leaseReleaseTasks = leases.map(async (l) => {
          const workerIds = Array.from(l.activeWorkers).map((w) => w.workerId);
          const res = await l.release();
          if (res.containerClosedConfirmed) {
            confirmedLeaseCodes.add(l.missionCode);
          }
          for (const wid of workerIds) {
            if (!res.unconfirmedResources.includes(`worker:${wid}`)) {
              confirmedLeaseWorkers.add(wid);
            }
          }
        });
        const step1Budget = Math.min(Math.max(1_000, Math.floor(timeoutMs * 0.6)), Math.max(200, deadlineMs - Date.now()));
        await raceBounded(Promise.allSettled(leaseReleaseTasks), step1Budget);
      }
      this.activeLeases.clear();

      // 2. 兜底关停任何未被 Lease 确认停止的活跃 Pi Worker；仅确认退出后才从 activeWorkers 摘除，
      //    未确认退出的进程诚实保留在 activeWorkers 与 unconfirmedWorkers 中
      const standaloneWorkers = Array.from(this.activeWorkers.values()).filter(
        (w) => !confirmedLeaseWorkers.has(w.workerId),
      );
      if (standaloneWorkers.length > 0) {
        const remForWorkers = Math.max(200, Math.min(Math.floor(timeoutMs * 0.4), deadlineMs - Date.now()));
        const workerStops = standaloneWorkers.map(async (w) => {
          try {
            await w.shutdown(Math.min(2_500, remForWorkers));
            if (!w.isRunning()) {
              this.activeWorkers.delete(w.workerId);
              this.unconfirmedWorkers.delete(w.workerId);
            } else {
              this.unconfirmedWorkers.add(w.workerId);
            }
          } catch {
            this.unconfirmedWorkers.add(w.workerId);
          }
        });
        await raceBounded(Promise.allSettled(workerStops), remForWorkers);
        for (const w of standaloneWorkers) {
          if (w.isRunning()) {
            this.unconfirmedWorkers.add(w.workerId);
          } else {
            this.activeWorkers.delete(w.workerId);
            this.unconfirmedWorkers.delete(w.workerId);
          }
        }
      }
      for (const wid of confirmedLeaseWorkers) {
        this.activeWorkers.delete(wid);
        this.unconfirmedWorkers.delete(wid);
      }

      // 3. 对未被 Lease 确认关闭的活跃容器（含 Lease 关闭失败的未确认容器）执行共享 PTY 清理与平台 /close 兜底
      const remainingCodes = Array.from(this.activeContainers).filter(
        (code) => !confirmedLeaseCodes.has(code),
      );
      if (remainingCodes.length > 0) {
        for (const code of remainingCodes) {
          killSharedPtyServer(code);
        }
        const closeResults = remainingCodes.map(async (code) => {
          try {
            await this.closeRemoteContainer(code);
            this.activeContainers.delete(code);
            this.unconfirmedContainers.delete(code);
          } catch {
            // 兜底关闭同样失败时，诚实保留在 unconfirmedContainers 中供诊断与孤儿回收
            this.unconfirmedContainers.add(code);
          }
        });
        const remForContainers = Math.max(500, deadlineMs - Date.now());
        await raceBounded(Promise.allSettled(closeResults), remForContainers);
        // 超时退出竞态时，仍在 activeContainers 中的容器必须显式记入 unconfirmedContainers，严禁静默丢失
        for (const code of remainingCodes) {
          if (this.activeContainers.has(code)) {
            this.unconfirmedContainers.add(code);
          }
        }
      }
      for (const code of confirmedLeaseCodes) {
        this.activeContainers.delete(code);
        this.unconfirmedContainers.delete(code);
      }
      this.callbacks.onShutdownComplete?.();
    })();

    return this.shutdownPromise;
  }
}
