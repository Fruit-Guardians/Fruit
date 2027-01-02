/**
 * 轻量级原生 OS 执行沙箱（零第三方依赖：Linux `bwrap` / macOS `sandbox-exec` Seatbelt）：
 *
 * 设计理念（Small & Sharp + 物理边界替代正则猜测）：
 * - 仅包在真正执行任意命令/脚本/二进制的 `bash` 与 `pty` 子进程外，不改写 `pi` 自身控制面边界：
 *   `pi` 进程留在外层（持有 cgroup 内存限额 + 无密钥环境 + 精确 `realpath` 文件工具校验），
 *   子命令在内核 VFS/命名空间层面彻底看不见 `.control/`、`.pinwhy/`、宿主机 `$HOME` 与其他 `runs/`；
 * - 原路径挂载（Same-Path Bind）：与 `read`/`write`/`edit` 看到的路径 100% 一致，绝不引入 `/workspace` 路径错位；
 * - 持久化 Worker 私有 `/tmp`（`<workerDir>/.sandbox_tmp`）：保证跨条命令 `gcc -o /tmp/exp` -> `/tmp/exp` 丝滑复用且零跨 Worker 污染；
 * - 静态无靶机离线题自动叠加内核断网（Linux `--unshare-net` / macOS Seatbelt 禁出网保留 localhost），动态有靶机题共享网卡支持任意 TCP/UDP/反弹 Shell/隧道；
 * - 探测失败（如无 `CLONE_NEWUSER` 权限的 Hosted Docker 容器）显式降级为 `none`（`app_guard_only`），由 `doctor` 与 `events.jsonl` 审计落盘，绝不静默降级。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveNearestRealPath } from "./scope_cross_run.js";
import type { WorkerConfigFile } from "../core/types.js";

export type OsSandboxMode = "bwrap" | "seatbelt" | "none";

export interface OsSandboxProbeResult {
  mode: OsSandboxMode;
  netIsolationSupported: boolean;
  detail: string;
}

export interface CommandLaunchSpec {
  command: string;
  args: string[];
}

export interface OsSandboxSpec {
  mode: Exclude<OsSandboxMode, "none">;
  challengeDir: string;
  workerDir: string;
  runDir?: string;
  /** 是否对静态无靶机离线题启用内核级断网（保留独立 localhost/127.0.0.1） */
  isolateNet: boolean;
  /** 是否遮蔽 `/var/run/docker.sock`（默认 true，设置 `FRUIT_ALLOW_DOCKER_IN_SANDBOX=1` 可放开） */
  maskDockerSocket?: boolean;
}

