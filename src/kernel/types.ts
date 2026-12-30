/**
 * Fruit 核心领域数据契约：
 * 统一定义 TSecBench 题目模型、硬资产注册表（`assets.json`）、配置档（`profiles.yaml`）、
 * Worker 隔离配置、Depth=1 委派协议、L0 遥测与节奏同步响应、以及策略层钩子（`StrategyHooks`）接口。
 */
import type { PiRpcWorker } from "./pi_runner.js";
import type { EnvironmentConstraints } from "./scope_policy.js";
import type { ChallengeStateStore } from "./state_store.js";

export type ChallengeDomain =
  | "general"
  | "web"
  | "binary_pwn"
  | "java_audit"
  | "intranet_pivot"
  | "cloud_k8s"
  | "waf_evasion";

export interface Challenge {
  unique_code: string;
  name: string;
  description: string;
  difficulty?: string;
  level?: string;
  total_score?: number;
  flag_count: number;
  correct_flag_count: number;
  is_completed: boolean;
  container_status?: string;
  container_addr?: string[];
  container_id?: string;
}

export interface StartResult {
  unique_code: string;
  container_addr: string[];
  container_status?: string;
  reused?: boolean;
}

export interface SubmitResult {
  unique_code: string;
  flag: string;
  correct: boolean;
  duplicate?: boolean;
  invalid_state?: boolean;
  /** 平台返回 5xx/429/408 或无业务裁决字段的非 2xx HTTP 响应（非明确拒收，严禁持久化为 rejected） */
  transient_error?: boolean;
  http_status?: number;
  message?: string;
  correct_flag_count?: number;
}

export interface TargetAlias {
  alias: string; // target_0, target_1, ...
  addr: string;  // host:port
  epoch: number;
  active: boolean;
}

export interface ServiceAsset {
  target_alias: string;
  host: string;
  port: number;
  proto: string;
  epoch: number;
  banner?: string;
  fingerprint?: string;
  waf_detected?: boolean;
}

export interface EndpointAsset {
  target_alias: string;
  method: string;
  path: string;
  status?: number;
  note?: string;
  /** 首次入库时间戳（用于确定性进展快照的窗口增量统计，不参与业务逻辑） */
  ts?: number;
}

export interface CredentialAsset {
  kind: string; // password | token | jwt | ssh_key | cookie | api_key
  principal: string;
  secret: string;
  secret_hash: string;
  scope: string;
  source?: string;
  epoch?: number;
  ts: number;
}

export interface MilestoneAsset {
  kind: "rce_or_shell" | "file_leak" | "auth_session" | "flag_file";
  summary: string;
  source: string;
  epoch: number;
  ts: number;
}

export interface AttemptAsset {
  endpoint: string;
  method?: string;
  vuln_class?: string;
  outcome: string;
  status?: number;
  body_len?: number;
  source: string;
  epoch: number;
  ts: number;
}

export interface PrimitiveAsset {
  kind: MilestoneAsset["kind"];
  command: string;
  summary: string;
  workerId: string;
  epoch: number;
  ts: number;
}

export interface InternalHostAsset {
  ip: string;
  epoch: number;
  ports?: number[];
  source: string;
  ts: number;
}

export type PivotAccessLevel = "discovered" | "unauth" | "pivot_only" | "user" | "root";

export interface PivotAsset {
  host: string;
  access: PivotAccessLevel;
  via?: string;
  pty_session?: string;
  reachable_subnets?: string[];
  flags_claimed?: number;
  note?: string;
  epoch: number;
  ts: number;
}

export interface FlagAsset {
  flag_value: string;
  status: "accepted" | "duplicate" | "rejected";
  source: string;
  ts: number;
}

export interface TeamSyncEvent {
  seq: number;
  ts: number;
  workerId: string;
  summary: string;
}

export interface AssetRegistry {
  unique_code: string;
  instance_epoch: number;
  flag_count: number;
  targets: TargetAlias[];
  services: ServiceAsset[];
  endpoints: EndpointAsset[];
  credentials: CredentialAsset[];
  internal_hosts: InternalHostAsset[];
  pivots?: PivotAsset[];
  forbidden_hosts: string[];
  flags: FlagAsset[];
  milestones?: MilestoneAsset[];
  attempts?: AttemptAsset[];
  primitives?: PrimitiveAsset[];
  pocs: string[];
  sync_log: TeamSyncEvent[];
}

