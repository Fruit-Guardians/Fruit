#!/usr/bin/env node
/**
 * CTF²（DASCTF Agent 竞技场）薄协议适配层（`scripts/ctf2_bridge.ts`）：
 *
 * 设计定位（严格不修改 Fruit 任何 `src/` 核心代码）：
 * - 在本机回环 `127.0.0.1` 上暴露与 TSecBench OpenAPI v1 兼容的 5 个轻量端点，把 Fruit 的
 *   `/challenges`、`/start`、`/submit`、`/close` 请求实时翻译为 CTF² Agent Open API 调用；
 * - 物理隔离真实 `CTF2_AGENT_TOKEN`：凭证只驻留在本桥接进程内存，子进程 Fruit 与 Worker 仅拿到临时本机桥接令牌；
 * - 无缝适配 CTF² 平台特性：
 *   1. `max_environments=1` 配额保护（默认单槽串行 + 遇 `agent_environment_limit` 自动回收残留环境）；
 *   2. 纯附件题（`has_container=false`）跳过容器启动，并通过 `/attachment/<nonce>/...` 本地下载代理把
 *      CTF² 5 分钟签名附件透传给 Fruit 原生 `preflight` 自动落盘解压至 `ro/`；
 *   3. 容器就绪轮询（`access_ready`）、运行期自动续期（`environment/extend`，定时器 `.unref()`）、
 *      Multi-Flag 套件 `sub_flag_id` 路由、429/冷却期瞬态透传以及脱敏解题笔记回写（严禁包含 flag/token）。
 *
 * 用法：
 *   # 方式 1：一键拉起桥接并直接运行 Fruit（推荐，`CTF2_AGENT_TOKEN` 绝不进入 Fruit 子进程）
 *   CTF2_AGENT_TOKEN="..." npx tsx scripts/ctf2_bridge.ts --run --source practice --limit 20 -- \
 *     --profile balanced --orchestration team --run-id ctf2-qwen4
 *
 *   # 方式 2：常驻本机桥接服务（供手动执行 `npm start -- --base-url http://127.0.0.1:3920 ...`）
 *   CTF2_AGENT_TOKEN="..." npx tsx scripts/ctf2_bridge.ts --port 3920 --source practice --limit 20
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const DEFAULT_CTF2_BASE_URL = "https://ctf2.dasctf.com/api/open/v1/user";
const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const EXTEND_CHECK_INTERVAL_MS = 120_000;
const EXTEND_THRESHOLD_SEC = 360;

export type Ctf2SourceFilter = "all" | "practice" | "competition";
export type Ctf2SortMode = "default" | "points";
export type Ctf2ContainerFilter = "all" | "static" | "container";

export interface Ctf2BridgeOptions {
  ctf2BaseUrl?: string;
  ctf2Token: string;
  bridgeToken?: string;
  port?: number;
  source?: Ctf2SourceFilter;
  groundId?: string;
  competitionId?: string;
  stageId?: string;
  category?: string;
  excludeCategories?: string[];
  difficulty?: string;
  limit?: number;
  sort?: Ctf2SortMode;
  minPoints?: number;
  containerFilter?: Ctf2ContainerFilter;
  skipFile?: string;
  autoExtend?: boolean;
  autoReclaim?: boolean;
  logNotes?: boolean;
  envPollIntervalMs?: number;
  envPollTimeoutMs?: number;
  extendCheckIntervalMs?: number;
}

export interface Ctf2ChallengeStub {
  source: "practice" | "competition";
  practiceGroundId?: string;
  competitionId?: string;
  stageId?: string;
  challengeId: string;
  friendlyId?: string;
  name: string;
  category: string;
  difficulty?: string;
  points?: number;
  solveCount?: number;
  hasContainer: boolean;
  isSolved: boolean;
}

interface Ctf2FileMeta {
  id: string;
  fileName: string;
  directUrl?: string;
}

interface Ctf2SubFlagMeta {
  id: string;
  index: number;
  description: string;
  points: number;
  isSolved: boolean;
}

interface MappedChallenge {
  uniqueCode: string;
  source: "practice" | "competition";
  practiceGroundId?: string;
  competitionId?: string;
  stageId?: string;
  challengeId: string;
  name: string;
  category: string;
  difficulty?: string;
  points?: number;
  hasContainer: boolean;
  isSolved: boolean;
  flagCompletionMode: "any" | "all";
  subFlags: Ctf2SubFlagMeta[];
  solvedSubFlagCount: number;
  files: Ctf2FileMeta[];
  rawDescription: string;
  /** 本桥接实例已启动的容器状态（用于精确配合 TSecClient.closeWithRetry 的归属复核，防止重复刷 CTF² 读取配额） */
  activeContainer?: {
    id?: string;
    addrs: string[];
  };
}

interface ActiveEnvItem {
  target_id?: string;
  challenge_id?: string;
  challenge_name?: string;
  source?: string;
  practice_id?: string;
  competition_id?: string;
  stage_id?: string;
  status?: string;
}

