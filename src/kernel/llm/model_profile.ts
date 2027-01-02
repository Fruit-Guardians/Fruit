/**
 * 模型推理能力与 OpenAI-Compatible 协议画像（ADR-0020）：
 *
 * 为什么独立成模块？
 * - 此前 `pi_runner.ts` 将 `reasoning`、`thinkingFormat` 与默认 `--thinking` 全部硬编码为 `isDeepSeek`，
 *   导致运行 Qwen4/QwQ、GPT-5/Codex/o3、GLM-5、Kimi、Claude 4、Gemini 2.5+/3+ 或自定义思考模型时，
 *   Pi 的 `models.json` 落盘 `reasoning: false`，静默关闭深度思考并可能丢失多轮 `reasoning_content` 回传。
 * - 本模块统一按「显式环境变量覆写 > 通用推理模型族特征 > 保守中性默认」解析 `reasoning`、`compat` 与 `--thinking`，
 *   同时完整保留对非思考模型（如 `qwen3-coder`、`gpt-4o`）的零污染兼容，并让 `pi_runner.ts` 保持精简（< 900 行）。
 */
import fs from "node:fs";
import path from "node:path";
import { resolvePiCompactionSettings } from "../runtime/compaction_policy.js";
import {
  resolveEffectiveContextResetTokens,
  resolveEffectiveContextWindow,
  resolveEffectiveMaxTokens,
} from "./proxy_helpers.js";
import type { LlmUsageRecord } from "../core/types.js";

export type PiThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type PiThinkingFormat =
  | "deepseek"
  | "qwen"
  | "qwen-chat-template"
  | "openai"
  | "openrouter"
  | "zai"
  | "together"
  | "string-thinking";

const VALID_THINKING_LEVELS = new Set<string>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const VALID_THINKING_FORMATS = new Set<string>([
  "deepseek",
  "qwen",
  "qwen-chat-template",
  "openai",
  "openrouter",
  "zai",
  "together",
  "string-thinking",
]);

export interface ModelCompatConfig {
  thinkingFormat?: PiThinkingFormat;
  maxTokensField?: "max_tokens" | "max_completion_tokens";
  requiresReasoningContentOnAssistantMessages?: boolean;
  supportsReasoningEffort?: boolean;
  supportsDeveloperRole: false;
  supportsStore: false;
  supportsMidConvoSystemMessages: false;
}

export interface ModelReasoningProfile {
  reasoning: boolean;
  defaultThinkingLevel?: PiThinkingLevel;
  compat: ModelCompatConfig;
}

function parseOptionalBool(raw?: string): boolean | undefined {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "true" || v === "1" || v === "yes") return true;
  if (v === "false" || v === "0" || v === "no") return false;
  return undefined;
}

