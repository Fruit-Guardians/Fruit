import { useMemo, useState } from "react";
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import {
  Check,
  Code2,
  Copy,
  Globe,
  KeyRound,
  Network,
  Server,
  Shield,
  Terminal,
} from "lucide-react";
import type { ArtifactEntry, TargetAssets } from "../../shared/types";
import { fmtBytes, studioApi } from "../api";

interface PivotTopologyViewProps {
  runId: string;
  targetCode: string;
  assets: TargetAssets;
  artifacts: ArtifactEntry[];
}

interface TopoNodeData extends Record<string, unknown> {
  label: string;
  sublabel?: string;
  role: "operator" | "entry" | "pivot" | "subnet" | "host";
  access?: string;
  meta?: string;
}

const NOISE_COOKIE_CLIENT_RE = /\b(?:anon(?:ymous)?|unauth(?:enticated)?|pre-?auth|captcha|stale|expired)\b/i;

function TopoNode({ data }: NodeProps<Node<TopoNodeData>>) {
  const styles: Record<TopoNodeData["role"], string> = {
    operator: "border-zinc-900 bg-zinc-900 text-white dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-900",
    entry: "border-zinc-300 bg-white text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100",
    pivot:
      data.access === "root"
        ? "border-emerald-500 bg-emerald-50/70 text-zinc-900 dark:bg-emerald-950/60 dark:text-zinc-100"
        : "border-amber-400 bg-amber-50/70 text-zinc-900 dark:bg-amber-950/50 dark:text-zinc-100",
    subnet: "border-zinc-200 bg-zinc-50 text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900/80 dark:text-zinc-100",
    host: "border-zinc-200 bg-white text-zinc-900 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100",
  };
  const Icon =
    data.role === "operator"
      ? Shield
      : data.role === "entry"
        ? Globe
        : data.role === "subnet"
          ? Network
          : Server;
  return (
    <div className={`w-[216px] rounded-lg border px-3 py-2 shadow-2xs ${styles[data.role]}`}>
      <Handle type="target" position={Position.Left} className="!h-1.5 !w-1.5 !border-0 !bg-zinc-400" />
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Icon className="h-3.5 w-3.5 shrink-0 opacity-70" />
          <span className="font-mono-tabular truncate text-xs font-semibold">{data.label}</span>
        </div>
        {data.access && (
          <span className="rounded bg-black/10 px-1.5 py-0.5 text-[10px] font-semibold uppercase dark:bg-white/15">
            {data.access}
          </span>
        )}
      </div>
      {data.sublabel && <div className="mt-1 truncate text-[11px] opacity-75">{data.sublabel}</div>}
      {data.meta && (
        <div className="font-mono-tabular mt-0.5 truncate text-[10px] opacity-60">{data.meta}</div>
      )}
      <Handle type="source" position={Position.Right} className="!h-1.5 !w-1.5 !border-0 !bg-zinc-400" />
    </div>
  );
}

const TOPO_TYPES = { topo: TopoNode };

