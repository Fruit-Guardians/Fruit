/**
 * 认知图谱证据可信度门禁（与安全作用域 `scope_policy.ts` 职责解耦）：
 * - 过滤 Harness 自身运行期元噪声（SIGTERM / 流截断 / 遥测日志）；
 * - 强制要求任何 `confirmed` / `dead` / `refuted` / `reproduced` 写入携带可核验的 `evidence_artifact`，
 *   否则自动降级为 `hypothesis(open, suspected)`，杜绝过早证伪与无依据事实污染图谱。
 */
import fs from "node:fs";
import path from "node:path";
import { isHarnessInternalPath } from "./scope_policy.js";
import type { FailureClass } from "./types.js";

const VALID_FAILURE_CLASSES: readonly FailureClass[] = [
  "access_denied",
  "unmet_precondition",
  "no_observable_effect",
  "input_rejected",
];

export function normalizeFailureClass(value: unknown): FailureClass | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase() as FailureClass;
  return VALID_FAILURE_CLASSES.includes(normalized) ? normalized : undefined;
}

export interface BoardWriteCandidate {
  type: string;
  title: string;
  detail?: string;
  status?: string | null;
  confidence?: string | null;
  evidence_artifact?: string;
  /** 写入来源身份：仅受控内核作者允许使用 `platform:` 内部凭证直通 */
  author?: string;
  excluded_scope?: string;
  failure_class?: FailureClass | string;
  target_scope?: string;
}

export interface SanitizedBoardWrite {
  type: string;
  title: string;
  detail: string;
  status: string | null;
  confidence: string | null;
  excluded_scope?: string;
  failure_class?: FailureClass;
  target_scope?: string;
  downgraded: boolean;
  downgradedReason?: string;
}

// 过滤 Worker 被外力终止、流式截断或 trace/usage 遥测产生的框架元噪声，绝不允许将其当作靶机事实或死胡同写入 Pinwhy
const FRAMEWORK_META_NOISE_RE =
  /\b(?:exit\s*(?:code\s*=?\s*)?143|sigterm|worker\s+died|terminated\s+by\s+external|killed\s+by|stream\s+was\s+truncated|mid-token|usage\/cost\s+accounting|empty-conclude|worker\s+trace|telemetry\s+meta-noise|message_update|agent_settled)\b/i;

/**
 * 判定一段文本是否为 Harness 自身运行期元噪声（进程中断、流截断、Token 遥测等），
 * 防止 fallbackConclude 从日志尾部误将框架诊断信息写入认知图谱。
 */
export function isFrameworkMetaNoise(text: string): boolean {
  return FRAMEWORK_META_NOISE_RE.test(text);
}

const CONCRETE_EVIDENCE_MARKER_RE =
  /(?:http\s|status\s*[=:]?\s*\d{3}|\b(?:200|201|204|301|302|401|403|404|405|500)\b|flag\{|0x[0-9a-f]+|\bsql\b|\bport\b|\bcookie\b|\bjwt\b|\bheader\b|\bbody\b|\boutput\b|\berror\b|\bline\s+\d+|\bbanner\b|artifacts\/|"[\w-]+"\s*:|\/[a-z0-9._-]+\/[a-z0-9._-]+|\b(?:redirect|token|session|table|column|response|bytes|len=|hash|md5|sha)\b)/i;

const TRUSTED_PLATFORM_AUTHORS = new Set(["kernel", "consolidator", "preflight"]);

function isValidRegularEvidenceFile(absPath: string, realRoot: string): boolean {
  try {
    const real = fs.realpathSync(absPath);
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return false;
    if (isHarnessInternalPath(real, realRoot, realRoot)) return false;
    return fs.statSync(real).isFile();
  } catch {
    return false;
  }
}

function artifactExistsInChallenge(ev: string, challengeDir: string): boolean {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(path.resolve(challengeDir));
  } catch {
    realRoot = path.resolve(challengeDir);
  }
  const direct = path.isAbsolute(ev) ? path.resolve(ev) : path.resolve(realRoot, ev);
  if ((direct === realRoot || direct.startsWith(realRoot + path.sep)) && isValidRegularEvidenceFile(direct, realRoot)) {
    return true;
  }
  // Also allow bare artifact filenames (e.g., "step_0003_bash.log") under artifacts/<workerId>/
  if (!ev.includes("/") && !ev.includes("\\") && !ev.includes("..")) {
    const artDir = path.join(realRoot, "artifacts");
    if (fs.existsSync(artDir)) {
      try {
        for (const entry of fs.readdirSync(artDir, { withFileTypes: true })) {
          if (entry.isFile() && entry.name === ev && isValidRegularEvidenceFile(path.join(artDir, entry.name), realRoot)) {
            return true;
          }
          if (entry.isDirectory() && isValidRegularEvidenceFile(path.join(artDir, entry.name, ev), realRoot)) {
            return true;
          }
        }
      } catch {
        // Ignore unreadable artifacts dir
      }
    }
  }
  return false;
}

