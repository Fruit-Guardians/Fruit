/**
 * Worker 进程隔离（确定性 OS 层 + 命令静态兜底）：
 *
 * 为什么需要？
 * - Linux 同一 UID 下，Worker 的 `ps aux | grep ... | kill` / `pkill -f` 可看见并 SIGTERM 宿主机
 *   sshd、autossh、调度器等进程。曾导致平台评测中途被整 cgroup SIGKILL 掉。
 * - 首选由 Linux user+PID+mount namespace（`unshare --user --map-current-user --pid --fork --mount-proc`）
 *   让每个 Worker 只能看见并杀死自己命名空间内的进程，`ps`/`pkill`/`kill` 天然失效于宿主进程。
 * - 在无法启用 namespace 的环境（macOS 开发机、受限容器）保留命令级兜底：禁止 `pkill`/`killall` 与
 *   通过 `ps | xargs kill`、命令替换、变量等造成的宿主级批量 kill；只允许 `kill $!`、job spec 或
 *   自己进程树/带 FRUIT_PROCESS_TAG 标记的数字 PID。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { buildCgroupScopedLaunch } from "./resource_limits.js";

export interface WorkerIsolationLaunch {
  command: string;
  args: string[];
  isolated: boolean;
  cgroupIsolated?: boolean;
  maxMemoryMb?: number;
}

export interface ProcessKillOptions {
  /** 是否已运行在独立 PID namespace 中（为 true 时进程命令天然只能作用于自身命名空间） */
  namespaceIsolated: boolean;
  /** 当前 Worker 的进程标记，用于兜底校验显式数字 PID 是否属于自己 */
  processTag?: string;
  /** 当前 Worker 进程 PID（默认 process.pid） */
  workerPid?: number;
}

export interface ProcessKillVerdict {
  forbidden: boolean;
  reason?: string;
}

let cachedPidNamespaceSupport: boolean | undefined;

/**
 * 探测当前宿主是否支持非特权 user+PID+proc 命名空间。
 * 结果全局缓存一次，避免每个 Worker 重复 fork 探测；Hosted 容器失败时自动降级为命令兜底。
 */
export function supportsPidNamespace(): boolean {
  if (cachedPidNamespaceSupport !== undefined) return cachedPidNamespaceSupport;
  if (process.platform !== "linux" || process.env.FRUIT_DISABLE_PID_NS === "1") {
    cachedPidNamespaceSupport = false;
    return false;
  }
  try {
    const r = spawnSync(
      "unshare",
      ["--user", "--map-current-user", "--pid", "--fork", "--mount-proc", "true"],
      { timeout: 1_500, stdio: "ignore" },
    );
    cachedPidNamespaceSupport = r.status === 0;
  } catch {
    cachedPidNamespaceSupport = false;
  }
  return cachedPidNamespaceSupport;
}

/**
 * 构造 Worker 启动命令：
 * 1. 若支持 Linux user+PID namespace，先经 `unshare --user --map-current-user --pid --fork --mount-proc --kill-child` 隔离进程视图；
 * 2. 若支持 systemd user cgroup v2 scope，再在外层套 `systemd-run --user --scope` 施加物理 `MemoryMax` + `OOMPolicy=continue`，
 *    确保单个失控子命令 OOM 仅杀该子进程，绝不拖死 Worker、tmux 或 L0 控制面。
 */
export function buildWorkerIsolationLaunch(
  binary: string,
  args: string[],
  usePidNamespace: boolean,
  cgroupOpts?: { enabled: boolean; maxMemoryMb: number },
): WorkerIsolationLaunch {
  let command = binary;
  let finalArgs = args;
  if (usePidNamespace) {
    command = "unshare";
    finalArgs = ["--user", "--map-current-user", "--pid", "--fork", "--mount-proc", "--kill-child", binary, ...args];
  }
  const cgroupEnabled = Boolean(cgroupOpts?.enabled && cgroupOpts.maxMemoryMb > 0);
  if (cgroupEnabled) {
    const wrapped = buildCgroupScopedLaunch(command, finalArgs, { maxMemoryMb: cgroupOpts!.maxMemoryMb });
    command = wrapped.command;
    finalArgs = wrapped.args;
  }
  return {
    command,
    args: finalArgs,
    isolated: usePidNamespace,
    ...(cgroupEnabled ? { cgroupIsolated: true, maxMemoryMb: cgroupOpts!.maxMemoryMb } : {}),
  };
}