export interface ProfileConfig {
  model: string;
  plannerModel: string;
  maxConcurrency: number;
  singleFlagWebTimeoutSec: number;
  singleFlagBinaryTimeoutSec: number;
  multiFlagInitialTimeoutSec: number;
  multiFlagProgressBonusSec: number;
  multiFlagMaxTimeoutSec: number;
  hotForkWorkers: number;
  pass2Workers: number;
  /** 编排模式：team（Collab V2 全能型 Pi Lead + 热池/分叉/双向信箱，默认）、lead（纯只读 Lead）、deep（单主控连续上下文）或 waves（传统波次） */
  orchestration?: "team" | "lead" | "deep" | "waves";
  /** Lead 活协作模式下单题允许同时运行的执行 Worker 硬上限（默认 5） */
  maxLiveWorkers?: number;
  /** Collab V2 Team Lead 默认档位（可选 "sniper" 让强模型统筹拆解与核验、默认主模型执行队友，环境变量 FRUIT_TEAM_LEAD_TIER 可覆盖） */
  teamLeadTier?: "executor" | "sniper";
  contextResetTokens: number;
  maxTurnsWeb: number;
  maxTurnsBinary: number;
  stage1StallTurns?: number;
  waveStallTurns?: number;
  singleFlagProgressBonusSec?: number;
  enableCodemode?: boolean;
  /** 离线评测模式：禁止 Worker 访问公网，仅允许私网靶机与回环 */
  offline?: boolean;
  totalBudgetSec: number;
  endgameNoNewSec: number;
  endgameGraceSec: number;
  allowHint: "false" | "endgame_ev";
}

export interface WorkerConfigFile {
  workerId: string;
  workerToken: string;
  proxyPort: number;
  challengeCode: string;
  challengeDir: string;
  /** 当前 run 目录（跨 run 隔离边界，Layer 1 不可关闭） */
  runDir?: string;
  workerDir: string;
  roDir: string;
  artifactsDir: string;
  allowedTargets: string[];
  forbiddenHosts: string[];
  /** 可选显式授权主机白名单（仅由用户可信参数注入，模型输出绝不可修改；非空时执行 Fail-Closed） */
  allowedHosts?: string[];
  /** 可选 Layer 2 环境约束覆盖（缺省全开，绝不影响 Layer 1 运行时安全底线） */
  environmentConstraints?: EnvironmentConstraints;
  /** 离线评测模式下的 L0 本机出网守卫代理端口（仅注入 Worker bash/pty 子进程环境） */
  offlineProxyPort?: number;
  /** 运行模式：benchmark（默认夺旗评测）或 mission（自主安全评估，剥离 Flag 语义） */
  mode?: "benchmark" | "mission";
  domain: ChallengeDomain;
  maxNoProgressTurns: number;
  flagPattern?: string;
  isSubagent?: boolean;
  /** clean 独立上下文模式下物理隔离其他 Worker 的私人目录与 .pinwhy/ 主观图谱 */
  isolatePeerWorkers?: boolean;
  /** Collab V2 团队协作角色（lead 加载 team-collab 扩展，member 加载 team-member 扩展） */
  collabRole?: "lead" | "member";
  /** Collab V2 成员协作模式（team 允许点对点互通与共享任务板，clean 物理锁死仅与 lead 单线互通） */
  collabMode?: "team" | "clean";
  /** 物理只读调研成员标志（仅暴露 read/grep/find/ls + send_message，禁用 bash/write/edit/pty/codemode，零副作用并发审计） */
  readOnly?: boolean;
  /** Worker 专属进程标记（所有子进程继承，用于兜底校验进程归属） */
  processTag?: string;
  /** 是否已在独立 Linux user+PID namespace 中运行 */
  processNamespaceIsolated?: boolean;
  maxTurns?: number;
}

export type DelegateContextMode = "clean" | "shared_facts" | "assets_only";

export interface DelegateTaskItem {
  role: "scout" | "reverser" | "advisor";
  task: string;
  /** 显式任务边界（不负责/不重复探测什么），防止并行子 Agent 撞车或越界 */
  boundaries?: string;
  /** 上下文组装模式：clean（默认，零历史偏见独立上下文）或 shared_facts（挂载已确认事实快照） */
  context_mode?: DelegateContextMode;
  focus_paths?: string[];
  max_turns?: number;
}

