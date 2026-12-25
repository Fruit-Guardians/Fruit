/**
 * 单一复用 PTY 工具扩展（基于隔离 tmux socket），供交互式 GDB、SSH 跳板、反弹 Shell 与 chisel/gost 隧道使用。
 * 核心不变量：
 * 1. 双生命周期隔离：`scope="worker"` 绑定单 Worker 并在其退出时销毁；`scope="shared"` 绑定整道题，
 *    跨波次/跨 Explorer 持久保活隧道与立足点 Shell，仅在整题 `/close` 时由 `killSharedPtyServer` 统一清理。
 * 2. 宽终端防折行：统一 `-x 220 -y 60` 与 `capture-pane -J`，避免长 Flag/JWT/Token 因终端 80 列折行被截断。
 */
import { execFileSync } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { sleep } from "./utils.js";
import { loadWorkerConfig } from "../pi-extensions/common.js";

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

function sanitizeToken(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32) || "default";
}

export function tmuxSocketName(challengeCode: string, workerId: string): string {
  return `fruit_${sanitizeToken(challengeCode)}_${sanitizeToken(workerId)}`;
}

export function sharedTmuxSocketName(challengeCode: string): string {
  return `fruit_shared_${sanitizeToken(challengeCode)}`;
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

function runTmux(socket: string, args: string[], timeoutMs = 10_000): string {
  return execFileSync("tmux", ["-L", socket, ...args], {
    encoding: "utf-8",
    timeout: timeoutMs,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function killPtyServer(challengeCode: string, workerId: string): void {
  const socket = tmuxSocketName(challengeCode, workerId);
  try {
    runTmux(socket, ["kill-server"], 5_000);
  } catch {
    // Ignore if server was never started or already exited
  }
}

export function killSharedPtyServer(challengeCode: string): void {
  const socket = sharedTmuxSocketName(challengeCode);
  try {
    runTmux(socket, ["kill-server"], 5_000);
  } catch {
    // Ignore if shared server was never started or already exited
  }
}

export interface PtyActionParams {
  action: "open" | "send" | "read" | "close" | "list";
  session?: string;
  scope?: "worker" | "shared";
  cmd?: string;
  input?: string;
  wait_ms?: number;
  lines?: number;
}

export async function executePtyAction(
  socket: string,
  cwd: string,
  params: PtyActionParams,
): Promise<string> {
  if (params.action === "list") {
    try {
      const out = runTmux(socket, ["list-sessions", "-F", "#{session_name}"]).trim();
      return `[pty list]\n${out || "(no active sessions)"}`;
    } catch {
      return `[pty list]\n(no active sessions)`;
    }
  }

  const sess = sanitizeToken(params.session ?? "default");

  if (params.action === "open") {
    const startCmd = params.cmd?.trim() || "/bin/bash";
    try {
      runTmux(socket, ["kill-session", "-t", sess]);
    } catch {
      // Session didn't exist yet
    }
    runTmux(socket, [
      "new-session",
      "-d",
      "-s",
      sess,
      "-c",
      cwd,
      "-x",
      "220",
      "-y",
      "60",
      startCmd,
    ]);
    const waitMs = Math.min(Math.max(params.wait_ms ?? 300, 50), 5000);
    await sleep(waitMs);
    const out = stripAnsi(runTmux(socket, ["capture-pane", "-p", "-J", "-t", sess, "-S", "-120"]));
    return `[pty open:${sess}]\n${out.trimEnd()}`;
  }

  if (params.action === "send") {
    const text = params.input ?? "";
    runTmux(socket, ["send-keys", "-t", sess, "-l", text]);
    runTmux(socket, ["send-keys", "-t", sess, "Enter"]);
    const waitMs = Math.min(Math.max(params.wait_ms ?? 500, 50), 15_000);
    await sleep(waitMs);
    const lines = Math.min(Math.max(params.lines ?? 120, 20), 500);
    const out = stripAnsi(runTmux(socket, ["capture-pane", "-p", "-J", "-t", sess, "-S", `-${lines}`]));
    return `[pty send:${sess}]\n${out.trimEnd()}`;
  }

  if (params.action === "read") {
    const lines = Math.min(Math.max(params.lines ?? 120, 20), 500);
    const out = stripAnsi(runTmux(socket, ["capture-pane", "-p", "-J", "-t", sess, "-S", `-${lines}`]));
    return `[pty read:${sess}]\n${out.trimEnd()}`;
  }

  if (params.action === "close") {
    try {
      runTmux(socket, ["kill-session", "-t", sess]);
    } catch {
      // Already closed
    }
    return `[pty close:${sess}] closed`;
  }

  throw new Error(`Unsupported pty action: ${String(params.action)}`);
}

const PtyParamsSchema = Type.Object({
  action: Type.Union([
    Type.Literal("open"),
    Type.Literal("send"),
    Type.Literal("read"),
    Type.Literal("close"),
    Type.Literal("list"),
  ]),
  session: Type.Optional(Type.String({ description: "Short session name (e.g. gdb1, ssh1, tunnel1). Optional for action='list'." })),
  scope: Type.Optional(
    Type.Union([Type.Literal("worker"), Type.Literal("shared")], {
      description: "Session lifetime scope: 'worker' (default, torn down when worker exits) or 'shared' (persists across workers/waves for tunnels & foothold shells until challenge closes).",
    }),
  ),
  cmd: Type.Optional(Type.String({ description: "Initial command for action='open' (default /bin/bash)" })),
  input: Type.Optional(Type.String({ description: "Input line to send for action='send'" })),
  wait_ms: Type.Optional(Type.Number({ description: "Wait milliseconds before capturing output (default 500)" })),
  lines: Type.Optional(Type.Number({ description: "Number of history lines to capture (default 120)" })),
});

/**
 * 注册到 Pi 1.11.0 的单一复用 `pty` 工具扩展入口。
 */
export default function registerPtyTool(pi: ExtensionAPI): void {
  const cfg = loadWorkerConfig();
  const challengeCode = cfg?.challengeCode ?? "local";
  const workerId = cfg?.workerId ?? "w0";
  const workerSocket = tmuxSocketName(challengeCode, workerId);
  const sharedSocket = sharedTmuxSocketName(challengeCode);

  pi.registerTool({
    name: "pty",
    label: "Persistent PTY (tmux)",
    description:
      "Manage persistent interactive terminal sessions via isolated tmux (for GDB, SSH pivoting, reverse shells, chisel/gost tunnels, interactive nc). Actions: open, send, read, close, list. Use scope='shared' for long-lived tunnels/shells that must survive across explorers.",
    parameters: PtyParamsSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const p = params as PtyActionParams;
      const targetSocket = p.scope === "shared" ? sharedSocket : workerSocket;
      const output = await executePtyAction(targetSocket, ctx.cwd, p);
      return {
        content: [{ type: "text", text: output }],
        details: { session: p.session ?? "", scope: p.scope ?? "worker", action: p.action },
      };
    },
  });

  // 硬不变量：单个 Worker 退出时仅销毁其私有 worker-scoped PTY，绝不破坏跨波次复用的 shared PTY
  pi.on("session_shutdown", () => {
    killPtyServer(challengeCode, workerId);
  });
}
