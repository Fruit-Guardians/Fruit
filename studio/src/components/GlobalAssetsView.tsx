import { useMemo, useState } from "react";
import {
  ArrowUpRight,
  FileCode2,
  Globe,
  KeyRound,
  Link2,
  Network,
  Server,
} from "lucide-react";
import type { GlobalAssetsData, RunOverview } from "../../shared/types";
import { FruitSelect } from "./FruitSelect";

interface GlobalAssetsViewProps {
  runs: RunOverview[];
  data: GlobalAssetsData | null;
  onChangeRun: (runId: string) => void;
  onOpenTarget: (runId: string, code: string) => void;
}

const NOISE_COOKIE_RE = /\b(?:anon(?:ymous)?|unauth(?:enticated)?|pre-?auth|captcha|stale|expired)\b/i;

export function GlobalAssetsView({
  runs,
  data,
  onChangeRun,
  onOpenTarget,
}: GlobalAssetsViewProps) {
  const [tab, setTab] = useState<
    "targets" | "pivots" | "hosts" | "credentials" | "endpoints" | "pocs"
  >("targets");
  const [hideNoise, setHideNoise] = useState(true);

  const visibleCreds = useMemo(() => {
    const list = data?.credentials ?? [];
    if (!hideNoise) return list;
    return list.filter(
      (c) => c.kind.toLowerCase() !== "cookie" || !NOISE_COOKIE_RE.test(`${c.principal} ${c.scope}`),
    );
  }, [data, hideNoise]);

  const totalCount =
    (data?.counts.targets ?? 0) +
    (data?.counts.pivots ?? 0) +
    (data?.counts.internalHosts ?? 0) +
    visibleCreds.length +
    (data?.counts.pocs ?? 0);

  const pills = [
    { id: "targets", label: "入口目标", count: data?.counts.targets ?? 0, icon: Globe },
    { id: "pivots", label: "内网跳板", count: data?.counts.pivots ?? 0, icon: Network },
    { id: "hosts", label: "内网主机", count: data?.counts.internalHosts ?? 0, icon: Server },
    { id: "credentials", label: "凭据", count: visibleCreds.length, icon: KeyRound },
    { id: "endpoints", label: "接口", count: data?.counts.endpoints ?? 0, icon: Link2 },
    { id: "pocs", label: "PoC 脚本", count: data?.counts.pocs ?? 0, icon: FileCode2 },
  ] as const;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-semibold tracking-tight">资产</h1>
          <p className="mt-0.5 text-xs text-[var(--fruit-text-muted)]">
            共 {totalCount} 项有效资产 · 按运行批次实时聚合
          </p>
        </div>

        <div className="flex items-center gap-2">
          <FruitSelect
            ariaLabel="切换资产批次"
            value={data?.runId ?? ""}
            options={runs.map((r) => ({
              id: r.runId,
              label: r.runId,
              meta: `${r.targetsTotal} 目标`,
            }))}
            onChange={onChangeRun}
            className="w-60"
          />
        </div>
      </div>

      {/* 资产类别分段胶囊 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex flex-wrap items-center gap-1 rounded-xl bg-[var(--fruit-subtle)] p-1">
          {pills.map((p) => {
            const Icon = p.icon;
            const active = tab === p.id;
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => setTab(p.id)}
                className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-medium transition-all ${
                  active
                    ? "bg-[var(--fruit-surface)] text-[var(--fruit-text)] shadow-2xs"
                    : "text-[var(--fruit-text-muted)] hover:text-[var(--fruit-text)]"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{p.label}</span>
                <span className="font-mono-tabular text-[11px] opacity-70">{p.count}</span>
              </button>
            );
          })}
        </div>

        {tab === "credentials" && (data?.credentials.length ?? 0) > visibleCreds.length && (
          <button
            type="button"
            onClick={() => setHideNoise((v) => !v)}
            className="text-xs text-[var(--fruit-text-muted)] hover:text-[var(--fruit-text)]"
          >
            已隐藏 {(data?.credentials.length ?? 0) - visibleCreds.length} 条匿名/过期 Cookie（点击显示）
          </button>
        )}
      </div>

      <section className="fruit-card overflow-hidden">
        <div className="max-h-[600px] overflow-auto">
          {tab === "targets" && (
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 border-b border-[var(--fruit-border)] bg-[var(--fruit-surface)] text-[11px] text-[var(--fruit-text-muted)]">
                <tr>
                  <th className="py-3 pl-5 pr-3 font-medium">目标编号</th>
                  <th className="py-3 pr-3 font-medium">逻辑别名</th>
                  <th className="py-3 pr-3 font-medium">地址</th>
                  <th className="py-3 pr-5 font-medium">服务指纹</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--fruit-border)]">
                {(data?.targets ?? []).map((t, i) => (
                  <tr
                    key={`${t.targetCode}-${t.addr}-${i}`}
                    onClick={() => onOpenTarget(t.runId, t.targetCode)}
                    className="cursor-pointer hover:bg-[var(--fruit-hover)]/50"
                  >
                    <td className="font-mono-tabular py-3 pl-5 pr-3 font-semibold">
                      <span className="inline-flex items-center gap-1">
                        {t.targetCode}
                        <ArrowUpRight className="h-3 w-3 text-[var(--fruit-text-faint)]" />
                      </span>
                    </td>
                    <td className="font-mono-tabular py-3 pr-3 text-[var(--fruit-text-muted)]">{t.alias}</td>
                    <td className="font-mono-tabular py-3 pr-3">
                      <span className="rounded-md bg-[var(--fruit-subtle)] px-2 py-0.5">{t.addr}</span>
                    </td>
                    <td className="max-w-[420px] truncate py-3 pr-5 text-[var(--fruit-text-secondary)]">
                      {t.fingerprint || "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {tab === "pivots" && (
            (data?.pivots.length ?? 0) === 0 ? (
              <p className="py-16 text-center text-xs text-[var(--fruit-text-muted)]">
                该批次暂未记录结构化内网跳板（新版 Fruit 运行多阶段渗透时自动写入）
              </p>
            ) : (
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 border-b border-[var(--fruit-border)] bg-[var(--fruit-surface)] text-[11px] text-[var(--fruit-text-muted)]">
                  <tr>
                    <th className="py-3 pl-5 pr-3 font-medium">目标</th>
                    <th className="py-3 pr-3 font-medium">跳板主机</th>
                    <th className="py-3 pr-3 font-medium">权限级别</th>
                    <th className="py-3 pr-3 font-medium">经由隧道 / PTY</th>
                    <th className="py-3 pr-5 font-medium">可达网段 / 备注</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--fruit-border)]">
                  {(data?.pivots ?? []).map((p, i) => (
                    <tr
                      key={`${p.targetCode}-${p.host}-${i}`}
                      onClick={() => onOpenTarget(p.runId, p.targetCode)}
                      className="cursor-pointer hover:bg-[var(--fruit-hover)]/50"
                    >
                      <td className="font-mono-tabular py-3 pl-5 pr-3 font-semibold">{p.targetCode}</td>
                      <td className="font-mono-tabular py-3 pr-3 font-semibold">{p.host}</td>
                      <td className="py-3 pr-3">
                        <span className="rounded-full bg-emerald-50 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700">
                          {p.access}
                        </span>
                      </td>
                      <td className="font-mono-tabular py-3 pr-3 text-[var(--fruit-text-secondary)]">
                        {[p.via, p.pty_session ? `pty:${p.pty_session}` : ""].filter(Boolean).join(" · ") || "—"}
                      </td>
                      <td className="py-3 pr-5 text-[var(--fruit-text-muted)]">
                        {p.reachable_subnets?.join(", ") || p.note || "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )
          )}

          {tab === "hosts" && (
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 border-b border-[var(--fruit-border)] bg-[var(--fruit-surface)] text-[11px] text-[var(--fruit-text-muted)]">
                <tr>
                  <th className="py-3 pl-5 pr-3 font-medium">所属目标</th>
                  <th className="py-3 pr-3 font-medium">IP / 主机</th>
                  <th className="py-3 pr-3 font-medium">开放端口</th>
                  <th className="py-3 pr-5 font-medium">发现来源</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--fruit-border)]">
                {(data?.internalHosts ?? []).slice(0, 150).map((h, i) => (
                  <tr
                    key={`${h.targetCode}-${h.ip}-${i}`}
                    onClick={() => onOpenTarget(h.runId, h.targetCode)}
                    className="cursor-pointer hover:bg-[var(--fruit-hover)]/50"
                  >
                    <td className="font-mono-tabular py-2.5 pl-5 pr-3 font-semibold">{h.targetCode}</td>
                    <td className="font-mono-tabular py-2.5 pr-3">{h.ip}</td>
                    <td className="font-mono-tabular py-2.5 pr-3 text-emerald-700 dark:text-emerald-400">
                      {h.ports?.length ? h.ports.join(", ") : "—"}
                    </td>
                    <td className="max-w-[360px] truncate py-2.5 pr-5 text-[var(--fruit-text-muted)]">
                      {h.source}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {tab === "credentials" && (
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 border-b border-[var(--fruit-border)] bg-[var(--fruit-surface)] text-[11px] text-[var(--fruit-text-muted)]">
                <tr>
                  <th className="py-3 pl-5 pr-3 font-medium">目标</th>
                  <th className="py-3 pr-3 font-medium">类型</th>
                  <th className="py-3 pr-3 font-medium">账号</th>
                  <th className="py-3 pr-3 font-medium">凭据值</th>
                  <th className="py-3 pr-5 font-medium">作用域</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--fruit-border)]">
                {visibleCreds.map((c, i) => (
                  <tr
                    key={`${c.targetCode}-${c.principal}-${i}`}
                    onClick={() => onOpenTarget(c.runId, c.targetCode)}
                    className="cursor-pointer hover:bg-[var(--fruit-hover)]/50"
                  >
                    <td className="font-mono-tabular py-2.5 pl-5 pr-3 font-semibold">{c.targetCode}</td>
                    <td className="py-2.5 pr-3">
                      <span className="rounded-md bg-[var(--fruit-subtle)] px-2 py-0.5 text-[11px]">
                        {c.kind}
                      </span>
                    </td>
                    <td className="font-mono-tabular py-2.5 pr-3 font-medium">{c.principal}</td>
                    <td className="font-mono-tabular max-w-[280px] truncate py-2.5 pr-3 text-[var(--fruit-text-secondary)]">
                      {c.secret}
                    </td>
                    <td className="font-mono-tabular max-w-[260px] truncate py-2.5 pr-5 text-[var(--fruit-text-muted)]">
                      {c.scope}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {tab === "endpoints" && (
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 border-b border-[var(--fruit-border)] bg-[var(--fruit-surface)] text-[11px] text-[var(--fruit-text-muted)]">
                <tr>
                  <th className="py-3 pl-5 pr-3 font-medium">目标</th>
                  <th className="py-3 pr-3 font-medium">方法</th>
                  <th className="py-3 pr-3 font-medium">路径</th>
                  <th className="py-3 pr-5 font-medium">状态</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--fruit-border)]">
                {(data?.endpoints ?? []).slice(0, 150).map((ep, i) => (
                  <tr
                    key={`${ep.targetCode}-${ep.path}-${i}`}
                    onClick={() => onOpenTarget(ep.runId, ep.targetCode)}
                    className="cursor-pointer hover:bg-[var(--fruit-hover)]/50"
                  >
                    <td className="font-mono-tabular py-2.5 pl-5 pr-3 font-semibold">{ep.targetCode}</td>
                    <td className="font-mono-tabular py-2.5 pr-3 font-semibold text-blue-600">
                      {ep.method}
                    </td>
                    <td className="font-mono-tabular py-2.5 pr-3">{ep.path}</td>
                    <td className="font-mono-tabular py-2.5 pr-5 text-[var(--fruit-text-muted)]">
                      {ep.status ?? "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {tab === "pocs" && (
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 border-b border-[var(--fruit-border)] bg-[var(--fruit-surface)] text-[11px] text-[var(--fruit-text-muted)]">
                <tr>
                  <th className="py-3 pl-5 pr-3 font-medium">目标</th>
                  <th className="py-3 pr-5 font-medium">脚本路径</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--fruit-border)]">
                {(data?.pocs ?? []).map((p, i) => (
                  <tr
                    key={`${p.targetCode}-${p.path}-${i}`}
                    onClick={() => onOpenTarget(p.runId, p.targetCode)}
                    className="cursor-pointer hover:bg-[var(--fruit-hover)]/50"
                  >
                    <td className="font-mono-tabular py-2.5 pl-5 pr-3 font-semibold">{p.targetCode}</td>
                    <td className="font-mono-tabular py-2.5 pr-5 text-[var(--fruit-text-secondary)]">{p.path}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>
    </div>
  );
}