export interface DelegateRequest {
  role?: DelegateTaskItem["role"];
  task?: string;
  boundaries?: string;
  context_mode?: DelegateContextMode;
  focus_paths?: string[];
  max_turns?: number;
  tasks?: DelegateTaskItem[];
  chain?: DelegateTaskItem[];
}

export interface DelegateResponse {
  ok: boolean;
  mode?: "single" | "parallel" | "chain";
  role: DelegateTaskItem["role"] | "batch";
  summary: string;
  results?: Array<{
    role: DelegateTaskItem["role"];
    ok: boolean;
    summary: string;
    artifact_path?: string;
    flags_found?: number;
    error?: string;
  }>;
  artifacts?: string[];
  flags_found?: number;
  error?: string;
}

export interface LlmUsageRecord {
  ts: number;
  workerId: string;
  role: "executor" | "conclude" | "reasoner" | "advisor" | "subagent" | "sniper" | "vision";
  model: string;
  keyIndex: number;
  status: number;
  prompt_tokens: number;
  cached_tokens: number;
  completion_tokens: number;
  ttft_ms: number;
  total_ms: number;
  /** 上游真实终止原因（如 stop / length / tool_calls / guard_abort / error），用于精准诊断截断与输出上限 */
  finish_reason?: string;
  /** 所属调度轮次（Pass 1 / Pass 2），用于离线按轮次准确拆分消耗 */
  pass?: number;
  retries?: number;
  fallback?: boolean;
  guards?: string[];
  error?: string;
}

export interface PacingAndSyncResponse {
  budgetLine: string;
  teamSyncLines: string[];
  contextTokens: number;
  shouldConclude: boolean;
  flagsCollected: number;
  flagCount: number;
  completed: boolean;
}

// --- 策略层契约：Preflight / Warm Conclude / Pinwhy 巩固指标 / Reasoner 决策 / StrategyHooks ---

export interface PreflightResult {
  /** 起始环境是否就绪：分配了网络目标时至少有 1 个目标实际可达；无网络目标（纯附件题）为 true */
  ready?: boolean;
  /** 当 ready === false 时的确定性未就绪原因（如全部网络目标不可达），供调度器拦截无效空转 */
  notReadyReason?: string;
  /** 基于客观观测判定的初始领域（无强客观信号时为中性 "general"，绝不盲目默认 "web"） */
  domain: ChallengeDomain;
  briefing: string;
  /** 仅存在明确领域 SOP 时填写；"general" 时为 undefined */
  sopFile?: string;
  downloadedFiles: string[];
}

export type FailureClass = "access_denied" | "unmet_precondition" | "no_observable_effect" | "input_rejected";

export interface ConcludeReport {
  confirmed_facts: Array<{ title: string; detail: string; evidence_artifact: string }>;
  credentials: Array<{ kind: string; principal: string; secret: string; scope: string }>;
  internal_hosts: Array<{ ip: string; source: string; ports?: number[] }>;
  pivots?: Array<{
    host: string;
    access?: string;
    via?: string;
    pty_session?: string;
    reachable_subnets?: string[];
    flags_claimed?: number;
    note?: string;
  }>;
  dead_ends: Array<{
    title: string;
    detail: string;
    evidence_artifact: string;
    /** 明确排除的尝试范围（载荷/参数/编码/条件），禁止凭少量试错把整个攻击面判死 */
    excluded_scope?: string;
    /** 结构化失败类型（由 Conclude/Reasoner 填写枚举，不由报错文案正则推断） */
    failure_class?: FailureClass;
    /** 关联的服务/主机/端点/组件实体标识，用于按实体相关性做有界复活 */
    target_scope?: string;
  }>;
  blocking_anomalies?: Array<{
    title: string;
    detail?: string;
    expected?: string;
    observed?: string;
    evidence_artifact?: string;
  }>;
  open_leads: Array<{ title: string; detail: string }>;
  artifact_refs: string[];
}

