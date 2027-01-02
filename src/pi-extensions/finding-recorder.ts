/**
 * 实战安全评估模式专用扩展（`mode: "mission"`）：
 * 替代 Benchmark 专用的 `flag-sniffer` / `submit_flag`，向 Worker 暴露单一显式实证上报工具 `record_finding`，
 * 同时复用 `PassiveSensorTracker` 保留通用的默认网关反作弊、HTTP 攻击面台账与 PoC 索引能力（零 Flag 语义）：
 * - 所有上报均经 L0 `/internal/asset`（`kind: "finding"`）交由 `evidence_gate.ts` 校验真实证据；
 * - 缺乏有效 `evidence_artifact` 的声明会被 L0 强制降级为 `hypothesis(open, suspected)` 并如实回告模型；
 * - 支持对先前 `suspected`/降级条目按同 `title + target` 幂等升级为 `reproduced`/`confirmed`。
 */
import { isToolCallEventType, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { callInternal, extractTextContent, loadWorkerConfig } from "./common.js";
import { PassiveSensorTracker } from "./passive-sensors.js";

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
  const sensors = new PassiveSensorTracker();

  pi.registerTool({
    name: "record_finding",
    label: "Record Verified Security Finding",
    description:
      "Record a concrete, evidence-backed security finding into the mission knowledge graph and final assessment report. Every reproduced/confirmed finding MUST include verifiable first-hand evidence_artifact (log/artifact file path or verbatim response proof); unsupported claims are automatically downgraded to unverified hypotheses and can later be upgraded by calling record_finding again with real evidence.",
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
          details: { accepted: false, downgraded: false, upgraded: false, duplicate: false, id: undefined as string | undefined },
        };
      }
      if (!cfg) {
        return {
          content: [{ type: "text" as const, text: "[FINDING ERROR] Worker control config unavailable." }],
          details: { accepted: false, downgraded: false, upgraded: false, duplicate: false, id: undefined as string | undefined },
        };
      }

      const res = await callInternal<{
        accepted?: boolean;
        id?: string;
        downgraded?: boolean;
        upgraded?: boolean;
        duplicate?: boolean;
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
          details: { accepted: false, downgraded: false, upgraded: false, duplicate: false, id: undefined as string | undefined },
        };
      }

      if (res.downgraded) {
        return {
          content: [
            {
              type: "text" as const,
              text: `[FINDING DOWNGRADED -> HYPOTHESIS ${res.id ?? ""}] Missing verifiable evidence_artifact; stored as open hypothesis instead of verified finding. Provide concrete command/response proof or artifact path and call record_finding again to upgrade.`,
            },
          ],
          details: { accepted: true, downgraded: true, upgraded: false, duplicate: false, id: res.id },
        };
      }

      if (res.duplicate) {
        return {
          content: [
            {
              type: "text" as const,
              text: `[FINDING ALREADY RECORDED ${res.id ?? ""}] [${severity.toUpperCase()} / ${confidence}] ${title} @ ${target} (kept existing verified record).`,
            },
          ],
          details: { accepted: true, downgraded: false, upgraded: false, duplicate: true, id: res.id },
        };
      }

      const tag = res.upgraded ? "FINDING UPGRADED" : "FINDING RECORDED";
      return {
        content: [
          {
            type: "text" as const,
            text: `[${tag} ${res.id ?? ""}] [${severity.toUpperCase()} / ${confidence}] ${title} @ ${target}`,
          },
        ],
        details: { accepted: true, downgraded: false, upgraded: Boolean(res.upgraded), duplicate: false, id: res.id },
      };
    },
  });

  // 复用通用被动传感器：自动沉淀 HTTP 攻击面、默认路由网关禁区与 PoC 路径，无任何 Flag 语义
  pi.on("tool_call", (event) => {
    if (!cfg) return;
    const callId = String((event as { toolCallId?: unknown }).toolCallId ?? "") || undefined;
    if (isToolCallEventType("bash", event)) {
      sensors.recordBashCall(String(event.input.command ?? ""), callId);
    } else if (isToolCallEventType("write", event)) {
      sensors.recordWritePath(cfg, String(event.input.path ?? ""));
    }
  });

  pi.on("tool_result", async (event) => {
    if (!cfg) return;
    if (event.toolName !== "bash" && event.toolName !== "pty") return;
    const callId = String((event as { toolCallId?: unknown }).toolCallId ?? "") || undefined;
    await sensors.observeOutput(cfg, event.toolName, extractTextContent(event.content), callId);
  });
}