const FRUIT_REPO_ROOT = resolveNearestRealPath(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.."));
const FRUIT_TOOLS_DIR = resolveNearestRealPath(path.join(FRUIT_REPO_ROOT, "src/tools"));
const FRUIT_SKILLS_DIR = resolveNearestRealPath(path.join(FRUIT_REPO_ROOT, "src/skills"));

/** `$HOME` 下允许按只读挂载的已知安全工具链顶层子目录白名单（严禁挂载 `.ssh`/`.aws`/`.gnupg`/`.kube`/`.config`） */
const SAFE_HOME_TOOL_SUBDIRS = new Set([
  ".local",
  ".nvm",
  ".pyenv",
  ".cargo",
  ".rustup",
  ".rbenv",
  ".asdf",
  ".volta",
  ".fnm",
  ".venv",
  ".venvs",
  "venv",
  "venvs",
  ".conda",
  "miniconda3",
  "miniforge3",
  "anaconda3",
  ".poetry",
  ".uv",
  ".pipx",
  "go",
  "tools",
  "bin",
  "opt",
]);

const TOOL_ENV_DIR_KEYS = [
  "VIRTUAL_ENV",
  "CONDA_PREFIX",
  "NVM_DIR",
  "PYENV_ROOT",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "GOPATH",
] as const;

let cachedProbe: OsSandboxProbeResult | undefined;

export function resetOsSandboxProbeCacheForTests(): void {
  cachedProbe = undefined;
}

/** 探测当前宿主可用的原生 OS 执行沙箱原语（全局缓存一次；受限容器或显式关闭时诚实返回 `none`） */
export function probeOsSandbox(env: NodeJS.ProcessEnv = process.env): OsSandboxProbeResult {
  if (env === process.env && cachedProbe) return cachedProbe;
  const finish = (res: OsSandboxProbeResult): OsSandboxProbeResult => {
    if (env === process.env) cachedProbe = res;
    return res;
  };

  if (env.FRUIT_DISABLE_OS_SANDBOX === "1") {
    return finish({ mode: "none", netIsolationSupported: false, detail: "disabled via FRUIT_DISABLE_OS_SANDBOX=1" });
  }

  if (process.platform === "linux") {
    try {
      const base = spawnSync(
        "bwrap",
        ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--unshare-pid", "--die-with-parent", "--", "true"],
        { timeout: 2_000, stdio: "ignore", env },
      );
      if (base.status === 0) {
        let netOk = false;
        try {
          const net = spawnSync(
            "bwrap",
            ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--unshare-pid", "--unshare-net", "--die-with-parent", "--", "true"],
            { timeout: 2_000, stdio: "ignore", env },
          );
          netOk = net.status === 0;
        } catch {
          netOk = false;
        }
        return finish({
          mode: "bwrap",
          netIsolationSupported: netOk,
          detail: netOk ? "bubblewrap (fs+pid+net)" : "bubblewrap (fs+pid)",
        });
      }
    } catch {
      // bwrap not installed or unprivileged userns blocked
    }
    return finish({
      mode: "none",
      netIsolationSupported: false,
      detail: "bwrap unavailable or userns restricted (app_guard_only)",
    });
  }

  if (process.platform === "darwin") {
    try {
      const sb = spawnSync("sandbox-exec", ["-p", "(version 1)(allow default)", "true"], {
        timeout: 2_000,
        stdio: "ignore",
        env,
      });
      if (sb.status === 0) {
        return finish({
          mode: "seatbelt",
          netIsolationSupported: true,
          detail: "macOS Seatbelt (sandbox-exec)",
        });
      }
    } catch {
      // sandbox-exec unavailable
    }
    return finish({
      mode: "none",
      netIsolationSupported: false,
      detail: "sandbox-exec unavailable (app_guard_only)",
    });
  }

  return finish({
    mode: "none",
    netIsolationSupported: false,
    detail: `unsupported platform ${process.platform} (app_guard_only)`,
  });
}

/**
 * 判定当前 Worker 是否应启用内核级断网（保留独立 localhost/127.0.0.1）：
 * 仅在离线评测模式且当前挑战无任何动态网络靶机目标（纯静态逆向/密码/取证/本地 Pwn）时开启，
 * 避免切断动态靶机所需的任意 TCP/UDP/SSH/反弹 Shell/隧道连通性。
 */
export function shouldEnableOsNetIsolation(
  probe: OsSandboxProbeResult,
  opts: { offline?: boolean; allowedTargets?: string[]; allowedHosts?: string[] },
): boolean {
  if (probe.mode === "none" || !probe.netIsolationSupported) return false;
  if (!opts.offline) return false;
  return (opts.allowedTargets?.length ?? 0) === 0 && (opts.allowedHosts?.length ?? 0) === 0;
}

function isPathInside(target: string, root: string): boolean {
  return target === root || target.startsWith(root + path.sep);
}

function resolveAllRunsRoot(challengeRoot: string, runDir?: string): { currentRunDir: string; allRunsRoot?: string } {
  let currentRunDir = challengeRoot;
  if (runDir) {
    currentRunDir = resolveNearestRealPath(runDir);
  } else {
    const parent = path.dirname(challengeRoot);
    if (path.basename(path.dirname(parent)) === "runs") currentRunDir = parent;
  }
  const parent = path.dirname(currentRunDir);
  return {
    currentRunDir,
    allRunsRoot: path.basename(parent) === "runs" ? parent : undefined,
  };
}

/**
 * 收集 `$HOME` 内供安全工具链正常运行的只读目录（例如 `~/.local`、`~/.nvm`、`~/.gdbinit` 及其 `source` 的 `pwndbg` 目录），
 * 严格排除 `$HOME` 本身、Fruit 仓库根、任何 `runs/` 目录及敏感凭据点目录。
 */
function collectSafeHomeReadOnlyPaths(
  realHome: string | null,
  blockedRoots: string[],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (!realHome) return [];
  const results = new Set<string>();
  const isSafeCandidate = (p: string): boolean => {
    if (!p || p === realHome || !isPathInside(p, realHome)) return false;
    for (const blk of blockedRoots) {
      if (blk && (isPathInside(p, blk) || isPathInside(blk, p))) return false;
    }
    return fs.existsSync(p);
  };

  const tryAdd = (raw: string): void => {
    if (!raw) return;
    const real = resolveNearestRealPath(raw);
    if (isSafeCandidate(real)) results.add(real);
  };

  // 1. 常见用户级 Python/浏览器/工具目录（本地 Playwright 默认落盘 `~/.cache/ms-playwright`，macOS 用户 pip 落盘 `~/Library/Python`）
  tryAdd(path.join(realHome, ".local"));
  tryAdd(path.join(realHome, ".cache", "ms-playwright"));
  if (process.platform === "darwin") {
    tryAdd(path.join(realHome, "Library", "Python"));
    tryAdd(path.join(realHome, "Library", "Caches", "ms-playwright"));
  }

  // 1b. 可选显式附加只读工具路径（`FRUIT_SANDBOX_EXTRA_RO_PATHS`，按平台路径分隔符切分，绝不允许绕过 blockedRoots 或挂整棵 $HOME）
  for (const extra of (env.FRUIT_SANDBOX_EXTRA_RO_PATHS ?? "").split(path.delimiter)) {
    const trimmed = extra.trim();
    if (trimmed) tryAdd(trimmed);
  }

  // 2. 显式工具链环境变量（venv/conda/nvm/pyenv/cargo/go）
  for (const key of TOOL_ENV_DIR_KEYS) {
    const val = env[key]?.trim();
    if (val) tryAdd(val);
  }

  // 3. PATH 中落入 `$HOME` 的受白名单保护顶层工具目录
  for (const seg of (env.PATH ?? "").split(path.delimiter)) {
    const trimmed = seg.trim();
    if (!trimmed) continue;
    const real = resolveNearestRealPath(trimmed);
    if (!isPathInside(real, realHome) || real === realHome) continue;
    const firstSeg = path.relative(realHome, real).split(path.sep)[0];
    if (firstSeg && SAFE_HOME_TOOL_SUBDIRS.has(firstSeg)) {
      tryAdd(path.join(realHome, firstSeg));
    }
  }

  // 4. `~/.gdbinit` 及其显式 `source` 的调试插件目录（如 pwndbg / gef / peda）
  const gdbinitPath = path.join(realHome, ".gdbinit");
  if (fs.existsSync(gdbinitPath)) {
    try {
      const st = fs.lstatSync(gdbinitPath);
      if (st.isFile() || st.isSymbolicLink()) {
        const realGdbinit = resolveNearestRealPath(gdbinitPath);
        if (isSafeCandidate(realGdbinit)) {
          results.add(realGdbinit);
          const text = fs.readFileSync(realGdbinit, "utf-8").slice(0, 8192);
          for (const m of text.matchAll(/^\s*source\s+([^\s#]+)/gm)) {
            const rawSrc = m[1].replace(/^['"]|['"]$/g, "").replace(/^~(?=\/)/, realHome);
            const srcPath = path.isAbsolute(rawSrc) ? rawSrc : path.resolve(realHome, rawSrc);
            const realSrc = resolveNearestRealPath(srcPath);
            if (isSafeCandidate(realSrc)) {
              const parentDir = path.dirname(realSrc);
              results.add(isSafeCandidate(parentDir) ? parentDir : realSrc);
            }
          }
        }
      }
    } catch {
      // Ignore unreadable gdbinit
    }
  }

  return Array.from(results).sort((a, b) => a.length - b.length);
}

function dedupeShallowestToDeepest(paths: string[]): string[] {
  const unique = Array.from(new Set(paths.filter(Boolean)));
  return unique.sort((a, b) => a.split(path.sep).length - b.split(path.sep).length || a.length - b.length);
}

/** 枚举当前挑战 `workers/` 下所有已存在的 `.pi-sessions` 与 `.pi-agent` 目录，供 OS 沙箱精准物理遮蔽 */
function collectWorkerPiInternalDirs(realChallenge: string, realWorker: string): string[] {
  const dirs = new Set<string>();
  const addIfExists = (p: string): void => {
    if (fs.existsSync(p)) dirs.add(resolveNearestRealPath(p));
  };
  addIfExists(path.join(realWorker, ".pi-sessions"));
  addIfExists(path.join(realWorker, ".pi-agent"));
  const workersRoot = path.join(realChallenge, "workers");
  try {
    if (fs.existsSync(workersRoot)) {
      for (const entry of fs.readdirSync(workersRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        addIfExists(path.join(workersRoot, entry.name, ".pi-sessions"));
        addIfExists(path.join(workersRoot, entry.name, ".pi-agent"));
      }
    }
  } catch {
    // Ignore unreadable workers directory
  }
  return dedupeShallowestToDeepest(Array.from(dirs));
}

/** 构造 Linux `bwrap` 隔离启动参数（原路径只读根 + 隐身 `$HOME`/`runs/`/`.control/` + 私有持久化 `/tmp`） */
export function buildBwrapLaunch(
  binary: string,
  args: string[],
  cwd: string,
  spec: OsSandboxSpec,
  env: NodeJS.ProcessEnv = process.env,
): CommandLaunchSpec {
  const realChallenge = resolveNearestRealPath(spec.challengeDir);
  const realWorker = resolveNearestRealPath(spec.workerDir);
  const realCwd = resolveNearestRealPath(cwd || spec.workerDir);
  const homeRaw = os.homedir();
  const realHome = homeRaw ? resolveNearestRealPath(homeRaw) : null;
  const safeRealHome = realHome && realHome !== path.parse(realHome).root ? realHome : null;
  const { currentRunDir, allRunsRoot } = resolveAllRunsRoot(realChallenge, spec.runDir);

  // 为每个 Worker 准备持久化私有 `/tmp`：支持跨 bash 调用复用 `/tmp/exp` 编译产物，且与宿主机及兄弟 Worker 隔离；
  // 若 challengeDir 本身落在 `/tmp` 下（如单测临时目录），改用纯净 `--tmpfs /tmp` 避免把子目录反向绑回父目录引发递归挂载。
  const challengeInTmp = isPathInside(realChallenge, "/tmp");
  const sandboxTmpDir = path.join(realWorker, ".sandbox_tmp");
  if (!challengeInTmp) {
    fs.mkdirSync(sandboxTmpDir, { recursive: true, mode: 0o700 });
  }

  const bwrapArgs: string[] = [
    "--ro-bind", "/", "/",
    "--dev", "/dev",
    "--proc", "/proc",
    ...(challengeInTmp ? ["--tmpfs", "/tmp"] : ["--bind", sandboxTmpDir, "/tmp"]),
  ];

  // 默认遮蔽宿主机 Docker Socket（解析 `/var/run` 软链到真实 `/run/docker.sock`），杜绝沙箱内借 Docker 提权拿宿主机 root
  const maskDocker = spec.maskDockerSocket ?? env.FRUIT_ALLOW_DOCKER_IN_SANDBOX !== "1";
  if (maskDocker) {
    const seenSocks = new Set<string>();
    for (const candidate of ["/var/run/docker.sock", "/run/docker.sock"]) {
      if (!fs.existsSync(candidate)) continue;
      const realSock = resolveNearestRealPath(candidate);
      if (realSock && !seenSocks.has(realSock) && fs.existsSync(realSock)) {
        seenSocks.add(realSock);
        bwrapArgs.push("--ro-bind", "/dev/null", realSock);
      }
    }
  }

  // 1. 先用空 tmpfs 遮盖敏感父目录（按由浅入深顺序），确保宿主机 $HOME、其他 runs/ 与 .control/.pinwhy 在内核 VFS 彻底不可见
  const fsRoot = path.parse(realChallenge).root;
  const sysTmps = new Set([fsRoot, "/tmp", "/private/tmp", "/var/tmp"]);
  const masks: string[] = [];
  if (safeRealHome && !sysTmps.has(safeRealHome)) masks.push(safeRealHome);
  if (allRunsRoot && !sysTmps.has(allRunsRoot) && (!safeRealHome || !isPathInside(allRunsRoot, safeRealHome))) {
    masks.push(allRunsRoot);
  }
  if (
    currentRunDir !== realChallenge &&
    !sysTmps.has(currentRunDir) &&
    (!safeRealHome || !isPathInside(currentRunDir, safeRealHome)) &&
    (!allRunsRoot || !isPathInside(currentRunDir, allRunsRoot))
  ) {
    masks.push(currentRunDir);
  }
  // 无论 challengeDir 落在何处，始终遮盖 challengeDir 自身顶层，确保 .control/、.pinwhy/、.pi-sessions/、trace.jsonl 绝不可见
  if (!sysTmps.has(realChallenge)) masks.push(realChallenge);
  for (const m of dedupeShallowestToDeepest(masks)) {
    bwrapArgs.push("--tmpfs", m);
  }

  // 2. 精准挂回允许只读访问的工具链与当前挑战客观资产
  const blockedForHomeTools = [FRUIT_REPO_ROOT, allRunsRoot ?? "", currentRunDir, realChallenge].filter(Boolean);
  const roPaths: string[] = [
    ...collectSafeHomeReadOnlyPaths(safeRealHome, blockedForHomeTools, env),
    FRUIT_TOOLS_DIR,
    FRUIT_SKILLS_DIR,
    path.join(realChallenge, "ro"),
    path.join(realChallenge, "artifacts"),
    path.join(realChallenge, "workers"),
    path.join(realChallenge, "assets.json"),
  ];
  for (const p of dedupeShallowestToDeepest(roPaths)) {
    if (fs.existsSync(p)) {
      bwrapArgs.push("--ro-bind", p, p);
    }
  }

  // 3. 仅对当前 Worker 自身目录开放读写权限（覆盖上方 workers/ 的只读绑定）
  bwrapArgs.push("--bind", realWorker, realWorker);

  // 3b. 物理遮蔽 workers/* 下所有 Pi 内部会话与配置目录（`.pi-sessions` / `.pi-agent`），
  // 杜绝 `grep -r` 扫描时泄露框架内部 JSONL 会话日志
  const piInternalDirs = collectWorkerPiInternalDirs(realChallenge, realWorker);
  for (const internalDir of piInternalDirs) {
    bwrapArgs.push("--tmpfs", internalDir);
  }

  bwrapArgs.push("--chdir", fs.existsSync(realCwd) ? realCwd : realWorker);
  bwrapArgs.push("--unshare-pid", "--die-with-parent");
  if (spec.isolateNet) {
    bwrapArgs.push("--unshare-net");
  }
  bwrapArgs.push("--", binary, ...args);

  return { command: "bwrap", args: bwrapArgs };
}

function escapeSbpl(p: string): string {
  return p.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** 构造 macOS `sandbox-exec`（Seatbelt SBPL）隔离策略（注意：Seatbelt 遵循最后命中规则优先，放行 `file-read-metadata` 保 `getcwd`） */
export function buildSeatbeltProfile(spec: OsSandboxSpec, env: NodeJS.ProcessEnv = process.env): string {
  const realChallenge = resolveNearestRealPath(spec.challengeDir);
  const realWorker = resolveNearestRealPath(spec.workerDir);
  const homeRaw = os.homedir();
  const realHome = homeRaw ? resolveNearestRealPath(homeRaw) : null;
  const safeRealHome = realHome && realHome !== "/" ? realHome : null;
  const { currentRunDir, allRunsRoot } = resolveAllRunsRoot(realChallenge, spec.runDir);

  const lines: string[] = [
    "(version 1)",
    "(allow default)",
  ];

  // 1. 隐藏 $HOME、其他 runs/ 与兄弟挑战目录的内容读取（保留 file-read-metadata 以支持 bash getcwd 遍历父目录）
  const readDenyRoots: string[] = [];
  if (safeRealHome) readDenyRoots.push(safeRealHome);
  if (allRunsRoot) readDenyRoots.push(allRunsRoot);
  if (currentRunDir !== realChallenge) readDenyRoots.push(currentRunDir);
  if (readDenyRoots.length > 0) {
    const subs = dedupeShallowestToDeepest(readDenyRoots).map((p) => `(subpath "${escapeSbpl(p)}")`).join(" ");
    lines.push(`(deny file-read-data ${subs})`);
  }

  // 2. 精准放行安全只读工具链与当前挑战工作区
  const blockedForHomeTools = [FRUIT_REPO_ROOT, allRunsRoot ?? "", currentRunDir, realChallenge].filter(Boolean);
  const readAllowRoots = dedupeShallowestToDeepest([
    ...collectSafeHomeReadOnlyPaths(safeRealHome, blockedForHomeTools, env),
    FRUIT_TOOLS_DIR,
    FRUIT_SKILLS_DIR,
    realChallenge,
  ]);
  if (readAllowRoots.length > 0) {
    const subs = readAllowRoots.map((p) => `(subpath "${escapeSbpl(p)}")`).join(" ");
    lines.push(`(allow file-read-data ${subs})`);
  }

  // 3. 在 challengeDir 内部再次精确封锁 Layer 1 框架内部文件/凭据目录（含兄弟 Worker 的 `.pi-sessions`/`.pi-agent`）
  const internalDeny = dedupeShallowestToDeepest([
    path.join(realChallenge, ".control"),
    path.join(realChallenge, ".pinwhy"),
    path.join(realChallenge, "mailbox.jsonl"),
    path.join(realChallenge, "trace.jsonl"),
    path.join(realChallenge, "llm_proxy.jsonl"),
    path.join(realChallenge, ".pi-sessions"),
    path.join(realChallenge, ".pi-agent"),
    path.join(realWorker, ".pi-sessions"),
    path.join(realWorker, ".pi-agent"),
    ...collectWorkerPiInternalDirs(realChallenge, realWorker),
  ]);
  const internalSubs = internalDeny.map((p) => `(subpath "${escapeSbpl(p)}")`).join(" ");
  lines.push(`(deny file-read-data ${internalSubs})`);

  // 4. 写隔离：默认全局禁止写，放行 /tmp 与 /dev，再显式拒绝 challengeDir 整树写（含 ro/、artifacts/、兄弟 workers/、.control/），
  // 最后仅开放当前 workerDir 写权限（即使 challengeDir 落在 /tmp 或 /var/folders 下也能锁死 ro/ 与队友目录）
  const tmpReal = resolveNearestRealPath(os.tmpdir());
  const writeAllowBase = dedupeShallowestToDeepest(["/tmp", "/private/tmp", "/dev", tmpReal]);
  lines.push("(deny file-write*)");
  lines.push(`(allow file-write* ${writeAllowBase.map((p) => `(subpath "${escapeSbpl(p)}")`).join(" ")})`);
  lines.push(`(deny file-write* (subpath "${escapeSbpl(realChallenge)}"))`);
  lines.push(`(allow file-write* (subpath "${escapeSbpl(realWorker)}"))`);

  // 5. 静态无靶机离线题：内核级禁止外网出站，仅保留目标为 localhost 的回环连接与本地 Unix socket
  if (spec.isolateNet) {
    lines.push("(deny network-outbound)");
    lines.push('(allow network-outbound (remote ip "localhost:*"))');
    lines.push("(allow network-outbound (remote unix-socket))");
  }

  return lines.join("\n");
}

export function buildSeatbeltLaunch(
  binary: string,
  args: string[],
  spec: OsSandboxSpec,
  env: NodeJS.ProcessEnv = process.env,
): CommandLaunchSpec {
  const profile = buildSeatbeltProfile(spec, env);
  return {
    command: "sandbox-exec",
    args: ["-p", profile, binary, ...args],
  };
}

/** 根据 Worker 配置构造 `bash` / `pty` 子进程的 OS 沙箱包装函数；降级为 `none` 时返回 undefined（零开销直跑） */
export function createCommandSandboxWrapper(
  cfg: Pick<WorkerConfigFile, "osSandboxMode" | "osNetIsolated" | "challengeDir" | "workerDir" | "runDir"> | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ((binary: string, args: string[], cwd: string) => CommandLaunchSpec) | undefined {
  if (!cfg || !cfg.osSandboxMode || cfg.osSandboxMode === "none") return undefined;
  const spec: OsSandboxSpec = {
    mode: cfg.osSandboxMode,
    challengeDir: cfg.challengeDir,
    workerDir: cfg.workerDir,
    runDir: cfg.runDir,
    isolateNet: Boolean(cfg.osNetIsolated),
  };
  return (binary: string, args: string[], cwd: string): CommandLaunchSpec => {
    if (spec.mode === "bwrap") {
      return buildBwrapLaunch(binary, args, cwd, spec, env);
    }
    return buildSeatbeltLaunch(binary, args, spec, env);
  };
}
