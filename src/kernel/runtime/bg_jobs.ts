/**
 * 非破坏性前台转后台 `bash` 作业管理器（ADR-0017）：
 *
 * 为什么需要？
 * - 真实攻防任务（Sage/LLL 格规约、Z3 求解、AFL++ 模糊测试、大包 `jadx` 反编译、全量编译）经常运行数分钟至数十分钟。
 * - 传统「硬超时即 `SIGTERM/SIGKILL`」会把算了一半的中间成果连根拔除，并迫使模型退化为脆弱的 `nohup ... &` + `sleep` 忙等轮询。
 * - 本模块提供非破坏性执行原语：
 *   1. 默认前台等待 45s（显式 `timeout` 上限 180s）：超时**绝不杀进程**，零丢字节切入后台并持续同步落盘至 `workers/<wid>/bg_jobs/bg_<N>.log`，立刻返回 PID、日志路径与最后 30 行预览；
 *   2. 仅当显式指定短超时（`timeout < 30s` 且非 `background=true`）时按快速探活语义到期强杀；
 *   3. 支持显式 `background=true` 零阻塞立即后台启动；
 *   4. **无武断 600s 斩杀线**：后台作业默认绑定当前 Worker/任务会话生命周期（`FRUIT_BASH_BG_TTL_SEC` 可选覆写），通过「单 Worker 最多 4 个并发后台作业 + 单日志 16 MiB 封顶 + 退出三层零孤儿回收」守住资源底线；
 *   5. 作业完成时向队列推入纯 L0 元数据通知 `[BG JOB DONE]`（绝不夹带不可信 stdout），由扩展在下一条 `tool_result` 的可信尾部无轮询送达。
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os, { constants as osConstants } from "node:os";
import path from "node:path";
import {
  formatExit137MemoryHint,
  formatMemoryLimitBanner,
  resolveBashCommandMaxRssMb,
  startProcessGroupRssGuard,
  wrapCommandWithOomScoreAdj,
  type ProcessGroupRssGuardHandle,
} from "../security/resource_limits.js";

export const DEFAULT_BASH_FG_TIMEOUT_SEC = 45;
export const MAX_BASH_FG_TIMEOUT_SEC = 180;
export const SHORT_PROBE_KILL_THRESHOLD_SEC = 30;
export const DEFAULT_MAX_CONCURRENT_BG_JOBS = 4;
export const DEFAULT_MAX_BG_LOG_BYTES = 16 * 1024 * 1024;
export const DEFAULT_FG_MAX_BYTES = 50 * 1024;
export const DEFAULT_FG_MAX_LINES = 2_000;
export const BG_HANDOFF_TAIL_LINES = 30;

const EXIT_STDIO_GRACE_MS = 100;
const KILL_ESCALATION_GRACE_MS = 1_500;
const FOREGROUND_SPILL_THRESHOLD_BYTES = 64 * 1024;
const FOREGROUND_TAIL_RING_BYTES = 96 * 1024;
const LOG_TRUNCATED_BANNER = "\n\n[bg-job log truncated at size limit; process continues running]\n";

export interface ShellLaunchConfig {
  shell: string;
  args: string[];
}

export interface BackgroundJobManagerOptions {
  workerDir: string;
  maxConcurrentBgJobs?: number;
  maxLogBytes?: number;
  defaultFgTimeoutSec?: number;
  maxFgTimeoutSec?: number;
  shortProbeKillThresholdSec?: number;
  /** 后台作业可选 TTL（秒）；默认 `0` 表示不设固定秒数上限，随 Worker 会话生命周期结束统一回收 */
  bgTtlSec?: number;
  /** 单条命令进程组物理 RSS 上限（MB）；默认随宿主内存自动推导，`0` 关闭 */
  maxCommandRssMb?: number;
  /** RSS 看门狗采样间隔（毫秒，默认 750ms） */
  rssPollIntervalMs?: number;
  shellConfig?: ShellLaunchConfig;
  /** 可选原生 OS 沙箱启动包装器（Linux `bwrap` / macOS `sandbox-exec`） */
  commandWrapper?: (binary: string, args: string[], cwd: string) => { command: string; args: string[] };
}

export interface RunBashCommandOptions {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutSec?: number;
  background?: boolean;
  signal?: AbortSignal;
  onData?: (chunk: Buffer) => void;
}

export interface BackgroundJobSnapshot {
  jobId: string;
  pid: number;
  commandPreview: string;
  logRelPath: string;
  logAbsPath: string;
  startedAtMs: number;
  endedAtMs?: number;
  exitCode?: number | null;
  signalCode?: NodeJS.Signals | null;
  bytesWritten: number;
  linesWritten: number;
  logTruncated: boolean;
  status: "running" | "exited" | "killed_ttl" | "killed_oom" | "killed_shutdown";
  oomObservedMb?: number;
}

export type BgExecResult =
  | {
      kind: "completed";
      exitCode: number;
      output: string;
      truncated: boolean;
      totalLines: number;
      outputLines: number;
      outputBytes: number;
      fullOutputPath?: string;
      wallTimeSeconds: number;
    }
  | {
      kind: "backgrounded";
      explicit: boolean;
      jobId: string;
      pid: number;
      logRelPath: string;
      logAbsPath: string;
      elapsedSeconds: number;
      bytesWritten: number;
      linesWritten: number;
      tailPreview: string;
      fgWaitSeconds: number;
    }
  | {
      kind: "timed_out_killed";
      output: string;
      timeoutSeconds: number;
      shellExit?: { exitCode: number; afterSeconds: number };
    }
  | {
      kind: "bg_limit_exceeded";
      maxConcurrent: number;
      activeJobs: BackgroundJobSnapshot[];
      output: string;
    };

