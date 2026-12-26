import fs from "node:fs";
import path from "node:path";
import type { PiRpcWorker } from "./pi_runner.js";
import type { ChallengeStateStore } from "./state_store.js";
import type {
  Challenge,
  DelegateRequest,
  DelegateResponse,
  DelegateTaskItem,
  ProfileConfig,
} from "./types.js";
import { sanitizeInlineText, type LogLevel } from "./ui.js";
import type { RunEventKind } from "./report.js";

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
 * 防止符号链接逃逸或 `../` 路径穿越读取宿主机敏感文件。
 */
export function readSafeFocusAttachments(
  challengeDir: string,
  focusPaths: string[] | undefined,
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
    try {
      const st = fs.statSync(candidate);
      if (!st.isFile()) continue;
      const ext = path.extname(candidate).toLowerCase();
      const mime = IMAGE_MIME_BY_EXT[ext];
      if (mime) {
        if (st.size > 0 && st.size <= MAX_FOCUS_IMAGE_BYTES && images.length < 3) {
          const b64 = fs.readFileSync(candidate).toString("base64");
          images.push({
            relPath: path.relative(rootResolved, candidate),
            dataUri: `data:${mime};base64,${b64}`,
          });
        }
        continue;
      }
      const remain = MAX_FOCUS_TEXT_BYTES - totalBytes;
      if (remain <= 64) break;
      const content = fs.readFileSync(candidate, "utf-8").slice(0, remain);
      totalBytes += Buffer.byteLength(content, "utf-8");
      chunks.push(`### File: ${path.relative(rootResolved, candidate)}\n${content}`);
    } catch {
      // Ignore unreadable paths
    }
  }
  return { textBlock: chunks.join("\n\n"), images };
}

