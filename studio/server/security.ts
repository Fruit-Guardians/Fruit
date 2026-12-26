/**
 * Fruit Studio L2 受管进程控制面安全守卫（纯函数模块，零外部依赖）：
 * 1. 监听地址底线（Fail-Closed）：默认仅允许回环地址（127.0.0.1 / localhost / ::1）；
 *    禁止无鉴权绑定 0.0.0.0 或局域网/公网地址（必须同时显式配置 STUDIO_ALLOW_REMOTE=true 与强 STUDIO_AUTH_TOKEN）。
 * 2. L2 写接口防 CSRF / DNS Rebinding：校验 Host、Origin、Sec-Fetch-Site 及可选 Bearer 令牌。
 */
import crypto from "node:crypto";

function normalizeHost(raw: string): string {
  return raw.trim().replace(/^\[|\]$/g, "").toLowerCase();
}

export function isLoopbackAddress(host: string): boolean {
  const h = normalizeHost(host);
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

function extractHostnameFromHostHeader(hostHeader: string): string {
  const trimmed = hostHeader.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end > 1 ? trimmed.slice(1, end).toLowerCase() : "";
  }
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx !== -1 && trimmed.indexOf(":") === colonIdx) {
    return trimmed.slice(0, colonIdx).toLowerCase();
  }
  return trimmed.toLowerCase();
}

/**
 * 启动前校验 Studio 绑定地址：非回环监听默认拒绝（Fail-Closed），防止无鉴权暴露进程启动器。
 */
export function assertSafeStudioBindHost(
  host: string,
  env: { allowRemote?: string; authToken?: string } = {},
): void {
  if (isLoopbackAddress(host)) return;
  const allowRemote = (env.allowRemote ?? "").trim().toLowerCase() === "true";
  const token = (env.authToken ?? "").trim();
  if (!allowRemote || token.length < 16) {
    throw new Error(
      `Refusing to bind Fruit Studio on non-loopback host "${host}" without STUDIO_ALLOW_REMOTE=true and a >=16-char STUDIO_AUTH_TOKEN.`,
    );
  }
}

export interface ControlRequestVerdict {
  allowed: boolean;
  status?: 401 | 403;
  reason?: string;
}

function timingSafeEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf-8");
  const bb = Buffer.from(b, "utf-8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/**
 * 校验 L2 受管进程写操作请求（POST /api/launcher/*）：
 * - 本地回环模式下：强制 Host 必须是回环主机（防 DNS Rebinding），Origin（若有）必须是回环来源，拒绝 Sec-Fetch-Site=cross-site；
 * - 配置 authToken 时：强制校验 Bearer 令牌（恒定时间比对）。
 */
export function validateLauncherControlRequest(
  headers: Record<string, string | string[] | undefined>,
  opts: { bindHost: string; authToken?: string },
): ControlRequestVerdict {
  const getHeader = (name: string): string => {
    const v = headers[name] ?? headers[name.toLowerCase()];
    return Array.isArray(v) ? (v[0] ?? "") : (v ?? "");
  };

  const token = (opts.authToken ?? "").trim();
  if (token) {
    const auth = getHeader("authorization").trim();
    const expected = `Bearer ${token}`;
    if (!auth || !timingSafeEquals(auth, expected)) {
      return { allowed: false, status: 401, reason: "Missing or invalid Studio launcher Bearer token" };
    }
  }

  const fetchSite = getHeader("sec-fetch-site").trim().toLowerCase();
  if (fetchSite === "cross-site") {
    return { allowed: false, status: 403, reason: "Cross-site launcher control request blocked" };
  }

  const localOnly = isLoopbackAddress(opts.bindHost);
  const hostHeader = getHeader("host");
  const reqHostname = extractHostnameFromHostHeader(hostHeader);

  if (localOnly && hostHeader && !isLoopbackAddress(reqHostname)) {
    return {
      allowed: false,
      status: 403,
      reason: `Non-loopback Host header "${reqHostname}" blocked on local launcher endpoint`,
    };
  }

  const originHeader = getHeader("origin").trim();
  if (originHeader) {
    let originHost = "";
    try {
      originHost = normalizeHost(new URL(originHeader).hostname);
    } catch {
      return { allowed: false, status: 403, reason: "Malformed Origin header on launcher control request" };
    }
    if (localOnly && !isLoopbackAddress(originHost)) {
      return {
        allowed: false,
        status: 403,
        reason: `Cross-origin launcher request from "${originHost}" blocked`,
      };
    }
    if (!localOnly && reqHostname && originHost !== reqHostname) {
      return {
        allowed: false,
        status: 403,
        reason: `Origin "${originHost}" does not match Host "${reqHostname}"`,
      };
    }
  }

  return { allowed: true };
}

/**
 * 校验 Studio 只读数据面请求（GET /api/*，含运行日志、报告、源码/Artifact 预览与 SSE）：
 * - 本地回环模式下：强制 Host 为回环地址（防止 DNS Rebinding 窃取敏感评估数据）；
 * - 显式配置 authToken 时：强制校验 Bearer 令牌（SSE 流与报告下载兼容 `?token=` 查询参数）。
 */
export function validateStudioDataRequest(
  headers: Record<string, string | string[] | undefined>,
  queryToken: string | null,
  opts: { bindHost: string; authToken?: string; allowQueryToken?: boolean },
): ControlRequestVerdict {
  const getHeader = (name: string): string => {
    const v = headers[name] ?? headers[name.toLowerCase()];
    return Array.isArray(v) ? (v[0] ?? "") : (v ?? "");
  };

  const localOnly = isLoopbackAddress(opts.bindHost);
  const hostHeader = getHeader("host");
  const reqHostname = extractHostnameFromHostHeader(hostHeader);
  if (localOnly && hostHeader && !isLoopbackAddress(reqHostname)) {
    return {
      allowed: false,
      status: 403,
      reason: `Non-loopback Host header "${reqHostname}" blocked on local Studio API`,
    };
  }

  const token = (opts.authToken ?? "").trim();
  if (token) {
    const auth = getHeader("authorization").trim();
    const expected = `Bearer ${token}`;
    const headerOk = Boolean(auth) && timingSafeEquals(auth, expected);
    const queryOk = Boolean(opts.allowQueryToken && queryToken) && timingSafeEquals(queryToken!.trim(), token);
    if (!headerOk && !queryOk) {
      return { allowed: false, status: 401, reason: "Missing or invalid Studio API Bearer token" };
    }
  }

  return { allowed: true };
}
