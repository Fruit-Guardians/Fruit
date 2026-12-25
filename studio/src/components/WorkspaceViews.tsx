import { useMemo, useState } from "react";
import { ArrowDown, ArrowUp, ArrowUpDown, Check, ChevronRight, Copy, KeyRound, Terminal } from "lucide-react";
import { Chip } from "@/components/base/badges/chip";
import { Counter } from "@/components/base/badges/counter";
import { StatusDot } from "@/components/base/badges/status-dot";
import { Button } from "@/components/base/buttons/button";
import { SearchField } from "@/components/base/search-field/search-field";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "@/components/base/segmented-control/segmented-control";
import type {
  DashboardData,
  GlobalAssetsData,
  GlobalFindingItem,
  RunOverview,
  SystemConfigData,
} from "../../shared/types";
import { DOMAIN_META, fmtBytes, fmtDateTime, fmtRelative, fmtTokens } from "../api";

/**
 * 1. 战果与发现（Flag / 已验证原语 / 内网跳板 / 里程碑）
 */
export function FindingsBoardView({
  findings,
  selectedRunId,
  onOpenTarget,
}: {
  findings: GlobalFindingItem[];
  selectedRunId: string;
  onOpenTarget: (runId: string, code: string) => void;
}) {
  const [scope, setScope] = useState<"run" | "all">("run");
  const [kind, setKind] = useState<"all" | GlobalFindingItem["kind"]>("all");
  const [query, setQuery] = useState("");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return findings.filter((f) => {
      if (scope === "run" && selectedRunId && f.runId !== selectedRunId) return false;
      if (kind !== "all" && f.kind !== kind) return false;
      if (q) {
        const hay = `${f.targetCode} ${f.title} ${f.summary} ${f.source} ${f.runId}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [findings, scope, selectedRunId, kind, query]);

  const kindMeta: Record<
    GlobalFindingItem["kind"],
    { label: string; color: "lime" | "rose" | "blue" | "yellow" }
  > = {
    flag: { label: "Flag 交付", color: "lime" },
    primitive: { label: "利用原语", color: "rose" },
    pivot: { label: "内网跳板", color: "yellow" },
    milestone: { label: "突破里程碑", color: "blue" },
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
      <div className="mx-auto max-w-[1360px] space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <h1 className="text-title-3-semibold text-text-primary">战果与发现</h1>
            <Counter>{filtered.length}</Counter>
          </div>
          <SegmentedControl
            aria-label="发现范围"
            selectedKeys={[scope]}
            onSelectionChange={(keys) => {
              const k = Array.from(keys)[0];
              if (k === "run" || k === "all") setScope(k);
            }}
          >
            <SegmentedControlItem id="run" className="py-0.5 text-body-2-medium">
              当前批次
            </SegmentedControlItem>
            <SegmentedControlItem id="all" className="py-0.5 text-body-2-medium">
              全部历史
            </SegmentedControlItem>
          </SegmentedControl>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <SegmentedControl
            aria-label="按战果类型筛选"
            selectedKeys={[kind]}
            onSelectionChange={(keys) => {
              const k = Array.from(keys)[0];
              if (k) setKind(String(k) as typeof kind);
            }}
          >
            <SegmentedControlItem id="all" className="py-0.5 text-body-2-medium">
              全部
            </SegmentedControlItem>
            <SegmentedControlItem id="flag" className="py-0.5 text-body-2-medium">
              Flag
            </SegmentedControlItem>
            <SegmentedControlItem id="primitive" className="py-0.5 text-body-2-medium">
              利用原语
            </SegmentedControlItem>
            <SegmentedControlItem id="pivot" className="py-0.5 text-body-2-medium">
              跳板
            </SegmentedControlItem>
            <SegmentedControlItem id="milestone" className="py-0.5 text-body-2-medium">
              里程碑
            </SegmentedControlItem>
          </SegmentedControl>

          <SearchField
            size="small"
            shape="pill"
            placeholder="搜索目标、摘要、Flag..."
            value={query}
            onChange={setQuery}
            className="w-60"
          />
        </div>

        <section className="overflow-hidden rounded-2xl border border-border-table bg-background-primary-default shadow-card">
          <div className="overflow-x-auto">
            <table className="bui-table bui-table-sm">
              <thead>
                <tr>
                  <th className="ps-4">类型</th>
                  <th>目标</th>
                  <th>标题 / 详情</th>
                  <th>来源</th>
                  <th className="text-end">时间</th>
                  <th className="w-8 pe-3" />
                </tr>
              </thead>
              <tbody>
                {filtered.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-12 text-center text-body-2-medium text-text-tertiary">
                      当前筛选条件下暂无战果记录
                    </td>
                  </tr>
                ) : (
                  filtered.map((f) => {
                    const meta = kindMeta[f.kind];
                    return (
                      <tr
                        key={f.id}
                        onClick={() => onOpenTarget(f.runId, f.targetCode)}
                        className="cursor-pointer hover:bg-background-primary-hover"
                      >
                        <td className="ps-4 whitespace-nowrap">
                          <Chip variant="caption" color={meta.color} className="py-0.5">
                            {meta.label}
                          </Chip>
                        </td>
                        <td className="whitespace-nowrap">
                          <div className="font-mono-tabular text-body-2-semibold text-text-primary">
                            {f.targetCode}
                          </div>
                          {scope === "all" && (
                            <div className="font-mono-tabular text-caption-1-regular text-text-tertiary">
                              {f.runId}
                            </div>
                          )}
                        </td>
                        <td className="max-w-[520px]">
                          <div className="truncate font-medium text-text-primary" title={f.title}>
                            {f.title}
                          </div>
                          {f.summary && f.summary !== f.title && (
                            <div
                              className="font-mono-tabular truncate text-caption-1-regular text-text-tertiary"
                              title={f.summary}
                            >
                              {f.summary}
                            </div>
                          )}
                        </td>
                        <td className="font-mono-tabular whitespace-nowrap text-caption-1-medium text-text-tertiary">
                          {f.source}
                        </td>
                        <td className="font-mono-tabular whitespace-nowrap text-end text-caption-1-medium text-text-tertiary">
                          {fmtRelative(f.ts)}
                        </td>
                        <td className="pe-3 text-end text-text-disabled">
                          <ChevronRight className="inline size-3.5" />
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
}

/**
 * 2. 资产库（聚合凭据 / 跳板 / 内网主机 / 入口服务 / PoC）
 */
export function AssetsBoardView({
  data,
  onOpenTarget,
}: {
  data: GlobalAssetsData | null;
  onOpenTarget: (runId: string, code: string) => void;
}) {
  const [tab, setTab] = useState<"credentials" | "pivots" | "hosts" | "targets" | "pocs">(
    "credentials",
  );
  const [query, setQuery] = useState("");
  const [hideNoiseCookies, setHideNoiseCookies] = useState(true);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const q = query.trim().toLowerCase();

  const NOISE_COOKIE_RE = /\b(?:anon(?:ymous)?|unauth(?:enticated)?|pre-?auth|captcha|stale|expired)\b/i;

  const copySecret = (e: React.MouseEvent, id: string, secret: string) => {
    e.stopPropagation();
    void navigator.clipboard.writeText(secret);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1400);
  };

  const filteredCreds = useMemo(() => {
    if (!data) return [];
    return data.credentials
      .filter((c) => {
        if (hideNoiseCookies && c.kind.toLowerCase() === "cookie") {
          if (NOISE_COOKIE_RE.test(`${c.principal} ${c.scope}`)) return false;
        }
        return !q || `${c.targetCode} ${c.kind} ${c.principal} ${c.scope}`.toLowerCase().includes(q);
      })
      .slice(0, 120);
  }, [data, hideNoiseCookies, q]);

  if (!data) {
    return (
      <div className="flex flex-1 items-center justify-center text-body-2-medium text-text-tertiary">
        正在聚合批次资产...
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
      <div className="mx-auto max-w-[1360px] space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <h1 className="text-title-3-semibold text-text-primary">资产库</h1>
            <Chip variant="caption" color="soft" className="font-mono-tabular">
              {data.runId}
            </Chip>
          </div>
          <div className="font-mono-tabular flex items-center gap-3 text-caption-1-medium text-text-tertiary">
            <span>入口 {data.counts.targets}</span>
            <span>跳板 {data.counts.pivots}</span>
            <span>主机 {data.counts.internalHosts}</span>
            <span>凭据 {data.counts.credentials}</span>
            <span>PoC {data.counts.pocs}</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <SegmentedControl
            aria-label="资产类别"
            selectedKeys={[tab]}
            onSelectionChange={(keys) => {
              const k = Array.from(keys)[0];
              if (k) setTab(String(k) as typeof tab);
            }}
          >
            <SegmentedControlItem id="credentials" className="py-0.5 text-body-2-medium">
              凭据 ({data.counts.credentials})
            </SegmentedControlItem>
            <SegmentedControlItem id="pivots" className="py-0.5 text-body-2-medium">
              跳板 ({data.counts.pivots})
            </SegmentedControlItem>
            <SegmentedControlItem id="hosts" className="py-0.5 text-body-2-medium">
              内网主机 ({data.counts.internalHosts})
            </SegmentedControlItem>
            <SegmentedControlItem id="targets" className="py-0.5 text-body-2-medium">
              入口服务 ({data.counts.targets})
            </SegmentedControlItem>
            <SegmentedControlItem id="pocs" className="py-0.5 text-body-2-medium">
              PoC ({data.counts.pocs})
            </SegmentedControlItem>
          </SegmentedControl>

          <div className="flex items-center gap-2">
            {tab === "credentials" && (
              <Button
                variant="secondary"
                size="xs"
                onClick={() => setHideNoiseCookies((v) => !v)}
              >
                {hideNoiseCookies ? "显示匿名 Cookie" : "隐藏匿名 Cookie"}
              </Button>
            )}
            <SearchField
              size="small"
              shape="pill"
              placeholder="过滤目标、IP、账号..."
              value={query}
              onChange={setQuery}
              className="w-56"
            />
          </div>
        </div>

        <section className="overflow-hidden rounded-2xl border border-border-table bg-background-primary-default shadow-card">
          <div className="overflow-x-auto">
            {tab === "credentials" && (
              <table className="bui-table bui-table-sm">
                <thead>
                  <tr>
                    <th className="ps-4">目标</th>
                    <th>类型</th>
                    <th>账号</th>
                    <th>密钥 / 令牌</th>
                    <th>作用域</th>
                    <th className="w-20 text-end">复制</th>
                    <th className="w-8 pe-3" />
                  </tr>
                </thead>
                <tbody>
                  {filteredCreds.map((c, idx) => (
                    <tr
                      key={`${c.targetCode}-${c.principal}-${idx}`}
                      onClick={() => onOpenTarget(c.runId, c.targetCode)}
                      className="cursor-pointer hover:bg-background-primary-hover"
                    >
                      <td className="ps-4 font-mono-tabular font-semibold">{c.targetCode}</td>
                      <td>
                        <Chip variant="caption" color="soft" className="gap-1 py-0.5">
                          <KeyRound className="size-3" />
                          {c.kind}
                        </Chip>
                      </td>
                      <td className="font-mono-tabular">{c.principal}</td>
                      <td className="font-mono-tabular max-w-[280px] truncate text-text-secondary">
                        <span title={c.secret}>{c.secret}</span>
                      </td>
                      <td className="font-mono-tabular text-text-tertiary">{c.scope}</td>
                      <td className="text-end">
                        <Button
                          variant="secondary"
                          size="xs"
                          leadingIcon={copiedId === `gc-${idx}` ? Check : Copy}
                          onClick={(e) => copySecret(e, `gc-${idx}`, c.secret)}
                        >
                          {copiedId === `gc-${idx}` ? "已复制" : "复制"}
                        </Button>
                      </td>
                      <td className="pe-3 text-end text-text-disabled">
                        <ChevronRight className="inline size-3.5" />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {tab === "pivots" && (
              <table className="bui-table bui-table-sm">
                <thead>
                  <tr>
                    <th className="ps-4">目标</th>
                    <th>跳板主机</th>
                    <th>权限</th>
                    <th>隧道 / PTY</th>
                    <th>备注</th>
                    <th className="w-8 pe-3" />
                  </tr>
                </thead>
                <tbody>
                  {data.pivots.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-12 text-center text-body-2-medium text-text-tertiary">
                        该批次暂无内网跳板记录
                      </td>
                    </tr>
                  ) : (
                    data.pivots
                      .filter(
                        (p) =>
                          !q || `${p.targetCode} ${p.host} ${p.note ?? ""}`.toLowerCase().includes(q),
                      )
                      .map((p, idx) => (
                        <tr
                          key={`${p.targetCode}-${p.host}-${idx}`}
                          onClick={() => onOpenTarget(p.runId, p.targetCode)}
                          className="cursor-pointer hover:bg-background-primary-hover"
                        >
                          <td className="ps-4 font-mono-tabular font-semibold">{p.targetCode}</td>
                          <td className="font-mono-tabular">{p.host}</td>
                          <td>
                            <Chip
                              variant="caption"
                              color={p.access === "root" ? "lime" : "yellow"}
                              className="py-0.5 uppercase"
                            >
                              {p.access}
                            </Chip>
                          </td>
                          <td className="font-mono-tabular text-text-secondary">
                            {p.pty_session || p.via || "—"}
                          </td>
                          <td className="max-w-[340px] truncate text-text-tertiary">
                            {p.note || "—"}
                          </td>
                          <td className="pe-3 text-end text-text-disabled">
                            <ChevronRight className="inline size-3.5" />
                          </td>
                        </tr>
                      ))
                  )}
                </tbody>
              </table>
            )}

            {tab === "hosts" && (
              <table className="bui-table bui-table-sm">
                <thead>
                  <tr>
                    <th className="ps-4">目标</th>
                    <th>内网 IP</th>
                    <th>开放端口</th>
                    <th>发现来源</th>
                    <th className="w-8 pe-3" />
                  </tr>
                </thead>
                <tbody>
                  {data.internalHosts
                    .filter(
                      (h) => !q || `${h.targetCode} ${h.ip} ${h.source}`.toLowerCase().includes(q),
                    )
                    .slice(0, 150)
                    .map((h, idx) => (
                      <tr
                        key={`${h.targetCode}-${h.ip}-${idx}`}
                        onClick={() => onOpenTarget(h.runId, h.targetCode)}
                        className="cursor-pointer hover:bg-background-primary-hover"
                      >
                        <td className="ps-4 font-mono-tabular font-semibold">{h.targetCode}</td>
                        <td className="font-mono-tabular">{h.ip}</td>
                        <td className="font-mono-tabular text-text-secondary">
                          {h.ports?.length ? h.ports.join(", ") : "—"}
                        </td>
                        <td className="max-w-[380px] truncate text-text-tertiary">{h.source}</td>
                        <td className="pe-3 text-end text-text-disabled">
                          <ChevronRight className="inline size-3.5" />
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            )}

            {tab === "targets" && (
              <table className="bui-table bui-table-sm">
                <thead>
                  <tr>
                    <th className="ps-4">目标</th>
                    <th>领域</th>
                    <th>地址</th>
                    <th>指纹</th>
                    <th className="w-8 pe-3" />
                  </tr>
                </thead>
                <tbody>
                  {data.targets
                    .filter(
                      (t) =>
                        !q ||
                        `${t.targetCode} ${t.addr} ${t.fingerprint ?? ""}`.toLowerCase().includes(q),
                    )
                    .map((t, idx) => (
                      <tr
                        key={`${t.targetCode}-${t.addr}-${idx}`}
                        onClick={() => onOpenTarget(t.runId, t.targetCode)}
                        className="cursor-pointer hover:bg-background-primary-hover"
                      >
                        <td className="ps-4 font-mono-tabular font-semibold">{t.targetCode}</td>
                        <td className="text-text-secondary">
                          {DOMAIN_META[t.domain]?.label ?? t.domain}
                        </td>
                        <td className="font-mono-tabular">{t.addr}</td>
                        <td className="max-w-[360px] truncate text-text-tertiary">
                          {t.fingerprint || "—"}
                        </td>
                        <td className="pe-3 text-end text-text-disabled">
                          <ChevronRight className="inline size-3.5" />
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            )}

            {tab === "pocs" && (
              <table className="bui-table bui-table-sm">
                <thead>
                  <tr>
                    <th className="ps-4">目标</th>
                    <th>PoC / 归档路径</th>
                    <th className="w-8 pe-3" />
                  </tr>
                </thead>
                <tbody>
                  {data.pocs.length === 0 ? (
                    <tr>
                      <td colSpan={3} className="py-12 text-center text-body-2-medium text-text-tertiary">
                        暂无已登记 PoC 文件
                      </td>
                    </tr>
                  ) : (
                    data.pocs
                      .filter((p) => !q || `${p.targetCode} ${p.path}`.toLowerCase().includes(q))
                      .map((p, idx) => (
                        <tr
                          key={`${p.targetCode}-${p.path}-${idx}`}
                          onClick={() => onOpenTarget(p.runId, p.targetCode)}
                          className="cursor-pointer hover:bg-background-primary-hover"
                        >
                          <td className="ps-4 font-mono-tabular font-semibold">{p.targetCode}</td>
                          <td className="font-mono-tabular text-text-secondary">
                            <span className="inline-flex items-center gap-1.5">
                              <Terminal className="size-3.5 text-text-tertiary" />
                              {p.path}
                            </span>
                          </td>
                          <td className="pe-3 text-end text-text-disabled">
                            <ChevronRight className="inline size-3.5" />
                          </td>
                        </tr>
                      ))
                  )}
                </tbody>
              </table>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

/**
 * 3. 运行对比（跨 16 个历史批次横向对比得分、KV-Cache 与消耗）
 */
export function RunsCompareView({
  runs,
  selectedRunId,
  onSelectRun,
}: {
  runs: RunOverview[];
  selectedRunId: string;
  onSelectRun: (runId: string) => void;
}) {
  const [sortBy, setSortBy] = useState<"updated" | "score" | "cache" | "tokens">("updated");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");

  const toggleSort = (f: typeof sortBy) => {
    if (sortBy === f) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else {
      setSortBy(f);
      setSortDir("desc");
    }
  };

  const sortedRuns = useMemo(() => {
    const dir = sortDir === "asc" ? 1 : -1;
    return [...runs].sort((a, b) => {
      if (sortBy === "score") return (a.scorePct - b.scorePct || a.flagsCaptured - b.flagsCaptured) * dir;
      if (sortBy === "cache") return (a.cacheHitRatePct - b.cacheHitRatePct) * dir;
      if (sortBy === "tokens") {
        return (a.promptTokens + a.completionTokens - (b.promptTokens + b.completionTokens)) * dir;
      }
      return (Date.parse(a.updatedAt) - Date.parse(b.updatedAt)) * dir;
    });
  }, [runs, sortBy, sortDir]);

  const sortIcon = (f: typeof sortBy) =>
    sortBy !== f ? (
      <ArrowUpDown className="ms-1 inline size-3 opacity-35" />
    ) : sortDir === "asc" ? (
      <ArrowUp className="ms-1 inline size-3 text-accent-500" />
    ) : (
      <ArrowDown className="ms-1 inline size-3 text-accent-500" />
    );

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
      <div className="mx-auto max-w-[1360px] space-y-4">
        <div className="flex items-center gap-2">
          <h1 className="text-title-3-semibold text-text-primary">历史批次对比</h1>
          <Counter>{runs.length}</Counter>
        </div>

        <section className="overflow-hidden rounded-2xl border border-border-table bg-background-primary-default shadow-card">
          <div className="overflow-x-auto">
            <table className="bui-table bui-table-sm">
              <thead>
                <tr>
                  <th className="ps-4">批次 ID</th>
                  <th>状态</th>
                  <th>模型 / 档位</th>
                  <th>
                    <button
                      type="button"
                      onClick={() => toggleSort("score")}
                      className="inline-flex cursor-pointer items-center hover:text-text-primary"
                    >
                      交付进度{sortIcon("score")}
                    </button>
                  </th>
                  <th className="text-end">
                    <button
                      type="button"
                      onClick={() => toggleSort("cache")}
                      className="inline-flex cursor-pointer items-center hover:text-text-primary"
                    >
                      KV-Cache{sortIcon("cache")}
                    </button>
                  </th>
                  <th className="text-end">
                    <button
                      type="button"
                      onClick={() => toggleSort("tokens")}
                      className="inline-flex cursor-pointer items-center hover:text-text-primary"
                    >
                      总 Token{sortIcon("tokens")}
                    </button>
                  </th>
                  <th className="text-end">
                    <button
                      type="button"
                      onClick={() => toggleSort("updated")}
                      className="inline-flex cursor-pointer items-center hover:text-text-primary"
                    >
                      更新时间{sortIcon("updated")}
                    </button>
                  </th>
                  <th className="w-8 pe-3" />
                </tr>
              </thead>
              <tbody>
                {sortedRuns.map((r) => {
                  const isCurrent = r.runId === selectedRunId;
                  return (
                    <tr
                      key={r.runId}
                      onClick={() => onSelectRun(r.runId)}
                      className={`cursor-pointer hover:bg-background-primary-hover ${
                        isCurrent ? "bg-background-secondary-default/70" : ""
                      }`}
                    >
                      <td className="ps-4 whitespace-nowrap">
                        <div className="flex items-center gap-2">
                          <span className="font-mono-tabular font-semibold text-text-primary">
                            {r.runId}
                          </span>
                          {isCurrent && (
                            <Chip variant="caption" color="blue" className="py-0.5">
                              当前
                            </Chip>
                          )}
                        </div>
                      </td>
                      <td className="whitespace-nowrap">
                        <span className="inline-flex items-center gap-1.5 text-body-2-medium text-text-secondary">
                          <StatusDot
                            color={
                              r.status === "running"
                                ? "green"
                                : r.status === "completed"
                                  ? "indigo"
                                  : "yellow"
                            }
                            halo={r.status === "running"}
                          />
                          {r.status === "running"
                            ? "运行中"
                            : r.status === "completed"
                              ? "已完成"
                              : "已中断"}
                        </span>
                      </td>
                      <td className="font-mono-tabular whitespace-nowrap text-caption-1-medium text-text-tertiary">
                        {r.model || "—"}
                        {r.profile ? ` · ${r.profile}` : ""}
                      </td>
                      <td className="whitespace-nowrap">
                        <div className="flex items-center gap-2">
                          <span className="font-mono-tabular w-12 font-medium">
                            {r.flagsCaptured}/{r.flagsTotal}
                          </span>
                          <span className="hidden h-1.5 w-16 overflow-hidden rounded-full bg-background-tertiary-default sm:inline-block">
                            <span
                              className={`block h-full rounded-full ${
                                r.scorePct >= 60 ? "bg-green-500" : r.scorePct > 0 ? "bg-yellow-500" : "bg-transparent"
                              }`}
                              style={{ width: `${Math.min(100, r.scorePct)}%` }}
                            />
                          </span>
                          <Chip
                            variant="caption"
                            color={r.scorePct >= 60 ? "lime" : r.scorePct > 0 ? "yellow" : "neutral"}
                            className="font-mono-tabular py-0.5"
                          >
                            {r.scorePct}%
                          </Chip>
                        </div>
                      </td>
                      <td className="font-mono-tabular whitespace-nowrap text-end text-status-lime-text">
                        {r.cacheHitRatePct}%
                      </td>
                      <td className="font-mono-tabular whitespace-nowrap text-end text-text-secondary">
                        {fmtTokens(r.promptTokens + r.completionTokens)}
                      </td>
                      <td className="font-mono-tabular whitespace-nowrap text-end text-caption-1-medium text-text-tertiary">
                        {fmtDateTime(r.updatedAt)}
                      </td>
                      <td className="pe-3 text-end text-text-disabled">
                        <ChevronRight className="inline size-3.5" />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
}

/**
 * 4. 模型与档位（各模型真实消耗 + 只读 config/profiles.yaml）
 */
export function ModelsConfigView({
  dashboard,
  systemConfig,
}: {
  dashboard: DashboardData | null;
  systemConfig: SystemConfigData | null;
}) {
  const [copied, setCopied] = useState(false);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
      <div className="mx-auto max-w-[1360px] space-y-4">
        <h1 className="text-title-3-semibold text-text-primary">模型与档位配置</h1>

        <section className="overflow-hidden rounded-2xl border border-border-table bg-background-primary-default shadow-card">
          <div className="border-b border-separator-border px-4 py-3 text-body-medium text-text-primary">
            已观测模型汇总
          </div>
          <div className="overflow-x-auto">
            <table className="bui-table bui-table-sm">
              <thead>
                <tr>
                  <th className="ps-4">模型标识</th>
                  <th className="text-end">批次数</th>
                  <th className="text-end">总输入</th>
                  <th className="text-end">缓存命中</th>
                  <th className="text-end">缓存命中率</th>
                  <th className="pe-4 text-end">总输出</th>
                </tr>
              </thead>
              <tbody>
                {(dashboard?.models ?? []).map((m) => (
                  <tr key={m.model}>
                    <td className="ps-4 font-mono-tabular font-semibold text-text-primary">
                      {m.model}
                    </td>
                    <td className="font-mono-tabular text-end">{m.runs}</td>
                    <td className="font-mono-tabular text-end">{fmtTokens(m.promptTokens)}</td>
                    <td className="font-mono-tabular text-end">{fmtTokens(m.cachedTokens)}</td>
                    <td className="font-mono-tabular text-end">
                      <Chip
                        variant="caption"
                        color={m.cacheRatePct >= 80 ? "lime" : "neutral"}
                        className="py-0.5"
                      >
                        {m.cacheRatePct}%
                      </Chip>
                    </td>
                    <td className="pe-4 font-mono-tabular text-end text-text-secondary">
                      {fmtTokens(m.completionTokens)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="overflow-hidden rounded-2xl border border-border-table bg-background-primary-default shadow-card">
          <div className="flex items-center justify-between border-b border-separator-border px-4 py-2.5">
            <span className="font-mono-tabular text-body-2-semibold text-text-primary">
              config/profiles.yaml（只读）
            </span>
            {systemConfig?.profilesYaml && (
              <Button
                variant="secondary"
                size="xs"
                leadingIcon={copied ? Check : Copy}
                onClick={() => {
                  void navigator.clipboard.writeText(systemConfig.profilesYaml ?? "");
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                }}
              >
                {copied ? "已复制" : "复制"}
              </Button>
            )}
          </div>
          <pre className="font-mono-tabular max-h-[420px] overflow-auto bg-background-secondary-default p-4 text-xs leading-relaxed text-text-secondary">
            {systemConfig?.profilesYaml ?? "(未读取到 config/profiles.yaml)"}
          </pre>
        </section>
      </div>
    </div>
  );
}

/**
 * 5. Skill 方法论（浏览 skills/*.md 与 <= 1536B 约束水位）
 */
export function SkillsBoardView({ systemConfig }: { systemConfig: SystemConfigData | null }) {
  const skills = systemConfig?.skills ?? [];
  const [selectedName, setSelectedName] = useState<string>("");
  const active = skills.find((s) => s.name === selectedName) ?? skills[0] ?? null;

  return (
    <div className="min-h-0 flex-1 overflow-hidden p-4">
      <div className="mx-auto grid h-full max-w-[1360px] grid-cols-1 gap-4 lg:grid-cols-[280px_1fr]">
        <section className="flex min-h-0 flex-col overflow-hidden rounded-2xl border border-border-table bg-background-primary-default shadow-card">
          <div className="flex items-center justify-between border-b border-separator-border px-4 py-3">
            <span className="text-body-medium text-text-primary">Skill SOP 清单</span>
            <Counter>{skills.length}</Counter>
          </div>
          <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
            {skills.map((s) => {
              const pct = Math.min(100, Math.round((s.bytes / s.limitBytes) * 100));
              const isSelected = active?.name === s.name;
              const over = s.bytes > s.limitBytes;
              return (
                <button
                  key={s.name}
                  type="button"
                  onClick={() => setSelectedName(s.name)}
                  className={`w-full cursor-pointer rounded-xl px-3 py-2 text-left transition-colors ${
                    isSelected
                      ? "bg-background-tertiary-default text-text-primary"
                      : "text-text-secondary hover:bg-background-secondary-default"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono-tabular truncate text-body-2-semibold">{s.name}</span>
                    <span
                      className={`font-mono-tabular text-caption-1-medium ${
                        over ? "text-status-rose-text" : "text-text-tertiary"
                      }`}
                    >
                      {fmtBytes(s.bytes)}
                    </span>
                  </div>
                  <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-background-secondary-default">
                    <div
                      className={`h-full rounded-full ${over ? "bg-rose-500" : "bg-accent-500"}`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        <section className="flex min-h-0 flex-col overflow-hidden rounded-2xl border border-border-table bg-background-primary-default shadow-card">
          <div className="flex items-center justify-between border-b border-separator-border px-4 py-3">
            <span className="font-mono-tabular text-body-2-semibold text-text-primary">
              {active ? `skills/${active.fileName}` : "选择左侧 Skill 查看"}
            </span>
            {active && (
              <Chip
                variant="caption"
                color={active.bytes <= active.limitBytes ? "lime" : "rose"}
                className="font-mono-tabular py-0.5"
              >
                {active.bytes} / {active.limitBytes} B
              </Chip>
            )}
          </div>
          <pre className="font-mono-tabular min-h-0 flex-1 overflow-auto bg-background-secondary-default p-5 text-xs leading-relaxed whitespace-pre-wrap text-text-secondary">
            {active?.content ?? "未加载到 skills/*.md"}
          </pre>
        </section>
      </div>
    </div>
  );
}
