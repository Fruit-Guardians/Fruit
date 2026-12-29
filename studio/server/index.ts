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
import { StudioChatService } from "./chat_bridge.js";
import {
  assertSafeStudioBindHost,
  validateLauncherControlRequest,
  validateStudioDataRequest,
} from "./security.js";
import { WorkspaceDb } from "./workspace_db.js";
import { ProjectConflict } from './projects.js';
import { taskRevision } from './mission_events.js';
import type { ProjectInfo,ProjectChange } from '../shared/projects.js';
import type { FindingReviewStatus, LauncherRunRequest } from "../shared/types.js";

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
const STUDIO_DB_PATH =
  process.env.STUDIO_DB_PATH?.trim() || path.join(FRUIT_ROOT, ".studio", "workspace.db");
const workspaceDb = new WorkspaceDb(STUDIO_DB_PATH);
const chatService = new StudioChatService({
  db: workspaceDb,
  runsDir: RUNS_DIR,
  fruitRoot: FRUIT_ROOT,
});
const launcher = new SubprocessLauncher(FRUIT_ROOT);
const PORT = Number(process.env.STUDIO_PORT ?? 4318);
const HOST = process.env.STUDIO_HOST ?? "127.0.0.1";
const STUDIO_AUTH_TOKEN = process.env.STUDIO_AUTH_TOKEN?.trim() || undefined;
const DIST_DIR = path.join(STUDIO_ROOT, "dist");