function readProcEnv(pid: number): string | null {
  try {
    return fs.readFileSync(`/proc/${pid}/environ`, "utf-8");
  } catch {
    return null;
  }
}

function readProcPpid(pid: number): number | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
    // /proc/<pid>/stat: pid (comm may contain spaces/parens) state ppid ...
    const close = stat.lastIndexOf(")");
    if (close < 0) return null;
    const fields = stat.slice(close + 2).split(" ");
    const ppid = Number(fields[1]);
    return Number.isFinite(ppid) ? ppid : null;
  } catch {
    return null;
  }
}

/**
 * 判断数字 PID 是否属于当前 Worker：带当前 Worker tag，或其祖先链经过当前 Worker 进程。
 * 不存在的 PID 视为无害；宿主机其他进程返回 false。
 */
export function isOwnedProcessPid(pid: number, opts: Pick<ProcessKillOptions, "processTag" | "workerPid">): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  if (!fs.existsSync("/proc")) return true;
  if (!fs.existsSync(`/proc/${pid}`)) return true;
  if (opts.processTag && readProcEnv(pid)?.includes(`FRUIT_PROCESS_TAG=${opts.processTag}`)) {
    return true;
  }
  const selfPid = opts.workerPid ?? process.pid;
  let cur: number | null = pid;
  for (let depth = 0; depth < 64 && cur && cur > 1; depth++) {
    if (cur === selfPid) return true;
    cur = readProcPpid(cur);
  }
  return false;
}

const SAFE_JOB_SPEC_RE = /^(?:%[%+-]?|%[1-9]\d*|\$!|\$\$)$/;

/**
 * 提取同一条 bash 命令中静态可证仅绑定自 `$!`（本命令刚拉起的后台子进程）的变量名：
 * 一旦同名变量被赋值为其他表达式或用作 `for` 循环变量，立即标记污点并剔除，杜绝变量重赋值绕过（Issue #4）。
 */