function detectFamilyReasoningProfile(modelId: string): ModelReasoningProfile {
  const m = modelId.trim().toLowerCase();
  const baseCompat = {
    maxTokensField: "max_tokens" as const,
    requiresReasoningContentOnAssistantMessages: false,
    supportsReasoningEffort: false,
    supportsDeveloperRole: false as const,
    supportsStore: false as const,
    supportsMidConvoSystemMessages: false as const,
  };

  if (m.includes("deepseek")) {
    return {
      reasoning: true,
      defaultThinkingLevel: "high",
      compat: {
        ...baseCompat,
        thinkingFormat: "deepseek",
        requiresReasoningContentOnAssistantMessages: true,
        supportsReasoningEffort: false,
      },
    };
  }

  // Qwen 推理系列（qwen4 / qwq / qwen3 通用思考 / *-thinking），显式排除非思考的 coder/instruct 变体
  const isNonThinkingQwenVariant = /\bqwen[\w.-]*(?:coder|instruct)\b/.test(m);
  if (
    !isNonThinkingQwenVariant &&
    (/\bqwq\b|\bqwen4\b|qwen4[-_.]|\bqwen3(?:\.\d+)?[-_.](?!coder|instruct)|qwen[\w.-]*(?:thinking|reason)/.test(m))
  ) {
    return {
      reasoning: true,
      defaultThinkingLevel: "high",
      compat: {
        ...baseCompat,
        thinkingFormat: "qwen",
        requiresReasoningContentOnAssistantMessages: true,
        supportsReasoningEffort: true,
      },
    };
  }

  // Zhipu GLM-4.5+ / GLM-5 思考系列
  if (/(?:^|[-_/])glm[-_]?(?:4\.[5-9]|5)(?:\b|[-_.])/.test(m)) {
    return {
      reasoning: true,
      defaultThinkingLevel: "high",
      compat: {
        ...baseCompat,
        thinkingFormat: "zai",
        requiresReasoningContentOnAssistantMessages: true,
        supportsReasoningEffort: true,
      },
    };
  }

  // Kimi / Moonshot 思考系列
  if (/kimi[-_.]?k2|kimi[\w.-]*thinking/.test(m)) {
    return {
      reasoning: true,
      defaultThinkingLevel: "high",
      compat: {
        ...baseCompat,
        thinkingFormat: "openai",
        requiresReasoningContentOnAssistantMessages: true,
        supportsReasoningEffort: true,
      },
    };
  }

  // OpenAI 推理系（o1/o3/o4、gpt-5/6、codex）：强制使用 max_completion_tokens 且绝不向 assistant 历史注入 reasoning_content
  if (/(?:^|[/-])(?:o1|o3|o4)(?:\b|[-_.])|gpt[-_.]?[56]|codex/.test(m)) {
    return {
      reasoning: true,
      defaultThinkingLevel: "high",
      compat: {
        ...baseCompat,
        thinkingFormat: "openai",
        maxTokensField: "max_completion_tokens",
        requiresReasoningContentOnAssistantMessages: false,
        supportsReasoningEffort: true,
      },
    };
  }

  // Claude 3.7+/4+、Gemini 2.5+/3+/4+ 与显式 thinking/reasoner 命名模型
  if (
    /claude-(?:3[.-]7|4|sonnet-4|opus-4)|gemini-(?:2\.5|3|4)|(?:^|[-_/])(?:thinking|reasoner)(?:\b|[-_.])/.test(m)
  ) {
    return {
      reasoning: true,
      defaultThinkingLevel: "high",
      compat: {
        ...baseCompat,
        thinkingFormat: "openai",
        requiresReasoningContentOnAssistantMessages: false,
        supportsReasoningEffort: true,
      },
    };
  }

  return { reasoning: false, compat: baseCompat };
}

/**
 * 解析模型推理能力与 Pi `compat` 协议画像：
 * 优先级：`FRUIT_MODEL_REASONING` / `FRUIT_THINKING_FORMAT` / `FRUIT_THINKING_LEVEL` 显式配置 > 通用模型族检测 > 中性默认。
 */
export function resolveModelReasoningProfile(
  modelId: string,
  env: NodeJS.ProcessEnv = process.env,
): ModelReasoningProfile {
  const detected = detectFamilyReasoningProfile(modelId);
  const explicitReasoning = parseOptionalBool(env.FRUIT_MODEL_REASONING);
  const rawFormat = (env.FRUIT_THINKING_FORMAT ?? "").trim().toLowerCase();
  const explicitFormat = VALID_THINKING_FORMATS.has(rawFormat) ? (rawFormat as PiThinkingFormat) : undefined;
  const rawLevel = (env.FRUIT_THINKING_LEVEL ?? "").trim().toLowerCase();
  const explicitNonOffLevel = VALID_THINKING_LEVELS.has(rawLevel) && rawLevel !== "off";

  const baseCompat = {
    maxTokensField: "max_tokens" as const,
    requiresReasoningContentOnAssistantMessages: false,
    supportsReasoningEffort: false,
    supportsDeveloperRole: false as const,
    supportsStore: false as const,
    supportsMidConvoSystemMessages: false as const,
  };

  if (explicitReasoning === false) {
    return { reasoning: false, compat: baseCompat };
  }

  const reasoning = explicitReasoning === true || explicitNonOffLevel || Boolean(explicitFormat) || detected.reasoning;
  if (!reasoning) {
    return { reasoning: false, compat: baseCompat };
  }

  const compat: ModelCompatConfig = { ...detected.compat };
  if (explicitFormat) {
    compat.thinkingFormat = explicitFormat;
    compat.requiresReasoningContentOnAssistantMessages =
      explicitFormat === "deepseek" || explicitFormat === "qwen" || explicitFormat === "zai";
    compat.supportsReasoningEffort = explicitFormat !== "deepseek" && explicitFormat !== "qwen-chat-template";
  } else if (!detected.reasoning) {
    // 未知/自定义模型通过环境变量显式开启推理时，默认采用标准 OpenAI `reasoning_effort`
    compat.thinkingFormat = "openai";
    compat.supportsReasoningEffort = true;
  }

  return {
    reasoning: true,
    defaultThinkingLevel: detected.defaultThinkingLevel ?? "high",
    compat,
  };
}

