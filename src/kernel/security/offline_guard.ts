/**
 * L0 离线评测出网守卫代理（`OfflineEgressProxy`，零依赖原生 Node `http`/`https` + `net` + `dns`）：
 *
 * 运行时第二道确定性防线（仅在 `--offline` / `FRUIT_OFFLINE=true` 时启用）：
 * - 在 `127.0.0.1:<ephemeral>` 启动轻量 HTTP/CONNECT 代理，仅注入 Worker 的 `bash` 与 `pty` 子进程环境变量；
 * - 严格规范化 IPv4-mapped IPv6 / 尾部根域点 / 变形 IPv4，并在 DNS 解析校验后将已验 IP 固定（DNS Pinning）直连，
 *   彻底阻断 IPv6 映射穿透、DNS Rebinding TOCTOU 与 Layer 3 `extraForbidden` 绕过；
 * - 全链路挂载异常/超时/断连双向清理与 `closeAllConnections()`，杜绝坏端口同步崩溃、TLS 隧道污染与句柄泄漏。
 */
import dns from "node:dns/promises";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";
import { canonicalizeHost } from "../core/host_canonical.js";
import {
  isForbiddenTarget,
  isLoopbackHost,
  type EnvironmentConstraints,
  type ScopeCheckContext,
} from "./scope_policy.js";
import type { WorkerConfigFile } from "../core/types.js";
import { stripSensitiveEnv } from "../core/utils.js";

const CONNECT_TIMEOUT_MS = 15_000;
const TUNNEL_IDLE_TIMEOUT_MS = 120_000;
const HTTP_UPSTREAM_TIMEOUT_MS = 30_000;

export interface OfflineEgressProxyOptions {
  /** L0 LLM 代理端口（强制作为 Layer 1 不可访问端口校验，杜绝经本代理 SSRF 绕回 LLM 代理） */
  llmProxyPort: number;
  benchmarkHost?: string;
  /** 可选静态显式授权主机列表（如 Mission 模式指定的目标域名） */
  allowedHosts?: string[];
  /** 可选 Layer 3 显式禁止主机列表（Deny Overrides 永远优先于 allowedHosts） */
  extraForbidden?: string[];
  environmentConstraints?: EnvironmentConstraints;
  onBlock?: (info: { host: string; port: number | null; method: string; reason: string }) => void;
}

/** 归一化任意目标地址（兼容 URL/userinfo/未括弧 IPv6/IPv4-mapped IPv6/host:port）为规范主机名 */
export function extractNormalizedHost(rawTarget: string): string {
  const trimmed = rawTarget.trim();
  if (!trimmed) return "";
  if (net.isIP(trimmed) !== 0) {
    return canonicalizeHost(trimmed);
  }
  try {
    const withProto = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
    const u = new URL(withProto);
    return canonicalizeHost(u.hostname);
  } catch {
    const cleaned = trimmed
      .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
      .replace(/^[^/@]+@/, "")
      .replace(/\/.*$/, "");
    if (!cleaned) return "";
    if (cleaned.startsWith("[")) {
      const end = cleaned.indexOf("]");
      return end > 1 ? canonicalizeHost(cleaned.slice(1, end)) : "";
    }
    const bare = cleaned.split(":")[0] ?? "";
    return canonicalizeHost(bare);
  }
}

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
] as const;

/**
 * 构造 Git 目录天花板列表（`GIT_CEILING_DIRECTORIES`）：
 * 阻断 Worker 内的 `git` 命令顺着 `runs/` 向上逃逸并改写宿主 Fruit 仓库 `.git`。
 */
export function buildGitCeilingDirectories(
  challengeDir?: string,
  workerDir?: string,
  existing?: string,
): string | undefined {
  const dirs = new Set<string>();
  const addWithReal = (p: string): void => {
    const abs = path.resolve(p);
    dirs.add(abs);
    dirs.add(path.dirname(abs));
    try {
      const real = fs.realpathSync(abs);
      dirs.add(real);
      dirs.add(path.dirname(real));
    } catch {
      // 目录尚未创建时保留逻辑绝对路径即可
    }
  };
  if (challengeDir) {
    addWithReal(challengeDir);
  } else if (workerDir) {
    addWithReal(path.dirname(path.resolve(workerDir)));
  }
  if (dirs.size === 0) return existing || undefined;
  for (const seg of (existing ?? "").split(path.delimiter)) {
    const t = seg.trim();
    if (t) dirs.add(t);
  }
  return Array.from(dirs).join(path.delimiter);
}

