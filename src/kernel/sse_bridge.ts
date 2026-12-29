import type http from "node:http";
import {
  extractLeakedToolCalls,
  healToolCall,
  ReasoningLoopGuard,
  RunawayToolInputGuard,
  type DeclaredToolSchema,
  type ReasoningLoopGuardOptions,
  type RunawayToolInputOptions,
} from "./stream_guards.js";

export interface CapturedUsage {
  prompt: number;
  cached: number;
  completion: number;
}

export interface SseForwardOptions {
  upstreamRes: Response;
  res: http.ServerResponse;
  responseHeaders: Record<string, string>;
  startTs: number;
  effectiveModel: string;
  declaredTools: Map<string, DeclaredToolSchema>;
  headersAbort: AbortController;
  onClientClose: () => void;
  streamIdleTimeoutMs: number;
  reasoningLoopOptions?: ReasoningLoopGuardOptions;
  runawayToolInputOptions?: RunawayToolInputOptions;
  extractUsage: (obj: Record<string, unknown>) => CapturedUsage | null;
}

export interface SseForwardResult {
  ttftMs: number;
  usage: CapturedUsage | null;
  rawUsage: Record<string, unknown> | null;
  /** 上游原始或护栏触发的终止原因（如 stop / length / tool_calls / guard_abort / empty_upstream_stream / incomplete_stream） */
  finishReason: string | null;
  preFirstByteIdleTimeout: boolean;
  /** 上游返回 200 SSE 但未输出任何有效分片/usage/finish_reason 即提前断开（且尚未向客户端写出响应头），可由 L0 无损重试 */
  preFirstByteEmptyStream: boolean;
  guards: string[];
}

/**
 * 将上游 SSE 流式补全安全转发给本地 Pi 客户端，同时执行四道确定性护栏：
 * 1. 延迟写出 HTTP 响应头（直到首个真实模型分片到达），保证首字节前假死仍可无损切备用 Key / Fallback 上游；
 * 2. 区分 Keepalive 心跳与真内容的流中静默超时（`: keepalive` 注释绝不重置计时器）；
 * 3. 流式实时检测思考复读（ReasoningLoopGuard）与工具参数脱缰（RunawayToolInputGuard）；
 * 4. 缓冲 `tool_calls` 参数分片做 Schema 驱动自愈，并在纯文本收尾时兜底还原泄漏的 DSML / Qwen `<tool_call>`。
 */