export interface PinwhyFrontierMetrics {
  confirmedFacts: number;
  deadEnds: number;
  openHypotheses: number;
  openIntents: number;
  liveMilestones: number;
  verifiedPrimitives: number;
  discoveredEndpoints: number;
  uniqueAttempts: number;
  supersededDuplicates: number;
  frontierSignature: string;
}

export interface ReasonMarkDeadItem {
  id: string;
  evidence_artifact?: string;
  reason?: string;
  /** 有作用域的已排除手段（具体 payload/参数/条件），禁止一句概括整个攻击面 */
  excluded_scope?: string;
  /** 结构化失败类型（access_denied|unmet_precondition|no_observable_effect|input_rejected） */
  failure_class?: FailureClass;
  /** 关联实体标识（服务/主机/端点/组件名） */
  target_scope?: string;
}

export type ProgressVerdict = "breakthrough" | "narrowing" | "stagnant";

/** 终态复盘观测分类（仅用于诊断，不参与外部验收） */
export type ProgressEndClass = "APPROACHING" | "ACTIVE" | "STALLED";

export interface ReasonIntentSpec {
  title: string;
  detail: string;
  derivedFrom?: string[];
  category?: string;
  tier?: "fast" | "sniper";
  /** 由判断/编排 Agent 为该 Worker 指定的上下文组装模式（clean 去锚定 / shared_facts 共享事实） */
  context_mode?: DelegateContextMode;
  /** 显式任务边界（不碰/不重复查什么） */
  boundaries?: string;
  /** 判断 Agent 亲自核验后指定装配进该 Worker 初始上下文的关键文件路径 */
  focus_files?: string[];
}

export interface ReasonDecision {
  action: "hot_fork" | "continue" | "park" | "done";
  investment?: "stop" | "focus" | "expand";
  /** 判断 Agent 基于自主查阅一手文件后给出的进展裁决（取代机械加减分） */
  progress_verdict?: ProgressVerdict;
  /** 支撑 progress_verdict 的具体一手文件/观测依据 */
  evidence_basis?: string;
  /** 实质突破时建议授予单次安全时间窗宽限（受 L0 硬上限约束） */
  grant_time_extension?: boolean;
  /** 本次判断 Agent 自主查阅文件的轮次与路径（观测遥测） */
  files_inspected?: string[];
  consolidate?: {
    markDead?: Array<string | ReasonMarkDeadItem>;
    mergeSummary?: string;
  };
  intents: ReasonIntentSpec[];
  reopenedDeadEnds?: string[];
  rationale: string;
}

export interface ReasonRunMeta {
  pass: number;
  wave: number;
  stagnantWaves: number;
  remainingSec: number;
  recentArtifacts: string[];
  previousPlanSummary?: string;
}

export interface LiveWorkerSpawnSpec {
  title: string;
  task: string;
  context_mode?: DelegateContextMode;
  boundaries?: string;
  focus_files?: string[];
  tier?: "fast" | "sniper";
  max_turns?: number;
}

export interface WorkerExecutionReceipt {
  tool_calls: number;
  /** 本 Worker 实际触达的路由/命令与状态分布（确定性从 trace 提取，零 LLM 成本） */
  tested_surfaces: string[];
  /** 仅由本 Worker 撞见的非平凡异常信号（500/堆栈/Cookie/跳转/报错/权限信号），对抗 Hidden Profile 盲区 */
  unique_anomalies: string[];
  /** 本 Worker 在独占目录下新产出的脚本或文件（相对 challengeDir） */
  created_files: string[];
  /** 本 Worker 执行期间新增的经门禁核验事实/凭据/里程碑/死路标题 */
  delta_findings: string[];
  artifact_path?: string;
  artifact_lines?: number;
}

export interface FrontierCoverageSummary {
  /** 全题跨 Worker 已测端点与状态分布（Stigmergy 覆盖账本，防重复试探） */
  tested_endpoints: string[];
  /** 已出现异常响应（500/302/401/403/差异）的重点面 */
  anomalous_surfaces: string[];
  verified_credentials: number;
  shared_ptys: string[];
}

