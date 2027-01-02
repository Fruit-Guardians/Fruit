import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PacingAndSyncResponse } from "../kernel/core/types.js";
import {
  callInternal,
  extractTextContent,
  loadWorkerConfig,
  replaceTextInContent,
  splitTrustedL0Footer,
} from "./common.js";

/** L1 工具输出整形阈值：适配长上下文推理窗口，保留原文完整线索，避免 HTML 改写吞掉漏洞回显 */
export const OUTPUT_MAX_BYTES = 32_768;
export const OUTPUT_MAX_LINES = 600;
const HEAD_LINES = 200;
const TAIL_LINES = 320;
const LONG_LINE_SLICE_CHARS = 12_000;

/** 控制面工具与 Pi 原生 `read`（自带 50KB/2000 行分页上限）严禁二次截断，避免挖空源码中间段或破坏分页 JSON */
const PASSTHROUGH_TOOLS = new Set([
  "read",
  "team_wait",
  "team_spawn",
  "team_fork",
  "team_message",
  "team_close",
  "team_tasks",
  "send_message",
  "delegate",
  "submit_flag",
  "record_finding",
]);

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]/g;

function normalizeTerminalOutput(raw: string): string {
  const noAnsi = raw.replace(ANSI_RE, "");
  return noAnsi
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line;
      const segs = line.split("\r").filter((s) => s.length > 0);
      return segs.length > 0 ? segs[segs.length - 1] : "";
    })
    .join("\n");
}

/**
 * 确定性工具输出整形器（Output Governor）：
 * - 对 `read` 与控制面工具直接原样透传（Pi 原生 `read` 已自带分页上限，绝不做双层截断挖空源码）；
 * - 对 `bash`/`pty` 输出剥离 ANSI 转义序列并折叠 `\r` 进度条刷屏；
 * - 超过 32KB 或 600 行时一律保持原文头尾切片（绝不擅自改写 HTML 吞掉反射点、报错栈或内联 JS），并附带完整归档路径供按需检索。
 */
export function shapeToolOutput(
  toolName: string,
  rawText: string,
  archivedPath: string | null,
): { text: string; shaped: boolean } {
  if (PASSTHROUGH_TOOLS.has(toolName)) {
    return { text: rawText, shaped: false };
  }

  const cleaned =
    toolName === "bash" || toolName === "pty" ? normalizeTerminalOutput(rawText) : rawText;

  const lines = cleaned.split("\n");
  const exceeds = Buffer.byteLength(cleaned, "utf-8") > OUTPUT_MAX_BYTES || lines.length > OUTPUT_MAX_LINES;
  if (!exceeds) {
    return { text: cleaned, shaped: cleaned !== rawText };
  }

  // 当总行数不足 HEAD+TAIL 但字节数超限时（如压缩 JS / 单行大 JSON / 大段单行 HTML），按字符头尾切片避免内容重复翻倍
  if (lines.length <= HEAD_LINES + TAIL_LINES) {
    const headStr = cleaned.slice(0, LONG_LINE_SLICE_CHARS);
    const tailStr = cleaned.slice(-LONG_LINE_SLICE_CHARS);
    const omittedChars = Math.max(0, cleaned.length - LONG_LINE_SLICE_CHARS * 2);
    const truncated = [
      headStr,
      `\n... [output-governor truncated ${omittedChars} chars in long-line output; full output archived at ${archivedPath ?? "(not archived)"} — use grep/read to inspect] ...\n`,
      tailStr,
    ].join("\n");
    return { text: truncated, shaped: true };
  }

  const head = lines.slice(0, HEAD_LINES).join("\n");
  const tail = lines.slice(-TAIL_LINES).join("\n");
  const omitted = Math.max(0, lines.length - HEAD_LINES - TAIL_LINES);
  const truncated = [
    head,
    `\n... [output-governor truncated ${omitted} lines; full output archived at ${archivedPath ?? "(not archived)"} — use grep/read to inspect] ...\n`,
    tail,
  ].join("\n");
  return { text: truncated, shaped: true };
}