export interface DelegateHandlerContext {
  workerId: string;
  challenge: Challenge;
  store: ChallengeStateStore;
  profile: ProfileConfig;
  systemPrompt: string;
  proxyPort: number;
  getDeadlineMs: () => number;
  log: (level: LogLevel, scope: string, message: string) => void;
  recordEvent?: (level: LogLevel, scope: string, message: string, kind: RunEventKind, data?: Record<string, unknown>) => void;
  onAction: (action: string) => void;
  spawnSubagent: (
    subId: string,
    opts: { maxTurns: number; systemPromptOverride: string },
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
  ): Promise<{ role: "advisor"; ok: boolean; summary: string; error?: string }> => {
    const snapshot = ctx.store.renderCompactSnapshot(3500);
    const { textBlock: focusBlock, images: focusImages } = readSafeFocusAttachments(
      ctx.store.challengeDir,
      item.focus_paths,
    );
    const advisorPrompt = [
      `Challenge: ${ctx.challenge.unique_code} — ${ctx.challenge.name}`,
      `Parent Worker Question: ${item.task}`,
      "",
      snapshot,
      ...(focusBlock ? ["", "## Focused Files", focusBlock] : []),
      "",
      "Provide a concise diagnosis (<= 1500 chars) and 1-2 concrete minimal next experiments.",
    ].join("\n");

    const advisorSystemPrompt =
      "You are an expert offensive security advisor. Diagnose why the worker is stuck and propose concrete, non-destructive minimal verification steps. Be concise.";

    const sendAdvisorCall = async (userContent: unknown) =>
      fetch(`http://127.0.0.1:${ctx.proxyPort}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer local-proxy",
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
        signal: AbortSignal.timeout(150_000),
      });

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
      return { ok: true, role: "advisor", summary: (content || "(empty advisor response)").slice(0, 1800) };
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
  ): Promise<{ role: DelegateTaskItem["role"]; ok: boolean; summary: string; flags_found?: number; error?: string }> => {
    if (ctx.store.acceptedFlagCount() >= ctx.challenge.flag_count) {
      return { role: item.role, ok: true, summary: "Skipped: all required flags already captured.", flags_found: 0 };
    }
    await acquireSlot();
    try {
      if (ctx.store.acceptedFlagCount() >= ctx.challenge.flag_count) {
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
      const flagsBefore = ctx.store.acceptedFlagCount();
      const roleGuidance =
        item.role === "reverser"
          ? "You are an isolated Depth=1 Reverser subagent. Focus strictly on binary/crypto/script reverse engineering and return exact offsets, gadgets, keys, or decoded logic in <= 1200 chars."
          : "You are an isolated Depth=1 Scout subagent. Focus strictly on either static source/JS/config auditing OR targeted active black-box probing of your assigned endpoint/module, and return exact paths, sinks, filter behavior, endpoints, and leads in <= 1200 chars.";

      const subWorker = await ctx.spawnSubagent(subId, {
        maxTurns,
        systemPromptOverride: `${ctx.systemPrompt}\n\n---\n\n${roleGuidance}`,
      });

      try {
        const subPrompt = [
          `Subagent Role: ${item.role} (Depth=1, max_turns=${maxTurns})`,
          `Task: ${item.task}`,
          ...(item.focus_paths?.length ? [`Focus paths: ${item.focus_paths.join(", ")}`] : []),
          `Read-only shared files: ${ctx.store.roDir}`,
          `Your isolated workspace: ${ctx.store.ensureWorkerDir(subId)}`,
          `Active targets: ${ctx.store.getActiveTargets().join(", ")}`,
          "",
          "Complete this focused task and conclude with a concise structured summary (<= 1200 chars).",
        ].join("\n");

        const subTimeoutMs = Math.min(90_000, Math.max(15_000, ctx.getDeadlineMs() - Date.now()));
        await subWorker.promptAndWait(subPrompt, subTimeoutMs).catch(() => undefined);
        const summary = (subWorker.getLastAssistantText() || "(subagent returned no text)").slice(0, 1800);
        const flagsFound = Math.max(0, ctx.store.acceptedFlagCount() - flagsBefore);
        ctx.recordEvent?.("INFO", ctx.challenge.unique_code, `delegate ${item.role} ok=true`, "delegate", {
          role: item.role,
          ok: true,
          duration_ms: Date.now() - t0,
          flags_found: flagsFound,
        });
        return {
          ok: true,
          role: item.role,
          summary,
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
      const items = req.tasks.slice(0, Math.min(3, remaining));
      const seqs = items.map(() => ++delegateCount);
      const results = await Promise.all(items.map((item, idx) => runSingle(item, seqs[idx])));
      const totalFlags = results.reduce((acc, r) => acc + (r.flags_found ?? 0), 0);
      const perItemCap = Math.floor(2100 / Math.max(1, results.length));
      const summary = results
        .map((r, i) => `### [${i + 1}] ${r.role} (ok=${r.ok})\n${r.summary.slice(0, perItemCap)}`)
        .join("\n\n");
      return { ok: results.some((r) => r.ok), mode: "parallel", role: "batch", summary, results, flags_found: totalFlags };
    }

    if (Array.isArray(req.chain) && req.chain.length > 0) {
      const items = req.chain.slice(0, Math.min(3, remaining));
      const results: Array<{
        role: DelegateTaskItem["role"];
        ok: boolean;
        summary: string;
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
        if (!res.ok || ctx.store.acceptedFlagCount() >= ctx.challenge.flag_count) break;
      }
      const totalFlags = results.reduce((acc, r) => acc + (r.flags_found ?? 0), 0);
      const perItemCap = Math.floor(2100 / Math.max(1, results.length));
      const summary = results
        .map((r, i) => `### Step ${i + 1}: ${r.role} (ok=${r.ok})\n${r.summary.slice(0, perItemCap)}`)
        .join("\n\n");
      return { ok: results.every((r) => r.ok), mode: "chain", role: "batch", summary, results, flags_found: totalFlags };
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
      { role: req.role, task: req.task, focus_paths: req.focus_paths, max_turns: req.max_turns },
      ++delegateCount,
    );
    return { ...singleRes, mode: "single" };
  };
}
