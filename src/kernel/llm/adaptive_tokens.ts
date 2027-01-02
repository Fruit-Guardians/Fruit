/**
 * L0 代理层 `max_tokens` 双向自适应控制器（Self-Healing Ceiling）：
 *
 * 为什么不做死常数，而做双向自适应？
 * - `max_tokens` 是单轮输出天花板而非消耗目标；对普通 300-token 回复设高上限不增加任何开销，
 *   但对深度思考型模型（Qwen4 / DeepSeek / GPT-5 / Claude 等），过小的固定上限（如 16k）会在推理末段把工具调用腰斩；
 * - 不同上游网关 / 自建 vLLM 的真实 `max_tokens` 硬顶与 `--max-model-len` 各不相同，手工逐个调参难以维护。
 * - 本控制器按 `(upstreamBaseUrl, model)` 维度自动完成四件事：
 *   1. 推理模型起步自动放宽至安全档（32k，受物理窗口 25% 保护），显式 `FRUIT_MAX_TOKENS` 始终拥有最高优先级；
 *   2. 按已观测上下文与剩余窗口动态夹紧 `max_tokens`，杜绝长对话尾声 `prompt + max_tokens` 撞 400；
 *   3. 遇 `finish_reason="length"` 真实撞顶时按阶梯自动上浮（最高 64k，不突破已学习的服务端硬顶）；
 *   4. 遇上游 HTTP 400/422 报 `max_tokens` 越界或 `max_model_len` 溢出时，自动解析真实上限并缓存，原地透明重发本次请求。
 */
import { resolveModelReasoningProfile } from "./model_profile.js";
import { MIN_MAX_OUTPUT_TOKENS, resolveEffectiveContextWindow } from "./proxy_helpers.js";

/** 自动上浮的安全上限（64k）；避免失控放大，真死循环仍由 ReasoningLoopGuard 确定性熔断 */
export const MAX_ADAPTIVE_OUTPUT_TOKENS = 65_536;
/** 推理模型在未显式配置 FRUIT_MAX_TOKENS 时的宽松初始天花板（32k） */
export const DEFAULT_REASONING_INITIAL_MAX_TOKENS = 32_768;
/** 仅当调用方请求的 max_tokens >= 4096 时才参与自动放宽，避免误改短探针/分类请求 */
export const MIN_PROACTIVE_ADAPT_REQUEST = 4_096;
/** 按剩余上下文窗口夹紧时保留的安全余量，兼容不同 tokenizer 计费偏差 */
export const CONTEXT_REMAINING_SAFETY_MARGIN = 2_048;

export type MaxTokensField = "max_tokens" | "max_completion_tokens";

export interface AdaptiveMaxTokensSummary {
  current: number;
  adjusted?: "up" | "down";
}

export interface ParsedMaxTokensError {
  kind: "context_overflow" | "max_tokens_cap" | "generic_halve";
  suggestedMaxTokens: number;
  hardCap?: number;
  maxContext?: number;
  promptTokens?: number;
}

interface ModelTokenCeilingState {
  hardMaxOutput?: number;
  learnedContextWindow?: number;
  escalatedMaxOutput?: number;
  lastSent?: number;
  lastAdjustment?: "up" | "down";
}

const MAX_TRACKED_MODELS = 128;

