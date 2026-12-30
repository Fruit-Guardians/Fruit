/**
 * L0 离线评测出网守卫代理（`OfflineEgressProxy`，零依赖原生 Node `http` + `net` + `dns`）：
 *
 * 为什么不能只靠 `scope_policy.ts` 静态正则拦截？
 * - Worker 可以先把公网抓取代码写进 `.py`/`.js`/`.sh` 文件再执行 `python3 fetch.py`，静态命令扫描只看得见文件名；
 * - 而若用粗暴正则封杀所有 `https://` 字面量，又会误杀发往内网靶机的 CORS `Origin`、`Referer`、`xmlns` 等合法测试负载。
 *
 * 本模块提供运行时第二道确定性防线（仅在 `--offline` / `FRUIT_OFFLINE=true` 时启用）：
 * - 在 `127.0.0.1:<ephemeral>` 启动轻量 HTTP/CONNECT 代理，仅注入 Worker 的 `bash` 与 `pty` 子进程环境变量
 *   （绝不污染 L0 主进程或 Pi 与 LLM 代理的直连通信）；
 * - 活跃靶机 IP 与 RFC1918 私网段放进 `NO_PROXY`，确保正常发往靶机的 HTTP 请求（含异常 Header / smuggling 测试）100% 直连零改写；
 * - 任何绕过 `NO_PROXY` 或发往公网的请求（含写入脚本的 Python `requests`/`urllib`、`curl`、`wget`、`git`、`pip`、`npm`）都会命中本代理：
 *   - 经 `isForbiddenTarget(..., { blockPublicInternet: true })` 与 DNS 解析后二次 IP 复核（防 DNS 重绑定绕过）；
 *   - 命中公网域名/公网 IP 或 Layer 1/2 禁区时立即返回 `HTTP 403 Forbidden` 并记录遥测事件；
 *   - 仅当目标确实为合规私网地址（如 Python `urllib` 未解析 `NO_PROXY` CIDR 时访问新发现内网 IP）才透明转发。
 */
import dns from "node:dns/promises";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";
import {
  isForbiddenTarget,
  isInternalOrPrivateHost,
  isLoopbackHost,
  type EnvironmentConstraints,
  type ScopeCheckContext,
} from "./scope_policy.js";
import type { WorkerConfigFile } from "./types.js";
import { stripSensitiveEnv } from "./utils.js";

export interface OfflineEgressProxyOptions {
  /** L0 LLM 代理端口（强制作为 Layer 1 不可访问端口校验，杜绝经本代理 SSRF 绕回 LLM 代理） */
  llmProxyPort: number;
  benchmarkHost?: string;
  /** 可选静态显式授权主机列表（如 Mission 模式指定的目标域名） */
  allowedHosts?: string[];
  environmentConstraints?: EnvironmentConstraints;
  onBlock?: (info: { host: string; port: number | null; method: string; reason: string }) => void;
}