interface Ctf2ApiResult<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  data?: T;
  code?: string;
  message?: string;
  retryable?: boolean;
  retryAfterMs?: number;
  activeEnvItems?: ActiveEnvItem[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeFileName(raw: string, fallback: string): string {
  const base = path.basename(raw || fallback).replace(/[^a-zA-Z0-9._-]/g, "_");
  return base && base !== "." && base !== ".." ? base : fallback;
}

function sanitizeCode(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "ctf2-chall";
}

function difficultyOrder(diff?: string): number {
  const d = (diff ?? "").trim().toLowerCase();
  if (d === "easy") return 0;
  if (d === "medium") return 1;
  if (d === "hard") return 2;
  return 3;
}

/**
 * 面向 48H 马拉松刷榜的候选过滤与价值排序（纯函数）：
 * - 按 `skipCodes`、`minPoints`、`containerFilter` 过滤候选；
 * - `--sort points` 时严格按「分值降序 → 难度由易到难 → 平台已解人数降序」排列，最大化单位时间得分率。
 */
export function rankAndFilterStubs(
  stubs: Ctf2ChallengeStub[],
  opts: {
    sort?: Ctf2SortMode;
    minPoints?: number;
    containerFilter?: Ctf2ContainerFilter;
    excludeCategories?: string[];
    skipCodes?: ReadonlySet<string>;
  },
): Ctf2ChallengeStub[] {
  const excludedCats = new Set(
    (opts.excludeCategories ?? []).map((c) => c.trim().toLowerCase()).filter(Boolean),
  );
  const filtered = stubs.filter((s) => {
    const code = sanitizeCode(s.friendlyId || s.challengeId);
    if (opts.skipCodes?.has(code)) return false;
    if (excludedCats.size > 0 && excludedCats.has((s.category ?? "").trim().toLowerCase())) return false;
    if (opts.minPoints !== undefined && (s.points ?? 0) < opts.minPoints) return false;
    if (opts.containerFilter === "static" && s.hasContainer) return false;
    if (opts.containerFilter === "container" && !s.hasContainer) return false;
    return true;
  });

  if (opts.sort === "points") {
    filtered.sort((a, b) => {
      const ptsDiff = (b.points ?? 0) - (a.points ?? 0);
      if (ptsDiff !== 0) return ptsDiff;
      const diffOrd = difficultyOrder(a.difficulty) - difficultyOrder(b.difficulty);
      if (diffOrd !== 0) return diffOrd;
      return (b.solveCount ?? 0) - (a.solveCount ?? 0);
    });
  }
  return filtered;
}

/** 归一化 CTF² 返回的 `access_url` / `access_urls`（优先 web_url，兼容 `nc host port`、`tcp://`、`http(s)://`） */
export function normalizeCtf2AccessAddrs(envData: Record<string, unknown>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();

  const pushRaw = (raw: string, forceTls = false): void => {
    const s = raw.trim();
    if (!s) return;
    // 处理 `nc host port` / `ncat --ssl host port` 文本格式：保留 TLS/SSL 协议前缀，避免 Preflight 与 Worker 盲猜明文 TCP
    const ncMatch = /\b(?:nc|ncat|netcat)\s+(?:-[a-zA-Z0-9-]+\s+)*([a-zA-Z0-9.-]+)\s+(\d{1,5})\b/.exec(s);
    if (ncMatch) {
      const isTls = forceTls || /\s(?:--ssl|--tls)\b/i.test(s);
      const addr = isTls ? `tls://${ncMatch[1]}:${ncMatch[2]}` : `${ncMatch[1]}:${ncMatch[2]}`;
      if (!seen.has(addr)) {
        seen.add(addr);
        out.push(addr);
      }
      return;
    }
    // 处理标准 URL（保留 https:// 与 tls://；ssl:// 归一化为 tls://；http:// 与 tcp:// 归一化为 host:port 贴合 TSecBench 习惯）
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
      try {
        const u = new URL(s);
        const port = u.port || (u.protocol === "https:" ? "443" : u.protocol === "http:" ? "80" : "");
        if (u.hostname && port) {
          const isTls = forceTls || u.protocol === "tls:" || u.protocol === "ssl:";
          const normalized =
            u.protocol === "https:"
              ? `https://${u.hostname}:${port}`
              : isTls
                ? `tls://${u.hostname}:${port}`
                : `${u.hostname}:${port}`;
          if (!seen.has(normalized)) {
            seen.add(normalized);
            out.push(normalized);
          }
          return;
        }
      } catch {
        // Fallback below
      }
    }
    const hpMatch = /^([a-zA-Z0-9.-]+):(\d{1,5})$/.exec(s);
    if (hpMatch) {
      const addr = forceTls ? `tls://${hpMatch[1]}:${hpMatch[2]}` : `${hpMatch[1]}:${hpMatch[2]}`;
      if (!seen.has(addr)) {
        seen.add(addr);
        out.push(addr);
      }
    }
  };

  const urlsRaw = envData.access_urls;
  if (Array.isArray(urlsRaw)) {
    for (const item of urlsRaw) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        const recProto = String(rec.protocol ?? rec.type ?? "").trim().toLowerCase();
        const isTlsRec = recProto === "tls" || recProto === "ssl" || rec.tls === true || rec.ssl === true;
        if (typeof rec.web_url === "string" && rec.web_url.trim()) {
          pushRaw(rec.web_url, isTlsRec);
        } else if (typeof rec.url === "string" && rec.url.trim()) {
          pushRaw(rec.url, isTlsRec);
        }
      } else if (typeof item === "string") {
        pushRaw(item);
      }
    }
  }
  const topProto = String(envData.protocol ?? "").trim().toLowerCase();
  const topTls = topProto === "tls" || topProto === "ssl" || envData.tls === true || envData.ssl === true;
  if (typeof envData.web_url === "string" && envData.web_url.trim()) {
    pushRaw(envData.web_url, topTls);
  }
  if (typeof envData.access_url === "string" && envData.access_url.trim()) {
    pushRaw(envData.access_url, topTls);
  }
  return out;
}

/** 从 CTF² 题目详情中提取规范化的附件元数据列表 */
function extractFiles(detail: Record<string, unknown>): Ctf2FileMeta[] {
  const raw = detail.files;
  if (!Array.isArray(raw)) return [];
  const out: Ctf2FileMeta[] = [];
  for (let i = 0; i < raw.length; i++) {
    const f = raw[i];
    if (!f || typeof f !== "object") continue;
    const rec = f as Record<string, unknown>;
    const id = String(rec.id ?? rec.file_id ?? "");
    if (!id) continue;
    const nestedFile = (rec.file && typeof rec.file === "object" ? rec.file : {}) as Record<string, unknown>;
    const directUrl =
      typeof rec.download_url === "string"
        ? rec.download_url
        : typeof rec.file_url === "string"
          ? rec.file_url
          : typeof rec.url === "string"
            ? rec.url
            : undefined;
    const rawName = String(
      nestedFile.original_name ??
        rec.file_name ??
        rec.name ??
        (directUrl ? path.basename(directUrl.split("?")[0]) : `attachment_${i + 1}.bin`),
    );
    out.push({
      id,
      fileName: safeFileName(rawName, `attachment_${i + 1}.bin`),
      directUrl,
    });
  }
  return out;
}

/** 对回写给 CTF² 平台的解题笔记执行脱敏，严禁泄漏任何 Flag 或凭据字符串 */
function redactForPlatformNote(text: string): string {
  return text
    .replace(/\b(?:flag|dasctf|ctf|nssctf|tsec|xbow)\{[^}\s]{1,256}\}/gi, "[REDACTED_FLAG]")
    .replace(/\bctf2_[a-f0-9]{16,}\b/gi, "[REDACTED_TOKEN]")
    .slice(0, 1800);
}

export class Ctf2Bridge {
  private readonly ctf2BaseUrl: string;
  private readonly ctf2Token: string;
  private readonly bridgeToken: string;
  private readonly attachNonce: string;
  private readonly source: Ctf2SourceFilter;
  private readonly groundId?: string;
  private readonly competitionId?: string;
  private readonly stageId?: string;
  private readonly category?: string;
  private readonly excludeCategories: string[];
  private readonly difficulty?: string;
  private readonly limit: number;
  private readonly sort: Ctf2SortMode;
  private readonly minPoints?: number;
  private readonly containerFilter: Ctf2ContainerFilter;
  private readonly skipFile?: string;
  private readonly skipCodes = new Set<string>();
  private readonly autoExtend: boolean;
  private readonly autoReclaim: boolean;
  private readonly logNotes: boolean;
  private readonly envPollIntervalMs: number;
  private readonly envPollTimeoutMs: number;
  private readonly extendCheckIntervalMs: number;
  private readonly requestedPort: number;

  private server: http.Server | null = null;
  private port = 0;
  private challengesByCode = new Map<string, MappedChallenge>();
  private orderedCodes: string[] = [];
  private inventoryLoaded = false;
  private lastBatchCount: number | null = null;
  private extendTimers = new Map<string, NodeJS.Timeout>();