/**
 * Pi 1.11.0 透明扩展（执行链第 2 环，紧随 `flag-sniffer` 之后）：
 * 1. 全量归档与整形：将超大输出归档至 `artifacts/<workerId>/step_<n>.log`（超 50KB 时优先复制 Pi 的 `fullOutputPath` 防前半段丢失），再执行 HTML 骨架化或头尾截断；
 * 2. 零缓存破坏节奏注入：轮询 `GET /internal/pacing-and-sync`，仅在 `tool_result` 尾部追加 `[Budget: ...]` 与增量 `[TEAM SYNC]`，绝不改动 System Prompt 破坏 KV-Cache。
 */
/**
 * 扫描既有归档目录中的最大 step 序号作为起点：
 * 防止同一 `workerId` 经 LRU `--session` 透明恢复重启新 Pi 进程后，从 `step_0001` 重头编号覆盖历史证据文件（P2-10）。
 */
export function resolveNextArtifactStepOffset(workerArtifactsDir: string): number {
  try {
    if (!fs.existsSync(workerArtifactsDir)) return 0;
    let maxStep = 0;
    for (const entry of fs.readdirSync(workerArtifactsDir)) {
      const m = /^step_(\d+)_.*\.log$/.exec(entry);
      if (m) {
        const num = Number(m[1]);
        if (Number.isFinite(num) && num > maxStep) maxStep = num;
      }
    }
    return maxStep;
  } catch {
    return 0;
  }
}

/**
 * 扫描顶层命令并展开显式内联 shell 调用（`bash/sh/zsh/dash/ash -c '...'` / `"..."`），同时剥离其余非 shell 引号字面量：
 * - 防止 `timeout 400 bash -c 'while ! ...; do sleep 5; done'` 借引号躲过轮询守卫；
 * - 保留 `echo "bash -c 'sleep 30'"`、`python3 -c 'time.sleep(60)'` 等非 shell 引号字面量被直接剥离，杜绝误伤。
 */
