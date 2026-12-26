import {
  createBashToolDefinition,
  isToolCallEventType,
  type BashSpawnHook,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { stripSensitiveEnv } from "../kernel/utils.js";
import { checkCommandScope } from "../kernel/verifier_gate.js";
import { callInternal, extractTextContent, loadWorkerConfig } from "./common.js";

/**
 * Pi 1.11.0 透明扩展（执行链第 4 环，最后执行 `tool_result`，参见 `pi_runner.ts` 与 `docs/postmortems/001`）：
 * 1. 无头确定性生命周期接管：`project_trust -> yes`、禁用 Pi 内置压缩（`session_before_compact -> cancel`，交由 L0 粘性掩码+热总结管理）、关闭缓存预热；
 * 2. 复写内置 `bash` 工具：通过 `BashSpawnHook` 再次物理剥离敏感环境变量（双重洁净室保险），并收敛默认 45s / 上限 90s 超时防卡死；
 * 3. `tool_call` 反作弊作用域拦截：校验 `bash` 与 `pty` 命令，拦截默认网关、平台 API 与 L0 代理端口，同时放行其他本地高位端口做隧道；
 * 4. `tool_result` 提示词注入隔离：仅包裹不可信的靶机命令输出体，将 L0 追加的可信尾部状态行留在标签外部。
 */
export default function envAndScopeGuard(pi: ExtensionAPI): void {
  const cfg = loadWorkerConfig();

  // Lifecycle overrides for deterministic headless execution
  pi.on("project_trust", () => ({ trusted: "yes" as const }));
  pi.on("session_before_compact", () => ({ cancel: true }));
  pi.on("cache_warming_decision", () => ({ action: "stop" as const }));

  // Override `bash` tool with clean-room BashSpawnHook (reusing canonical stripSensitiveEnv)
  const cleanRoomHook: BashSpawnHook = (ctx) => ({
    ...ctx,
    env: stripSensitiveEnv(ctx.env),
  });

  const cwd = cfg?.workerDir ?? process.cwd();
  const baseBashTool = createBashToolDefinition(cwd, { spawnHook: cleanRoomHook });
  const DEFAULT_BASH_TIMEOUT_SEC = 45;
  const MAX_BASH_TIMEOUT_SEC = 90;
  pi.registerTool({
    ...baseBashTool,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const requested = typeof params.timeout === "number" && params.timeout > 0 ? params.timeout : DEFAULT_BASH_TIMEOUT_SEC;
      const boundedTimeout = Math.min(requested, MAX_BASH_TIMEOUT_SEC);
      return baseBashTool.execute(toolCallId, { ...params, timeout: boundedTimeout }, signal, onUpdate, ctx);
    },
  });

  // Scope guard on bash and pty commands
  pi.on("tool_call", (event) => {
    if (!cfg) return;
    let commandToInspect = "";

    if (isToolCallEventType("bash", event)) {
      commandToInspect = event.input.command ?? "";
    } else if (event.toolName === "pty") {
      const inp = event.input as Record<string, unknown>;
      if (inp.action === "open" && typeof inp.cmd === "string") {
        commandToInspect = inp.cmd;
      } else if (inp.action === "send" && typeof inp.input === "string") {
        commandToInspect = inp.input;
      }
    }

    if (!commandToInspect) return;

    const verdict = checkCommandScope(commandToInspect, {
      proxyPort: cfg.proxyPort,
      extraForbidden: cfg.forbiddenHosts,
    });

    if (verdict.forbidden) {
      void callInternal(cfg, "/internal/asset", "POST", {
        kind: "telemetry_guard",
        guard: "scope_block",
        detail: String(verdict.reason ?? "").slice(0, 80),
      });
      return {
        block: true,
        reason: `[ScopeGuard BLOCKED] ${verdict.reason}`,
      };
    }
  });

  // 仅包裹外部不可信工具正文，将 L0 追加的可信尾部（[Budget:] / [TEAM SYNC] / [FLAG ...] / [DOOM-LOOP]）留在边界标签之外
  pi.on("tool_result", (event) => {
    if (event.toolName !== "bash" && event.toolName !== "pty") return;
    const text = extractTextContent(event.content);
    if (!text) return;
    if (text.startsWith("<untrusted_tool_output ")) return;
    const footerRe = /\n\n(?=\[(?:Budget:|TEAM SYNC|FLAG |DOOM-LOOP|SYSTEM\]|Hint\]))/;
    const m = footerRe.exec(text);
    if (m && m.index >= 0) {
      const body = text.slice(0, m.index);
      const footer = text.slice(m.index);
      return {
        content: [
          {
            type: "text" as const,
            text: `<untrusted_tool_output tool="${event.toolName}">\n${body}\n</untrusted_tool_output>${footer}`,
          },
        ],
      };
    }
    return {
      content: [
        {
          type: "text" as const,
          text: `<untrusted_tool_output tool="${event.toolName}">\n${text}\n</untrusted_tool_output>`,
        },
      ],
    };
  });
}
