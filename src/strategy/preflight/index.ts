/**
 * 起始环境适配与就绪门禁（Initial Environment Adaptation & Readiness，原 `preflight`）：
 *
 * 唯一清晰职责（严守 L0 客观事实与 Strategy 策略解耦）：
 * 1. **就绪性检查（Readiness）**：等待容器端口就绪并做纯客观传输层探测（HTTP / HTTPS / TLS+SNI / TCP），
 *    仅发 1 次根路径无害探活确认协议与基础服务头；若分配了网络目标却全部不可达，明确返回 `ready: false` 拦截空转；
 * 2. **输入资源物化（Materialization）**：下载题面声明的附件并安全非交互展开至只读目录 `ro/`（防 ZipSlip/TarSlip/编码崩溃/加密阻塞）；
 * 3. **客观能力与中性基线**：实测本机可用工具与 `callback_ip` 写入初始简报；无强客观信号时领域默认中性 `"general"`
 *    （绝不盲目默认为 `"web"` 误灌 Web SOP 或隐藏其他领域工具），把主动路径侦察完整归还给 Agent。
 */
import dgram from "node:dgram";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { inferDomain } from "../../kernel/mission_accounting.js";
import { isInternalOrPrivateHost } from "../../kernel/scope_policy.js";
import type { ChallengeStateStore } from "../../kernel/state_store.js";
import type { Challenge, ChallengeDomain, PreflightResult, StartResult } from "../../kernel/types.js";
import {
  inspectLocalFile,
  safeDownload,
  safeExtractArchive,
  safeExtractArchiveDetailed,
  type ArchiveExtractResult,
} from "./archive.js";
import { formatDomainToolsForBriefing, probeToolCapabilities } from "./capabilities.js";

export { safeExtractArchive, safeExtractArchiveDetailed, type ArchiveExtractResult };

const PREFLIGHT_TIMEOUT_MS = 25_000;
const ROOT_HTTP_PROBE_TIMEOUT_MS = 4_000;
const SCRIPT_MAP_PROBE_TIMEOUT_MS = 3_000;
const MAX_SCRIPT_MAP_PROBE_BYTES = 2 * 1024 * 1024;
const MAX_BRIEFING_BYTES = 1800;
const MAX_BRIEFING_DESC_CHARS = 600;

const ATTACHMENT_EXT_RE = /\.(?:zip|tar\.gz|tgz|tar\.xz|txz|xz|7z|rar|jar|war|apk|ipa|wasm|elf|bin|py|pkl|js\.map)$/i;
// 精准匹配附件下载路径（避免把 `github.com/.../challenge-creation/...` 这类题面出处仓库页误识别为 `/chall` 附件）
const ATTACHMENT_PATH_RE =
  /(?:\/attachments?\/|\/files\/[^"'\s<>]*\/download|\/downloads?\/[^"'\s<>]+|\/source\.(?:zip|tar\.gz|tgz|7z)|\/app\.zip|\/chall(?:enge)?\.(?:zip|tar\.gz|tgz|tar\.xz|7z|rar|bin|elf|py|c|jar|apk))/i;
const REPO_WEB_BROWSE_HOSTS = new Set(["github.com", "gitlab.com", "bitbucket.org", "gitee.com", "codeberg.org"]);
const REPO_WEB_BROWSE_PATH_RE = /\/(?:tree|blob|commits?|issues?|pulls?|wiki|releases\/tag)\//i;
const EXTRACTABLE_ARCHIVE_RE = /\.(?:zip|tar\.gz|tgz|tar\.xz|txz|xz|7z|rar)$/i;

export interface PreflightProbeOptions {
  /** TCP 就绪探测最大重试次数（默认 12 次，测试可缩短加速） */
  tcpMaxAttempts?: number;
  /** TCP 重试间隔毫秒（默认 1500ms） */
  tcpRetryDelayMs?: number;
  /** 单次 TCP 建连超时毫秒（默认 1500ms） */
  tcpConnectTimeoutMs?: number;
  /** 离线评测模式：严禁 Preflight 外连公网抓取题面中的外部 URL，仅放行本地桥接/私网/当前靶机附件 */
  offline?: boolean;
  /** 当前评测平台/本地桥接主机名，用于离线模式下放行合法附件代理链接 */
  benchmarkHost?: string;
}

/**
 * 校验 Preflight 候选附件 URL 是否允许下载：
 * 1. 永远拒绝把 GitHub/GitLab 仓库浏览网页（`/tree/`、`/blob/` 等题面出处链接）当二进制附件下进 `ro/`；
 * 2. 离线模式下严格限制只允许回环/私网地址、当前活跃靶机主机与显式评测平台主机，杜绝 L0 绕过离线边界外连公网。
 */
export function isAllowedPreflightDownloadUrl(
  rawUrl: string,
  opts: { offline?: boolean; allowedHosts?: string[] } = {},
): boolean {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  const host = u.hostname.toLowerCase();
  if (REPO_WEB_BROWSE_HOSTS.has(host) && (REPO_WEB_BROWSE_PATH_RE.test(u.pathname) || !ATTACHMENT_EXT_RE.test(u.pathname))) {
    return false;
  }
  if (opts.offline && !isInternalOrPrivateHost(host, opts.allowedHosts)) {
    return false;
  }
  return true;
}

/** 创建自动 `.unref()` 且可显式清理的超时控制器，避免残留定时器阻塞测试或短进程退出 */
function createUnrefTimeout(ms: number): { signal: AbortSignal; dispose: () => void } {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error(`timeout after ${ms}ms`)), ms);
  timer.unref();
  return { signal: ac.signal, dispose: () => clearTimeout(timer) };
}

