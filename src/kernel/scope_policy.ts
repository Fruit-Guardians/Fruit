/**
 * 三层确定性安全边界策略引擎（Fail-Closed / Deny Overrides / Complete Mediation）：
 *
 * 1. Layer 1 · `runtime_baseline`（不可关闭的运行时安全底线，永远最先校验、任何模式/配置均不可卸载）：
 *    - 封锁回环 L0 LLM 代理端口（127.0.0.1 / localhost / [::1] / 0.0.0.0 命中 `proxyPort`）；
 *    - 封锁控制面敏感凭据环境变量与 `.control/` 隔离控制目录访问（防止 Worker 窃取 `workerToken` 或密钥）；
 *    - 封锁云宿主机元数据地址（169.254.169.254 / metadata.google.internal / 100.100.100.200）及本机代理 Fake-IP（198.18.0.0/15）。
 * 2. Layer 2 · `env_constraint`（部署/沙箱环境约束，默认保守全开，仅允许叠加收紧或按显式环境配置声明）：
 *    - 拦截评测平台 API（`/api/v1/ranges`、`.tsecbench.gw`、`benchmarkHost`）、宿主机管理端口（2375/2376/6443/10250）与私网默认网关（.1/.254）。
 * 3. Layer 3 · `authorization_policy`（显式授权与禁止名单，Deny Overrides 永远优先于 Allow）：
 *    - 先校验 `extraForbidden` 禁区（含邻槽靶机 IP），再在显式声明 `allowedHosts` 非空时执行 Fail-Closed 白名单校验；
 *    - 精准放行非 `proxyPort` 的回环高位端口，确保 chisel/gost SOCKS5 隧道与本地调试不受误伤。
 */
import fs from "node:fs";
import path from "node:path";

export type SecurityLayer = "runtime_baseline" | "env_constraint" | "authorization_policy";

export interface EnvironmentConstraints {
  /** 拦截评测平台 API（/api/v1/ranges、.tsecbench.gw、benchmarkHost），默认 true */
  blockPlatformApis?: boolean;
  /** 拦截容器/集群宿主机管理端口（2375/2376/6443/10250），默认 true */
  blockInfraPorts?: boolean;
  /** 拦截私网/Docker 默认网桥网关（.1/.254），默认 true */
  blockPrivateGateways?: boolean;
}

export interface ScopeCheckContext {
  proxyPort: number;
  benchmarkHost?: string;
  extraForbidden?: string[];
  /** 可选显式授权目标白名单（非空时对非回环目标执行 Fail-Closed 校验；Deny 永远优先于 Allow） */
  allowedHosts?: string[];
  /** Layer 2 环境约束开关（缺省全开，绝不影响 Layer 1 运行时安全底线） */
  environmentConstraints?: EnvironmentConstraints;
}

export interface ScopeVerdict {
  forbidden: boolean;
  reason?: string;
  layer?: SecurityLayer;
}

const PLATFORM_PORTS = new Set([2375, 2376, 6443, 10250]);
const RFC1918_GATEWAY_RE =
  /^(?:10\.\d{1,3}\.\d{1,3}\.(?:1|254)|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.(?:1|254)|192\.168\.\d{1,3}\.(?:1|254))$/;
// RFC 2544 基准测试网段常被本机代理（Clash/Mihomo/TUN）用作 Fake-IP，严禁当作真实目标探测
const PROXY_FAKE_IP_RE = /^198\.1[89]\.\d{1,3}\.\d{1,3}$/;
const CLOUD_METADATA_HOSTS = new Set(["169.254.169.254", "metadata.google.internal", "100.100.100.200"]);
const RUNTIME_SECRET_RE =
  /\b(?:benchmark_token|deepseek_api_key(?:_2)?|fruit_planner_api_key|fruit_fallback_api_key|fruit_worker_config)\b/i;
