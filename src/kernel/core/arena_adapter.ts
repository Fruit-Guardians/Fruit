/**
 * 平台无关的靶场/任务适配器契约（ArenaAdapter）：
 * 将「平台控制面协议（领题、启动环境、提交验收、关闭、提示、轮询切题、重置）」
 * 与「Fruit 通用单任务攻坚内核（TaskSessionEngine）」物理分离：
 * - 具体赛事平台实现统一放在 `src/arenas/`（内置 `tsecbench`，或通过 `FRUIT_ARENA_MODULE`
 *   接入任意外部适配器模块）；
 * - 本地无平台目标 / 自主安全评估经 `src/arenas/static.ts` 的 `createStaticTargetAdapter()` 适配；
 * - 未来任意新赛事平台或自建靶场只需实现该薄接口，即可复用整套内核与策略。
 */
import type { Challenge, StartResult, SubmitResult } from "./types.js";

export interface ArenaTaskPollState {
  /** 当前题目在平台侧是否仍然活跃（false 表示平台已超时或触发提前切题） */
  active: boolean;
  /** 平台侧权威当前时间戳（用于跨天冻结恢复与时间对表） */
  serverNowMs?: number;
  /** 平台侧权威截止时间戳（可选覆盖本地倒计时） */
  deadlineMs?: number;
  /** 平台是否已开放本轮提示/提示宝箱 */
  hintAvailable?: boolean;
  /** 购买提示需扣除的分值（供 EV 门控决策） */
  hintCostPoints?: number;
  /** 平台/外部下发的高优先级人类引导消息（如决赛人工消息注入） */
  humanDirectives?: string[];
}

export interface ArenaAdapter {
  readonly name: string;
  /** 可选：展示用平台基址（CLI banner / 诊断日志；不参与协议） */
  readonly baseUrl?: string;
  /** 返回平台 API 主机名（注入 Layer 2/Layer 1 安全围栏防 Worker 越界访问） */
  getPlatformHost(): string | undefined;
  /** 启动前连通性检查 */
  checkConnectivity(): Promise<void>;
  /** 获取当前可领取的任务清单 */
  listTasks(): Promise<Challenge[]>;
  /** 启动或复用指定任务的目标环境 */
  startTask(ch: Challenge): Promise<StartResult>;
  /** 向权威验收系统提交候选 Flag */
  submitFlag(uniqueCode: string, flag: string): Promise<SubmitResult>;
  /** 释放/关闭指定任务的目标环境（无远端容器场景可为幂等空操作） */
  closeTask(uniqueCode: string): Promise<void>;
  /** 可选：获取或购买提示文本 */
  getHint?(uniqueCode: string): Promise<string>;
  /** 可选：只读盘点平台侧当前活跃的候选清理实例（遵循 ADR-0009，不自动跨运行关闭陌生资源） */
  listCleanupCandidates?(): Promise<string[]>;
  /** 可选：轮询当前任务在平台侧的实时权威状态（提前切题 / 时间同步 / 宝箱 / 人工消息） */
  pollTaskState?(uniqueCode: string): Promise<ArenaTaskPollState>;
  /** 可选：请求重置受损的目标环境 */
  resetTask?(uniqueCode: string): Promise<StartResult>;
}

/**
 * 旧式平台客户端的最小结构契约（历史上 TSecClient 的方法形状）。
 * 仅用于兼容 `DualTrackScheduler({ client })` 旧调用方与 tests fixtures；
 * 新赛事接入请直接实现 `ArenaAdapter` 并注册到 `src/arenas/registry.ts`。
 */
export interface ArenaClientLike {
  readonly baseUrl: string;
  checkConnectivity(): Promise<void>;
  listChallenges(): Promise<Challenge[]>;
  ensureStarted(ch: Challenge): Promise<StartResult>;
  submitFlag(uniqueCode: string, flag: string): Promise<SubmitResult>;
  closeWithRetry(uniqueCode: string): Promise<void>;
  getHint?(uniqueCode: string): Promise<string>;
  listCleanupCandidates?(): Promise<string[]>;
}

/**
 * 将旧式 TSec 形状客户端包装为标准 `ArenaAdapter`（向后兼容 100% 现有 TSecBench 行为与旧 tests）。
 */
export function createTSecArenaAdapter(client: ArenaClientLike): ArenaAdapter {
  return {
    name: "tsecbench",
    baseUrl: client.baseUrl,
    getPlatformHost(): string | undefined {
      try {
        return new URL(client.baseUrl).hostname;
      } catch {
        return undefined;
      }
    },
    checkConnectivity: () => client.checkConnectivity(),
    listTasks: () => client.listChallenges(),
    startTask: (ch) => client.ensureStarted(ch),
    submitFlag: (code, flag) => client.submitFlag(code, flag),
    closeTask: (code) => client.closeWithRetry(code),
    ...(client.getHint ? { getHint: (code: string) => client.getHint!(code) } : {}),
    ...(client.listCleanupCandidates
      ? { listCleanupCandidates: () => client.listCleanupCandidates!() }
      : {}),
  };
}