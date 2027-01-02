import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildGitCeilingDirectories } from "../security/offline_guard.js";
import { probeOsSandbox, shouldEnableOsNetIsolation } from "../security/os_sandbox.js";
import {
  buildWorkerIsolationLaunch,
  reapWorkerDetachedResources,
  recordDockerActivityFromToolArgs,
  supportsPidNamespace,
} from "../security/process_isolation.js";
import {
  resolveModelReasoningProfile,
  resolveThinkingLevel,
  writeIsolatedModelsJson,
  type ModelCompatConfig,
  type ModelReasoningProfile,
  type PiThinkingFormat,
  type PiThinkingLevel,
} from "../llm/model_profile.js";
import { killPtyServer } from "./pty_tool.js";
import { resolveWorkerMaxMemoryMb, supportsSystemdUserScope } from "../security/resource_limits.js";
import type { EnvironmentConstraints } from "../security/scope_policy.js";
import type { ChallengeDomain, LlmUsageRecord, WorkerConfigFile } from "../core/types.js";
import { stripSensitiveEnv } from "../core/utils.js";

export { resolveModelReasoningProfile, resolveThinkingLevel, writeIsolatedModelsJson, type ModelCompatConfig, type ModelReasoningProfile, type PiThinkingFormat, type PiThinkingLevel };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");

export interface PiWorkerSpawnOptions {
  workerId: string;
  challengeCode: string;
  challengeDir: string;
  /** 当前 run 目录（跨 run 隔离边界，Layer 1 不可关闭） */
  runDir?: string;
  workerDir: string;
  roDir: string;
  artifactsDir: string;
  proxyPort: number;
  modelId: string;
  role?: LlmUsageRecord["role"];
  systemPrompt: string;
  allowedTargets: string[];
  forbiddenHosts: string[];
  /** 可选显式授权主机白名单（mission 模式使用；非空时 Layer 3 执行 Fail-Closed） */
  allowedHosts?: string[];
  /** 可选 Layer 2 环境约束（缺省全开；绝不影响 Layer 1 运行时底线） */
  environmentConstraints?: EnvironmentConstraints;
  /** 可选离线出网守卫代理端口（由 L0 注入至 Worker 的 bash/pty 子进程环境变量） */
  offlineProxyPort?: number;
  /** 运行模式：benchmark（默认，加载 flag-sniffer + submit_flag）或 mission（加载 finding-recorder + record_finding，无 Flag 语义） */
  mode?: "benchmark" | "mission";
  domain: ChallengeDomain;
  maxNoProgressTurns: number;
  flagPattern?: string;
  isSubagent?: boolean;
  isolatePeerWorkers?: boolean;
  enableCodemode?: boolean;
  laneIndex?: number;
  maxTurns?: number;
  /** 可选额外注册到隔离 models.json 的白名单模型 ID（供 L0 受控原地 set_model 升档，仅来自 L0 可信配置） */
  extraModels?: string[];
  /** 可选目标同会话压缩水位（映射至 Pi settings.json compaction.reserveTokens，缺省随物理窗口自动推导） */
  contextResetTokens?: number;
  /** 可选覆盖 Pi CLI `--thinking` 推理深度档位（默认由 FRUIT_THINKING_LEVEL / DeepSeek->"high" 决定） */
  thinkingLevel?: PiThinkingLevel;
  /** 启用会话持久化目录（传入 Pi `--session-dir`，不传 `--no-session`，支持原生 `--fork` 与恢复） */
  sessionDir?: string;
  /** 从已有会话 JSONL 文件原地分叉（传入 Pi `--fork`，与 `sessionDir` 搭配，绝不叠加 `--no-session`） */
  forkFromSessionPath?: string;
  /** 从已有会话 JSONL 文件恢复（传入 Pi `--session`，用于 LRU 淘汰后的透明热恢复） */
  resumeSessionPath?: string;
  /** Collab V2 协作角色（lead 加载 team-collab；member/peer 加载 team-member 且物理禁用 delegate） */
  collabRole?: "lead" | "member" | "peer";
  /** Collab V2 成员协作模式（team 互通 + 任务板；clean 物理隔离仅限 lead） */
  collabMode?: "team" | "clean";
  /** 物理只读调研成员：仅挂载 read/grep/find/ls + send_message，剥离 write/edit/bash/pty/codemode 防并发踩踏 */
  readOnly?: boolean;
  /** Lead 同态分叉标记：与 Lead 共享静态工具 Schema 吃满 Token-0 KV-Cache（仍加载 team-member 且物理锁死 Depth=1） */
  forkHomomorphicTools?: boolean;
  /** 分叉源会话头 `<cwd>`（仅用于保持系统提示词 `<cwd>` 与父会话逐字节一致保 KV-Cache） */
  forkSourceCwd?: string;
  /** L0 视角锁任务 ID：未完成前 env-and-scope-guard 拦截黑盒 fuzz/注入工具 */
  perspectiveLockTaskId?: string;
  piBinary?: string;
  onEvent?: (event: Record<string, unknown>) => void;
  onExit?: (code: number | null, signal: NodeJS.Signals | null, intentional: boolean) => void;
}

interface PendingRequest {
  resolve: (data: Record<string, unknown>) => void;
  reject: (err: Error) => void;
}

/**
 * 解析 Pi CLI 可执行路径：优先使用仓库本地 `node_modules/.bin/pi`，找不到再回退全局 PATH。
 */
export function resolvePiBinary(explicit?: string): string {
  if (explicit) return explicit;
  const localBin = path.join(REPO_ROOT, "node_modules/.bin/pi");
  if (fs.existsSync(localBin)) return localBin;
  return "pi";
}

