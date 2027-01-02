/**
 * Fruit Studio 跨前后端共享的数据契约（防御性只读协议）。
 * 严格面向磁盘落盘文件（runs/*、src/skills/*.md、config/profiles.yaml），
 * 不依赖也不引用 Fruit 内核源码，确保内核独立升级时面板零侵入、向前兼容。
 */

export interface StudioHealth {
  ok: boolean;
  runsDir: string;
  runsDirExists: boolean;
  fruitRoot?: string;
  serverTime: string;
  version: string;
}

export interface TargetSummary {
  unique_code: string;
  name: string;
  domain: string;
  mode?: "benchmark" | "mission";
  mission_outcome?: string;
  termination_reason?: string;
  release_status?: string;
  verified_findings?: number;
  unverified_leads?: number;
  flag_count: number;
  accepted_flags: number;
  elapsed_sec: number;
  prompt_tokens: number;
  cached_tokens: number;
  completion_tokens: number;
  resets: number;
  hot_forked: boolean;
  failure_tags: string[];
  has_pinwhy?: boolean;
  has_pivots?: boolean;
  credentials_count?: number;
  internal_hosts_count?: number;
  pocs_count?: number;
  updated_at?: number;
}

export interface RunOverview {
  activityAt?: number;
  awaitingResult?: boolean;
  runId: string;
  title?: string;
  targetCode?: string;
  hasReport?: boolean;
  mode?: "benchmark" | "mission";
  missionOutcome?: string;
  terminationReason?: string;
  releaseStatus?: string;
  verifiedFindings?: number;
  unverifiedLeads?: number;
  status: "running" | "completed" | "interrupted" | "unknown";
  profile?: string;
  model?: string;
  updatedAt: string;
  wallElapsedSec?: number;
  targetsTotal: number;
  targetsSolved: number;
  targetsPartial: number;
  flagsCaptured: number;
  flagsTotal: number;
  scorePct: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  cacheHitRatePct: number;
  failureBreakdown: Record<string, number>;
  domainBreakdown: Array<{
    domain: string;
    total: number;
    solved: number;
    flagsCaptured: number;
    flagsTotal: number;
  }>;
}

export interface RunEventItem {
  ts: number;
  level: string;
  scope: string;
  message: string;
  runId?: string;
}

export interface ActiveLaneItem {
  targetCode: string;
  domain: string;
  workerId: string;
  lastTool?: string;
  lastSummary: string;
  acceptedFlags: number;
  flagCount: number;
  elapsedSec: number;
  cacheRatePct: number;
  updatedAt: number;
}

export interface RunDetail extends RunOverview {
  targets: TargetSummary[];
  recentEvents: RunEventItem[];
  activeLanes: ActiveLaneItem[];
  hasSummaryMd: boolean;
}

export type DiffCategory =
  | "fixed"
  | "regressed"
  | "improved"
  | "degraded"
  | "same_solved"
  | "same_unsolved"
  | "base_only"
  | "head_only";

export interface RunDiffRow {
  unique_code: string;
  domain: string;
  category: DiffCategory;
  base: TargetSummary | null;
  head: TargetSummary | null;
  deltaFlags: number;
  deltaElapsedSec: number;
  deltaTokens: number;
  deltaCachePct: number;
}

export interface RunDiffData {
  baseRun: RunOverview;
  headRun: RunOverview;
  summary: {
    commonTargets: number;
    fixedCount: number;
    regressedCount: number;
    improvedCount: number;
    degradedCount: number;
    bothSolvedCount: number;
    bothUnsolvedCount: number;
    baseOnlyCount: number;
    headOnlyCount: number;
    deltaFlags: number;
    deltaScorePct: number;
    deltaCacheRatePct: number;
    deltaPromptTokens: number;
  };
  rows: RunDiffRow[];
}

export type TriageReason =
  | "LOOP_STUCK"
  | "WAF_BLOCKED"
  | "GUARD_TRIP"
  | "VERIFIER_DOWNGRADE"
  | "TOOL_ERROR"
  | "PARTIAL_PROGRESS"
  | "NO_MILESTONE"
  | "OTHER";

export interface TriageTargetItem {
  unique_code: string;
  domain: string;
  accepted_flags: number;
  flag_count: number;
  elapsed_sec: number;
  prompt_tokens: number;
  cache_rate_pct: number;
  primaryReason: TriageReason;
  primaryLabel: string;
  failureTags: string[];
  downgradedCount: number;
  errorRequests: number;
  guardTotal: number;
  lastCheckpoint?: string;
  turningPoints: string[];
}

