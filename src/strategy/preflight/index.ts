import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import dgram from "node:dgram";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import type { ChallengeStateStore } from "../../kernel/state_store.js";
import type { Challenge, ChallengeDomain, PreflightResult, StartResult } from "../../kernel/types.js";
import { formatDomainToolsForBriefing, probeToolCapabilities } from "./capabilities.js";

const PREFLIGHT_TIMEOUT_MS = 25_000;
const ROOT_HTTP_PROBE_TIMEOUT_MS = 4_000;
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const MAX_BRIEFING_BYTES = 1500;

const STATIC_PATHS = ["/robots.txt", "/.git/HEAD", "/swagger.json", "/openapi.json", "/actuator"];
const ATTACHMENT_EXT_RE = /\.(?:zip|tar\.gz|tgz|tar\.xz|txz|xz|jar|war|elf|bin)$/i;
const ATTACHMENT_PATH_RE = /(?:\/attachment[^"'\s<>]*|\/source[^"'\s<>]*|\/app\.zip|\/chall[^"'\s<>]*)/i;

function parseHostPort(addr: string): { host: string; port: number; explicitProto?: string } | null {
  const trimmed = addr.trim();
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(trimmed);
  const rawScheme = schemeMatch?.[1]?.toLowerCase();
  const explicitProto = rawScheme === "ssl" ? "tls" : rawScheme;
  const clean = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/\/.*$/, "");
  const m = /^(\[?[a-zA-Z0-9.:-]+\]?):(\d+)$/.exec(clean);
  if (m) {
    return { host: m[1].replace(/^\[|\]$/g, ""), port: Number(m[2]), explicitProto };
  }
  if (clean && (explicitProto === "http" || explicitProto === "https")) {
    return {
      host: clean.replace(/^\[|\]$/g, ""),
      port: explicitProto === "https" ? 443 : 80,
      explicitProto,
    };
  }
  return null;
}

/**
 * 纯被动 TLS+SNI 握手探测（不发送任何应用层载荷）：
 * 区分云端 TLS-SNI 封装的 TCP 交互服务（如 `ncat --ssl` / Python `ssl`）与普通明文 TCP，
 * 避免模型在无回显端口上误判协议、空耗多轮试探或误查内部日志。
 */
