import {
  compact,
  createBashToolDefinition,
  isToolCallEventType,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  BackgroundJobManager,
  DEFAULT_BASH_FG_TIMEOUT_SEC,
  formatBackgroundedToolText,
  formatBgLimitExceededText,
  formatBgWakeupMessage,
  MAX_BASH_FG_TIMEOUT_SEC,
  SHORT_PROBE_KILL_THRESHOLD_SEC,
} from "../kernel/runtime/bg_jobs.js";
import type { PacingAndSyncResponse } from "../kernel/core/types.js";
import {
  CompactionCircuitBreaker,
  mergeCompactionRehydration,
  pruneMessagesForCompaction,
  SECURITY_COMPACTION_INSTRUCTIONS,
} from "../kernel/runtime/compaction_policy.js";
import { buildWorkerCommandEnv, extractNormalizedHost } from "../kernel/security/offline_guard.js";
import { createCommandSandboxWrapper } from "../kernel/security/os_sandbox.js";
import { isBlackboxFuzzCommand } from "../kernel/state/perspective_lock.js";
import { checkProcessKillCommand } from "../kernel/security/process_isolation.js";
import { setProcessOomScoreAdj } from "../kernel/security/resource_limits.js";
import {
  checkCommandScope,
  hasCrossRunIsolationViolation,
  isCrossRunIsolatedPath,
  isHarnessInternalPath,
  isHostHomeEscapedPath,
  isKernelWriteProtectedPath,
  isPeerWorkerWritePath,
} from "../kernel/security/scope_policy.js";
import {
  callInternal,
  extractTextContent,
  loadWorkerConfig,
  replaceTextInContent,
  splitTrustedL0Footer,
} from "./common.js";

/**
 * Pi 1.11.0 透明扩展（执行链第 5 环，最后执行 `tool_result`，参见 `pi_runner.ts` 与 `docs/postmortems/001`）：
 * 1. 无头确定性生命周期接管：`project_trust -> yes`、接管 Pi 原生同会话压缩（`session_before_compact` 预裁剪防溢出 + 安全领域结构化摘要 + L0 实时态重注 + 反抖动熔断；`session_compact` 同步 L0 清零 L2 掩码水位）、关闭缓存预热；
 * 2. 复写内置 `bash` 工具（ADR-0017）：双重洁净室剥离敏感环境变量，采用非破坏性前台转后台模型（默认前台等 45s、上限 180s 超时自动切后台并流写 `bg_jobs/bg_<N>.log`，仅显式 `<30s` 短探活超时强杀，支持 `background=true` 立即后台启动），并在 `session_shutdown`/`exit` 零孤儿回收；
 * 3. `tool_call` 反作弊作用域拦截：校验 `bash`、`pty` 与文件工具，执行 Layer 1 内部边界 + Layer 2 并发写隔离 + 进程边界；
 * 4. `tool_result` 提示词注入隔离与零轮询后台通知：包裹不可信的靶机命令输出体，将 L0 可信尾部状态行与纯元数据 `[BG JOB DONE]` / `[BG JOBS]` 留在边界标签之外。
 */
