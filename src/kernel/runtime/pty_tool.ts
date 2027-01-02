/**
 * 单一复用 PTY 工具扩展（基于隔离 tmux socket），供交互式 GDB、SSH 跳板、反弹 Shell 与 chisel/gost 隧道使用。
 * 核心不变量：
 * 1. 双生命周期隔离：`scope="worker"` 绑定单 Worker 并在其退出时销毁；`scope="shared"` 绑定整道题，
 *    跨波次/跨 Explorer 持久保活隧道与立足点 Shell，仅在整题 `/close` 时由 `killSharedPtyServer` 统一清理。
 * 2. 宽终端防折行：统一 `-x 220 -y 60` 与 `capture-pane -J`，避免长 Flag/JWT/Token 因终端 80 列折行被截断。
 */
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { buildWorkerCommandEnv } from "../security/offline_guard.js";
import { createCommandSandboxWrapper, type CommandLaunchSpec } from "../security/os_sandbox.js";
import { sleep } from "../core/utils.js";
import { loadWorkerConfig } from "./worker_config.js";

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

/** 规范化 tmux 会话/Socket 令牌：去除前导 `-` 防选项注入；超长或清洗后发生字符折叠时追加 6 位哈希防 UUID 前缀碰撞 */
function sanitizeToken(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^-+/, "");
  if (!cleaned) return "default";
  if (cleaned.length <= 24 && cleaned === raw) return cleaned;
  const hash = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 6);
  return `${cleaned.slice(0, 24)}_${hash}`;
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

