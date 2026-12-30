import { isToolCallEventType, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { MilestoneAsset } from "../kernel/types.js";
import { callInternal, extractTextContent, loadWorkerConfig } from "./common.js";

// 直接用正则表达“合法 Flag body”：可见字符且排除空白、控制字符、反斜杠、引号、嵌套花括号与 U+FFFD 乱码；
// 允许复合 CTF 赛事前缀（cratectf{...}/dasctf{...}/CTF2{...}/bctf2026{...}），同时严格锁死左边界拒绝 notflag{...}/\flag{...}。
const WIDE_FLAG_RE =
  /(?<![A-Za-z0-9_\\-])(?:(?:[A-Za-z0-9][A-Za-z0-9_-]{0,20})?ctf(?:[0-9]{1,4})?|(?:flag|tsec|pace|xbow)(?:[0-9]{1,4})?)\{[^\x00-\x20"'\\{}\x7f-\x9f\uFFFD]{4,128}\}/gi;
// 清理 Python repr() / JSON 字符串中紧邻 Flag 前缀的字面转义（如 `\nCTF2{...}`、`\rflag{...}`、`\x00CTF2{...}`），
// 仅在后随完整 Flag 关键词前缀时剥离转义字符，避免误伤 `\flag{...}`（应被左边界拒绝）
const LEADING_ESCAPE_BEFORE_FLAG_RE =
  /\\(?:[nrt0]|x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4})(?=(?:(?:[A-Za-z0-9][A-Za-z0-9_-]{0,20})?ctf(?:[0-9]{1,4})?|(?:flag|tsec|pace|xbow)(?:[0-9]{1,4})?)\{)/gi;
const REPEATED_CHAR_RE = /(.)\1{2,}/;
const REPEATED_BODY_RE = /^(.)\1{3,}$/;
// 仅过滤纯语法占位符（xxxx / ... / 纯重复字符），不做英文语义词表拦截
const SYNTAX_PLACEHOLDER_RE = /x{4,}|\.{3,}|…+/i;
const HEX_LIKE_BODY_RE = /^[0-9a-f-]{12,64}$/i;
// 识别通过 bash 重定向/heredoc 写本地文件或测试样本的命令（要求重定向符两侧空白且排除 `2>&1` / `=>` / HTML 标签）
const BASH_FILE_WRITE_RE = /(?:^|[\s;|&])(?:cat\s+<<|tee\s)|\s>>?\s+[^&\s]/;
// Base64 / Hex 嗅探同样锁死左边界并允许捕获前置 3 字节倍数前缀，避免把 dasctf{...} 的 Base64/Hex 截断成 ctf{...}
const B64_CANDIDATE_RE =
  /(?<![A-Za-z0-9+/])(?:[A-Za-z0-9+/]{4}){0,8}(?:ZmxhZ3|RkxBR3|dHNlY3|VFNFQ3|Y3Rme[yz0123]|Q1RGe[yz0123])[A-Za-z0-9+/=]{6,220}/g;
const HEX_CANDIDATE_RE =
  /(?<![0-9a-fA-F])(?:[0-9a-fA-F]{2}){0,16}(?:666c61677b|464c41477b|6374667b|4354467b)[0-9a-fA-F]{8,256}/g;
// 先做一次无分配的线性前缀探测（native regex search），没有候选前缀时跳过昂贵的全局匹配与解码
const B64_PREFIX_TEST = /ZmxhZ3|RkxBR3|dHNlY3|VFNFQ3|Y3Rme[yz0123]|Q1RGe[yz0123]/;
const HEX_PREFIX_TEST = /666c61677b|464c41477b|6374667b|4354467b/;
// 所有 Base64/Hex 前缀的首字符并集：输出里连这些字符都没有时，可直接跳过两条全局扫描
const ENCODED_START_CHAR_RE = /[ZRdVYQ64]/;
// 无自定义模式时，明文 Flag 必有 `}`，编码 Flag 必有 Z/R/d/V/Y/Q/6/4 之一；单次扫描即可排除绝大多数大输出
const POTENTIAL_FLAG_CHAR_RE = /[}ZRdVYQ64]/;
const MAX_DECODE_CACHE_ENTRIES = 2048;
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

const decodeCaches = {
  b64: new Map<string, readonly string[]>(),
  hex: new Map<string, readonly string[]>(),
};

function isSyntaxPlaceholderFlag(flag: string): boolean {
  const open = flag.indexOf("{");
  const body = open >= 0 && flag.endsWith("}") ? flag.slice(open + 1, -1) : flag;
  return SYNTAX_PLACEHOLDER_RE.test(body) || REPEATED_BODY_RE.test(body);
}

function scanWideFlags(s: string, sink: Set<string>): void {
  // 零分配快速排除：缺少任一花括号时不可能出现明文 Flag，直接跳过大文本回溯
  if (s.indexOf("{") === -1 || s.indexOf("}") === -1) return;
  const cleaned = s.indexOf("\\") !== -1 ? s.replace(LEADING_ESCAPE_BEFORE_FLAG_RE, " ") : s;
  WIDE_FLAG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = WIDE_FLAG_RE.exec(cleaned)) !== null) {
    if (!isSyntaxPlaceholderFlag(m[0])) sink.add(m[0]);
  }
}