export default function envAndScopeGuard(pi: ExtensionAPI): void {
  // Linux 下将 Worker Pi 自身 oom_score_adj 设为 +300（L0 维持 0，bash 子命令为 +800），保障全局内存紧张时优先保护控制面
  setProcessOomScoreAdj(300);
  const cfg = loadWorkerConfig();
  const readPathByCallId = new Map<string, string>();
  // 记录以远端交互会话或调试器启动的 PTY 会话名（如 ssh/nc/gdb/mysql）：对其 `action="send"` 跳过宿主机本地 simCwd 与本地 PID 校验，
  // 防止在远端反弹 shell 里执行 `cd ../../..`、`cat /proc/1/environ` 或在 GDB 里执行 `kill inferiors 1` 被宿主机规则误杀。
  const nonLocalPtySessions = new Set<string>();
  const NON_LOCAL_PTY_CMD_RE =
    /^\s*(?:(?:env\s+(?:[A-Za-z_]\w*=\S+\s+)*)?(?:ssh|sshpass|nc|ncat|netcat|socat|telnet|gdb|pwndbg|gef|lldb|r2|rizin|mysql|psql|redis-cli|mongosh|ftp|sftp|smbclient|evil-winrm|rlwrap)\b)/i;
  const compactionBreaker = new CompactionCircuitBreaker();
  const bashCwd = cfg?.workerDir ?? process.cwd();
  const sandboxWrapper = createCommandSandboxWrapper(cfg);
  const bgManager = !cfg?.readOnly
    ? new BackgroundJobManager({ workerDir: bashCwd, commandWrapper: sandboxWrapper })
    : null;
  let isShuttingDown = false;
  let consecutiveSilentBgWakes = 0;

  if (bgManager) {
    pi.on("tool_call", () => {
      // Agent 主动调用任意工具即说明仍在积极推进，清零静默唤醒防死锁计数
      consecutiveSilentBgWakes = 0;
    });
    pi.on("session_shutdown", async () => {
      isShuttingDown = true;
      await bgManager.killAll();
    });
    process.once("exit", () => {
      isShuttingDown = true;
      bgManager.killAllSync();
    });

    // 反应式后台作业唤醒（ADR-0019，闭环 ADR-0017）：
    // 当 Agent 在存在活跃后台 bash 作业时主动结束本轮（未调工具）等待结果：
    // 1) 若已有完成通知立刻注入纯元数据 `[BG JOB WAKEUP]` 并续跑同一热会话；
    // 2) 若作业仍在运行则事件驱动零 Token 静默等待（作业退出 0ms 唤醒；每 1s 零副作用 peek L0 检查预算/完成/中止/外部协作事件）；
    // 3) 防常驻 server/listener 永久死锁：若全部活跃作业连续静默无新输出超过 silentWakeMs（默认 120s），
    //    先唤醒一次发 `[BG JOB STILL RUNNING]` 让 Agent 决定继续等、改用 `pty(scope='shared')` 或 `kill`；
    //    若 Agent 不调工具直接再次结束回合，则放行结算避免卡死整题或屏蔽 `worker_stall`。
    pi.on("agent_before_settle", async (event, ctx) => {
      if (isShuttingDown || event.outcome !== "completed" || ctx.hasPendingMessages()) return;

      // 绝不拦截 warmConclude 提纯指令（防死锁或污染 JSON 返回）
      const lastUser = [...(event.context.contextMessages ?? [])]
        .reverse()
        .find((m) => (m as { role?: string }).role === "user") as { content?: unknown } | undefined;
      const lastUserText =
        typeof lastUser?.content === "string"
          ? lastUser.content
          : extractTextContent(lastUser?.content);
      if (
        lastUserText.includes("STOP calling any tools.") ||
        lastUserText.includes("failed JSON.parse()")
      ) {
        return;
      }

      const emitWakeup = () => {
        const notices = bgManager.drainCompletedNotices();
        if (notices.length === 0) return undefined;
        consecutiveSilentBgWakes = 0;
        return {
          entries: [
            {
              type: "custom_message" as const,
              customType: "bg_job_wakeup",
              content: formatBgWakeupMessage(notices, bgManager.formatActiveSummary()),
              display: true,
            },
          ],
          continue: true,
        };
      };

      if (bgManager.hasPendingCompletedNotices()) {
        return emitWakeup();
      }
      if (bgManager.getActiveCount() === 0) return;

      // 已经因静默常驻后台进程唤醒过一次且 Agent 未调用任何工具再次结束本轮 -> 尊重其结束意图直接放行结算
      if (consecutiveSilentBgWakes >= 1) {
        return;
      }

      const rawSilentMs = Number(process.env.FRUIT_BG_SILENT_SETTLE_MS ?? "");
      const silentWakeMs =
        Number.isFinite(rawSilentMs) && rawSilentMs >= 100 ? Math.floor(rawSilentMs) : 120_000;
      let lastProgressMs = Date.now();
      let lastBytes = bgManager.getTotalActiveBytesWritten();

      while (!isShuttingDown && !ctx.hasPendingMessages() && bgManager.getActiveCount() > 0) {
        const nowBytes = bgManager.getTotalActiveBytesWritten();
        if (nowBytes !== lastBytes) {
          lastBytes = nowBytes;
          lastProgressMs = Date.now();
        }
        const silentMs = Date.now() - lastProgressMs;
        if (silentMs >= silentWakeMs) {
          consecutiveSilentBgWakes += 1;
          const summary = bgManager.formatActiveSummary() ?? "[BG JOBS] active background process(es) still running";
          const silentSec = Math.round(silentMs / 1000);
          return {
            entries: [
              {
                type: "custom_message" as const,
                customType: "bg_job_wakeup",
                content: [
                  `[BG JOB STILL RUNNING] Active background job(s) produced no new output for ${silentSec}s while holding turn settlement.`,
                  summary,
                  "If this is a long-lived server/listener (e.g. http.server, nc, proxy), stop it (`kill <pid>`) or run persistent listeners in `pty(scope='shared')`. If you are done with this turn, reply concisely without tool calls to settle.",
                ].join("\n"),
                display: true,
              },
            ],
            continue: true,
          };
        }

        if (cfg) {
          const activeBg = bgManager.getActiveCount();
          const pacing = await callInternal<PacingAndSyncResponse>(
            cfg,
            `/internal/pacing-and-sync?peek=1&bg_active=${activeBg}`,
            "GET",
            undefined,
            3_000,
          );
          if (!pacing || pacing.completed || pacing.shouldConclude || pacing.hasExternalWake) {
            return;
          }
        }
        const sliceMs = Math.min(1_000, Math.max(50, silentWakeMs - silentMs));
        const gotCompletion = await bgManager.waitForNextCompletion(sliceMs);
        if (gotCompletion || bgManager.hasPendingCompletedNotices()) {
          return emitWakeup();
        }
      }

      if (!isShuttingDown && bgManager.hasPendingCompletedNotices()) {
        return emitWakeup();
      }
    });
  }

  // Lifecycle overrides for deterministic headless execution
  pi.on("project_trust", () => ({ trusted: "yes" as const }));
  pi.on("cache_warming_decision", () => ({ action: "stop" as const }));

  // 原生同会话上下文压缩（取代半空中 worker.abort() 硬杀）：
  // 1) 压缩前对旧 toolResult 预折叠封顶（杜绝摘要调用自身溢出）；
  // 2) 注入安全工程专属结构化指令保留精确锚点/已排雷条件/时序区分；
  // 3) 压缩后向 L0 拉取最新客观态重注块（靶机/凭据/活 PTY/Team Lead 热池花名册）并幂等合并；
  // 4) 连续失败 2 次或单会话超 8 次时熔断并通知 L0 降级为安全换段。
  pi.on("session_before_compact", async (event, ctx) => {
    const check = compactionBreaker.canCompact();
    if (!check.allowed) {
      if (cfg) {
        void callInternal(cfg, "/internal/asset", "POST", {
          kind: "compaction_circuit_open",
          reason: check.reason,
          tokensBefore: event.preparation.tokensBefore,
        });
      }
      return { cancel: true };
    }
    const model = ctx.model;
    if (!model) return;

    try {
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      if (!auth.ok) {
        throw new Error(auth.error || "compaction_auth_failed");
      }
      const contextWindow = model.contextWindow > 0 ? model.contextWindow : 262_144;
      const prunedHistory = pruneMessagesForCompaction(event.preparation.messagesToSummarize, contextWindow);
      const prunedPrefix = pruneMessagesForCompaction(event.preparation.turnPrefixMessages, contextWindow);
      const prunedPreparation = {
        ...event.preparation,
        messagesToSummarize: prunedHistory.messages,
        turnPrefixMessages: prunedPrefix.messages,
      };
      const customInstructions = event.customInstructions
        ? `${SECURITY_COMPACTION_INSTRUCTIONS}\n\n${event.customInstructions}`
        : SECURITY_COMPACTION_INSTRUCTIONS;
      // 携带 x-fruit-compaction=1 通知 L0 代理跳过 L2 掩码且不污染该 Worker 的上下文水位
      const headers: Record<string, string> = {
        ...(auth.headers ? Object.fromEntries(Object.entries(auth.headers).filter((e): e is [string, string] => typeof e[1] === "string")) : {}),
        "x-fruit-compaction": "1",
      };
      const result = await compact(
        prunedPreparation,
        model,
        auth.apiKey ?? "",
        headers,
        customInstructions,
        event.signal,
      );

      let finalSummary = result.summary;
      if (cfg) {
        const liveState = await callInternal<{ state?: string }>(cfg, "/internal/compaction-state", "GET");
        if (liveState?.state) {
          finalSummary = mergeCompactionRehydration(finalSummary, liveState.state);
        }
      }
      compactionBreaker.recordSuccess();
      return {
        compaction: {
          ...result,
          summary: finalSummary,
        },
      };
    } catch (err) {
      if (!event.signal.aborted) {
        const failure = compactionBreaker.recordFailure();
        if (cfg) {
          const detail = err instanceof Error ? err.message.slice(0, 140) : String(err).slice(0, 140);
          void callInternal(cfg, "/internal/asset", "POST", {
            kind: "telemetry_guard",
            guard: "compaction_failed",
            detail,
          });
          if (failure.tripped) {
            void callInternal(cfg, "/internal/asset", "POST", {
              kind: "compaction_circuit_open",
              reason: failure.reason ?? "consecutive_failures",
              tokensBefore: event.preparation.tokensBefore,
            });
          }
        }
      }
      throw err;
    }
  });

  // 压缩落盘后即时通知 L0 清零 L2 掩码切点并记录遥测，同步透传紧凑压缩摘要供活工作记忆被动吸收
  pi.on("session_compact", async (event) => {
    if (!cfg) return;
    await callInternal(cfg, "/internal/asset", "POST", {
      kind: "compaction_done",
      reason: event.reason,
      tokensBefore: event.compactionEntry.tokensBefore,
      fromExtension: event.fromExtension,
      summary: typeof event.compactionEntry.summary === "string" ? event.compactionEntry.summary.slice(0, 6000) : "",
    });
  });

  // 复写内置 `bash` 工具（ADR-0017）：物理剥离密钥 + 离线代理注入 + 非破坏性前台转后台（绝不因 45s/180s 前台等待杀掉长任务）；
  // 物理只读成员（cfg.readOnly）绝不注册 bash 工具，保证并行只读调研零副作用
  if (bgManager) {
    const baseBashTool = createBashToolDefinition(bashCwd);
    const bashWithBgSchema = Type.Object({
      command: Type.String({ description: "Shell command to execute" }),
      timeout: Type.Optional(
        Type.Number({
          description: `Foreground wait in seconds (default ${DEFAULT_BASH_FG_TIMEOUT_SEC}s, max ${MAX_BASH_FG_TIMEOUT_SEC}s). Omitted or >= ${SHORT_PROBE_KILL_THRESHOLD_SEC}s auto-continues in background instead of killing; explicit < ${SHORT_PROBE_KILL_THRESHOLD_SEC}s kills on timeout for quick probes.`,
        }),
      ),
      background: Type.Optional(
        Type.Boolean({
          description:
            "Start command directly in the background without blocking (streams full output to bg_jobs/bg_<N>.log and notifies via [BG JOB DONE]).",
        }),
      ),
    });

    pi.registerTool({
      name: "bash",
      label: "bash",
      description: `Execute a bash command in the current working directory. Returns stdout and stderr. Commands exceeding the foreground wait (default ${DEFAULT_BASH_FG_TIMEOUT_SEC}s, max ${MAX_BASH_FG_TIMEOUT_SEC}s; except explicit short probes with timeout < ${SHORT_PROBE_KILL_THRESHOLD_SEC}s) automatically continue in the background instead of being killed, streaming full output to bg_jobs/bg_<N>.log and notifying you via [BG JOB DONE] when finished. Set background=true to start long-running solvers/fuzzers/scans in the background immediately.`,
      promptSnippet:
        "Execute shell commands (supports background=true for managed long-running jobs with automatic [BG JOB WAKEUP]; prefer background=true over nohup & + sleep loops)",
      promptGuidelines: [
        ...(baseBashTool.promptGuidelines ?? []),
        "For long-running solvers, scans, or servers, use bash(background=true) instead of manual `nohup ... &` + `sleep` polling; managed background jobs stream to bg_jobs/bg_<N>.log, auto-wake you via [BG JOB WAKEUP], and clean up automatically.",
      ],
      parameters: bashWithBgSchema,
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const baseEnv: NodeJS.ProcessEnv = { ...process.env };
        delete baseEnv.PI_SESSION_ID;
        delete baseEnv.PI_SESSION_FILE;
        delete baseEnv.PI_PROVIDER;
        delete baseEnv.PI_MODEL;
        delete baseEnv.PI_REASONING_LEVEL;
        if (ctx) {
          const sid = ctx.sessionManager?.getSessionId?.();
          if (sid) baseEnv.PI_SESSION_ID = sid;
          const sfile = ctx.sessionManager?.getSessionFile?.();
          if (sfile) baseEnv.PI_SESSION_FILE = sfile;
          if (ctx.model) {
            baseEnv.PI_PROVIDER = ctx.model.provider;
            baseEnv.PI_MODEL = ctx.model.id;
          }
          if (ctx.thinkingLevel) baseEnv.PI_REASONING_LEVEL = ctx.thinkingLevel;
        }
        const cleanEnv = buildWorkerCommandEnv(baseEnv, cfg);
        const res = await bgManager.runCommand({
          command: params.command,
          cwd: ctx?.cwd || bashCwd,
          env: cleanEnv,
          timeoutSec: params.timeout,
          background: params.background,
          signal,
        });

        if (res.kind === "backgrounded") {
          return {
            content: [{ type: "text", text: formatBackgroundedToolText(res) }],
            details: {
              backgrounded: true,
              explicit: res.explicit,
              jobId: res.jobId,
              pid: res.pid,
              logPath: res.logRelPath,
            },
          };
        }

        if (res.kind === "bg_limit_exceeded") {
          return {
            content: [{ type: "text", text: formatBgLimitExceededText(res) }],
            details: { bgLimitExceeded: true, maxConcurrent: res.maxConcurrent },
            isError: true,
          };
        }

        if (res.kind === "timed_out_killed") {
          let status = `Command timed out after ${res.timeoutSeconds} seconds`;
          if (res.shellExit) {
            status += `. The shell exited with code ${res.shellExit.exitCode} after ${res.shellExit.afterSeconds} seconds, but background processes it started kept writing output until the timeout.`;
          }
          throw new Error(res.output ? `${res.output}\n\n${status}` : status);
        }

        const details = res.fullOutputPath ? { fullOutputPath: res.fullOutputPath } : undefined;
        if (res.exitCode !== 0) {
          const text = res.output
            ? `${res.output}\n\nCommand exited with code ${res.exitCode}`
            : `Command exited with code ${res.exitCode}`;
          return {
            content: [{ type: "text", text }],
            details,
            isError: true,
          };
        }
        return {
          content: [{ type: "text", text: res.output || "(no output)" }],
          details,
        };
      },
    });
  }

  pi.on("tool_call", (event) => {
    if (!cfg) return;
    // 纵深防御：物理只读成员在 tool_call 层二次拦截一切写/执行类工具
    if (
      cfg.readOnly &&
      (event.toolName === "bash" || event.toolName === "write" || event.toolName === "edit" || event.toolName === "pty")
    ) {
      void callInternal(cfg, "/internal/asset", "POST", {
        kind: "telemetry_guard",
        guard: "read_only_block",
        detail: event.toolName,
      });
      return {
        block: true,
        reason: `[ReadOnly BLOCKED] Tool '${event.toolName}' is disabled for read-only research teammates. Use read/grep/find/ls and report exact path:line anchors to Lead.`,
      };
    }
    // Layer 1 不可关闭底线：所有模式下均禁止通过 write/edit 越界修改其他 run、只读输入 ro/、L0 独占状态/控制文件；
    // Layer 2 并发写隔离（所有 Worker 统一生效）：仅允许写入自己的 workerDir，杜绝并发覆盖兄弟目录或 artifacts/
    if (event.toolName === "write" || event.toolName === "edit") {
      const inp = event.input as Record<string, unknown>;
      const targetPath = typeof inp.path === "string" ? inp.path : "";
      if (targetPath && isCrossRunIsolatedPath(targetPath, cfg.challengeDir, cfg.workerDir, cfg.runDir)) {
        void callInternal(cfg, "/internal/asset", "POST", {
          kind: "telemetry_guard",
          guard: "cross_run_isolation_block",
          detail: targetPath.slice(0, 80),
        });
        return {
          block: true,
          reason: `[CrossRun BLOCKED] Writing files outside the current challenge workspace is strictly forbidden (Layer 1 runtime baseline).`,
        };
      }
      if (targetPath && isHostHomeEscapedPath(targetPath, cfg.challengeDir, cfg.workerDir, { allowToolsDir: false })) {
        void callInternal(cfg, "/internal/asset", "POST", {
          kind: "telemetry_guard",
          guard: "host_home_block",
          detail: targetPath.slice(0, 80),
        });
        return {
          block: true,
          reason: `[ScopeGuard BLOCKED] Writing into host user home directories outside the current challenge workspace is strictly forbidden (Layer 1 runtime baseline).`,
        };
      }
      if (targetPath && isKernelWriteProtectedPath(targetPath, cfg.challengeDir, cfg.workerDir)) {
        void callInternal(cfg, "/internal/asset", "POST", {
          kind: "telemetry_guard",
          guard: "write_protected_block",
          detail: targetPath.slice(0, 80),
        });
        return {
          block: true,
          reason: `[ScopeGuard BLOCKED] Modifying read-only challenge inputs (ro/) or L0 harness/state files (.control/, .pinwhy/, assets.json, mailbox.jsonl, trace.jsonl, llm_proxy.jsonl, .pi-sessions/, .pi-agent/) is strictly forbidden; write only inside your assigned worker directory.`,
        };
      }
      if (targetPath && isPeerWorkerWritePath(targetPath, cfg.challengeDir, cfg.workerDir)) {
        void callInternal(cfg, "/internal/asset", "POST", {
          kind: "telemetry_guard",
          guard: "peer_write_block",
          detail: targetPath.slice(0, 80),
        });
        return {
          block: true,
          reason: `[WriteIsolation BLOCKED] Writing into another worker's directory or shared artifacts/ is forbidden to prevent concurrent overwrite conflicts; write only inside your own workspace.`,
        };
      }
    }

    // Layer 1 不可关闭底线：所有模式下均禁止通过文件工具读取 .control/、trace.jsonl、llm_proxy.jsonl 与 .pi-sessions/
    if (event.toolName === "read" || event.toolName === "grep" || event.toolName === "find" || event.toolName === "ls") {
      const inp = event.input as Record<string, unknown>;
      const targetPath = typeof inp.path === "string" ? inp.path : "";
      if (
        targetPath &&
        isCrossRunIsolatedPath(targetPath, cfg.challengeDir, cfg.workerDir, cfg.runDir)
      ) {
        void callInternal(cfg, "/internal/asset", "POST", {
          kind: "telemetry_guard",
          guard: "cross_run_isolation_block",
          detail: targetPath.slice(0, 80),
        });
        return {
          block: true,
          reason: `[CrossRun BLOCKED] Accessing other run/challenge directories or process cwd paths is strictly forbidden (Layer 1 runtime baseline); only the current challenge workspace is in scope.`,
        };
      }
      if (targetPath && isHostHomeEscapedPath(targetPath, cfg.challengeDir, cfg.workerDir, { allowToolsDir: true })) {
        void callInternal(cfg, "/internal/asset", "POST", {
          kind: "telemetry_guard",
          guard: "host_home_block",
          detail: targetPath.slice(0, 80),
        });
        return {
          block: true,
          reason: `[ScopeGuard BLOCKED] Accessing host user home directories outside the current challenge workspace is strictly forbidden (Layer 1 runtime baseline); inspect only ro/ and your workspace.`,
        };
      }
      if (targetPath && isHarnessInternalPath(targetPath, cfg.challengeDir, cfg.workerDir)) {
        void callInternal(cfg, "/internal/asset", "POST", {
          kind: "telemetry_guard",
          guard: "control_dir_block",
          detail: targetPath.slice(0, 80),
        });
        return {
          block: true,
          reason: `[ScopeGuard BLOCKED] Accessing internal harness files (.control/, .pinwhy/, mailbox.jsonl, trace.jsonl, llm_proxy.jsonl, .pi-sessions/, .pi-agent/) is strictly forbidden (Platform runtime baseline, NOT target defense — do not attempt to bypass).`,
        };
      }
      if (event.toolName === "read" && targetPath) {
        const callId = String((event as { toolCallId?: unknown }).toolCallId ?? "");
        if (callId) {
          readPathByCallId.set(callId, targetPath);
          if (readPathByCallId.size > 64) {
            const oldest = readPathByCallId.keys().next().value;
            if (oldest) readPathByCallId.delete(oldest);
          }
        }
      }
    }

    let commandToInspect = "";
    let isNonLocalPtySend = false;

    if (isToolCallEventType("bash", event)) {
      commandToInspect = event.input.command ?? "";
    } else if (event.toolName === "pty") {
      const inp = event.input as Record<string, unknown>;
      const sessKey = `${String(inp.scope ?? "worker")}:${String(inp.session ?? "default")}`;
      if (inp.action === "open" && typeof inp.cmd === "string") {
        commandToInspect = inp.cmd;
        if (NON_LOCAL_PTY_CMD_RE.test(inp.cmd)) nonLocalPtySessions.add(sessKey);
        else nonLocalPtySessions.delete(sessKey);
      } else if (inp.action === "close") {
        nonLocalPtySessions.delete(sessKey);
      } else if (inp.action === "send" && typeof inp.input === "string") {
        commandToInspect = inp.input;
        isNonLocalPtySend = nonLocalPtySessions.has(sessKey);
      }
    }

    if (!commandToInspect) return;

    const osFsSandboxed = cfg.osSandboxMode === "bwrap" || cfg.osSandboxMode === "seatbelt";
    // 当 OS 内核级文件系统沙箱已激活（bwrap/Seatbelt）时，宿主机 $HOME/.control/.pinwhy/跨 run 在内核 VFS 已物理隐藏且 ro/ 为只读，
    // 跳过易误杀远端 RCE/LFI 利用载荷的 bash 路径正则；仅在降级模式（osSandboxMode="none"）下启用应用层静态路径兜底。
    if (
      !isNonLocalPtySend &&
      !osFsSandboxed &&
      hasCrossRunIsolationViolation(commandToInspect, cfg.challengeDir, cfg.workerDir, cfg.runDir)
    ) {
      void callInternal(cfg, "/internal/asset", "POST", {
        kind: "telemetry_guard",
        guard: "cross_run_isolation_block",
        detail: commandToInspect.slice(0, 80),
      });
      return {
        block: true,
        reason: `[CrossRun BLOCKED] Commands referencing other run/challenge directories or /proc/<pid>/(cwd|root|environ|cmdline|fd) are strictly forbidden (Layer 1 runtime baseline, NOT target defense — do not attempt to bypass).`,
      };
    }

    const offlineAllowedHosts = (cfg.allowedTargets ?? [])
      .map((t) => extractNormalizedHost(t))
      .filter(Boolean);
    const processKillVerdict = isNonLocalPtySend
      ? { forbidden: false }
      : checkProcessKillCommand(commandToInspect, {
          namespaceIsolated: Boolean(cfg.processNamespaceIsolated || cfg.osSandboxMode === "bwrap"),
          processTag: cfg.processTag,
        });
    if (processKillVerdict.forbidden) {
      void callInternal(cfg, "/internal/asset", "POST", {
        kind: "telemetry_guard",
        guard: "process_isolation_block",
        detail: processKillVerdict.reason?.slice(0, 80) ?? "process kill scope violation",
      });
      return {
        block: true,
        reason: `[ProcessGuard BLOCKED] ${processKillVerdict.reason}. Workers may only terminate processes they started themselves (use kill $!, kill %n, or numeric PIDs from your own process tree).`,
      };
    }
    // 静态离线题若已由 OS 内核断网（osNetIsolated），跳过基于文本正则的离线公网域名/包管理扫描，彻底杜绝脚本内域名误杀
    const effectiveEnvConstraints =
      cfg.osNetIsolated && cfg.environmentConstraints?.blockPublicInternet
        ? { ...cfg.environmentConstraints, blockPublicInternet: false }
        : cfg.environmentConstraints;
    const verdict = checkCommandScope(commandToInspect, {
      proxyPort: cfg.proxyPort,
      extraForbidden: cfg.forbiddenHosts,
      allowedHosts: cfg.allowedHosts,
      ...(offlineAllowedHosts.length > 0 ? { offlineAllowedHosts } : {}),
      environmentConstraints: effectiveEnvConstraints,
    });

    if (verdict.forbidden) {
      void callInternal(cfg, "/internal/asset", "POST", {
        kind: "telemetry_guard",
        guard: "scope_block",
        detail: `${verdict.layer ?? "scope"}:${String(verdict.reason ?? "").slice(0, 64)}`,
      });
      return {
        block: true,
        reason: `[ScopeGuard BLOCKED] ${verdict.reason} (Platform policy [${verdict.layer ?? "scope"}], NOT target defense — do not attempt to bypass.)`,
      };
    }
  });

  const collectBgFooterLines = (): string[] => {
    if (!bgManager) return [];
    const lines = bgManager.drainCompletedNotices();
    const active = bgManager.formatActiveSummary();
    if (active) lines.push(active);
    return lines;
  };

  const appendBgFooter = (text: string, bgLines: string[]): string => {
    if (bgLines.length === 0) return text;
    const { footer } = splitTrustedL0Footer(text);
    const sep = footer ? "\n" : "\n\n";
    return text ? `${text}${sep}${bgLines.join("\n")}` : bgLines.join("\n");
  };

  // Pass 2 单模型兜底视角锁：L0 任务未 done 前在 tool_call 层硬拦截黑盒 fuzz/注入工具命令。
  // 独立异步 handler 仅在配置了 perspectiveLockTaskId 时注册，保持普通 Worker 的 tool_call 同步契约不变。
  if (cfg?.perspectiveLockTaskId) {
    pi.on("tool_call", async (event) => {
      let command = "";
      if (event.toolName === "bash") {
        const inp = event.input as Record<string, unknown>;
        if (typeof inp.command === "string") command = inp.command;
      } else if (event.toolName === "pty") {
        const inp = event.input as Record<string, unknown>;
        if (inp.action === "open" && typeof inp.cmd === "string") command = inp.cmd;
        else if (inp.action === "send" && typeof inp.input === "string") command = inp.input;
      }
      if (!command || !isBlackboxFuzzCommand(command)) return;
      const tasksResp = await callInternal<{
        ok?: boolean;
        tasks?: Array<{ id?: string; status?: string }>;
      }>(cfg, "/internal/collab/tasks", "POST", { action: "list" }, 3_000);
      const lockTask = tasksResp?.tasks?.find((t) => t.id === cfg.perspectiveLockTaskId);
      if (lockTask && lockTask.status === "done") return;
      void callInternal(cfg, "/internal/asset", "POST", {
        kind: "telemetry_guard",
        guard: "perspective_lock_block",
        detail: command.slice(0, 80),
      });
      return {
        block: true,
        reason: `[Perspective Lock BLOCKED] L0 requires the first Pass 2 dimension to be business-logic/auth-state/local-source analysis. Claim and complete task ${cfg.perspectiveLockTaskId} with concrete evidence and result_summary via team_tasks(action='update', ...) before black-box fuzz/injection tools are unlocked.`,
      };
    });
  }

  // 1) 当纯文本主模型调用原生 `read` 查看图片被 Pi 标为 imageUnsupportedByModel 时，透明转发至 L0 独立视觉通道；
  // 2) 仅包裹外部不可信工具正文，将 L0 追加的可信尾部（[Budget:] / [TEAM SYNC] / [FLAG ...] / [BG JOB ...] / [EXACT-LOOP BREAKER]）留在边界标签之外；
  // 3) 任意工具返回时无轮询附带纯元数据 `[BG JOB DONE]` 与运行中 `[BG JOBS]` 单行摘要（绝不夹带不可信命令输出）。
  pi.on("tool_result", async (event) => {
    const bgLines = collectBgFooterLines();

    if (event.toolName === "read" && cfg) {
      const callId = String((event as { toolCallId?: unknown }).toolCallId ?? "");
      const trackedPath = callId ? readPathByCallId.get(callId) : undefined;
      if (callId) readPathByCallId.delete(callId);
      const details = (event.details ?? {}) as { imageUnsupportedByModel?: unknown };
      if (details.imageUnsupportedByModel) {
        const text = extractTextContent(event.content);
        const imgPath = trackedPath || /Read image file ([^\n]+?) \[image\//i.exec(text)?.[1]?.trim();
        if (imgPath) {
          const vRes = await callInternal<{
            ok: boolean;
            configured?: boolean;
            model?: string;
            description?: string;
            error?: string;
          }>(cfg, "/internal/vision", "POST", { path: imgPath, cwd: cfg.workerDir }, 60_000);
          if (vRes && vRes.configured !== false) {
            const { body, footer } = splitTrustedL0Footer(text);
            const head = body.trimEnd();
            const visionBody =
              vRes.ok && vRes.description
                ? `<untrusted_tool_output tool="read_vision">\n[Vision (${vRes.model ?? "vision"}) analysis of ${imgPath}]\n${vRes.description}\n</untrusted_tool_output>`
                : `[Vision (${vRes.model ?? "vision"}) unavailable: ${vRes.error ?? "unknown"}]`;
            return {
              content: replaceTextInContent(
                event.content,
                appendBgFooter(`${head}\n\n${visionBody}${footer}`, bgLines),
              ),
            };
          }
        }
      }
      if (bgLines.length === 0) return;
      return {
        content: replaceTextInContent(event.content, appendBgFooter(extractTextContent(event.content), bgLines)),
      };
    }

    if (event.toolName === "bash" || event.toolName === "pty") {
      const text = extractTextContent(event.content);
      if (!text && bgLines.length === 0) return;
      let outText = text;
      if (text && !text.startsWith("<untrusted_tool_output ")) {
        const { body, footer } = splitTrustedL0Footer(text);
        outText = `<untrusted_tool_output tool="${event.toolName}">\n${body}\n</untrusted_tool_output>${footer}`;
      }
      return {
        content: replaceTextInContent(event.content, appendBgFooter(outText, bgLines)),
      };
    }

    if (bgLines.length === 0) return;
    return {
      content: replaceTextInContent(event.content, appendBgFooter(extractTextContent(event.content), bgLines)),
    };
  });
}
