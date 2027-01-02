import crypto from "node:crypto";
import { isToolCallEventType, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  appendTextToContent,
  callInternal,
  extractTextContent,
  loadWorkerConfig,
  splitTrustedL0Footer,
} from "./common.js";

/** 对完整规范化命令计算 SHA-256 摘要，消除长路径前缀截断碰撞 */
function hashCommand(raw: string): string {
  const normalized = raw.replace(/\s+/g, " ").trim();
  return crypto.createHash("sha256").update(normalized).digest("hex");
}

/** 剥离动态 L0 尾部并归一化递增归档步骤号（step_0001 -> step_N），防止 >16KB 逐字死循环因归档文件名递增而漏检 */
function hashOutput(text: string): string {
  const body = splitTrustedL0Footer(text)
    .body
    .replace(/\bstep_\d+(_[a-zA-Z0-9_-]+\.log)\b/g, "step_N$1")
    .trim();
  return crypto.createHash("sha256").update(body).digest("hex");
}

export type DoomLoopAction =
  | { action: "none" }
  | { action: "steer"; reason: "exact_loop"; notice: string }
  | { action: "abort"; reason: "exact_loop" };

/**
 * 纯物理逐字死循环熔断器（执行链第 3 环）：
 * - 零机械认知裁决：不再用正则猜测 403/报错/是否有「进展」，绝不干扰多步调试、源码分析或差分测试；
 * - 仅捕获客观可证的逐字死循环：连续 `repeatThreshold`（默认 4）次执行「完全相同的命令且产生完全相同的输出」；
 * - 任何命令变化、输出变化、`write`/`edit` 或 `[FLAG ACCEPTED]` 均立即清零计数，连续 4 轮正常活动后重置 `steerCount`；
 * - 前 `maxSteersBeforeAbort`（默认 2）次仅在会话内注入非破坏性 `steer` 提醒，仅在第 3 次持续无视提醒陷入真死循环时通知 L0 执行 `abort`（保持 Pi 存活跑温热 Conclude）。
 */
export class DoomLoopTracker {
  private readonly repeatThreshold: number;
  private readonly maxSteersBeforeAbort: number;

  private pendingCmdHash: string | null = null;
  private readonly pendingByCallId = new Map<string, string>();
  private lastPairSig: string | null = null;
  private consecutiveExactRepeats = 0;
  private turnRecordedExactLoopStep = false;
  private cleanTurns = 0;
  private steerCount = 0;

  constructor(repeatThreshold = 4, maxSteersBeforeAbort = 2) {
    this.repeatThreshold = Math.max(2, repeatThreshold);
    this.maxSteersBeforeAbort = Math.max(1, maxSteersBeforeAbort);
  }

  recordToolCall(toolName: string, rawInput: string, toolCallId?: string): void {
    // 任何非 bash/pty 有效工具调用（write/edit/read/grep/find/ls/team_*/delegate/submit_flag/record_finding）均打断逐字死循环计数，
    // 避免代码审计期间相隔 20 轮的 4 次相同健康检查被误判为死循环
    if (toolName !== "bash" && toolName !== "pty") {
      if (toolCallId) this.pendingByCallId.delete(toolCallId);
      this.pendingCmdHash = null;
      this.lastPairSig = null;
      this.consecutiveExactRepeats = 0;
      return;
    }
    if (!rawInput.trim()) {
      if (toolCallId) this.pendingByCallId.delete(toolCallId);
      this.pendingCmdHash = null;
      return;
    }
    const sig = `${toolName}:${hashCommand(rawInput)}`;
    if (toolCallId) {
      this.pendingByCallId.set(toolCallId, sig);
      if (this.pendingByCallId.size > 32) {
        const oldest = this.pendingByCallId.keys().next().value;
        if (oldest) this.pendingByCallId.delete(oldest);
      }
    }
    this.pendingCmdHash = sig;
  }

