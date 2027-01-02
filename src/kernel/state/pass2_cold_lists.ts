/**
 * Pass 2 开局三张冷清单（零 Pass 1 叙事）：
 * 1) 手里已有的硬筹码（凭据/立足点/内网主机/原语/里程碑/PoC 文件）；
 * 2) Pass 1 完全没碰过或只碰过 1-2 次的攻击面（低覆盖端点、未试 HTTP 方法、非 HTTP 端口、
 *    静态冷文件与冷门查询参数）；
 * 3) 死胡同与硬禁区（含被证据门禁隔离的缺字段 dead_end，绝不伪装成 Open Lead）。
 *
 * 输出完全由磁盘上的 assets.json、attempts.jsonl 与 Pinwhy 死胡同节点确定性派生，
 * 不引用 checkpoint、Open Leads、Findings 或 Lead 复盘文，避免 Pass 2 被旧叙事再次锚定。
 */
import { replay } from "../../../src/vendor/pinwhy-core/lib/core.js";
import { readCoverageBuckets, formatStatusSummary, type CoverageBucket } from "./attempt_coverage.js";
import type { AssetRegistry, AttemptAsset } from "../core/types.js";

const COMMON_HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"] as const;
const STATIC_FILE_EXT_RE = /\.(?:js|css|map|json|xml|txt|bak|old|zip|tar|gz|tgz|env|git|yml|yaml|ini|conf|cfg|sql|db|log|html?)$/i;
const NON_HTTP_PORT_HINTS = new Set([22, 53, 80, 443, 445, 1433, 1521, 2049, 2375, 3000, 3306, 5432, 6379, 8000, 8080, 8081, 8443, 9000, 9200, 11211, 27017]);

export interface Pass2ColdListInput {
  challengeDir: string;
  assets: AssetRegistry;
  acceptedFlags: number;
}

function pathOf(endpoint: string): string {
  const raw = String(endpoint ?? "").trim();
  if (!raw) return "";
  const noScheme = raw.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, "");
  return noScheme.split("?")[0].slice(0, 180);
}

function queryKeysOf(endpoint: string): string[] {
  const idx = endpoint.indexOf("?");
  if (idx < 0) return [];
  return endpoint
    .slice(idx + 1)
    .split("&")
    .map((p) => p.split("=")[0]?.trim())
    .filter((k): k is string => Boolean(k))
    .slice(0, 8);
}

function formatBucketLine(b: CoverageBucket): string {
  const statusText = formatStatusSummary(b.statuses);
  return `- [${b.technique}] ${b.target} · attempts=${b.attempts} · statuses=${statusText}`;
}

function pushLimited(lines: string[], items: string[], max: number): void {
  for (const line of items.slice(0, max)) lines.push(line);
  if (items.length > max) lines.push(`- ... [+${items.length - max} more similar item(s)]`);
}

