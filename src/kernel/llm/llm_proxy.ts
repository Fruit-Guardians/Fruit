import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { AdaptiveMaxTokensController, type AdaptiveMaxTokensSummary } from "./adaptive_tokens.js";
import { adaptChatPayloadForModel, prepareColdSummaryProxyBody, sanitizeCrossFamilyHistoryForModel } from "./model_profile.js";
import {
  applyObservationMasking,
  applyStickyMaskingForSession,
  buildPacingAndSyncPayload,
  buildProxyFailureRecord,
  buildUpstreamTargets,
  computeNextMaskThreshold,
  extractBearerToken,
  extractUsageFromJson,
  isLeadWorkerId,
  MAX_ERROR_BODY_BYTES,
  MAX_PROXY_RESPONSE_BYTES,
  parseExplicitMaskWatermarkEnv,
  readBoundedResponseBuffer,
  readRequestBody,
  resolveObservationMaskWatermark,
  validateV1ForwardRequest,
  type LlmProxyOptions,
  type RegisteredWorkerContext,
} from "./proxy_helpers.js";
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
import { rewriteHostedUrl } from "../security/hosted_gateway.js";
import { sleep } from "../core/utils.js";
import { analyzeImageWithVisionChannel, buildVisionUsageRecord, type VisionChannelConfig } from "./vision.js";
import type {
  DelegateRequest,
  DelegateResponse,
  LlmUsageRecord,
} from "../core/types.js";

export {
  applyObservationMasking,
  computeNextMaskThreshold,
  resolveObservationMaskWatermark,
  type LlmProxyOptions,
  type RegisteredWorkerContext,
};

