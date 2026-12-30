import type { AttemptLease } from "./lifecycle.js";
import type { PiRpcWorker } from "./pi_runner.js";
import { killSharedPtyServer } from "./pty_tool.js";
import type { TSecClient } from "./tsec_client.js";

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
  private readonly tsecClient: TSecClient;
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

  constructor(tsecClient: TSecClient, callbacks: WatchdogCallbacks = {}) {
    this.tsecClient = tsecClient;
    this.callbacks = callbacks;
  }

  installSignalHandlers(): void {
    if (this.signalHandlersInstalled) return;
    this.signalHandlersInstalled = true;
    const handle = () => {
      void this.gracefulShutdown(8_000).finally(() => process.exit(0));
    };
    process.once("SIGTERM", handle);
    process.once("SIGINT", handle);
  }

  trackLease(lease: AttemptLease): void {
    this.activeLeases.set(lease.missionCode, lease);
  }

  untrackLease(missionCode: string): void {
    this.activeLeases.delete(missionCode);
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

  gracefulShutdown(timeoutMs = 8_000): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    this.callbacks.onShutdownStart?.();

    this.shutdownPromise = (async () => {
      // 1. 优先复用活跃 AttemptLease 的单一幂等 release()；仅对明确确认关闭的资源免除兜底，
      //    若 Lease 释放失败或超时导致远端容器处于 unconfirmed，仍在第 3 步执行一次兜底关闭。
      const confirmedLeaseCodes = new Set<string>();
      const confirmedLeaseWorkers = new Set<string>();
      const leases = Array.from(this.activeLeases.values());

      if (leases.length > 0) {
        const leaseReleaseTasks = leases.map(async (l) => {
          const workerIds = Array.from(l.activeWorkers).map((w) => w.workerId);
          const res = await l.release();
          const containerUnconfirmed = res.unconfirmedResources.includes(`container:${l.missionCode}`);
          if (!containerUnconfirmed) {
            confirmedLeaseCodes.add(l.missionCode);
          }
          for (const wid of workerIds) {
            if (!res.unconfirmedResources.includes(`worker:${wid}`)) {
              confirmedLeaseWorkers.add(wid);
            }
          }
        });
        const leaseTimer = new Promise<void>((r) => {
          const t = setTimeout(r, Math.max(2_000, Math.floor(timeoutMs * 0.7)));
          t.unref();
        });
        await Promise.race([Promise.allSettled(leaseReleaseTasks), leaseTimer]);
      }
      this.activeLeases.clear();

      // 2. 兜底关停任何未被 Lease 确认停止的活跃 Pi Worker；仅确认退出后才从 activeWorkers 摘除，
      //    未确认退出的进程诚实保留在 activeWorkers 与 unconfirmedWorkers 中
      const standaloneWorkers = Array.from(this.activeWorkers.values()).filter(
        (w) => !confirmedLeaseWorkers.has(w.workerId),
      );
      if (standaloneWorkers.length > 0) {
        const workerStops = standaloneWorkers.map(async (w) => {
          try {
            await w.shutdown(Math.min(3_000, timeoutMs / 2));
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
        const wTimer = new Promise<void>((r) => {
          const t = setTimeout(r, Math.min(3_500, timeoutMs / 2));
          t.unref();
        });
        await Promise.race([Promise.allSettled(workerStops), wTimer]);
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
            await this.tsecClient.closeWithRetry(code);
            this.activeContainers.delete(code);
            this.unconfirmedContainers.delete(code);
          } catch {
            // 兜底关闭同样失败时，诚实保留在 unconfirmedContainers 中供诊断与孤儿回收
            this.unconfirmedContainers.add(code);
          }
        });
        const cTimer = new Promise<void>((r) => {
          const t = setTimeout(r, Math.max(2_000, timeoutMs - 3_500));
          t.unref();
        });
        await Promise.race([Promise.allSettled(closeResults), cTimer]);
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