/**
 * 解析 Pi Worker 的推理深度参数（`--thinking`）：
 * 优先显式入参，其次读取 `FRUIT_THINKING_LEVEL` 环境变量，最后按通用推理模型族画像决定默认值；
 * 全会话含温热 Conclude 阶段保持一致以保护 KV-Cache 前缀命中。
 */
export function resolveThinkingLevel(
  modelId: string,
  explicit?: PiThinkingLevel,
  envValue: string | undefined = process.env.FRUIT_THINKING_LEVEL,
  env: NodeJS.ProcessEnv = process.env,
): PiThinkingLevel | undefined {
  if (explicit && VALID_THINKING_LEVELS.has(explicit)) return explicit;
  const normalizedEnv = (envValue ?? "").trim().toLowerCase();
  if (normalizedEnv && VALID_THINKING_LEVELS.has(normalizedEnv)) {
    return normalizedEnv as PiThinkingLevel;
  }
  const effectiveEnv = envValue !== undefined ? { ...env, FRUIT_THINKING_LEVEL: envValue } : env;
  return resolveModelReasoningProfile(modelId, effectiveEnv).defaultThinkingLevel;
}

/**
 * 首字节前跨家族 Fallback 切换请求体适配：
 * 当主模型（如 deepseek / qwen）切入不同协议族的备用模型（如 gpt-5 / non-thinking）时，
 * 清理原模型专属的思考参数字段（如 `thinking`、`enable_thinking`、`chat_template_kwargs`），
 * 防止备用上游因不认识原模型私有思考字段直接返回 HTTP 400。
 */
export function adaptChatPayloadForModel(
  parsed: Record<string, unknown>,
  targetModelId: string,
  sourceModelId?: string,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  const target = resolveModelReasoningProfile(targetModelId, env);
  const source = sourceModelId ? resolveModelReasoningProfile(sourceModelId, env) : undefined;
  const sameFamily =
    source !== undefined &&
    source.reasoning === target.reasoning &&
    source.compat.thinkingFormat === target.compat.thinkingFormat &&
    source.compat.maxTokensField === target.compat.maxTokensField &&
    source.compat.requiresReasoningContentOnAssistantMessages === target.compat.requiresReasoningContentOnAssistantMessages;
  if (sameFamily) return parsed;

  // 跨模型族故障转移时同步适配 max_tokens <-> max_completion_tokens 字段并清理不兼容的历史 reasoning_content
  const wantField = target.compat.maxTokensField ?? "max_tokens";
  if (wantField === "max_completion_tokens" && parsed.max_tokens !== undefined) {
    if (parsed.max_completion_tokens === undefined) parsed.max_completion_tokens = parsed.max_tokens;
    delete parsed.max_tokens;
  } else if (wantField === "max_tokens" && parsed.max_completion_tokens !== undefined) {
    if (parsed.max_tokens === undefined) parsed.max_tokens = parsed.max_completion_tokens;
    delete parsed.max_completion_tokens;
  }
  if (!target.compat.requiresReasoningContentOnAssistantMessages && Array.isArray(parsed.messages)) {
    for (const m of parsed.messages) {
      if (m && typeof m === "object" && (m as Record<string, unknown>).role === "assistant") {
        delete (m as Record<string, unknown>).reasoning_content;
      }
    }
  }

  const hadThinking =
    parsed.thinking !== undefined ||
    parsed.enable_thinking !== undefined ||
    parsed.reasoning_effort !== undefined ||
    parsed.reasoning !== undefined ||
    parsed.chat_template_kwargs !== undefined ||
    parsed.chat_template_args !== undefined;

  delete parsed.thinking;
  delete parsed.enable_thinking;
  delete parsed.reasoning_effort;
  delete parsed.reasoning;
  delete parsed.chat_template_kwargs;
  delete parsed.chat_template_args;

  if (!target.reasoning || !hadThinking) return parsed;

  const level = resolveThinkingLevel(targetModelId, undefined, undefined, env) ?? "high";
  if (level === "off") return parsed;

  switch (target.compat.thinkingFormat) {
    case "deepseek":
      parsed.thinking = { type: "enabled" };
      break;
    case "qwen":
      parsed.enable_thinking = true;
      parsed.reasoning_effort = level;
      break;
    case "qwen-chat-template":
      parsed.chat_template_kwargs = { enable_thinking: true, preserve_thinking: true };
      break;
    case "zai":
      parsed.thinking = { type: "enabled", clear_thinking: false };
      parsed.reasoning_effort = level;
      break;
    case "openrouter":
      parsed.reasoning = { effort: level };
      break;
    case "together":
      parsed.reasoning = { enabled: true };
      parsed.reasoning_effort = level;
      break;
    case "string-thinking":
      parsed.thinking = level;
      break;
    default:
      if (target.compat.supportsReasoningEffort) {
        parsed.reasoning_effort = level;
      }
      break;
  }
  return parsed;
}

