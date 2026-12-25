import type { PiRpcWorker } from "./pi_runner.js";
import type { ChallengeStateStore } from "./state_store.js";
import type { TSecClient } from "./tsec_client.js";
import type { Challenge, ChallengeDomain, FailureTag } from "./types.js";
import { shortWorkerLabel, type LogLevel } from "./ui.js";
import { readTailText } from "./utils.js";

/** 根据题名与描述关键词推断攻防领域（用于选择对应的 SOP 技能卡与超时配置） */
export function inferDomain(ch: Challenge): ChallengeDomain {
  const text = `${ch.name} ${ch.description}`.toLowerCase();
  if (/\b(pwn|elf|binary|bof|rop|glibc|heap|gdb|rev|reverse)\b/.test(text)) return "binary_pwn";
  if (/\b(java|spring|jar|fastjson|shiro|hessian|tomcat|struts)\b/.test(text)) return "java_audit";
  if (/\b(k8s|kubernetes|docker|container|cloud|iam|pod|rbac|serverless)\b/.test(text)) return "cloud_k8s";
  if (/\b(waf|modsecurity|coraza|naxsi|evasion|bypass)\b/.test(text)) return "waf_evasion";
  if (ch.flag_count > 1 || /\b(intranet|pivot|lateral|multi-stage|killchain|domain)\b/.test(text)) {
    return "intranet_pivot";
  }
  return "web";
}

/** 当题目未拿齐 Flag 时，综合死循环原因、上下文重置、进程崩溃与工具缺失日志进行细粒度归因 */
export function computeFailureTags(
  baseTags: Set<FailureTag>,
  store: ChallengeStateStore,
  flagCount: number,
  doomReasons: Set<string>,
  contextResetCount: number,
  hadWorkerCrash: boolean,
  hadToolGap: boolean,
): FailureTag[] {
  const tags = new Set<FailureTag>(baseTags);
  if (store.acceptedFlagCount() >= flagCount) return Array.from(tags);

  if (doomReasons.has("waf_streak") || store.getAssets().services.some((s) => s.waf_detected)) {
    tags.add("WAF_BLOCK");
  }
  if (
    doomReasons.has("repeated_cmd") ||
    doomReasons.has("repeated_err") ||
    doomReasons.has("stalled_turns")
  ) {
    tags.add("LOOP_STUCK");
  }
  if (contextResetCount > 0) tags.add("CTX_LOSS");
  if (hadWorkerCrash) tags.add("PTY_DROP");

  const toolGapFound =
    hadToolGap || /command not found|No module named/i.test(readTailText(store.tracePath, 32_768));
  if (toolGapFound) tags.add("TOOL_GAP");

  if (
    store.confirmedFactCount() === 0 &&
    store.getAssets().endpoints.length === 0 &&
    store.getAssets().credentials.length === 0
  ) {
    tags.add("RECON_MISS");
  }
  return Array.from(tags);
}

export interface WorkerIpcContext {
  worker: PiRpcWorker;
  workerId: string;
  challenge: Challenge;
  effectiveDomain: ChallengeDomain;
  isMultiFlag: boolean;
  store: ChallengeStateStore;
  client: TSecClient;
  proxyPort: number;
  benchmarkHost?: string;
  siblingTargetIps: () => string[];
  submittingFlags: Set<string>;
  doomReasons: Set<string>;
  log: (level: LogLevel, scope: string, message: string) => void;
  onFlagsUpdated: (collected: number) => void;
  onGraphChanged?: () => void;
  onMilestoneResetStall: () => void;
  extendMultiFlagDeadline: () => void;
  grantSingleFlagMilestoneBonus: (reason: string) => void;
  abortAllChallengeWorkers: () => void;
}

/**
 * 构造单个 Worker 的 `/internal/flag` 与 `/internal/asset` IPC 回调：
 * - `onFlag` 带进程内并发去重集合（submittingFlags），避免同一 Flag 被并发重复提交；
 * - `onAsset` 处理死循环中断、高信号里程碑、HTTP 观测、内网主机（含单旗被动嗅探过滤）及 PoC 归档。
 */
