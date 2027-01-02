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
import { fileURLToPath } from "node:url";

const MAX_SYMLINK_HOPS = 40;
const FRUIT_TOOLS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../src/tools");
const FRUIT_SKILLS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../src/skills");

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
 * 判定文件工具访问路径是否越界逃逸至宿主机用户目录（`$HOME`）内且不在当前挑战目录内：
 * - 允许访问当前 `challengeDir` 内的全部合法路径（仍由 `.control/`、`clean` 与 `cross_run` 守卫把关）；
 * - 仅在只读文件工具（`allowToolsDir: true`）下放行 Fruit 自带只读微传感器目录 `src/tools/` 与按需参考卡片目录 `src/skills/`；
 * - 放行 `$HOME` 之外的常规系统/临时路径（如 `/tmp`、`/usr/share`、`/opt`）；
 * - 严防 Worker 通过 `read`/`grep`/`find`/`ls`/`write`/`edit` 翻读或篡改宿主机个人配置、模板库或源码（如 `~/.ssh`、`~/.claude`、`~/Desktop`、`~/nuclei-templates`）。
 */
export function isHostHomeEscapedPath(
  rawTarget: string,
  challengeDir: string,
  baseDir: string,
  opts?: { allowToolsDir?: boolean },
): boolean {
  if (!rawTarget) return false;
  const home = os.homedir();
  if (!home) return false;
  const realHome = resolveNearestRealPath(home);
  if (!realHome || realHome === path.parse(realHome).root) return false;

  const expanded = expandHomePrefix(rawTarget.trim());
  const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(baseDir, expanded);
  const real = resolveNearestRealPath(resolved);
  const challengeRoot = resolveNearestRealPath(challengeDir);
  if (isPathInsideRoot(real, challengeRoot)) return false;
  if (
    opts?.allowToolsDir &&
    (isPathInsideRoot(real, resolveNearestRealPath(FRUIT_TOOLS_DIR)) ||
      isPathInsideRoot(real, resolveNearestRealPath(FRUIT_SKILLS_DIR)))
  ) {
    return false;
  }
  return isPathInsideRoot(real, realHome);
}

const SPOOF_HEADER_NAMES =
  "(?:x-forwarded-for|x-real-ip|x-client-ip|x-originating-ip|true-client-ip|cf-connecting-ip|client-ip)";
const CLIENT_IP_SPOOF_HEADER_RE = new RegExp(
  `(?:` +
    `(?:^|["']|\\\\[rn])\\s*${SPOOF_HEADER_NAMES}["']?\\s*[:=]\\s*["']?\\s*(?:[0-9a-fA-F.:_-]+\\s*,\\s*)*` +
    `|` +
    `(?:^|[\\s=])${SPOOF_HEADER_NAMES}:(?:[0-9a-fA-F.:_-]+,)*` +
    `|` +
    `(?:^|["']|\\\\[rn])\\s*forwarded["']?\\s*[:=]\\s*["']?[^"'\`\\n|&$<>{}()]*\\bfor=["']?` +
    `|` +
    `(?:^|[\\s=])forwarded:[^\\s"'\`\\n|&;$<>{}()]*\\bfor=` +
  `)$`,
  "i",
);
const PRIVATE_GW_IPV4_RE =
  /^(?:10\.\d{1,3}\.\d{1,3}\.(?:1|254)|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.(?:1|254)|192\.168\.\d{1,3}\.(?:1|254))$/;

/**
 * 判定命令中裸 IPv4 匹配是否明确位于客户端 IP 伪造请求头（`X-Forwarded-For` / `X-Real-IP` / `Forwarded: for=`）的值内：
 * 仅用于豁免 Layer 2 私网默认网关（`.1`/`.254`）误拦，绝不豁免 Layer 1 元数据/代理端口与 Layer 3 禁止名单。
 */