/** 归一化任意目标地址（含 `http://` / `https://` / `tls://` / `host:port`）为小写主机名 */
export function extractNormalizedHost(rawTarget: string): string {
  const cleaned = rawTarget
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
    .replace(/\/.*$/, "");
  if (!cleaned) return "";
  if (cleaned.startsWith("[")) {
    const end = cleaned.indexOf("]");
    return end > 1 ? cleaned.slice(1, end).toLowerCase() : "";
  }
  return cleaned.split(":")[0]?.toLowerCase() ?? "";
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
 * 阻断 Worker 内的 `git` 命令（如 `git sparse-checkout` / `git reset` / `git clean`）顺着 `runs/` 向上逃逸并改写宿主 Fruit 仓库 `.git`；
 * 同时把天花板设在 `challengeDir` 及以上，不影响 Worker 在自身目录或子目录内正常 `git init` / `git clone`。
 * 兼容 macOS `/var -> /private/var` 符号链接，同步写入解析后的真实路径。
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
 * - 始终注入 `GIT_CEILING_DIRECTORIES`（Layer 1 底线，无论是否离线），杜绝子进程 `git` 逃逸修改宿主仓库；
 * - 若启用了离线出网守卫代理（`cfg.offlineProxyPort`），强制将 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` 指向本机守卫端口，
 *   并将回环、当前题活跃靶机 IP 与 RFC1918 私网段写入 `NO_PROXY`，确保对私网靶机直连零改写、对公网外连确定性拦截。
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
      > & { forbiddenHosts?: string[] })
    | null
    | undefined,
): NodeJS.ProcessEnv {
  const clean = stripSensitiveEnv(baseEnv);
  if (cfg?.processTag) clean.FRUIT_PROCESS_TAG = cfg.processTag;
  const gitCeiling = buildGitCeilingDirectories(cfg?.challengeDir, cfg?.workerDir, clean.GIT_CEILING_DIRECTORIES);
  if (gitCeiling) {
    clean.GIT_CEILING_DIRECTORIES = gitCeiling;
  }
  if (!cfg?.offlineProxyPort) {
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
  // 当前题显式活跃靶机（含云端公网靶机域名，如 `*.env.ctf2.wetolink.com`）写入 NO_PROXY 直连，
  // 同时先校验非禁区/非元数据/非 Fake-IP，确保不把危险地址误放行。
  for (const rawTarget of cfg.allowedTargets ?? []) {
    const host = extractNormalizedHost(rawTarget);
    if (!host || forbiddenSet.has(host)) continue;
    const baseCheck = isForbiddenTarget(`http://${host.includes(":") ? `[${host}]` : host}:80/`, {
      proxyPort: 0,
      extraForbidden: cfg.forbiddenHosts,
      environmentConstraints: {
        ...cfg.environmentConstraints,
        blockPublicInternet: false,
      },
    });
    if (!baseCheck.forbidden) {
      noProxySet.add(host);
    }
  }
  for (const rawHost of cfg.allowedHosts ?? []) {
    const host = extractNormalizedHost(rawHost);
    if (host && !forbiddenSet.has(host)) noProxySet.add(host);
  }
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

function parseConnectAuthority(raw: string): { host: string; port: number } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("[")) {
    const m = /^\[([^\]]+)\]:(\d+)$/.exec(trimmed);
    if (!m) return null;
    return { host: m[1].toLowerCase(), port: Number(m[2]) };
  }
  const idx = trimmed.lastIndexOf(":");
  if (idx <= 0) return { host: trimmed.toLowerCase(), port: 443 };
  const port = Number(trimmed.slice(idx + 1));
  if (!Number.isFinite(port) || port <= 0 || port > 65535) return null;
  return { host: trimmed.slice(0, idx).toLowerCase(), port };
}