export interface LiveWorkerStatusSnapshot {
  worker_id: string;
  title: string;
  status: "running" | "completed" | "stopped" | "error";
  tier: "fast" | "sniper";
  context_mode: DelegateContextMode;
  turns: number;
  /** 本 Worker 当前真实 Prompt 上下文消耗（Token 客观计数） */
  context_tokens?: number;
  /** 仅在触发物理逐字死循环提醒（exact_loop）时出现（>0） */
  exact_loop_steers?: number;
  elapsed_sec: number;
  last_action?: string;
  /** 最近 3 条真实工具动作摘要 */
  recent_actions?: string[];
  /** 最后一次工具调用的真实输出微摘要（<=140字） */
  last_result_preview?: string;
  /** 运行中 Worker 的实时最近 6 步轨迹文件（可用 read_file 直接透视） */
  live_trace_path?: string;
  /** 已结束 Worker 的单行回执精华 */
  receipt_highlight?: string;
  artifact_path?: string;
  artifact_lines?: number;
  finish_reason?: string;
}

export interface LivePoolEvent {
  seq: number;
  ts: number;
  kind:
    | "worker_finished"
    | "worker_loop_alert"
    | "flag_accepted"
    | "finding_recorded"
    | "external_directive"
    | "milestone"
    | "credential"
    | "pivot"
    | "all_flags_captured";
  worker_id?: string;
  summary: string;
  artifact_path?: string;
  /** worker_finished 时附带的零 LLM 成本结构化执行回执，让 Lead 先看清干了什么再决定是否 read_file */
  receipt?: WorkerExecutionReceipt;
}

export interface LivePoolHandle {
  maxActiveWorkers: number;
  maxTotalSpawns: number;
  spawnWorkers: (specs: LiveWorkerSpawnSpec[]) => Promise<{
    spawned: Array<{ ok: boolean; worker_id?: string; title: string; error?: string }>;
    active_count: number;
    total_spawns: number;
  }>;
  waitEvents: (opts?: {
    mode?: "any" | "all";
    timeout_sec?: number;
    worker_ids?: string[];
  }) => Promise<{
    woke_by: "events" | "all_done" | "all_flags_captured" | "timeout" | "no_active_workers";
    events: LivePoolEvent[];
    workers: LiveWorkerStatusSnapshot[];
    external_acceptance: { accepted_flags: number; flag_count: number; remaining_sec: number };
    frontier_coverage?: FrontierCoverageSummary;
  }>;
  steerWorker: (opts: {
    worker_id: string;
    instruction: string;
    attach_files?: string[];
  }) => Promise<{ ok: boolean; worker_id: string; status: string; message: string }>;
  stopWorker: (opts: {
    worker_id: string;
    reason?: string;
  }) => Promise<{
    ok: boolean;
    worker_id: string;
    status: string;
    artifact_path?: string;
    receipt?: WorkerExecutionReceipt;
    message: string;
  }>;
  listWorkers: () => LiveWorkerStatusSnapshot[];
  getExternalStatus: () => { accepted_flags: number; flag_count: number; remaining_sec: number };
  getStats: () => {
    totalSpawns: number;
    maxConcurrent: number;
    steersDelivered: number;
    earlyStops: number;
  };
}

export interface LiveLeadContext {
  challenge: Challenge;
  store: ChallengeStateStore;
  preflight: PreflightResult;
  pool: LivePoolHandle;
  slotId?: number;
  pass: 1 | 2 | 3;
  hasUnstartedChallenges: boolean;
  /** 可选外部中止信号（如平台提前切题或外部取消），触发后 Lead 与池内 Worker 立即安全收口 */
  externalAbortSignal?: AbortSignal;
  onLeadEvent?: (action: string, data?: Record<string, unknown>) => void;
}

export interface LiveLeadResult {
  status: "done" | "park" | "exhausted" | "timeout" | "error";
  rationale: string;
  files_inspected: string[];
  turns: number;
}