export interface RunTriageData {
  runId: string;
  totalTargets: number;
  unsolvedCount: number;
  partialCount: number;
  clusters: Array<{
    reason: TriageReason;
    label: string;
    count: number;
    targets: string[];
  }>;
  items: TriageTargetItem[];
}

export type LauncherAction = "run" | "mission" | "doctor" | "clean";

export interface LauncherRunRequest {
  action: LauncherAction;
  profile?: "eco" | "balanced" | "max" | "debug";
  runId?: string;
  resumeRunId?: string;
  only?: string;
  maxConcurrency?: number;
  baseUrl?: string;
  /** 仅注入子进程内存环境变量，绝不落盘、绝不记录日志、绝不回显给前端 */
  token?: string;
  /** 实战自主评估任务参数（action === "mission" 时使用） */
  description?: string;
  target?: string;
  repo?: string;
  /** 由 /api/launcher/upload 落盘到 .studio/uploads/<draftId> 的附件目录（绝不写入 runs/） */
  attachmentsDir?: string;
  goal?: string;
  domain?: "web" | "binary_pwn" | "java_audit" | "intranet_pivot" | "cloud_k8s" | "waf_evasion";
  allowHosts?: string;
  denyHosts?: string;
  budgetSec?: number;
  maxWaves?: number;
}

export interface UploadedAttachment {
  draftId: string;
  draftDir: string;
  name: string;
  path: string;
  size: number;
}

export interface LauncherJobSummary {
  id: string;
  action: LauncherAction;
  status: "running" | "exited" | "stopped" | "failed";
  pid?: number;
  runId?: string;
  profile?: string;
  commandPreview: string;
  startedAt: number;
  endedAt?: number;
  exitCode?: number | null;
  signal?: string | null;
  logCount: number;
}

export interface LauncherJobDetail extends LauncherJobSummary {
  logs: Array<{ ts: number; stream: "stdout" | "stderr" | "system"; text: string }>;
}

export interface LauncherEnvHints {
  hasEnvFile: boolean;
  hasBenchmarkToken: boolean;
  hasBenchmarkBaseUrl: boolean;
  benchmarkBaseUrl?: string;
  hasLlmKey: boolean;
  llmModel?: string;
}

export interface DashboardTokenBucket {
  label: string;
  runId: string;
  model: string;
  uncachedInput: number;
  cachedRead: number;
  output: number;
  total: number;
  cacheRatePct: number;
}

export interface GlobalFindingItem {
  id: string;
  runId: string;
  targetCode: string;
  domain: string;
  kind: "flag" | "milestone" | "primitive" | "pivot";
  severity: "critical" | "high" | "medium" | "low" | "info";
  title: string;
  summary: string;
  source: string;
  ts: number;
}

export interface DashboardData {
  activeRunsCount: number;
  totalRunsCount: number;
  totalTargetsCount: number;
  solvedTargetsCount: number;
  totalFlagsCaptured: number;
  totalFlagsCount: number;
  totalAssetNodes: number;
  totalCredentials: number;
  totalPivots: number;
  totalPromptTokens: number;
  totalCachedTokens: number;
  totalCompletionTokens: number;
  overallCacheRatePct: number;
  models: Array<{
    model: string;
    runs: number;
    promptTokens: number;
    cachedTokens: number;
    completionTokens: number;
    cacheRatePct: number;
  }>;
  tokenChart: DashboardTokenBucket[];
  recentActivity: RunEventItem[];
  recentFindings: GlobalFindingItem[];
  missionFindings: GlobalFindingItem[];
  runs: RunOverview[];
}

export interface GlobalAssetsData {
  runId: string;
  counts: {
    targets: number;
    pivots: number;
    internalHosts: number;
    credentials: number;
    endpoints: number;
    pocs: number;
  };
  targets: Array<{ runId: string; targetCode: string; domain: string; alias: string; addr: string; active: boolean; fingerprint?: string }>;
  pivots: Array<{ runId: string; targetCode: string } & PivotRecord>;
  internalHosts: Array<{ runId: string; targetCode: string } & InternalHostRecord>;
  credentials: Array<{ runId: string; targetCode: string } & CredentialRecord>;
  endpoints: Array<{ runId: string; targetCode: string } & EndpointRecord>;
  pocs: Array<{ runId: string; targetCode: string; path: string }>;
}

export interface SkillCardItem {
  name: string;
  fileName: string;
  bytes: number;
  limitBytes: number;
  content: string;
}

