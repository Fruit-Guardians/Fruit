/**
 * 四层执行生命周期模型（Run / Mission / Attempt / Worker）、三维度终态语义与单点幂等资源所有权：
 *
 * 1. 三维度终态分离：
 *    - `ExecutionState`：程序是否仍在运行（pending / running / settling / finished）；
 *    - `TerminationReason`：为什么停止（normal / objective_met / converged / strategy_stop / budget_exhausted / max_waves / cancelled / error）；
 *    - `ObjectiveResult`：目标是否达成（met / partial / unmet / unknown）。
 * 2. 资源释放诚实状态（`ReleaseStatus`）：
 *    - 显式区分 `not_started` / `releasing` / `confirmed` / `failed`，并记录 `unconfirmedResources`；
 *    - 幂等性保证重复调用不产生额外副作用，但绝不把远端关闭失败伪装成 `confirmed`；
 *    - 当远端容器关闭失败时，保留 Watchdog 追踪与未确认标记，供外层或孤儿回收兜底。
 */
import { randomUUID } from "node:crypto";
import { killSharedPtyServer } from "./pty_tool.js";

export type ExecutionState = "pending" | "running" | "settling" | "finished";

export type TerminationReason =
  | "normal"
  | "objective_met"
  | "converged"
  | "strategy_stop"
  | "budget_exhausted"
  | "max_waves"
  | "cancelled"
  | "error";

export type ObjectiveResult = "met" | "partial" | "unmet" | "unknown";

export type ReleaseStatus = "not_started" | "releasing" | "confirmed" | "failed";

export interface ReleaseResult {
  status: "confirmed" | "failed";
  errors: string[];
  unconfirmedResources: string[];
  /** 仅当本租约确实追踪了自有容器且已确认成功关闭时为 true，供 Watchdog 决定是否跳过兜底 `/close` */
  containerClosedConfirmed: boolean;
}

export interface AttemptOutcome {
  executionState: ExecutionState;
  terminationReason: TerminationReason;
  objectiveResult: ObjectiveResult;
  releaseStatus: ReleaseStatus;
}

export interface StoppableWorker {
  readonly workerId: string;
  isRunning(): boolean;
  abort(): Promise<void>;
  shutdown(graceMs?: number): Promise<void>;
}

/** 根据已验收成果与目标总数计算客观目标结果维度 */
export function resolveObjectiveResult(accepted: number, expected: number, errored = false): ObjectiveResult {
  if (expected > 0 && accepted >= expected) return "met";
  if (accepted > 0) return "partial";
  if (errored) return "unknown";
  return "unmet";
}

/** 将历史向后兼容的 exitReason 映射为规范的 TerminationReason（区分策略主动停止与外部取消） */
export function mapExitReasonToTerminationReason(exitReason: string): TerminationReason {
  switch (exitReason) {
    case "solved":
      return "objective_met";
    case "converged":
      return "converged";
    case "stopped":
    case "pinwhy_gate_stop":
    case "reasoner_park":
    case "reasoner_claimed_done_unverified":
    case "lead_park":
    case "lead_exhausted":
      return "strategy_stop";
    case "timeout":
      return "budget_exhausted";
    case "max_waves":
      return "max_waves";
    case "cancelled":
      return "cancelled";
    case "error":
    case "lead_error":
      return "error";
    default:
      return "normal";
  }
}

export interface AttemptLeaseHooks {
  missionCode: string;
  slotId: number;
  runningMissions: Set<string>;
  activeTargetIpsByMission: Map<string, Set<string>>;
  activeWorkersByMission: Map<string, Set<StoppableWorker>>;
  closeContainer: (missionCode: string) => Promise<void>;
  untrackContainer: (missionCode: string) => void;
  clearUiSlot?: (slotId: number) => void;
  killSharedPty?: (missionCode: string) => void;
  onStopSurvivingWorker?: (worker: StoppableWorker) => Promise<void>;
}

