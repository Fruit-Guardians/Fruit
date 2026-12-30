import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  forwardSseStream,
  transformNonStreamingCompletion,
} from "./sse_bridge.js";
import {
  extractDeclaredToolSchemas,
  type DeclaredToolSchema,
  type ReasoningLoopGuardOptions,
  type RunawayToolInputOptions,
} from "./stream_guards.js";
import { rewriteHostedUrl } from "./tsec_client.js";
import { sleep } from "./utils.js";
import { analyzeImageWithVisionChannel, buildVisionUsageRecord, type VisionChannelConfig } from "./vision.js";
import type {
  DelegateRequest,
  DelegateResponse,
  LlmUsageRecord,
  PacingAndSyncResponse,
} from "./types.js";

export interface RegisteredWorkerContext {
  workerId: string;
  workerToken: string;
  challengeCode: string;
  challengeDir: string;
  proxyLogPath: string;
  pass?: number;
  deadlineMs: number;
  getDeadlineMs?: () => number;
  contextResetTokens: number;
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
  onFirstUsage?: (rawUsage: Record<string, unknown>) => void;
}

const HIGH_SIGNAL_TOOL_RE = /\[FLAG ACCEPTED\]|\[SYSTEM\]|\buid=\d+\(|root:[^:\n]*:0:0:|-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----/;
/** Lead 长会话的历史 read_file 切片已带无损 [Ref: ...] 指针，仅强制豁免已验收与系统级指令，避免含 uid=/root: 的旧切片永久撑爆上下文 */
const LEAD_CRITICAL_SIGNAL_RE = /\[FLAG ACCEPTED\]|\[SYSTEM\]/;
const ARCHIVED_PATH_RE = /archived at ([^\s\]—]+)/;
const SLICE_REF_RE = /\[Ref:\s*([^\]]+)\]/;

/**
 * 确定性观测掩码（Observation Masking）：
 * 将 `idx < cutIndexExclusive` 的历史冗长 `tool` 返回体折叠为单行归档指针，
 * 同时保留最近输出、Assistant 推理链以及高信号突破（Worker 保留 Flag/UID/私钥；Lead 仅豁免 Flag/SYSTEM 并保留无损 `[Ref: ...]` 指针）。
 * 配合 `LocalLlmProxy` 的粘性水位线使用，可大幅延长上下文寿命且不破坏后续轮次的 KV-Cache 前缀。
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
    if (idx >= limit || msg.role !== "tool" || typeof msg.content !== "string") {
      return msg;
    }
    const content = msg.content;
    if (
      content.length < minCharsToMask ||
      content.startsWith("[masked-observation:") ||
      keepSignalRe.test(content)
    ) {
      return msg;
    }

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

    const placeholder = [
      `[masked-observation: ${content.length} chars omitted${archivePart}]`,
      ...teamSyncLines,
    ].join("\n");

    maskedCount += 1;
    savedChars += Math.max(0, content.length - placeholder.length);
    return { ...msg, content: placeholder };
  });

  return { messages: out, maskedCount, savedChars };
}

function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function extractUsageFromJson(obj: Record<string, unknown>): {
  prompt: number;
  cached: number;
  completion: number;
} | null {
  const usage = obj.usage as Record<string, unknown> | undefined;
  if (!usage || typeof usage !== "object") return null;
  const prompt = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0);
  const completion = Number(usage.completion_tokens ?? usage.output_tokens ?? 0);
  const details = usage.prompt_tokens_details as Record<string, unknown> | undefined;
  const cached = Number(
    details?.cached_tokens ??
      details?.cached_input_tokens ??
      usage.cached_tokens ??
      usage.prompt_cache_hit_tokens ??
      usage.cache_read_input_tokens ??
      0,
  );
  return { prompt, cached, completion };
}

/**
 * L0 本地 127.0.0.1 HTTP 代理（控制面核心枢纽），承担两类职责：
 * 1. `/v1/*` LLM 转发面：
 *    - 物理密钥洁净室：真实 API Key 仅存本进程，Worker 仅持占位 `local-proxy` 访问本地代理。
 *    - Hosted 兼容降级（`https -> http://*.tsecbench.gw`）、多 Key 轮询与跨供应商首字节前故障转移。
 *    - 角色路由：`executor` 走主模型；`reasoner` / `advisor` / `sniper` 自动路由至强模型或异构模型池。
 *    - 流式护栏与精确遥测：委托 `sse_bridge.ts` 做工具自愈/熔断，统计 `prompt_tokens` / `cached_tokens` 并在超阈值时触发 CTX-RESET。
 * 2. `/internal/*` 受鉴权 IPC 面：
 *    - 供 Pi 扩展通过 `x-fruit-worker-token` 上报 Flag、资产、获取节奏/团队同步行以及执行 Depth=1 委派。
 */
