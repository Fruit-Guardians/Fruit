/**
 * L0 本地 LLM 代理纯辅助函数（从 llm_proxy.ts 拆出以保持微内核单文件 < 1000 行）：
 * - 有界请求体读取（防无限内存与断连挂死）、`/v1/*` 严格方法/路径白名单校验与 Bearer Token 解析；
 * - 抗 `NaN` 毒化的用量提取器、兼容多段数组内容的 L2 确定性观测掩码与动态水位计算；
 * - 带超时的上游响应体读取，避免非流式/重试错体卡死代理线程。
 */
import type http from "node:http";
import type { ReasoningLoopGuardOptions, RunawayToolInputOptions } from "./stream_guards.js";
import type { DelegateRequest, DelegateResponse, LlmUsageRecord, PacingAndSyncResponse } from "../core/types.js";

export const MAX_PROXY_REQUEST_BYTES = 32 * 1024 * 1024;
export const MAX_PROXY_RESPONSE_BYTES = 32 * 1024 * 1024;
export const MAX_ERROR_BODY_BYTES = 256 * 1024;

/** 通用默认单轮输出上限（16k）：对所有模型一视同仁，避免思考型模型在 8192 半途被掐断 */
export const DEFAULT_MAX_OUTPUT_TOKENS = 16_384;
/** DeepSeek v4/flash 已知支持 1M 上下文；官方 DeepSeek v3/R1/chat/reasoner 为 128k；其余未知模型保守按 262k 推导（可用 FRUIT_CONTEXT_WINDOW 显式声明） */
export const DEFAULT_DEEPSEEK_CONTEXT_WINDOW = 1_000_000;
export const DEFAULT_DEEPSEEK_128K_WINDOW = 131_072;
export const DEFAULT_GENERIC_CONTEXT_WINDOW = 262_144;
export const MIN_CONTEXT_WINDOW = 32_768;
export const MIN_MAX_OUTPUT_TOKENS = 1024;
export const MIN_CONTEXT_RESET_TOKENS = 16_000;
/** 自动收敛重置阈值占物理窗口的安全比例（留 ~22% 缓冲给突发工具输出与温热 Conclude 总结） */
export const CONTEXT_RESET_WINDOW_RATIO = 0.78;
/** 与 Pi 底层 clampMaxTokensToContext(4096) 对齐，确保触发重置前既不撞网关 400 也不被静默压缩 max_tokens */
export const CONTEXT_RESET_SAFETY_HEADROOM = 4096;
/** 粘性观测掩码水位相对 contextResetTokens 的统一比例（无固定下限魔数，全窗口单调且永不倒挂） */
export const OBSERVATION_MASK_RESET_RATIO = 0.7;
const DEFAULT_FALLBACK_PROFILE_RESET_TOKENS = 650_000;

/**
 * 解析当前模型生效的物理上下文窗口（单一事实源，供 `pi_runner.ts` 与 `cli.ts` 共用）：
 * - 显式配置合法的 `FRUIT_CONTEXT_WINDOW`（>= 32768）时无条件采用；
 * - 否则按保守默认容量（DeepSeek 1M，其他模型 262k）起算；若用户仅显式调大了 `FRUIT_CONTEXT_RESET_TOKENS`，
 *   同步按 `ceil(reset * 1.2)` 抬升声明窗口，防止 Pi 客户端误以为超窗。
 */
