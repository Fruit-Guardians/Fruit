import fs from "node:fs";
import path from "node:path";
import {
  buildAgentContext,
  replay,
  type PinwhyNode,
} from "../../vendor/pinwhy-core/lib/core.js";
import type { SharedPtyInfo } from "./pty_tool.js";
import type { AssetRegistry } from "./types.js";

export interface HotColdPartition {
  hotIds: Set<string>;
  hotFacts: PinwhyNode[];
  coldFacts: PinwhyNode[];
  hotDeadEnds: PinwhyNode[];
  coldDeadEnds: PinwhyNode[];
}

/**
 * 纯函数冷热图拓扑分区（Cold-Graph Partitioning）：
 * 仅从活跃意图（open/active 的 intent）和 finding 出发，沿有向依赖边（adjacencyOut）上溯，
 * 可达节点标记为 HOT（快照中优先保留、绝不因条数超限被截断），遇到 dead/refuted/superseded 边界即止；
 * 不从根节点 goal 出发，避免无关冷事实被错误加热。
 */
export function partitionHotColdNodes(
  nodes: Record<string, PinwhyNode>,
  edges: Record<string, { from: string; to: string; kind: string }>,
): HotColdPartition {
  const hotIds = new Set<string>();
  const adjacencyOut = new Map<string, string[]>();

  for (const e of Object.values(edges ?? {})) {
    if (!nodes[e.from] || !nodes[e.to]) continue;
    const outList = adjacencyOut.get(e.from) ?? [];
    outList.push(e.to);
    adjacencyOut.set(e.from, outList);
  }

  const stack: string[] = [];
  for (const n of Object.values(nodes)) {
    if (
      (n.type === "intent" && (n.status === "open" || n.status === "active")) ||
      n.type === "finding"
    ) {
      stack.push(n.id);
    }
  }

  // 沿有向依赖边（如 intent --derived-from--> fact）上溯，遇到已终结节点立即停止
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (hotIds.has(cur)) continue;
    hotIds.add(cur);
    const curNode = nodes[cur];
    if (
      curNode &&
      (curNode.status === "dead" || curNode.status === "refuted" || curNode.status === "superseded")
    ) {
      continue;
    }
    for (const next of adjacencyOut.get(cur) ?? []) {
      if (!hotIds.has(next)) stack.push(next);
    }
  }

  const byNewest = (a: PinwhyNode, b: PinwhyNode) => (b.ts ?? 0) - (a.ts ?? 0);
  const hotFacts: PinwhyNode[] = [];
  const coldFacts: PinwhyNode[] = [];
  const hotDeadEnds: PinwhyNode[] = [];
  const coldDeadEnds: PinwhyNode[] = [];

  for (const n of Object.values(nodes)) {
    if (n.type === "fact" || n.status === "confirmed") {
      if (hotIds.has(n.id)) hotFacts.push(n);
      else coldFacts.push(n);
    } else if (n.status === "dead" || n.status === "refuted") {
      if (hotIds.has(n.id)) hotDeadEnds.push(n);
      else coldDeadEnds.push(n);
    }
  }

  hotFacts.sort(byNewest);
  coldFacts.sort(byNewest);
  hotDeadEnds.sort(byNewest);
  coldDeadEnds.sort(byNewest);

  return { hotIds, hotFacts, coldFacts, hotDeadEnds, coldDeadEnds };
}

export interface SnapshotRenderInput {
  challengeDir: string;
  assets: AssetRegistry;
  acceptedFlags: number;
  budgetTokens: number;
  focusIntentId?: string;
  reusableWorkerFiles: string[];
  staleToActiveIpMap: Map<string, string>;
  liveSharedPtys?: SharedPtyInfo[];
  /** full=完整图谱快照；assets_only=去锚定中间态：只保留硬资产、最高能力、阻塞异常与有作用域已试手段 */
  mode?: "full" | "assets_only";
}

