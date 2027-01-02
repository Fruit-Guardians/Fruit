/**
 * 客观证据索引与安全只读查阅原语（Evidence Index & Read-Only Inspection）：
 * - 将 Worker 的一手执行轨迹从 `trace.jsonl` 确定性归档为可读的 `artifacts/exec_*.md`；
 * - 为判断/编排 Agent（Reasoner）构建零预筛选偏见的客观文件清单（仅路径、大小、行数与元信息）；
 * - 提供严格锁死在 `challengeDir` 内、物理屏蔽 `.control/` 密钥目录的三项只读工具（list_dir / read_file / grep_files），
 *   让判断 Agent 自主决定查阅哪些原始文件与执行记录，而非由代码替模型截断内容。
 */
import fs from "node:fs";
import path from "node:path";
import { readBoundedLineRange, readBoundedTailLines, scanJsonlFile } from "../core/jsonl_stream.js";
import { isHarnessInternalPath } from "../security/scope_policy.js";
import type { ArtifactRefAsset, FrontierCoverageSummary, WorkerExecutionReceipt } from "../core/types.js";
import { sanitizeInlineText } from "../observability/ui.js";
import { atomicWriteFileSync } from "../core/utils.js";

const MAX_READ_BYTES = 8192;
const MAX_GREP_HITS = 40;
const MAX_LIST_ENTRIES = 80;

function resolveChallengeRoot(challengeDir: string): string {
  try {
    return fs.realpathSync(challengeDir);
  } catch {
    return path.resolve(challengeDir);
  }
}

/**
 * 校验路径严格落在 `challengeDir` 内且绝不进入 `.control/`（含 workerToken 凭据）：
 * 同时兼容 `baseDir`（如 `workers/<wid>/` 下的 `../../ro/...` 或 `poc.py`）与 `challengeDir` 相对路径，消除双向基准错位。
 */
export function resolveSafeChallengePath(
  challengeDir: string,
  relOrAbsPath: string,
  baseDir?: string,
): { absPath: string; relPath: string } | null {
  const root = resolveChallengeRoot(challengeDir);
  const cleaned = (relOrAbsPath || ".").trim() || ".";
  const candidates: string[] = [];
  if (path.isAbsolute(cleaned)) {
    candidates.push(path.resolve(cleaned));
  } else {
    if (baseDir) candidates.push(path.resolve(baseDir, cleaned));
    candidates.push(path.resolve(root, cleaned));
    // 兼容未传 baseDir 时来自 workers/<wid>/ 视角的 `../../ro/...` / `../../artifacts/...` 路径
    if (cleaned.startsWith("../../") && cleaned.length > 6) {
      candidates.push(path.resolve(root, cleaned.slice(6)));
    }
  }
  for (const lexical of candidates) {
    let real: string;
    try {
      real = fs.realpathSync(lexical);
    } catch {
      continue;
    }
    if (real !== root && !real.startsWith(root + path.sep)) continue;
    const rel = path.relative(root, real) || ".";
    if (rel === ".control" || rel.startsWith(`.control${path.sep}`)) continue;
    return { absPath: real, relPath: rel };
  }
  return null;
}

/**
 * 确定性抽取指定 Worker 的一手工具调用与回显，归档为 `artifacts/exec_<label>_<workerId>.md`，
 * 供判断 Agent 按需自行查阅，不再强塞进 Prompt 造成上下文膨胀或信息丢失。
 */
