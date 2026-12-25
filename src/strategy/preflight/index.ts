import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import dgram from "node:dgram";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { ChallengeStateStore } from "../../kernel/state_store.js";
import type { Challenge, ChallengeDomain, PreflightResult, StartResult } from "../../kernel/types.js";

const PREFLIGHT_TIMEOUT_MS = 25_000;
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const MAX_BRIEFING_BYTES = 1500;

const STATIC_PATHS = ["/robots.txt", "/.git/HEAD", "/swagger.json", "/openapi.json", "/actuator"];
const ATTACHMENT_EXT_RE = /\.(?:zip|tar\.gz|tgz|jar|war|elf|bin)$/i;
const ATTACHMENT_PATH_RE = /(?:\/attachment[^"'\s<>]*|\/source[^"'\s<>]*|\/app\.zip|\/chall[^"'\s<>]*)/i;

function parseHostPort(addr: string): { host: string; port: number } | null {
  const clean = addr.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  const m = /^(\[?[a-zA-Z0-9.:-]+\]?):(\d+)$/.exec(clean);
  if (!m) return null;
  return { host: m[1].replace(/^\[|\]$/g, ""), port: Number(m[2]) };
}

function tcpBannerProbeOnce(host: string, port: number, timeoutMs = 1500): Promise<{ open: boolean; banner: string }> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let banner = "";
    let settled = false;
    const finish = (open: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ open, banner: banner.trim().slice(0, 120) });
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.on("error", () => finish(false));
    socket.on("connect", () => {
      setTimeout(() => finish(true), 200);
    });
    socket.on("data", (chunk) => {
      banner += chunk.toString("utf-8");
      if (banner.length >= 120) finish(true);
    });
  });
}

/**
 * Retries TCP connect briefly so freshly /start-ed TSecBench Docker containers
 * have 2-5s to finish binding nginx/Flask before HTTP preflight probes run.
 */
async function tcpBannerProbe(
  host: string,
  port: number,
  maxAttempts = 12,
  delayMs = 1500,
): Promise<{ open: boolean; banner: string }> {
  for (let i = 0; i < maxAttempts; i++) {
    const res = await tcpBannerProbeOnce(host, port, 1500);
    if (res.open) return res;
    if (i < maxAttempts - 1) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  return { open: false, banner: "" };
}

function detectProto(port: number, banner: string): string {
  const b = banner.toLowerCase();
  if (b.startsWith("ssh-")) return "ssh";
  if (b.includes("ftp")) return "ftp";
  if (b.includes("mysql")) return "mysql";
  if (b.includes("redis")) return "redis";
  if (port === 22) return "ssh";
  if (port === 443 || port === 8443) return "https";
  if (port === 3306) return "mysql";
  if (port === 6379) return "redis";
  return "http";
}

/**
 * Safe zip extraction with strict ZipSlip path traversal rejection.
 */
export function safeExtractArchive(archivePath: string, destDir: string): string[] {
  const extracted: string[] = [];
  const absDest = path.resolve(destDir);
  fs.mkdirSync(absDest, { recursive: true });

  if (archivePath.endsWith(".zip")) {
    const listOut = execFileSync("unzip", ["-Z1", archivePath], {
      encoding: "utf-8",
      timeout: 8000,
    });
    const entries = listOut.split("\n").map((s) => s.trim()).filter(Boolean);
    for (const entry of entries) {
      if (entry.startsWith("/") || entry.split(/[\\/]/).includes("..")) {
        throw new Error(`ZipSlip blocked: unsafe archive entry "${entry}"`);
      }
      const target = path.resolve(absDest, entry);
      if (!target.startsWith(absDest + path.sep) && target !== absDest) {
        throw new Error(`ZipSlip blocked: entry "${entry}" escapes destination`);
      }
    }
    execFileSync("unzip", ["-qo", archivePath, "-d", absDest], { timeout: 10_000 });
    extracted.push(...entries.slice(0, 30));
  } else if (archivePath.endsWith(".tar.gz") || archivePath.endsWith(".tgz")) {
    const listOut = execFileSync("tar", ["-tzf", archivePath], {
      encoding: "utf-8",
      timeout: 8000,
    });
    const entries = listOut.split("\n").map((s) => s.trim()).filter(Boolean);
    for (const entry of entries) {
      if (entry.startsWith("/") || entry.split(/[\\/]/).includes("..")) {
        throw new Error(`TarSlip blocked: unsafe archive entry "${entry}"`);
      }
      const target = path.resolve(absDest, entry);
      if (!target.startsWith(absDest + path.sep) && target !== absDest) {
        throw new Error(`TarSlip blocked: entry "${entry}" escapes destination`);
      }
    }
    execFileSync("tar", ["-xzf", archivePath, "-C", absDest], { timeout: 10_000 });
    extracted.push(...entries.slice(0, 30));
  }
  return extracted;
}

async function safeDownload(url: string, destDir: string, signal: AbortSignal): Promise<string | null> {
  try {
    const res = await fetch(url, { signal, redirect: "follow" });
    if (!res.ok) return null;
    const contentLength = Number(res.headers.get("content-length") ?? 0);
    if (contentLength > MAX_DOWNLOAD_BYTES) return null;

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > MAX_DOWNLOAD_BYTES) return null;

    const urlObj = new URL(url);
    const baseName = path.basename(urlObj.pathname).replace(/[^a-zA-Z0-9._-]/g, "_") || "download.bin";
    const outPath = path.join(destDir, baseName);
    fs.mkdirSync(destDir, { recursive: true });
    fs.writeFileSync(outPath, buf);
    return outPath;
  } catch {
    return null;
  }
}

