/**
 * 三层 OOM 爆炸半径隔离模块（Linux Cgroup v2 + 内核受害者优先级 + 跨平台物理 RSS 看门狗）：
 *
 * 为什么绝不用 `ulimit -v`（RLIMIT_AS）？
 * - Node.js（V8 虚拟保留 ~43GB）、JVM/JADX、Go（ffuf/httpx/chisel/gost）、Chromium 与 GDB 会预先
 *   `mmap` 数十 GB 虚拟地址空间（VSZ），而实际物理内存（RSS）仅几十至几百 MB；设置 `RLIMIT_AS`
 *   会导致这些正常安全工具启动即崩（`cannot reserve memory`）。
 *
 * 三层互补防线（全部针对真实物理内存，零 VSZ 误杀）：
 * 1. **Layer A（Linux systemd user cgroup v2 瞬态 scope）**：为每个 Worker 套独立
 *    `MemoryMax` + `MemorySwapMax` + `TasksMax` + `OOMPolicy=continue`，单个失控 `python3`/`gdb`/`z3`
 *    超限时由内核瞬杀该子进程（exit 137），Worker `pi`、L0 主控、`tmux` 与其他并发槽位全部零波及；
 * 2. **Layer B（Linux `oom_score_adj` 优先级分层）**：L0 保持 `0`，Worker `pi` 设为 `+300`，
 *    `bash` 子命令设为 `+800`；即使在无 systemd 的 Docker/Hosted 容器内发生全局 OOM，内核也必先杀失控子命令；
 * 3. **Layer C（跨平台活跃进程组 RSS 看门狗）**：在 `BackgroundJobManager` 内周期采样命令进程组真实
 *    物理 RSS（Linux 零 fork 读 `/proc`，macOS 调 `ps`），超限时精准清理该命令进程组并向模型输出可操作诊断。
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";

const DEFAULT_MIN_WORKER_MEM_MB = 2048;
const DEFAULT_MAX_WORKER_MEM_MB = 6144;
const DEFAULT_WORKER_MEM_RATIO = 0.3;
const DEFAULT_TASKS_MAX = 512;

let cachedSystemdUserScope: boolean | undefined;

export function resetResourceLimitsCacheForTests(): void {
  cachedSystemdUserScope = undefined;
}

function parseOptionalMemMb(raw: string | undefined, minMb: number, maxMb: number): number | undefined {
  if (raw === undefined) return undefined;
  const t = raw.trim().toLowerCase();
  if (!t) return undefined;
  if (t === "0" || t === "off" || t === "false" || t === "none") return 0;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return Math.max(minMb, Math.min(maxMb, Math.floor(n)));
}

/**
 * 解析单 Worker 物理内存上限（MB）：
 * - 显式 `FRUIT_WORKER_MAX_MEM_MB` 优先（`0` 关闭，正值夹紧至 `[512, 32768]`）；
 * - 默认按宿主物理总内存 30% 自动推导并夹紧在 `[2048, 6144]` MB（例如 15 GiB 机器默认 4608 MB），
 *   确保多槽并发时单题失控不会撑爆整机或拖垮 L0 控制面。
 */
export function resolveWorkerMaxMemoryMb(env: NodeJS.ProcessEnv = process.env, totalMemBytes = os.totalmem()): number {
  const explicit = parseOptionalMemMb(env.FRUIT_WORKER_MAX_MEM_MB, 512, 32_768);
  if (explicit !== undefined) return explicit;
  const hostMb = Math.floor(totalMemBytes / (1024 * 1024));
  const scaled = Math.floor(hostMb * DEFAULT_WORKER_MEM_RATIO);
  return Math.max(DEFAULT_MIN_WORKER_MEM_MB, Math.min(DEFAULT_MAX_WORKER_MEM_MB, scaled));
}

/**
 * 解析单条 `bash` 命令进程组的物理 RSS 上限（MB）：
 * - 显式 `FRUIT_BASH_MAX_MEM_MB` 优先（`0` 关闭，正值允许最低 64 MB 便于测试与精细压测）；
 * - 默认略低于 Worker cgroup 硬顶（`workerMaxMb - 512`，最低 1024 MB），使 RSS 看门狗优先给出清晰诊断，
 *   同时在无 systemd 的容器/macOS 环境下充当主防线。
 */