function stripQuotesUnwrappingInlineShell(src: string, depth = 0): string {
  const inlineShellRe = /(?:^|[;&|\n(){}\s])(?:\/(?:usr\/)?bin\/)?(?:ba|z|da|a)?sh\s+-[a-zA-Z]*c\s*$/;
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let j = i + 1;
      let inner = "";
      while (j < src.length) {
        if (quote === '"' && src[j] === "\\" && j + 1 < src.length) {
          inner += src[j + 1];
          j += 2;
          continue;
        }
        if (src[j] === quote) break;
        inner += src[j];
        j += 1;
      }
      const hasClosing = j < src.length && src[j] === quote;
      const preceding = out.slice(-48);
      if (hasClosing && depth < 2 && inlineShellRe.test(preceding)) {
        const cleanedInner = inner.replace(/https?:\/\/[^\s"'`<>|;&)]+/gi, " ");
        out += ` ${stripQuotesUnwrappingInlineShell(cleanedInner, depth + 1)} `;
      } else {
        out += " ";
      }
      i = hasClosing ? j + 1 : src.length;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * 剥离 heredoc 正文、HTTP URL 与单/双引号字符串（展开顶层 `sh/bash -c` 内联脚本），仅保留顶层 shell 骨架供 sleep 轮询守卫检测（Issue #6）：
 * 严禁误伤脚本内的 `time.sleep(...)`、heredoc 写入或数据字面量。
 */
function stripNonTopLevelShellText(command: string): string {
  const lines = command.split("\n");
  const kept: string[] = [];
  let closingDelim: string | null = null;
  for (const line of lines) {
    if (closingDelim !== null) {
      if (line.trim() === closingDelim) closingDelim = null;
      continue;
    }
    kept.push(line);
    const m = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1(?=\s|$|[;&|)])/.exec(line);
    if (m?.[2]) closingDelim = m[2];
  }
  return stripQuotesUnwrappingInlineShell(kept.join("\n")).replace(/https?:\/\/[^\s"'`<>|;&)]+/gi, " ");
}

function parseSleepDurationSec(raw: string): number {
  const m = /^(\d+(?:\.\d+)?)(s|m|h|d)?$/i.exec(raw.trim());
  if (!m) return 0;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val < 0) return 0;
  const unit = (m[2] ?? "s").toLowerCase();
  if (unit === "m") return val * 60;
  if (unit === "h") return val * 3600;
  if (unit === "d") return val * 86400;
  return val;
}

export interface SleepCommandAnalysis {
  totalSleepSec: number;
  /** 单条命令中出现的最大单次顶层 `sleep` 秒数 */
  maxSingleSleepSec: number;
  busyWaitLoop: boolean;
  /** 整条顶层命令是否除了 `sleep <dur>`（及可选 `timeout` 包装）之外没有任何实质业务命令 */
  pureSleepOnly: boolean;
  skeleton: string;
}

/** 分析顶层 shell 命令的 sleep 总时长、最大单次 sleep、是否纯空睡、忙等循环与去数值归一化骨架 */
export function analyzeShellSleepCommand(command: string): SleepCommandAnalysis {
  const top = stripNonTopLevelShellText(command);
  let totalSleepSec = 0;
  let maxSingleSleepSec = 0;
  for (const m of top.matchAll(/(?:^|[;&|\n(){}\s])sleep\s+(\d+(?:\.\d+)?[smhd]?)(?=$|[\s;&|)])/gi)) {
    const sec = parseSleepDurationSec(m[1] ?? "");
    totalSleepSec += sec;
    if (sec > maxSingleSleepSec) maxSingleSleepSec = sec;
  }

  let busyWaitLoop = false;
  const loopRe = /\b(?:while|until)\b[\s\S]*?\bdo\b((?:(?!\bdone\b)[\s\S])*?)(?:\bdone\b|$)/gi;
  for (const lm of top.matchAll(loopRe)) {
    const loopBody = lm[1] ?? "";
    for (const sm of loopBody.matchAll(/(?:^|[;&|\n(){}\s])sleep\s+(\d+(?:\.\d+)?[smhd]?)(?=$|[\s;&|)])/gi)) {
      if (parseSleepDurationSec(sm[1] ?? "") >= 3) {
        busyWaitLoop = true;
        break;
      }
    }
    if (busyWaitLoop) break;
  }
  const seqFor = /\bfor\b[\s\S]{0,80}\bseq\s+(?:(\d+)\s+)?(\d+)\b[\s\S]*?\bdo\b((?:(?!\bdone\b)[\s\S])*?)(?:\bdone\b|$)/i.exec(top);
  if (seqFor) {
    const start = seqFor[1] ? Number(seqFor[1]) : 1;
    const end = Number(seqFor[2]);
    const body = seqFor[3] ?? "";
    const stepMatch = /(?:^|[;&|\n(){}\s])sleep\s+(\d+(?:\.\d+)?[smhd]?)(?=$|[\s;&|)])/i.exec(body);
    const stepSleep = stepMatch ? parseSleepDurationSec(stepMatch[1] ?? "") : 0;
    const iters = Math.max(0, end - start + 1);
    if (iters * stepSleep >= 25) busyWaitLoop = true;
  }

  // 判定是否为“纯空睡命令”（所有非空子句均只是 sleep，不含 curl/python/kill/循环/写文件等业务动作）
  const clauses = top
    .split(/(?:&&|\|\||[;\n])/)
    .map((c) => c.trim())
    .filter((c) => c.length > 0 && !c.startsWith("#"));
  const pureSleepOnly =
    totalSleepSec > 0 &&
    clauses.length > 0 &&
    clauses.every((c) =>
      /^(?:(?:\/(?:usr\/)?bin\/)?(?:ba|z|da|a)?sh\s+-[a-zA-Z]*c\s+)?(?:timeout\s+\S+\s+)?sleep\s+\d+(?:\.\d+)?[smhd]?$/i.test(c),
    );

  const skeleton = top
    .replace(/\bsleep\s+\d+(?:\.\d+)?[smhd]?/gi, "sleep N")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  return { totalSleepSec, maxSingleSleepSec, busyWaitLoop, pureSleepOnly, skeleton };
}