function extractSafeSelfPidVars(command: string): Set<string> {
  const safe = new Set<string>();
  const tainted = new Set<string>();
  for (const m of command.matchAll(/(?:^|[;&|\n(\s])for\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\b/g)) {
    const name = m[1];
    if (name) { tainted.add(name); safe.delete(name); }
  }
  for (const m of command.matchAll(/(?:^|[;&|\n(\s])(?:local\s+|export\s+)?([A-Za-z_][A-Za-z0-9_]*)=([^\s;&|)]*)/g)) {
    const name = m[1];
    const rhs = (m[2] ?? "").replace(/^["']|["']$/g, "");
    if (!name) continue;
    if (rhs === "$!" && !tainted.has(name)) {
      safe.add(name);
    } else {
      tainted.add(name);
      safe.delete(name);
    }
  }
  return safe;
}

function verifyKillArgs(argsText: string, opts: ProcessKillOptions, safePidVars?: ReadonlySet<string>): ProcessKillVerdict {
  const trimmed = argsText.trim();
  if (!trimmed) return { forbidden: false };

  // 禁止命令替换/反引号/管道内联构造目标 PID（无法证明目标属于自己）；允许受控 `${SAFE_VAR}` 展开
  if (/\$\(|`|[|;&]/.test(trimmed)) {
    return { forbidden: true, reason: "dynamic PID selection (command substitution/pipeline) is not allowed" };
  }

  const words = trimmed.match(/(?:"[^"]*"|'[^']*'|\S+)/g) ?? [];
  const pids: number[] = [];
  let signalSeen = false;
  let optionsEnded = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i].replace(/^["']|["']$/g, "");
    if (!word) continue;
    // 跳过标准 shell I/O 重定向（如 `2>/dev/null`、`>/dev/null`、`2>&1`、`2> /dev/null`），绝不误判为非法 kill 目标
    if (/^(?:\d*&?>+>?|&?>|<<?)(?:&\d+|[^\s;|&`]+)$/.test(word)) continue;
    if (/^(?:\d*>+>?|&>+>?|<)$/.test(word)) {
      i += 1;
      continue;
    }
    if (word === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && word.startsWith("-")) {
      // `kill -9 -1`：第二个负数是负 PID/进程组，不是信号选项
      if (signalSeen && /^-\d+$/.test(word)) {
        return { forbidden: true, reason: "killing negative PID / process group / -1 is forbidden" };
      }
      signalSeen = true;
      continue; // signal/option token
    }
    if (SAFE_JOB_SPEC_RE.test(word)) continue; // kill $! / %job / $$ 属于当前 shell 自身作业
    const varMatch = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(word);
    if (varMatch) {
      if (safePidVars?.has(varMatch[1])) continue;
      return { forbidden: true, reason: `variable PID (${word}) cannot be proven to belong to this worker` };
    }
    if (/\$\{[^}]*\}/.test(word)) {
      return { forbidden: true, reason: "dynamic PID selection (command substitution/pipeline) is not allowed" };
    }
    if (/^-?\d+$/.test(word)) {
      const pid = Number(word);
      if (pid <= 1) return { forbidden: true, reason: "killing PID <= 1 / process group 0 / -1 is forbidden" };
      pids.push(pid);
      continue;
    }
    return { forbidden: true, reason: `unsupported kill target (${word.slice(0, 32)})` };
  }
  for (const pid of pids) {
    if (!isOwnedProcessPid(pid, opts)) {
      return { forbidden: true, reason: `PID ${pid} does not belong to this worker` };
    }
  }
  return { forbidden: false };
}

