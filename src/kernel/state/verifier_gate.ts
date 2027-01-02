/**
 * L0 确定性安全边界与证据门禁统一门面（向后兼容导出）：
 * - 三层安全边界策略见 `scope_policy.ts`（runtime_baseline -> env_constraint -> authorization_policy）；
 * - 认知图谱证据可信度门禁见 `evidence_gate.ts`。
 */
export {
  checkAuthorizationPolicy,
  checkCommandScope,
  checkEnvironmentConstraint,
  checkRuntimeSecurityBaseline,
  hasCrossRunIsolationViolation,
  isControlDirectoryPath,
  isCrossRunIsolatedPath,
  isForbiddenTarget,
  isLoopbackHost,
  type EnvironmentConstraints,
  type ScopeCheckContext,
  type ScopeVerdict,
  type SecurityLayer,
} from "../security/scope_policy.js";

export {
  hasValidEvidenceArtifact,
  isFrameworkMetaNoise,
  normalizeFailureClass,
  sanitizeBoardWrite,
  type BoardWriteCandidate,
  type SanitizedBoardWrite,
} from "./evidence_gate.js";