/** 从上游 HTTP 400/422 报错文本中确定性识别 `max_tokens` / 上下文窗口越界，返回安全降档建议 */
export function parseUpstreamMaxTokensError(
  errText: string,
  sentMaxTokens: number,
): ParsedMaxTokensError | null {
  if (!errText || !Number.isFinite(sentMaxTokens) || sentMaxTokens <= MIN_MAX_OUTPUT_TOKENS) {
    return null;
  }
  const text = errText.replace(/\s+/g, " ");

  // 1. vLLM / OpenAI / 各类兼容网关的上下文总长度溢出报错（同步学习真实 max_model_len）
  const ctxPatterns: Array<{ re: RegExp; ctxIdx: number; promptIdx: number }> = [
    // "maximum context length is 131072 tokens. However, you requested 140000 tokens (120000 in the messages, 20000 in the completion)"
    {
      re: /maximum context length is\s+(\d{4,7})\s+tokens?.*?\((\d{1,7})\s+in the messages/i,
      ctxIdx: 1,
      promptIdx: 2,
    },
    // "maximum context length is 65536 tokens. However, your messages resulted in 50000 tokens"
    {
      re: /maximum context length is\s+(\d{4,7})\s+tokens?.*?messages resulted in\s+(\d{1,7})\s+tokens?/i,
      ctxIdx: 1,
      promptIdx: 2,
    },
    // "input_tokens (50000) + max_tokens (32768) exceeds context limit (65536)" / "50000 + 32768 > 65536"
    {
      re: /(\d{3,7})\s*\+\s*\d{3,7}\s*(?:>|exceeds?)\s*(?:the\s+)?(?:model'?s?\s+)?(?:maximum\s+)?(?:context\s+(?:length|limit|window)\s*(?:of\s*)?)?(\d{4,7})/i,
      ctxIdx: 2,
      promptIdx: 1,
    },
    // "max_tokens is too large: ... context length is 65536 ... prompt has 50000 tokens"
    {
      re: /(?:context|model)[_\s-]*(?:length|len|limit|window)\s*(?:is|:|=)\s*(\d{4,7}).*?(?:prompt|input|messages?)\s*(?:has|had|length|tokens?)?\s*(?:is|:|=|\()?\s*(\d{3,7})/i,
      ctxIdx: 1,
      promptIdx: 2,
    },
  ];
  for (const pat of ctxPatterns) {
    const m = pat.re.exec(text);
    if (!m) continue;
    const maxContext = Number(m[pat.ctxIdx]);
    const promptTokens = Number(m[pat.promptIdx]);
    if (
      Number.isFinite(maxContext) &&
      Number.isFinite(promptTokens) &&
      maxContext >= 4096 &&
      promptTokens > 0 &&
      promptTokens < maxContext
    ) {
      const available = maxContext - promptTokens - 512;
      if (available < MIN_MAX_OUTPUT_TOKENS) {
        // 提示词本身已撑爆窗口，调小 max_tokens 也无法挽救，不作无效重试
        return null;
      }
      const suggested = Math.min(sentMaxTokens - 1, available);
      if (suggested >= MIN_MAX_OUTPUT_TOKENS) {
        return {
          kind: "context_overflow",
          suggestedMaxTokens: suggested,
          maxContext,
          promptTokens,
        };
      }
    }
  }

  // 2. 显式针对 max_tokens / max_completion_tokens / max_output_tokens 的数值上限报错
  const mentionsMaxTokens =
    /\b(?:max_tokens|max_completion_tokens|max_output_tokens|output[_\s]tokens)\b/i.test(text);
  if (!mentionsMaxTokens) return null;

  // 排除「下限过小」类错误（如 `max_tokens must be greater than thinking.budget_tokens (16384)`），绝不可反向砍半或锁死全局上限
  if (/\b(?:greater than|at least|minimum|too small|budget_tokens|thinking\.budget)\b/i.test(text)) {
    return null;
  }
  // 若报错语境关联当前请求的 prompt/context/input/remaining，仅可作单次退避，绝不可固化成跨题目的全局静态 hardCap
  // 注意：绝不匹配单数 `message`（几乎所有 OpenAI JSON 报错都含 `"error":{"message":"..."}` 键！）
  const mentionsRequestContext = /\b(?:context|prompt|input[_\s]tokens?|in the messages|your messages|remaining)\b/i.test(text);

  const capRegexes = [
    // DeepSeek / DashScope: "Valid range of max_tokens is [1, 8192]"
    /\[\s*\d+\s*,\s*(\d{3,7})\s*\]/g,
    // "between 1 and 16384"
    /\bbetween\s+\d+\s+and\s+(\d{3,7})\b/gi,
    // "must be <= 16384" / "cannot exceed 32768" / "maximum allowed is 8192" / "at most 16384"
    /(?:<=|less than or equal to|at most|must not exceed|cannot exceed|must be no more than|exceeds?(?: the)?(?: maximum| limit| allowed)?(?: of)?|maximum(?: allowed| supported)?(?: value)?(?: is|:)?)\s*(\d{3,7})\b/gi,
  ];
  let bestCap: number | null = null;
  for (const re of capRegexes) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const candidate = Number(m[1]);
      if (
        Number.isFinite(candidate) &&
        candidate >= MIN_MAX_OUTPUT_TOKENS &&
        candidate < sentMaxTokens
      ) {
        bestCap = bestCap === null ? candidate : Math.min(bestCap, candidate);
      }
    }
  }
  if (bestCap !== null) {
    return {
      kind: mentionsRequestContext ? "context_overflow" : "max_tokens_cap",
      ...(mentionsRequestContext ? {} : { hardCap: bestCap }),
      suggestedMaxTokens: bestCap,
    };
  }

  // 3. 通用 max_tokens 超限提示但未给出具体上限数字：仅作本次请求折半退避，绝不永久锁死全局 hardMaxOutput
  if (/\b(?:too large|exceed|exceeds|exceeded|maximum|limit|range|invalid|must be)\b/i.test(text)) {
    const halved = Math.max(MIN_MAX_OUTPUT_TOKENS, Math.floor(sentMaxTokens / 2));
    if (halved < sentMaxTokens) {
      return {
        kind: "generic_halve",
        suggestedMaxTokens: halved,
      };
    }
  }

  return null;
}

/** 估算请求体纯文本 token 下界：剥离 `data:image/...;base64,...` 大块图片字节并按固定视觉开销估算，避免视觉会话被压死到 max_tokens=1024 */
function estimateBodyPromptTokens(rawBody: Buffer, parsed: Record<string, unknown>): number {
  const rawStr = rawBody.toString("utf-8");
  if (!rawStr.includes("data:image/")) {
    return Math.floor(rawBody.byteLength / 5);
  }
  let imageCount = 0;
  let imageDataBytes = 0;
  const msgs = Array.isArray(parsed.messages) ? parsed.messages : [];
  for (const m of msgs) {
    const content = (m as { content?: unknown })?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      const imgUrl = (part as { type?: string; image_url?: { url?: string } })?.image_url?.url;
      if (typeof imgUrl === "string" && imgUrl.startsWith("data:image/")) {
        imageCount += 1;
        imageDataBytes += imgUrl.length;
      }
    }
  }
  const textBytes = Math.max(0, rawBody.byteLength - imageDataBytes);
  return Math.floor(textBytes / 5) + imageCount * 1_500;
}