  constructor(opts: Ctf2BridgeOptions) {
    if (!opts.ctf2Token?.trim()) {
      throw new Error("Missing CTF2_AGENT_TOKEN");
    }
    this.ctf2BaseUrl = (opts.ctf2BaseUrl || DEFAULT_CTF2_BASE_URL).replace(/\/+$/, "");
    this.ctf2Token = opts.ctf2Token.trim();
    this.bridgeToken = opts.bridgeToken || crypto.randomBytes(24).toString("hex");
    this.attachNonce = crypto.randomBytes(16).toString("hex");
    this.source = opts.source ?? "all";
    this.groundId = opts.groundId;
    this.competitionId = opts.competitionId;
    this.stageId = opts.stageId;
    this.category = opts.category;
    this.excludeCategories = (opts.excludeCategories ?? []).map((c) => c.trim()).filter(Boolean);
    this.difficulty = opts.difficulty;
    this.limit = Math.min(250, Math.max(1, opts.limit ?? 20));
    this.sort = opts.sort ?? "default";
    this.minPoints = opts.minPoints;
    this.containerFilter = opts.containerFilter ?? "all";
    this.skipFile = opts.skipFile;
    if (this.skipFile && fs.existsSync(this.skipFile)) {
      for (const line of fs.readFileSync(this.skipFile, "utf-8").split(/\r?\n/)) {
        const c = line.trim();
        if (c && !c.startsWith("#")) this.skipCodes.add(c);
      }
    }
    this.autoExtend = opts.autoExtend ?? true;
    this.autoReclaim = opts.autoReclaim ?? true;
    this.logNotes = opts.logNotes ?? true;
    this.envPollIntervalMs = opts.envPollIntervalMs ?? 2500;
    this.envPollTimeoutMs = opts.envPollTimeoutMs ?? 90_000;
    this.extendCheckIntervalMs = opts.extendCheckIntervalMs ?? EXTEND_CHECK_INTERVAL_MS;
    this.requestedPort = opts.port ?? 0;
  }

  getPort(): number {
    return this.port;
  }

  getBaseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  getBridgeToken(): string {
    return this.bridgeToken;
  }

  getLastBatchCount(): number | null {
    return this.lastBatchCount;
  }

  /** 将已实际开跑的题号去重追加写入 skipFile，防止 48H 外层分批循环反复死磕同一批未解难题 */
  private markAttempted(uniqueCode: string): void {
    if (!this.skipFile || this.skipCodes.has(uniqueCode)) return;
    this.skipCodes.add(uniqueCode);
    try {
      fs.mkdirSync(path.dirname(path.resolve(this.skipFile)), { recursive: true });
      fs.appendFileSync(this.skipFile, `${uniqueCode}\n`, "utf-8");
    } catch {
      // Best-effort persistence
    }
  }

  /** 统一调用 CTF² Agent REST API（自动解包 `{ success, data }` 与 429/瞬态重试） */
  private async callCtf2<T = Record<string, unknown>>(
    method: "GET" | "POST" | "DELETE",
    apiPath: string,
    body?: Record<string, unknown>,
    allowRetry = method === "GET",
  ): Promise<Ctf2ApiResult<T>> {
    const url = `${this.ctf2BaseUrl}${apiPath.startsWith("/") ? apiPath : `/${apiPath}`}`;
    const maxAttempts = allowRetry ? 3 : 1;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let res: Response;
      try {
        res = await fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${this.ctf2Token}`,
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(30_000),
        });
      } catch (err) {
        if (attempt + 1 < maxAttempts) {
          await sleep(1000 * (attempt + 1));
          continue;
        }
        return {
          ok: false,
          status: 503,
          code: "network_error",
          message: err instanceof Error ? err.message : String(err),
          retryable: true,
        };
      }

      const rawText = await res.text();
      let parsed: Record<string, unknown> = {};
      try {
        parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
      } catch {
        parsed = { message: rawText };
      }

      if (res.ok && parsed.success !== false) {
        const data = (parsed.data !== undefined ? parsed.data : parsed) as T;
        return { ok: true, status: res.status, data };
      }

      const errObj = (parsed.error && typeof parsed.error === "object" ? parsed.error : parsed) as Record<
        string,
        unknown
      >;
      const code = String(errObj.code ?? parsed.code ?? "").toLowerCase();
      const message = String(errObj.message ?? parsed.message ?? rawText).slice(0, 300);
      const retryable = Boolean(errObj.retryable ?? parsed.retryable ?? (res.status === 429 || res.status >= 500));
      const retryAfterMs = Number(errObj.retry_after_ms ?? parsed.retry_after_ms ?? 0);
      const activeEnvItems = Array.isArray(errObj.active_environment_items)
        ? (errObj.active_environment_items as ActiveEnvItem[])
        : Array.isArray(parsed.active_environment_items)
          ? (parsed.active_environment_items as ActiveEnvItem[])
          : undefined;

      if (allowRetry && retryable && attempt + 1 < maxAttempts) {
        const waitMs = retryAfterMs > 0 ? Math.min(retryAfterMs, 15_000) : 1500 * (attempt + 1);
        await sleep(waitMs);
        continue;
      }

      return {
        ok: false,
        status: res.status,
        code,
        message,
        retryable,
        retryAfterMs: retryAfterMs > 0 ? retryAfterMs : undefined,
        activeEnvItems,
      };
    }

    return { ok: false, status: 503, code: "backend_unavailable", message: "CTF2 request exhausted retries", retryable: true };
  }

  private challengeApiPrefix(ch: MappedChallenge): string {
    if (ch.source === "competition") {
      return `/agent/competitions/${encodeURIComponent(ch.competitionId!)}/stages/${encodeURIComponent(ch.stageId!)}/challenges/${encodeURIComponent(ch.challengeId)}`;
    }
    return `/practice/${encodeURIComponent(ch.practiceGroundId!)}/challenges/${encodeURIComponent(ch.challengeId)}`;
  }

  private attachmentApiPath(ch: MappedChallenge, fileId: string): string {
    const prefix = this.challengeApiPrefix(ch);
    if (ch.source === "competition") {
      return `${prefix}/attachments/${encodeURIComponent(fileId)}/url/`;
    }
    return `${prefix}/files/${encodeURIComponent(fileId)}/download/`;
  }

  /** 拉取单个题目的详情并补齐附件 URL、题面与多 Flag 套件子项 */
  private async hydrateChallenge(stub: {
    source: "practice" | "competition";
    practiceGroundId?: string;
    competitionId?: string;
    stageId?: string;
    challengeId: string;
    friendlyId?: string;
    name: string;
    category: string;
    difficulty?: string;
    points?: number;
    hasContainer: boolean;
    isSolved: boolean;
  }): Promise<MappedChallenge | null> {
    const baseCode = sanitizeCode(stub.friendlyId || `ctf2-${stub.challengeId.slice(0, 8)}`);
    let uniqueCode = baseCode;
    let suffix = 2;
    while (this.challengesByCode.has(uniqueCode) && this.challengesByCode.get(uniqueCode)!.challengeId !== stub.challengeId) {
      uniqueCode = `${baseCode}-${suffix++}`;
    }

    const tempEntry: MappedChallenge = {
      uniqueCode,
      source: stub.source,
      practiceGroundId: stub.practiceGroundId,
      competitionId: stub.competitionId,
      stageId: stub.stageId,
      challengeId: stub.challengeId,
      name: stub.name,
      category: stub.category,
      difficulty: stub.difficulty,
      points: stub.points,
      hasContainer: stub.hasContainer,
      isSolved: stub.isSolved,
      flagCompletionMode: "any",
      subFlags: [],
      solvedSubFlagCount: stub.isSolved ? 1 : 0,
      files: [],
      rawDescription: "",
    };

    const detailRes = await this.callCtf2<Record<string, unknown>>("GET", `${this.challengeApiPrefix(tempEntry)}/`);
    if (detailRes.ok && detailRes.data) {
      const d = detailRes.data;
      // 选择题（submission_type=choice）不是 Flag 攻防题，在桥接层显式跳过
      if (String(d.submission_type ?? "flag").toLowerCase() === "choice") {
        return null;
      }
      tempEntry.name = String(d.name ?? tempEntry.name);
      tempEntry.category = String(d.category ?? tempEntry.category);
      tempEntry.difficulty = d.difficulty ? String(d.difficulty) : tempEntry.difficulty;
      tempEntry.points = typeof d.points === "number" ? d.points : tempEntry.points;
      tempEntry.hasContainer = Boolean(d.has_container ?? tempEntry.hasContainer);
      tempEntry.isSolved = Boolean(d.is_solved ?? tempEntry.isSolved);
      tempEntry.rawDescription = String(d.description ?? "");
      tempEntry.flagCompletionMode = d.flag_completion_mode === "all" ? "all" : "any";
      tempEntry.files = extractFiles(d);

      const rawSubs = Array.isArray(d.sub_flags) ? (d.sub_flags as Array<Record<string, unknown>>) : [];
      tempEntry.subFlags = rawSubs
        .map((sf, idx) => ({
          id: String(sf.id ?? ""),
          index: Number(sf.index ?? idx + 1),
          description: String(sf.description ?? ""),
          points: Number(sf.points ?? 0),
          isSolved: Boolean(sf.is_solved),
        }))
        .filter((sf) => Boolean(sf.id));
      tempEntry.solvedSubFlagCount =
        typeof d.solved_sub_flag_count === "number"
          ? d.solved_sub_flag_count
          : tempEntry.subFlags.length > 0
            ? tempEntry.subFlags.filter((sf) => sf.isSolved).length
            : tempEntry.isSolved
              ? 1
              : 0;
    }

    this.challengesByCode.set(uniqueCode, tempEntry);
    return tempEntry;
  }

  /** 将 MappedChallenge 渲染为 Fruit `TSecClient.listChallenges()` 兼容结构 */
  private toTsecChallengePayload(ch: MappedChallenge): Record<string, unknown> {
    const flagCount =
      ch.flagCompletionMode === "all" && ch.subFlags.length > 0 ? ch.subFlags.length : 1;
    const correctCount =
      ch.flagCompletionMode === "all" && ch.subFlags.length > 0
        ? ch.solvedSubFlagCount
        : ch.isSolved
          ? 1
          : 0;

    // 把核心题面放在 description 头部（确保进入 preflight 320 字节摘要），附件本地代理链接放尾部供 preflight 自动下载解压进 ro/
    const descLines: string[] = [];
    const headerTags = [
      ch.category ? `[${ch.category}]` : "",
      ch.difficulty ? `[${ch.difficulty}]` : "",
      ch.points !== undefined ? `(${ch.points} pts)` : "",
      !ch.hasContainer ? "[Static/Attachment-Only]" : "",
    ]
      .filter(Boolean)
      .join(" ");
    if (headerTags) descLines.push(headerTags);
    if (ch.rawDescription.trim()) descLines.push(ch.rawDescription.trim());
    if (ch.flagCompletionMode === "all" && ch.subFlags.length > 0) {
      descLines.push(
        "Sub-flags:",
        ...ch.subFlags.map((sf) => `- #${sf.index} (${sf.isSolved ? "solved" : "open"}): ${sf.description}`),
      );
    }
    for (const f of ch.files) {
      const localUrl = `${this.getBaseUrl()}/attachment/${this.attachNonce}/${encodeURIComponent(ch.uniqueCode)}/${encodeURIComponent(f.id)}/${encodeURIComponent(f.fileName)}`;
      descLines.push(`Attachment: ${localUrl}`);
    }