export function resolveBashCommandMaxRssMb(env: NodeJS.ProcessEnv = process.env, totalMemBytes = os.totalmem()): number {
  const explicit = parseOptionalMemMb(env.FRUIT_BASH_MAX_MEM_MB, 64, 32_768);
  if (explicit !== undefined) return explicit;
  const workerMax = resolveWorkerMaxMemoryMb(env, totalMemBytes);
  if (workerMax <= 0) return 0;
  return Math.max(1024, workerMax - 512);
}

/**
 * 探测当前 Linux 宿主是否支持非特权 `systemd-run --user --scope`（带 cgroup v2 `MemoryMax` + `OOMPolicy=continue`）。
 * 结果全局缓存一次；容器/macOS 或设置 `FRUIT_DISABLE_CGROUP=1` 时快速返回 false。
 */
export function supportsSystemdUserScope(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env === process.env && cachedSystemdUserScope !== undefined) return cachedSystemdUserScope;
  if (process.platform !== "linux" || env.FRUIT_DISABLE_CGROUP === "1" || resolveWorkerMaxMemoryMb(env) <= 0) {
    if (env === process.env) cachedSystemdUserScope = false;
    return false;
  }
  let ok = false;
  try {
    const r = spawnSync(
      "systemd-run",
      [
        "--user",
        "--scope",
        "--quiet",
        "-p",
        "MemoryMax=64M",
        "-p",
        "MemorySwapMax=0",
        "-p",
        "OOMPolicy=continue",
        "--",
        "true",
      ],
      { timeout: 1_500, stdio: "ignore", env },
    );
    ok = r.status === 0;
  } catch {
    ok = false;
  }
  if (env === process.env) cachedSystemdUserScope = ok;
  return ok;
}

export interface CgroupLaunchOptions {
  maxMemoryMb: number;
  maxSwapMb?: number;
  tasksMax?: number;
}

/** 构造 systemd user cgroup v2 瞬态 scope 包装命令（`OOMPolicy=continue` 确保内核 OOM 仅杀子进程不连累 Worker/L0） */
export function buildCgroupScopedLaunch(
  command: string,
  args: string[],
  opts: CgroupLaunchOptions,
): { command: string; args: string[] } {
  const memMb = Math.max(64, Math.floor(opts.maxMemoryMb));
  const swapMb = opts.maxSwapMb ?? Math.min(512, Math.max(128, Math.floor(memMb / 8)));
  const tasksMax = Math.max(64, Math.floor(opts.tasksMax ?? DEFAULT_TASKS_MAX));
  return {
    command: "systemd-run",
    args: [
      "--user",
      "--scope",
      "--quiet",
      "-p",
      `MemoryMax=${memMb}M`,
      "-p",
      `MemorySwapMax=${swapMb}M`,
      "-p",
      "OOMPolicy=continue",
      "-p",
      `TasksMax=${tasksMax}`,
      "--",
      command,
      ...args,
    ],
  };
}

/**
 * 调整当前 Linux 进程的内核 OOM 受害者优先级（非特权用户允许调高至 `0..1000`）：
 * L0 保持 0，Worker Pi 设为 +300，bash 子命令设为 +800，确保全局内存紧张时内核优先淘汰失控子命令。
 */
export function setProcessOomScoreAdj(score: number): boolean {
  if (process.platform !== "linux") return false;
  const clamped = Math.max(0, Math.min(1000, Math.floor(score)));
  try {
    fs.writeFileSync("/proc/self/oom_score_adj", `${clamped}\n`, "utf-8");
    return true;
  } catch {
    return false;
  }
}

/**
 * 为 Linux POSIX shell 命令前置独立一行 `oom_score_adj` 设置：
 * 首行恒返回 0 且静音，次行从第 0 列原样执行用户命令，不破坏 heredoc、`set -e` 或最终退出码 `$?`。
 */
export function wrapCommandWithOomScoreAdj(command: string, shellPath: string, score = 800): string {
  if (process.platform !== "linux" || !command) return command;
  if (/(?:cmd|powershell|pwsh)(?:\.exe)?$/i.test(shellPath)) return command;
  const clamped = Math.max(0, Math.min(1000, Math.floor(score)));
  return `(echo ${clamped} > /proc/self/oom_score_adj) 2>/dev/null || true\n${command}`;
}

