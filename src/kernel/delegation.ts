import fs from "node:fs";
import path from "node:path";
import { isCleanIsolatedPath, isHarnessInternalRef } from "./collab_mailbox.js";
import { scanJsonlFile } from "./jsonl_stream.js";
import type { PiRpcWorker } from "./pi_runner.js";
import type { ChallengeStateStore } from "./state_store.js";
import type {
  Challenge,
  DelegateContextMode,
  DelegateRequest,
  DelegateResponse,
  DelegateTaskItem,
  ProfileConfig,
} from "./types.js";
import { sanitizeInlineText, type LogLevel } from "./ui.js";
import { atomicWriteFileSync } from "./utils.js";
import type { RunEventKind } from "./report.js";
import { isFlagGoalComplete } from "./utils.js";

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const MAX_SUBTASKS_PER_WORKER = 10;
const MAX_CONCURRENT_DELEGATES = 3;
const MAX_FOCUS_TEXT_BYTES = 4096;
const MAX_FOCUS_IMAGE_BYTES = 2 * 1024 * 1024;

export interface FocusAttachments {
  textBlock: string;
  images: Array<{ relPath: string; dataUri: string }>;
}

/**
 * 安全读取聚焦附件（文本与图片）：
 * 通过 fs.realpathSync 解析真实路径并严格校验落在 challengeDir 内部，
 * 防止符号链接逃逸或 `../` 路径穿越读取宿主机敏感文件；
 * 当 `blockPeerWorkers: true`（clean 独立上下文模式）时，物理禁止读取其他 Worker 的私人目录（`workers/*`）与控制目录（`.control/`、`.pinwhy/`），防止隐式偏见穿透。
 */
export function readSafeFocusAttachments(
  challengeDir: string,
  focusPaths: string[] | undefined,
  opts: { blockPeerWorkers?: boolean } = {},
): FocusAttachments {
  if (!focusPaths?.length) return { textBlock: "", images: [] };
  let rootResolved: string;
  try {
    rootResolved = fs.realpathSync(challengeDir);
  } catch {
    rootResolved = path.resolve(challengeDir);
  }
  const chunks: string[] = [];
  const images: Array<{ relPath: string; dataUri: string }> = [];
  let totalBytes = 0;

  for (const rawP of focusPaths.slice(0, 6)) {
    const lexical = path.isAbsolute(rawP)
      ? path.resolve(rawP)
      : path.resolve(rootResolved, rawP);
    let candidate: string;
    try {
      candidate = fs.realpathSync(lexical);
    } catch {
      continue;
    }
    if (candidate !== rootResolved && !candidate.startsWith(rootResolved + path.sep)) continue;
    const relPath = path.relative(rootResolved, candidate);
    // 始终禁止通过 focus_paths 窥探内部控制凭据与底层遥测；clean 模式下额外物理隔离兄弟 workers/、.pinwhy/、mailbox.jsonl 与同僚产物
    if (isHarnessInternalRef(rootResolved, relPath)) continue;
    if (opts.blockPeerWorkers && isCleanIsolatedPath(rootResolved, relPath)) {
      continue;
    }
    try {
      const st = fs.statSync(candidate);
      if (!st.isFile()) continue;
      const ext = path.extname(candidate).toLowerCase();
      const mime = IMAGE_MIME_BY_EXT[ext];
      if (mime) {
        if (st.size > 0 && st.size <= MAX_FOCUS_IMAGE_BYTES && images.length < 3) {
          const b64 = fs.readFileSync(candidate).toString("base64");
          images.push({
            relPath,
            dataUri: `data:${mime};base64,${b64}`,
          });
        }
        continue;
      }
      const remain = MAX_FOCUS_TEXT_BYTES - totalBytes;
      if (remain <= 64) break;
      const content = fs.readFileSync(candidate, "utf-8").slice(0, remain);
      totalBytes += Buffer.byteLength(content, "utf-8");
      chunks.push(`### File: ${relPath}\n${content}`);
    } catch {
      // Ignore unreadable paths
    }
  }
  return { textBlock: chunks.join("\n\n"), images };
}