/**
 * 解析跨平台实际 spawn 命令与前置参数：
 * - 非 Windows 保持直接执行 `piBin`；
 * - Windows 下原生 `spawn()` 无法直接执行无扩展名的 POSIX shim（`node_modules/.bin/pi`）或 `.mjs`/`.js` 测试桩，
 *   因此自动解析为 `process.execPath`（Node）加载真实 JS 入口，避免 `ENOENT` 且无需开启不安全的 `shell: true`。
 */
export function resolvePiSpawnTarget(explicit?: string): { command: string; prefixArgs: string[] } {
  const resolved = resolvePiBinary(explicit);
  if (process.platform !== "win32") {
    return { command: resolved, prefixArgs: [] };
  }
  if (/\.(?:mjs|cjs|js)$/i.test(resolved)) {
    return { command: process.execPath, prefixArgs: [resolved] };
  }
  const bundledCli = path.join(REPO_ROOT, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
  if (!explicit && fs.existsSync(bundledCli)) {
    return { command: process.execPath, prefixArgs: [bundledCli] };
  }
  if (fs.existsSync(`${resolved}.cmd`)) {
    return { command: `${resolved}.cmd`, prefixArgs: [] };
  }
  return { command: resolved, prefixArgs: [] };
}

/**
 * 解析 Pi 1.11.0 内置 `codemode` 扩展入口，以便在开启 `--no-extensions` 洁净室隔离的前提下，
 * 仍能通过显式 `-e` 按需加载 codemode。
 */
export function resolveCodemodeExtensionPath(): string | null {
  const candidates = [
    path.join(REPO_ROOT, "node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/index.js"),
    "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/index.js",
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  try {
    const req = createRequire(import.meta.url);
    return req.resolve("@earendil-works/pi-coding-agent/dist/extensions/codemode/index.js");
  } catch {
    return null;
  }
}

export interface WorkerRuntimeSpec {
  extensionPaths: string[];
  toolsList: string;
}

/**
 * 解析 Pi Worker 实际装配的扩展管线顺序与工具白名单（纯确定性函数，供运行时与契约测试共用）。
 * 扩展加载顺序硬不变量（决定了 tool_result 钩子链的执行先后，参见 docs/postmortems/001）：
 * 1. pty_tool -> 2. flag-sniffer -> 3. output-and-pacing -> 4. doom-loop-breaker
 * -> 5. env-and-scope-guard -> 6. subagent-delegate（仅主 Worker）-> 7. codemode（可选，仅主 Worker）。
 */
export function resolveWorkerRuntimeSpec(opts: {
  isSubagent?: boolean;
  enableCodemode?: boolean;
  mode?: "benchmark" | "mission";
  collabRole?: "lead" | "member" | "peer";
  collabMode?: "team" | "clean";
  readOnly?: boolean;
  forkHomomorphicTools?: boolean;
}): WorkerRuntimeSpec {
  const mode = opts.mode ?? "benchmark";
  const isCollabMember = opts.collabRole === "member";
  const isCollabLead = opts.collabRole === "lead";
  const isCollabPeer = opts.collabRole === "peer";
  const isReadOnlyMember = Boolean(opts.readOnly && isCollabMember);
  const codemodePath =
    !opts.isSubagent && !isReadOnlyMember && opts.enableCodemode ? resolveCodemodeExtensionPath() : null;

  const isDistRuntime = path.basename(path.dirname(path.dirname(__dirname))) === "dist";
  const distExtDir = path.join(REPO_ROOT, "dist/pi-extensions");
  const useCompiledExt =
    isDistRuntime && fs.existsSync(path.join(distExtDir, "env-and-scope-guard.js"));
  const extDir = useCompiledExt ? distExtDir : path.join(REPO_ROOT, "src/pi-extensions");
  const extSuffix = useCompiledExt ? ".js" : ".ts";
  const ptyToolPath = useCompiledExt
    ? path.join(REPO_ROOT, "dist/kernel/runtime/pty_tool.js")
    : path.join(REPO_ROOT, "src/kernel/runtime/pty_tool.ts");

  const objectiveExt =
    mode === "mission"
      ? path.join(extDir, `finding-recorder${extSuffix}`)
      : path.join(extDir, `flag-sniffer${extSuffix}`);
  const objectiveTool = mode === "mission" ? "record_finding" : "submit_flag";

  // 严格维持 5 环扩展顺序不变量；只读调研成员（readOnly）物理剥离 pty/objective/codemode，仅保留读工具与信箱零副作用并发
  const allowDelegate = !opts.isSubagent && !isCollabMember && !isCollabLead && !isCollabPeer;
  const extensionPaths = isReadOnlyMember
    ? [
        path.join(extDir, `output-and-pacing${extSuffix}`),
        path.join(extDir, `doom-loop-breaker${extSuffix}`),
        path.join(extDir, `env-and-scope-guard${extSuffix}`),
        path.join(extDir, `team-member${extSuffix}`),
      ]
    : [
        ptyToolPath,
        objectiveExt,
        path.join(extDir, `output-and-pacing${extSuffix}`),
        path.join(extDir, `doom-loop-breaker${extSuffix}`),
        path.join(extDir, `env-and-scope-guard${extSuffix}`),
        ...(allowDelegate ? [path.join(extDir, `subagent-delegate${extSuffix}`)] : []),
        ...(isCollabLead ? [path.join(extDir, `team-collab${extSuffix}`)] : []),
        ...(isCollabMember || isCollabPeer ? [path.join(extDir, `team-member${extSuffix}`)] : []),
        ...(codemodePath ? [codemodePath] : []),
      ];

  if (isReadOnlyMember) {
    const roTools = ["read", "grep", "find", "ls", "send_message"];
    if (opts.collabMode !== "clean") roTools.push("team_tasks");
    return { extensionPaths, toolsList: roTools.join(",") };
  }

  const baseTools = ["read", "write", "edit", "bash", "grep", "find", "ls", "pty", objectiveTool];
  if (allowDelegate) baseTools.push("delegate");
  const isHomomorphicMember = Boolean(
    isCollabMember && !isReadOnlyMember && opts.collabMode !== "clean" && opts.forkHomomorphicTools,
  );
  if (isCollabLead || isHomomorphicMember) {
    baseTools.push("team_spawn", "team_fork", "team_message", "team_wait", "team_close", "team_tasks");
  } else if (isCollabMember || isCollabPeer) {
    baseTools.push("send_message");
    if (opts.collabMode !== "clean") baseTools.push("team_tasks");
  }
  if (codemodePath) baseTools.push("codemode");

  return { extensionPaths, toolsList: baseTools.join(",") };
}

/**
 * 单个 Pi 1.11.0 RPC 子进程控制器（执行层运行时封装）：
 * - 物理密钥洁净室：子进程环境变量经 `stripSensitiveEnv` 物理剥离所有真实 API Key 与 `BENCHMARK_TOKEN`；
 * - 严格字节级 LF（`0x0a`）JSONL 拆帧：不用 Node `readline`，避免大包/Unicode 行分隔符破坏 RPC 协议；
 * - 基于 `agent_settled` 事件同步回合结束，并同步将全量 RPC 事件落盘至 `trace.jsonl` 供复盘。
 */
export class PiRpcWorker {
  public readonly workerId: string;
  public readonly workerToken: string;
  public readonly challengeCode: string;
  public readonly workerConfigPath: string;
  public readonly agentDir: string;

  private readonly options: PiWorkerSpawnOptions;
  private readonly tracePath: string;
  private child: ChildProcess | null = null;
  private reqCounter = 0;
  private pending = new Map<string, PendingRequest>();
  private settledWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  private stdoutBuf: Buffer = Buffer.alloc(0);
  private lastAssistantText = "";
  private lastMessageText = "";
  private lastAssistantStopReason = "";
  private lastAssistantOutputTokens = 0;
  private lastAssistantHadToolCalls = false;
  private abortRequested = false;
  private hitMaxTurns = false;
  private stderrChunks: string[] = [];
  private exited = false;
  private intentionalShutdown = false;
  private shutdownPromise: Promise<void> | null = null;
  private lastHeartbeat = Date.now();
  private turnCount = 0;
  private compactionCount = 0;
  private turnBudgetLimit?: number;
  private wrapUpSteered = false;
  private sessionFile?: string;
  private currentModelId: string;
  private currentThinkingLevel?: PiThinkingLevel;
  private processTag = "";
  private pidIsolated = false;
  private mayHaveSpawnedDocker = false;
  private readonly dockerContainerNames = new Set<string>();

  constructor(options: PiWorkerSpawnOptions) {
    this.options = options;
    this.turnBudgetLimit = options.maxTurns;
    this.workerId = options.workerId;
    this.challengeCode = options.challengeCode;
    this.currentModelId = options.modelId;
    this.currentThinkingLevel = resolveThinkingLevel(options.modelId, options.thinkingLevel);
    this.workerToken = crypto.randomBytes(24).toString("hex");
    this.tracePath = path.join(options.challengeDir, "trace.jsonl");
    this.agentDir = path.join(options.workerDir, ".pi-agent");
    // 将含 workerToken 的控制配置外置在 `.control/` 而非 workerDir 内，防止 Worker 在 cwd 执行 bash 时轻易读到鉴权凭据
    const controlDir = path.join(options.challengeDir, ".control");
    this.workerConfigPath = path.join(controlDir, `${this.workerId}.json`);
  }

  getLastHeartbeat(): number { return this.lastHeartbeat; }
  getLastAssistantText(): string { return this.lastAssistantText; }
  getLastMessageText(): string { return this.lastMessageText; }
  getLastStopReason(): string { return this.lastAssistantStopReason; }
  getLastOutputTokens(): number { return this.lastAssistantOutputTokens; }
  getTurnCount(): number { return this.turnCount; }
  getCompactionCount(): number { return this.compactionCount; }

  /** 热唤醒已进入 idle 的队友时追加新一轮额度，避免累计 turnCount 触发 1 轮秒死 */
  extendTurnBudget(extraTurns: number): void {
    if (!this.turnBudgetLimit) return;
    const bump = Math.max(8, Math.min(120, Math.round(extraTurns)));
    this.turnBudgetLimit = Math.max(this.turnBudgetLimit, this.turnCount + bump);
    this.wrapUpSteered = false;
  }

  getSessionFile(): string | undefined { return this.sessionFile; }
  getCurrentModelId(): string { return this.currentModelId; }
  getCurrentThinkingLevel(): PiThinkingLevel | undefined { return this.currentThinkingLevel; }
  getWorkerDir(): string { return this.options.workerDir; }
  didLastMessageCallTools(): boolean { return this.lastAssistantHadToolCalls; }
  wasAbortRequested(): boolean { return this.abortRequested; }
  /** 是否因触达本进程 `maxTurns` 上限而被运行时主动 `abort()` 中断 */
  didHitMaxTurns(): boolean { return this.hitMaxTurns; }
  getStderr(): string { return this.stderrChunks.join(""); }

  /**
   * 真实 OS 子进程存活态（专供 Watchdog / AttemptLease / CollabRuntime 关闭确认语义使用）：
   * 只要子进程尚未真正触发 `exit` / `error`，即使已开始 `shutdown()` 仍返回 `true`，
   * 彻底消除「调用 shutdown 瞬间即谎称已退出」的状态机漏洞。
   */
  isRunning(): boolean {
    return this.child !== null && !this.exited;
  }

  /** 是否仍可安全接收新的 RPC 命令（子进程存活、未进入主动关停且 stdin 可写） */
  canAcceptCommands(): boolean {
    const stdin = this.child?.stdin;
    return (
      this.child !== null &&
      !this.exited &&
      !this.intentionalShutdown &&
      Boolean(stdin && !stdin.destroyed && !stdin.writableEnded && stdin.writable)
    );
  }

  isIntentionalShutdown(): boolean {
    return this.intentionalShutdown;
  }

  async start(): Promise<void> {
    fs.mkdirSync(this.options.workerDir, { recursive: true });
    fs.mkdirSync(this.options.artifactsDir, { recursive: true });
    fs.mkdirSync(path.dirname(this.workerConfigPath), { recursive: true, mode: 0o700 });

    const pidIsolated = supportsPidNamespace();
    const osSandbox = probeOsSandbox();
    const osNetIsolated = shouldEnableOsNetIsolation(osSandbox, {
      offline: Boolean(this.options.environmentConstraints?.blockPublicInternet),
      allowedTargets: this.options.allowedTargets,
      allowedHosts: this.options.allowedHosts,
    });
    const processTag = `fruit:${this.challengeCode}:${this.workerId}:${crypto.randomUUID().slice(0, 8)}`;
    this.pidIsolated = pidIsolated;
    this.processTag = processTag;

    writeIsolatedModelsJson(
      this.agentDir,
      this.options.proxyPort,
      this.options.modelId,
      this.workerId,
      this.options.role ?? "executor",
      this.options.laneIndex,
      this.workerToken,
      this.options.contextResetTokens,
      this.options.extraModels,
    );

    const workerCfg: WorkerConfigFile = {
      workerId: this.workerId,
      workerToken: this.workerToken,
      proxyPort: this.options.proxyPort,
      challengeCode: this.challengeCode,
      challengeDir: this.options.challengeDir,
      ...(this.options.runDir ? { runDir: this.options.runDir } : {}),
      workerDir: this.options.workerDir,
      roDir: this.options.roDir,
      artifactsDir: this.options.artifactsDir,
      allowedTargets: this.options.allowedTargets,
      forbiddenHosts: this.options.forbiddenHosts,
      ...(this.options.allowedHosts?.length ? { allowedHosts: this.options.allowedHosts } : {}),
      ...(this.options.environmentConstraints ? { environmentConstraints: this.options.environmentConstraints } : {}),
      ...(this.options.offlineProxyPort ? { offlineProxyPort: this.options.offlineProxyPort } : {}),
      ...(this.options.mode ? { mode: this.options.mode } : {}),
      domain: this.options.domain,
      maxNoProgressTurns: this.options.maxNoProgressTurns,
      flagPattern: this.options.flagPattern,
      isSubagent: this.options.isSubagent,
      isolatePeerWorkers: this.options.isolatePeerWorkers,
      ...(this.options.collabRole ? { collabRole: this.options.collabRole } : {}),
      ...(this.options.collabMode ? { collabMode: this.options.collabMode } : {}),
      ...(this.options.readOnly ? { readOnly: true } : {}),
      ...(this.options.collabRole === "member" && !this.options.readOnly && this.options.collabMode !== "clean" && this.options.forkHomomorphicTools
        ? { forkHomomorphicTools: true }
        : {}),
      ...(this.options.collabRole === "member" && !this.options.readOnly && this.options.collabMode !== "clean" && this.options.forkSourceCwd
        ? { forkSourceCwd: this.options.forkSourceCwd }
        : {}),
      ...(this.options.perspectiveLockTaskId ? { perspectiveLockTaskId: this.options.perspectiveLockTaskId } : {}),
      ...(processTag ? { processTag } : {}),
      ...(pidIsolated ? { processNamespaceIsolated: true } : {}),
      osSandboxMode: osSandbox.mode,
      ...(osNetIsolated ? { osNetIsolated: true } : {}),
      maxTurns: this.options.maxTurns,
    };
    fs.writeFileSync(this.workerConfigPath, JSON.stringify(workerCfg, null, 2), { mode: 0o600 });

    const { extensionPaths, toolsList } = resolveWorkerRuntimeSpec({
      isSubagent: this.options.isSubagent,
      enableCodemode: this.options.enableCodemode,
      mode: this.options.mode,
      collabRole: this.options.collabRole,
      collabMode: this.options.collabMode,
      readOnly: this.options.readOnly,
      forkHomomorphicTools: this.options.forkHomomorphicTools,
    });

    const thinkingLevel = resolveThinkingLevel(this.options.modelId, this.options.thinkingLevel);
    // Pi 1.11.0 契约：启用 --session-dir / --fork / --session 时绝不可叠加 --no-session
    const sessionArgs: string[] = [];
    if (this.options.forkFromSessionPath) {
      if (this.options.sessionDir) {
        fs.mkdirSync(this.options.sessionDir, { recursive: true });
        sessionArgs.push("--session-dir", this.options.sessionDir);
      }
      sessionArgs.push("--fork", this.options.forkFromSessionPath);
    } else if (this.options.resumeSessionPath) {
      if (this.options.sessionDir) {
        fs.mkdirSync(this.options.sessionDir, { recursive: true });
        sessionArgs.push("--session-dir", this.options.sessionDir);
      }
      sessionArgs.push("--session", this.options.resumeSessionPath);
    } else if (this.options.sessionDir) {
      fs.mkdirSync(this.options.sessionDir, { recursive: true });
      sessionArgs.push("--session-dir", this.options.sessionDir);
    } else {
      sessionArgs.push("--no-session");
    }

    const args = [
      "--mode", "rpc", ...sessionArgs,
      "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-themes",
      "--offline", "--approve",
      "--agent-dir", this.agentDir,
      "--provider", "fruit-proxy",
      "--model", this.options.modelId,
      ...(thinkingLevel ? ["--thinking", thinkingLevel] : []),
      "--tools", toolsList,
      "--system-prompt", this.options.systemPrompt,
      ...extensionPaths.flatMap((p) => ["-e", p]),
    ];

    // 洁净室子进程环境：物理剥离全部真实平台 Token 与 LLM 密钥，锁死 Git 目录天花板防向上修改宿主仓库，并同时同步 NO_PROXY 与小写 no_proxy 绕过外部代理
    const childEnv: NodeJS.ProcessEnv = stripSensitiveEnv(process.env);
    childEnv.FRUIT_WORKER_CONFIG = this.workerConfigPath;
    childEnv.FRUIT_PROCESS_TAG = processTag;
    childEnv.FRUIT_PID_NS = pidIsolated ? "1" : "0";
    const mergedNoProxy = childEnv.NO_PROXY
      ? `${childEnv.NO_PROXY},127.0.0.1,localhost`
      : childEnv.no_proxy
        ? `${childEnv.no_proxy},127.0.0.1,localhost`
        : "127.0.0.1,localhost";
    childEnv.NO_PROXY = mergedNoProxy;
    childEnv.no_proxy = mergedNoProxy;
    const gitCeiling = buildGitCeilingDirectories(this.options.challengeDir, this.options.workerDir, childEnv.GIT_CEILING_DIRECTORIES);
    if (gitCeiling) childEnv.GIT_CEILING_DIRECTORIES = gitCeiling;

    const { command: piCmd, prefixArgs } = resolvePiSpawnTarget(this.options.piBinary);
    // 优先叠加 systemd cgroup v2 物理内存上限（OOMPolicy=continue）+ Linux user+PID namespace；POSIX 下自成进程组防孤儿
    const isolationLaunch = buildWorkerIsolationLaunch(piCmd, [...prefixArgs, ...args], pidIsolated, {
      enabled: supportsSystemdUserScope(),
      maxMemoryMb: resolveWorkerMaxMemoryMb(),
    });
    this.child = spawn(isolationLaunch.command, isolationLaunch.args, {
      cwd: this.options.workerDir,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      detached: isolationLaunch.isolated || Boolean(isolationLaunch.cgroupIsolated) || process.platform !== "win32",
    });

    // 防御子进程关闭瞬间并发写入触发 EPIPE / ERR_STREAM_WRITE_AFTER_END 未捕获 error 事件导致主进程崩溃
    this.child.stdin?.on("error", () => {});

    this.child.stdout?.on("data", (chunk: Buffer) => {
      this.lastHeartbeat = Date.now();
      this.consumeStdoutChunk(chunk);
    });

    this.child.stderr?.on("data", (chunk: Buffer) => {
      const s = chunk.toString("utf-8");
      this.stderrChunks.push(s);
      if (this.stderrChunks.length > 50) this.stderrChunks.shift();
    });

    const releaseChildStreams = (childProc: ChildProcess | null) => {
      this.stdoutBuf = Buffer.alloc(0);
      if (!childProc) return;
      try { childProc.stdin?.destroy(); } catch { /* ignore */ }
      try { childProc.stdout?.destroy(); } catch { /* ignore */ }
      try { childProc.stderr?.destroy(); } catch { /* ignore */ }
    };

    this.child.on("error", (spawnErr) => {
      this.exited = true;
      releaseChildStreams(this.child);
      const err = new Error(`Pi worker ${this.workerId} spawn error: ${spawnErr.message}`);
      for (const [, p] of this.pending) p.reject(err);
      this.pending.clear();
      for (const w of this.settledWaiters) w.reject(err);
      this.settledWaiters = [];
      killPtyServer(this.challengeCode, this.workerId);
    });

    this.child.on("exit", (code, signal) => {
      this.exited = true;
      releaseChildStreams(this.child);
      const stderrText = this.getStderr();
      // 非预期异常退出时落盘 stderr.log，便于事后定位依赖缺失/崩溃/OOM
      if (!this.intentionalShutdown && (code !== 0 || signal !== null) && stderrText.trim().length > 0) {
        try {
          fs.writeFileSync(path.join(this.options.workerDir, "stderr.log"), stderrText, "utf-8");
        } catch {
          // Ignore write failure
        }
      }
      const err = new Error(
        `Pi worker ${this.workerId} exited (code=${code}, signal=${signal}). stderr=${stderrText.slice(-400)}`,
      );
      for (const [, p] of this.pending) p.reject(err);
      this.pending.clear();
      for (const w of this.settledWaiters) w.reject(err);
      this.settledWaiters = [];
      killPtyServer(this.challengeCode, this.workerId);
      this.options.onExit?.(code, signal, this.intentionalShutdown);
    });

    // 启动后立即通过 get_state 握手，确认 Pi RPC 通道就绪并采集 sessionFile 供 --fork 使用；
    // 若子进程已 spawn 但握手超时/失败，立即自清理子进程与单 Worker PTY，杜绝部分初始化残留。
    try {
      const state = await this.sendCommand({ type: "get_state" }, 20_000);
      if (typeof state.sessionFile === "string" && state.sessionFile) {
        this.sessionFile = state.sessionFile;
      }
    } catch (err) {
      await this.shutdown(2_000).catch(() => undefined);
      throw err;
    }
  }

  // 纯字节级 LF（0x0a）拆帧：兼容 \r\n，绝不被 JSON 字符串内的 U+2028/U+2029 错误切行；
  // 附单行 16MB 上限与 ArrayBuffer 显式释放，杜绝异常巨帧导致 L0 内存泄漏
  private droppingOversizedLine = false;
  private consumeStdoutChunk(chunk: Buffer): void {
    const MAX_RPC_LINE_BYTES = 16 * 1024 * 1024;
    if (this.droppingOversizedLine) {
      const nl = chunk.indexOf(0x0a);
      if (nl === -1) return;
      this.droppingOversizedLine = false;
      chunk = chunk.subarray(nl + 1);
      if (chunk.length === 0) return;
    }
    this.stdoutBuf = this.stdoutBuf.length === 0 ? chunk : Buffer.concat([this.stdoutBuf, chunk]);
    while (true) {
      const lfIdx = this.stdoutBuf.indexOf(0x0a); // Pure byte-level LF (\n) framing
      if (lfIdx === -1) {
        if (this.stdoutBuf.length > MAX_RPC_LINE_BYTES) {
          this.stdoutBuf = Buffer.alloc(0);
          this.droppingOversizedLine = true;
        }
        break;
      }
      let lineBuf = this.stdoutBuf.subarray(0, lfIdx);
      this.stdoutBuf = lfIdx === this.stdoutBuf.length - 1
        ? Buffer.alloc(0)
        : this.stdoutBuf.subarray(lfIdx + 1);
      if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
        lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
      }
      const lineStr = lineBuf.toString("utf-8").trim();
      if (!lineStr) continue;
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(lineStr) as Record<string, unknown>;
      } catch {
        continue;
      }
      this.handleRpcRecord(record);
    }
    // 防止 subarray 长期钉住超大底层 ArrayBuffer
    if (
      this.stdoutBuf.length > 0 &&
      this.stdoutBuf.buffer.byteLength > 65_536 &&
      this.stdoutBuf.buffer.byteLength > this.stdoutBuf.length * 4
    ) {
      this.stdoutBuf = Buffer.from(this.stdoutBuf);
    }
  }

  private handleRpcRecord(record: Record<string, unknown>): void {
    // 默认过滤逐 token 流式碎片（message_update / tool_execution_update），避免 trace.jsonl 膨胀 20x
    // 并防止崩溃兜底读取尾部 16KB 时被单字 delta 挤掉真实事件；开启 FRUIT_DEBUG=1 时保留全量流碎片
    const recType = typeof record.type === "string" ? record.type : "";
    const isVerboseDelta = recType === "message_update" || recType === "tool_execution_update";
    if (!isVerboseDelta || process.env.FRUIT_DEBUG === "1") {
      try {
        fs.appendFileSync(
          this.tracePath,
          `${JSON.stringify({ ts: Date.now(), workerId: this.workerId, ...record })}\n`,
        );
      } catch {
        // 磁盘满或目录已清理时绝不从 stdout 回调抛未捕获异常打崩 L0
      }
    }

    if (record.type === "response" && typeof record.id === "string") {
      const p = this.pending.get(record.id);
      if (p) {
        this.pending.delete(record.id);
        if (record.success) {
          p.resolve((record.data as Record<string, unknown>) ?? {});
        } else {
          p.reject(new Error(`RPC ${String(record.command)} failed: ${String(record.error ?? "unknown")}`));
        }
      }
      return;
    }

    if (record.type === "tool_execution_start") {
      const argsObj = record.args && typeof record.args === "object" ? (record.args as Record<string, unknown>) : undefined;
      if (recordDockerActivityFromToolArgs(String(record.toolName ?? record.name ?? ""), argsObj, this.dockerContainerNames)) {
        this.mayHaveSpawnedDocker = true;
      }
    }

    if (record.type === "message_end") {
      const msg = record.message as Record<string, unknown> | undefined;
      if (msg?.role === "assistant") {
        this.lastAssistantStopReason = typeof msg.stopReason === "string" ? msg.stopReason : "";
        const msgUsage = msg.usage && typeof msg.usage === "object" ? (msg.usage as Record<string, unknown>) : undefined;
        const outTok = Number(msgUsage?.output ?? msgUsage?.completion_tokens ?? 0);
        this.lastAssistantOutputTokens = Number.isFinite(outTok) && outTok > 0 ? Math.floor(outTok) : 0;
        if (Array.isArray(msg.content)) {
          const texts = msg.content
            .filter((b): b is { type: string; text: string } => typeof b === "object" && b !== null && (b as Record<string, unknown>).type === "text")
            .map((b) => b.text);
          this.lastMessageText = texts.join("\n");
          if (texts.length) this.lastAssistantText = this.lastMessageText;
          this.lastAssistantHadToolCalls = msg.content.some(
            (b) =>
              typeof b === "object" &&
              b !== null &&
              ((b as Record<string, unknown>).type === "toolCall" ||
                (b as Record<string, unknown>).type === "tool_use"),
          );
        } else {
          this.lastMessageText = "";
          this.lastAssistantHadToolCalls = false;
        }
      }
    }

    if (record.type === "turn_end") {
      this.turnCount += 1;
      if (this.turnBudgetLimit) {
        // 仅在当轮确实调用了工具（尚未自然停下）时才注入收尾 steer，避免向已自然结算的空闲 Worker 污染下一次唤醒/Conclude；
        // 且仅对非 Lead 成员发送队友 4-anchor 汇报提示，Lead 触达轮次上限后交由 team.ts 干净接力至下一段。
        if (
          this.turnBudgetLimit >= 3 &&
          this.turnCount === this.turnBudgetLimit - 1 &&
          this.lastAssistantHadToolCalls &&
          !this.wrapUpSteered
        ) {
          this.wrapUpSteered = true;
          const wrapMsg =
            this.options.collabRole === "lead"
              ? "[TURN BUDGET] 1 turn remaining in this segment before clean relay. Finish your active verification or submit/record any proven result now."
              : "[TURN BUDGET] 1 final turn remaining. Stop calling tools and output your concise final 4-anchor report (Verdict, Exact Anchors, Artifacts, Unresolved / Next) now.";
          void this.steer(wrapMsg).catch(() => undefined);
        } else if (
          this.turnCount > this.turnBudgetLimit ||
          (this.turnCount >= this.turnBudgetLimit && this.lastAssistantHadToolCalls)
        ) {
          this.hitMaxTurns = true;
          void this.abort();
        }
      }
    }

    if (record.type === "compaction_end" && !record.aborted && record.result) {
      this.compactionCount += 1;
    }

    if (record.type === "agent_settled") {
      const waiters = this.settledWaiters.splice(0);
      for (const w of waiters) w.resolve();
    }

    this.options.onEvent?.(record);
  }

  async sendCommand(cmd: Record<string, unknown>, timeoutMs = 30_000): Promise<Record<string, unknown>> {
    const stdin = this.child?.stdin;
    if (!this.canAcceptCommands() || !stdin) {
      throw new Error(`Pi worker ${this.workerId} is not running`);
    }
    const id = `req-${++this.reqCounter}`;
    const payload = JSON.stringify({ id, ...cmd }) + "\n";

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC command ${String(cmd.type)} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      const failPending = (err: Error) => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      };

      this.pending.set(id, {
        resolve: (data) => {
          clearTimeout(timer);
          resolve(data);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      try {
        stdin.write(payload, "utf-8", (writeErr) => {
          if (writeErr) failPending(writeErr);
        });
      } catch (err) {
        failPending(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /**
   * 发送 prompt 并等待 `agent_settled`：支持传入固定超时毫秒数或动态 `() => deadlineMs` 回调；
   * 传动态截止时间源时，若运行中途因里程碑/进展续期延长了 `deadlineMs`，定时器到期自动重算续等，绝不再用过期静态时钟反杀胜利局。
   */
  async promptAndWait(message: string, timeoutOrGetDeadlineMs: number | (() => number) = 600_000): Promise<string> {
    this.abortRequested = false;
    this.hitMaxTurns = false;
    this.lastAssistantStopReason = "";
    this.lastAssistantHadToolCalls = false;
    this.lastAssistantOutputTokens = 0;
    this.lastMessageText = "";
    const prevAssistantText = this.lastAssistantText;
    this.lastAssistantText = "";
    const startedAt = Date.now();
    const getDeadlineMs =
      typeof timeoutOrGetDeadlineMs === "function"
        ? timeoutOrGetDeadlineMs
        : () => startedAt + timeoutOrGetDeadlineMs;
    let cleanupWaiter: (() => void) | undefined;
    const settledPromise = new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      let done = false;
      const clearTimer = () => {
        if (timer) { clearTimeout(timer); timer = null; }
      };
      const onResolve = () => {
        done = true;
        clearTimer();
        resolve();
      };
      const onReject = (err: Error) => {
        done = true;
        clearTimer();
        reject(err);
      };
      const armTimer = () => {
        if (done) return;
        const remainingMs = getDeadlineMs() - Date.now();
        if (remainingMs <= 50) {
          done = true;
          const idx = this.settledWaiters.findIndex((w) => w.resolve === onResolve);
          if (idx !== -1) this.settledWaiters.splice(idx, 1);
          reject(new Error(`Worker ${this.workerId} timed out waiting for agent_settled (${Math.max(0, Date.now() - startedAt)}ms)`));
          return;
        }
        timer = setTimeout(() => {
          timer = null;
          armTimer();
        }, Math.min(2_147_000_000, remainingMs));
        timer.unref?.();
      };
      armTimer();

      cleanupWaiter = () => {
        done = true;
        clearTimer();
        const idx = this.settledWaiters.findIndex((w) => w.resolve === onResolve);
        if (idx !== -1) this.settledWaiters.splice(idx, 1);
      };
      this.settledWaiters.push({ resolve: onResolve, reject: onReject });
    });
    // 预先挂空 catch，防止 sendCommand 尚未返回前子进程崩溃导致 Node 22 触发 UnhandledPromiseRejection
    settledPromise.catch(() => {});

    let resp: Record<string, unknown>;
    try {
      resp = await this.sendCommand({ type: "prompt", message }, 30_000);
    } catch (err) {
      cleanupWaiter?.();
      throw err;
    }

    if (resp.disposition === "handled") {
      cleanupWaiter?.();
      return this.lastAssistantText || prevAssistantText;
    }

    await settledPromise;
    return this.lastAssistantText;
  }

  async steer(message: string): Promise<void> {
    // 主动关停期间并发 steer 安全静默退出（与 P1-13 关停无未捕获异常契约兼容）；
    // 但若子进程意外死亡或 stdin 不可写，必须显式抛错，禁止把未投递的 urgent steer 谎报为成功！
    if (this.intentionalShutdown) return;
    if (!this.canAcceptCommands()) {
      throw new Error(`Pi worker ${this.workerId} is not accepting commands`);
    }
    await this.sendCommand({ type: "steer", message }, 15_000);
  }

  async abort(): Promise<void> {
    this.abortRequested = true;
    if (!this.canAcceptCommands()) return;
    try {
      await this.sendCommand({ type: "abort" }, 10_000);
    } catch {
      // Best-effort abort
    }
  }

  /** L0 受控原地切换物理模型（基于 Pi 1.12 RPC set_model，严格限于隔离 models.json 预置的白名单模型） */
  async setModel(modelId: string, provider = "fruit-proxy"): Promise<boolean> {
    if (!this.canAcceptCommands()) return false;
    try {
      await this.sendCommand({ type: "set_model", provider, modelId }, 10_000);
      this.currentModelId = modelId;
      return true;
    } catch {
      return false;
    }
  }

  /** L0 受控原地切换思考深度（基于 Pi 1.12 RPC set_thinking_level，同模型 100% 保持 KV-Cache） */
  async setThinkingLevel(level: PiThinkingLevel): Promise<boolean> {
    if (!this.canAcceptCommands()) return false;
    try {
      await this.sendCommand({ type: "set_thinking_level", level }, 10_000);
      this.currentThinkingLevel = level;
      return true;
    } catch {
      return false;
    }
  }

  /** 读取当前会话树的持久化条目列表（供空闲态基线锚点与受控会话树回溯使用） */
  async getSessionEntries(since?: string): Promise<{ entries: Array<Record<string, unknown>>; leafId: string | null } | null> {
    if (!this.canAcceptCommands()) return null;
    try {
      const data = await this.sendCommand(since ? { type: "get_entries", since } : { type: "get_entries" }, 10_000);
      return {
        entries: Array.isArray(data.entries) ? (data.entries as Array<Record<string, unknown>>) : [],
        leafId: typeof data.leafId === "string" ? data.leafId : null,
      };
    } catch { return null; }
  }

  /** 在空闲态通过 Pi 1.12 原生 RPC `fork(entryId)` 或 `switch_session` 原地回溯会话分支（不启新进程、保留旧分支审计） */
  async forkSessionAt(entryId: string): Promise<{ ok: boolean; cancelled?: boolean; text?: string; error?: string }> {
    if (!this.canAcceptCommands()) return { ok: false, error: "worker_not_accepting_commands" };
    try {
      const st = await this.sendCommand({ type: "get_state" }, 5_000);
      if (st.isStreaming === true || st.isCompacting === true) return { ok: false, error: "session_busy" };
      const res = await this.sendCommand({ type: "fork", entryId }, 15_000);
      const cancelled = Boolean(res.cancelled);
      if (!cancelled) {
        const after = await this.sendCommand({ type: "get_state" }, 5_000).catch(() => null);
        if (after && typeof after.sessionFile === "string" && after.sessionFile) this.sessionFile = after.sessionFile;
      }
      return { ok: !cancelled, cancelled, ...(typeof res.text === "string" ? { text: res.text } : {}) };
    } catch (err) { return { ok: false, error: err instanceof Error ? err.message : String(err) }; }
  }

  /** 在空闲态通过 Pi 1.12 原生 RPC `switch_session` 切换至裁剪后的干净检查点会话文件 */
  async switchSession(sessionPath: string): Promise<{ ok: boolean; cancelled?: boolean; error?: string }> {
    if (!this.canAcceptCommands()) return { ok: false, error: "worker_not_accepting_commands" };
    try {
      const st = await this.sendCommand({ type: "get_state" }, 5_000);
      if (st.isStreaming === true || st.isCompacting === true) return { ok: false, error: "session_busy" };
      const res = await this.sendCommand({ type: "switch_session", sessionPath }, 15_000);
      const cancelled = Boolean(res.cancelled);
      if (!cancelled) {
        const after = await this.sendCommand({ type: "get_state" }, 5_000).catch(() => null);
        this.sessionFile = after && typeof after.sessionFile === "string" && after.sessionFile ? after.sessionFile : sessionPath;
      }
      return { ok: !cancelled, cancelled };
    } catch (err) { return { ok: false, error: err instanceof Error ? err.message : String(err) }; }
  }

  /**
   * 仅在 `abort()` 之后供 warmConclude 调用：短暂轮询 Pi RPC 状态直至上一轮流式输出完全结算为空闲态，
   * 避免 abort 尚未落地就发总结指令导致撞上 `stop=aborted, outTok=0` 竞态。
   */
  async waitForIdleAfterAbort(timeoutMs = 2_500): Promise<void> {
    if (!this.canAcceptCommands()) return;
    const deadline = Date.now() + Math.max(200, timeoutMs);
    while (this.canAcceptCommands() && Date.now() < deadline) {
      try {
        const st = await this.sendCommand({ type: "get_state" }, 2_000);
        if (st.isStreaming !== true && st.isCompacting !== true) return;
      } catch {
        return;
      }
      await new Promise<void>((r) => {
        const t = setTimeout(r, 120);
        t.unref?.();
      });
    }
  }

  shutdown(graceMs = 5_000): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.intentionalShutdown = true;
    this.shutdownPromise = (async () => {
      const finishCleanup = async (): Promise<void> => {
        killPtyServer(this.challengeCode, this.workerId);
        await reapWorkerDetachedResources({
          pidIsolated: this.pidIsolated,
          processTag: this.processTag,
          workerDir: this.options.workerDir,
          mayHaveSpawnedDocker: this.mayHaveSpawnedDocker,
          dockerContainerNames: this.dockerContainerNames,
        });
      };
      if (!this.child || this.exited) {
        this.stdoutBuf = Buffer.alloc(0);
        await finishCleanup();
        return;
      }
      const child = this.child;
      const killTree = (sig: NodeJS.Signals) => {
        if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
          try { process.kill(-child.pid, sig); return; } catch { /* fall back below */ }
        }
        try { child.kill(sig); } catch { /* ignore already dead */ }
      };
      const exitPromise = new Promise<void>((resolve) => {
        if (this.exited) { resolve(); return; }
        child.once("exit", () => resolve());
        child.once("error", () => resolve());
      });
      try { child.stdin?.end(); } catch { /* ignore */ }
      killTree("SIGTERM");
      const timer = setTimeout(() => { if (!this.exited) killTree("SIGKILL"); }, graceMs);
      timer.unref();
      await exitPromise; clearTimeout(timer);
      this.stdoutBuf = Buffer.alloc(0);
      try { child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy(); } catch { /* ignore */ }
      await finishCleanup();
    })();
    return this.shutdownPromise;
  }
}