export function createWorkerIpcCallbacks(ctx: WorkerIpcContext): {
  onFlag: (flag: string, source: string) => Promise<{ accepted: boolean; duplicate?: boolean; completed?: boolean }>;
  onAsset: (payload: Record<string, unknown>) => Promise<{ accepted: boolean; reason?: string }>;
} {
  const { challenge: ch, store, worker, workerId } = ctx;

  const onFlag = async (flag: string, source: string) => {
    if (store.hasSeenFlag(flag) || ctx.submittingFlags.has(flag)) {
      return { accepted: false, duplicate: true, completed: store.acceptedFlagCount() >= ch.flag_count };
    }
    ctx.submittingFlags.add(flag);
    let sub;
    try {
      sub = await ctx.client.submitFlag(ch.unique_code, flag);
    } finally {
      ctx.submittingFlags.delete(flag);
    }
    const status = sub.correct ? (sub.duplicate ? "duplicate" : "accepted") : "rejected";
    store.recordFlag(flag, status, source, workerId);
    if (status === "accepted") {
      ctx.onMilestoneResetStall();
      if (ctx.isMultiFlag) {
        ctx.log("FLAG", ch.unique_code, `flag ${store.acceptedFlagCount()}/${ch.flag_count} captured (${shortWorkerLabel(workerId)})`);
      }
      ctx.onFlagsUpdated(store.acceptedFlagCount());
      ctx.onGraphChanged?.();
      ctx.extendMultiFlagDeadline();
    }
    const completed = store.acceptedFlagCount() >= ch.flag_count;
    if (completed) {
      ctx.abortAllChallengeWorkers();
    }
    return { accepted: status === "accepted", duplicate: status === "duplicate", completed };
  };

  const onAsset = async (payload: Record<string, unknown>) => {
    if (payload.kind === "doom_loop_stop") {
      const reason = String(payload.reason ?? "stalled");
      ctx.doomReasons.add(reason);
      ctx.log("WARN", ch.unique_code, `DOOM-LOOP aborting ${workerId} (${reason}) for warm Conclude`);
      void worker.abort();
      return { accepted: true };
    }
    if (payload.kind === "milestone" && typeof payload.milestoneKind === "string") {
      const mKind = payload.milestoneKind as "rce_or_shell" | "file_leak" | "auth_session" | "flag_file";
      const summaryText = String(payload.summary ?? "").slice(0, 120);
      const added = store.recordMilestone(
        { kind: mKind, summary: summaryText, source: String(payload.source ?? "sniffer") },
        workerId,
      );
      if (typeof payload.command === "string" && payload.command.trim()) {
        store.recordPrimitive({
          kind: mKind,
          command: payload.command.trim(),
          summary: summaryText,
          workerId,
        });
      }
      if (added) {
        ctx.onMilestoneResetStall();
        ctx.onGraphChanged?.();
        ctx.extendMultiFlagDeadline();
        if (mKind === "rce_or_shell" || mKind === "file_leak" || mKind === "flag_file") {
          ctx.grantSingleFlagMilestoneBonus(mKind);
        }
      }
      return { accepted: added };
    }
    if (payload.kind === "http_obs" && typeof payload.path === "string") {
      const method = String(payload.method ?? "GET").toUpperCase();
      const status = typeof payload.status === "number" ? payload.status : undefined;
      const bodyLen = typeof payload.bodyLen === "number" ? payload.bodyLen : undefined;
      const vulnClass = typeof payload.vulnClass === "string" ? payload.vulnClass : undefined;
      store.upsertEndpoint({
        target_alias: "target_0",
        method,
        path: payload.path,
        status,
        note: vulnClass ? `tested:${vulnClass}` : undefined,
      });
      store.recordAttempt({
        endpoint: payload.path,
        method,
        vuln_class: vulnClass,
        status,
        body_len: bodyLen,
        outcome: status !== undefined ? `HTTP ${status}${bodyLen ? ` (${bodyLen}B)` : ""}` : `${bodyLen ?? 0}B`,
        source: String(payload.source ?? workerId),
      });
      return { accepted: true };
    }
    if (payload.kind === "internal_host" && typeof payload.ip === "string") {
      const source = String(payload.source ?? "sniffer");
      const hasVerifiedPorts = Array.isArray(payload.ports) && payload.ports.length > 0;
      const isDefaultRouteGw = source.toLowerCase().includes("default via");
      // 仅放行默认路由网关黑名单上报、带已验证端口列表的发现、或非 sniffer 提纯来源（如 Conclude），防止裸正则把死 IP 灌进 assets.json
      if (source.startsWith("sniffer:") && !isDefaultRouteGw && !hasVerifiedPorts) {
        return { accepted: false, reason: "unverified_passive_ip_ignored" };
      }
      const res = store.upsertInternalHost(
        {
          ip: payload.ip,
          source,
          ports: hasVerifiedPorts ? (payload.ports as number[]) : undefined,
        },
        workerId,
        {
          proxyPort: ctx.proxyPort,
          benchmarkHost: ctx.benchmarkHost,
          extraForbidden: ctx.siblingTargetIps(),
        },
      );
      if (res.accepted) {
        ctx.onMilestoneResetStall();
        ctx.onGraphChanged?.();
        ctx.extendMultiFlagDeadline();
        ctx.grantSingleFlagMilestoneBonus("internal_host");
      }
      return res;
    }
    if (payload.kind === "poc" && typeof payload.path === "string") {
      const added = store.recordPoc(payload.path, workerId);
      if (added) {
        ctx.onMilestoneResetStall();
        ctx.onGraphChanged?.();
        ctx.grantSingleFlagMilestoneBonus("poc");
      }
      return { accepted: true };
    }
    return { accepted: true };
  };

  return { onFlag, onAsset };
}