const PRODUCTIVE_RESET_TOOLS = new Set([
  "write",
  "edit",
  "submit_flag",
  "record_finding",
  "team_spawn",
  "team_fork",
  "team_message",
]);

/**
 * 实测校准版 sleep/轮询守卫：
 * - 放行合理短等待（`sleep 1..44s && ...` 如 XSS bot 30s 触发、限流冷却）与短步进 `while`/`for` 看门狗循环，绝不误杀合法攻防；
 * - 硬拦截两类已实证严重耗时的轮询反模式：
 *   1) 单次顶层 `sleep >= 45s`（无论是否拼接 `; echo done` / `; wc -c`——`bg_jobs` 45s 已自动切后台，前台单次长睡永远无必要）；
 *   2) 连续 >=3 轮 `sleep >= 15s` 累计 >=60s（捕获 `sleep 50 -> 42 -> 30` 轮询）或连续 >=5 轮 `sleep >= 5s` 累计 >=60s；
 * - 3–4 轮中等短睡轮询（>=30s）或 4 次同骨架（>=20s）仅发非阻塞 `[PACING HINT]`。
 */
export class SleepPollingTracker {
  private readonly history: Array<{ sleepSec: number; skeleton: string }> = [];

  reset(): void {
    this.history.length = 0;
  }

  evaluateBash(command: string): { blocked: boolean; reason?: string; hint?: string; detail?: string } {
    const info = analyzeShellSleepCommand(command);
    if (info.maxSingleSleepSec >= 45) {
      return {
        blocked: true,
        detail: `long_single_sleep(${info.maxSingleSleepSec}s)`,
        reason: `[PacingGuard BLOCKED] Single foreground sleep of ${info.maxSingleSleepSec}s (>=45s cap) wastes slot budget. Run long tasks with bash(background=true) or let foreground bash auto-background — finish your turn and [BG JOB WAKEUP] will resume you automatically without sleeping.`,
      };
    }

    if (info.totalSleepSec <= 0) {
      this.history.length = 0;
      return { blocked: false };
    }

    this.history.push({ sleepSec: info.totalSleepSec, skeleton: info.skeleton });
    if (this.history.length > 6) this.history.shift();

    let longPollCount = 0;
    let longPollSum = 0;
    for (let i = this.history.length - 1; i >= 0; i--) {
      if (this.history[i].sleepSec >= 15) {
        longPollCount += 1;
        longPollSum += this.history[i].sleepSec;
      } else {
        break;
      }
    }
    if (longPollCount >= 3 && longPollSum >= 60) {
      return {
        blocked: true,
        detail: `consecutive_long_sleep_poll(${longPollCount}x,${longPollSum}s)`,
        reason: `[PacingGuard BLOCKED] Repeated long sleep polling (${longPollCount} consecutive sleeps >=15s totaling ${longPollSum}s without progress). Read bg_jobs/bg_*.log once or finish your turn to wait silently for [BG JOB WAKEUP].`,
      };
    }

    let consecutiveCount = 0;
    let consecutiveSum = 0;
    for (let i = this.history.length - 1; i >= 0; i--) {
      if (this.history[i].sleepSec >= 5) {
        consecutiveCount += 1;
        consecutiveSum += this.history[i].sleepSec;
      } else {
        break;
      }
    }
    if (consecutiveCount >= 5 && consecutiveSum >= 60) {
      return {
        blocked: true,
        detail: `consecutive_sleep_poll(${consecutiveCount}x,${consecutiveSum}s)`,
        reason: `[PacingGuard BLOCKED] Repeated unproductive sleep polling (${consecutiveCount} consecutive bash sleeps totaling ${consecutiveSum}s without progress). Finish your turn to wait silently for [BG JOB WAKEUP], or pivot directly.`,
      };
    }
    if (consecutiveCount >= 3 && consecutiveSum >= 30) {
      return {
        blocked: false,
        detail: `sleep_poll_hint(${consecutiveCount}x,${consecutiveSum}s)`,
        hint: `[PACING HINT] ${consecutiveCount} consecutive bash sleeps (${consecutiveSum}s). Prefer bash(background=true) or finish your turn to receive [BG JOB WAKEUP] automatically instead of polling with sleep.`,
      };
    }

    let sameSkeletonCount = 0;
    let sameSkeletonSum = 0;
    for (const h of this.history) {
      if (h.skeleton === info.skeleton) {
        sameSkeletonCount += 1;
        sameSkeletonSum += h.sleepSec;
      }
    }
    if (sameSkeletonCount >= 4 && sameSkeletonSum >= 20) {
      return {
        blocked: false,
        detail: `repeat_sleep_skeleton_hint(${sameSkeletonCount}x,${sameSkeletonSum}s)`,
        hint: `[PACING HINT] Repeated identical sleep-polling pattern (${sameSkeletonCount}x, ${sameSkeletonSum}s). Consider inspecting logs once or letting [BG JOB WAKEUP] notify you.`,
      };
    }

    return { blocked: false };
  }
}

