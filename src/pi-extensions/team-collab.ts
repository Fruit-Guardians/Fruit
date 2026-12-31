import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { appendTextToContent, callInternal, loadWorkerConfig } from "./common.js";

const ModeSchema = Type.Union([Type.Literal("team"), Type.Literal("clean")]);
const TierSchema = Type.Union([Type.Literal("fast"), Type.Literal("sniper")]);
const MsgKindSchema = Type.Union([
  Type.Literal("directive"),
  Type.Literal("update"),
  Type.Literal("finding"),
  Type.Literal("question"),
  Type.Literal("handoff"),
]);

const SpawnItemSchema = Type.Object({
  title: Type.String({ description: "Short mission title (<=80 chars)." }),
  task: Type.String({ description: "Clear, concrete objective for this persistent teammate." }),
  mode: Type.Optional(
    ModeSchema,
  ),
  read_only: Type.Optional(
    Type.Boolean({
      description:
        "If true, physically restricts this teammate to read-only tools (read/grep/find/ls + send_message; no bash/write/edit/pty) for zero-side-effect parallel codebase, config, or log auditing.",
    }),
  ),
  tier: Type.Optional(TierSchema),
  boundaries: Type.Optional(Type.String({ description: "Explicit scope boundaries (what NOT to overlap)." })),
  focus_files: Type.Optional(
    Type.Array(Type.String({ description: "Safe workspace file refs or line slices 'path:start-end'." })),
  ),
  task_id: Type.Optional(Type.String({ description: "Optional shared task ID assigned to this teammate." })),
  max_turns: Type.Optional(Type.Number({ description: "Turn cap (8..200, default 150)." })),
});

const TeamSpawnParams = Type.Object({
  workers: Type.Array(SpawnItemSchema, {
    minItems: 1,
    maxItems: 6,
    description: "One or more persistent teammates to spawn concurrently.",
  }),
});

const ForkBranchSchema = Type.Object({
  source: Type.String({
    description:
      "Source session to fork context from: 'self' (Lead's own live session) or an existing teammate ID like 'w1'. Always runs in 'team' mode.",
  }),
  title: Type.String({ description: "Short mission title for the forked branch." }),
  task: Type.String({ description: "Specific branch mission to explore from the inherited context." }),
  tier: Type.Optional(TierSchema),
  boundaries: Type.Optional(Type.String({ description: "Explicit scope boundaries to prevent overlap." })),
  task_id: Type.Optional(Type.String({ description: "Optional shared task ID." })),
  max_turns: Type.Optional(Type.Number({ description: "Turn cap (8..200, default 150)." })),
});

const TeamForkParams = Type.Object({
  source: Type.Optional(
    Type.String({
      description:
        "Single-branch mode: source session ('self' or teammate ID like 'w1'). Omit when using batch 'branches'.",
    }),
  ),
  title: Type.Optional(Type.String({ description: "Single-branch mode: short mission title." })),
  task: Type.Optional(Type.String({ description: "Single-branch mode: specific branch mission." })),
  tier: Type.Optional(TierSchema),
  boundaries: Type.Optional(Type.String({ description: "Single-branch mode: scope boundaries." })),
  task_id: Type.Optional(Type.String({ description: "Single-branch mode: optional shared task ID." })),
  max_turns: Type.Optional(Type.Number({ description: "Single-branch mode: turn cap (8..200, default 150)." })),
  branches: Type.Optional(
    Type.Array(ForkBranchSchema, {
      minItems: 1,
      maxItems: 4,
      description: "Batch mode: fork 1..4 parallel 'team' branches concurrently in one tool call.",
    }),
  ),
});

const TeamMessageParams = Type.Object({
  to: Type.String({ description: "Target teammate ID (e.g. 'w1') or 'all' (team-mode members only)." }),
  content: Type.String({ description: "Clear message, follow-up directive, answer, or verified intelligence." }),
  kind: Type.Optional(MsgKindSchema),
  attachments: Type.Optional(
    Type.Array(Type.String({ description: "Optional verbatim file/slice refs 'path:start-end' to attach." })),
  ),
  urgent: Type.Optional(
    Type.Boolean({
      description:
        "If true and target is running, immediately interrupts between tools via steer. If false (default), queues cleanly for next tool_result tail (or immediately wakes an idle teammate).",
    }),
  ),
  task_id: Type.Optional(Type.String({ description: "Optional related task ID." })),
});