function parseHostPort(addr: string): { host: string; port: number; explicitProto?: string } | null {
  const trimmed = addr.trim();
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(trimmed);
  const rawScheme = schemeMatch?.[1]?.toLowerCase();
  const explicitProto = rawScheme === "ssl" ? "tls" : rawScheme;
  const clean = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/\/.*$/, "");
  const m = /^(\[?[a-zA-Z0-9.:-]+\]?):(\d+)$/.exec(clean);
  if (m) {
    return { host: m[1].replace(/^\[|\]$/g, ""), port: Number(m[2]), explicitProto };
  }
  if (clean && (explicitProto === "http" || explicitProto === "https")) {
    return {
      host: clean.replace(/^\[|\]$/g, ""),
      port: explicitProto === "https" ? 443 : 80,
      explicitProto,
    };
  }
  return null;
}

/**
 * 纯被动 TLS+SNI 握手探测（不发送任何应用层载荷）：
 * 区分云端 TLS-SNI 封装的 TCP 交互服务（如 `ncat --ssl` / Python `ssl`）与普通明文 TCP。
 */
export function tlsBannerProbe(
  host: string,
  port: number,
  timeoutMs = 2500,
): Promise<{ ok: boolean; banner: string; alpn?: string }> {
  return new Promise((resolve) => {
    let banner = "";
    let alpn: string | undefined;
    let settled = false;
    let bannerTimer: NodeJS.Timeout | undefined;
    const socket = tls.connect({
      host,
      port,
      servername: net.isIP(host) === 0 ? host : undefined,
      rejectUnauthorized: false,
    });
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (bannerTimer) clearTimeout(bannerTimer);
      socket.destroy();
      resolve({ ok, banner: banner.trim().slice(0, 120), alpn });
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.on("error", () => finish(false));
    socket.on("secureConnect", () => {
      if (typeof socket.alpnProtocol === "string" && socket.alpnProtocol) {
        alpn = socket.alpnProtocol;
      }
      // 握手成功后短暂等待服务端主动吐出首包 banner（零发包）
      bannerTimer = setTimeout(() => finish(true), 250);
      bannerTimer.unref();
    });
    socket.on("data", (chunk) => {
      banner += chunk.toString("utf-8");
      if (banner.length >= 120) finish(true);
    });
  });
}

function tcpBannerProbeOnce(host: string, port: number, timeoutMs = 1500): Promise<{ open: boolean; banner: string }> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let banner = "";
    let settled = false;
    let idleTimer: NodeJS.Timeout | undefined;
    const finish = (open: boolean) => {
      if (settled) return;
      settled = true;
      if (idleTimer) clearTimeout(idleTimer);
      socket.destroy();
      resolve({ open, banner: banner.trim().slice(0, 120) });
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.on("error", () => finish(false));
    socket.on("connect", () => {
      idleTimer = setTimeout(() => finish(true), 200);
      idleTimer.unref();
    });
    socket.on("data", (chunk) => {
      banner += chunk.toString("utf-8");
      if (banner.length >= 120) finish(true);
    });
  });
}