const MODULE_NOT_FOUND_RE = /ModuleNotFoundError:\s*No module named ['"]([A-Za-z_][A-Za-z0-9_.]*)['"]/;
const CMD_NOT_FOUND_RE =
  /(?:^|\n)(?:(?:\/(?:usr\/)?bin\/)?(?:ba|z|da|a)?sh:\s*(?:line\s+\d+:\s*|\d+:\s*)?)?([A-Za-z0-9_.+-]+):\s*(?:command not found|not found)\b/i;

/** 常见跨平台/同类等价 CLI 兜底表（仅当目标命令确实缺失且备选命令真实存在于 PATH 时触发提示） */
const CLI_EQUIVALENTS: Record<string, string[]> = {
  readelf: ["greadelf", "llvm-readelf", "objdump", "r2", "rizin"],
  rizin: ["r2"],
  r2: ["rizin"],
  radare2: ["rizin", "r2"],
  ldd: ["otool", "objdump"],
  gdb: ["lldb"],
  lldb: ["gdb"],
  tshark: ["tcpdump"],
  python: ["python3"],
  md5sum: ["md5", "openssl"],
  sha256sum: ["shasum", "openssl"],
  unrar: ["7z"],
  unar: ["7z"],
  ncat: ["nc", "socat"],
  netcat: ["nc", "socat"],
  gobuster: ["ffuf"],
  feroxbuster: ["ffuf"],
  dirsearch: ["ffuf"],
  wfuzz: ["ffuf"],
};

export interface EnvHintResolver {
  findPythonRunnerForModule: (modName: string) => string | null;
  isBinExecutable: (binName: string) => boolean;
}

function defaultFindExecutable(bin: string): string | null {
  if (path.isAbsolute(bin)) {
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      return bin;
    } catch {
      return null;
    }
  }
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const cand = path.join(dir, bin);
    try {
      fs.accessSync(cand, fs.constants.X_OK);
      return cand;
    } catch {
      // continue
    }
  }
  return null;
}

