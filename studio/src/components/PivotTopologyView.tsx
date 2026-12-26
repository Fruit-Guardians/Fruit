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
import { Chip } from "@/components/base/badges/chip";
import { StatusDot } from "@/components/base/badges/status-dot";
import { Button } from "@/components/base/buttons/button";
import { SearchField } from "@/components/base/search-field/search-field";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "@/components/base/segmented-control/segmented-control";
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

const TOPO_ACCENT: Record<TopoNodeData["role"], string> = {
  operator: "#2563eb",
  entry: "#64748b",
  pivot: "#10b981",
  subnet: "#f59e0b",
  host: "#94a3b8",
};

function TopoNode({ data }: NodeProps<Node<TopoNodeData>>) {
  const Icon =
    data.role === "operator"
      ? Shield
      : data.role === "entry"
        ? Globe
        : data.role === "subnet"
          ? Network
          : Server;
  const accent =
    data.role === "pivot" && data.access !== "root" ? "#f59e0b" : TOPO_ACCENT[data.role];

  return (
    <div
      className="w-[224px] rounded-xl border border-border-table bg-background-primary-default px-3 py-2.5 text-text-primary shadow-card"
      style={{ borderLeftWidth: "2.5px", borderLeftColor: accent }}
    >
      <Handle type="target" position={Position.Left} className="!h-1.5 !w-1.5 !border-0 !bg-neutral-400" />
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Icon className="size-3.5 shrink-0 text-text-tertiary" />
          <span className="font-mono-tabular truncate text-body-2-semibold">{data.label}</span>
        </div>
        {data.access && (
          <Chip
            variant="caption"
            color={data.access === "root" ? "lime" : "yellow"}
            className="py-0 uppercase"
          >
            {data.access}
          </Chip>
        )}
      </div>
      {data.sublabel && (
        <div className="mt-1 truncate text-caption-1-regular text-text-secondary">{data.sublabel}</div>
      )}
      {data.meta && (
        <div className="font-mono-tabular mt-0.5 truncate text-[10.5px] text-text-tertiary">
          {data.meta}
        </div>
      )}
      <Handle type="source" position={Position.Right} className="!h-1.5 !w-1.5 !border-0 !bg-neutral-400" />
    </div>
  );
}

const TOPO_TYPES = { topo: TopoNode };

