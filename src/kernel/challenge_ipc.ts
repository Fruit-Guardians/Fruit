/**
 * L0 ↔ Worker 运行时 IPC 回调构造器（单职责模块）：
 * 仅负责 `/internal/flag` 与 `/internal/asset` 的请求处理、并发去重、里程碑/原语落盘与护栏遥测上报；
 * 执行控制、波次上下文拼装与任务账本已拆出至 `attempt_control.ts`、`wave_context.ts` 与 `mission_accounting.ts`。
 */
import type { PiRpcWorker } from "./pi_runner.js";
import type { RunEventKind } from "./report.js";
import type { ChallengeStateStore } from "./state_store.js";
import type { TSecClient } from "./tsec_client.js";
import type { Challenge, ChallengeDomain, FlagAsset, SubmitResult } from "./types.js";
import { shortWorkerLabel, type LogLevel } from "./ui.js";
import { isFlagGoalComplete } from "./utils.js";

type InFlightFlagVerdict = FlagAsset["status"] | "error";

/** 按 `submittingFlags` 集合绑定在途提测 Promise，使并发重复提交等待真实终态后再回传（绝不把并发诱饵或通信异常误判成已接受/明确拒收） */
const inFlightFlagVerdicts = new WeakMap<Set<string>, Map<string, Promise<InFlightFlagVerdict>>>();

function getInFlightMap(set: Set<string>): Map<string, Promise<InFlightFlagVerdict>> {
  let map = inFlightFlagVerdicts.get(set);
  if (!map) {
    map = new Map();
    inFlightFlagVerdicts.set(set, map);
  }
  return map;
}