/**
 * L0 本地 127.0.0.1 HTTP 代理（控制面核心枢纽），承担两类职责：
 * 1. `/v1/chat/completions` LLM 转发面：严格方法/路径白名单 + Token 身份绑定 + Hosted 降级 + 流式护栏与遥测；
 * 2. `/internal/*` 受鉴权 IPC 面：供 Pi 扩展经 `x-fruit-worker-token` 上报 Flag/资产、获取节奏同步、视觉分析与 Depth=1 委派。
 */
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
  private readonly requireV1Auth: boolean;
  private readonly internalLlmToken = crypto.randomBytes(24).toString("hex");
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
  private readonly adaptiveTokens = new AdaptiveMaxTokensController();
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
    this.explicitMaskWatermarkTokens =
      options.observationMaskWatermarkTokens !== undefined
        ? options.observationMaskWatermarkTokens
        : parseExplicitMaskWatermarkEnv(process.env);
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
    this.requireV1Auth = Boolean(options.requireV1Auth);
    this.onFirstUsage = options.onFirstUsage;
  }

  getInternalLlmToken(): string {
    return this.internalLlmToken;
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
    const srv = this.server;
    this.server = null;
    this.port = 0;
    if (!srv) return;
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  getPort(): number {
    return this.port;
  }

  getUpstreamBaseUrl(): string {
    return this.upstreamBaseUrl;
  }

  registerWorker(ctx: RegisteredWorkerContext): void {
    this.workersByToken.set(ctx.workerToken, ctx);
    // 原生 --fork 子队友继承父会话的 L2 粘性掩码切点与水位，首轮即命中父会话 KV-Cache 且防未掩码突然撑爆窗口
    if (ctx.inheritMaskFromWorkerId) {
      const parentCut = this.workerMaskedCutIndex.get(ctx.inheritMaskFromWorkerId);
      const parentWatermark = this.workerLastMaskWatermark.get(ctx.inheritMaskFromWorkerId);
      const parentCtx = this.workerContextTokens.get(ctx.inheritMaskFromWorkerId) ?? 0;
      if (parentCut && parentCut > 0) {
        this.workerMaskedCutIndex.set(ctx.workerId, parentCut);
        if (parentWatermark && parentWatermark > 0) {
          this.workerLastMaskWatermark.set(ctx.workerId, parentWatermark);
        }
      }
      this.workerContextTokens.set(ctx.workerId, parentCtx);
      return;
    }
    this.workerContextTokens.set(ctx.workerId, 0);
  }

  registerChallengeLog(challengeCode: string, proxyLogPath: string, pass?: number): void {
    this.unregisteredChallenges.delete(challengeCode);
    this.challengeLogOwners.set(challengeCode, { challengeCode, proxyLogPath, pass });
  }

  /** 记录每道题关联的非 Worker 长会话 ID（如 s1-p1-lead），离槽时同步回收其粘性掩码状态防内存泄漏 */
  private challengeLeadIds = new Map<string, Set<string>>();
  /** 记录已离槽题目，防止在途请求晚于 unregisterChallengeLog 返回后回填残留水位 */
  private unregisteredChallenges = new Set<string>();

  unregisterChallengeLog(challengeCode: string): void {
    this.challengeLogOwners.delete(challengeCode);
    this.unregisteredChallenges.add(challengeCode);
    if (this.unregisteredChallenges.size > 500) {
      const oldest = this.unregisteredChallenges.values().next().value;
      if (oldest) this.unregisteredChallenges.delete(oldest);
    }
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

  /** 同会话原生压缩完成后清零 L2 粘性掩码切点与旧水位，让新压缩段从干净前缀重建高命中 KV-Cache */
  resetWorkerMaskState(workerId: string, estimatedTokensAfter?: number): void {
    this.workerMaskedCutIndex.delete(workerId);
    this.workerLastMaskWatermark.delete(workerId);
    this.contextThresholdFired.delete(workerId);
    if (typeof estimatedTokensAfter === "number" && Number.isFinite(estimatedTokensAfter) && estimatedTokensAfter >= 0) {
      this.workerContextTokens.set(workerId, Math.floor(estimatedTokensAfter));
    } else {
      this.workerContextTokens.set(workerId, 0);
    }
  }

  getWorkerContextTokens(workerId: string): number {
    return this.workerContextTokens.get(workerId) ?? 0;
  }

  getSniperModelCount(): number { return this.sniperModels.length; }

  /** 返回 L0 允许用于原地升档的强模型 ID（仅当配置了与主模型不同的强模型时返回） */
  getEscalationModel(primaryModelId: string, laneIndex = 0): string | undefined {
    const lane = Math.max(0, Math.floor(laneIndex || 0));
    const cand = (this.sniperModels.length > 0 ? this.sniperModels[lane % this.sniperModels.length] : this.plannerModel)?.trim();
    return cand && cand !== primaryModelId.trim() ? cand : undefined;
  }

  /** 强白名单校验：仅允许经 L0 配置登记的强模型走 plannerBaseUrl/plannerApiKey，严禁 Worker 伪造模型名越权路由 */
  private isConfiguredStrongModel(modelId: string): boolean {
    const t = modelId.trim();
    return Boolean(t && (this.sniperModels.includes(t) || this.plannerModel === t || this.advisorModel === t));
  }

  /**
   * 确定性解析某角色 + 槽位实际将路由到的目标模型 ID（单一事实源，供 `task_session.ts` 派生 Worker 与本代理转发共用）：
   * 避免 Sniper / 异构 Lead 在 Pi 端按 `profile.model` 错配 `models.json` 思考协议与压缩窗口。
   */
  resolveModelForRole(
    role: LlmUsageRecord["role"],
    fallbackModelId: string,
    laneIndex = 0,
  ): string {
    const safeLane = Math.max(0, Math.floor(laneIndex || 0));
    if (role === "advisor" && this.advisorModel) return this.advisorModel;
    if (role === "sniper" && this.sniperModels.length > 0) {
      return this.sniperModels[safeLane % this.sniperModels.length];
    }
    if (role === "reasoner" && this.plannerModel) return this.plannerModel;
    return fallbackModelId;
  }

  getTotalUsage(): { prompt: number; cached: number; completion: number; requests: number } {
    return { ...this.totalUsage };
  }

  getHealth(): { retries: number; fallbacks: number; adaptiveMaxTokens?: AdaptiveMaxTokensSummary } {
    const adaptive = this.adaptiveTokens.getActiveSummary();
    return { ...this.llmHealth, ...(adaptive ? { adaptiveMaxTokens: adaptive } : {}) };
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

    const internalPath = urlPath.split("?")[0];
    if (internalPath === "/internal/pacing-and-sync" && req.method === "GET") {
      const payload = buildPacingAndSyncPayload(worker, urlPath, this.workerContextTokens.get(worker.workerId) ?? 0);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
      return;
    }

    if (urlPath === "/internal/compaction-state" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ state: worker.getCompactionState?.() ?? "" }));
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
      const visionAbort = new AbortController();
      const onClose = () => { if (!res.writableEnded) visionAbort.abort(); };
      res.once("close", onClose);
      const vr = await analyzeImageWithVisionChannel(this.visionConfig, {
        rawPath: String(body.path ?? ""), challengeDir: worker.challengeDir, baseDir: body.cwd || worker.challengeDir, prompt: body.prompt, signal: visionAbort.signal,
      }).finally(() => res.off("close", onClose));
      if (vr.usage) {
        this.totalUsage.prompt += vr.usage.prompt; this.totalUsage.cached += vr.usage.cached;
        this.totalUsage.completion += vr.usage.completion; this.totalUsage.requests += 1;
        const ch = this.usageByChallenge.get(worker.challengeCode) ?? { prompt: 0, cached: 0, completion: 0, requests: 0 };
        ch.prompt += vr.usage.prompt; ch.cached += vr.usage.cached; ch.completion += vr.usage.completion; ch.requests += 1;
        this.usageByChallenge.set(worker.challengeCode, ch);
      }
      try { fs.appendFileSync(worker.proxyLogPath, `${JSON.stringify(buildVisionUsageRecord(worker, vr))}\n`, "utf-8"); } catch { /* best-effort */ }
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: vr.ok, configured: true, model: vr.model, description: vr.description, error: vr.error }));
      }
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
    const v1Check = validateV1ForwardRequest(req.method, urlPath);
    if (!v1Check.ok) {
      res.writeHead(v1Check.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: v1Check.error }));
      return;
    }

    // 校验 Bearer Token：命中已注册 workerToken 时以令牌身份为准（杜绝伪造 x-fruit-worker-id 毒化他人水位）；
    // 开启 requireV1Auth 时拒绝未知/占位令牌
    const bearer = extractBearerToken(req);
    const authedWorker = bearer ? this.workersByToken.get(bearer) : undefined;
    const isInternalAuthed = bearer.length > 0 && bearer === this.internalLlmToken;
    if (this.requireV1Auth && !authedWorker && !isInternalAuthed) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized_llm_proxy_request" }));
      return;
    }

    const startTs = Date.now();
    const rawBody = await readRequestBody(req);
    if (res.destroyed || res.writableEnded) return;
    const workerId = authedWorker ? authedWorker.workerId : String(req.headers["x-fruit-worker-id"] ?? "unknown");
    const rawRole = String(req.headers["x-fruit-role"] ?? "executor") as LlmUsageRecord["role"];
    const isCompactionReq = req.headers["x-fruit-compaction"] === "1";
    let role = (isCompactionReq ? "conclude" : rawRole) as LlmUsageRecord["role"];
    const headerChallengeCode = authedWorker
      ? authedWorker.challengeCode
      : String(req.headers["x-fruit-challenge-code"] ?? "").trim();

    let bodyToSend = rawBody;
    let modelName = "unknown";
    let isStream = false;
    let declaredTools = new Map<string, DeclaredToolSchema>();

    // 必须基于原始 rawRole 判定强推理上游：Sniper 触发原生同会话 Compaction 时同样要走 plannerBaseUrl/plannerApiKey，绝不把强模型名错发给普通上游
    // Pass 2 异构 peer 的显式 modelOverride 优先于 role/sniper 路由（走普通上游，不切 planner 通道）。
    const explicitWorkerModel = authedWorker?.modelOverride?.trim();
    let isStrongRole = !explicitWorkerModel && (rawRole === "reasoner" || rawRole === "advisor" || rawRole === "sniper");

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
          explicitWorkerModel ||
          (rawRole === "advisor"
            ? this.advisorModel
            : rawRole === "sniper"
              ? sniperModelForLane
              : rawRole === "reasoner"
                ? this.plannerModel
                : undefined);
        if (overrideModel) {
          parsed.model = overrideModel;
          modelName = overrideModel;
          modified = true;
        } else if (!isStrongRole && rawRole === "executor" && this.isConfiguredStrongModel(modelName)) {
          // L0 受控原地升档（Pi RPC set_model）：严格校验模型属于 L0 白名单，自动切至强模型通道并记入 sniper 遥测
          isStrongRole = true;
          if (!isCompactionReq) role = "sniper";
        }
        if (sanitizeCrossFamilyHistoryForModel(parsed, modelName)) modified = true;
        if (isStream && !parsed.stream_options) {
          parsed.stream_options = { include_usage: true };
          modified = true;
        }

        const regWorker = authedWorker ?? Array.from(this.workersByToken.values()).find((w) => w.workerId === workerId);
        if (
          applyStickyMaskingForSession({
            parsed,
            workerId,
            role,
            modelName,
            isCompactionReq,
            explicitMaskWatermarkTokens: this.explicitMaskWatermarkTokens,
            contextResetTokens: regWorker?.contextResetTokens,
            workerContextTokens: this.workerContextTokens,
            workerMaskedCutIndex: this.workerMaskedCutIndex,
            workerLastMaskWatermark: this.workerLastMaskWatermark,
          })
        ) {
          modified = true;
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
      const failRecord = buildProxyFailureRecord({
        workerId: workerId !== "unknown" ? workerId : (logOwner.workerId ?? "control"),
        role,
        model: effModel,
        status,
        errText,
        totalMs: Date.now() - startTs,
        pass: logOwner.pass,
        retries: reqRetries,
        isFallback: isFb,
        guards: reqGuards,
      });
      try {
        fs.appendFileSync(logOwner.proxyLogPath, `${JSON.stringify(failRecord)}\n`);
      } catch { /* Ignore proxy log write error */ }
    };

    // 构建有序容灾目标链（故障转移仅允许在首字节前安全窗口发生）
    const targets = buildUpstreamTargets({
      activeBaseUrl,
      activeKeys,
      totalAttempts,
      fallbackBaseUrl: this.fallbackBaseUrl,
      fallbackApiKey: this.fallbackApiKey,
      fallbackModel: this.fallbackModel,
    });

    for (let tIdx = 0; tIdx < targets.length; tIdx++) {
      const target = targets[tIdx];
      const hasNextTarget = tIdx < targets.length - 1;
      const targetUrl = `${target.baseUrl}${target.baseUrl.endsWith("/v1") ? v1Check.canonicalPath.slice(3) : v1Check.canonicalPath}`;

      let targetBody = bodyToSend;
      let effectiveModel = modelName;
      if (target.isFallback) {
        this.llmHealth.fallbacks += 1;
      }
      const isJsonReq = Boolean(req.headers["content-type"]?.includes("application/json"));
      if (target.isFallback && target.overrideModel && isJsonReq) {
        try {
          const parsedFb = JSON.parse(bodyToSend.toString("utf-8")) as Record<string, unknown>;
          adaptChatPayloadForModel(parsedFb, target.overrideModel, modelName);
          parsedFb.model = target.overrideModel;
          effectiveModel = target.overrideModel;
          targetBody = Buffer.from(JSON.stringify(parsedFb));
        } catch {
          // Keep original body
        }
      }

      const adaptivePrep = this.adaptiveTokens.applyToTargetBody(targetBody, {
        baseUrl: target.baseUrl, model: effectiveModel,
        knownPromptTokens: isCompactionReq ? 0 : (this.workerContextTokens.get(workerId) ?? 0),
        isJson: isJsonReq, skipProactiveExpand: isCompactionReq || role === "conclude",
      });
      const coldPrep = prepareColdSummaryProxyBody(adaptivePrep.body, {
        isCompactionReq, isConcludeRole: role === "conclude", targetBaseUrl: target.baseUrl, isJson: isJsonReq,
      });
      targetBody = coldPrep.body;
      let sentMaxTokens = coldPrep.cappedMaxTokens ?? adaptivePrep.sentMaxTokens;
      const maxTokensField = adaptivePrep.field;
      let adaptiveClamps = 0;
      let timeoutRetries = 0;
      // 强推理角色（sniper/reasoner/advisor）首字节隐藏思考耗时更长，生产默认超时（>=60s）自动放宽至 240s 且首字节超时最多重试 1 次（防 4x 放大空耗 8 分钟）
      const effectiveHeadersTimeoutMs =
        isStrongRole && this.upstreamHeadersTimeoutMs >= 60_000
          ? Math.max(this.upstreamHeadersTimeoutMs, 240_000)
          : this.upstreamHeadersTimeoutMs;

      for (let attempt = 0; attempt < target.attempts; attempt++) {
        if (res.destroyed || res.writableEnded) return;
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
        let headersTimedOut = false;
        const headersTimer = setTimeout(() => {
          headersTimedOut = true;
          headersAbort.abort();
        }, effectiveHeadersTimeoutMs);
        headersTimer.unref();
        try {
          upstreamRes = await fetch(targetUrl, {
            method: "POST",
            headers: upstreamHeaders,
            body: new Uint8Array(targetBody),
            signal: headersAbort.signal,
          });
          clearTimeout(headersTimer);
        } catch (err) {
          clearTimeout(headersTimer);
          res.off("close", onClientClose);
          if (res.destroyed || res.writableEnded) return;
          lastStatus = 502;
          lastErrorText = JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
          const allowTimeoutRetry = !headersTimedOut || this.upstreamHeadersTimeoutMs < 60_000 || timeoutRetries < 1;
          if (headersTimedOut) timeoutRetries += 1;
          if (attempt < target.attempts - 1 && allowTimeoutRetry) {
            this.llmHealth.retries += 1;
            reqRetries += 1;
            const backoff = this.retryBackoffMs[Math.min(attempt, this.retryBackoffMs.length - 1)];
            await sleep(backoff);
            if (res.destroyed || res.writableEnded) return;
            continue;
          }
          break;
        }

        lastStatus = upstreamRes.status;
        // 上游返回 400/422 且明确指向 max_tokens/上下文越界时，学习真实硬顶并在代理层透明重发（零感知）
        if ((upstreamRes.status === 400 || upstreamRes.status === 422) && sentMaxTokens && maxTokensField && adaptiveClamps < 2) {
          const errBuf = await readBoundedResponseBuffer(upstreamRes, {
            maxBytes: MAX_ERROR_BODY_BYTES,
            timeoutMs: Math.min(15_000, this.streamIdleTimeoutMs),
            externalAbort: headersAbort,
          }).catch(() => Buffer.alloc(0));
          const errText = errBuf.toString("utf-8");
          res.off("close", onClientClose);
          if (res.destroyed || res.writableEnded) return;
          const clamped = this.adaptiveTokens.handleUpstreamClamp(
            target.baseUrl,
            effectiveModel,
            targetBody,
            maxTokensField,
            sentMaxTokens,
            errText,
          );
          if (clamped) {
            targetBody = clamped.body;
            sentMaxTokens = clamped.nextMaxTokens;
            adaptiveClamps += 1;
            reqGuards.add(`max_tokens_clamp:${clamped.nextMaxTokens}`);
            attempt -= 1;
            continue;
          }
          appendProxyFailureLog(upstreamRes.status, errText, effectiveModel, target.isFallback);
          res.writeHead(upstreamRes.status, {
            "Content-Type": upstreamRes.headers.get("content-type") ?? "application/json",
          });
          res.end(errBuf);
          return;
        }
        const isPermanentAuthOrQuota = upstreamRes.status === 401 || upstreamRes.status === 402;
        const retryable =
          isPermanentAuthOrQuota ||
          upstreamRes.status === 429 ||
          upstreamRes.status >= 500;
        if (retryable) {
          try {
            const errBuf = await readBoundedResponseBuffer(upstreamRes, {
              maxBytes: MAX_ERROR_BODY_BYTES,
              timeoutMs: Math.min(15_000, this.streamIdleTimeoutMs),
              externalAbort: headersAbort,
            });
            lastErrorText = errBuf.toString("utf-8");
          } catch (readErr) {
            lastErrorText = JSON.stringify({ error: readErr instanceof Error ? readErr.message : String(readErr) });
          } finally {
            res.off("close", onClientClose);
          }
          if (res.destroyed || res.writableEnded) return;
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
            if (res.destroyed || res.writableEnded) return;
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
        let capturedHasVisibleOutput = false;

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
          capturedHasVisibleOutput = sse.hasVisibleOutput;
          for (const g of sse.guards) reqGuards.add(g);

          if (sse.preFirstByteIdleTimeout || sse.preFirstByteEmptyStream) {
            const isIdle = sse.preFirstByteIdleTimeout;
            lastStatus = isIdle ? 504 : 502;
            lastErrorText = JSON.stringify({ error: isIdle ? "stream_idle_timeout_before_first_byte" : "empty_upstream_stream_before_first_byte" });
            if (target.keys === this.apiKeys) this.keyCursor = (keyIdx + 1) % this.apiKeys.length;
            if (attempt < target.attempts - 1) {
              this.llmHealth.retries += 1; reqRetries += 1;
              await sleep(this.retryBackoffMs[Math.min(attempt, this.retryBackoffMs.length - 1)]);
              if (res.destroyed || res.writableEnded) return;
              continue;
            }
            if (hasNextTarget) break;
            appendProxyFailureLog(lastStatus, lastErrorText, effectiveModel, target.isFallback);
            res.writeHead(lastStatus, { "Content-Type": "application/json" });
            res.end(lastErrorText);
            return;
          }
        } else {
          // 非流式响应必须先带超时读完并校验完整响应体，再写出 HTTP 状态头，杜绝中途报错往 200 响应吐脏数据
          let rawBuf: Buffer;
          try {
            rawBuf = await readBoundedResponseBuffer(upstreamRes, {
              maxBytes: MAX_PROXY_RESPONSE_BYTES,
              timeoutMs: Math.max(this.streamIdleTimeoutMs, 60_000),
              externalAbort: headersAbort,
            });
          } finally {
            res.off("close", onClientClose);
          }
          if (res.destroyed || res.writableEnded) return;
          ttftMs = Date.now() - startTs;
          const transformed = transformNonStreamingCompletion(rawBuf, declaredTools, extractUsageFromJson);
          capturedUsage = transformed.usage;
          capturedRawUsage = transformed.rawUsage;
          capturedFinishReason = transformed.finishReason;
          capturedHasVisibleOutput = transformed.hasVisibleOutput;
          for (const g of transformed.guards) reqGuards.add(g);
          res.writeHead(upstreamRes.status, responseHeaders);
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
            this.totalUsage.prompt += usageVals.prompt; this.totalUsage.cached += usageVals.cached;
            this.totalUsage.completion += usageVals.completion; this.totalUsage.requests += 1;
          }

          // 严格隔离「精确归属 Worker（exactWorker）」与「题目日志归属者（logOwner）」（参见 docs/postmortems/002）：
          // reasoner/advisor/sniper 等异步或会诊调用可计入题目总账（logOwner），
          // 但绝不允许污染其他正在运行 Explorer 的上下文水位或误触发 CTX-RESET！
          const { exactWorker, logOwner } = resolveLogOwner();

          const effectiveChallengeCode = headerChallengeCode || logOwner?.challengeCode;
          if (effectiveChallengeCode && capturedUsage) {
            const chUsage = this.usageByChallenge.get(effectiveChallengeCode) ?? { prompt: 0, cached: 0, completion: 0, requests: 0 };
            chUsage.prompt += usageVals.prompt; chUsage.cached += usageVals.cached;
            chUsage.completion += usageVals.completion; chUsage.requests += 1;
            this.usageByChallenge.set(effectiveChallengeCode, chUsage);
            if (this.usageByChallenge.size > 500) {
              const oldest = this.usageByChallenge.keys().next().value;
              if (oldest && oldest !== effectiveChallengeCode) this.usageByChallenge.delete(oldest);
            }
          }

          // 仅当有可见文本或工具调用被真实腰斩时才上浮上限；纯内部思考零输出耗尽（0 visible output）严禁上浮污染全局天花板
          if (upstreamRes.status === 200 && capturedFinishReason === "length" && sentMaxTokens && !isCompactionReq) {
            if (capturedHasVisibleOutput) {
              const bumpedCap = this.adaptiveTokens.recordLengthTruncation(target.baseUrl, effectiveModel, sentMaxTokens, usageVals.completion);
              if (bumpedCap) reqGuards.add(`max_tokens_bump:${bumpedCap}`);
            } else {
              reqGuards.add("length_zero_output_no_bump");
            }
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
            try {
              fs.appendFileSync(logOwner.proxyLogPath, `${JSON.stringify(logRecord)}\n`);
            } catch {
              // Ignore proxy log write error after response was sent
            }
          }

          // 仅当 Lead 所属挑战未被显式离槽且非同会话压缩子请求时更新内存上下文水位
          if (!isCompactionReq && capturedUsage && isLeadWorkerId(workerId) && (!effectiveChallengeCode || !this.unregisteredChallenges.has(effectiveChallengeCode))) {
            // 存储实时 prompt_tokens（非单调 Math.max），使掩码后的真实降幅与二次水位增长均准确可见
            if (usageVals.prompt > 0) {
              this.workerContextTokens.set(workerId, usageVals.prompt);
              const prevWm = this.workerLastMaskWatermark.get(workerId) ?? 0;
              if (prevWm > 0 && usageVals.prompt < prevWm) {
                this.workerLastMaskWatermark.set(workerId, usageVals.prompt);
              }
            }
            if (effectiveChallengeCode && !this.unregisteredChallenges.has(effectiveChallengeCode)) {
              const set = this.challengeLeadIds.get(effectiveChallengeCode) ?? new Set<string>();
              set.add(workerId);
              this.challengeLeadIds.set(effectiveChallengeCode, set);
            }
          }

          if (
            !isCompactionReq &&
            capturedUsage &&
            exactWorker &&
            this.workersByToken.has(exactWorker.workerToken) &&
            role !== "reasoner" &&
            role !== "advisor"
          ) {
            if (usageVals.prompt > 0) {
              this.workerContextTokens.set(exactWorker.workerId, usageVals.prompt);
              const prevWm = this.workerLastMaskWatermark.get(exactWorker.workerId) ?? 0;
              if (prevWm > 0 && usageVals.prompt < prevWm) {
                this.workerLastMaskWatermark.set(exactWorker.workerId, usageVals.prompt);
              }
            }
            const liveCtx = this.workerContextTokens.get(exactWorker.workerId) ?? usageVals.prompt;

            if (
              exactWorker.contextResetTokens > 0 &&
              liveCtx >= exactWorker.contextResetTokens &&
              !this.contextThresholdFired.has(exactWorker.workerId)
            ) {
              this.contextThresholdFired.add(exactWorker.workerId);
              exactWorker.onContextThreshold?.(exactWorker.workerId, liveCtx);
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