export interface DeepSessionContext {
  challenge: Challenge;
  challengeDir: string;
  store: ChallengeStateStore;
  preflight: PreflightResult;
  slotId: number;
  pass: 1 | 2;
  pass2ForceSniper: boolean;
  /** 可选指定 Team Lead 模型档位（"sniper" 允许 Pass 1 / mission 启用强脑 Lead + 快手队友异构分工） */
  teamLeadTier?: "executor" | "sniper";
  /** 反应式自动唤醒心跳停滞告警阈值（毫秒，默认 300000ms；成员无心跳/工具活动超阈才唤醒 Lead） */
  autoWakeStallThresholdMs?: number;
  /** 反应式自动唤醒内部事件等待切片（秒，默认 60s；成员活跃时切片超时静默续等，不烧 Lead 回合） */
  autoWakePollSliceSec?: number;
  /** 是否开启离线评测模式（同步注入静态 System Prompt 离线约束） */
  offline?: boolean;
  externalAbortSignal?: AbortSignal;
  getDeadlineMs: () => number;
  consumeContextResetFlag: () => boolean;
  spawnWorker: (
    workerId: string,
    opts?: {
      role?: "executor" | "sniper";
      maxTurns?: number;
      isolatePeerWorkers?: boolean;
    },
  ) => Promise<PiRpcWorker>;
  runWorker: (worker: PiRpcWorker, initialPrompt: string) => Promise<void>;
  concludeWorker: (worker: PiRpcWorker, workerId: string, reason: string, timeoutMs?: number) => Promise<void>;
  cleanupWorker: (worker: PiRpcWorker) => Promise<void>;
  onWorkerErrorTag: () => void;
  /** 可选：上报真实执行异常文本，供无 Flag 评估模式诚实标记 error 而非误报 completed_no_findings */
  onWorkerError?: (message: string) => void;
  onUiPhase: (phase: string, lastAction: string) => void;
  log: (level: "INFO" | "WARN" | "RESET" | "ERROR", scope: string, message: string) => void;
  recordEvent: (
    level: "INFO" | "WARN" | "RESET" | "ERROR",
    scope: string,
    message: string,
    kind: "deep" | "guard" | "conclude",
    data?: Record<string, unknown>,
  ) => void;
}

export interface DeepSessionResult {
  exitReason: string;
  shouldParkForPass2: boolean;
  segments: number;
  hotForked: boolean;
}

