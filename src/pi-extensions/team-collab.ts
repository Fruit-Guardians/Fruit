import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendTextToContent, callInternal, loadWorkerConfig } from "./common.js";
import { TEAM_LEAD_TOOL_SPECS } from "./team-tool-schemas.js";

function formatJsonResult(data: unknown): string {
  const s = JSON.stringify(data ?? { ok: false, error: "collab_ipc_failed" }, null, 2);
  // 服务端 waitEvents 已按 9.5k-10k 预算分页，此处保留 24k 安全上限确保分页内的报告绝不被二次截断（R2-2）
  return s.length > 24_000 ? `${s.slice(0, 24_000)}\n... [truncated]` : s;
}

/**
 * Collab V2 Team Lead 扩展（仅加载于全能型 Pi Lead）：
 * - 复用 `TEAM_LEAD_TOOL_SPECS` 单一事实源注册 6 个团队协作原语；
 * - 被动收信机制：在 Lead 自身执行 `bash`/`read`/`write` 等非 `team_wait` 工具返回尾部，
 *   自动排空未读信箱并追加紧凑 `<team_inbox>` 块（位于 `<untrusted_tool_output>` 之外），零轮询开销且严格保护 KV-Cache。
 */
export default function registerTeamCollab(pi: ExtensionAPI): void {
  const cfg = loadWorkerConfig();
  if (!cfg || cfg.collabRole !== "lead") return;

  pi.registerTool({
    ...TEAM_LEAD_TOOL_SPECS.team_spawn,
    async execute(_id, rawParams) {
      const resp = await callInternal<Record<string, unknown>>(cfg, "/internal/collab/spawn", "POST", rawParams, 60_000);
      return { content: [{ type: "text", text: formatJsonResult(resp) }], details: resp ?? {} };
    },
  });

  pi.registerTool({
    ...TEAM_LEAD_TOOL_SPECS.team_fork,
    async execute(_id, rawParams) {
      const resp = await callInternal<Record<string, unknown>>(cfg, "/internal/collab/fork", "POST", rawParams, 60_000);
      return { content: [{ type: "text", text: formatJsonResult(resp) }], details: resp ?? {} };
    },
  });

  pi.registerTool({
    ...TEAM_LEAD_TOOL_SPECS.team_message,
    async execute(_id, rawParams) {
      const resp = await callInternal<Record<string, unknown>>(cfg, "/internal/collab/message", "POST", rawParams, 30_000);
      return { content: [{ type: "text", text: formatJsonResult(resp) }], details: resp ?? {} };
    },
  });

  pi.registerTool({
    ...TEAM_LEAD_TOOL_SPECS.team_wait,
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
    ...TEAM_LEAD_TOOL_SPECS.team_close,
    async execute(_id, rawParams) {
      // L0 closeMember 端到端硬预算 22s，此处留足 35s IPC 宽限防止正常收尾被误判超时（R2-9）
      const resp = await callInternal<Record<string, unknown>>(cfg, "/internal/collab/close", "POST", rawParams, 35_000);
      return { content: [{ type: "text", text: formatJsonResult(resp) }], details: resp ?? {} };
    },
  });

  pi.registerTool({
    ...TEAM_LEAD_TOOL_SPECS.team_tasks,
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
