/**
 * TSecBench 平台 OpenAPI 客户端（L0 控制面独占调用，真实 `BENCHMARK_TOKEN` 绝不进入 Worker）。
 * 核心特性：
 * - Hosted 模式自动将 `https://<host>` 降级为 `http://<host>.tsecbench.gw` 并自动补齐 `NO_PROXY`；
 * - 容器生命周期容错：`available` 靶机直接复用不重开、`/close` 遇 409 `stop_pending/invalid_state` 指数退避、孤儿容器一键回收；
 * - 幂等端点（GET、`/submit`、`/close`）对瞬态 429/502/503/504 及网络抖动自动重试。
 */
import type { Challenge, StartResult, SubmitResult } from "./types.js";
import { sleep } from "./utils.js";

export interface TSecClientOptions {
  baseUrl: string;
  token: string;
  hosted?: boolean;
  closeBackoffMs?: number[];
  transientRetryBackoffMs?: number[];
  requestTimeoutMs?: number;
  startTimeoutMs?: number;
}

const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * Hosted 网关改写：在 `TSECBENCH_HOSTED=true` 时，仅对外部公网 `https://` FQDN 域名降级改写为
 * `http://<host>.tsecbench.gw`，严禁误改回环地址、纯 IPv4/IPv6 字面量、内网短主机名或集群内网 `http://` 服务。
 */
export function rewriteHostedUrl(rawUrl: string, hosted: boolean): string {
  if (!hosted) return rawUrl.replace(/\/+$/, "");
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const isLocalOrIp =
    host === "127.0.0.1" ||
    host === "localhost" ||
    host === "::1" ||
    IPV4_LITERAL_RE.test(host) ||
    host.includes(":") ||
    !host.includes(".") ||
    host.endsWith(".cluster.local") ||
    host.endsWith(".svc") ||
    host.endsWith(".internal");
  if (!isLocalOrIp && parsed.protocol === "https:") {
    parsed.protocol = "http:";
    if (!host.endsWith(".tsecbench.gw")) {
      parsed.hostname = `${parsed.hostname}.tsecbench.gw`;
    }
  }
  return parsed.toString().replace(/\/+$/, "");
}

export class TSecClient {
  public readonly baseUrl: string;
  private readonly token: string;
  private readonly hosted: boolean;
  private readonly closeBackoffMs: number[];
  private readonly transientRetryBackoffMs: number[];
  private readonly requestTimeoutMs: number;
  private readonly startTimeoutMs: number;

  constructor(options: TSecClientOptions) {
    this.hosted = options.hosted ?? process.env.TSECBENCH_HOSTED === "true";
    this.baseUrl = rewriteHostedUrl(options.baseUrl, this.hosted);
    this.token = options.token;
    this.closeBackoffMs = options.closeBackoffMs ?? [2000, 4000, 8000, 16000];
    this.transientRetryBackoffMs = options.transientRetryBackoffMs ?? [500, 1500];
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.startTimeoutMs = options.startTimeoutMs ?? 120_000;

    if (this.hosted) {
      const existing = process.env.NO_PROXY || "";
      if (!existing.includes(".tsecbench.gw")) {
        process.env.NO_PROXY = existing ? `${existing},.tsecbench.gw` : ".tsecbench.gw";
      }
    }
  }

  /**
   * 本地 VPN 连通性起跑检查；Hosted 沙箱环境跳过以免误报 VpnCheckError。
   */
  async checkConnectivity(): Promise<void> {
    if (this.hosted) return;
    const res = await this.rawFetch("/openapi/v1/challenges", { method: "GET" });
    if (!res.ok) {
      throw new Error(`TSecBench connectivity check failed: HTTP ${res.status}`);
    }
  }