export function exportWorkerTraceArtifact(opts: {
  challengeDir: string;
  artifactsDir: string;
  tracePath: string;
  workerId: string;
  label: string;
}): string | undefined {
  try {
    if (!fs.existsSync(opts.tracePath)) return undefined;
    fs.mkdirSync(opts.artifactsDir, { recursive: true });
    const safeLabel = opts.label.replace(/[^a-zA-Z0-9._-]/g, "_");
    const safeWid = opts.workerId.replace(/[^a-zA-Z0-9._-]/g, "_");
    const fileName = `exec_${safeLabel}_${safeWid}.md`;
    const fullPath = path.join(opts.artifactsDir, fileName);

    // 头尾保留策略（Head 12KB + Rolling Tail 64KB）：既保留开局侦察上下文，也确保第 30~200 轮的关键利用突破绝不被截断丢失
    const headEntries: string[] = [];
    const tailEntries: string[] = [];
    let toolCalls = 0;
    let headBytes = 0;
    let tailBytes = 0;
    let omittedBlocks = 0;
    let headFull = false;
    const HEAD_CAP_BYTES = 12_000;
    const TAIL_CAP_BYTES = 64_000;

    scanJsonlFile<Record<string, unknown>>(
      opts.tracePath,
      (rec) => {
        if (rec.workerId !== opts.workerId) return;
        const t = String(rec.type ?? "");
        let block = "";
        if (t === "tool_execution_start") {
          toolCalls += 1;
          const toolName = String(rec.toolName ?? rec.name ?? "tool");
          const argsStr = JSON.stringify(rec.args ?? {}).slice(0, 320);
          block = `### Step ${toolCalls} — CALL \`${toolName}\`\n\`${argsStr}\``;
        } else if (t === "message_end") {
          const msg = rec.message as Record<string, unknown> | undefined;
          if (msg?.role === "toolResult" && Array.isArray(msg.content)) {
            const txt = msg.content
              .filter((b): b is { type: string; text: string } => typeof b === "object" && b !== null && (b as Record<string, unknown>).type === "text")
              .map((b) => b.text)
              .join("\n")
              .trim()
              .slice(0, 1200);
            if (txt) {
              block = `**RESULT (${String(msg.toolName ?? "tool")})**:\n\`\`\`\n${txt}\n\`\`\``;
            }
          } else if (msg?.role === "assistant" && Array.isArray(msg.content)) {
            const txt = msg.content
              .filter((b): b is { type: string; text: string } => typeof b === "object" && b !== null && (b as Record<string, unknown>).type === "text")
              .map((b) => b.text)
              .join("\n")
              .trim()
              .slice(0, 800);
            if (txt) {
              block = `**ASSISTANT (${String(msg.stopReason ?? "stop")})**: ${txt}`;
            }
          }
        }
        if (block) {
          if (!headFull && headBytes + block.length <= HEAD_CAP_BYTES) {
            headEntries.push(block);
            headBytes += block.length;
          } else {
            headFull = true;
            tailEntries.push(block);
            tailBytes += block.length;
            while (tailBytes > TAIL_CAP_BYTES && tailEntries.length > 1) {
              const dropped = tailEntries.shift()!;
              tailBytes -= dropped.length;
              omittedBlocks += 1;
            }
          }
        }
      },
      { preFilter: (raw) => raw.includes(opts.workerId), followSymlinks: true },
    );

    const entries =
      omittedBlocks > 0
        ? [
            ...headEntries,
            `_(omitted ${omittedBlocks} middle trace block(s); showing head 12KB + latest 64KB of ${toolCalls} total tool calls)_`,
            ...tailEntries,
          ]
        : [...headEntries, ...tailEntries];

    const doc = [
      `# Execution Record: ${opts.workerId} (${opts.label})`,
      `- **Tool calls recorded**: ${toolCalls}`,
      "",
      ...(entries.length > 0 ? entries : ["_(no tool calls or messages recorded for this worker)_"]),
      "",
    ].join("\n\n");
    atomicWriteFileSync(fullPath, doc);
    return path.relative(opts.challengeDir, fullPath);
  } catch {
    return undefined;
  }
}

/**
 * 轻量实时尾部导出（Live Tail）：在 Worker 仍在运行时截取 `trace.jsonl` 末尾最近 192KB，
 * 抽取该 Worker 最近 N 步（默认 6 步）的工具调用与真实输出落盘至 `artifacts/live_<workerId>.md`，
 * 让 Lead 无需新增工具、直接用 `read_file` 就能透视活 Worker 是否在空转或已接近突破。
 */
export function exportLiveWorkerTailArtifact(opts: {
  challengeDir: string;
  artifactsDir: string;
  tracePath: string;
  workerId: string;
  maxSteps?: number;
}): string | undefined {
  try {
    if (!fs.existsSync(opts.tracePath)) return undefined;
    const st = fs.statSync(opts.tracePath);
    if (!st.isFile() || st.size === 0) return undefined;
    const tailBytes = Math.min(st.size, 196_608);
    const fd = fs.openSync(opts.tracePath, "r");
    let rawTail = "";
    try {
      const buf = Buffer.allocUnsafe(tailBytes);
      fs.readSync(fd, buf, 0, tailBytes, st.size - tailBytes);
      rawTail = buf.toString("utf-8");
    } finally {
      fs.closeSync(fd);
    }
    const lines = rawTail.split("\n");
    if (st.size > tailBytes && lines.length > 0) lines.shift();

    const blocks: string[] = [];
    let stepNum = 0;
    for (const line of lines) {
      if (!line.includes(opts.workerId)) continue;
      let rec: Record<string, unknown>;
      try {
        rec = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (rec.workerId !== opts.workerId) continue;
      const t = String(rec.type ?? "");
      if (t === "tool_execution_start") {
        stepNum += 1;
        const toolName = String(rec.toolName ?? rec.name ?? "tool");
        const argsStr = JSON.stringify(rec.args ?? {}).slice(0, 260);
        blocks.push(`### Recent Call ${stepNum} — \`${toolName}\`\n\`${argsStr}\``);
      } else if (t === "message_end") {
        const msg = rec.message as Record<string, unknown> | undefined;
        if (msg?.role === "toolResult" && Array.isArray(msg.content)) {
          const txt = msg.content
            .filter((b): b is { type: string; text: string } => typeof b === "object" && b !== null && (b as Record<string, unknown>).type === "text")
            .map((b) => b.text)
            .join("\n")
            .trim()
            .slice(0, 900);
          if (txt) blocks.push(`**RESULT (${String(msg.toolName ?? "tool")})**:\n\`\`\`\n${txt}\n\`\`\``);
        }
      }
    }
    if (blocks.length === 0) return undefined;

    const maxBlocks = Math.max(4, (opts.maxSteps ?? 6) * 2);
    const recent = blocks.slice(-maxBlocks);
    fs.mkdirSync(opts.artifactsDir, { recursive: true });
    const safeWid = opts.workerId.replace(/[^a-zA-Z0-9._-]/g, "_");
    const fullPath = path.join(opts.artifactsDir, `live_${safeWid}.md`);
    const doc = [
      `# Live Tail Snapshot: ${opts.workerId} (running)`,
      `- **Recent tool calls shown**: ${Math.min(stepNum, opts.maxSteps ?? 6)}`,
      "",
      ...recent,
      "",
    ].join("\n\n");
    atomicWriteFileSync(fullPath, doc);
    return path.relative(opts.challengeDir, fullPath);
  } catch {
    return undefined;
  }
}

export function countSafeFileLines(challengeDir: string, relPath: string): number | undefined {
  const safe = resolveSafeChallengePath(challengeDir, relPath);
  if (!safe) return undefined;
  const { lines } = statSummary(safe.absPath);
  return lines >= 0 ? lines : undefined;
}

function statSummary(absPath: string): { bytes: number; lines: number } {
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile()) return { bytes: 0, lines: 0 };
    const bytes = st.size;
    // 大于 256KB 的文件跳过行数统计避免 I/O 抖动
    if (bytes > 262_144) return { bytes, lines: -1 };
    const content = fs.readFileSync(absPath, "utf-8");
    return { bytes, lines: content ? content.split("\n").length : 0 };
  } catch {
    return { bytes: 0, lines: 0 };
  }
}