/** 读取指定进程组（pgid）当前真实物理内存 RSS 总和（字节）；Linux 零 fork 扫描 `/proc`，macOS 调 `ps` */
export function measureProcessGroupRssBytes(pgid: number): number | null {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) return null;

  if (process.platform === "linux") {
    let entries: string[];
    try {
      entries = fs.readdirSync("/proc");
    } catch {
      return null;
    }
    let totalKb = 0;
    let matched = 0;
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      const pidNum = Number(name);
      try {
        const stat = fs.readFileSync(`/proc/${name}/stat`, "utf-8");
        const closeParen = stat.lastIndexOf(")");
        if (closeParen < 0) continue;
        // `/proc/<pid>/stat` 在 `)` 之后：fields[0]=state, fields[1]=ppid, fields[2]=pgrp
        const fields = stat.slice(closeParen + 2).split(" ");
        const pgrp = Number(fields[2]);
        if (pgrp !== pgid && pidNum !== pgid) continue;
        const status = fs.readFileSync(`/proc/${name}/status`, "utf-8");
        const rssMatch = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
        if (rssMatch) {
          totalKb += Number(rssMatch[1]);
          matched += 1;
        }
      } catch {
        // 进程瞬态退出，安全忽略
      }
    }
    return matched > 0 ? totalKb * 1024 : 0;
  }

  if (process.platform === "darwin" || process.platform === "freebsd") {
    try {
      const out = execFileSync("ps", ["-o", "rss=", "-g", String(pgid)], {
        encoding: "utf-8",
        timeout: 800,
        stdio: ["ignore", "pipe", "ignore"],
      });
      let totalKb = 0;
      for (const line of out.split("\n")) {
        const kb = Number(line.trim());
        if (Number.isFinite(kb) && kb > 0) totalKb += kb;
      }
      return totalKb * 1024;
    } catch {
      return null;
    }
  }

  return null;
}

export interface ProcessGroupRssGuardHandle {
  stop(): void;
}

/** 启动单条命令进程组的周期物理 RSS 看门狗（`.unref()` 绝不阻塞进程退出；触发一次即停） */
export function startProcessGroupRssGuard(opts: {
  pid: number;
  maxRssMb: number;
  intervalMs?: number;
  measureFn?: (pgid: number) => number | null;
  onExceeded: (observedMb: number, limitMb: number) => void;
}): ProcessGroupRssGuardHandle {
  if (opts.maxRssMb <= 0 || !Number.isSafeInteger(opts.pid) || opts.pid <= 1) {
    return { stop: () => {} };
  }
  const limitBytes = opts.maxRssMb * 1024 * 1024;
  const measure = opts.measureFn ?? measureProcessGroupRssBytes;
  const intervalMs = Math.max(100, opts.intervalMs ?? 750);
  let stopped = false;

  const check = () => {
    if (stopped) return;
    const rssBytes = measure(opts.pid);
    if (rssBytes !== null && rssBytes > limitBytes) {
      stopped = true;
      clearInterval(timer);
      opts.onExceeded(Math.round(rssBytes / (1024 * 1024)), opts.maxRssMb);
    }
  };

  const timer = setInterval(check, intervalMs);
  timer.unref();
  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    },
  };
}

export function formatMemoryLimitBanner(observedMb: number, limitMb: number): string {
  return (
    `[MEMORY LIMIT EXCEEDED] Command process tree exceeded ${limitMb}MB physical RSS limit ` +
    `(observed ${observedMb}MB) and was terminated to protect host and sibling workers. ` +
    "Reduce memory footprint (stream/chunk data, cap solver/search state, or avoid loading huge structures into RAM)."
  );
}

export function formatExit137MemoryHint(exitCode: number, signalCode: NodeJS.Signals | null, limitMb: number): string | null {
  if (limitMb <= 0) return null;
  if (exitCode !== 137 && signalCode !== "SIGKILL") return null;
  return (
    `[OOM / SIGKILL HINT] Process exited with 137/SIGKILL (per-worker memory ceiling ~${limitMb}MB RSS). ` +
    "If this was a heavy Python/GDB/Z3/bruteforce script, reduce peak memory usage or chunk the workload."
  );
}