export class AdaptiveMaxTokensController {
  private readonly states = new Map<string, ModelTokenCeilingState>();
  private activeKey: string | null = null;

  private makeKey(baseUrl: string, model: string): string {
    return `${baseUrl.trim().replace(/\/+$/, "").toLowerCase()}::${model.trim().toLowerCase()}`;
  }

  private getOrCreateState(baseUrl: string, model: string): { key: string; state: ModelTokenCeilingState } {
    const key = this.makeKey(baseUrl, model);
    let state = this.states.get(key);
    if (!state) {
      if (this.states.size >= MAX_TRACKED_MODELS) {
        const oldest = this.states.keys().next().value;
        if (oldest) this.states.delete(oldest);
      }
      state = {};
      this.states.set(key, state);
    }
    return { key, state };
  }

  private hasExplicitMaxTokensEnv(env: NodeJS.ProcessEnv): boolean {
    const raw = Number(env.FRUIT_MAX_TOKENS ?? "");
    return Number.isFinite(raw) && raw >= MIN_MAX_OUTPUT_TOKENS;
  }

  /**
   * 转发前弹性调整目标请求体中的 `max_tokens` / `max_completion_tokens`：
   * - 仅在请求本身携带该字段时生效（尊重刻意省略的请求）；
   * - 自动兼顾推理模型起步放宽、历史 `length` 截断上浮、历史 400 硬顶记忆与剩余上下文安全夹紧。
   */
  applyToTargetBody(
    rawBody: Buffer,
    opts: {
      baseUrl: string;
      model: string;
      knownPromptTokens?: number;
      isJson: boolean;
      /** 冷摘要/兜底总结调用显式传入紧凑上限时跳过自动放宽，仍严格遵守硬顶与剩余窗口夹紧 */
      skipProactiveExpand?: boolean;
      env?: NodeJS.ProcessEnv;
    },
  ): {
    body: Buffer;
    sentMaxTokens?: number;
    field?: MaxTokensField;
    adjusted: boolean;
  } {
    if (!opts.isJson || rawBody.length === 0) {
      return { body: rawBody, adjusted: false };
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawBody.toString("utf-8")) as Record<string, unknown>;
    } catch {
      return { body: rawBody, adjusted: false };
    }

