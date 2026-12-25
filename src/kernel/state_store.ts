import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  addCheckpoint,
  addEdge,
  addNode,
  ensure,
  patchNode,
  replay,
  type PinwhyNode,
} from "../../vendor/pinwhy-core/lib/core.js";
import {
  partitionHotColdNodes,
  renderChallengeSnapshot,
  type HotColdPartition,
} from "./snapshot_renderer.js";
import type {
  AssetRegistry,
  AttemptAsset,
  Challenge,
  CredentialAsset,
  EndpointAsset,
  FlagAsset,
  InternalHostAsset,
  MilestoneAsset,
  PinwhyFrontierMetrics,
  PrimitiveAsset,
  ServiceAsset,
} from "./types.js";
import { atomicWriteFileSync } from "./utils.js";
import { isForbiddenTarget, sanitizeBoardWrite, type ScopeCheckContext } from "./verifier_gate.js";

export { partitionHotColdNodes, type HotColdPartition };

export class ChallengeStateStore {
  public readonly challengeDir: string;
  public readonly roDir: string;
  public readonly workersDir: string;
  public readonly artifactsDir: string;
  public readonly assetsPath: string;
  public readonly tracePath: string;
  public readonly proxyLogPath: string;

  private assets: AssetRegistry;
  private syncCursorByWorker = new Map<string, number>();

  constructor(challengeDir: string, ch: Challenge) {
    this.challengeDir = path.resolve(challengeDir);
    this.roDir = path.join(this.challengeDir, "ro");
    this.workersDir = path.join(this.challengeDir, "workers");
    this.artifactsDir = path.join(this.challengeDir, "artifacts");
    this.assetsPath = path.join(this.challengeDir, "assets.json");
    this.tracePath = path.join(this.challengeDir, "trace.jsonl");
    this.proxyLogPath = path.join(this.challengeDir, "llm_proxy.jsonl");

    fs.mkdirSync(this.roDir, { recursive: true });
    fs.mkdirSync(this.workersDir, { recursive: true });
    fs.mkdirSync(this.artifactsDir, { recursive: true });

    ensure(this.challengeDir, { title: `${ch.unique_code}: ${ch.name}` });

    if (fs.existsSync(this.assetsPath)) {
      this.assets = JSON.parse(fs.readFileSync(this.assetsPath, "utf-8")) as AssetRegistry;
      this.assets.milestones ??= [];
      this.assets.attempts ??= [];
      this.assets.primitives ??= [];
    } else {
      this.assets = {
        unique_code: ch.unique_code,
        instance_epoch: 0,
        flag_count: ch.flag_count,
        targets: [],
        services: [],
        endpoints: [],
        credentials: [],
        internal_hosts: [],
        forbidden_hosts: [],
        flags: [],
        milestones: [],
        attempts: [],
        primitives: [],
        pocs: [],
        sync_log: [],
      };
      this.saveAssets();
    }
  }