// 启动前强校验绑定地址：默认仅允许回环监听，防止无鉴权暴露 L2 进程启动器
assertSafeStudioBindHost(HOST, {
  allowRemote: process.env.STUDIO_ALLOW_REMOTE,
  authToken: STUDIO_AUTH_TOKEN,
});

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
  let debounceTimer: NodeJS.Timeout | undefined;

  const pushRefresh = () => {
    try {
      if (fs.existsSync(eventsFile)) {
        const curSize = fs.statSync(eventsFile).size;
        if (curSize > lastEventsSize) {
          const fd = fs.openSync(eventsFile, "r");
          try {
            const len = Math.min(curSize - lastEventsSize, 64 * 1024);
            const buf = Buffer.allocUnsafe(len);
            const bytesRead=fs.readSync(fd, buf, 0, len, lastEventsSize);
            lastEventsSize = curSize;
            for (const line of buf.toString("utf-8",0,bytesRead).split("\n")) {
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
      // 连续写日志时仍按固定窗口通知，避免不断延后刷新。
      if(debounceTimer)return;
      debounceTimer=setTimeout(()=>{debounceTimer=undefined;pushRefresh();},1000);
      debounceTimer.unref();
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
    clearTimeout(debounceTimer);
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

  // 严格边界：runs/ 数据面保持纯只读 GET；仅受控工作区元数据（SQLite）与受管启动器允许变更方法
  const isLauncherMutation = req.method === "POST" && pathname.startsWith("/api/launcher/");
  const isWorkspaceMutation =
    (req.method==='POST' && pathname==='/api/projects') ||
    (req.method==='PUT' && /^\/api\/projects\/[\da-f-]+$/.test(pathname)) ||
    (req.method === "PUT" && pathname === "/api/findings/review") ||
    (req.method === 'PUT' && /^\/api\/chat\/sessions\/[^/]+(?:\/messages\/[^/]+\/favorite)?$/.test(pathname)) ||
    (req.method === "POST" && (pathname === "/api/chat/sessions" || /^\/api\/chat\/sessions\/[^/]+\/messages$/.test(pathname))) ||
    (req.method === "DELETE" && /^\/api\/chat\/sessions\/[^/]+$/.test(pathname));

  if (req.method !== "GET" && req.method !== "HEAD" && !isLauncherMutation && !isWorkspaceMutation) {
    sendJson(res, 405, { error: "Read-only data plane: unsupported HTTP method on this route" });
    return;
  }

  if (
    isLauncherMutation ||
    isWorkspaceMutation ||
    (STUDIO_AUTH_TOKEN && pathname.startsWith("/api/launcher/"))
  ) {
    const verdict = validateLauncherControlRequest(req.headers, {
      bindHost: HOST,
      authToken: STUDIO_AUTH_TOKEN,
    });
    if (!verdict.allowed) {
      sendJson(res, verdict.status ?? 403, { error: verdict.reason ?? "Forbidden" });
      return;
    }
  } else if (pathname.startsWith("/api/")) {
    // 敏感评估数据面同样受 Host 防 DNS Rebinding 与可选全局 Bearer 令牌保护（只读不等于匿名暴露）
    const allowQueryToken = pathname.endsWith("/stream") || pathname.endsWith("/report");
    const verdict = validateStudioDataRequest(req.headers, url.searchParams.get("token"), {
      bindHost: HOST,
      authToken: STUDIO_AUTH_TOKEN,
      allowQueryToken,
    });
    if (!verdict.allowed) {
      sendJson(res, verdict.status ?? 403, { error: verdict.reason ?? "Forbidden" });
      return;
    }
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

    if (pathname === "/api/launcher/upload" && req.method === "POST") {
      // 将任务附件安全落盘至 .studio/uploads/<draftId>/（物理隔离在 runs/ 之外），供 Mission 只读挂载
      const body = await readJsonBody<{
        draftId?: string;
        fileName?: string;
        contentBase64?: string;
      }>(req, 12 * 1024 * 1024);
      const rawName = path.basename(String(body.fileName ?? "").trim()).replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, "_");
      if (!rawName || rawName === "." || rawName === "..") {
        sendJson(res, 400, { error: "无效的文件名" });
        return;
      }
      const b64 = String(body.contentBase64 ?? "");
      if (!b64) {
        sendJson(res, 400, { error: "文件内容为空" });
        return;
      }
      const buf = Buffer.from(b64, "base64");
      if (buf.length > 8 * 1024 * 1024) {
        sendJson(res, 413, { error: "单个附件不能超过 8 MB" });
        return;
      }
      const draftId =
        typeof body.draftId === "string" && /^[a-zA-Z0-9_-]{4,48}$/.test(body.draftId)
          ? body.draftId
          : `draft-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const uploadsRoot = path.resolve(FRUIT_ROOT, ".studio", "uploads");
      const draftDir = path.resolve(uploadsRoot, draftId);
      if (!draftDir.startsWith(uploadsRoot + path.sep)) {
        sendJson(res, 400, { error: "无效的附件批次标识" });
        return;
      }
      fs.mkdirSync(draftDir, { recursive: true });
      const destPath = path.join(draftDir, rawName);
      fs.writeFileSync(destPath, buf);
      sendJson(res, 201, {
        draftId,
        draftDir,
        name: rawName,
        path: destPath,
        size: buf.length,
      });
      return;
    }

    if (pathname === "/api/launcher/run" && req.method === "POST") {
      const body = await readJsonBody<LauncherRunRequest>(req);
      const job = launcher.startJob(body);
      workspaceDb.recordAudit({
        action: "launcher.start",
        resource: job.id,
        detail: { action: job.action, runId: job.runId ?? null, profile: job.profile ?? null },
      });
      sendJson(res, 201, job);
      return;
    }

    const launcherStopMatch = /^\/api\/launcher\/jobs\/([^/]+)\/stop$/.exec(pathname);
    if (launcherStopMatch && req.method === "POST") {
      const job = launcher.stopJob(decodeURIComponent(launcherStopMatch[1]));
      workspaceDb.recordAudit({
        action: "launcher.stop",
        resource: job.id,
        detail: { action: job.action },
      });
      sendJson(res, 200, job);
      return;
    }

    // ==================== Studio 2.0 工作区元数据（SQLite，绝不改写 runs/） ====================

    if (pathname === "/api/findings/reviews" && req.method === "GET") {
      const runFilter = url.searchParams.get("runId") || undefined;
      sendJson(res, 200, { reviews: workspaceDb.listFindingReviews(runFilter) });
      return;
    }

    if (pathname === "/api/findings/review" && req.method === "PUT") {
      const body = await readJsonBody<{
        findingId?: string;
        runId?: string;
        targetCode?: string;
        status?: FindingReviewStatus;
        note?: string;
        reviewer?: string;
      }>(req);
      const saved = workspaceDb.upsertFindingReview({
        findingId: String(body.findingId ?? ""),
        runId: String(body.runId ?? ""),
        targetCode: String(body.targetCode ?? ""),
        status: (body.status ?? "pending") as FindingReviewStatus,
        note: body.note,
        reviewer: body.reviewer,
      });
      sendJson(res, 200, saved);
      return;
    }

    if(pathname==='/api/projects' && req.method==='GET'){
      sendJson(res,200,workspaceDb.projects.list(url.searchParams.get('q')?.slice(0,200)));return;
    }
    if(pathname==='/api/projects' && req.method==='POST'){
      sendJson(res,201,workspaceDb.projects.create(await readJsonBody<ProjectInfo>(req)));return;
    }
    const projectMatch=/^\/api\/projects\/([\da-f-]+)$/.exec(pathname);
    if(projectMatch && req.method==='GET'){
      sendJson(res,200,workspaceDb.projects.detail(projectMatch[1]));return;
    }
    if(projectMatch && req.method==='PUT'){
      const payload=await readJsonBody<{revision:number;change:ProjectChange}>(req,384*1024);
      if(!payload?.change)throw new Error('Invalid project change');
      const {change,revision}=payload;
      // 项目只引用已识别的日常任务。原文件被移走后仍允许用户解除旧关联。
      if(change.kind==='link' && change.type==='mission' && !listRuns(RUNS_DIR).some(r=>r.runId===change.id && r.mode==='mission')){
        sendJson(res,404,{error:'找不到该任务，请刷新列表。'});return;
      }
      sendJson(res,200,workspaceDb.projects.change(projectMatch[1],revision,change));return;
    }
    if (pathname === "/api/chat/sessions" && req.method === "GET") {
      const runId = url.searchParams.get("runId") || undefined;
      const targetCode = url.searchParams.get("targetCode") || undefined;
      const limit = Number(url.searchParams.get('limit') ?? 100);
      const offset = Number(url.searchParams.get('offset') ?? 0);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) {
        sendJson(res,400,{error:'分页参数无效'});return;
      }
      const sessions = workspaceDb.listChatSessions({runId,targetCode, query:url.searchParams.get('q')?.slice(0,200),
        archived:url.searchParams.get('archived')==='1', favorites:url.searchParams.get('favorites')==='1',limit:limit+1,offset});
      sendJson(res,200,{sessions:sessions.slice(0,limit),hasMore:sessions.length>limit});
      return;
    }

    if (pathname === "/api/chat/sessions" && req.method === "POST") {
      const body = await readJsonBody<{
        title?: string;
        runId?: string;
        targetCode?: string;
      }>(req);
      const session = workspaceDb.createChatSession({
        title: body.title,
        runId: body.runId,
        targetCode: body.targetCode,
      });
      sendJson(res, 201, session);
      return;
    }

    const chatMsgMatch = /^\/api\/chat\/sessions\/([^/]+)\/messages$/.exec(pathname);
    if (chatMsgMatch && req.method === "POST") {
      const sessionId = decodeURIComponent(chatMsgMatch[1]);
      const body = await readJsonBody<{ question?: string; workspace?: boolean }>(req);
      const result = await chatService.askInSession(sessionId, String(body.question ?? ""), undefined, body.workspace === true);
      sendJson(res, 201, result);
      return;
    }

    const chatSessionMatch = /^\/api\/chat\/sessions\/([^/]+)$/.exec(pathname);
    if (chatSessionMatch && req.method==='PUT') {
      const patch=await readJsonBody<Record<string,unknown>>(req);
      if (!patch || !Object.keys(patch).length || Object.entries(patch).some(([key,v])=>
        key==='title'?typeof v!=='string'||!v.trim()||v.trim().length>120: !['archived','pinned'].includes(key)||typeof v!=='boolean')) {
        sendJson(res,400,{error:'会话设置无效'});return;
      }
      workspaceDb.updateChatSession(decodeURIComponent(chatSessionMatch[1]),patch);
      sendJson(res,200,{ok:true});return;
    }
    const favoriteMatch=/^\/api\/chat\/sessions\/([^/]+)\/messages\/([^/]+)\/favorite$/.exec(pathname);
    if (favoriteMatch && req.method==='PUT') {
      const body=await readJsonBody<{favorite:boolean}>(req);
      if (typeof body?.favorite!=='boolean') { sendJson(res,400,{error:'收藏状态无效'});return; }
      workspaceDb.setFavorite(decodeURIComponent(favoriteMatch[1]),decodeURIComponent(favoriteMatch[2]),body.favorite);
      sendJson(res,200,{ok:true});return;
    }
    if (chatSessionMatch && req.method === "GET") {
      const detail = workspaceDb.getChatSession(decodeURIComponent(chatSessionMatch[1]));
      if (!detail) {
        sendJson(res, 404, { error: "Chat session not found" });
        return;
      }
      sendJson(res, 200, detail);
      return;
    }
    if (chatSessionMatch && req.method === "DELETE") {
      const ok = workspaceDb.deleteChatSession(decodeURIComponent(chatSessionMatch[1]));
      if (!ok) {
        sendJson(res, 404, { error: "Chat session not found" });
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === "/api/audit" && req.method === "GET") {
      const limit = Number(url.searchParams.get("limit") ?? 100);
      sendJson(res, 200, { entries: workspaceDb.listAuditLogs(limit) });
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

    if(pathname==='/api/task-revision' && req.method==='GET'){
      sendJson(res,200,{revision:taskRevision(RUNS_DIR)});
      return;
    }
    if (pathname === "/api/dashboard") {
      const runFilter = url.searchParams.get("runId") || undefined;
      sendJson(res, 200, buildDashboardData(RUNS_DIR, runFilter, url.searchParams.get('mode') === 'benchmark'));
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
    const status = err instanceof ProjectConflict ? 409 : /not found/i.test(msg) ? 404 : /blocked|invalid/i.test(msg) ? 400 : 500;
    sendJson(res, status, { error: msg });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[Fruit Studio] Sidecar server listening on http://${HOST}:${PORT}`);
  console.log(`[Fruit Studio] Read-only runs directory: ${RUNS_DIR}`);
});
