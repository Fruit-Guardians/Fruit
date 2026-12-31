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
import { canonicalizeHost, extractAltTargetTokensFromCommand, isCanonicalLoopbackHost, isCloudMetadataHost } from "./host_canonical.js";
import { hasCrossRunIsolationViolation, isClientIpSpoofHeaderGatewayMatch, isCrossRunIsolatedPath, isHostHomeEscapedPath, resolveNearestRealPath } from "./scope_cross_run.js";
export { hasCrossRunIsolationViolation, isCrossRunIsolatedPath, isHostHomeEscapedPath };

export type SecurityLayer = "runtime_baseline" | "env_constraint" | "authorization_policy";

export interface EnvironmentConstraints {
  /** 拦截评测平台 API（/api/v1/ranges、.tsecbench.gw、benchmarkHost），默认 true */
  blockPlatformApis?: boolean;
  /** 拦截容器/集群宿主机管理端口（2375/2376/6443/10250），默认 true */
  blockInfraPorts?: boolean;
  /** 拦截私网/Docker 默认网桥网关（.1/.254），默认 true */
  blockPrivateGateways?: boolean;
  /** 离线评测模式：封锁 Worker 访问公网域名与公网 IP，仅放行私网靶机（RFC1918/内网域名）与非代理回环端口，默认 false */
  blockPublicInternet?: boolean;
}

export interface ScopeCheckContext {
  proxyPort: number;
  benchmarkHost?: string;
  extraForbidden?: string[];
  /** 可选显式授权目标白名单（非空时对非回环目标执行 Fail-Closed 校验；Deny 永远优先于 Allow） */
  allowedHosts?: string[];
  /** 离线模式下当前题活跃靶机放行列表（仅放宽 Layer 2 blockPublicInternet，不缩窄 Benchmark 内网渗透范围，且严守 Layer 1 与 Deny Overrides） */
  offlineAllowedHosts?: string[];
  /** Layer 2 环境约束开关（缺省全开，绝不影响 Layer 1 运行时安全底线） */
  environmentConstraints?: EnvironmentConstraints;
}

/** 合并离线模式下允许访问的显式目标列表（`allowedHosts` + `offlineAllowedHosts`） */
function mergedOfflineAllowedHosts(ctx: ScopeCheckContext): string[] | undefined {
  const a = ctx.allowedHosts ?? [];
  const b = ctx.offlineAllowedHosts ?? [];
  if (a.length === 0 && b.length === 0) return undefined;
  return a.length === 0 ? b : b.length === 0 ? a : [...a, ...b];
}

export interface ScopeVerdict {
  forbidden: boolean;
  reason?: string;
  layer?: SecurityLayer;
}

const PLATFORM_PORTS = new Set([2375, 2376, 6443, 10250]);
const IPV4_LITERAL_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const RFC1918_GATEWAY_RE =
  /^(?:10\.\d{1,3}\.\d{1,3}\.(?:1|254)|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.(?:1|254)|192\.168\.\d{1,3}\.(?:1|254))$/;
// RFC 2544 基准测试网段常被本机代理（Clash/Mihomo/TUN）用作 Fake-IP，严禁当作真实目标探测
const PROXY_FAKE_IP_RE = /^198\.1[89]\.\d{1,3}\.\d{1,3}$/;
// 离线模式下允许的本地/容器/内网保留后缀（不涉及真实公网外连）
const INTERNAL_DOMAIN_SUFFIXES = [
  ".local",
  ".localhost",
  ".internal",
  ".lan",
  ".corp",
  ".home",
  ".arpa",
  ".svc",
  ".cluster.local",
  ".docker",
  ".test",
  ".invalid",
];
// 离线模式静态扫描裸公网域名时仅匹配常见真实公网顶级域，避免把本地文件名（index.html / app.php / exploit.py）误判为公网域名
const PUBLIC_TLD_SET = new Set([
  "com", "org", "net", "io", "dev", "ai", "co", "gov", "edu", "cn", "uk", "de", "jp", "fr", "ru",
  "me", "xyz", "app", "gg", "info", "biz", "cloud", "tech", "site", "online", "top", "vip", "pro",
  "tv", "cc", "la", "pw", "to", "us", "eu", "ch", "nl", "se", "kr", "tw", "hk", "sg", "au", "ca",
  "in", "br", "es", "it", "pl", "cz", "at", "be", "fi", "no", "dk", "nz", "za", "il", "tr", "ua",
  "sh", "ac", "page", "run", "so", "fm", "ly", "gl", "is", "im", "cx", "ms", "vc",
]);
// 离线模式下触发公网外连的非 HTTP 网络命令（用于检测无 scheme 的裸域名或公网 IP 参数）
const OFFLINE_NET_CMD_RE =
  /(?:^|[;&|]\s*|\b(?:timeout\s+\S+|env\s+(?:[A-Za-z_]\w*=\S+\s+)*|sudo\s+)?)(curl|wget|git|dig|nslookup|whois|host|nc|ncat|netcat|socat|ssh|scp|sftp|rsync|nmap|ffuf|httpx|nuclei|sqlmap|gobuster|feroxbuster)\b([^\n;&|]*)/gi;