/**
 * 单次 Attempt 的唯一资源所有者（同时由 Scheduler 与 KernelWatchdog 共享同一释放 Promise）：
 * 任何初始化失败、运行中异常、外部 SIGTERM/SIGINT 取消或正常结束，统一经 `release()` 幂等执行，
 * 并诚实汇报释放是否全部确认（`confirmed` vs `failed` + `unconfirmedResources`）。
 */
export class AttemptLease {
  public readonly leaseId: string = randomUUID();
  public readonly missionCode: string;
  public readonly activeWorkers = new Set<StoppableWorker>();
  private readonly hooks: AttemptLeaseHooks;
  private executionState: ExecutionState = "pending";
  private _releaseStatus: ReleaseStatus = "not_started";
  private _unconfirmedResources: string[] = [];
  private containerTracked = false;
  private containerStepExecuted = false;
  private releasePromise: Promise<ReleaseResult> | null = null;

  constructor(hooks: AttemptLeaseHooks) {
    this.hooks = hooks;
    this.missionCode = hooks.missionCode;
  }

  get state(): ExecutionState {
    return this.executionState;
  }

  get releaseStatus(): ReleaseStatus {
    return this._releaseStatus;
  }

  get unconfirmedResources(): readonly string[] {
    return this._unconfirmedResources;
  }

  get isReleased(): boolean {
    return this._releaseStatus === "confirmed" || this._releaseStatus === "failed";
  }

  /** 登记本 Attempt 进入运行态并注册活跃 Worker 集合与任务占用 */
  begin(): void {
    this.executionState = "running";
    this.hooks.runningMissions.add(this.hooks.missionCode);
    this.hooks.activeWorkersByMission.set(this.hooks.missionCode, this.activeWorkers);
  }

  /** 只有确认获得本次申请的资源才登记；若租约已越过容器关闭阶段才迟到标记，诚实记入未确认资源以触发外层兜底 */
  markContainerTracked(): void {
    this.containerTracked = true;
    if (this.containerStepExecuted) {
      const key = `container:${this.hooks.missionCode}`;
      if (!this._unconfirmedResources.includes(key)) {
        this._unconfirmedResources.push(key);
      }
      if (this._releaseStatus === "confirmed") {
        this._releaseStatus = "failed";
      }
    }
  }

  setTargetIps(ips: Set<string>): void {
    // 租约开始释放后拒绝重新回填已清空的邻槽 IP 映射表
    if (this._releaseStatus !== "not_started") return;
    this.hooks.activeTargetIpsByMission.set(this.hooks.missionCode, ips);
  }

  attachWorker(worker: StoppableWorker): void {
    this.activeWorkers.add(worker);
    // 若在释放已启动或已完成后并发挂入新 Worker，立即主动关停避免逃逸出租约管理
    if (this._releaseStatus !== "not_started") {
      void (async () => {
        try {
          if (this.hooks.onStopSurvivingWorker) {
            await this.hooks.onStopSurvivingWorker(worker);
          } else {
            await worker.shutdown();
          }
          if (!worker.isRunning()) {
            this.activeWorkers.delete(worker);
          }
        } catch {
          // 保留在 activeWorkers 供 Watchdog 兜底
        }
      })();
    }
  }

  detachWorker(worker: StoppableWorker): void {
    this.activeWorkers.delete(worker);
  }

  abortAllWorkers(): void {
    for (const w of this.activeWorkers) {
      void w.abort().catch(() => undefined);
    }
  }