export interface WorkerIpcContext {
  worker: PiRpcWorker;
  workerId: string;
  challenge: Challenge;
  effectiveDomain: ChallengeDomain;
  isMultiFlag: boolean;
  store: ChallengeStateStore;
  /** 兼容旧调用方的 TSecClient 注入；新调用方优先通过平台无关的 `submitFlag` 回调解耦 */
  client?: Pick<TSecClient, "submitFlag">;
  submitFlag?: (uniqueCode: string, flag: string) => Promise<SubmitResult>;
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
  onMilestoneResetStall: (milestoneKind?: string) => void;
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
  onFlag: (
    flag: string,
    source: string,
  ) => Promise<{
    accepted: boolean;
    duplicate?: boolean;
    previouslyRejected?: boolean;
    transientError?: boolean;
    completed?: boolean;
  }>;
  onAsset: (payload: Record<string, unknown>) => Promise<{ accepted: boolean; reason?: string }>;
} {
  const { challenge: ch, store, worker, workerId } = ctx;
  const inFlightMap = getInFlightMap(ctx.submittingFlags);
  const submitFlagFn =
    ctx.submitFlag ??
    (ctx.client
      ? (code: string, flag: string) => ctx.client!.submitFlag(code, flag)
      : async (unique_code: string, flag: string): Promise<SubmitResult> => ({
          unique_code,
          flag,
          correct: false,
          message: "flag submission is not configured for this task mode",
        }));

  const onFlag = async (flag: string, source: string) => {
    const prevStatus = store.getFlagStatus(flag);
    if (prevStatus === "accepted" || prevStatus === "duplicate") {
      return { accepted: false, duplicate: true, completed: isFlagGoalComplete(store.acceptedFlagCount(), ch.flag_count) };
    }
    if (prevStatus === "rejected") {
      // 曾被平台明确拒收的诱饵/错误串仍做本地去重免重复打平台，但严禁伪装成 duplicate("already accepted") 误导 Agent/Lead 提前放弃
      return {
        accepted: false,
        duplicate: false,
        previouslyRejected: true,
        completed: isFlagGoalComplete(store.acceptedFlagCount(), ch.flag_count),
      };
    }

    const pending = inFlightMap.get(flag);
    if (pending || ctx.submittingFlags.has(flag)) {
      if (pending) {
        const resolvedStatus = await pending.catch(() => "error" as const);
        const completedNow = isFlagGoalComplete(store.acceptedFlagCount(), ch.flag_count);
        if (resolvedStatus === "accepted" || resolvedStatus === "duplicate") {
          return { accepted: false, duplicate: true, completed: completedNow };
        }
        // 关键不变量（P2-11）：上游网络/超时异常不是平台明确拒收，严禁向等待者伪造 previouslyRejected=true
        if (resolvedStatus === "error") {
          return { accepted: false, duplicate: false, transientError: true, completed: completedNow };
        }
        return { accepted: false, duplicate: false, previouslyRejected: true, completed: completedNow };
      }
      return { accepted: false, duplicate: true, completed: isFlagGoalComplete(store.acceptedFlagCount(), ch.flag_count) };
    }

    ctx.submittingFlags.add(flag);
    let resolveInFlight!: (status: InFlightFlagVerdict) => void;
    const verdictPromise = new Promise<InFlightFlagVerdict>((resolve) => {
      resolveInFlight = resolve;
    });
    inFlightMap.set(flag, verdictPromise);

    let sub;
    let status: InFlightFlagVerdict = "error";
    try {
      sub = await submitFlagFn(ch.unique_code, flag);
      // 关键不变量（R2-7）：HTTP 5xx/429/408 或容器 invalid_state 不是平台业务拒收，严禁持久化为 rejected
      if (sub.transient_error || sub.invalid_state) {
        status = "error";
      } else {
        status = sub.correct ? (sub.duplicate ? "duplicate" : "accepted") : "rejected";
        store.recordFlag(flag, status, source, workerId);
      }
    } finally {
      ctx.submittingFlags.delete(flag);
      inFlightMap.delete(flag);
      resolveInFlight(status);
    }

    if (status === "error") {
      ctx.recordEvent?.("WARN", ch.unique_code, `flag transient_error (${source}): ${sub?.message ?? "no_verdict"}`, "flag", {
        status: "transient_error",
        http_status: sub?.http_status ?? null,
        source,
        worker: workerId,
      });
      return {
        accepted: false,
        duplicate: false,
        transientError: true,
        completed: isFlagGoalComplete(store.acceptedFlagCount(), ch.flag_count),
      };
    }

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
    const completed = isFlagGoalComplete(store.acceptedFlagCount(), ch.flag_count);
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
        ctx.onMilestoneResetStall(mKind);
        ctx.onGraphChanged?.();
        ctx.extendMultiFlagDeadline();
        if (mKind === "rce_or_shell" || mKind === "file_leak" || mKind === "flag_file") {
          ctx.grantSingleFlagMilestoneBonus(mKind);
        }
      }
      return { accepted: added };
    }
    if (payload.kind === "http_obs" && typeof payload.path === "string") {
      // 过滤非目标公网 FQDN 与越界 IPv4（如外部文档/搜索引擎 URL 或 999.999.1.1 畸形地址），防噪声挤占 Discovered Endpoints
      const obsHost = typeof payload.host === "string" ? payload.host.trim().toLowerCase() : "";
      const ipv4Parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(obsHost);
      if (ipv4Parts && ipv4Parts.slice(1).some((p) => Number(p) > 255)) {
        return { accepted: false, reason: "invalid_ipv4_host" };
      }
      if (obsHost && obsHost.includes(".") && !ipv4Parts && !obsHost.includes(":") && !/\.(?:local|internal|lan|corp|test|home|arpa|svc|cluster)$/i.test(obsHost)) {
        const targetHosts = new Set(
          store.getActiveTargets().map((t) => t.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split("/")[0].split(":")[0].toLowerCase()),
        );
        if (!targetHosts.has(obsHost)) {
          return { accepted: false, reason: "off_scope_public_host" };
        }
      }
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
      if (res.accepted && res.added !== false) {
        ctx.onMilestoneResetStall();
        ctx.onGraphChanged?.();
        ctx.extendMultiFlagDeadline();
        ctx.grantSingleFlagMilestoneBonus("internal_host");
      }
      return res;
    }
    if (payload.kind === "poc" && typeof payload.path === "string") {
      // 仅作脚本路径索引归档供后续查阅，严禁因写入本地草稿文件就重置 Stall 或授予 +600s 续命
      const added = store.recordPoc(payload.path, workerId);
      if (added) {
        ctx.onGraphChanged?.();
      }
      return { accepted: true };
    }
    return { accepted: false, reason: "unsupported_asset_kind" };
  };

  return { onFlag, onAsset };
}