/** 剥离纯字面 heredoc 正文与非内联 shell 引号字面量，防止 `grep "pkill"` / `cat <<'EOF' Kill switch` / `mysql -e "KILL 123"` 触发 kill 守卫误杀 */
function stripNonExecLiteralsForKillCheck(command: string): string {
  const lines = command.split(/\r?\n/);
  const kept: string[] = [];
  let pending: { marker: string; quoted: boolean; buf: string[] } | null = null;
  for (const line of lines) {
    if (pending) {
      if (line.trim() === pending.marker) {
        const body = pending.buf.join("\n");
        if (!pending.quoted && (body.includes("$(") || body.includes("`"))) kept.push(...pending.buf);
        kept.push(line);
        pending = null;
      } else {
        pending.buf.push(line);
      }
      continue;
    }
    kept.push(line);
    const m = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1(?:\s|$|>|;|&&|\|\|)/.exec(line);
    if (m) pending = { marker: m[2], quoted: Boolean(m[1]), buf: [] };
  }
  if (pending) kept.push(...pending.buf);

  const src = kept.join("\n");
  const inlineShellRe = /(?:^|[;&|\n(){}\s])(?:\/(?:usr\/)?bin\/)?(?:ba|z|da|a)?sh\s+-[a-zA-Z]*c\s*$/;
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"') {
      const q = ch;
      let j = i + 1;
      let inner = "";
      while (j < src.length) {
        if (q === '"' && src[j] === "\\" && j + 1 < src.length) { inner += src[j + 1]; j += 2; continue; }
        if (src[j] === q) break;
        inner += src[j];
        j += 1;
      }
      const closed = j < src.length && src[j] === q;
      if (closed && inlineShellRe.test(out.slice(-48))) {
        out += ` ${inner} `;
      } else if (closed && q === '"' && (inner.includes("$(") || inner.includes("`"))) {
        out += ` ${inner} `;
      } else {
        out += " ";
      }
      i = closed ? j + 1 : src.length;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * 检查命令是否越过 Worker 进程边界：
 * - 在独立 PID namespace 中：天然隔离，放行自身 `pkill/kill`；
 * - 降级模式：先剥离 heredoc/引号字面量与纯只读检索命令，再禁 `pkill/killall/xargs kill/fuser -k`，
 *   `kill`（严格区分大小写，不误杀英文 `Kill` / SQL `KILL`）仅允许当前 shell job、`$!`/`$$` 或本 Worker 子树 PID。
 */
export function checkProcessKillCommand(command: string, opts: ProcessKillOptions): ProcessKillVerdict {
  if (!command) return { forbidden: false };
  if (opts.namespaceIsolated) return { forbidden: false };

  const cleaned = stripNonExecLiteralsForKillCheck(command.replace(/https?:\/\/[^\s"'`<>|;&)]+/gi, " "));
  // 纯本地只读管道（如 `grep -rn "pkill" ../../ro/`）绝不执行 kill，直接放行
  if (
    !/[;&`]|(?:\$\()|>>?/.test(cleaned) &&
    cleaned
      .split("|")
      .map((s) => s.trim())
      .filter(Boolean)
      .every((seg) => /^(?:grep|egrep|fgrep|rg|cat|head|tail|sed|awk|less|wc|find|cut|sort|uniq|tr|jq|strings)\b/.test(seg))
  ) {
    return { forbidden: false };
  }
  if (/\b(?:pkill|killall)\b/.test(cleaned)) {
    return { forbidden: true, reason: "pkill/killall is forbidden without PID namespace isolation" };
  }
  if (/\bxargs\b[^;&|\n]*\bkill\b/.test(cleaned)) {
    return { forbidden: true, reason: "xargs kill is forbidden without PID namespace isolation" };
  }
  if (/\bfuser\b[^;&|\n]*\s-[^;&|\n]*\bk\b/.test(cleaned)) {
    return { forbidden: true, reason: "fuser -k is forbidden without PID namespace isolation" };
  }

  const safePidVars = extractSafeSelfPidVars(cleaned);
  // 先剥离含 `&` 的标准 FD 重定向（如 `2>&1`、`&>/dev/null`），防止 `[^\n;&|)]*` 在 `&` 处把 `2>&1` 截断成孤立的 `2>`
  const cleanedForKillScan = cleaned
    .replace(/(?:^|\s)(?:\d+)?>&\d+(?=\s|$|[;&|)])/g, " ")
    .replace(/(?:^|\s)&>>?\s*[^\s;&|`$()]+/g, " ");
  // Unix `kill` 命令严格小写，避免匹配文档/SQL 中的 `Kill` / `KILL`
  const killCmdRe = /(?:^|[;&|(){}\n]|\bdo\b|\bthen\b|\belse\b|\|\||&&)\s*(?:sudo\s+)?kill\b([^\n;&|)]*)/g;
  let m: RegExpExecArray | null;
  while ((m = killCmdRe.exec(cleanedForKillScan))) {
    const verdict = verifyKillArgs(m[1] ?? "", opts, safePidVars);
    if (verdict.forbidden) return verdict;
  }
  return { forbidden: false };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function safeRealPath(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function isPathInsideDir(target: string, root: string): boolean {
  return target === root || target.startsWith(root + path.sep);
}

/**
 * 校验目录是否可安全用作按 `cwd` 清理孤儿进程/容器的边界目录：
 * 严禁把 `/`、`$HOME`、`/tmp` 或当前控制面进程自身 `process.cwd()` 的祖先目录当作清理根，杜绝误杀宿主进程。
 */
function resolveSafeReapWorkerDir(workerDir?: string): string | null {
  if (!workerDir) return null;
  const real = safeRealPath(workerDir);
  if (!real) return null;
  const parsedRoot = path.parse(real).root;
  if (real === parsedRoot) return null;
  const home = safeRealPath(os.homedir());
  const tmp = safeRealPath(os.tmpdir());
  const selfCwd = safeRealPath(process.cwd());
  if ((home && real === home) || (tmp && real === tmp)) return null;
  if (selfCwd && isPathInsideDir(selfCwd, real)) return null;
  return real;
}

/** 收集当前控制面进程及其全部祖先 PID，确保孤儿清理绝不向宿主调度器/Shell/IDE 发信号 */
function collectProtectedAncestorPids(selfPid = process.pid): Set<number> {
  const protectedSet = new Set<number>([0, 1, selfPid]);
  if (Number.isSafeInteger(process.ppid) && process.ppid > 1) {
    protectedSet.add(process.ppid);
  }
  let cur = process.ppid;
  for (let depth = 0; depth < 32 && cur > 1; depth++) {
    let parent: number | null = null;
    if (fs.existsSync("/proc")) {
      parent = readProcPpid(cur);
    } else if (process.platform === "darwin") {
      try {
        const out = spawnSync("ps", ["-o", "ppid=", "-p", String(cur)], { encoding: "utf-8", timeout: 1_000 });
        const parsed = Number((out.stdout ?? "").trim());
        if (Number.isFinite(parsed) && parsed > 0) parent = parsed;
      } catch {
        parent = null;
      }
    }
    if (!parent || parent <= 1 || protectedSet.has(parent)) break;
    protectedSet.add(parent);
    cur = parent;
  }
  return protectedSet;
}

/**
 * 从 Worker 执行的命令或脚本中被动提取显式创建的本机 Docker 容器名（`docker run/create --name ...`），
 * 仅在 Worker 退出时精确清理其自身创建的具名容器，绝不波及宿主机其他容器。
 */
export function extractDockerContainerNames(text: string): string[] {
  if (!text || !/\bdocker\b/i.test(text)) return [];
  const names = new Set<string>();
  const runRe = /\bdocker\s+(?:container\s+)?(?:run|create)\b([^\n;&|]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = runRe.exec(text))) {
    const rest = m[1] ?? "";
    for (const nm of rest.matchAll(/(?:^|\s)--name(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"'`;&|]+))/g)) {
      const candidate = (nm[1] ?? nm[2] ?? nm[3] ?? "").trim();
      if (/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(candidate)) {
        names.add(candidate);
      }
    }
  }
  return Array.from(names);
}

/**
 * 枚举非 PID Namespace 环境（如 macOS / 受限容器）下脱离 Pi 进程组的 Worker 遗留孤儿进程：
 * - 信号 A（环境标记）：匹配携带当前 Worker 独占 `FRUIT_PROCESS_TAG` 的后代进程（即使已 `cd /tmp` 且 `PPID=1`）；
 * - 信号 B（工作目录）：匹配 `cwd` 位于当前独占 `workerDir` 内的进程（补齐 macOS SIP 二进制如 `/bin/bash` 剥离 env 时的漏网项）；
 * - 硬不变量：自动豁免控制面进程树与 `fruit_shared_` 跨波次共享 PTY tmux 服务。
 */
export function findWorkerOrphanPids(opts: {
  processTag?: string;
  workerDir?: string;
  protectedPids?: ReadonlySet<number>;
}): number[] {
  if (process.platform === "win32") return [];
  const tag = opts.processTag?.trim() || "";
  const realWorkerDir = resolveSafeReapWorkerDir(opts.workerDir);
  if (!tag && !realWorkerDir) return [];

  const protectedPids = opts.protectedPids ?? collectProtectedAncestorPids();
  const matched = new Set<number>();

  if (fs.existsSync("/proc")) {
    const tagNeedle = tag ? `FRUIT_PROCESS_TAG=${tag}` : "";
    let entries: string[] = [];
    try {
      entries = fs.readdirSync("/proc");
    } catch {
      return [];
    }
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      if (!Number.isSafeInteger(pid) || pid <= 1 || protectedPids.has(pid)) continue;
      try {
        const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf-8");
        if (cmdline.includes("fruit_shared_")) continue;
      } catch {
        continue;
      }
      if (tagNeedle) {
        const envRaw = readProcEnv(pid);
        if (envRaw && envRaw.split("\0").includes(tagNeedle)) {
          matched.add(pid);
          continue;
        }
      }
      if (realWorkerDir) {
        try {
          const cwdReal = fs.readlinkSync(`/proc/${pid}/cwd`);
          if (isPathInsideDir(cwdReal, realWorkerDir)) {
            matched.add(pid);
          }
        } catch {
          // Ignore exited/unreadable proc
        }
      }
    }
    return Array.from(matched).sort((a, b) => a - b);
  }

  if (process.platform === "darwin") {
    const sharedTmuxPids = new Set<number>();
    if (tag) {
      try {
        const psRes = spawnSync("ps", ["eww", "-ax"], {
          encoding: "utf-8",
          timeout: 2_500,
          maxBuffer: 16 * 1024 * 1024,
        });
        const tokenRe = new RegExp(`(?:^|\\s)FRUIT_PROCESS_TAG=${escapeRegExp(tag)}(?:$|\\s)`);
        for (const line of (psRes.stdout ?? "").split("\n")) {
          const pidMatch = /^\s*(\d+)\b/.exec(line);
          if (!pidMatch) continue;
          const pid = Number(pidMatch[1]);
          if (!Number.isSafeInteger(pid) || pid <= 1 || protectedPids.has(pid)) continue;
          if (line.includes("fruit_shared_")) {
            sharedTmuxPids.add(pid);
            continue;
          }
          if (tokenRe.test(line)) {
            matched.add(pid);
          }
        }
      } catch {
        // Best-effort macOS env scan
      }
    }
    if (realWorkerDir) {
      try {
        const lsofRes = spawnSync("lsof", ["-nP", "-d", "cwd", "-F", "pn"], {
          encoding: "utf-8",
          timeout: 2_500,
          maxBuffer: 16 * 1024 * 1024,
        });
        let curPid = 0;
        for (const line of (lsofRes.stdout ?? "").split("\n")) {
          if (line.startsWith("p")) {
            curPid = Number(line.slice(1));
          } else if (line.startsWith("n") && curPid > 1 && !protectedPids.has(curPid) && !sharedTmuxPids.has(curPid)) {
            const p = line.slice(1);
            if (isPathInsideDir(p, realWorkerDir)) {
              matched.add(curPid);
            }
          }
        }
      } catch {
        // Best-effort macOS cwd scan
      }
    }
  }

  return Array.from(matched).sort((a, b) => a - b);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/**
 * 确定性回收 Worker 退出后残留的脱管后台进程（如 `nohup python solver.py &`、`python3 -m http.server &`）：
 * 先发 `SIGTERM` 优雅退让（默认 350ms），仍存活者一律 `SIGKILL`，杜绝跨题内存与 CPU 泄漏。
 */
export async function reapWorkerOrphanProcesses(opts: {
  processTag?: string;
  workerDir?: string;
  graceMs?: number;
}): Promise<number> {
  const pids = findWorkerOrphanPids(opts);
  if (pids.length === 0) return 0;

  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already exited or EPERM
    }
  }

  const deadline = Date.now() + Math.max(50, opts.graceMs ?? 350);
  while (Date.now() < deadline) {
    const alive = pids.some((pid) => isPidAlive(pid));
    if (!alive) break;
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }

  for (const pid of pids) {
    if (!isPidAlive(pid)) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Ignore already exited
    }
  }
  return pids.length;
}

/**
 * 按 Worker 独占挂载目录与显式具名集合精准清理本 Worker 创建的本地 Docker 容器（含已退出但占盘的临时容器）：
 * 仅在 Worker 实际触碰过 `docker` 时由 `PiRpcWorker.shutdown()` 按需触发，非 Docker 题零开销。
 */
export function reapWorkerDockerContainers(opts: {
  workerDir?: string;
  containerNames?: Iterable<string>;
}): number {
  if (process.env.FRUIT_SKIP_DOCKER_REAP === "1") return 0;
  const realWorkerDir = resolveSafeReapWorkerDir(opts.workerDir);
  const nameSet = new Set<string>();
  for (const raw of opts.containerNames ?? []) {
    const clean = raw.replace(/^\/+/, "").trim();
    if (clean) nameSet.add(clean);
  }
  if (!realWorkerDir && nameSet.size === 0) return 0;

  const psRes = spawnSync("docker", ["ps", "-aq"], { encoding: "utf-8", timeout: 2_500 });
  if (psRes.status !== 0) return 0;
  const allIds = (psRes.stdout ?? "")
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (allIds.length === 0) return 0;

  const inspRes = spawnSync(
    "docker",
    ["inspect", "--format", "{{.Id}}\t{{.Name}}\t{{range .Mounts}}{{.Source}}|{{end}}", ...allIds],
    { encoding: "utf-8", timeout: 3_000, maxBuffer: 8 * 1024 * 1024 },
  );
  if (inspRes.status !== 0) return 0;

  const matchedIds: string[] = [];
  for (const line of (inspRes.stdout ?? "").split("\n")) {
    if (!line.trim()) continue;
    const [id, rawName = "", rawMounts = ""] = line.split("\t");
    if (!id) continue;
    const cleanName = rawName.replace(/^\/+/, "").trim();
    let owned = Boolean(cleanName && nameSet.has(cleanName));
    if (!owned && realWorkerDir && rawMounts) {
      for (const mSrc of rawMounts.split("|")) {
        const trimmed = mSrc.trim();
        if (!trimmed) continue;
        const resolved = safeRealPath(trimmed) ?? path.resolve(trimmed);
        if (isPathInsideDir(resolved, realWorkerDir)) {
          owned = true;
          break;
        }
      }
    }
    if (owned) matchedIds.push(id);
  }
  if (matchedIds.length === 0) return 0;

  spawnSync("docker", ["rm", "-f", ...matchedIds], { stdio: "ignore", timeout: 5_000 });
  return matchedIds.length;
}

/** 从 Pi RPC `tool_execution_start` 参数中被动嗅探 Docker 使用与显式 `--name` 容器名 */
export function recordDockerActivityFromToolArgs(
  toolName: string,
  argsObj: Record<string, unknown> | undefined,
  namesOut: Set<string>,
): boolean {
  if (!argsObj || (toolName !== "bash" && toolName !== "pty" && toolName !== "write" && toolName !== "edit")) {
    return false;
  }
  const probeText = [argsObj.command, argsObj.cmd, argsObj.input, argsObj.content, argsObj.newText]
    .filter((v): v is string => typeof v === "string" && v.length > 0)
    .join("\n");
  if (!probeText || !/\bdocker\b/i.test(probeText)) return false;
  for (const cname of extractDockerContainerNames(probeText)) {
    namesOut.add(cname);
  }
  return true;
}

/**
 * Worker 退出时的统一脱管资源清道夫（供 `PiRpcWorker.shutdown()` 调用）：
 * - 非 PID Namespace 环境下清扫残留 `FRUIT_PROCESS_TAG` / `workerDir` 孤儿进程（如 `nohup ... &`）；
 * - 触碰过 `docker` 时精准清理其挂载目录或显式具名容器（不碰宿主机其他容器与跨波次 `shared` PTY）。
 */
export async function reapWorkerDetachedResources(opts: {
  pidIsolated: boolean;
  processTag: string;
  workerDir: string;
  mayHaveSpawnedDocker: boolean;
  dockerContainerNames: Iterable<string>;
}): Promise<void> {
  if (!opts.pidIsolated && opts.processTag) {
    await reapWorkerOrphanProcesses({ processTag: opts.processTag, workerDir: opts.workerDir });
  }
  if (opts.mayHaveSpawnedDocker) {
    reapWorkerDockerContainers({ workerDir: opts.workerDir, containerNames: opts.dockerContainerNames });
  }
}