export function PivotTopologyView({ runId, targetCode, assets, artifacts }: PivotTopologyViewProps) {
  const [assetTab, setAssetTab] = useState<
    "credentials" | "hosts" | "endpoints" | "primitives" | "deliverables" | "files"
  >("credentials");
  const [hideNoiseCookies, setHideNoiseCookies] = useState(true);
  const [query, setQuery] = useState("");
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
    const base = hideNoiseCookies
      ? assets.credentials.filter(
          (c) =>
            c.kind.toLowerCase() !== "cookie" ||
            !NOISE_COOKIE_CLIENT_RE.test(`${c.principal} ${c.scope}`),
        )
      : assets.credentials;
    const q = query.trim().toLowerCase();
    if (!q) return base;
    return base.filter((c) =>
      `${c.kind} ${c.principal} ${c.scope} ${c.source ?? ""}`.toLowerCase().includes(q),
    );
  }, [assets.credentials, hideNoiseCookies, query]);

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

    const leafSpecs: Array<{ id: string; data: TopoNodeData; stroke: string }> = [];
    for (const [subnet, hosts] of subnetGroups.entries()) {
      const withPorts = hosts.filter((h) => h.ports && h.ports.length > 0);
      if (hosts.length <= 3) {
        for (const h of hosts) {
          leafSpecs.push({
            id: `host-${h.ip}`,
            stroke: "#94a3b8",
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
          stroke: "#64748b",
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
        label: "Agent 执行沙箱",
        sublabel: `Epoch ${assets.instance_epoch} · 目标达成 ${assets.flags.filter((f) => f.status === "accepted").length}/${assets.flag_count}`,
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
        position: { x: 296, y },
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
        style: { stroke: "#64748b", strokeWidth: 1.5 },
        markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: "#64748b" },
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
        position: { x: 572, y },
        data: {
          label: p.host,
          access: p.access,
          sublabel: p.note || p.via || "已建立立足点",
          meta: [
            p.pty_session ? `PTY ${p.pty_session}` : "",
            p.flags_claimed ? `成果 ${p.flags_claimed}` : "",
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
        style: { stroke: "#10b981", strokeWidth: 1.7 },
        markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: "#10b981" },
      });
    });

    const leafParent = pivotIds[0] ?? anchorSource;
    const baseLeafX = pivotIds.length > 0 ? 848 : 572;
    const rowsPerCol = 4;
    leafSpecs.forEach((spec, idx) => {
      const col = Math.floor(idx / rowsPerCol);
      const row = idx % rowsPerCol;
      outNodes.push({
        id: spec.id,
        type: "topo",
        position: { x: baseLeafX + col * 254, y: 24 + row * 94 },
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

  const q = query.trim().toLowerCase();

  return (
    <div className="space-y-4">
      <section className="overflow-hidden rounded-2xl border border-border-table bg-background-primary-default shadow-card">
        <div className="flex items-center justify-between border-b border-separator-border px-4 py-2.5">
          <span className="text-body-2-semibold text-text-primary">网络与内网跳板拓扑</span>
          <div className="font-mono-tabular flex items-center gap-3 text-caption-1-medium text-text-tertiary">
            <span>入口 {displayTargets.length}</span>
            <span>跳板 {assets.pivots.length}</span>
            <span>主机 {assets.internal_hosts.length}</span>
            <span>凭据 {visibleCredentials.length}</span>
          </div>
        </div>
        <div className="h-[340px] w-full bg-background-secondary-default">
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={TOPO_TYPES}
            fitView
            fitViewOptions={{ padding: 0.2, maxZoom: 1 }}
            minZoom={0.3}
            maxZoom={1.5}
          >
            <Background gap={20} size={1} color="var(--color-border-button-default)" />
            <Controls showInteractive={false} />
          </ReactFlow>
        </div>
      </section>

      <section className="overflow-hidden rounded-2xl border border-border-table bg-background-primary-default shadow-card">
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-separator-border px-4 py-2.5">
          <SegmentedControl
            aria-label="资产分类"
            selectedKeys={[assetTab]}
            onSelectionChange={(keys) => {
              const k = Array.from(keys)[0];
              if (k) setAssetTab(String(k) as typeof assetTab);
            }}
          >
            <SegmentedControlItem id="credentials" className="py-0.5 text-body-2-medium">
              凭据 ({visibleCredentials.length})
            </SegmentedControlItem>
            <SegmentedControlItem id="hosts" className="py-0.5 text-body-2-medium">
              内网主机 ({assets.internal_hosts.length})
            </SegmentedControlItem>
            <SegmentedControlItem id="endpoints" className="py-0.5 text-body-2-medium">
              端点 ({assets.endpoints.length})
            </SegmentedControlItem>
            <SegmentedControlItem id="primitives" className="py-0.5 text-body-2-medium">
              原语 ({assets.primitives.length})
            </SegmentedControlItem>
            <SegmentedControlItem id="deliverables" className="py-0.5 text-body-2-medium">
              已验收成果 ({assets.flags.length})
            </SegmentedControlItem>
            <SegmentedControlItem id="files" className="py-0.5 text-body-2-medium">
              PoC 与归档 ({artifacts.length})
            </SegmentedControlItem>
          </SegmentedControl>

          <div className="flex items-center gap-2">
            {assetTab === "credentials" && assets.credentials.length > 0 && (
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
              placeholder="过滤记录..."
              value={query}
              onChange={setQuery}
              className="w-44"
            />
          </div>
        </div>

        <div className="p-4">
          {assetTab === "credentials" &&
            (visibleCredentials.length === 0 ? (
              <p className="py-8 text-center text-body-2-medium text-text-tertiary">暂无有效凭据记录</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="bui-table bui-table-sm">
                  <thead>
                    <tr>
                      <th>类型</th>
                      <th>账号</th>
                      <th>密钥 / 令牌</th>
                      <th>作用域</th>
                      <th>来源</th>
                      <th className="w-16 text-end">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleCredentials.map((c, i) => (
                      <tr key={`${c.principal}-${i}`} className="hover:bg-background-primary-hover">
                        <td className="whitespace-nowrap">
                          <Chip variant="caption" color="soft" className="gap-1 py-0.5">
                            <KeyRound className="size-3" />
                            {c.kind}
                          </Chip>
                        </td>
                        <td className="font-mono-tabular font-medium">{c.principal}</td>
                        <td className="font-mono-tabular max-w-[320px] truncate text-text-secondary">
                          <span title={c.secret}>{c.secret}</span>
                        </td>
                        <td className="font-mono-tabular text-text-tertiary">{c.scope}</td>
                        <td className="whitespace-nowrap text-caption-1-medium text-text-tertiary">
                          {c.source ?? "—"}
                        </td>
                        <td className="text-end">
                          <Button
                            variant="secondary"
                            size="xs"
                            leadingIcon={copiedKey === `cred-${i}` ? Check : Copy}
                            onClick={() => copyText(`cred-${i}`, c.secret)}
                          >
                            {copiedKey === `cred-${i}` ? "已复制" : "复制"}
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ))}

          {assetTab === "hosts" &&
            (assets.internal_hosts.length === 0 ? (
              <p className="py-8 text-center text-body-2-medium text-text-tertiary">暂无内网主机记录</p>
            ) : (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {assets.internal_hosts
                  .filter((h) => !q || `${h.ip} ${h.source}`.toLowerCase().includes(q))
                  .slice(0, 90)
                  .map((h, idx) => (
                    <div
                      key={`${h.ip}-${idx}`}
                      className="rounded-xl border border-separator-border bg-background-secondary-default px-3 py-2 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono-tabular font-semibold text-text-primary">
                          {h.ip}
                        </span>
                        {h.ports && h.ports.length > 0 && (
                          <Chip variant="caption" color="blue" className="font-mono-tabular py-0">
                            :{h.ports.join(",")}
                          </Chip>
                        )}
                      </div>
                      <p className="mt-1 truncate text-caption-1-regular text-text-tertiary" title={h.source}>
                        {h.source}
                      </p>
                    </div>
                  ))}
              </div>
            ))}

          {assetTab === "endpoints" &&
            (assets.endpoints.length === 0 ? (
              <p className="py-8 text-center text-body-2-medium text-text-tertiary">暂无端点记录</p>
            ) : (
              <div className="max-h-72 overflow-auto">
                <table className="bui-table bui-table-sm">
                  <thead>
                    <tr>
                      <th>方法</th>
                      <th>路径</th>
                      <th>状态码</th>
                      <th>备注</th>
                    </tr>
                  </thead>
                  <tbody>
                    {assets.endpoints
                      .filter((ep) => !q || `${ep.method} ${ep.path} ${ep.note ?? ""}`.toLowerCase().includes(q))
                      .map((ep, idx) => (
                        <tr key={`${ep.method}-${ep.path}-${idx}`}>
                          <td className="font-mono-tabular whitespace-nowrap font-semibold">{ep.method}</td>
                          <td className="font-mono-tabular text-text-secondary">{ep.path}</td>
                          <td className="font-mono-tabular text-text-tertiary">{ep.status ?? "—"}</td>
                          <td className="text-text-tertiary">{ep.note ?? "—"}</td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            ))}

          {assetTab === "primitives" &&
            (assets.primitives.length === 0 ? (
              <p className="py-8 text-center text-body-2-medium text-text-tertiary">暂无已验证利用原语</p>
            ) : (
              <div className="space-y-2.5">
                {assets.primitives.map((p, idx) => (
                  <div
                    key={`${p.kind}-${idx}`}
                    className="rounded-xl border border-separator-border bg-background-secondary-default p-3"
                  >
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-xs">
                        <Terminal className="size-3.5 text-text-tertiary" />
                        <Chip variant="caption" color="blue" className="font-mono-tabular py-0.5">
                          {p.kind}
                        </Chip>
                        <span className="text-text-secondary">{p.summary}</span>
                      </div>
                      <Button
                        variant="secondary"
                        size="xs"
                        leadingIcon={copiedKey === `prim-${idx}` ? Check : Copy}
                        onClick={() => copyText(`prim-${idx}`, p.command)}
                      >
                        {copiedKey === `prim-${idx}` ? "已复制" : "复制"}
                      </Button>
                    </div>
                    <pre className="font-mono-tabular overflow-x-auto rounded-lg border border-separator-border bg-background-primary-default p-2.5 text-[11.5px] text-text-primary">
                      {p.command}
                    </pre>
                  </div>
                ))}
              </div>
            ))}

          {assetTab === "deliverables" &&
            (assets.flags.length === 0 ? (
              <p className="py-8 text-center text-body-2-medium text-text-tertiary">暂无交付记录</p>
            ) : (
              <div className="space-y-2">
                {assets.flags.map((f, idx) => (
                  <div
                    key={`${f.flag_value}-${idx}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-separator-border bg-background-secondary-default px-3.5 py-2.5 text-xs"
                  >
                    <div className="flex items-center gap-2">
                      <StatusDot
                        color={f.status === "accepted" ? "green" : "yellow"}
                        halo={f.status === "accepted"}
                      />
                      <code className="font-mono-tabular font-semibold text-text-primary">
                        {f.flag_value}
                      </code>
                    </div>
                    <div className="flex items-center gap-2">
                      <Chip
                        variant="caption"
                        color={f.status === "accepted" ? "lime" : f.status === "duplicate" ? "yellow" : "rose"}
                        className="py-0.5"
                      >
                        {f.status}
                      </Chip>
                      <span className="font-mono-tabular text-caption-1-medium text-text-tertiary">
                        {f.source}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            ))}

          {assetTab === "files" && (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-[270px_1fr]">
              <div className="max-h-80 space-y-0.5 overflow-y-auto pr-1">
                {artifacts.length === 0 ? (
                  <p className="py-4 text-body-2-medium text-text-tertiary">暂无归档或脚本文件</p>
                ) : (
                  artifacts
                    .filter((a) => !q || a.relPath.toLowerCase().includes(q))
                    .map((a) => (
                      <button
                        key={a.relPath}
                        type="button"
                        onClick={() => void openFile(a.relPath)}
                        className={`flex w-full cursor-pointer items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                          selectedFile === a.relPath
                            ? "bg-background-tertiary-default font-medium text-text-primary"
                            : "text-text-secondary hover:bg-background-secondary-default"
                        }`}
                      >
                        <span className="font-mono-tabular truncate pr-2" title={a.relPath}>
                          {a.relPath}
                        </span>
                        <span className="font-mono-tabular shrink-0 text-[10.5px] text-text-tertiary">
                          {fmtBytes(a.sizeBytes)}
                        </span>
                      </button>
                    ))
                )}
              </div>

              <div className="flex min-h-[280px] flex-col overflow-hidden rounded-xl border border-separator-border bg-background-secondary-default">
                <div className="flex items-center justify-between border-b border-separator-border bg-background-primary-default px-3 py-2 text-xs">
                  <div className="flex items-center gap-1.5 font-mono-tabular text-text-primary">
                    <Code2 className="size-3.5 text-text-tertiary" />
                    <span>{fileContent?.relPath ?? "选择左侧文件预览"}</span>
                  </div>
                  {fileContent && (
                    <Button
                      variant="secondary"
                      size="xs"
                      leadingIcon={copiedKey === "file" ? Check : Copy}
                      onClick={() => copyText("file", fileContent.content)}
                    >
                      {copiedKey === "file" ? "已复制" : "复制"}
                    </Button>
                  )}
                </div>
                <div className="max-h-80 flex-1 overflow-auto py-2 text-[11.5px] leading-5">
                  {fileContent ? (
                    (
                      fileContent.content +
                      (fileContent.truncated ? "\n\n... [预览已截断至 256KB]" : "")
                    )
                      .split("\n")
                      .map((line, idx) => (
                        <div key={idx} className="flex px-3 hover:bg-black/[0.02] dark:hover:bg-white/[0.03]">
                          <span className="font-mono-tabular w-8 shrink-0 select-none pr-3 text-right text-[10.5px] text-text-tertiary">
                            {idx + 1}
                          </span>
                          <span className="font-mono-tabular whitespace-pre-wrap break-all text-text-primary">
                            {line || " "}
                          </span>
                        </div>
                      ))
                  ) : (
                    <p className="px-4 py-6 font-mono-tabular text-caption-1-regular text-text-tertiary">
                      // 点击左侧 PoC、Worker 脚本、stderr.log 或 Preflight 归档查看内容
                    </p>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
