import type { PiRpcWorker } from "./pi_runner.js";
import { killSharedPtyServer } from "./pty_tool.js";
import type { TSecClient } from "./tsec_client.js";

export interface WatchdogCallbacks {
  onWorkerCrash?: (challengeCode: string, workerId: string, reason: string) => Promise<void>;
  onShutdownStart?: () => void;
  onShutdownComplete?: () => void;
}

/**
 * Pure deterministic Watchdog:
 * - Tracks active challenge container slots and worker processes
 * - Handles SIGTERM / SIGINT with an 8-second concurrent /close sweep
 * - Fires onWorkerCrash (for offline Fallback Conclude) on abnormal worker exits
 */
export class KernelWatchdog {
  private readonly tsecClient: TSecClient;
  private readonly callbacks: WatchdogCallbacks;
  private activeContainers = new Set<string>();
  private activeWorkers = new Map<string, PiRpcWorker>();
  private shuttingDown = false;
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

  async gracefulShutdown(timeoutMs = 8_000): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.callbacks.onShutdownStart?.();

    // 1. Stop all active Pi workers
    const workerStops = Array.from(this.activeWorkers.values()).map((w) =>
      w.shutdown(Math.min(3_000, timeoutMs / 2)).catch(() => undefined),
    );
    await Promise.race([
      Promise.allSettled(workerStops),
      new Promise<void>((r) => setTimeout(r, Math.min(3_500, timeoutMs / 2))),
    ]);
    this.activeWorkers.clear();

    // 2. Clean shared PTY tmux sessions & concurrent /close sweep on all open challenge containers
    const codes = Array.from(this.activeContainers);
    for (const code of codes) {
      killSharedPtyServer(code);
    }
    const closes = codes.map((code) =>
      this.tsecClient.closeWithRetry(code).catch(() => undefined),
    );
    await Promise.race([
      Promise.allSettled(closes),
      new Promise<void>((r) => setTimeout(r, Math.max(2_000, timeoutMs - 3_500))),
    ]);
    this.activeContainers.clear();
    this.callbacks.onShutdownComplete?.();
  }
}
