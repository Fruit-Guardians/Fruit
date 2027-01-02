/**
 * Host / IP 规范化与变形 IP 检测（单一事实源，供 `scope_policy.ts` 与 `offline_guard.ts` 共用）：
 * - 统一剥离 IPv6 方括号、小写化并去除尾部根域点（`localhost.` / `metadata.google.internal.`）；
 * - 将所有形式的 IPv4-mapped IPv6（`::ffff:127.0.0.1`、`::ffff:7f00:1`、`0:0:0:0:0:ffff:7f00:1`）还原为标准点分 IPv4；
 * - 将八进制（`0177.0.0.1`）、十六进制（`0x7f000001`）、短格式（`127.1`）与 32 位整型 IP（`2130706433`）还原为标准 IPv4，
 *   根治利用变形编码绕过 Layer 1（L0 代理端口/云元数据/Fake-IP）、Layer 2（默认网关）与 Layer 3（禁区）的攻击面。
 */

const CLOUD_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "100.100.100.200",
  "fd00:ec2::254",
]);

function intToIpv4(num: number): string {
  return `${(num >>> 24) & 0xff}.${(num >>> 16) & 0xff}.${(num >>> 8) & 0xff}.${num & 0xff}`;
}

/** 解析 IPv4 变形分段（支持十进制、0x 十六进制、0 前导八进制），非法返回 null */
function parseIpv4Part(part: string): number | null {
  if (!part) return null;
  if (/^0x[0-9a-f]+$/i.test(part)) {
    const n = Number.parseInt(part.slice(2), 16);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  if (/^0[0-7]+$/.test(part) && part.length > 1) {
    const n = Number.parseInt(part, 8);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  if (/^\d+$/.test(part)) {
    const n = Number.parseInt(part, 10);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

/**
 * 将标准或变形 IPv4（如 `0177.0.0.1` / `0x7f.0.0.1` / `127.1` / `0x7f000001` / 32 位整型）规范化为 `a.b.c.d`；
 * 非 IPv4 字符串返回 null。
 */
export function normalizeAlternativeIpv4(raw: string, allowBareDecimalInt = false): string | null {
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  // 纯十六进制 32 位整数：0x7f000001
  if (/^0x[0-9a-f]{1,8}$/i.test(s)) {
    const n = Number.parseInt(s.slice(2), 16);
    if (Number.isFinite(n) && n >= 0 && n <= 0xffffffff) return intToIpv4(n);
    return null;
  }
  // 纯十进制 32 位整数（仅在明确作为 host/URL/网络命令参数时启用，避免把普通数字误判成 IP）
  if (allowBareDecimalInt && /^\d{8,10}$/.test(s)) {
    const n = Number.parseInt(s, 10);
    if (Number.isFinite(n) && n >= 16_777_216 && n <= 0xffffffff) return intToIpv4(n);
    return null;
  }
  if (!s.includes(".")) return null;
  const parts = s.split(".");
  if (parts.length < 2 || parts.length > 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    const n = parseIpv4Part(p);
    if (n === null) return null;
    nums.push(n);
  }
  if (nums.length === 4) {
    if (nums.every((n) => n >= 0 && n <= 255)) return nums.join(".");
    return null;
  }
  if (nums.length === 3) {
    if (nums[0] <= 255 && nums[1] <= 255 && nums[2] <= 0xffff) {
      return `${nums[0]}.${nums[1]}.${(nums[2] >>> 8) & 0xff}.${nums[2] & 0xff}`;
    }
    return null;
  }
  if (nums.length === 2) {
    if (nums[0] <= 255 && nums[1] <= 0xffffff) {
      return `${nums[0]}.${(nums[1] >>> 16) & 0xff}.${(nums[1] >>> 8) & 0xff}.${nums[1] & 0xff}`;
    }
    return null;
  }
  return null;
}

/** 展开简写 IPv6 并将 IPv4-mapped IPv6（`::ffff:a.b.c.d` / `::ffff:xxxx:yyyy` / 展开形式）还原为标准点分 IPv4 */
export function decodeIpv4MappedIpv6(rawIpv6: string): string | null {
  const s = rawIpv6.trim().replace(/^\[|\]$/g, "").replace(/%.*$/, "").toLowerCase();
  if (!s.includes(":")) return null;

  // 1. 显式点分尾部：::ffff:127.0.0.1 或 0:0:0:0:0:ffff:127.0.0.1
  const dotted = /^(?:::|(?:0+:){1,5}:?)ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(s);
  if (dotted) {
    const norm = normalizeAlternativeIpv4(dotted[1]);
    if (norm) return norm;
  }

  // 2. 通用展开为 8 个 16-bit 组（兼容 ::ffff:7f00:1、0:0:0:0:0:ffff:7f00:0001、::ffff:0:1 等）
  if (s.includes(".")) return null;
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;
  const groups = [...left, ...Array<string>(Math.max(0, missing)).fill("0"), ...right];
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  const vals = groups.map((g) => Number.parseInt(g, 16));
  if (vals[0] === 0 && vals[1] === 0 && vals[2] === 0 && vals[3] === 0 && vals[4] === 0 && vals[5] === 0xffff) {
    const hi = vals[6];
    const lo = vals[7];
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

/** 规范化 IPv6 回环与通配地址（如 `0:0:0:0:0:0:0:1` -> `::1`，`0::0` -> `::`） */
function canonicalizeSpecialIpv6(s: string): string {
  if (!s.includes(":") || s.includes(".")) return s;
  const noZone = s.replace(/%.*$/, "");
  const halves = noZone.split("::");
  if (halves.length > 2) return noZone;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return noZone;
  if (halves.length === 2 && missing < 0) return noZone;
  const groups = [...left, ...Array<string>(Math.max(0, missing)).fill("0"), ...right];
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return noZone;
  const vals = groups.map((g) => Number.parseInt(g, 16));
  if (vals.every((v) => v === 0)) return "::";
  if (vals.slice(0, 7).every((v) => v === 0) && vals[7] === 1) return "::1";
  // AWS IPv6 IMDS: fd00:ec2::254
  if (vals[0] === 0xfd00 && vals[1] === 0x0ec2 && vals.slice(2, 7).every((v) => v === 0) && vals[7] === 0x0254) {
    return "fd00:ec2::254";
  }
  return noZone;
}

/**
 * 将任意主机名/IP 规范化为可比对的单一标准形态：
 * - 去方括号、转小写、去尾部根域点（`localhost.` -> `localhost`）；
 * - 解码 IPv4-mapped IPv6（`[::ffff:7f00:1]` -> `127.0.0.1`）与变形 IPv4（`0177.0.0.1`/`127.1`/`0x7f000001` -> `127.0.0.1`）。
 */
export function canonicalizeHost(raw: string, opts?: { allowBareDecimalInt?: boolean }): string {
  const stripped = raw.trim().replace(/^\[|\]$/g, "").toLowerCase().replace(/\.+$/, "");
  if (!stripped) return "";
  if (stripped.includes(":")) {
    const mapped = decodeIpv4MappedIpv6(stripped);
    if (mapped) return mapped;
    return canonicalizeSpecialIpv6(stripped);
  }
  const altV4 = normalizeAlternativeIpv4(stripped, Boolean(opts?.allowBareDecimalInt));
  if (altV4) return altV4;
  return stripped;
}

/** 判定规范化主机是否属于本机回环（涵盖 `localhost`、`*.localhost`、`127.0.0.0/8`、`0.0.0.0`、`::1`、`::` 及映射 IPv6） */
export function isCanonicalLoopbackHost(raw: string): boolean {
  const h = canonicalizeHost(raw, { allowBareDecimalInt: true });
  if (!h) return false;
  if (h === "localhost" || h.endsWith(".localhost") || h === "::1" || h === "::" || h === "0.0.0.0") {
    return true;
  }
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/** 判定规范化主机是否命中云宿主机元数据端点（含 AWS IPv6 IMDS `fd00:ec2::254`） */
export function isCloudMetadataHost(raw: string): boolean {
  const h = canonicalizeHost(raw, { allowBareDecimalInt: true });
  return CLOUD_METADATA_HOSTS.has(h);
}

/**
 * 从 shell 命令中提取潜在的变形 IPv4 目标（八进制、十六进制、短 IPv4、32 位整型及 `curl --resolve host:port:ip`），
 * 还原为 `host[:port]` 交给 `isForbiddenTarget` 统一执行三层裁决。
 * 注意：仅在明确的网络目标语义位（URL authority、--resolve、显式 host:port、网络命令参数位）提取，
 * 绝不误把 URL 路径 ID（`/orders/123456789`）、查询时间戳（`?ts=1735689600`）或 gdb/python 十六进制字面量（`0x401234`）当成 IPv4。
 */
export function extractAltTargetTokensFromCommand(command: string): string[] {
  const out: string[] = [];

  // 1. curl --resolve host:port:ip / --connect-to ::ip:port
  for (const m of command.matchAll(/--resolve\s+['"]?[^\s'":]+:(\d{1,5}):(\[?[0-9a-f:.]+\]?)['"]?/gi)) {
    const port = m[1];
    const ip = canonicalizeHost(m[2], { allowBareDecimalInt: true });
    if (ip) out.push(ip.includes(":") ? `[${ip}]:${port}` : `${ip}:${port}`);
  }

  // 2. URL authority 位置的变形 IPv4（如 http://0x7f000001:43210/v1、http://0177.0.0.1:43210、http://2130706433:43210、http://127.1:43210）
  for (const m of command.matchAll(
    /\b[a-z][a-z0-9+.-]*:\/\/(?:[^@\s"'`<>/?#]+@)?((?:0x[0-9a-f]{2,8}|0[0-7]{3,}(?:\.[0-7]+){1,3}|127\.\d+(?:\.\d+)?|(?:\d{8,10}))(?::(\d{1,5}))?)(?=$|[/?#\s"'`;,)|&])/gi,
  )) {
    const rawHost = m[1].replace(/:\d{1,5}$/, "");
    const port = m[2];
    const ipv4 = normalizeAlternativeIpv4(rawHost, true);
    if (ipv4) out.push(port ? `${ipv4}:${port}` : ipv4);
  }

  // 3. 非 URL 显式带端口的变形 IPv4:port（要求带 :port，避免误伤路径数字、时间戳和 gdb/python 裸 0x 常量）
  for (const m of command.matchAll(
    /(?:^|[\s"'`@])((?:0x[0-9a-f]{6,8}|0[0-7]{3,}(?:\.[0-7]+){1,3}|127\.\d+(?:\.\d+)?|(?:\d{8,10})):(\d{1,5}))(?=$|[\s"'`/;,)|&])/gi,
  )) {
    const rawHost = m[1].replace(/:\d{1,5}$/, "");
    const port = m[2];
    const ipv4 = normalizeAlternativeIpv4(rawHost, true);
    if (ipv4) out.push(`${ipv4}:${port}`);
  }

  // 4. 紧跟网络命令的直接目标参数（如 `nc 127.1 43210`、`nc ::1 43210`、`nc 0x7f000001 43210`、`curl 2130706433`）
  for (const m of command.matchAll(
    /\b(?:nc|ncat|netcat|telnet|socat|curl|wget)\b[^\n;&|]*?\s+(\[?[0-9a-fx:.]+\]?)\s+(\d{2,5})\b/gi,
  )) {
    const host = canonicalizeHost(m[1], { allowBareDecimalInt: true });
    const port = Number(m[2]);
    if (host && port >= 1 && port <= 65535 && (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":"))) {
      out.push(host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`);
    }
  }

  return out;
}