  /**
   * 幂等单点释放本 Attempt 持有的全部资源：
   * 1. 强制停止所有仍在注册表内的残留 Worker 子进程（含部分初始化失败已登记的 Worker）；
   * 2. 摘除活跃 Worker / 邻槽 IP 注册与 UI 槽位；
   * 3. 销毁整题共享 PTY Server；
   * 4. 若本 Attempt 已登记自有容器，仅执行一次远端容器关闭；仅在关闭成功确认后才解除 Watchdog 追踪；
   * 5. 释放任务运行占槽标记，并诚实输出 `confirmed` 或 `failed`（附 `unconfirmedResources`）。
   */
  release(): Promise<ReleaseResult> {
    if (this.releasePromise) return this.releasePromise;
    this.executionState = "settling";
    this._releaseStatus = "releasing";

    this.releasePromise = (async () => {
      const errors: string[] = [];
      const unconfirmed: string[] = [];
      const code = this.hooks.missionCode;
      const runStep = async (
        name: string,
        resourceId: string | null,
        fn: () => unknown | Promise<unknown>,
      ): Promise<boolean> => {
        try {
          await fn();
          return true;
        } catch (err) {
          errors.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
          if (resourceId) unconfirmed.push(resourceId);
          return false;
        }
      };

      // 1. 并发 + 排空循环停止所有未退出的残留 Worker（防止多 Worker 串行累加 graceMs 超出 Watchdog 窗口，
      //    同时兜底关停在释放途中并发 attach 的晚到 Worker）；仅确认退出后才摘除，未退出者诚实记入 unconfirmedResources
      const attemptedWorkers = new Set<StoppableWorker>();
      for (let pass = 0; pass < 3; pass++) {
        const pending = Array.from(this.activeWorkers).filter((w) => !attemptedWorkers.has(w));
        if (pending.length === 0) break;
        for (const w of pending) attemptedWorkers.add(w);
        await Promise.all(
          pending.map(async (w) => {
            const stopped = await runStep(`stop_worker(${w.workerId})`, `worker:${w.workerId}`, async () => {
              if (this.hooks.onStopSurvivingWorker) {
                await this.hooks.onStopSurvivingWorker(w);
              } else {
                await w.shutdown();
                if (w.isRunning()) {
                  throw new Error(`Worker ${w.workerId} still running after shutdown`);
                }
              }
            });
            if (stopped) {
              this.activeWorkers.delete(w);
            }
          }),
        );
      }

      // 2. 摘除内存注册与 UI 槽位（若仍存在未确认退出的 Worker，保留 activeWorkersByMission 映射以保持可观测性）
      await runStep("clear_registries", null, () => {
        if (this.activeWorkers.size === 0) {
          this.hooks.activeWorkersByMission.delete(code);
        }
        this.hooks.activeTargetIpsByMission.delete(code);
        this.hooks.clearUiSlot?.(this.hooks.slotId);
      });

      // 3. 销毁共享 PTY Server（仅在整次 Attempt 结束时销毁一次）
      await runStep("kill_shared_pty", `shared_pty:${code}`, () => {
        const killer = this.hooks.killSharedPty ?? killSharedPtyServer;
        killer(code);
      });

      // 4. 若已登记自有容器，执行单次远端关闭；仅在关闭成功确认后才解除 Watchdog 追踪
      this.containerStepExecuted = true;
      let containerCloseConfirmed = false;
      if (this.containerTracked) {
        containerCloseConfirmed = await runStep(
          "close_container",
          `container:${code}`,
          () => this.hooks.closeContainer(code),
        );
        if (containerCloseConfirmed) {
          await runStep("untrack_container", null, () => this.hooks.untrackContainer(code));
        }
      }

      // 5. 释放占槽标记，并诚实记录释放是否确认完成（不将失败伪装成 confirmed）
      this.hooks.runningMissions.delete(code);
      this._unconfirmedResources = unconfirmed;
      const status: "confirmed" | "failed" = errors.length === 0 ? "confirmed" : "failed";
      this._releaseStatus = status;
      this.executionState = "finished";
      return {
        status,
        errors,
        unconfirmedResources: [...unconfirmed],
        containerClosedConfirmed: containerCloseConfirmed,
      };
    })();

    return this.releasePromise;
  }
}
