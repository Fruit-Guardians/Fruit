import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { appendTextToContent, callInternal, loadWorkerConfig } from "./common.js";
import { TEAM_LEAD_TOOL_SPECS } from "./team-tool-schemas.js";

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
  action: Type.Union([
    Type.Literal("list"),
    Type.Literal("claim"),
    Type.Literal("update"),
    Type.Literal("create"),
  ]),
  title: Type.Optional(Type.String({ description: "Task title (required for Pass 2 peer action='create')." })),
  description: Type.Optional(Type.String({ description: "Concrete bounded plan (for action='create')." })),
  blocked_by: Type.Optional(
    Type.Array(Type.String({ description: "Optional prerequisite task IDs (for action='create')." })),
  ),
  task_id: Type.Optional(Type.String({ description: "Task ID (required for action='update')." })),
  status: Type.Optional(
    Type.Union([Type.Literal("in_progress"), Type.Literal("done"), Type.Literal("abandoned")]),
  ),
  result_summary: Type.Optional(Type.String({ description: "Concise summary of verified result." })),
  evidence_paths: Type.Optional(Type.Array(Type.String({ description: "Supporting file/artifact paths." }))),
});

function depthLimitRefusal(toolName: string) {
  const payload = {
    ok: false,
    error: "depth_limit",
    message: `Forbidden: '${toolName}' is restricted to Lead (Depth=1 enforced). You are a forked teammate—work on your assigned branch directly, communicate via team_message(to='lead', ...), and finish your turn to deliver your 4-anchor report.`,
  };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    details: payload,
  };
}

/**
 * Collab V2 Teammate 扩展（仅加载于团队成员，物理锁死 Depth=1，绝不连接 spawn/fork/wait/close 控制面）：
 * - 普通派生队友：注册最小工具面 `send_message` +（非 clean 时）`team_tasks`；
 * - Lead 同态分叉队友（`forkHomomorphicTools=true`，仅 `team_fork` 自 Lead 派生且非 `clean`/非 `readOnly`）：
 *   按与 Lead 字节一致的顺序与 Schema 声明 6 个 `team_*` 工具以保住上游 Token-0 KV-Cache（实测消除 96%+ 首轮缓存击穿），
 *   但 `team_spawn`/`team_fork`/`team_wait`/`team_close` 在本扩展本地直接静态拒答（零 L0 IPC），配合 L0 权限校验双层锁死 Depth=1；
 * - 在每次 `tool_result` 尾部自动排空未读信箱并以 `<team_inbox>` 无损注入，不打断在途工具执行且保护 KV-Cache。
 */
export default function registerTeamMember(pi: ExtensionAPI): void {
  const cfg = loadWorkerConfig();
  if (!cfg || (cfg.collabRole !== "member" && cfg.collabRole !== "peer")) return;

  const isPeer = cfg.collabRole === "peer";
  const isClean = cfg.collabMode === "clean";
  const isHomomorphicFork = Boolean(cfg.forkHomomorphicTools && !isClean && !cfg.readOnly);

  // 对齐系统提示词中的 `<cwd>` 标签与分叉源会话一致（防止 Pi 1.12 在 messages[0] 覆写 `<cwd>` 击穿整段对话 KV-Cache）；
  // 工具实际运行目录仍严格由 Pi 进程 cwd（cfg.workerDir）和 env-and-scope-guard 物理隔离，且首条 [CONTEXT FORK] 消息已显式声明新工作区路径。
  if (cfg.forkSourceCwd && !isClean && !cfg.readOnly) {
    const pinnedCwd = cfg.forkSourceCwd;
    pi.on("before_agent_start", (event) => {
      event.systemPromptOptions.cwd = pinnedCwd;
    });
  }

  if (isHomomorphicFork) {
    // 严格保持与 team-collab.ts 完全一致的注册顺序，保证序列化后的 tools[] 字节级对齐
    pi.registerTool({
      ...TEAM_LEAD_TOOL_SPECS.team_spawn,
      async execute() {
        return depthLimitRefusal("team_spawn");
      },
    });
    pi.registerTool({
      ...TEAM_LEAD_TOOL_SPECS.team_fork,
      async execute() {
        return depthLimitRefusal("team_fork");
      },
    });
    pi.registerTool({
      ...TEAM_LEAD_TOOL_SPECS.team_message,
      async execute(_id, rawParams) {
        // 成员侧剥离 urgent（L0 同步独立强制非 Lead urgent=false），经标准信箱通道投递
        const body = { ...((rawParams ?? {}) as Record<string, unknown>) };
        delete body.urgent;
        const resp = await callInternal<Record<string, unknown>>(
          cfg,
          "/internal/collab/message",
          "POST",
          body,
          15_000,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(resp ?? { ok: false, error: "collab_ipc_failed" }, null, 2) }],
          details: resp ?? {},
        };
      },
    });
    pi.registerTool({
      ...TEAM_LEAD_TOOL_SPECS.team_wait,
      async execute() {
        return depthLimitRefusal("team_wait");
      },
    });
    pi.registerTool({
      ...TEAM_LEAD_TOOL_SPECS.team_close,
      async execute() {
        return depthLimitRefusal("team_close");
      },
    });
    pi.registerTool({
      ...TEAM_LEAD_TOOL_SPECS.team_tasks,
      async execute(_id, rawParams) {
        const p = (rawParams ?? {}) as Record<string, unknown>;
        if (p.action === "create") {
          const denied = {
            ok: false,
            error: "forbidden_action",
            message: "Forbidden: teammates may only use team_tasks with action='list' or action='update' (task creation is restricted to Lead).",
          };
          return { content: [{ type: "text", text: JSON.stringify(denied, null, 2) }], details: denied };
        }
        const resp = await callInternal<Record<string, unknown>>(
          cfg,
          "/internal/collab/tasks",
          "POST",
          p,
          15_000,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(resp ?? { ok: false, error: "collab_ipc_failed" }, null, 2) }],
          details: resp ?? {},
        };
      },
    });
  } else {
    pi.registerTool({
      name: "send_message",
      label: "Send Team Message",
      description: isClean
        ? "Send a non-blocking update, verified finding, or blocking question to 'lead'. Clean-mode isolation restricts recipients strictly to 'lead'."
        : isPeer
          ? "Send a non-blocking update, verified finding, handoff, or question to another Pass 2 peer ID (e.g. 's1-p2-p2') or 'all'. Use this first to announce your plan/claim and immediately broadcast verified findings or negative results so peers avoid duplicate work."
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
        description: isPeer
          ? "Shared Pass 2 task board: list all claims/results ('list'), create a task to claim your bounded hypothesis ('create', auto-owned by you), update your task status/result ('update'), or claim an unblocked claimable task ('claim'). Check list before starting a direction to avoid duplicate peer work."
          : "Inspect the shared DAG task board and team roster ('list'), update your assigned task status/summary ('update'), or claim the next unblocked task explicitly marked claimable=true ('claim').",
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
    return {
      content: appendTextToContent(event.content, inbox.formatted),
    };
  });
}