    return {
      unique_code: ch.uniqueCode,
      name: ch.category ? `[${ch.category}] ${ch.name}` : ch.name,
      description: descLines.join("\n"),
      difficulty: ch.difficulty,
      total_score: ch.points,
      flag_count: flagCount,
      correct_flag_count: correctCount,
      is_completed: ch.isSolved || (flagCount > 0 && correctCount >= flagCount),
      container_status: ch.activeContainer ? "available" : "stopped",
      container_addr: ch.activeContainer ? ch.activeContainer.addrs : [],
      ...(ch.activeContainer?.id ? { container_id: ch.activeContainer.id } : {}),
    };
  }

  /** 拉取待解题目列表（支持 next-challenges 自动推荐、指定练习场 --ground、指定比赛 --competition） */
  private async handleListChallenges(forceRefresh = false): Promise<{ status: number; body: unknown }> {
    // 复用已加载的批次清单，既满足 TSecClient.closeOwned 的实时容器归属复核，又避免每次关停重复消耗 CTF² 120 req/min 读配额
    if (this.inventoryLoaded && !forceRefresh) {
      const cached = this.orderedCodes
        .map((c) => this.challengesByCode.get(c))
        .filter((x): x is MappedChallenge => Boolean(x))
        .map((ch) => this.toTsecChallengePayload(ch));
      return { status: 200, body: cached };
    }

    const me = await this.callCtf2<Record<string, unknown>>("GET", "/agent/me/");
    if (!me.ok) {
      return { status: me.status || 401, body: { code: me.code, message: me.message } };
    }

    const stubs: Ctf2ChallengeStub[] = [];

    if (this.competitionId) {
      let stageIds: string[] = this.stageId ? [this.stageId] : [];
      if (stageIds.length === 0) {
        const compRes = await this.callCtf2<Record<string, unknown>>(
          "GET",
          `/agent/competitions/${encodeURIComponent(this.competitionId)}/`,
        );
        if (!compRes.ok) {
          return { status: compRes.status, body: { code: compRes.code, message: compRes.message } };
        }
        const stages = Array.isArray(compRes.data?.stages)
          ? (compRes.data!.stages as Array<Record<string, unknown>>)
          : [];
        stageIds = stages
          .filter((s) => s.status !== "ended")
          .map((s) => String(s.id ?? ""))
          .filter(Boolean);
      }

      for (const sid of stageIds) {
        const chRes = await this.callCtf2<Record<string, unknown>>(
          "GET",
          `/agent/competitions/${encodeURIComponent(this.competitionId)}/stages/${encodeURIComponent(sid)}/challenges/?limit=${this.limit}`,
        );
        if (!chRes.ok) continue;
        const items = Array.isArray(chRes.data?.items)
          ? (chRes.data!.items as Array<Record<string, unknown>>)
          : Array.isArray(chRes.data)
            ? (chRes.data as Array<Record<string, unknown>>)
            : [];
        for (const it of items) {
          if (it.is_solved || it.window_state === "not_open" || it.window_state === "closed") continue;
          if (this.category && String(it.category ?? "").toLowerCase() !== this.category.toLowerCase()) continue;
          stubs.push({
            source: "competition",
            competitionId: this.competitionId,
            stageId: sid,
            challengeId: String(it.id ?? ""),
            friendlyId: it.friendly_id ? String(it.friendly_id) : undefined,
            name: String(it.name ?? ""),
            category: String(it.category ?? ""),
            difficulty: it.difficulty ? String(it.difficulty) : undefined,
            points: typeof it.points === "number" ? it.points : undefined,
            solveCount: typeof it.solve_count === "number" ? it.solve_count : undefined,
            hasContainer: Boolean(it.has_container),
            isSolved: Boolean(it.is_solved),
          });
        }
      }
    } else if (this.groundId) {
      // CTF² 练习场列表接口每页上限 50 题；最多翻 70 页覆盖 3,500 题大型题库（如 BUUCTF），
      // 若无需全局按分值排序，凑够过滤后的 limit 条即提前止步，深翻页时附加轻量节流避免触发 120 reads/min 限流
      const needGlobalSort = this.sort === "points";
      const seenIds = new Set<string>();
      const maxPages = 70;
      for (let page = 1; page <= maxPages; page++) {
        if (page > 15) await sleep(150);
        const q = new URLSearchParams({ unsolved_only: "true", page: String(page), limit: "50" });
        if (this.category) q.set("category", this.category);
        if (this.difficulty) q.set("difficulty", this.difficulty);
        const res = await this.callCtf2<Record<string, unknown>>(
          "GET",
          `/practice/${encodeURIComponent(this.groundId)}/challenges/?${q.toString()}`,
        );
        if (!res.ok) {
          if (page === 1) return { status: res.status, body: { code: res.code, message: res.message } };
          break;
        }
        const items = Array.isArray(res.data?.items)
          ? (res.data!.items as Array<Record<string, unknown>>)
          : Array.isArray(res.data)
            ? (res.data as Array<Record<string, unknown>>)
            : [];
        let added = 0;
        for (const it of items) {
          const cid = String(it.id ?? "");
          if (!cid || seenIds.has(cid) || it.is_solved) continue;
          seenIds.add(cid);
          added++;
          stubs.push({
            source: "practice",
            practiceGroundId: this.groundId,
            challengeId: cid,
            friendlyId: it.friendly_id ? String(it.friendly_id) : undefined,
            name: String(it.name ?? ""),
            category: String(it.category ?? ""),
            difficulty: it.difficulty ? String(it.difficulty) : undefined,
            points: typeof it.points === "number" ? it.points : undefined,
            solveCount: typeof it.solve_count === "number" ? it.solve_count : undefined,
            hasContainer: Boolean(it.has_container),
            isSolved: Boolean(it.is_solved),
          });
        }
        const totalPage = typeof res.data?.total_page === "number" ? res.data.total_page : undefined;
        if (added === 0 || items.length < 50 || (totalPage !== undefined && page >= totalPage)) break;
        if (!needGlobalSort) {
          const matchedSoFar = rankAndFilterStubs(stubs, {
            sort: "default",
            minPoints: this.minPoints,
            containerFilter: this.containerFilter,
            excludeCategories: this.excludeCategories,
            skipCodes: this.skipCodes,
          });
          if (matchedSoFar.length >= this.limit) break;
        }
      }
    } else {
      const fetchLimit =
        this.sort === "points" ||
        this.containerFilter !== "all" ||
        this.excludeCategories.length > 0 ||
        this.skipCodes.size > 0
          ? Math.min(100, Math.max(this.limit * 2, 50))
          : Math.min(100, this.limit);
      const q = new URLSearchParams({ source: this.source, limit: String(fetchLimit) });
      if (this.category) q.set("category", this.category);
      if (this.difficulty) q.set("difficulty", this.difficulty);
      const res = await this.callCtf2<Record<string, unknown>>("GET", `/agent/next-challenges/?${q.toString()}`);
      if (!res.ok) {
        return { status: res.status, body: { code: res.code, message: res.message } };
      }
      const items = Array.isArray(res.data?.items) ? (res.data!.items as Array<Record<string, unknown>>) : [];
      for (const it of items) {
        if (it.is_solved) continue;
        const srcObj = (it.source && typeof it.source === "object" ? it.source : {}) as Record<string, unknown>;
        const srcType =
          String(srcObj.type ?? it.source ?? (it.competition_id ? "competition" : "practice")) === "competition"
            ? "competition"
            : "practice";
        const practiceGroundId = String(it.practice_ground_id ?? srcObj.practice_ground_id ?? "");
        const competitionId = String(it.competition_id ?? srcObj.competition_id ?? "");
        const stageId = String(it.stage_id ?? srcObj.stage_id ?? "");
        if (srcType === "practice" && !practiceGroundId) continue;
        if (srcType === "competition" && (!competitionId || !stageId)) continue;
        stubs.push({
          source: srcType,
          practiceGroundId: srcType === "practice" ? practiceGroundId : undefined,
          competitionId: srcType === "competition" ? competitionId : undefined,
          stageId: srcType === "competition" ? stageId : undefined,
          challengeId: String(it.id ?? ""),
          friendlyId: it.friendly_id ? String(it.friendly_id) : undefined,
          name: String(it.name ?? ""),
          category: String(it.category ?? ""),
          difficulty: it.difficulty ? String(it.difficulty) : undefined,
          points: typeof it.points === "number" ? it.points : undefined,
          solveCount: typeof it.solve_count === "number" ? it.solve_count : undefined,
          hasContainer: Boolean(it.has_container),
          isSolved: Boolean(it.is_solved),
        });
      }
    }

    const ranked = rankAndFilterStubs(stubs, {
      sort: this.sort,
      minPoints: this.minPoints,
      containerFilter: this.containerFilter,
      excludeCategories: this.excludeCategories,
      skipCodes: this.skipCodes,
    });

    // 按限流友好的低并发（2）补齐详情，超过 20 题时附带轻量节流避免触发 120 reads/min
    const results: Array<Record<string, unknown>> = [];
    const nextOrdered: string[] = [];
    const queue = ranked.slice(0, this.limit);
    for (let i = 0; i < queue.length; i += 2) {
      if (i > 0 && queue.length > 20) await sleep(120);
      const batch = queue.slice(i, i + 2);
      const hydrated = await Promise.all(batch.map((s) => this.hydrateChallenge(s)));
      for (const h of hydrated) {
        if (h) {
          nextOrdered.push(h.uniqueCode);
          results.push(this.toTsecChallengePayload(h));
        }
      }
    }
    this.orderedCodes = nextOrdered;
    this.inventoryLoaded = true;
    this.lastBatchCount = results.length;
    return { status: 200, body: results };
  }

  /** 回收平台上占满 1 槽配额的残留环境 */
  private async reclaimActiveEnvironments(items?: ActiveEnvItem[]): Promise<number> {
    let list = items;
    if (!list || list.length === 0) {
      const me = await this.callCtf2<Record<string, unknown>>("GET", "/agent/me/");
      const quotas = (me.data?.quotas && typeof me.data.quotas === "object"
        ? me.data.quotas
        : {}) as Record<string, unknown>;
      list = Array.isArray(quotas.active_environment_items)
        ? (quotas.active_environment_items as ActiveEnvItem[])
        : [];
    }
    let reclaimed = 0;
    for (const item of list) {
      if (!item.challenge_id) continue;
      if (item.source === "competition" && item.competition_id && item.stage_id) {
        const del = await this.callCtf2(
          "DELETE",
          `/agent/competitions/${encodeURIComponent(item.competition_id)}/stages/${encodeURIComponent(item.stage_id)}/challenges/${encodeURIComponent(item.challenge_id)}/environment/`,
        );
        if (del.ok || del.status === 404) reclaimed++;
      } else if (item.practice_id) {
        const del = await this.callCtf2(
          "DELETE",
          `/practice/${encodeURIComponent(item.practice_id)}/challenges/${encodeURIComponent(item.challenge_id)}/environment/`,
        );
        if (del.ok || del.status === 404) reclaimed++;
      }
    }
    return reclaimed;
  }

  private clearExtendTimer(uniqueCode: string): void {
    const t = this.extendTimers.get(uniqueCode);
    if (t) {
      clearInterval(t);
      this.extendTimers.delete(uniqueCode);
    }
  }

  private startAutoExtendTimer(ch: MappedChallenge): void {
    if (!this.autoExtend || !ch.hasContainer) return;
    this.clearExtendTimer(ch.uniqueCode);
    const timer = setInterval(() => {
      void (async () => {
        const envRes = await this.callCtf2<Record<string, unknown>>("GET", `${this.challengeApiPrefix(ch)}/environment/`);
        if (!envRes.ok || !envRes.data) return;
        const rem = Number(envRes.data.remaining_seconds ?? 9999);
        if (Number.isFinite(rem) && rem > 0 && rem <= EXTEND_THRESHOLD_SEC) {
          await this.callCtf2("POST", `${this.challengeApiPrefix(ch)}/environment/extend/`, {});
        }
      })();
    }, this.extendCheckIntervalMs);
    timer.unref();
    this.extendTimers.set(ch.uniqueCode, timer);
  }

  private async handleStartChallenge(uniqueCode: string): Promise<{ status: number; body: unknown }> {
    const ch = this.challengesByCode.get(uniqueCode);
    if (!ch) {
      return { status: 404, body: { code: "not_found", message: `Unknown challenge code: ${uniqueCode}` } };
    }
    if (!ch.hasContainer) {
      this.markAttempted(uniqueCode);
      // 静态附件题无真实容器，标记 reused=true 让 Fruit 退场时不触发无意义的 closeWithRetry
      return {
        status: 200,
        body: { unique_code: uniqueCode, container_status: "available", container_addr: [], reused: true },
      };
    }

    const prefix = this.challengeApiPrefix(ch);
    let startRes = await this.callCtf2<Record<string, unknown>>("POST", `${prefix}/environment/start/`, {});
    if (!startRes.ok && startRes.code === "agent_environment_limit" && this.autoReclaim) {
      const reclaimed = await this.reclaimActiveEnvironments(startRes.activeEnvItems);
      if (reclaimed > 0) {
        await sleep(1000);
        startRes = await this.callCtf2<Record<string, unknown>>("POST", `${prefix}/environment/start/`, {});
      }
    }
    if (!startRes.ok) {
      const httpStatus = startRes.retryable ? 503 : startRes.status || 500;
      return { status: httpStatus, body: { code: startRes.code, message: startRes.message } };
    }

    let envData = startRes.data ?? {};
    let addrs = normalizeCtf2AccessAddrs(envData);
    const deadline = Date.now() + this.envPollTimeoutMs;

    while (!envData.access_ready || addrs.length === 0) {
      if (envData.lifecycle_failed) {
        return {
          status: 503,
          body: { code: "resource_unavailable", message: "CTF2 environment lifecycle failed" },
        };
      }
      if (Date.now() >= deadline) {
        return {
          status: 503,
          body: { code: "resource_unavailable", message: "CTF2 environment start timed out waiting for access_ready" },
        };
      }
      await sleep(this.envPollIntervalMs);
      const poll = await this.callCtf2<Record<string, unknown>>("GET", `${prefix}/environment/`);
      if (poll.ok && poll.data) {
        envData = poll.data;
        addrs = normalizeCtf2AccessAddrs(envData);
      } else if (!poll.retryable && poll.status >= 400 && poll.status < 500 && poll.code !== "environment_not_running") {
        return { status: poll.status, body: { code: poll.code, message: poll.message } };
      }
    }

    const envId =
      typeof envData.environment_id === "string" && envData.environment_id.trim()
        ? envData.environment_id.trim()
        : undefined;
    ch.activeContainer = { id: envId, addrs };
    this.markAttempted(uniqueCode);
    this.startAutoExtendTimer(ch);
    return {
      status: 200,
      body: {
        unique_code: uniqueCode,
        container_status: "available",
        container_addr: addrs,
        ...(envId ? { container_id: envId } : {}),
        reused: false,
      },
    };
  }

  private async handleCloseChallenge(uniqueCode: string): Promise<{ status: number; body: unknown }> {
    this.clearExtendTimer(uniqueCode);
    const ch = this.challengesByCode.get(uniqueCode);
    if (!ch || !ch.hasContainer) {
      return { status: 200, body: { ok: true } };
    }
    const del = await this.callCtf2("DELETE", `${this.challengeApiPrefix(ch)}/environment/`);
    if (del.ok || del.status === 404 || del.code === "environment_not_found") {
      ch.activeContainer = undefined;
      return { status: 200, body: { ok: true } };
    }
    return { status: del.status || 500, body: { code: del.code, message: del.message } };
  }

  private async postSolvedNoteBestEffort(ch: MappedChallenge): Promise<void> {
    if (!this.logNotes) return;
    const content = redactForPlatformNote(
      `Solved ${ch.name} (${ch.category || "CTF"}) autonomously via Fruit Harness.`,
    );
    await this.callCtf2("POST", "/agent/notes/", {
      challenge_id: ch.challengeId,
      kind: "result",
      content,
    }).catch(() => undefined);
  }

  private async handleSubmitFlag(uniqueCode: string, flag: string): Promise<{ status: number; body: unknown }> {
    const ch = this.challengesByCode.get(uniqueCode);
    if (!ch) {
      return { status: 404, body: { correct: false, message: `Unknown challenge code: ${uniqueCode}` } };
    }

    const prefix = this.challengeApiPrefix(ch);
    const subFlagsToTry: Array<Ctf2SubFlagMeta | null> =
      ch.flagCompletionMode === "all" && ch.subFlags.length > 0
        ? ch.subFlags.filter((sf) => !sf.isSolved)
        : [null];

    if (subFlagsToTry.length === 0) {
      return { status: 409, body: { message: "duplicate: already solved" } };
    }

    let lastMsg = "incorrect flag";
    for (const sf of subFlagsToTry) {
      const payload: Record<string, unknown> = {
        flag,
        confirmation: true,
        ...(sf ? { sub_flag_id: sf.id } : {}),
      };
      const res = await this.callCtf2<Record<string, unknown>>("POST", `${prefix}/submit/`, payload, false);

      if (res.ok && res.data) {
        const accepted = Boolean(res.data.accepted);
        if (accepted) {
          if (sf) sf.isSolved = true;
          const solvedCount =
            typeof res.data.solved_sub_flag_count === "number"
              ? res.data.solved_sub_flag_count
              : sf
                ? ch.subFlags.filter((x) => x.isSolved).length
                : 1;
          ch.solvedSubFlagCount = solvedCount;
          if (res.data.is_solved || !sf || solvedCount >= ch.subFlags.length) {
            ch.isSolved = true;
            void this.postSolvedNoteBestEffort(ch);
          }
          return {
            status: 200,
            body: {
              correct: true,
              duplicate: false,
              correct_flag_count: solvedCount,
              message: `accepted (+${res.data.earned_points ?? res.data.points ?? 0} pts)`,
            },
          };
        }
        lastMsg = `rejected (attempt ${res.data.attempt ?? "?"})`;
        continue;
      }

      if (res.code === "already_solved") {
        ch.isSolved = true;
        return { status: 409, body: { message: "duplicate: already solved" } };
      }

      if (
        res.retryable ||
        res.code === "rate_limited" ||
        res.code === "rate_limit_exceeded" ||
        res.code === "submission_cooldown" ||
        res.status === 429 ||
        res.status >= 500
      ) {
        // 明确返回 429/503，让 Fruit TSecClient 标记 transient_error 而不是永久写入 rejected
        return {
          status: res.status === 429 || res.code === "submission_cooldown" ? 429 : 503,
          body: { code: res.code, message: res.message },
        };
      }

      lastMsg = res.message || res.code || "submit failed";
      if (res.code === "max_attempts_reached" || res.code === "challenge_closed" || res.code === "competition_ended") {
        break;
      }
    }

    return { status: 200, body: { correct: false, duplicate: false, message: lastMsg } };
  }

  private async handleAttachmentDownload(
    uniqueCode: string,
    fileId: string,
    res: http.ServerResponse,
  ): Promise<void> {
    const ch = this.challengesByCode.get(uniqueCode);
    if (!ch) {
      res.writeHead(404);
      res.end("Challenge not found");
      return;
    }

    // 每次请求向 CTF² 申请新鲜 5 分钟签名 URL，避免缓存过期；若签名接口不可用再回退题目详情直链
    let signedUrl: string | undefined;
    const urlRes = await this.callCtf2<Record<string, unknown>>("GET", this.attachmentApiPath(ch, fileId));
    if (urlRes.ok && urlRes.data && typeof urlRes.data.url === "string") {
      signedUrl = urlRes.data.url;
    } else {
      signedUrl = ch.files.find((f) => f.id === fileId)?.directUrl;
    }

    if (!signedUrl) {
      res.writeHead(502);
      res.end("Failed to resolve CTF2 attachment URL");
      return;
    }

    try {
      const dl = await fetch(signedUrl, { redirect: "follow", signal: AbortSignal.timeout(30_000) });
      if (!dl.ok) {
        res.writeHead(dl.status);
        res.end("Upstream attachment download failed");
        return;
      }
      const buf = Buffer.from(await dl.arrayBuffer());
      if (buf.byteLength > MAX_ATTACHMENT_BYTES) {
        res.writeHead(413);
        res.end("Attachment too large");
        return;
      }
      res.writeHead(200, {
        "Content-Type": dl.headers.get("content-type") || "application/octet-stream",
        "Content-Length": String(buf.byteLength),
      });
      res.end(buf);
    } catch {
      res.writeHead(502);
      res.end("Attachment fetch error");
    }
  }

  private verifyBridgeAuth(req: http.IncomingMessage): boolean {
    const auth = req.headers.authorization ?? "";
    const rawToken =
      String(req.headers["benchmark_token"] ?? "").trim() ||
      (auth.startsWith("Bearer ") ? auth.slice(7).trim() : "") ||
      String(req.headers["x-api-token"] ?? "").trim();
    if (!rawToken || rawToken.length !== this.bridgeToken.length) return false;
    return crypto.timingSafeEqual(Buffer.from(rawToken), Buffer.from(this.bridgeToken));
  }

  private async readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += b.byteLength;
      if (total > 256 * 1024) throw new Error("Payload too large");
      chunks.push(b);
    }
    const text = Buffer.concat(chunks).toString("utf-8").trim();
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  }

  async start(): Promise<number> {
    if (this.server) return this.port;

    this.server = http.createServer((req, res) => {
      void this.routeRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.requestedPort, "127.0.0.1", () => {
        this.server!.unref();
        this.port = (this.server!.address() as AddressInfo).port;
        resolve();
      });
    });
    return this.port;
  }

  async stop(): Promise<void> {
    for (const code of Array.from(this.extendTimers.keys())) {
      this.clearExtendTimer(code);
    }
    const srv = this.server;
    this.server = null;
    this.port = 0;
    if (!srv) return;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private async routeRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const u = new URL(req.url ?? "/", `http://127.0.0.1:${this.port || 80}`);
    const pathname = u.pathname;
    const method = (req.method ?? "GET").toUpperCase();

    // 附件下载代理（由随机 nonce 鉴权，供 Fruit preflight 抓取且不暴露 CTF2_AGENT_TOKEN）
    const attMatch = /^\/attachment\/([^/]+)\/([^/]+)\/([^/]+)\/[^/]+$/.exec(pathname);
    if (method === "GET" && attMatch) {
      const nonce = attMatch[1];
      if (
        nonce.length !== this.attachNonce.length ||
        !crypto.timingSafeEqual(Buffer.from(nonce), Buffer.from(this.attachNonce))
      ) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      await this.handleAttachmentDownload(decodeURIComponent(attMatch[2]), decodeURIComponent(attMatch[3]), res);
      return;
    }

    if (!this.verifyBridgeAuth(req)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "Unauthorized bridge token" }));
      return;
    }

    try {
      let out: { status: number; body: unknown } = { status: 404, body: { message: "Not found" } };
      if (method === "GET" && pathname === "/openapi/v1/challenges") {
        out = await this.handleListChallenges();
      } else if (method === "POST" && pathname === "/openapi/v1/challenges/start") {
        const code = u.searchParams.get("unique_code") ?? "";
        out = await this.handleStartChallenge(code);
      } else if (method === "POST" && pathname === "/openapi/v1/challenges/close") {
        const code = u.searchParams.get("unique_code") ?? "";
        out = await this.handleCloseChallenge(code);
      } else if (method === "POST" && pathname === "/openapi/v1/challenges/submit") {
        const body = await this.readJsonBody(req);
        out = await this.handleSubmitFlag(String(body.unique_code ?? ""), String(body.flag ?? ""));
      } else if (method === "GET" && pathname === "/openapi/v1/challenges/hint") {
        out = { status: 404, body: { message: "Hints disabled" } };
      }

      res.writeHead(out.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(out.body));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: err instanceof Error ? err.message : String(err) }));
    }
  }
}

