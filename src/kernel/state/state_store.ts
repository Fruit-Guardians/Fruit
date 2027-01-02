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
} from "../../../src/vendor/pinwhy-core/lib/core.js";
import { attemptLogPath } from "./attempt_coverage.js";
import {
  computeCapabilityProfile,
  computeReopenTier,
  reopenBlockedDeadEnds,
  reopenDeadEndByTier,
  resolveBlockingAnomalyNode,
  retireHypothesisNode,
  supersedeFactNode,
} from "./dead_end_revival.js";
import { listSharedPtySessions } from "../runtime/pty_tool.js";
import {
  buildStaleToActiveIpMap,
  partitionHotColdNodes,
  renderChallengeSnapshot,
  scanReusableWorkerFiles,
  type HotColdPartition,
} from "./snapshot_renderer.js";
import type {
  ArtifactRefAsset,
  AssetRegistry,
  AttemptAsset,
  Challenge,
  CredentialAsset,
  EndpointAsset,
  FailureClass,
  FlagAsset,
  InternalHostAsset,
  PinwhyFrontierMetrics,
  PivotAccessLevel,
  PivotAsset,
  ServiceAsset,
} from "../core/types.js";
import { atomicWriteFileSync } from "../core/utils.js";
import {
  isForbiddenTarget,
  sanitizeBoardWrite,
  type ScopeCheckContext,
} from "./verifier_gate.js";
import { isHarnessInternalPath } from "../security/scope_policy.js";

export { partitionHotColdNodes, type HotColdPartition };

const VALID_HOST_ID_RE = /^[a-zA-Z0-9._:[\]-]{2,128}$/;
// 仅过滤明确未认证/验证码/失效的临时 Cookie 噪点、占位符、被平台拒收的假 Flag 以及代码常量说明，绝不误杀真实低权账号/JWT/SSH 密钥
const NOISE_COOKIE_RE = /\b(?:anon(?:ymous)?|unauth(?:enticated)?|pre-?auth|captcha|stale|expired)\b/i;
const STALE_COOKIE_SCOPE_RE = /(?:stale\s+from\s+prior|expired\s+(?:session|cookie)|pre-?auth\s+captcha)/i;
const PLACEHOLDER_SECRET_RE = /^(?:unknown|unread|none|n\/a|tbd|pending|todo|null|redacted|full\s+jwt\s+in\b)/i;
const NON_CREDENTIAL_NOTE_RE =
  /(?:rejected\s+by\s+platform|do\s+not\s+resubmit|fake\s+flag|decoy\s+message|pending\s+read|raw-even\s+\d+-byte\s+period)/i;
