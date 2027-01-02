/**
 * L0 控制面托管的极简 HTTP OOB 回调接收器（零第三方依赖、纯 Node 22 原生 `node:http`）：
 * - 解决 Worker 在 `bwrap --unshare-pid --die-with-parent` 下自启后台 HTTP 监听被内核回收、端口冲突、
 *   以及反复手写 `http.server` / `sleep` 轮询触发停滞守卫的问题；
 * - 生命周期严格绑定单题 `runTaskSession()`：随题启动、随 `finally` 关闭，并调用 `.unref()` 绝不阻塞退出；
 * - 三项开箱即用能力（零新增 LLM Tool Schema、零 Prefix Cache 破坏）：
 *   1. 全路径自动落盘：任意打到该端口的 HTTP 请求自动追加至 `artifacts/oob.jsonl`（所有队友只读共享）；
 *   2. 静态文件托管：Worker 写入自身工作区 `./oob/<file>` 后，可通过 `/f/<file>` 或 `/f/<workerId>/<file>` 直接对外提供（严格符号链接逃逸校验）；
 *   3. 302 跳转路由：`/_r?to=<url>` 自动记账并返回 `302 Found`，覆盖 SSRF 跳转场景。
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { OobEndpointAsset, PreflightResult } from "./types.js";

export interface OobHitRecord {
  seq: number;
  ts: number;
  remote: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
  served_file?: string;
  redirect_to?: string;
}

export interface ManagedOobServerOptions {
  challengeDir: string;
  /** 对外通告给靶机回调的本机可达 IP（如 VPN utun / Docker 网桥 IP） */
  advertiseIp: string;
  /** 实际监听地址，默认 `0.0.0.0` 以同时兼容容器网段与本机自测 */
  bindHost?: string;
  /** 监听端口，默认 `0` 由内核分配随机高位端口，彻底消除并发端口冲突 */
  port?: number;
  /** 回调日志落盘路径，默认 `<challengeDir>/artifacts/oob.jsonl` */
  logPath?: string;
  maxBodyBytes?: number;
  maxLogBytes?: number;
  maxServeBytes?: number;
  onHit?: (record: OobHitRecord) => void;
}

const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_MAX_LOG_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_SERVE_BYTES = 1024 * 1024;
const SAFE_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;
const ALLOWED_REDIRECT_SCHEME_RE = /^(?:https?|gopher|file|ftp|dict):\/\//i;

const MIME_BY_EXT: Record<string, string> = {
  ".dtd": "application/xml; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

function inferContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? "text/plain; charset=utf-8";
}

function normalizeRemoteIp(raw: string | undefined): string {
  if (!raw) return "";
  return raw.startsWith("::ffff:") ? raw.slice(7) : raw;
}

/**
 * 在单个 Worker 的 `oob/` 目录内安全解析相对路径：
 * 严禁路径穿越、隐藏文件及符号链接逃逸出 `oob/` 边界。
 */