const TeamWaitParams = Type.Object({
  mode: Type.Optional(
    Type.Union([Type.Literal("any"), Type.Literal("all")], {
      description: "'any' (default) wakes on the next event/report; 'all' waits until all running teammates settle into idle.",
    }),
  ),
  timeout_sec: Type.Optional(Type.Number({ description: "Max wait seconds (5..240, default 90)." })),
  worker_ids: Type.Optional(Type.Array(Type.String({ description: "Optional subset of worker IDs to wait for." }))),
});

const TeamCloseParams = Type.Object({
  worker_id: Type.String({ description: "Teammate ID to close and archive (e.g. 'w1')." }),
  reason: Type.Optional(Type.String({ description: "Short reason for closing." })),
});

const TeamTasksParams = Type.Object({
  action: Type.Union([Type.Literal("list"), Type.Literal("create"), Type.Literal("update")]),
  title: Type.Optional(Type.String({ description: "Task title (required for action='create')." })),
  description: Type.Optional(Type.String({ description: "Detailed task description." })),
  owner: Type.Optional(Type.String({ description: "Assigned member ID (e.g. 'w1' or 'lead')." })),
  blocked_by: Type.Optional(Type.Array(Type.String({ description: "Prerequisite task IDs that must finish first." }))),
  claimable: Type.Optional(
    Type.Boolean({
      description: "If true, team-mode workers may self-claim this task once unblocked (default false — Lead assigns).",
    }),
  ),
  task_id: Type.Optional(Type.String({ description: "Target task ID (required for action='update')." })),
  status: Type.Optional(
    Type.Union([Type.Literal("open"), Type.Literal("in_progress"), Type.Literal("done"), Type.Literal("abandoned")]),
  ),
  result_summary: Type.Optional(Type.String({ description: "Verified outcome summary." })),
  evidence_paths: Type.Optional(Type.Array(Type.String({ description: "Supporting artifact/file paths." }))),
});

function formatJsonResult(data: unknown): string {
  const s = JSON.stringify(data ?? { ok: false, error: "collab_ipc_failed" }, null, 2);
  // 服务端 waitEvents 已按 9.5k-10k 预算分页，此处保留 24k 安全上限确保分页内的报告绝不被二次截断（R2-2）
  return s.length > 24_000 ? `${s.slice(0, 24_000)}\n... [truncated]` : s;
}

/**
 * Collab V2 Team Lead 扩展（仅加载于全能型 Pi Lead）：
 * - 注册 6 个团队协作原语：`team_spawn` / `team_fork` / `team_message` / `team_wait` / `team_close` / `team_tasks`；
 * - 被动收信机制：在 Lead 自身执行 `bash`/`read`/`write` 等非 `team_wait` 工具返回尾部，
 *   自动排空未读信箱并追加紧凑 `<team_inbox>` 块（位于 `<untrusted_tool_output>` 之外），零轮询开销且严格保护 KV-Cache。
 */