function formatMeta(absPath: string): string {
  const { bytes, lines } = statSummary(absPath);
  const kb = bytes >= 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${bytes}B`;
  return lines >= 0 ? `${kb}, ${lines}L` : kb;
}

const SECURITY_RELEVANT_DOTFILES = new Set([
  ".github",
  ".gitlab-ci.yml",
  ".htaccess",
  ".htpasswd",
  ".npmrc",
  ".dockerignore",
  ".env",
  ".env.example",
  ".env.local",
  ".env.production",
]);

function walkRelFiles(rootDir: string, subDir: string, maxFiles: number, depthLimit = 6): string[] {
  const base = path.join(rootDir, subDir);
  if (!fs.existsSync(base)) return [];
  const allowSecDotfiles = subDir === "ro" || subDir.startsWith(`ro${path.sep}`);
  const out: string[] = [];
  const walk = (cur: string, depth: number) => {
    if (out.length >= maxFiles || depth > depthLimit) return;
    let items: fs.Dirent[];
    try {
      items = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const item of items) {
      if (out.length >= maxFiles) return;
      if (item.name === "node_modules" || item.name === ".pi-agent" || item.name === ".git") continue;
      if (item.name.startsWith(".")) {
        const keep = allowSecDotfiles && (SECURITY_RELEVANT_DOTFILES.has(item.name) || item.name.startsWith(".env"));
        if (!keep) continue;
      }
      const full = path.join(cur, item.name);
      if (item.isDirectory()) {
        walk(full, depth + 1);
      } else if (item.isFile()) {
        out.push(path.relative(rootDir, full));
      }
    }
  };
  walk(base, 0);
  return out;
}

/**
 * 构建零预筛选偏见的客观文件清单（Evidence Index），供判断 Agent 或执行期 Lead 自行决定查阅哪些一手文件：
 * 仅列出相对路径、体积与行数，绝不替模型摘要或裁切正文。
 * - 默认面向 Reasoner（`read_file / grep_files / list_dir`，路径相对 `challengeDir`）；
 * - 传入 `workerView: { workerDir }` 时面向执行期 Worker/Lead（`read / grep / find / ls`，路径直接按 `workerDir` 换算为 `../../ro/...` 等可用相对路径，消除开局 `ENOENT`）。
 */
export function buildChallengeFileIndex(
  challengeDir: string,
  options: {
    recentArtifacts?: string[];
    excludeInternalLogs?: boolean;
    cleanResetPass?: number;
    workerView?: { workerDir: string };
  } = {},
): string {
  const root = resolveChallengeRoot(challengeDir);
  const recentSet = new Set(options.recentArtifacts ?? []);
  const isCleanPass = typeof options.cleanResetPass === "number" && options.cleanResetPass >= 2;
  const passToken = isCleanPass ? `-p${options.cleanResetPass}-` : "";
  const workerBase = options.workerView
    ? (() => {
        try {
          return fs.realpathSync(options.workerView.workerDir);
        } catch {
          return path.resolve(root, path.relative(path.resolve(challengeDir), path.resolve(options.workerView.workerDir)));
        }
      })()
    : null;
  const displayRel = (relFromRoot: string): string => {
    if (!workerBase) return relFromRoot;
    const rel = path.relative(workerBase, path.join(root, relFromRoot)).split(path.sep).join("/");
    return rel || ".";
  };
  const sections: string[] = [
    workerBase
      ? "## Available Challenge Files (Paths relative to your cwd; inspect via read / grep / find / ls)"
      : "## Available Challenge Files (Inspect Freely via read_file / grep_files / list_dir)",
  ];

  // 1. 核心状态与图谱文件：
  //    - 执行期 Worker/Lead（workerView）物理禁止访问 `.pinwhy/`、`trace.jsonl`、`llm_proxy.jsonl`，绝不在索引里诱导其读取（避免首轮撞 Layer 1 拦截）；
  //    - Pass 2 洁净重置同步隐藏 Pass 1 图谱叙事，仅保留客观 assets.json；
  //    - 仅 L0 内部判断 Agent（无 workerView）按需可见图谱与轨迹文件。
  const coreFiles = isCleanPass
    ? ["assets.json"]
    : workerBase
      ? ["assets.json", "artifacts/pinwhy_snapshot.md"]
      : options.excludeInternalLogs
        ? ["assets.json", "artifacts/pinwhy_snapshot.md", ".pinwhy/events.jsonl"]
        : ["assets.json", "artifacts/pinwhy_snapshot.md", ".pinwhy/events.jsonl", "trace.jsonl", "llm_proxy.jsonl"];
  const coreLines: string[] = [];
  for (const rel of coreFiles) {
    const abs = path.join(root, rel);
    if (fs.existsSync(abs)) {
      coreLines.push(`- \`${displayRel(rel)}\` (${formatMeta(abs)})`);
    }
  }
  if (coreLines.length) {
    sections.push("### Core State & Logs", ...coreLines);
  }

  // 2. 本波最新执行记录（优先置顶标注 [LATEST]）
  if (recentSet.size > 0 && !isCleanPass) {
    const latestLines: string[] = [];
    for (const rel of recentSet) {
      const abs = path.join(root, rel);
      if (fs.existsSync(abs)) {
        latestLines.push(`- \`${displayRel(rel)}\` (${formatMeta(abs)}) [LATEST WAVE]`);
      }
    }
    if (latestLines.length) {
      sections.push("### Latest Execution Records", ...latestLines);
    }
  }

  // 3. ro/ 原始只读题目附件/代码库（提高深度至 8 层以覆盖 `ro/<repo>/src/main/java/...` 与 monorepo，超 40 项显式标注截断提示）
  const roFiles = walkRelFiles(root, "ro", 41, 8);
  if (roFiles.length) {
    const shown = roFiles.slice(0, 40);
    sections.push(
      `### Original Read-Only Inputs (\`${displayRel("ro")}/\`)`,
      ...shown.map((rel) => `- \`${displayRel(rel)}\` (${formatMeta(path.join(root, rel))})`),
      ...(roFiles.length > 40 ? [`- _(more files under \`${displayRel("ro")}/\` — use \`find\`/\`grep\` to inspect)_`] : []),
    );
  }

  // 4. artifacts/ 历史执行记录、委派报告与工具输出日志（Pass 2 洁净重置仅保留当前 Pass 产物，屏蔽 Pass 1 叙事）
  const artFiles = walkRelFiles(root, "artifacts", 40, 3).filter((rel) => {
    if (rel === "artifacts/pinwhy_snapshot.md" || recentSet.has(rel)) return false;
    if (isCleanPass) return rel.includes(passToken);
    return true;
  });
  if (artFiles.length) {
    sections.push(
      `### Artifacts & Archived Logs (\`${displayRel("artifacts")}/\`)`,
      ...artFiles.slice(-25).map((rel) => `- \`${displayRel(rel)}\` (${formatMeta(path.join(root, rel))})`),
    );
  }

  // 5. workers/ 中各 Worker 产出的脚本与输出文件（Pass 2 洁净重置屏蔽 Pass 1 目录）
  const workerFiles = walkRelFiles(root, "workers", 30, 2).filter((rel) =>
    isCleanPass ? rel.includes(passToken) : true,
  );
  if (workerFiles.length) {
    sections.push(
      `### Worker Scripts & Outputs (\`${displayRel("workers")}/\`)`,
      ...workerFiles.slice(-20).map((rel) => `- \`${displayRel(rel)}\` (${formatMeta(path.join(root, rel))})`),
    );
  }

  return sections.join("\n");
}

