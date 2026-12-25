/**
 * Fruit Studio 伴生 HTTP + SSE 服务端（Node 22 原生实现，零外部框架依赖）：
 * - 默认仅绑定 127.0.0.1:4318，严守本地安全边界；
 * - 严格只读挂载 Fruit 的 `runs/` 目录，通过 `fs.watch` + SSE 将实时进展推送至浏览器；
 * - 生产构建后同时静态托管 `dist/` 前端产物，实现单进程 `npm start` 即开即用。
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertSafeSubpath,
  buildDashboardData,
  buildGlobalAssets,
  buildRunDiff,
  buildRunTriage,
  generateRunMarkdownReport,
  getRunDetail,
  getTargetDetail,
  listRuns,
  readRunEvents,
  readSystemConfig,
  readTargetFilePreview,
} from "./reader.js";
import { SubprocessLauncher } from "./launcher.js";
import type { LauncherRunRequest } from "../shared/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STUDIO_ROOT = fs.existsSync(path.resolve(__dirname, "../package.json"))
  ? path.resolve(__dirname, "..")
  : path.resolve(__dirname, "../..");

function resolveRunsDir(): string {
  const argv = process.argv.slice(2);
  const idx = argv.indexOf("--runs-dir");
  if (idx >= 0 && argv[idx + 1]) return path.resolve(argv[idx + 1]);
  if (process.env.FRUIT_RUNS_DIR) return path.resolve(process.env.FRUIT_RUNS_DIR);

  const candidates = [
    path.resolve(STUDIO_ROOT, "../runs"),
    path.resolve(STUDIO_ROOT, "../txbench/runs"),
    path.resolve(STUDIO_ROOT, "../Fruit/runs"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}

const RUNS_DIR = resolveRunsDir();
const FRUIT_ROOT = path.resolve(RUNS_DIR, "..");
const launcher = new SubprocessLauncher(FRUIT_ROOT);
const PORT = Number(process.env.STUDIO_PORT ?? 4318);
const HOST = process.env.STUDIO_HOST ?? "127.0.0.1";
const DIST_DIR = path.join(STUDIO_ROOT, "dist");

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(body);
}

function handleRunSse(req: http.IncomingMessage, res: http.ServerResponse, runId: string): void {
  let runDir: string;
  try {
    runDir = assertSafeSubpath(RUNS_DIR, runId);
    if (!fs.existsSync(runDir)) {
      sendJson(res, 404, { error: "Run directory not found" });
      return;
    }
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid runId" });
    return;
  }

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
  });
  res.write(`event: connected\ndata: ${JSON.stringify({ runId, ts: Date.now() })}\n\n`);

  const eventsFile = path.join(runDir, "events.jsonl");
  let lastEventsSize = fs.existsSync(eventsFile) ? fs.statSync(eventsFile).size : 0;
  let debounceTimer: NodeJS.Timeout | null = null;

  const pushRefresh = () => {
    try {
      if (fs.existsSync(eventsFile)) {
        const curSize = fs.statSync(eventsFile).size;
        if (curSize > lastEventsSize) {
          const fd = fs.openSync(eventsFile, "r");
          try {
            const len = Math.min(curSize - lastEventsSize, 64 * 1024);
            const buf = Buffer.allocUnsafe(len);
            fs.readSync(fd, buf, 0, len, lastEventsSize);
            lastEventsSize = curSize;
            for (const line of buf.toString("utf-8").split("\n")) {
              if (!line.trim()) continue;
              res.write(`event: run_event\ndata: ${line}\n\n`);
            }
          } finally {
            fs.closeSync(fd);
          }
        }
      }
      res.write(`event: refresh\ndata: ${JSON.stringify({ runId, ts: Date.now() })}\n\n`);
    } catch {
      // Ignore transient watch errors
    }
  };

  let watcher: fs.FSWatcher | null = null;
  try {
    watcher = fs.watch(runDir, { recursive: true }, () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(pushRefresh, 450);
    });
  } catch {
    // Fallback to periodic poll if recursive watch unsupported
  }

  const pollTimer = setInterval(() => {
    res.write(`: keepalive ${Date.now()}\n\n`);
    if (!watcher) pushRefresh();
  }, 15_000);
  pollTimer.unref();

  req.on("close", () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    clearInterval(pollTimer);
    watcher?.close();
  });
}

function serveStaticDist(urlPath: string, res: http.ServerResponse): boolean {
  if (!fs.existsSync(DIST_DIR)) return false;
  const clean = urlPath === "/" ? "/index.html" : urlPath;
  const candidate = path.resolve(DIST_DIR, `.${clean}`);
  if (!candidate.startsWith(DIST_DIR)) return false;

  const target =
    fs.existsSync(candidate) && fs.statSync(candidate).isFile()
      ? candidate
      : path.join(DIST_DIR, "index.html");
  if (!fs.existsSync(target)) return false;

  const ext = path.extname(target).toLowerCase();
  res.writeHead(200, { "content-type": MIME_BY_EXT[ext] ?? "application/octet-stream" });
  fs.createReadStream(target).pipe(res);
  return true;
}

function readJsonBody<T>(req: http.IncomingMessage, maxBytes = 64 * 1024): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf-8").trim();
        resolve((raw ? JSON.parse(raw) : {}) as T);
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);
  const pathname = url.pathname;

  // 严格边界：仅 /api/launcher/* 允许本地 POST，所有 runs/ 数据面端点保持纯只读 GET
  const isLauncherPost = req.method === "POST" && pathname.startsWith("/api/launcher/");
  if (req.method !== "GET" && req.method !== "HEAD" && !isLauncherPost) {
    sendJson(res, 405, { error: "Read-only sidecar API: only GET is supported on data routes" });
    return;
  }

  try {
    if (pathname === "/api/launcher/jobs" && req.method === "GET") {
      sendJson(res, 200, {
        jobs: launcher.listJobs(),
        envHints: launcher.getEnvHints(),
      });
      return;
    }

    const launcherJobMatch = /^\/api\/launcher\/jobs\/([^/]+)$/.exec(pathname);
    if (launcherJobMatch && req.method === "GET") {
      const job = launcher.getJob(decodeURIComponent(launcherJobMatch[1]));
      if (!job) {
        sendJson(res, 404, { error: "Launcher job not found" });
        return;
      }
      sendJson(res, 200, job);
      return;
    }

    if (pathname === "/api/launcher/run" && req.method === "POST") {
      const body = await readJsonBody<LauncherRunRequest>(req);
      const job = launcher.startJob(body);
      sendJson(res, 201, job);
      return;
    }

    const launcherStopMatch = /^\/api\/launcher\/jobs\/([^/]+)\/stop$/.exec(pathname);
    if (launcherStopMatch && req.method === "POST") {
      const job = launcher.stopJob(decodeURIComponent(launcherStopMatch[1]));
      sendJson(res, 200, job);
      return;
    }

    if (pathname === "/api/health") {
      sendJson(res, 200, {
        ok: true,
        runsDir: RUNS_DIR,
        runsDirExists: fs.existsSync(RUNS_DIR),
        fruitRoot: path.resolve(RUNS_DIR, ".."),
        serverTime: new Date().toISOString(),
        version: "0.2.0",
      });
      return;
    }

    if (pathname === "/api/dashboard") {
      const runFilter = url.searchParams.get("runId") || undefined;
      sendJson(res, 200, buildDashboardData(RUNS_DIR, runFilter));
      return;
    }

    if (pathname === "/api/assets") {
      const runFilter = url.searchParams.get("runId") || undefined;
      sendJson(res, 200, buildGlobalAssets(RUNS_DIR, runFilter));
      return;
    }

    if (pathname === "/api/system") {
      sendJson(res, 200, readSystemConfig(RUNS_DIR));
      return;
    }

    if (pathname === "/api/runs") {
      sendJson(res, 200, { runsDir: RUNS_DIR, runs: listRuns(RUNS_DIR) });
      return;
    }

    if (pathname === "/api/diff") {
      const base = url.searchParams.get("base") ?? "";
      const head = url.searchParams.get("head") ?? "";
      if (!base || !head) {
        sendJson(res, 400, { error: "Missing ?base= or ?head= query parameter" });
        return;
      }
      sendJson(res, 200, buildRunDiff(RUNS_DIR, base, head));
      return;
    }

    const triageMatch = /^\/api\/runs\/([^/]+)\/triage$/.exec(pathname);
    if (triageMatch) {
      const runId = decodeURIComponent(triageMatch[1]);
      sendJson(res, 200, buildRunTriage(RUNS_DIR, runId));
      return;
    }

    const streamMatch = /^\/api\/runs\/([^/]+)\/stream$/.exec(pathname);
    if (streamMatch) {
      handleRunSse(req, res, decodeURIComponent(streamMatch[1]));
      return;
    }

    const reportMatch = /^\/api\/runs\/([^/]+)\/report$/.exec(pathname);
    if (reportMatch) {
      const runId = decodeURIComponent(reportMatch[1]);
      const md = generateRunMarkdownReport(RUNS_DIR, runId);
      res.writeHead(200, {
        "content-type": "text/markdown; charset=utf-8",
        "content-disposition": `attachment; filename="fruit-report-${runId.replace(/[^a-zA-Z0-9._-]/g, "_")}.md"`,
      });
      res.end(md);
      return;
    }

    const eventsMatch = /^\/api\/runs\/([^/]+)\/events$/.exec(pathname);
    if (eventsMatch) {
      const runId = decodeURIComponent(eventsMatch[1]);
      const runDir = assertSafeSubpath(RUNS_DIR, runId);
      const limit = Math.min(500, Math.max(10, Number(url.searchParams.get("limit") ?? 200)));
      sendJson(res, 200, { events: readRunEvents(runDir, limit) });
      return;
    }

    const fileMatch = /^\/api\/runs\/([^/]+)\/targets\/([^/]+)\/file$/.exec(pathname);
    if (fileMatch) {
      const runId = decodeURIComponent(fileMatch[1]);
      const code = decodeURIComponent(fileMatch[2]);
      const filePath = url.searchParams.get("path") ?? "";
      if (!filePath) {
        sendJson(res, 400, { error: "Missing ?path= query parameter" });
        return;
      }
      sendJson(res, 200, readTargetFilePreview(RUNS_DIR, runId, code, filePath));
      return;
    }

    const targetMatch = /^\/api\/runs\/([^/]+)\/targets\/([^/]+)$/.exec(pathname);
    if (targetMatch) {
      const runId = decodeURIComponent(targetMatch[1]);
      const code = decodeURIComponent(targetMatch[2]);
      sendJson(res, 200, getTargetDetail(RUNS_DIR, runId, code));
      return;
    }

    const runMatch = /^\/api\/runs\/([^/]+)$/.exec(pathname);
    if (runMatch) {
      const runId = decodeURIComponent(runMatch[1]);
      sendJson(res, 200, getRunDetail(RUNS_DIR, runId));
      return;
    }

    if (!pathname.startsWith("/api/")) {
      if (serveStaticDist(pathname, res)) return;
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("Fruit Studio API running. Start Vite dev server (`npm run dev`) or build dist (`npm run build`).\n");
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const status = /not found/i.test(msg) ? 404 : /blocked|invalid/i.test(msg) ? 400 : 500;
    sendJson(res, status, { error: msg });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[Fruit Studio] Sidecar server listening on http://${HOST}:${PORT}`);
  console.log(`[Fruit Studio] Read-only runs directory: ${RUNS_DIR}`);
});
