/**
 * 通用被动安全传感器（单一事实源，供 `flag-sniffer.ts` 与 `finding-recorder.ts` 共用，零 Flag 耦合）：
 * 1. 默认路由网关嗅探（`default via <ip>` -> 上报 L0 自动加入反作弊禁区）；
 * 2. HTTP 攻击面与尝试台账（`extractHttpObservations` -> 零 Worker 记账沉淀已测端点/状态码/漏洞类别）；
 * 3. 本地 PoC/Exploit 脚本写入自动索引（`recordPoc`）。
 */
import type { WorkerConfigFile } from "../kernel/types.js";
import { callInternal } from "./common.js";

const DEFAULT_ROUTE_GW_RE =
  /\bdefault\s+via\s+((?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}))\b/g;

const HTTP_ANY_STATUS_RE = /HTTP\/\d(?:\.\d)?\s+(\d{3})\b/i;
const URL_IN_CMD_RE = /https?:\/\/[^\s"'<>`\\]+/gi;
const POC_SCRIPT_PATH_RE = /(?:exploit|poc|pwn|solve).*\.(?:py|sh|js|ts|c|go)$/i;

export interface PassiveHttpObservation {
  host?: string;
  method: string;
  path: string;
  status?: number;
  bodyLen: number;
  vulnClass?: string;
}

/** 判定 URL 主机名是否属于非目标外部公网域名（保留 IP、单标签内网服务名、私网后缀与显式授权目标） */
export function isOffScopePublicEndpointHost(hostname: string, allowedTargetHosts?: string[]): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || !h.includes(".")) return false;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h) || h.includes(":")) return false;
  if (/\.(?:local|internal|lan|corp|test|home|arpa|svc|cluster)$/i.test(h)) return false;
  if (allowedTargetHosts?.some((t) => t.toLowerCase() === h)) return false;
  return true;
}