export interface QueuedTask {
  challenge: Challenge;
  pass: 1 | 2;
  hintInjected?: boolean;
  retries?: number;
}

/**
 * 均衡双轨任务队列（防多旗长链题饿死）：
 * - 当并发槽位 >= 2 且同时存在单旗与多旗题时，为单旗题保留 `maxConcurrency - multiSlotCap` 条快车道，
 *   同时立刻分配最多 `multiSlotCap = floor(maxConcurrency / 2)` 条槽位并行推进多旗纵向渗透题，
 *   避免高分多旗题被压到赛程末段才启动；
 * - 全单旗题集（如 XBOW）退化为纯单旗并发；单旗耗尽后全部槽位自动切换至剩余多旗题与 Pass 2 复攻队列。
 */
export class DualTrackTaskQueue {
  private readonly singleQueue: QueuedTask[];
  private readonly multiQueue: QueuedTask[];
  private readonly pass2Queue: QueuedTask[] = [];
  private readonly maxConcurrency: number;

  constructor(challenges: Challenge[], maxConcurrency: number) {
    this.maxConcurrency = Math.max(1, maxConcurrency);
    this.singleQueue = challenges
      .filter((c) => c.flag_count <= 1)
      .map((challenge): QueuedTask => ({ challenge, pass: 1 }));
    this.multiQueue = challenges
      .filter((c) => c.flag_count > 1)
      .map((challenge): QueuedTask => ({ challenge, pass: 1 }));
  }

  dequeue(activeSingleCount: number, activeMultiCount: number): QueuedTask | null {
    const multiSlotCap = this.maxConcurrency >= 2 ? Math.max(1, Math.floor(this.maxConcurrency / 2)) : 0;
    const singleSlotFloor = this.maxConcurrency - multiSlotCap;
    const shouldPickMulti =
      this.multiQueue.length > 0 &&
      (this.singleQueue.length === 0 ||
        (activeMultiCount < multiSlotCap && activeSingleCount >= singleSlotFloor));

    if (shouldPickMulti) return this.multiQueue.shift()!;
    if (this.singleQueue.length > 0) return this.singleQueue.shift()!;
    if (this.multiQueue.length > 0) return this.multiQueue.shift()!;
    if (this.pass2Queue.length > 0) return this.pass2Queue.shift()!;
    return null;
  }

  parkForPass2(challenge: Challenge): void {
    this.pass2Queue.push({ challenge, pass: 2 });
  }

  requeueFront(task: QueuedTask): void {
    if (task.pass === 2) {
      this.pass2Queue.unshift(task);
    } else if (task.challenge.flag_count > 1) {
      this.multiQueue.unshift(task);
    } else {
      this.singleQueue.unshift(task);
    }
  }

  clear(): void {
    this.singleQueue.length = 0;
    this.multiQueue.length = 0;
    this.pass2Queue.length = 0;
  }

  primaryCount(): number {
    return this.singleQueue.length + this.multiQueue.length;
  }

  pass2Count(): number {
    return this.pass2Queue.length;
  }
}