function parseBridgeCli(argv: string[]): {
  runMode: boolean;
  bridgeOpts: Partial<Ctf2BridgeOptions>;
  fruitArgs: string[];
  exitCodeOnEmpty?: number;
  help: boolean;
} {
  const sepIdx = argv.indexOf("--");
  const ownArgs = sepIdx === -1 ? argv : argv.slice(0, sepIdx);
  const fruitArgs = sepIdx === -1 ? [] : argv.slice(sepIdx + 1);

  let runMode = false;
  let help = false;
  let exitCodeOnEmpty: number | undefined;
  const bridgeOpts: Partial<Ctf2BridgeOptions> = {};

  for (let i = 0; i < ownArgs.length; i++) {
    const a = ownArgs[i];
    if (a === "-h" || a === "--help") help = true;
    else if (a === "--run") runMode = true;
    else if (a === "--port" && ownArgs[i + 1]) bridgeOpts.port = Number(ownArgs[++i]);
    else if (a === "--base-url" && ownArgs[i + 1]) bridgeOpts.ctf2BaseUrl = ownArgs[++i];
    else if (a === "--source" && ownArgs[i + 1]) bridgeOpts.source = ownArgs[++i] as Ctf2SourceFilter;
    else if (a === "--ground" && ownArgs[i + 1]) bridgeOpts.groundId = ownArgs[++i];
    else if (a === "--competition" && ownArgs[i + 1]) bridgeOpts.competitionId = ownArgs[++i];
    else if (a === "--stage" && ownArgs[i + 1]) bridgeOpts.stageId = ownArgs[++i];
    else if (a === "--category" && ownArgs[i + 1]) bridgeOpts.category = ownArgs[++i];
    else if (a === "--exclude-category" && ownArgs[i + 1]) {
      const items = ownArgs[++i].split(",").map((s) => s.trim()).filter(Boolean);
      bridgeOpts.excludeCategories = [...(bridgeOpts.excludeCategories ?? []), ...items];
    }
    else if (a === "--difficulty" && ownArgs[i + 1]) bridgeOpts.difficulty = ownArgs[++i];
    else if (a === "--limit" && ownArgs[i + 1]) bridgeOpts.limit = Number(ownArgs[++i]);
    else if (a === "--sort" && ownArgs[i + 1]) bridgeOpts.sort = ownArgs[++i] as Ctf2SortMode;
    else if (a === "--min-points" && ownArgs[i + 1]) bridgeOpts.minPoints = Number(ownArgs[++i]);
    else if (a === "--static-only") bridgeOpts.containerFilter = "static";
    else if (a === "--container-only") bridgeOpts.containerFilter = "container";
    else if (a === "--skip-file" && ownArgs[i + 1]) bridgeOpts.skipFile = ownArgs[++i];
    else if (a === "--exit-code-on-empty" && ownArgs[i + 1]) exitCodeOnEmpty = Number(ownArgs[++i]);
    else if (a === "--no-auto-extend") bridgeOpts.autoExtend = false;
    else if (a === "--no-auto-reclaim") bridgeOpts.autoReclaim = false;
    else if (a === "--no-notes") bridgeOpts.logNotes = false;
  }

  return { runMode, bridgeOpts, fruitArgs, exitCodeOnEmpty, help };
}

