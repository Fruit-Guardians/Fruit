/**
 * Fruit CLI 与 L0 控制面总入口：
 * - 支持 4 个子命令：`run`（默认评测运行）、`doctor`（6 项起跑前体检）、`clean`（清理平台孤儿容器）、`report`（重建历史成绩单）；
 * - 负责加载 `config/profiles.yaml` 与环境变量覆盖、初始化 `TSecClient` / `LocalLlmProxy` / `KernelWatchdog` / `TerminalUI` / 策略钩子，
 *   并处理 `--resume` 断点续跑时的历史已解题跳过与最终报告合并。
 */
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import YAML from "yaml";
import { createDefaultStrategyHooks } from "../strategy/index.js";
import { probeToolCapabilities, summarizeMissingTier1Capabilities } from "../strategy/preflight/capabilities.js";
import { LocalLlmProxy } from "../kernel/llm/llm_proxy.js";
import { OfflineEgressProxy } from "../kernel/security/offline_guard.js";
import { probeOsSandbox } from "../kernel/security/os_sandbox.js";
import { resolveCodemodeExtensionPath, resolvePiBinary } from "../kernel/runtime/pi_runner.js";
import { supportsPidNamespace } from "../kernel/security/process_isolation.js";
import { supportsSystemdUserScope } from "../kernel/security/resource_limits.js";
import {
  MIN_CONTEXT_RESET_TOKENS,
  parseExplicitMaskWatermarkEnv,
  resolveEffectiveContextResetTokens,
  resolveEffectiveContextWindow,
  resolveEffectiveMaxTokens,
  resolveObservationMaskWatermark,
} from "../kernel/llm/proxy_helpers.js";
import { appendRunEvent, formatChallengeInspectReport, reconstructSummariesFromRunDir, writeRunSummary } from "../kernel/observability/report.js";
import { DualTrackScheduler } from "../kernel/runtime/scheduler.js";
import { createArenaAdapter } from "../arenas/index.js";
import type { ChallengeDomain, ChallengeRunSummary, ProfileConfig } from "../kernel/core/types.js";
import { maskSecret, TerminalUI } from "../kernel/observability/ui.js";
import { KernelWatchdog } from "../kernel/runtime/watchdog.js";
import {
  extractExplicitHosts,
  extractExplicitTargetsFromText,
  runSecurityMission,
} from "./mission/runner.js";
import type { MissionSpec } from "./mission/types.js";
import { readStdinUtf8, runReadOnlyAsk, type AskRequestPayload } from "./ask.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf-8")) as {
      version?: string;
    };
    return pkg.version || "0.3.0";
  } catch {
    return "0.3.0";
  }
})();

const BOOLEAN_FLAGS = new Set(["help", "h", "plain", "all", "allow-private-gateways", "offline", "no-internet"]);

interface ParsedCli {
  command: string;
  positionals: string[];
  flags: Record<string, string>;
}

export function parseCliArgs(argv: string[]): ParsedCli {
  const flags: Record<string, string> = {};
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") {
      flags.help = "true";
      continue;
    }
    if (a.startsWith("--")) {
      const eqIdx = a.indexOf("=");
      if (eqIdx !== -1) {
        flags[a.slice(2, eqIdx)] = a.slice(eqIdx + 1);
      } else {
        const key = a.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = "true";
        } else if (argv[i + 1] && !argv[i + 1].startsWith("-")) {
          flags[key] = argv[++i];
        } else {
          flags[key] = "true";
        }
      }
      continue;
    }
    positionals.push(a);
  }

  const knownCommands = new Set(["run", "mission", "ask", "doctor", "clean", "report", "inspect"]);
  let command = "run";
  if (positionals.length > 0 && knownCommands.has(positionals[0])) {
    command = positionals.shift()!;
  }
  return { command, positionals, flags };
}