const CODE_CONSTANT_SECRET_RE =
  /(?:^0x[0-9a-f]+\s*\(|getline\s+input|weight\s+write|int32;)/i;
const LOCAL_ONLY_PIVOT_RE =
  /\b(?:verified\s+locally|local\s+docker|locally\s+in\s+docker|docker\s+chop\d*|remote\s+shell\s+requires|not\s+yet\s+remote)\b/i;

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

/** 过滤未认证/匿名 Cookie、占位符（UNKNOWN/UNREAD）、被拒假 Flag 与代码常量注释，防止非凭据污染硬资产台账 */
function isNoiseCredential(cred: { kind: string; principal: string; secret: string; scope: string; source?: string }): boolean {
  const kind = cred.kind.trim().toLowerCase();
  const principal = cred.principal.trim();
  const secret = cred.secret.trim();
  const scope = cred.scope.trim();
  if (!secret || PLACEHOLDER_SECRET_RE.test(secret)) return true;
  if (NON_CREDENTIAL_NOTE_RE.test(`${principal} ${secret} ${scope}`)) return true;
  if (kind === "password" && CODE_CONSTANT_SECRET_RE.test(secret)) return true;
  if (kind !== "cookie") return false;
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
  public readonly attemptsPath: string;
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
    this.attemptsPath = attemptLogPath(this.challengeDir);
    this.tracePath = path.join(this.challengeDir, "trace.jsonl");
    this.proxyLogPath = path.join(this.challengeDir, "llm_proxy.jsonl");

    fs.mkdirSync(this.roDir, { recursive: true });
    fs.mkdirSync(this.workersDir, { recursive: true });
    fs.mkdirSync(this.artifactsDir, { recursive: true });

    ensure(this.challengeDir, { title: `${ch.unique_code}: ${ch.name}` });

    const createEmptyAssets = (): AssetRegistry => ({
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
      attempts: [],
      pocs: [],
      artifact_refs: [],
      sync_log: [],
    });

    if (fs.existsSync(this.assetsPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.assetsPath, "utf-8")) as Partial<AssetRegistry>;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid_assets_root");
        this.assets = { ...createEmptyAssets(), ...parsed };
        this.assets.targets ??= [];
        this.assets.services ??= [];
        this.assets.endpoints ??= [];
        this.assets.credentials ??= [];
        this.assets.internal_hosts ??= [];
        this.assets.pivots ??= [];
        this.assets.forbidden_hosts ??= [];
        this.assets.flags ??= [];
        this.assets.attempts ??= [];
        this.assets.pocs ??= [];
        this.assets.artifact_refs ??= [];
        this.assets.sync_log ??= [];
      } catch {
        // 磁盘损坏时备份原文件并自愈初始化，绝不因单题残缺 assets.json 阻断续跑
        try { fs.renameSync(this.assetsPath, `${this.assetsPath}.corrupt.${Date.now()}`); } catch { /* ignore */ }
        this.assets = createEmptyAssets();
        this.saveAssets();
      }
    } else {
      this.assets = createEmptyAssets();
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
    // 若即使标记 reused=true 但实际分配地址已变化，仍必须递增 Epoch 刷新活跃目标，避免继续沿用旧 IP
    const curSorted = JSON.stringify([...this.getActiveTargets()].sort());
    const nextSorted = JSON.stringify([...containerAddrs].sort());
    if (!reused || this.assets.instance_epoch === 0 || (containerAddrs.length > 0 && curSorted !== nextSorted)) {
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

  private getStaleToActiveIpMap(): Map<string, string> {
    return buildStaleToActiveIpMap(this.assets.targets, this.assets.instance_epoch);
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
    if (this.assets.endpoints.length > 250) this.assets.endpoints = this.assets.endpoints.slice(-250);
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
    // 严格遵守 ADR-0021：硬资产更新绝不再后台静默批量复活 Pinwhy 死胡同（带 excluded_scope 的死路由模型/Critic 自主重评）
    this.saveAssets();
    return true;
  }

  recordAttempt(attempt: Omit<AttemptAsset, "epoch" | "ts">): boolean {
    const epoch = this.assets.instance_epoch;
    const entry: AttemptAsset = { ...attempt, epoch, ts: Date.now() };
    // 关键不变量：全量尝试先 append 到磁盘 JSONL（含重复命中，保留真实次数），
    // 绝不因 80 条窗口丢失覆盖证据；assets.attempts 仅作去重后的兼容索引，同样不再截断。
    try {
      fs.appendFileSync(this.attemptsPath, `${JSON.stringify(entry)}\n`);
    } catch {
      // 磁盘写失败不阻断探测链路，仍保留内存索引
    }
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
    this.assets.attempts.push(entry);
    this.saveAssets();
    return true;
  }

  /** 手动复活单条死胡同，与解锁复活同样按前置状态层级计次（同层级最多一次） */
  reopenDeadEndInCurrentTier(nodeId: string, by = "reasoner"): boolean {
    return reopenDeadEndByTier(this.challengeDir, this.assets, this.acceptedFlagCount(), nodeId, by);
  }

  /**
   * 前置状态解锁复活：委托 `dead_end_revival.ts` 按结构化 `failure_class` / `target_scope` /
   * `evaluated_tier` 有界复活最多 3 条死胡同，并广播团队同步事件。
   */
  reopenBlockedDeadEndsOnUnlock(
    workerId: string,
    reason: string,
    unlock?: { tokens?: string[]; failureClasses?: FailureClass[] },
  ): number {
    const { reopened, tier } = reopenBlockedDeadEnds(
      this.challengeDir,
      this.assets,
      this.acceptedFlagCount(),
      reason,
      unlock,
    );
    if (reopened > 0) {
      this.pushTeamSync(workerId, `Reopened ${reopened} structured lead(s) at tier ${tier} after ${reason}`);
    }
    return reopened;
  }

  upsertInternalHost(
    host: Omit<InternalHostAsset, "epoch" | "ts">,
    workerId: string,
    scopeCtx: ScopeCheckContext,
  ): { accepted: boolean; added?: boolean; reason?: string } {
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
    const blockPrivateGateways = scopeCtx.environmentConstraints?.blockPrivateGateways ?? true;
    const isExplicitlyAuthorized =
      entryIps.has(cleanIp) ||
      (scopeCtx.allowedHosts ?? []).some(
        (h) => h.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split("/")[0].split(":")[0].toLowerCase() === cleanIp.toLowerCase(),
      );
    if (host.source.toLowerCase().includes("default via")) {
      // 仅当启用私网网桥隔离且目标不在显式授权/当前靶机列表内时拉黑，杜绝合法 .1/.254 靶机或 --allow-private-gateways 目标被自拉黑
      if (blockPrivateGateways && !isExplicitlyAuthorized) {
        this.addForbiddenHost(cleanIp);
        return { accepted: false, reason: `Rejected default route gateway ${cleanIp}` };
      }
      return { accepted: false, reason: "default_route_gateway_not_blacklisted" };
    }
    // 合并当前活跃靶机（保护 /16 下合法 .1/.254 靶机）与动态邻槽禁区，仅对 Layer 2 基础设施/网关违规落盘持久化，绝不把合法目标或越出 allowedHosts 的发现写死进 forbidden_hosts
    const transientForbidden = new Set((scopeCtx.extraForbidden ?? []).map((x) => x.trim().toLowerCase()));
    const mergedOfflineAllowed = Array.from(new Set([...(scopeCtx.offlineAllowedHosts ?? []), ...this.getActiveTargets()]));
    const verdict = isForbiddenTarget(cleanIp, {
      ...scopeCtx,
      offlineAllowedHosts: mergedOfflineAllowed,
      extraForbidden: Array.from(new Set([...(scopeCtx.extraForbidden ?? []), ...this.assets.forbidden_hosts])),
    });
    if (verdict.forbidden) {
      if (verdict.layer === "env_constraint" && !isExplicitlyAuthorized && !transientForbidden.has(cleanIp.toLowerCase())) {
        this.addForbiddenHost(cleanIp);
      }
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
      return { accepted: true, added: false };
    }

    this.assets.internal_hosts.push({ ...host, ip: cleanIp, epoch, ts: Date.now() });
    this.pushTeamSync(workerId, `New internal host ${cleanIp} (${host.source})`);
    this.saveAssets();
    return { accepted: true, added: true };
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
    const lowerHost = cleanHost.toLowerCase();
    if (
      lowerHost === "127.0.0.1" ||
      lowerHost === "localhost" ||
      LOCAL_ONLY_PIVOT_RE.test(`${input.via ?? ""} ${input.note ?? ""}`)
    ) {
      return { accepted: false, reason: "local_only_pivot_ignored" };
    }
    if (cleanHost.endsWith(".255") || cleanHost.endsWith(".0")) {
      return { accepted: false, reason: "broadcast_or_network_ip_ignored" };
    }
    if (!/^target_\d+$/i.test(cleanHost)) {
      const entryHosts = new Set(
        this.assets.targets.map((t) =>
          t.addr.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split("/")[0].split(":")[0].toLowerCase(),
        ),
      );
      const isExplicitlyAuthorized =
        entryHosts.has(cleanHost.toLowerCase()) ||
        (scopeCtx.allowedHosts ?? []).some(
          (h) => h.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").split("/")[0].split(":")[0].toLowerCase() === cleanHost.toLowerCase(),
        );
      const transientForbidden = new Set((scopeCtx.extraForbidden ?? []).map((x) => x.trim().toLowerCase()));
      const mergedOfflineAllowed = Array.from(new Set([...(scopeCtx.offlineAllowedHosts ?? []), ...this.getActiveTargets()]));
      const verdict = isForbiddenTarget(cleanHost, {
        ...scopeCtx,
        offlineAllowedHosts: mergedOfflineAllowed,
        extraForbidden: Array.from(new Set([...(scopeCtx.extraForbidden ?? []), ...this.assets.forbidden_hosts])),
      });
      if (verdict.forbidden) {
        if (verdict.layer === "env_constraint" && !isExplicitlyAuthorized && !transientForbidden.has(cleanHost.toLowerCase())) {
          this.addForbiddenHost(cleanHost);
        }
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

  /**
   * 校验并登记可复用一手产物指针（如反编译源码、协议客户端脚本、逆向分析记录）：
   * - 强验路径真实存在、为普通文件、严格落在 `challengeDir` 内且非 Layer 1 框架内部文件；
   * - 优先按 `workers/<workerId>/` 解析相对路径，再回退 `challengeDir`，统一存为 POSIX 相对路径供跨 Pass 安全查阅。
   */
  recordArtifactRef(rawPath: string, workerId: string, note?: string): string | null {
    const cleaned = rawPath.trim().replace(/^`+|`+$/g, "");
    if (!cleaned || cleaned.includes("\0")) return null;
    const rootReal = (() => {
      try { return fs.realpathSync(this.challengeDir); } catch { return path.resolve(this.challengeDir); }
    })();
    const candidates = path.isAbsolute(cleaned)
      ? [path.resolve(cleaned)]
      : [path.resolve(this.workersDir, workerId, cleaned), path.resolve(this.challengeDir, cleaned)];
    let resolvedReal: string | null = null;
    for (const c of candidates) {
      try {
        const real = fs.realpathSync(c);
        if (real !== rootReal && real.startsWith(rootReal + path.sep) && fs.statSync(real).isFile()) {
          resolvedReal = real;
          break;
        }
      } catch {
        // Try next candidate
      }
    }
    if (!resolvedReal) return null;
    if (isHarnessInternalPath(resolvedReal, this.challengeDir, this.challengeDir)) return null;
    const relPosix = path.relative(rootReal, resolvedReal).split(path.sep).join("/");
    if (!relPosix || relPosix === "assets.json" || relPosix === "artifacts/lead_handoff.md") return null;

    this.assets.artifact_refs ??= [];
    const cleanNote = note?.replace(/\s+/g, " ").trim().slice(0, 120) || undefined;
    const existing = this.assets.artifact_refs.find((a) => a.path === relPosix);
    if (existing) {
      if (cleanNote && !existing.note) existing.note = cleanNote;
      existing.ts = Date.now();
    } else {
      this.assets.artifact_refs.push({ path: relPosix, ...(cleanNote ? { note: cleanNote } : {}), author: workerId, ts: Date.now() });
      if (this.assets.artifact_refs.length > 32) {
        this.assets.artifact_refs.splice(0, this.assets.artifact_refs.length - 32);
      }
    }
    this.saveAssets();
    return relPosix;
  }

  getArtifactRefs(): ArtifactRefAsset[] {
    return this.assets.artifact_refs ?? [];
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
  ): { node: PinwhyNode; downgraded: boolean; downgradedReason?: string } {
    const author = input.author ?? "kernel";
    const clean = sanitizeBoardWrite({ ...input, author }, this.challengeDir);
    const accepted = this.acceptedFlagCount();
    const capability = computeCapabilityProfile(this.assets, accepted);
    const structured = clean.excluded_scope
      ? {
          tags: ["exhausted_method"],
          extra: {
            excluded_scope: clean.excluded_scope,
            evaluated_tier: computeReopenTier(this.assets, accepted),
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
    return {
      node: res.node,
      downgraded: clean.downgraded,
      ...(clean.downgradedReason ? { downgradedReason: clean.downgradedReason } : {}),
    };
  }

  /**
   * 统一受控的假设关停入口（与 `VerifierGate` 保持同一套证据约束与结构化死胡同元数据）：
   * 禁止 Reasoner 等上层模块绕过门禁裸调 `patchNode(..., { status: "dead" })`。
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
    const res = retireHypothesisNode(
      this.challengeDir,
      this.assets,
      this.acceptedFlagCount(),
      nodeId,
      opts,
      preloadedGraph,
    );
    if (res.downgraded) this.downgradedNodeCount += 1;
    return { retired: res.retired, ...(res.reason ? { reason: res.reason } : {}) };
  }

  /** 显式关闭已查明/解决的机制级阻塞异常（委托 dead_end_revival.ts 写入不可变 patch） */
  resolveBlockingAnomaly(nodeId: string, resolutionNote: string, by = "conclude"): boolean {
    return resolveBlockingAnomalyNode(this.challengeDir, nodeId, resolutionNote, by);
  }

  /** 将已被更精确新事实取代的旧事实标记为 `superseded`（保持事件链不可变，活跃视图零旧版矛盾） */
  supersedeFact(nodeId: string, replacedById: string, reason: string, by = "conclude"): boolean {
    return supersedeFactNode(this.challengeDir, nodeId, replacedById, reason, by);
  }

  /** 幂等写入 Environment bootstrap 事实：同一挑战已存在同标题节点时跳过，消除跨 Pass 重复 bootstrap 节点 */
  recordBootstrapFact(title: string, detail: string, evidenceArtifact: string): boolean {
    const g = replay(this.challengeDir);
    const norm = title.trim().toLowerCase();
    if (Object.values(g.nodes).some((n) => n.type === "fact" && String(n.title ?? "").trim().toLowerCase() === norm)) {
      return false;
    }
    this.recordValidatedNode({
      type: "fact", title, detail, status: "confirmed", evidence_artifact: evidenceArtifact, author: "preflight",
    });
    return true;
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
    return Object.values(g.nodes).filter(
      (n) => !n.collabTask && n.status !== "superseded" && n.status !== "dead" && (n.type === "fact" || n.status === "confirmed"),
    ).length;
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

    // 2. Re-replay consolidated graph and compute objective frontier metrics
    // 不再基于终端正则将“里程碑”强行晋升为 Pinwhy fact，知识图谱事实全部经 Evidence Gate 或 Agent 显式验证写入
    const epoch = this.assets.instance_epoch;
    g = replay(this.challengeDir);
    const updatedNodes = Object.values(g.nodes);
    const confirmedFacts = updatedNodes.filter((n) => n.type === "fact" || n.status === "confirmed").length;
    const deadEnds = updatedNodes.filter((n) => n.status === "dead" || n.status === "refuted").length;
    const openHypotheses = updatedNodes.filter((n) => n.type === "hypothesis" && n.status === "open").length;
    const openIntents = this.openIntentCount();
    const discoveredEndpoints = this.assets.endpoints.length;
    const uniqueAttempts = (this.assets.attempts ?? []).filter((a) => a.epoch === epoch).length;

    const sigRaw = [
      confirmedFacts,
      this.assets.credentials.filter((c) => c.epoch === epoch).length,
      this.assets.internal_hosts.filter((h) => h.epoch === epoch).length,
      (this.assets.pivots ?? []).filter((p) => p.epoch === epoch).length,
      discoveredEndpoints,
      openHypotheses,
      openIntents,
    ].join(":");
    const frontierSignature = crypto.createHash("sha256").update(sigRaw).digest("hex").slice(0, 12);

    this.addGlobalCheckpoint(
      `Consolidate(${reason}): facts=${confirmedFacts}, dead=${deadEnds}, openHyp=${openHypotheses}, openIntent=${openIntents}, dedup=${supersededDuplicates}`,
      `consolidate:${reason}`,
    );

    return {
      confirmedFacts,
      deadEnds,
      openHypotheses,
      openIntents,
      discoveredEndpoints,
      uniqueAttempts,
      supersededDuplicates,
      frontierSignature,
    };
  }

  /** 列出历史 Worker 目录（深度 1）下可复用的脚本源码文件，供后续波次/Pass 2 直接复用 */
  listReusableWorkerFiles(limit = 12): string[] {
    return scanReusableWorkerFiles(this.workersDir, limit);
  }

  /**
   * 通过无副作用的 `snapshot_renderer.ts` 渲染约 2.5~3.5KB 的紧凑攻防快照，用于注入新一波次 Worker。
   * `includeWorkerFiles=false` 用于 Pass 2 纯净重置：只给目标+K/G 客观图，不暴露上一 Pass 的 worker 脚本指针。
   */
  renderCompactSnapshot(
    budgetTokens = 6000,
    focusIntentId?: string,
    mode: "full" | "assets_only" = "full",
    options?: { includeWorkerFiles?: boolean; omitCheckpoint?: boolean },
  ): string {
    return renderChallengeSnapshot({
      challengeDir: this.challengeDir,
      assets: this.assets,
      acceptedFlags: this.acceptedFlagCount(),
      budgetTokens,
      focusIntentId,
      reusableWorkerFiles: options?.includeWorkerFiles === false ? [] : this.listReusableWorkerFiles(12),
      staleToActiveIpMap: this.getStaleToActiveIpMap(),
      liveSharedPtys: listSharedPtySessions(this.assets.unique_code),
      mode,
      ...(options?.omitCheckpoint ? { omitCheckpoint: true } : {}),
    });
  }

  appendTrace(record: Record<string, unknown>): void {
    fs.appendFileSync(this.tracePath, `${JSON.stringify({ ts: Date.now(), ...record })}\n`);
  }

  private saveAssets(): void {
    atomicWriteFileSync(this.assetsPath, JSON.stringify(this.assets, null, 2));
  }
}