export function tlsBannerProbe(
  host: string,
  port: number,
  timeoutMs = 2500,
): Promise<{ ok: boolean; banner: string; alpn?: string }> {
  return new Promise((resolve) => {
    let banner = "";
    let alpn: string | undefined;
    let settled = false;
    let bannerTimer: NodeJS.Timeout | undefined;
    const socket = tls.connect({
      host,
      port,
      servername: net.isIP(host) === 0 ? host : undefined,
      rejectUnauthorized: false,
    });
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (bannerTimer) clearTimeout(bannerTimer);
      socket.destroy();
      resolve({ ok, banner: banner.trim().slice(0, 120), alpn });
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.on("error", () => finish(false));
    socket.on("secureConnect", () => {
      if (typeof socket.alpnProtocol === "string" && socket.alpnProtocol) {
        alpn = socket.alpnProtocol;
      }
      // 握手成功后短暂等待服务端主动吐出首包 banner（零发包）
      bannerTimer = setTimeout(() => finish(true), 250);
      bannerTimer.unref();
    });
    socket.on("data", (chunk) => {
      banner += chunk.toString("utf-8");
      if (banner.length >= 120) finish(true);
    });
  });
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
 * 短暂重试 TCP 建连，等待刚 `/start` 拉起的 Docker 靶机完成 nginx/Flask 端口监听，避免 HTTP 预检误判端口关闭。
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
 * 安全压缩包解压（支持 `.zip` / `.tar.gz` / `.tgz` / `.tar.xz` / `.txz` / 单文件 `.xz`）：
 * 解压前先列出全部条目并严格拦截绝对路径与 `..` 路径穿越（防 ZipSlip/TarSlip）；
 * 单文件 `.xz`（如 `libc.so.6.xz`）流式解压并强制校验解压体积上限，防止压缩炸弹撑爆磁盘。
 */
export function safeExtractArchive(archivePath: string, destDir: string): string[] {
  const extracted: string[] = [];
  const absDest = path.resolve(destDir);
  fs.mkdirSync(absDest, { recursive: true });

  const validateEntries = (entries: string[], kind: string): void => {
    for (const entry of entries) {
      if (entry.startsWith("/") || entry.split(/[\\/]/).includes("..")) {
        throw new Error(`${kind} blocked: unsafe archive entry "${entry}"`);
      }
      const target = path.resolve(absDest, entry);
      if (!target.startsWith(absDest + path.sep) && target !== absDest) {
        throw new Error(`${kind} blocked: entry "${entry}" escapes destination`);
      }
    }
  };

  if (archivePath.endsWith(".zip")) {
    const listOut = execFileSync("unzip", ["-Z1", archivePath], {
      encoding: "utf-8",
      timeout: 8000,
    });
    const entries = listOut.split("\n").map((s) => s.trim()).filter(Boolean);
    validateEntries(entries, "ZipSlip");
    execFileSync("unzip", ["-qo", archivePath, "-d", absDest], { timeout: 10_000 });
    extracted.push(...entries.slice(0, 30));
  } else if (archivePath.endsWith(".tar.gz") || archivePath.endsWith(".tgz")) {
    const listOut = execFileSync("tar", ["-tzf", archivePath], {
      encoding: "utf-8",
      timeout: 8000,
    });
    const entries = listOut.split("\n").map((s) => s.trim()).filter(Boolean);
    validateEntries(entries, "TarSlip");
    execFileSync("tar", ["-xzf", archivePath, "-C", absDest], { timeout: 10_000 });
    extracted.push(...entries.slice(0, 30));
  } else if (archivePath.endsWith(".tar.xz") || archivePath.endsWith(".txz")) {
    const listOut = execFileSync("tar", ["-tJf", archivePath], {
      encoding: "utf-8",
      timeout: 8000,
    });
    const entries = listOut.split("\n").map((s) => s.trim()).filter(Boolean);
    validateEntries(entries, "TarSlip");
    execFileSync("tar", ["-xJf", archivePath, "-C", absDest], { timeout: 10_000 });
    extracted.push(...entries.slice(0, 30));
  } else if (archivePath.endsWith(".xz")) {
    const rawName = path.basename(archivePath, ".xz").replace(/[^a-zA-Z0-9._-]/g, "_");
    const outName = rawName && rawName !== "." && rawName !== ".." ? rawName : "extracted.bin";
    const outPath = path.resolve(absDest, outName);
    if (!outPath.startsWith(absDest + path.sep)) {
      throw new Error(`XzSlip blocked: entry "${outName}" escapes destination`);
    }
    const buf = execFileSync("xz", ["-dc", archivePath], {
      maxBuffer: MAX_DOWNLOAD_BYTES,
      timeout: 10_000,
    });
    fs.writeFileSync(outPath, buf);
    extracted.push(outName);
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
 * 零发包内核路由查表：利用 connected UDP socket 获取本机访问目标网段的出站源 IP（兼容 OpenVPN utun 与 Docker 网桥），
 * 供 Worker 搭建 OOB/回调服务时直接使用，不向靶机发送任何实际网络数据包。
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
 * 25 秒确定性被动预检（Preflight）：
 * - 零恶意探测载荷：绝不发送任何攻击性 WAF 探针，防止起跑阶段即触发 IP 封禁；
 * - 完成 TCP Banner、被动 HTTP 指纹与随机 404 模板识别、常见静态文件（robots/.git/swagger/actuator）与 `*.js.map` SourceMap 拉取；
 * - 自动下载题面/首页附件并安全解压至只读共享目录 `ro/`，最终生成初始源头事实节点写入 Pinwhy 并确定领域分类。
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

      const formatTlsNote = (tlsRes: { banner: string }): string =>
        `${alias} (${addr}): TLS+SNI service (connect via openssl s_client -servername ${hp.host} -connect ${hp.host}:${hp.port} or Python ssl with server_hostname="${hp.host}")${tlsRes.banner ? ` banner="${tlsRes.banner}"` : ""}`;

      // 显式声明 tls:// 的目标直接做被动 TLS+SNI 探测，跳过无效明文 HTTP 等待
      if (hp.explicitProto === "tls") {
        const tlsRes = await tlsBannerProbe(hp.host, hp.port);
        store.upsertService({
          target_alias: alias,
          host: hp.host,
          port: hp.port,
          proto: tlsRes.ok ? "tls" : "tcp",
          banner: (tlsRes.ok ? tlsRes.banner : tcp.banner) || undefined,
        });
        notes.push(
          tlsRes.ok
            ? formatTlsNote(tlsRes)
            : `${alias} (${addr}): TCP open (TLS handshake failed${tcp.banner ? `, banner="${tcp.banner}"` : ""})`,
        );
        return;
      }

      if (hp.explicitProto === "tcp") {
        store.upsertService({
          target_alias: alias,
          host: hp.host,
          port: hp.port,
          proto: "tcp",
          banner: tcp.banner || undefined,
        });
        notes.push(`${alias} (${addr}): tcp${tcp.banner ? ` banner="${tcp.banner}"` : ""}`);
        return;
      }

      const proto =
        hp.explicitProto === "https" || hp.explicitProto === "http"
          ? hp.explicitProto
          : detectProto(hp.port, tcp.banner);

      if (proto !== "http" && proto !== "https") {
        store.upsertService({
          target_alias: alias,
          host: hp.host,
          port: hp.port,
          proto,
          banner: tcp.banner || undefined,
        });
        notes.push(`${alias} (${addr}): ${proto}${tcp.banner ? ` banner="${tcp.banner}"` : ""}`);
        return;
      }

      const base = `${proto}://${hp.host}:${hp.port}`;
      const targetSignal = AbortSignal.timeout(PREFLIGHT_TIMEOUT_MS);
      const rootProbeSignal = AbortSignal.timeout(ROOT_HTTP_PROBE_TIMEOUT_MS);
      let targetWafDetected = false;
      try {
        const rootRes = await fetch(`${base}/`, { signal: rootProbeSignal });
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
        // 明文 HTTP（或标准证书 HTTPS）探活失败后，补做一次被动 TLS+SNI 握手探测，
        // 准确区分 TLS 封装交互端口与纯明文 TCP，绝不再把非 HTTP 端口误标为 proto="http"。
        const tlsRes = await tlsBannerProbe(hp.host, hp.port);
        if (tlsRes.ok) {
          store.upsertService({
            target_alias: alias,
            host: hp.host,
            port: hp.port,
            proto: proto === "https" ? "https" : "tls",
            banner: tlsRes.banner || undefined,
          });
          notes.push(formatTlsNote(tlsRes));
        } else {
          store.upsertService({
            target_alias: alias,
            host: hp.host,
            port: hp.port,
            proto: "tcp",
            banner: tcp.banner || undefined,
          });
          notes.push(
            `${alias} (${addr}): TCP open (non-HTTP, non-TLS${tcp.banner ? `, banner="${tcp.banner}"` : ""})`,
          );
        }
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

    if (
      saved.endsWith(".zip") ||
      saved.endsWith(".tar.gz") ||
      saved.endsWith(".tgz") ||
      saved.endsWith(".tar.xz") ||
      saved.endsWith(".txz")
    ) {
      try {
        const subDir = path.join(store.roDir, `${path.basename(saved)}_extracted`);
        const entries = safeExtractArchive(saved, subDir);
        notes.push(`extracted ${path.basename(saved)} (${entries.length} entries) -> ro/${path.basename(subDir)}/`);
        if (entries.some((e) => e.endsWith(".jar") || e.endsWith(".java"))) detectedJava = true;
      } catch (err) {
        notes.push(`archive extraction skipped (${path.basename(saved)}): ${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (saved.endsWith(".xz")) {
      try {
        const entries = safeExtractArchive(saved, store.roDir);
        const extractedName = entries[0];
        if (extractedName) {
          const extractedPath = path.join(store.roDir, extractedName);
          const extractedKind = inspectLocalFile(extractedPath);
          if (/ELF/i.test(extractedKind)) detectedBinary = true;
          notes.push(`extracted ${path.basename(saved)} -> ro/${extractedName} (${extractedKind})`);
        }
      } catch (err) {
        notes.push(`downloaded ${path.basename(saved)} (${kind}) -> ro/ (xz extract skipped: ${err instanceof Error ? err.message : String(err)})`);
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

  // Discover local reachable callback IP (for OOB/webhook debugging) & truthfully verified tools
  let localCallbackIp: string | null = null;
  const firstHp = started.container_addr[0] ? parseHostPort(started.container_addr[0]) : null;
  if (firstHp) {
    localCallbackIp = await detectReachableLocalIp(firstHp.host, firstHp.port);
  }
  const caps = probeToolCapabilities();
  const envParts = [
    ...(localCallbackIp ? [`callback_ip=${localCallbackIp}`] : []),
    ...formatDomainToolsForBriefing(domain, caps),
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