export class OfflineEgressProxy {
  private readonly opts: OfflineEgressProxyOptions;
  private readonly dynamicAllowedHosts = new Map<string, number>();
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
      ...(this.opts.allowedHosts?.length ? { allowedHosts: this.opts.allowedHosts } : {}),
      ...(offlineAllowedHosts.length ? { offlineAllowedHosts } : {}),
      environmentConstraints: {
        ...this.opts.environmentConstraints,
        blockPublicInternet: true,
      },
    };
  }

  /**
   * 校验目标主机与端口是否允许转发（含名称检查与 DNS 解析后二次 IP 校验，防公网 DNS 映射/重绑定绕过）：
   * - 对显式白名单内的云端靶机域名，DNS 解析后的真实 IP 豁免「禁止公网 IP」项，但仍强制复核 Layer 1 底线
   *   （元数据/Fake-IP/L0 代理端口）与 Layer 2 基础设施约束（默认网关/管理端口），阻断 DNS Rebinding；
   * - 对非白名单内网名（如 `.local`），DNS 解析后继续强制禁止解析到任意公网 IP。
   */
  private async validateDestination(host: string, port: number): Promise<{ allowed: boolean; reason?: string }> {
    const cleanHost = host.replace(/^\[|\]$/g, "").toLowerCase();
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

    // 若为非 IP 主机名，解析其真实 IP 再复核一次，防止外部解析指向公网、元数据 IP 或回环 L0 代理
    if (net.isIP(cleanHost) === 0 && !isLoopbackHost(cleanHost)) {
      const explicitAllowSet = new Set(this.getEffectiveOfflineAllowedHosts());
      const isExplicitAllowedHost = explicitAllowSet.has(cleanHost);
      const dnsIpCtx: ScopeCheckContext = isExplicitAllowedHost
        ? {
            proxyPort: ctx.proxyPort,
            benchmarkHost: ctx.benchmarkHost,
            environmentConstraints: {
              ...ctx.environmentConstraints,
              blockPublicInternet: false,
            },
          }
        : ctx;
      try {
        const resolved = await dns.lookup(cleanHost, { all: true });
        for (const rec of resolved) {
          const ipVerdict = isForbiddenTarget(
            `http://${rec.address.includes(":") ? `[${rec.address}]` : rec.address}:${port}/`,
            dnsIpCtx,
          );
          if (ipVerdict.forbidden) {
            return {
              allowed: false,
              reason: `Resolved IP (${rec.address}) for ${cleanHost} is forbidden: ${ipVerdict.reason ?? "offline policy"}`,
            };
          }
        }
      } catch {
        return { allowed: false, reason: `Offline DNS resolution failed for ${cleanHost}` };
      }
    }

    return { allowed: true };
  }

  async start(): Promise<number> {
    if (this.server) return this.port;

    this.server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    this.server.on("connect", (req, clientSocket, head) => {
      void this.handleConnect(req, clientSocket, head);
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
    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    let targetUrl: URL;
    try {
      const rawUrl = req.url ?? "";
      targetUrl = rawUrl.startsWith("http://") || rawUrl.startsWith("https://")
        ? new URL(rawUrl)
        : new URL(`http://${req.headers.host ?? ""}${rawUrl}`);
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("[Fruit OfflineGuard] Invalid proxy request URL\n");
      return;
    }

    const host = targetUrl.hostname;
    const port = targetUrl.port ? Number(targetUrl.port) : targetUrl.protocol === "https:" ? 443 : 80;
    const check = await this.validateDestination(host, port);
    if (!check.allowed) {
      const reason = check.reason ?? `Public internet access to ${host} is blocked`;
      this.opts.onBlock?.({ host, port, method: req.method ?? "GET", reason });
      res.writeHead(403, { "Content-Type": "text/plain", Connection: "close" });
      res.end(`[Fruit OfflineGuard] ${reason}\n`);
      return;
    }

    const headers = { ...req.headers };
    delete headers["proxy-connection"];
    delete headers["proxy-authorization"];

    const upstream = http.request(
      {
        hostname: host,
        port,
        method: req.method,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        headers,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    upstream.setTimeout(30_000, () => {
      upstream.destroy(new Error("Upstream timeout"));
    });
    upstream.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain" });
      }
      res.end(`[Fruit OfflineGuard] Upstream error: ${err.message}\n`);
    });
    req.pipe(upstream);
  }

  private async handleConnect(
    req: http.IncomingMessage,
    clientSocket: Duplex,
    head: Buffer,
  ): Promise<void> {
    const parsed = parseConnectAuthority(req.url ?? "");
    if (!parsed) {
      clientSocket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      return;
    }

    const check = await this.validateDestination(parsed.host, parsed.port);
    if (!check.allowed) {
      const reason = check.reason ?? `Public internet access to ${parsed.host} is blocked`;
      this.opts.onBlock?.({ host: parsed.host, port: parsed.port, method: "CONNECT", reason });
      const body = `[Fruit OfflineGuard] ${reason}\n`;
      clientSocket.end(
        `HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
      return;
    }

    const upstream = net.connect(parsed.port, parsed.host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => {
      if (!clientSocket.destroyed) {
        clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      }
    });
    clientSocket.on("error", () => {
      upstream.destroy();
    });
  }
}