export function resolveEffectiveContextWindow(
  modelId: string,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const envContextWindow = Number(env.FRUIT_CONTEXT_WINDOW ?? "");
  if (Number.isFinite(envContextWindow) && envContextWindow >= MIN_CONTEXT_WINDOW) {
    return Math.floor(envContextWindow);
  }
  const lowerModel = modelId.toLowerCase();
  const isDeepSeek128k =
    lowerModel.includes("deepseek") &&
    /(?:deepseek[-_.]?(?:chat|reasoner|r1|v3)(?:\b|[-_.]))/.test(lowerModel);
  const isDeepSeek1M = lowerModel.includes("deepseek") && !isDeepSeek128k;
  const baseWindow = isDeepSeek1M
    ? DEFAULT_DEEPSEEK_CONTEXT_WINDOW
    : isDeepSeek128k
      ? DEFAULT_DEEPSEEK_128K_WINDOW
      : DEFAULT_GENERIC_CONTEXT_WINDOW;
  const envResetTokens = Number(env.FRUIT_CONTEXT_RESET_TOKENS ?? "");
  const minWindow =
    Number.isFinite(envResetTokens) && envResetTokens > 0 ? Math.ceil(envResetTokens * 1.2) : 0;
  return Math.max(baseWindow, minWindow);
}

/**
 * 解析当前生效的单轮输出上限（`max_tokens`）：
 * - 显式配置合法的 `FRUIT_MAX_TOKENS`（>= 1024）时严格尊重，不附加额外限制；
 * - 否则所有模型统一默认 `16384`（不再按模型名砍半）；仅当物理窗口极小（< 64k，如 32k）时，
 *   按 `floor(contextWindow * 0.25)` 自动保护（32k -> 8192），避免单轮输出占满半个窗口。
 */
export function resolveEffectiveMaxTokens(
  contextWindow?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const envMaxTokens = Number(env.FRUIT_MAX_TOKENS ?? "");
  if (Number.isFinite(envMaxTokens) && envMaxTokens >= MIN_MAX_OUTPUT_TOKENS) {
    return Math.floor(envMaxTokens);
  }
  if (typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0) {
    const windowQuarter = Math.floor(contextWindow * 0.25);
    if (windowQuarter < DEFAULT_MAX_OUTPUT_TOKENS) {
      return Math.max(MIN_MAX_OUTPUT_TOKENS, windowQuarter);
    }
  }
  return DEFAULT_MAX_OUTPUT_TOKENS;
}

/**
 * 解析当前生效的 L3 上下文优雅重置阈值（`contextResetTokens`）：
 * - 自动推导同时受「物理窗口 × 0.78」与「物理窗口 - maxTokens - 4096 硬余量」双边界约束，
 *   保证 1M 窗口维持 650k 基线、262k/128k/64k/32k 均自动收敛且重置前不会撞爆窗口或被 Pi 静默削减输出；
 * - 显式配置 `FRUIT_CONTEXT_RESET_TOKENS` 时尊重用户意图；仅当用户同时显式声明了更小的 `FRUIT_CONTEXT_WINDOW`
 *   导致重置线反超硬余量上限时，才夹紧到硬余量边界以防重置永远失效。
 */
export function resolveEffectiveContextResetTokens(
  profileResetTokens: number,
  modelId: string,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const contextWindow = resolveEffectiveContextWindow(modelId, env);
  const effectiveMaxTokens = resolveEffectiveMaxTokens(contextWindow, env);
  const headroomCap = Math.max(
    MIN_CONTEXT_RESET_TOKENS,
    contextWindow - effectiveMaxTokens - CONTEXT_RESET_SAFETY_HEADROOM,
  );
  const envContextWindow = Number(env.FRUIT_CONTEXT_WINDOW ?? "");
  const hasExplicitWindow = Number.isFinite(envContextWindow) && envContextWindow >= MIN_CONTEXT_WINDOW;
  const envResetTokens = Number(env.FRUIT_CONTEXT_RESET_TOKENS ?? "");
  if (Number.isFinite(envResetTokens) && envResetTokens >= MIN_CONTEXT_RESET_TOKENS) {
    const explicitReset = Math.floor(envResetTokens);
    return hasExplicitWindow && explicitReset > headroomCap ? headroomCap : explicitReset;
  }
  const ratioCap = Math.floor(contextWindow * CONTEXT_RESET_WINDOW_RATIO);
  const autoCap = Math.max(MIN_CONTEXT_RESET_TOKENS, Math.min(ratioCap, headroomCap));
  const safeProfileReset =
    Number.isFinite(profileResetTokens) && profileResetTokens >= MIN_CONTEXT_RESET_TOKENS
      ? Math.floor(profileResetTokens)
      : DEFAULT_FALLBACK_PROFILE_RESET_TOKENS;
  return Math.min(safeProfileReset, autoCap);
}