function createDefaultEnvHintResolver(): EnvHintResolver {
  const modCache = new Map<string, string | null>();
  const binCache = new Map<string, boolean>();
  let cachedRunners: string[] | null = null;

  const getPythonRunners = (): string[] => {
    if (cachedRunners) return cachedRunners;
    const home = os.homedir();
    const fruitVenvPy = home ? path.join(home, ".local", "share", "fruit-tools", "venv", "bin", "python3") : "";
    const raw = [
      ...(fruitVenvPy ? [fruitVenvPy] : []),
      "python3.14",
      "python3.13",
      "python3.12",
      "python3.11",
      "python3",
    ];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const cand of raw) {
      const resolved = defaultFindExecutable(cand);
      if (!resolved) continue;
      let real = resolved;
      try {
        real = fs.realpathSync(resolved);
      } catch {
        // keep resolved
      }
      if (seen.has(real)) continue;
      seen.add(real);
      out.push(cand);
    }
    cachedRunners = out;
    return out;
  };

  return {
    findPythonRunnerForModule(modName: string): string | null {
      if (modCache.has(modName)) return modCache.get(modName) ?? null;
      for (const py of getPythonRunners()) {
        try {
          const out = execFileSync(
            py,
            ["-c", "import importlib.util,sys; print('1' if importlib.util.find_spec(sys.argv[1]) else '0')", modName],
            { encoding: "utf-8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] },
          ).trim();
          if (out === "1") {
            modCache.set(modName, py);
            return py;
          }
        } catch {
          // continue checking remaining Python runners
        }
      }
      modCache.set(modName, null);
      return null;
    },
    isBinExecutable(binName: string): boolean {
      if (binCache.has(binName)) return binCache.get(binName) === true;
      const ok = defaultFindExecutable(binName) !== null;
      binCache.set(binName, ok);
      return ok;
    },
  };
}

/**
 * 撞墙瞬间精准递刀（零平时开销、零 KV-Cache 破坏）：
 * - 仅当 `bash`/`pty` 输出真实出现 `ModuleNotFoundError` 或 `command not found` 时惰性触发；
 * - 若缺失 Python 模块实际安装在本机其他解释器（如 `python3.14` 或免 sudo `fruit-tools/venv`）中，
 *   或缺失 CLI 在本机装有明确同类等价工具，立即返回 1 行 `[ENV HINT]` 追加至可信尾部，避免模型长程遗忘或误判没装。
 */
export function buildEnvHintForToolError(
  toolName: string,
  rawBody: string,
  resolver: EnvHintResolver,
): string | null {
  if (toolName !== "bash" && toolName !== "pty") return null;
  if (!rawBody.includes("No module named") && !rawBody.includes("not found")) return null;

  const modMatch = MODULE_NOT_FOUND_RE.exec(rawBody);
  if (modMatch?.[1]) {
    const topMod = modMatch[1].split(".")[0];
    if (topMod && /^[A-Za-z_][A-Za-z0-9_]{0,40}$/.test(topMod)) {
      const runner = resolver.findPythonRunnerForModule(topMod);
      if (runner) {
        return `[ENV HINT] Python module '${topMod}' is installed under ${runner} — retry using: ${runner} ...`;
      }
    }
  }

  const cmdMatch = CMD_NOT_FOUND_RE.exec(rawBody);
  if (cmdMatch?.[1]) {
    const missingBin = path.basename(cmdMatch[1]);
    const candidates = CLI_EQUIVALENTS[missingBin];
    if (candidates) {
      const installed = candidates.filter((alt) => alt !== missingBin && resolver.isBinExecutable(alt));
      if (installed.length > 0) {
        return `[ENV HINT] '${missingBin}' is unavailable on this host; installed alternative(s): ${installed.join(", ")}`;
      }
    }
  }

  return null;
}