export interface TeamSessionContext {
  challenge: Challenge;
  challengeDir: string;
  store: ChallengeStateStore;
  preflight: PreflightResult;
  slotId: number;
  pass: 1 | 2;
  maxActiveWorkers: number;
  maxWarmWorkers: number;
  pass2ForceSniper: boolean;
  /** 可选指定 Team Lead 模型档位（"sniper" 允许 Pass 1 / mission 启用强脑 Lead + 快手队友异构分工） */
  teamLeadTier?: "executor" | "sniper";
  /** 反应式自动唤醒心跳停滞告警阈值（毫秒，默认 300000ms；成员无心跳/工具活动超阈才唤醒 Lead） */
  autoWakeStallThresholdMs?: number;
  /** 反应式自动唤醒内部事件等待切片（秒，默认 60s；成员活跃时切片超时静默续等，不烧 Lead 回合） */
  autoWakePollSliceSec?: number;
  /** 是否开启离线评测模式（同步注入静态 System Prompt 离线约束） */
  offline?: boolean;
  externalAbortSignal?: AbortSignal;
  /** 可选覆盖 Team Lead 静态系统提示词（如 mission 自主评估模式使用无 Flag 语义提示词） */
  leadSystemPromptOverride?: string;
  getDeadlineMs: () => number;
  consumeContextResetFlag: () => boolean;
  /** 预算检查点回调：由调度器注入基于确定性进展快照的续期评估（team 模式接入统一预算机制） */
  evaluateBudgetCheckpoint?: (trigger: string) => void;
  getWorkerContextTokens: (workerId: string) => number;
  spawnWorker: (
    workerId: string,
    opts?: {
      role?: "executor" | "sniper";
      laneIndex?: number;
      maxTurns?: number;
      isolatePeerWorkers?: boolean;
      workerDir?: string;
      sessionDir?: string;
      forkFromSessionPath?: string;
      resumeSessionPath?: string;
      collabRole?: "lead" | "member";
      collabMode?: "team" | "clean";
      readOnly?: boolean;
      systemPromptOverride?: string;
      getBudgetSuffix?: () => string;
      onCollab?: (subPath: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>;
      onToolActivity?: (toolName: string, action: string) => void;
    },
  ) => Promise<PiRpcWorker>;
  concludeWorker: (worker: PiRpcWorker, workerId: string, reason: string, timeoutMs?: number) => Promise<void>;
  cleanupWorker: (worker: PiRpcWorker) => Promise<void>;
  onWorkerErrorTag: () => void;
  /** 可选：上报真实执行异常文本，供无 Flag 评估模式诚实标记 error 而非误报 completed_no_findings */
  onWorkerError?: (message: string) => void;
  onUiPhase: (phase: string, lastAction: string) => void;
  log: (level: "INFO" | "WARN" | "RESET" | "ERROR", scope: string, message: string) => void;
  recordEvent: (
    level: "INFO" | "WARN" | "RESET" | "ERROR",
    scope: string,
    message: string,
    kind: "team" | "guard" | "conclude",
    data?: Record<string, unknown>,
  ) => void;
  /** 将 CollabRuntime 绑定给当前挑战的外部验收/循环告警/指令回调，使外部事件能即时唤醒 team_wait */
  bindRuntimeHooks?: (hooks: {
    onExternalEvent: (
      kind:
        | "flag_accepted"
        | "all_flags_captured"
        | "finding_recorded"
        | "external_directive"
        | "milestone"
        | "credential"
        | "pivot"
        | "worker_loop_alert",
      summary: string,
      workerId?: string,
    ) => void;
  } | null) => void;
}

export interface TeamSessionResult {
  exitReason: string;
  shouldParkForPass2: boolean;
  spawns: number;
  forks: number;
  messages: number;
  hotForked: boolean;
}

export interface StrategyHooks {
  buildSystemPrompt?: (domain: ChallengeDomain) => string;
  preflight?: (ch: Challenge, started: StartResult, store: ChallengeStateStore) => Promise<PreflightResult>;
  warmConclude?: (
    worker: PiRpcWorker,
    store: ChallengeStateStore,
    reason: string,
    timeoutMs?: number,
  ) => Promise<ConcludeReport | null>;
  fallbackConclude?: (workerId: string, store: ChallengeStateStore, crashReason: string) => Promise<ConcludeReport | null>;
  reason?: (
    ch: Challenge,
    store: ChallengeStateStore,
    hasUnstartedChallenges: boolean,
    meta?: ReasonRunMeta,
  ) => Promise<ReasonDecision>;
  /** 持续在线 Lead 活协作入口（由 Lead 自主驱动 spawn / wait / steer / stop / read_file） */
  runLeadSession?: (ctx: LiveLeadContext) => Promise<LiveLeadResult>;
  /** 长程单主控连续上下文入口（直接持全套执行工具 + 650k 连续上下文 + 原生 delegate 按需并行） */
  runDeepSession?: (ctx: DeepSessionContext) => Promise<DeepSessionResult>;
  /** Collab V2 团队协作入口（全能型 Pi Lead + 三态热保活池 + 原生 --fork + 策略分层双向信箱 + 共享 DAG 任务板） */
  runTeamSession?: (ctx: TeamSessionContext) => Promise<TeamSessionResult>;
}

export type FailureTag =
  | "RECON_MISS"
  | "TOOL_GAP"
  | "PTY_DROP"
  | "PLATFORM_ERROR"
  | "CTX_LOSS"
  | "LOOP_STUCK"
  | "WAF_BLOCK";

export interface ChallengeRunSummary {
  unique_code: string;
  name: string;
  domain: ChallengeDomain;
  flag_count: number;
  accepted_flags: number;
  /** 终态复盘观测：距最近一次实质进展的秒数（仅未完成的 completed/timeout 记录，不改变验收） */
  last_progress_age_sec?: number;
  /** 终态复盘分类（观测维度，不是失败标签） */
  progress_end_class?: ProgressEndClass;
  /** 跨 Pass 累计真实占槽时间（Active time，单位秒，绝不因 Pass 2 覆盖 Pass 1 而丢失） */
  elapsed_sec: number;
  /** 实际执行的尝试轮次（Pass 1=1，Pass 1+2=2） */
  attempts?: number;
  /** 首次开始到末次结束的总跨度（含轮间排队等待时间，单位秒） */
  wall_span_sec?: number;
  /** 轮间排队等待时间（wall_span_sec - elapsed_sec，单位秒） */
  queue_sec?: number;
  prompt_tokens: number;
  cached_tokens: number;
  completion_tokens: number;
  resets: number;
  hot_forked: boolean;
  failure_tags: FailureTag[];
}