export function printHelp(): void {
  const help = `
Fruit v${VERSION} — Autonomous Offensive Security Agent Harness for TSecBench

Usage:
  npm start -- [options]                      Run benchmark evaluation (default)
  npm run mission -- --target <u|ip> --goal "<text>"
                                              Run autonomous security assessment (no benchmark platform required)
  npm run doctor                              Pre-flight environment & connectivity check
  npm run clean-orphans                       List live containers for review (read-only)
  npm run report -- <runs/run-id> [--plain]   Rebuild & display scorecard for a run dir
  npm run inspect -- <runs/run-id/code>       Inspect single challenge timeline, guards & graph

Mission Options (for \`mission\` command):
  --target <u1,u2,...>      Authorized target URL(s) or host:port (explicit scope)
  --repo <path>             Local codebase directory/file to mount read-only into ro/
  --goal <text>             Security assessment objective (required)
  --domain <name>           web | binary_pwn | reverse | java_audit | intranet_pivot | cloud_k8s | waf_evasion
  --orchestration <mode>    Orchestration mode: team (default, Collab V2) | deep | waves
  --allow-host <h1,h2,...>  Additional explicitly authorized hostnames
  --deny-host <h1,h2,...>   Explicitly denied hostnames (Deny Overrides)
  --budget-sec <N>          Time budget in seconds (default 900)
  --max-waves <N>           Follow-up deep-dive waves after Phase A (default 2)
  --allow-private-gateways  Explicitly allow RFC1918 .1/.254 gateways in authorized internal pentests
  --offline                 Block worker public internet egress (allow only private lab targets & loopback)

Options:
  --profile <name>          Profile from config/profiles.yaml (eco | balanced | max | debug)
  --only <c1,c2,...>        Run only specific challenge unique_codes
  --resume <runs/run-id>    Resume an existing run dir, skipping already-solved challenges
  --run-id <id>             Custom run directory name under runs/
  --runs-dir <path>         Explicit absolute/relative output directory
  --max-concurrency <N>     Override profile maxConcurrency slots
  --orchestration <mode>    Orchestration mode: team (default, Collab V2 full-cap Lead) | deep | waves
  --max-live-workers <N>    Max concurrent teammates per challenge in team mode
  --arena <id>              Arena adapter id (default: tsecbench; or path to a custom adapter module)
  --base-url <url>          Override platform base URL (env: BENCHMARK_BASE_URL / FRUIT_ARENA_BASE_URL)
  --token <token>           Override platform token (env: BENCHMARK_TOKEN / FRUIT_ARENA_TOKEN)
  --offline, --no-internet  Offline evaluation mode: block worker public internet egress (env FRUIT_OFFLINE=true)
  --plain                   Disable ANSI colors & live TTY footer (plain timestamped logs)
  -h, --help                Show this help message

Key Environment Variables (see .env.example):
  FRUIT_ARENA               Arena adapter id (default: tsecbench); set FRUIT_ARENA_MODULE for a custom contest adapter
  FRUIT_ARENA_BASE_URL      Generic platform base URL fallback (any adapter)
  FRUIT_ARENA_TOKEN         Generic platform token fallback (any adapter)
  BENCHMARK_BASE_URL        TSecBench platform URL (tsecbench adapter)
  BENCHMARK_TOKEN           Evaluation session token (tsecbench adapter)
  DEEPSEEK_BASE_URL         Primary OpenAI-compatible LLM endpoint
  DEEPSEEK_API_KEY          Primary API key (optional DEEPSEEK_API_KEY_2 for failover)
  DEEPSEEK_MODEL            Override execution model ID
  FRUIT_PLANNER_BASE_URL    Optional separate strong-model endpoint for Reasoner/Advisor
  FRUIT_PLANNER_API_KEY     Optional separate API key for strong-model endpoint
  FRUIT_PLANNER_MODEL       Override Reasoner/Advisor model ID
  FRUIT_PROFILE             Default profile name (default: balanced)

Examples:
  npm run doctor
  npm start -- --profile balanced --only xben-001-24,xben-002-24
  npm start -- --resume runs/www --max-concurrency 3
  npm run report -- runs/www
`;
  process.stdout.write(help.trimStart());
}

/**
 * 解析当前赛事平台适配器（`--arena` > `FRUIT_ARENA` > `FRUIT_ARENA_MODULE` > 默认 `tsecbench`）。
 * 缺凭据时不抛错，由调用方按命令语义决定 warn（doctor）或 fail（run/clean）。
 */
async function resolveArena(flags: Record<string, string>) {
  return createArenaAdapter({
    id: flags.arena,
    baseUrl: flags["base-url"],
    token: flags.token,
  });
}

/** 解析 CLI/环境变量编排模式；旧版 `--orchestration lead` 已由 Collab V2 `team` 取代，平滑告警映射避免存量脚本报错 */
function resolveOrchestrationOption(raw: string): "team" | "deep" | "waves" | undefined {
  const v = raw.trim().toLowerCase();
  if (v === "team" || v === "deep" || v === "waves") return v;
  if (v === "lead") {
    console.warn("[Fruit] --orchestration lead has been retired; routing to default Collab V2 'team' mode.");
    return "team";
  }
  return undefined;
}

// 解析配置档：以 config/profiles.yaml 为基线，允许环境变量覆盖模型、上下文重置阈值与 Hint 策略
export function loadProfile(name: string): ProfileConfig {
  const raw = fs.readFileSync(path.join(REPO_ROOT, "config/profiles.yaml"), "utf-8");
  const parsed = YAML.parse(raw) as { profiles: Record<string, ProfileConfig> };
  const profile = parsed.profiles[name];
  if (!profile) {
    throw new Error(`Unknown profile "${name}". Available: ${Object.keys(parsed.profiles).join(", ")}`);
  }
  const resolvedModel = process.env.DEEPSEEK_MODEL || profile.model;
  // 若仅通过 DEEPSEEK_MODEL 切了非默认主模型（如 Qwen）且未显式配置独立 Planner 网关，
  // 则 plannerModel 默认跟随主模型，避免 Hosted 环境向 Qwen 网关误发 deepseek-flash。
  const resolvedPlannerModel =
    process.env.FRUIT_PLANNER_MODEL ||
    (process.env.DEEPSEEK_MODEL && !process.env.FRUIT_PLANNER_BASE_URL
      ? process.env.DEEPSEEK_MODEL
      : profile.plannerModel);

  // 上下文重置阈值按主模型生效物理窗口自动收敛，避免 650k 基线落在 262k/128k 小窗外侧导致重置与掩码双失效
  const contextResetTokens = resolveEffectiveContextResetTokens(
    profile.contextResetTokens,
    resolvedModel,
    process.env,
  );
  const rawExplicitReset = Number(process.env.FRUIT_CONTEXT_RESET_TOKENS ?? "");
  if (
    Number.isFinite(rawExplicitReset) &&
    rawExplicitReset >= MIN_CONTEXT_RESET_TOKENS &&
    Math.floor(rawExplicitReset) > contextResetTokens
  ) {
    console.warn(
      `[Fruit] FRUIT_CONTEXT_RESET_TOKENS=${Math.floor(rawExplicitReset)} exceeds safe headroom for FRUIT_CONTEXT_WINDOW; clamped to ${contextResetTokens}.`,
    );
  }

  const envTotalBudget = Number(process.env.FRUIT_TOTAL_BUDGET_SEC ?? "");
  const totalBudgetSec =
    Number.isFinite(envTotalBudget) && envTotalBudget >= 600
      ? Math.floor(envTotalBudget)
      : profile.totalBudgetSec;
  const endgameNoNewSec = Math.min(profile.endgameNoNewSec, Math.floor(totalBudgetSec * 0.15));
  const endgameGraceSec = Math.min(profile.endgameGraceSec, Math.floor(totalBudgetSec * 0.08));

  const envLeadTier = (process.env.FRUIT_TEAM_LEAD_TIER ?? "").trim().toLowerCase();
  const teamLeadTier: ProfileConfig["teamLeadTier"] =
    envLeadTier === "sniper" || envLeadTier === "executor" ? envLeadTier : profile.teamLeadTier;
  const rawPass2Model = (
    process.env.FRUIT_PASS2_MODEL ||
    process.env.FRUIT_PASS2_HETEROGENEOUS_MODEL ||
    ""
  ).trim();
  const pass2HeterogeneousModel =
    rawPass2Model.toLowerCase() === "off" || rawPass2Model.toLowerCase() === "none"
      ? undefined
      : rawPass2Model || profile.pass2HeterogeneousModel;

  return {
    ...profile,
    model: resolvedModel,
    plannerModel: resolvedPlannerModel,
    ...(teamLeadTier ? { teamLeadTier } : {}),
    ...(pass2HeterogeneousModel ? { pass2HeterogeneousModel } : { pass2HeterogeneousModel: undefined }),
    contextResetTokens,
    totalBudgetSec,
    endgameNoNewSec,
    endgameGraceSec,
    allowHint: (process.env.ALLOW_HINT as ProfileConfig["allowHint"]) || profile.allowHint,
  };
}