/** 统一解析 `FRUIT_MASK_WATERMARK_TOKENS`（支持 `0` 显式禁用掩码） */
export function parseExplicitMaskWatermarkEnv(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = (env.FRUIT_MASK_WATERMARK_TOKENS ?? "").trim();
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

const HIGH_SIGNAL_TOOL_RE =
  /\[FLAG ACCEPTED\]|\[SYSTEM\]|\buid=\d+\(|root:[^:\n]*:0:0:|-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----/;
/** Lead 长会话的历史 read_file 切片已带无损 [Ref: ...] 指针，仅强制豁免已验收与系统级指令，避免含 uid=/root: 的旧切片永久撑爆上下文 */
const LEAD_CRITICAL_SIGNAL_RE = /\[FLAG ACCEPTED\]|\[SYSTEM\]/;
const ARCHIVED_PATH_RE = /archived at ([^\s\]—]+)/;
const SLICE_REF_RE = /\[Ref:\s*([^\]]+)\]/;

/** 识别所有形态的 Lead 长会话 ID（含 `lead`、`lead-p1`、`s1-p1-lead`、`s1-p2-lead-2`） */
export function isLeadWorkerId(workerId: string): boolean {
  return /^(?:lead(?:(?:-p\d+)?(?:-\d+)?)?|.*-lead(?:-\d+)?)$/i.test(workerId.trim());
}

/** 从 Authorization 头提取 Bearer Token（大小写不敏感） */
export function extractBearerToken(req: http.IncomingMessage): string {
  const auth = String(req.headers.authorization ?? "").trim();
  const m = /^bearer\s+(.+)$/i.exec(auth);
  return m?.[1]?.trim() ?? "";
}

/**
 * 严格白名单校验 `/v1/*` 转发请求：
 * 仅允许 `POST /v1/chat/completions`（拒绝 `..` 路径穿越、查询串、`/v1/files` 等敏感端点及 `GET`/`DELETE` 等方法）。
 */
export function validateV1ForwardRequest(
  method: string | undefined,
  rawUrl: string,
): { ok: true; canonicalPath: "/v1/chat/completions" } | { ok: false; status: number; error: string } {
  const m = (method ?? "POST").toUpperCase();
  if (m !== "POST") {
    return { ok: false, status: 405, error: `method_not_allowed:${m}` };
  }
  if (rawUrl.includes("..") || rawUrl.includes("?") || rawUrl.includes("#") || rawUrl.includes("%")) {
    return { ok: false, status: 400, error: "forbidden_v1_path" };
  }
  const normalized = rawUrl.replace(/\/+$/, "");
  if (normalized !== "/v1/chat/completions") {
    return { ok: false, status: 404, error: "unsupported_v1_endpoint" };
  }
  return { ok: true, canonicalPath: "/v1/chat/completions" };
}

/** 读取有界字节上限的 HTTP 请求体，并在客户端中止或超限时立即拒绝 */
export function readRequestBody(req: http.IncomingMessage, maxBytes = MAX_PROXY_REQUEST_BYTES): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    const finishErr = (err: Error) => {
      if (done) return;
      done = true;
      reject(err);
    };
    req.on("data", (c: Buffer) => {
      if (done) return;
      total += c.byteLength;
      if (total > maxBytes) {
        req.destroy();
        finishErr(new Error(`request_body_too_large (${total} > ${maxBytes} bytes)`));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("aborted", () => finishErr(new Error("request_aborted")));
    req.on("error", (err) => finishErr(err instanceof Error ? err : new Error(String(err))));
  });
}