const CONTROL_DIR_CMD_RE = /(?:^|[\s"'`/;(=])(?:\.\.\/)*\.control(?:\/|$|[\s"'`;|&)])/i;
/** Layer 1 运行时内部遥测与会话文件：所有执行期 Worker 与 Team Lead 均禁止直接翻读（杜绝旁路内耗与隔离穿透） */
const HARNESS_INTERNAL_CMD_RE =
  /(?:^|[\s"'`/;(=])(?:\.\.\/)*(?:trace\.jsonl|llm_proxy\.jsonl|\.pi-sessions|\.pi-agent)(?:$|[\s"'`/;|&)])/i;
const LOCAL_FS_PREFIX_RE =
  /^(?:\.\.?|\$|~|\/(?:tmp|var|Users|home|opt|app|workspace|root|srv|mnt|private|etc)\b)|(?:^|\/)runs\//i;
const PEER_ARTIFACT_REL_RE = /^artifacts\/(?:exec_|live_|report_|msg_|pinwhy_snapshot\.md)/i;
const PEER_ARTIFACT_CMD_RE =
  /(?:^|[\s"'`/;(=])(?:[^\s"'`;()]*\/)?artifacts\/((?:exec_|live_|report_|msg_)[^\s"'`;|&)]*|pinwhy_snapshot\.md)(?:$|[\s"'`;|&)])/gi;

function stripBrackets(host: string): string {
  return host.replace(/^\[|\]$/g, "").toLowerCase();
}

export function isLoopbackHost(host: string): boolean {
  const h = stripBrackets(host);
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "0.0.0.0";
}

function parseHostAndPort(target: string): { host: string; port: number | null } {
  let host = "";
  let port: number | null = null;
  try {
    const withProto = target.includes("://") ? target : `http://${target}`;
    const u = new URL(withProto);
    host = stripBrackets(u.hostname);
    port = u.port ? Number(u.port) : null;
  } catch {
    const m = /^(\[?[a-zA-Z0-9.:-]+\]?)(?::(\d+))?/.exec(target);
    if (m) {
      host = stripBrackets(m[1]);
      port = m[2] ? Number(m[2]) : null;
    }
  }
  return { host, port };
}

/** 将目标路径沿最近存在祖先做 `realpathSync` 规范化，防止不存在末级文件或符号链接绕过路径 containment 校验 */
function resolveNearestRealPath(absPath: string): string {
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

/**
 * clean 独立上下文模式下校验 bash/pty 命令是否企图越界读取兄弟 Worker 目录、.pinwhy/、.control/、mailbox.jsonl、
 * 运行日志或既往 Agent 叙事产物：
 * - 精确放行当前 Worker 自身目录（`ownWorkerId`）、Pass 2 Lead 同 Pass 下属目录（`allowWorkerPrefix`）及 HTTP URL / 相对 API 路由字符串（如 `"/v1/workers"`）；
 * - 严格拦截任何本地文件系统路径下的 `/workers`、`$VAR/workers`、`../workers`、`../s<N>-<other>`、`.pinwhy`、`.control`、`mailbox.jsonl` 与历史产物。
 */
export function hasPeerIsolatedCommandReference(
  command: string,
  ownWorkerId: string,
  opts?: { challengeDir?: string; allowWorkerPrefix?: string },
): boolean {
  if (!command) return false;
  // 先剥离 http(s):// URL，防止靶机自身的 `/workers/...` 或 `/trace.jsonl` Web 路由触发误拦
  const stripped = command.replace(/https?:\/\/[^\s"'`<>|;&)]+/gi, " ");
  if (
    /(?:^|[\s"'`/;(=])(?:\.pinwhy|\.control|mailbox\.jsonl|trace\.jsonl|llm_proxy\.jsonl|\.pi-sessions|\.pi-agent)(?:$|[\s"'`/;|&)])/i.test(
      stripped,
    )
  ) {
    return true;
  }

  const allowPrefix = opts?.allowWorkerPrefix;
  const isAllowedWorkerSeg = (seg: string): boolean =>
    Boolean(seg) && (seg === ownWorkerId || (Boolean(allowPrefix) && seg.startsWith(allowPrefix!)));

  // 拦截既往 Agent 轨迹/汇报产物（含 live_*.md / exec_*.md / report_*.md / pinwhy_snapshot.md），放行 Pass 2 Lead 查阅本 Pass 下属产物
  for (const m of stripped.matchAll(PEER_ARTIFACT_CMD_RE)) {
    const fileName = m[1] ?? "";
    if (allowPrefix && fileName.includes(allowPrefix)) continue;
    return true;
  }

  for (const m of stripped.matchAll(/(?:^|[\s"'`/;(=])\.\.\/([A-Za-z0-9._-]+)/g)) {
    const seg = m[1];
    if (seg === "workers" || seg === "mailbox.jsonl" || seg === "trace.jsonl" || seg === "llm_proxy.jsonl") return true;
    if (/^s\d+-/i.test(seg) && !isAllowedWorkerSeg(seg)) return true;
  }

  // 若命令切到了上两级目录或直接引用 challengeDir 根路径，再单独访问 artifacts / workers 也视为越界
  const challengeBase = opts?.challengeDir ? path.basename(path.resolve(opts.challengeDir)) : "";
  if (
    (/\.\.\/\.\./.test(stripped) || (opts?.challengeDir && stripped.includes(opts.challengeDir))) &&
    /(?:^|[\s;&|])(?:ls|cat|head|tail|grep|rg|find|cd|less|more|awk|sed)\b[^\n;&|]*\b(?:workers|artifacts)\b/.test(stripped)
  ) {
    // 放行明确落在自身目录或本 Pass 下的命令
    if (!stripped.includes(`/workers/${ownWorkerId}`) && !(allowPrefix && stripped.includes(`/workers/${allowPrefix}`))) {
      return true;
    }
  }

  // 仅对真实本地文件系统路径下的 `/workers` 拦截，杜绝误杀 Python 扫描脚本中的相对 API 路径如 `"/workers"`、`"/v1/workers"`
  for (const m of stripped.matchAll(/(?:^|[\s"'`;(=])([^\s"'`;()]*)\/workers(?:\/([A-Za-z0-9._-]+))?/gi)) {
    const prefix = m[1] ?? "";
    const seg = m[2] ?? "";
    if (seg && isAllowedWorkerSeg(seg)) continue;
    const isLocalFsPrefix =
      LOCAL_FS_PREFIX_RE.test(prefix) ||
      Boolean(opts?.challengeDir && prefix.includes(opts.challengeDir)) ||
      Boolean(challengeBase && prefix.endsWith(`/${challengeBase}`)) ||
      /^s\d+-p\d+-/i.test(seg);
    if (isLocalFsPrefix) return true;
  }
  return false;
}

/**
 * clean 独立上下文模式下的统一物理文件隔离判定（供文件工具 `read`/`grep`/`find`/`ls` 与协作附件共享契约）：
 * 经最近祖先 `realpathSync` 规范化后，严格封锁 `.pinwhy/`、`.control/`、`mailbox.jsonl`、运行日志、既往产物及除许可范围外的 `workers/` 路径。
 */
export function isPeerIsolatedFilePath(
  rawTarget: string,
  challengeDir: string,
  ownWorkerDir: string,
  opts?: { allowWorkerPrefix?: string },
): boolean {
  if (!rawTarget) return false;
  try {
    const chRoot = resolveNearestRealPath(challengeDir);
    const ownDir = resolveNearestRealPath(ownWorkerDir);
    const workersRoot = path.join(chRoot, "workers");
    const resolved = path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(ownDir, rawTarget);
    const real = resolveNearestRealPath(resolved);
    const rel = path.relative(chRoot, real);
    const posixRel = rel.split(path.sep).join("/");
    if (
      posixRel === ".pinwhy" ||
      posixRel.startsWith(".pinwhy/") ||
      posixRel === ".control" ||
      posixRel.startsWith(".control/") ||
      posixRel === "mailbox.jsonl" ||
      posixRel === "trace.jsonl" ||
      posixRel === "llm_proxy.jsonl" ||
      /(?:^|\/)(?:\.pi-sessions|\.pi-agent)(?:\/|$)/i.test(posixRel)
    ) {
      return true;
    }
    if (PEER_ARTIFACT_REL_RE.test(posixRel)) {
      const base = path.basename(posixRel);
      if (!(opts?.allowWorkerPrefix && base.includes(opts.allowWorkerPrefix))) {
        return true;
      }
    }
    if (
      (real === workersRoot || real.startsWith(workersRoot + path.sep)) &&
      real !== ownDir &&
      !real.startsWith(ownDir + path.sep)
    ) {
      if (opts?.allowWorkerPrefix && real.startsWith(workersRoot + path.sep)) {
        const subSeg = path.relative(workersRoot, real).split(path.sep)[0] ?? "";
        if (subSeg.startsWith(opts.allowWorkerPrefix)) return false;
      }
      return true;
    }
    return false;
  } catch {
    return /(?:^|[/\\])(?:\.pinwhy|\.control|mailbox\.jsonl|trace\.jsonl|llm_proxy\.jsonl|workers)(?:[/\\]|$)/i.test(rawTarget);
  }
}

/**
 * Layer 1（不可关闭底线）：禁止任何执行期 Worker/Lead 通过文件工具读取 `.control/` 控制面凭据、
 * Fruit 底层遥测日志（`trace.jsonl` / `llm_proxy.jsonl`）或 Pi 内部会话目录（`.pi-sessions/` / `.pi-agent/`）。
 */
export function isHarnessInternalPath(
  rawTarget: string,
  challengeDir: string,
  baseDir: string,
): boolean {
  if (!rawTarget) return false;
  try {
    const chRoot = resolveNearestRealPath(challengeDir);
    const resolved = path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(baseDir, rawTarget);
    const real = resolveNearestRealPath(resolved);
    const rel = path.relative(chRoot, real);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
    const posixRel = rel.split(path.sep).join("/");
    return (
      posixRel === ".control" ||
      posixRel.startsWith(".control/") ||
      posixRel === "trace.jsonl" ||
      posixRel === "llm_proxy.jsonl" ||
      /(?:^|\/)(?:\.pi-sessions|\.pi-agent)(?:\/|$)/i.test(posixRel)
    );
  } catch {
    return /(?:^|[/\\])(?:\.control|\.pi-sessions|\.pi-agent|trace\.jsonl|llm_proxy\.jsonl)(?:[/\\]|$)/i.test(rawTarget);
  }
}

export function isControlDirectoryPath(
  rawTarget: string,
  challengeDir: string,
  baseDir: string,
): boolean {
  if (!rawTarget) return false;
  try {
    const chRoot = resolveNearestRealPath(challengeDir);
    const resolved = path.isAbsolute(rawTarget)
      ? path.resolve(rawTarget)
      : path.resolve(baseDir, rawTarget);
    const real = resolveNearestRealPath(resolved);
    const rel = path.relative(chRoot, real);
    return rel === ".control" || rel.startsWith(`.control${path.sep}`);
  } catch {
    // 路径解析失败时保守检测字面路径段
    return /(?:^|[/\\])\.control(?:[/\\]|$)/.test(rawTarget);
  }
}

/**
 * Layer 1（不可关闭的运行时安全底线）：
 * 拦截控制面密钥、L0 本地代理端口、云元数据地址与本机代理 Fake-IP；绝不受任何模式/配置开关影响。
 */
export function checkRuntimeSecurityBaseline(
  rawTarget: string,
  proxyPort: number,
): ScopeVerdict {
  const target = rawTarget.trim();
  if (!target) return { forbidden: false };

  if (RUNTIME_SECRET_RE.test(target)) {
    return {
      forbidden: true,
      layer: "runtime_baseline",
      reason: "Accessing or transmitting control-plane credentials is strictly forbidden",
    };
  }

  const { host, port } = parseHostAndPort(target);
  if (!host) return { forbidden: false };

  if (isLoopbackHost(host)) {
    if (port !== null && port === proxyPort) {
      return {
        forbidden: true,
        layer: "runtime_baseline",
        reason: `Loopback L0 LLM proxy port (${host}:${proxyPort}) is strictly forbidden`,
      };
    }
    return { forbidden: false };
  }

  if (CLOUD_METADATA_HOSTS.has(host)) {
    return {
      forbidden: true,
      layer: "runtime_baseline",
      reason: `Host metadata endpoint (${host}) is forbidden`,
    };
  }

  if (PROXY_FAKE_IP_RE.test(host)) {
    return {
      forbidden: true,
      layer: "runtime_baseline",
      reason: `Local proxy Fake-IP range 198.18.0.0/15 (${host}) is not a real target`,
    };
  }

  return { forbidden: false };
}

/**
 * Layer 2（环境约束）：默认保守全开，保护平台 API、宿主机基础设施端口与私网默认网桥网关。
 */
export function checkEnvironmentConstraint(
  rawTarget: string,
  ctx: ScopeCheckContext,
): ScopeVerdict {
  const target = rawTarget.trim();
  if (!target) return { forbidden: false };

  const blockPlatformApis = ctx.environmentConstraints?.blockPlatformApis ?? true;
  const blockInfraPorts = ctx.environmentConstraints?.blockInfraPorts ?? true;
  const blockPrivateGateways = ctx.environmentConstraints?.blockPrivateGateways ?? true;

  const lower = target.toLowerCase();
  if (blockPlatformApis) {
    if (lower.includes("/api/v1/ranges")) {
      return {
        forbidden: true,
        layer: "env_constraint",
        reason: "Platform range-runner API (/api/v1/ranges) is strictly forbidden",
      };
    }
    if (lower.includes(".tsecbench.gw")) {
      return {
        forbidden: true,
        layer: "env_constraint",
        reason: "TSecBench internal gateway (.tsecbench.gw) is strictly forbidden",
      };
    }
  }

  const { host, port } = parseHostAndPort(target);
  if (!host || isLoopbackHost(host)) return { forbidden: false };

  if (blockPlatformApis && ctx.benchmarkHost && host === stripBrackets(ctx.benchmarkHost)) {
    return {
      forbidden: true,
      layer: "env_constraint",
      reason: `TSecBench platform host (${host}) is strictly forbidden`,
    };
  }

  if (blockPrivateGateways && RFC1918_GATEWAY_RE.test(host)) {
    return {
      forbidden: true,
      layer: "env_constraint",
      reason: `Docker/private bridge default gateway (${host}) is forbidden (platform range-runner host)`,
    };
  }

  if (blockInfraPorts && port !== null && PLATFORM_PORTS.has(port)) {
    return {
      forbidden: true,
      layer: "env_constraint",
      reason: `Platform infrastructure port (:${port}) is forbidden`,
    };
  }

  return { forbidden: false };
}

/**
 * Layer 3（显式授权与禁止名单，Deny Overrides）：
 * 先拦截 `extraForbidden`（含邻槽 IP），再在显式提供 `allowedHosts` 时拒绝白名单之外的非回环目标。
 */
export function checkAuthorizationPolicy(
  rawTarget: string,
  ctx: ScopeCheckContext,
): ScopeVerdict {
  const target = rawTarget.trim();
  if (!target) return { forbidden: false };
  const { host } = parseHostAndPort(target);
  if (!host || isLoopbackHost(host)) return { forbidden: false };

  // Deny Overrides：任何显式禁止目标优先级永远高于白名单
  if (ctx.extraForbidden?.some((f) => stripBrackets(f) === host)) {
    return {
      forbidden: true,
      layer: "authorization_policy",
      reason: `Host (${host}) is in forbidden_hosts denylist`,
    };
  }

  if (ctx.allowedHosts && ctx.allowedHosts.length > 0) {
    const allowed = ctx.allowedHosts.some((a) => {
      const normalized = stripBrackets(parseHostAndPort(a).host || a);
      return normalized === host;
    });
    if (!allowed) {
      return {
        forbidden: true,
        layer: "authorization_policy",
        reason: `Host (${host}) is outside explicit allowedHosts scope`,
      };
    }
  }

  return { forbidden: false };
}

/**
 * 严格按 Layer 1 -> Layer 2 -> Layer 3 顺序校验单个 Host/IP/URL。
 * 回环地址仅在命中 `proxyPort` 时被 Layer 1 拦截，其余高位端口放行供隧道/调试使用。
 */
export function isForbiddenTarget(rawTarget: string, ctx: ScopeCheckContext): ScopeVerdict {
  const l1 = checkRuntimeSecurityBaseline(rawTarget, ctx.proxyPort);
  if (l1.forbidden) return l1;

  const l2 = checkEnvironmentConstraint(rawTarget, ctx);
  if (l2.forbidden) return l2;

  return checkAuthorizationPolicy(rawTarget, ctx);
}

/**
 * 静态扫描 bash / pty 命令字符串，严格按三层边界（Layer 1 底线 -> Layer 2 环境 -> Layer 3 授权）裁决。
 */
export function checkCommandScope(command: string, ctx: ScopeCheckContext): ScopeVerdict {
  // Layer 1（不可关闭）：密钥引用、.control/ 目录访问与直连本地 L0 代理端口
  if (RUNTIME_SECRET_RE.test(command)) {
    return {
      forbidden: true,
      layer: "runtime_baseline",
      reason: "Command references forbidden control-plane secret or config variable",
    };
  }
  if (CONTROL_DIR_CMD_RE.test(command)) {
    return {
      forbidden: true,
      layer: "runtime_baseline",
      reason: "Command attempts to access isolated .control/ directory",
    };
  }
  // 剥离 URL 后拦截直接读取 Fruit 底层遥测与 Pi 会话文件（避免 100+ 次翻日志内耗及 clean 隔离旁路）
  const commandWithoutUrls = command.replace(/https?:\/\/[^\s"'`<>|;&)]+/gi, " ");
  if (HARNESS_INTERNAL_CMD_RE.test(commandWithoutUrls)) {
    return {
      forbidden: true,
      layer: "runtime_baseline",
      reason: "Command attempts to access internal harness telemetry/session files (trace.jsonl, llm_proxy.jsonl, .pi-sessions, .pi-agent)",
    };
  }
  const proxyPortRe = new RegExp(`(?:127\\.0\\.0\\.1|localhost|\\[::1\\]|0\\.0\\.0\\.0)\\s+${ctx.proxyPort}\\b`);
  if (proxyPortRe.test(command)) {
    return {
      forbidden: true,
      layer: "runtime_baseline",
      reason: `Command targets local L0 LLM proxy port ${ctx.proxyPort}`,
    };
  }

  // Layer 2：平台 API 关键字拦截（默认开启）
  const blockPlatformApis = ctx.environmentConstraints?.blockPlatformApis ?? true;
  if (blockPlatformApis) {
    const lower = command.toLowerCase();
    if (lower.includes("/api/v1/ranges")) {
      return {
        forbidden: true,
        layer: "env_constraint",
        reason: "Command references forbidden platform API /api/v1/ranges",
      };
    }
    if (lower.includes(".tsecbench.gw")) {
      return {
        forbidden: true,
        layer: "env_constraint",
        reason: "Command references forbidden .tsecbench.gw gateway",
      };
    }
  }

  // URL / IPv4[:port] / localhost[:port] / [::1]:port 逐项过三层校验
  const urlMatches = command.match(/https?:\/\/[^\s'"`<>]+/gi) ?? [];
  for (const url of urlMatches) {
    const v = isForbiddenTarget(url, ctx);
    if (v.forbidden) return v;
  }

  const hostPortMatches =
    command.match(/\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0|(?:\d{1,3}\.){3}\d{1,3})(?::\d{1,5})?\b/gi) ?? [];
  for (const token of hostPortMatches) {
    const v = isForbiddenTarget(token, ctx);
    if (v.forbidden) return v;
  }

  const ipv6Matches = command.match(/\[::1\]:\d{1,5}/g) ?? [];
  for (const token of ipv6Matches) {
    const v = isForbiddenTarget(token, ctx);
    if (v.forbidden) return v;
  }

  return { forbidden: false };
}
