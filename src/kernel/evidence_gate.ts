/**
 * 认知图谱证据可信度门禁（与安全作用域 `scope_policy.ts` 职责解耦）：
 * - 过滤 Harness 自身运行期元噪声（SIGTERM / 流截断 / 遥测日志）；
 * - 强制要求任何 `confirmed` / `dead` / `refuted` / `reproduced` 写入携带可核验的 `evidence_artifact`，
 *   否则自动降级为 `hypothesis(open, suspected)`，杜绝过早证伪与无依据事实污染图谱。
 */
import fs from "node:fs";
import path from "node:path";

export interface BoardWriteCandidate {
  type: string;
  title: string;
  detail?: string;
  status?: string | null;
  confidence?: string | null;
  evidence_artifact?: string;
}

export interface SanitizedBoardWrite {
  type: string;
  title: string;
  detail: string;
  status: string | null;
  confidence: string | null;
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
  /(?:platform:|http\s|status\s*[=:]?\s*\d{3}|\b(?:200|201|204|301|302|401|403|404|405|500)\b|flag\{|0x[0-9a-f]+|\bsql\b|\bport\b|\bcookie\b|\bjwt\b|\bheader\b|\bbody\b|\boutput\b|\berror\b|\bline\s+\d+|\bbanner\b|artifacts\/|"[\w-]+"\s*:|\/[a-z0-9._-]+\/[a-z0-9._-]+|\b(?:redirect|token|session|table|column|response|bytes|len=|hash|md5|sha)\b)/i;

function artifactExistsInChallenge(ev: string, challengeDir: string): boolean {
  const root = path.resolve(challengeDir);
  const direct = path.isAbsolute(ev) ? path.resolve(ev) : path.resolve(root, ev);
  if ((direct === root || direct.startsWith(root + path.sep)) && fs.existsSync(direct)) {
    return true;
  }
  // Also allow bare artifact filenames (e.g., "step_0003_bash.log") under artifacts/<workerId>/
  if (!ev.includes("/") && !ev.includes("\\") && !ev.includes("..")) {
    const artDir = path.join(root, "artifacts");
    if (fs.existsSync(artDir)) {
      try {
        for (const entry of fs.readdirSync(artDir, { withFileTypes: true })) {
          if (entry.isFile() && entry.name === ev) return true;
          if (entry.isDirectory() && fs.existsSync(path.join(artDir, entry.name, ev))) return true;
        }
      } catch {
        // Ignore unreadable artifacts dir
      }
    }
  }
  return false;
}

/**
 * 确定性证据门禁：防止过早证伪与无依据事实污染认知图谱。
 */
export function sanitizeBoardWrite(
  op: BoardWriteCandidate,
  challengeDir: string,
): SanitizedBoardWrite {
  const needsEvidence =
    op.status === "confirmed" ||
    op.status === "dead" ||
    op.status === "refuted" ||
    op.confidence === "reproduced";

  const ev = (op.evidence_artifact ?? "").trim();
  let hasValidEvidence = false;

  if (ev.length > 0 && !isFrameworkMetaNoise(`${op.title} ${op.detail ?? ""} ${ev}`)) {
    if (artifactExistsInChallenge(ev, challengeDir)) {
      hasValidEvidence = true;
    } else if (ev.startsWith("platform:")) {
      hasValidEvidence = true;
    } else if (
      ev.length >= 16 &&
      !/^(none|n\/a|null|unknown|todo)$/i.test(ev) &&
      CONCRETE_EVIDENCE_MARKER_RE.test(ev)
    ) {
      hasValidEvidence = true;
    }
  }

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

  return {
    type: op.type,
    title: op.title,
    detail: ev
      ? `${op.detail ?? ""}\n[Evidence] ${ev}`.trim()
      : (op.detail ?? ""),
    status: op.status ?? null,
    confidence: op.confidence ?? null,
    downgraded: false,
  };
}
