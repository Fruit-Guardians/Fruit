import {
  buildAgentContext,
  replay,
  type PinwhyNode,
} from "../../vendor/pinwhy-core/lib/core.js";
import type { AssetRegistry } from "./types.js";

export interface HotColdPartition {
  hotIds: Set<string>;
  hotFacts: PinwhyNode[];
  coldFacts: PinwhyNode[];
  hotDeadEnds: PinwhyNode[];
  coldDeadEnds: PinwhyNode[];
}

/**
 * Pure Cold-Graph partitioning:
 * Any node reachable via directed upstream dependencies from a live intent (open/active)
 * or active finding (e.g. intent --derived-from--> fact) is HOT and never truncated from snapshots;
 * settled unreferenced nodes (and nodes only linked to the root goal) are COLD.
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

  // Directed upstream walk (intent --derived-from--> fact) stopping at settled dead/refuted boundaries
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
}

/**
 * Pure read-only projection of Pinwhy cognitive graph + AssetRegistry into a compact
 * offensive briefing snapshot with Cold-Graph ordering and single-pass epoch IP remapping.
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
  } = input;

  const g = replay(challengeDir);
  const packet = buildAgentContext(g, { budgetTokens });
  const latestCheckpoint = Object.values(g.checkpoints ?? {}).sort((a, b) => b.ts - a.ts)[0];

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

  if (assets.endpoints.length) {
    lines.push(`\n## Discovered Endpoints`);
    for (const ep of assets.endpoints.slice(-30)) {
      const statusStr = ep.status !== undefined ? ` (${ep.status})` : "";
      const noteStr = ep.note ? ` — ${ep.note.slice(0, 100)}` : "";
      lines.push(`- [${ep.method}] ${ep.path}${statusStr}${noteStr}`);
    }
  }

  if (assets.credentials.length) {
    lines.push(`\n## Credentials`);
    for (const c of assets.credentials.slice(-20)) {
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

  const activeInternal = assets.internal_hosts.filter((h) => h.epoch === assets.instance_epoch);
  if (activeInternal.length) {
    lines.push(`\n## Internal Hosts (epoch ${assets.instance_epoch})`);
    for (const h of activeInternal) {
      lines.push(`- ${h.ip}${h.ports?.length ? ` ports=[${h.ports.join(",")}]` : ""} (${h.source})`);
    }
  }

  const hc = partitionHotColdNodes(g.nodes, g.edges ?? {});

  const allDeadEnds = [...hc.hotDeadEnds, ...hc.coldDeadEnds];
  if (allDeadEnds.length) {
    lines.push(`\n## Dead Ends (Do NOT Repeat)`);
    const visibleDead = allDeadEnds.slice(0, 16);
    for (const n of visibleDead) {
      lines.push(`- [${n.id}] ${n.title}${n.detail ? ` — ${String(n.detail).slice(0, 140)}` : ""}`);
    }
    if (allDeadEnds.length > visibleDead.length) {
      const folded = allDeadEnds.slice(visibleDead.length);
      const titles = folded.slice(0, 8).map((n) => n.title).join("; ");
      lines.push(`- ... [+${folded.length} cold dead-end(s) folded: ${titles.slice(0, 220)}]`);
    }
  }

  const orderedFacts = [...hc.hotFacts, ...hc.coldFacts];
  if (orderedFacts.length) {
    lines.push(`\n## Confirmed Facts`);
    for (const n of orderedFacts.slice(0, 30)) {
      const hotTag = hc.hotIds.has(n.id) ? "[HOT] " : "";
      lines.push(`- [${n.id}] ${hotTag}${n.title}${n.detail ? ` — ${String(n.detail).slice(0, 160)}` : ""}`);
    }
    if (orderedFacts.length > 30) {
      lines.push(`- ... [+${orderedFacts.length - 30} older cold fact(s) archived in Pinwhy]`);
    }
  }

  if (packet.findings?.length) {
    lines.push(`\n## Findings & Vulns`);
    for (const n of packet.findings.slice(0, 12)) {
      lines.push(`- [${n.id}] (${n.confidence ?? "suspected"}) ${n.title}`);
    }
  }

  const openThreads = (packet.openThreads ?? []).filter((n) => n.type !== "intent" && n.type !== "goal");
  if (openThreads.length) {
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
  if (activeAttempts.length) {
    lines.push(`\n## Attempt Ledger (epoch ${assets.instance_epoch})`);
    for (const a of activeAttempts.slice(-25)) {
      const st = a.status !== undefined ? ` (${a.status})` : "";
      const vc = a.vuln_class ? ` [${a.vuln_class}]` : "";
      lines.push(`- [${a.method ?? "HTTP"}] ${a.endpoint}${st}${vc} -> ${a.outcome}`);
    }
  }

  if (assets.pocs.length) {
    lines.push(`\n## PoC Artifacts\n- ${assets.pocs.slice(-8).join("\n- ")}`);
  }

  if (reusableWorkerFiles.length) {
    lines.push(`\n## Reusable Scripts & Files from Prior Workers\n- ${reusableWorkerFiles.join("\n- ")}`);
  }

  let rendered = lines.join("\n");
  if (staleToActiveIpMap.size > 0) {
    const pattern = Array.from(staleToActiveIpMap.keys())
      .sort((a, b) => b.length - a.length)
      .map((ip) => ip.replace(/\./g, "\\."))
      .join("|");
    rendered = rendered.replace(new RegExp(`\\b(?:${pattern})\\b`, "g"), (m) => staleToActiveIpMap.get(m) ?? m);
  }
  return rendered;
}