interface ActiveBgJob {
  snapshot: BackgroundJobSnapshot;
  child: ChildProcess;
  logFd: number | null;
  ttlTimer?: ReturnType<typeof setTimeout>;
  rssGuard?: ProcessGroupRssGuardHandle;
  postExitTimer?: ReturnType<typeof setTimeout>;
  settled: boolean;
  exited: boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  stdoutEnded: boolean;
  stderrEnded: boolean;
  finalizeClose: () => void;
}

/** 解析可选后台作业 TTL（默认 0 = 不限时，绑定 Worker 生命周期；显式配置 >= 30s 时生效） */
export function resolveBgJobTtlSec(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.FRUIT_BASH_BG_TTL_SEC?.trim();
  if (!raw) return 0;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.max(30, Math.floor(parsed));
}

/** 解析默认前台等待秒数（默认 45s；支持 `FRUIT_BASH_FG_TIMEOUT_SEC` 覆写，范围 0.2s..180s） */
export function resolveDefaultFgTimeoutSec(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.FRUIT_BASH_FG_TIMEOUT_SEC?.trim();
  if (!raw) return DEFAULT_BASH_FG_TIMEOUT_SEC;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0.2) return DEFAULT_BASH_FG_TIMEOUT_SEC;
  return Math.min(MAX_BASH_FG_TIMEOUT_SEC, parsed);
}

export function resolveDefaultShellConfig(): ShellLaunchConfig {
  if (process.platform === "win32") return { shell: process.env.COMSPEC || "cmd.exe", args: ["/d", "/s", "/c"] };
  for (const candidate of ["/bin/bash", "/usr/bin/bash", "/bin/sh"]) {
    if (fs.existsSync(candidate)) return { shell: candidate, args: ["-c"] };
  }
  return { shell: "sh", args: ["-c"] };
}

export function formatCompactBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

export function formatCompactElapsed(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0.0s";
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const totalSec = Math.floor(sec);
  return `${Math.floor(totalSec / 60)}m${totalSec % 60}s`;
}

function countNewlines(buf: Buffer): number {
  let count = 0;
  for (let i = 0; i < buf.length; i++) if (buf[i] === 0x0a) count += 1;
  return count;
}