function scanDecoded(text: string, kind: "b64" | "hex", sink: Set<string>): void {
  const re = kind === "b64" ? B64_CANDIDATE_RE : HEX_CANDIDATE_RE;
  const cache = decodeCaches[kind];
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    let token = m[0];
    if (kind === "hex" && token.length % 2 !== 0) token = token.slice(0, -1);
    let flags = cache.get(token);
    if (!flags) {
      const decoded = Buffer.from(token, kind === "b64" ? "base64" : "hex").toString("utf-8");
      const tmp = new Set<string>();
      scanWideFlags(decoded, tmp);
      flags = Array.from(tmp);
      if (cache.size >= MAX_DECODE_CACHE_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(token, flags);
    }
    for (const flag of flags) sink.add(flag);
  }
}

/** 显式提交只做结构校验：可见 ASCII、无转义噪点、花括号闭合；不做语义诱饵审查 */
export function isStructurallyValidFlag(flag: string): boolean {
  if (!flag || flag.length > 300) return false;
  let depth = 0;
  for (let i = 0; i < flag.length; i++) {
    const code = flag.charCodeAt(i);
    if (code < 0x21 || code > 0x7e || code === 0x5c) return false;
    if (flag[i] === "{") depth += 1;
    else if (flag[i] === "}") {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

/** 被动自动提交前的轻量置信度排序：高熵/Hex/UUID 排前，短英文与语法占位符排后 */
export function rankFlagCandidates(candidates: readonly string[]): string[] {
  return candidates
    .map((flag, index) => {
      const open = flag.indexOf("{");
      const body = open >= 0 && flag.endsWith("}") ? flag.slice(open + 1, -1) : flag;
      let score = 0;
      if (body.length >= 16 && body.length <= 64) score += 2;
      else if (body.length >= 8) score += 1;
      const distinct = new Set<number>();
      for (let i = 0; i < body.length; i++) distinct.add(body.charCodeAt(i));
      if (distinct.size >= 8 && distinct.size / body.length >= 0.5) score += 2;
      else if (distinct.size >= 5) score += 1;
      if (HEX_LIKE_BODY_RE.test(body) && distinct.size >= 5) score += 2;
      if (SYNTAX_PLACEHOLDER_RE.test(body) || REPEATED_BODY_RE.test(body)) score -= 4;
      if (REPEATED_CHAR_RE.test(body)) score -= 2;
      return { flag, index, score };
    })
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.flag);
}

function scanLiteralFlags(text: string, customPattern: string | undefined, found: Set<string>): void {
  scanWideFlags(text, found);
  if (!customPattern) return;
  try {
    const cleaned = text.indexOf("\\") !== -1 ? text.replace(LEADING_ESCAPE_BEFORE_FLAG_RE, " ") : text;
    const re = new RegExp(customPattern, "gi");
    for (const m of cleaned.matchAll(re)) {
      if (isSyntaxPlaceholderFlag(m[0])) continue;
      // 自定义模式同样过滤转义噪点与控制/乱码字符，但不强制要求 {...} 结构
      let safe = true;
      for (let i = 0; i < m[0].length; i++) {
        const code = m[0].charCodeAt(i);
        if (code <= 0x20 || code === 0x5c || (code >= 0x7f && code <= 0x9f) || code === 0xfffd) {
          safe = false;
          break;
        }
      }
      if (safe) found.add(m[0]);
    }
  } catch {
    // Ignore invalid custom regex
  }
}

/** 仅提取命令/参数中字面出现的 Flag（不做 Base64/Hex 解码），用于来源归属剔除自身回显 */
function extractLiteralInputFlags(text: string, customPattern?: string): string[] {
  if (!text) return [];
  const found = new Set<string>();
  scanLiteralFlags(text, customPattern, found);
  return Array.from(found);
}

export function extractFlagsFromText(text: string, customPattern?: string): string[] {
  const found = new Set<string>();
  if (!text) return [];
  if (!customPattern && !POTENTIAL_FLAG_CHAR_RE.test(text)) return [];

  scanLiteralFlags(text, customPattern, found);

  // 预探测 Base64/Hex 前缀；先按首字符集合零分配排除，存在才进入全局匹配与解码，重复 token 走有界缓存避免重复 Buffer 分配
  if (!ENCODED_START_CHAR_RE.test(text)) return Array.from(found);
  if (B64_PREFIX_TEST.test(text)) scanDecoded(text, "b64", found);
  if (HEX_PREFIX_TEST.test(text)) scanDecoded(text, "hex", found);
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
  const inputFlagsByCallId = new Map<string, Set<string>>();
  const rejectedFlags = new Set<string>();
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
      if (!isStructurallyValidFlag(flag)) {
        return {
          content: [{ type: "text" as const, text: `[FLAG REJECTED - INVALID FORMAT] ${flag} contains control/escaped bytes or unbalanced braces; no platform verdict requested.` }],
          details: { accepted: false, duplicate: false, previouslyRejected: false, transientError: false, completed: false },
        };
      }
      if (rejectedFlags.has(flag)) {
        return {
          content: [
            {
              type: "text" as const,
              text: `[FLAG REJECTED] ${flag} was ALREADY rejected by the platform verifier in this session. Do NOT treat it as accepted—keep searching for the real target flag.`,
            },
          ],
          details: { accepted: false, duplicate: false, previouslyRejected: true, transientError: false, completed: false },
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
        rejectedFlags.add(flag);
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
      rejectedFlags.add(flag);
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
    const callId = String((event as { toolCallId?: unknown }).toolCallId ?? "");
    const inputText = JSON.stringify((event as { input?: unknown }).input ?? "");
    const inputFlags = extractLiteralInputFlags(inputText, cfg.flagPattern);
    if (callId && inputFlags.length > 0) {
      inputFlagsByCallId.set(callId, new Set(inputFlags));
      if (inputFlagsByCallId.size > 64) {
        const oldest = inputFlagsByCallId.keys().next().value;
        if (oldest) inputFlagsByCallId.delete(oldest);
      }
    }
    if (isToolCallEventType("bash", event)) {
      const cmd = String(event.input.command ?? "");
      lastBashCommand = cmd;
      // 仅当 bash 命令含文件写入/重定向（如 `echo 'xxx{...}' > /tmp/flag` 或 heredoc 造测试样本）时，
      // 才将命令正文里自写的字面量 Flag 记入 selfWrittenFlags，避免误伤普通 stdout 探测/解码输出。
      if (BASH_FILE_WRITE_RE.test(cmd)) {
        for (const f of inputFlags) selfWrittenFlags.add(f);
      }
      if (callId) {
        bashCommandsByCallId.set(callId, cmd);
        if (bashCommandsByCallId.size > 64) {
          const oldest = bashCommandsByCallId.keys().next().value;
          if (oldest) bashCommandsByCallId.delete(oldest);
        }
      }
    } else if (isToolCallEventType("write", event)) {
      for (const f of inputFlags) selfWrittenFlags.add(f);
      const p = String(event.input.path ?? "");
      if (/(?:exploit|poc|pwn|solve).*\.(?:py|sh|js|ts|c|go)$/i.test(p)) {
        void callInternal(cfg, "/internal/asset", "POST", { kind: "poc", path: p });
      }
    } else if (isToolCallEventType("edit", event)) {
      for (const f of inputFlags) selfWrittenFlags.add(f);
    }
  });

  const handleOutput = async (toolName: string, text: string, toolCallId?: string): Promise<string | null> => {
    if (!cfg || !text) return null;
    const inputFlags = toolCallId ? inputFlagsByCallId.get(toolCallId) : undefined;
    if (toolCallId) inputFlagsByCallId.delete(toolCallId);
    const isOwnInput = (f: string): boolean => Boolean(inputFlags?.has(f)) || selfWrittenFlags.has(f);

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
          .map((t) => t.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split("/")[0].split(":")[0])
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

    const candidates = extractFlagsFromText(text, cfg.flagPattern).filter((f) => !isOwnInput(f));
    if (candidates.length === 0) return null;

    if (consecutiveRejections >= 2) {
      const unseen = candidates.filter((f) => !submittedFlags.has(f));
      if (unseen.length > 0) {
        const echoed = rankFlagCandidates(unseen).slice(0, 5).join(", ");
        return `[FLAG CANDIDATE] Passive auto-submit is paused after rejected guesses; verify context yourself and call submit_flag(flag) directly if confirmed: ${echoed}`;
      }
      return null;
    }

    const notices: string[] = [];
    const orderedCandidates = rankFlagCandidates(candidates);

    for (const flag of orderedCandidates) {
      if (submittedFlags.has(flag) || isOwnInput(flag)) continue;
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
        // 单题全部 Flag 已被平台确认后立即停止本轮其余候选，避免把同一输出中的二进制解码噪点再次提交成“答题失败”
        if (res.completed) break;
      } else if (res.previouslyRejected) {
        rejectedFlags.add(flag);
        // 已被其他 Worker/前序轮次验证为拒收的诱饵，L0 本地去重未再打平台，既不伪报 duplicate 也不误扣当前 Worker 熔断计数
        continue;
      } else if (res.duplicate) {
        notices.push(`[FLAG DUPLICATE] ${flag}`);
      } else {
        consecutiveRejections += 1;
        rejectedFlags.add(flag);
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
