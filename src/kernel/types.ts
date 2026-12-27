/**
 * Fruit 核心领域数据契约：
 * 统一定义 TSecBench 题目模型、硬资产注册表（`assets.json`）、配置档（`profiles.yaml`）、
 * Worker 隔离配置、Depth=1 委派协议、L0 遥测与节奏同步响应、以及策略层钩子（`StrategyHooks`）接口。
 */
import type { PiRpcWorker } from "./pi_runner.js";
import type { EnvironmentConstraints } from "./scope_policy.js";
import type { ChallengeStateStore } from "./state_store.js";

export type ChallengeDomain =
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
  /** 编排模式：lead（持续在线 Lead 活协作池）或 waves（传统双阶段波次接力，保留用于对照实验） */
  orchestration?: "lead" | "waves";
  /** Lead 活协作模式下单题允许同时运行的执行 Worker 硬上限（默认 5） */
  maxLiveWorkers?: number;
  contextResetTokens: number;
  maxTurnsWeb: number;
  maxTurnsBinary: number;
  stage1StallTurns?: number;
  waveStallTurns?: number;
  singleFlagProgressBonusSec?: number;
  enableCodemode?: boolean;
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
  workerDir: string;
  roDir: string;
  artifactsDir: string;
  allowedTargets: string[];
  forbiddenHosts: string[];
  /** 可选显式授权主机白名单（仅由用户可信参数注入，模型输出绝不可修改；非空时执行 Fail-Closed） */
  allowedHosts?: string[];
  /** 可选 Layer 2 环境约束覆盖（缺省全开，绝不影响 Layer 1 运行时安全底线） */
  environmentConstraints?: EnvironmentConstraints;
  domain: ChallengeDomain;
  maxNoProgressTurns: number;
  flagPattern?: string;
  isSubagent?: boolean;
  /** clean 独立上下文模式下物理隔离其他 Worker 的私人目录与 .pinwhy/ 主观图谱 */
  isolatePeerWorkers?: boolean;
  maxTurns?: number;
}

export type DelegateContextMode = "clean" | "shared_facts";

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
  role: "executor" | "conclude" | "reasoner" | "advisor" | "subagent" | "sniper";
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
  domain: ChallengeDomain;
  briefing: string;
  sopFile?: string;
  downloadedFiles: string[];
}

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
  dead_ends: Array<{ title: string; detail: string; evidence_artifact: string }>;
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
}

export type ProgressVerdict = "breakthrough" | "narrowing" | "stagnant";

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
  /** 距离上一次里程碑/有效突破已经空跑的轮次，帮助 Lead 识别卡死分支 */
  turns_since_milestone?: number;
  /** 本 Worker 已触发的 doom_steer 次数（>0 说明正在重复撞墙） */
  doom_steers?: number;
  elapsed_sec: number;
  last_action?: string;
  /** 最近 3 条真实工具动作摘要，供 Lead 在 wait_events 时识别空转或进展以便果断 steer/stop */
  recent_actions?: string[];
  /** 最后一次工具调用的真实输出微摘要（<=140字），让 Lead 无需猜就能看清活 Worker 是否卡死 */
  last_result_preview?: string;
  /** 运行中 Worker 的实时最近 6 步轨迹文件（可用 read_file 直接透视） */
  live_trace_path?: string;
  /** 已结束 Worker 的单行回执精华（替代冗长历史动作，抑制 Shared Echo 与 O(N^2) 膨胀） */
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
    | "worker_struggling"
    | "flag_accepted"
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
    representation_reset_hint?: string;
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
  pass: 1 | 2;
  hasUnstartedChallenges: boolean;
  onLeadEvent?: (action: string, data?: Record<string, unknown>) => void;
}

export interface LiveLeadResult {
  status: "done" | "park" | "exhausted" | "timeout" | "error";
  rationale: string;
  files_inspected: string[];
  turns: number;
}

export interface StrategyHooks {
  buildSystemPrompt?: (domain: ChallengeDomain) => string;
  preflight?: (ch: Challenge, started: StartResult, store: ChallengeStateStore) => Promise<PreflightResult>;
  warmConclude?: (worker: PiRpcWorker, store: ChallengeStateStore, reason: string) => Promise<ConcludeReport | null>;
  fallbackConclude?: (workerId: string, store: ChallengeStateStore, crashReason: string) => Promise<ConcludeReport | null>;
  reason?: (
    ch: Challenge,
    store: ChallengeStateStore,
    hasUnstartedChallenges: boolean,
    meta?: ReasonRunMeta,
  ) => Promise<ReasonDecision>;
  /** 持续在线 Lead 活协作入口（由 Lead 自主驱动 spawn / wait / steer / stop / read_file） */
  runLeadSession?: (ctx: LiveLeadContext) => Promise<LiveLeadResult>;
}

export type FailureTag =
  | "RECON_MISS"
  | "TOOL_GAP"
  | "PTY_DROP"
  | "CTX_LOSS"
  | "LOOP_STUCK"
  | "WAF_BLOCK";

export interface ChallengeRunSummary {
  unique_code: string;
  name: string;
  domain: ChallengeDomain;
  flag_count: number;
  accepted_flags: number;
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
