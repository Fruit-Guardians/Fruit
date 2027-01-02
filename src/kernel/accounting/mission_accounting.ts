/**
 * Mission 级客观进度快照、跨 Attempt 累计账本合并、领域推断与失败标签归因（单职责模块，从 challenge_ipc.ts 拆出）。
 */
import type { ChallengeStateStore } from "../state/state_store.js";
import fs from "node:fs";
import path from "node:path";
import type { Challenge, ChallengeDomain, ChallengeRunSummary, FailureTag } from "../core/types.js";
import { formatDuration, formatTokens } from "../observability/ui.js";

/** 从磁盘安全读取已落盘的 `assets.json` 验收旗帜数，供失败重试路径还原真实进度 */
export function readAcceptedFlagsFromDisk(challengeDir: string, fallback = 0): number {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(challengeDir, "assets.json"), "utf-8")) as {
      flags?: Array<{ status?: string }>;
    };
    return (raw.flags ?? []).filter((f) => f.status === "accepted").length;
  } catch {
    return fallback;
  }
}
import { readTailText } from "../core/utils.js";

export interface ChallengeProgressSnapshot {
  /** 客观实测目标进展（仅含经外部验证的旗帜、立足点、凭据与已验证内网主机；不含正则里程碑与草稿脚本） */
  goalScore: number;
  /** 知识前沿增长：已确认事实与发现端点（独立观测，不自动等价于目标推进） */
  knowledgeScore: number;
}

/**
 * 客观硬资产快照（仅保留作传统 Waves 模式无判断 Agent 时的保守兜底）：
 * 明确排除未验证的本地脚本文件名 `a.pocs` 与正则里程碑，杜绝假进展信号。
 */