function printBridgeHelp(): void {
  console.log(`
CTF² (DASCTF Agent Arena) -> Fruit Thin Adapter Bridge

Required env:
  CTF2_AGENT_TOKEN          Agent PAT from CTF² console (never passed to Fruit/Workers)

Usage (One-shot wrapper — recommended):
  CTF2_AGENT_TOKEN="..." npx tsx scripts/ctf2_bridge.ts --run [bridge-opts] -- [fruit-cli-opts]

Usage (Standalone HTTP bridge server):
  CTF2_AGENT_TOKEN="..." npx tsx scripts/ctf2_bridge.ts --port 3920 [bridge-opts]

Bridge Options:
  --source <all|practice|competition>  Challenge source for next-challenges (default: all)
  --ground <uuid>                      Target a specific practice ground UUID (auto-paginates)
  --competition <uuid>                 Target a specific Agent competition UUID
  --stage <uuid>                       Optional competition stage UUID
  --category <name>                    Filter category (e.g. WEB, PWN, REVERSE, CRYPTO, MISC)
  --exclude-category <a,b>             Exclude categories (comma-separated, e.g. PWN or PWN,BLOCKCHAIN)
  --difficulty <level>                 Filter difficulty (e.g. Easy, Medium, Hard)
  --limit <N>                          Max challenges per batch (default: 20, max: 250)
  --sort <default|points>              Sort candidates (points = points DESC, Easy->Hard, solves DESC)
  --min-points <N>                     Only include challenges with points >= N
  --static-only                        Only include attachment-only challenges (has_container=false)
  --container-only                     Only include dynamic container challenges (has_container=true)
  --skip-file <path>                   Exclude codes listed in file & append newly attempted codes
  --exit-code-on-empty <N>             Exit with code N when the filtered batch has 0 challenges
  --no-auto-extend                     Disable automatic environment extension
  --no-auto-reclaim                    Disable automatic reclaim on agent_environment_limit
  --no-notes                           Disable automatic redacted solve note posting
`);
}