    const field: MaxTokensField | undefined =
      typeof parsed.max_completion_tokens === "number" && Number.isFinite(parsed.max_completion_tokens)
        ? "max_completion_tokens"
        : typeof parsed.max_tokens === "number" && Number.isFinite(parsed.max_tokens)
          ? "max_tokens"
          : undefined;
    if (!field) {
      return { body: rawBody, adjusted: false };
    }

    const requested = Math.floor(Number(parsed[field]));
    if (requested < MIN_MAX_OUTPUT_TOKENS) {
      return { body: rawBody, sentMaxTokens: requested, field, adjusted: false };
    }

    const env = opts.env ?? process.env;
    const { key, state } = this.getOrCreateState(opts.baseUrl, opts.model);
    const effectiveWindow = state.learnedContextWindow ?? resolveEffectiveContextWindow(opts.model, env);
    const explicitLocked = this.hasExplicitMaxTokensEnv(env);

    let desired = requested;
    if (!opts.skipProactiveExpand && !explicitLocked && requested >= MIN_PROACTIVE_ADAPT_REQUEST) {
      const reasoning = resolveModelReasoningProfile(opts.model, env).reasoning;
      if (reasoning) {
        const reasoningBase = Math.min(
          DEFAULT_REASONING_INITIAL_MAX_TOKENS,
          Math.max(MIN_MAX_OUTPUT_TOKENS, Math.floor(effectiveWindow * 0.25)),
        );
        desired = Math.max(desired, reasoningBase);
      }
      if (state.escalatedMaxOutput !== undefined) {
        desired = Math.max(desired, state.escalatedMaxOutput);
      }
      desired = Math.min(desired, MAX_ADAPTIVE_OUTPUT_TOKENS);
    }

    // 永远严守从该上游学习到的硬上限（无论是否显式配置 FRUIT_MAX_TOKENS）
    if (state.hardMaxOutput !== undefined) {
      desired = Math.min(desired, state.hardMaxOutput);
    }

    // 动态剩余窗口夹紧：结合上轮实测 prompt_tokens 与剔除 base64 图片后的文本字节估算，防长对话尾声撞 400
    const knownPrompt = Math.max(0, Math.floor(opts.knownPromptTokens ?? 0));
    const conservativeByteEst = estimateBodyPromptTokens(rawBody, parsed);
    const approxPrompt = Math.max(knownPrompt, conservativeByteEst);
    if (effectiveWindow > 0 && approxPrompt + desired + CONTEXT_REMAINING_SAFETY_MARGIN > effectiveWindow) {
      const remaining = effectiveWindow - approxPrompt - CONTEXT_REMAINING_SAFETY_MARGIN;
      // 若剩余空间已跌破最低可用输出下限（说明 prompt 本身逼近窗口顶），不再静默压死到 1024 掩盖溢出，交由上游 400 触发 Pi 原生 overflow Compaction
      if (remaining >= MIN_MAX_OUTPUT_TOKENS) {
        desired = Math.min(desired, remaining);
      }
    }

    desired = Math.max(MIN_MAX_OUTPUT_TOKENS, Math.floor(desired));
    state.lastSent = desired;
    this.activeKey = key;