export interface SystemConfigData {
  fruitRoot: string | null;
  skills: SkillCardItem[];
  profilesYaml: string | null;
}

export interface TargetAliasRecord {
  alias: string;
  addr: string;
  epoch: number;
  active: boolean;
}

export interface ServiceRecord {
  target_alias: string;
  host: string;
  port: number;
  proto: string;
  epoch: number;
  banner?: string;
  fingerprint?: string;
  waf_detected?: boolean;
}

export interface EndpointRecord {
  target_alias: string;
  method: string;
  path: string;
  status?: number;
  note?: string;
}

export interface CredentialRecord {
  kind: string;
  principal: string;
  secret: string;
  secret_hash?: string;
  scope: string;
  source?: string;
  epoch?: number;
  ts?: number;
}

export interface InternalHostRecord {
  ip: string;
  epoch: number;
  ports?: number[];
  source: string;
  ts?: number;
}

export interface PivotRecord {
  host: string;
  access: string;
  via?: string;
  pty_session?: string;
  reachable_subnets?: string[];
  flags_claimed?: number;
  note?: string;
  epoch: number;
  ts?: number;
}

export interface MilestoneRecord {
  kind: string;
  summary: string;
  source: string;
  epoch: number;
  ts: number;
}

export interface PrimitiveRecord {
  kind: string;
  command: string;
  summary: string;
  workerId: string;
  epoch: number;
  ts: number;
}

export interface FlagRecord {
  flag_value: string;
  status: string;
  source: string;
  ts: number;
}

export interface TargetAssets {
  unique_code: string;
  instance_epoch: number;
  flag_count: number;
  targets: TargetAliasRecord[];
  services: ServiceRecord[];
  endpoints: EndpointRecord[];
  credentials: CredentialRecord[];
  internal_hosts: InternalHostRecord[];
  pivots: PivotRecord[];
  forbidden_hosts: string[];
  flags: FlagRecord[];
  milestones: MilestoneRecord[];
  primitives: PrimitiveRecord[];
  pocs: string[];
}

export interface PinwhyNodeRecord {
  id: string;
  seq: number;
  type: string;
  title: string;
  detail?: string;
  status?: string | null;
  confidence?: string | null;
  author?: string;
  assignee?: string;
  ts: number;
  hot: boolean;
  reopened: boolean;
  downgraded: boolean;
  evidence?: string;
}

export interface PinwhyEdgeRecord {
  id: string;
  from: string;
  to: string;
  kind: string;
}

export interface PinwhyCheckpointRecord {
  id: string;
  summary: string;
  trigger?: string;
  ts: number;
}

export interface PinwhyGraphData {
  nodes: PinwhyNodeRecord[];
  edges: PinwhyEdgeRecord[];
  checkpoints: PinwhyCheckpointRecord[];
  counts: {
    total: number;
    goals: number;
    facts: number;
    hypotheses: number;
    intents: number;
    findings: number;
    dead: number;
    hot: number;
    downgraded: number;
    reopened: number;
  };
}

export interface TraceLaneEvent {
  seq: number;
  ts: number;
  workerId: string;
  kind: "tool_call" | "tool_result" | "assistant" | "error" | "system";
  toolName?: string;
  summary: string;
  detail?: string;
  isError?: boolean;
  durationMs?: number;
}

export interface TrajectoryToolCall {
  callId: string;
  toolName: string;
  summary: string;
  args: unknown;
  output?: string;
  isError: boolean;
  startTs: number;
  endTs?: number;
  durationMs?: number;
}

export interface TrajectoryStep {
  stepNo: number;
  workerId: string;
  ts: number;
  model?: string;
  stopReason?: string;
  durationMs?: number;
  userPrompt?: string;
  thinking?: string;
  assistantText?: string;
  errorMessage?: string;
  usage?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    reasoning: number;
    totalTokens: number;
  };
  toolCalls: TrajectoryToolCall[];
}

export interface TelemetryByKey {
  key: string;
  requests: number;
  errors: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  cacheRatePct: number;
  avgTtftMs: number;
  avgTotalMs: number;
}

export interface CachePulsePoint {
  seq: number;
  ts: number;
  workerId: string;
  role: string;
  uncachedTokens: number;
  cachedTokens: number;
  completionTokens: number;
  cacheRatePct: number;
  totalMs: number;
  isError: boolean;
}

export interface SwarmLaneSpan {
  workerId: string;
  role: string;
  startTs: number;
  endTs: number;
  requests: number;
  errors: number;
  promptTokens: number;
  cachedTokens: number;
  cacheRatePct: number;
  hasConclude: boolean;
}