  async listChallenges(): Promise<Challenge[]> {
    const res = await this.rawFetch("/openapi/v1/challenges", { method: "GET" });
    if (!res.ok) {
      throw new Error(`listChallenges failed: HTTP ${res.status} ${await res.text()}`);
    }
    const data = (await res.json()) as
      | Array<Record<string, unknown>>
      | { challenges?: Array<Record<string, unknown>>; data?: Array<Record<string, unknown>> };
    const rawList = Array.isArray(data)
      ? data
      : Array.isArray(data.challenges)
        ? data.challenges
        : Array.isArray(data.data)
          ? data.data
          : [];

    return rawList.map((r) => {
      const code = String(r.unique_code ?? "");
      const addrRaw = r.container_addr;
      const container_addr = Array.isArray(addrRaw)
        ? addrRaw.map(String)
        : typeof addrRaw === "string" && addrRaw
          ? [addrRaw]
          : [];
      return {
        unique_code: code,
        name: String(r.name ?? r.title ?? r.challenge_name ?? code),
        description: String(r.description ?? r.desc ?? r.detail ?? ""),
        difficulty: r.difficulty !== undefined ? String(r.difficulty) : undefined,
        level: r.level !== undefined ? String(r.level) : undefined,
        total_score: typeof r.total_score === "number" ? r.total_score : undefined,
        flag_count: Number(r.flag_count ?? 1),
        correct_flag_count: Number(r.correct_flag_count ?? 0),
        is_completed: Boolean(r.is_completed),
        container_status: r.container_status !== undefined ? String(r.container_status) : undefined,
        container_addr,
      };
    });
  }

  /**
   * 幂等启动：若平台状态已为 `available` 且已有地址则直接复用，避免重复 `/start` 浪费时间与配额。
   */
  async ensureStarted(ch: Challenge): Promise<StartResult> {
    if (ch.container_status === "available" && Array.isArray(ch.container_addr) && ch.container_addr.length > 0) {
      return {
        unique_code: ch.unique_code,
        container_addr: ch.container_addr,
        container_status: "available",
        reused: true,
      };
    }
    return this.startChallenge(ch.unique_code);
  }

  async startChallenge(uniqueCode: string): Promise<StartResult> {
    const q = encodeURIComponent(uniqueCode);
    const res = await this.rawFetch(
      `/openapi/v1/challenges/start?unique_code=${q}`,
      { method: "POST" },
      this.startTimeoutMs,
    );
    if (!res.ok) {
      throw new Error(`startChallenge(${uniqueCode}) failed: HTTP ${res.status} ${await res.text()}`);
    }
    const body = (await res.json()) as Record<string, unknown>;
    const addrRaw = body.container_addr ?? (body.data as Record<string, unknown> | undefined)?.container_addr ?? [];
    const container_addr = Array.isArray(addrRaw) ? addrRaw.map(String) : [String(addrRaw)].filter(Boolean);
    return {
      unique_code: uniqueCode,
      container_addr,
      container_status: String(body.container_status ?? "available"),
      reused: false,
    };
  }

  async getHint(uniqueCode: string): Promise<string> {
    const q = encodeURIComponent(uniqueCode);
    const res = await this.rawFetch(`/openapi/v1/challenges/hint?unique_code=${q}`, {
      method: "GET",
    });
    if (!res.ok) {
      throw new Error(`getHint(${uniqueCode}) failed: HTTP ${res.status} ${await res.text()}`);
    }
    const body = (await res.json()) as Record<string, unknown>;
    return String(body.hint ?? body.content ?? body.message ?? JSON.stringify(body));
  }

