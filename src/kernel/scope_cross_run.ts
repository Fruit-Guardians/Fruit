/**
 * 跨 run / 跨挑战路径隔离与符号链接规范化辅助模块（从 scope_policy.ts 拆出以保持微内核单文件 < 1000 行）：
 * - `resolveNearestRealPath`：使用 `lstatSync` + `readlinkSync` 逐跳解析悬空软链与祖先软链（最多 40 跳），
 *   彻底根治「悬空软链指向 `ro/`、`.control/`、`.pinwhy/` 或跨 run 目录」绕过路径 containment 校验；
 * - `isCrossRunIsolatedPath` / `hasCrossRunIsolationViolation`：Layer 1 不可关闭边界，封锁跨 run / 跨挑战路径、
 *   分段 `cd ../..` 逃逸与 `/proc/(<pid>|self|thread-self)/(cwd|root|environ|cmdline|fd)` 旁路。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_SYMLINK_HOPS = 40;

/**
 * 将目标路径沿最近存在祖先（含悬空软链！）做真实路径规范化：
 * 若目标本身或其任意祖先为悬空符号链接，使用 `lstatSync` + `readlinkSync` 解析其真实指向并重入判定，
 * 避免 `fs.existsSync` 将悬空软链误判为“普通待创建文件”导致 `write`/`edit` 逃逸。
 */
export function resolveNearestRealPath(absPath: string): string {
  let current = path.resolve(absPath);

  for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop++) {
    const missingTail: string[] = [];
    let probe = current;
    let followedSymlink = false;

    while (true) {
      let st: fs.Stats | undefined;
      try {
        st = fs.lstatSync(probe, { throwIfNoEntry: false });
      } catch {
        st = undefined;
      }

      if (st?.isSymbolicLink()) {
        try {
          const linkTarget = fs.readlinkSync(probe);
          const resolvedLink = path.resolve(path.dirname(probe), linkTarget);
          current = missingTail.length > 0 ? path.join(resolvedLink, ...missingTail) : resolvedLink;
          followedSymlink = true;
          break;
        } catch {
          // 读取软链失败时保守返回当前路径
          return current;
        }
      }

      if (st) {
        try {
          const realBase = fs.realpathSync(probe);
          return missingTail.length > 0 ? path.join(realBase, ...missingTail) : realBase;
        } catch {
          return current;
        }
      }

      const parent = path.dirname(probe);
      if (parent === probe) {
        return current;
      }
      missingTail.unshift(path.basename(probe));
      probe = parent;
    }

    if (!followedSymlink) break;
  }

  return current;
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
  /^\/proc\/(?:\d+|self|thread-self|\*|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|\[[^\]]+\])\/(?:cwd|root|environ|cmdline|fd)(?:\/|$)/i;

/** 判定单个路径是否越界指向当前 run 之外或相邻 challengeDir（含 `/proc/(<pid>|self)/*` 与软链指向 `/proc` 旁路） */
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
  if (CROSS_RUN_PROC_RE.test(real)) return true;
  const { challengeRoot, currentRunDir, allRunsRoot } = resolveRunIsolationRoots(challengeDir, runDir);
  if (isPathInsideRoot(real, challengeRoot)) return false;
  if (currentRunDir !== challengeRoot && isPathInsideRoot(real, currentRunDir)) return true;
  return Boolean(allRunsRoot && isPathInsideRoot(real, allRunsRoot));
}

function expandHomePrefix(token: string): string {
  const home = os.homedir();
  if (token === "~" || token.startsWith("~/")) {
    return path.join(home, token.slice(1));
  }
  if (token.startsWith("$HOME/") || token === "$HOME") {
    return path.join(home, token.slice(5));
  }
  if (token.startsWith("${HOME}/") || token === "${HOME}") {
    return path.join(home, token.slice(7));
  }
  return token;
}

/**
 * 扫描 bash/pty 命令中的跨 run 路径引用：
 * - 先剥离纯目标 URL（遇 `$` 或反引号立即截断，防止 `http://x/$(cat${IFS}/proc/1/environ)` 借 URL 剥离逃逸）；
 * - 按 shell 子句模拟 `cd`/`pushd` 目录栈（含裸 `..`），杜绝 `cd ../.. && cat ../other/assets.json` 或 `cd .. && cd .. && cd ..` 逃逸；
 * - 提取绝对路径、家目录路径与 `../` 相对路径，经 `resolveNearestRealPath` 复核 containment 与 `/proc` 旁路。
 */
export function hasCrossRunIsolationViolation(
  command: string,
  challengeDir: string,
  workerDir: string,
  runDir?: string,
): boolean {
  if (!command) return false;
  // 严禁把 `$` / `` ` `` 吞入 URL 剥离，避免命令替换藏匿路径
  const stripped = command.replace(/https?:\/\/[^\s"'`<>|;&)$]+/gi, " ");
  const { challengeRoot, currentRunDir, allRunsRoot } = resolveRunIsolationRoots(challengeDir, runDir);
  if (/(?:^|[\s"'`;|&()=])\/proc\/(?:[^\s"'`/;|&()]+)\/(?:cwd|root|environ|cmdline|fd)(?:\/|$|\s|[\s"'`;|&)])/i.test(stripped)) {
    return true;
  }

  const checkCandidate = (resolved: string): boolean => {
    if (CROSS_RUN_PROC_RE.test(resolved)) return true;
    const real = resolveNearestRealPath(resolved);
    if (CROSS_RUN_PROC_RE.test(real)) return true;
    if (isPathInsideRoot(real, challengeRoot)) return false;
    return (
      (currentRunDir !== challengeRoot && isPathInsideRoot(real, currentRunDir)) ||
      Boolean(allRunsRoot && isPathInsideRoot(real, allRunsRoot))
    );
  };

  // 按 shell 连接符逐子句推进模拟 cwd，拦截分段 cd 跳出 challengeRoot
  let simCwd = resolveNearestRealPath(workerDir);
  const clauses = stripped.split(/(?:&&|\|\||[;\n|])/);
  for (const clause of clauses) {
    const cdMatch = /^\s*(?:cd|pushd)\s+(?:--?\s+)?['"]?([^\s'"`;&|]+)['"]?/.exec(clause);
    if (cdMatch?.[1]) {
      const cdArg = expandHomePrefix(cdMatch[1]);
      if (cdArg !== "-") {
        const nextDir = path.isAbsolute(cdArg) ? path.resolve(cdArg) : path.resolve(simCwd, cdArg);
        if (checkCandidate(nextDir)) return true;
        simCwd = resolveNearestRealPath(nextDir);
      }
    }

    for (const token of clause.match(/(?:~|\$HOME|\$\{HOME\})?\/[^\s"'`;|&<>(){}]*/g) ?? []) {
      if (token.startsWith("~") || token.startsWith("$")) {
        if (/\/runs(?:\/|$)/.test(token) && !token.includes(challengeRoot)) return true;
        if (checkCandidate(path.resolve(expandHomePrefix(token)))) return true;
        continue;
      }
      if (checkCandidate(path.resolve(token))) return true;
    }

    // 涵盖 `../foo`、`../../` 以及裸 `..` 相对父目录令牌
    for (const token of clause.match(/(?:^|[\s"'`=])((?:\.\.?\/)+[^\s"'`;|&<>(){}]*|\.\.(?=$|[\s"'`;|&<>(){}]))/g) ?? []) {
      const cleanTok = token.replace(/^[\s"'`=]+/, "");
      if (!cleanTok) continue;
      if (checkCandidate(path.resolve(simCwd, cleanTok))) return true;
    }
  }

  return false;
}
