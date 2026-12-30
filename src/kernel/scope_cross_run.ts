/**
 * 跨 run / 跨挑战路径隔离与符号链接规范化辅助模块（从 scope_policy.ts 拆出以保持微内核单文件 < 1000 行）：
 * - `resolveNearestRealPath`：沿最近存在祖先执行 `realpathSync`，防不存在末级路径或 symlink 绕过 containment 校验；
 * - `isCrossRunIsolatedPath` / `hasCrossRunIsolationViolation`：Layer 1 不可关闭边界，封锁跨 run / 跨挑战路径及 `/proc/<pid>/(cwd|root|environ|cmdline|fd)` 旁路。
 */
import fs from "node:fs";
import path from "node:path";

/** 将目标路径沿最近存在祖先做 `realpathSync` 规范化，防止不存在末级文件或符号链接绕过路径 containment 校验 */
export function resolveNearestRealPath(absPath: string): string {
  const normalized = path.resolve(absPath);
  const missingTail: string[] = [];
  let probe = normalized;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    missingTail.unshift(path.basename(probe));
    probe = parent;
  }
  try {
    const realBase = fs.realpathSync(probe);
    return missingTail.length > 0 ? path.join(realBase, ...missingTail) : realBase;
  } catch {
    return normalized;
  }
}

interface RunIsolationRoots {
  challengeRoot: string;
  currentRunDir: string;
  allRunsRoot?: string;
}

function resolveRunIsolationRoots(challengeDir: string, runDir?: string): RunIsolationRoots {
  const challengeRoot = resolveNearestRealPath(challengeDir);
  let currentRunDir = challengeRoot;
  if (runDir) {
    currentRunDir = resolveNearestRealPath(runDir);
  } else {
    // 兼容旧配置无 runDir：仅当结构确实是 <runs>/<run>/<challenge> 时才推导 run 边界，避免把 /tmp 误判成 run 根
    const parent = path.dirname(challengeRoot);
    if (path.basename(path.dirname(parent)) === "runs") currentRunDir = parent;
  }
  const parent = path.dirname(currentRunDir);
  return {
    challengeRoot,
    currentRunDir,
    allRunsRoot: path.basename(parent) === "runs" ? parent : undefined,
  };
}

function isPathInsideRoot(target: string, root: string): boolean {
  return target === root || target.startsWith(root + path.sep);
}

const CROSS_RUN_PROC_RE =
  /^\/proc\/(?:\d+|\*|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|\[[^\]]+\])\/(?:cwd|root|environ|cmdline|fd)(?:\/|$)/;

/** 判定单个路径是否越界指向当前 run 之外或相邻 challengeDir（含 `/proc/<pid>/*` 旁路） */
export function isCrossRunIsolatedPath(
  rawTarget: string,
  challengeDir: string,
  baseDir: string,
  runDir?: string,
): boolean {
  if (!rawTarget) return false;
  const resolved = path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(baseDir, rawTarget);
  if (CROSS_RUN_PROC_RE.test(resolved)) return true;
  const real = resolveNearestRealPath(resolved);
  const { challengeRoot, currentRunDir, allRunsRoot } = resolveRunIsolationRoots(challengeDir, runDir);
  if (isPathInsideRoot(real, challengeRoot)) return false;
  if (currentRunDir !== challengeRoot && isPathInsideRoot(real, currentRunDir)) return true;
  return Boolean(allRunsRoot && isPathInsideRoot(real, allRunsRoot));
}

/**
 * 扫描 bash/pty 命令中的跨 run 路径引用：
 * - 先剥离 target URL，避免靶机自身 Web 路由误伤；
 * - 提取绝对路径与 `../` 相对路径，计算 realpath 后按当前 challengeDir containment 判定；
 * - 任何 `/proc/<pid>/(cwd|root|environ|cmdline|fd)` 直接拒绝。
 */
export function hasCrossRunIsolationViolation(
  command: string,
  challengeDir: string,
  workerDir: string,
  runDir?: string,
): boolean {
  if (!command) return false;
  const stripped = command.replace(/https?:\/\/[^\s"'`<>|;&)]+/gi, " ");
  const { challengeRoot, currentRunDir, allRunsRoot } = resolveRunIsolationRoots(challengeDir, runDir);
  if (/(?:^|[\s"'`;|&()=])\/proc\/(?:[^\s"'`/;|&()]+)\/(?:cwd|root|environ|cmdline|fd)(?:\/|$|\s|[\s"'`;|&)])/i.test(stripped)) {
    return true;
  }

  const checkCandidate = (resolved: string): boolean => {
    const real = resolveNearestRealPath(resolved);
    if (isPathInsideRoot(real, challengeRoot)) return false;
    return (
      (currentRunDir !== challengeRoot && isPathInsideRoot(real, currentRunDir)) ||
      Boolean(allRunsRoot && isPathInsideRoot(real, allRunsRoot))
    );
  };

  for (const token of stripped.match(/(?:~|\$HOME|\$\{HOME\})?\/[^\s"'`;|&<>(){}]*/g) ?? []) {
    if (token.startsWith("~") || token.startsWith("$")) {
      if (/\/runs\//.test(token) && !token.includes(challengeRoot)) return true;
      continue;
    }
    if (checkCandidate(path.resolve(token))) return true;
  }
  for (const token of stripped.match(/(?:\.\.?\/)+[^\s"'`;|&<>(){}]*/g) ?? []) {
    if (checkCandidate(path.resolve(workerDir, token))) return true;
  }
  return false;
}
