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
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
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
  environmentConstraints?: EnvironmentConstraints;
  onBlock?: (info: { host: string; port: number | null; method: string; reason: string }) => void;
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
 * 为 Worker 的 `bash` 与 `pty` 子进程构造洁净室环境变量：
 * - 物理剥离所有平台 Token 与 LLM API Key；
 * - 若启用了离线出网守卫代理（`cfg.offlineProxyPort`），强制将 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` 指向本机守卫端口，
 *   并将回环、当前题活跃靶机 IP 与 RFC1918 私网段写入 `NO_PROXY`，确保对私网靶机直连零改写、对公网外连确定性拦截。
 */
export function buildWorkerCommandEnv(
  baseEnv: NodeJS.ProcessEnv,
  cfg: Pick<WorkerConfigFile, "allowedTargets" | "allowedHosts" | "offlineProxyPort" | "environmentConstraints"> | null | undefined,
): NodeJS.ProcessEnv {
  const clean = stripSensitiveEnv(baseEnv);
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
  for (const rawTarget of cfg.allowedTargets ?? []) {
    const host = rawTarget
      .trim()
      .replace(/^[a-z]+:\/\//i, "")
      .replace(/\/.*$/, "")
      .replace(/^\[|\]$/g, "")
      .split(":")[0]
      ?.toLowerCase();
    if (host && isInternalOrPrivateHost(host, cfg.allowedHosts)) {
      noProxySet.add(host);
    }
  }
  for (const host of cfg.allowedHosts ?? []) {
    const norm = host.trim().toLowerCase();
    if (norm) noProxySet.add(norm);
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
  private server: http.Server | null = null;
  private port = 0;

  constructor(opts: OfflineEgressProxyOptions) {
    this.opts = opts;
  }

  getPort(): number {
    return this.port;
  }

  private scopeContext(): ScopeCheckContext {
    return {
      proxyPort: this.opts.llmProxyPort,
      benchmarkHost: this.opts.benchmarkHost,
      environmentConstraints: {
        ...this.opts.environmentConstraints,
        blockPublicInternet: true,
      },
    };
  }

  /**
   * 校验目标主机与端口是否允许转发（含名称检查与 DNS 解析后二次 IP 校验，防公网 DNS 映射绕过）。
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

    // 若为非 IP 主机名（如单段内网名或 .local），解析其真实 IP 再复核一次，防止外部解析指向公网或元数据 IP
    if (net.isIP(cleanHost) === 0 && !isLoopbackHost(cleanHost)) {
      try {
        const resolved = await dns.lookup(cleanHost, { all: true });
        for (const rec of resolved) {
          const ipVerdict = isForbiddenTarget(
            `http://${rec.address.includes(":") ? `[${rec.address}]` : rec.address}:${port}/`,
            ctx,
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