/**
 * 为 Worker 的 `bash` 与 `pty` 子进程构造洁净室环境变量：
 * - 物理剥离所有平台 Token 与 LLM API Key；
 * - 始终注入 `GIT_CEILING_DIRECTORIES`（Layer 1 底线）；
 * - 启用离线代理时将当前题合规活跃靶机与显式白名单（均须通过 Layer 1/2 禁区复核）写入 `NO_PROXY`。
 */
export function buildWorkerCommandEnv(
  baseEnv: NodeJS.ProcessEnv,
  cfg:
    | (Pick<
        WorkerConfigFile,
        | "allowedTargets"
        | "allowedHosts"
        | "offlineProxyPort"
        | "environmentConstraints"
        | "challengeDir"
        | "workerDir"
        | "processTag"
        | "osSandboxMode"
        | "osNetIsolated"
      > & { forbiddenHosts?: string[] })
    | null
    | undefined,
): NodeJS.ProcessEnv {
  const clean = stripSensitiveEnv(baseEnv);
  // 禁用发行版默认 debuginfod（如 Ubuntu 26.04 的 debuginfod.ubuntu.com），避免 gdb 每次调试发起无意义公网请求并触发离线告警
  clean.DEBUGINFOD_URLS = "";
  if (cfg?.processTag) clean.FRUIT_PROCESS_TAG = cfg.processTag;
  // macOS Seatbelt 无假 tmpfs $HOME：将 XDG 缓存/配置目录重定向至可写的 workerDir 私有子目录，防止 r2/pwntools/matplotlib 写 ~/.cache 触发 EPERM
  if (cfg?.osSandboxMode === "seatbelt" && cfg.workerDir) {
    const xdgBase = path.join(cfg.workerDir, ".sandbox_tmp", "xdg");
    clean.XDG_CACHE_HOME = path.join(xdgBase, "cache");
    clean.XDG_CONFIG_HOME = path.join(xdgBase, "config");
    clean.XDG_DATA_HOME = path.join(xdgBase, "data");
  }
  const gitCeiling = buildGitCeilingDirectories(cfg?.challengeDir, cfg?.workerDir, clean.GIT_CEILING_DIRECTORIES);
  if (gitCeiling) {
    clean.GIT_CEILING_DIRECTORIES = gitCeiling;
  }
  // 当 OS 沙箱已对静态离线题启用内核级断网（`bwrap --unshare-net` / Seatbelt 禁出网）时，绝不注入宿主机回环 HTTP_PROXY
  // （在隔离网络命名空间内宿主机 127.0.0.1 代理不可达，反而会打断本地 127.0.0.1 PoC/工具）
  if (!cfg?.offlineProxyPort || cfg.osNetIsolated) {
    if (cfg?.osNetIsolated) {
      for (const k of PROXY_ENV_KEYS) delete clean[k];
    }
    return clean;
  }

  for (const k of PROXY_ENV_KEYS) {
    delete clean[k];
  }

  const proxyUrl = `http://127.0.0.1:${cfg.offlineProxyPort}`;
  const noProxySet = new Set<string>([
    "127.0.0.1",
    "localhost",
    "::1",
    "10.0.0.0/8",
    "172.16.0.0/12",
    "192.168.0.0/16",
  ]);
  const forbiddenSet = new Set(
    (cfg.forbiddenHosts ?? []).map((h) => extractNormalizedHost(h)).filter(Boolean),
  );
  const addSafeNoProxyHost = (rawTarget: string): void => {
    const host = extractNormalizedHost(rawTarget);
    if (!host || forbiddenSet.has(host)) return;
    const baseCheck = isForbiddenTarget(`http://${host.includes(":") ? `[${host}]` : host}:80/`, {
      proxyPort: 0,
      extraForbidden: cfg.forbiddenHosts,
      offlineAllowedHosts: [host],
      environmentConstraints: {
        ...cfg.environmentConstraints,
        blockPublicInternet: false,
      },
    });
    if (!baseCheck.forbidden) {
      noProxySet.add(host);
    }
  };
  for (const rawTarget of cfg.allowedTargets ?? []) addSafeNoProxyHost(rawTarget);
  for (const rawHost of cfg.allowedHosts ?? []) addSafeNoProxyHost(rawHost);

  const noProxyVal = Array.from(noProxySet).join(",");
  clean.HTTP_PROXY = proxyUrl;
  clean.HTTPS_PROXY = proxyUrl;
  clean.ALL_PROXY = proxyUrl;
  clean.http_proxy = proxyUrl;
  clean.https_proxy = proxyUrl;
  clean.all_proxy = proxyUrl;
  clean.NO_PROXY = noProxyVal;
  clean.no_proxy = noProxyVal;
  return clean;
}

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function parseConnectAuthority(raw: string): { host: string; port: number } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("[")) {
    const m = /^\[([^\]]+)\]:(\d+)$/.exec(trimmed);
    if (!m) return null;
    const port = Number(m[2]);
    if (!isValidPort(port)) return null;
    return { host: m[1].toLowerCase(), port };
  }
  const idx = trimmed.lastIndexOf(":");
  if (idx <= 0) return { host: trimmed.toLowerCase(), port: 443 };
  const port = Number(trimmed.slice(idx + 1));
  if (!isValidPort(port)) return null;
  return { host: trimmed.slice(0, idx).toLowerCase(), port };
}