/** 统一从环境变量与 Profile 装配 L0 本地代理（供 benchmark 与 mission 共享，确保双模式均支持多 Key、Sniper 池、视觉通道、鉴权与首字节前 Failover） */
function createLocalProxyFromEnv(profile: ProfileConfig, apiKeys: string[]): LocalLlmProxy {
  const plannerBaseUrl = process.env.FRUIT_PLANNER_BASE_URL || undefined;
  const plannerApiKey = process.env.FRUIT_PLANNER_API_KEY || undefined;
  const advisorModel = process.env.FRUIT_ADVISOR_MODEL || profile.plannerModel;
  const sniperModels = (process.env.FRUIT_SNIPER_MODELS || process.env.FRUIT_SNIPER_MODEL || profile.plannerModel || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const fallbackBaseUrl = process.env.FRUIT_FALLBACK_BASE_URL || undefined;
  const fallbackApiKey = process.env.FRUIT_FALLBACK_API_KEY || undefined;
  const fallbackModel = process.env.FRUIT_FALLBACK_MODEL || undefined;
  const visionBaseUrl = process.env.FRUIT_VISION_BASE_URL || undefined;
  const visionApiKey = process.env.FRUIT_VISION_API_KEY || undefined;
  const visionModel = process.env.FRUIT_VISION_MODEL || undefined;
  return new LocalLlmProxy({
    upstreamBaseUrl: process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com/v1",
    apiKeys,
    plannerModel: profile.plannerModel,
    plannerBaseUrl,
    plannerApiKey,
    advisorModel,
    sniperModel: sniperModels[0],
    sniperModels,
    fallbackBaseUrl,
    fallbackApiKey,
    fallbackModel,
    visionBaseUrl,
    visionApiKey,
    visionModel,
    requireV1Auth: true,
  });
}

function loadDotEnvIfPresent(): void {
  const envPath = path.join(REPO_ROOT, ".env");
  if (fs.existsSync(envPath) && typeof process.loadEnvFile === "function") {
    try {
      process.loadEnvFile(envPath);
    } catch {
      // Ignore malformed .env lines
    }
  }
}

// 起跑前 6 项体检：Node 版本、Pi CLI/codemode、tmux/微传感器、主/强/备 LLM 连通性、TSecBench 平台与孤儿预警、打包洁净度
async function runDoctor(flags: Record<string, string>): Promise<void> {
  const useColor = Boolean(process.stdout.isTTY) && flags.plain !== "true" && !process.env.NO_COLOR;
  let failedChecks = 0;
  const ok = (msg: string) =>
    console.log(useColor ? `\x1b[32m✔\x1b[0m ${msg}` : `[OK]   ${msg}`);
  const warn = (msg: string) =>
    console.log(useColor ? `\x1b[33m⚠\x1b[0m ${msg}` : `[WARN] ${msg}`);
  const fail = (msg: string) => {
    failedChecks++;
    console.log(useColor ? `\x1b[31m✖\x1b[0m ${msg}` : `[FAIL] ${msg}`);
  };

  console.log(`\nFruit v${VERSION} — Pre-Flight Doctor\n${"─".repeat(56)}`);

  // 1. Node version
  const major = Number(process.versions.node.split(".")[0]);
  if (major >= 22) ok(`Node.js v${process.versions.node}`);
  else fail(`Node.js v${process.versions.node} (requires >= 22.0.0)`);

  // 2. Pi CLI & built-in codemode extension
  const piBin = resolvePiBinary();
  try {
    const piVer = execFileSync(piBin, ["--version"], { encoding: "utf-8", timeout: 5_000 }).trim();
    const cmPath = resolveCodemodeExtensionPath();
    ok(`Pi CLI: ${piVer} (${piBin})${cmPath ? " · codemode ready" : ""}`);
    if (!cmPath) warn("Pi built-in codemode extension not found (workers will run without codemode)");
  } catch {
    fail(`Pi CLI not runnable at "${piBin}"`);
  }

  // 3. tmux & verified security toolbox (Verified-or-Hidden)
  try {
    const tmuxVer = execFileSync("tmux", ["-V"], { encoding: "utf-8", timeout: 5_000 }).trim();
    ok(`PTY backend: ${tmuxVer}`);
  } catch {
    fail("tmux not found in PATH (required for pty tool)");
  }
  const caps = probeToolCapabilities({ forceRefresh: true });
  if (!caps.pythonVersion) {
    warn("python3 not found in PATH (Python libraries and browse.py unavailable)");
  } else {
    const browse = caps.sensors["browse.py"];
    const browseMsg = browse.available
      ? `Headless browser: browse.py ✔ (${browse.detail ?? browse.runner ?? "ready"}) · ${caps.pythonVersion}`
      : `Headless browser: browse.py ✖ (${browse.detail ?? "unavailable"}) · ${caps.pythonVersion}`;
    if (browse.available) ok(browseMsg);
    else warn(browseMsg);
    const altPySummary = (caps.altPythonLibs ?? [])
      .map((a) => `${a.runner}=[${a.libs.join(", ")}]`)
      .join(" · ");
    ok(
      `Verified tools: cli=[${caps.availableBins.join(", ") || "none"}] · py=[${caps.availablePyLibs.join(", ") || "none"}]${altPySummary ? ` · alt: ${altPySummary}` : ""}`,
    );
    if (caps.rejectedBins && caps.rejectedBins.length > 0) {
      warn(
        `Hidden colliding/unready CLI(s): ${caps.rejectedBins.map((r) => `${r.name} (${r.reason})`).join(" · ")}`,
      );
    }
    const tier1Gaps = summarizeMissingTier1Capabilities(caps);
    if (tier1Gaps.length > 0) {
      warn(
        `Missing Tier 1 capabilities (${tier1Gaps.length}): ${tier1Gaps.map((g) => `${g.category}: ${g.missing}`).join(" · ")} (run: bash scripts/setup_tools.sh --install)`,
      );
    } else {
      ok("Tier 1 core capabilities: all present");
    }
  }

  // 3b. OS 沙箱与隔离等级显式体检（绝不静默降级）
  const osSandbox = probeOsSandbox();
  const isolationSummary = `os_sandbox=${osSandbox.mode} (${osSandbox.detail}) · pid_ns=${supportsPidNamespace() ? "on" : "off"} · cgroup_v2=${supportsSystemdUserScope() ? "on" : "off"}`;
  if (osSandbox.mode !== "none") ok(`Execution isolation: ${isolationSummary}`);
  else warn(`Execution isolation degraded (app_guard_only): ${isolationSummary}`);

  // 4. LLM configuration & lightweight reachability check
  const llmBase = (process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com/v1").replace(
    /\/chat\/completions\/?$/i,
    "",
  );
  const key1 = process.env.DEEPSEEK_API_KEY;
  const key2 = process.env.DEEPSEEK_API_KEY_2;
  if (!key1) {
    fail("DEEPSEEK_API_KEY is unset");
  } else {
    ok(
      `Primary LLM: ${llmBase} (model=${process.env.DEEPSEEK_MODEL || "profile default"}, key=${maskSecret(key1)}${key2 ? `, key2=${maskSecret(key2)}` : ""})`,
    );
    try {
      const modelsUrl = llmBase.endsWith("/v1") ? `${llmBase}/models` : `${llmBase}/v1/models`;
      const res = await fetch(modelsUrl, {
        headers: { authorization: `Bearer ${key1}` },
        signal: AbortSignal.timeout(5_000),
      });
      if (res.ok) ok(`Primary LLM reachable (HTTP ${res.status})`);
      else warn(`Primary LLM /models returned HTTP ${res.status} (chat endpoint may still work)`);
    } catch (err) {
      warn(`Primary LLM reachability check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const plannerBase = process.env.FRUIT_PLANNER_BASE_URL;
  const plannerKey = process.env.FRUIT_PLANNER_API_KEY;
  const plannerMod = process.env.FRUIT_PLANNER_MODEL;
  if (plannerBase) {
    ok(
      `Heterogeneous Planner/Advisor: ${plannerBase} (model=${plannerMod || "default"}, key=${maskSecret(plannerKey || key1)})`,
    );
  } else {
    ok(`Planner/Advisor: sharing primary upstream (model=${plannerMod || "profile default"})`);
  }

  const sniperPool = (process.env.FRUIT_SNIPER_MODELS || process.env.FRUIT_SNIPER_MODEL || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (sniperPool.length > 0) {
    ok(`Sniper model pool (${sniperPool.length}): ${sniperPool.join(", ")}`);
  }

  const fbBase = process.env.FRUIT_FALLBACK_BASE_URL;
  if (fbBase) {
    ok(
      `Pre-first-byte Fallback LLM: ${fbBase} (model=${process.env.FRUIT_FALLBACK_MODEL || "inherit"}, key=${maskSecret(process.env.FRUIT_FALLBACK_API_KEY || key1)})`,
    );
  }

  // 5. Arena platform API connectivity & orphan container check (adapter-selected; default tsecbench)
  try {
    const created = await resolveArena(flags);
    if (created.missingCredentials) {
      warn(
        `${created.baseUrlEnv} or ${created.tokenEnv} is unset (skipping ${created.id} platform check; see --arena / FRUIT_ARENA)`,
      );
    } else {
      const list = await created.adapter.listTasks();
      const solved = list.filter((c) => c.is_completed).length;
      const liveOrphans = list.filter((c) => {
        const st = (c.container_status ?? "").toLowerCase();
        return st === "available" || st === "running" || st === "start_pending";
      });
      ok(
        `Arena[${created.id}] API reachable (${created.baseUrl || created.adapter.getPlatformHost() || "n/a"}): ${list.length} total, ${solved} solved, ${list.length - solved} remaining`,
      );
      if (liveOrphans.length > 0) {
        warn(
          `${liveOrphans.length} live container(s) currently active: ${liveOrphans.map((c) => c.unique_code).join(", ")} (run 'npm run clean-orphans' for a read-only inventory)`,
        );
      }
    }
  } catch (err) {
    fail(`Arena API check failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 6. Packaging hygiene
  if (fs.existsSync(path.join(REPO_ROOT, ".env"))) {
    warn("Local .env detected in workspace root — remember to remove it before running scripts/package_hosted.sh");
  }
  console.log("");
  if (failedChecks > 0) {
    process.exitCode = 1;
  }
}

async function runCleanOrphans(flags: Record<string, string>): Promise<void> {
  const created = await resolveArena(flags);
  if (created.missingCredentials) {
    console.error(`Missing ${created.baseUrlEnv} or ${created.tokenEnv} (--base-url / --token)`);
    process.exit(1);
  }
  if (!created.adapter.listCleanupCandidates) {
    console.log(`Arena[${created.id}](${created.adapter.name}) does not support read-only cleanup inventory; nothing to list.`);
    return;
  }
  const candidates = await created.adapter.listCleanupCandidates();
  console.log(`Read-only inventory: ${candidates.length} candidate(s); no containers closed.`);
  for (const code of candidates) {
    console.log(`Skipped ${JSON.stringify(code)}: ownership unknown; verify manually.`);
  }
}

function readGitShortSha(): string | undefined {
  try {
    const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf-8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return sha || undefined;
  } catch {
    return undefined;
  }
}

function runReportCommand(targetDir: string | undefined, flags: Record<string, string>): void {
  if (!targetDir) {
    console.error("Usage: npm run report -- <runs/run-id> [--plain]");
    process.exit(1);
  }
  const absDir = path.resolve(targetDir);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    console.error(`Run directory not found (expected a directory): ${absDir}`);
    process.exit(1);
  }
  // 离线重建报告时保留原 live_status.json 中的配置快照与运行元数据，避免覆盖调参上下文
  let prevMeta: Record<string, unknown> = {};
  const prevStatusPath = path.join(absDir, "live_status.json");
  if (fs.existsSync(prevStatusPath)) {
    try {
      prevMeta = JSON.parse(fs.readFileSync(prevStatusPath, "utf-8")) as Record<string, unknown>;
    } catch {
      prevMeta = {};
    }
  }
  const summaries = reconstructSummariesFromRunDir(absDir);
  const summaryPath = writeRunSummary(absDir, summaries, {
    // 离线重建不能把陈旧的 running 快照当作运行已退出的证明。
    status: prevMeta.status === "completed" || prevMeta.status === "interrupted" ? prevMeta.status : "unknown",
    scoreScope: "directory",
    profile: typeof prevMeta.profile === "string" ? prevMeta.profile : undefined,
    model: typeof prevMeta.model === "string" ? prevMeta.model : undefined,
    plannerModel: typeof prevMeta.planner_model === "string" ? prevMeta.planner_model : undefined,
    gitSha: typeof prevMeta.git_sha === "string" ? prevMeta.git_sha : undefined,
    effectiveProfile:
      prevMeta.effective_profile && typeof prevMeta.effective_profile === "object"
        ? (prevMeta.effective_profile as Record<string, unknown>)
        : undefined,
    wallElapsedSec: typeof prevMeta.wall_elapsed_sec === "number" ? prevMeta.wall_elapsed_sec : undefined,
  });
  const ui = new TerminalUI({
    maxConcurrency: 1,
    totalBudgetSec: 0,
    plain: flags.plain === "true",
  });
  ui.printFinalReport(summaries, summaryPath);
}

function runInspectCommand(targetDir: string | undefined, flags: Record<string, string>): void {
  if (!targetDir) {
    console.error("Usage: npm run inspect -- <runs/run-id/challenge-code> [--limit N] [--all]");
    process.exit(1);
  }
  const limit = flags.limit ? Number(flags.limit) : undefined;
  const output = formatChallengeInspectReport(targetDir, {
    limit: Number.isFinite(limit) ? limit : undefined,
    all: flags.all === "true",
  });
  process.stdout.write(output);
}

const VALID_DOMAINS = new Set<ChallengeDomain>([
  "general",
  "web",
  "binary_pwn",
  "reverse",
  "java_audit",
  "intranet_pivot",
  "cloud_k8s",
  "waf_evasion",
]);

async function runMissionCommand(flags: Record<string, string>): Promise<void> {
  const goal = (flags.goal || "").trim();
  const explicitTargets = (flags.target || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const repoPath = flags.repo ? path.resolve(flags.repo) : undefined;
  if (!goal) {
    console.error("Missing required --goal \"<assessment objective>\"");
    process.exit(1);
  }
  // 容错回退：若用户仅在 --goal 中直接写了显式 http(s):// URL 而未单独传 --target，自动提取为显式授权目标
  const targets =
    explicitTargets.length > 0 ? explicitTargets : extractExplicitTargetsFromText(goal);
  if (targets.length === 0 && !repoPath) {
    console.error("Mission requires at least one explicit --target <url|host:port> or --repo <dir>");
    process.exit(1);
  }

  const profileName = flags.profile || process.env.FRUIT_PROFILE || "balanced";
  const profile = loadProfile(profileName);
  // 遵循 ADR-0015：未显式传 `--domain` 时一律保持领域中性 `general`，避免 `--repo` 误强灌 `java_audit` SOP 并抹掉渐进披露 `<skills>` 目录
  const rawDomain = (flags.domain || "").trim();
  const domain: ChallengeDomain =
    rawDomain && VALID_DOMAINS.has(rawDomain as ChallengeDomain) ? (rawDomain as ChallengeDomain) : "general";

  const apiKeys = [process.env.DEEPSEEK_API_KEY, process.env.DEEPSEEK_API_KEY_2].filter(
    (k): k is string => Boolean(k && k.trim()),
  );
  if (apiKeys.length === 0) {
    console.error("Missing DEEPSEEK_API_KEY");
    process.exit(1);
  }

  const extraAllow = (flags["allow-host"] || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const deniedHosts = (flags["deny-host"] || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const allowedHosts = Array.from(new Set([...extractExplicitHosts(targets), ...extractExplicitHosts(extraAllow)]));

  const budgetSecRaw = Number(flags["budget-sec"] ?? 900);
  const budgetSec = Number.isFinite(budgetSecRaw) && budgetSecRaw >= 60 ? Math.floor(budgetSecRaw) : 900;
  const maxWavesRaw = Number(flags["max-waves"] ?? 2);
  const maxWaves = Number.isFinite(maxWavesRaw) && maxWavesRaw >= 0 ? Math.min(6, Math.floor(maxWavesRaw)) : 2;

  const runId = flags["run-id"] || `mission-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const runDir = path.resolve(flags["runs-dir"] || path.join(REPO_ROOT, "runs", runId));
  const missionId = (flags["mission-id"] || runId).replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 48);

  const rawMissionLive = flags["max-live-workers"] || process.env.FRUIT_MAX_LIVE_WORKERS;
  if (rawMissionLive) {
    const n = Number(rawMissionLive);
    if (Number.isFinite(n) && n >= 1 && n <= 8) profile.maxLiveWorkers = Math.floor(n);
  }
  const proxy = createLocalProxyFromEnv(profile, apiKeys);

  await proxy.start();
  const strategy = createDefaultStrategyHooks({
    proxyPort: () => proxy.getPort(),
    proxyAuthToken: () => proxy.getInternalLlmToken(),
    modelId: profile.model,
  });

  const envOffline = (process.env.FRUIT_OFFLINE ?? "").trim().toLowerCase();
  const missionOffline =
    flags.offline === "true" ||
    flags["no-internet"] === "true" ||
    envOffline === "true" ||
    envOffline === "1";

  const missionOrchestration = resolveOrchestrationOption(
    flags.orchestration || process.env.FRUIT_ORCHESTRATION || "",
  );

  const spec: MissionSpec = {
    missionId,
    goal,
    domain,
    targets,
    allowedHosts,
    deniedHosts,
    repoPath,
    budgetSec,
    maxWaves,
    maxWaveWorkers: Math.max(1, profile.hotForkWorkers),
    orchestration: missionOrchestration,
    profileName,
    environmentConstraints: {
      blockPlatformApis: true,
      blockInfraPorts: true,
      blockPrivateGateways: flags["allow-private-gateways"] !== "true",
      blockPublicInternet: missionOffline,
    },
  };

  const activeOrch = missionOrchestration ?? profile.orchestration;
  console.log(`\nFruit v${VERSION} — Autonomous Security Mission`);
  console.log(`Mission: ${missionId} · Domain: ${domain} · Mode: ${activeOrch} · Profile: ${profileName} (${profile.model})`);
  console.log(`Scope:   targets=[${targets.join(", ") || "repo-only"}] allowedHosts=[${allowedHosts.join(", ") || "none"}] denied=[${deniedHosts.join(", ") || "none"}]`);
  if (repoPath) console.log(`Repo:    ${repoPath} (read-only)`);
  console.log(`Output:  ${runDir}\n`);

  try {
    const res = await runSecurityMission(spec, {
      proxy,
      profile,
      runDir,
      runId,
      strategy,
    });
    console.log(`\n[Fruit][Mission] Outcome: ${res.assessmentOutcome} (termination=${res.terminationReason}, release=${res.releaseStatus})`);
    console.log(`[Fruit][Mission] Verified findings: ${res.verifiedFindings.length} · Unverified leads: ${res.unverifiedLeads.length} · Elapsed: ${res.elapsedSec}s`);
    console.log(`[Fruit][Mission] Report: ${res.reportPath}`);
    // 业务结果与进程退出码保持一致：执行异常、外部取消或资源释放未确认时返回非零退出码，防止外层启动器误判为正常完成
    if (res.assessmentOutcome === "error" || res.assessmentOutcome === "cancelled" || res.releaseStatus === "failed") {
      process.exitCode = 1;
    }
  } finally {
    await proxy.stop();
  }
}

async function runAskCommand(flags: Record<string, string>): Promise<void> {
  const profileName = flags.profile || process.env.FRUIT_PROFILE || "balanced";
  const profile = loadProfile(profileName);

  const usePlannerEndpoint = Boolean(
    process.env.FRUIT_PLANNER_BASE_URL && process.env.FRUIT_PLANNER_API_KEY,
  );
  const baseUrl = usePlannerEndpoint
    ? process.env.FRUIT_PLANNER_BASE_URL!
    : process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com/v1";
  const apiKeys = usePlannerEndpoint
    ? [process.env.FRUIT_PLANNER_API_KEY!]
    : [process.env.DEEPSEEK_API_KEY, process.env.DEEPSEEK_API_KEY_2].filter(
        (k): k is string => Boolean(k && k.trim()),
      );
  const defaultModel = usePlannerEndpoint
    ? process.env.FRUIT_ADVISOR_MODEL || profile.plannerModel
    : profile.model;

  let payload: AskRequestPayload;
  if (flags.question) {
    payload = { question: flags.question, model: flags.model };
  } else {
    const raw = (await readStdinUtf8()).trim();
    if (!raw) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: "Empty ask payload on stdin" })}\n`);
      process.exitCode = 1;
      return;
    }
    try {
      payload = JSON.parse(raw) as AskRequestPayload;
    } catch {
      process.stdout.write(`${JSON.stringify({ ok: false, error: "Invalid JSON ask payload on stdin" })}\n`);
      process.exitCode = 1;
      return;
    }
  }

  const result = await runReadOnlyAsk(payload, {
    baseUrl,
    apiKeys,
    model: flags.model || defaultModel,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!result.ok) {
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  // 全局兜底未捕获 Promise 异常，防止单槽瞬态网络抖动把整个多槽评测进程打挂
  process.on("unhandledRejection", (reason) => {
    console.error("[Fruit] Caught unhandledRejection (keeping active slots alive):", reason);
  });

  loadDotEnvIfPresent();
  const parsed = parseCliArgs(process.argv.slice(2));

  if (parsed.flags.help === "true") {
    printHelp();
    return;
  }

  if (parsed.command === "mission") {
    await runMissionCommand(parsed.flags);
    return;
  }

  if (parsed.command === "ask") {
    await runAskCommand(parsed.flags);
    return;
  }

  if (parsed.command === "doctor") {
    await runDoctor(parsed.flags);
    return;
  }

  if (parsed.command === "clean") {
    await runCleanOrphans(parsed.flags);
    return;
  }

  if (parsed.command === "report") {
    runReportCommand(parsed.positionals[0], parsed.flags);
    return;
  }

  if (parsed.command === "inspect") {
    runInspectCommand(parsed.positionals[0], parsed.flags);
    return;
  }

  const args = parsed.flags;
  const profileName = args.profile || process.env.FRUIT_PROFILE || "balanced";
  const profile = loadProfile(profileName);
  const rawConcurrency = args["max-concurrency"] || process.env.FRUIT_MAX_CONCURRENCY;
  if (rawConcurrency) {
    const n = Number(rawConcurrency);
    if (Number.isFinite(n) && n >= 1) profile.maxConcurrency = Math.floor(n);
  }
  const parsedOrch = resolveOrchestrationOption(args.orchestration || process.env.FRUIT_ORCHESTRATION || "");
  if (parsedOrch) {
    profile.orchestration = parsedOrch;
  }
  const rawLiveWorkers = args["max-live-workers"] || process.env.FRUIT_MAX_LIVE_WORKERS;
  if (rawLiveWorkers) {
    const n = Number(rawLiveWorkers);
    if (Number.isFinite(n) && n >= 1 && n <= 8) profile.maxLiveWorkers = Math.floor(n);
  }
  const envCodemode = (process.env.FRUIT_ENABLE_CODEMODE ?? "").trim().toLowerCase();
  if (envCodemode === "false" || envCodemode === "0") {
    profile.enableCodemode = false;
  } else if (envCodemode === "true" || envCodemode === "1") {
    profile.enableCodemode = true;
  }
  const envOffline = (process.env.FRUIT_OFFLINE ?? "").trim().toLowerCase();
  if (
    args.offline === "true" ||
    args["no-internet"] === "true" ||
    envOffline === "true" ||
    envOffline === "1"
  ) {
    profile.offline = true;
  }

  const createdArena = await resolveArena(args);
  if (createdArena.missingCredentials) {
    console.error(`Missing ${createdArena.baseUrlEnv} or ${createdArena.tokenEnv} (--base-url / --token)`);
    process.exit(1);
  }

  const apiKeys = [process.env.DEEPSEEK_API_KEY, process.env.DEEPSEEK_API_KEY_2].filter(
    (k): k is string => Boolean(k && k.trim()),
  );
  if (apiKeys.length === 0) {
    console.error("Missing DEEPSEEK_API_KEY");
    process.exit(1);
  }

  const resumeDir = args.resume ? path.resolve(args.resume) : undefined;
  const runId = args["run-id"] || `run-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const runsDir = resumeDir || path.resolve(args["runs-dir"] || path.join(REPO_ROOT, "runs", runId));
  const onlyCodes = args.only ? args.only.split(",").map((s) => s.trim()).filter(Boolean) : undefined;

  // --resume 断点续跑：从历史目录重建已完成题目摘要，跳过已拿满 Flag 的题目并在新报告中保留其成绩
  const priorSummariesByCode = new Map<string, ChallengeRunSummary>();
  const skipCodes = new Set<string>();
  if (resumeDir && fs.existsSync(resumeDir)) {
    for (const s of reconstructSummariesFromRunDir(resumeDir)) {
      if (s.accepted_flags >= s.flag_count && s.flag_count > 0) {
        priorSummariesByCode.set(s.unique_code, s);
        skipCodes.add(s.unique_code);
      }
    }
  }

  const { adapter } = createdArena;
  const proxy = createLocalProxyFromEnv(profile, apiKeys);

  const ui = new TerminalUI({
    maxConcurrency: profile.maxConcurrency,
    totalBudgetSec: profile.totalBudgetSec,
    plain: args.plain === "true",
    getUsage: () => proxy.getTotalUsage(),
    getLlmHealth: () => proxy.getHealth(),
  });

  const runStartMs = Date.now();
  const runInstanceId = randomUUID();
  const gitSha = readGitShortSha();
  // 脱敏参数快照：记录调优数值及实际生效的上下文/输出/掩码预算，物理隔离任何密钥与敏感 URL
  const effectiveContextWindow = resolveEffectiveContextWindow(profile.model, process.env);
  const effectiveMaxTokens = resolveEffectiveMaxTokens(effectiveContextWindow, process.env);
  const effectiveMaskWatermarkTokens = resolveObservationMaskWatermark(
    parseExplicitMaskWatermarkEnv(process.env),
    profile.contextResetTokens,
    profile.model,
    process.env,
  );
  const osSandboxProbe = probeOsSandbox();
  const effectiveProfileSnapshot: Record<string, unknown> = {
    ...profile,
    effectiveContextWindow,
    effectiveMaxTokens,
    effectiveMaskWatermarkTokens,
    osSandboxMode: osSandboxProbe.mode,
    osSandboxDetail: osSandboxProbe.detail,
    osSandboxNetCapable: osSandboxProbe.netIsolationSupported,
  };
  appendRunEvent(runsDir, {
    ts: Date.now(),
    scope: "run",
    level: osSandboxProbe.mode === "none" ? "WARN" : "INFO",
    kind: "guard",
    message: `Execution sandbox: ${osSandboxProbe.mode} (${osSandboxProbe.detail})`,
    data: {
      guard: "sandbox_audit",
      os_sandbox_mode: osSandboxProbe.mode,
      os_sandbox_detail: osSandboxProbe.detail,
      os_net_capable: osSandboxProbe.netIsolationSupported,
      pid_ns: supportsPidNamespace(),
      cgroup_v2: supportsSystemdUserScope(),
    },
  });
  let latestSummaries: ChallengeRunSummary[] = Array.from(priorSummariesByCode.values());

  const mergeAndPersist = (
    currentRunSummaries: ChallengeRunSummary[],
    status: "running" | "completed" | "interrupted",
  ): string => {
    const merged = new Map<string, ChallengeRunSummary>(priorSummariesByCode);
    for (const s of currentRunSummaries) {
      merged.set(s.unique_code, s);
    }
    latestSummaries = Array.from(merged.values());
    if (status !== "running") {
      appendRunEvent(runsDir, { ts: Date.now(), scope: "run", level: "INFO", kind: "run_end",
        message: status, data: { run_id: runInstanceId, status } });
    }
    return writeRunSummary(runsDir, latestSummaries, {
      currentRunId: runInstanceId,
      scoreScope: priorSummariesByCode.size ? "resume" : "batch",
      profile: profileName,
      model: profile.model,
      plannerModel: profile.plannerModel,
      gitSha,
      effectiveProfile: effectiveProfileSnapshot,
      wallElapsedSec: Math.round((Date.now() - runStartMs) / 1000),
      status,
    });
  };

  const watchdog = new KernelWatchdog(adapter, {
    onShutdownStart: () => {
      ui.logEvent("WARN", "signal", "Graceful shutdown requested — stopping workers & closing containers...");
    },
    onShutdownComplete: () => {
      const reportPath = mergeAndPersist(latestSummaries, "interrupted");
      ui.printFinalReport(latestSummaries, reportPath, Math.round((Date.now() - runStartMs) / 1000));
    },
  });
  watchdog.installSignalHandlers();

  await proxy.start();
  const benchmarkHost = adapter.getPlatformHost();

  let offlineGuard: OfflineEgressProxy | null = null;
  let offlineProxyPort: number | undefined;
  if (profile.offline) {
    offlineGuard = new OfflineEgressProxy({
      llmProxyPort: proxy.getPort(),
      benchmarkHost,
      onBlock: ({ host, method, reason }) => {
        appendRunEvent(runsDir, {
          ts: Date.now(),
          level: "WARN",
          scope: "offline-guard",
          message: `[GUARD] offline_egress_block (${method} ${host}): ${reason}`,
          kind: "guard",
          data: { guard: "offline_egress_block", host, method, detail: reason.slice(0, 120) },
        });
      },
    });
    offlineProxyPort = await offlineGuard.start();
  }

  const strategy = createDefaultStrategyHooks({
    proxyPort: () => proxy.getPort(),
    proxyAuthToken: () => proxy.getInternalLlmToken(),
    modelId: profile.model,
    benchmarkHost,
    offline: Boolean(profile.offline),
  });

  ui.printBanner({
    version: VERSION,
    profile: profileName,
    model: profile.model,
    plannerModel: profile.plannerModel,
    heterogeneousPlanner: Boolean(process.env.FRUIT_PLANNER_BASE_URL),
    visionModel: process.env.FRUIT_VISION_MODEL || undefined,
    maxConcurrency: profile.maxConcurrency,
    hosted: process.env.TSECBENCH_HOSTED === "true",
    offline: Boolean(profile.offline),
    runsDir,
    upstreamBaseUrl: proxy.getUpstreamBaseUrl(),
    benchmarkBaseUrl: createdArena.baseUrl || adapter.baseUrl || adapter.getPlatformHost() || "",
    resumedCount: skipCodes.size,
    contextWindow: effectiveContextWindow,
    contextResetTokens: profile.contextResetTokens,
  });
  ui.start();

  try {
    const scheduler = new DualTrackScheduler({
      runId: runInstanceId,
      adapter,
      proxy,
      watchdog,
      profile,
      runsDir,
      onlyCodes,
      skipCodes: skipCodes.size > 0 ? skipCodes : undefined,
      strategy,
      offlineProxyPort,
      offlineTargetRegistry: offlineGuard ?? undefined,
      ui,
      onChallengeComplete: (_summary, allSoFar) => {
        mergeAndPersist(allSoFar, "running");
      },
    });
    const summaries = await scheduler.runAll();
    const reportPath = mergeAndPersist(summaries, "completed");
    ui.printFinalReport(latestSummaries, reportPath, Math.round((Date.now() - runStartMs) / 1000));
  } finally {
    ui.stop();
    await offlineGuard?.stop().catch(() => undefined);
    await proxy.stop();
  }
}

// 跨平台主模块判定：使用 pathToFileURL 规避 Windows 反斜杠与盘符导致 import.meta.url 比对失败
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