export interface TargetTelemetry {
  totalRequests: number;
  errorRequests: number;
  retries: number;
  fallbacks: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  cacheRatePct: number;
  avgTtftMs: number;
  p95TotalMs: number;
  guards: Record<string, number>;
  byRole: TelemetryByKey[];
  byWorker: TelemetryByKey[];
  byModel: TelemetryByKey[];
  pulse: CachePulsePoint[];
  swarmSpans: SwarmLaneSpan[];
  recentCalls: Array<{
    ts: number;
    workerId: string;
    role: string;
    model: string;
    status: number;
    promptTokens: number;
    cachedTokens: number;
    completionTokens: number;
    ttftMs: number;
    totalMs: number;
    guards?: string[];
    error?: string;
  }>;
}

export interface ArtifactEntry {
  relPath: string;
  category: "artifact" | "ro" | "poc" | "worker_script" | "stderr";
  sizeBytes: number;
  mtimeMs: number;
}

export interface MissionFindingDetail {
  id: string;
  title: string;
  severity: "critical" | "high" | "medium" | "low" | "info";
  target?: string;
  summary: string;
  evidencePath?: string;
  reproducer?: string;
  source?: string;
  ts?: number;
}

export interface MissionResultSummary {
  missionId: string;
  goal: string;
  domain: string;
  assessmentOutcome: string;
  terminationReason?: string;
  releaseStatus?: string;
  elapsedSec: number;
  verifiedFindings: MissionFindingDetail[];
  unverifiedLeads: Array<{ title: string; detail?: string }>;
}

export type MissionEventType = 'start'|'end'|'cleanup'|'guard'|'summary'|'fallback'|'reset'|'worker'|'error'|'warning'|'finding'|'info';
export interface MissionEvent {
  ts:number;
  type:MissionEventType;
  severity:'info'|'warning'|'error';
  offset:number;
  stop?:string;
  release?:string;
  elapsed?:number;
}
export interface MissionActivity {
  events:MissionEvent[];
  truncated:boolean;
  invalid:number;
}

export interface TargetDetail {
  runId: string;
  summary: TargetSummary;
  assets: TargetAssets;
  pinwhy: PinwhyGraphData;
  telemetry: TargetTelemetry;
  lanes: {
    workers: string[];
    events: TraceLaneEvent[];
    totalScanned: number;
  };
  trajectory: {
    workers: Array<{ workerId: string; steps: number; toolCalls: number; errors: number; totalTokens: number }>;
    steps: TrajectoryStep[];
    totalDurationMs: number;
    totalToolCalls: number;
    totalErrors: number;
  };
  artifacts: ArtifactEntry[];
  runEvents: RunEventItem[];
  activity?:MissionActivity;
  /** Mission 模式下由 Engine 原生生成的 report.md（单一事实源） */
  nativeReport?: string;
  /** Mission 模式下由 Engine 落盘的结构化评估结果 */
  missionResult?: MissionResultSummary;
}

export type FindingReviewStatus = "pending" | "confirmed" | "dismissed";

export interface FindingReviewRecord {
  findingId: string;
  runId: string;
  targetCode: string;
  status: FindingReviewStatus;
  note: string;
  reviewer: string;
  updatedAt: number;
}

export interface ChatCitation {
  runId: string;
  targetCode: string;
  label: string;
}

export interface ChatListQuery {
  runId?: string;
  targetCode?: string;
  query?: string;
  archived?: boolean;
  favorites?: boolean;
  offset?: number;
  limit?: number;
}

export interface ChatSessionPatch {
  title?: string;
  pinned?: boolean;
  archived?: boolean;
}

export interface ChatSessionSummary {
  pinned: boolean;
  archived: boolean;
  id: string;
  title: string;
  runId?: string;
  targetCode?: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
}

export interface ChatMessageRecord {
  favorite: boolean;
  id: string;
  sessionId: string;
  role: "user" | "assistant";
  content: string;
  citations: ChatCitation[];
  model?: string;
  createdAt: number;
}

export interface ChatReply {
  session: ChatSessionSummary;
  userMessage: ChatMessageRecord;
  assistantMessage: ChatMessageRecord;
}

export interface ChatSessionDetail {
  session: ChatSessionSummary;
  messages: ChatMessageRecord[];
}

export interface AuditLogEntry {
  id: number;
  ts: number;
  actor: string;
  action: string;
  resource: string;
  detail: Record<string, unknown>;
}