export async function forwardSseStream(opts: SseForwardOptions): Promise<SseForwardResult> {
  const {
    upstreamRes,
    res,
    responseHeaders,
    startTs,
    effectiveModel,
    declaredTools,
    headersAbort,
    onClientClose,
    streamIdleTimeoutMs,
    reasoningLoopOptions,
    runawayToolInputOptions,
    extractUsage,
  } = opts;

  const reader = upstreamRes.body!.getReader();
  const decoder = new TextDecoder();
  let sseBuffer = "";
  let wroteHead = false;
  let streamIdleTimedOut = false;
  let idleTimer: NodeJS.Timeout | null = null;
  let ttftMs = 0;
  let capturedUsage: CapturedUsage | null = null;
  let capturedRawUsage: Record<string, unknown> | null = null;
  let capturedFinishReason: string | null = null;

  const chunkTemplate = {
    id: `chatcmpl-fruit-${Date.now()}`,
    model: effectiveModel,
    created: Math.floor(Date.now() / 1000),
  };
  const bufferedToolCalls = new Map<number, { id: string; name: string; arguments: string }>();
  let toolCallsFlushed = false;
  let sawNativeToolCalls = false;
  let accumReasoning = "";
  let accumContent = "";
  let emittedDone = false;
  const triggeredGuards = new Set<string>();
  const reasoningGuard = new ReasoningLoopGuard(reasoningLoopOptions);
  const runawayGuard = new RunawayToolInputGuard(runawayToolInputOptions);

  const ensureHead = (): void => {
    if (!wroteHead && !res.writableEnded) {
      wroteHead = true;
      res.writeHead(upstreamRes.status, responseHeaders);
    }
  };

  const writeSseJson = (obj: Record<string, unknown>): void => {
    if (res.destroyed || res.writableEnded) return;
    ensureHead();
    res.write(`data: ${JSON.stringify(obj)}\n\n`);
  };

  const emitGuardStop = (message: string): void => {
    writeSseJson({
      id: chunkTemplate.id,
      object: "chat.completion.chunk",
      created: chunkTemplate.created,
      model: chunkTemplate.model,
      choices: [{ index: 0, delta: { content: `\n\n[Fruit Guard: ${message}]` }, finish_reason: null }],
    });
    writeSseJson({
      id: chunkTemplate.id,
      object: "chat.completion.chunk",
      created: chunkTemplate.created,
      model: chunkTemplate.model,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    });
    if (!res.destroyed && !res.writableEnded) {
      res.write("data: [DONE]\n\n");
      emittedDone = true;
    }
  };

  const emitToolCallsFrame = (
    calls: Array<{ index: number; id: string; name: string; arguments: string }>,
  ): void => {
    if (calls.length === 0) return;
    writeSseJson({
      id: chunkTemplate.id,
      object: "chat.completion.chunk",
      created: chunkTemplate.created,
      model: chunkTemplate.model,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: calls.map((c) => ({
              index: c.index,
              id: c.id,
              type: "function",
              function: { name: c.name, arguments: c.arguments },
            })),
          },
          finish_reason: null,
        },
      ],
    });
  };

  const flushBufferedToolCalls = (): void => {
    if (toolCallsFlushed || bufferedToolCalls.size === 0) return;
    toolCallsFlushed = true;
    const ordered = Array.from(bufferedToolCalls.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([idx, tc]) => {
        const healed = healToolCall(tc.name, tc.arguments, declaredTools);
        if (healed.repaired) triggeredGuards.add("tool_healed");
        return {
          index: idx,
          id: tc.id || `call_fruit_${Date.now()}_${idx}`,
          name: healed.name,
          arguments: healed.arguments,
        };
      });
    emitToolCallsFrame(ordered);
  };

  const clearIdleTimer = (): void => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const armIdleTimer = (): void => {
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      streamIdleTimedOut = true;
      headersAbort.abort();
      void reader.cancel().catch(() => undefined);
    }, streamIdleTimeoutMs);
    idleTimer.unref();
  };

  armIdleTimer();
  let abortedByGuard = false;
  try {
    while (true) {
      if (res.destroyed || res.writableEnded) {
        await reader.cancel().catch(() => undefined);
        break;
      }
      const { done, value } = await reader.read();
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });
      const lines = sseBuffer.split("\n");
      sseBuffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        // SSE keepalive 注释行（如 `: keepalive`）绝不能重置流中静默计时器
        if (trimmed.startsWith(":")) {
          if (wroteHead && !res.destroyed && !res.writableEnded) {
            res.write(`${trimmed}\n\n`);
          }
          continue;
        }
        if (!trimmed.startsWith("data:")) continue;
        const dataStr = trimmed.slice(5).trim();
        if (!dataStr) continue;
        if (dataStr === "[DONE]") {
          flushBufferedToolCalls();
          ensureHead();
          if (!res.destroyed && !res.writableEnded) {
            res.write("data: [DONE]\n\n");
            emittedDone = true;
          }
          continue;
        }

        let chunk: Record<string, unknown>;
        try {
          chunk = JSON.parse(dataStr) as Record<string, unknown>;
        } catch {
          armIdleTimer();
          if (ttftMs === 0) ttftMs = Date.now() - startTs;
          ensureHead();
          if (!res.destroyed && !res.writableEnded) res.write(`data: ${dataStr}\n\n`);
          continue;
        }

        if (typeof chunk.id === "string") chunkTemplate.id = chunk.id;
        if (typeof chunk.model === "string") chunkTemplate.model = chunk.model;
        if (typeof chunk.created === "number") chunkTemplate.created = chunk.created;

        const u = extractUsage(chunk);
        if (u && (u.prompt > 0 || u.completion > 0)) {
          armIdleTimer();
          capturedUsage = u;
          if (chunk.usage && typeof chunk.usage === "object") {
            capturedRawUsage = chunk.usage as Record<string, unknown>;
          }
        }

        const choices = Array.isArray(chunk.choices) ? (chunk.choices as Array<Record<string, unknown>>) : [];
        const choice = choices[0];
        if (!choice) {
          if (u) writeSseJson(chunk);
          continue;
        }

        const delta =
          choice.delta && typeof choice.delta === "object"
            ? (choice.delta as Record<string, unknown>)
            : {};
        const finishReason = typeof choice.finish_reason === "string" ? choice.finish_reason : null;

        const rDelta =
          typeof delta.reasoning_content === "string"
            ? delta.reasoning_content
            : typeof delta.reasoning === "string"
              ? delta.reasoning
              : "";
        if (rDelta.length > 0) {
          armIdleTimer();
          if (ttftMs === 0) ttftMs = Date.now() - startTs;
          accumReasoning += rDelta;
          if (reasoningGuard.push(rDelta)) {
            triggeredGuards.add("reasoning_loop_abort");
            capturedFinishReason = "guard_abort";
            abortedByGuard = true;
            clearIdleTimer();
            headersAbort.abort();
            void reader.cancel().catch(() => undefined);
            emitGuardStop("reasoning loop detected — stopped repeating passage");
            break;
          }
        }

        const cDelta = typeof delta.content === "string" ? delta.content : "";
        if (cDelta.length > 0) {
          armIdleTimer();
          if (ttftMs === 0) ttftMs = Date.now() - startTs;
          accumContent += cDelta;
        }

        let strippedToolCalls = false;
        if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
          armIdleTimer();
          if (ttftMs === 0) ttftMs = Date.now() - startTs;
          sawNativeToolCalls = true;
          strippedToolCalls = true;
          for (const rawTc of delta.tool_calls as Array<Record<string, unknown>>) {
            const tcIdx = typeof rawTc.index === "number" ? rawTc.index : 0;
            const existing = bufferedToolCalls.get(tcIdx) ?? { id: "", name: "", arguments: "" };
            if (typeof rawTc.id === "string" && rawTc.id) existing.id = rawTc.id;
            const fn = rawTc.function as Record<string, unknown> | undefined;
            if (fn && typeof fn.name === "string") existing.name += fn.name;
            if (fn && typeof fn.arguments === "string") {
              existing.arguments += fn.arguments;
              const repeatedUnit = runawayGuard.push(tcIdx, fn.arguments);
              if (repeatedUnit) {
                triggeredGuards.add("runaway_tool_input_abort");
                capturedFinishReason = "guard_abort";
                abortedByGuard = true;
                bufferedToolCalls.clear();
                clearIdleTimer();
                headersAbort.abort();
                void reader.cancel().catch(() => undefined);
                const shown = JSON.stringify(
                  repeatedUnit.length > 40 ? `${repeatedUnit.slice(0, 40)}…` : repeatedUnit,
                );
                emitGuardStop(
                  `runaway ${existing.name || "tool"} call arguments degenerated into ${shown} repeated — call stopped before running; rewrite concisely`,
                );
                break;
              }
            }
            bufferedToolCalls.set(tcIdx, existing);
          }
          if (abortedByGuard) break;
        }

        if (finishReason !== null) {
          // 保留上游原始 finish_reason，即使后续触发 leaked_tool_recovered 也不抹掉真实的 length/stop 信号
          capturedFinishReason = finishReason;
          armIdleTimer();
          if (ttftMs === 0) ttftMs = Date.now() - startTs;
          if (strippedToolCalls) {
            const { tool_calls: _drop, ...restDelta } = delta;
            if (Object.keys(restDelta).length > 0) {
              writeSseJson({
                ...chunk,
                choices: [{ ...choice, delta: restDelta, finish_reason: null }],
              });
            }
          }
          if (bufferedToolCalls.size > 0 && !toolCallsFlushed) {
            flushBufferedToolCalls();
            writeSseJson({
              ...chunk,
              choices: [{ ...choice, delta: {}, finish_reason: finishReason }],
            });
          } else if (
            !sawNativeToolCalls &&
            declaredTools.size > 0 &&
            (finishReason === "stop" || finishReason === "length")
          ) {
            const recovered = extractLeakedToolCalls(accumReasoning, accumContent, declaredTools);
            if (recovered.calls.length > 0) {
              triggeredGuards.add("leaked_tool_recovered");
              if (!strippedToolCalls && Object.keys(delta).length > 0) {
                writeSseJson({
                  ...chunk,
                  choices: [{ ...choice, delta, finish_reason: null }],
                });
              }
              emitToolCallsFrame(
                recovered.calls.map((c, idx) => ({
                  index: idx,
                  id: `call_fruit_rec_${Date.now()}_${idx}`,
                  name: c.name,
                  arguments: c.arguments,
                })),
              );
              writeSseJson({
                ...chunk,
                choices: [{ ...choice, delta: {}, finish_reason: "tool_calls" }],
              });
            } else {
              writeSseJson(chunk);
            }
          } else if (strippedToolCalls) {
            writeSseJson({
              ...chunk,
              choices: [{ ...choice, delta: {}, finish_reason: finishReason }],
            });
          } else {
            writeSseJson(chunk);
          }
          continue;
        }

        if (strippedToolCalls) {
          const { tool_calls: _drop, ...restDelta } = delta;
          if (Object.keys(restDelta).length > 0) {
            writeSseJson({
              ...chunk,
              choices: [{ ...choice, delta: restDelta }],
            });
          }
          continue;
        }

        const hasMeaningfulDelta =
          cDelta.length > 0 || rDelta.length > 0 || typeof delta.role === "string" || u !== null;
        if (!hasMeaningfulDelta && !wroteHead) continue;
        if (ttftMs === 0 && hasMeaningfulDelta) ttftMs = Date.now() - startTs;
        writeSseJson(chunk);
      }
      if (abortedByGuard) break;
    }
  } catch {
    // Stream aborted by client disconnect or idle timeout
  } finally {
    clearIdleTimer();
    res.off("close", onClientClose);
  }

  if (streamIdleTimedOut && !wroteHead && !res.destroyed && !res.writableEnded) {
    triggeredGuards.add("stream_idle_timeout");
    return {
      ttftMs,
      usage: capturedUsage,
      rawUsage: capturedRawUsage,
      finishReason: "stream_idle_timeout",
      preFirstByteIdleTimeout: true,
      preFirstByteEmptyStream: false,
      guards: Array.from(triggeredGuards),
    };
  }

  // 上游 200 SSE 未写出任何响应头与有效内容就提前断流：不向客户端吐 0 字节 200，交由 L0 在首字节前窗口无损重试/切换
  if (
    !wroteHead &&
    !abortedByGuard &&
    !streamIdleTimedOut &&
    !capturedFinishReason &&
    !capturedUsage &&
    !emittedDone &&
    !res.destroyed &&
    !res.writableEnded
  ) {
    triggeredGuards.add("empty_upstream_stream");
    return {
      ttftMs,
      usage: capturedUsage,
      rawUsage: capturedRawUsage,
      finishReason: "empty_upstream_stream",
      preFirstByteIdleTimeout: false,
      preFirstByteEmptyStream: true,
      guards: Array.from(triggeredGuards),
    };
  }

  if (streamIdleTimedOut && wroteHead && !emittedDone) {
    triggeredGuards.add("stream_idle_timeout");
    capturedFinishReason = "stream_idle_timeout";
    emitGuardStop("upstream stream stalled without real output — aborted");
  } else if (!abortedByGuard && !emittedDone && bufferedToolCalls.size > 0 && !toolCallsFlushed) {
    flushBufferedToolCalls();
  }
  // 流中已写出部分响应头/分片但上游异常断开未发送 finish_reason：补齐护栏与终止原因，确保 llm_proxy.jsonl 如实留痕
  if (wroteHead && !abortedByGuard && !streamIdleTimedOut && !capturedFinishReason) {
    triggeredGuards.add("incomplete_stream");
    capturedFinishReason = "incomplete_stream";
  }
  if (!res.writableEnded) res.end();

  return {
    ttftMs,
    usage: capturedUsage,
    rawUsage: capturedRawUsage,
    finishReason: capturedFinishReason,
    preFirstByteIdleTimeout: false,
    preFirstByteEmptyStream: false,
    guards: Array.from(triggeredGuards),
  };
}

