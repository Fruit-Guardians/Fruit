import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { DelegateRequest, DelegateResponse } from "../kernel/core/types.js";
import { callInternal, loadWorkerConfig } from "./common.js";

const RoleSchema = Type.Union([
  Type.Literal("scout"),
  Type.Literal("reverser"),
  Type.Literal("advisor"),
]);

const ContextModeSchema = Type.Union([
  Type.Literal("clean"),
  Type.Literal("shared_facts"),
]);

const TaskItemSchema = Type.Object({
  role: RoleSchema,
  task: Type.String({
    description:
      "Clear, focused objective and expected deliverable for this subagent. In chain mode, `{previous}` is replaced with the prior step's summary.",
  }),
  boundaries: Type.Optional(
    Type.String({
      description:
        "Explicit scope boundaries (what NOT to test or overlap with sibling subagents).",
    }),
  ),
  context_mode: Type.Optional(
    ContextModeSchema,
  ),
  focus_paths: Type.Optional(
    Type.Array(
      Type.String({
        description:
          "Optional file paths inside the challenge workspace (e.g. ro/, artifacts/, or scripts/disassembly) to inject into this subagent's initial context (images supported for advisor). Internal harness files (.control/, .pinwhy/, logs) are always blocked.",
      }),
    ),
  ),
  max_turns: Type.Optional(
    Type.Number({
      description: "Optional turn cap for scout/reverser (default 8, max 12). Ignored for advisor.",
    }),
  ),
});

const DelegateParamsSchema = Type.Object({
  role: Type.Optional(RoleSchema),
  task: Type.Optional(
    Type.String({
      description: "Single-mode objective & deliverable (use with `role`).",
    }),
  ),
  boundaries: Type.Optional(
    Type.String({
      description: "Optional explicit boundaries (what NOT to touch) for single mode.",
    }),
  ),
  context_mode: Type.Optional(ContextModeSchema),
  focus_paths: Type.Optional(
    Type.Array(
      Type.String({
        description: "Optional file/image paths inside challenge directory (single mode).",
      }),
    ),
  ),
  max_turns: Type.Optional(
    Type.Number({
      description: "Optional turn cap for single-mode scout/reverser (default 8, max 12). Ignored for advisor.",
    }),
  ),
  tasks: Type.Optional(
    Type.Array(TaskItemSchema, {
      description:
        "Parallel mode: run 2-3 orthogonal subagents concurrently with distinct boundaries and return summaries + artifact pointers.",
    }),
  ),
  chain: Type.Optional(
    Type.Array(TaskItemSchema, {
      description: "Chain mode: run up to 3 subagents sequentially, injecting `{previous}` from step N-1 into step N.",
    }),
  ),
});

/**
 * Fruit 原生 Depth=1 同步子智能体委派扩展：
 * - 物理锁死层级深度：仅对顶层 Worker（`!cfg.isSubagent`）注册单一精简工具 `delegate`，子智能体绝不加载此工具；
 * - 支持 Single（`{role, task}`）、Parallel（`{tasks: [...]}` 最多 3 路并发正交探测）与 Chain（`{chain: [...]}` 通过 `{previous}` 串行接力），
 *   并支持由上层 Agent 按子任务自主指定 `context_mode`（`clean` 防偏见锚定 / `shared_facts` 挂载共享事实）、`boundaries` 与 `focus_paths`；
 *   每次执行产物由 L0 自动归档为 Artifact 指针（区分模型摘要与原始工具观测）供上层按需核验。
 */
export default function registerSubagentDelegate(pi: ExtensionAPI): void {
  const cfg = loadWorkerConfig();
  if (!cfg || cfg.isSubagent) return;

  pi.registerTool({
    name: "delegate",
    label: "Delegate Subagent (Depth=1)",
    description:
      "Delegate focused subtasks synchronously to isolated Depth=1 helpers and receive summaries plus raw-evidence artifact paths. Scaling: handle simple single-path tasks yourself; use 1 subagent for a focused audit/reverse task; use Parallel ({tasks:[...]}) with 2-3 orthogonal subagents and distinct `boundaries` when exploring unclear surfaces or competing hypotheses. Set `context_mode`: 'clean' (default for scout/reverser — independent fresh eyes without prior hypotheses) or 'shared_facts' (mount verified snapshot; default for advisor). Roles: 'scout', 'reverser', 'advisor'.",
    parameters: DelegateParamsSchema,
    async execute(_toolCallId, rawParams) {
      const params = rawParams as DelegateRequest;
      const mode: "single" | "parallel" | "chain" = params.tasks?.length
        ? "parallel"
        : params.chain?.length
          ? "chain"
          : "single";
      const modeLabel = mode === "single" ? (params.role ?? "single") : mode;

      const resp = await callInternal<DelegateResponse>(
        cfg,
        "/internal/delegate",
        "POST",
        params,
        240_000,
      );

      if (!resp) {
        return {
          content: [
            {
              type: "text",
              text: `[delegate:${modeLabel}] Failed to contact L0 delegate service or timed out.`,
            },
          ],
          details: { mode, role: params.role ?? "batch", ok: false, flags_found: 0 },
        };
      }

      const trimmedSummary = (resp.summary || "(empty response)").slice(0, 2400);
      const extras: string[] = [];
      if (resp.flags_found && resp.flags_found > 0) {
        extras.push(`Flags captured by subagent(s): ${resp.flags_found}`);
      }
      if (resp.artifacts?.length) {
        extras.push(`Artifacts: ${resp.artifacts.slice(0, 6).join(", ")}`);
      }
      if (!resp.ok && resp.error) {
        extras.push(`Error: ${resp.error}`);
      }

      const headerTag = resp.mode && resp.mode !== "single" ? `${resp.mode}` : resp.role;
      const body = [
        `[delegate:${headerTag} ok=${resp.ok}]`,
        trimmedSummary,
        ...(extras.length ? ["", ...extras] : []),
      ].join("\n");

      return {
        content: [{ type: "text", text: body }],
        details: {
          mode: resp.mode ?? "single",
          role: resp.role,
          ok: resp.ok,
          flags_found: resp.flags_found ?? 0,
        },
      };
    },
  });
}