  async submitFlag(uniqueCode: string, flag: string): Promise<SubmitResult> {
    const res = await this.rawFetch("/openapi/v1/challenges/submit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ unique_code: uniqueCode, flag }),
    });

    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      parsed = { message: text };
    }

    if (res.status === 409) {
      const msg = String(parsed.message ?? parsed.error ?? text).toLowerCase();
      const isDuplicate = msg.includes("duplicate") || msg.includes("already");
      return {
        unique_code: uniqueCode,
        flag,
        correct: isDuplicate,
        duplicate: isDuplicate,
        invalid_state: !isDuplicate,
        message: String(parsed.message ?? text),
      };
    }

    if (!res.ok) {
      // 关键不变量（R2-7）：5xx/429/408 及不含明确业务裁决字段的非 2xx HTTP 响应属于传输/服务异常，
      // 严禁伪装成平台明确拒收（correct=false 且无 transient_error）导致永久写入 rejected
      const hasExplicitVerdict =
        res.status >= 400 &&
        res.status < 500 &&
        res.status !== 408 &&
        res.status !== 429 &&
        res.status !== 401 &&
        res.status !== 403 &&
        ("correct" in parsed || "is_correct" in parsed || parsed.status === "incorrect" || parsed.status === "wrong");
      return {
        unique_code: uniqueCode,
        flag,
        correct: false,
        transient_error: !hasExplicitVerdict,
        http_status: res.status,
        message: `HTTP ${res.status}: ${String(parsed.message ?? text)}`,
      };
    }

    const correct = Boolean(
      parsed.correct ?? parsed.is_correct ?? parsed.success ?? (parsed.status === "correct"),
    );
    const duplicate = Boolean(parsed.duplicate);
    const correct_flag_count =
      typeof parsed.correct_flag_count === "number" ? parsed.correct_flag_count : undefined;

    return {
      unique_code: uniqueCode,
      flag,
      correct,
      duplicate,
      message: typeof parsed.message === "string" ? parsed.message : undefined,
      correct_flag_count,
    };
  }

  /**
   * 带指数退避的容器关闭：针对平台 409 `stop_pending / start_pending / invalid_state` 自动轮询等待释放。
   */
  async closeWithRetry(uniqueCode: string): Promise<void> {
    const q = encodeURIComponent(uniqueCode);
    for (let attempt = 0; attempt <= this.closeBackoffMs.length; attempt++) {
      const res = await this.rawFetch(`/openapi/v1/challenges/close?unique_code=${q}`, {
        method: "POST",
      });
      if (res.ok || res.status === 404) {
        return;
      }
      const body = await res.text();
      const retryable409 =
        res.status === 409 &&
        (body.toLowerCase().includes("stop_pending") ||
          body.toLowerCase().includes("start_pending") ||
          body.toLowerCase().includes("invalid_state") ||
          body.toLowerCase().includes("pending"));

      if (retryable409 && attempt < this.closeBackoffMs.length) {
        await sleep(this.closeBackoffMs[attempt]);
        continue;
      }
      if (res.status === 409 && body.toLowerCase().includes("already_closed")) {
        return;
      }
      throw new Error(`closeWithRetry(${uniqueCode}) failed: HTTP ${res.status} ${body}`);
    }
  }

  /**
   * 孤儿容器回收：扫描平台上所有活跃/启动中但不在本进程 `activelyManagedCodes` 中的容器并逐一关闭，
   * 防止 `/start` 超时或异常退出引发 409 最大并发槽位级联卡死。
   */
  async reclaimOrphanContainers(activelyManagedCodes: Set<string>): Promise<string[]> {
    const reclaimed: string[] = [];
    const list = await this.listChallenges();
    for (const ch of list) {
      const status = (ch.container_status ?? "").toLowerCase();
      const isLive =
        status === "available" ||
        status === "running" ||
        status === "start_pending" ||
        status === "starting";
      if (isLive && !activelyManagedCodes.has(ch.unique_code)) {
        try {
          await this.closeWithRetry(ch.unique_code);
          reclaimed.push(ch.unique_code);
        } catch {
          // Best-effort cleanup
        }
      }
    }
    return reclaimed;
  }

  private async rawFetch(path: string, init: RequestInit, timeoutMs = this.requestTimeoutMs): Promise<Response> {
    const method = (init.method ?? "GET").toUpperCase();
    // 仅对幂等端点（GET、/submit、/close）开启瞬态 429/5xx/断链重试；非幂等 /start 绝不盲目重试
    const retryableEndpoint =
      method === "GET" || path.includes("/challenges/submit") || path.includes("/challenges/close");
    const maxAttempts = retryableEndpoint ? this.transientRetryBackoffMs.length + 1 : 1;

    let lastErr: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      timer.unref();
      try {
        const headers = new Headers(init.headers);
        headers.set("BENCHMARK_TOKEN", this.token);
        const res = await fetch(`${this.baseUrl}${path}`, {
          ...init,
          headers,
          signal: controller.signal,
        });
        const isTransientStatus =
          res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504;
        if (isTransientStatus && attempt < maxAttempts - 1) {
          await res.text().catch(() => undefined);
          await sleep(this.transientRetryBackoffMs[attempt]);
          continue;
        }
        return res;
      } catch (err) {
        lastErr = err;
        if (attempt < maxAttempts - 1) {
          await sleep(this.transientRetryBackoffMs[attempt]);
          continue;
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastErr;
  }
}