/**
 * 计算每个 Worker 生效的粘性观测掩码水位线（Tokens）：
 * - 若显式配置了 `options.observationMaskWatermarkTokens` 或 `FRUIT_MASK_WATERMARK_TOKENS`，尊重显式值（含 0 禁用）；
 * - 否则按 Worker 真实 `contextResetTokens` 的 70% 动态联动（下限 120k，如 DeepSeek 650k -> 455k），
 *   避免沿用旧 200k 固定值在深度会话中途过早腰斩上下文并打穿 KV-Cache。
 */
export function resolveObservationMaskWatermark(
  explicitWatermark: number | undefined,
  contextResetTokens: number | undefined,
  modelName?: string,
): number {
  if (explicitWatermark !== undefined) return explicitWatermark;
  if (typeof contextResetTokens === "number" && Number.isFinite(contextResetTokens) && contextResetTokens > 0) {
    return Math.max(120_000, Math.round(contextResetTokens * 0.7));
  }
  return modelName?.toLowerCase().includes("deepseek") ? 450_000 : 200_000;
}

export class LocalLlmProxy {
  private readonly upstreamBaseUrl: string;
  private readonly apiKeys: string[];
  private readonly plannerModel?: string;
  private readonly plannerBaseUrl?: string;
  private readonly plannerApiKey?: string;
  private readonly advisorModel?: string;
  private readonly sniperModels: string[];
  private readonly fallbackBaseUrl?: string;
  private readonly fallbackApiKey?: string;
  private readonly fallbackModel?: string;
  private readonly visionConfig?: VisionChannelConfig;
  private readonly explicitMaskWatermarkTokens?: number;
  private readonly upstreamHeadersTimeoutMs: number;
  private readonly streamIdleTimeoutMs: number;
  private readonly reasoningLoopOptions?: ReasoningLoopGuardOptions;
  private readonly runawayToolInputOptions?: RunawayToolInputOptions;
  private readonly retryBackoffMs: number[];
  private readonly onFirstUsage?: (rawUsage: Record<string, unknown>) => void;
  private keyCursor = 0;

  private server: http.Server | null = null;
  private port = 0;

  private workersByToken = new Map<string, RegisteredWorkerContext>();
  /** 按 challengeCode 登记题级代理日志路径，保证 Lead 开局（尚未派生 Worker）与波间 Reasoner 遥测准确落盘不串题 */
  private challengeLogOwners = new Map<string, { challengeCode: string; proxyLogPath: string; pass?: number }>();
  private workerContextTokens = new Map<string, number>();
  private workerLastMaskWatermark = new Map<string, number>();
  private workerMaskedCutIndex = new Map<string, number>();
  private contextThresholdFired = new Set<string>();
  private loggedRawUsage = false;
  private totalUsage = { prompt: 0, cached: 0, completion: 0, requests: 0 };
  private llmHealth = { retries: 0, fallbacks: 0 };
  private usageByChallenge = new Map<
    string,
    { prompt: number; cached: number; completion: number; requests: number }
  >();

  constructor(options: LlmProxyOptions) {
    const hosted = options.hosted ?? process.env.TSECBENCH_HOSTED === "true";
    const normalizedBase = options.upstreamBaseUrl.replace(/\/chat\/completions\/?$/i, "");
    this.upstreamBaseUrl = rewriteHostedUrl(normalizedBase, hosted);
    this.apiKeys = options.apiKeys.filter((k) => k.trim().length > 0);
    if (this.apiKeys.length === 0) {
      throw new Error("LocalLlmProxy requires at least one non-empty API key");
    }
    this.plannerModel = options.plannerModel;
    if (options.plannerBaseUrl && options.plannerBaseUrl.trim()) {
      const normalizedPlanner = options.plannerBaseUrl.trim().replace(/\/chat\/completions\/?$/i, "");
      this.plannerBaseUrl = rewriteHostedUrl(normalizedPlanner, hosted);
    }
    if (options.plannerApiKey && options.plannerApiKey.trim()) {
      this.plannerApiKey = options.plannerApiKey.trim();
    }
    this.advisorModel = options.advisorModel || options.plannerModel;
    const configuredSnipers = (options.sniperModels ?? [])
      .map((m) => m.trim())
      .filter(Boolean);
    const fallbackSniper = (options.sniperModel || options.plannerModel || "").trim();
    this.sniperModels =
      configuredSnipers.length > 0 ? configuredSnipers : fallbackSniper ? [fallbackSniper] : [];
    if (options.fallbackBaseUrl && options.fallbackBaseUrl.trim()) {
      const normalizedFb = options.fallbackBaseUrl.trim().replace(/\/chat\/completions\/?$/i, "");
      this.fallbackBaseUrl = rewriteHostedUrl(normalizedFb, hosted);
    }
    if (options.fallbackApiKey && options.fallbackApiKey.trim()) {
      this.fallbackApiKey = options.fallbackApiKey.trim();
    }
    if (options.fallbackModel && options.fallbackModel.trim()) {
      this.fallbackModel = options.fallbackModel.trim();
    }
    if (options.visionModel && options.visionModel.trim()) {
      const vBase = (options.visionBaseUrl?.trim() || options.upstreamBaseUrl).replace(/\/chat\/completions\/?$/i, "");
      this.visionConfig = {
        baseUrl: rewriteHostedUrl(vBase, hosted),
        apiKey: options.visionApiKey?.trim() || this.apiKeys[0],
        model: options.visionModel.trim(),
        timeoutMs: options.visionTimeoutMs,
      };
    }
    const rawEnvWatermark = (process.env.FRUIT_MASK_WATERMARK_TOKENS ?? "").trim();
    const envWatermark = rawEnvWatermark ? Number(rawEnvWatermark) : Number.NaN;
    this.explicitMaskWatermarkTokens =
      options.observationMaskWatermarkTokens !== undefined
        ? options.observationMaskWatermarkTokens
        : Number.isFinite(envWatermark) && envWatermark >= 0
          ? Math.floor(envWatermark)
          : undefined;
    const envHeadersTimeout = Number(process.env.FRUIT_LLM_HEADERS_TIMEOUT_MS ?? "");
    this.upstreamHeadersTimeoutMs =
      options.upstreamHeadersTimeoutMs ??
      (Number.isFinite(envHeadersTimeout) && envHeadersTimeout >= 500 ? envHeadersTimeout : 120_000);
    const envStreamIdleTimeout = Number(process.env.FRUIT_LLM_STREAM_IDLE_TIMEOUT_MS ?? "");
    this.streamIdleTimeoutMs =
      options.streamIdleTimeoutMs ??
      (Number.isFinite(envStreamIdleTimeout) && envStreamIdleTimeout >= 200 ? envStreamIdleTimeout : 90_000);
    this.reasoningLoopOptions = options.reasoningLoopOptions;
    this.runawayToolInputOptions = options.runawayToolInputOptions;
    this.retryBackoffMs = options.retryBackoffMs ?? [500, 1500, 3000];
    this.onFirstUsage = options.onFirstUsage;
  }