/**
 * 对非流式 JSON 补全响应执行确定性工具调用自愈，或在模型把工具调用漏进纯文本时还原为标准 `tool_calls`。
 */
export function transformNonStreamingCompletion(
  rawBuf: Buffer,
  declaredTools: Map<string, DeclaredToolSchema>,
  extractUsage: (obj: Record<string, unknown>) => CapturedUsage | null,
): {
  body: Buffer;
  usage: CapturedUsage | null;
  rawUsage: Record<string, unknown> | null;
  finishReason: string | null;
  guards: string[];
} {
  let usage: CapturedUsage | null = null;
  let rawUsage: Record<string, unknown> | null = null;
  let finishReason: string | null = null;
  const triggeredGuards = new Set<string>();
  try {
    const obj = JSON.parse(rawBuf.toString("utf-8")) as Record<string, unknown>;
    usage = extractUsage(obj);
    if (obj.usage && typeof obj.usage === "object") {
      rawUsage = obj.usage as Record<string, unknown>;
    }
    if (Array.isArray(obj.choices) && obj.choices.length > 0) {
      const firstChoice = obj.choices[0] as Record<string, unknown>;
      if (typeof firstChoice?.finish_reason === "string") {
        finishReason = firstChoice.finish_reason;
      }
    }
    if (declaredTools.size > 0 && Array.isArray(obj.choices) && obj.choices.length > 0) {
      const choice = obj.choices[0] as Record<string, unknown>;
      const msg = choice?.message as Record<string, unknown> | undefined;
      let mutated = false;
      if (msg && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        for (const rawTc of msg.tool_calls as Array<Record<string, unknown>>) {
          const fn = rawTc.function as Record<string, unknown> | undefined;
          if (fn && typeof fn.name === "string" && typeof fn.arguments === "string") {
            const healed = healToolCall(fn.name, fn.arguments, declaredTools);
            if (healed.repaired) {
              fn.name = healed.name;
              fn.arguments = healed.arguments;
              triggeredGuards.add("tool_healed");
              mutated = true;
            }
          }
        }
      } else if (msg) {
        const reasoning =
          typeof msg.reasoning_content === "string"
            ? msg.reasoning_content
            : typeof msg.reasoning === "string"
              ? msg.reasoning
              : "";
        const content = typeof msg.content === "string" ? msg.content : "";
        if (reasoning || content) {
          const recovered = extractLeakedToolCalls(reasoning, content, declaredTools);
          if (recovered.calls.length > 0) {
            msg.tool_calls = recovered.calls.map((c, idx) => ({
              id: `call_fruit_rec_${Date.now()}_${idx}`,
              type: "function",
              function: { name: c.name, arguments: c.arguments },
            }));
            msg.content = recovered.cleanedContent || null;
            if (typeof msg.reasoning_content === "string") {
              msg.reasoning_content = recovered.cleanedReasoning;
            }
            choice.finish_reason = "tool_calls";
            triggeredGuards.add("leaked_tool_recovered");
            mutated = true;
          }
        }
      }
      if (mutated) {
        return {
          body: Buffer.from(JSON.stringify(obj)),
          usage,
          rawUsage,
          finishReason,
          guards: Array.from(triggeredGuards),
        };
      }
    }
  } catch {
    // Non-JSON body
  }
  return { body: rawBuf, usage, rawUsage, finishReason, guards: Array.from(triggeredGuards) };
}