/**
 * 跨模型族原地切换（Pi RPC `set_model`）历史消息兼容清洗：
 * 当会话从支持多轮 `reasoning_content` 的模型（如 DeepSeek/Qwen）切到不支持该字段的模型（如 GPT-5/Claude）时，
 * 在代理出口剥离历史 assistant 消息上的 `reasoning_content`，杜绝上游 HTTP 400 协议错。
 */
export function sanitizeCrossFamilyHistoryForModel(
  parsed: Record<string, unknown>,
  targetModelId: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!Array.isArray(parsed.messages)) return false;
  const prof = resolveModelReasoningProfile(targetModelId, env);
  if (prof.compat.requiresReasoningContentOnAssistantMessages) return false;
  let modified = false;
  for (const m of parsed.messages) {
    if (m && typeof m === "object" && (m as Record<string, unknown>).role === "assistant" && "reasoning_content" in m) {
      delete (m as Record<string, unknown>).reasoning_content;
      modified = true;
    }
  }
  return modified;
}

/**
 * 冷总结请求（`fallbackConclude` 等 `c=0` 无缓存单次 JSON 抽取）的通用低/无思考与有界输出参数构造：
 * - 不写死单模型特判，严格依据 `resolveModelReasoningProfile` 生成对应协议字段；
 * - 显式限制输出上限（默认 `4096`），杜绝推理模型在冷提取时开高思考耗时 120s 超时。
 */
export function buildColdSummaryRequestParams(
  modelId: string,
  maxOutputTokens = 4096,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  const prof = resolveModelReasoningProfile(modelId, env);
  const maxField = prof.compat.maxTokensField ?? "max_tokens";
  const params: Record<string, unknown> = { [maxField]: maxOutputTokens };
  if (!prof.reasoning) return params;
  switch (prof.compat.thinkingFormat) {
    case "deepseek":
    case "zai":
      params.thinking = { type: "disabled" };
      break;
    case "qwen":
      params.enable_thinking = false;
      break;
    case "qwen-chat-template":
      params.chat_template_kwargs = { enable_thinking: false };
      break;
    case "openrouter":
      params.reasoning = { effort: "none" };
      break;
    case "together":
      params.reasoning = { enabled: false };
      break;
    case "string-thinking":
      params.thinking = "off";
      break;
    default:
      // OpenAI o1/o3/gpt-5 / Anthropic / Gemini 兼容端点普遍接受 `low`（而 `none` 在 o3/o4 上可能报 400）
      if (prof.compat.supportsReasoningEffort) {
        params.reasoning_effort = "low";
      }
      break;
  }
  return params;
}

const COMPACTION_MAX_OUTPUT_TOKENS = 8_192;
const DASHSCOPE_CLOUD_HOST_RE = /(?:^|\.)(?:dashscope(?:-intl)?\.aliyuncs\.com|qwencloudapi\.com)$/i;