function splitAuthorityHostPort(raw: string): { hostPort: string; host: string } {
  const authority = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split(/[/?#]/)[0].trim();
  if (!authority) return { hostPort: "", host: "" };
  const v6 = /^(\[[0-9a-f:.]+\])(?::(\d+))?$/i.exec(authority);
  if (v6) return { hostPort: v6[2] ? `${v6[1]}:${v6[2]}` : v6[1], host: v6[1] };
  const colonIdx = authority.lastIndexOf(":");
  const hasPort = colonIdx > 0 && /^\d+$/.test(authority.slice(colonIdx + 1));
  return { hostPort: authority, host: hasPort ? authority.slice(0, colonIdx) : authority };
}

function isLoopbackHostToken(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h.startsWith("127.");
}

/**
 * 构建「旧 Epoch 逻辑靶机 (host:port / host) -> 当前活跃 Epoch 同别名靶机」映射表（支持 `[ipv6]:port` 与 `host:port`）：
 * 若旧地址恰好仍属于当前活跃集合，跳过改写防止跨 Epoch 复用/互换误伤。
 */
export function buildStaleToActiveIpMap(
  targets: AssetRegistry["targets"],
  currentEpoch: number,
): Map<string, string> {
  const activeByAlias = new Map<string, { hostPort: string; host: string }>();
  const activeTokens = new Set<string>();
  for (const t of targets) {
    if (t.active && t.epoch === currentEpoch) {
      const parsed = splitAuthorityHostPort(t.addr);
      if (parsed.host) {
        activeByAlias.set(t.alias, parsed);
        activeTokens.add(parsed.host);
        activeTokens.add(parsed.hostPort);
      }
    }
  }
  const remap = new Map<string, string>();
  for (const t of targets) {
    if (t.active && t.epoch === currentEpoch) continue;
    const oldA = splitAuthorityHostPort(t.addr);
    const newA = activeByAlias.get(t.alias);
    if (!oldA.host || !newA) continue;
    if (oldA.hostPort !== newA.hostPort && !activeTokens.has(oldA.hostPort)) remap.set(oldA.hostPort, newA.hostPort);
    if (oldA.host !== newA.host && !activeTokens.has(oldA.host)) remap.set(oldA.host, newA.host);
  }
  return remap;
}

/**
 * 单次词边界主机/IP 改写原语（完整转义正则元字符并兼容 `[ipv6]` 与 `host:port`，防前缀部分匹配误伤）。
 */
export function applyHostRewriteMap(text: string, rewriteMap: Map<string, string>): string {
  if (!text || rewriteMap.size === 0) return text;
  const pattern = Array.from(rewriteMap.keys())
    .sort((a, b) => b.length - a.length)
    .map((ip) => ip.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  return text.replace(
    new RegExp(`(?<![a-zA-Z0-9._:-])(?:${pattern})(?![a-zA-Z0-9._-])`, "g"),
    (m) => rewriteMap.get(m) ?? m,
  );
}

/**
 * 跨 Epoch 历史文本主机规范化（单一事实源，供快照渲染、Pass 2 交接与 Critic 简报共用）：
 * - 将旧 Epoch 靶机（`targets` / `services`）的临时容器 IP/端口确定性改写为当前 Epoch 同别名的新地址；
 * - 若旧别名在当前 Epoch 已不存在且非回环/非活跃主机，替换为 `[EXPIRED_PRIOR_EPOCH_HOST]`，彻底消除旧容器 IP 污染导致越界/误判。
 */
export function canonicalizePriorEpochText(
  text: string,
  assets: Pick<AssetRegistry, "targets" | "services" | "instance_epoch">,
): string {
  if (!text || (assets.instance_epoch ?? 0) <= 1) return text;
  const currentEpoch = assets.instance_epoch;
  const remap = buildStaleToActiveIpMap(assets.targets ?? [], currentEpoch);

  const activeByAlias = new Map<string, { hostPort: string; host: string }>();
  const activeTokens = new Set<string>();
  for (const t of assets.targets ?? []) {
    if (t.active && t.epoch === currentEpoch) {
      const parsed = splitAuthorityHostPort(t.addr);
      if (parsed.host) {
        activeByAlias.set(t.alias, parsed);
        activeTokens.add(parsed.host);
        activeTokens.add(parsed.hostPort);
      }
    }
  }

  for (const t of assets.targets ?? []) {
    if (t.active && t.epoch === currentEpoch) continue;
    const oldA = splitAuthorityHostPort(t.addr);
    if (!oldA.host || isLoopbackHostToken(oldA.host)) continue;
    if (!activeByAlias.has(t.alias)) {
      if (!activeTokens.has(oldA.hostPort) && !remap.has(oldA.hostPort)) {
        remap.set(oldA.hostPort, "[EXPIRED_PRIOR_EPOCH_HOST]");
      }
      if (!activeTokens.has(oldA.host) && !remap.has(oldA.host)) {
        remap.set(oldA.host, "[EXPIRED_PRIOR_EPOCH_HOST]");
      }
    }
  }

  for (const svc of assets.services ?? []) {
    if (svc.epoch >= currentEpoch) continue;
    const oldHost = (svc.host ?? "").trim();
    if (!oldHost || isLoopbackHostToken(oldHost) || activeTokens.has(oldHost)) continue;
    const newA = activeByAlias.get(svc.target_alias);
    const oldHostPort = svc.port ? `${oldHost}:${svc.port}` : "";
    if (newA) {
      if (oldHostPort && !activeTokens.has(oldHostPort) && !remap.has(oldHostPort)) {
        remap.set(oldHostPort, `${newA.host}:${svc.port}`);
      }
      if (!remap.has(oldHost)) {
        remap.set(oldHost, newA.host);
      }
    } else {
      if (oldHostPort && !activeTokens.has(oldHostPort) && !remap.has(oldHostPort)) {
        remap.set(oldHostPort, "[EXPIRED_PRIOR_EPOCH_HOST]");
      }
      if (!remap.has(oldHost)) {
        remap.set(oldHost, "[EXPIRED_PRIOR_EPOCH_HOST]");
      }
    }
  }

  return applyHostRewriteMap(text, remap);
}

/**
 * 列出历史 Worker 目录（深度 1）下可复用的脚本源码文件，供后续波次/Pass 2 快照引用；
 * 仅索引代码后缀（.py/.sh/.js/.ts/.c/.go），故意排除易过期的 .txt/.json/.out 状态文件。
 */
export function scanReusableWorkerFiles(workersDir: string, limit = 12): string[] {
  if (!fs.existsSync(workersDir)) return [];
  const allowedExt = new Set([".py", ".sh", ".js", ".ts", ".c", ".go"]);
  const found: Array<{ rel: string; mtimeMs: number }> = [];
  let workerDirs: fs.Dirent[];
  try {
    workerDirs = fs.readdirSync(workersDir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const wd of workerDirs) {
    if (!wd.isDirectory() || wd.name.startsWith(".")) continue;
    const wPath = path.join(workersDir, wd.name);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(wPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isFile() || e.name.startsWith(".")) continue;
      const ext = path.extname(e.name).toLowerCase();
      if (!allowedExt.has(ext)) continue;
      try {
        const st = fs.statSync(path.join(wPath, e.name));
        found.push({ rel: `../${wd.name}/${e.name}`, mtimeMs: st.mtimeMs });
      } catch {
        // Ignore disappeared file
      }
    }
  }
  return found
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, limit)
    .map((f) => f.rel);
}

/**
 * 纯只读快照投影：将 Pinwhy 认知图谱与 AssetRegistry 压缩渲染为约 2.5~3.5KB 的攻防简报，
 * 按冷热图优先级排序（HOT 事实置顶、多余冷死胡同折叠为一行摘要），并执行单次词边界跨 Epoch IP 改写。
 */
export function renderChallengeSnapshot(input: SnapshotRenderInput): string {
  const {
    challengeDir,
    assets,
    acceptedFlags,
    budgetTokens,
    focusIntentId,
    reusableWorkerFiles,
    staleToActiveIpMap,
    liveSharedPtys,
    mode = "full",
  } = input;
  const assetsOnly = mode === "assets_only";

  const g = replay(challengeDir);
  const packet = buildAgentContext(g, { budgetTokens });
  const latestCheckpoint = Object.values(g.checkpoints ?? {}).sort(
    (a, b) => Number(b.at ?? b.ts ?? 0) - Number(a.at ?? a.ts ?? 0),
  )[0];

  const lines: string[] = [];
  lines.push(
    `# Challenge Snapshot: ${assets.unique_code} (epoch=${assets.instance_epoch}, flags=${acceptedFlags}/${assets.flag_count})`,
  );

  if (latestCheckpoint) {
    lines.push(`\n## Latest Checkpoint\n- ${latestCheckpoint.summary}`);
  }

  const activeTargets = assets.targets.filter((t) => t.active && t.epoch === assets.instance_epoch);
  if (activeTargets.length) {
    lines.push(`\n## Active Targets (epoch ${assets.instance_epoch})`);
    for (const t of activeTargets) lines.push(`- ${t.alias}: ${t.addr}`);
  }

  // 多目标任务置顶已验收目标台账，避免后续 Worker/Lead 失忆后重复攻坚已经验收过的旧目标
  const acceptedRecords = (assets.flags ?? []).filter((f) => f.status === "accepted");
  if (assets.flag_count > 1 && acceptedRecords.length > 0) {
    lines.push(
      `\n## Accepted Objectives (${acceptedRecords.length}/${assets.flag_count} Claimed — Do NOT Re-Harvest)`,
    );
    acceptedRecords.forEach((f, idx) => {
      const val = String(f.flag_value ?? "");
      const preview = val.length > 14 ? `${val.slice(0, 8)}...${val.slice(-5)}` : val;
      lines.push(`- #${idx + 1} \`${preview}\` (via ${f.source})`);
    });
  }

  const activePrimitives = (assets.primitives ?? []).filter((p) => p.epoch === assets.instance_epoch);
  if (activePrimitives.length) {
    lines.push(`\n## Verified Primitives (epoch ${assets.instance_epoch} — Reuse Immediately)`);
    for (const p of activePrimitives.slice(-6)) {
      lines.push(`- [${p.kind}] ${p.summary}\n  cmd: \`${p.command}\``);
    }
  }

  if (focusIntentId && g.nodes[focusIntentId]) {
    const adj = new Map<string, Array<{ id: string; rel: string }>>();
    for (const edge of Object.values(g.edges ?? {})) {
      if (!adj.has(edge.from)) adj.set(edge.from, []);
      if (!adj.has(edge.to)) adj.set(edge.to, []);
      adj.get(edge.from)!.push({ id: edge.to, rel: edge.kind });
      adj.get(edge.to)!.push({ id: edge.from, rel: edge.kind });
    }
    const visited = new Set<string>([focusIntentId]);
    let frontier = [focusIntentId];
    const relatedLines: string[] = [];
    for (let hop = 1; hop <= 2 && frontier.length > 0; hop++) {
      const next: string[] = [];
      for (const cur of frontier) {
        for (const link of adj.get(cur) ?? []) {
          if (visited.has(link.id)) continue;
          visited.add(link.id);
          next.push(link.id);
          const node = g.nodes[link.id];
          if (!node) continue;
          relatedLines.push(
            `- (${link.rel}, ${node.type}/${node.status ?? "open"}) [${node.id}] ${node.title}${node.detail ? ` — ${String(node.detail).slice(0, 120)}` : ""}`,
          );
        }
      }
      frontier = next;
    }
    if (relatedLines.length > 0) {
      lines.push(`\n## Focus Subgraph for Intent [${focusIntentId}]`, ...relatedLines.slice(0, 10));
    }
  }

  if (!assetsOnly && assets.endpoints.length) {
    lines.push(`\n## Discovered Endpoints`);
    for (const ep of assets.endpoints.slice(-30)) {
      const statusStr = ep.status !== undefined ? ` (${ep.status})` : "";
      const noteStr = ep.note ? ` — ${ep.note.slice(0, 100)}` : "";
      lines.push(`- [${ep.method}] ${ep.path}${statusStr}${noteStr}`);
    }
  }

  if (assets.credentials.length) {
    lines.push(`\n## Credentials`);
    // 按时效与持久性排序：当前 Epoch 凭据与静态凭据（password/ssh_key/jwt/api_key）置顶，旧 Epoch 临时 Cookie 沉底
    const sortedCreds = [...assets.credentials].sort((a, b) => {
      const aCur = a.epoch === undefined || a.epoch === assets.instance_epoch ? 1 : 0;
      const bCur = b.epoch === undefined || b.epoch === assets.instance_epoch ? 1 : 0;
      if (aCur !== bCur) return bCur - aCur;
      const aStatic = a.kind.toLowerCase() === "cookie" ? 0 : 1;
      const bStatic = b.kind.toLowerCase() === "cookie" ? 0 : 1;
      if (aStatic !== bStatic) return bStatic - aStatic;
      return b.ts - a.ts;
    });
    for (const c of sortedCreds.slice(0, 20)) {
      const staleTag =
        c.epoch !== undefined && c.epoch !== assets.instance_epoch ? " (prev-epoch, re-obtain)" : "";
      lines.push(`- [${c.kind}] ${c.principal} / ${c.secret} @ ${c.scope}${staleTag}`);
    }
  }

  const activeMilestones = (assets.milestones ?? []).filter((m) => m.epoch === assets.instance_epoch);
  if (activeMilestones.length) {
    lines.push(`\n## Live Milestones (epoch ${assets.instance_epoch})`);
    for (const m of activeMilestones.slice(-10)) {
      lines.push(`- [${m.kind}] ${m.summary} (${m.source})`);
    }
  }

  const livePtyNames = new Set((liveSharedPtys ?? []).map((s) => s.name));
  const activePivots = (assets.pivots ?? []).filter((p) => p.epoch === assets.instance_epoch);
  if (activePivots.length) {
    lines.push(`\n## Pivot & Foothold Topology (epoch ${assets.instance_epoch})`);
    for (const p of activePivots.slice(-16)) {
      // 确定性死活对账：用 L0 实测的 liveSharedPtys 校验 Conclude 记录的 pty_session，避免下波对着已断开隧道空耗轮次
      const ptyTag = p.pty_session
        ? liveSharedPtys !== undefined
          ? livePtyNames.has(p.pty_session)
            ? `pty=${p.pty_session}(live)`
            : `pty=${p.pty_session}(dead-reopen)`
          : `pty=${p.pty_session}`
        : "";
      const parts = [
        `${p.host} [${p.access}]`,
        p.via ? `via=${p.via}` : "",
        ptyTag,
        p.reachable_subnets?.length ? `subnets=[${p.reachable_subnets.join(",")}]` : "",
        p.flags_claimed !== undefined && p.flags_claimed > 0 ? `flags=${p.flags_claimed}` : "",
        p.note ? `— ${p.note.slice(0, 90)}` : "",
      ].filter(Boolean);
      lines.push(`- ${parts.join(" ")}`);
    }
  }

  if (liveSharedPtys && liveSharedPtys.length > 0) {
    lines.push(`\n## Live Shared PTYs (scope='shared' — Reuse Directly)`);
    for (const s of liveSharedPtys) {
      lines.push(`- [${s.name}] cmd=${s.command}${s.preview ? ` | tail: "${s.preview}"` : ""}`);
    }
  }

  // 内网主机渲染上限（20 条）：优先展示带开放端口信息的活跃主机，超出部分折叠为单行计数防止快照膨胀
  const activeInternal = assets.internal_hosts
    .filter((h) => h.epoch === assets.instance_epoch)
    .sort((a, b) => (b.ports?.length ?? 0) - (a.ports?.length ?? 0) || b.ts - a.ts);
  if (activeInternal.length) {
    lines.push(`\n## Internal Hosts (epoch ${assets.instance_epoch})`);
    const visibleHosts = activeInternal.slice(0, 20);
    for (const h of visibleHosts) {
      lines.push(`- ${h.ip}${h.ports?.length ? ` ports=[${h.ports.join(",")}]` : ""} (${h.source})`);
    }
    if (activeInternal.length > visibleHosts.length) {
      lines.push(`- ... [+${activeInternal.length - visibleHosts.length} additional internal host(s) in assets.json]`);
    }
  }

  const blockingAnomalies = Object.values(g.nodes)
    .filter(
      (n) =>
        n.status !== "dead" &&
        n.status !== "refuted" &&
        n.status !== "superseded" &&
        (n.type === "finding" || String(n.title ?? "").startsWith("[BLOCKING") || (n.tags ?? []).includes("blocking_anomaly")),
    )
    .sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0));
  if (blockingAnomalies.length) {
    lines.push(`\n## Blocking Anomalies (Explain Causality First — Do Not Blindly Expand Fuzzing)`);
    for (const n of blockingAnomalies.slice(0, assetsOnly ? 3 : 5)) {
      lines.push(`- [${n.id}] ${n.title}${n.detail ? ` — ${String(n.detail).slice(0, 220)}` : ""}`);
    }
  }

  const hc = partitionHotColdNodes(g.nodes, g.edges ?? {});
  const allDeadEnds = [...hc.hotDeadEnds, ...hc.coldDeadEnds];
  if (assetsOnly) {
    const scopedDead = allDeadEnds.filter((n) => String(n.excluded_scope ?? "").trim().length >= 4);
    if (scopedDead.length) {
      lines.push(`\n## Scoped Tried Methods (Do NOT Repeat These Exact Attempts)`);
      for (const n of scopedDead.slice(0, 8)) {
        lines.push(`- [${n.id}] [scope=${String(n.excluded_scope ?? "").slice(0, 120)}] ${n.title}`);
      }
    }
  } else if (allDeadEnds.length) {
    lines.push(`\n## Dead Ends (Do NOT Repeat)`);
    const visibleDead = allDeadEnds.slice(0, 16);
    for (const n of visibleDead) {
      const scope = String(n.excluded_scope ?? "").trim();
      lines.push(`- [${n.id}] ${n.title}${scope ? ` [scope=${scope.slice(0, 120)}]` : ""}${n.detail ? ` — ${String(n.detail).slice(0, 140)}` : ""}`);
    }
    if (allDeadEnds.length > visibleDead.length) {
      const folded = allDeadEnds.slice(visibleDead.length);
      const titles = folded.slice(0, 8).map((n) => n.title).join("; ");
      lines.push(`- ... [+${folded.length} cold dead-end(s) folded: ${titles.slice(0, 220)}]`);
    }
  }

  const orderedFacts = [...hc.hotFacts, ...hc.coldFacts];
  if (!assetsOnly && orderedFacts.length) {
    lines.push(`\n## Confirmed Facts`);
    for (const n of orderedFacts.slice(0, 30)) {
      const hotTag = hc.hotIds.has(n.id) ? "[HOT] " : "";
      lines.push(`- [${n.id}] ${hotTag}${n.title}${n.detail ? ` — ${String(n.detail).slice(0, 160)}` : ""}`);
    }
    if (orderedFacts.length > 30) {
      lines.push(`- ... [+${orderedFacts.length - 30} older cold fact(s) archived in Pinwhy]`);
    }
  }

  if (!assetsOnly && packet.findings?.length) {
    lines.push(`\n## Findings & Vulns`);
    for (const n of packet.findings.slice(0, 12)) {
      lines.push(`- [${n.id}] (${n.confidence ?? "suspected"}) ${n.title}`);
    }
  }

  const openThreads = (packet.openThreads ?? []).filter((n) => n.type !== "intent" && n.type !== "goal");
  if (!assetsOnly && openThreads.length) {
    lines.push(`\n## Open Leads & Unverified Threads`);
    for (const n of openThreads.slice(0, 15)) {
      lines.push(`- [${n.id}] ${n.title}${n.detail ? ` — ${String(n.detail).slice(0, 150)}` : ""}`);
    }
  }

  const intents = Object.values(g.nodes).filter(
    (n) => n.type === "intent" && (n.status === "open" || n.status === "active"),
  );
  if (intents.length) {
    lines.push(`\n## Active / Open Intents`);
    for (const i of intents.slice(0, 10)) {
      lines.push(`- [${i.id}] (${i.status}) ${i.title}`);
    }
  }

  const activeAttempts = (assets.attempts ?? []).filter((a) => a.epoch === assets.instance_epoch);
  if (!assetsOnly && activeAttempts.length) {
    lines.push(`\n## Attempt Ledger (epoch ${assets.instance_epoch})`);
    for (const a of activeAttempts.slice(-25)) {
      const st = a.status !== undefined ? ` (${a.status})` : "";
      const vc = a.vuln_class ? ` [${a.vuln_class}]` : "";
      lines.push(`- [${a.method ?? "HTTP"}] ${a.endpoint}${st}${vc} -> ${a.outcome}`);
    }
  }

  if (!assetsOnly && assets.pocs.length) {
    lines.push(`\n## PoC Artifacts\n- ${assets.pocs.slice(-8).join("\n- ")}`);
  }

  if (!assetsOnly && reusableWorkerFiles.length) {
    lines.push(`\n## Reusable Scripts & Files from Prior Workers\n- ${reusableWorkerFiles.join("\n- ")}`);
  }

  return applyHostRewriteMap(lines.join("\n"), staleToActiveIpMap);
}
