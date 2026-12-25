/**
 * Fruit Studio 物理隔离外置任务启动器（Subprocess Launcher）：
 * - 严格遵守零内核耦合约束：绝不 import 任何 `src/*` 源码，仅以 `child_process.spawn(..., { shell: false })`
 *   拉起独立的 Fruit CLI 进程（`run` / `doctor` / `clean`）；
 * - 严格遵守物理密钥洁净室不变量：表单输入的 `token` 仅注入子进程内存环境变量 `BENCHMARK_TOKEN`，
 *   绝不写入命令行参数、绝不落盘、绝不回传给浏览器，且对子进程 stdout/stderr 做实时密钥脱敏；
 * - 维护最近 15 个受管进程与环形日志缓冲，支持优雅 `SIGTERM` 停止并在 Studio 退出时回收子进程。
 */
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  LauncherAction,
  LauncherEnvHints,
  LauncherJobDetail,
  LauncherJobSummary,
  LauncherRunRequest,
} from "../shared/types.js";

const VALID_PROFILES = new Set(["eco", "balanced", "max", "debug"]);
const SAFE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const SAFE_ONLY_RE = /^[a-zA-Z0-9._,-]{1,256}$/;
const MAX_JOBS = 15;
const MAX_LOG_LINES = 800;

interface ManagedJob {
  summary: LauncherJobSummary;
  logs: Array<{ ts: number; stream: "stdout" | "stderr" | "system"; text: string }>;
  proc: ChildProcess | null;
  secretsToRedact: string[];
}

function parseDotEnvLight(envPath: string): Record<string, string> {
  if (!fs.existsSync(envPath)) return {};
  const out: Record<string, string> = {};
  try {
    const raw = fs.readFileSync(envPath, "utf-8");
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (key) out[key] = val;
    }
  } catch {
    return {};
  }
  return out;
}

function redactLine(line: string, dynamicSecrets: string[]): string {
  let out = line
    .replace(/\b(sk-[a-zA-Z0-9_-]{8,})\b/g, "sk-***REDACTED***")
    .replace(/(BENCHMARK_TOKEN|API_KEY[A-Z0-9_]*)\s*[:=]\s*\S+/gi, "$1=***REDACTED***");
  for (const s of dynamicSecrets) {
    if (s && s.length >= 8) {
      out = out.split(s).join("***REDACTED***");
    }
  }
  return out;
}

export class SubprocessLauncher {
  private readonly fruitRoot: string;
  private readonly jobs = new Map<string, ManagedJob>();
  private readonly order: string[] = [];

  constructor(fruitRoot: string) {
    this.fruitRoot = fruitRoot;
    const cleanup = () => {
      for (const job of this.jobs.values()) {
        if (job.proc && job.summary.status === "running") {
          try {
            job.proc.kill("SIGTERM");
          } catch {
            // Ignore cleanup errors
          }
        }
      }
    };
    process.once("SIGINT", cleanup);
    process.once("SIGTERM", cleanup);
  }

  /**
   * 仅返回环境配置是否就绪的布尔提示（绝不泄漏任何真实密钥值）。
   */
  getEnvHints(): LauncherEnvHints {
    const envPath = path.join(this.fruitRoot, ".env");
    const hasEnvFile = fs.existsSync(envPath);
    const fileEnv = parseDotEnvLight(envPath);
    const readVar = (k: string) => process.env[k] || fileEnv[k] || "";

    const baseUrl = readVar("BENCHMARK_BASE_URL");
    const llmModel = readVar("DEEPSEEK_MODEL");
    return {
      hasEnvFile,
      hasBenchmarkToken: Boolean(readVar("BENCHMARK_TOKEN")),
      hasBenchmarkBaseUrl: Boolean(baseUrl),
      benchmarkBaseUrl: baseUrl || undefined,
      hasLlmKey: Boolean(readVar("DEEPSEEK_API_KEY") || readVar("OPENAI_API_KEY")),
      llmModel: llmModel || undefined,
    };
  }