interface DestinationCheckResult {
  allowed: boolean;
  reason?: string;
  /** 经 DNS 校验后的固定目标 IP 与地址族（用于 DNS Pinning，阻断二次解析重绑定 TOCTOU） */
  resolvedAddress?: string;
  resolvedFamily?: 4 | 6;
}

export class OfflineEgressProxy {
  private readonly opts: OfflineEgressProxyOptions;
  private readonly dynamicAllowedHosts = new Map<string, number>();
  private readonly activeTunnels = new Set<Duplex>();
  private server: http.Server | null = null;
  private port = 0;

  constructor(opts: OfflineEgressProxyOptions) {
    this.opts = opts;
  }

  /** 注册当前活跃题目的显式靶机域名/IP（引用计数，支持并发槽位独立登记与单题结束自动撤销） */
  addAllowedHost(rawHostOrTarget: string): void {
    const host = extractNormalizedHost(rawHostOrTarget);
    if (!host || isLoopbackHost(host)) return;
    this.dynamicAllowedHosts.set(host, (this.dynamicAllowedHosts.get(host) ?? 0) + 1);
  }

  /** 撤销单题释放后的靶机白名单计数，确保已关闭题目域名不残留 */
  removeAllowedHost(rawHostOrTarget: string): void {
    const host = extractNormalizedHost(rawHostOrTarget);
    if (!host) return;
    const prev = this.dynamicAllowedHosts.get(host) ?? 0;
    if (prev <= 1) {
      this.dynamicAllowedHosts.delete(host);
    } else {
      this.dynamicAllowedHosts.set(host, prev - 1);
    }
  }

  getPort(): number {
    return this.port;
  }

  private getEffectiveOfflineAllowedHosts(): string[] {
    const set = new Set<string>();
    for (const h of this.opts.allowedHosts ?? []) {
      const norm = extractNormalizedHost(h);
      if (norm) set.add(norm);
    }
    for (const h of this.dynamicAllowedHosts.keys()) {
      set.add(h);
    }
    return Array.from(set);
  }

  private scopeContext(): ScopeCheckContext {
    const offlineAllowedHosts = this.getEffectiveOfflineAllowedHosts();
    return {
      proxyPort: this.opts.llmProxyPort,
      benchmarkHost: this.opts.benchmarkHost,
      ...(this.opts.extraForbidden?.length ? { extraForbidden: this.opts.extraForbidden } : {}),
      ...(this.opts.allowedHosts?.length ? { allowedHosts: this.opts.allowedHosts } : {}),
      ...(offlineAllowedHosts.length ? { offlineAllowedHosts } : {}),
      environmentConstraints: {
        ...this.opts.environmentConstraints,
        blockPublicInternet: true,
      },
    };
  }