export function renderPass2ColdLists(input: Pass2ColdListInput): string {
  const { challengeDir, assets, acceptedFlags } = input;
  const epoch = assets.instance_epoch;
  // 冷清单问的是「Pass 1 到底碰过什么」：必须跨所有 Epoch 聚合，否则 Pass 2 换容器递增 epoch 后
  // 会把 Pass 1 已反复打过的端点误报成 untouched / 0 attempts
  const { attempts, buckets } = readCoverageBuckets(challengeDir, assets, "all");
  const lines: string[] = [];
  lines.push(`# Pass 2 Cold Lists: ${assets.unique_code} (epoch=${epoch}, flags=${acceptedFlags}/${assets.flag_count})`);

  // --- 1. Hard assets in hand -------------------------------------------------
  lines.push("\n## 1. Hard Assets In Hand");
  let hardCount = 0;
  const activeTargets = assets.targets.filter((t) => t.active && t.epoch === epoch);
  if (activeTargets.length > 0) {
    hardCount += activeTargets.length;
    lines.push(`- Targets: ${activeTargets.map((t) => `${t.alias}=${t.addr}`).join(", ")}`);
  }

  const creds = assets.credentials
    .filter((c) => c.epoch === undefined || c.epoch === epoch)
    .sort((a, b) => Number(b.ts ?? 0) - Number(a.ts ?? 0));
  if (creds.length > 0) {
    hardCount += creds.length;
    for (const c of creds.slice(0, 16)) {
      const stale = c.epoch !== undefined && c.epoch !== epoch ? " [prev-epoch]" : "";
      lines.push(`- Credential [${c.kind}] ${c.principal} / ${c.secret} @ ${c.scope}${stale}`);
    }
  }

  const pivots = (assets.pivots ?? []).filter((p) => p.epoch === epoch);
  if (pivots.length > 0) {
    hardCount += pivots.length;
    for (const p of pivots.slice(0, 12)) {
      const extra = [
        p.via ? `via=${p.via}` : "",
        p.pty_session ? `pty=${p.pty_session}` : "",
        p.reachable_subnets?.length ? `subnets=${p.reachable_subnets.join(",")}` : "",
        p.flags_claimed ? `flags=${p.flags_claimed}` : "",
        p.note ? `note=${p.note.slice(0, 80)}` : "",
      ]
        .filter(Boolean)
        .join(" ");
      lines.push(`- Foothold ${p.host} [${p.access}]${extra ? ` ${extra}` : ""}`);
    }
  }

  const hosts = assets.internal_hosts
    .filter((h) => h.epoch === epoch)
    .sort((a, b) => (b.ports?.length ?? 0) - (a.ports?.length ?? 0) || b.ts - a.ts);
  if (hosts.length > 0) {
    hardCount += hosts.length;
    for (const h of hosts.slice(0, 16)) {
      lines.push(`- Internal host ${h.ip}${h.ports?.length ? ` ports=[${h.ports.join(",")}]` : ""} (${h.source})`);
    }
  }

  // 注：主分支 ADR-0013 已移除 primitives/milestones 资产类型（诚实单窗预算），硬筹码以凭据/立足点/内网主机/PoC 为准。
  const pocs = Array.from(new Set(assets.pocs ?? []));
  if (pocs.length > 0) {
    hardCount += pocs.length;
    for (const p of pocs.slice(-10)) lines.push(`- File/PoC ${p}`);
  }

  if (hardCount === 0) lines.push("- (none recorded)");

  // --- 2. Untouched or lightly touched surface -------------------------------
  lines.push("\n## 2. Untouched or Lightly Touched Surface");
  const lowBuckets = buckets.filter((b) => b.attempts <= 2);
  lines.push(
    `- Coverage: ${attempts.length} logged attempts · ${buckets.length} (target, technique) buckets · ${lowBuckets.length} low-coverage bucket(s) · ${assets.endpoints.length} discovered endpoint(s) · ${assets.services.length} service(s)`,
  );

  const attemptsByPathMethod = new Map<string, AttemptAsset[]>();
  const methodsByPath = new Map<string, Set<string>>();
  const attemptsByPath = new Map<string, AttemptAsset[]>();
  for (const a of attempts) {
    const p = pathOf(a.endpoint);
    const method = String(a.method ?? "HTTP").toUpperCase();
    const pmKey = `${method}\u0000${p}`;
    const list = attemptsByPathMethod.get(pmKey) ?? [];
    list.push(a);
    attemptsByPathMethod.set(pmKey, list);
    const pathList = attemptsByPath.get(p) ?? [];
    pathList.push(a);
    attemptsByPath.set(p, pathList);
    const methodSet = methodsByPath.get(p) ?? new Set<string>();
    methodSet.add(method);
    methodsByPath.set(p, methodSet);
  }

  const endpointKeys = new Set<string>();
  const endpointPathSet = new Set<string>();
  const endpointMethodMap = new Map<string, Set<string>>();
  for (const ep of assets.endpoints) {
    const p = pathOf(ep.path);
    if (!p) continue;
    const method = String(ep.method ?? "HTTP").toUpperCase();
    endpointPathSet.add(p);
    const mm = endpointMethodMap.get(p) ?? new Set<string>();
    mm.add(method);
    endpointMethodMap.set(p, mm);
    const key = `${method}\u0000${p}`;
    if (endpointKeys.has(key)) continue;
    endpointKeys.add(key);
  }
  for (const a of attempts) {
    const p = pathOf(a.endpoint);
    if (p) endpointPathSet.add(p);
  }

  const untouchedEndpoints: string[] = [];
  const lightlyTouchedEndpoints: string[] = [];
  const staticColdFiles: string[] = [];
  const queryColdResources: string[] = [];
  for (const key of endpointKeys) {
    const [method, p] = key.split("\u0000");
    const list = attemptsByPathMethod.get(key) ?? [];
    const count = list.length;
    if (count === 0) untouchedEndpoints.push(`- Untouched endpoint [${method}] ${p}`);
    else if (count <= 2) lightlyTouchedEndpoints.push(`- Lightly touched [${method}] ${p} · attempts=${count}`);
    if (count <= 2 && STATIC_FILE_EXT_RE.test(p)) {
      staticColdFiles.push(`- Static/cold file [${method}] ${p} · attempts=${count}`);
    }
  }
  for (const p of endpointPathSet) {
    const keys = queryKeysOf(p);
    if (keys.length === 0) continue;
    const count = (attemptsByPath.get(pathOf(p)) ?? []).length;
    if (count <= 2) {
      queryColdResources.push(`- Cold query surface ${pathOf(p)}?${keys.join("&")} · path attempts=${count}`);
    }
  }

  const missingMethods: string[] = [];
  for (const p of endpointPathSet) {
    const tried = methodsByPath.get(p) ?? new Set<string>();
    const untried = COMMON_HTTP_METHODS.filter((m) => !tried.has(m));
    if (untried.length > 0 && untried.length < COMMON_HTTP_METHODS.length) {
      missingMethods.push(`- Untried HTTP methods on ${p}: ${untried.join(",")}`);
    }
  }

  const otherServices: string[] = [];
  for (const s of assets.services.filter((x) => x.epoch === epoch)) {
    const proto = String(s.proto ?? "").toLowerCase();
    if (!proto.includes("http") || !NON_HTTP_PORT_HINTS.has(s.port)) {
      otherServices.push(`- Non-HTTP/other service ${s.host}:${s.port}/${s.proto}${s.banner ? ` · ${s.banner.slice(0, 80)}` : ""} (no HTTP ledger match)`);
    }
  }
  for (const h of hosts) {
    for (const port of h.ports ?? []) {
      otherServices.push(`- Internal port ${h.ip}:${port} (no HTTP ledger match)`);
    }
  }

  const surfaceSections: Array<[string, string[]]> = [
    ["Untouched endpoints", untouchedEndpoints],
    ["Lightly touched endpoints (<=2 attempts)", lightlyTouchedEndpoints],
    ["Untried HTTP methods", missingMethods],
    ["Non-HTTP ports / services", otherServices],
    ["Static / cold files", staticColdFiles],
    ["Cold query parameters", queryColdResources],
  ];
  let surfaceCount = 0;
  for (const [label, items] of surfaceSections) {
    if (items.length === 0) continue;
    surfaceCount += items.length;
    lines.push(`### ${label}`);
    pushLimited(lines, items, 12);
  }
  if (surfaceCount === 0) {
    lines.push("- (none detected: all recorded surfaces have >2 attempts or no extra ports/services were discovered)");
  } else {
    lines.push("### Low-coverage (target, technique) buckets");
    pushLimited(lines, lowBuckets.slice(0, 15).map(formatBucketLine), 15);
  }

  // --- 3. Dead ends and hard forbidden repeats -------------------------------
  lines.push("\n## 3. Dead Ends & Forbidden Repeats (Do NOT Re-open)");
  if (assets.forbidden_hosts.length > 0) {
    lines.push(`- Forbidden hosts (scope): ${assets.forbidden_hosts.slice(0, 20).join(", ")}`);
  }
  const graph = replay(challengeDir);
  const deadNodes = Object.values(graph.nodes)
    .filter((n) => n.status === "dead" || n.status === "refuted")
    .sort((a, b) => Number(b.ts ?? 0) - Number(a.ts ?? 0));
  if (deadNodes.length === 0) {
    lines.push("- (no dead ends recorded)");
  } else {
    for (const n of deadNodes.slice(0, 30)) {
      const quarantined = String(n.detail ?? "").includes("[VerifierGate] Quarantined") ? " [QUARANTINED]" : "";
      const scope = n.excluded_scope ? ` | excluded=${String(n.excluded_scope).slice(0, 120)}` : "";
      const target = n.target_scope ? ` | target=${String(n.target_scope).slice(0, 90)}` : "";
      const failure = n.failure_class ? ` | failure=${String(n.failure_class)}` : "";
      const detail = n.detail ? ` | ${String(n.detail).replace(/\s+/g, " ").slice(0, 140)}` : "";
      lines.push(`- [${n.id}]${quarantined} ${String(n.title ?? "").slice(0, 160)}${target}${failure}${scope}${detail}`);
    }
    if (deadNodes.length > 30) lines.push(`- ... [+${deadNodes.length - 30} older dead end(s) in Pinwhy]`);
  }

  return lines.join("\n");
}