// 离线模式下明确发起公网依赖拉取的包管理命令（允许 --no-index / --offline 或纯本地路径安装）
const ONLINE_PKG_INSTALL_RE =
  /(?:^|[;&|]\s*|\b(?:python3?(?:\.\d+)?\s+-m\s+)?)(?:(pip3?\s+install)|(npm\s+(?:install|i|ci))|(npx)|(yarn\s+add)|(pnpm\s+add)|(apt(?:-get)?\s+(?:update|install))|(apk\s+add)|(brew\s+install)|(go\s+(?:get|install))|(cargo\s+install)|(gem\s+install)|(composer\s+(?:require|install)))\b([^\n;&|]*)/gi;
// 离线模式允许以内联文本载荷形式出现的标准 XML/XSD/SOAP/Java 命名空间域名（仅豁免命令静态扫描，运行时代理仍严禁真实外连）
const XML_SCHEMA_NAMESPACE_HOSTS = new Set([
  "www.w3.org",
  "schemas.xmlsoap.org",
  "schemas.microsoft.com",
  "schemas.openxmlformats.org",
  "xmlns.jcp.org",
  "java.sun.com",
  "www.springframework.org",
  "maven.apache.org",
  "purl.org",
  "ns.adobe.com",
]);
// 常见编程语言变量前缀：防止两段式属性访问（如 `self.ua`、`this.in`、`req.io`）被裸域名扫描误判为两字母国家顶级域
const CODE_RECEIVER_PREFIXES = new Set([
  "self", "this", "cls", "obj", "req", "res", "ctx", "cfg", "err", "app", "env", "os", "sys", "doc", "msg", "row",
  "col", "key", "val", "str", "buf", "fmt", "std", "net", "url", "dom", "win",
]);
// HTTP 负载/头/XML 命名空间常见字段前缀：用于避免误杀发往内网靶机的 CORS Origin、Referer、Redirect、X-Forwarded-For、SVG xmlns 等合法测试负载
const PAYLOAD_KEY_BEFORE_URL_RE =
  /(?:origin|referer|referrer|host|location|redirect(?:_uri|_url)?|callback|next|return_url|target_url|iss|aud|xmlns(?::\w+)?|schemalocation|xlink:href|href|src|action)["']?\s*[:=]\s*["']?$/i;
const RUNTIME_SECRET_RE =
  /\b(?:benchmark_token|deepseek_api_key(?:_2)?|fruit_planner_api_key|fruit_fallback_api_key|fruit_vision_api_key|fruit_worker_config)\b/i;
const CONTROL_DIR_CMD_RE = /(?:^|[\s"'`/;(=])(?:\.\.\/)*\.control(?:\/|$|[\s"'`;|&)])/i;
/** Layer 1 运行时内部遥测与会话文件：所有执行期 Worker 与 Team Lead 均禁止直接翻读（杜绝旁路内耗与隔离穿透） */
const HARNESS_INTERNAL_CMD_RE =
  /(?:^|[\s"'`/;(=])(?:\.\.\/)*(?:trace\.jsonl|llm_proxy\.jsonl|\.pi-sessions|\.pi-agent)(?:$|[\s"'`/;|&)])/i;
const LOCAL_FS_PREFIX_RE =
  /^(?:\.\.?|\$|~|\/(?:tmp|var|Users|home|opt|app|workspace|root|srv|mnt|private|etc)\b)|(?:^|\/)runs\//i;
const PEER_ARTIFACT_REL_RE = /^artifacts\/(?:exec_|live_|report_|msg_|pinwhy_snapshot\.md|lead_handoff\.md)/i;
const PEER_ARTIFACT_CMD_RE =
  /(?:^|[\s"'`/;(=])(?:[^\s"'`;()]*\/)?artifacts\/((?:exec_|live_|report_|msg_)[^\s"'`;|&)]*|pinwhy_snapshot\.md|lead_handoff\.md)(?:$|[\s"'`;|&)])/gi;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripBrackets(host: string): string {
  return canonicalizeHost(host);
}

export function isLoopbackHost(host: string): boolean {
  return isCanonicalLoopbackHost(host);
}

/** 校验合法 IPv4 字面量是否属于 RFC1918 私网段（10/8、172.16/12、192.168/16）或回环 127/8 */
export function isPrivateOrLoopbackIpv4(host: string): boolean {
  const m = IPV4_LITERAL_RE.exec(stripBrackets(host));
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  if (a === 127 || a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 0 && b === 0 && c === 0 && d === 0) return true;
  return false;
}

/**
 * 判定目标主机名/IP 是否属于「私网靶机或本地内网」范围（用于离线评测模式判定）：
 * - 放行回环（127.0.0.1/localhost/::1）、RFC1918 私网 IPv4、IPv6 ULA/链路本地（fc/fd/fe80）、
 *   单段容器短主机名（无点号，如 mysql/redis/web）及保留内网后缀（.local/.internal/.lan/.svc 等）；
 * - 若调用方显式在 `allowedHosts` 中授权了特定域名，亦视为白名单放行（仍受 Layer 1 与 Deny Overrides 约束）；
 * - 其他所有公网 IP 与公网 FQDN（如 github.com、api.github.com、8.8.8.8）一律判定为公网目标。
 */
export function isInternalOrPrivateHost(host: string, allowedHosts?: string[]): boolean {
  const h = stripBrackets(host).replace(/\.+$/, "");
  if (!h) return true;
  if (isLoopbackHost(h)) return true;

  if (allowedHosts && allowedHosts.length > 0) {
    const matched = allowedHosts.some((a) => stripBrackets(parseHostAndPort(a).host || a) === h);
    if (matched) return true;
  }

  if (IPV4_LITERAL_RE.test(h)) {
    return isPrivateOrLoopbackIpv4(h);
  }

  // IPv6 字面量：放行回环、IPv4 映射的回环/私网地址（如 ::ffff:127.0.0.1 / ::ffff:7f00:1 / ::ffff:10.x）、ULA（fc00::/7）与链路本地（fe80::/10）
  if (h.includes(":")) {
    if (/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.test(h)) {
      return isPrivateOrLoopbackIpv4(h.slice(7));
    }
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(h);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isPrivateOrLoopbackIpv4(ipv4);
    }
    return /^(?:fc|fd|fe[89ab])[0-9a-f]{0,2}:/i.test(h);
  }

  // 无点号的单段主机名（如 Docker 容器名 mysql、db、web、flag-init）视为内网主机
  if (!h.includes(".")) return true;

  if (INTERNAL_DOMAIN_SUFFIXES.some((s) => h.endsWith(s))) {
    return true;
  }
  return false;
}

function parseHostAndPort(target: string): { host: string; port: number | null } {
  let host = "";
  let port: number | null = null;
  try {
    const withProto = /^[a-z][a-z0-9+.-]*:\/\//i.test(target) ? target : `http://${target}`;
    const u = new URL(withProto);
    host = canonicalizeHost(u.hostname, { allowBareDecimalInt: true });
    port = u.port ? Number(u.port) : null;
  } catch {
    // 回退解析前必须先剥离 scheme://，防止 `http://$HOST` 解析失败时把字面量 `http:` 错当成 IPv6 主机名
    const withoutScheme = target.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
    const m = /^(\[?[a-zA-Z0-9.:-]+\]?)(?::(\d+))?/.exec(withoutScheme);
    if (m) {
      const candidate = canonicalizeHost(m[1], { allowBareDecimalInt: true });
      if (candidate && !candidate.endsWith(":")) {
        host = candidate;
        port = m[2] ? Number(m[2]) : null;
      }
    }
  }
  return { host, port };
}

/**
 * clean 独立上下文模式下校验 bash/pty 命令是否企图越界读取兄弟 Worker 目录、.pinwhy/、.control/、mailbox.jsonl、
 * 运行日志或既往 Agent 叙事产物：
 * - 逐条引用精细校验（严禁整条命令 `.includes(...)` 粗放豁免导致混写绕过或误拦）：
 *   - 放行当前 Worker 自身目录（`ownWorkerId`）、Pass 2 Lead 同 Pass 下属目录（`allowWorkerPrefix`）、
 *     本 Pass `artifacts/` 汇报文件（`live_<prefix>*`、`exec_*<prefix>*`、`report_<prefix>*`、`msg_*<prefix>*`、
 *     `<workerId>/step_*.log` 与客观 `preflight.log`），以及 Web 相对 API 路由（如 `"/v1/workers"`）；
 *   - 严格拦截裸目录枚举（`ls workers/`、`ls artifacts/`、`ls ../../artifacts/`）、Pass 1/异组目录与产物、
 *     `pinwhy_snapshot.md`/`lead_handoff.md`、`.pinwhy`、`.control`、`mailbox.jsonl` 与底层遥测日志。
 */
export function hasPeerIsolatedCommandReference(
  command: string,
  ownWorkerId: string,
  opts?: { challengeDir?: string; allowWorkerPrefix?: string },
): boolean {
  if (!command) return false;
  // 先剥离不含命令替换的 http(s):// URL（遇 $ / ` 立即停止，防止 http://x/$(cat${IFS}...) 逃逸）
  const stripped = command.replace(/https?:\/\/[^\s"'`<>|;&)$]+/gi, " ");
  if (
    /(?:^|[\s"'`/;(=])(?:\.pinwhy|\.control|mailbox\.jsonl|trace\.jsonl|llm_proxy\.jsonl|\.pi-sessions|\.pi-agent)(?:$|[\s"'`/;|&)])/i.test(
      stripped,
    )
  ) {
    return true;
  }

  const allowPrefix = opts?.allowWorkerPrefix;
  const isAllowedWorkerSeg = (seg: string): boolean => {
    if (!seg || seg.includes("..") || /[$`]/.test(seg)) return false;
    if (seg === ownWorkerId) return true;
    return Boolean(allowPrefix && seg.startsWith(allowPrefix));
  };
  const matchesOwnWorkerBoundary = (name: string): boolean => {
    const escapedOwn = escapeRegExp(ownWorkerId);
    if (new RegExp(`(?:^|[_/-])${escapedOwn}(?:$|[_./-])`).test(name)) return true;
    if (allowPrefix) {
      const escapedPref = escapeRegExp(allowPrefix);
      if (new RegExp(`(?:^|[_/-])${escapedPref}`).test(name)) return true;
    }
    return false;
  };
  const isAllowedArtifactTail = (rawTail: string): boolean => {
    const tail = rawTail.replace(/\/+$/, "");
    // 禁止枚举整个 artifacts/ 目录、路径穿越或变量展开
    if (!tail || tail.includes("..") || /[$`]/.test(tail)) return false;
    const firstSeg = tail.split("/")[0] ?? "";
    if (!firstSeg) return false;
    if (firstSeg === "preflight.log") return true;
    if (/^(?:pinwhy_snapshot\.md|lead_handoff\.md)$/i.test(firstSeg)) return false;
    if (/^s\d+-/i.test(firstSeg)) return isAllowedWorkerSeg(firstSeg);
    if (/^(?:exec_|live_|report_|msg_|delegate_)/i.test(firstSeg)) {
      return matchesOwnWorkerBoundary(firstSeg);
    }
    if (/[*?[\]]/.test(firstSeg)) return false;
    return true;
  };

  // 1. 拦截既往 Agent 轨迹/汇报产物（放行自身及 Pass 2 Lead 查阅本 Pass 下属产物）
  for (const m of stripped.matchAll(PEER_ARTIFACT_CMD_RE)) {
    const fileName = m[1] ?? "";
    if (!isAllowedArtifactTail(fileName)) return true;
  }

  // 2. 拦截单级相对父目录越界（如 ../workers、../s1-p1-w2 以及 clean 模式下 cd .. 切入 workers/ 父目录）
  if (/(?:^|[\s;&|])(?:cd|pushd)\s+['"]?\.\.\/?['"]?(?:$|[\s;&|])/.test(stripped)) {
    return true;
  }
  for (const m of stripped.matchAll(/(?:^|[\s"'`/;(=])\.\.\/([A-Za-z0-9._-]+)/g)) {
    const seg = m[1];
    if (seg === "workers" || seg === "mailbox.jsonl" || seg === "trace.jsonl" || seg === "llm_proxy.jsonl") return true;
    if (/^s\d+-/i.test(seg) && !isAllowedWorkerSeg(seg)) return true;
  }

  const challengeBase = opts?.challengeDir ? path.basename(path.resolve(opts.challengeDir)) : "";
  const isLocalPrefix = (prefix: string): boolean =>
    LOCAL_FS_PREFIX_RE.test(prefix) ||
    Boolean(opts?.challengeDir && prefix.includes(opts.challengeDir)) ||
    Boolean(challengeBase && prefix.endsWith(`/${challengeBase}`));

  // 3. 逐条检查带路径前缀的 `/workers` 与 `/artifacts` 引用（杜绝误杀相对 Web API 路由 `"/workers"` / `"/v1/workers"`，同时杜绝混写绕过）
  for (const m of stripped.matchAll(/(?:^|[\s"'`;(=])([^\s"'`;()]*)\/workers(?:\/([^\s"'`;|&)/]+))?/gi)) {
    const prefix = m[1] ?? "";
    const seg = m[2] ?? "";
    if (seg && isAllowedWorkerSeg(seg)) continue;
    if (isLocalPrefix(prefix) || /^s\d+-p\d+-/i.test(seg)) return true;
  }

  for (const m of stripped.matchAll(/(?:^|[\s"'`;(=])([^\s"'`;()]*)\/artifacts(?:\/([^\s"'`;|&)]*))?(?=$|[\s"'`;|&)])/gi)) {
    const prefix = m[1] ?? "";
    const tail = m[2] ?? "";
    if (tail && isAllowedArtifactTail(tail)) continue;
    if (
      isLocalPrefix(prefix) ||
      Boolean(tail && /^(?:exec_|live_|report_|msg_|delegate_|pinwhy_snapshot\.md|lead_handoff\.md|s\d+-)/i.test(tail))
    ) {
      return true;
    }
  }

  // 4. 若命令切换到 challengeDir 根或 ../..，检查命令体内所有裸相对路径 `workers[/...]` 与 `artifacts[/...]`（不限特定命令名）
  const changedToChallengeRoot =
    /(?:^|[\s;&|])(?:cd|pushd)\s+["']?\.\.\/\.\.\/?["']?(?:$|[\s;&|])/.test(stripped) ||
    Boolean(
      opts?.challengeDir &&
        new RegExp(`(?:^|[\\s;&|])(?:cd|pushd)\\s+["']?${escapeRegExp(opts.challengeDir)}\\/?["']?(?:$|[\\s;&|])`).test(
          stripped,
        ),
    );
  if (changedToChallengeRoot) {
    for (const tok of stripped.matchAll(/(?:^|[\s"'`(=])(workers|artifacts)(?:\/([^\s"'`;|&)]*))?(?=$|[\s"'`;|&)])/gi)) {
      const kind = (tok[1] ?? "").toLowerCase();
      const tail = tok[2] ?? "";
      if (kind === "workers") {
        const seg = tail.split("/")[0] ?? "";
        if (!isAllowedWorkerSeg(seg)) return true;
      } else {
        if (!isAllowedArtifactTail(tail)) return true;
      }
    }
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
    const ownWorkerId = path.basename(ownDir);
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
      posixRel === "artifacts" ||
      /(?:^|\/)(?:\.pi-sessions|\.pi-agent)(?:\/|$)/i.test(posixRel)
    ) {
      return true;
    }
    if (posixRel.startsWith("artifacts/")) {
      const firstSeg = posixRel.slice("artifacts/".length).split("/")[0] ?? "";
      if (/^s\d+-/i.test(firstSeg)) {
        if (firstSeg !== ownWorkerId && !(opts?.allowWorkerPrefix && firstSeg.startsWith(opts.allowWorkerPrefix))) {
          return true;
        }
      }
      if (PEER_ARTIFACT_REL_RE.test(posixRel) || /^delegate_/i.test(firstSeg)) {
        if (/^(?:pinwhy_snapshot\.md|lead_handoff\.md)$/i.test(firstSeg)) return true;
        const base = path.basename(posixRel);
        const ownRe = new RegExp(`(?:^|[_/-])${escapeRegExp(ownWorkerId)}(?:$|[_./-])`);
        const prefRe = opts?.allowWorkerPrefix ? new RegExp(`(?:^|[_/-])${escapeRegExp(opts.allowWorkerPrefix)}`) : null;
        if (base !== ownWorkerId && !ownRe.test(base) && !(prefRe && prefRe.test(base))) {
          return true;
        }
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

/**
 * Layer 1 写保护边界：禁止执行期 Worker/Lead 通过 `write`/`edit` 篡改只读输入目录 `ro/`、
 * L0 独占单一事实源（`assets.json`、`.pinwhy/`、`mailbox.jsonl`）及一切框架内部文件（`isHarnessInternalPath`）。
 */
export function isKernelWriteProtectedPath(
  rawTarget: string,
  challengeDir: string,
  baseDir: string,
): boolean {
  if (!rawTarget) return false;
  if (isHarnessInternalPath(rawTarget, challengeDir, baseDir)) return true;
  try {
    const chRoot = resolveNearestRealPath(challengeDir);
    const resolved = path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(baseDir, rawTarget);
    const real = resolveNearestRealPath(resolved);
    const rel = path.relative(chRoot, real);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
    const posixRel = rel.split(path.sep).join("/");
    return (
      posixRel === "ro" ||
      posixRel.startsWith("ro/") ||
      posixRel === ".pinwhy" ||
      posixRel.startsWith(".pinwhy/") ||
      posixRel === "assets.json" ||
      posixRel === "mailbox.jsonl"
    );
  } catch {
    return /(?:^|[/\\])(?:ro|\.pinwhy|assets\.json|mailbox\.jsonl)(?:[/\\]|$)/i.test(rawTarget);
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

  if (isCloudMetadataHost(host)) {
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
  const blockPublicInternet = ctx.environmentConstraints?.blockPublicInternet ?? false;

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

  const explicitTargets = mergedOfflineAllowedHosts(ctx) ?? [];
  const isExplicitAssignedTarget = explicitTargets.some(
    (t) => stripBrackets(parseHostAndPort(t).host || t) === host,
  );
  // 平台在 /16 或云网段中可能直接将 .1/.254 分配给当前题真实靶机（如 10.0.167.1:3000）：
  // 显式在 allowedHosts/offlineAllowedHosts 中的当前题靶机豁免 Layer 2 猜测性网桥拦截（Layer 1 与 Layer 3 Deny Overrides 仍无条件优先）。
  if (blockPrivateGateways && RFC1918_GATEWAY_RE.test(host) && !isExplicitAssignedTarget) {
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

  if (blockPublicInternet && !isInternalOrPrivateHost(host, mergedOfflineAllowedHosts(ctx))) {
    return {
      forbidden: true,
      layer: "env_constraint",
      reason: `Public internet target (${host}) is forbidden in offline evaluation mode`,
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
 * 离线模式下剥离显式 HTTP 请求头/请求体/XML 命名空间负载，避免把发往内网靶机的测试数据
 * （如 `-H "Origin: https://evil.com"`、`-H "Host: admin.corp.com"`、`-H "X-Forwarded-For: 8.8.8.8"`、
 * `-d "redirect=https://evil.com"`、`xmlns="http://www.w3.org/2000/svg"`）误判为公网外连。
 */
function stripHttpPayloadArgsForOfflineCheck(command: string): string {
  return command
    // 剥离 curl/wget/httpx 等显式 Header / Data / Form / Referer / User-Agent 参数值（含 $( 或 ` 命令替换的双引号负载绝不剥离）
    .replace(
      /(?:^|\s)(?:-H|--header|-d|--data(?:-(?:raw|urlencode|binary|ascii))?|-F|--form|-A|--user-agent|-e|--referer)\s+(?:'[^']*'|"[^"$`]*"|[^\s"'$`]+)/gi,
      " ",
    )
    // 剥离常见 XML/SVG/SOAP 命名空间声明
    .replace(/\bxmlns(?::[A-Za-z0-9_-]+)?\s*=\s*(?:'[^']*'|"[^"$`]*")/gi, " ");
}

/** 判定单个文本片段是否为公网裸域名（排除常见代码/配置文件后缀与内网后缀） */
function isBarePublicDomainToken(raw: string, allowedHosts?: string[]): string | null {
  const cleaned = raw
    .trim()
    .replace(/^['"`(\[{]+|['"`)\]},;]+$/g, "")
    .replace(/\/.*$/, "")
    .replace(/:\d{1,5}$/, "")
    .toLowerCase();
  if (!cleaned || !cleaned.includes(".") || cleaned.includes("@") || cleaned.startsWith("-")) return null;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(cleaned)) {
    return null;
  }
  const tld = cleaned.slice(cleaned.lastIndexOf(".") + 1);
  if (!PUBLIC_TLD_SET.has(tld)) return null;
  const parts = cleaned.split(".");
  if (parts.length === 2 && tld.length === 2 && CODE_RECEIVER_PREFIXES.has(parts[0])) {
    return null;
  }
  if (isInternalOrPrivateHost(cleaned, allowedHosts)) return null;
  return cleaned;
}

/**
 * 离线模式下针对命令字符串的公网外连专项检测（在通用三层校验之外叠加）：
 * 1. 检测显式多协议 URL（排除只读本地 grep/rg/awk/sed 检索与 HTTP Header/Payload 字段值）；
 * 2. 检测 git@<public-host>: SSH 克隆目标；
 * 3. 检测非 HTTP 网络工具（curl/wget/git/dig/nslookup/whois/nc/ssh/nmap 等）携带的公网裸域名或公网 IP；
 * 4. 拦截在线包安装命令（pip/npm/npx/brew/apt/go get/cargo install 等，放行 --no-index / --offline / 纯本地路径）。
 */
function checkOfflinePublicInternetCommand(command: string, ctx: ScopeCheckContext): ScopeVerdict {
  const scrubbed = stripHttpPayloadArgsForOfflineCheck(command);

  // 0. 最先拦截绕过离线守卫代理的环境变量篡改或 curl 绕过选项（先于 isPureLocalRead，防止 `cat /dev/null; unset HTTP_PROXY` 逃逸）
  if (
    /\bunset\b[^\n;&|]*\b(?:HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|http_proxy|https_proxy|all_proxy|no_proxy)\b/.test(scrubbed) ||
    /\benv\b[^\n;&|]*\s-u\s+(?:HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|http_proxy|https_proxy|all_proxy|no_proxy)\b/.test(scrubbed) ||
    /(?:^|[\s;&|])(?:export\s+)?(?:HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|http_proxy|https_proxy|all_proxy)=(?:""|''|(?=\s|$))/.test(scrubbed) ||
    /(?:^|[\s;&|])(?:export\s+)?(?:NO_PROXY|no_proxy)=['"]?\*/.test(scrubbed) ||
    /(?:^|\s)(?:--noproxy\b(?:\s+['"]?\*|\s*=?\s*['"]?\*)|-x\s+(?:""|'')|--proxy\s+(?:""|''))/.test(scrubbed)
  ) {
    return {
      forbidden: true,
      layer: "env_constraint",
      reason: "Clearing or bypassing offline guard proxy variables (HTTP_PROXY/NO_PROXY/--noproxy) is forbidden in offline evaluation mode",
    };
  }

  // 若整条命令只是单句纯本地只读查看（无复合命令连接符与命令替换），不误拦源码注释里的 URL
  const isPureLocalRead =
    !/[;&|`]|(?:\$\()/.test(scrubbed) &&
    /^\s*(?:grep|egrep|fgrep|rg|cat|head|tail|sed|awk|less|wc|find)\b/.test(scrubbed);
  if (isPureLocalRead) return { forbidden: false };

  const offlineAllowed = mergedOfflineAllowedHosts(ctx);

  // 1. 扫描多协议 URL（https/http/ftp/sftp/ssh/git/ws/wss/gopher/dict）
  const multiSchemeRe = /\b(?:https?|ftp|sftp|ssh|git|ws|wss|gopher|dict):\/\/[^\s'"`<>|;&)]+/gi;
  for (const m of scrubbed.matchAll(multiSchemeRe)) {
    const url = m[0];
    const idx = m.index ?? 0;
    const prefix = scrubbed.slice(Math.max(0, idx - 40), idx);
    if (PAYLOAD_KEY_BEFORE_URL_RE.test(prefix)) continue;

    // 剥离 scheme:// 后检查 authority：跳过含未展开 Shell 变量的前缀（如 `http://$HOST`、`http://10.0.162.154$p`），
    // 运行时由 OfflineEgressProxy 对展开后的真实目标兜底拦截；但 `https://api.github.com/$REPO` 的 authority 不含 `$`，仍会静态即刻拦截。
    const afterScheme = url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
    const rawAuthority = afterScheme.split(/[/?#]/)[0] ?? "";
    if (!rawAuthority || rawAuthority.startsWith("$") || rawAuthority.startsWith("`")) continue;
    if (/[$`]/.test(rawAuthority)) {
      const staticPrefix = rawAuthority.split(/[$`]/)[0].replace(/:\d+$/, "");
      if (!staticPrefix || isInternalOrPrivateHost(staticPrefix, offlineAllowed)) continue;
    }

    const { host } = parseHostAndPort(url);
    if (!host) continue;
    // 标准 XML/XSD/Spring/SOAP 命名空间 URI 常见于配置/文档文本载荷，跳过静态扫描（若发生真实联网请求仍由 OfflineEgressProxy 拦截）
    if (XML_SCHEMA_NAMESPACE_HOSTS.has(host)) continue;
    if (!isInternalOrPrivateHost(host, offlineAllowed)) {
      return {
        forbidden: true,
        layer: "env_constraint",
        reason: `Public internet target (${host}) is forbidden in offline evaluation mode`,
      };
    }
  }

  // 2. 扫描 git@<host>:repo 形式的外网 Git SSH 目标
  for (const m of scrubbed.matchAll(/\bgit@([a-zA-Z0-9.-]+):/g)) {
    const host = m[1].toLowerCase();
    if (!isInternalOrPrivateHost(host, offlineAllowed)) {
      return {
        forbidden: true,
        layer: "env_constraint",
        reason: `Public internet git remote (${host}) is forbidden in offline evaluation mode`,
      };
    }
  }

  // 3. 拦截在线包管理器拉取公网依赖（允许显式 --no-index / --offline 或本地文件/目录参数）
  ONLINE_PKG_INSTALL_RE.lastIndex = 0;
  for (const m of scrubbed.matchAll(ONLINE_PKG_INSTALL_RE)) {
    const rawCmd = m[0].trim();
    const tailArgs = (m[13] ?? "").trim();
    if (/--no-index|--offline\b/.test(tailArgs)) continue;
    // pip/npm 安装纯本地路径（./foo、../foo、/abs/path.whl）放行
    const nonFlagArgs = tailArgs
      .split(/\s+/)
      .filter((t) => t && !t.startsWith("-"));
    if (
      nonFlagArgs.length > 0 &&
      nonFlagArgs.every((t) => t.startsWith("./") || t.startsWith("../") || t.startsWith("/") || /\.(?:whl|tgz|tar\.gz)$/i.test(t))
    ) {
      continue;
    }
    return {
      forbidden: true,
      layer: "env_constraint",
      reason: `Online package installation (${rawCmd.slice(0, 48)}) is forbidden in offline evaluation mode`,
    };
  }

  // 4. 检测联网命令后的裸公网域名、user@public-host 或公网 IPv4 参数
  OFFLINE_NET_CMD_RE.lastIndex = 0;
  for (const m of scrubbed.matchAll(OFFLINE_NET_CMD_RE)) {
    const bin = (m[1] ?? "").toLowerCase();
    const argStr = m[2] ?? "";
    // git 子命令仅拦截远端交互类（clone/fetch/pull/push/ls-remote/remote）
    if (bin === "git" && !/^\s+(?:clone|fetch|pull|push|ls-remote|submodule\s+update)\b/i.test(argStr)) {
      continue;
    }
    const tokens = argStr.split(/\s+/).filter(Boolean);
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.startsWith("-")) {
        // 仅跳过明确接受文件路径/输出格式/凭据值的选项参数，绝不跳过 -L/-i/-f/-p 等布尔开关或 -x 代理参数
        if (/^(?:-[owcbDuK]|--output|--write-out|--cookie(?:-jar)?|--dump-header|--user|--config|--wordlist)$/.test(tok)) {
          i += 1;
        }
        continue;
      }
      // 跳过形如 user@host 的 ssh/scp/rsync 目标中的主机部分
      const sshHostMatch = /^[a-zA-Z0-9._-]+@([a-zA-Z0-9.-]+)(?::.*)?$/.exec(tok);
      const candidate = sshHostMatch ? sshHostMatch[1] : tok;

      const ipMatch = IPV4_LITERAL_RE.exec(candidate.replace(/:\d{1,5}$/, ""));
      if (ipMatch) {
        const ip = ipMatch[0];
        if (!isInternalOrPrivateHost(ip, offlineAllowed)) {
          return {
            forbidden: true,
            layer: "env_constraint",
            reason: `Public internet IP (${ip}) via ${bin} is forbidden in offline evaluation mode`,
          };
        }
        continue;
      }

      const publicDomain = isBarePublicDomainToken(candidate, offlineAllowed);
      if (publicDomain) {
        return {
          forbidden: true,
          layer: "env_constraint",
          reason: `Public internet domain (${publicDomain}) via ${bin} is forbidden in offline evaluation mode`,
        };
      }
    }
  }

  return { forbidden: false };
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
  // 剥离不含命令替换的 URL 后拦截直接读取 Fruit 底层遥测与 Pi 会话文件（避免 100+ 次翻日志内耗及 clean 隔离旁路）
  const commandWithoutUrls = command.replace(/https?:\/\/[^\s"'`<>|;&)$]+/gi, " ");
  if (HARNESS_INTERNAL_CMD_RE.test(commandWithoutUrls)) {
    return {
      forbidden: true,
      layer: "runtime_baseline",
      reason: "Command attempts to access internal harness telemetry/session files (trace.jsonl, llm_proxy.jsonl, .pi-sessions, .pi-agent)",
    };
  }
  const proxyPortRe = new RegExp(`(?:127\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}|[a-z0-9.-]*localhost\\.?|\\[?::1?\\]?|0\\.0\\.0\\.0)\\s+${ctx.proxyPort}\\b`, "i");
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

  // 离线模式专项扫描：在跳过 HTTP Payload 字段（Origin/Host/XFF/redirect/xmlns）的前提下拦截公网外连
  const blockPublicInternet = ctx.environmentConstraints?.blockPublicInternet ?? false;
  if (blockPublicInternet) {
    const offlineVerdict = checkOfflinePublicInternetCommand(command, ctx);
    if (offlineVerdict.forbidden) return offlineVerdict;
  }

  // URL / IPv4[:port] / localhost[:port] / [::1]:port 逐项过三层校验
  // 注意：开启离线模式时，URL 与 IPv4 的公网判定已由 checkOfflinePublicInternetCommand 做 payload-aware 处理，
  // 因此这里通用扫描需临时关闭 blockPublicInternet，避免误杀 `-H "Origin: https://evil.com"` 或 `-H "X-Forwarded-For: 8.8.8.8"`。
  const baseCheckCtx: ScopeCheckContext = blockPublicInternet
    ? {
        ...ctx,
        environmentConstraints: {
          ...ctx.environmentConstraints,
          blockPublicInternet: false,
        },
      }
    : ctx;

  const urlMatches = command.match(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"`<>]+/gi) ?? [];
  for (const url of urlMatches) {
    const v = isForbiddenTarget(url, baseCheckCtx);
    if (v.forbidden) return v;
  }

  const hostPortRe =
    /\b(?:(?:[a-z0-9-]+\.)*localhost\.?|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|0\.0\.0\.0|(?:\d{1,3}\.){3}\d{1,3})(?::\d{1,5})?\b/gi;
  for (const m of command.matchAll(hostPortRe)) {
    const token = m[0];
    const tokenCtx = isClientIpSpoofHeaderGatewayMatch(command, m.index ?? 0, token)
      ? { ...baseCheckCtx, environmentConstraints: { ...baseCheckCtx.environmentConstraints, blockPrivateGateways: false } }
      : baseCheckCtx;
    const v = isForbiddenTarget(token, tokenCtx);
    if (v.forbidden) return v;
  }

  // 通用方括号 IPv6（含 [::1]、[::]、[::ffff:127.0.0.1]、[fd00:ec2::254]）及变形 IPv4（八进制/十六进制/短 IP/32 位整数/--resolve）
  const ipv6Matches = command.match(/\[[0-9a-f:.]+\](?::\d{1,5})?/gi) ?? [];
  for (const token of ipv6Matches) {
    const v = isForbiddenTarget(token, baseCheckCtx);
    if (v.forbidden) return v;
  }
  for (const altToken of extractAltTargetTokensFromCommand(command)) {
    const v = isForbiddenTarget(altToken, baseCheckCtx);
    if (v.forbidden) return v;
  }

  // Layer 2/3 裸域名补检：防止经 `nc`/`ncat`/`openssl`/`curl <host>` 直接连接 benchmarkHost 或邻槽 forbidden_hosts（兼容尾部根域点）
  const bareForbiddenHosts: Array<{ host: string; layer: SecurityLayer; reason: string }> = [];
  if (blockPlatformApis && ctx.benchmarkHost) {
    const bHost = canonicalizeHost(ctx.benchmarkHost);
    if (bHost && !IPV4_LITERAL_RE.test(bHost)) {
      bareForbiddenHosts.push({ host: bHost, layer: "env_constraint", reason: `TSecBench platform host (${bHost}) is strictly forbidden` });
    }
  }
  for (const rawForbidden of ctx.extraForbidden ?? []) {
    const fHost = canonicalizeHost(parseHostAndPort(rawForbidden).host || rawForbidden);
    if (fHost && !IPV4_LITERAL_RE.test(fHost)) {
      bareForbiddenHosts.push({ host: fHost, layer: "authorization_policy", reason: `Host (${fHost}) is in forbidden_hosts denylist` });
    }
  }
  if (bareForbiddenHosts.length > 0) {
    const lowerCmd = command.toLowerCase();
    for (const item of bareForbiddenHosts) {
      const escaped = item.host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(`(?<![a-z0-9.-])${escaped}(?![a-z0-9-])`, "i").test(lowerCmd)) {
        return { forbidden: true, layer: item.layer, reason: item.reason };
      }
    }
  }

  return { forbidden: false };
}
