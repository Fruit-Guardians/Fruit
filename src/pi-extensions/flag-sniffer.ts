import { isToolCallEventType, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { MilestoneAsset } from "../kernel/types.js";
import { callInternal, extractTextContent, loadWorkerConfig } from "./common.js";

const WIDE_FLAG_RE = /(?:flag|tsec|ctf|pace|xbow)\{[^}\s\x00-\x1f]{4,128}\}/gi;
const FAKE_FLAG_RE = /\{(?:test|example|placeholder|dummy|fake|your[_-]?flag|xxx+|\.\.\.)\}/i;
const B64_CANDIDATE_RE = /(?:ZmxhZ3|RkxBR3|dHNlY3|VFNFQ3|Y3Rmew|Q1RGew)[A-Za-z0-9+/=]{6,220}/g;
const HEX_CANDIDATE_RE = /(?:666c61677b|464c41477b)[0-9a-fA-F]{8,256}/g;
// 仅被动嗅探默认路由网关以自动加入反作弊禁区；不再对终端输出做无差别私网 IP 正则抓取（避免把扫描超时/本机 ps 噪点灌入 internal_hosts）
const DEFAULT_ROUTE_GW_RE =
  /\bdefault\s+via\s+((?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}))\b/g;

const RCE_UID_RE = /\buid=\d+\([^)\s]+\)\s+gid=\d+\([^)\s]+\)/;
const PASSWD_LEAK_RE = /\broot:[^:\n]*:0:0:/;
const PRIVKEY_LEAK_RE = /-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----/;
const FLAG_LISTING_RE = /[drwx-]{10}\s+\d+[\s\S]{0,120}\bflag(?:\.txt)?\b/i;
const HTTP_OK_REDIR_RE = /HTTP\/\d(?:\.\d)?\s+(?:200|302)\b/i;
const HTTP_ANY_STATUS_RE = /HTTP\/\d(?:\.\d)?\s+(\d{3})\b/i;
const SET_COOKIE_RE = /^set-cookie:\s*([a-zA-Z0-9_.-]+)=[^\s;]{4,}/gim;
const URL_IN_CMD_RE = /https?:\/\/[^\s"'<>`\\]+/gi;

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

export function extractMilestonesFromText(
  text: string,
): Array<{ kind: MilestoneAsset["kind"]; summary: string }> {
  if (!text) return [];
  const out: Array<{ kind: MilestoneAsset["kind"]; summary: string }> = [];

  const uidMatch = RCE_UID_RE.exec(text);
  if (uidMatch) {
    out.push({ kind: "rce_or_shell", summary: uidMatch[0].slice(0, 80) });
  }

  if (PASSWD_LEAK_RE.test(text)) {
    out.push({ kind: "file_leak", summary: "/etc/passwd read confirmed" });
  } else if (PRIVKEY_LEAK_RE.test(text)) {
    out.push({ kind: "file_leak", summary: "private key material read" });
  }

  const flagFileMatch = FLAG_LISTING_RE.exec(text);
  if (flagFileMatch) {
    out.push({
      kind: "flag_file",
      summary: flagFileMatch[0].replace(/\s+/g, " ").trim().slice(0, 90),
    });
  }

  if (HTTP_OK_REDIR_RE.test(text)) {
    for (const m of text.matchAll(SET_COOKIE_RE)) {
      const cookieName = m[1];
      if (cookieName) {
        out.push({ kind: "auth_session", summary: `Set-Cookie ${cookieName}` });
        break;
      }
    }
  }

  return out;
}

export function extractFlagsFromText(text: string, customPattern?: string): string[] {
  const found = new Set<string>();

  const scan = (s: string) => {
    for (const m of s.matchAll(WIDE_FLAG_RE)) {
      if (!FAKE_FLAG_RE.test(m[0])) found.add(m[0]);
    }
    if (customPattern) {
      try {
        const re = new RegExp(customPattern, "gi");
        for (const m of s.matchAll(re)) {
          if (!FAKE_FLAG_RE.test(m[0])) found.add(m[0]);
        }
      } catch {
        // Ignore invalid custom regex
      }
    }
  };

  scan(text);

  // Zero-cost Base64 decode sniffing
  for (const m of text.matchAll(B64_CANDIDATE_RE)) {
    try {
      const decoded = Buffer.from(m[0], "base64").toString("utf-8");
      scan(decoded);
    } catch {
      // Ignore malformed base64
    }
  }

  // Zero-cost Hex decode sniffing
  for (const m of text.matchAll(HEX_CANDIDATE_RE)) {
    try {
      const hex = m[0].length % 2 === 0 ? m[0] : m[0].slice(0, -1);
      const decoded = Buffer.from(hex, "hex").toString("utf-8");
      scan(decoded);
    } catch {
      // Ignore malformed hex
    }
  }

  return Array.from(found);
}

/**
 * Pi 1.11.0 透明扩展（执行链第 1 环，必须在任何截断或标签包裹之前运行，参见 `docs/postmortems/001`）：
 * - 记录 Worker 经 `write`/`edit` 自写文本中的 Flag 样本（`selfWrittenFlags`），防止 PoC 测试脚本触发误提交；
 * - 扫描全量原始 `tool_result` 与错误输出中的明文 / Base64 / Hex 编码 Flag，自动经 `POST /internal/flag` 交由 L0 去重提测（连续拒收 2 次后熔断暂停盲交）；
 * - 被动嗅探内网私有 IP、PoC 脚本路径、实时突破里程碑（RCE/文件泄露/Cookie/Flag 文件）与 HTTP 观测，经 `POST /internal/asset` 上报 L0。
 */
export default function flagSniffer(pi: ExtensionAPI): void {
  const cfg = loadWorkerConfig();
  const selfWrittenFlags = new Set<string>();
  const submittedFlags = new Set<string>();
  const reportedIps = new Set<string>();
  const reportedMilestones = new Set<string>();
  const reportedHttpObs = new Set<string>();
  const bashCommandsByCallId = new Map<string, string>();
  let lastBashCommand = "";
  let consecutiveRejections = 0;

  // 显式 Flag 提交工具（主通道）：由 Agent 自主判断并提交，直连 L0 平台权威验收，永不受被动正则嗅探熔断影响
  pi.registerTool({
    name: "submit_flag",
    label: "Submit Flag",
    description:
      "Submit a verified target flag directly to the platform verifier and get an authoritative receipt (ACCEPTED / DUPLICATE / REJECTED). Always call this when you obtain or decode a real flag.",
    parameters: Type.Object({
      flag: Type.String({ description: "The exact candidate flag string to verify and submit." }),
    }),
    async execute(_toolCallId, rawParams) {
      const flag = String((rawParams as { flag?: unknown }).flag ?? "").trim();
      if (!flag) {
        return {
          content: [{ type: "text" as const, text: "[FLAG REJECTED] Empty flag string." }],
          details: { accepted: false, duplicate: false, previouslyRejected: false, transientError: false, completed: false },
        };
      }
      if (!cfg) {
        return {
          content: [{ type: "text" as const, text: "[FLAG ERROR] Worker control config unavailable." }],
          details: { accepted: false, duplicate: false, previouslyRejected: false, transientError: false, completed: false },
        };
      }
      submittedFlags.add(flag);
      const res = await callInternal<{
        accepted: boolean;
        duplicate?: boolean;
        previouslyRejected?: boolean;
        transientError?: boolean;
        completed?: boolean;
      }>(
        cfg,
        "/internal/flag",
        "POST",
        { flag, source: "agent:submit_flag" },
      );
      if (!res || res.transientError) {
        submittedFlags.delete(flag);
        return {
          content: [
            {
              type: "text" as const,
              text: `[FLAG ERROR] Verifier request failed transiently for ${flag} (no platform verdict received). Retry submit_flag.`,
            },
          ],
          details: { accepted: false, duplicate: false, previouslyRejected: false, transientError: true, completed: false },
        };
      }
      if (res.accepted) {
        consecutiveRejections = 0;
        const doneNote = res.completed ? " All required flags captured!" : "";
        return {
          content: [{ type: "text", text: `[FLAG ACCEPTED] ${flag}.${doneNote}` }],
          details: { accepted: true, duplicate: false, previouslyRejected: false, transientError: false, completed: Boolean(res.completed) },
        };
      }
      if (res.previouslyRejected) {
        // 明确告知该字符串此前已被平台拒收，严禁误报成 duplicate("already accepted") 诱使 Agent/Lead 提前弃权
        return {
          content: [
            {
              type: "text",
              text: `[FLAG REJECTED] ${flag} was ALREADY rejected by the platform verifier earlier (decoy/invalid). Do NOT treat it as accepted—keep searching for the real target flag.`,
            },
          ],
          details: { accepted: false, duplicate: false, previouslyRejected: true, transientError: false, completed: Boolean(res.completed) },
        };
      }
      if (res.duplicate) {
        return {
          content: [{ type: "text", text: `[FLAG DUPLICATE] ${flag} was already accepted earlier.` }],
          details: { accepted: false, duplicate: true, previouslyRejected: false, transientError: false, completed: Boolean(res.completed) },
        };
      }
      return {
        content: [
          {
            type: "text",
            text: `[FLAG REJECTED] ${flag} was rejected by the platform verifier. Confirm it is the real target flag (not a template/decoy).`,
          },
        ],
        details: { accepted: false, duplicate: false, previouslyRejected: false, transientError: false, completed: false },
      };
    },
  });

  pi.on("tool_call", (event) => {
    if (!cfg) return;
    if (isToolCallEventType("bash", event)) {
      const cmd = String(event.input.command ?? "");
      lastBashCommand = cmd;
      const callId = String((event as { toolCallId?: unknown }).toolCallId ?? "");
      if (callId) {
        bashCommandsByCallId.set(callId, cmd);
        if (bashCommandsByCallId.size > 64) {
          const oldest = bashCommandsByCallId.keys().next().value;
          if (oldest) bashCommandsByCallId.delete(oldest);
        }
      }
    } else if (isToolCallEventType("write", event)) {
      const content = String(event.input.content ?? "");
      for (const f of extractFlagsFromText(content, cfg.flagPattern)) {
        selfWrittenFlags.add(f);
      }
      const p = String(event.input.path ?? "");
      if (/(?:exploit|poc|pwn|solve).*\.(?:py|sh|js|ts|c|go)$/i.test(p)) {
        void callInternal(cfg, "/internal/asset", "POST", { kind: "poc", path: p });
      }
    } else if (isToolCallEventType("edit", event)) {
      const text = JSON.stringify(event.input);
      for (const f of extractFlagsFromText(text, cfg.flagPattern)) {
        selfWrittenFlags.add(f);
      }
    }
  });

  const handleOutput = async (toolName: string, text: string, toolCallId?: string): Promise<string | null> => {
    if (!cfg || !text) return null;

    // 仅将明确观测到的默认路由网关上报给 L0 纳入 forbidden_hosts；真实存活内网主机由 Conclude 带端口/服务证据提纯入库
    for (const m of text.matchAll(DEFAULT_ROUTE_GW_RE)) {
      const gwIp = m[1];
      if (gwIp && !reportedIps.has(gwIp)) {
        reportedIps.add(gwIp);
        void callInternal(cfg, "/internal/asset", "POST", {
          kind: "internal_host",
          ip: gwIp,
          source: `default via ${gwIp}`,
        });
      }
    }

    // Passive live milestone sniffing (RCE, file leak, flag file listing, auth session)
    if (toolName === "bash" || toolName === "pty") {
      const matchedCmd =
        toolName === "bash"
          ? (toolCallId && bashCommandsByCallId.has(toolCallId)
              ? bashCommandsByCallId.get(toolCallId)!
              : lastBashCommand)
          : "";
      if (toolCallId) bashCommandsByCallId.delete(toolCallId);
      const cmdForPrimitive = matchedCmd.trim().slice(0, 260);
      for (const ms of extractMilestonesFromText(text)) {
        const key = `${ms.kind}:${ms.summary}`;
        if (!reportedMilestones.has(key)) {
          reportedMilestones.add(key);
          void callInternal(cfg, "/internal/asset", "POST", {
            kind: "milestone",
            milestoneKind: ms.kind,
            summary: ms.summary,
            source: `sniffer:${toolName}`,
            ...(cmdForPrimitive ? { command: cmdForPrimitive } : {}),
          });
        }
      }

      if (toolName === "bash" && matchedCmd && reportedHttpObs.size < 40) {
        const allowedTargetHosts = (cfg.allowedTargets ?? [])
          .map((t) => t.replace(/^https?:\/\//i, "").split("/")[0].split(":")[0])
          .filter(Boolean);
        for (const obs of extractHttpObservations(matchedCmd, text, allowedTargetHosts)) {
          const obsKey = `${obs.method}:${obs.path}:${obs.vulnClass ?? ""}:${obs.status ?? ""}`;
          if (reportedHttpObs.has(obsKey)) continue;
          reportedHttpObs.add(obsKey);
          void callInternal(cfg, "/internal/asset", "POST", {
            kind: "http_obs",
            host: obs.host,
            method: obs.method,
            path: obs.path,
            status: obs.status,
            bodyLen: obs.bodyLen,
            vulnClass: obs.vulnClass,
            source: `sniffer:${toolName}`,
          });
        }
      }
    }

    // 被动正则嗅探仅作用于动态命令执行输出（bash/pty），禁止对 read/grep 等静态源码读取自动盲交，
    // 彻底杜绝源码中的示例/诱饵假 Flag 触发熔断；静态文件中发现的真 Flag 由 Agent 自行调用 submit_flag 提交。
    if (toolName !== "bash" && toolName !== "pty") {
      return null;
    }

    const candidates = extractFlagsFromText(text, cfg.flagPattern);
    if (candidates.length === 0) return null;

    if (consecutiveRejections >= 2) {
      const unseen = candidates.filter((f) => !submittedFlags.has(f) && !selfWrittenFlags.has(f));
      if (unseen.length > 0) {
        return `[FLAG CANDIDATE] Potential flag string observed while passive auto-submit is paused; verify it and call submit_flag(flag) directly.`;
      }
      return null;
    }

    const notices: string[] = [];

    for (const flag of candidates) {
      if (submittedFlags.has(flag) || selfWrittenFlags.has(flag)) continue;
      submittedFlags.add(flag);

      const res = await callInternal<{
        accepted: boolean;
        duplicate?: boolean;
        previouslyRejected?: boolean;
        transientError?: boolean;
        completed?: boolean;
      }>(
        cfg,
        "/internal/flag",
        "POST",
        { flag, source: `sniffer:${toolName}` },
      );

      if (!res || res.transientError) {
        // 通信异常不代表平台拒收：撤回本地已提交缓存并放过熔断计数，允许后续重试
        submittedFlags.delete(flag);
        continue;
      }
      if (res.accepted) {
        consecutiveRejections = 0;
        notices.push(`[FLAG ACCEPTED] ${flag}`);
      } else if (res.previouslyRejected) {
        // 已被其他 Worker/前序轮次验证为拒收的诱饵，L0 本地去重未再打平台，既不伪报 duplicate 也不误扣当前 Worker 熔断计数
        continue;
      } else if (res.duplicate) {
        notices.push(`[FLAG DUPLICATE] ${flag}`);
      } else {
        consecutiveRejections += 1;
        if (consecutiveRejections >= 2) {
          // 纯旁路告警：通知 L0 记录被动嗅探熔断事件（不影响 Agent 显式调用 submit_flag）
          void callInternal(cfg, "/internal/asset", "POST", {
            kind: "telemetry_guard",
            guard: "flag_circuit_open",
            source: `sniffer:${toolName}`,
          });
          notices.push(
            `[FLAG SNIFFER PAUSED] Passive auto-submit paused after 2 rejected candidates; verify flags and call submit_flag(flag) directly.`,
          );
          break;
        }
      }
    }

    return notices.length > 0 ? notices.join("\n") : null;
  };

  pi.on("tool_result", async (event) => {
    const text = extractTextContent(event.content);
    const callId = String((event as { toolCallId?: unknown }).toolCallId ?? "");
    const notice = await handleOutput(event.toolName, text, callId || undefined);
    if (!notice) return;
    return {
      content: [{ type: "text" as const, text: `${text}\n\n${notice}` }],
    };
  });

  pi.on("tool_execution_end", async (event) => {
    if (!event.isError) return;
    const text = extractTextContent((event.result as { content?: unknown } | undefined)?.content);
    const callId = String((event as { toolCallId?: unknown }).toolCallId ?? "");
    await handleOutput(event.toolName, text, callId || undefined);
  });
}