  /**
   * 校验目标主机与端口是否允许转发，并返回用于 DNS Pinning 的唯一已验 IP：
   * - 先统一规范化 IPv4-mapped IPv6 / 尾部根域点 / 变形 IPv4，堵死 `[::ffff:127.0.0.1]` 绕过；
   * - DNS 解析后逐条复核 Layer 1/2/3（含 `extraForbidden`），并返回首条合规记录用于直连，杜绝二次解析 TOCTOU。
   */
  private async validateDestination(host: string, port: number): Promise<DestinationCheckResult> {
    if (!isValidPort(port)) return { allowed: false, reason: `Invalid destination port (${port})` };
    const cleanHost = canonicalizeHost(host, { allowBareDecimalInt: true });
    if (!cleanHost) return { allowed: false, reason: "Empty destination host" };

    // 严禁把本守卫代理自己当作回环转发目标造成递归死循环
    if (isLoopbackHost(cleanHost) && port === this.port) {
      return { allowed: false, reason: `Loopback offline guard port (${port}) cannot be proxied recursively` };
    }

    const ctx = this.scopeContext();
    const firstPass = isForbiddenTarget(`http://${cleanHost.includes(":") ? `[${cleanHost}]` : cleanHost}:${port}/`, ctx);
    if (firstPass.forbidden) {
      return { allowed: false, reason: firstPass.reason ?? `Forbidden destination ${cleanHost}:${port}` };
    }

    const ipVer = net.isIP(cleanHost);
    if (ipVer === 4 || ipVer === 6) {
      return { allowed: true, resolvedAddress: cleanHost, resolvedFamily: ipVer };
    }

    // 非 IP 主机名（含 localhost）：解析真实 IP 并逐条复核，再固定已验 IP 阻断 DNS Rebinding
    const explicitAllowSet = new Set(this.getEffectiveOfflineAllowedHosts());
    const isExplicitAllowedHost = explicitAllowSet.has(cleanHost);
    const dnsIpCtx: ScopeCheckContext = isExplicitAllowedHost
      ? {
          proxyPort: ctx.proxyPort,
          benchmarkHost: ctx.benchmarkHost,
          ...(ctx.extraForbidden?.length ? { extraForbidden: ctx.extraForbidden } : {}),
          environmentConstraints: {
            ...ctx.environmentConstraints,
            blockPublicInternet: false,
          },
        }
      : ctx;
    try {
      const resolved = await dns.lookup(cleanHost, { all: true });
      if (resolved.length === 0) {
        return { allowed: false, reason: `Offline DNS returned empty records for ${cleanHost}` };
      }
      for (const rec of resolved) {
        const canonicalIp = canonicalizeHost(rec.address);
        if (isLoopbackHost(canonicalIp) && port === this.port) {
          return { allowed: false, reason: `Resolved IP (${rec.address}) points to offline guard port (${port})` };
        }
        const ipVerdict = isForbiddenTarget(
          `http://${canonicalIp.includes(":") ? `[${canonicalIp}]` : canonicalIp}:${port}/`,
          dnsIpCtx,
        );
        if (ipVerdict.forbidden) {
          return {
            allowed: false,
            reason: `Resolved IP (${rec.address}) for ${cleanHost} is forbidden: ${ipVerdict.reason ?? "offline policy"}`,
          };
        }
      }
      const primary = resolved[0];
      const canonicalPrimary = canonicalizeHost(primary.address);
      const fam = net.isIP(canonicalPrimary);
      return {
        allowed: true,
        resolvedAddress: canonicalPrimary,
        resolvedFamily: fam === 6 ? 6 : 4,
      };
    } catch {
      return { allowed: false, reason: `Offline DNS resolution failed for ${cleanHost}` };
    }
  }