function safeNonNegInt(val: unknown): number {
  const n = Number(val ?? 0);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

/** 抗 `NaN` 毒化的用量提取器：非有限值统一归零，防止单次畸形上游响应污染全局累计统计 */
export function extractUsageFromJson(obj: Record<string, unknown>): {
  prompt: number;
  cached: number;
  completion: number;
} | null {
  const usage = obj.usage as Record<string, unknown> | undefined;
  if (!usage || typeof usage !== "object") return null;
  const prompt = safeNonNegInt(usage.prompt_tokens ?? usage.input_tokens);
  const completion = safeNonNegInt(usage.completion_tokens ?? usage.output_tokens);
  const details = usage.prompt_tokens_details as Record<string, unknown> | undefined;
  const cached = safeNonNegInt(
    details?.cached_tokens ??
      details?.cached_input_tokens ??
      usage.cached_tokens ??
      usage.prompt_cache_hit_tokens ??
      usage.cache_read_input_tokens,
  );
  return { prompt, cached, completion };
}

/** 带字节上限与超时的 fetch 响应体读取，防止上游非流式响应或错误页无限挂起或 OOM */
export async function readBoundedResponseBuffer(
  res: Response,
  opts: { maxBytes: number; timeoutMs: number; externalAbort?: AbortController },
): Promise<Buffer> {
  const body = res.body;
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    opts.externalAbort?.abort();
    void reader.cancel().catch(() => undefined);
  }, opts.timeoutMs);
  timer.unref();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        total += value.byteLength;
        if (total > opts.maxBytes) {
          void reader.cancel().catch(() => undefined);
          throw new Error(`upstream_response_too_large (${total} > ${opts.maxBytes} bytes)`);
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    }
    if (timedOut) {
      throw new Error(`upstream_body_timeout (${opts.timeoutMs}ms)`);
    }
    return Buffer.concat(chunks);
  } finally {
    clearTimeout(timer);
    try {
      reader.releaseLock();
    } catch {
      // Ignore lock release failure
    }
  }
}

/**
 * 计算每个 Worker 生效的粘性观测掩码水位线（Tokens）：
 * - 若显式配置了 `observationMaskWatermarkTokens` 或 `FRUIT_MASK_WATERMARK_TOKENS`，尊重显式值（含 0 禁用）；
 * - 否则按 Worker 真实 `contextResetTokens × 0.7` 纯比例联动（无固定下限魔数，小窗口永不倒挂）；
 * - 未传 `contextResetTokens` 时经同一 `resolveEffectiveContextResetTokens` 推导后乘 0.7，避免按模型名硬编码分叉。
 */
export function resolveObservationMaskWatermark(
  explicitWatermark: number | undefined,
  contextResetTokens: number | undefined,
  modelName?: string,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (explicitWatermark !== undefined) return explicitWatermark;
  if (typeof contextResetTokens === "number" && Number.isFinite(contextResetTokens) && contextResetTokens > 0) {
    return Math.round(contextResetTokens * OBSERVATION_MASK_RESET_RATIO);
  }
  const fallbackReset = resolveEffectiveContextResetTokens(
    DEFAULT_FALLBACK_PROFILE_RESET_TOKENS,
    modelName ?? "",
    env,
  );
  return Math.round(fallbackReset * OBSERVATION_MASK_RESET_RATIO);
}

/**
 * 计算粘性观测掩码的下一次切点推进阈值（严格保护 Prefix KV-Cache）：
 * - 首次掩码在 `effectiveWatermark` 触发；
 * - 后续推进绝不锁死在 `1.15 * effectiveWatermark` 常数（否则一旦掩码后上下文仍降不到该常数以下，
 *   每一轮都会推进 `cutIndex` 改写历史前缀，导致 KV-Cache 从 99% 暴跌至 0~5% 并持续丢失近期工具观测）；
 * - 必须在真实基准 `lastWatermark` 上至少再净增一个固定大台阶 `step`（40k..120k；极小测试水位按 W 封顶），
 *   同时不低于 `effectiveWatermark`，使两次掩码之间几十轮前缀绝对冻结。
 */
