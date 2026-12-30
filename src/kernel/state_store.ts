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
import { listSharedPtySessions } from "./pty_tool.js";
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
  FailureClass,
  FlagAsset,
  InternalHostAsset,
  MilestoneAsset,
  PinwhyFrontierMetrics,
  PivotAccessLevel,
  PivotAsset,
  PrimitiveAsset,
  ServiceAsset,
} from "./types.js";
import { atomicWriteFileSync } from "./utils.js";
import {
  hasValidEvidenceArtifact,
  isForbiddenTarget,
  normalizeFailureClass,
  sanitizeBoardWrite,
  type ScopeCheckContext,
} from "./verifier_gate.js";

export { partitionHotColdNodes, type HotColdPartition };

const VALID_HOST_ID_RE = /^[a-zA-Z0-9._:[\]-]{2,128}$/;
// 仅过滤明确未认证/验证码/失效的临时 Cookie 噪点，绝不误杀 guest 等真实低权账号会话
const NOISE_COOKIE_RE = /\b(?:anon(?:ymous)?|unauth(?:enticated)?|pre-?auth|captcha|stale|expired)\b/i;
const STALE_COOKIE_SCOPE_RE = /(?:stale\s+from\s+prior|expired\s+(?:session|cookie)|pre-?auth\s+captcha)/i;

const PIVOT_ACCESS_RANK: Record<PivotAccessLevel, number> = {
  discovered: 0,
  unauth: 1,
  pivot_only: 2,
  user: 3,
  root: 4,
};

function normalizePivotAccess(raw?: string): PivotAccessLevel {
  const v = String(raw ?? "").trim().toLowerCase();
  if (v === "root" || v === "system" || v === "admin_shell") return "root";
  if (v === "user" || v === "shell" || v === "ssh" || v === "foothold") return "user";
  if (v === "pivot_only" || v === "pivot" || v === "tunnel") return "pivot_only";
  if (v === "unauth" || v === "http" || v === "service") return "unauth";
  return "discovered";
}

function isValidHostIdentifier(raw: string): boolean {
  const h = raw.trim();
  if (!h || h.toLowerCase().startsWith("unknown")) return false;
  return VALID_HOST_ID_RE.test(h);
}

/** 过滤未认证/匿名验证码/过期残留 Cookie 噪点，避免淹没真正打下来的有效凭据 */
function isNoiseCredential(cred: { kind: string; principal: string; scope: string; source?: string }): boolean {
  if (cred.kind.trim().toLowerCase() !== "cookie") return false;
  const principal = cred.principal.trim();
  const scope = cred.scope.trim();
  if (NOISE_COOKIE_RE.test(principal)) return true;
  if ((!principal || principal.toLowerCase() === "unknown") && NOISE_COOKIE_RE.test(scope)) return true;
  if (STALE_COOKIE_SCOPE_RE.test(`${scope} ${cred.source ?? ""}`)) return true;
  return false;
}