function runTmux(socket: string, args: string[], timeoutMs = 10_000, env?: NodeJS.ProcessEnv): string {
  return execFileSync("tmux", ["-L", socket, ...args], {
    encoding: "utf-8",
    timeout: timeoutMs,
    ...(env ? { env } : {}),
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

export interface SharedPtyInfo {
  name: string;
  command: string;
  preview: string;
}

/**
 * 零 Worker 记账的活隧道/立足点探测：由 L0 直接查询当前题目的 `scope="shared"` tmux 服务，
 * 列出所有仍在运行的共享会话、当前前台进程与最后一行输出摘要，供跨波次快照直接呈现复用。
 * 若该题未开启任何共享 PTY（绝大多数单旗题），快速返回空数组且零副作用。
 */
export function listSharedPtySessions(challengeCode: string): SharedPtyInfo[] {
  const socket = sharedTmuxSocketName(challengeCode);
  let raw = "";
  try {
    // 使用 `|` 而非 `\t` 作为 tmux `-F` 分隔符：Debian Bookworm tmux 3.3a 会把格式化输出里的 `\t` 清洗成 `_` 导致字段拆错
    raw = runTmux(socket, ["list-sessions", "-F", "#{session_name}|#{pane_current_command}|#{pane_dead}"], 2_000).trim();
  } catch {
    return [];
  }
  if (!raw) return [];

  const sessions: SharedPtyInfo[] = [];
  for (const line of raw.split("\n").slice(0, 8)) {
    const [nameRaw, cmdRaw, deadRaw] = line.split("|");
    if (deadRaw?.trim() === "1") continue;
    const name = (nameRaw ?? "").trim();
    if (!name) continue;
    const command = (cmdRaw ?? "").trim() || "sh";
    let preview = "";
    try {
      const pane = stripAnsi(runTmux(socket, ["capture-pane", "-p", "-J", "-t", `=${name}:`, "-S", "-8"], 1_500));
      const nonEmpty = pane
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      preview = nonEmpty.slice(-2).join(" | ").slice(0, 120);
    } catch {
      // Ignore capture errors for transient sessions
    }
    sessions.push({ name, command, preview });
  }
  return sessions;
}

export const PTY_CONTROL_KEYS = [
  "C-c",
  "C-d",
  "C-z",
  "C-l",
  "Escape",
  "Tab",
  "Up",
  "Down",
  "Enter",
] as const;

export type PtyControlKey = (typeof PTY_CONTROL_KEYS)[number];

const VALID_PTY_CONTROL_KEYS = new Set<string>(PTY_CONTROL_KEYS);

export interface PtyActionParams {
  action: "open" | "send" | "read" | "close" | "list";
  session?: string;
  scope?: "worker" | "shared";
  cmd?: string;
  input?: string;
  /** 发送交互式控制键（如 `C-c` 中断卡死命令、`C-d` 发送 EOF、`Escape`/`Tab`/`Up`/`Down`），严格白名单防注入 */
  control_key?: PtyControlKey;
  /** 仅发送字面量 `input` 而不自动附加回车（适用于交互菜单/确认提示/分页器按键） */
  no_enter?: boolean;
  wait_ms?: number;
  lines?: number;
}

/** 查询指定 tmux 会话是否存在及其进程存活状态（使用 `list-panes -t =<sess>` 精确核验，配合 `remain-on-exit on` 保留退出后现场输出） */
function inspectPaneState(
  socket: string,
  sess: string,
  env?: NodeJS.ProcessEnv,
): { exists: boolean; dead: boolean; exitCode?: string } {
  // tmux pane/window 命令必须带尾冒号 `=<sess>:`，否则 `=<sess>` 会被当成窗口名匹配
  const paneTarget = `=${sess}:`;
  try {
    const raw = runTmux(
      socket,
      ["list-panes", "-t", paneTarget, "-F", "#{pane_dead}:#{pane_dead_status}"],
      5_000,
      env,
    )
      .trim()
      .split("\n")[0] ?? "";
    if (!raw) return { exists: false, dead: false };
    const [deadStr, codeStr] = raw.split(":");
    return {
      exists: true,
      dead: deadStr === "1",
      exitCode: codeStr !== undefined && codeStr !== "" ? codeStr : undefined,
    };
  } catch {
    return { exists: false, dead: false };
  }
}

export async function executePtyAction(
  socket: string,
  cwd: string,
  params: PtyActionParams,
  env?: NodeJS.ProcessEnv,
  commandWrapper?: (binary: string, args: string[], cwd: string) => CommandLaunchSpec,
): Promise<string> {
  if (params.action === "list") {
    try {
      const out = runTmux(
        socket,
        ["list-sessions", "-F", "#{session_name}#{?pane_dead, (exited:#{pane_dead_status}), (running)}"],
        10_000,
        env,
      ).trim();
      return `[pty list]\n${out || "(no active sessions)"}`;
    } catch {
      return `[pty list]\n(no active sessions)`;
    }
  }

  const sess = sanitizeToken(params.session ?? "default");
  // 所有 tmux `-t` 目标统一加 `=` 前缀执行精确匹配，杜绝 `"ssh"` 前缀匹配误杀活隧道 `"ssh1"`：
  // 会话级命令（kill-session）用 `=<sess>`，窗口/窗格级命令（set-option/capture-pane/send-keys）用 `=<sess>:`
  const sessionTarget = `=${sess}`;
  const paneTarget = `=${sess}:`;

  if (params.action === "open") {
    const rawCmd = params.cmd?.trim() || "/bin/bash";
    // 独立 `";"` 会被 tmux CLI 解析为命令分隔符，兜底交由 bash 处理
    const startCmd = rawCmd === ";" ? "/bin/bash" : rawCmd;
    try {
      runTmux(socket, ["kill-session", "-t", sessionTarget], 10_000, env);
    } catch {
      // Session didn't exist yet
    }
    // 在同一 tmux 命令序列内原子启用 `remain-on-exit on` 并用 `--` 阻断命令首字符 `-` 触发选项注入；
    // 当启用 OS 沙箱时仅包裹 pane 内执行命令（tmux 服务端留在外层管理 socket，支持 worker/shared 双生命周期）
    const paneCmdArgs = commandWrapper
      ? (() => {
          const wrapped = commandWrapper("/bin/bash", ["-c", startCmd], cwd);
          return [wrapped.command, ...wrapped.args];
        })()
      : [startCmd];
    runTmux(
      socket,
      [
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
        "--",
        ...paneCmdArgs,
        ";",
        "set-option",
        "-t",
        paneTarget,
        "remain-on-exit",
        "on",
      ],
      10_000,
      env,
    );
    const waitMs = Math.min(Math.max(params.wait_ms ?? 300, 50), 5000);
    await sleep(waitMs);
    const state = inspectPaneState(socket, sess, env);
    if (!state.exists) {
      return `[pty open:${sess}] session exited immediately before output could be captured.`;
    }
    const out = stripAnsi(runTmux(socket, ["capture-pane", "-p", "-J", "-t", paneTarget, "-S", "-120"], 10_000, env));
    const suffix = state.dead
      ? `\n[pty session exited${state.exitCode !== undefined ? ` with code ${state.exitCode}` : ""}]`
      : "";
    return `[pty open:${sess}]\n${out.trimEnd()}${suffix}`;
  }

  if (params.action === "send") {
    const beforeState = inspectPaneState(socket, sess, env);
    if (!beforeState.exists) {
      return `[pty send:${sess}] session not found (closed or never opened). Use action='list' or action='open'.`;
    }
    const lines = Math.min(Math.max(params.lines ?? 120, 20), 500);
    if (beforeState.dead) {
      const out = stripAnsi(runTmux(socket, ["capture-pane", "-p", "-J", "-t", paneTarget, "-S", `-${lines}`], 10_000, env));
      return `[pty send:${sess}] session already exited${beforeState.exitCode !== undefined ? ` (code ${beforeState.exitCode})` : ""}; final output:\n${out.trimEnd()}`;
    }
    const text = params.input ?? "";
    const controlKey = typeof params.control_key === "string" ? params.control_key.trim() : "";
    if (controlKey && !VALID_PTY_CONTROL_KEYS.has(controlKey)) {
      throw new Error(`Unsupported pty control_key: ${controlKey}`);
    }
    if (text === ";") {
      // 独立 `;` 会被 tmux 当作子命令分隔符，使用十六进制字面量安全送入
      runTmux(socket, ["send-keys", "-t", paneTarget, "-H", "3b"], 10_000, env);
    } else if (text.length > 0) {
      // `--` 终止选项解析，确保 `-1`/`--help`/`-R` 等输入不会触发 tmux 选项错误或选项注入
      runTmux(socket, ["send-keys", "-t", paneTarget, "-l", "--", text], 10_000, env);
    }
    if (controlKey) {
      runTmux(socket, ["send-keys", "-t", paneTarget, controlKey], 10_000, env);
    } else if (!params.no_enter) {
      runTmux(socket, ["send-keys", "-t", paneTarget, "Enter"], 10_000, env);
    }
    const waitMs = Math.min(Math.max(params.wait_ms ?? 500, 50), 15_000);
    await sleep(waitMs);
    const afterState = inspectPaneState(socket, sess, env);
    if (!afterState.exists) {
      return `[pty send:${sess}] session closed during execution.`;
    }
    const out = stripAnsi(runTmux(socket, ["capture-pane", "-p", "-J", "-t", paneTarget, "-S", `-${lines}`], 10_000, env));
    const suffix = afterState.dead
      ? `\n[pty session exited${afterState.exitCode !== undefined ? ` with code ${afterState.exitCode}` : ""}]`
      : "";
    return `[pty send:${sess}]\n${out.trimEnd()}${suffix}`;
  }

  if (params.action === "read") {
    if (typeof params.wait_ms === "number" && params.wait_ms > 0) {
      await sleep(Math.min(params.wait_ms, 15_000));
    }
    const state = inspectPaneState(socket, sess, env);
    if (!state.exists) {
      return `[pty read:${sess}] session not found (closed or never opened). Use action='list' or action='open'.`;
    }
    const lines = Math.min(Math.max(params.lines ?? 120, 20), 500);
    const out = stripAnsi(runTmux(socket, ["capture-pane", "-p", "-J", "-t", paneTarget, "-S", `-${lines}`], 10_000, env));
    const suffix = state.dead
      ? `\n[pty session exited${state.exitCode !== undefined ? ` with code ${state.exitCode}` : ""}]`
      : "";
    return `[pty read:${sess}]\n${out.trimEnd()}${suffix}`;
  }

  if (params.action === "close") {
    try {
      runTmux(socket, ["kill-session", "-t", sessionTarget], 10_000, env);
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
  input: Type.Optional(Type.String({ description: "Input text to send for action='send'" })),
  control_key: Type.Optional(
    Type.Union(
      [
        Type.Literal("C-c"),
        Type.Literal("C-d"),
        Type.Literal("C-z"),
        Type.Literal("C-l"),
        Type.Literal("Escape"),
        Type.Literal("Tab"),
        Type.Literal("Up"),
        Type.Literal("Down"),
        Type.Literal("Enter"),
      ],
      { description: "Optional control/navigation key for action='send' (e.g. 'C-c' to interrupt, 'C-d' for EOF, 'Escape', 'Tab')." },
    ),
  ),
  no_enter: Type.Optional(
    Type.Boolean({ description: "If true, send 'input' literally without appending Enter (for raw prompts/pagers)." }),
  ),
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
  const sandboxWrapper = createCommandSandboxWrapper(cfg);

  pi.registerTool({
    name: "pty",
    label: "Persistent PTY (tmux)",
    description:
      "Manage persistent interactive terminal sessions via isolated tmux (for GDB, SSH pivoting, reverse shells, chisel/gost tunnels, interactive nc). Actions: open, send, read, close, list. Use scope='shared' for long-lived tunnels/shells that must survive across explorers.",
    parameters: PtyParamsSchema,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const p = params as PtyActionParams;
      const targetSocket = p.scope === "shared" ? sharedSocket : workerSocket;
      // `scope="shared"` 属于整题共享生命周期：剥离单 Worker 的 `FRUIT_PROCESS_TAG` 避免单 Worker 退出误杀共享隧道，
      // 但保持 cwd = ctx.cwd（workerDir），使 `../../ro/...`、`./poc.py` 与 `env-and-scope-guard` 的 `simCwd` 完全对齐。
      const ptyEnv = buildWorkerCommandEnv(process.env, cfg);
      if (p.scope === "shared") {
        delete ptyEnv.FRUIT_PROCESS_TAG;
      }
      const output = await executePtyAction(targetSocket, ctx.cwd, p, ptyEnv, sandboxWrapper);
      return {
        content: [{ type: "text", text: output }],
        details: { session: p.session ?? "", scope: p.scope ?? "worker", action: p.action },
      };
    },
  });

  // 硬不变量：单个 Worker 退出时仅销毁其私有 worker-scoped PTY，绝不破坏跨波次复用的 shared PTY；
  // 原地会话树回溯/切换（reason="fork"|"resume"）发生在同一存活进程内，保留活 PTY 供回溯后继续复用。
  pi.on("session_shutdown", (event) => {
    if (event?.reason === "fork" || event?.reason === "resume") return;
    killPtyServer(challengeCode, workerId);
  });
}
