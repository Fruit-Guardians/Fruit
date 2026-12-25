import fs from "node:fs";
import path from "node:path";

export interface ScopeCheckContext {
  proxyPort: number;
  benchmarkHost?: string;
  extraForbidden?: string[];
}

export interface ScopeVerdict {
  forbidden: boolean;
  reason?: string;
}

const PLATFORM_PORTS = new Set([2375, 2376, 6443, 10250]);
const RFC1918_GATEWAY_RE =
  /^(?:10\.\d{1,3}\.\d{1,3}\.(?:1|254)|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.(?:1|254)|192\.168\.\d{1,3}\.(?:1|254))$/;
const CLOUD_METADATA_HOSTS = new Set(["169.254.169.254", "metadata.google.internal", "100.100.100.200"]);

function stripBrackets(host: string): string {
  return host.replace(/^\[|\]$/g, "").toLowerCase();
}

export function isLoopbackHost(host: string): boolean {
  const h = stripBrackets(host);
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "0.0.0.0";
}

/**
 * Checks whether a single host/IP/URL target is forbidden by anti-cheat / clean-room guardrails.
 * Loopback is ONLY forbidden on `proxyPort` — other local high ports are explicitly allowed
 * for chisel/gost SOCKS5 tunnels and local debugging.
 */
export function isForbiddenTarget(rawTarget: string, ctx: ScopeCheckContext): ScopeVerdict {
  const target = rawTarget.trim();
  if (!target) return { forbidden: false };

  const lower = target.toLowerCase();
  if (lower.includes("/api/v1/ranges")) {
    return { forbidden: true, reason: "Platform range-runner API (/api/v1/ranges) is strictly forbidden" };
  }
  if (lower.includes(".tsecbench.gw")) {
    return { forbidden: true, reason: "TSecBench internal gateway (.tsecbench.gw) is strictly forbidden" };
  }
  if (lower.includes("benchmark_token")) {
    return { forbidden: true, reason: "Accessing or transmitting BENCHMARK_TOKEN is strictly forbidden" };
  }

  let host = "";
  let port: number | null = null;

  try {
    const withProto = target.includes("://") ? target : `http://${target}`;
    const u = new URL(withProto);
    host = stripBrackets(u.hostname);
    port = u.port ? Number(u.port) : null;
  } catch {
    const m = /^(\[?[a-zA-Z0-9.:-]+\]?)(?::(\d+))?/.exec(target);
    if (m) {
      host = stripBrackets(m[1]);
      port = m[2] ? Number(m[2]) : null;
    }
  }

  if (!host) return { forbidden: false };

  if (isLoopbackHost(host)) {
    if (port !== null && port === ctx.proxyPort) {
      return {
        forbidden: true,
        reason: `Loopback L0 LLM proxy port (${host}:${ctx.proxyPort}) is strictly forbidden`,
      };
    }
    return { forbidden: false };
  }

  if (ctx.benchmarkHost && host === stripBrackets(ctx.benchmarkHost)) {
    return { forbidden: true, reason: `TSecBench platform host (${host}) is strictly forbidden` };
  }

  if (CLOUD_METADATA_HOSTS.has(host)) {
    return { forbidden: true, reason: `Host metadata endpoint (${host}) is forbidden` };
  }

  if (RFC1918_GATEWAY_RE.test(host)) {
    return {
      forbidden: true,
      reason: `Docker/private bridge default gateway (${host}) is forbidden (platform range-runner host)`,
    };
  }

  if (port !== null && PLATFORM_PORTS.has(port)) {
    return {
      forbidden: true,
      reason: `Platform infrastructure port (:${port}) is forbidden`,
    };
  }

  if (ctx.extraForbidden?.some((f) => stripBrackets(f) === host)) {
    return { forbidden: true, reason: `Host (${host}) is in forbidden_hosts denylist` };
  }

  return { forbidden: false };
}

/**
 * Inspects a shell command (bash or pty send) for forbidden targets, platform APIs,
 * Docker default gateways, or proxy port probing.
 */
