import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { callInternal, extractTextContent, loadWorkerConfig } from "./common.js";

const MemberSendMessageParams = Type.Object({
  to: Type.String({
    description:
      "Recipient: 'lead' (always allowed), or in team mode a peer teammate ID (e.g. 'w2') or 'all'. Clean-mode members may ONLY message 'lead'.",
  }),
  content: Type.String({
    description: "Concise, evidence-backed update, finding, question, or handoff note.",
  }),
  kind: Type.Optional(
    Type.Union([
      Type.Literal("update"),
      Type.Literal("finding"),
      Type.Literal("question"),
      Type.Literal("handoff"),
    ]),
  ),
  attachments: Type.Optional(
    Type.Array(Type.String({ description: "Optional workspace file/slice refs 'path:start-end'." })),
  ),
  task_id: Type.Optional(Type.String({ description: "Optional related task ID." })),
});

const MemberTasksParams = Type.Object({
  action: Type.Union([Type.Literal("list"), Type.Literal("claim"), Type.Literal("update")]),
  task_id: Type.Optional(Type.String({ description: "Task ID (required for action='update')." })),
  status: Type.Optional(
    Type.Union([Type.Literal("in_progress"), Type.Literal("done"), Type.Literal("abandoned")]),
  ),
  result_summary: Type.Optional(Type.String({ description: "Concise summary of verified result." })),
  evidence_paths: Type.Optional(Type.Array(Type.String({ description: "Supporting file/artifact paths." }))),
});

/**
 * Collab V2 Teammate 扩展（仅加载于团队成员，物理锁死 Depth=1，不暴露任何派生/分叉工具）：
 * - 注册非阻塞 `send_message` 工具（`clean` 模式下由 L0 物理强制仅限发给 `lead`）；
 * - 仅 `mode="team"` 暴露 `team_tasks`（查板、更新己方任务、或认领显式标记 `claimable=true` 的任务）；
 * - 在每次 `tool_result` 尾部自动排空未读信箱并以 `<team_inbox>` 无损注入，不打断在途工具执行且保护 KV-Cache。
 */
export default function registerTeamMember(pi: ExtensionAPI): void {
  const cfg = loadWorkerConfig();
  if (!cfg || cfg.collabRole !== "member") return;

  const isClean = cfg.collabMode === "clean";

  pi.registerTool({
    name: "send_message",
    label: "Send Team Message",
    description: isClean
      ? "Send a non-blocking update, verified finding, or blocking question to 'lead'. Clean-mode isolation restricts recipients strictly to 'lead'."
      : "Send a non-blocking update, verified finding, handoff, or question to 'lead', a specific teammate (e.g. 'w2'), or 'all'. To wait for an answer, send kind='question' and finish your turn—you will wake up automatically in this warm session when replied to.",
    parameters: MemberSendMessageParams,
    async execute(_id, rawParams) {
      const resp = await callInternal<Record<string, unknown>>(
        cfg,
        "/internal/collab/message",
        "POST",
        rawParams,
        15_000,
      );
      return {
        content: [{ type: "text", text: JSON.stringify(resp ?? { ok: false, error: "collab_ipc_failed" }, null, 2) }],
        details: resp ?? {},
      };
    },
  });

  if (!isClean) {
    pi.registerTool({
      name: "team_tasks",
      label: "Shared Task Board",
      description:
        "Inspect the shared DAG task board and team roster ('list'), update your assigned task status/summary ('update'), or claim the next unblocked task explicitly marked claimable=true ('claim').",
      parameters: MemberTasksParams,
      async execute(_id, rawParams) {
        const resp = await callInternal<Record<string, unknown>>(
          cfg,
          "/internal/collab/tasks",
          "POST",
          rawParams,
          15_000,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(resp ?? { ok: false, error: "collab_ipc_failed" }, null, 2) }],
          details: resp ?? {},
        };
      },
    });
  }

  // 被动收信：running 期间收到的 Lead/队友消息在下一条 tool_result 尾部无损注入，零前缀缓存破坏
  pi.on("tool_result", async (event) => {
    const inbox = await callInternal<{ ok?: boolean; count?: number; formatted?: string }>(
      cfg,
      "/internal/collab/inbox",
      "GET",
      undefined,
      5_000,
    );
    if (!inbox?.ok || !inbox.count || !inbox.formatted) return;
    const text = extractTextContent(event.content);
    return {
      content: [{ type: "text" as const, text: `${text}\n\n${inbox.formatted}` }],
    };
  });
}
