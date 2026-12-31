import { isToolCallEventType, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { MilestoneAsset } from "../kernel/types.js";
import { appendTextToContent, callInternal, extractTextContent, loadWorkerConfig } from "./common.js";

// 统一 Flag 前缀文法（单一事实源，供明文扫描与前置转义清理共享）：
// - 支持复合 CTF 赛事前缀（cratectf{...}、dasctf{...}、CTF2{...}、bctf2026{...}）与标准前缀（flag/tsec/pace/xbow）；
// - 严格锁死左词边界，拒绝 notflag{...} 与转义前缀 \flag{...}；
// - Body 仅接受可见非控制字符，排除空白、引号、反斜杠、嵌套花括号与 U+FFFD 乱码，同时兼容合法 UTF-8 字符（如 åäö）。
const FLAG_PREFIX_SRC =
  "(?:(?:[A-Za-z0-9][A-Za-z0-9_-]{0,20})?ctf(?:[0-9]{1,4})?|(?:flag|tsec|pace|xbow)(?:[0-9]{1,4})?)";
const WIDE_FLAG_RE = new RegExp(
  `(?<![A-Za-z0-9_\\\\-])${FLAG_PREFIX_SRC}\\{[^\\x00-\\x20"'\\\\{}\\x7f-\\x9f\\uFFFD]{4,128}\\}`,
  "gi",
);
// 仅在紧邻合法 Flag 前缀前清理字面转义（\n/\r/\t/\0/\xNN/\uNNNN），不破坏 \flag{...} 或 \tsec{...} 的左边界拒绝语义
const LEADING_ESCAPE_BEFORE_FLAG_RE = new RegExp(
  `\\\\(?:[nrt0]|x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4})(?=${FLAG_PREFIX_SRC}\\{)`,
  "gi",
);
const URL_ENCODED_FLAG_TOKEN_RE = /[^\s"'<>`\\]*%7[bB][^\s"'<>`\\]{4,384}%7[dD]/g;
const URL_ENCODED_BRACES_TEST = /%7[bB].*%7[dD]/s;

const REPEATED_CHAR_RE = /(.)\1{2,}/;
const REPEATED_BODY_RE = /^(.)\1{3,}$/;
// 仅过滤纯语法占位符（xxxx / ... / 纯重复字符），不做英文语义词表拦截，避免误杀含 test/fake 等词根的真实 Flag
const SYNTAX_PLACEHOLDER_RE = /x{4,}|\.{3,}|…+/i;
const HEX_LIKE_BODY_RE = /^[0-9a-f-]{12,64}$/i;
// 识别通过 bash 重定向/heredoc/Python 写本地文件或自测样本的命令（排除 2>&1 / => / HTML 标签）
const BASH_FILE_WRITE_RE =
  /(?:^|[\s;|&])(?:cat\s+<<|tee\s)|(?<![0-9=])\s>>?\s*[^\s&>|;]|open\([^)]*,\s*['"][wa]|\.write\(/;

// Base64（含 URL-safe `-`/`_`）与 Hex 编码嗅探：
// - Base64 覆盖 flag{/FLAG{/tsec{/TSEC{/ctf{/CTF{/ctf2{/CTF2{ 的 0-offset，以及 flag{ 的 1/2-offset（ZsYWd7 / mbGFne）；
// - Hex 大小写不敏感覆盖 flag{/tsec{/ctf{/ctf2{/pace{/xbow{，并允许前置 0..16 字节赛事前缀，杜绝腰斩复合前缀。
const B64_CANDIDATE_RE =
  /(?<![A-Za-z0-9+/_-])(?:[A-Za-z0-9+/_-]{4}){0,8}(?:ZmxhZ3|RkxBR3|dHNlY3|VFNFQ3|Y3Rme[yz0123]|Q1RGe[yz0123]|Y3RmMn|Q1RGMn|[A-Za-z0-9+/_-]{2}ZsYWd7|[A-Za-z0-9+/_-]{3}mbGFne)[A-Za-z0-9+/_=-]{4,220}/g;
const HEX_CANDIDATE_RE =
  /(?<![0-9a-fA-F])(?:[0-9a-fA-F]{2}){0,16}(?:666c6167|464c4147|74736563|54534543|637466(?:32)?|435446(?:32)?|70616365|50414345|78626f77|58424f57)7b[0-9a-fA-F]{8,256}/gi;
// 无分配线性前缀预探测：不命中任何前缀时直接跳过昂贵的全局匹配与解码
const B64_PREFIX_TEST = /ZmxhZ3|RkxBR3|dHNlY3|VFNFQ3|Y3Rme[yz0123]|Q1RGe[yz0123]|Y3RmMn|Q1RGMn|ZsYWd7|mbGFne/;
const HEX_PREFIX_TEST =
  /(?:666c6167|464c4147|74736563|54534543|637466(?:32)?|435446(?:32)?|70616365|50414345|78626f77|58424f57)7b/i;
const ENCODED_START_CHAR_RE = /[ZRdVYQm4567]/;
// 明文含 `}`、URL 编码含 `%`、Base64/Hex 含前缀首字符集合；单次扫描快速排除绝大多数普通大输出
const POTENTIAL_FLAG_CHAR_RE = /[}%ZRdVYQm4567]/;

const MAX_DECODE_CACHE_ENTRIES = 2048;
/** 单次输出涌出超过该数量的去重候选 Flag 时视为批量爆破/扫描噪声，暂停盲交并提示 Agent 人工核验 */
const MAX_PASSIVE_SUBMITS_PER_CALL = 6;
/** 显式 submit_flag 连续被拒达到该阈值时附加结构化反思提醒（绝不阻断显式提交本身） */
const EXPLICIT_REJECTION_WARN_STEP = 5;
const MAX_TRACKED_SET_ENTRIES = 512;
const MAX_HANDLED_CALL_IDS = 128;

// 仅被动嗅探默认路由网关以自动加入反作弊禁区；不再对终端输出做无差别私网 IP 正则抓取
const DEFAULT_ROUTE_GW_RE =
  /\bdefault\s+via\s+((?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}))\b/g;

const RCE_UID_RE = /\buid=\d+\([^)\s]+\)\s+gid=\d+\([^)\s]+\)/;
const PASSWD_LEAK_RE = /\broot:[^:\n]*:0:0:/;
const PRIVKEY_LEAK_RE = /-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----/;
const FLAG_LISTING_RE = /[drwx-]{10}\s+\d+[\s\S]{0,120}\bflag(?:\.txt)?\b/i;
const HTTP_OK_REDIR_RE = /HTTP\/\d(?:\.\d)?\s+(?:200|302)\b/i;
const HTTP_ANY_STATUS_RE = /HTTP\/\d(?:\.\d)?\s+(\d{3})\b/i;
const SET_COOKIE_RE = /^set-cookie:\s*([a-zA-Z0-9_.-]+)=[^\s;]{4,}/gim;
// 兼容 Python requests/httpx 等客户端输出的 JSON 认证凭据/高权限响应，避免仅靠裸 curl -i 响应头漏记 auth_session 里程碑
const JSON_AUTH_JWT_RE = /"(?:access_?token|auth_?token|id_?token|jwt|token)"\s*:\s*"(eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})"/;
const JSON_ADMIN_CLAIM_RE = /"(?:is_?admin|isAdmin)"\s*:\s*true\b|"(?:role|privilege)"\s*:\s*"(?:admin|superadmin|root)"/i;
const URL_IN_CMD_RE = /https?:\/\/[^\s"'<>`\\]+/gi;

export interface PassiveHttpObservation {
  host?: string;
  method: string;
  path: string;
  status?: number;
  bodyLen: number;
  vulnClass?: string;
}

function addBounded(set: Set<string>, value: string, maxEntries: number): void {
  if (set.has(value)) return;
  if (set.size >= maxEntries) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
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

  let authAdded = false;
  if (HTTP_OK_REDIR_RE.test(text)) {
    for (const m of text.matchAll(SET_COOKIE_RE)) {
      const cookieName = m[1];
      if (cookieName) {
        out.push({ kind: "auth_session", summary: `Set-Cookie ${cookieName}` });
        authAdded = true;
        break;
      }
    }
  }
  if (!authAdded && JSON_AUTH_JWT_RE.test(text)) {
    out.push({ kind: "auth_session", summary: "JSON JWT auth token received" });
    authAdded = true;
  } else if (!authAdded && JSON_ADMIN_CLAIM_RE.test(text)) {
    out.push({ kind: "auth_session", summary: "Admin session claim observed" });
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

function compileCustomFlagRegex(customPattern?: string): RegExp | null {
  if (!customPattern) return null;
  try {
    return new RegExp(customPattern, "gi");
  } catch {
    return null;
  }
}

function scanPlainFlags(s: string, customRe: RegExp | null, sink: Set<string>): void {
  const hasBraces = s.indexOf("{") !== -1 && s.indexOf("}") !== -1;
  if (!hasBraces && !customRe) return;
  const cleaned = s.indexOf("\\") !== -1 ? s.replace(LEADING_ESCAPE_BEFORE_FLAG_RE, " ") : s;

  if (hasBraces) {
    WIDE_FLAG_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = WIDE_FLAG_RE.exec(cleaned)) !== null) {
      if (!isSyntaxPlaceholderFlag(m[0])) sink.add(m[0]);
    }
  }

  if (customRe) {
    customRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = customRe.exec(cleaned)) !== null) {
      const val = m[0];
      if (!val || isSyntaxPlaceholderFlag(val)) continue;
      // 自定义模式同样过滤转义噪点、空白/控制字符与乱码，但不强制要求 {...} 结构
      let safe = true;
      for (let i = 0; i < val.length; i++) {
        const code = val.charCodeAt(i);
        if (code <= 0x20 || code === 0x5c || (code >= 0x7f && code <= 0x9f) || code === 0xfffd) {
          safe = false;
          break;
        }
      }
      if (safe) sink.add(val);
    }
  }
}

