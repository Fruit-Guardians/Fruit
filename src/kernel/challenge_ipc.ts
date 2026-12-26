import type { PiRpcWorker } from "./pi_runner.js";
import type { RunEventKind } from "./report.js";
import type { ChallengeStateStore } from "./state_store.js";
import {
  ANNOUNCED_NEXT_STEP_NUDGE,
  isAnnouncedNextStep,
  MAX_ANNOUNCED_CONTINUES,
} from "./stream_guards.js";
import type { TSecClient } from "./tsec_client.js";
import type { Challenge, ChallengeDomain, ChallengeRunSummary, FailureTag, StrategyHooks } from "./types.js";
import { shortWorkerLabel, type LogLevel } from "./ui.js";
import { readTailText } from "./utils.js";

/**
 * 确定性归因温热 Conclude 失败类型（纯只读观测，基于当前 Worker 内存态直接判断，不依赖事后正则猜测）。
 */
export function classifyWarmConcludeOutcome(
  worker: Pick<PiRpcWorker, "isRunning" | "getLastStopReason" | "didLastMessageCallTools" | "getLastMessageText">,
  error?: unknown,
): "timeout" | "truncated" | "worker_exited" | "tool_drift" | "empty" | "parse_error" {
  const errMsg = error instanceof Error ? error.message : error ? String(error) : "";
  if (/timed?\s*out|timeout/i.test(errMsg)) return "timeout";
  if (worker.getLastStopReason() === "length") return "truncated";
  if (!worker.isRunning()) return "worker_exited";
  if (worker.didLastMessageCallTools()) return "tool_drift";
  if (!worker.getLastMessageText().trim()) return "empty";
  return "parse_error";
}

/**
 * 「宣布下一步但忘调工具」确定性续推（上限 MAX_ANNOUNCED_CONTINUES=3 次）：
 * 仅在自然 stop、无 tool_call、未触发 abort 且文本匹配计划声明时自动注入轻推，防模型半途停摆。
 */
export async function runWorkerWithAnnouncedContinue(opts: {
  worker: PiRpcWorker;
  initialMessage: string;
  challenge: Challenge;
  store: ChallengeStateStore;
  getDeadlineMs: () => number;
  computePromptBudgetMs: () => number;
  log: (level: LogLevel, scope: string, message: string, structured?: { kind: RunEventKind; data?: Record<string, unknown> }) => void;
}): Promise<void> {
  const { worker, challenge: ch, store } = opts;
  let msg = opts.initialMessage;
  for (let cont = 0; cont <= MAX_ANNOUNCED_CONTINUES; cont++) {
    await worker.promptAndWait(msg, opts.computePromptBudgetMs());
    if (
      cont >= MAX_ANNOUNCED_CONTINUES ||
      store.acceptedFlagCount() >= ch.flag_count ||
      !worker.isRunning() ||
      worker.wasAbortRequested() ||
      opts.getDeadlineMs() - Date.now() <= 30_000 ||
      worker.didLastMessageCallTools() ||
      worker.getLastStopReason() !== "stop" ||
      !isAnnouncedNextStep(worker.getLastMessageText())
    ) {
      break;
    }
    opts.log(
      "INFO",
      ch.unique_code,
      `[AUTO-CONTINUE] ${worker.workerId} announced next step without tool call (${cont + 1}/${MAX_ANNOUNCED_CONTINUES}) -> nudging`,
      { kind: "guard", data: { guard: "auto_continue", worker: worker.workerId, attempt: cont + 1, max: MAX_ANNOUNCED_CONTINUES } },
    );
    msg = ANNOUNCED_NEXT_STEP_NUDGE;
  }
}

/** 温热总结 + 兜底回退执行器（含确定性源头遥测）：
 * 优先在原 Pi 会话上吃满 KV-Cache 提纯，失败/空回退时由无状态 Fallback 提取；
 * 同时将真实失败原因（truncated/timeout/tool_drift/parse_error/empty）、输出 token 与门禁降级数写入结构化事件。
 */
export async function runConcludeWithFallback(opts: {
  worker: PiRpcWorker;
  wid: string;
  reason: string;
  pass: number;
  challenge: Challenge;
  store: ChallengeStateStore;
  strategy?: StrategyHooks;
  recordEvent: (level: LogLevel, scope: string, message: string, kind: RunEventKind, data?: Record<string, unknown>) => void;
}): Promise<void> {
  const { worker, wid, reason, pass, challenge: ch, store, strategy, recordEvent } = opts;
  if (store.acceptedFlagCount() >= ch.flag_count) return;
  let report: Awaited<ReturnType<NonNullable<StrategyHooks["warmConclude"]>>> = null;
  if (worker.isRunning() && strategy?.warmConclude) {
    const t0 = Date.now();
    const dg0 = store.getDowngradedCount();
    let warmErr: unknown;
    try {
      report = await strategy.warmConclude(worker, store, reason);
    } catch (e) {
      warmErr = e;
    }
    const outcome = report ? "ok" : classifyWarmConcludeOutcome(worker, warmErr);
    recordEvent("INFO", ch.unique_code, `conclude warm(${wid})=${outcome}`, "conclude", {
      worker: wid,
      pass,
      mode: "warm",
      trigger: reason,
      outcome,
      stop_reason: worker.getLastStopReason() || null,
      output_tokens: worker.getLastOutputTokens(),
      duration_ms: Date.now() - t0,
      facts: report ? report.confirmed_facts.length : 0,
      downgraded: store.getDowngradedCount() - dg0,
    });
  }
  if (!report && store.acceptedFlagCount() < ch.flag_count && strategy?.fallbackConclude) {
    const t0 = Date.now();
    const dg0 = store.getDowngradedCount();
    const fb = await strategy.fallbackConclude(wid, store, `${reason}:warm_conclude_empty`).catch(() => null);
    recordEvent("INFO", ch.unique_code, `conclude fallback(${wid})=${fb ? "ok" : "failed"}`, "conclude", {
      worker: wid,
      pass,
      mode: "fallback",
      trigger: reason,
      outcome: fb ? "ok" : "failed",
      duration_ms: Date.now() - t0,
      facts: fb ? fb.confirmed_facts.length : 0,
      downgraded: store.getDowngradedCount() - dg0,
    });
  }
}

