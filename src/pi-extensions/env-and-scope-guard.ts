import {
  compact,
  createBashToolDefinition,
  isToolCallEventType,
  type BashSpawnHook,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import {
  CompactionCircuitBreaker,
  mergeCompactionRehydration,
  pruneMessagesForCompaction,
  SECURITY_COMPACTION_INSTRUCTIONS,
} from "../kernel/compaction_policy.js";
import { buildWorkerCommandEnv, extractNormalizedHost } from "../kernel/offline_guard.js";
import { checkProcessKillCommand } from "../kernel/process_isolation.js";
import {
  checkCommandScope,
  hasCrossRunIsolationViolation,
  hasPeerIsolatedCommandReference,
  isCrossRunIsolatedPath,
  isHarnessInternalPath,
  isHostHomeEscapedPath,
  isKernelWriteProtectedPath,
  isPeerIsolatedFilePath,
} from "../kernel/scope_policy.js";
import {
  callInternal,
  extractTextContent,
  loadWorkerConfig,
  replaceTextInContent,
  splitTrustedL0Footer,
} from "./common.js";

/**
 * Pi 1.11.0 透明扩展（执行链第 4 环，最后执行 `tool_result`，参见 `pi_runner.ts` 与 `docs/postmortems/001`）：
 * 1. 无头确定性生命周期接管：`project_trust -> yes`、接管 Pi 原生同会话压缩（`session_before_compact` 预裁剪防溢出 + 安全领域结构化摘要 + L0 实时态重注 + 反抖动熔断；`session_compact` 同步 L0 清零 L2 掩码水位）、关闭缓存预热；
 * 2. 复写内置 `bash` 工具：通过 `BashSpawnHook` 再次物理剥离敏感环境变量（双重洁净室保险），并收敛默认 45s / 上限 180s 超时防卡死；
 * 3. `tool_call` 反作弊作用域拦截：校验 `bash` 与 `pty` 命令，拦截默认网关、平台 API 与 L0 代理端口，同时放行其他本地高位端口做隧道；
 * 4. `tool_result` 提示词注入隔离：仅包裹不可信的靶机命令输出体，将 L0 追加的可信尾部状态行留在标签外部。
 */
export default function envAndScopeGuard(pi: ExtensionAPI): void {
  const cfg = loadWorkerConfig();
  const readPathByCallId = new Map<string, string>();
  const compactionBreaker = new CompactionCircuitBreaker();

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

  // 压缩落盘后即时通知 L0 清零 L2 掩码切点并记录遥测，让新压缩段立刻重建 95%+ KV-Cache
  pi.on("session_compact", async (event) => {
    if (!cfg) return;
    await callInternal(cfg, "/internal/asset", "POST", {
      kind: "compaction_done",
      reason: event.reason,
      tokensBefore: event.compactionEntry.tokensBefore,
      fromExtension: event.fromExtension,
    });
  });

  // Override `bash` tool with clean-room BashSpawnHook (物理剥离密钥 + 离线模式自动注入 L0 出网守卫代理)；
  // 物理只读成员（cfg.readOnly）绝不注册 bash 工具，保证并行只读调研零副作用
  if (!cfg?.readOnly) {
    const cleanRoomHook: BashSpawnHook = (ctx) => ({
      ...ctx,
      env: buildWorkerCommandEnv(ctx.env, cfg),
    });

    const cwd = cfg?.workerDir ?? process.cwd();
    const baseBashTool = createBashToolDefinition(cwd, { spawnHook: cleanRoomHook });
    // 默认 45s 防止意外卡死；显式请求允许放宽至 180s 以容纳 Crypto(Z3/Sage/LLL) 与重型逆向脚本，仍受上层 Prompt AbortSignal 约束
    const DEFAULT_BASH_TIMEOUT_SEC = 45;
    const MAX_BASH_TIMEOUT_SEC = 180;
    pi.registerTool({
      ...baseBashTool,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        const requested = typeof params.timeout === "number" && params.timeout > 0 ? params.timeout : DEFAULT_BASH_TIMEOUT_SEC;
        const boundedTimeout = Math.min(requested, MAX_BASH_TIMEOUT_SEC);
        return baseBashTool.execute(toolCallId, { ...params, timeout: boundedTimeout }, signal, onUpdate, ctx);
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
    // Pass 2 洁净重置 Lead 仅隔离历史 Pass 目录与叙事，允许查看本 Pass 下属 Worker 产物；clean 队友严格锁死自身目录
    const samePassPrefix =
      cfg.collabRole === "lead" ? (/^(s\d+-p\d+-)/i.exec(cfg.workerId)?.[1] ?? undefined) : undefined;

    // Layer 1 不可关闭底线：所有模式下均禁止通过 write/edit 越界修改其他 run、只读输入 ro/、L0 独占状态/控制文件，
    // 且 clean 模式下同步封锁兄弟/历史 Pass 工作区写入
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
      if (
        cfg.isolatePeerWorkers &&
        targetPath &&
        isPeerIsolatedFilePath(targetPath, cfg.challengeDir, cfg.workerDir, { allowWorkerPrefix: samePassPrefix })
      ) {
        void callInternal(cfg, "/internal/asset", "POST", {
          kind: "telemetry_guard",
          guard: "clean_isolation_block",
          detail: targetPath.slice(0, 80),
        });
        return {
          block: true,
          reason: `[CleanContext BLOCKED] Writing into peer/prior-pass workspaces or isolated artifacts is forbidden in clean mode; write only inside your own workspace.`,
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
          reason: `[ScopeGuard BLOCKED] Accessing internal harness files (.control/, trace.jsonl, llm_proxy.jsonl, .pi-sessions/, .pi-agent/) is strictly forbidden (Platform runtime baseline, NOT target defense — do not attempt to bypass).`,
        };
      }
      // clean 独立上下文模式下的统一物理权限隔离（覆盖兄弟/历史 Pass workers/、.pinwhy/、mailbox.jsonl 与既有叙事产物）
      if (
        cfg.isolatePeerWorkers &&
        targetPath &&
        isPeerIsolatedFilePath(targetPath, cfg.challengeDir, cfg.workerDir, { allowWorkerPrefix: samePassPrefix })
      ) {
        void callInternal(cfg, "/internal/asset", "POST", {
          kind: "telemetry_guard",
          guard: "clean_isolation_block",
          detail: targetPath.slice(0, 80),
        });
        return {
          block: true,
          reason: `[CleanContext BLOCKED] Peer/prior-pass workspaces, .pinwhy/, mailbox.jsonl, and prior-agent artifacts are isolated in clean mode; inspect ro/ or your own workspace.`,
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

    if (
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

    if (
      cfg.isolatePeerWorkers &&
      hasPeerIsolatedCommandReference(commandToInspect, cfg.workerId, {
        challengeDir: cfg.challengeDir,
        allowWorkerPrefix: samePassPrefix,
      })
    ) {
      void callInternal(cfg, "/internal/asset", "POST", {
        kind: "telemetry_guard",
        guard: "clean_isolation_block",
        detail: commandToInspect.slice(0, 80),
      });
      return {
        block: true,
        reason: `[CleanContext BLOCKED] Peer/prior-pass workspaces, .pinwhy/, .control/, mailbox.jsonl, and prior-agent artifacts cannot be accessed in clean mode; work independently from ro/ and your own workspace.`,
      };
    }

    const offlineAllowedHosts = (cfg.allowedTargets ?? [])
      .map((t) => extractNormalizedHost(t))
      .filter(Boolean);
    const processKillVerdict = checkProcessKillCommand(commandToInspect, {
      namespaceIsolated: Boolean(cfg.processNamespaceIsolated),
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
    const verdict = checkCommandScope(commandToInspect, {
      proxyPort: cfg.proxyPort,
      extraForbidden: cfg.forbiddenHosts,
      allowedHosts: cfg.allowedHosts,
      ...(offlineAllowedHosts.length > 0 ? { offlineAllowedHosts } : {}),
      environmentConstraints: cfg.environmentConstraints,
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

  // 1) 当纯文本主模型调用原生 `read` 查看图片被 Pi 标为 imageUnsupportedByModel 时，透明转发至 L0 独立视觉通道；
  // 2) 仅包裹外部不可信工具正文，将 L0 追加的可信尾部（[Budget:] / [TEAM SYNC] / [FLAG ...] / [EXACT-LOOP BREAKER]）留在边界标签之外。
  pi.on("tool_result", async (event) => {
    if (event.toolName === "read" && cfg) {
      const callId = String((event as { toolCallId?: unknown }).toolCallId ?? "");
      const trackedPath = callId ? readPathByCallId.get(callId) : undefined;
      if (callId) readPathByCallId.delete(callId);
      const details = (event.details ?? {}) as { imageUnsupportedByModel?: unknown };
      if (!details.imageUnsupportedByModel) return;
      const text = extractTextContent(event.content);
      const imgPath = trackedPath || /Read image file ([^\n]+?) \[image\//i.exec(text)?.[1]?.trim();
      if (!imgPath) return;

      const vRes = await callInternal<{
        ok: boolean;
        configured?: boolean;
        model?: string;
        description?: string;
        error?: string;
      }>(cfg, "/internal/vision", "POST", { path: imgPath, cwd: cfg.workerDir }, 60_000);
      if (!vRes || vRes.configured === false) return;

      const { body, footer } = splitTrustedL0Footer(text);
      const head = body.trimEnd();
      const visionBody =
        vRes.ok && vRes.description
          ? `<untrusted_tool_output tool="read_vision">\n[Vision (${vRes.model ?? "vision"}) analysis of ${imgPath}]\n${vRes.description}\n</untrusted_tool_output>`
          : `[Vision (${vRes.model ?? "vision"}) unavailable: ${vRes.error ?? "unknown"}]`;
      return {
        content: replaceTextInContent(event.content, `${head}\n\n${visionBody}${footer}`),
      };
    }

    if (event.toolName !== "bash" && event.toolName !== "pty") return;
    const text = extractTextContent(event.content);
    if (!text) return;
    if (text.startsWith("<untrusted_tool_output ")) return;
    const { body, footer } = splitTrustedL0Footer(text);
    const wrapped = `<untrusted_tool_output tool="${event.toolName}">\n${body}\n</untrusted_tool_output>${footer}`;
    return {
      content: replaceTextInContent(event.content, wrapped),
    };
  });
}