  listJobs(): LauncherJobSummary[] {
    return this.order
      .map((id) => this.jobs.get(id)?.summary)
      .filter((x): x is LauncherJobSummary => Boolean(x));
  }

  getJob(id: string): LauncherJobDetail | null {
    const job = this.jobs.get(id);
    if (!job) return null;
    return { ...job.summary, logs: job.logs };
  }

  startJob(req: LauncherRunRequest): LauncherJobSummary {
    const action: LauncherAction = req.action;
    if (action !== "run" && action !== "doctor" && action !== "clean") {
      throw new Error(`Unsupported launcher action: ${String(action)}`);
    }

    // 防止并发拉起多个评测主进程造成端口/容器争抢
    if (action === "run") {
      const runningRun = Array.from(this.jobs.values()).find(
        (j) => j.summary.action === "run" && j.summary.status === "running",
      );
      if (runningRun) {
        throw new Error(`已有运行中的评测进程 (${runningRun.summary.id})，请先停止后再新建`);
      }
    }

    const mainTs = path.join(this.fruitRoot, "src", "kernel", "main.ts");
    const mainJs = path.join(this.fruitRoot, "dist", "kernel", "main.js");
    if (!fs.existsSync(mainTs) && !fs.existsSync(mainJs)) {
      throw new Error("未在仓库根目录检测到 Fruit CLI 入口文件");
    }

    const cliArgs: string[] = [];
    if (action === "doctor") {
      cliArgs.push("doctor", "--plain");
    } else if (action === "clean") {
      cliArgs.push("clean", "--plain");
    } else {
      cliArgs.push("--plain");
      if (req.profile) {
        if (!VALID_PROFILES.has(req.profile)) {
          throw new Error(`Invalid profile: ${req.profile}`);
        }
        cliArgs.push("--profile", req.profile);
      }
      if (req.resumeRunId?.trim()) {
        const rid = req.resumeRunId.trim();
        if (!SAFE_ID_RE.test(rid)) throw new Error("Invalid resumeRunId");
        cliArgs.push("--resume", path.join("runs", rid));
      } else if (req.runId?.trim()) {
        const rid = req.runId.trim();
        if (!SAFE_ID_RE.test(rid)) throw new Error("Invalid runId (仅允许字母/数字/._-)");
        cliArgs.push("--run-id", rid);
      }
      if (req.only?.trim()) {
        const only = req.only.trim();
        if (!SAFE_ONLY_RE.test(only)) throw new Error("Invalid --only filter");
        cliArgs.push("--only", only);
      }
      if (req.maxConcurrency !== undefined && req.maxConcurrency !== null) {
        const n = Number(req.maxConcurrency);
        if (!Number.isInteger(n) || n < 1 || n > 8) {
          throw new Error("maxConcurrency 必须为 1–8 之间的整数");
        }
        cliArgs.push("--max-concurrency", String(n));
      }
      if (req.baseUrl?.trim()) {
        const u = new URL(req.baseUrl.trim());
        if (u.protocol !== "http:" && u.protocol !== "https:") {
          throw new Error("baseUrl 仅支持 http/https 协议");
        }
        cliArgs.push("--base-url", u.toString().replace(/\/$/, ""));
      }
    }

    const fileEnv = parseDotEnvLight(path.join(this.fruitRoot, ".env"));
    const childEnv: NodeJS.ProcessEnv = { ...fileEnv, ...process.env };
    const secretsToRedact: string[] = [];
    if (fileEnv.BENCHMARK_TOKEN) secretsToRedact.push(fileEnv.BENCHMARK_TOKEN);
    if (fileEnv.DEEPSEEK_API_KEY) secretsToRedact.push(fileEnv.DEEPSEEK_API_KEY);
    if (fileEnv.DEEPSEEK_API_KEY_2) secretsToRedact.push(fileEnv.DEEPSEEK_API_KEY_2);
    if (fileEnv.FRUIT_PLANNER_API_KEY) secretsToRedact.push(fileEnv.FRUIT_PLANNER_API_KEY);

    if (req.token?.trim()) {
      const tok = req.token.trim();
      childEnv.BENCHMARK_TOKEN = tok;
      secretsToRedact.push(tok);
    }

    // 优先用已编译的 dist/kernel/main.js（零 tsx 启动开销），不存在时回退 tsx
    const nodeArgs = fs.existsSync(mainJs)
      ? [mainJs, ...cliArgs]
      : ["--import", "tsx", mainTs, ...cliArgs];

    const id = `job-${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
    const previewCmd = `fruit ${cliArgs.join(" ")}`.trim();

    const proc = spawn(process.execPath, nodeArgs, {
      cwd: this.fruitRoot,
      env: childEnv,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const job: ManagedJob = {
      summary: {
        id,
        action,
        status: "running",
        pid: proc.pid,
        runId: req.resumeRunId?.trim() || req.runId?.trim() || undefined,
        profile: req.profile,
        commandPreview: previewCmd,
        startedAt: Date.now(),
        logCount: 0,
      },
      logs: [],
      proc,
      secretsToRedact,
    };

    const appendLog = (stream: "stdout" | "stderr" | "system", chunk: string) => {
      const cleaned = chunk.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      for (const rawLine of cleaned.split("\n")) {
        if (!rawLine) continue;
        const text = redactLine(rawLine, job.secretsToRedact);
        job.logs.push({ ts: Date.now(), stream, text });
        if (job.logs.length > MAX_LOG_LINES) job.logs.shift();
        job.summary.logCount = job.logs.length;

        // 从标准输出自动捕获 Fruit 分配的实际 runId
        if (!job.summary.runId) {
          const m = /\bruns\/([a-zA-Z0-9._-]+)/.exec(text);
          if (m?.[1]) job.summary.runId = m[1];
        }
      }
    };

    appendLog("system", `[Launcher] Spawned PID ${proc.pid ?? "?"}: ${previewCmd}`);

    proc.stdout?.on("data", (buf: Buffer) => appendLog("stdout", buf.toString("utf-8")));
    proc.stderr?.on("data", (buf: Buffer) => appendLog("stderr", buf.toString("utf-8")));

    proc.on("error", (err) => {
      job.summary.status = "failed";
      job.summary.endedAt = Date.now();
      job.proc = null;
      appendLog("system", `[Launcher] Spawn error: ${err.message}`);
    });

    proc.on("close", (code, signal) => {
      job.summary.exitCode = code;
      job.summary.signal = signal;
      job.summary.endedAt = Date.now();
      job.proc = null;
      if (job.summary.status === "running") {
        job.summary.status = signal === "SIGTERM" || signal === "SIGINT"
          ? "stopped"
          : code === 0
            ? "exited"
            : "failed";
      }
      appendLog(
        "system",
        `[Launcher] Process finished (code=${code ?? "null"}, signal=${signal ?? "none"})`,
      );
    });

    this.jobs.set(id, job);
    this.order.unshift(id);
    while (this.order.length > MAX_JOBS) {
      const oldest = this.order.pop();
      if (oldest && this.jobs.get(oldest)?.summary.status !== "running") {
        this.jobs.delete(oldest);
      }
    }

    return job.summary;
  }

  stopJob(id: string): LauncherJobSummary {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`Job not found: ${id}`);
    if (job.proc && job.summary.status === "running") {
      job.summary.status = "stopped";
      job.logs.push({
        ts: Date.now(),
        stream: "system",
        text: "[Launcher] Sending graceful SIGTERM to Fruit CLI...",
      });
      job.summary.logCount = job.logs.length;
      try {
        job.proc.kill("SIGTERM");
      } catch {
        // Ignore if already exited
      }
    }
    return job.summary;
  }
}