function isDashScopeCloudBaseUrl(baseUrl: string): boolean {
  try {
    return DASHSCOPE_CLOUD_HOST_RE.test(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

/**
 * 冷辅助摘要请求（Pi 原生 Compaction 与 `fallbackConclude`）的代理层协议对齐：
 * 1. 对 `x-fruit-compaction: 1` 请求施加有界输出封顶（<= 6144 tokens），防止 `adaptive_tokens` 将冷摘要上限放宽到 32k–64k；
 * 2. 当调用方（含 Pi 1.12 原生 `compact()`）已显式声明 `enable_thinking: false` 且目标不是阿里云 DashScope 云端时，
 *    同步镜像 `chat_template_kwargs.enable_thinking = false`，确保标准自托管 OpenAI-compatible 引擎（vLLM/SGLang）真正落实关闭思考。
 */
export function prepareColdSummaryProxyBody(
  rawBody: Buffer,
  opts: { isCompactionReq: boolean; isConcludeRole: boolean; targetBaseUrl: string; isJson: boolean },
): { body: Buffer; cappedMaxTokens?: number } {
  if (!opts.isJson || (!opts.isCompactionReq && !opts.isConcludeRole) || rawBody.length === 0) {
    return { body: rawBody };
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawBody.toString("utf-8")) as Record<string, unknown>;
  } catch {
    return { body: rawBody };
  }
  let changed = false;
  let cappedMaxTokens: number | undefined;
  if (opts.isCompactionReq) {
    for (const field of ["max_tokens", "max_completion_tokens"] as const) {
      const val = parsed[field];
      if (typeof val === "number" && Number.isFinite(val) && val > COMPACTION_MAX_OUTPUT_TOKENS) {
        parsed[field] = COMPACTION_MAX_OUTPUT_TOKENS;
        cappedMaxTokens = COMPACTION_MAX_OUTPUT_TOKENS;
        changed = true;
      }
    }
  }
  if (parsed.enable_thinking === false && !isDashScopeCloudBaseUrl(opts.targetBaseUrl)) {
    const existing =
      parsed.chat_template_kwargs && typeof parsed.chat_template_kwargs === "object"
        ? (parsed.chat_template_kwargs as Record<string, unknown>)
        : {};
    if (existing.enable_thinking !== false) {
      parsed.chat_template_kwargs = { ...existing, enable_thinking: false };
      changed = true;
    }
  }
  return changed ? { body: Buffer.from(JSON.stringify(parsed)), cappedMaxTokens } : { body: rawBody };
}

/**
 * 为单个 Worker 生成隔离的 `models.json` 与 `settings.json`：
 * - `baseUrl` 强指向 L0 本地 127.0.0.1 代理，`apiKey` 仅为会话绑定令牌或占位符 `local-proxy`；
 * - 按 `resolveModelReasoningProfile` 为所有推理模型族正确声明 `reasoning` 与 `compat`（不再硬编码 `isDeepSeek`）；
 * - 同步写入隔离 `settings.json` 启用 Pi 原生同会话压缩（ADR-0014）。
 */
export function writeIsolatedModelsJson(
  agentDir: string,
  proxyPort: number,
  modelId: string,
  workerId: string,
  role: LlmUsageRecord["role"],
  laneIndex?: number,
  proxyAuthToken?: string,
  targetCompactTokens?: number,
  extraModelIds?: string[],
): void {
  fs.mkdirSync(agentDir, { recursive: true });
  const envModelVision = (process.env.FRUIT_MODEL_VISION ?? "").trim().toLowerCase();
  const supportsImageInput = envModelVision === "true" || envModelVision === "1";

  const buildModelEntry = (id: string) => {
    const p = resolveModelReasoningProfile(id, process.env);
    const cw = resolveEffectiveContextWindow(id, process.env);
    const mt = resolveEffectiveMaxTokens(cw, process.env);
    return {
      id,
      name: `Model (${id})`,
      contextWindow: cw,
      maxTokens: mt,
      input: supportsImageInput ? ["text", "image"] : ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: p.reasoning,
      compat: p.compat,
    };
  };

  const uniqueIds = [modelId];
  for (const extra of extraModelIds ?? []) {
    const trimmed = extra?.trim();
    if (trimmed && !uniqueIds.includes(trimmed)) uniqueIds.push(trimmed);
  }
  const primaryEntry = buildModelEntry(modelId);
  const modelsList = [primaryEntry, ...uniqueIds.slice(1).map((id) => buildModelEntry(id))];

  const modelsConfig = {
    providers: {
      // 中性 provider 名称（配合显式 compat 字段），彻底消除 Pi `detectCompat(provider==="deepseek")` 对 OpenAI/Claude/Gemini 的强行覆盖
      "fruit-proxy": {
        baseUrl: `http://127.0.0.1:${proxyPort}/v1`,
        api: "openai-completions",
        apiKey: proxyAuthToken || "local-proxy",
        headers: {
          "x-fruit-worker-id": workerId,
          "x-fruit-role": role,
          ...(laneIndex !== undefined ? { "x-fruit-lane-index": String(laneIndex) } : {}),
        },
        models: modelsList,
      },
    },
  };
  fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify(modelsConfig, null, 2), {
    mode: 0o600,
  });

  // 同步写入隔离 settings.json 启用 Pi 原生同会话压缩（阈值与 keepRecentTokens 随物理窗口单调收敛，取代半空中 abort 硬杀）
  const effectiveTarget = resolveEffectiveContextResetTokens(
    targetCompactTokens ?? 650_000,
    modelId,
    process.env,
  );
  const compaction = resolvePiCompactionSettings({
    contextWindow: primaryEntry.contextWindow,
    maxTokens: primaryEntry.maxTokens,
    targetCompactTokens: effectiveTarget,
  });
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ compaction }, null, 2), {
    mode: 0o600,
  });
}