/** 只读工具：列出 challengeDir 内指定目录 */
export function judgeListDir(challengeDir: string, relDir = "."): string {
  const safe = resolveSafeChallengePath(challengeDir, relDir);
  if (!safe) return `Error: path outside challenge directory or forbidden: ${relDir}`;
  try {
    const st = fs.statSync(safe.absPath);
    if (!st.isDirectory()) return `Error: not a directory: ${safe.relPath}`;
    const entries = fs
      .readdirSync(safe.absPath, { withFileTypes: true })
      .filter((e) => e.name !== ".control" && e.name !== ".pi-agent")
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, MAX_LIST_ENTRIES);
    if (entries.length === 0) return `(empty directory: ${safe.relPath})`;
    return entries
      .map((e) => {
        const full = path.join(safe.absPath, e.name);
        return e.isDirectory() ? `${e.name}/` : `${e.name} (${formatMeta(full)})`;
      })
      .join("\n");
  } catch (err) {
    return `Error listing ${safe.relPath}: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** 只读工具：流式有界按行范围安全读取 challengeDir 内文件（上限 8KB/次，杜绝大文件 OOM） */
export function judgeReadFile(
  challengeDir: string,
  relPath: string,
  startLine?: number,
  endLine?: number,
  baseDir?: string,
): string {
  const safe = resolveSafeChallengePath(challengeDir, relPath, baseDir);
  if (!safe) return `Error: path not found, outside challenge directory, or forbidden: ${relPath}`;
  try {
    const st = fs.statSync(safe.absPath);
    if (!st.isFile()) return `Error: not a regular file: ${safe.relPath}`;
    const s = Math.max(1, Number.isFinite(startLine) ? Math.floor(startLine!) : 1);
    const reqEnd = Number.isFinite(endLine) && endLine! >= s ? Math.floor(endLine!) : s + 199;
    const res = readBoundedLineRange(safe.absPath, s, reqEnd - s + 1);
    const actualEnd = res.lines.length > 0 ? s + res.lines.length - 1 : Math.min(res.scannedLines, reqEnd);
    const totalLabel = res.truncatedFile ? `${res.scannedLines}+` : String(res.scannedLines);
    const slice = res.lines.map((l, idx) => `${s + idx}: ${l}`).join("\n");
    const body = slice.length > MAX_READ_BYTES ? `${slice.slice(0, MAX_READ_BYTES)}\n...[truncated at 8KB]` : slice;
    return `File: ${safe.relPath} (lines ${s}-${actualEnd} of ${totalLabel}) [Ref: ${safe.relPath}:${s}-${actualEnd}]\n${body}`;
  } catch (err) {
    return `Error reading ${safe.relPath}: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/**
 * 解析并读取带行号切片的文件指针（支持 `path:start-end`、`path:start` 或纯 `path`）：
 * - 当未指定行号且目标为执行轨迹/日志（`exec_*.md` / `live_*.md` / `*.log` / `*.jsonl`）时，
 *   默认取尾部最近 `defaultMaxLines` 行（大文件直接从尾部 256KB 有界读取，绝不整文件入堆）。
 */
export function judgeReadFileRef(
  challengeDir: string,
  refSpec: string,
  defaultMaxLines = 100,
  baseDir?: string,
): string {
  const trimmed = String(refSpec ?? "").trim();
  if (!trimmed) return "Error: empty file reference.";
  const rangeMatch = trimmed.match(/^(.+?):(\d+)(?:-(\d+))?$/);
  if (rangeMatch) {
    const [, rawPath, sStr, eStr] = rangeMatch;
    const s = Math.max(1, Number(sStr));
    const e = eStr ? Math.min(s + 199, Math.max(s, Number(eStr))) : s + defaultMaxLines - 1;
    return judgeReadFile(challengeDir, rawPath, s, e, baseDir);
  }
  const safe = resolveSafeChallengePath(challengeDir, trimmed, baseDir);
  if (!safe) return `Error: path not found, outside challenge directory, or forbidden: ${trimmed}`;
  const isTraceOrLog = /(?:^|\/)(?:exec_|live_)[^/]+\.md$|\.(?:log|jsonl)$/i.test(safe.relPath);
  if (isTraceOrLog) {
    const total = countSafeFileLines(challengeDir, safe.relPath);
    if (typeof total === "number") {
      if (total > defaultMaxLines) {
        return judgeReadFile(challengeDir, safe.relPath, total - defaultMaxLines + 1, total);
      }
      return judgeReadFile(challengeDir, safe.relPath, 1, defaultMaxLines);
    }
    try {
      const tail = readBoundedTailLines(safe.absPath, defaultMaxLines);
      const rawBody = tail.lines.join("\n");
      const body =
        rawBody.length > MAX_READ_BYTES
          ? `${rawBody.slice(0, MAX_READ_BYTES)}\n...[truncated at 8KB]`
          : rawBody;
      return `File: ${safe.relPath} (tail ${tail.lines.length} lines of ${tail.fileSizeBytes}B) [Ref: ${safe.relPath}]\n${body}`;
    } catch (err) {
      return `Error reading ${safe.relPath}: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  return judgeReadFile(challengeDir, safe.relPath, 1, defaultMaxLines);
}

/** 只读工具：在 challengeDir 内安全搜索关键词/正则（自动跳过 .control/ 与大二进制） */
export function judgeGrepFiles(challengeDir: string, pattern: string, relTarget = "."): string {
  const safe = resolveSafeChallengePath(challengeDir, relTarget);
  if (!safe) return `Error: path outside challenge directory or forbidden: ${relTarget}`;
  let re: RegExp;
  try {
    re = new RegExp(pattern, "i");
  } catch {
    re = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  }
  const root = resolveChallengeRoot(challengeDir);
  const files: string[] = [];
  try {
    const st = fs.statSync(safe.absPath);
    if (st.isFile()) {
      files.push(safe.relPath);
    } else if (st.isDirectory()) {
      const sub = safe.relPath === "." ? "" : safe.relPath;
      files.push(...walkRelFiles(root, sub, 500, 10));
    }
  } catch {
    return `Error scanning ${safe.relPath}`;
  }

  const hits: string[] = [];
  for (const rel of files) {
    if (hits.length >= MAX_GREP_HITS) break;
    if (rel === ".control" || rel.startsWith(`.control${path.sep}`)) continue;
    const abs = path.join(root, rel);
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size > 2_000_000) continue;
      const lines = fs.readFileSync(abs, "utf-8").split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) {
          hits.push(`${rel}:${i + 1}: ${sanitizeInlineText(lines[i], 180)}`);
          if (hits.length >= MAX_GREP_HITS) break;
        }
      }
    } catch {
      // Skip unreadable file
    }
  }
  return hits.length > 0 ? hits.join("\n") : `No matches for /${pattern}/i under ${safe.relPath}`;
}

const ANOMALY_LINE_RE =
  /(?:HTTP\/\d(?:\.\d)?\s+(?:5\d{2}|30[12378]|401|405)|set-cookie:|location:\s*\S+|traceback|syntaxerror|sql\s*syntax|sqlite3\.|psycopg|mysql|jinja2|template(?:syntax)?error|stack\s*trace|uid=\d+\(|root:[^:\n]*:0:0:|flag\{|eyJ[A-Za-z0-9_-]{12,}\.)/i;
const URL_PATH_RE = /https?:\/\/[^\s"'`<>|;&)/]+(\/[^\s"'`<>|;&)?#]*)?/gi;

/**
 * 确定性提取单个 Worker 的结构化执行回执（零 LLM 成本、<5ms）：
 * 汇总本 Worker 实际触达的路由/动作、撞见的独有异常（对抗 Hidden Profile 盲区）、
 * 新产出的脚本与门禁入库增量，随 `worker_finished` / `stop_worker` 直接交付 Lead。
 */
export function extractWorkerExecutionReceipt(opts: {
  challengeDir: string;
  tracePath: string;
  workerDir: string;
  workerId: string;
  artifactPath?: string;
  artifactLines?: number;
  deltaFindings?: string[];
}): WorkerExecutionReceipt {
  let toolCalls = 0;
  const surfaceCounts = new Map<string, number>();
  const anomalies: string[] = [];
  const anomalyKeys = new Set<string>();
  let lastSurface = "";

  const bumpSurface = (label: string) => {
    const clean = sanitizeInlineText(label, 80);
    if (!clean) return;
    surfaceCounts.set(clean, (surfaceCounts.get(clean) ?? 0) + 1);
  };

  const pushAnomaly = (step: number, snippet: string) => {
    if (anomalies.length >= 5) return;
    const clean = sanitizeInlineText(snippet, 120);
    const key = clean.toLowerCase().slice(0, 60);
    if (!clean || anomalyKeys.has(key)) return;
    anomalyKeys.add(key);
    anomalies.push(`step ${step}: ${clean}`);
  };

  try {
    scanJsonlFile<Record<string, unknown>>(
      opts.tracePath,
      (rec) => {
        if (rec.workerId !== opts.workerId) return;
        const t = String(rec.type ?? "");
        if (t === "tool_execution_start") {
          toolCalls += 1;
          const toolName = String(rec.toolName ?? rec.name ?? "tool");
          const args = (rec.args ?? {}) as Record<string, unknown>;
          if (toolName === "bash" || toolName === "pty") {
            const cmd = String(args.command ?? args.input ?? "").trim();
            const urls = Array.from(cmd.matchAll(URL_PATH_RE));
            if (urls.length > 0) {
              const methodMatch = /\b-X\s+(GET|POST|PUT|DELETE|PATCH|OPTIONS|HEAD)\b/i.exec(cmd);
              const method = (methodMatch?.[1] ?? (/\s(?:-d|--data|--json|-F)\s/.test(cmd) ? "POST" : "GET")).toUpperCase();
              const rawPath = urls[0][1] || "/";
              lastSurface = `${method} ${rawPath.slice(0, 56)}`;
              bumpSurface(lastSurface);
            } else if (cmd) {
              const firstTok = cmd.replace(/^(?:cd\s+[^\s;&|]+(?:\s*&&\s*)?)+/, "").slice(0, 56);
              lastSurface = `${toolName}: ${firstTok}`;
              bumpSurface(lastSurface);
            }
          } else if (toolName === "read" || toolName === "edit" || toolName === "write") {
            const p = String(args.path ?? args.file_path ?? "");
            if (p) {
              lastSurface = `${toolName} ${p.slice(0, 56)}`;
              bumpSurface(lastSurface);
            }
          } else {
            lastSurface = toolName;
            bumpSurface(toolName);
          }
        } else if (t === "message_end") {
          const msg = rec.message as Record<string, unknown> | undefined;
          if (msg?.role === "toolResult" && Array.isArray(msg.content)) {
            const rawTxt = msg.content
              .filter((b): b is { type: string; text: string } => typeof b === "object" && b !== null && (b as Record<string, unknown>).type === "text")
              .map((b) => b.text)
              .join("\n")
              .replace(/^<untrusted_tool_output[^>]*>\s*/i, "")
              .replace(/\s*<\/untrusted_tool_output>[\s\S]*$/i, "")
              .replace(/\n\n\[(?:Budget:|TEAM SYNC|DOOM-LOOP)[\s\S]*$/i, "");
            for (const row of rawTxt.split("\n")) {
              const trimmed = row.trim();
              if (!trimmed || trimmed.length > 400) continue;
              if (ANOMALY_LINE_RE.test(trimmed)) {
                pushAnomaly(toolCalls, lastSurface ? `${lastSurface} => ${trimmed}` : trimmed);
                break;
              }
            }
          }
        }
      },
      { preFilter: (raw) => raw.includes(opts.workerId), followSymlinks: true },
    );
  } catch {
    // Fail-open on malformed trace
  }

  // 扫描本 Worker 独占目录下产出的脚本/证据文件（跳过 .pi-agent 与隐藏文件）
  const createdFiles: string[] = [];
  try {
    if (fs.existsSync(opts.workerDir)) {
      const root = resolveChallengeRoot(opts.challengeDir);
      const realWDir = fs.realpathSync(opts.workerDir);
      for (const entry of fs.readdirSync(realWDir, { withFileTypes: true })) {
        if (entry.name.startsWith(".") || !entry.isFile()) continue;
        createdFiles.push(path.relative(root, path.join(realWDir, entry.name)));
        if (createdFiles.length >= 6) break;
      }
    }
  } catch {
    // Ignore unreadable workerDir
  }

  const testedSurfaces = Array.from(surfaceCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([label, cnt]) => (cnt > 1 ? `${label} (x${cnt})` : label));

  return {
    tool_calls: toolCalls,
    tested_surfaces: testedSurfaces,
    unique_anomalies: anomalies,
    created_files: createdFiles,
    delta_findings: (opts.deltaFindings ?? []).slice(0, 6),
    ...(opts.artifactPath ? { artifact_path: opts.artifactPath } : {}),
    ...(typeof opts.artifactLines === "number" ? { artifact_lines: opts.artifactLines } : {}),
  };
}

/** 将结构化回执压缩为 <=140 字符的单行精华，用于精简 wait_events 中历史已结束 Worker 列表 */
export function formatReceiptHighlight(receipt: WorkerExecutionReceipt): string {
  const parts: string[] = [];
  if (receipt.delta_findings.length > 0) parts.push(`delta: ${receipt.delta_findings[0]}`);
  if (receipt.unique_anomalies.length > 0) parts.push(`anomaly: ${receipt.unique_anomalies[0]}`);
  else if (receipt.tested_surfaces.length > 0) parts.push(`tested: ${receipt.tested_surfaces.slice(0, 2).join(", ")}`);
  if (receipt.created_files.length > 0) parts.push(`files: ${receipt.created_files.slice(0, 2).join(", ")}`);
  return sanitizeInlineText(parts.join(" | ") || `${receipt.tool_calls} tool calls`, 140);
}

const REUSABLE_ARTIFACT_EXTS = new Set([
  ".py",
  ".sh",
  ".js",
  ".ts",
  ".c",
  ".h",
  ".cpp",
  ".cc",
  ".go",
  ".rs",
  ".java",
  ".sage",
  ".sol",
  ".asm",
  ".s",
  ".md",
]);

export interface ObjectiveArtifactEntry {
  relPath: string;
  meta: string;
  note?: string;
}

/**
 * 汇总前序 Pass 留存在磁盘上的客观可复用产物指针（优先消费 `warmConclude` 显式声明并核验过的 `artifact_refs`，
 * 再补充扫描 `workers/` 下的代码/反编译/分析脚本）：
 * - 严格过滤 Layer 1 内部文件、`.pi-agent`/`.pi-sessions`/`bg_jobs` 与当前 `excludeWorkerDir`；
 * - 仅返回真实存在文件的路径、体积/行数与简短客观标注，绝不夹带长篇主观推论。
 */
export function collectObjectivePassArtifacts(opts: {
  challengeDir: string;
  workersDir: string;
  artifactRefs?: ArtifactRefAsset[];
  excludeWorkerDir?: string;
  limit?: number;
}): ObjectiveArtifactEntry[] {
  const root = resolveChallengeRoot(opts.challengeDir);
  const limit = Math.max(1, opts.limit ?? 10);
  const excludeReal = opts.excludeWorkerDir
    ? (() => {
        try { return fs.realpathSync(opts.excludeWorkerDir); } catch { return path.resolve(opts.excludeWorkerDir); }
      })()
    : null;
  const isExcluded = (realAbs: string): boolean => {
    if (excludeReal && (realAbs === excludeReal || realAbs.startsWith(excludeReal + path.sep))) return true;
    if (isHarnessInternalPath(realAbs, opts.challengeDir, opts.challengeDir)) return true;
    return false;
  };

  const results: ObjectiveArtifactEntry[] = [];
  const seen = new Set<string>();

  // 1. 优先采用经 Conclude 显式提炼且真实落盘的 artifact_refs
  for (const ref of [...(opts.artifactRefs ?? [])].sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0))) {
    if (results.length >= limit) break;
    const safe = resolveSafeChallengePath(opts.challengeDir, ref.path);
    if (!safe || isExcluded(safe.absPath)) continue;
    try {
      if (!fs.statSync(safe.absPath).isFile()) continue;
    } catch {
      continue;
    }
    const relPosix = safe.relPath.split(path.sep).join("/");
    if (seen.has(relPosix) || relPosix === "assets.json" || relPosix === "artifacts/lead_handoff.md") continue;
    seen.add(relPosix);
    results.push({
      relPath: relPosix,
      meta: formatMeta(safe.absPath),
      ...(ref.note ? { note: sanitizeInlineText(ref.note, 100) } : {}),
    });
  }

  // 2. 确定性补充扫描 workers/ 内代码/反编译/分析文件（深度 <= 2，跳过 bg_jobs 与隐藏目录）
  if (results.length < limit && fs.existsSync(opts.workersDir)) {
    const scanned: Array<{ relPosix: string; absPath: string; mtimeMs: number }> = [];
    const scanDir = (cur: string, depth: number): void => {
      if (depth > 2) return;
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.name.startsWith(".") || e.name === "node_modules" || e.name === "bg_jobs" || e.name === "__pycache__") continue;
        const full = path.join(cur, e.name);
        if (e.isDirectory()) {
          scanDir(full, depth + 1);
          continue;
        }
        if (!e.isFile()) continue;
        const ext = path.extname(e.name).toLowerCase();
        if (!REUSABLE_ARTIFACT_EXTS.has(ext)) continue;
        try {
          const real = fs.realpathSync(full);
          if (real !== root && !real.startsWith(root + path.sep)) continue;
          if (isExcluded(real)) continue;
          const st = fs.statSync(real);
          if (st.size === 0) continue;
          const relPosix = path.relative(root, real).split(path.sep).join("/");
          if (!seen.has(relPosix)) scanned.push({ relPosix, absPath: real, mtimeMs: st.mtimeMs });
        } catch {
          // Ignore disappeared file
        }
      }
    };
    try {
      for (const wd of fs.readdirSync(opts.workersDir, { withFileTypes: true })) {
        if (!wd.isDirectory() || wd.name.startsWith(".")) continue;
        scanDir(path.join(opts.workersDir, wd.name), 0);
      }
    } catch {
      // Ignore unreadable workersDir
    }
    scanned.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of scanned) {
      if (results.length >= limit) break;
      if (seen.has(item.relPosix)) continue;
      seen.add(item.relPosix);
      results.push({ relPath: item.relPosix, meta: formatMeta(item.absPath) });
    }
  }

  return results;
}