/** 列出 ro/ 只读附件目录顶层文件清单（纯客观输入，不含任何主观假设） */
function listReadOnlyFiles(roDir: string): string[] {
  if (!fs.existsSync(roDir)) return [];
  try {
    return fs
      .readdirSync(roDir)
      .filter((n) => !n.startsWith("."))
      .sort()
      .slice(0, 20);
  } catch {
    return [];
  }
}

/**
 * 确定性落盘子 Agent 交付物（Artifact Pointer 模式）：
 * 显式将「模型总结（不可信叙事）」与「从 trace.jsonl 提取的原始工具观测（客观发生记录）」物理分栏保存，
 * 避免父级上下文膨胀并允许上层按需 `read` 一手原始证据做核验。
 */
export function writeDelegateArtifact(opts: {
  challengeDir: string;
  artifactsDir: string;
  tracePath: string;
  subId: string;
  role: DelegateTaskItem["role"];
  contextMode: DelegateContextMode;
  task: string;
  boundaries?: string;
  modelSummary: string;
  ok: boolean;
  flagsFound: number;
}): string | undefined {
  try {
    fs.mkdirSync(opts.artifactsDir, { recursive: true });
    const safeId = opts.subId.replace(/[^a-zA-Z0-9._-]/g, "_");
    const fileName = `delegate_${safeId}.md`;
    const fullPath = path.join(opts.artifactsDir, fileName);

    const rawObservations: string[] = [];
    let obsBytes = 0;
    const MAX_OBS_BYTES = 12_000;
    scanJsonlFile<Record<string, unknown>>(
      opts.tracePath,
      (rec) => {
        if (rec.workerId !== opts.subId) return;
        const t = String(rec.type ?? "");
        if (t === "tool_execution_start") {
          const toolName = String(rec.toolName ?? rec.name ?? "tool");
          const argsStr = JSON.stringify(rec.args ?? {}).slice(0, 240);
          const entry = `- [CALL ${toolName}] \`${argsStr}\``;
          if (obsBytes + entry.length <= MAX_OBS_BYTES) {
            rawObservations.push(entry);
            obsBytes += entry.length;
          }
        } else if (t === "message_end") {
          const msg = rec.message as Record<string, unknown> | undefined;
          if (msg?.role === "toolResult" && Array.isArray(msg.content)) {
            const txt = msg.content
              .filter((b): b is { type: string; text: string } => typeof b === "object" && b !== null && (b as Record<string, unknown>).type === "text")
              .map((b) => b.text)
              .join("\n")
              .trim()
              .slice(0, 600);
            if (txt) {
              const entry = `  - [RESULT ${String(msg.toolName ?? "tool")}] ${txt.replace(/\n+/g, " | ")}`;
              if (obsBytes + entry.length <= MAX_OBS_BYTES) {
                rawObservations.push(entry);
                obsBytes += entry.length;
              }
            }
          }
        }
        if (obsBytes >= MAX_OBS_BYTES) return false;
      },
      { preFilter: (raw) => raw.includes(opts.subId), followSymlinks: true },
    );

    const doc = [
      `# Delegate Artifact: ${opts.subId}`,
      "",
      `- **Role**: \`${opts.role}\` | **Context Mode**: \`${opts.contextMode}\` | **OK**: ${opts.ok} | **Flags Found**: ${opts.flagsFound}`,
      `- **Objective**: ${sanitizeInlineText(opts.task, 240)}`,
      ...(opts.boundaries ? [`- **Boundaries**: ${sanitizeInlineText(opts.boundaries, 240)}`] : []),
      "",
      "## 1. Model Summary (Narrative — Verify Against Raw Observations Below)",
      opts.modelSummary.trim().slice(0, 12_000) || "(empty)",
      "",
      "## 2. Raw Tool Observations (First-Hand Execution Trace)",
      ...(rawObservations.length > 0 ? rawObservations : ["- (no tool executions recorded — single-turn or advisor call)"]),
      "",
    ].join("\n");

    atomicWriteFileSync(fullPath, doc);
    return path.relative(opts.challengeDir, fullPath);
  } catch {
    return undefined;
  }
}