export default function outputAndPacing(pi: ExtensionAPI): void {
  const cfg = loadWorkerConfig();
  let stepCounter = cfg ? resolveNextArtifactStepOffset(path.join(cfg.artifactsDir, cfg.workerId)) : 0;
  const sleepTracker = new SleepPollingTracker();
  const envHintResolver = createDefaultEnvHintResolver();
  let pendingPacingHint: string | null = null;

  pi.on("tool_call", async (event) => {
    if (!cfg) return;
    if (PRODUCTIVE_RESET_TOOLS.has(event.toolName)) {
      sleepTracker.reset();
      return;
    }
    if (event.toolName !== "bash") return;
    const inp = event.input as Record<string, unknown>;
    if (inp.background === true) return;
    const command = typeof inp.command === "string" ? inp.command : "";
    if (!command) return;
    const check = sleepTracker.evaluateBash(command);
    if (check.blocked) {
      void callInternal(cfg, "/internal/asset", "POST", {
        kind: "telemetry_guard",
        guard: "stagnant_sleep_poll_block",
        detail: check.detail ?? "sleep_poll",
      });
      return { block: true, reason: check.reason };
    }
    if (check.hint) {
      pendingPacingHint = check.hint;
    }
  });

  pi.on("tool_result", async (event) => {
    if (!cfg) return;

    const rawText = extractTextContent(event.content);
    if (rawText.includes("[FLAG ACCEPTED]")) sleepTracker.reset();
    // 先剥离上游可信 L0 通知（如 flag-sniffer 追加的 [FLAG ACCEPTED]），防止大输出截断把它吃掉
    const { body: rawBody, footer: upstreamFooter } = splitTrustedL0Footer(rawText);
    const isPassthroughTool = PASSTHROUGH_TOOLS.has(event.toolName);

    let shapedBody = rawBody;
    if (!isPassthroughTool) {
      stepCounter += 1;

      const workerArtifactsDir = path.join(cfg.artifactsDir, cfg.workerId);
      fs.mkdirSync(workerArtifactsDir, { recursive: true });
      const artifactFile = path.join(
        workerArtifactsDir,
        `step_${String(stepCounter).padStart(4, "0")}_${event.toolName}.log`,
      );

      const details = (event.details ?? {}) as Record<string, unknown>;
      const fullOutputPath = typeof details.fullOutputPath === "string" ? details.fullOutputPath : undefined;

      let savedPath: string | null = null;
      if (fullOutputPath && fs.existsSync(fullOutputPath)) {
        try {
          fs.copyFileSync(fullOutputPath, artifactFile);
          savedPath = artifactFile;
        } catch {
          // Fallback to writing current body
        }
      }

      const rawLines = rawBody.split("\n");
      const exceeds = Buffer.byteLength(rawBody, "utf-8") > OUTPUT_MAX_BYTES || rawLines.length > OUTPUT_MAX_LINES;
      if (exceeds && !savedPath) {
        fs.writeFileSync(artifactFile, rawBody, "utf-8");
        savedPath = artifactFile;
      }

      shapedBody = shapeToolOutput(event.toolName, rawBody, savedPath).text;
    }

    // Piggyback [Budget] and [TEAM SYNC] at tail of tool_result, keeping [Budget:] first and preserving upstream [FLAG ...] notices intact
    const pacing = await callInternal<PacingAndSyncResponse>(cfg, "/internal/pacing-and-sync", "GET");
    const footerLines: string[] = [];
    if (pacing) {
      footerLines.push(pacing.budgetLine);
      for (const line of pacing.teamSyncLines) {
        footerLines.push(line);
      }
    }
    if (pendingPacingHint) {
      footerLines.push(pendingPacingHint);
      pendingPacingHint = null;
    }
    const envHint = buildEnvHintForToolError(event.toolName, rawBody, envHintResolver);
    if (envHint) {
      footerLines.push(envHint);
    }
    if (upstreamFooter) {
      footerLines.push(upstreamFooter.replace(/^\n+/, ""));
    }
    if (pacing) {
      if (pacing.completed) {
        footerLines.push(
          cfg.mode === "mission"
            ? "[SYSTEM] Mission objective completed. Stop immediately."
            : "[SYSTEM] All required flags have been captured. Stop immediately.",
        );
      } else if (pacing.shouldConclude) {
        footerLines.push("[SYSTEM] Context/time threshold reached; finish current action cleanly.");
      }
    }

    const finalText = footerLines.length > 0 ? `${shapedBody}\n\n${footerLines.join("\n")}` : shapedBody;
    return {
      content: replaceTextInContent(event.content, finalText),
    };
  });
}