/**
 * 单题状态单一事实源（L0 独占写入，Worker 零记账）：
 * - 硬资产面（`assets.json`）：原子持久化靶机 Epoch 映射、服务、端点、凭据、内网主机、里程碑、已验证原语、PoC 与 Flag；
 * - 认知图谱面（离线 Pinwhy）：统一维护 `goal` / `fact` / `hypothesis` / `intent` 节点与依赖边，取代独立 `probes.json`；
 * - 团队同步面（`sync_log` + 游标）：为并发多路 Worker 提供增量 `[TEAM SYNC]` 广播，避免重复探测。
 */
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
  private downgradedNodeCount = 0;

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
      this.assets.pivots ??= [];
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
        pivots: [],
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
   * 登记容器 Epoch：新启动容器时递增 `instance_epoch`，将 `container_addr[]` 映射为稳定逻辑别名
   * `target_0..N` 并将旧 Epoch 目标置为非活跃（仅在复用同一活容器时保持原 Epoch 不变）。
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
   * 构建「旧 Epoch 逻辑靶机 IP -> 当前活跃 Epoch 同别名靶机 IP」的映射表，供快照渲染器改写历史文本中的过期 IP。
   * 关键不变量（参见 docs/postmortems/003）：若旧 IP 恰好仍属于当前活跃集合（`activeIps.has(oldIp)`），
   * 必须跳过改写，防止跨 Epoch IP 复用或互换时把 `## Active Targets` 中的真实活跃目标误替换。
   */
  private getStaleToActiveIpMap(): Map<string, string> {
    const activeByAlias = new Map<string, string>();
    const activeIps = new Set<string>();
    for (const t of this.assets.targets) {
      if (t.active && t.epoch === this.assets.instance_epoch) {
        const ip = t.addr.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split("/")[0].split(":")[0];
        if (ip) {
          activeByAlias.set(t.alias, ip);
          activeIps.add(ip);
        }
      }
    }
    const remap = new Map<string, string>();
    for (const t of this.assets.targets) {
      if (t.active && t.epoch === this.assets.instance_epoch) continue;
      const oldIp = t.addr.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split("/")[0].split(":")[0];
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
    this.assets.endpoints.push({ ...ep, ts: ep.ts ?? Date.now() });
    this.saveAssets();
    return true;
  }

  upsertCredential(
    cred: Omit<CredentialAsset, "secret_hash" | "ts">,
    workerId: string,
  ): boolean {
    if (isNoiseCredential(cred)) return false;
    const normKind = cred.kind.trim().toLowerCase() || "token";
    const normPrincipal = cred.principal.trim().toLowerCase();
    const secret_hash = crypto.createHash("sha256").update(cred.secret).digest("hex").slice(0, 16);
    const exists = this.assets.credentials.some(
      (c) =>
        c.epoch === this.assets.instance_epoch &&
        c.kind.trim().toLowerCase() === normKind &&
        c.principal.trim().toLowerCase() === normPrincipal &&
        c.secret_hash === secret_hash,
    );
    if (exists) return false;
    this.assets.credentials.push({
      ...cred,
      kind: normKind,
      epoch: this.assets.instance_epoch,
      secret_hash,
      ts: Date.now(),
    });
    this.pushTeamSync(workerId, `New credential (${normKind}) ${cred.principal} @ ${cred.scope}`);
    this.reopenBlockedDeadEndsOnUnlock(workerId, `credential:${normKind}`, {
      tokens: [cred.scope, cred.principal],
      failureClasses: ["access_denied"],
    });
    this.saveAssets();
    return true;
  }

  recordMilestone(
    milestone: Omit<MilestoneAsset, "epoch" | "ts">,
    workerId: string,
  ): boolean {
    const epoch = this.assets.instance_epoch;
    this.assets.milestones ??= [];
    const extractFlagNames = (s: string): string =>
      Array.from(new Set((s.toLowerCase().match(/flag\d*(?:\.[a-z0-9]+)?/g) ?? []).sort())).join(",");
    const incomingFlagKey = milestone.kind === "flag_file" ? extractFlagNames(milestone.summary) : "";
    const exists = this.assets.milestones.some(
      (m) =>
        m.epoch === epoch &&
        m.kind === milestone.kind &&
        (m.summary === milestone.summary ||
          (incomingFlagKey !== "" && extractFlagNames(m.summary) === incomingFlagKey)),
    );
    if (exists) return false;
    this.assets.milestones.push({ ...milestone, epoch, ts: Date.now() });
    this.pushTeamSync(workerId, `Milestone (${milestone.kind}): ${milestone.summary}`);
    if (milestone.kind === "rce_or_shell" || milestone.kind === "auth_session") {
      this.reopenBlockedDeadEndsOnUnlock(workerId, `milestone:${milestone.kind}`, {
        tokens: [milestone.summary],
        failureClasses:
          milestone.kind === "rce_or_shell"
            ? ["access_denied", "unmet_precondition", "no_observable_effect"]
            : ["access_denied"],
      });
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

  /** 当前能力阶梯与分值（与 progress_snapshot 的能力语义一致，用于判断死胡同评估后是否发生真实跃迁） */
  private currentCapabilityProfile(): { level: number; score: number } {
    const a = this.assets;
    const epoch = a.instance_epoch;
    const kindLevel: Record<string, number> = { auth_session: 1, file_leak: 2, rce_or_shell: 3, flag_file: 4 };
    const kindWeight: Record<string, number> = { auth_session: 15, file_leak: 25, rce_or_shell: 40, flag_file: 50 };
    const kinds = new Set<string>([
      ...(a.milestones ?? []).filter((m) => m.epoch === epoch).map((m) => m.kind),
      ...(a.primitives ?? []).filter((p) => p.epoch === epoch).map((p) => p.kind),
    ]);
    let level = 0;
    let score = this.acceptedFlagCount() * 100;
    for (const kind of kinds) {
      level = Math.max(level, kindLevel[kind] ?? 0);
      score += kindWeight[kind] ?? 0;
    }
    const bestPivot = Math.max(
      0,
      ...(a.pivots ?? []).filter((p) => p.epoch === epoch).map((p) => PIVOT_ACCESS_RANK[p.access] * 9),
    );
    score += bestPivot;
    if (bestPivot >= 27) level = Math.max(level, 3);
    else if (bestPivot >= 9) level = Math.max(level, 1);
    const credBuckets = new Set(
      a.credentials
        .filter((c) => c.epoch === epoch || c.epoch === undefined)
        .map((c) => `${c.kind}@${c.scope.trim().toLowerCase()}`),
    );
    score += Math.min(4, credBuckets.size) * 6;
    const subnets = new Set(
      a.internal_hosts.filter((h) => h.epoch === epoch).map((h) => h.ip.split(".").slice(0, 3).join(".")),
    );
    score += Math.min(3, subnets.size) * 6;
    return { level, score };
  }

  /** 由当前客观硬资产派生“前置状态层级指纹”，解锁/权限/状态每跃迁一层允许再评估一次死胡同 */
  private currentReopenTier(): string {
    const a = this.assets;
    const epoch = a.instance_epoch;
    const milestones = Array.from(new Set((a.milestones ?? []).filter((m) => m.epoch === epoch).map((m) => m.kind))).sort();
    const primitives = Array.from(new Set((a.primitives ?? []).filter((p) => p.epoch === epoch).map((p) => p.kind))).sort();
    const pivots = Array.from(new Set((a.pivots ?? []).filter((p) => p.epoch === epoch).map((p) => p.access))).sort();
    const creds = Array.from(
      new Set(a.credentials.filter((c) => c.epoch === epoch || c.epoch === undefined).map((c) => `${c.kind}@${c.scope}`)),
    ).sort();
    const subnets = Array.from(
      new Set(
        a.internal_hosts
          .filter((h) => h.epoch === epoch)
          .map((h) => h.ip.split(".").slice(0, 3).join(".")),
      ),
    ).sort();
    const raw = `f${this.acceptedFlagCount()}|m:${milestones.join(",")}|p:${primitives.join(",")}|pv:${pivots.join(",")}|c:${creds.length}|h:${subnets.length}`;
    return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 10);
  }

  /** 手动复活单条死胡同，与解锁复活同样按前置状态层级计次（同层级最多一次） */
  reopenDeadEndInCurrentTier(nodeId: string, by = "reasoner"): boolean {
    const g = replay(this.challengeDir);
    const existing = g.nodes[nodeId];
    if (!existing || (existing.status !== "dead" && existing.status !== "refuted")) return false;
    const tier = this.currentReopenTier();
    if (String(existing.detail ?? "").includes(`[ReopenedTier=${tier}]`)) return false;
    try {
      const marker = `[reopened-once] [ReopenedTier=${tier}]`;
      const nextDetail = existing.detail ? `${existing.detail}\n${marker}` : marker;
      patchNode(nodeId, { status: "open", detail: nextDetail }, this.challengeDir, { by });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 前置状态解锁复活：完全依赖结构化 failure_class / target_scope / evaluated_tier，
   * 不解析页面报错文案；只在能力阶梯真实高于评估时刻、且失败类型或实体与本次解锁相关时，
   * 每个能力层级最多复活相关度最高的 3 条死胡同。
   */
  reopenBlockedDeadEndsOnUnlock(
    workerId: string,
    reason: string,
    unlock?: { tokens?: string[]; failureClasses?: FailureClass[] },
  ): number {
    const g = replay(this.challengeDir);
    const tier = this.currentReopenTier();
    const capability = this.currentCapabilityProfile();
    const triggerTokens = new Set<string>(
      [reason, ...(unlock?.tokens ?? [])]
        .flatMap((s) => s.toLowerCase().match(/[a-z0-9._/@:-]{2,}/g) ?? []),
    );
    const unlockedClasses = new Set<FailureClass>(unlock?.failureClasses ?? []);
    const candidates: Array<{ node: (typeof g.nodes)[string]; priority: number; ts: number }> = [];
    for (const n of Object.values(g.nodes)) {
      if (n.status !== "dead" && n.status !== "refuted") continue;
      if (String(n.detail ?? "").includes(`[ReopenedTier=${tier}]`)) continue;
      const evaluatedTier = String(n.evaluated_tier ?? n.excluded_tier ?? "");
      if (evaluatedTier === tier) continue;
      const failureClass = normalizeFailureClass(n.failure_class);
      const targetScope = String(n.target_scope ?? "").trim().toLowerCase();
      if (!failureClass || targetScope.length < 2) continue;
      const evaluatedScore = Number(n.evaluated_score ?? 0);
      const evaluatedLevel = Number(n.evaluated_level ?? 0);
      if (!(capability.score > evaluatedScore || capability.level > evaluatedLevel)) continue;
      const classMatch = unlockedClasses.has(failureClass);
      const scopeMatch =
        triggerTokens.size > 0 &&
        Array.from(triggerTokens).some(
          (token) => targetScope.includes(token) || token.includes(targetScope),
        );
      if (!classMatch && !scopeMatch) continue;
      candidates.push({
        node: n,
        priority: (scopeMatch ? 3 : 0) + (classMatch ? 2 : 0),
        ts: Number(n.ts ?? 0),
      });
    }
    candidates.sort((a, b) => b.priority - a.priority || b.ts - a.ts);
    let reopened = 0;
    for (const { node } of candidates.slice(0, 3)) {
      try {
        const marker = `[reopened-once] [ReopenedTier=${tier}]`;
        const nextDetail = node.detail ? `${node.detail}\n${marker}` : marker;
        patchNode(node.id, { status: "open", detail: nextDetail }, this.challengeDir, { by: "kernel" });
        reopened += 1;
      } catch {
        // Ignore patch failures
      }
    }
    if (reopened > 0) {
      this.pushTeamSync(workerId, `Reopened ${reopened} structured lead(s) at tier ${tier} after ${reason}`);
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
    const cleanIp = host.ip.trim();
    if (!isValidHostIdentifier(cleanIp)) {
      return { accepted: false, reason: "invalid_host_identifier" };
    }
    // 过滤题目自身入口靶机 IP、宿主机/VPN 本机网卡 IP、广播/网络地址以及默认路由网关，避免污染内网资产与误触发里程碑
    const entryIps = new Set(
      this.assets.targets.map((t) => t.addr.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split("/")[0].split(":")[0]),
    );
    if (entryIps.has(cleanIp)) {
      return { accepted: false, reason: "entry_target_ip_ignored" };
    }
    const localIps = new Set<string>();
    for (const iface of Object.values(os.networkInterfaces())) {
      for (const addr of iface ?? []) {
        if (addr.address) localIps.add(addr.address);
      }
    }
    if (localIps.has(cleanIp)) {
      return { accepted: false, reason: "local_host_ip_ignored" };
    }
    if (cleanIp.endsWith(".255") || cleanIp.endsWith(".0")) {
      return { accepted: false, reason: "broadcast_or_network_ip_ignored" };
    }
    if (host.source.toLowerCase().includes("default via")) {
      this.addForbiddenHost(cleanIp);
      return { accepted: false, reason: `Rejected default route gateway ${cleanIp}` };
    }
    const verdict = isForbiddenTarget(cleanIp, {
      ...scopeCtx,
      extraForbidden: this.assets.forbidden_hosts,
    });
    if (verdict.forbidden) {
      this.addForbiddenHost(cleanIp);
      return { accepted: false, reason: verdict.reason };
    }

    const epoch = this.assets.instance_epoch;
    const exists = this.assets.internal_hosts.find((h) => h.ip === cleanIp && h.epoch === epoch);
    if (exists) {
      let changed = false;
      if (host.ports?.length) {
        exists.ports = Array.from(new Set([...(exists.ports ?? []), ...host.ports]));
        changed = true;
      }
      if (exists.source.startsWith("sniffer:") && !host.source.startsWith("sniffer:")) {
        exists.source = host.source;
        changed = true;
      }
      if (changed) this.saveAssets();
      return { accepted: true };
    }

    this.assets.internal_hosts.push({ ...host, ip: cleanIp, epoch, ts: Date.now() });
    this.pushTeamSync(workerId, `New internal host ${cleanIp} (${host.source})`);
    this.reopenBlockedDeadEndsOnUnlock(workerId, `internal_host:${cleanIp}`, {
      tokens: [cleanIp, cleanIp.split(".").slice(0, 3).join(".")],
      failureClasses: ["unmet_precondition", "no_observable_effect"],
    });
    this.saveAssets();
    return { accepted: true };
  }

  /**
   * 维护多阶段内网渗透的轻量拓扑/立足点账本（零新增 Worker 工具，由 Conclude 提纯合并）：
   * - 权限级别单调升级（discovered < unauth < pivot_only < user < root），避免后续波次被低权限记录覆写；
   * - 汇总经由隧道（via）、共享 PTY 会话名（pty_session）、可达网段与该机已拿旗数，跨波次精准接力。
   */
  upsertPivot(
    input: {
      host: string;
      access?: string;
      via?: string;
      pty_session?: string;
      reachable_subnets?: string[];
      flags_claimed?: number;
      note?: string;
    },
    workerId: string,
    scopeCtx: ScopeCheckContext,
  ): { accepted: boolean; reason?: string } {
    const cleanHost = input.host.trim();
    if (!isValidHostIdentifier(cleanHost)) {
      return { accepted: false, reason: "invalid_host_identifier" };
    }
    if (cleanHost.endsWith(".255") || cleanHost.endsWith(".0")) {
      return { accepted: false, reason: "broadcast_or_network_ip_ignored" };
    }
    if (!/^target_\d+$/i.test(cleanHost)) {
      const verdict = isForbiddenTarget(cleanHost, {
        ...scopeCtx,
        extraForbidden: this.assets.forbidden_hosts,
      });
      if (verdict.forbidden) {
        this.addForbiddenHost(cleanHost);
        return { accepted: false, reason: verdict.reason };
      }
    }

    const epoch = this.assets.instance_epoch;
    this.assets.pivots ??= [];
    const access = normalizePivotAccess(input.access);
    const cleanSubnets = (input.reachable_subnets ?? [])
      .map((s) => String(s).trim())
      .filter((s) => s.length >= 3 && s.length <= 64 && !/\s/.test(s))
      .slice(0, 8);
    const cleanVia = input.via?.trim().slice(0, 80) || undefined;
    const cleanPty = input.pty_session?.trim().slice(0, 40) || undefined;
    const cleanNote = input.note?.trim().slice(0, 120) || undefined;
    const cleanFlags =
      typeof input.flags_claimed === "number" && Number.isFinite(input.flags_claimed) && input.flags_claimed >= 0
        ? Math.floor(input.flags_claimed)
        : undefined;

    const existing = this.assets.pivots.find(
      (p) => p.epoch === epoch && p.host.toLowerCase() === cleanHost.toLowerCase(),
    );
    if (existing) {
      let upgraded = false;
      if (PIVOT_ACCESS_RANK[access] > PIVOT_ACCESS_RANK[existing.access]) {
        existing.access = access;
        upgraded = true;
      }
      if (cleanVia && cleanVia !== existing.via) {
        existing.via = cleanVia;
        upgraded = true;
      }
      if (cleanPty && cleanPty !== existing.pty_session) {
        existing.pty_session = cleanPty;
        upgraded = true;
      }
      if (cleanSubnets.length > 0) {
        existing.reachable_subnets = Array.from(
          new Set([...(existing.reachable_subnets ?? []), ...cleanSubnets]),
        ).slice(0, 8);
      }
      if (cleanFlags !== undefined) {
        existing.flags_claimed = Math.max(existing.flags_claimed ?? 0, cleanFlags);
      }
      if (cleanNote) existing.note = cleanNote;
      existing.ts = Date.now();
      if (upgraded) {
        this.pushTeamSync(
          workerId,
          `Pivot updated: ${cleanHost} [${existing.access}]${existing.pty_session ? ` pty=${existing.pty_session}` : ""}${existing.via ? ` via=${existing.via}` : ""}`,
        );
        if (existing.access === "user" || existing.access === "root") {
          this.reopenBlockedDeadEndsOnUnlock(workerId, `pivot:${cleanHost}:${existing.access}`, {
            tokens: [cleanHost, ...(existing.reachable_subnets ?? []).map((s) => s.split(".").slice(0, 3).join("."))],
            failureClasses: ["access_denied", "unmet_precondition", "no_observable_effect"],
          });
        }
      }
      this.saveAssets();
      return { accepted: true };
    }

    const entry: PivotAsset = {
      host: cleanHost,
      access,
      ...(cleanVia ? { via: cleanVia } : {}),
      ...(cleanPty ? { pty_session: cleanPty } : {}),
      ...(cleanSubnets.length ? { reachable_subnets: cleanSubnets } : {}),
      ...(cleanFlags !== undefined ? { flags_claimed: cleanFlags } : {}),
      ...(cleanNote ? { note: cleanNote } : {}),
      epoch,
      ts: Date.now(),
    };
    this.assets.pivots.push(entry);
    this.pushTeamSync(
      workerId,
      `New pivot: ${cleanHost} [${access}]${cleanPty ? ` pty=${cleanPty}` : ""}${cleanVia ? ` via=${cleanVia}` : ""}`,
    );
    if (access === "user" || access === "root") {
      this.reopenBlockedDeadEndsOnUnlock(workerId, `pivot:${cleanHost}:${access}`, {
        tokens: [cleanHost, ...(cleanSubnets ?? []).map((s) => s.split(".").slice(0, 3).join("."))],
        failureClasses: ["access_denied", "unmet_precondition", "no_observable_effect"],
      });
    }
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

  /** 查询 Flag 的历史验收终态（区分 accepted/duplicate 与 rejected，防止已拒收诱饵被误报成已接受） */
  getFlagStatus(flagValue: string): FlagAsset["status"] | undefined {
    return this.assets.flags.find((f) => f.flag_value === flagValue)?.status;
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
   * 按 Worker 独立游标消费增量 `[TEAM SYNC]` 行，只返回「其他 Worker」自上次轮询后新产生的团队进展。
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

  // --- Pinwhy 认知图谱写入封装（L0 控制面独占写入，经 verifier_gate 证据门禁校验） ---

  addGoal(title: string, detail?: string): PinwhyNode {
    const res = addNode({ type: "goal", title, detail, status: "open", author: "kernel" }, this.challengeDir);
    return res.node;
  }

  getDowngradedCount(): number {
    return this.downgradedNodeCount;
  }

  recordValidatedNode(
    input: {
      type: string;
      title: string;
      detail?: string;
      status?: string | null;
      confidence?: string | null;
      evidence_artifact?: string;
      excluded_scope?: string;
      failure_class?: FailureClass | string;
      target_scope?: string;
      to?: string | string[];
      relation?: string;
      author?: string;
    },
  ): { node: PinwhyNode; downgraded: boolean } {
    const clean = sanitizeBoardWrite(input, this.challengeDir);
    const capability = this.currentCapabilityProfile();
    const structured = clean.excluded_scope
      ? {
          tags: ["exhausted_method"],
          extra: {
            excluded_scope: clean.excluded_scope,
            evaluated_tier: this.currentReopenTier(),
            evaluated_score: capability.score,
            evaluated_level: capability.level,
            ...(clean.failure_class ? { failure_class: clean.failure_class } : {}),
            ...(clean.target_scope ? { target_scope: clean.target_scope } : {}),
          },
        }
      : {};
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
        ...structured,
      },
      this.challengeDir,
    );
    if (clean.downgraded) {
      this.downgradedNodeCount += 1;
    }
    return { node: res.node, downgraded: clean.downgraded };
  }

  /**
   * 统一受控的假设关停入口（与 `VerifierGate` 保持同一套证据约束与来源追溯）：
   * 禁止 Reasoner 等上层模块绕过门禁裸调 `patchNode(..., { status: "dead" })`。
   * 必须提供有效 `evidence_artifact`（指向已确认事实节点 `f<N>`，或通过 `sanitizeBoardWrite` 实测证据校验）
   * 才允许标记为 `dead`，并在节点 detail 中落盘 `[Evidence]` 与操作来源 `[By: ...]`。
   */
  retireHypothesis(
    nodeId: string,
    opts: {
      evidence_artifact?: string;
      reason?: string;
      by?: string;
      excluded_scope?: string;
      failure_class?: FailureClass | string;
      target_scope?: string;
    },
    preloadedGraph?: ReturnType<typeof replay>,
  ): { retired: boolean; reason?: string } {
    const g = preloadedGraph ?? replay(this.challengeDir);
    const existing = g.nodes[nodeId];
    if (!existing || existing.type !== "hypothesis" || existing.status !== "open") {
      return { retired: false, reason: "not_open_hypothesis" };
    }
    const ev = (opts.evidence_artifact ?? "").trim();
    const by = opts.by ?? "reasoner";
    const excludedScope = (opts.excluded_scope ?? String(existing.excluded_scope ?? "")).trim();
    const failureClass =
      normalizeFailureClass(opts.failure_class) ?? normalizeFailureClass(existing.failure_class);
    const targetScope = (opts.target_scope ?? String(existing.target_scope ?? "")).trim().slice(0, 160);
    let hasValidEvidence = false;

    if (ev.length > 0) {
      // 允许显式引用图谱中已确认的事实节点（如 "f3: ..."）作为反驳依据
      const factRef = /\b(f\d+)\b/i.exec(ev);
      if (factRef) {
        const refNode = g.nodes[factRef[1].toLowerCase()] ?? g.nodes[factRef[1]];
        if (refNode && (refNode.type === "fact" || refNode.status === "confirmed")) {
          hasValidEvidence = true;
        }
      }
      if (!hasValidEvidence) {
        hasValidEvidence = hasValidEvidenceArtifact(
          ev,
          String(existing.title ?? nodeId),
          opts.reason,
          this.challengeDir,
        );
      }
    }

    if (!hasValidEvidence) {
      this.downgradedNodeCount += 1;
      return { retired: false, reason: "missing_valid_evidence" };
    }
    if (excludedScope.length < 4) {
      this.downgradedNodeCount += 1;
      return { retired: false, reason: "missing_excluded_scope" };
    }
    if (!failureClass) {
      this.downgradedNodeCount += 1;
      return { retired: false, reason: "missing_failure_class" };
    }
    if (targetScope.length < 2) {
      this.downgradedNodeCount += 1;
      return { retired: false, reason: "missing_target_scope" };
    }

    const capability = this.currentCapabilityProfile();
    const noteLine = `[Evidence] ${ev} [By: ${by}] [excluded_scope=${excludedScope}] [failure_class=${failureClass}] [target_scope=${targetScope}]${opts.reason ? ` — ${opts.reason}` : ""}`;
    const nextDetail = existing.detail ? `${existing.detail}\n${noteLine}` : noteLine;
    try {
      patchNode(
        nodeId,
        {
          status: "dead",
          detail: nextDetail,
          excluded_scope: excludedScope,
          failure_class: failureClass,
          target_scope: targetScope,
          evaluated_tier: this.currentReopenTier(),
          evaluated_score: capability.score,
          evaluated_level: capability.level,
          tags: ["exhausted_method"],
        },
        this.challengeDir,
        { by },
      );
      return { retired: true };
    } catch {
      return { retired: false, reason: "patch_failed" };
    }
  }

  /**
   * 创建原生 Pinwhy `intent` 任务节点（单一事实源，取代独立 probes.json），
   * 并可选挂接多条 `derived-from` 超边指向上游支撑 Fact。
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
   * 在 Reasoner 做出「继续投入 / 分叉 / 止损」决策前，对 Pinwhy 图谱做确定性巩固：
   * 1. 对归一化标题完全相同的未决假设（hypothesis）去重，仅保留最新节点，其余置为 `superseded`；
   * 2. 将当前 Epoch 内高信号里程碑（RCE/文件泄露/Flag文件）自动晋升为 `confirmed` 事实，防止总结遗漏；
   * 3. 重新回放图谱并计算客观前沿指标与确定性指纹 `frontierSignature`，支撑收敛审计。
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
      (this.assets.pivots ?? []).filter((p) => p.epoch === epoch).length,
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
   * 列出历史 Worker 目录（深度 1）下可复用的脚本源码文件，供后续波次/Pass 2 直接复用；
   * 仅索引代码后缀（.py/.sh/.js/.ts/.c/.go），故意排除易过期的 .txt/.json/.out 状态文件。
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
   * 通过无副作用的 `snapshot_renderer.ts` 渲染约 2.5~3.5KB 的紧凑攻防快照，用于注入新一波次 Worker。
   */
  renderCompactSnapshot(budgetTokens = 6000, focusIntentId?: string, mode: "full" | "assets_only" = "full"): string {
    return renderChallengeSnapshot({
      challengeDir: this.challengeDir,
      assets: this.assets,
      acceptedFlags: this.acceptedFlagCount(),
      budgetTokens,
      focusIntentId,
      reusableWorkerFiles: this.listReusableWorkerFiles(12),
      staleToActiveIpMap: this.getStaleToActiveIpMap(),
      liveSharedPtys: listSharedPtySessions(this.assets.unique_code),
      mode,
    });
  }

  appendTrace(record: Record<string, unknown>): void {
    fs.appendFileSync(this.tracePath, `${JSON.stringify({ ts: Date.now(), ...record })}\n`);
  }

  private saveAssets(): void {
    atomicWriteFileSync(this.assetsPath, JSON.stringify(this.assets, null, 2));
  }
}
