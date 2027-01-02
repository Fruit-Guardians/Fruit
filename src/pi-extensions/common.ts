/**
 * Pi 透明扩展公共辅助层：
 * - 读取 L0 写入 `.control/<workerId>.json` 的隔离配置文件（含 `workerToken`、`proxyPort`、禁区与目录路径）；
 * - 封装带 `x-fruit-worker-token` 鉴权与默认超时（`.unref()` + `clearTimeout` 零泄漏）的本地 `/internal/*` IPC 调用；
 * - 提供统一的 `tool_result` 文本提取/无损替换（保留 `image` 等非文本块，防止原生多模态图片被下游扩展抹掉）
 *   以及 L0 可信尾部边界切分（单一事实源，供 `output-and-pacing` / `doom-loop-breaker` / `env-and-scope-guard` 共用）。
 */
import type { ToolResultEventResult } from "@earendil-works/pi-coding-agent";
import type { WorkerConfigFile } from "../kernel/core/types.js";
export { loadWorkerConfig } from "../kernel/runtime/worker_config.js";

const DEFAULT_INTERNAL_TIMEOUT_MS = 10_000;

export type ToolResultContent = NonNullable<ToolResultEventResult["content"]>;

/** L0 控制面与可信扩展追加到 `tool_result` 尾部的受信任块起点（绝不可被裁剪或裹入 `<untrusted_tool_output>`） */
export const TRUSTED_L0_FOOTER_RE =
  /\n\n(?=\[(?:Budget:|TEAM SYNC|FLAG |BG JOB|EXACT-LOOP BREAKER|DOOM-LOOP|PACING HINT|ENV HINT|SYSTEM\]|Hint\]))/;

/** 将 `tool_result` 文本拆分为「外部工具正文 + 尾部 L0 可信通知块」 */
export function splitTrustedL0Footer(text: string): { body: string; footer: string } {
  const m = TRUSTED_L0_FOOTER_RE.exec(text);
  if (!m || m.index < 0) return { body: text, footer: "" };
  return { body: text.slice(0, m.index), footer: text.slice(m.index) };
}

export async function callInternal<T = Record<string, unknown>>(
  cfg: WorkerConfigFile,
  endpoint: string,
  method: "GET" | "POST",
  body?: unknown,
  timeoutMs = DEFAULT_INTERNAL_TIMEOUT_MS,
): Promise<T | null> {
  const ac = new AbortController();
  const effectiveTimeout = Math.max(500, timeoutMs);
  const timer = setTimeout(() => ac.abort(new Error(`internal IPC timeout after ${effectiveTimeout}ms`)), effectiveTimeout);
  timer.unref();
  try {
    const res = await fetch(`http://127.0.0.1:${cfg.proxyPort}${endpoint}`, {
      method,
      headers: {
        "x-fruit-worker-token": cfg.workerToken,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ac.signal,
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function extractTextContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (c): c is { type: "text"; text: string } =>
        typeof c === "object" &&
        c !== null &&
        (c as Record<string, unknown>).type === "text" &&
        typeof (c as Record<string, unknown>).text === "string",
    )
    .map((c) => c.text)
    .join("\n");
}

/** 替换 `tool_result` 的文本内容并无损保留 `image` 等非文本块，防止原生视觉模型读图时图像块被后续扩展丢弃 */
export function replaceTextInContent(content: unknown, newText: string): ToolResultContent {
  const nonTextBlocks = Array.isArray(content)
    ? (content.filter(
        (c) => typeof c === "object" && c !== null && (c as Record<string, unknown>).type !== "text",
      ) as ToolResultContent)
    : [];
  return [{ type: "text", text: newText }, ...nonTextBlocks];
}

/** 向 `tool_result` 文本尾部追加可信通知并保留所有非文本块 */
export function appendTextToContent(content: unknown, suffix: string, separator = "\n\n"): ToolResultContent {
  const text = extractTextContent(content);
  const merged = text ? `${text}${separator}${suffix}` : suffix;
  return replaceTextInContent(content, merged);
}