function resolveFileInsideOobDir(oobDir: string, relSegments: string[]): { realPath: string; mtimeMs: number; size: number } | null {
  if (relSegments.length === 0) return null;
  for (const seg of relSegments) {
    if (!seg || seg === "." || seg === ".." || seg.startsWith(".") || seg.includes("\0") || seg.includes("\\") || seg.includes("/")) {
      return null;
    }
  }
  if (!fs.existsSync(oobDir)) return null;
  let realOobDir: string;
  try {
    realOobDir = fs.realpathSync(oobDir);
  } catch {
    return null;
  }
  const candidate = path.join(realOobDir, ...relSegments);
  let realFile: string;
  try {
    realFile = fs.realpathSync(candidate);
  } catch {
    return null;
  }
  if (!realFile.startsWith(`${realOobDir}${path.sep}`)) return null;
  try {
    const st = fs.statSync(realFile);
    if (!st.isFile()) return null;
    return { realPath: realFile, mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

export class ManagedOobServer {
  private readonly challengeDir: string;
  private readonly advertiseIp: string;
  private readonly bindHost: string;
  private readonly requestedPort: number;
  private readonly logPath: string;
  private readonly maxBodyBytes: number;
  private readonly maxLogBytes: number;
  private readonly maxServeBytes: number;
  private readonly onHit?: (record: OobHitRecord) => void;

  private server: http.Server | null = null;
  private boundPort = 0;
  private hitSeq = 0;
  private logBytesWritten = 0;
  private logCapped = false;
  private closed = false;

  constructor(opts: ManagedOobServerOptions) {
    this.challengeDir = path.resolve(opts.challengeDir);
    this.advertiseIp = opts.advertiseIp;
    this.bindHost = opts.bindHost ?? "0.0.0.0";
    this.requestedPort = opts.port ?? 0;
    this.logPath = path.resolve(opts.logPath ?? path.join(this.challengeDir, "artifacts", "oob.jsonl"));
    this.maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.maxLogBytes = opts.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;
    this.maxServeBytes = opts.maxServeBytes ?? DEFAULT_MAX_SERVE_BYTES;
    this.onHit = opts.onHit;
  }

  async start(): Promise<{ url: string; port: number; logPath: string }> {
    if (this.server) {
      return { url: this.getUrl(), port: this.boundPort, logPath: this.logPath };
    }
    fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
    // 启动时预创建空日志，确保 Worker 首次 `read ../../artifacts/oob.jsonl` 不会因 ENOENT 报错
    if (!fs.existsSync(this.logPath)) {
      fs.writeFileSync(this.logPath, "", "utf-8");
    } else {
      try {
        this.logBytesWritten = fs.statSync(this.logPath).size;
      } catch {
        this.logBytesWritten = 0;
      }
    }

    const srv = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    // 防止慢连接或异常对端占住句柄
    srv.requestTimeout = 15_000;
    srv.headersTimeout = 10_000;
    srv.keepAliveTimeout = 5_000;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        srv.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        srv.removeListener("error", onError);
        const addr = srv.address() as AddressInfo | null;
        this.boundPort = addr?.port ?? this.requestedPort;
        srv.unref();
        resolve();
      };
      srv.once("error", onError);
      srv.once("listening", onListening);
      srv.listen(this.requestedPort, this.bindHost);
    });

    this.server = srv;
    return { url: this.getUrl(), port: this.boundPort, logPath: this.logPath };
  }

  getPort(): number {
    return this.boundPort;
  }

  getUrl(): string {
    const host = this.advertiseIp.includes(":") ? `[${this.advertiseIp}]` : this.advertiseIp;
    return `http://${host}:${this.boundPort}/`;
  }

  getHitCount(): number {
    return this.hitSeq;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const srv = this.server;
    this.server = null;
    if (!srv) return;
    // 主动断开残留 keep-alive 连接，确保单题收尾阶段毫秒级释放端口
    try {
      srv.closeAllConnections?.();
    } catch {
      // Ignore
    }
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  private resolveServedFile(pathname: string): { realPath: string; relLabel: string } | null {
    if (!pathname.startsWith("/f/")) return null;
    const rawTail = pathname.slice(3);
    if (!rawTail) return null;
    const rawParts = rawTail.split("/").filter(Boolean);
    if (rawParts.length === 0) return null;
    const decoded: string[] = [];
    for (const part of rawParts) {
      try {
        decoded.push(decodeURIComponent(part));
      } catch {
        return null;
      }
    }

    const workersRoot = path.join(this.challengeDir, "workers");
    if (!fs.existsSync(workersRoot)) return null;

    // 1. 优先支持显式指定队友目录：`/f/<workerId>/<file...>`
    if (decoded.length >= 2 && SAFE_SEGMENT_RE.test(decoded[0])) {
      const explicitDir = path.join(workersRoot, decoded[0], "oob");
      const hit = resolveFileInsideOobDir(explicitDir, decoded.slice(1));
      if (hit && hit.size <= this.maxServeBytes) {
        return { realPath: hit.realPath, relLabel: `workers/${decoded[0]}/oob/${decoded.slice(1).join("/")}` };
      }
    }

    // 2. 极简短路径：`/f/<file...>` 自动扫描各 Worker 的 `oob/` 目录，同名文件取最新修改者
    let best: { realPath: string; relLabel: string; mtimeMs: number } | null = null;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(workersRoot, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !SAFE_SEGMENT_RE.test(entry.name)) continue;
      const oobDir = path.join(workersRoot, entry.name, "oob");
      const hit = resolveFileInsideOobDir(oobDir, decoded);
      if (!hit || hit.size > this.maxServeBytes) continue;
      if (!best || hit.mtimeMs > best.mtimeMs) {
        best = {
          realPath: hit.realPath,
          relLabel: `workers/${entry.name}/oob/${decoded.join("/")}`,
          mtimeMs: hit.mtimeMs,
        };
      }
    }
    return best ? { realPath: best.realPath, relLabel: best.relLabel } : null;
  }

  private appendRecord(record: OobHitRecord): void {
    if (this.logCapped) return;
    const line = `${JSON.stringify(record)}\n`;
    const byteLen = Buffer.byteLength(line, "utf-8");
    if (this.logBytesWritten + byteLen > this.maxLogBytes) {
      this.logCapped = true;
      return;
    }
    try {
      fs.appendFileSync(this.logPath, line, "utf-8");
      this.logBytesWritten += byteLen;
    } catch {
      // 日志写入失败绝不影响回调响应或主进程稳定
    }
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const rawUrl = req.url ?? "/";
    const method = (req.method ?? "GET").toUpperCase();
    const body = await this.readBoundedBody(req);

    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
    }

    let parsedUrl: URL | null = null;
    try {
      parsedUrl = new URL(rawUrl, "http://oob.local");
    } catch {
      parsedUrl = null;
    }
    const pathname = parsedUrl?.pathname ?? rawUrl.split("?")[0] ?? "/";

    let redirectTo: string | undefined;
    let served: { realPath: string; relLabel: string } | null = null;
    if (pathname === "/_r" && parsedUrl) {
      const target = parsedUrl.searchParams.get("to") ?? "";
      if (target && !/[\r\n]/.test(target) && ALLOWED_REDIRECT_SCHEME_RE.test(target)) {
        redirectTo = target;
      }
    } else if (pathname.startsWith("/f/")) {
      served = this.resolveServedFile(pathname);
    }

    this.hitSeq += 1;
    const record: OobHitRecord = {
      seq: this.hitSeq,
      ts: Date.now(),
      remote: normalizeRemoteIp(req.socket?.remoteAddress),
      method,
      path: rawUrl,
      headers,
      body,
      ...(served ? { served_file: served.relLabel } : {}),
      ...(redirectTo ? { redirect_to: redirectTo } : {}),
    };
    this.appendRecord(record);
    try {
      this.onHit?.(record);
    } catch {
      // Ignore observer callback error
    }

    if (redirectTo) {
      res.writeHead(302, { Location: redirectTo, "Cache-Control": "no-store" });
      res.end();
      return;
    }

    if (pathname.startsWith("/f/")) {
      if (!served) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end(method === "HEAD" ? undefined : "not found\n");
        return;
      }
      try {
        const data = fs.readFileSync(served.realPath);
        res.writeHead(200, {
          "Content-Type": inferContentType(served.realPath),
          "Content-Length": String(data.byteLength),
          "Cache-Control": "no-store",
        });
        res.end(method === "HEAD" ? undefined : data);
        return;
      } catch {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(method === "HEAD" ? undefined : "read error\n");
        return;
      }
    }

    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    res.end(method === "HEAD" ? undefined : "ok\n");
  }

  private readBoundedBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve(Buffer.concat(chunks).toString("utf-8"));
      };
      req.on("data", (chunk: Buffer) => {
        if (total >= this.maxBodyBytes) return;
        const remain = this.maxBodyBytes - total;
        const slice = chunk.byteLength > remain ? chunk.subarray(0, remain) : chunk;
        chunks.push(slice);
        total += slice.byteLength;
      });
      req.on("end", finish);
      req.on("error", finish);
      req.on("aborted", finish);
    });
  }
}