export interface DelegateHandlerContext {
  workerId: string;
  challenge: Challenge;
  store: ChallengeStateStore;
  profile: ProfileConfig;
  systemPrompt: string;
  proxyPort: number;
  proxyAuthToken?: string;
  getDeadlineMs: () => number;
  /** 可选取消探针（父 Worker 退出或 Watchdog 进入关停时为 true），阻断排队或链式续跑继续派发 */
  isCancelled?: () => boolean;
  log: (level: LogLevel, scope: string, message: string) => void;
  recordEvent?: (level: LogLevel, scope: string, message: string, kind: RunEventKind, data?: Record<string, unknown>) => void;
  onAction: (action: string) => void;
  /** Lead 编排模式下关闭 Worker 内部 parallel 扇出，防止双层并发叠加打爆单容器靶机 */
  disableParallelFanout?: boolean;
  spawnSubagent: (
    subId: string,
    opts: { maxTurns: number; systemPromptOverride: string; isolatePeerWorkers?: boolean },
  ) => Promise<PiRpcWorker>;
  cleanupSubagent: (worker: PiRpcWorker) => Promise<void>;
}

/**
 * 创建有界 Depth=1 委派处理器，支持三种模式：
 * - Single（{role, task}）：单任务委派
 * - Parallel（{tasks: [...]}）：最多 3 路正交并发探测
 * - Chain（{chain: [...]}）：串行流水线并把上一步结果注入 `{previous}`
 * 角色涵盖 `advisor`（支持图片多模态并在纯文本模型报 400/415/422 时自动降级）、`scout` 与 `reverser`。
 */