/** 与 sanitizeBoardWrite 共用同一证据判定（含受控内核 `platform:` 鉴权），供 retireHypothesis 在保持具体拒绝原因的同时复用 */
export function hasValidEvidenceArtifact(
  evidence: string,
  title: string,
  detail: string | undefined,
  challengeDir: string,
  author?: string,
): boolean {
  const ev = evidence.trim();
  if (ev.length === 0 || isFrameworkMetaNoise(`${title} ${detail ?? ""} ${ev}`)) return false;
  if (artifactExistsInChallenge(ev, challengeDir)) return true;
  const trustedPlatformAuthor = !author || TRUSTED_PLATFORM_AUTHORS.has(author);
  if (trustedPlatformAuthor && ev.startsWith("platform:") && ev.length > "platform:".length) return true;
  return (
    ev.length >= 16 &&
    !/^(none|n\/a|null|unknown|todo)$/i.test(ev) &&
    CONCRETE_EVIDENCE_MARKER_RE.test(ev)
  );
}

/**
 * 确定性证据门禁：防止过早证伪与无依据事实污染认知图谱。
 */
export function sanitizeBoardWrite(
  op: BoardWriteCandidate,
  challengeDir: string,
): SanitizedBoardWrite {
  const needsEvidence =
    op.type === "fact" ||
    op.status === "confirmed" ||
    op.status === "dead" ||
    op.status === "refuted" ||
    op.confidence === "reproduced" ||
    op.confidence === "confirmed" ||
    op.confidence === "static-confirmed";
  const isExclusion = op.status === "dead" || op.status === "refuted";
  const excludedScope = (op.excluded_scope ?? "").trim();
  const failureClass = normalizeFailureClass(op.failure_class);
  const targetScope = (op.target_scope ?? "").trim().slice(0, 160);

  const ev = (op.evidence_artifact ?? "").trim();
  const hasValidEvidence = hasValidEvidenceArtifact(ev, op.title, op.detail, challengeDir, op.author);

  if (needsEvidence && !hasValidEvidence) {
    return {
      type: "hypothesis",
      title: op.title,
      detail: `${op.detail ?? ""}\n[VerifierGate] Auto-downgraded from ${op.type}(status=${op.status}, confidence=${op.confidence}): missing valid evidence_artifact.`.trim(),
      status: "open",
      confidence: "suspected",
      downgraded: true,
      downgradedReason: "missing valid evidence_artifact",
    };
  }
  if (isExclusion && excludedScope.length < 4) {
    return {
      type: "hypothesis",
      title: op.title,
      detail: `${op.detail ?? ""}\n[VerifierGate] Auto-downgraded from ${op.type}(status=${op.status}): missing scoped excluded_scope; only specific tried methods may be marked dead.`.trim(),
      status: "open",
      confidence: "suspected",
      downgraded: true,
      downgradedReason: "missing excluded_scope",
    };
  }
  if (isExclusion && !failureClass) {
    return {
      type: "hypothesis",
      title: op.title,
      detail: `${op.detail ?? ""}\n[VerifierGate] Auto-downgraded from ${op.type}(status=${op.status}): missing structured failure_class enum.`.trim(),
      status: "open",
      confidence: "suspected",
      downgraded: true,
      downgradedReason: "missing_failure_class",
    };
  }
  if (isExclusion && targetScope.length < 2) {
    return {
      type: "hypothesis",
      title: op.title,
      detail: `${op.detail ?? ""}\n[VerifierGate] Auto-downgraded from ${op.type}(status=${op.status}): missing structured target_scope entity.`.trim(),
      status: "open",
      confidence: "suspected",
      downgraded: true,
      downgradedReason: "missing_target_scope",
    };
  }

  return {
    type: op.type,
    title: op.title,
    detail: ev
      ? `${op.detail ?? ""}\n[Evidence] ${ev}`.trim()
      : (op.detail ?? ""),
    status: op.status ?? null,
    confidence: op.confidence ?? null,
    ...(isExclusion ? { excluded_scope: excludedScope, failure_class: failureClass, target_scope: targetScope } : {}),
    downgraded: false,
  };
}
