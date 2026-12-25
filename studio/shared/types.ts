/**
 * Fruit Studio 跨前后端共享的数据契约（防御性只读协议）。
 * 严格面向磁盘落盘文件（runs/*、skills/*.md、config/profiles.yaml），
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
  runId: string;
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

export interface RunDetail extends RunOverview {
  targets: TargetSummary[];
  recentEvents: RunEventItem[];
  hasSummaryMd: boolean;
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
  severity: "critical" | "high" | "medium" | "info";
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
  artifacts: ArtifactEntry[];
  runEvents: RunEventItem[];
}