export function computeChallengeProgress(
  store: ChallengeStateStore,
  confirmedFactCountOverride?: number,
): ChallengeProgressSnapshot {
  const a = store.getAssets();
  const curEpoch = a.instance_epoch;
  const activePivots = (a.pivots ?? []).filter((p) => p.epoch === curEpoch);
  const pivotAccessWeight = activePivots.reduce(
    (sum, p) => sum + (p.access === "root" ? 20 : p.access === "user" ? 15 : 8),
    0,
  );
  // 按当前 Epoch 过滤凭据与内网主机，防止跨 Pass 容器重建后旧 Epoch 资产虚假抬高本轮 goalScore
  const activeCredentials = a.credentials.filter((c) => c.epoch === curEpoch || c.epoch === undefined).length;
  const activeInternalHosts = a.internal_hosts.filter((h) => h.epoch === curEpoch).length;
  const confirmedFacts = confirmedFactCountOverride ?? store.confirmedFactCount();
  return {
    goalScore:
      store.acceptedFlagCount() * 100 +
      pivotAccessWeight +
      activeCredentials * 12 +
      activeInternalHosts * 12,
    knowledgeScore: confirmedFacts * 4 + a.endpoints.length * 2,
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

/**
 * 将重试耗尽后的异常执行耗时与尝试次数合并到在线摘要，确保混合异常路径下在线报告与离线 report.ts 重建口径一致。
 */
export function mergeFailedAttemptsSummary(opts: {
  prev: ChallengeRunSummary | undefined;
  challenge: Challenge;
  failedElapsedSec: number;
  failedAttempts: number;
  firstStartMs: number;
  nowMs: number;
  failureTag?: FailureTag;
  acceptedFlags?: number;
  usage?: { prompt: number; cached: number; completion: number };
}): ChallengeRunSummary {
  const base: ChallengeRunSummary = opts.prev ?? {
    unique_code: opts.challenge.unique_code,
    name: opts.challenge.name,
    domain: inferDomain(opts.challenge),
    flag_count: opts.challenge.flag_count,
    accepted_flags: opts.acceptedFlags ?? 0,
    elapsed_sec: 0,
    prompt_tokens: opts.usage?.prompt ?? 0,
    cached_tokens: opts.usage?.cached ?? 0,
    completion_tokens: opts.usage?.completion ?? 0,
    resets: 0,
    hot_forked: false,
    failure_tags: [opts.failureTag ?? "PTY_DROP"],
  };
  const totalActiveSec = base.elapsed_sec + opts.failedElapsedSec;
  const wallSpanSec = Math.max(totalActiveSec, Math.round(Math.max(0, opts.nowMs - opts.firstStartMs) / 1000));
  return {
    ...base,
    accepted_flags: Math.max(base.accepted_flags, opts.acceptedFlags ?? 0),
    prompt_tokens: Math.max(base.prompt_tokens, opts.usage?.prompt ?? 0),
    cached_tokens: Math.max(base.cached_tokens, opts.usage?.cached ?? 0),
    completion_tokens: Math.max(base.completion_tokens, opts.usage?.completion ?? 0),
    elapsed_sec: totalActiveSec,
    attempts: (base.attempts ?? (opts.prev ? 1 : 0)) + opts.failedAttempts,
    wall_span_sec: wallSpanSec,
    queue_sec: Math.max(0, wallSpanSec - totalActiveSec),
  };
}

/** 合并前置已挂起异常尝试与本次正常 Attempt 摘要（保证在线累计 Active 时间/尝试数与离线重建一致） */
export function mergeAttemptWithPriorFailures(opts: {
  prevSummary: ChallengeRunSummary | undefined;
  priorFailedSec: number;
  priorFailedAttempts: number;
  current: ChallengeRunSummary;
  firstStartMs: number;
  nowMs: number;
}): ChallengeRunSummary {
  const { prevSummary, priorFailedSec, priorFailedAttempts, current, firstStartMs, nowMs } = opts;
  const prevWithFailed: ChallengeRunSummary | undefined =
    prevSummary || priorFailedSec > 0 || priorFailedAttempts > 0
      ? {
          ...(prevSummary ?? { ...current, elapsed_sec: 0, attempts: 0, resets: 0, hot_forked: false }),
          elapsed_sec: (prevSummary?.elapsed_sec ?? 0) + priorFailedSec,
          attempts: (prevSummary?.attempts ?? 0) + priorFailedAttempts,
        }
      : undefined;
  return mergeCumulativeChallengeSummary(prevWithFailed, current, firstStartMs, nowMs);
}

/** 格式化单次 Attempt 结束日志摘要行 */
export function formatAttemptCompletionLine(opts: {
  summary: ChallengeRunSummary;
  attemptElapsedSec: number;
  willPark: boolean;
}): string {
  const { summary, attemptElapsedSec, willPark } = opts;
  const cachePct =
    summary.prompt_tokens > 0 ? Math.round((summary.cached_tokens / summary.prompt_tokens) * 100) : 0;
  const extras: string[] = [
    `${summary.accepted_flags}/${summary.flag_count}`,
    formatDuration(attemptElapsedSec),
    `${formatTokens(summary.prompt_tokens)}${cachePct > 0 ? ` (${cachePct}% cache)` : ""}`,
  ];
  if (summary.resets > 0) extras.push(`${summary.resets} ${summary.resets > 1 ? "waves" : "wave"}`);
  if (willPark) extras.push("parked → pass 2");
  const tagSuffix = summary.failure_tags.length > 0 ? `  [${summary.failure_tags.join(",")}]` : "";
  return `${extras.join("  ·  ")}${tagSuffix}`;
}

/**
 * 根据题名、描述与目标拓扑推断展示/统计领域标签（仅用于 UI、报告与超时档位，不再强灌单一领域 System Prompt 或隐藏本机工具）：
 * - 显式方括号类别标签（`[REVERSE]`/`[PWN]`/`[CRYPTO]`/`[MISC]`/`[WEB]`）永远优先于正文偶发词（如逆向题提及 `glibc`）；
 * - 对含 `glibc`/`elf`/`binary`/`gdb` 等中性二进制词的目标，按是否存在远程网络目标区分 `binary_pwn` 与 `reverse`；
 * - 无确凿信号时返回中性 `"general"`，避免把混合/真实世界/Crypto/Misc 目标误归为单一桶。
 */
export function inferDomain(ch: Challenge): ChallengeDomain {
  const text = `${ch.name} ${ch.description}`.toLowerCase();
  const hasTargets = (ch.container_addr?.length ?? 0) > 0;

  // 1. 显式类别标签永远优先于正文偶发词（防止 `[REVERSE] ... glibc` 被误归为 binary_pwn）
  if (/\[\s*(?:rev|reverse)\s*\]/.test(text)) return "reverse";
  if (/\[\s*pwn\s*\]/.test(text)) return "binary_pwn";
  if (/\[\s*(?:crypto|misc|forensics|steg|osint)\s*\]/.test(text)) return "general";
  if (/\[\s*web\s*\]/.test(text)) return "web";

  // 2. 正文客观关键词（无远程靶机时绝不把纯 `glibc`/`elf`/`binary`/`gdb` 误判成远程 PWN）
  if (/\b(pwn|bof|rop|heap|uaf|ret2libc|shellcode|seccomp)\b/.test(text)) {
    return "binary_pwn";
  }
  if (/\b(rev|reverse|reversing|crackme|keygen|decompile|unpack|pyc|wasm|smali)\b/.test(text)) {
    return "reverse";
  }
  if (/\b(glibc|elf|binary|gdb)\b/.test(text)) {
    return hasTargets ? "binary_pwn" : "reverse";
  }
  if (/\b(java|spring|jar|fastjson|shiro|hessian|tomcat|struts)\b/.test(text)) return "java_audit";
  if (/\b(k8s|kubernetes|docker|container|cloud|iam|pod|rbac|serverless)\b/.test(text)) return "cloud_k8s";
  if (/\b(waf|modsecurity|coraza|naxsi|evasion)\b/.test(text)) return "waf_evasion";
  if (ch.flag_count > 1 || /\b(intranet|pivot|lateral|multi-stage|killchain)\b/.test(text)) {
    return "intranet_pivot";
  }
  if (
    /\b(web|http|https|flask|django|php|nodejs|express|nginx|apache|xss|sqli|ssrf|ssti|graphql|portal|spa)\b/.test(text) ||
    (ch.container_addr ?? []).some((a) => /^https?:\/\//i.test(a.trim()))
  ) {
    return "web";
  }
  return "general";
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
    doomReasons.has("exact_loop") ||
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
    !tags.has("PLATFORM_ERROR") &&
    store.confirmedFactCount() === 0 &&
    store.getAssets().endpoints.length === 0 &&
    store.getAssets().credentials.length === 0
  ) {
    tags.add("RECON_MISS");
  }
  return Array.from(tags);
}