export function computeNextMaskThreshold(lastWatermark: number, effectiveWatermark: number): number {
  if (effectiveWatermark <= 0) return Number.POSITIVE_INFINITY;
  if (lastWatermark <= 0) return effectiveWatermark;
  const rawStep = Math.round(effectiveWatermark * 0.5);
  const minStep = Math.min(effectiveWatermark, 40_000);
  const step = Math.min(120_000, Math.max(minStep, rawStep));
  return Math.max(effectiveWatermark, lastWatermark + step);
}

function buildMaskedPlaceholder(content: string): string {
  const archiveMatch = ARCHIVED_PATH_RE.exec(content);
  const refMatch = SLICE_REF_RE.exec(content);
  const archivePart = archiveMatch?.[1]
    ? `; full output at ${archiveMatch[1]}`
    : refMatch?.[1]
      ? `; [Ref: ${refMatch[1]}]`
      : "";
  const teamSyncLines = content
    .split("\n")
    .filter((line) => line.startsWith("[TEAM SYNC]"))
    .slice(-2);
  return [`[masked-observation: ${content.length} chars omitted${archivePart}]`, ...teamSyncLines].join("\n");
}

/** 判断文本是否携带无损磁盘归档指针（`archived at ...` 或 `[Ref: ...]`）；无指针的历史工具输出绝不可被 L2 掩码裸抹致盲 */
function hasLosslessArchivePointer(content: string): boolean {
  return ARCHIVED_PATH_RE.test(content) || SLICE_REF_RE.test(content);
}

/**
 * 确定性观测掩码（Observation Masking）：
 * 同时兼容字符串与数组分片形式的 `role: "tool"` 消息（保留非 text 如图片块），
 * 仅对携带无损磁盘指针（`archived at ...` / `[Ref: ...]`）的历史冗长工具返回折叠为归档指针，
 * 绝不裸抹未落盘的源码读取、反汇编或 `team_wait`/`delegate` 控制面报告，防止 Agent 致盲。
 */
export function applyObservationMasking(
  messages: Array<Record<string, unknown>>,
  cutIndexExclusive: number,
  minCharsToMask = 600,
  opts?: { leadSession?: boolean },
): { messages: Array<Record<string, unknown>>; maskedCount: number; savedChars: number } {
  if (cutIndexExclusive <= 0 || !Array.isArray(messages) || messages.length === 0) {
    return { messages, maskedCount: 0, savedChars: 0 };
  }

  const keepSignalRe = opts?.leadSession ? LEAD_CRITICAL_SIGNAL_RE : HIGH_SIGNAL_TOOL_RE;
  let maskedCount = 0;
  let savedChars = 0;
  const limit = Math.min(cutIndexExclusive, messages.length);

  const out = messages.map((msg, idx) => {
    if (idx >= limit || msg.role !== "tool") return msg;
    if (typeof msg.content === "string") {
      const content = msg.content;
      if (
        content.length < minCharsToMask ||
        content.startsWith("[masked-observation:") ||
        !hasLosslessArchivePointer(content) ||
        keepSignalRe.test(content)
      ) {
        return msg;
      }
      const placeholder = buildMaskedPlaceholder(content);
      maskedCount += 1;
      savedChars += Math.max(0, content.length - placeholder.length);
      return { ...msg, content: placeholder };
    }
    if (Array.isArray(msg.content)) {
      let partMasked = false;
      const mappedParts = msg.content.map((part) => {
        if (
          typeof part === "object" &&
          part !== null &&
          (part as Record<string, unknown>).type === "text" &&
          typeof (part as Record<string, unknown>).text === "string"
        ) {
          const text = (part as { text: string }).text;
          if (
            text.length >= minCharsToMask &&
            !text.startsWith("[masked-observation:") &&
            hasLosslessArchivePointer(text) &&
            !keepSignalRe.test(text)
          ) {
            const placeholder = buildMaskedPlaceholder(text);
            partMasked = true;
            savedChars += Math.max(0, text.length - placeholder.length);
            return { ...part, text: placeholder };
          }
        }
        return part;
      });
      if (partMasked) {
        maskedCount += 1;
        return { ...msg, content: mappedParts };
      }
    }
    return msg;
  });

  return { messages: out, maskedCount, savedChars };
}

