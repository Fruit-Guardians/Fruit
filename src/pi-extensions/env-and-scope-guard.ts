import {
  createBashToolDefinition,
  isToolCallEventType,
  type BashSpawnHook,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { stripSensitiveEnv } from "../kernel/utils.js";
import { checkCommandScope } from "../kernel/verifier_gate.js";
import { extractTextContent, loadWorkerConfig } from "./common.js";

/**
 * Transparent Pi 1.11.0 Extension:
 * 1. Controls startup/session lifecycle: project_trust -> yes, session_before_compact -> cancel, cache_warming_decision -> stop
 * 2. Overrides built-in `bash` with BashSpawnHook to strip all sensitive env vars (double clean-room insurance)
 * 3. Intercepts tool_call on `bash` & `pty` to enforce anti-cheat scope & loopback proxyPort isolation
 *    (blocks 127.0.0.1:$FRUIT_LLM_PROXY_PORT, explicitly allows other local high ports for chisel/gost tunnels)
 * 4. Wraps external tool outputs in prompt-injection boundary tags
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
      return {
        block: true,
        reason: `[ScopeGuard BLOCKED] ${verdict.reason}`,
      };
    }
  });

  // Wrap ONLY the untrusted tool output in prompt-injection boundary tags,
  // keeping trusted L0 footers ([FLAG ...], [Budget: ...], [TEAM SYNC], [DOOM-LOOP ...]) outside.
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