export function formatOobBriefingLine(url: string): string {
  return `OOB Callback: ${url} (always-on; hits -> ../../artifacts/oob.jsonl; serve ./oob/<file> -> /f/<file>; 302 -> /_r?to=<url>)`;
}

/**
 * 为单题会话启动 Fail-Open 托管 OOB 回调接收器，并将地址同步写入 `assets.json` 与 `preflight.briefing`。
 * 端口绑定失败时静默降级为 `null`，绝不阻断主流程。
 */
export async function startManagedOobForSession(opts: {
  challengeDir: string;
  artifactsDir: string;
  preflight: PreflightResult;
  epoch: number;
  setOobEndpoint: (endpoint: OobEndpointAsset) => void;
  onHit?: (record: OobHitRecord) => void;
}): Promise<ManagedOobServer | null> {
  const ip = opts.preflight.callbackIp?.trim();
  if (!ip || opts.preflight.ready === false) return null;
  const server = new ManagedOobServer({
    challengeDir: opts.challengeDir,
    advertiseIp: ip,
    logPath: path.join(opts.artifactsDir, "oob.jsonl"),
    onHit: opts.onHit,
  });
  try {
    const started = await server.start();
    opts.setOobEndpoint({
      url: started.url,
      log_path: "artifacts/oob.jsonl",
      serve_dir: "oob",
      epoch: opts.epoch,
    });
    const line = formatOobBriefingLine(started.url);
    opts.preflight.briefing = opts.preflight.briefing ? `${opts.preflight.briefing}\n${line}` : line;
    const preflightLog = path.join(opts.artifactsDir, "preflight.log");
    try {
      if (fs.existsSync(preflightLog)) {
        fs.appendFileSync(preflightLog, `\n${line}\n`, "utf-8");
      }
    } catch {
      // Ignore preflight log append failure
    }
    return server;
  } catch {
    await server.close().catch(() => {});
    return null;
  }
}