/** 构造代理失败遥测记录（供 `llm_proxy.ts` 落盘 `llm_proxy.jsonl`） */
export function buildProxyFailureRecord(opts: {
  workerId: string;
  role: LlmUsageRecord["role"];
  model: string;
  status: number;
  errText: string;
  totalMs: number;
  pass?: number;
  retries: number;
  isFallback: boolean;
  guards: Set<string>;
}): LlmUsageRecord {
  const errMax = process.env.FRUIT_DEBUG === "1" ? 400 : 160;
  const errSnippet = opts.errText.replace(/\s+/g, " ").trim().slice(0, errMax) || `http_${opts.status}`;
  return {
    ts: Date.now(),
    workerId: opts.workerId,
    role: opts.role,
    model: opts.model,
    keyIndex: -1,
    status: opts.status,
    prompt_tokens: 0,
    cached_tokens: 0,
    completion_tokens: 0,
    ttft_ms: 0,
    total_ms: opts.totalMs,
    finish_reason: "error",
    ...(opts.pass ? { pass: opts.pass } : {}),
    ...(opts.retries > 0 ? { retries: opts.retries } : {}),
    ...(opts.isFallback ? { fallback: true } : {}),
    ...(opts.guards.size > 0 ? { guards: Array.from(opts.guards) } : {}),
    error: errSnippet,
  };
}

export interface UpstreamTargetSpec {
  baseUrl: string;
  keys: string[];
  overrideModel?: string;
  attempts: number;
  isFallback: boolean;
}

/** 构造有序容灾上游目标链：主上游（多 Key 轮询）优先，失败后在首字节前无损切入备用供应商/模型 */
export function buildUpstreamTargets(opts: {
  activeBaseUrl: string;
  activeKeys: string[];
  totalAttempts: number;
  fallbackBaseUrl?: string;
  fallbackApiKey?: string;
  fallbackModel?: string;
}): UpstreamTargetSpec[] {
  const targets: UpstreamTargetSpec[] = [
    {
      baseUrl: opts.activeBaseUrl,
      keys: opts.activeKeys,
      attempts: opts.totalAttempts,
      isFallback: false,
    },
  ];
  if (opts.fallbackBaseUrl || opts.fallbackModel) {
    targets.push({
      baseUrl: opts.fallbackBaseUrl || opts.activeBaseUrl,
      keys: opts.fallbackApiKey ? [opts.fallbackApiKey] : opts.activeKeys,
      overrideModel: opts.fallbackModel,
      attempts: 1,
      isFallback: true,
    });
  }
  return targets;
}