function inferVulnClass(command: string, method: string): string | undefined {
  const c = command.toLowerCase();
  if (/(?:union\s+select|or\s+1=1|sleep\(|benchmark\(|sqlmap|'--|%27)/i.test(c)) return "sqli";
  if (/(?:<script|onerror=|onload=|javascript:|alert\(|<svg)/i.test(c)) return "xss";
  if (/(?:\{\{.*\}\}|\$\{.*\}|<%.*%>|__class__|__mro__)/i.test(c)) return "ssti";
  if (/(?:\.\.\/|%2e%2e|\/etc\/passwd|php:\/\/filter)/i.test(c)) return "lfi";
  if (/(?:169\.254\.169\.254|gopher:\/\/|file:\/\/|dict:\/\/|http:\/\/127\.0\.0\.1)/i.test(c)) return "ssrf";
  if (/(?:;\s*(?:id|whoami|cat|ls)|\$\((?:id|cat|ls)|`(?:id|cat|ls)`|\|\s*(?:id|cat))/i.test(c)) return "cmdi";
  if (/(?:alg["']?\s*[:=]\s*["']?none|jwt|bearer\s+eyj)/i.test(c)) return "jwt";
  if (method === "OPTIONS" || method === "PUT" || method === "DELETE" || method === "PATCH" || method === "HEAD") {
    return "verb_tamper";
  }
  if (/(?:login|auth|signin|register|token|session|password)/i.test(c)) return "auth";
  return undefined;
}

/**
 * 从 bash 命令与响应文本中被动提取 HTTP 端点与尝试台账（零 Worker 记账成本），
 * 供 L0 汇总成攻击面与已测向量清单，避免后续波次重复无效试探。
 */
export function extractHttpObservations(
  command: string,
  output: string,
  allowedTargetHosts?: string[],
): PassiveHttpObservation[] {
  if (!command) return [];
  const urls = Array.from(command.matchAll(URL_IN_CMD_RE)).map((m) => m[0]);
  if (urls.length === 0) return [];

  const explicitMethod = /(?:-X|--request)\s+([A-Z]+)/i.exec(command)?.[1]?.toUpperCase();
  const hasData = /\s(?:-d|--data|--data-raw|--data-binary|--data-urlencode|-F|--form)\b/.test(command);
  const method = explicitMethod || (hasData ? "POST" : "GET");
  const statusMatch = HTTP_ANY_STATUS_RE.exec(output);
  const status = statusMatch ? Number(statusMatch[1]) : undefined;
  const vulnClass = inferVulnClass(command, method);
  const bodyLen = Buffer.byteLength(output, "utf-8");

  const seen = new Set<string>();
  const out: PassiveHttpObservation[] = [];
  for (const rawUrl of urls.slice(0, 4)) {
    try {
      const u = new URL(rawUrl.replace(/[),;]+$/, ""));
      if (u.hostname === "127.0.0.1" || u.hostname === "localhost") continue;
      if (isOffScopePublicEndpointHost(u.hostname, allowedTargetHosts)) continue;
      const p = (u.pathname || "/") + (u.search ? `?${Array.from(u.searchParams.keys()).slice(0, 6).join("&")}` : "");
      const key = `${method}:${p}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ host: u.hostname, method, path: p.slice(0, 140), status, bodyLen, vulnClass });
    } catch {
      // Ignore malformed URLs
    }
  }
  return out;
}

export function isPocScriptPath(filePath: string): boolean {
  return POC_SCRIPT_PATH_RE.test(filePath);
}

/** 通用被动传感器状态机（同时服务 Benchmark 与 Mission 模式，确保两种模式拥有同等基础设施可观测性） */
export class PassiveSensorTracker {
  private readonly reportedGateways = new Set<string>();
  private readonly reportedHttpObs = new Set<string>();
  private readonly bashCommandsByCallId = new Map<string, string>();
  private lastBashCommand = "";

  recordBashCall(command: string, toolCallId?: string): void {
    this.lastBashCommand = command;
    if (toolCallId) {
      this.bashCommandsByCallId.set(toolCallId, command);
      if (this.bashCommandsByCallId.size > 64) {
        const oldest = this.bashCommandsByCallId.keys().next().value;
        if (oldest) this.bashCommandsByCallId.delete(oldest);
      }
    }
  }

  recordWritePath(cfg: WorkerConfigFile, filePath: string): void {
    if (isPocScriptPath(filePath)) {
      void callInternal(cfg, "/internal/asset", "POST", { kind: "poc", path: filePath });
    }
  }

  async observeOutput(cfg: WorkerConfigFile, toolName: string, text: string, toolCallId?: string): Promise<void> {
    if (!text) return;
    const pending: Promise<unknown>[] = [];

    // 被动嗅探默认路由网关并上报给 L0 纳入反作弊禁区
    for (const m of text.matchAll(DEFAULT_ROUTE_GW_RE)) {
      const gwIp = m[1];
      if (gwIp && !this.reportedGateways.has(gwIp)) {
        this.reportedGateways.add(gwIp);
        pending.push(
          callInternal(cfg, "/internal/asset", "POST", {
            kind: "internal_host",
            ip: gwIp,
            source: `default via ${gwIp}`,
          }),
        );
      }
    }

    if (toolName === "bash") {
      const matchedCmd =
        toolCallId && this.bashCommandsByCallId.has(toolCallId)
          ? this.bashCommandsByCallId.get(toolCallId)!
          : this.lastBashCommand;
      if (toolCallId) this.bashCommandsByCallId.delete(toolCallId);

      if (matchedCmd && this.reportedHttpObs.size < 40) {
        const allowedTargetHosts = [
          ...(cfg.allowedTargets ?? []),
          ...(cfg.allowedHosts ?? []),
        ]
          .map((t) => t.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split("/")[0].split(":")[0])
          .filter(Boolean);
        for (const obs of extractHttpObservations(matchedCmd, text, allowedTargetHosts)) {
          const obsKey = `${obs.method}:${obs.path}:${obs.vulnClass ?? ""}:${obs.status ?? ""}`;
          if (this.reportedHttpObs.has(obsKey)) continue;
          this.reportedHttpObs.add(obsKey);
          pending.push(
            callInternal(cfg, "/internal/asset", "POST", {
              kind: "http_obs",
              host: obs.host,
              method: obs.method,
              path: obs.path,
              status: obs.status,
              bodyLen: obs.bodyLen,
              vulnClass: obs.vulnClass,
              source: `sniffer:${toolName}`,
            }),
          );
        }
      }
    }

    if (pending.length > 0) {
      await Promise.all(pending);
    }
  }
}