export function PivotTopologyView({ runId, targetCode, assets, artifacts }: PivotTopologyViewProps) {
  const [assetTab, setAssetTab] = useState<
    "credentials" | "hosts" | "endpoints" | "primitives" | "deliverables" | "files"
  >("credentials");
  const [hideNoiseCookies, setHideNoiseCookies] = useState(true);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState<{
    relPath: string;
    content: string;
    truncated: boolean;
  } | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const activeTargets = useMemo(
    () => assets.targets.filter((t) => t.active && t.epoch === assets.instance_epoch),
    [assets],
  );
  const displayTargets = activeTargets.length > 0 ? activeTargets : assets.targets.slice(-2);

  const visibleCredentials = useMemo(() => {
    if (!hideNoiseCookies) return assets.credentials;
    return assets.credentials.filter((c) => {
      if (c.kind.toLowerCase() !== "cookie") return true;
      return !NOISE_COOKIE_CLIENT_RE.test(`${c.principal} ${c.scope}`);
    });
  }, [assets.credentials, hideNoiseCookies]);

  const { nodes, edges } = useMemo(() => {
    const outNodes: Node<TopoNodeData>[] = [];
    const outEdges: Edge[] = [];

    const curHosts = assets.internal_hosts.filter((h) => h.epoch === assets.instance_epoch);
    const subnetGroups = new Map<string, typeof curHosts>();
    for (const h of curHosts) {
      const m = /^(\d+\.\d+\.\d+)\.\d+$/.exec(h.ip);
      const key = m ? `${m[1]}.0/24` : "other";
      const arr = subnetGroups.get(key) ?? [];
      arr.push(h);
      subnetGroups.set(key, arr);
    }

    // 右侧叶子节点列表（合并聚合网段，避免纵向堆太高导致边缘裁切）
    const leafSpecs: Array<{ id: string; data: TopoNodeData; stroke: string }> = [];
    for (const [subnet, hosts] of subnetGroups.entries()) {
      const withPorts = hosts.filter((h) => h.ports && h.ports.length > 0);
      if (hosts.length <= 3) {
        for (const h of hosts) {
          leafSpecs.push({
            id: `host-${h.ip}`,
            stroke: "#a1a1aa",
            data: {
              label: h.ip,
              sublabel: h.ports?.length ? `开放端口 ${h.ports.join(", ")}` : h.source.slice(0, 32),
              role: "host",
            },
          });
        }
      } else {
        leafSpecs.push({
          id: `subnet-${subnet}`,
          stroke: "#71717a",
          data: {
            label: subnet,
            sublabel: `${hosts.length} 台主机 · ${withPorts.length} 台含端口记录`,
            meta: withPorts
              .slice(0, 3)
              .map((h) => `.${h.ip.split(".").pop()}:${h.ports?.[0]}`)
              .join("  "),
            role: "subnet",
          },
        });
      }
    }

    const activePivots = assets.pivots.filter((p) => p.epoch === assets.instance_epoch);
    const maxRows = Math.max(displayTargets.length, activePivots.length, Math.min(leafSpecs.length, 4), 1);
    const centerY = ((maxRows - 1) * 96) / 2 + 28;

    outNodes.push({
      id: "operator",
      type: "topo",
      position: { x: 24, y: centerY },
      data: {
        label: "Fruit 沙箱入口",
        sublabel: `Epoch ${assets.instance_epoch} · 交付 ${assets.flags.filter((f) => f.status === "accepted").length}/${assets.flag_count}`,
        role: "operator",
      },
    });

    const entryIds: string[] = [];
    displayTargets.forEach((t, idx) => {
      const id = `entry-${idx}`;
      entryIds.push(id);
      const svc = assets.services.find((s) => s.target_alias === t.alias && s.epoch === assets.instance_epoch);
      const y = centerY + (idx - (displayTargets.length - 1) / 2) * 100;
      outNodes.push({
        id,
        type: "topo",
        position: { x: 290, y },
        data: {
          label: t.addr,
          sublabel: svc?.fingerprint || t.alias,
          meta: svc?.waf_detected ? "检测到 WAF" : svc?.proto,
          role: "entry",
        },
      });
      outEdges.push({
        id: `e-op-${id}`,
        source: "operator",
        target: id,
        type: "smoothstep",
        style: { stroke: "#52525b", strokeWidth: 1.5 },
        markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: "#52525b" },
      });
    });

    const anchorSource = entryIds[0] ?? "operator";
    const pivotIds: string[] = [];
    activePivots.forEach((p, idx) => {
      const id = `pivot-${idx}`;
      pivotIds.push(id);
      const y = centerY + (idx - (activePivots.length - 1) / 2) * 100;
      outNodes.push({
        id,
        type: "topo",
        position: { x: 560, y },
        data: {
          label: p.host,
          access: p.access,
          sublabel: p.note || p.via || "已建立立足点",
          meta: [
            p.pty_session ? `PTY ${p.pty_session}` : "",
            p.flags_claimed ? `旗标 ${p.flags_claimed}` : "",
          ]
            .filter(Boolean)
            .join(" · "),
          role: "pivot",
        },
      });
      outEdges.push({
        id: `e-${anchorSource}-${id}`,
        source: anchorSource,
        target: id,
        type: "smoothstep",
        animated: Boolean(p.pty_session),
        style: { stroke: "#059669", strokeWidth: 1.7 },
        markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: "#059669" },
      });
    });

    // 右侧叶子超过 4 个时自动分 2 列排布，保持舒展比例不顶底
    const leafParent = pivotIds[0] ?? anchorSource;
    const baseLeafX = pivotIds.length > 0 ? 830 : 560;
    const rowsPerCol = 4;
    leafSpecs.forEach((spec, idx) => {
      const col = Math.floor(idx / rowsPerCol);
      const row = idx % rowsPerCol;
      outNodes.push({
        id: spec.id,
        type: "topo",
        position: { x: baseLeafX + col * 250, y: 24 + row * 94 },
        data: spec.data,
      });
      outEdges.push({
        id: `e-${leafParent}-${spec.id}`,
        source: leafParent,
        target: spec.id,
        type: "smoothstep",
        style: { stroke: spec.stroke, strokeWidth: 1.3 },
        markerEnd: { type: MarkerType.ArrowClosed, width: 13, height: 13, color: spec.stroke },
      });
    });

    return { nodes: outNodes, edges: outEdges };
  }, [assets, displayTargets]);

  const openFile = async (relPath: string) => {
    setSelectedFile(relPath);
    try {
      const res = await studioApi.getFilePreview(runId, targetCode, relPath);
      setFileContent(res);
    } catch {
      setFileContent({ relPath, content: "(无法读取文件内容)", truncated: false });
    }
  };

  const copyText = (key: string, text: string) => {
    void navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1500);
  };

  const tabItems = [
    { id: "credentials", label: "凭据", count: visibleCredentials.length },
    { id: "hosts", label: "内网主机", count: assets.internal_hosts.length },
    { id: "endpoints", label: "端点", count: assets.endpoints.length },
    { id: "primitives", label: "已验证原语", count: assets.primitives.length },
    { id: "deliverables", label: "交付结果", count: assets.flags.length },
    { id: "files", label: "PoC 与归档", count: artifacts.length },
  ] as const;

  return (
    <div className="space-y-4">
      <section className="fruit-card overflow-hidden">
        <div className="flex items-center justify-between border-b border-[var(--fruit-border)] px-4 py-2.5">
          <span className="text-xs font-semibold text-[var(--fruit-text)]">网络与内网跳板拓扑</span>
          <div className="font-mono-tabular flex items-center gap-3 text-[11px] text-[var(--fruit-text-muted)]">
            <span>入口 {displayTargets.length}</span>
            <span>跳板 {assets.pivots.length}</span>
            <span>主机 {assets.internal_hosts.length}</span>
            <span>凭据 {visibleCredentials.length}</span>
          </div>
        </div>
        <div className="h-[340px] w-full bg-[var(--fruit-canvas)]">
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={TOPO_TYPES}
            fitView
            fitViewOptions={{ padding: 0.22, maxZoom: 1 }}
            minZoom={0.3}
            maxZoom={1.5}
          >
            <Background gap={20} size={1} color="#d4d4d8" className="opacity-65 dark:opacity-20" />
            <Controls showInteractive={false} />
          </ReactFlow>
        </div>
      </section>

      <section className="fruit-card overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--fruit-border)] px-4">
          <div className="flex items-center gap-1 overflow-x-auto">
            {tabItems.map((tab) => {
              const active = assetTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setAssetTab(tab.id)}
                  className={`relative flex shrink-0 items-center gap-1.5 whitespace-nowrap px-3 py-2.5 text-xs font-medium transition-colors ${
                    active
                      ? "text-[var(--fruit-text)]"
                      : "text-[var(--fruit-text-muted)] hover:text-[var(--fruit-text)]"
                  }`}
                >
                  <span>{tab.label}</span>
                  <span className="font-mono-tabular rounded-full bg-[var(--fruit-subtle)] px-1.5 py-0.2 text-[10px] text-[var(--fruit-text-muted)]">
                    {tab.count}
                  </span>
                  {active && (
                    <span className="absolute right-2 bottom-0 left-2 h-[2px] rounded-full bg-zinc-900 dark:bg-zinc-100" />
                  )}
                </button>
              );
            })}
          </div>

          {assetTab === "credentials" && assets.credentials.length > visibleCredentials.length && (
            <button
              type="button"
              onClick={() => setHideNoiseCookies((v) => !v)}
              className="whitespace-nowrap py-1 text-[11px] text-[var(--fruit-text-muted)] hover:text-[var(--fruit-text)]"
            >
              {hideNoiseCookies
                ? `已隐藏 ${assets.credentials.length - visibleCredentials.length} 条匿名/过期 Cookie（点击显示）`
                : "隐藏匿名/过期 Cookie"}
            </button>
          )}
          {assetTab === "credentials" && !hideNoiseCookies && assets.credentials.length > 0 && (
            <button
              type="button"
              onClick={() => setHideNoiseCookies(true)}
              className="whitespace-nowrap py-1 text-[11px] text-[var(--fruit-text-muted)] hover:text-[var(--fruit-text)]"
            >
              过滤匿名/过期 Cookie
            </button>
          )}
        </div>

        <div className="p-4">
          {assetTab === "credentials" && (
            visibleCredentials.length === 0 ? (
              <p className="py-8 text-center text-xs text-[var(--fruit-text-muted)]">暂无有效凭据记录</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[var(--fruit-border)] text-[11px] text-[var(--fruit-text-muted)]">
                    <tr>
                      <th className="whitespace-nowrap py-2 pr-3 font-medium">类型</th>
                      <th className="whitespace-nowrap py-2 pr-3 font-medium">账号</th>
                      <th className="whitespace-nowrap py-2 pr-3 font-medium">密钥 / 令牌</th>
                      <th className="whitespace-nowrap py-2 pr-3 font-medium">作用域</th>
                      <th className="whitespace-nowrap py-2 font-medium">来源</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--fruit-border)]">
                    {visibleCredentials.map((c, i) => (
                      <tr key={`${c.principal}-${i}`} className="hover:bg-[var(--fruit-hover)]/60">
                        <td className="whitespace-nowrap py-2 pr-3">
                          <span className="inline-flex items-center gap-1 rounded bg-[var(--fruit-subtle)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--fruit-text-secondary)]">
                            <KeyRound className="h-3 w-3" />
                            {c.kind}
                          </span>
                        </td>
                        <td className="font-mono-tabular py-2 pr-3 font-medium">{c.principal}</td>
                        <td className="font-mono-tabular max-w-[320px] truncate py-2 pr-3 text-[var(--fruit-text-secondary)]">
                          <span title={c.secret}>{c.secret}</span>
                        </td>
                        <td className="font-mono-tabular py-2 pr-3 text-[var(--fruit-text-muted)]">{c.scope}</td>
                        <td className="whitespace-nowrap py-2 text-[var(--fruit-text-faint)]">{c.source ?? "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          )}

          {assetTab === "hosts" && (
            assets.internal_hosts.length === 0 ? (
              <p className="py-8 text-center text-xs text-[var(--fruit-text-muted)]">暂无内网主机记录</p>
            ) : (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {assets.internal_hosts.slice(0, 60).map((h, idx) => (
                  <div
                    key={`${h.ip}-${idx}`}
                    className="rounded-lg border border-[var(--fruit-border)] bg-[var(--fruit-canvas)] px-3 py-2 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono-tabular font-semibold">{h.ip}</span>
                      {h.ports && h.ports.length > 0 && (
                        <span className="font-mono-tabular rounded bg-[var(--fruit-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--fruit-text-secondary)] border border-[var(--fruit-border)]">
                          :{h.ports.join(",")}
                        </span>
                      )}
                    </div>
                    <p className="mt-1 truncate text-[11px] text-[var(--fruit-text-muted)]" title={h.source}>
                      {h.source}
                    </p>
                  </div>
                ))}
              </div>
            )
          )}

          {assetTab === "endpoints" && (
            assets.endpoints.length === 0 ? (
              <p className="py-8 text-center text-xs text-[var(--fruit-text-muted)]">暂无端点记录</p>
            ) : (
              <div className="max-h-72 overflow-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[var(--fruit-border)] text-[11px] text-[var(--fruit-text-muted)]">
                    <tr>
                      <th className="py-1.5 pr-3 font-medium">方法</th>
                      <th className="py-1.5 pr-3 font-medium">路径</th>
                      <th className="py-1.5 pr-3 font-medium">状态码</th>
                      <th className="py-1.5 font-medium">备注</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--fruit-border)]">
                    {assets.endpoints.map((ep, idx) => (
                      <tr key={`${ep.method}-${ep.path}-${idx}`}>
                        <td className="font-mono-tabular whitespace-nowrap py-1.5 pr-3 font-semibold">
                          {ep.method}
                        </td>
                        <td className="font-mono-tabular py-1.5 pr-3 text-[var(--fruit-text-secondary)]">
                          {ep.path}
                        </td>
                        <td className="font-mono-tabular py-1.5 pr-3 text-[var(--fruit-text-muted)]">
                          {ep.status ?? "—"}
                        </td>
                        <td className="py-1.5 text-[var(--fruit-text-faint)]">{ep.note ?? "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          )}

          {assetTab === "primitives" && (
            assets.primitives.length === 0 ? (
              <p className="py-8 text-center text-xs text-[var(--fruit-text-muted)]">暂无已验证利用原语</p>
            ) : (
              <div className="space-y-2.5">
                {assets.primitives.map((p, idx) => (
                  <div
                    key={`${p.kind}-${idx}`}
                    className="rounded-lg border border-[var(--fruit-border)] bg-[var(--fruit-canvas)] p-3"
                  >
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-xs">
                        <Terminal className="h-3.5 w-3.5 text-[var(--fruit-text-muted)]" />
                        <span className="font-mono-tabular font-semibold">{p.kind}</span>
                        <span className="text-[var(--fruit-text-secondary)]">{p.summary}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => copyText(`prim-${idx}`, p.command)}
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--fruit-border)] bg-[var(--fruit-surface)] px-2 py-0.5 text-[11px] text-[var(--fruit-text-secondary)] hover:text-[var(--fruit-text)]"
                      >
                        {copiedKey === `prim-${idx}` ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                        {copiedKey === `prim-${idx}` ? "已复制" : "复制"}
                      </button>
                    </div>
                    <pre className="font-mono-tabular overflow-x-auto rounded-md bg-zinc-950 p-2.5 text-[11px] text-zinc-100">
                      {p.command}
                    </pre>
                  </div>
                ))}
              </div>
            )
          )}

          {assetTab === "deliverables" && (
            assets.flags.length === 0 ? (
              <p className="py-8 text-center text-xs text-[var(--fruit-text-muted)]">暂无交付记录</p>
            ) : (
              <div className="space-y-2">
                {assets.flags.map((f, idx) => (
                  <div
                    key={`${f.flag_value}-${idx}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--fruit-border)] bg-[var(--fruit-canvas)] px-3 py-2 text-xs"
                  >
                    <div className="flex items-center gap-2">
                      <span
                        className={`h-2 w-2 rounded-full ${
                          f.status === "accepted"
                            ? "bg-emerald-500"
                            : f.status === "duplicate"
                              ? "bg-amber-500"
                              : "bg-rose-500"
                        }`}
                      />
                      <code className="font-mono-tabular font-semibold">{f.flag_value}</code>
                    </div>
                    <span className="font-mono-tabular text-[11px] text-[var(--fruit-text-muted)]">
                      {f.status} · {f.source}
                    </span>
                  </div>
                ))}
              </div>
            )
          )}

          {assetTab === "files" && (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-[260px_1fr]">
              <div className="max-h-80 space-y-0.5 overflow-y-auto pr-1">
                {artifacts.length === 0 ? (
                  <p className="py-4 text-xs text-[var(--fruit-text-muted)]">暂无归档或脚本文件</p>
                ) : (
                  artifacts.map((a) => (
                    <button
                      key={a.relPath}
                      type="button"
                      onClick={() => void openFile(a.relPath)}
                      className={`flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left text-xs transition-colors ${
                        selectedFile === a.relPath
                          ? "bg-[var(--fruit-subtle)] font-medium text-[var(--fruit-text)]"
                          : "text-[var(--fruit-text-secondary)] hover:bg-[var(--fruit-hover)]/70"
                      }`}
                    >
                      <span className="font-mono-tabular truncate pr-2" title={a.relPath}>
                        {a.relPath}
                      </span>
                      <span className="font-mono-tabular shrink-0 text-[10px] text-[var(--fruit-text-faint)]">
                        {fmtBytes(a.sizeBytes)}
                      </span>
                    </button>
                  ))
                )}
              </div>

              <div className="flex min-h-[260px] flex-col overflow-hidden rounded-lg border border-[var(--fruit-border)] bg-zinc-950 text-zinc-100">
                <div className="flex items-center justify-between border-b border-zinc-800 px-3 py-2 text-xs">
                  <div className="flex items-center gap-1.5 font-mono-tabular text-zinc-300">
                    <Code2 className="h-3.5 w-3.5 text-zinc-400" />
                    <span>{fileContent?.relPath ?? "选择左侧文件预览"}</span>
                  </div>
                  {fileContent && (
                    <button
                      type="button"
                      onClick={() => copyText("file", fileContent.content)}
                      className="text-[11px] text-zinc-400 hover:text-white"
                    >
                      {copiedKey === "file" ? "已复制" : "复制"}
                    </button>
                  )}
                </div>
                <pre className="font-mono-tabular max-h-80 flex-1 overflow-auto p-3 text-[11px] leading-relaxed text-zinc-200">
                  {fileContent
                    ? fileContent.content + (fileContent.truncated ? "\n\n... [预览已截断至 256KB]" : "")
                    : "// 点击左侧 PoC、Worker 脚本、stderr.log 或 Preflight 归档查看内容"}
                </pre>
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