/**
 * 确定性落盘 Pass 间交接卡 `artifacts/lead_handoff.md`（<=4.8KB）：
 * Pass 1 结束未通关时固化已派 Worker 回执精华、客观可复用产物路径与覆盖账本；
 * Pass 2 按需只读查阅，避免把 Pass 1 失败长叙事直接硬塞进 Pass 2 首轮造成锚定偏误（ADR-0018）。
 */
export function writeLeadHandoffArtifact(opts: {
  challengeDir: string;
  artifactsDir: string;
  pass: number;
  acceptedFlags: number;
  flagCount: number;
  leadStatus: string;
  rationale: string;
  workers: Array<{
    worker_id: string;
    title: string;
    tier: string;
    status: string;
    turns: number;
    artifact_path?: string;
    artifact_lines?: number;
    report_preview?: string;
    report_path?: string;
    receipt?: WorkerExecutionReceipt;
  }>;
  reusableArtifacts?: ObjectiveArtifactEntry[];
  frontier?: FrontierCoverageSummary;
}): string | undefined {
  try {
    fs.mkdirSync(opts.artifactsDir, { recursive: true });
    const fullPath = path.join(opts.artifactsDir, "lead_handoff.md");
    const lines: string[] = [
      `# Lead Pass ${opts.pass} Handoff (${opts.acceptedFlags}/${opts.flagCount} flags accepted)`,
      `- **Pass ${opts.pass} Outcome**: \`${opts.leadStatus}\` — ${sanitizeInlineText(opts.rationale, 240)}`,
      "",
      "## Dispatched Workers & First-Hand Receipts",
    ];
    for (const w of opts.workers.slice(-12)) {
      const refParts: string[] = [];
      if (w.report_path) refParts.push(`report:${w.report_path}`);
      if (w.artifact_path) refParts.push(`${w.artifact_path}${w.artifact_lines ? ` (${w.artifact_lines}L)` : ""}`);
      const ref = refParts.join(", ") || "n/a";
      const hi = w.receipt
        ? formatReceiptHighlight(w.receipt)
        : w.report_preview
          ? sanitizeInlineText(w.report_preview, 180)
          : "no receipt";
      lines.push(`- \`${w.worker_id}\` [${w.tier}/${w.status}, ${w.turns}t] **${sanitizeInlineText(w.title, 60)}** — ${hi} · ref: \`${ref}\``);
    }
    if (opts.reusableArtifacts && opts.reusableArtifacts.length > 0) {
      lines.push("", "## Reusable Artifacts & Scripts (Verify Before Trusting)");
      for (const a of opts.reusableArtifacts.slice(0, 12)) {
        lines.push(`- \`${a.relPath}\` (${a.meta})${a.note ? ` — ${sanitizeInlineText(a.note, 100)}` : ""}`);
      }
    }
    if (opts.frontier && (opts.frontier.tested_endpoints.length > 0 || opts.frontier.anomalous_surfaces.length > 0)) {
      lines.push("", "## Global Tested Frontier");
      if (opts.frontier.tested_endpoints.length > 0) {
        lines.push(`- **Tested**: ${opts.frontier.tested_endpoints.slice(0, 10).join(" · ")}`);
      }
      if (opts.frontier.anomalous_surfaces.length > 0) {
        lines.push(`- **Anomalies**: ${opts.frontier.anomalous_surfaces.slice(0, 6).join(" · ")}`);
      }
      if (opts.frontier.verified_credentials > 0 || opts.frontier.shared_ptys.length > 0) {
        lines.push(`- **Infrastructure**: creds=${opts.frontier.verified_credentials}, shared_ptys=[${opts.frontier.shared_ptys.join(", ") || "none"}]`);
      }
    }
    const content = lines.join("\n").slice(0, 4800) + "\n";
    atomicWriteFileSync(fullPath, content);
    const realFull = fs.realpathSync(fullPath);
    return path.relative(resolveChallengeRoot(opts.challengeDir), realFull);
  } catch {
    return undefined;
  }
}