    if (desired === requested) {
      return { body: rawBody, sentMaxTokens: requested, field, adjusted: false };
    }
    parsed[field] = desired;
    return {
      body: Buffer.from(JSON.stringify(parsed)),
      sentMaxTokens: desired,
      field,
      adjusted: true,
    };
  }

  /**
   * 当上游返回 HTTP 400/422 且命中 `max_tokens`/上下文长度越界时：
   * 学习真实上限并重写请求体，供代理层原地透明重试（对 Worker 零感知）。
   */
  handleUpstreamClamp(
    baseUrl: string,
    model: string,
    currentBody: Buffer,
    field: MaxTokensField,
    sentMaxTokens: number,
    errText: string,
  ): { body: Buffer; nextMaxTokens: number; reason: ParsedMaxTokensError["kind"] } | null {
    const parsedErr = parseUpstreamMaxTokensError(errText, sentMaxTokens);
    if (!parsedErr) return null;

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(currentBody.toString("utf-8")) as Record<string, unknown>;
    } catch {
      return null;
    }

    const { key, state } = this.getOrCreateState(baseUrl, model);
    if (parsedErr.maxContext !== undefined) {
      state.learnedContextWindow =
        state.learnedContextWindow !== undefined
          ? Math.min(state.learnedContextWindow, parsedErr.maxContext)
          : parsedErr.maxContext;
    }
    if (parsedErr.hardCap !== undefined) {
      state.hardMaxOutput =
        state.hardMaxOutput !== undefined
          ? Math.min(state.hardMaxOutput, parsedErr.hardCap)
          : parsedErr.hardCap;
      if (state.escalatedMaxOutput !== undefined && state.escalatedMaxOutput > state.hardMaxOutput) {
        state.escalatedMaxOutput = state.hardMaxOutput;
      }
    }
    state.lastSent = parsedErr.suggestedMaxTokens;
    state.lastAdjustment = "down";
    this.activeKey = key;

    payload[field] = parsedErr.suggestedMaxTokens;
    return {
      body: Buffer.from(JSON.stringify(payload)),
      nextMaxTokens: parsedErr.suggestedMaxTokens,
      reason: parsedErr.kind,
    };
  }

  /**
   * 当上游正常返回 HTTP 200 但 `finish_reason="length"`（且输出确实触顶）时：
   * 为后续轮次按 1.5x（4096 对齐）阶梯抬升上限，避免同类难题反复在思考末段被腰斩。
   */
  recordLengthTruncation(
    baseUrl: string,
    model: string,
    sentMaxTokens: number,
    completionTokens: number,
    env: NodeJS.ProcessEnv = process.env,
  ): number | undefined {
    if (this.hasExplicitMaxTokensEnv(env)) return undefined;
    if (!Number.isFinite(sentMaxTokens) || sentMaxTokens < MIN_PROACTIVE_ADAPT_REQUEST) return undefined;
    if (completionTokens > 0 && completionTokens < Math.floor(sentMaxTokens * 0.8)) return undefined;

    const { key, state } = this.getOrCreateState(baseUrl, model);
    const effectiveWindow = state.learnedContextWindow ?? resolveEffectiveContextWindow(model, env);
    const windowMaxOut = Math.max(MIN_MAX_OUTPUT_TOKENS, Math.floor(effectiveWindow * 0.4));
    const upperBound = Math.min(
      MAX_ADAPTIVE_OUTPUT_TOKENS,
      windowMaxOut,
      state.hardMaxOutput ?? MAX_ADAPTIVE_OUTPUT_TOKENS,
    );
    if (sentMaxTokens >= upperBound) return undefined;

    const bumped = Math.min(upperBound, Math.ceil((sentMaxTokens * 1.5) / 4096) * 4096);
    if (bumped <= sentMaxTokens) return undefined;

    state.escalatedMaxOutput = Math.max(state.escalatedMaxOutput ?? 0, bumped);
    state.lastSent = state.escalatedMaxOutput;
    state.lastAdjustment = "up";
    this.activeKey = key;
    return state.escalatedMaxOutput;
  }

  /** 返回某 `(baseUrl, model)` 已学习到的真实上下文窗口（若发生过上下文溢出学习），供外层观测与对齐 */
  getLearnedContextWindow(baseUrl: string, model: string): number | undefined {
    return this.states.get(this.makeKey(baseUrl, model))?.learnedContextWindow;
  }

  /** 返回最近活跃模型的自适应上限摘要，供终端状态栏轻量展示 */
  getActiveSummary(): AdaptiveMaxTokensSummary | undefined {
    if (!this.activeKey) return undefined;
    const state = this.states.get(this.activeKey);
    if (!state?.lastSent) return undefined;
    return {
      current: state.lastSent,
      ...(state.lastAdjustment ? { adjusted: state.lastAdjustment } : {}),
    };
  }
}