  async start(): Promise<number> {
    if (this.server) return this.port;

    this.server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res).catch(() => {
        if (!res.destroyed) res.destroy();
      });
    });

    this.server.on("connect", (req, clientSocket, head) => {
      void this.handleConnect(req, clientSocket, head).catch(() => {
        if (!clientSocket.destroyed) clientSocket.destroy();
      });
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(0, "127.0.0.1", () => {
        this.server!.unref();
        const addr = this.server!.address() as AddressInfo;
        this.port = addr.port;
        resolve();
      });
    });

    return this.port;
  }

  async stop(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.port = 0;
    for (const sock of Array.from(this.activeTunnels)) {
      try {
        sock.destroy();
      } catch {
        // Ignore socket destroy error
      }
    }
    this.activeTunnels.clear();
    if (!srv) return;
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let targetUrl: URL;
    try {
      const rawUrl = req.url ?? "";
      targetUrl = /^https?:\/\//i.test(rawUrl)
        ? new URL(rawUrl)
        : new URL(`http://${req.headers.host ?? ""}${rawUrl}`);
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("[Fruit OfflineGuard] Invalid proxy request URL\n");
      return;
    }

    const host = targetUrl.hostname.replace(/^\[|\]$/g, "");
    const port = targetUrl.port ? Number(targetUrl.port) : targetUrl.protocol === "https:" ? 443 : 80;
    const check = await this.validateDestination(host, port);
    if (res.destroyed || res.writableEnded) return;
    if (!check.allowed) {
      const reason = check.reason ?? `Public internet access to ${host} is blocked`;
      try {
        this.opts.onBlock?.({ host, port, method: req.method ?? "GET", reason });
      } catch {
        // 回调日志异常绝不能打崩代理
      }
      res.writeHead(403, { "Content-Type": "text/plain", Connection: "close" });
      res.end(`[Fruit OfflineGuard] ${reason}\n`);
      return;
    }

    const headers = { ...req.headers };
    delete headers["proxy-connection"];
    delete headers["proxy-authorization"];

    const pinnedLookup =
      check.resolvedAddress && check.resolvedFamily
        ? ((
            _h: string,
            opts: unknown,
            cb: (err: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void,
          ) => {
            if (typeof opts === "object" && opts !== null && (opts as { all?: boolean }).all) {
              cb(null, [{ address: check.resolvedAddress!, family: check.resolvedFamily! }]);
            } else {
              cb(null, check.resolvedAddress!, check.resolvedFamily!);
            }
          })
        : undefined;

    const requester = targetUrl.protocol === "https:" ? https.request : http.request;
    const upstream = requester(
      {
        hostname: host,
        port,
        method: req.method,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        headers,
        ...(pinnedLookup ? { lookup: pinnedLookup as http.RequestOptions["lookup"] } : {}),
        ...(targetUrl.protocol === "https:" ? { rejectUnauthorized: false } : {}),
      },
      (upRes) => {
        upRes.on("error", () => {
          if (!res.destroyed) res.destroy();
        });
        if (!res.headersSent) {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        }
        upRes.pipe(res);
      },
    );
    upstream.setTimeout(HTTP_UPSTREAM_TIMEOUT_MS, () => {
      upstream.destroy(new Error("Upstream timeout"));
    });
    upstream.on("error", (err) => {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end(`[Fruit OfflineGuard] Upstream error: ${err.message}\n`);
      } else if (!res.destroyed) {
        res.destroy();
      }
    });
    req.on("error", () => upstream.destroy());
    res.on("close", () => {
      if (!res.writableEnded) upstream.destroy();
    });
    req.pipe(upstream);
  }

  private async handleConnect(
    req: http.IncomingMessage,
    clientSocket: Duplex,
    head: Buffer,
  ): Promise<void> {
    this.activeTunnels.add(clientSocket);
    let upstream: net.Socket | null = null;
    let connected = false;
    const cleanup = () => {
      this.activeTunnels.delete(clientSocket);
      if (upstream) {
        this.activeTunnels.delete(upstream);
        if (!upstream.destroyed) upstream.destroy();
      }
    };
    // 必须在任何 await（DNS 解析）之前挂载 error/close 监听，杜绝客户端中途断开触发未捕获异常打崩 L0
    clientSocket.on("error", cleanup);
    clientSocket.on("close", cleanup);

    const parsed = parseConnectAuthority(req.url ?? "");
    if (!parsed) {
      if (!clientSocket.destroyed) {
        clientSocket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      }
      return;
    }

    const check = await this.validateDestination(parsed.host, parsed.port);
    if (clientSocket.destroyed) return;
    if (!check.allowed) {
      const reason = check.reason ?? `Public internet access to ${parsed.host} is blocked`;
      try {
        this.opts.onBlock?.({ host: parsed.host, port: parsed.port, method: "CONNECT", reason });
      } catch {
        // 回调日志异常绝不能打崩代理
      }
      const body = `[Fruit OfflineGuard] ${reason}\n`;
      clientSocket.end(
        `HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
      return;
    }

    // DNS Pinning：直接连接已校验过的 resolvedAddress + resolvedFamily，避免二次解析重绑定
    const connectHost = check.resolvedAddress ?? parsed.host.replace(/^\[|\]$/g, "");
    upstream = net.connect(
      {
        host: connectHost,
        port: parsed.port,
        ...(check.resolvedFamily ? { family: check.resolvedFamily } : {}),
      },
      () => {
        if (clientSocket.destroyed) {
          upstream?.destroy();
          return;
        }
        connected = true;
        upstream?.setTimeout(TUNNEL_IDLE_TIMEOUT_MS);
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstream?.write(head);
        upstream?.pipe(clientSocket);
        clientSocket.pipe(upstream!);
      },
    );
    this.activeTunnels.add(upstream);
    upstream.setTimeout(CONNECT_TIMEOUT_MS, () => {
      upstream?.destroy(new Error("CONNECT timeout"));
    });
    upstream.on("error", () => {
      if (!clientSocket.destroyed) {
        if (!connected) {
          clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
        } else {
          // 隧道建立后严禁向 TLS/二进制流注入纯文本 HTTP 502，直接销毁连接
          clientSocket.destroy();
        }
      }
    });
    upstream.on("close", () => {
      this.activeTunnels.delete(upstream!);
      if (!clientSocket.destroyed) clientSocket.destroy();
    });
  }
}