export function createDelegateHandler(
  ctx: DelegateHandlerContext,
): (req: DelegateRequest) => Promise<DelegateResponse> {
  let delegateCount = 0;
  let activeDelegates = 0;
  const delegateWaiters: Array<() => void> = [];

  const acquireSlot = async (): Promise<void> => {
    if (activeDelegates < MAX_CONCURRENT_DELEGATES) {
      activeDelegates += 1;
      return;
    }
    await new Promise<void>((resolve) => delegateWaiters.push(resolve));
    activeDelegates += 1;
  };

  const releaseSlot = (): void => {
    activeDelegates = Math.max(0, activeDelegates - 1);
    const next = delegateWaiters.shift();
    if (next) next();
  };

  const runAdvisor = async (
    item: DelegateTaskItem,
    seq: number,
  ): Promise<{ role: "advisor"; ok: boolean; summary: string; artifact_path?: string; error?: string }> => {
    // advisor 默认用 shared_facts 诊断卡点；若 Lead 显式指定 clean，则剥离 Pinwhy 主观图谱仅看客观输入与聚焦文件
    const contextMode: DelegateContextMode = item.context_mode ?? "shared_facts";
    const snapshot =
      contextMode === "clean"
        ? ""
        : ctx.store.renderCompactSnapshot(3500, undefined, contextMode === "assets_only" ? "assets_only" : "full");
    const { textBlock: focusBlock, images: focusImages } = readSafeFocusAttachments(
      ctx.store.challengeDir,
      item.focus_paths,
      { blockPeerWorkers: contextMode === "clean" },
    );
    const roList = listReadOnlyFiles(ctx.store.roDir);
    const advisorPrompt = [
      `Challenge: ${ctx.challenge.unique_code} — ${ctx.challenge.name}`,
      `Parent Worker Question: ${item.task}`,
      ...(item.boundaries ? [`Boundaries (do NOT duplicate): ${item.boundaries}`] : []),
      `Active targets: ${ctx.store.getActiveTargets().join(", ") || "none"}`,
      ...(roList.length ? [`Read-only files in ro/: ${roList.join(", ")}`] : []),
      ...(snapshot ? ["", snapshot] : []),
      ...(focusBlock ? ["", "## Focused Files", focusBlock] : []),
      "",
      "Provide a concise diagnosis (<= 1500 chars) and 1-2 concrete minimal next experiments.",
    ].join("\n");

    const advisorSystemPrompt =
      "You are an expert offensive security advisor. Diagnose why the worker is stuck and propose concrete, non-destructive minimal verification steps. Be concise.";

    const sendAdvisorCall = async (userContent: unknown) => {
      const advisorTimeoutMs = Math.max(5_000, Math.min(150_000, ctx.getDeadlineMs() - Date.now()));
      return fetch(`http://127.0.0.1:${ctx.proxyPort}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ctx.proxyAuthToken || "local-proxy"}`,
          "x-fruit-worker-id": `${ctx.workerId}-advisor-${seq}`,
          "x-fruit-role": "advisor",
          "x-fruit-challenge-code": ctx.challenge.unique_code,
        },
        body: JSON.stringify({
          model: ctx.profile.plannerModel || ctx.profile.model,
          stream: false,
          messages: [
            { role: "system", content: advisorSystemPrompt },
            { role: "user", content: userContent },
          ],
        }),
        signal: AbortSignal.timeout(advisorTimeoutMs),
      });
    };

    try {
      const initialUserContent =
        focusImages.length > 0
          ? [
              { type: "text", text: advisorPrompt },
              ...focusImages.map((img) => ({
                type: "image_url",
                image_url: { url: img.dataUri },
              })),
            ]
          : advisorPrompt;

      let res = await sendAdvisorCall(initialUserContent);
      if (focusImages.length > 0 && (res.status === 400 || res.status === 415 || res.status === 422)) {
        const imgList = focusImages.map((i) => i.relPath).join(", ");
        const fallbackText = `${advisorPrompt}\n\n[Note: image attachment(s) (${imgList}) omitted because advisor model is text-only; inspect locally with tesseract/zbarimg/exiftool.]`;
        res = await sendAdvisorCall(fallbackText);
      }
      if (!res.ok) {
        return { ok: false, role: "advisor", summary: `Advisor HTTP ${res.status}`, error: `http_${res.status}` };
      }
      const body = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
      const content = (body.choices?.[0]?.message?.content ?? "").trim();
      const artifactPath = writeDelegateArtifact({
        challengeDir: ctx.store.challengeDir,
        artifactsDir: ctx.store.artifactsDir,
        tracePath: ctx.store.tracePath,
        subId: `${ctx.workerId}-advisor-${seq}`,
        role: "advisor",
        contextMode,
        task: item.task,
        boundaries: item.boundaries,
        modelSummary: content,
        ok: true,
        flagsFound: 0,
      });
      return {
        ok: true,
        role: "advisor",
        summary: (content || "(empty advisor response)").slice(0, 1800),
        ...(artifactPath ? { artifact_path: artifactPath } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        role: "advisor",
        summary: `Advisor call failed: ${err instanceof Error ? err.message : String(err)}`,
        error: "advisor_error",
      };
    }
  };

  const runSingle = async (
    item: DelegateTaskItem,
    seq: number,
  ): Promise<{
    role: DelegateTaskItem["role"];
    ok: boolean;
    summary: string;
    artifact_path?: string;
    flags_found?: number;
    error?: string;
  }> => {
    if (ctx.isCancelled?.()) {
      return { role: item.role, ok: false, summary: "Cancelled: parent worker or run is shutting down.", error: "cancelled", flags_found: 0 };
    }
    if (isFlagGoalComplete(ctx.store.acceptedFlagCount(), ctx.challenge.flag_count)) {
      return { role: item.role, ok: true, summary: "Skipped: all required flags already captured.", flags_found: 0 };
    }
    await acquireSlot();
    try {
      if (ctx.isCancelled?.()) {
        return { role: item.role, ok: false, summary: "Cancelled: parent worker or run is shutting down.", error: "cancelled", flags_found: 0 };
      }
      if (isFlagGoalComplete(ctx.store.acceptedFlagCount(), ctx.challenge.flag_count)) {
        return { role: item.role, ok: true, summary: "Skipped: all required flags already captured.", flags_found: 0 };
      }
      const cleanTask = sanitizeInlineText(item.task, 72);
      const t0 = Date.now();
      ctx.log("DELEGATE", ctx.challenge.unique_code, `${ctx.workerId} -> ${item.role}: ${cleanTask}`);
      ctx.onAction(`↳ ${item.role}: ${cleanTask}`);

      if (item.role === "advisor") {
        const res = await runAdvisor(item, seq);
        ctx.recordEvent?.("INFO", ctx.challenge.unique_code, `delegate advisor ok=${res.ok}`, "delegate", {
          role: "advisor",
          ok: res.ok,
          duration_ms: Date.now() - t0,
          flags_found: 0,
          ...(res.error ? { error: res.error } : {}),
        });
        return res;
      }

      const subId = `${ctx.workerId}-sub${seq}`;
      const maxTurns = Math.min(Math.max(Number(item.max_turns ?? 8), 2), 12);
      // scout / reverser 默认使用 clean 独立干净上下文，不喂 Pinwhy 主观假设/死胡同，防止确认偏误传染
      const contextMode: DelegateContextMode = item.context_mode ?? "clean";
      const flagsBefore = ctx.store.acceptedFlagCount();
      const roleGuidance =
        item.role === "reverser"
          ? "You are an isolated Depth=1 Reverser subagent. Focus strictly on binary/crypto/script reverse engineering and return exact offsets, gadgets, keys, or decoded logic in <= 1200 chars. If you verify a real flag, call submit_flag(flag)."
          : "You are an isolated Depth=1 Scout subagent. Focus strictly on your assigned static audit or active black-box probe and return exact paths, sinks, filter behavior, endpoints, and concrete evidence in <= 1200 chars. If you verify a real flag, call submit_flag(flag).";

      const { textBlock: focusBlock } = readSafeFocusAttachments(
        ctx.store.challengeDir,
        item.focus_paths,
        { blockPeerWorkers: contextMode === "clean" },
      );
      const roList = listReadOnlyFiles(ctx.store.roDir);
      const sharedSnapshot =
        contextMode === "clean"
          ? ""
          : ctx.store.renderCompactSnapshot(3500, undefined, contextMode === "assets_only" ? "assets_only" : "full");

      const subWorker = await ctx.spawnSubagent(subId, {
        maxTurns,
        systemPromptOverride: `${ctx.systemPrompt}\n\n---\n\n${roleGuidance}`,
        isolatePeerWorkers: contextMode === "clean",
      });

      try {
        const subPrompt = [
          `Subagent Role: ${item.role} (Depth=1, context_mode=${contextMode}, max_turns=${maxTurns})`,
          `Task: ${item.task}`,
          ...(item.boundaries ? [`Boundaries (do NOT touch/overlap): ${item.boundaries}`] : []),
          ...(item.focus_paths?.length ? [`Focus paths: ${item.focus_paths.join(", ")}`] : []),
          `Read-only shared files: ${ctx.store.roDir}${roList.length ? ` (${roList.join(", ")})` : ""}`,
          `Your isolated workspace: ${ctx.store.ensureWorkerDir(subId)}`,
          `Active targets: ${ctx.store.getActiveTargets().join(", ")}`,
          ...(sharedSnapshot ? ["", sharedSnapshot] : []),
          ...(focusBlock ? ["", "## Focused Files", focusBlock] : []),
          "",
          contextMode === "clean"
            ? "Work independently from first-hand observations (do NOT browse peer workers/ directories). Conclude with a concise structured summary (<= 1200 chars) citing concrete paths/responses."
            : "Complete this focused task and conclude with a concise structured summary (<= 1200 chars) citing concrete paths/responses.",
        ].join("\n");

        const subTimeoutMs = Math.min(90_000, Math.max(15_000, ctx.getDeadlineMs() - Date.now()));
        let promptErr: string | undefined;
        try {
          await subWorker.promptAndWait(subPrompt, subTimeoutMs);
        } catch (err) {
          promptErr = err instanceof Error ? err.message : String(err);
          if (subWorker.isRunning()) {
            await subWorker.abort().catch(() => undefined);
          }
        }
        const flagsFound = Math.max(0, ctx.store.acceptedFlagCount() - flagsBefore);
        const ok = !promptErr;
        const fullText =
          subWorker.getLastAssistantText() ||
          (promptErr ? `(subagent failed: ${promptErr.slice(0, 300)})` : "(subagent returned no text)");
        const summary = fullText.slice(0, 1800);
        const artifactPath = writeDelegateArtifact({
          challengeDir: ctx.store.challengeDir,
          artifactsDir: ctx.store.artifactsDir,
          tracePath: ctx.store.tracePath,
          subId,
          role: item.role,
          contextMode,
          task: item.task,
          boundaries: item.boundaries,
          modelSummary: fullText,
          ok,
          flagsFound,
        });
        ctx.recordEvent?.("INFO", ctx.challenge.unique_code, `delegate ${item.role} ok=${ok}`, "delegate", {
          role: item.role,
          context_mode: contextMode,
          ok,
          duration_ms: Date.now() - t0,
          flags_found: flagsFound,
          ...(promptErr ? { error: promptErr.slice(0, 160) } : {}),
          ...(artifactPath ? { artifact_path: artifactPath } : {}),
        });
        return {
          ok,
          role: item.role,
          summary,
          ...(promptErr ? { error: promptErr.slice(0, 160) } : {}),
          ...(artifactPath ? { artifact_path: artifactPath } : {}),
          flags_found: flagsFound,
        };
      } finally {
        await ctx.cleanupSubagent(subWorker);
      }
    } finally {
      releaseSlot();
    }
  };

  return async (req: DelegateRequest): Promise<DelegateResponse> => {
    const remaining = MAX_SUBTASKS_PER_WORKER - delegateCount;
    if (remaining <= 0) {
      return {
        ok: false,
        mode: "single",
        role: req.role ?? "batch",
        summary: `Delegation limit (${MAX_SUBTASKS_PER_WORKER} subtasks per worker) reached. Continue directly.`,
        error: "delegate_cap",
      };
    }

    if (Array.isArray(req.tasks) && req.tasks.length > 0) {
      if (ctx.disableParallelFanout) {
        ctx.recordEvent?.(
          "INFO",
          ctx.challenge.unique_code,
          `[DELEGATE] ${ctx.workerId} blocked parallel fan-out under lead orchestration`,
          "delegate",
          { worker: ctx.workerId, mode: "parallel", role: "batch", ok: false, blocked: "parallel_disabled_under_lead" },
        );
        return {
          ok: false,
          mode: "parallel",
          role: "batch",
          summary:
            "Parallel subagent fan-out (`tasks: [...]`) is disabled under Lead orchestration because Lead coordinates multi-worker parallelism at the pool level to avoid overloading the target. Continue directly or use a single `delegate({ role: 'advisor'|'reverser'|'scout', task })` for focused help.",
          error: "parallel_disabled_under_lead",
        };
      }
      const items = req.tasks.slice(0, Math.min(3, remaining));
      const seqs = items.map(() => ++delegateCount);
      // 使用 Promise.allSettled 确保单路子任务抛错不会丢弃兄弟任务成果
      const settled = await Promise.allSettled(items.map((item, idx) => runSingle(item, seqs[idx])));
      const results = settled.map((s, idx) =>
        s.status === "fulfilled"
          ? s.value
          : {
              role: items[idx].role,
              ok: false,
              summary: `Subagent failed: ${s.reason instanceof Error ? s.reason.message : String(s.reason)}`,
              error: "subagent_error",
              flags_found: 0,
            },
      );
      const totalFlags = results.reduce((acc, r) => acc + (r.flags_found ?? 0), 0);
      const artifacts = results.map((r) => r.artifact_path).filter((p): p is string => Boolean(p));
      const perItemCap = Math.floor(2100 / Math.max(1, results.length));
      const summary = results
        .map(
          (r, i) =>
            `### [${i + 1}] ${r.role} (ok=${r.ok}${r.artifact_path ? `, artifact=${r.artifact_path}` : ""})\n${r.summary.slice(0, perItemCap)}`,
        )
        .join("\n\n");
      return {
        ok: results.some((r) => r.ok),
        mode: "parallel",
        role: "batch",
        summary,
        results,
        ...(artifacts.length ? { artifacts } : {}),
        flags_found: totalFlags,
      };
    }

    if (Array.isArray(req.chain) && req.chain.length > 0) {
      const items = req.chain.slice(0, Math.min(3, remaining));
      const results: Array<{
        role: DelegateTaskItem["role"];
        ok: boolean;
        summary: string;
        artifact_path?: string;
        flags_found?: number;
        error?: string;
      }> = [];
      let prevSummary = "";
      for (let i = 0; i < items.length; i++) {
        const rawItem = items[i];
        const substitutedTask =
          i === 0
            ? rawItem.task
            : rawItem.task.includes("{previous}")
              ? rawItem.task.replace(/\{previous\}/g, prevSummary)
              : `${rawItem.task}\n\nPrevious step output:\n${prevSummary}`;
        const res = await runSingle({ ...rawItem, task: substitutedTask }, ++delegateCount);
        results.push(res);
        prevSummary = res.summary;
        if (!res.ok || ctx.isCancelled?.() || isFlagGoalComplete(ctx.store.acceptedFlagCount(), ctx.challenge.flag_count)) break;
      }
      const totalFlags = results.reduce((acc, r) => acc + (r.flags_found ?? 0), 0);
      const artifacts = results.map((r) => r.artifact_path).filter((p): p is string => Boolean(p));
      const perItemCap = Math.floor(2100 / Math.max(1, results.length));
      const summary = results
        .map(
          (r, i) =>
            `### Step ${i + 1}: ${r.role} (ok=${r.ok}${r.artifact_path ? `, artifact=${r.artifact_path}` : ""})\n${r.summary.slice(0, perItemCap)}`,
        )
        .join("\n\n");
      return {
        ok: results.every((r) => r.ok),
        mode: "chain",
        role: "batch",
        summary,
        results,
        ...(artifacts.length ? { artifacts } : {}),
        flags_found: totalFlags,
      };
    }

    if (!req.role || !req.task) {
      return {
        ok: false,
        mode: "single",
        role: "batch",
        summary: "Invalid delegate arguments: provide {role, task}, {tasks: [...]}, or {chain: [...]}.",
        error: "invalid_args",
      };
    }

    const singleRes = await runSingle(
      {
        role: req.role,
        task: req.task,
        boundaries: req.boundaries,
        context_mode: req.context_mode,
        focus_paths: req.focus_paths,
        max_turns: req.max_turns,
      },
      ++delegateCount,
    );
    return {
      ...singleRes,
      ...(singleRes.artifact_path ? { artifacts: [singleRes.artifact_path] } : {}),
      mode: "single",
    };
  };
}