export interface RegisteredWorkerContext {
  workerId: string;
  workerToken: string;
  challengeCode: string;
  challengeDir: string;
  proxyLogPath: string;
  pass?: number;
  /** 可选 Worker 显式模型覆盖（Pass 2 异构 peer；优先于 role/sniper 路由，走普通上游） */
  modelOverride?: string;
  deadlineMs: number;
  getDeadlineMs?: () => number;
  contextResetTokens: number;
  /** fork 分叉时继承父会话的 L2 粘性掩码切点与水位，首轮即命中父会话 KV-Cache */
  inheritMaskFromWorkerId?: string;
  /** 是否已被控制面请求 abort（供 `/internal/pacing-and-sync?peek=1` 及时退出后台等待） */
  isAbortRequested?: () => boolean;
  /** 是否有待消费的外部协作事件或未读信箱（供后台 bash 等待循环及时让出控制权） */
  hasExternalWake?: () => boolean;
  /** 队友在后台 bash 等待期间经 `?peek=1&bg_active=N` 上报的保活心跳，防止 Lead 误判 `worker_stall` */
  onBackgroundHeartbeat?: (activeBgJobs: number) => void;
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
  onDelegate?: (req: DelegateRequest) => Promise<DelegateResponse>;
  /** Collab V2 内部协作路由回调（处理 /internal/collab/* 请求） */
  onCollab?: (subPath: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>;
  onContextThreshold?: (workerId: string, contextTokens: number) => void;
  getTeamSync: () => string[];
  getFlagStatus: () => { collected: number; total: number; completed: boolean };
  /** 可选客观运行态后缀（例如 Team Lead 的 `Team: 0 active, 1 idle (cap 5)`），仅追加在 [Budget] 尾部、零缓存破坏 */
  getBudgetSuffix?: () => string;
  /** 可选同会话压缩实时态重注提供器（供 `GET /internal/compaction-state` 拉取靶机/凭据/活 PTY/Team Lead 热池花名册） */
  getCompactionState?: () => string;
}

export interface LlmProxyOptions {
  upstreamBaseUrl: string;
  apiKeys: string[];
  hosted?: boolean;
  plannerModel?: string;
  plannerBaseUrl?: string;
  plannerApiKey?: string;
  advisorModel?: string;
  sniperModel?: string;
  sniperModels?: string[];
  fallbackBaseUrl?: string;
  fallbackApiKey?: string;
  fallbackModel?: string;
  visionBaseUrl?: string;
  visionApiKey?: string;
  visionModel?: string;
  visionTimeoutMs?: number;
  observationMaskWatermarkTokens?: number;
  upstreamHeadersTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  reasoningLoopOptions?: ReasoningLoopGuardOptions;
  runawayToolInputOptions?: RunawayToolInputOptions;
  retryBackoffMs?: number[];
  /** 可选：强制 `/v1/chat/completions` 校验已注册 Worker Token 或 L0 内部令牌（默认兼容单测，生产入口可显式开启） */
  requireV1Auth?: boolean;
  onFirstUsage?: (rawUsage: Record<string, unknown>) => void;
}

/**
 * 执行单次请求的 L2 粘性水位观测掩码决策与消息折叠（从 `llm_proxy.ts` 抽离的纯状态机步骤）：
 * - 默认退位交给 Pi 原生同会话 Compaction（避免 70% 水位提前击穿 Prefix KV-Cache 并饿死 Pi 结构化摘要）；
 * - 仅当调用方显式配置 `FRUIT_MASK_WATERMARK_TOKENS > 0`（或显式传 `explicitMaskWatermarkTokens > 0`）时才启用，
 *   且只折叠带有无损磁盘指针的旧工具结果；Warm Conclude 冻结切点不推进。
 */
export function applyStickyMaskingForSession(opts: {
  parsed: Record<string, unknown>;
  workerId: string;
  role: LlmUsageRecord["role"];
  modelName: string;
  isCompactionReq: boolean;
  explicitMaskWatermarkTokens?: number;
  contextResetTokens?: number;
  workerContextTokens: Map<string, number>;
  workerMaskedCutIndex: Map<string, number>;
  workerLastMaskWatermark: Map<string, number>;
}): boolean {
  if (opts.explicitMaskWatermarkTokens === undefined || opts.explicitMaskWatermarkTokens <= 0) {
    return false;
  }
  const isLeadSession = isLeadWorkerId(opts.workerId);
  if (
    opts.isCompactionReq ||
    !Array.isArray(opts.parsed.messages) ||
    !(opts.role === "executor" || opts.role === "sniper" || opts.role === "conclude" || isLeadSession)
  ) {
    return false;
  }
  const msgs = opts.parsed.messages as Array<Record<string, unknown>>;
  const currentCtx = opts.workerContextTokens.get(opts.workerId) ?? 0;
  let cutIndex = opts.workerMaskedCutIndex.get(opts.workerId) ?? 0;
  if (cutIndex > msgs.length) {
    cutIndex = 0;
    opts.workerMaskedCutIndex.delete(opts.workerId);
    opts.workerLastMaskWatermark.delete(opts.workerId);
  }
  const lastWatermark = opts.workerLastMaskWatermark.get(opts.workerId) ?? 0;
  const keepRecentTools = isLeadSession ? 6 : 8;
  const effectiveWatermark = resolveObservationMaskWatermark(
    opts.explicitMaskWatermarkTokens,
    opts.contextResetTokens,
    opts.modelName,
  );
  const nextThreshold = computeNextMaskThreshold(lastWatermark, effectiveWatermark);

  if (
    opts.role !== "conclude" &&
    (opts.role === "executor" || opts.role === "sniper" || isLeadSession) &&
    effectiveWatermark > 0 &&
    currentCtx >= nextThreshold
  ) {
    const toolIndices: number[] = [];
    for (let i = 0; i < msgs.length; i++) {
      if (msgs[i]?.role === "tool") toolIndices.push(i);
    }
    if (toolIndices.length > keepRecentTools) {
      const candidateCut = toolIndices[toolIndices.length - keepRecentTools];
      if (candidateCut > cutIndex) {
        cutIndex = candidateCut;
        opts.workerMaskedCutIndex.set(opts.workerId, cutIndex);
        opts.workerLastMaskWatermark.set(opts.workerId, currentCtx);
      }
    }
  }

  if (cutIndex > 0) {
    const masked = applyObservationMasking(msgs, cutIndex, 600, { leadSession: isLeadSession });
    if (masked.maskedCount > 0) {
      opts.parsed.messages = masked.messages;
      return true;
    }
  }
  return false;
}

/** 构造 `/internal/pacing-and-sync` 响应负载（处理 `peek=1&bg_active=N` 只读后台保活心跳） */
export function buildPacingAndSyncPayload(
  worker: RegisteredWorkerContext,
  urlPath: string,
  ctxTokens: number,
): PacingAndSyncResponse {
  const qs = urlPath.includes("?") ? new URLSearchParams(urlPath.slice(urlPath.indexOf("?") + 1)) : null;
  const isPeek = qs?.get("peek") === "1";
  const bgActiveCount = Number(qs?.get("bg_active") ?? "0");
  if (isPeek && Number.isFinite(bgActiveCount) && bgActiveCount > 0) {
    worker.onBackgroundHeartbeat?.(Math.floor(bgActiveCount));
  }
  const liveDeadlineMs = worker.getDeadlineMs ? worker.getDeadlineMs() : worker.deadlineMs;
  const remainingSec = Math.max(0, Math.floor((liveDeadlineMs - Date.now()) / 1000));
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  const ctxK = Math.round(ctxTokens / 1000);
  const resetK = Math.round(worker.contextResetTokens / 1000);
  const flagStatus = worker.getFlagStatus();
  // peek=1 为后台作业等待循环的零副作用只读心跳：不推进 sync 游标，也不触发 Lead 轮次计数
  const budgetSuffix = isPeek ? undefined : worker.getBudgetSuffix?.()?.trim();
  const abortRequested = Boolean(worker.isAbortRequested?.());
  const hasExternalWake = Boolean(worker.hasExternalWake?.());

  const progressSegment =
    flagStatus.total > 0
      ? `Flags: ${flagStatus.collected}/${flagStatus.total}`
      : `Findings: ${flagStatus.collected}`;

  return {
    budgetLine: `[Budget: ${mins}m${String(secs).padStart(2, "0")}s left | Ctx: ${ctxK}k/${resetK}k | ${progressSegment}${budgetSuffix ? ` | ${budgetSuffix}` : ""}]`,
    teamSyncLines: isPeek ? [] : worker.getTeamSync(),
    contextTokens: ctxTokens,
    // 上下文增长由 Pi 原生同会话压缩平滑接管，shouldConclude 仅响应真实时间预算耗尽或控制面显式 abort
    shouldConclude: remainingSec <= 15 || abortRequested,
    flagsCollected: flagStatus.collected,
    flagCount: flagStatus.total,
    completed: flagStatus.completed,
    ...(hasExternalWake ? { hasExternalWake: true } : {}),
  };
}