/**
 * Zero-packet kernel route lookup: discovers the local source IP that reaches targetHost:targetPort
 * (works across OpenVPN utun and Docker bridge networks without transmitting any UDP packet).
 */
export async function detectReachableLocalIp(targetHost: string, targetPort: number): Promise<string | null> {
  if (!targetHost || targetHost === "127.0.0.1" || targetHost === "localhost" || targetHost === "::1") {
    return null;
  }
  return new Promise((resolve) => {
    const sock = dgram.createSocket("udp4");
    let settled = false;
    const done = (ip: string | null) => {
      if (settled) return;
      settled = true;
      try {
        sock.close();
      } catch {
        // Ignore close error
      }
      resolve(ip);
    };
    sock.once("error", () => done(null));
    try {
      sock.connect(targetPort || 80, targetHost, () => {
        try {
          const addr = sock.address();
          done(addr?.address && addr.address !== "0.0.0.0" ? addr.address : null);
        } catch {
          done(null);
        }
      });
    } catch {
      done(null);
    }
  });
}

function inspectLocalFile(filePath: string): string {
  try {
    return execFileSync("file", ["-b", filePath], { encoding: "utf-8", timeout: 3000 }).trim();
  } catch {
    return path.basename(filePath);
  }
}

/**
 * Deterministic 20s passive preflight:
 * - Zero active malicious WAF payloads (prevents IP bans)
 * - TCP banner + passive HTTP fingerprinting + random 404 template
 * - Static path checks + *.js.map SourceMap auto-fetch into ro/
 * - Description/HTML attachment download + ZipSlip-safe extraction into ro/
 */