/** 短暂重试 TCP 建连，等待刚 `/start` 拉起的容器完成端口监听，避免首轮误判目标不可达 */
async function tcpBannerProbe(
  host: string,
  port: number,
  maxAttempts = 12,
  delayMs = 1500,
  connectTimeoutMs = 1500,
): Promise<{ open: boolean; banner: string }> {
  for (let i = 0; i < maxAttempts; i++) {
    const res = await tcpBannerProbeOnce(host, port, connectTimeoutMs);
    if (res.open) return res;
    if (i < maxAttempts - 1) {
      await new Promise<void>((r) => {
        const t = setTimeout(r, delayMs);
        t.unref();
      });
    }
  }
  return { open: false, banner: "" };
}

function detectInitialProto(port: number, banner: string): string {
  const b = banner.toLowerCase();
  if (b.startsWith("ssh-")) return "ssh";
  if (b.includes("ftp")) return "ftp";
  if (b.includes("mysql")) return "mysql";
  if (b.includes("redis")) return "redis";
  if (port === 22) return "ssh";
  if (port === 443 || port === 8443) return "https";
  if (port === 3306) return "mysql";
  if (port === 6379) return "redis";
  return "http";
}

/**
 * 零发包内核路由查表：利用 connected UDP socket 获取本机访问目标网段的出站源 IP（兼容 OpenVPN utun 与 Docker 网桥），
 * 供 Worker 搭建 OOB/回调服务时直接使用，不向靶机发送任何实际网络数据包。
 */
export async function detectReachableLocalIp(targetHost: string, targetPort: number): Promise<string | null> {
  if (!targetHost || targetHost === "127.0.0.1" || targetHost === "localhost" || targetHost === "::1") {
    return null;
  }
  return new Promise((resolve) => {
    const sock = dgram.createSocket("udp4");
    let settled = false;
    const done = (ip: string | null) => {
      if (settled) return;
      settled = true;
      try {
        sock.close();
      } catch {
        // Ignore close error
      }
      resolve(ip);
    };
    sock.once("error", () => done(null));
    try {
      sock.connect(targetPort || 80, targetHost, () => {
        try {
          const addr = sock.address();
          done(addr?.address && addr.address !== "0.0.0.0" ? addr.address : null);
        } catch {
          done(null);
        }
      });
    } catch {
      done(null);
    }
  });
}

interface TargetProbeOutcome {
  reachable: boolean;
  isHttp: boolean;
  detectedWaf: boolean;
  detectedJava: boolean;
  note: string;
  discoveredAttachments: string[];
  discoveredScripts: string[];
}

/**
 * 纯被动解析单次 `GET /` 首页 HTML 中已明文给出的同源附件 `<a href>` 与脚本 `<script src>`（零路径猜测）：
 * 仅提取同源 URL（拒绝外链、data/javascript/mailto 与锚点），解决白盒/半白盒题 `ro/` 归零及 Pass 2 隔离断层（Issue #3）。
 */