  async start(): Promise<number> {
    if (this.server) return this.port;
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = this.server.address() as AddressInfo;
    this.port = addr.port;
    return this.port;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
    this.port = 0;
  }

  getPort(): number {
    return this.port;
  }

  getUpstreamBaseUrl(): string {
    return this.upstreamBaseUrl;
  }

  registerWorker(ctx: RegisteredWorkerContext): void {
    this.workersByToken.set(ctx.workerToken, ctx);
    this.workerContextTokens.set(ctx.workerId, 0);
  }

  registerChallengeLog(challengeCode: string, proxyLogPath: string, pass?: number): void {
    this.challengeLogOwners.set(challengeCode, { challengeCode, proxyLogPath, pass });
  }

  /** 记录每道题关联的非 Worker 长会话 ID（如 s1-p1-lead），离槽时同步回收其粘性掩码状态防内存泄漏 */
  private challengeLeadIds = new Map<string, Set<string>>();

  unregisterChallengeLog(challengeCode: string): void {
    this.challengeLogOwners.delete(challengeCode);
    const ids = this.challengeLeadIds.get(challengeCode);
    if (ids) {
      for (const id of ids) {
        this.workerContextTokens.delete(id);
        this.workerLastMaskWatermark.delete(id);
        this.workerMaskedCutIndex.delete(id);
      }
      this.challengeLeadIds.delete(challengeCode);
    }
  }

  unregisterWorker(workerToken: string): void {
    const ctx = this.workersByToken.get(workerToken);
    if (ctx) {
      this.workerContextTokens.delete(ctx.workerId);
      this.workerLastMaskWatermark.delete(ctx.workerId);
      this.workerMaskedCutIndex.delete(ctx.workerId);
      this.contextThresholdFired.delete(ctx.workerId);
    }
    this.workersByToken.delete(workerToken);
  }

  getWorkerContextTokens(workerId: string): number {
    return this.workerContextTokens.get(workerId) ?? 0;
  }

  getSniperModelCount(): number {
    return this.sniperModels.length;
  }

  getTotalUsage(): { prompt: number; cached: number; completion: number; requests: number } {
    return { ...this.totalUsage };
  }

  getHealth(): { retries: number; fallbacks: number } {
    return { ...this.llmHealth };
  }

  getChallengeUsage(challengeCode: string): { prompt: number; cached: number; completion: number; requests: number } {
    return {
      ...(this.usageByChallenge.get(challengeCode) ?? {
        prompt: 0,
        cached: 0,
        completion: 0,
        requests: 0,
      }),
    };
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const urlPath = req.url ?? "/";
      if (urlPath.startsWith("/internal/")) {
        await this.handleInternal(req, res, urlPath);
        return;
      }
      if (urlPath.startsWith("/v1/")) {
        await this.handleLlmForward(req, res, urlPath);
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json" });
      }
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
  }