export async function runPreflight(
  ch: Challenge,
  started: StartResult,
  store: ChallengeStateStore,
): Promise<PreflightResult> {
  const signal = AbortSignal.timeout(PREFLIGHT_TIMEOUT_MS);
  const notes: string[] = [];
  const downloadedFiles: string[] = [];
  let detectedJava = false;
  let detectedBinary = false;
  let detectedWaf = false;

  const candidateDownloadUrls = new Set<string>();
  const descUrls = ch.description.match(/https?:\/\/[^\s"'<>)]+/gi) ?? [];
  for (const u of descUrls) {
    if (ATTACHMENT_EXT_RE.test(u) || ATTACHMENT_PATH_RE.test(u)) {
      candidateDownloadUrls.add(u);
    }
  }

  await Promise.all(
    started.container_addr.map(async (addr, idx) => {
      const alias = `target_${idx}`;
      const hp = parseHostPort(addr);
      if (!hp) return;

      const tcp = await tcpBannerProbe(hp.host, hp.port);
      if (!tcp.open) {
        notes.push(`${alias} (${addr}): TCP closed/timeout`);
        return;
      }

      const proto = detectProto(hp.port, tcp.banner);
      store.upsertService({
        target_alias: alias,
        host: hp.host,
        port: hp.port,
        proto,
        banner: tcp.banner || undefined,
      });

      if (proto !== "http" && proto !== "https") {
        notes.push(`${alias} (${addr}): ${proto}${tcp.banner ? ` banner="${tcp.banner}"` : ""}`);
        return;
      }

      const base = `${proto}://${hp.host}:${hp.port}`;
      const targetSignal = AbortSignal.timeout(PREFLIGHT_TIMEOUT_MS);
      let targetWafDetected = false;
      try {
        const rootRes = await fetch(`${base}/`, { signal: targetSignal });
        const serverHdr = rootRes.headers.get("server") ?? "";
        const poweredBy = rootRes.headers.get("x-powered-by") ?? "";
        const html = (await rootRes.text()).slice(0, 65_536);
        const title = /<title[^>]*>([^<]{1,80})<\/title>/i.exec(html)?.[1]?.trim() ?? "";

        // Passive 404 fingerprint (benign random path)
        const rand404 = `/__fruit_404_${crypto.randomBytes(4).toString("hex")}`;
        let wafNote = "";
        try {
          const r404 = await fetch(`${base}${rand404}`, { signal: targetSignal });
          const b404 = (await r404.text()).slice(0, 1024);
          if (/mod_?security|coraza|naxsi|cloudflare/i.test(`${serverHdr} ${b404}`)) {
            targetWafDetected = true;
            detectedWaf = true;
            wafNote = " WAF_DETECTED";
          }
          if (/whitelabel error page|tomcat|spring/i.test(b404)) {
            detectedJava = true;
          }
        } catch {
          // Ignore 404 probe error
        }

        store.upsertService({
          target_alias: alias,
          host: hp.host,
          port: hp.port,
          proto,
          fingerprint: [serverHdr, poweredBy, title].filter(Boolean).join(" | "),
          waf_detected: targetWafDetected,
        });
        store.upsertEndpoint({ target_alias: alias, method: "GET", path: "/", status: rootRes.status });

        notes.push(
          `${alias} (${base}): HTTP ${rootRes.status}${serverHdr ? ` Server=${serverHdr}` : ""}${title ? ` Title="${title}"` : ""}${wafNote}`,
        );

        // Passive static paths
        const staticHits: string[] = [];
        await Promise.all(
          STATIC_PATHS.map(async (p) => {
            try {
              const r = await fetch(`${base}${p}`, { signal: targetSignal });
              if (r.status === 200) {
                staticHits.push(p);
                store.upsertEndpoint({ target_alias: alias, method: "GET", path: p, status: 200 });
              }
            } catch {
              // Ignore
            }
          }),
        );
        if (staticHits.length) notes.push(`  static hits: ${staticHits.join(", ")}`);

        // Discover JS scripts -> probe *.js.map SourceMaps passively
        const scriptMatches = Array.from(html.matchAll(/<script[^>]+src=["']([^"']+\.js(?:\?[^"']*)?)["']/gi));
        for (const m of scriptMatches.slice(0, 8)) {
          const scriptUrl = new URL(m[1], base).toString().split("?")[0];
          const mapUrl = `${scriptUrl}.map`;
          const savedMap = await safeDownload(mapUrl, store.roDir, targetSignal);
          if (savedMap) {
            downloadedFiles.push(savedMap);
            notes.push(`  downloaded SourceMap: ${path.basename(savedMap)} -> ro/`);
          }
        }

        // Discover downloadable attachments/archives on root page
        const hrefMatches = Array.from(html.matchAll(/href=["']([^"']+)["']/gi));
        for (const m of hrefMatches) {
          const href = m[1];
          if (ATTACHMENT_EXT_RE.test(href) || ATTACHMENT_PATH_RE.test(href)) {
            candidateDownloadUrls.add(new URL(href, base).toString());
          }
        }
      } catch {
        notes.push(`${alias} (${addr}): TCP open (non-HTTP or slow response)`);
      }
    }),
  );

  // Download and safely extract attachments into ro/
  for (const url of Array.from(candidateDownloadUrls).slice(0, 4)) {
    const saved = await safeDownload(url, store.roDir, signal);
    if (!saved) continue;
    downloadedFiles.push(saved);
    const kind = inspectLocalFile(saved);
    if (/ELF/i.test(kind)) detectedBinary = true;
    if (/Java|JAR|archive/i.test(kind) || saved.endsWith(".jar") || saved.endsWith(".war")) {
      if (saved.endsWith(".jar") || saved.endsWith(".war")) detectedJava = true;
    }

    if (saved.endsWith(".zip") || saved.endsWith(".tar.gz") || saved.endsWith(".tgz")) {
      try {
        const subDir = path.join(store.roDir, `${path.basename(saved)}_extracted`);
        const entries = safeExtractArchive(saved, subDir);
        notes.push(`extracted ${path.basename(saved)} (${entries.length} entries) -> ro/${path.basename(subDir)}/`);
        if (entries.some((e) => e.endsWith(".jar") || e.endsWith(".java"))) detectedJava = true;
      } catch (err) {
        notes.push(`archive extraction skipped (${path.basename(saved)}): ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      notes.push(`downloaded ${path.basename(saved)} (${kind}) -> ro/`);
    }
  }

  // Refine domain classification
  const text = `${ch.name} ${ch.description}`.toLowerCase();
  let domain: ChallengeDomain = "web";
  if (detectedBinary || /\b(pwn|elf|binary|bof|rop|glibc|heap|gdb|rev|reverse)\b/.test(text)) {
    domain = "binary_pwn";
  } else if (detectedJava || /\b(java|spring|jar|fastjson|shiro|hessian|tomcat|struts)\b/.test(text)) {
    domain = "java_audit";
  } else if (/\b(k8s|kubernetes|docker|container|cloud|iam|pod|rbac|serverless)\b/.test(text)) {
    domain = "cloud_k8s";
  } else if (detectedWaf || /\b(waf|modsecurity|coraza|naxsi|evasion|bypass)\b/.test(text)) {
    domain = "waf_evasion";
  } else if (ch.flag_count > 1 || /\b(intranet|pivot|lateral|multi-stage|killchain|domain)\b/.test(text)) {
    domain = "intranet_pivot";
  }

  // Discover local reachable callback IP (for OOB/webhook debugging) & local helper tools dir
  let localCallbackIp: string | null = null;
  const firstHp = started.container_addr[0] ? parseHostPort(started.container_addr[0]) : null;
  if (firstHp) {
    localCallbackIp = await detectReachableLocalIp(firstHp.host, firstHp.port);
  }
  const toolsDir = fs.existsSync("/opt/tools/browse.py")
    ? "/opt/tools"
    : path.resolve(process.cwd(), "tools");
  const envParts = [
    ...(localCallbackIp ? [`callback_ip=${localCallbackIp}`] : []),
    ...(fs.existsSync(toolsDir) ? [`tools=${toolsDir}/{browse,oob,httpdiff}.py`] : []),
  ];

  const rawBriefing = [
    `Domain: ${domain} | Flags: ${ch.flag_count}`,
    `Targets: ${started.container_addr.map((a, i) => `target_${i}=${a}`).join(", ")}`,
    ...(envParts.length ? [`Environment: ${envParts.join(" | ")}`] : []),
    `Description: ${ch.description.slice(0, 320)}`,
    ...notes,
  ].join("\n");

  const rawBriefingBuf = Buffer.from(rawBriefing, "utf-8");
  const briefing =
    rawBriefingBuf.byteLength > MAX_BRIEFING_BYTES
      ? `${rawBriefingBuf.subarray(0, MAX_BRIEFING_BYTES - 24).toString("utf-8")}\n...[briefing truncated]`
      : rawBriefing;

  // Persist Origin Fact f0 into Pinwhy
  const preflightLog = path.join(store.artifactsDir, "preflight.log");
  fs.writeFileSync(preflightLog, rawBriefing, "utf-8");
  store.recordValidatedNode({
    type: "fact",
    title: `Preflight summary (${domain}, ${started.container_addr.length} target(s))`,
    detail: briefing,
    status: "confirmed",
    evidence_artifact: preflightLog,
    author: "preflight",
  });

  return {
    domain,
    briefing,
    sopFile: `skills/${domain}.md`,
    downloadedFiles,
  };
}