export interface ChallengeProgressSnapshot {
  /** 客观目标/立足点进展：验收旗帜、里程碑、立足点权限、凭据、已验证内网主机、PoC（决定是否归零停滞/动态加波） */
  goalScore: number;
  /** 知识前沿增长：已确认事实与发现端点（独立观测，不自动等价于目标推进） */
  knowledgeScore: number;
}

/**
 * 将「目标进展」与「知识增长」解耦为两个独立维度：
 * 避免单调累加的 facts/endpoints 制造假进展，导致局部频繁 Stall 而全局永不收敛。
 */
export function computeChallengeProgress(store: ChallengeStateStore): ChallengeProgressSnapshot {
  const a = store.getAssets();
  const curEpoch = a.instance_epoch;
  const activePivots = (a.pivots ?? []).filter((p) => p.epoch === curEpoch);
  const pivotAccessWeight = activePivots.reduce(
    (sum, p) => sum + (p.access === "root" ? 20 : p.access === "user" ? 15 : 8),
    0,
  );
  return {
    goalScore:
      store.acceptedFlagCount() * 100 +
      store.currentEpochMilestoneCount() * 20 +
      pivotAccessWeight +
      a.credentials.length * 12 +
      a.internal_hosts.length * 12 +
      a.pocs.length * 8,
    knowledgeScore: store.confirmedFactCount() * 4 + a.endpoints.length * 2,
  };
}

/**
 * 合并同一题目跨 Pass 的累计摘要：
 * 累加真实占槽耗时（Active time）与波次数，独立计算总跨度（wall_span_sec）与轮间排队耗时（queue_sec），
 * 杜绝 Pass 2 覆盖 Pass 1 导致成绩单丢时与 Token/时间统计周期错位。
 */
export function mergeCumulativeChallengeSummary(
  prev: ChallengeRunSummary | undefined,
  current: ChallengeRunSummary,
  firstStartMs: number,
  nowMs: number,
): ChallengeRunSummary {
  const cumulativeElapsedSec = (prev?.elapsed_sec ?? 0) + current.elapsed_sec;
  const wallSpanSec = Math.max(cumulativeElapsedSec, Math.round(Math.max(0, nowMs - firstStartMs) / 1000));
  return {
    ...current,
    elapsed_sec: cumulativeElapsedSec,
    attempts: (prev?.attempts ?? 0) + 1,
    wall_span_sec: wallSpanSec,
    queue_sec: Math.max(0, wallSpanSec - cumulativeElapsedSec),
    resets: (prev?.resets ?? 0) + current.resets,
    hot_forked: Boolean(prev?.hot_forked || current.hot_forked),
  };
}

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
  log: (level: LogLevel, scope: string, message: string, structured?: { kind: RunEventKind; data?: Record<string, unknown> }) => void;
  /** 仅写入 events.jsonl 的静默结构化观测（不刷屏终端） */
  recordEvent?: (level: LogLevel, scope: string, message: string, kind: RunEventKind, data?: Record<string, unknown>) => void;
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
    ctx.recordEvent?.("INFO", ch.unique_code, `flag ${status} (${source})`, "flag", {
      status,
      source,
      worker: workerId,
    });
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
    if (payload.kind === "telemetry_guard" && typeof payload.guard === "string") {
      const guard = payload.guard;
      const detail = typeof payload.detail === "string" ? payload.detail : typeof payload.reason === "string" ? payload.reason : "";
      const source = typeof payload.source === "string" ? payload.source : undefined;
      if (guard === "flag_circuit_open") {
        // 旗帜自动提交熔断属于高危可观测异常，同时落盘结构化事件并在控制台给出 WARN 提示
        ctx.log("WARN", ch.unique_code, `FLAG-SNIFFER circuit opened on ${workerId} (${source ?? "unknown"})`, {
          kind: "flag",
          data: { status: "circuit_open", source: source ?? "unknown", worker: workerId },
        });
      } else {
        ctx.recordEvent?.("INFO", ch.unique_code, `[GUARD] ${guard} on ${workerId}${detail ? `: ${detail}` : ""}`, "guard", {
          guard,
          worker: workerId,
          ...(detail ? { detail } : {}),
        });
      }
      return { accepted: true };
    }
    if (payload.kind === "doom_loop_stop") {
      const reason = String(payload.reason ?? "stalled");
      ctx.doomReasons.add(reason);
      ctx.log("WARN", ch.unique_code, `DOOM-LOOP aborting ${workerId} (${reason}) for warm Conclude`, {
        kind: "guard",
        data: { guard: "doom_abort", reason, worker: workerId },
      });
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
