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

/**
 * 领域中性的内联实测证据结构特征（兜底校验；优先以真实磁盘文件核验为准）：
 * - 覆盖 Web / Crypto / Reverse / Pwn / Misc / Cloud / 代码审计全领域的一手实测观测：
 *   单复数 `output`/`outputs`、结构化 `key=value` 指标（如 `hits=0`/`n=276`/`rank=19968`/`status=200`）、
 *   引号原文摘录、十六进制/二进制/Flag、HTTP 状态与源码行号锚点；
 * - 仍然严厉拦截空洞猜想（如 `"guess"` / `"probably vulnerable"` / `"looks suspicious"`）。
 */
const CONCRETE_EVIDENCE_MARKER_RE =
  /(?:http\s|http\/\d|status\s*[=:]?\s*\d{3}|\b(?:200|201|204|301|302|401|403|404|405|500)\b|flag\{|0x[0-9a-f]{2,}|0b[01]{4,}|\b[a-z][a-z0-9_]{0,20}=[^\s,;)'"]{1,40}|'[^'\n]{6,200}'|"[^"\n]{6,200}"|\bline\s+\d+|\b[a-z0-9._-]+\.[a-z0-9]{1,5}:\d+\b|\boutputs?\b|\b(?:response|banner|error|exception|traceback|stdout|stderr|sql|port|cookie|jwt|header|body|redirect|token|session|table|column|bytes|hash|md5|sha|offset|addr|rop|gadget|canary|libc|cipher|rsa|aes|xor|prng|seed)\b|artifacts\/|"[\w-]+"\s*:|\/[a-z0-9._-]+\/[a-z0-9._-]+)/i;

/** 从描述性证据文本中提取真实相对路径或裸文件名引用（如 `bf4_24.log: '...'`、`ro/notefactory`、`probe2.py`） */
const REFERENCED_FILE_TOKEN_RE =
  /(?:^|[\s"'(\[,;])((?:(?:ro|artifacts|workers)\/[a-zA-Z0-9._/-]+)|(?:[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,80}\.(?:log|txt|json|jsonl|md|py|sh|js|ts|c|cpp|go|rs|java|php|rb|html|xml|yaml|yml|toml|conf|cfg|ini|csv|out|err|pcap|pcapng|bin|elf|so|jar|war|zip|gz|tar|png|jpg|pdf|sql|db|sqlite|dmp|core|asm|s|h)))(?=$|[\s"'`)\],;:/])/gi;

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

function extractReferencedFileTokens(ev: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const trimmed = ev.trim();
  if (trimmed && !trimmed.includes("\n") && !/\s/.test(trimmed)) {
    seen.add(trimmed);
    out.push(trimmed);
  }
  REFERENCED_FILE_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = REFERENCED_FILE_TOKEN_RE.exec(trimmed)) !== null && out.length < 8) {
    const tok = m[1].replace(/[.,;:]+$/, "");
    if (tok && !seen.has(tok)) {
      seen.add(tok);
      out.push(tok);
    }
  }
  return out;
}

function candidateFileExists(token: string, realRoot: string, author?: string): boolean {
  const clean = token.trim();
  if (!clean) return false;
  const direct = path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(realRoot, clean);
  if ((direct === realRoot || direct.startsWith(realRoot + path.sep)) && isValidRegularEvidenceFile(direct, realRoot)) {
    return true;
  }

  const isBareName = !clean.includes("/") && !clean.includes("\\") && !clean.includes("..");
  const safeAuthor = author && !author.includes("/") && !author.includes("\\") && !author.includes("..") ? author : "";

  // 优先检查作者自己的工作区（workers/<author>/）与 ro/ 只读目录（支持相对子路径与裸文件名）
  if (!path.isAbsolute(clean) && !clean.includes("..")) {
    if (safeAuthor) {
      const inAuthorDir = path.resolve(realRoot, "workers", safeAuthor, clean);
      if (isValidRegularEvidenceFile(inAuthorDir, realRoot)) return true;
    }
    const inRo = path.resolve(realRoot, "ro", clean);
    if (isValidRegularEvidenceFile(inRo, realRoot)) return true;
  }

  // 裸文件名按只读方式扫描 artifacts/（含子目录）与 workers/<wid>/，确保真实存在的实验脚本/日志绝不被冤杀
  if (isBareName) {
    for (const parentName of ["artifacts", "workers"] as const) {
      const parentDir = path.join(realRoot, parentName);
      if (!fs.existsSync(parentDir)) continue;
      try {
        for (const entry of fs.readdirSync(parentDir, { withFileTypes: true })) {
          if (entry.isFile() && entry.name === clean && isValidRegularEvidenceFile(path.join(parentDir, entry.name), realRoot)) {
            return true;
          }
          if (entry.isDirectory() && isValidRegularEvidenceFile(path.join(parentDir, entry.name, clean), realRoot)) {
            return true;
          }
        }
      } catch {
        // Ignore unreadable dir
      }
    }
  }
  return false;
}

function artifactExistsInChallenge(ev: string, challengeDir: string, author?: string): boolean {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(path.resolve(challengeDir));
  } catch {
    realRoot = path.resolve(challengeDir);
  }
  for (const token of extractReferencedFileTokens(ev)) {
    if (candidateFileExists(token, realRoot, author)) return true;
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
  if (artifactExistsInChallenge(ev, challengeDir, author)) return true;
  const trustedPlatformAuthor = !author || TRUSTED_PLATFORM_AUTHORS.has(author);
  if (trustedPlatformAuthor && ev.startsWith("platform:") && ev.length > "platform:".length) return true;
  return (
    ev.length >= 16 &&
    !/^(none|n\/a|null|unknown|todo|guess)$/i.test(ev) &&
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