async function main(): Promise<void> {
  const { runMode, bridgeOpts, fruitArgs, exitCodeOnEmpty, help } = parseBridgeCli(process.argv.slice(2));
  if (help) {
    printBridgeHelp();
    return;
  }

  const ctf2Token = (process.env.CTF2_AGENT_TOKEN ?? "").trim();
  if (!ctf2Token) {
    console.error("Error: Missing CTF2_AGENT_TOKEN environment variable.");
    process.exit(1);
  }

  const bridge = new Ctf2Bridge({
    ...bridgeOpts,
    ctf2Token,
    ctf2BaseUrl: bridgeOpts.ctf2BaseUrl || process.env.CTF2_BASE_URL || DEFAULT_CTF2_BASE_URL,
    port: runMode ? 0 : (bridgeOpts.port ?? 3920),
  });

  const port = await bridge.start();
  if (!runMode) {
    console.log(`[ctf2-bridge] Listening on http://127.0.0.1:${port}`);
    console.log(`[ctf2-bridge] Point Fruit to: BENCHMARK_BASE_URL=http://127.0.0.1:${port} BENCHMARK_TOKEN=<bridge-token>`);
    // 保持常驻直到收到终止信号
    await new Promise<void>((resolve) => {
      const shutdown = () => {
        void bridge.stop().finally(() => resolve());
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
    return;
  }

  // 一键托管模式：强制剥离 CTF2_AGENT_TOKEN，仅向 Fruit 子进程传递临时回环桥接地址与令牌；默认单槽遵守 CTF² max_environments=1
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv.CTF2_AGENT_TOKEN;
  childEnv.BENCHMARK_BASE_URL = bridge.getBaseUrl();
  childEnv.BENCHMARK_TOKEN = bridge.getBridgeToken();

  const hasConcurrencyFlag = fruitArgs.some((a) => a === "--max-concurrency" || a.startsWith("--max-concurrency="));
  const finalFruitArgs = [
    "--import",
    "tsx",
    path.join(REPO_ROOT, "src/runners/cli.ts"),
    ...(hasConcurrencyFlag ? [] : ["--max-concurrency", "1"]),
    ...fruitArgs,
  ];

  console.log(`[ctf2-bridge] Local adapter ready at ${bridge.getBaseUrl()} (CTF2_AGENT_TOKEN isolated in bridge)`);
  const child = spawn(process.execPath, finalFruitArgs, {
    cwd: REPO_ROOT,
    env: childEnv,
    stdio: "inherit",
  });

  const forwardSignal = (sig: NodeJS.Signals) => {
    if (!child.killed) child.kill(sig);
  };
  process.on("SIGINT", forwardSignal);
  process.on("SIGTERM", forwardSignal);

  const exitCode = await new Promise<number>((resolve) => {
    child.once("exit", (code) => resolve(code ?? 1));
    child.once("error", () => resolve(1));
  });

  process.off("SIGINT", forwardSignal);
  process.off("SIGTERM", forwardSignal);
  const batchCount = bridge.getLastBatchCount();
  await bridge.stop();
  if (exitCode === 0 && batchCount === 0 && exitCodeOnEmpty !== undefined) {
    process.exit(exitCodeOnEmpty);
  }
  process.exit(exitCode);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
