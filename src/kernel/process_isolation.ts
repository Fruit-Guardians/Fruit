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
import { spawnSync } from "node:child_process";

export interface WorkerIsolationLaunch {
  command: string;
  args: string[];
  isolated: boolean;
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
 * 构造 Worker 启动命令。启用时通过 `unshare --user --map-current-user --pid --fork --mount-proc` 启动，
 * 并附加 `--kill-child`，确保 unshare 父进程异常退出时不会遗留内部 Pi 子进程。
 */
export function buildWorkerIsolationLaunch(
  binary: string,
  args: string[],
  usePidNamespace: boolean,
): WorkerIsolationLaunch {
  if (!usePidNamespace) return { command: binary, args, isolated: false };
  return {
    command: "unshare",
    args: ["--user", "--map-current-user", "--pid", "--fork", "--mount-proc", "--kill-child", binary, ...args],
    isolated: true,
  };
}

function readProcEnv(pid: number): string | null {
  try {
    return fs.readFileSync(`/proc/${pid}/environ`, "utf-8");
  } catch {
    return null;
  }
}

/**
 * 按 `FRUIT_PROCESS_TAG` 扫描 Linux `/proc/<pid>/environ` 精准回收衍生孤儿后台进程：
 * 当容器不支持 user+PID namespace 时，Pi 内置 `bash` 工具仍会以 `detached: true` 启动命令并解除跟踪，
 * 导致后台子进程落入独立进程组逃逸 `-child.pid` 清理；复用 `FRUIT_PROCESS_TAG` 可确定性扫除残留进程
 * （`pty` `scope="shared"` 显式剥离该变量以保活）。
 */
export function reapTaggedDescendantProcesses(processTag: string, signal: NodeJS.Signals = "SIGKILL"): number {
  if (process.platform !== "linux" || !processTag) return 0;
  const needle = Buffer.from(`FRUIT_PROCESS_TAG=${processTag}`);
  let reaped = 0;
  let entries: string[];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return 0;
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (!Number.isFinite(pid) || pid <= 1 || pid === process.pid) continue;
    try {
      const envBuf = fs.readFileSync(`/proc/${pid}/environ`);
      let idx = envBuf.indexOf(needle);
      while (idx !== -1) {
        const prevOk = idx === 0 || envBuf[idx - 1] === 0;
        const end = idx + needle.length;
        const nextOk = end === envBuf.length || envBuf[end] === 0;
        if (prevOk && nextOk) {
          try {
            process.kill(pid, signal);
            reaped += 1;
          } catch {
            // 进程已退出
          }
          break;
        }
        idx = envBuf.indexOf(needle, idx + 1);
      }
    } catch {
      // 忽略瞬间退出或无权限读取的进程
    }
  }
  return reaped;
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

/**
 * 检查命令是否越过 Worker 进程边界：
 * - 在独立 PID namespace 中：天然隔离，放行自身 `pkill/kill`；
 * - 降级模式：禁 `pkill/killall/xargs kill/fuser -k`，`kill` 仅允许当前 shell job、`$!`/`$$`
 *   或经 `/proc` 验证属于本 Worker 的数字 PID。
 */
export function checkProcessKillCommand(command: string, opts: ProcessKillOptions): ProcessKillVerdict {
  if (!command) return { forbidden: false };
  if (opts.namespaceIsolated) return { forbidden: false };

  const cleaned = command.replace(/https?:\/\/[^\s"'`<>|;&)]+/gi, " ");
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
  const killCmdRe = /(?:^|[;&|(){}\n]|\bdo\b|\bthen\b|\belse\b|\|\||&&)\s*(?:sudo\s+)?kill\b([^\n;&|)]*)/gi;
  let m: RegExpExecArray | null;
  while ((m = killCmdRe.exec(cleanedForKillScan))) {
    const verdict = verifyKillArgs(m[1] ?? "", opts, safePidVars);
    if (verdict.forbidden) return verdict;
  }
  return { forbidden: false };
}