export function isClientIpSpoofHeaderGatewayMatch(command: string, matchIndex: number, token: string): boolean {
  if (!token || token.includes(":") || !PRIVATE_GW_IPV4_RE.test(token)) return false;
  const lineStart = command.lastIndexOf("\n", Math.max(0, matchIndex - 1)) + 1;
  const prefixStart = Math.max(lineStart, matchIndex - 120);
  const prefix = command.slice(prefixStart, matchIndex);
  return CLIENT_IP_SPOOF_HEADER_RE.test(prefix);
}

const HARNESS_SENSITIVE_TAIL_RE =
  /(?:^|\/)(?:assets\.json|\.pinwhy|\.control|mailbox\.jsonl|trace\.jsonl|llm_proxy\.jsonl|progress_snapshot\.json|lead_handoff\.md|workers|artifacts|runs)(?:\/|$)/i;
const REMOTE_HTTP_OR_DOC_CMD_RE =
  /\b(?:curl|wget|httpie|requests\.|httpx\.|urllib|http\.client|aiohttp|fetch\()\b|cat\s+>{1,2}\s*[^\s;|&]+\.(?:md|txt|log|py)\b/i;
const LOCAL_PROC_READ_PRIMITIVE_RE =
  /(?:^|[\s;|&`(])(?:cat(?!\s*>)|head|tail|less|more|strings|ls|find|grep|rg|sed|awk|readlink|realpath|stat|file(?!\s*=)|od|xxd|hexdump|base64|tr|cp|tar|dd|ln|cd)\b|<\s*\/proc\/|\b(?:open|readFile|readFileSync|readlink|readlinkSync|listdir|scandir|walk|fopen|Path|ReadFile)\s*\(|\$\(|`/i;
const NON_SELF_PROC_PID_RE = /\/proc\/(?!self\/|1\/|thread-self\/)(?:\d+|\*|\$|\[)/i;

/**
 * 判定命令中的 `/proc/*` 是否仅为发往远端靶机的 LFI 探测载荷或写本地笔记：
 * - 允许 `curl ... -d 'p=/proc/self/environ' | tr '\0' '\n'` 这类对 curl stdout 做后处理的管道（`|` 后段绝不含 `/proc/`），
 *   同时不把 `-F file=/proc/self/environ` 的表单字段名误判成本地 `file` 命令；
 * - 严禁任何本地读 `/proc` 旁路（`cat /proc/...`、`< /proc/...`、`$(...)` 或带 `;`/`&&` 拼接本地命令）。
 */
function isRemoteProcPayloadOnly(command: string): boolean {
  if (!REMOTE_HTTP_OR_DOC_CMD_RE.test(command)) return false;
  // 按管道拆段：仅检查实际包含 `/proc/` 的段，放行后段仅处理远程响应 stdout 的 `| tr` / `| grep` / `| head`
  if (/[;&`]|\$\(/.test(command)) {
    if (NON_SELF_PROC_PID_RE.test(command)) return false;
    return !LOCAL_PROC_READ_PRIMITIVE_RE.test(command);
  }
  const pipeSegs = command.split("|");
  const procSegs = pipeSegs.filter((s) => /\/proc\//i.test(s));
  if (procSegs.length === 0) return false;
  for (const seg of procSegs) {
    if (!REMOTE_HTTP_OR_DOC_CMD_RE.test(seg)) return false;
    if (LOCAL_PROC_READ_PRIMITIVE_RE.test(seg)) return false;
    // 在纯 curl/wget HTTP 请求段内允许小 PID 枚举（如 LFI 探测 `/proc/7/cmdline`），但仍禁止通配符/变量展开
    if (/\/proc\/(?:\*|\$|\[)/i.test(seg)) return false;
    if (NON_SELF_PROC_PID_RE.test(seg) && !/^\s*(?:curl|wget)\b/i.test(seg.trim())) return false;
  }
  return true;
}

/**
 * 识别嵌套在脚本/请求参数中的远端路径穿越测试串（如 `'../../../../etc/passwd'`、`'../../../../flag'`、`'../../../../package.json'`）：
 * 因 `workerDir` 位于 `<repo>/runs/<run>/<ch>/workers/<wid>` 恰好 4 层深，多层 `../` 会碰巧拼进 `runs/` 形成不存在路径；
 * 仅当包含 >=2 级 `../`、尾部不含 `..` 伪装且不命中任何 Harness 敏感文件名、目标不等于边界目录本身、
 * 且对应一级子目录在宿主机 `runs/` 下真实不存在时放行。
 */
function isSyntheticRelativeTraversalPayload(
  cleanTok: string,
  resolved: string,
  currentRunDir: string,
  allRunsRoot?: string,
): boolean {
  if (!cleanTok.startsWith("../../")) return false;
  const tail = cleanTok.replace(/^(?:\.\.\/)+/, "");
  if (!tail || tail.includes("..") || HARNESS_SENSITIVE_TAIL_RE.test(tail)) return false;
  const real = resolveNearestRealPath(resolved);
  for (const boundary of [currentRunDir, allRunsRoot]) {
    if (!boundary || real === boundary || !isPathInsideRoot(real, boundary)) continue;
    const rel = path.relative(boundary, real);
    const firstSeg = rel.split(path.sep)[0];
    if (!firstSeg || firstSeg === "..") return false;
    const probe = path.join(boundary, firstSeg);
    try {
      if (fs.lstatSync(probe, { throwIfNoEntry: false })) return false;
    } catch {
      return false;
    }
    return true;
  }
  return false;
}

/** 剥离 heredoc 正文（仅用于相对 `../` / 裸 `..` 扫描，绝对路径与 `/proc` 仍扫描完整命令防止内联脚本绕过，Issue #4） */
function stripHeredocBodies(command: string): string {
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
  return kept.join("\n");
}

/**
 * 扫描 bash/pty 命令中的跨 run 路径引用：
 * - 先剥离纯目标 URL（遇 `$` 或反引号立即截断，防止 `http://x/$(cat${IFS}/proc/1/environ)` 借 URL 剥离逃逸）；
 * - 绝对路径、家目录路径与 `/proc` 旁路在原始命令全文（含 heredoc 正文）严格零容忍校验；
 * - 相对 `../` / 裸 `..` 与 `cd`/`pushd` 追踪仅在剥离 heredoc 正文后的真实 shell 命令上执行，杜绝写脚本与测 Web 路径穿越（如 `'/..;/flag'`、`sed`）误杀。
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
  const allowRemoteProcPayload = isRemoteProcPayloadOnly(command);
  const { challengeRoot, currentRunDir, allRunsRoot } = resolveRunIsolationRoots(challengeDir, runDir);
  if (
    !allowRemoteProcPayload &&
    /(?:^|[\s"'`;|&()=])\/proc\/(?:[^\s"'`/;|&()]+)\/(?:cwd|root|environ|cmdline|fd)(?:\/|$|\s|[\s"'`;|&)])/i.test(stripped)
  ) {
    return true;
  }

  const realHome = (() => {
    const h = os.homedir();
    if (!h) return undefined;
    const resolved = resolveNearestRealPath(h);
    return resolved && resolved !== path.parse(resolved).root ? resolved : undefined;
  })();
  const realToolsDir = resolveNearestRealPath(FRUIT_TOOLS_DIR);
  const realSkillsDir = resolveNearestRealPath(FRUIT_SKILLS_DIR);
  // 若 allRunsRoot 存在（如 `/app/runs` 或 `~/Fruit/runs`），封锁对其直接父目录（仓库/应用根）的整树扫描，但绝不误拦 `/` 或 `/tmp`
  const runsParent = (() => {
    if (!allRunsRoot) return undefined;
    const p = path.dirname(allRunsRoot);
    const fsRoot = path.parse(p).root;
    const sysTmps = new Set([fsRoot, "/tmp", "/private/tmp", "/var/tmp", resolveNearestRealPath(os.tmpdir())]);
    return sysTmps.has(p) ? undefined : p;
  })();

  const checkCandidate = (resolved: string): boolean => {
    if (CROSS_RUN_PROC_RE.test(resolved)) return !allowRemoteProcPayload;
    const real = resolveNearestRealPath(resolved);
    if (CROSS_RUN_PROC_RE.test(real)) return !allowRemoteProcPayload;
    if (isPathInsideRoot(real, challengeRoot)) return false;
    // 放行 Fruit 自带只读 src/tools/ 与 src/skills/，与文件工具边界保持单一事实源
    if (isPathInsideRoot(real, realToolsDir) || isPathInsideRoot(real, realSkillsDir)) return false;
    if (
      (currentRunDir !== challengeRoot && isPathInsideRoot(real, currentRunDir)) ||
      Boolean(allRunsRoot && isPathInsideRoot(real, allRunsRoot))
    ) {
      return true;
    }
    // P0 安全边界：封锁 bash/pty 扫描 runs/ 直接祖先目录或宿主机 $HOME 内任意非当前挑战路径（如 `find /home/bx ...`、`ls ~`）
    if (runsParent && real === runsParent) return true;
    if (realHome && isPathInsideRoot(real, realHome)) return true;
    return false;
  };

  // 1a. 全文（含 heredoc）绝对路径零容忍检查：阻断脚本内硬编码宿主机绝对路径（如 `/app/runs/other/x`、`/home/user/...`）
  for (const m of stripped.matchAll(/(?:^|[\s"'`=:(,])(\/[^\s"'`;|&<>(){},]*)/g)) {
    const token = m[1];
    if (!token) continue;
    if (checkCandidate(path.resolve(token))) return true;
  }

  // 2. 仅在剥离 heredoc 正文后的真实 shell 子句上检查家目录符号（`~`/`$HOME`）、推进模拟 cwd 并检查相对 `../` / 裸 `..`：
  // 绝不把发往远端靶机的 RCE/CMDi 脚本正文（如 `requests.post(..., data={"cmd": "cat ~/.ssh/id_rsa"})`）误杀为本地读宿主机
  const shellOnly = stripHeredocBodies(stripped);
  const shellForHomeScan = shellOnly.replace(
    /(?:^|\s)(?:-H|--header|-d|--data(?:-(?:raw|urlencode|binary|ascii))?|-F|--form)\s+(?:'[^']*'|"[^"$`]*"|[^\s"'$`]+)/gi,
    " ",
  );
  for (const m of shellForHomeScan.matchAll(
    /(?:^|[\s"'`=:(,])((?:~|\$HOME|\$\{HOME\})\/[^\s"'`;|&<>(){},]*|\$HOME(?=$|[\s"'`;|&<>(){},])|\$\{HOME\}(?=$|[\s"'`;|&<>(){},]))/g,
  )) {
    const token = m[1];
    if (!token) continue;
    const expanded = expandHomePrefix(token);
    if (expanded === token && /\/runs(?:\/|$)/.test(token) && !token.includes(challengeRoot)) return true;
    if (checkCandidate(path.resolve(expanded))) return true;
  }
  // 单独识别常见本地文件系统命令后紧跟的裸 `~` 参数（如 `find ~ -name ...`、`ls ~`、`cd ~`），避开 `awk '$1 ~ /pat/'` 与 heredoc 正文
  if (/(?:^|[\s;|&`(])(?:cd|pushd|ls|find|grep|rg|cat|head|tail|du|tree|tar|cp|mv|rm|stat|realpath|readlink)\b[^\n;|&`]*\s~(?=$|[\s"'`;|&<>(){},])/i.test(shellForHomeScan)) {
    if (realHome && checkCandidate(realHome)) return true;
  }
  let simCwd = resolveNearestRealPath(workerDir);
  const clauses = shellOnly.split(/(?:&&|\|\||[;\n|])/);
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

    // 跳过已校验过的 cd/pushd 参数前缀，避免 `cd ../..` 更新 simCwd 后再被同一子句二次叠加解析成 `../../../..` 误拦
    const postCdClause = cdMatch ? clause.slice(cdMatch[0].length) : clause;

    // 剥离引号内明显的 Web 路径穿越参数（如 `'/..;/flag'`、`%2e%2e`）与 `sed` 替换表达式，避免非本地文件操作字面量误杀
    const relClause = /^\s*sed\b/i.test(postCdClause)
      ? postCdClause.replace(/'[^']*'|"[^"]*"/g, " ")
      : postCdClause.replace(/['"][^'"]*(?:\.\.;|%2e%2e)[^'"]*['"]/gi, " ");

    // 涵盖 `../foo`、`../../` 以及裸 `..` 相对父目录令牌
    for (const token of relClause.match(/(?:^|[\s"'`=])((?:\.\.?\/)+[^\s"'`;|&<>(){}]*|\.\.(?=$|[\s"'`;|&<>(){}]))/g) ?? []) {
      const cleanTok = token.replace(/^[\s"'`=]+/, "");
      if (!cleanTok) continue;
      const resolved = path.resolve(simCwd, cleanTok);
      if (checkCandidate(resolved) && !isSyntheticRelativeTraversalPayload(cleanTok, resolved, currentRunDir, allRunsRoot)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Layer 1 内部账本/凭据/会话路径（所有模式均严禁经附件、聚焦文件或活记忆注入 Prompt）：
 * 涵盖 `.control/`、`.pinwhy/`、`mailbox.jsonl`、`trace.jsonl`、`llm_proxy.jsonl`、`.pi-sessions/` 与 `.pi-agent/`，
 * 同时放行工作区内的普通客观产物（如 `ro/` 或 Lead 反编译的 `workers/<lead>/main.asm`），消除队友读监狱误杀。
 */
export function isHarnessInternalRef(challengeDir: string, rawRef: string, baseDir?: string): boolean {
  const trimmed = rawRef.trim();
  if (!trimmed) return true;
  const filePart = trimmed.replace(/:\d+(?:-\d+)?$/, "").trim();
  if (!filePart) return true;
  const realRoot = resolveNearestRealPath(challengeDir);
  // 与 `resolveSafeChallengePath` 严格采用相同解析顺序，优先命中真实存在的候选路径，杜绝符号链接错位绕过
  const candidates: string[] = [];
  if (path.isAbsolute(filePart)) {
    candidates.push(filePart);
  } else {
    if (baseDir) candidates.push(path.resolve(baseDir, filePart));
    candidates.push(path.resolve(realRoot, filePart));
    if (filePart.startsWith("../../") && filePart.length > 6) {
      candidates.push(path.resolve(realRoot, filePart.slice(6)));
    }
  }
  let chosen = candidates[0];
  for (const c of candidates) {
    try {
      fs.lstatSync(c);
      chosen = c;
      break;
    } catch {
      // Try next candidate
    }
  }
  const canonicalTarget = resolveNearestRealPath(chosen);
  const rel = path.relative(realRoot, canonicalTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return true;
  const posixRel = rel.split(path.sep).join("/");
  return (
    posixRel === ".control" ||
    posixRel.startsWith(".control/") ||
    posixRel === ".pinwhy" ||
    posixRel.startsWith(".pinwhy/") ||
    posixRel === "mailbox.jsonl" ||
    posixRel === "trace.jsonl" ||
    posixRel === "llm_proxy.jsonl" ||
    /(?:^|\/)(?:\.pi-sessions|\.pi-agent)(?:\/|$)/i.test(posixRel)
  );
}