function resolveExitCode(code: number | null, signal: NodeJS.Signals | null): number {
  if (typeof code === "number") return code;
  if (signal) {
    const sigNum = (osConstants.signals as Record<string, number>)[signal] ?? 0;
    return sigNum > 0 ? 128 + sigNum : 1;
  }
  return 1;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function safeUnlink(p?: string): void {
  if (!p) return;
  try { fs.unlinkSync(p); } catch { /* ignore */ }
}

function killProcessGroup(pid: number, signal: NodeJS.Signals): void {
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  if (process.platform !== "win32") {
    try { process.kill(-pid, signal); return; } catch { /* fall back to direct pid */ }
  }
  try { process.kill(pid, signal); } catch { /* already exited */ }
}

function killProcessGroupWithEscalation(pid: number, graceMs = KILL_ESCALATION_GRACE_MS): void {
  killProcessGroup(pid, "SIGTERM");
  const timer = setTimeout(() => {
    if (process.platform !== "win32") {
      try { process.kill(-pid, "SIGKILL"); } catch { /* group gone */ }
    }
    if (isPidAlive(pid)) killProcessGroup(pid, "SIGKILL");
  }, graceMs);
  timer.unref();
}

function formatBoundedForegroundOutput(
  text: string,
  totalLines: number,
  fullOutputPath?: string,
): { output: string; truncated: boolean; outputLines: number; outputBytes: number } {
  const bytes = Buffer.byteLength(text, "utf-8");
  const lines = text ? text.split("\n") : [];
  if (bytes <= DEFAULT_FG_MAX_BYTES && lines.length <= DEFAULT_FG_MAX_LINES && !fullOutputPath) {
    return { output: text, truncated: false, outputLines: lines.length, outputBytes: bytes };
  }
  let kept = lines.slice(-DEFAULT_FG_MAX_LINES);
  let joined = kept.join("\n");
  while (Buffer.byteLength(joined, "utf-8") > DEFAULT_FG_MAX_BYTES && kept.length > 1) {
    kept = kept.slice(Math.max(1, Math.floor(kept.length * 0.25)));
    joined = kept.join("\n");
  }
  if (Buffer.byteLength(joined, "utf-8") > DEFAULT_FG_MAX_BYTES) {
    const rawBuf = Buffer.from(joined, "utf-8");
    joined = rawBuf.subarray(rawBuf.length - DEFAULT_FG_MAX_BYTES).toString("utf-8");
  }
  const outputLines = kept.length;
  const outputBytes = Buffer.byteLength(joined, "utf-8");
  const startLine = Math.max(1, totalLines - outputLines + 1);
  const tailNote = fullOutputPath
    ? `\n\n[Showing lines ${startLine}-${totalLines} of ${totalLines}. Full output: ${fullOutputPath}]`
    : `\n\n[Showing lines ${startLine}-${totalLines} of ${totalLines} (${formatCompactBytes(DEFAULT_FG_MAX_BYTES)} limit).]`;
  return { output: `${joined}${tailNote}`, truncated: true, outputLines, outputBytes };
}

/** 格式化切入后台时的工具返回体（供 `env-and-scope-guard` 复用） */
export function formatBackgroundedToolText(res: Extract<BgExecResult, { kind: "backgrounded" }>): string {
  const header = res.explicit
    ? `[BACKGROUNDED] Started command directly in background.`
    : `[BACKGROUNDED] Command exceeded foreground wait (${res.fgWaitSeconds}s) and continues running in background (NOT killed).`;
  const lines = [
    header,
    `- job_id: ${res.jobId}`,
    `- pid: ${res.pid}`,
    `- log: ${res.logRelPath} (${formatCompactBytes(res.bytesWritten)}, ${res.linesWritten} lines written so far)`,
    `- control: You will automatically receive a [BG JOB DONE] notice when it finishes — DO NOT busy-poll with sleep loops. Work on other tasks, inspect partial output via \`read ${res.logRelPath}\`, or if you finish your turn while it is still running the harness will wait silently and wake you automatically on completion (run \`kill ${res.pid}\` first if you no longer need it).`,
  ];
  if (res.tailPreview.trim()) {
    lines.push("", `--- Last ${BG_HANDOFF_TAIL_LINES} lines of output so far ---`, res.tailPreview.trimEnd());
  }
  return lines.join("\n");
}

/** 格式化超出并发后台上限时的错误文本 */
export function formatBgLimitExceededText(res: Extract<BgExecResult, { kind: "bg_limit_exceeded" }>): string {
  const runningList = res.activeJobs
    .map((j) => `- ${j.jobId} (pid=${j.pid}, ${formatCompactElapsed((Date.now() - j.startedAtMs) / 1000)}, ${j.logRelPath}): ${j.commandPreview}`)
    .join("\n");
  const head = [
    `[BG JOB LIMIT] Cannot move command to background: ${res.activeJobs.length}/${res.maxConcurrent} background jobs are already running (new command was stopped).`,
    "Kill a stale background job with `kill <pid>` or wait for one to finish first:",
    runningList,
  ].join("\n");
  return res.output.trim() ? `${res.output.trimEnd()}\n\n${head}` : head;
}

/** 格式化后台作业完成触发的零轮询反应式唤醒消息（严守提示词注入边界：仅含纯 L0 元数据，绝不夹带不可信 stdout） */
export function formatBgWakeupMessage(notices: string[], activeSummary: string | null): string {
  const lines = [
    "[BG JOB WAKEUP] Background bash job(s) finished while you were waiting:",
    ...notices,
  ];
  if (activeSummary) lines.push(activeSummary);
  lines.push("", "Inspect the completed log file(s) via `read` or `grep` and proceed with your next step.");
  return lines.join("\n");
}

export class BackgroundJobManager {
  private readonly workerDir: string;
  private readonly maxConcurrentBgJobs: number;
  private readonly maxLogBytes: number;
  private readonly defaultFgTimeoutSec: number;
  private readonly maxFgTimeoutSec: number;
  private readonly shortProbeKillThresholdSec: number;
  private readonly bgTtlSec: number;
  private readonly maxCommandRssMb: number;
  private readonly rssPollIntervalMs: number;
  private readonly shellConfig: ShellLaunchConfig;
  private readonly commandWrapper?: (binary: string, args: string[], cwd: string) => { command: string; args: string[] };

  private nextJobSeq = 0;
  private nextSpillSeq = 0;
  private readonly activeJobs = new Map<string, ActiveBgJob>();
  private readonly activeForegroundPids = new Set<number>();
  private readonly tempSpillFiles = new Set<string>();
  private readonly completedNotices: string[] = [];
  private readonly completionWaiters = new Set<() => void>();

  constructor(opts: BackgroundJobManagerOptions) {
    this.workerDir = opts.workerDir;
    this.maxConcurrentBgJobs = Math.max(1, opts.maxConcurrentBgJobs ?? DEFAULT_MAX_CONCURRENT_BG_JOBS);
    this.maxLogBytes = Math.max(64 * 1024, opts.maxLogBytes ?? DEFAULT_MAX_BG_LOG_BYTES);
    this.defaultFgTimeoutSec = opts.defaultFgTimeoutSec ?? resolveDefaultFgTimeoutSec();
    this.maxFgTimeoutSec = Math.max(this.defaultFgTimeoutSec, opts.maxFgTimeoutSec ?? MAX_BASH_FG_TIMEOUT_SEC);
    this.shortProbeKillThresholdSec = opts.shortProbeKillThresholdSec ?? SHORT_PROBE_KILL_THRESHOLD_SEC;
    this.bgTtlSec = opts.bgTtlSec ?? resolveBgJobTtlSec();
    this.maxCommandRssMb = opts.maxCommandRssMb ?? resolveBashCommandMaxRssMb();
    this.rssPollIntervalMs = Math.max(100, opts.rssPollIntervalMs ?? 750);
    this.shellConfig = opts.shellConfig ?? resolveDefaultShellConfig();
    this.commandWrapper = opts.commandWrapper;
  }

  getActiveJobs(): BackgroundJobSnapshot[] {
    return Array.from(this.activeJobs.values()).map((j) => ({ ...j.snapshot }));
  }

  getActiveCount(): number {
    return this.activeJobs.size;
  }

  /** 返回所有运行中后台作业累计写入日志的总字节数，供 `agent_before_settle` 区分有产出作业与静默常驻 server */
  getTotalActiveBytesWritten(): number {
    let total = 0;
    for (const { snapshot } of this.activeJobs.values()) {
      total += snapshot.bytesWritten;
    }
    return total;
  }

  /** 是否存在尚未被消费的后台完成通知 */
  hasPendingCompletedNotices(): boolean {
    return this.completedNotices.length > 0;
  }

  /** 取出并清空已完成后台作业的纯 L0 元数据通知（单次投递，严禁夹带不可信 stdout） */
  drainCompletedNotices(): string[] {
    return this.completedNotices.length > 0 ? this.completedNotices.splice(0, this.completedNotices.length) : [];
  }

  /** 事件驱动等待任意后台作业完成或单个切片超时（零轮询开销，后台作业退出瞬间 0ms 唤醒） */
  waitForNextCompletion(timeoutMs = 1_000): Promise<boolean> {
    if (this.completedNotices.length > 0 || this.activeJobs.size === 0) {
      return Promise.resolve(this.completedNotices.length > 0);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (completed: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.completionWaiters.delete(onNotify);
        resolve(completed);
      };
      const onNotify = () => done(this.completedNotices.length > 0);
      this.completionWaiters.add(onNotify);
      const timer = setTimeout(() => done(this.completedNotices.length > 0), Math.max(20, timeoutMs));
    });
  }

  private notifyCompletionWaiters(): void {
    if (this.completionWaiters.size === 0) return;
    const waiters = Array.from(this.completionWaiters);
    this.completionWaiters.clear();
    for (const wake of waiters) wake();
  }

  /** 仅当存在运行中后台作业时返回单行紧凑摘要，无作业时返回 null（零额外 Token 噪音） */
  formatActiveSummary(nowMs = Date.now()): string | null {
    if (this.activeJobs.size === 0) return null;
    const items = Array.from(this.activeJobs.values()).map(({ snapshot }) => {
      const elapsed = formatCompactElapsed((nowMs - snapshot.startedAtMs) / 1000);
      return `${snapshot.jobId}(pid=${snapshot.pid}, ${elapsed}, ${snapshot.logRelPath})`;
    });
    return `[BG JOBS] ${items.length} running: ${items.join(" | ")}`;
  }

  private allocateBgLogPaths(): { jobId: string; logRelPath: string; logAbsPath: string } {
    this.nextJobSeq += 1;
    const jobId = `bg_${this.nextJobSeq}`;
    const bgDir = path.join(this.workerDir, "bg_jobs");
    fs.mkdirSync(bgDir, { recursive: true });
    return { jobId, logRelPath: path.posix.join("bg_jobs", `${jobId}.log`), logAbsPath: path.join(bgDir, `${jobId}.log`) };
  }

  /** 无损搬迁前台已累积输出（或 spill 临时文件）到 `bg_jobs/bg_<N>.log` 并强制遵守 `maxLogBytes` */
  private seedInitialBgLog(
    logAbsPath: string,
    initialChunks: Buffer[],
    initialSpillPath?: string,
  ): { bytesWritten: number; logTruncated: boolean } {
    if (initialSpillPath && fs.existsSync(initialSpillPath)) {
      try {
        const stat = fs.statSync(initialSpillPath);
        if (stat.size <= this.maxLogBytes) {
          fs.copyFileSync(initialSpillPath, logAbsPath);
          return { bytesWritten: stat.size, logTruncated: false };
        }
        const fdIn = fs.openSync(initialSpillPath, "r");
        try {
          const buf = Buffer.allocUnsafe(this.maxLogBytes);
          const n = fs.readSync(fdIn, buf, 0, this.maxLogBytes, 0);
          fs.writeFileSync(logAbsPath, buf.subarray(0, n));
          fs.appendFileSync(logAbsPath, LOG_TRUNCATED_BANNER, "utf-8");
          return { bytesWritten: n, logTruncated: true };
        } finally {
          fs.closeSync(fdIn);
        }
      } catch {
        fs.writeFileSync(logAbsPath, "", "utf-8");
        return { bytesWritten: 0, logTruncated: false };
      } finally {
        safeUnlink(initialSpillPath);
      }
    }
    if (initialChunks.length > 0) {
      const merged = Buffer.concat(initialChunks);
      if (merged.length <= this.maxLogBytes) {
        fs.writeFileSync(logAbsPath, merged);
        return { bytesWritten: merged.length, logTruncated: false };
      }
      fs.writeFileSync(logAbsPath, merged.subarray(0, this.maxLogBytes));
      fs.appendFileSync(logAbsPath, LOG_TRUNCATED_BANNER, "utf-8");
      return { bytesWritten: this.maxLogBytes, logTruncated: true };
    }
    fs.writeFileSync(logAbsPath, "", "utf-8");
    return { bytesWritten: 0, logTruncated: false };
  }

  /** 将已启动的活跃子进程正式纳管为后台作业，同步追加落盘直至退出并推入 `[BG JOB DONE]` */
  private attachBackgroundJob(params: {
    child: ChildProcess;
    command: string;
    startedAtMs: number;
    initialChunks: Buffer[];
    initialSpillPath?: string;
    initialLines: number;
  }): BackgroundJobSnapshot {
    const { jobId, logRelPath, logAbsPath } = this.allocateBgLogPaths();
    const pid = params.child.pid ?? 0;
    const seeded = this.seedInitialBgLog(logAbsPath, params.initialChunks, params.initialSpillPath);

    // 同步文件描述符追加写入：保证 Agent 随时 `read bg_jobs/bg_N.log` 或刚收到 `[BG JOB DONE]` 时零缓冲竞态
    let logFd: number | null = null;
    let logTruncated = seeded.logTruncated;
    if (!logTruncated) {
      try { logFd = fs.openSync(logAbsPath, "a"); } catch { logTruncated = true; }
    }

    const snapshot: BackgroundJobSnapshot = {
      jobId,
      pid,
      commandPreview: params.command.replace(/\s+/g, " ").trim().slice(0, 80),
      logRelPath,
      logAbsPath,
      startedAtMs: params.startedAtMs,
      bytesWritten: seeded.bytesWritten,
      linesWritten: params.initialLines,
      logTruncated,
      status: "running",
    };

    const job: ActiveBgJob = {
      snapshot,
      child: params.child,
      logFd,
      settled: false,
      exited: params.child.exitCode !== null || params.child.signalCode !== null,
      exitCode: params.child.exitCode,
      signalCode: params.child.signalCode,
      stdoutEnded: params.child.stdout === null || params.child.stdout.readableEnded,
      stderrEnded: params.child.stderr === null || params.child.stderr.readableEnded,
      finalizeClose: () => {},
    };

    const closeLogFd = (): void => {
      if (job.logFd !== null) {
        try { fs.closeSync(job.logFd); } catch { /* ignore */ }
        job.logFd = null;
      }
    };

    const appendToLog = (chunk: Buffer): void => {
      snapshot.linesWritten += countNewlines(chunk);
      if (snapshot.logTruncated || job.logFd === null) return; // 封顶后只排空管道防子进程阻塞
      const remaining = this.maxLogBytes - snapshot.bytesWritten;
      if (chunk.length <= remaining) {
        snapshot.bytesWritten += chunk.length;
        try { fs.writeSync(job.logFd, chunk); } catch { snapshot.logTruncated = true; closeLogFd(); }
      } else {
        if (remaining > 0) {
          snapshot.bytesWritten += remaining;
          try { fs.writeSync(job.logFd, chunk.subarray(0, remaining)); } catch { /* ignore */ }
        }
        snapshot.logTruncated = true;
        try { fs.writeSync(job.logFd, LOG_TRUNCATED_BANNER); } catch { /* ignore */ }
        closeLogFd();
      }
    };

    const finalizeJob = (): void => {
      if (job.settled) return;
      job.settled = true;
      if (job.ttlTimer) { clearTimeout(job.ttlTimer); job.ttlTimer = undefined; }
      if (job.rssGuard) { job.rssGuard.stop(); job.rssGuard = undefined; }
      if (job.postExitTimer) { clearTimeout(job.postExitTimer); job.postExitTimer = undefined; }
      params.child.stdout?.removeListener("data", onData);
      params.child.stderr?.removeListener("data", onData);
      params.child.stdout?.removeListener("end", onStdoutEnd);
      params.child.stderr?.removeListener("end", onStderrEnd);
      params.child.removeListener("exit", onExit);
      params.child.removeListener("close", onClose);
      params.child.stdout?.destroy();
      params.child.stderr?.destroy();
      closeLogFd();
      snapshot.endedAtMs = Date.now();
      snapshot.exitCode = job.exitCode;
      snapshot.signalCode = job.signalCode;
      this.activeJobs.delete(jobId);

      if (snapshot.status === "killed_shutdown") {
        this.notifyCompletionWaiters();
        return;
      }
      const elapsedStr = formatCompactElapsed((snapshot.endedAtMs - snapshot.startedAtMs) / 1000);
      const sizeStr = formatCompactBytes(snapshot.bytesWritten);
      const truncSuffix = snapshot.logTruncated ? ", truncated" : "";
      if (snapshot.status === "killed_ttl") {
        this.completedNotices.push(
          `[BG JOB KILLED (TTL ${this.bgTtlSec}s)] ${jobId} (pid=${pid}, ${elapsedStr}, ${sizeStr}/${snapshot.linesWritten}L${truncSuffix}) -> read ${logRelPath}`,
        );
      } else if (snapshot.status === "killed_oom") {
        this.completedNotices.push(
          `[BG JOB KILLED (OOM >${this.maxCommandRssMb}MB RSS, observed ${snapshot.oomObservedMb ?? "?"}MB)] ${jobId} (pid=${pid}, ${elapsedStr}, ${sizeStr}/${snapshot.linesWritten}L${truncSuffix}) -> read ${logRelPath}`,
        );
      } else {
        snapshot.status = "exited";
        const resolved = resolveExitCode(job.exitCode, job.signalCode);
        const sigPart = job.signalCode ? `/${job.signalCode}` : "";
        const oomTag = resolved === 137 && this.maxCommandRssMb > 0 ? ", possible OOM" : "";
        this.completedNotices.push(
          `[BG JOB DONE] ${jobId} (pid=${pid}, exit=${resolved}${sigPart}${oomTag}, ${elapsedStr}, ${sizeStr}/${snapshot.linesWritten}L${truncSuffix}) -> read ${logRelPath}`,
        );
      }
      this.notifyCompletionWaiters();
    };
    job.finalizeClose = finalizeJob;

    const armPostExitGrace = (): void => {
      if (job.postExitTimer) clearTimeout(job.postExitTimer);
      job.postExitTimer = setTimeout(() => finalizeJob(), EXIT_STDIO_GRACE_MS);
      job.postExitTimer.unref();
    };
    const maybeFinalize = (): void => { if (job.exited && !job.settled && job.stdoutEnded && job.stderrEnded) finalizeJob(); };
    const onData = (chunk: Buffer): void => { appendToLog(chunk); if (job.exited && !job.settled) armPostExitGrace(); };
    const onStdoutEnd = (): void => { job.stdoutEnded = true; maybeFinalize(); };
    const onStderrEnd = (): void => { job.stderrEnded = true; maybeFinalize(); };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      job.exited = true;
      job.exitCode = code;
      job.signalCode = signal;
      // Agent `kill <pid>` 杀掉复合命令 shell 组长时同步清扫同组孙进程，杜绝孤儿
      if (signal !== null && pid > 1) killProcessGroup(pid, "SIGTERM");
      maybeFinalize();
      if (!job.settled) armPostExitGrace();
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      job.exited = true;
      if (job.exitCode === null) job.exitCode = code;
      if (job.signalCode === null) job.signalCode = signal;
      finalizeJob();
    };

    params.child.stdout?.on("data", onData);
    params.child.stderr?.on("data", onData);
    params.child.stdout?.once("end", onStdoutEnd);
    params.child.stderr?.once("end", onStderrEnd);
    params.child.once("exit", onExit);
    params.child.once("close", onClose);

    // 仅显式配置正 TTL（FRUIT_BASH_BG_TTL_SEC >= 30）时启用超时定时器；默认 0 不限时
    if (this.bgTtlSec > 0) {
      job.ttlTimer = setTimeout(() => {
        if (job.settled) return;
        snapshot.status = "killed_ttl";
        if (pid > 1) killProcessGroupWithEscalation(pid);
      }, this.bgTtlSec * 1000);
      job.ttlTimer.unref();
    }

    if (this.maxCommandRssMb > 0 && pid > 1) {
      job.rssGuard = startProcessGroupRssGuard({
        pid,
        maxRssMb: this.maxCommandRssMb,
        intervalMs: this.rssPollIntervalMs,
        onExceeded: (observedMb, limitMb) => {
          if (job.settled) return;
          snapshot.status = "killed_oom";
          snapshot.oomObservedMb = observedMb;
          if (job.logFd !== null && !snapshot.logTruncated) {
            try { fs.writeSync(job.logFd, `\n\n${formatMemoryLimitBanner(observedMb, limitMb)}\n`); } catch { /* ignore */ }
          }
          killProcessGroupWithEscalation(pid);
        },
      });
    }

    this.activeJobs.set(jobId, job);
    if (job.exited) {
      maybeFinalize();
      if (!job.settled) armPostExitGrace();
    }
    return { ...snapshot };
  }

  /** 执行单条 bash 命令：快命令同步返回，长命令无损转后台，显式短超时探活到期强杀 */
  async runCommand(opts: RunBashCommandOptions): Promise<BgExecResult> {
    if (opts.signal?.aborted) throw new Error("aborted");
    if (!fs.existsSync(opts.cwd)) {
      throw new Error(`Working directory does not exist: ${opts.cwd}\nCannot execute bash commands.`);
    }

    const launchCommand = wrapCommandWithOomScoreAdj(opts.command, this.shellConfig.shell, 800);
    const launch = this.commandWrapper
      ? this.commandWrapper(this.shellConfig.shell, [...this.shellConfig.args, launchCommand], opts.cwd)
      : { command: this.shellConfig.shell, args: [...this.shellConfig.args, launchCommand] };

    if (opts.background === true) {
      if (this.activeJobs.size >= this.maxConcurrentBgJobs) {
        return { kind: "bg_limit_exceeded", maxConcurrent: this.maxConcurrentBgJobs, activeJobs: this.getActiveJobs(), output: "" };
      }
      const startedAtMs = Date.now();
      const child = spawn(launch.command, launch.args, {
        cwd: opts.cwd,
        detached: process.platform !== "win32",
        env: opts.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      await new Promise<void>((resolve, reject) => {
        const onErr = (err: Error) => { child.removeListener("spawn", onSpawn); reject(err); };
        const onSpawn = () => { child.removeListener("error", onErr); resolve(); };
        child.once("error", onErr);
        child.once("spawn", onSpawn);
      });
      const snap = this.attachBackgroundJob({ child, command: opts.command, startedAtMs, initialChunks: [], initialLines: 0 });
      return {
        kind: "backgrounded",
        explicit: true,
        jobId: snap.jobId,
        pid: snap.pid,
        logRelPath: snap.logRelPath,
        logAbsPath: snap.logAbsPath,
        elapsedSeconds: 0,
        bytesWritten: snap.bytesWritten,
        linesWritten: snap.linesWritten,
        tailPreview: "",
        fgWaitSeconds: 0,
      };
    }

    const explicitTimeoutSec =
      typeof opts.timeoutSec === "number" && Number.isFinite(opts.timeoutSec) && opts.timeoutSec > 0 ? opts.timeoutSec : undefined;
    const isShortProbe = explicitTimeoutSec !== undefined && explicitTimeoutSec < this.shortProbeKillThresholdSec;
    const fgWaitSec = explicitTimeoutSec !== undefined ? Math.min(explicitTimeoutSec, this.maxFgTimeoutSec) : this.defaultFgTimeoutSec;

    const startedAtMs = Date.now();
    const child = spawn(launch.command, launch.args, {
      cwd: opts.cwd,
      detached: process.platform !== "win32",
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const childPid = child.pid ?? 0;
    if (childPid > 1) this.activeForegroundPids.add(childPid);

    let fgChunks: Buffer[] = [];
    let fgTailChunks: Buffer[] = [];
    let fgTailBytes = 0;
    let totalBytes = 0;
    let totalLines = 0;
    let spillPath: string | undefined;
    let spillStream: fs.WriteStream | undefined;

    const ensureSpillOpen = (): void => {
      if (spillStream) return;
      this.nextSpillSeq += 1;
      spillPath = path.join(os.tmpdir(), `fruit-bash-${process.pid}-${this.nextSpillSeq}.log`);
      this.tempSpillFiles.add(spillPath);
      spillStream = fs.createWriteStream(spillPath, { flags: "w" });
      spillStream.on("error", () => { spillStream = undefined; });
      for (const prev of fgChunks) spillStream.write(prev);
      fgChunks = [];
    };

    const closeSpillStream = async (): Promise<void> => {
      if (!spillStream) return;
      const stream = spillStream;
      spillStream = undefined;
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        stream.once("finish", finish);
        stream.once("error", finish);
        try { stream.end(); } catch { finish(); }
        const t = setTimeout(finish, 250);
        t.unref();
      });
    };

    return await new Promise<BgExecResult>((resolve, reject) => {
      let settled = false;
      let exited = false;
      let exitCode: number | null = null;
      let signalCode: NodeJS.Signals | null = null;
      let shellExitedAfterMs: number | undefined;
      let stdoutEnded = child.stdout === null;
      let stderrEnded = child.stderr === null;
      let fgTimer: ReturnType<typeof setTimeout> | undefined;
      let postExitTimer: ReturnType<typeof setTimeout> | undefined;
      let fgOomKilled: { observedMb: number; limitMb: number } | null = null;
      const fgRssGuard = startProcessGroupRssGuard({
        pid: childPid,
        maxRssMb: this.maxCommandRssMb,
        intervalMs: this.rssPollIntervalMs,
        onExceeded: (observedMb, limitMb) => {
          if (settled || exited) return;
          fgOomKilled = { observedMb, limitMb };
          killProcessGroupWithEscalation(childPid);
        },
      });

      const detachFg = (): void => {
        fgRssGuard.stop();
        if (fgTimer) { clearTimeout(fgTimer); fgTimer = undefined; }
        if (postExitTimer) { clearTimeout(postExitTimer); postExitTimer = undefined; }
        if (childPid > 1) this.activeForegroundPids.delete(childPid);
        opts.signal?.removeEventListener("abort", onAbort);
        child.stdout?.removeListener("data", onData);
        child.stderr?.removeListener("data", onData);
        child.stdout?.removeListener("end", onStdoutEnd);
        child.stderr?.removeListener("end", onStderrEnd);
        child.removeListener("error", onError);
        child.removeListener("exit", onExit);
        child.removeListener("close", onClose);
      };

      const killAndDrainFg = async (): Promise<string> => {
        if (childPid > 1) killProcessGroupWithEscalation(childPid);
        child.stdout?.destroy();
        child.stderr?.destroy();
        await closeSpillStream();
        safeUnlink(spillPath);
        if (spillPath) this.tempSpillFiles.delete(spillPath);
        return Buffer.concat(fgTailChunks).toString("utf-8");
      };

      const finishCompleted = async (): Promise<void> => {
        if (settled) return;
        settled = true;
        detachFg();
        child.stdout?.destroy();
        child.stderr?.destroy();
        await closeSpillStream();
        if (opts.signal?.aborted) {
          safeUnlink(spillPath);
          if (spillPath) this.tempSpillFiles.delete(spillPath);
          reject(new Error("aborted"));
          return;
        }
        const wallTimeSeconds = Math.round((Date.now() - startedAtMs) / 100) / 10;
        const resolvedCode = fgOomKilled ? 137 : resolveExitCode(exitCode, signalCode);
        const tailText = Buffer.concat(fgTailChunks).toString("utf-8");
        const effectiveLines = totalBytes > 0 ? Math.max(1, totalLines + (tailText.endsWith("\n") ? 0 : 1)) : 0;
        const formatted = formatBoundedForegroundOutput(tailText, effectiveLines, spillPath);
        const memNote = fgOomKilled
          ? formatMemoryLimitBanner(fgOomKilled.observedMb, fgOomKilled.limitMb)
          : formatExit137MemoryHint(resolvedCode, signalCode, this.maxCommandRssMb);
        const finalOutput = memNote
          ? formatted.output.trim()
            ? `${formatted.output.trimEnd()}\n\n${memNote}`
            : memNote
          : formatted.output;
        resolve({
          kind: "completed",
          exitCode: resolvedCode,
          output: finalOutput,
          truncated: formatted.truncated,
          totalLines: effectiveLines,
          outputLines: formatted.outputLines,
          outputBytes: formatted.outputBytes,
          fullOutputPath: spillPath,
          wallTimeSeconds,
        });
      };

      const armPostExitGrace = (): void => {
        if (postExitTimer) clearTimeout(postExitTimer);
        postExitTimer = setTimeout(() => { void finishCompleted(); }, EXIT_STDIO_GRACE_MS);
        postExitTimer.unref();
      };
      const maybeFinish = (): void => { if (exited && !settled && stdoutEnded && stderrEnded) void finishCompleted(); };
      const onData = (chunk: Buffer): void => {
        totalBytes += chunk.length;
        totalLines += countNewlines(chunk);
        fgTailChunks.push(chunk);
        fgTailBytes += chunk.length;
        while (fgTailBytes > FOREGROUND_TAIL_RING_BYTES && fgTailChunks.length > 1) {
          fgTailBytes -= fgTailChunks.shift()!.length;
        }
        if (spillStream) spillStream.write(chunk);
        else {
          fgChunks.push(chunk);
          if (totalBytes > FOREGROUND_SPILL_THRESHOLD_BYTES) ensureSpillOpen();
        }
        opts.onData?.(chunk);
        if (exited && !settled) armPostExitGrace();
      };
      const onStdoutEnd = (): void => { stdoutEnded = true; maybeFinish(); };
      const onStderrEnd = (): void => { stderrEnded = true; maybeFinish(); };
      const onError = (err: Error): void => {
        if (settled) return;
        settled = true;
        detachFg();
        void closeSpillStream().finally(() => { safeUnlink(spillPath); reject(err); });
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
        exited = true;
        exitCode = code;
        signalCode = signal;
        shellExitedAfterMs = Date.now() - startedAtMs;
        maybeFinish();
        if (!settled) armPostExitGrace();
      };
      const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
        exited = true;
        if (exitCode === null) exitCode = code;
        if (signalCode === null) signalCode = signal;
        void finishCompleted();
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        detachFg();
        void killAndDrainFg().finally(() => reject(new Error("aborted")));
      };

      const onFgTimeout = async (): Promise<void> => {
        if (settled) return;
        settled = true;
        detachFg();

        if (isShortProbe) {
          const tailText = await killAndDrainFg();
          resolve({
            kind: "timed_out_killed",
            output: tailText,
            timeoutSeconds: explicitTimeoutSec!,
            ...(shellExitedAfterMs !== undefined
              ? { shellExit: { exitCode: resolveExitCode(exitCode, signalCode), afterSeconds: Math.round(shellExitedAfterMs / 100) / 10 } }
              : {}),
          });
          return;
        }

        if (this.activeJobs.size >= this.maxConcurrentBgJobs) {
          const tailText = await killAndDrainFg();
          resolve({ kind: "bg_limit_exceeded", maxConcurrent: this.maxConcurrentBgJobs, activeJobs: this.getActiveJobs(), output: tailText });
          return;
        }

        // 非破坏性前台转后台：先暂停管道并刷盘 spill 文件，再将活进程零丢字节无缝移交后台纳管
        child.stdout?.pause();
        child.stderr?.pause();
        await closeSpillStream();
        if (spillPath) this.tempSpillFiles.delete(spillPath);
        const tailText = Buffer.concat(fgTailChunks).toString("utf-8");
        const snap = this.attachBackgroundJob({
          child,
          command: opts.command,
          startedAtMs,
          initialChunks: fgChunks,
          initialSpillPath: spillPath,
          initialLines: totalLines,
        });
        child.stdout?.resume();
        child.stderr?.resume();
        fgChunks = [];
        fgTailChunks = [];
        const tailLines = tailText ? tailText.split("\n").slice(-BG_HANDOFF_TAIL_LINES).join("\n") : "";
        resolve({
          kind: "backgrounded",
          explicit: false,
          jobId: snap.jobId,
          pid: snap.pid,
          logRelPath: snap.logRelPath,
          logAbsPath: snap.logAbsPath,
          elapsedSeconds: Math.round((Date.now() - startedAtMs) / 100) / 10,
          bytesWritten: snap.bytesWritten,
          linesWritten: snap.linesWritten,
          tailPreview: tailLines,
          fgWaitSeconds: fgWaitSec,
        });
      };

      child.stdout?.on("data", onData);
      child.stderr?.on("data", onData);
      child.stdout?.once("end", onStdoutEnd);
      child.stderr?.once("end", onStderrEnd);
      child.once("error", onError);
      child.once("exit", onExit);
      child.once("close", onClose);
      if (opts.signal) {
        if (opts.signal.aborted) { onAbort(); return; }
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }
      fgTimer = setTimeout(() => { void onFgTimeout(); }, Math.max(50, Math.round(fgWaitSec * 1000)));
      fgTimer.unref();
    });
  }

  private cleanupTempSpillFiles(): void {
    for (const f of this.tempSpillFiles) safeUnlink(f);
    this.tempSpillFiles.clear();
  }

  /** 会话退出时异步回收全部活跃后台与前台进程组（`SIGTERM` -> `SIGKILL`），保证零孤儿残留 */
  async killAll(graceMs = 350): Promise<void> {
    this.notifyCompletionWaiters();
    this.cleanupTempSpillFiles();
    const pidsToKill = new Set<number>(this.activeForegroundPids);
    for (const job of Array.from(this.activeJobs.values())) {
      job.snapshot.status = "killed_shutdown";
      if (job.snapshot.pid > 1) pidsToKill.add(job.snapshot.pid);
      job.finalizeClose();
    }
    this.activeForegroundPids.clear();
    if (pidsToKill.size === 0) return;

    for (const pid of pidsToKill) killProcessGroup(pid, "SIGTERM");
    const deadline = Date.now() + Math.max(50, graceMs);
    while (Date.now() < deadline) {
      if (!Array.from(pidsToKill).some((pid) => isPidAlive(pid))) break;
      await new Promise<void>((r) => setTimeout(r, 40));
    }
    for (const pid of pidsToKill) {
      if (process.platform !== "win32") {
        try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
      }
      if (isPidAlive(pid)) killProcessGroup(pid, "SIGKILL");
    }
  }

  /** 进程 `exit` 事件的同步最后防线：立刻向所有仍存活进程组发 `SIGTERM` */
  killAllSync(): void {
    this.notifyCompletionWaiters();
    this.cleanupTempSpillFiles();
    for (const pid of this.activeForegroundPids) killProcessGroup(pid, "SIGTERM");
    this.activeForegroundPids.clear();
    for (const job of Array.from(this.activeJobs.values())) {
      job.snapshot.status = "killed_shutdown";
      if (job.snapshot.pid > 1) killProcessGroup(job.snapshot.pid, "SIGTERM");
      job.finalizeClose();
    }
  }
}