export default function registerTeamCollab(pi: ExtensionAPI): void {
  const cfg = loadWorkerConfig();
  if (!cfg || cfg.collabRole !== "lead") return;

  pi.registerTool({
    name: "team_spawn",
    label: "Spawn Team Workers",
    description:
      "Spawn 1+ persistent background teammates concurrently in parallel. Teammates stay warm in 'idle' after completing a turn (zero cost) and deliver a structured anchor-backed report directly to you. Use mode='clean' (with read_only=true for codebase/log/config audits) for initial orthogonal recon or fresh-eyes challengers when stuck; use mode='team' (or team_fork after gathering baseline context) when teammates share findings or team_tasks. After fanning out, work on your own orthogonal slice or simply finish your turn — the runtime auto-wakes you reactively (no polling needed).",
    parameters: TeamSpawnParams,
    async execute(_id, rawParams) {
      const resp = await callInternal<Record<string, unknown>>(cfg, "/internal/collab/spawn", "POST", rawParams, 60_000);
      return { content: [{ type: "text", text: formatJsonResult(resp) }], details: resp ?? {} };
    },
  });

  pi.registerTool({
    name: "team_fork",
    label: "Fork Warm Context",
    description:
      "Fork 1+ 'team' mode teammates (single object or batch 'branches: [...]') directly from 'self' (Lead's own live session) or an existing teammate (e.g. 'w1') using native session forking. Prefer this after baseline recon or major breakthroughs so parallel branches inherit full context without cold-start overhead and support team_message(to='all'). For cognitively isolated fresh eyes, use team_spawn(mode='clean').",
    parameters: TeamForkParams,
    async execute(_id, rawParams) {
      const resp = await callInternal<Record<string, unknown>>(cfg, "/internal/collab/fork", "POST", rawParams, 60_000);
      return { content: [{ type: "text", text: formatJsonResult(resp) }], details: resp ?? {} };
    },
  });

  pi.registerTool({
    name: "team_message",
    label: "Message Teammate",
    description:
      "Send a directive, follow-up task, answer, or intelligence to a teammate ('w1') or 'all'. If the target is 'idle', immediately wakes it with its full warm context preserved. If 'running', queues cleanly for its next tool_result tail (set urgent=true to steer immediately between tools).",
    parameters: TeamMessageParams,
    async execute(_id, rawParams) {
      const resp = await callInternal<Record<string, unknown>>(cfg, "/internal/collab/message", "POST", rawParams, 30_000);
      return { content: [{ type: "text", text: formatJsonResult(resp) }], details: resp ?? {} };
    },
  });

  pi.registerTool({
    name: "team_wait",
    label: "Wait Team Events",
    description:
      "Optional explicit barrier to wait for background teammates (prefer finishing your turn to let reactive AUTO-WAKE deliver events at zero polling cost while teammates think deeply). Defaults to mode='any' (first arrival wakes immediately); avoid mode='all' unless a strict synchronization barrier is required.",
    parameters: TeamWaitParams,
    async execute(_id, rawParams) {
      const p = (rawParams ?? {}) as { timeout_sec?: number };
      const reqTimeoutMs = Math.min(260_000, Math.max(30_000, ((p.timeout_sec ?? 90) + 15) * 1000));
      const resp = await callInternal<Record<string, unknown>>(
        cfg,
        "/internal/collab/wait",
        "POST",
        { ...(rawParams ?? {}), max_chars: 10_000 },
        reqTimeoutMs,
      );
      return { content: [{ type: "text", text: formatJsonResult(resp) }], details: resp ?? {} };
    },
  });

  pi.registerTool({
    name: "team_close",
    label: "Close Teammate",
    description: "Gracefully close and archive a teammate when its line of work is finished or no longer needed.",
    parameters: TeamCloseParams,
    async execute(_id, rawParams) {
      // L0 closeMember 端到端硬预算 22s，此处留足 35s IPC 宽限防止正常收尾被误判超时（R2-9）
      const resp = await callInternal<Record<string, unknown>>(cfg, "/internal/collab/close", "POST", rawParams, 35_000);
      return { content: [{ type: "text", text: formatJsonResult(resp) }], details: resp ?? {} };
    },
  });

  pi.registerTool({
    name: "team_tasks",
    label: "Shared Task Board",
    description:
      "Manage the shared DAG task board (backed by Pinwhy): list all tasks & team roster, create tasks with optional blocked_by dependencies and claimable=true for parallelizable batches, or update task status/summary.",
    parameters: TeamTasksParams,
    async execute(_id, rawParams) {
      const resp = await callInternal<Record<string, unknown>>(cfg, "/internal/collab/tasks", "POST", rawParams, 15_000);
      return { content: [{ type: "text", text: formatJsonResult(resp) }], details: resp ?? {} };
    },
  });

  // 被动收信：Lead 执行自身工具时，若后台队友发来消息或进入 idle，立即在 tool_result 尾部无损投递 <team_inbox>
  pi.on("tool_result", async (event) => {
    if (event.toolName === "team_wait") return;
    const inbox = await callInternal<{ ok?: boolean; count?: number; formatted?: string }>(
      cfg,
      "/internal/collab/inbox",
      "GET",
      undefined,
      5_000,
    );
    if (!inbox?.ok || !inbox.count || !inbox.formatted) return;
    return {
      content: appendTextToContent(event.content, inbox.formatted),
    };
  });
}
