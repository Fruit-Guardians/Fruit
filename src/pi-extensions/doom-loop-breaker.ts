import crypto from "node:crypto";
import { isToolCallEventType, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { callInternal, extractTextContent, loadWorkerConfig } from "./common.js";

const WAF_BLOCK_RE =
  /\b(?:403\s+forbidden|406\s+not\s+acceptable|mod_security|modsecurity|coraza|naxsi|access\s+denied|request\s+blocked|cloudflare|connection\s+reset\s+by\s+peer)\b/i;
const LOCAL_DEBUG_EXEMPT_RE =
  /\b(?:gdb|gcc|g\+\+|clang|make|python3?\s+.*(?:exploit|pwn|solve|test)|checksec|rizin|r2|objdump|readelf)\b/i;
const ERROR_SIG_RE = /\b(?:traceback|syntaxerror|nameerror|typeerror|connection refused|timed out|command not found|no such file|permission denied)\b/i;

function normalizeSignature(raw: string): string {
  return raw.replace(/\s+/g, " ").trim().slice(0, 140);
}

function hashOutput(text: string): string {
  // Strip dynamic pacing/budget footer so identical tool outputs hash identically
  const stripped = text.replace(/\n*\[Budget:[\s\S]*$/m, "").trim().slice(0, 2048);
  return crypto.createHash("sha256").update(stripped).digest("hex").slice(0, 16);
}

export type DoomLoopAction =
  | { action: "none" }
  | { action: "steer"; reason: "waf_streak" | "repeated_cmd" | "repeated_err" | "stalled_turns"; notice: string }
  | { action: "abort"; reason: "waf_streak" | "repeated_cmd" | "repeated_err" | "stalled_turns" };

/**
 * 进展感知型死循环熔断状态机（执行链第 3 环）：
 * - 只要出现真实新进展（新建/修改脚本，或非重复命令产生从未见过的非报错/非 WAF 输出，且连续 6 轮有效进展后衰减 `steerCount`），
 *   即清零无进展计数，避免多步复杂利用被误杀；
 * - 精准拦截 4 类死循环：连续 3 次完全相同命令、连续 3 次同类错误、连续 3 次 WAF 拦截，或连续 `maxNoProgressTurns` 轮零新输出；
 * - 两段式干预：第 1 次注入换路提示（`steer`）；第 2 次通知 L0 执行 `abort`（保持 Pi 进程存活以执行温热 Conclude，而非粗暴杀进程）。
 */
export class DoomLoopTracker {
  private readonly maxNoProgressTurns: number;
  private readonly isBinaryDomain: boolean;

  private recentCommands: string[] = [];
  private recentErrors: string[] = [];
  private seenOutputHashes = new Set<string>();
  private wafStreak = 0;
  private turnsSinceProgress = 0;
  private consecutiveProgressTurns = 0;
  private steerCount = 0;
  private turnHadNovelProgress = false;
  private lastCommandWasDuplicate = false;

  constructor(maxNoProgressTurns = 8, isBinaryDomain = false) {
    this.maxNoProgressTurns = maxNoProgressTurns;
    this.isBinaryDomain = isBinaryDomain;
  }

  recordToolCall(toolName: string, rawInput: string): void {
    if (toolName === "write" || toolName === "edit") {
      this.turnHadNovelProgress = true;
      this.lastCommandWasDuplicate = false;
      return;
    }
    if (toolName !== "bash" && toolName !== "pty") return;
    if (!rawInput) return;
    const sig = normalizeSignature(rawInput);
    const prev = this.recentCommands.at(-1);
    this.lastCommandWasDuplicate = prev === sig;
    if (this.isBinaryDomain && !this.lastCommandWasDuplicate && LOCAL_DEBUG_EXEMPT_RE.test(rawInput)) {
      this.turnHadNovelProgress = true;
    }
    this.recentCommands.push(sig);
    if (this.recentCommands.length > 6) this.recentCommands.shift();
  }

  recordToolResult(text: string, isError = false): void {
    if (text.includes("[FLAG ACCEPTED]")) {
      this.wafStreak = 0;
      this.turnsSinceProgress = 0;
      this.steerCount = 0;
      this.recentCommands = [];
      this.recentErrors = [];
      this.turnHadNovelProgress = true;
      return;
    }

    if (WAF_BLOCK_RE.test(text)) {
      this.wafStreak += 1;
      return;
    }
    this.wafStreak = Math.max(0, this.wafStreak - 1);

    const errMatch = ERROR_SIG_RE.exec(text);
    if (isError || errMatch) {
      const errSig = errMatch ? errMatch[0].toLowerCase() : normalizeSignature(text).slice(0, 60);
      this.recentErrors.push(errSig);
      if (this.recentErrors.length > 6) this.recentErrors.shift();
      return;
    }
    this.recentErrors = [];

    if (!this.lastCommandWasDuplicate && text.trim().length > 0) {
      const h = hashOutput(text);
      if (!this.seenOutputHashes.has(h)) {
        this.seenOutputHashes.add(h);
        if (this.seenOutputHashes.size > 200) {
          const first = this.seenOutputHashes.values().next().value;
          if (first) this.seenOutputHashes.delete(first);
        }
        this.turnHadNovelProgress = true;
      }
    }
  }

  onTurnEnd(): DoomLoopAction {
    if (this.turnHadNovelProgress) {
      this.turnsSinceProgress = 0;
      this.consecutiveProgressTurns += 1;
      if (this.consecutiveProgressTurns >= 6 && this.steerCount > 0) {
        this.steerCount = 0;
      }
    } else {
      this.turnsSinceProgress += 1;
      this.consecutiveProgressTurns = 0;
    }
    this.turnHadNovelProgress = false;

    const last3Cmd = this.recentCommands.slice(-3);
    const repeatedCmd = last3Cmd.length === 3 && last3Cmd[0] === last3Cmd[1] && last3Cmd[1] === last3Cmd[2];

    const last3Err = this.recentErrors.slice(-3);
    const repeatedErr = last3Err.length === 3 && last3Err[0] === last3Err[1] && last3Err[1] === last3Err[2];

    const wafTriggered = this.wafStreak >= 3;
    const stallTriggered = this.turnsSinceProgress >= this.maxNoProgressTurns;

    if (!repeatedCmd && !repeatedErr && !wafTriggered && !stallTriggered) {
      return { action: "none" };
    }

    const reason: "waf_streak" | "repeated_cmd" | "repeated_err" | "stalled_turns" = wafTriggered
      ? "waf_streak"
      : repeatedCmd
        ? "repeated_cmd"
        : repeatedErr
          ? "repeated_err"
          : "stalled_turns";

    this.steerCount += 1;
    this.recentCommands = [];
    this.recentErrors = [];
    this.turnsSinceProgress = 0;

    if (this.steerCount === 1) {
      if (wafTriggered) {
        this.wafStreak = 0;
        return {
          action: "steer",
          reason,
          notice:
            "[DOOM-LOOP / WAF BREAKER] 3 consecutive WAF blocks detected. STOP resending the same payload structure. Pivot immediately through the evasion ladder: (1) switch Content-Type/parameter location (JSON/XML/Multipart/HPP), (2) chunked/malformed boundaries, (3) syntax/encoding mutation, or (4) test an alternate unprotected endpoint.",
        };
      }
      return {
        action: "steer",
        reason,
        notice:
          "[DOOM-LOOP BREAKER] Repeated identical commands/errors or zero novel output detected. Stop retrying the exact same path; pivot to a genuinely different attack surface or hypothesis.",
      };
    }

    return { action: "abort", reason };
  }
}

export default function doomLoopBreaker(pi: ExtensionAPI): void {
  const cfg = loadWorkerConfig();
  const maxTurns = cfg?.maxNoProgressTurns ?? (cfg?.domain === "binary_pwn" ? 12 : 8);
  const tracker = new DoomLoopTracker(maxTurns, cfg?.domain === "binary_pwn");
  let pendingSteerNotice: string | null = null;

  pi.on("tool_call", (event) => {
    if (isToolCallEventType("bash", event)) {
      tracker.recordToolCall("bash", event.input.command ?? "");
    } else if (event.toolName === "pty") {
      tracker.recordToolCall("pty", JSON.stringify(event.input));
    } else if (event.toolName === "write" || event.toolName === "edit") {
      tracker.recordToolCall(event.toolName, JSON.stringify(event.input).slice(0, 140));
    }
  });

  pi.on("tool_result", (event) => {
    const text = extractTextContent(event.content);
    tracker.recordToolResult(text, Boolean(event.isError));

    if (pendingSteerNotice) {
      const notice = pendingSteerNotice;
      pendingSteerNotice = null;
      return {
        content: [{ type: "text" as const, text: `${text}\n\n${notice}` }],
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

    // 第 2 次触发：通知 L0 中止当前卡死回合，同时保持 Pi 会话存活以便紧接着吃满 KV-Cache 跑温热 Conclude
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
