/**
 * Fruit 核心领域数据契约：
 * 统一定义 TSecBench 题目模型、硬资产注册表（`assets.json`）、配置档（`profiles.yaml`）、
 * Worker 隔离配置、Depth=1 委派协议、L0 遥测与节奏同步响应、以及策略层钩子（`StrategyHooks`）接口。
 */
import type { PiRpcWorker } from "../runtime/pi_runner.js";
import type { EnvironmentConstraints } from "../security/scope_policy.js";
import type { ChallengeStateStore } from "../state/state_store.js";

export type ChallengeDomain =
  | "general"
  | "web"
  | "binary_pwn"
  | "reverse"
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

export interface ArtifactRefAsset {
  path: string;
  note?: string;
  author: string;
  ts: number;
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
  attempts?: AttemptAsset[];
  pocs: string[];
  artifact_refs?: ArtifactRefAsset[];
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
  /** Pass 2 异构 peer 模型（默认取环境变量 FRUIT_PASS2_MODEL；至少 1 个 peer 换模型家族） */
  pass2HeterogeneousModel?: string;
  /** 编排模式：team（默认，Collab V2 全能型 Pi Lead + 热池/分叉/双向信箱）、deep（单主控连续上下文）或 waves（传统波次） */
  orchestration?: "team" | "deep" | "waves";
  /** Team 协作模式下单题允许同时运行的执行队友硬上限（默认 5） */
  maxLiveWorkers?: number;
  /** Collab V2 Team Lead 默认档位（可选 "sniper" 让强模型统筹拆解与核验、默认主模型执行队友，环境变量 FRUIT_TEAM_LEAD_TIER 可覆盖） */
  teamLeadTier?: "executor" | "sniper";
  contextResetTokens: number;
  maxTurnsWeb: number;
  maxTurnsBinary: number;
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
  /** Collab V2 团队协作角色（lead 加载 team-collab，member/peer 加载 team-member 扩展） */
  collabRole?: "lead" | "member" | "peer";
  /** Collab V2 成员协作模式（team 允许点对点互通与共享任务板，clean 物理锁死仅与 lead 单线互通） */
  collabMode?: "team" | "clean";
  /** 物理只读调研成员标志（仅暴露 read/grep/find/ls + send_message，禁用 bash/write/edit/pty/codemode，零副作用并发审计） */
  readOnly?: boolean;
  /** L0 视角锁任务 ID：未完成前由 env-and-scope-guard 拦截黑盒 fuzz/注入工具（单模型 Pass 2 兜底） */
  perspectiveLockTaskId?: string;
  /** Lead 同态分叉标志：仅从 Lead 派生的 team_fork 分支启用，与 Lead 对齐静态工具 Schema 保 Token-0 KV-Cache（扩展层+L0 双层锁死 Depth=1） */
  forkHomomorphicTools?: boolean;
  /** 分叉源会话头记录的 `<cwd>`（仅用于对齐系统提示词 `<cwd>` 段保 Token-0 KV-Cache；工具实际执行目录仍严格为本 Worker 的 `workerDir`） */
  forkSourceCwd?: string;
  /** Worker 专属进程标记（所有子进程继承，用于兜底校验进程归属） */
  processTag?: string;
  /** 是否已在独立 Linux user+PID namespace 中运行 */
  processNamespaceIsolated?: boolean;
  /** 本 Worker 的 bash/pty 子进程原生 OS 沙箱模式（bwrap / seatbelt / none，用于审计与按实生效等级松绑正则） */
  osSandboxMode?: "bwrap" | "seatbelt" | "none";
  /** 是否已由 OS 内核对静态无靶机离线题物理断网（保留独立 localhost/127.0.0.1） */
  osNetIsolated?: boolean;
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
  /** 是否有外部协作事件/未读信箱需要立即唤醒（用于避免后台 bash 等待阻塞队友消息或 AUTO-WAKE） */
  hasExternalWake?: boolean;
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

export type FailureClass = "access_denied" | "unmet_precondition" | "no_observable_effect" | "input_rejected" | "verified_mitigated";

export interface ConcludeReport {
  confirmed_facts: Array<{
    title: string;
    detail: string;
    evidence_artifact: string;
    /** 可选：该更精确事实取代的既有 Pinwhy 事实 ID（如 ["f4"]），仅在通过 EvidenceGate 后将旧节点标为 superseded */
    supersedes?: string | string[];
  }>;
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
  /** 可选：本轮已查明或解决的既有 [BLOCKING] 阻塞异常 ID，将原节点由 open 转为 done 消除僵尸阻塞 */
  resolved_blockers?: Array<string | { id: string; reason?: string; evidence_artifact?: string }>;
  open_leads: Array<{ title: string; detail: string }>;
  artifact_refs: Array<string | { path: string; note?: string }>;
}

export interface PinwhyFrontierMetrics {
  confirmedFacts: number;
  deadEnds: number;
  openHypotheses: number;
  openIntents: number;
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
/** 历史 run 离线报告兼容类型（新运行不再输出机械进展分类） */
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
  /** 可选：Trigger B 异步停滞 Critic 触发阈值覆盖（默认 28 轮 / 8 分钟 / 剩余 > 5 分钟） */
  criticStagnationTurns?: number;
  criticStagnationMinElapsedMs?: number;
  criticStagnationMinRemainingMs?: number;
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

export type CriticTrigger = "pass2_handoff" | "stagnation";
export type CriticVerdict = "on_track" | "needs_second_opinion";

export interface CriticRunInput {
  trigger: CriticTrigger;
  pass: 1 | 2;
  /** 可选：当前工作量节律上下文摘要（用于 Trigger B 异步语义体检） */
  recentSummary?: string;
  /** 可选：外层取消信号，Pass 结束或主动中止时立即中断在途请求 */
  signal?: AbortSignal;
}

export interface CriticRunResult {
  ok: boolean;
  /** 语义体检裁决：Trigger B 判定 `on_track` 时静默放行，绝不打断正在稳步推进的 Lead */
  verdict?: CriticVerdict;
  briefMarkdown?: string;
  /** Critic 独立核验后识别出的已穷尽路径（供 L0 经 EvidenceGate 沉淀至 Pinwhy 活工作记忆） */
  exhaustedPaths?: string[];
  reason?: string;
  durationMs: number;
  filesInspected: string[];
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
  /** 可选：Trigger B 异步停滞 Critic 触发阈值覆盖（默认 28 轮 / 8 分钟 / 剩余 > 5 分钟） */
  criticStagnationTurns?: number;
  criticStagnationMinElapsedMs?: number;
  criticStagnationMinRemainingMs?: number;
  /** 是否开启离线评测模式（同步注入静态 System Prompt 离线约束） */
  offline?: boolean;
  externalAbortSignal?: AbortSignal;
  /** 可选覆盖 Team Lead 静态系统提示词（如 mission 自主评估模式使用无 Flag 语义提示词） */
  leadSystemPromptOverride?: string;
  getDeadlineMs: () => number;
  consumeContextResetFlag: () => boolean;
  getWorkerContextTokens: (workerId: string) => number;
  /** 可选：会话树原地回溯后清零该 Worker 的 L2 粘性掩码切点 */
  resetWorkerMaskState?: (workerId: string) => void;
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
      /** fork 分叉时继承父会话的 L2 粘性掩码切点与水位，首轮即命中父会话 KV-Cache */
      inheritMaskFromWorkerId?: string;
      /** 是否存在待投递的外部协作事件/信箱消息（供后台 bash 等待循环及时让出控制权） */
      hasExternalWake?: () => boolean;
      /** 后台 bash 作业静默等待期保活心跳，防 Lead 误判 `worker_stall` */
      onBackgroundHeartbeat?: (activeBgJobs: number) => void;
      collabRole?: "lead" | "member" | "peer";
      collabMode?: "team" | "clean";
      readOnly?: boolean;
      modelId?: string;
      perspectiveLockTaskId?: string;
      forkHomomorphicTools?: boolean;
      forkSourceCwd?: string;
      systemPromptOverride?: string;
      getBudgetSuffix?: () => string;
      getExtraTeamSync?: () => string[];
      /** 可选：为同会话压缩重注当前活跃团队池与共享任务板快照（仅 Lead 传入） */
      getCompactionTeamContext?: () => string;
      /** 可选：接收 L0 绑定的受控原地升档触发器（停滞体检需要第二视角时触发） */
      onBindEscalation?: (
        trigger: (reason: "critic_needs_second_opinion" | "manual_lead") => Promise<boolean>,
      ) => void;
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
  /** 可选稀疏反锚定 Critic 回调（Fail-Open 软引导；用于 Pass 2 交接与单 Pass 停滞异步提醒） */
  runSparseCritic?: (input: CriticRunInput) => Promise<CriticRunResult>;
  /** 将 CollabRuntime 绑定给当前挑战的外部验收/循环告警/指令回调，使外部事件能即时唤醒 team_wait */
  bindRuntimeHooks?: (hooks: {
    onExternalEvent: (
      kind:
        | "flag_accepted"
        | "all_flags_captured"
        | "finding_recorded"
        | "external_directive"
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

export interface Pass2PerspectiveLock {
  mode: "logic_source_first";
  reason: string;
  requiredDimension: string;
  blockedTools: string[];
  pass1Attempts: number;
  blackboxAttempts: number;
  taskTitle: string;
  taskId?: string;
}

export interface Pass2SwarmContext {
  challenge: Challenge;
  challengeDir: string;
  store: ChallengeStateStore;
  preflight: PreflightResult;
  slotId: number;
  pass: 2;
  /** Pass 2 对等 peer 数量上限（由 profile.pass2Workers 决定并硬上限 4） */
  maxPeers: number;
  pass2ForceSniper: boolean;
  /** Pass 2 至少 1 个 peer 使用的异构模型（如 minimax-m4）；空则退回 L0 视角锁 */
  pass2HeterogeneousModel?: string;
  /** 是否开启离线评测模式 */
  offline?: boolean;
  externalAbortSignal?: AbortSignal;
  getDeadlineMs: () => number;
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
      collabRole?: "lead" | "member" | "peer";
      collabMode?: "team" | "clean";
      readOnly?: boolean;
      modelId?: string;
      perspectiveLockTaskId?: string;
      systemPromptOverride?: string;
      getBudgetSuffix?: () => string;
      getExtraTeamSync?: () => string[];
      onCollab?: (subPath: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>;
      onToolActivity?: (toolName: string, action: string) => void;
    },
  ) => Promise<PiRpcWorker>;
  cleanupWorker: (worker: PiRpcWorker) => Promise<void>;
  onWorkerErrorTag: () => void;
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
  /** 稀疏反锚定 Critic（每个 Pass 2 peer 停滞时按需拉取空白审查员） */
  runSparseCritic?: (input: CriticRunInput) => Promise<CriticRunResult>;
  /** 可选：稀疏 Critic 触发阈值覆盖（默认 28 tool calls / 8 分钟 / 剩余 > 5 分钟） */
  criticStagnationTurns?: number;
  criticStagnationMinElapsedMs?: number;
  criticStagnationMinRemainingMs?: number;
  bindRuntimeHooks?: (hooks: {
    onExternalEvent: (
      kind:
        | "flag_accepted"
        | "all_flags_captured"
        | "finding_recorded"
        | "external_directive"
        | "credential"
        | "pivot"
        | "worker_loop_alert",
      summary: string,
      workerId?: string,
    ) => void;
  } | null) => void;
}

export interface Pass2SwarmResult {
  exitReason: string;
  shouldParkForPass2: boolean;
  peers: number;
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
  /** 长程单主控连续上下文入口（直接持全套执行工具 + 650k 连续上下文 + 原生 delegate 按需并行） */
  runDeepSession?: (ctx: DeepSessionContext) => Promise<DeepSessionResult>;
  /** Collab V2 团队协作入口（全能型 Pi Lead + 三态热保活池 + 原生 --fork + 策略分层双向信箱 + 共享 DAG 任务板） */
  runTeamSession?: (ctx: TeamSessionContext) => Promise<TeamSessionResult>;
  /** Pass 2 多 peer 洁净分配入口（目标+KG 重置、最多 4 peer 通信与共享任务板、稀疏 Critic） */
  runPass2SwarmSession?: (ctx: Pass2SwarmContext) => Promise<Pass2SwarmResult>;
  /** 稀疏反锚定 Critic（软引导第二视角，Fail-Open，仅在 Pass 2 切入或长时间停滞时按需触发） */
  runSparseCritic?: (
    ch: Challenge,
    store: ChallengeStateStore,
    preflight: PreflightResult,
    input: CriticRunInput,
  ) => Promise<CriticRunResult>;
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
