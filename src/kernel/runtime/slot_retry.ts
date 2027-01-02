/**
 * 平台槽位启动错误的退避/重排队控制器（从 scheduler.ts 抽离以控制微内核单文件体积）：
 * - 区分任务已终结（haltsQueue）、平台并发容量已满（409，独立长退避且不消耗单题 retries）、
 *   平台背压（503/429/5xx，跨槽共享冷却）与普通瞬态错误；
 * - 纯确定性状态机，绝不按账户批量关闭其他活跃实例。
 */
import { classifySlotError } from "./attempt_control.js";

export interface SlotRetryConfig {
  backoffBaseMs: number;
  backoffMaxMs: number;
  maxPlatformRetries: number;
  capacityBaseMs: number;
  capacityMaxMs: number;
  maxCapacityWaits: number;
  slotRetryDelayMs: number;
}

export interface SlotRetryPlan {
  /** 平台任务已终结：调用方应清空队列并优雅停止 */
  haltsQueue: boolean;
  /** 是否属于平台级背压/不可用（用于终态失败归因 PLATFORM_ERROR） */
  isPlatformBackpressureErr: boolean;
  /** 是否属于平台并发容量已满（409 max active，用于触发归属内未确认容器自愈对账） */
  isPlatformCapacityErr: boolean;
  requeue?: {
    patch: { retries?: number; capacityWaits?: number };
    position: "tail" | "front";
    sleepMs?: number;
    message: string;
  };
}

export class PlatformRetryController {
  private platformCooldownUntilMs = 0;
  private consecutiveBackpressure = 0;
  private capacityCooldownUntilMs = 0;
  private consecutiveCapacityWaits = 0;

  constructor(private readonly cfg: SlotRetryConfig) {}

  resetAll(): void {
    this.platformCooldownUntilMs = 0;
    this.consecutiveBackpressure = 0;
    this.capacityCooldownUntilMs = 0;
    this.consecutiveCapacityWaits = 0;
  }

  /** 任意题目容器成功启动即说明平台调度已恢复，清零共享背压阶梯；若为全新分配容器，同步清零容量退避阶梯 */
  resetBackpressure(isNewContainerStart = false): void {
    this.consecutiveBackpressure = 0;
    this.platformCooldownUntilMs = 0;
    if (isNewContainerStart) {
      this.consecutiveCapacityWaits = 0;
      this.capacityCooldownUntilMs = 0;
    }
  }

  hasActiveCooldown(nowMs = Date.now()): boolean {
    return nowMs < this.platformCooldownUntilMs || nowMs < this.capacityCooldownUntilMs;
  }

  msUntilCooldownEnd(nowMs = Date.now()): number {
    return Math.max(0, Math.max(this.platformCooldownUntilMs, this.capacityCooldownUntilMs) - nowMs);
  }

  planRequeue(opts: {
    msg: string;
    code: string;
    pass: 1 | 2;
    retries: number;
    capacityWaits: number;
    hasGlobalBudget: boolean;
    nowMs?: number;
  }): SlotRetryPlan {
    const { isTaskFinishedErr, isRetryableSlotErr, isPlatformBackpressureErr, isPlatformCapacityErr } =
      classifySlotError(opts.msg);
    if (isTaskFinishedErr) return { haltsQueue: true, isPlatformBackpressureErr, isPlatformCapacityErr };
    if (!isRetryableSlotErr || !opts.hasGlobalBudget) {
      return { haltsQueue: false, isPlatformBackpressureErr, isPlatformCapacityErr };
    }
    const nowMs = opts.nowMs ?? Date.now();

    if (isPlatformCapacityErr) {
      // 容量已满 = 题目根本没启动（0 秒 0 token），不消耗单题重试配额；
      // 用独立长退避等平台名额释放，超过上限仍诚实落回 PLATFORM_ERROR。
      if (opts.capacityWaits >= this.cfg.maxCapacityWaits) {
        return { haltsQueue: false, isPlatformBackpressureErr, isPlatformCapacityErr };
      }
      let delayMs = Math.max(0, this.capacityCooldownUntilMs - nowMs);
      if (nowMs >= this.capacityCooldownUntilMs) {
        this.consecutiveCapacityWaits += 1;
        const exp = Math.min(this.consecutiveCapacityWaits - 1, 4);
        delayMs = Math.min(this.cfg.capacityMaxMs, this.cfg.capacityBaseMs * 2 ** exp);
        this.capacityCooldownUntilMs = nowMs + delayMs;
      }
      return {
        haltsQueue: false,
        isPlatformBackpressureErr,
        isPlatformCapacityErr,
        requeue: {
          patch: { capacityWaits: opts.capacityWaits + 1 },
          position: "tail",
          message: `Platform capacity full -> waiting ${Math.max(1, Math.round(delayMs / 1000))}s before retry (wait ${opts.capacityWaits + 1}/${this.cfg.maxCapacityWaits})`,
        },
      };
    }

    const retryLimit = isPlatformBackpressureErr ? this.cfg.maxPlatformRetries : 2;
    if (opts.retries + 1 > retryLimit) return { haltsQueue: false, isPlatformBackpressureErr, isPlatformCapacityErr };
    const retries = opts.retries + 1;
    if (isPlatformBackpressureErr) {
      // 仅当尚未处于有效冷却窗口时推进退避阶梯，防止多槽并发同波 503 重复跳级
      let delayMs = Math.max(0, this.platformCooldownUntilMs - nowMs);
      if (nowMs >= this.platformCooldownUntilMs) {
        this.consecutiveBackpressure += 1;
        const exp = Math.min(this.consecutiveBackpressure - 1, 4);
        delayMs = Math.min(this.cfg.backoffMaxMs, this.cfg.backoffBaseMs * 2 ** exp);
        this.platformCooldownUntilMs = nowMs + delayMs;
      }
      return {
        haltsQueue: false,
        isPlatformBackpressureErr,
        isPlatformCapacityErr,
        requeue: {
          patch: { retries },
          position: "tail",
          message: `Platform backpressure -> cooling down ${Math.max(1, Math.round(delayMs / 1000))}s, re-queueing ${opts.code} to tail (retry ${retries}/${retryLimit})`,
        },
      };
    }
    return {
      haltsQueue: false,
      isPlatformBackpressureErr,
      isPlatformCapacityErr,
      requeue: {
        patch: { retries },
        position: "front",
        sleepMs: this.cfg.slotRetryDelayMs,
        message: `Re-queueing ${opts.code} (retry ${retries}/${retryLimit})`,
      },
    };
  }
}