function scanUrlEncodedFlags(text: string, customRe: RegExp | null, sink: Set<string>): void {
  if (text.indexOf("%7") === -1 || !URL_ENCODED_BRACES_TEST.test(text)) return;
  URL_ENCODED_FLAG_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = URL_ENCODED_FLAG_TOKEN_RE.exec(text)) !== null) {
    try {
      const decoded = decodeURIComponent(m[0]);
      scanPlainFlags(decoded, customRe, sink);
    } catch {
      // Ignore malformed percent-encoding
    }
  }
}

function scanDecoded(
  text: string,
  kind: "b64" | "hex",
  customRe: RegExp | null,
  customKey: string,
  sink: Set<string>,
): void {
  const re = kind === "b64" ? B64_CANDIDATE_RE : HEX_CANDIDATE_RE;
  const cache = decodeCaches[kind];
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    let token = m[0];
    if (kind === "hex" && token.length % 2 !== 0) token = token.slice(0, -1);
    const cacheKey = customKey ? `${customKey}\0${token}` : token;
    let flags = cache.get(cacheKey);
    if (!flags) {
      const normalized = kind === "b64" ? token.replace(/-/g, "+").replace(/_/g, "/") : token;
      const decoded = Buffer.from(normalized, kind === "b64" ? "base64" : "hex").toString("utf-8");
      const tmp = new Set<string>();
      scanPlainFlags(decoded, customRe, tmp);
      flags = Array.from(tmp);
      if (cache.size >= MAX_DECODE_CACHE_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(cacheKey, flags);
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

/** 仅提取命令/参数中字面出现的 Flag（不做 URL/Base64/Hex 解码），用于来源归属剔除自身回显 */
function extractLiteralInputFlags(text: string, customPattern?: string): string[] {
  if (!text) return [];
  const found = new Set<string>();
  scanPlainFlags(text, compileCustomFlagRegex(customPattern), found);
  return Array.from(found);
}

export function extractFlagsFromText(text: string, customPattern?: string): string[] {
  const found = new Set<string>();
  if (!text) return [];
  if (!customPattern && !POTENTIAL_FLAG_CHAR_RE.test(text)) return [];

  const customRe = compileCustomFlagRegex(customPattern);
  const customKey = customPattern ?? "";

  scanPlainFlags(text, customRe, found);
  scanUrlEncodedFlags(text, customRe, found);

  // 预探测 Base64/Hex 前缀；先按首字符集合零分配排除，存在才进入全局匹配与有界缓存解码
  if (!ENCODED_START_CHAR_RE.test(text)) return Array.from(found);
  if (B64_PREFIX_TEST.test(text)) scanDecoded(text, "b64", customRe, customKey, found);
  if (HEX_PREFIX_TEST.test(text)) scanDecoded(text, "hex", customRe, customKey, found);
  return Array.from(found);
}

/**
 * Pi 1.11.0 透明扩展（执行链第 2 环，必须在任何输出截断或标签包裹之前运行，参见 `docs/postmortems/001`）：
 * - 显式主通道 `submit_flag`：永不受被动嗅探熔断影响，高频连续被拒时追加结构化反思提醒防盲目枚举；
 * - 自写防误交：记录 `write`/`edit` 及 `bash` 文件写入命令中的字面量 Flag，杜绝自测脚本触发误交；
 * - 被动全编码嗅探：支持明文、URL 编码、标准/URL-safe Base64（多偏移对齐）与 Hex，过滤诱饵、批量噪声（>6/次）并按熵值排序；
 * - 幂等与完结短路：按 `toolCallId` 去重防止 `tool_result`/`tool_execution_end` 双触发；全旗验收后静默停扫。
 */
export default function flagSniffer(pi: ExtensionAPI): void {
  const cfg = loadWorkerConfig();
  const selfWrittenFlags = new Set<string>();
  const submittedFlags = new Set<string>();
  const handledCallIds = new Set<string>();
  const reportedIps = new Set<string>();
  const reportedMilestones = new Set<string>();
  const reportedHttpObs = new Set<string>();
  const bashCommandsByCallId = new Map<string, string>();
  const inputFlagsByCallId = new Map<string, Set<string>>();
  const rejectedFlags = new Set<string>();
  let lastBashCommand = "";
  let consecutiveRejections = 0;
  let explicitRejections = 0;
  let challengeCompleted = false;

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
          content: [
            {
              type: "text" as const,
              text: `[FLAG REJECTED - INVALID FORMAT] ${flag} contains control/escaped bytes or unbalanced braces; no platform verdict requested.`,
            },
          ],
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
      addBounded(submittedFlags, flag, MAX_TRACKED_SET_ENTRIES);
      const res = await callInternal<{
        accepted: boolean;
        duplicate?: boolean;
        previouslyRejected?: boolean;
        transientError?: boolean;
        completed?: boolean;
      }>(cfg, "/internal/flag", "POST", { flag, source: "agent:submit_flag" }, 30_000);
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
      if (res.completed) challengeCompleted = true;
      if (res.accepted) {
        consecutiveRejections = 0;
        explicitRejections = 0;
        const doneNote = res.completed ? " All required flags captured!" : "";
        return {
          content: [{ type: "text", text: `[FLAG ACCEPTED] ${flag}.${doneNote}` }],
          details: { accepted: true, duplicate: false, previouslyRejected: false, transientError: false, completed: Boolean(res.completed) },
        };
      }
      if (res.previouslyRejected) {
        addBounded(rejectedFlags, flag, MAX_TRACKED_SET_ENTRIES);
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
      addBounded(rejectedFlags, flag, MAX_TRACKED_SET_ENTRIES);
      explicitRejections += 1;
      const reflectionNote =
        explicitRejections >= EXPLICIT_REJECTION_WARN_STEP && explicitRejections % EXPLICIT_REJECTION_WARN_STEP === 0
          ? ` Repeated rejections (${explicitRejections}): STOP guessing format/spelling variants; re-verify your extraction/decoding logic or look for a different real flag source.`
          : "";
      return {
        content: [
          {
            type: "text",
            text: `[FLAG REJECTED] ${flag} was rejected by the platform verifier. Confirm it is the real target flag (not a template/decoy).${reflectionNote}`,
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
      // 仅当 bash 命令含文件写入/重定向时把命令正文里的字面量 Flag 记入 selfWrittenFlags，避免误伤普通探测输出
      if (BASH_FILE_WRITE_RE.test(cmd)) {
        for (const f of inputFlags) addBounded(selfWrittenFlags, f, MAX_TRACKED_SET_ENTRIES);
      }
      if (callId) {
        bashCommandsByCallId.set(callId, cmd);
        if (bashCommandsByCallId.size > 64) {
          const oldest = bashCommandsByCallId.keys().next().value;
          if (oldest) bashCommandsByCallId.delete(oldest);
        }
      }
    } else if (isToolCallEventType("write", event)) {
      for (const f of inputFlags) addBounded(selfWrittenFlags, f, MAX_TRACKED_SET_ENTRIES);
      const p = String(event.input.path ?? "");
      if (/(?:exploit|poc|pwn|solve).*\.(?:py|sh|js|ts|c|go)$/i.test(p)) {
        void callInternal(cfg, "/internal/asset", "POST", { kind: "poc", path: p });
      }
    } else if (isToolCallEventType("edit", event)) {
      for (const f of inputFlags) addBounded(selfWrittenFlags, f, MAX_TRACKED_SET_ENTRIES);
    }
  });

  const handleOutput = async (toolName: string, text: string, toolCallId?: string): Promise<string | null> => {
    if (!cfg || !text || challengeCompleted) return null;
    // 按 toolCallId 精确去重，防止错误调用在 tool_result 与 tool_execution_end 两次触发重复提测或误扣熔断
    if (toolCallId) {
      if (handledCallIds.has(toolCallId)) return null;
      addBounded(handledCallIds, toolCallId, MAX_HANDLED_CALL_IDS);
    }
    const inputFlags = toolCallId ? inputFlagsByCallId.get(toolCallId) : undefined;
    if (toolCallId) inputFlagsByCallId.delete(toolCallId);
    const isOwnInput = (f: string): boolean => Boolean(inputFlags?.has(f)) || selfWrittenFlags.has(f);

    // 仅将明确观测到的默认路由网关上报给 L0 纳入 forbidden_hosts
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

    // 被动里程碑与 HTTP 观测仅针对动态命令执行输出（bash/pty），跳过静态 read/grep
    if (toolName !== "bash" && toolName !== "pty") {
      return null;
    }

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

    const candidates = extractFlagsFromText(text, cfg.flagPattern).filter(
      (f) => !isOwnInput(f) && !submittedFlags.has(f),
    );
    if (candidates.length === 0) return null;

    if (consecutiveRejections >= 2) {
      const echoed = rankFlagCandidates(candidates).slice(0, 5).join(", ");
      return `[FLAG CANDIDATE] Passive auto-submit is paused after rejected guesses; verify context yourself and call submit_flag(flag) directly if confirmed: ${echoed}`;
    }

    // 单次输出涌出大量去重候选（典型批量解码/爆破输出）时不盲交、不误触熔断，交由 Agent 核验后显式 submit_flag
    if (candidates.length > MAX_PASSIVE_SUBMITS_PER_CALL) {
      return `[FLAG CANDIDATES] Observed ${candidates.length} candidate flags in a single output; inspect them and call submit_flag(flag) on the verified flag.`;
    }

    const notices: string[] = [];
    const orderedCandidates = rankFlagCandidates(candidates);

    for (const flag of orderedCandidates) {
      if (submittedFlags.has(flag) || isOwnInput(flag)) continue;
      addBounded(submittedFlags, flag, MAX_TRACKED_SET_ENTRIES);

      const res = await callInternal<{
        accepted: boolean;
        duplicate?: boolean;
        previouslyRejected?: boolean;
        transientError?: boolean;
        completed?: boolean;
      }>(cfg, "/internal/flag", "POST", { flag, source: `sniffer:${toolName}` }, 30_000);

      if (!res || res.transientError) {
        submittedFlags.delete(flag);
        continue;
      }
      if (res.completed) challengeCompleted = true;
      if (res.accepted) {
        consecutiveRejections = 0;
        notices.push(`[FLAG ACCEPTED] ${flag}`);
        if (res.completed) break;
      } else if (res.previouslyRejected) {
        addBounded(rejectedFlags, flag, MAX_TRACKED_SET_ENTRIES);
        // 已被其他 Worker/前序轮次验证为拒收的诱饵，L0 本地去重未再打平台，既不伪报 duplicate 也不误扣当前 Worker 熔断计数
        continue;
      } else if (res.duplicate) {
        notices.push(`[FLAG DUPLICATE] ${flag}`);
      } else {
        consecutiveRejections += 1;
        addBounded(rejectedFlags, flag, MAX_TRACKED_SET_ENTRIES);
        if (consecutiveRejections >= 2) {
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
      content: appendTextToContent(event.content, notice),
    };
  });

  pi.on("tool_execution_end", async (event) => {
    if (!event.isError) return;
    const text = extractTextContent((event.result as { content?: unknown } | undefined)?.content);
    const callId = String((event as { toolCallId?: unknown }).toolCallId ?? "");
    await handleOutput(event.toolName, text, callId || undefined);
  });
}
