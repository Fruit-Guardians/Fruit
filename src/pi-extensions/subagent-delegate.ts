import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { DelegateRequest, DelegateResponse } from "../kernel/types.js";
import { callInternal, loadWorkerConfig } from "./common.js";

const RoleSchema = Type.Union([
  Type.Literal("scout"),
  Type.Literal("reverser"),
  Type.Literal("advisor"),
]);

const TaskItemSchema = Type.Object({
  role: RoleSchema,
  task: Type.String({
    description:
      "Clear, focused task for this subagent. In chain mode, `{previous}` is replaced with the prior step's summary.",
  }),
  focus_paths: Type.Optional(
    Type.Array(
      Type.String({
        description: "Optional file or directory paths inside the challenge directory to focus on (images supported for advisor).",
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
      description: "Single-mode task string (use with `role`).",
    }),
  ),
  focus_paths: Type.Optional(
    Type.Array(
      Type.String({
        description: "Optional file/dir/image paths inside challenge directory (single mode).",
      }),
    ),
  ),
  max_turns: Type.Optional(
    Type.Number({
      description: "Optional turn cap for single-mode scout/reverser (default 8, max 12).",
    }),
  ),
  tasks: Type.Optional(
    Type.Array(TaskItemSchema, {
      description: "Parallel mode: run up to 3 orthogonal subagents concurrently and return all summaries.",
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
 *   实际执行统一经 `POST /internal/delegate` 回落到 L0 控制面的 `delegation.ts`。
 */
export default function registerSubagentDelegate(pi: ExtensionAPI): void {
  const cfg = loadWorkerConfig();
  if (!cfg || cfg.isSubagent) return;

  pi.registerTool({
    name: "delegate",
    label: "Delegate Subagent (Depth=1)",
    description:
      "Delegate focused subtasks synchronously to isolated Depth=1 helpers without bloating your context. Supports 3 modes: Single ({role, task}), Parallel ({tasks: [...]} up to 3 concurrent orthogonal probes), or Chain ({chain: [...]} up to 3 sequential steps using {previous}). Roles: 'scout' (static code/JS audit OR active black-box endpoint/module probing), 'reverser' (binary/crypto/script analysis), 'advisor' (strong-model/vision consultation when stuck).",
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