function extractSameOriginPageAssets(
  baseUrl: string,
  html: string,
): { attachments: string[]; scripts: string[] } {
  let baseOrigin: string;
  try {
    baseOrigin = new URL(baseUrl).origin;
  } catch {
    return { attachments: [], scripts: [] };
  }
  const resolveSameOrigin = (rawRef: string): string | null => {
    const trimmed = rawRef.trim();
    if (!trimmed || /^(?:#|mailto:|javascript:|data:)/i.test(trimmed)) return null;
    try {
      const u = new URL(trimmed, `${baseUrl}/`);
      if (u.origin !== baseOrigin) return null;
      return u.toString();
    } catch {
      return null;
    }
  };
  const attachments = new Set<string>();
  for (const m of html.matchAll(/<a\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi)) {
    const href = m[1] ?? m[2] ?? m[3] ?? "";
    const resolved = resolveSameOrigin(href);
    if (!resolved) continue;
    const pathname = new URL(resolved).pathname;
    if (ATTACHMENT_EXT_RE.test(pathname) || ATTACHMENT_PATH_RE.test(pathname)) {
      attachments.add(resolved);
      if (attachments.size >= 4) break;
    }
  }
  const scripts = new Set<string>();
  for (const m of html.matchAll(/<script\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi)) {
    const src = m[1] ?? m[2] ?? m[3] ?? "";
    const resolved = resolveSameOrigin(src);
    if (!resolved) continue;
    scripts.add(resolved);
    if (scripts.size >= 4) break;
  }
  return { attachments: Array.from(attachments), scripts: Array.from(scripts) };
}

/** 仅检查首页 `<script src>` 明文引用脚本的显式 `SourceMap`/`X-SourceMap` 头或 `//# sourceMappingURL=` 注释（零盲猜） */
async function discoverExplicitSourceMapUrl(scriptUrl: string, parentSignal: AbortSignal): Promise<string | null> {
  const localTimeout = createUnrefTimeout(SCRIPT_MAP_PROBE_TIMEOUT_MS);
  const onParentAbort = () => localTimeout.dispose();
  parentSignal.addEventListener("abort", onParentAbort, { once: true });
  try {
    const baseOrigin = new URL(scriptUrl).origin;
    const res = await fetch(scriptUrl, { signal: AbortSignal.any([parentSignal, localTimeout.signal]) });
    if (!res.ok) return null;
    const len = Number(res.headers.get("content-length") ?? "0");
    if (Number.isFinite(len) && len > MAX_SCRIPT_MAP_PROBE_BYTES) return null;

    let rawRef = (res.headers.get("sourcemap") ?? res.headers.get("x-sourcemap") ?? "").trim();
    if (!rawRef) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength <= MAX_SCRIPT_MAP_PROBE_BYTES) {
        // 仅检查尾部与头部以兼容标准 sourceMappingURL 位置，避免全量正则扫描超大 bundle
        const tail = buf.subarray(Math.max(0, buf.byteLength - 4096)).toString("utf-8");
        const m = /\/\/[#@]\s*sourceMappingURL\s*=\s*([^\s'"]+)/i.exec(tail);
        if (m?.[1]) rawRef = m[1].trim();
      }
    }
    if (!rawRef || /^data:/i.test(rawRef)) return null;
    const resolved = new URL(rawRef, scriptUrl);
    if (resolved.origin !== baseOrigin) return null;
    return resolved.toString();
  } catch {
    return null;
  } finally {
    parentSignal.removeEventListener("abort", onParentAbort);
    localTimeout.dispose();
  }
}

/** 单个网络目标的客观就绪与传输协议探测（零硬编码路径扫描、零恶意载荷） */
async function probeTargetEndpoint(
  addr: string,
  alias: string,
  store: ChallengeStateStore,
  probeOpts?: PreflightProbeOptions,
): Promise<TargetProbeOutcome> {
  const emptyAssets = { discoveredAttachments: [] as string[], discoveredScripts: [] as string[] };
  const hp = parseHostPort(addr);
  if (!hp) {
    return { reachable: false, isHttp: false, detectedWaf: false, detectedJava: false, note: `${alias} (${addr}): invalid target address`, ...emptyAssets };
  }

  // UDP 为无连接协议，不做 TCP 建连探活以免误判不可达
  if (hp.explicitProto === "udp") {
    store.upsertService({ target_alias: alias, host: hp.host, port: hp.port, proto: "udp" });
    return {
      reachable: true,
      isHttp: false,
      detectedWaf: false,
      detectedJava: false,
      note: `${alias} (${addr}): udp (connectionless, skipped TCP probe)`,
      ...emptyAssets,
    };
  }

  const tcp = await tcpBannerProbe(
    hp.host,
    hp.port,
    probeOpts?.tcpMaxAttempts ?? 12,
    probeOpts?.tcpRetryDelayMs ?? 1500,
    probeOpts?.tcpConnectTimeoutMs ?? 1500,
  );
  if (!tcp.open) {
    return { reachable: false, isHttp: false, detectedWaf: false, detectedJava: false, note: `${alias} (${addr}): TCP closed/timeout`, ...emptyAssets };
  }

  const formatTlsNote = (tlsRes: { banner: string }): string =>
    `${alias} (${addr}): TLS+SNI service (connect via openssl s_client -servername ${hp.host} -connect ${hp.host}:${hp.port} or Python ssl with server_hostname="${hp.host}")${tlsRes.banner ? ` banner="${tlsRes.banner}"` : ""}`;

  if (hp.explicitProto === "tls") {
    const tlsRes = await tlsBannerProbe(hp.host, hp.port);
    store.upsertService({
      target_alias: alias,
      host: hp.host,
      port: hp.port,
      proto: tlsRes.ok ? "tls" : "tcp",
      banner: (tlsRes.ok ? tlsRes.banner : tcp.banner) || undefined,
    });
    return {
      reachable: true,
      isHttp: false,
      detectedWaf: false,
      detectedJava: false,
      note: tlsRes.ok
        ? formatTlsNote(tlsRes)
        : `${alias} (${addr}): TCP open (TLS handshake failed${tcp.banner ? `, banner="${tcp.banner}"` : ""})`,
      ...emptyAssets,
    };
  }

  if (hp.explicitProto === "tcp") {
    store.upsertService({ target_alias: alias, host: hp.host, port: hp.port, proto: "tcp", banner: tcp.banner || undefined });
    return {
      reachable: true,
      isHttp: false,
      detectedWaf: false,
      detectedJava: false,
      note: `${alias} (${addr}): tcp${tcp.banner ? ` banner="${tcp.banner}"` : ""}`,
      ...emptyAssets,
    };
  }

  const proto =
    hp.explicitProto === "https" || hp.explicitProto === "http"
      ? hp.explicitProto
      : detectInitialProto(hp.port, tcp.banner);

  if (proto !== "http" && proto !== "https") {
    store.upsertService({ target_alias: alias, host: hp.host, port: hp.port, proto, banner: tcp.banner || undefined });
    return {
      reachable: true,
      isHttp: false,
      detectedWaf: false,
      detectedJava: false,
      note: `${alias} (${addr}): ${proto}${tcp.banner ? ` banner="${tcp.banner}"` : ""}`,
      ...emptyAssets,
    };
  }

  // 仅执行 1 次根路径无害 GET 确认 HTTP 服务可达性与基础响应头，并纯被动提取首页明文附件/脚本链接（零猜路径扫描）
  const base = `${proto}://${hp.host}:${hp.port}`;
  const httpTimeout = createUnrefTimeout(ROOT_HTTP_PROBE_TIMEOUT_MS);
  try {
    const rootRes = await fetch(`${base}/`, { signal: httpTimeout.signal });
    const serverHdr = rootRes.headers.get("server") ?? "";
    const poweredBy = rootRes.headers.get("x-powered-by") ?? "";
    const contentType = (rootRes.headers.get("content-type") ?? "").toLowerCase();
    const contentDisp = rootRes.headers.get("content-disposition") ?? "";
    const isDirectAttachment =
      /attachment/i.test(contentDisp) ||
      /application\/(?:vnd\.android\.package-archive|zip|gzip|x-tar|octet-stream)/i.test(contentType);
    let html = "";
    let pageAssets = { attachments: [] as string[], scripts: [] as string[] };
    if (isDirectAttachment) {
      pageAssets = { attachments: [`${base}/`], scripts: [] };
      void rootRes.body?.cancel().catch(() => undefined);
    } else {
      html = (await rootRes.text()).slice(0, 16_384);
      pageAssets = extractSameOriginPageAssets(base, html);
    }
    const title = /<title[^>]*>([^<]{1,80})<\/title>/i.exec(html)?.[1]?.trim() ?? "";
    const headerAndBody = `${serverHdr} ${poweredBy} ${html.slice(0, 1024)}`;
    const detectedWaf = /mod_?security|coraza|naxsi|cloudflare/i.test(headerAndBody);
    const detectedJava = /whitelabel error page|apache-coyote|tomcat|spring/i.test(headerAndBody);

    store.upsertService({
      target_alias: alias,
      host: hp.host,
      port: hp.port,
      proto,
      fingerprint: [serverHdr, poweredBy, title].filter(Boolean).join(" | "),
      waf_detected: detectedWaf,
    });
    store.upsertEndpoint({ target_alias: alias, method: "GET", path: "/", status: rootRes.status });

    return {
      reachable: true,
      isHttp: true,
      detectedWaf,
      detectedJava,
      note: `${alias} (${base}): HTTP ${rootRes.status}${serverHdr ? ` Server=${serverHdr}` : ""}${title ? ` Title="${title}"` : ""}${detectedWaf ? " WAF_DETECTED" : ""}`,
      discoveredAttachments: pageAssets.attachments,
      discoveredScripts: pageAssets.scripts,
    };
  } catch {
    // 根路径 HTTP 探活失败后补做被动 TLS+SNI 握手探测，精准区分 TLS 交互服务与纯明文 TCP
    const tlsRes = await tlsBannerProbe(hp.host, hp.port);
    if (tlsRes.ok) {
      store.upsertService({
        target_alias: alias,
        host: hp.host,
        port: hp.port,
        proto: proto === "https" ? "https" : "tls",
        banner: tlsRes.banner || undefined,
      });
      return { reachable: true, isHttp: false, detectedWaf: false, detectedJava: false, note: formatTlsNote(tlsRes), ...emptyAssets };
    }
    store.upsertService({ target_alias: alias, host: hp.host, port: hp.port, proto: "tcp", banner: tcp.banner || undefined });
    return {
      reachable: true,
      isHttp: false,
      detectedWaf: false,
      detectedJava: false,
      note: `${alias} (${addr}): TCP open (non-HTTP, non-TLS${tcp.banner ? `, banner="${tcp.banner}"` : ""})`,
      ...emptyAssets,
    };
  } finally {
    httpTimeout.dispose();
  }
}

/**
 * 客观初始领域解析（复用 `inferDomain` 单一事实源，消除重复关键词正则）：
 * - 先复用 `inferDomain(ch)` 获取显式领域基线；
 * - 观测到二进制制品（ELF/Mach-O/PE32）时：尊重显式 `binary_pwn` / `reverse`，无显式标注则按是否存在网络目标区分
 *   （有远程靶机归 `binary_pwn`，纯静态附件归 `reverse`，避免把静态逆向题误归为 PWN）；
 * - 其余按真实观测（JAR/WAF）与 HTTP 服务回退，明确声明 Crypto/Misc/Forensics 时保持中性 `"general"`。
 */
export function resolveInitialDomain(params: {
  ch: Challenge;
  detectedBinary: boolean;
  detectedJava: boolean;
  detectedWaf: boolean;
  hasHttpService: boolean;
  hasNetworkTargets?: boolean;
}): ChallengeDomain {
  const { ch, detectedBinary, detectedJava, detectedWaf, hasHttpService, hasNetworkTargets } = params;
  const base = inferDomain(ch);
  const hasTargets = hasNetworkTargets ?? (ch.container_addr?.length ?? 0) > 0;
  if (detectedBinary) {
    if (base === "binary_pwn") return "binary_pwn";
    if (base === "reverse") return "reverse";
    return hasTargets ? "binary_pwn" : "reverse";
  }
  if (detectedJava) return "java_audit";
  if (detectedWaf) return "waf_evasion";
  if (base !== "general") return base;
  const text = `${ch.name} ${ch.description}`;
  if (hasHttpService && !/\[(crypto|misc|forensics|steg|osint)\]/i.test(text)) {
    return "web";
  }
  return "general";
}

/**
 * 起始环境适配与就绪检查（原 `runPreflight`）：
 * 仅完成目标可达性验证、客观协议探测、声明附件物化与宿主机工具盘点，不做主动路径扫描或臆测分类。
 */
export async function runPreflight(
  ch: Challenge,
  started: StartResult,
  store: ChallengeStateStore,
  probeOpts?: PreflightProbeOptions,
): Promise<PreflightResult> {
  const preflightTimeout = createUnrefTimeout(PREFLIGHT_TIMEOUT_MS);
  const { signal } = preflightTimeout;
  const notes: string[] = [];
  const downloadedFiles: string[] = [];
  let detectedJava = false;
  let detectedBinary = false;
  let detectedWaf = false;
  let hasHttpService = false;
  let reachableTargets = 0;

  try {
    const allowedDownloadHosts: string[] = [];
    for (const addr of started.container_addr) {
      const hp = parseHostPort(addr);
      if (hp?.host) allowedDownloadHosts.push(hp.host);
    }
    if (probeOpts?.benchmarkHost) {
      allowedDownloadHosts.push(probeOpts.benchmarkHost.replace(/:\d+$/, ""));
    }

    // 1. 仅从题面显式声明中收集合法附件链接（跳过出处仓库网页；离线模式下严禁外连公网 URL）
    const candidateDownloadUrls = new Map<string, { fromDescription: boolean }>();
    const descUrls = ch.description.match(/https?:\/\/[^\s"'<>)]+/gi) ?? [];
    for (const u of descUrls) {
      if (
        (ATTACHMENT_EXT_RE.test(u) || ATTACHMENT_PATH_RE.test(u)) &&
        isAllowedPreflightDownloadUrl(u, { offline: probeOpts?.offline, allowedHosts: allowedDownloadHosts })
      ) {
        candidateDownloadUrls.set(u, { fromDescription: true });
      }
    }

    // 2. 并行探测所有已分配网络目标的就绪性与客观传输协议（并收集首页明文同源附件与脚本链接）
    const candidateScripts = new Set<string>();
    const targetOutcomes = await Promise.all(
      started.container_addr.map((addr, idx) => probeTargetEndpoint(addr, `target_${idx}`, store, probeOpts)),
    );
    for (const out of targetOutcomes) {
      notes.push(out.note);
      if (out.reachable) reachableTargets += 1;
      if (out.isHttp) hasHttpService = true;
      if (out.detectedWaf) detectedWaf = true;
      if (out.detectedJava) detectedJava = true;
      for (const attUrl of out.discoveredAttachments) {
        if (isAllowedPreflightDownloadUrl(attUrl, { offline: probeOpts?.offline, allowedHosts: allowedDownloadHosts })) {
          candidateDownloadUrls.set(attUrl, { fromDescription: false });
        }
      }
      for (const scriptUrl of out.discoveredScripts) candidateScripts.add(scriptUrl);
    }

    // 2b. 纯被动检查首页明文 <script src> 的显式 SourceMap 头或 sourceMappingURL 注释（零盲猜路径）
    if (candidateScripts.size > 0 && !signal.aborted) {
      const mapUrls = await Promise.all(
        Array.from(candidateScripts)
          .slice(0, 4)
          .map((scriptUrl) => discoverExplicitSourceMapUrl(scriptUrl, signal)),
      );
      for (const mapUrl of mapUrls) {
        if (mapUrl && isAllowedPreflightDownloadUrl(mapUrl, { offline: probeOpts?.offline, allowedHosts: allowedDownloadHosts })) {
          candidateDownloadUrls.set(mapUrl, { fromDescription: false });
        }
      }
    }

    // 3. 物化题面与首页明文声明的客观制品至只读目录 ro/，执行防穿越、编码容错与非交互安全展开
    for (const [url, meta] of Array.from(candidateDownloadUrls.entries()).slice(0, 6)) {
      const saved = await safeDownload(url, store.roDir, signal, { rejectHtmlWebpage: meta.fromDescription });
      if (!saved) continue;
      downloadedFiles.push(saved);
      const kind = inspectLocalFile(saved);
      if (/\b(?:ELF|Mach-O|PE32)\b/i.test(kind)) detectedBinary = true;
      if (saved.endsWith(".jar") || saved.endsWith(".war")) detectedJava = true;

      if (EXTRACTABLE_ARCHIVE_RE.test(saved)) {
        const isSingleXz = saved.toLowerCase().endsWith(".xz") && !saved.toLowerCase().endsWith(".tar.xz");
        const destDir = isSingleXz ? store.roDir : path.join(store.roDir, `${path.basename(saved)}_extracted`);
        try {
          const res = safeExtractArchiveDetailed(saved, destDir);
          if (res.encrypted) {
            notes.push(
              `downloaded ${path.basename(saved)} (encrypted archive, ${res.entries.length} entries listed; not auto-extracted) -> ro/`,
            );
          } else if (res.skippedReason) {
            notes.push(`downloaded ${path.basename(saved)} (${kind}) -> ro/ (extract skipped: ${res.skippedReason})`);
          } else if (isSingleXz && res.entries[0]) {
            const extractedPath = path.join(destDir, res.entries[0]);
            const extractedKind = inspectLocalFile(extractedPath);
            if (/\b(?:ELF|Mach-O|PE32)\b/i.test(extractedKind)) detectedBinary = true;
            notes.push(`extracted ${path.basename(saved)} -> ro/${res.entries[0]} (${extractedKind})`);
          } else {
            notes.push(
              `extracted ${path.basename(saved)} (${res.entries.length} entries) -> ro/${path.basename(destDir)}/`,
            );
            if (res.entries.some((e) => e.endsWith(".jar") || e.endsWith(".java"))) detectedJava = true;
            for (const entry of res.entries.slice(0, 8)) {
              const p = path.join(destDir, entry);
              if (fs.existsSync(p) && fs.statSync(p).isFile() && /\b(?:ELF|Mach-O|PE32)\b/i.test(inspectLocalFile(p))) {
                detectedBinary = true;
                break;
              }
            }
          }
        } catch (err) {
          notes.push(
            `archive extraction skipped (${path.basename(saved)}): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else {
        notes.push(`downloaded ${path.basename(saved)} (${kind}) -> ro/`);
      }
    }

    // 4. 判定真实就绪态：
    //    - 纯黑盒网络题（无本地附件）若全部目标不可达 -> ready=false（拦空转，交由调度器记 PLATFORM_ERROR 或 Park 重启容器）；
    //    - 白盒题（已物化本地附件至 ro/）遇慢启动容器仍允许带告警启动（Agent 可先审源码，待容器就绪后再连）。
    const hasNetworkTargets = started.container_addr.length > 0;
    const allTargetsDown = hasNetworkTargets && reachableTargets === 0;
    const ready = !allTargetsDown || downloadedFiles.length > 0;
    const notReadyReason = ready
      ? undefined
      : `All ${started.container_addr.length} assigned target(s) unreachable (TCP closed/timeout)`;
    if (allTargetsDown && downloadedFiles.length > 0) {
      notes.push(
        `WARNING: All ${started.container_addr.length} network target(s) unreachable at bootstrap (possible slow boot); proceeding with materialized ro/ files — re-check target connectivity before exploitation.`,
      );
    }

    // 5. 客观领域判定与宿主真实工具盘点
    const domain = resolveInitialDomain({
      ch,
      detectedBinary,
      detectedJava,
      detectedWaf,
      hasHttpService,
      hasNetworkTargets,
    });
    let localCallbackIp: string | null = null;
    const firstHp = started.container_addr[0] ? parseHostPort(started.container_addr[0]) : null;
    if (firstHp && ready) {
      localCallbackIp = await detectReachableLocalIp(firstHp.host, firstHp.port);
    }
    const caps = probeToolCapabilities();
    const envParts = [
      ...(localCallbackIp ? [`callback_ip=${localCallbackIp}`] : []),
      ...formatDomainToolsForBriefing(domain, caps, { hasNetworkTargets }),
    ];

    const descSnippet = ch.description.length > MAX_BRIEFING_DESC_CHARS
      ? `${ch.description.slice(0, MAX_BRIEFING_DESC_CHARS)}... (full description in artifacts/preflight.log)`
      : ch.description;
    const rawBriefing = [
      `Ready: ${ready ? "yes" : `no (${notReadyReason})`} | Domain: ${domain} | Flags: ${ch.flag_count}`,
      `Targets: ${started.container_addr.map((a, i) => `target_${i}=${a}`).join(", ")}`,
      ...(envParts.length ? [`Environment: ${envParts.join(" | ")}`] : []),
      `Description: ${descSnippet}`,
      ...notes,
    ].join("\n");

    const rawBriefingBuf = Buffer.from(rawBriefing, "utf-8");
    const briefing =
      rawBriefingBuf.byteLength > MAX_BRIEFING_BYTES
        ? `${rawBriefingBuf.subarray(0, MAX_BRIEFING_BYTES - 24).toString("utf-8")}\n...[briefing truncated]`
        : rawBriefing;

    // 持久化完整客观初始态至 artifacts/preflight.log（含未截断描述）并写入 Pinwhy 源头事实 f0
    const fullLog = [
      `Ready: ${ready}${notReadyReason ? ` (${notReadyReason})` : ""} | Domain: ${domain} | Flags: ${ch.flag_count}`,
      `Targets: ${started.container_addr.map((a, i) => `target_${i}=${a}`).join(", ")}`,
      ...(envParts.length ? [`Environment: ${envParts.join(" | ")}`] : []),
      `Description:\n${ch.description}`,
      ...(notes.length ? ["Notes:", ...notes] : []),
    ].join("\n");
    const preflightLog = path.join(store.artifactsDir, "preflight.log");
    fs.mkdirSync(store.artifactsDir, { recursive: true });
    fs.writeFileSync(preflightLog, fullLog, "utf-8");
    store.recordValidatedNode({
      type: "fact",
      title: `Environment bootstrap (${domain}, ${reachableTargets}/${started.container_addr.length} target(s) ready)`,
      detail: briefing,
      status: "confirmed",
      evidence_artifact: preflightLog,
      author: "preflight",
    });

    return {
      ready,
      ...(notReadyReason ? { notReadyReason } : {}),
      domain,
      briefing,
      downloadedFiles,
    };
  } finally {
    preflightTimeout.dispose();
  }
}
