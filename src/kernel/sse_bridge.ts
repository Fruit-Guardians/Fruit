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
  preFirstByteIdleTimeout: boolean;
}

/**
 * Forwards an upstream SSE completion stream to the local Pi client while enforcing:
 * - Deferred response headers so keepalive-only stalls before first real delta can safely fail over
 * - Keepalive-aware stream inactivity timeout (SSE comments never reset idle timer)
 * - Streaming ReasoningLoopGuard & RunawayToolInputGuard circuit breakers
 * - Buffered tool-call schema self-healing and leaked DSML / Qwen <tool_call> recovery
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
        // SSE keepalive comments MUST NOT reset the inactivity timer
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
    return { ttftMs, usage: capturedUsage, rawUsage: capturedRawUsage, preFirstByteIdleTimeout: true };
  }

  if (streamIdleTimedOut && wroteHead && !emittedDone) {
    emitGuardStop("upstream stream stalled without real output — aborted");
  } else if (!abortedByGuard && !emittedDone && bufferedToolCalls.size > 0 && !toolCallsFlushed) {
    flushBufferedToolCalls();
  }
  if (!res.writableEnded) res.end();

  return { ttftMs, usage: capturedUsage, rawUsage: capturedRawUsage, preFirstByteIdleTimeout: false };
}

/**
 * Heals native tool calls or recovers leaked DSML/Qwen tool calls on a non-streaming JSON completion.
 */
export function transformNonStreamingCompletion(
  rawBuf: Buffer,
  declaredTools: Map<string, DeclaredToolSchema>,
  extractUsage: (obj: Record<string, unknown>) => CapturedUsage | null,
): { body: Buffer; usage: CapturedUsage | null; rawUsage: Record<string, unknown> | null } {
  let usage: CapturedUsage | null = null;
  let rawUsage: Record<string, unknown> | null = null;
  try {
    const obj = JSON.parse(rawBuf.toString("utf-8")) as Record<string, unknown>;
    usage = extractUsage(obj);
    if (obj.usage && typeof obj.usage === "object") {
      rawUsage = obj.usage as Record<string, unknown>;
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
            mutated = true;
          }
        }
      }
      if (mutated) {
        return { body: Buffer.from(JSON.stringify(obj)), usage, rawUsage };
      }
    }
  } catch {
    // Non-JSON body
  }
  return { body: rawBuf, usage, rawUsage };
}