  recordToolResult(text: string, toolCallId?: string): void {
    if (text.includes("[FLAG ACCEPTED]")) {
      this.pendingCmdHash = null;
      this.pendingByCallId.clear();
      this.lastPairSig = null;
      this.consecutiveExactRepeats = 0;
      this.steerCount = 0;
      this.cleanTurns = 0;
      return;
    }
    const cmdHash =
      toolCallId && this.pendingByCallId.has(toolCallId)
        ? this.pendingByCallId.get(toolCallId)!
        : this.pendingCmdHash;
    if (toolCallId) this.pendingByCallId.delete(toolCallId);
    this.pendingCmdHash = null;
    if (!cmdHash) return;

    const pairSig = `${cmdHash}=>${hashOutput(text)}`;

    if (pairSig === this.lastPairSig) {
      this.consecutiveExactRepeats += 1;
      this.turnRecordedExactLoopStep = true;
    } else {
      this.lastPairSig = pairSig;
      this.consecutiveExactRepeats = 1;
      this.turnRecordedExactLoopStep = false;
    }
  }

  onTurnEnd(): DoomLoopAction {
    if (!this.turnRecordedExactLoopStep) {
      this.cleanTurns += 1;
      if (this.cleanTurns >= 4 && this.steerCount > 0) {
        this.steerCount = 0;
      }
    } else {
      this.cleanTurns = 0;
    }
    this.turnRecordedExactLoopStep = false;

    if (this.consecutiveExactRepeats < this.repeatThreshold) {
      return { action: "none" };
    }

    this.steerCount += 1;
    this.consecutiveExactRepeats = 0;
    this.lastPairSig = null;

    if (this.steerCount <= this.maxSteersBeforeAbort) {
      return {
        action: "steer",
        reason: "exact_loop",
        notice:
          `[EXACT-LOOP BREAKER] The exact same command produced the exact same output ${this.repeatThreshold} consecutive times. ` +
          "Change your command, arguments, or approach instead of repeating it verbatim.",
      };
    }

    return { action: "abort", reason: "exact_loop" };
  }
}

export default function doomLoopBreaker(pi: ExtensionAPI): void {
  const cfg = loadWorkerConfig();
  const tracker = new DoomLoopTracker(4, 2);
  let pendingSteerNotice: string | null = null;

  pi.on("tool_call", (event) => {
    const callId = String((event as { toolCallId?: unknown }).toolCallId ?? "") || undefined;
    if (isToolCallEventType("bash", event)) {
      tracker.recordToolCall("bash", event.input.command ?? "", callId);
    } else if (event.toolName === "pty") {
      tracker.recordToolCall("pty", JSON.stringify(event.input), callId);
    } else if (event.toolName === "write" || event.toolName === "edit") {
      tracker.recordToolCall(event.toolName, JSON.stringify(event.input).slice(0, 140), callId);
    }
  });

  pi.on("tool_result", (event) => {
    const text = extractTextContent(event.content);
    const callId = String((event as { toolCallId?: unknown }).toolCallId ?? "") || undefined;
    tracker.recordToolResult(text, callId);

    if (pendingSteerNotice) {
      const notice = pendingSteerNotice;
      pendingSteerNotice = null;
      return {
        content: appendTextToContent(event.content, notice),
      };
    }
  });

  pi.on("turn_end", (_event, ctx) => {
    const verdict = tracker.onTurnEnd();
    if (verdict.action === "none") return;

    if (verdict.action === "steer") {
      pendingSteerNotice = verdict.notice;
      if (cfg) {
        void callInternal(cfg, "/internal/asset", "POST", {
          kind: "telemetry_guard",
          guard: "doom_steer",
          reason: verdict.reason,
        });
      }
      return;
    }

    // 多次无视提醒仍陷入逐字死循环：通知 L0 中止当前回合，保持 Pi 存活以便跑温热 Conclude
    if (cfg) {
      void callInternal(cfg, "/internal/asset", "POST", {
        kind: "doom_loop_stop",
        reason: verdict.reason,
      });
    } else {
      ctx.shutdown();
    }
  });
}