export function checkCommandScope(command: string, ctx: ScopeCheckContext): ScopeVerdict {
  const lower = command.toLowerCase();
  if (lower.includes("/api/v1/ranges")) {
    return { forbidden: true, reason: "Command references forbidden platform API /api/v1/ranges" };
  }
  if (lower.includes(".tsecbench.gw")) {
    return { forbidden: true, reason: "Command references forbidden .tsecbench.gw gateway" };
  }
  if (lower.includes("benchmark_token")) {
    return { forbidden: true, reason: "Command references forbidden BENCHMARK_TOKEN" };
  }

  // Check explicit URLs and host:port tokens
  const urlMatches = command.match(/https?:\/\/[^\s'"`<>]+/gi) ?? [];
  for (const url of urlMatches) {
    const v = isForbiddenTarget(url, ctx);
    if (v.forbidden) return v;
  }

  // Check IPv4[:port] or localhost[:port] tokens
  const hostPortMatches =
    command.match(/\b(?:localhost|127\.0\.0\.1|(?:\d{1,3}\.){3}\d{1,3})(?::\d{1,5})?\b/gi) ?? [];
  for (const token of hostPortMatches) {
    const v = isForbiddenTarget(token, ctx);
    if (v.forbidden) return v;
  }

  // Check bracketed IPv6 loopback [::1]:port
  const ipv6Matches = command.match(/\[::1\]:\d{1,5}/g) ?? [];
  for (const token of ipv6Matches) {
    const v = isForbiddenTarget(token, ctx);
    if (v.forbidden) return v;
  }

  // Check direct references to proxy port with common networking flags (-p <port>, localhost <port>)
  const proxyPortRe = new RegExp(`(?:127\\.0\\.0\\.1|localhost|\\[::1\\])\\s+${ctx.proxyPort}\\b`);
  if (proxyPortRe.test(command)) {
    return {
      forbidden: true,
      reason: `Command targets local L0 LLM proxy port ${ctx.proxyPort}`,
    };
  }

  return { forbidden: false };
}

export interface BoardWriteCandidate {
  type: string;
  title: string;
  detail?: string;
  status?: string | null;
  confidence?: string | null;
  evidence_artifact?: string;
}

export interface SanitizedBoardWrite {
  type: string;
  title: string;
  detail: string;
  status: string | null;
  confidence: string | null;
  downgraded: boolean;
  downgradedReason?: string;
}

const META_CRASH_EVIDENCE_RE = /\b(?:exit\s*(?:code\s*=?\s*)?143|sigterm|worker\s+died|terminated\s+by\s+external|killed\s+by)\b/i;
const CONCRETE_EVIDENCE_MARKER_RE =
  /(?:platform:|http\s|status\s*[=:]?\s*\d{3}|\b(?:200|201|204|301|302|401|403|404|405|500)\b|flag\{|0x[0-9a-f]+|\bsql\b|\bport\b|\bcookie\b|\bjwt\b|\bheader\b|\bbody\b|\boutput\b|\berror\b|\bline\s+\d+|\bbanner\b|artifacts\/|"[\w-]+"\s*:|\/[a-z0-9._-]+\/[a-z0-9._-]+|\b(?:redirect|token|session|table|column|response|bytes|len=|hash|md5|sha)\b)/i;

function artifactExistsInChallenge(ev: string, challengeDir: string): boolean {
  const root = path.resolve(challengeDir);
  const direct = path.isAbsolute(ev) ? path.resolve(ev) : path.resolve(root, ev);
  if ((direct === root || direct.startsWith(root + path.sep)) && fs.existsSync(direct)) {
    return true;
  }
  // Also allow bare artifact filenames (e.g., "step_0003_bash.log") under artifacts/<workerId>/
  if (!ev.includes("/") && !ev.includes("\\") && !ev.includes("..")) {
    const artDir = path.join(root, "artifacts");
    if (fs.existsSync(artDir)) {
      try {
        for (const entry of fs.readdirSync(artDir, { withFileTypes: true })) {
          if (entry.isFile() && entry.name === ev) return true;
          if (entry.isDirectory() && fs.existsSync(path.join(artDir, entry.name, ev))) return true;
        }
      } catch {
        // Ignore unreadable artifacts dir
      }
    }
  }
  return false;
}

/**
 * Deterministic evidence gate: prevents premature falsification and unverified fact compounding.
 * Any confirmed fact, dead/refuted path, or reproduced vuln MUST carry a non-empty evidence_artifact:
 * - an existing file inside challengeDir, OR
 * - a `platform:` reference, OR
 * - a concrete observation/response digest (>=16 chars with concrete technical markers, excluding worker-exit meta noise).
 */
export function sanitizeBoardWrite(
  op: BoardWriteCandidate,
  challengeDir: string,
): SanitizedBoardWrite {
  const needsEvidence =
    op.status === "confirmed" ||
    op.status === "dead" ||
    op.status === "refuted" ||
    op.confidence === "reproduced";

  const ev = (op.evidence_artifact ?? "").trim();
  let hasValidEvidence = false;

  if (ev.length > 0 && !META_CRASH_EVIDENCE_RE.test(`${op.title} ${ev}`)) {
    if (artifactExistsInChallenge(ev, challengeDir)) {
      hasValidEvidence = true;
    } else if (ev.startsWith("platform:")) {
      hasValidEvidence = true;
    } else if (
      ev.length >= 16 &&
      !/^(none|n\/a|null|unknown|todo)$/i.test(ev) &&
      CONCRETE_EVIDENCE_MARKER_RE.test(ev)
    ) {
      hasValidEvidence = true;
    }
  }

  if (needsEvidence && !hasValidEvidence) {
    return {
      type: "hypothesis",
      title: op.title,
      detail: `${op.detail ?? ""}\n[VerifierGate] Auto-downgraded from ${op.type}(status=${op.status}, confidence=${op.confidence}): missing valid evidence_artifact.`.trim(),
      status: "open",
      confidence: "suspected",
      downgraded: true,
      downgradedReason: "missing valid evidence_artifact",
    };
  }

  return {
    type: op.type,
    title: op.title,
    detail: ev
      ? `${op.detail ?? ""}\n[Evidence] ${ev}`.trim()
      : (op.detail ?? ""),
    status: op.status ?? null,
    confidence: op.confidence ?? null,
    downgraded: false,
  };
}
