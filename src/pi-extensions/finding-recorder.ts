/**
 * 实战安全评估模式专用扩展（`mode: "mission"`）：
 * 替代 Benchmark 专用的 `flag-sniffer` / `submit_flag`，向 Worker 暴露单一显式实证上报工具 `record_finding`：
 * - 所有上报均经 L0 `/internal/asset`（`kind: "finding"`）交由 `evidence_gate.ts` 校验真实证据；
 * - 缺乏有效 `evidence_artifact` 的声明会被 L0 强制降级为 `hypothesis(open, suspected)` 并如实回告模型，杜绝凭空编造漏洞。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { callInternal, loadWorkerConfig } from "./common.js";

const SeveritySchema = Type.Union([
  Type.Literal("critical"),
  Type.Literal("high"),
  Type.Literal("medium"),
  Type.Literal("low"),
  Type.Literal("info"),
]);

const ConfidenceSchema = Type.Union([
  Type.Literal("reproduced"),
  Type.Literal("confirmed"),
  Type.Literal("static-confirmed"),
  Type.Literal("suspected"),
]);

const RecordFindingParamsSchema = Type.Object({
  title: Type.String({ description: "Concise vulnerability or security finding title." }),
  severity: SeveritySchema,
  confidence: ConfidenceSchema,
  target: Type.String({ description: "Affected host, URL, endpoint, or source file:line." }),
  summary: Type.String({ description: "Technical root cause and security impact." }),
  reproduction: Type.String({ description: "Exact minimal command, HTTP request, or PoC steps to reproduce." }),
  evidence_artifact: Type.String({
    description:
      "Required concrete evidence: path to an artifact/log file inside the mission dir OR verbatim response/output proof (>= 16 chars with technical markers). Claims without valid evidence are downgraded to hypotheses.",
  }),
});

export default function findingRecorder(pi: ExtensionAPI): void {
  const cfg = loadWorkerConfig();

  pi.registerTool({
    name: "record_finding",
    label: "Record Verified Security Finding",
    description:
      "Record a concrete, evidence-backed security finding into the mission knowledge graph and final assessment report. Every reproduced/confirmed finding MUST include verifiable first-hand evidence_artifact (log/artifact file path or verbatim response proof); unsupported claims are automatically downgraded to unverified hypotheses.",
    parameters: RecordFindingParamsSchema,
    async execute(_toolCallId, rawParams) {
      const p = rawParams as Record<string, unknown>;
      const title = String(p.title ?? "").trim();
      const target = String(p.target ?? "").trim();
      const summary = String(p.summary ?? "").trim();
      const reproduction = String(p.reproduction ?? "").trim();
      const evidenceArtifact = String(p.evidence_artifact ?? "").trim();
      const severity = String(p.severity ?? "medium");
      const confidence = String(p.confidence ?? "suspected");

      if (!title || !summary) {
        return {
          content: [{ type: "text" as const, text: "[FINDING REJECTED] Both title and summary are required." }],
          details: { accepted: false, downgraded: false, id: undefined as string | undefined },
        };
      }
      if (!cfg) {
        return {
          content: [{ type: "text" as const, text: "[FINDING ERROR] Worker control config unavailable." }],
          details: { accepted: false, downgraded: false, id: undefined as string | undefined },
        };
      }

      const res = await callInternal<{
        accepted?: boolean;
        id?: string;
        downgraded?: boolean;
        reason?: string;
      }>(cfg, "/internal/asset", "POST", {
        kind: "finding",
        title,
        severity,
        confidence,
        target,
        summary,
        reproduction,
        evidence_artifact: evidenceArtifact,
      });

      if (!res || !res.accepted) {
        return {
          content: [
            {
              type: "text" as const,
              text: `[FINDING REJECTED] ${res?.reason ?? "Failed to record finding via L0 control plane."}`,
            },
          ],
          details: { accepted: false, downgraded: false, id: undefined as string | undefined },
        };
      }

      if (res.downgraded) {
        return {
          content: [
            {
              type: "text" as const,
              text: `[FINDING DOWNGRADED -> HYPOTHESIS ${res.id ?? ""}] Missing verifiable evidence_artifact; stored as open hypothesis instead of verified finding. Provide concrete command/response proof or artifact path to confirm.`,
            },
          ],
          details: { accepted: true, downgraded: true, id: res.id },
        };
      }

      return {
        content: [
          {
            type: "text" as const,
            text: `[FINDING RECORDED ${res.id ?? ""}] [${severity.toUpperCase()} / ${confidence}] ${title} @ ${target}`,
          },
        ],
        details: { accepted: true, downgraded: false, id: res.id },
      };
    },
  });
}