  private async handleInternal(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    urlPath: string,
  ): Promise<void> {
    const token = String(req.headers["x-fruit-worker-token"] ?? "");
    const worker = this.workersByToken.get(token);
    if (!worker) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized_worker" }));
      return;
    }

    if (urlPath === "/internal/flag" && req.method === "POST") {
      const body = JSON.parse((await readRequestBody(req)).toString("utf-8")) as {
        flag: string;
        source?: string;
      };
      const result = await worker.onFlag(body.flag, body.source ?? "sniffer");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
      return;
    }

    if (urlPath === "/internal/asset" && req.method === "POST") {
      const body = JSON.parse((await readRequestBody(req)).toString("utf-8")) as Record<string, unknown>;
      const result = await worker.onAsset(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
      return;
    }

    if (urlPath === "/internal/pacing-and-sync" && req.method === "GET") {
      const liveDeadlineMs = worker.getDeadlineMs ? worker.getDeadlineMs() : worker.deadlineMs;
      const remainingSec = Math.max(0, Math.floor((liveDeadlineMs - Date.now()) / 1000));
      const mins = Math.floor(remainingSec / 60);
      const secs = remainingSec % 60;
      const ctxTokens = this.workerContextTokens.get(worker.workerId) ?? 0;
      const ctxK = Math.round(ctxTokens / 1000);
      const resetK = Math.round(worker.contextResetTokens / 1000);
      const flagStatus = worker.getFlagStatus();
      const budgetSuffix = worker.getBudgetSuffix?.()?.trim();

      const payload: PacingAndSyncResponse = {
        budgetLine: `[Budget: ${mins}m${String(secs).padStart(2, "0")}s left | Ctx: ${ctxK}k/${resetK}k | Flags: ${flagStatus.collected}/${flagStatus.total}${budgetSuffix ? ` | ${budgetSuffix}` : ""}]`,
        teamSyncLines: worker.getTeamSync(),
        contextTokens: ctxTokens,
        shouldConclude: ctxTokens >= worker.contextResetTokens || remainingSec <= 15,
        flagsCollected: flagStatus.collected,
        flagCount: flagStatus.total,
        completed: flagStatus.completed,
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
      return;
    }

    if (urlPath.startsWith("/internal/collab/")) {
      if (!worker.onCollab) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "collab_not_enabled" }));
        return;
      }
      const subPath = urlPath.slice("/internal/collab/".length).split("?")[0];
      const body =
        req.method === "POST"
          ? (JSON.parse(((await readRequestBody(req)).toString("utf-8") || "{")) as Record<string, unknown>)
          : {};
      const result = await worker.onCollab(subPath, body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
      return;
    }

    if (urlPath === "/internal/vision" && req.method === "POST") {
      if (!this.visionConfig) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, configured: false, error: "vision_channel_not_configured" }));
        return;
      }
      const body = JSON.parse((await readRequestBody(req)).toString("utf-8")) as { path?: string; cwd?: string; prompt?: string };
      const vr = await analyzeImageWithVisionChannel(this.visionConfig, {
        rawPath: String(body.path ?? ""), challengeDir: worker.challengeDir, baseDir: body.cwd || worker.challengeDir, prompt: body.prompt,
      });
      if (vr.usage) {
        this.totalUsage.prompt += vr.usage.prompt; this.totalUsage.cached += vr.usage.cached;
        this.totalUsage.completion += vr.usage.completion; this.totalUsage.requests += 1;
        const ch = this.usageByChallenge.get(worker.challengeCode) ?? { prompt: 0, cached: 0, completion: 0, requests: 0 };
        ch.prompt += vr.usage.prompt; ch.cached += vr.usage.cached; ch.completion += vr.usage.completion; ch.requests += 1;
        this.usageByChallenge.set(worker.challengeCode, ch);
      }
      try { fs.appendFileSync(worker.proxyLogPath, `${JSON.stringify(buildVisionUsageRecord(worker, vr))}\n`, "utf-8"); } catch { /* best-effort */ }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: vr.ok, configured: true, model: vr.model, description: vr.description, error: vr.error }));
      return;
    }

    if (urlPath === "/internal/delegate" && req.method === "POST") {
      const body = JSON.parse((await readRequestBody(req)).toString("utf-8")) as DelegateRequest;
      if (!worker.onDelegate) {
        const disabled: DelegateResponse = {
          ok: false,
          mode: "single",
          role: body.role ?? "batch",
          summary: "Delegation is disabled for this worker (depth limit = 1).",
          error: "depth_limit",
        };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(disabled));
        return;
      }
      const result = await worker.onDelegate(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "unknown_internal_endpoint" }));
  }

  private async handleLlmForward(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    urlPath: string,
  ): Promise<void> {
    const startTs = Date.now();
    const rawBody = await readRequestBody(req);
    const workerId = String(req.headers["x-fruit-worker-id"] ?? "unknown");
    const role = (String(req.headers["x-fruit-role"] ?? "executor") as LlmUsageRecord["role"]);
    const headerChallengeCode = String(req.headers["x-fruit-challenge-code"] ?? "").trim();

    let bodyToSend = rawBody;
    let modelName = "unknown";
    let isStream = false;
    let declaredTools = new Map<string, DeclaredToolSchema>();

    const isStrongRole = role === "reasoner" || role === "advisor" || role === "sniper";

    if (rawBody.length > 0 && req.headers["content-type"]?.includes("application/json")) {
      try {
        const parsed = JSON.parse(rawBody.toString("utf-8")) as Record<string, unknown>;
        let modified = false;
        modelName = String(parsed.model ?? "unknown");
        isStream = Boolean(parsed.stream);
        declaredTools = extractDeclaredToolSchemas(parsed);
        const laneIdx = Math.max(0, Number(req.headers["x-fruit-lane-index"] ?? 0) || 0);
        const sniperModelForLane =
          this.sniperModels.length > 0
            ? this.sniperModels[laneIdx % this.sniperModels.length]
            : undefined;
        const overrideModel =
          role === "advisor"
            ? this.advisorModel
            : role === "sniper"
              ? sniperModelForLane
              : role === "reasoner"
                ? this.plannerModel
                : undefined;
        if (overrideModel) {
          parsed.model = overrideModel;
          modelName = overrideModel;
          modified = true;
        }
        if (isStream && !parsed.stream_options) {
          parsed.stream_options = { include_usage: true };
          modified = true;
        }

        // 粘性水位观测掩码（KV-Cache 友好）：
        // - 对 executor / sniper / conclude：保留最近 8 条 tool 消息原貌；
        // - 对持续在线 Lead 长会话（workerId 为 lead 或 *-lead）：保留最近 6 条 tool 消息原貌，折叠更早大段 read_file/wait_events 且保留 [Ref: ...]。
        const isLeadSession = workerId === "lead" || workerId.endsWith("-lead");
        if (
          Array.isArray(parsed.messages) &&
          (role === "executor" || role === "sniper" || role === "conclude" || isLeadSession)
        ) {
          const msgs = parsed.messages as Array<Record<string, unknown>>;
          const currentCtx = this.workerContextTokens.get(workerId) ?? 0;
          let cutIndex = this.workerMaskedCutIndex.get(workerId) ?? 0;
          const lastWatermark = this.workerLastMaskWatermark.get(workerId) ?? 0;
          const keepRecentTools = isLeadSession ? 6 : 8;
          const regWorker = Array.from(this.workersByToken.values()).find((w) => w.workerId === workerId);
          const effectiveWatermark = resolveObservationMaskWatermark(
            this.explicitMaskWatermarkTokens,
            regWorker?.contextResetTokens,
            modelName,
          );

          if (
            (role === "executor" || role === "sniper" || isLeadSession) &&
            effectiveWatermark > 0 &&
            currentCtx >= lastWatermark + effectiveWatermark
          ) {
            const toolIndices: number[] = [];
            for (let i = 0; i < msgs.length; i++) {
              if (msgs[i]?.role === "tool") toolIndices.push(i);
            }
            if (toolIndices.length > keepRecentTools) {
              const nextCut = Math.max(cutIndex, toolIndices[toolIndices.length - keepRecentTools]);
              cutIndex = nextCut;
              this.workerMaskedCutIndex.set(workerId, cutIndex);
              this.workerLastMaskWatermark.set(workerId, currentCtx);
            }
          }

          if (cutIndex > 0) {
            const masked = applyObservationMasking(msgs, cutIndex, 600, { leadSession: isLeadSession });
            if (masked.maskedCount > 0) {
              parsed.messages = masked.messages;
              modified = true;
            }
          }
        }

        if (modified) {
          bodyToSend = Buffer.from(JSON.stringify(parsed));
        }
      } catch {
        // Keep rawBody untouched
      }
    }

    // 按角色选择上游基址与密钥：强推理角色（reasoner/advisor/sniper）若配置了独立 planner 通道则优先走独立通道
    const activeBaseUrl = isStrongRole && this.plannerBaseUrl ? this.plannerBaseUrl : this.upstreamBaseUrl;
    const activeKeys = isStrongRole && this.plannerApiKey ? [this.plannerApiKey] : this.apiKeys;

    const totalAttempts = Math.max(activeKeys.length, this.retryBackoffMs.length + 1);
    const startCursor = activeKeys === this.apiKeys ? this.keyCursor : 0;
    let lastErrorText = "";
    let lastStatus = 502;
    let reqRetries = 0;
    const reqGuards = new Set<string>();

    const resolveLogOwner = (): {
      exactWorker?: RegisteredWorkerContext;
      logOwner?: { challengeCode: string; proxyLogPath: string; pass?: number; workerId?: string };
    } => {
      const exactWorker = Array.from(this.workersByToken.values()).find((w) => w.workerId === workerId);
      const challengeWorker = headerChallengeCode
        ? Array.from(this.workersByToken.values()).find((w) => w.challengeCode === headerChallengeCode)
        : undefined;
      const registeredChallenge = headerChallengeCode
        ? this.challengeLogOwners.get(headerChallengeCode)
        : undefined;
      // 带显式 headerChallengeCode 时严禁退化归属到其他题的唯一 Worker，彻底避免多槽并发串题
      const fallbackSingle =
        !headerChallengeCode && this.workersByToken.size === 1
          ? Array.from(this.workersByToken.values())[0]
          : undefined;
      return { exactWorker, logOwner: exactWorker ?? challengeWorker ?? registeredChallenge ?? fallbackSingle };
    };

    const appendProxyFailureLog = (status: number, errText: string, effModel: string, isFb: boolean): void => {
      const { logOwner } = resolveLogOwner();
      if (!logOwner) return;
      const errMax = process.env.FRUIT_DEBUG === "1" ? 400 : 160;
      const errSnippet = errText.replace(/\s+/g, " ").trim().slice(0, errMax) || `http_${status}`;
      const failRecord: LlmUsageRecord = {
        ts: Date.now(),
        workerId: workerId !== "unknown" ? workerId : (logOwner.workerId ?? "control"),
        role,
        model: effModel,
        keyIndex: -1,
        status,
        prompt_tokens: 0,
        cached_tokens: 0,
        completion_tokens: 0,
        ttft_ms: 0,
        total_ms: Date.now() - startTs,
        finish_reason: "error",
        ...(logOwner.pass ? { pass: logOwner.pass } : {}),
        ...(reqRetries > 0 ? { retries: reqRetries } : {}),
        ...(isFb ? { fallback: true } : {}),
        ...(reqGuards.size > 0 ? { guards: Array.from(reqGuards) } : {}),
        error: errSnippet,
      };
      try {
        fs.appendFileSync(logOwner.proxyLogPath, `${JSON.stringify(failRecord)}\n`);
      } catch {
        // Ignore proxy log write error
      }
    };

    // 构建有序容灾目标链：主上游（多 Key 轮询 + 退避重试）优先，失败后切入备用供应商/模型。
    // 硬不变量：故障转移仅允许在尚未向客户端写出任何响应字节前发生（pre-first-byte 安全窗口）。
    type UpstreamTarget = {
      baseUrl: string;
      keys: string[];
      overrideModel?: string;
      attempts: number;
      isFallback: boolean;
    };
    const targets: UpstreamTarget[] = [
      {
        baseUrl: activeBaseUrl,
        keys: activeKeys,
        attempts: totalAttempts,
        isFallback: false,
      },
    ];
    if (this.fallbackBaseUrl || this.fallbackModel) {
      targets.push({
        baseUrl: this.fallbackBaseUrl || activeBaseUrl,
        keys: this.fallbackApiKey ? [this.fallbackApiKey] : activeKeys,
        overrideModel: this.fallbackModel,
        attempts: 1,
        isFallback: true,
      });
    }

    for (let tIdx = 0; tIdx < targets.length; tIdx++) {
      const target = targets[tIdx];
      const hasNextTarget = tIdx < targets.length - 1;
      const tNormPath =
        target.baseUrl.endsWith("/v1") && urlPath.startsWith("/v1/")
          ? urlPath.slice(3)
          : urlPath;
      const targetUrl = `${target.baseUrl}${tNormPath}`;

      let targetBody = bodyToSend;
      let effectiveModel = modelName;
      if (target.isFallback) {
        this.llmHealth.fallbacks += 1;
      }
      if (target.isFallback && target.overrideModel && req.headers["content-type"]?.includes("application/json")) {
        try {
          const parsedFb = JSON.parse(bodyToSend.toString("utf-8")) as Record<string, unknown>;
          parsedFb.model = target.overrideModel;
          effectiveModel = target.overrideModel;
          targetBody = Buffer.from(JSON.stringify(parsedFb));
        } catch {
          // Keep original body
        }
      }

      for (let attempt = 0; attempt < target.attempts; attempt++) {
        const keyIdx =
          target.keys === this.apiKeys
            ? (startCursor + attempt) % target.keys.length
            : attempt % target.keys.length;
        const activeKey = target.keys[keyIdx];

        const upstreamHeaders = new Headers();
        if (req.headers["content-type"]) upstreamHeaders.set("content-type", String(req.headers["content-type"]));
        if (req.headers.accept) upstreamHeaders.set("accept", String(req.headers.accept));
        upstreamHeaders.set("authorization", `Bearer ${activeKey}`);

        let upstreamRes: Response;
        const headersAbort = new AbortController();
        const onClientClose = () => {
          if (!res.writableEnded) headersAbort.abort();
        };
        res.once("close", onClientClose);
        const headersTimer = setTimeout(() => headersAbort.abort(), this.upstreamHeadersTimeoutMs);
        headersTimer.unref();
        try {
          upstreamRes = await fetch(targetUrl, {
            method: req.method ?? "POST",
            headers: upstreamHeaders,
            body: req.method === "GET" || req.method === "HEAD" ? undefined : new Uint8Array(targetBody),
            signal: headersAbort.signal,
          });
          clearTimeout(headersTimer);
        } catch (err) {
          clearTimeout(headersTimer);
          res.off("close", onClientClose);
          if (res.destroyed || res.writableEnded) return;
          lastStatus = 502;
          lastErrorText = JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
          if (attempt < target.attempts - 1) {
            this.llmHealth.retries += 1;
            reqRetries += 1;
            const backoff = this.retryBackoffMs[Math.min(attempt, this.retryBackoffMs.length - 1)];
            await sleep(backoff);
            continue;
          }
          break;
        }

        lastStatus = upstreamRes.status;
        const isPermanentAuthOrQuota = upstreamRes.status === 401 || upstreamRes.status === 402;
        const retryable =
          isPermanentAuthOrQuota ||
          upstreamRes.status === 429 ||
          upstreamRes.status >= 500;
        if (retryable) {
          res.off("close", onClientClose);
          lastErrorText = await upstreamRes.text();
          if (target.keys === this.apiKeys) {
            this.keyCursor = (keyIdx + 1) % this.apiKeys.length;
          }
          // 仅 1 个 Key 且已配置备用上游时，遇到永久性 401/402 立即跳过原地重试直接切换备用源
          const skipSameKeyRetries = isPermanentAuthOrQuota && target.keys.length <= 1 && hasNextTarget;
          if (!skipSameKeyRetries && attempt < target.attempts - 1) {
            this.llmHealth.retries += 1;
            reqRetries += 1;
            const backoff = this.retryBackoffMs[Math.min(attempt, this.retryBackoffMs.length - 1)];
            await sleep(backoff);
            continue;
          }
          if (hasNextTarget) {
            break; // Safe pre-first-byte failover to backup provider/model
          }
          appendProxyFailureLog(upstreamRes.status, lastErrorText, effectiveModel, target.isFallback);
          res.writeHead(upstreamRes.status, { "Content-Type": "application/json" });
          res.end(lastErrorText);
          return;
        }

        // Success: advance round-robin cursor for load distribution
        if (target.keys === this.apiKeys) {
          this.keyCursor = (keyIdx + 1) % this.apiKeys.length;
        }

        const contentType = upstreamRes.headers.get("content-type") ?? "application/json";
        const responseHeaders: Record<string, string> = { "content-type": contentType };
        if (contentType.includes("text/event-stream")) {
          responseHeaders["cache-control"] = "no-cache";
          responseHeaders["connection"] = "keep-alive";
        }

        let ttftMs = 0;
        let capturedUsage: { prompt: number; cached: number; completion: number } | null = null;
        let capturedRawUsage: Record<string, unknown> | null = null;
        let capturedFinishReason: string | null = null;

        if (contentType.includes("text/event-stream") && upstreamRes.body) {
          const sse = await forwardSseStream({
            upstreamRes,
            res,
            responseHeaders,
            startTs,
            effectiveModel,
            declaredTools,
            headersAbort,
            onClientClose,
            streamIdleTimeoutMs: this.streamIdleTimeoutMs,
            reasoningLoopOptions: this.reasoningLoopOptions,
            runawayToolInputOptions: this.runawayToolInputOptions,
            extractUsage: extractUsageFromJson,
          });
          ttftMs = sse.ttftMs;
          capturedUsage = sse.usage;
          capturedRawUsage = sse.rawUsage;
          capturedFinishReason = sse.finishReason;
          for (const g of sse.guards) reqGuards.add(g);

          if (sse.preFirstByteIdleTimeout || sse.preFirstByteEmptyStream) {
            const isIdle = sse.preFirstByteIdleTimeout;
            lastStatus = isIdle ? 504 : 502;
            lastErrorText = JSON.stringify({
              error: isIdle ? "stream_idle_timeout_before_first_byte" : "empty_upstream_stream_before_first_byte",
            });
            if (target.keys === this.apiKeys) {
              this.keyCursor = (keyIdx + 1) % this.apiKeys.length;
            }
            if (attempt < target.attempts - 1) {
              this.llmHealth.retries += 1;
              reqRetries += 1;
              const backoff = this.retryBackoffMs[Math.min(attempt, this.retryBackoffMs.length - 1)];
              await sleep(backoff);
              continue;
            }
            if (hasNextTarget) break;
            appendProxyFailureLog(lastStatus, lastErrorText, effectiveModel, target.isFallback);
            res.writeHead(lastStatus, { "Content-Type": "application/json" });
            res.end(lastErrorText);
            return;
          }
        } else {
          res.off("close", onClientClose);
          res.writeHead(upstreamRes.status, responseHeaders);
          const rawBuf = Buffer.from(await upstreamRes.arrayBuffer());
          ttftMs = Date.now() - startTs;
          const transformed = transformNonStreamingCompletion(rawBuf, declaredTools, extractUsageFromJson);
          capturedUsage = transformed.usage;
          capturedRawUsage = transformed.rawUsage;
          capturedFinishReason = transformed.finishReason;
          for (const g of transformed.guards) reqGuards.add(g);
          if (!res.writableEnded) res.end(transformed.body);
        }

        if (capturedUsage || capturedFinishReason || reqGuards.size > 0 || upstreamRes.status >= 400) {
          const isFirstRawUsage = !this.loggedRawUsage && capturedRawUsage !== null;
          if (isFirstRawUsage && capturedRawUsage) {
            this.loggedRawUsage = true;
            this.onFirstUsage?.(capturedRawUsage);
          }

          const usageVals = capturedUsage ?? { prompt: 0, cached: 0, completion: 0 };
          if (capturedUsage) {
            this.totalUsage.prompt += usageVals.prompt;
            this.totalUsage.cached += usageVals.cached;
            this.totalUsage.completion += usageVals.completion;
            this.totalUsage.requests += 1;
          }

          // 严格隔离「精确归属 Worker（exactWorker）」与「题目日志归属者（logOwner）」（参见 docs/postmortems/002）：
          // reasoner/advisor/sniper 等异步或会诊调用可计入题目总账（logOwner），
          // 但绝不允许污染其他正在运行 Explorer 的上下文水位或误触发 CTX-RESET！
          const { exactWorker, logOwner } = resolveLogOwner();

          const effectiveChallengeCode = headerChallengeCode || logOwner?.challengeCode;
          if (effectiveChallengeCode && capturedUsage) {
            const chUsage = this.usageByChallenge.get(effectiveChallengeCode) ?? {
              prompt: 0,
              cached: 0,
              completion: 0,
              requests: 0,
            };
            chUsage.prompt += usageVals.prompt;
            chUsage.cached += usageVals.cached;
            chUsage.completion += usageVals.completion;
            chUsage.requests += 1;
            this.usageByChallenge.set(effectiveChallengeCode, chUsage);
          }

          if (logOwner) {
            const logRecord: LlmUsageRecord & { raw_usage?: Record<string, unknown> } = {
              ts: Date.now(),
              workerId: workerId !== "unknown" ? workerId : (logOwner.workerId ?? "control"),
              role,
              model: effectiveModel,
              keyIndex: keyIdx,
              status: upstreamRes.status,
              prompt_tokens: usageVals.prompt,
              cached_tokens: usageVals.cached,
              completion_tokens: usageVals.completion,
              ttft_ms: ttftMs,
              total_ms: Date.now() - startTs,
              ...(capturedFinishReason ? { finish_reason: capturedFinishReason } : {}),
              ...(logOwner.pass ? { pass: logOwner.pass } : {}),
              ...(reqRetries > 0 ? { retries: reqRetries } : {}),
              ...(target.isFallback ? { fallback: true } : {}),
              ...(reqGuards.size > 0 ? { guards: Array.from(reqGuards) } : {}),
              ...(upstreamRes.status >= 400 ? { error: `http_${upstreamRes.status}` } : {}),
              ...(isFirstRawUsage && capturedRawUsage ? { raw_usage: capturedRawUsage } : {}),
            };
            fs.appendFileSync(logOwner.proxyLogPath, `${JSON.stringify(logRecord)}\n`);
          }

          if (capturedUsage && (workerId === "lead" || workerId.endsWith("-lead"))) {
            // 仅追踪 Lead 自身的 prompt_tokens 供 L2 粘性掩码使用，绝不触发执行 Worker 的 onContextThreshold
            const prevLeadCtx = this.workerContextTokens.get(workerId) ?? 0;
            this.workerContextTokens.set(workerId, Math.max(usageVals.prompt, prevLeadCtx));
            if (effectiveChallengeCode) {
              const set = this.challengeLeadIds.get(effectiveChallengeCode) ?? new Set<string>();
              set.add(workerId);
              this.challengeLeadIds.set(effectiveChallengeCode, set);
            }
          }

          if (capturedUsage && exactWorker && role !== "reasoner" && role !== "advisor") {
            const effectiveCtx = Math.max(
              usageVals.prompt,
              this.workerContextTokens.get(exactWorker.workerId) ?? 0,
            );
            this.workerContextTokens.set(exactWorker.workerId, effectiveCtx);

            if (
              exactWorker.contextResetTokens > 0 &&
              effectiveCtx >= exactWorker.contextResetTokens &&
              !this.contextThresholdFired.has(exactWorker.workerId)
            ) {
              this.contextThresholdFired.add(exactWorker.workerId);
              exactWorker.onContextThreshold?.(exactWorker.workerId, effectiveCtx);
            }
          }
        }
        return;
      }
    }

    appendProxyFailureLog(lastStatus, lastErrorText || "upstream_exhausted", modelName, targets.length > 1);
    res.writeHead(lastStatus, { "Content-Type": "application/json" });
    res.end(lastErrorText || JSON.stringify({ error: "upstream_exhausted" }));
  }
}