  ensureWorkerDir(workerId: string): string {
    const dir = path.join(this.workersDir, workerId);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  getAssets(): AssetRegistry {
    return this.assets;
  }

  /**
   * Bumps instance_epoch when a new container is started, mapping container_addr[] to
   * stable logical aliases (target_0, target_1, ...) and freezing previous-epoch IPs.
   */
  registerContainerEpoch(containerAddrs: string[], reused = false): number {
    if (!reused || this.assets.instance_epoch === 0) {
      this.assets.instance_epoch += 1;
      for (const t of this.assets.targets) {
        t.active = false;
      }
      containerAddrs.forEach((addr, idx) => {
        this.assets.targets.push({
          alias: `target_${idx}`,
          addr,
          epoch: this.assets.instance_epoch,
          active: true,
        });
      });
      this.saveAssets();
    }
    return this.assets.instance_epoch;
  }

  getActiveTargets(): string[] {
    return this.assets.targets
      .filter((t) => t.active && t.epoch === this.assets.instance_epoch)
      .map((t) => t.addr);
  }

  /**
   * Builds a map of previous-epoch `target_i` host IPs -> current-epoch `target_i` host IPs
   * so Pass 2 snapshots stay consistent with the live container without blacklisting IPs.
   */
  private getStaleToActiveIpMap(): Map<string, string> {
    const activeByAlias = new Map<string, string>();
    const activeIps = new Set<string>();
    for (const t of this.assets.targets) {
      if (t.active && t.epoch === this.assets.instance_epoch) {
        const ip = t.addr.replace(/^https?:\/\//i, "").split(":")[0];
        if (ip) {
          activeByAlias.set(t.alias, ip);
          activeIps.add(ip);
        }
      }
    }
    const remap = new Map<string, string>();
    for (const t of this.assets.targets) {
      if (t.active && t.epoch === this.assets.instance_epoch) continue;
      const oldIp = t.addr.replace(/^https?:\/\//i, "").split(":")[0];
      const newIp = activeByAlias.get(t.alias);
      if (oldIp && newIp && oldIp !== newIp && !activeIps.has(oldIp)) {
        remap.set(oldIp, newIp);
      }
    }
    return remap;
  }

  upsertService(svc: Omit<ServiceAsset, "epoch">): boolean {
    const epoch = this.assets.instance_epoch;
    const exists = this.assets.services.find(
      (s) => s.target_alias === svc.target_alias && s.port === svc.port && s.proto === svc.proto && s.epoch === epoch,
    );
    if (exists) {
      if (svc.banner) exists.banner = svc.banner;
      if (svc.fingerprint) exists.fingerprint = svc.fingerprint;
      if (svc.waf_detected !== undefined) exists.waf_detected = svc.waf_detected;
      this.saveAssets();
      return false;
    }
    this.assets.services.push({ ...svc, epoch });
    this.saveAssets();
    return true;
  }

  upsertEndpoint(ep: EndpointAsset): boolean {
    const exists = this.assets.endpoints.some(
      (e) => e.target_alias === ep.target_alias && e.method === ep.method && e.path === ep.path,
    );
    if (exists) return false;
    this.assets.endpoints.push(ep);
    this.saveAssets();
    return true;
  }

  upsertCredential(
    cred: Omit<CredentialAsset, "secret_hash" | "ts">,
    workerId: string,
  ): boolean {
    const secret_hash = crypto.createHash("sha256").update(cred.secret).digest("hex").slice(0, 16);
    const exists = this.assets.credentials.some(
      (c) =>
        c.epoch === this.assets.instance_epoch &&
        c.kind === cred.kind &&
        c.principal === cred.principal &&
        c.secret_hash === secret_hash,
    );
    if (exists) return false;
    this.assets.credentials.push({
      ...cred,
      epoch: this.assets.instance_epoch,
      secret_hash,
      ts: Date.now(),
    });
    this.pushTeamSync(workerId, `New credential (${cred.kind}) ${cred.principal} @ ${cred.scope}`);
    this.reopenBlockedDeadEndsOnUnlock(workerId, `credential:${cred.kind}`);
    this.saveAssets();
    return true;
  }

  recordMilestone(
    milestone: Omit<MilestoneAsset, "epoch" | "ts">,
    workerId: string,
  ): boolean {
    const epoch = this.assets.instance_epoch;
    this.assets.milestones ??= [];
    const exists = this.assets.milestones.some(
      (m) => m.epoch === epoch && m.kind === milestone.kind && m.summary === milestone.summary,
    );
    if (exists) return false;
    this.assets.milestones.push({ ...milestone, epoch, ts: Date.now() });
    this.pushTeamSync(workerId, `Milestone (${milestone.kind}): ${milestone.summary}`);
    if (milestone.kind === "rce_or_shell" || milestone.kind === "auth_session") {
      this.reopenBlockedDeadEndsOnUnlock(workerId, `milestone:${milestone.kind}`);
    }
    this.saveAssets();
    return true;
  }

  recordAttempt(attempt: Omit<AttemptAsset, "epoch" | "ts">): boolean {
    const epoch = this.assets.instance_epoch;
    this.assets.attempts ??= [];
    const exists = this.assets.attempts.some(
      (a) =>
        a.epoch === epoch &&
        a.method === attempt.method &&
        a.endpoint === attempt.endpoint &&
        a.vuln_class === attempt.vuln_class &&
        a.status === attempt.status,
    );
    if (exists) return false;
    this.assets.attempts.push({ ...attempt, epoch, ts: Date.now() });
    if (this.assets.attempts.length > 80) {
      this.assets.attempts = this.assets.attempts.slice(-80);
    }
    this.saveAssets();
    return true;
  }

  recordPrimitive(prim: Omit<PrimitiveAsset, "epoch" | "ts">): boolean {
    const epoch = this.assets.instance_epoch;
    this.assets.primitives ??= [];
    const cmd = prim.command.trim().slice(0, 260);
    if (!cmd) return false;
    const exists = this.assets.primitives.some(
      (p) => p.epoch === epoch && p.kind === prim.kind && p.command === cmd,
    );
    if (exists) return false;
    this.assets.primitives.push({ ...prim, command: cmd, epoch, ts: Date.now() });
    if (this.assets.primitives.length > 20) {
      this.assets.primitives = this.assets.primitives.slice(-20);
    }
    this.pushTeamSync(prim.workerId, `Verified primitive (${prim.kind}): ${prim.summary}`);
    this.saveAssets();
    return true;
  }

  /**
   * Automatically revives auth/access-blocked dead ends in Pinwhy whenever a new credential,
   * auth session, RCE, or internal host unlocks previously unreachable paths.
   */
  reopenBlockedDeadEndsOnUnlock(workerId: string, reason: string): number {
    const g = replay(this.challengeDir);
    const blockerRe = /\b(401|403|unauthorized|forbidden|unauthenticated|login required|no cred|access denied)\b/i;
    let reopened = 0;
    for (const n of Object.values(g.nodes)) {
      if (reopened >= 3) break;
      if (n.status !== "dead" && n.status !== "refuted") continue;
      if (String(n.detail ?? "").includes("[reopened-once]")) continue;
      const text = `${n.title ?? ""} ${n.detail ?? ""}`;
      if (!blockerRe.test(text)) continue;
      try {
        const nextDetail = n.detail ? `${n.detail}\n[reopened-once]` : "[reopened-once]";
        patchNode(n.id, { status: "open", detail: nextDetail }, this.challengeDir, { by: "kernel" });
        reopened += 1;
      } catch {
        // Ignore patch failures
      }
    }
    if (reopened > 0) {
      this.pushTeamSync(workerId, `Reopened ${reopened} previously auth-blocked lead(s) after ${reason}`);
    }
    return reopened;
  }

  currentEpochMilestoneCount(): number {
    const epoch = this.assets.instance_epoch;
    return (this.assets.milestones ?? []).filter((m) => m.epoch === epoch).length;
  }

  upsertInternalHost(
    host: Omit<InternalHostAsset, "epoch" | "ts">,
    workerId: string,
    scopeCtx: ScopeCheckContext,
  ): { accepted: boolean; reason?: string } {
    // Ignore the challenge's own entry target IPs and this host's own local/VPN IPs so they don't pollute internal_hosts or trigger false milestones
    const entryIps = new Set(
      this.assets.targets.map((t) => t.addr.replace(/^https?:\/\//i, "").split(":")[0]),
    );
    if (entryIps.has(host.ip)) {
      return { accepted: false, reason: "entry_target_ip_ignored" };
    }
    const localIps = new Set<string>();
    for (const iface of Object.values(os.networkInterfaces())) {
      for (const addr of iface ?? []) {
        if (addr.address) localIps.add(addr.address);
      }
    }
    if (localIps.has(host.ip)) {
      return { accepted: false, reason: "local_host_ip_ignored" };
    }
    if (host.ip.endsWith(".255") || host.ip.endsWith(".0")) {
      return { accepted: false, reason: "broadcast_or_network_ip_ignored" };
    }
    if (host.source.toLowerCase().includes("default via")) {
      this.addForbiddenHost(host.ip);
      return { accepted: false, reason: `Rejected default route gateway ${host.ip}` };
    }
    const verdict = isForbiddenTarget(host.ip, {
      ...scopeCtx,
      extraForbidden: this.assets.forbidden_hosts,
    });
    if (verdict.forbidden) {
      this.addForbiddenHost(host.ip);
      return { accepted: false, reason: verdict.reason };
    }

    const epoch = this.assets.instance_epoch;
    const exists = this.assets.internal_hosts.find((h) => h.ip === host.ip && h.epoch === epoch);
    if (exists) {
      if (host.ports?.length) {
        exists.ports = Array.from(new Set([...(exists.ports ?? []), ...host.ports]));
        this.saveAssets();
      }
      return { accepted: true };
    }

    this.assets.internal_hosts.push({ ...host, epoch, ts: Date.now() });
    this.pushTeamSync(workerId, `New internal host ${host.ip} (${host.source})`);
    this.reopenBlockedDeadEndsOnUnlock(workerId, `internal_host:${host.ip}`);
    this.saveAssets();
    return { accepted: true };
  }

  addForbiddenHost(host: string): void {
    if (!this.assets.forbidden_hosts.includes(host)) {
      this.assets.forbidden_hosts.push(host);
      this.saveAssets();
    }
  }

  recordPoc(pocPath: string, workerId: string): boolean {
    if (this.assets.pocs.includes(pocPath)) return false;
    this.assets.pocs.push(pocPath);
    this.pushTeamSync(workerId, `New PoC artifact: ${pocPath}`);
    this.saveAssets();
    return true;
  }

  recordFlag(flagValue: string, status: FlagAsset["status"], source: string, workerId: string): boolean {
    const existing = this.assets.flags.find((f) => f.flag_value === flagValue);
    if (existing) {
      if (existing.status !== "accepted" && status === "accepted") {
        existing.status = "accepted";
        this.saveAssets();
      }
      return false;
    }
    this.assets.flags.push({ flag_value: flagValue, status, source, ts: Date.now() });
    if (status === "accepted") {
      this.pushTeamSync(
        workerId,
        `Flag captured (${this.acceptedFlagCount()}/${this.assets.flag_count})`,
      );
    }
    this.saveAssets();
    return true;
  }

  hasSeenFlag(flagValue: string): boolean {
    return this.assets.flags.some((f) => f.flag_value === flagValue);
  }

  acceptedFlagCount(): number {
    return this.assets.flags.filter((f) => f.status === "accepted").length;
  }

  private pushTeamSync(workerId: string, summary: string): void {
    const seq = (this.assets.sync_log.at(-1)?.seq ?? 0) + 1;
    this.assets.sync_log.push({ seq, ts: Date.now(), workerId, summary });
    if (this.assets.sync_log.length > 200) {
      this.assets.sync_log = this.assets.sync_log.slice(-200);
    }
  }

  /**
   * Returns incremental [TEAM SYNC] lines produced by OTHER workers since this worker's last poll.
   */
  drainTeamSync(workerId: string, maxLines = 2): string[] {
    const lastSeq = this.syncCursorByWorker.get(workerId) ?? 0;
    const newestSeq = this.assets.sync_log.at(-1)?.seq ?? lastSeq;
    const updates = this.assets.sync_log
      .filter((e) => e.seq > lastSeq && e.workerId !== workerId)
      .slice(-maxLines)
      .map((e) => `[TEAM SYNC] ${e.summary}`);
    this.syncCursorByWorker.set(workerId, newestSeq);
    return updates;
  }

  // --- Pinwhy Cognitive Graph Wrappers (L0 is sole writer) ---

  addGoal(title: string, detail?: string): PinwhyNode {
    const res = addNode({ type: "goal", title, detail, status: "open", author: "kernel" }, this.challengeDir);
    return res.node;
  }

  recordValidatedNode(
    input: {
      type: string;
      title: string;
      detail?: string;
      status?: string | null;
      confidence?: string | null;
      evidence_artifact?: string;
      to?: string | string[];
      relation?: string;
      author?: string;
    },
  ): { node: PinwhyNode; downgraded: boolean } {
    const clean = sanitizeBoardWrite(input, this.challengeDir);
    const res = addNode(
      {
        type: clean.type,
        title: clean.title,
        detail: clean.detail,
        status: clean.status,
        confidence: clean.confidence,
        to: input.to,
        relation: input.relation,
        author: input.author ?? "kernel",
      },
      this.challengeDir,
    );
    return { node: res.node, downgraded: clean.downgraded };
  }

  /**
   * Creates a native Pinwhy `intent` node (replaces separate probes.json),
   * optionally linking derived-from hyperedges to multiple supporting Facts.
   */
  createIntent(title: string, detail: string, derivedFrom: string[] = []): PinwhyNode {
    const res = addNode(
      {
        type: "intent",
        title,
        detail,
        status: "open",
        author: "reasoner",
      },
      this.challengeDir,
    );
    for (const factId of derivedFrom) {
      try {
        addEdge(
          { from: res.node.id, to: factId, kind: "derived-from", author: "reasoner" },
          this.challengeDir,
        );
      } catch {
        // Ignore unknown fact references gracefully
      }
    }
    return res.node;
  }

  openIntentCount(): number {
    const g = replay(this.challengeDir);
    const now = Date.now();
    return Object.values(g.nodes).filter((n) => {
      if (n.type !== "intent") return false;
      if (n.status === "open") return true;
      if (n.status === "active") {
        const exp = Number(n.leaseExpireAt ?? 0);
        return exp > 0 && exp < now;
      }
      return false;
    }).length;
  }

  claimNextOpenIntent(workerId: string, leaseMs = 600_000): PinwhyNode | null {
    const g = replay(this.challengeDir);
    const now = Date.now();
    const candidates = Object.values(g.nodes)
      .filter((n) => {
        if (n.type !== "intent") return false;
        if (n.status === "open") return true;
        if (n.status === "active") {
          const exp = Number(n.leaseExpireAt ?? 0);
          return exp > 0 && exp < now;
        }
        return false;
      })
      .sort((a, b) => a.ts - b.ts);

    const picked = candidates[0];
    if (!picked) return null;

    const patched = patchNode(
      picked.id,
      {
        status: "active",
        assignee: workerId,
        leaseExpireAt: now + leaseMs,
      },
      this.challengeDir,
      { by: "kernel" },
    );
    return patched;
  }

  finishIntent(intentId: string, status: "done" | "dead", note?: string): void {
    let nextDetail: string | undefined;
    if (note) {
      const g = replay(this.challengeDir);
      const prev = g.nodes[intentId]?.detail;
      nextDetail = prev ? `${prev}\n[Result] ${note}` : note;
    }
    patchNode(
      intentId,
      {
        status,
        ...(nextDetail ? { detail: nextDetail } : {}),
      },
      this.challengeDir,
      { by: "kernel" },
    );
  }

  addGlobalCheckpoint(summary: string, trigger = "conclude"): void {
    addCheckpoint({ summary, trigger, agentId: "agent:kernel" }, this.challengeDir);
  }

  confirmedFactCount(): number {
    const g = replay(this.challengeDir);
    return Object.values(g.nodes).filter((n) => n.type === "fact" || n.status === "confirmed").length;
  }

  /**
   * Consolidates the Pinwhy cognitive graph before an investment/stop decision:
   * 1. Supersedes duplicate open hypotheses with identical normalized titles
   * 2. Promotes unrecorded current-epoch high-signal milestones/primitives into confirmed Pinwhy facts
   * 3. Computes objective frontier metrics + deterministic signature for convergence auditing
   */
  consolidateGraph(reason = "checkpoint"): PinwhyFrontierMetrics {
    let g = replay(this.challengeDir);
    const nodes = Object.values(g.nodes);
    let supersededDuplicates = 0;

    // 1. Deduplicate open hypotheses with identical normalized titles (keep newest)
    const openHypsByTitle = new Map<string, PinwhyNode[]>();
    for (const n of nodes) {
      if (n.type === "hypothesis" && n.status === "open") {
        const key = String(n.title ?? "").trim().toLowerCase().replace(/\s+/g, " ");
        if (!key) continue;
        const arr = openHypsByTitle.get(key) ?? [];
        arr.push(n);
        openHypsByTitle.set(key, arr);
      }
    }
    for (const group of openHypsByTitle.values()) {
      if (group.length <= 1) continue;
      group.sort((a, b) => b.ts - a.ts);
      for (const dup of group.slice(1)) {
        try {
          patchNode(dup.id, { status: "superseded" }, this.challengeDir, { by: "consolidator" });
          supersededDuplicates += 1;
        } catch {
          // Ignore patch error
        }
      }
    }

    // 2. Promote current-epoch high-signal milestones not yet captured as Pinwhy facts
    const epoch = this.assets.instance_epoch;
    const existingFactText = nodes
      .filter((n) => n.type === "fact" || n.status === "confirmed")
      .map((n) => `${n.title ?? ""} ${n.detail ?? ""}`.toLowerCase())
      .join("\n");

    const liveMilestones = (this.assets.milestones ?? []).filter((m) => m.epoch === epoch);
    for (const m of liveMilestones) {
      if (m.kind !== "rce_or_shell" && m.kind !== "file_leak" && m.kind !== "flag_file") continue;
      if (existingFactText.includes(m.summary.toLowerCase())) continue;
      this.recordValidatedNode({
        type: "fact",
        title: `Live milestone (${m.kind}): ${m.summary}`,
        detail: `Observed in epoch ${epoch} via ${m.source}`,
        status: "confirmed",
        evidence_artifact: `platform:milestone:${m.kind}`,
        author: "consolidator",
      });
    }

    // 3. Re-replay consolidated graph and compute objective frontier metrics
    g = replay(this.challengeDir);
    const updatedNodes = Object.values(g.nodes);
    const confirmedFacts = updatedNodes.filter((n) => n.type === "fact" || n.status === "confirmed").length;
    const deadEnds = updatedNodes.filter((n) => n.status === "dead" || n.status === "refuted").length;
    const openHypotheses = updatedNodes.filter((n) => n.type === "hypothesis" && n.status === "open").length;
    const openIntents = this.openIntentCount();
    const verifiedPrimitives = (this.assets.primitives ?? []).filter((p) => p.epoch === epoch).length;
    const discoveredEndpoints = this.assets.endpoints.length;
    const uniqueAttempts = (this.assets.attempts ?? []).filter((a) => a.epoch === epoch).length;

    const sigRaw = [
      confirmedFacts,
      liveMilestones.length,
      verifiedPrimitives,
      this.assets.credentials.filter((c) => c.epoch === epoch).length,
      this.assets.internal_hosts.filter((h) => h.epoch === epoch).length,
      discoveredEndpoints,
      openHypotheses,
      openIntents,
    ].join(":");
    const frontierSignature = crypto.createHash("sha256").update(sigRaw).digest("hex").slice(0, 12);

    this.addGlobalCheckpoint(
      `Consolidate(${reason}): facts=${confirmedFacts}, dead=${deadEnds}, openHyp=${openHypotheses}, openIntent=${openIntents}, ms=${liveMilestones.length}, prim=${verifiedPrimitives}, dedup=${supersededDuplicates}`,
      `consolidate:${reason}`,
    );

    return {
      confirmedFacts,
      deadEnds,
      openHypotheses,
      openIntents,
      liveMilestones: liveMilestones.length,
      verifiedPrimitives,
      discoveredEndpoints,
      uniqueAttempts,
      supersededDuplicates,
      frontierSignature,
    };
  }

  /**
   * Lists reusable scripts/output files created by prior workers (depth 1 under workers/<wid>/)
   * so subsequent waves or Pass 2 workers can reuse them instead of rewriting from scratch.
   */
  listReusableWorkerFiles(limit = 12): string[] {
    if (!fs.existsSync(this.workersDir)) return [];
    // Only index reusable code scripts; exclude stale .txt/.json/.out state files from prior container epochs
    const allowedExt = new Set([".py", ".sh", ".js", ".ts", ".c", ".go"]);
    const found: Array<{ rel: string; mtimeMs: number }> = [];
    let workerDirs: fs.Dirent[];
    try {
      workerDirs = fs.readdirSync(this.workersDir, { withFileTypes: true });
    } catch {
      return [];
    }
    for (const wd of workerDirs) {
      if (!wd.isDirectory() || wd.name.startsWith(".")) continue;
      const wPath = path.join(this.workersDir, wd.name);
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
   * Renders a compact ~2.5-3.5KB offensive snapshot via pure snapshot_renderer.ts.
   */
  renderCompactSnapshot(budgetTokens = 6000, focusIntentId?: string): string {
    return renderChallengeSnapshot({
      challengeDir: this.challengeDir,
      assets: this.assets,
      acceptedFlags: this.acceptedFlagCount(),
      budgetTokens,
      focusIntentId,
      reusableWorkerFiles: this.listReusableWorkerFiles(12),
      staleToActiveIpMap: this.getStaleToActiveIpMap(),
    });
  }

  appendTrace(record: Record<string, unknown>): void {
    fs.appendFileSync(this.tracePath, `${JSON.stringify({ ts: Date.now(), ...record })}\n`);
  }

  private saveAssets(): void {
    atomicWriteFileSync(this.assetsPath, JSON.stringify(this.assets, null, 2));
  }
}
