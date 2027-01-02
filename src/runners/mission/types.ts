/**
 * 真实安全任务 Runner（`src/runners/mission/`）核心契约：
 * - 显式声明授权边界（targets / allowedHosts / deniedHosts / repoPath），模型输出绝不可扩大授权；
 * - 严格区分三维度结果：执行状态（ExecutionState）、停止原因（TerminationReason）与安全评估结论（MissionAssessmentOutcome），
 *   明确「未发现漏洞 != 任务失败」「发现单个漏洞 != 评估自动完成」。
 */
import type { ExecutionState, ReleaseStatus, TerminationReason } from "../../kernel/runtime/lifecycle.js";
import type { EnvironmentConstraints } from "../../kernel/security/scope_policy.js";
import type { ChallengeDomain } from "../../kernel/core/types.js";

export type FindingSeverity = "critical" | "high" | "medium" | "low" | "info";
export type FindingConfidence = "reproduced" | "confirmed" | "static-confirmed" | "suspected";

/** 真实安全评估结论（独立于进程退出状态与停止原因） */
export type MissionAssessmentOutcome =
  | "completed_with_findings"
  | "completed_no_findings"
  | "partial_budget_exhausted"
  | "cancelled"
  | "error";

export interface MissionSpec {
  missionId: string;
  goal: string;
  domain: ChallengeDomain;
  /** 显式授权的在线目标（URL 或 host:port） */
  targets: string[];
  /** 显式授权的主机白名单（由用户 targets + --allow-host 确定性派生，非空时 Layer 3 Fail-Closed） */
  allowedHosts: string[];
  /** 显式禁止的主机名单（Deny Overrides，永远高于 allowedHosts） */
  deniedHosts: string[];
  /** 可选本地只读代码仓库/目录路径（挂载为 ro/ 只读输入） */
  repoPath?: string;
  /** 单任务时间预算（秒） */
  budgetSec: number;
  /** 阶段一之后允许的最大深挖波次数（0 = 仅执行主探索 + 总结） */
  maxWaves: number;
  /** 允许热分叉时的并行宽度 */
  maxWaveWorkers: number;
  /** 可选编排模式覆盖（支持 team / deep / waves；缺省跟随 profile.orchestration，默认 team） */
  orchestration?: "team" | "deep" | "waves";
  profileName: string;
  /** Layer 2 环境约束配置（默认关闭平台 API 专有阻断外仍保守保护基础设施端口；Layer 1 永远不可关闭） */
  environmentConstraints?: EnvironmentConstraints;
}

export interface RecordedFinding {
  id: string;
  title: string;
  severity: FindingSeverity;
  confidence: FindingConfidence;
  target: string;
  summary: string;
  reproduction: string;
  evidence_artifact: string;
  downgraded: boolean;
  downgradedReason?: string;
  source: string;
  ts: number;
}

export interface MissionRunResult {
  missionId: string;
  runId: string;
  missionDir: string;
  goal: string;
  domain: ChallengeDomain;
  executionState: ExecutionState;
  terminationReason: TerminationReason;
  assessmentOutcome: MissionAssessmentOutcome;
  releaseStatus: ReleaseStatus;
  verifiedFindings: RecordedFinding[];
  unverifiedLeads: RecordedFinding[];
  confirmedFactsCount: number;
  endpointsCount: number;
  credentialsCount: number;
  wavesExecuted: number;
  elapsedSec: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  reportPath: string;
  resultJsonPath: string;
  errorMessage?: string;
}
