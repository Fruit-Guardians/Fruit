import { useMemo, useState } from "react";
import {
  Background,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileText,
  GitBranch,
  Maximize2,
  Minus,
  Plus,
  Terminal,
  X,
} from "lucide-react";
import { Button } from "@/components/base/buttons/button";
import { SearchField } from "@/components/base/search-field/search-field";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "@/components/base/segmented-control/segmented-control";
import type { PinwhyGraphData, PinwhyNodeRecord } from "../../shared/types";
import { fmtTime, studioApi } from "../api";

interface PinwhyNativeViewProps {
  runId: string;
  targetCode: string;
  pinwhy: PinwhyGraphData;
  onJumpToTrajectory?: (req: { ts?: number; workerId?: string; label?: string }) => void;
}

/**
 * 严格对标 Pinwhy 原生视觉体系（workspace-light & audit-light）：
 * - 极简白底矩形卡片 + 左侧 2.5px 细语义色条 + 标题前 6px 小圆点；
 * - 零彩色方块图标、零大渐变装饰，节点顶部漂浮极轻状态小标签。
 */
const PINWHY_STYLE: Record<
  string,
  { label: string; dot: string; accent: string; pill: string }
> = {
  goal: {
    label: "目标",
    dot: "#2563eb",
    accent: "#3b82f6",
    pill: "bg-blue-50 text-blue-700 border-blue-200",
  },
  intent: {
    label: "意图",
    dot: "#0d9488",
    accent: "#14b8a6",
    pill: "bg-teal-50 text-teal-700 border-teal-200",
  },
  fact: {
    label: "事实",
    dot: "#059669",
    accent: "#10b981",
    pill: "bg-emerald-50 text-emerald-700 border-emerald-200",
  },
  hypothesis: {
    label: "待验证",
    dot: "#d97706",
    accent: "#f59e0b",
    pill: "bg-amber-50 text-amber-800 border-amber-200",
  },
  finding: {
    label: "发现",
    dot: "#e11d48",
    accent: "#f43f5e",
    pill: "bg-rose-50 text-rose-700 border-rose-200",
  },
  hint: {
    label: "提示",
    dot: "#6b7280",
    accent: "#9ca3af",
    pill: "bg-gray-100 text-gray-700 border-gray-200",
  },
};

function statusLabel(s?: string | null, type?: string): string {
  switch (s) {
    case "confirmed":
      return "已确认";
    case "done":
      return "已完成";
    case "active":
      return "进行中";
    case "dead":
    case "refuted":
      return "已排除";
    case "superseded":
      return "已合并";
    default:
      if (type === "goal") return "主目标";
      if (type === "intent") return "活跃";
      if (type === "fact") return "已确认";
      if (type === "finding") return "已发现";
      return "待验证";
  }
}

type PinwhyFlowData = {
  record: PinwhyNodeRecord;
  selected: boolean;
  dimmed: boolean;
};

function PinwhyOriginalNode({ data }: NodeProps<Node<PinwhyFlowData>>) {
  const rec = data.record;
  const st = PINWHY_STYLE[rec.type] ?? PINWHY_STYLE.fact;
  const isDead = rec.status === "dead" || rec.status === "refuted" || rec.status === "superseded";
  const barColor = isDead ? "#d1d5db" : st.accent;
  const dotColor = isDead ? "#9ca3af" : st.dot;

  return (
    <div className={`relative pt-2.5 transition-opacity duration-200 ${data.dimmed ? "opacity-45" : "opacity-100"}`}>
      {/* Pinwhy 原生卡片右上角极轻漂浮标签 */}
      {(rec.hot || rec.downgraded || rec.reopened || rec.type === "finding") && (
        <div className="absolute top-0 right-1.5 z-10 flex items-center gap-1">
          {rec.hot && (
            <span className="rounded border border-emerald-500/30 bg-emerald-600 px-1.5 py-0.2 text-[9.5px] font-medium text-white shadow-2xs">
              当前
            </span>
          )}
          {rec.downgraded && (
            <span className="rounded border border-amber-500/30 bg-status-yellow-background px-1.5 py-0.2 text-[9.5px] font-medium text-status-yellow-text">
              门禁降级
            </span>
          )}
          {rec.reopened && (
            <span className="rounded border border-blue-500/30 bg-status-blue-background px-1.5 py-0.2 text-[9.5px] font-medium text-status-blue-text">
              已复活
            </span>
          )}
        </div>
      )}

      <div
        className={`w-[228px] overflow-hidden rounded-lg border bg-background-primary-default px-3 py-2.5 shadow-card transition-all ${
          data.selected
            ? "border-accent-500 ring-2 ring-accent-500/20"
            : isDead
              ? "border-dashed border-separator-border opacity-70"
              : "border-border-table hover:border-border-button-hover"
        }`}
        style={{ borderLeftWidth: "2.5px", borderLeftColor: barColor }}
      >
        <Handle type="target" position={Position.Top} className="!h-1.5 !w-1.5 !border-0 !bg-gray-300" />
        <div className="flex items-start gap-1.5">
          <span
            className="mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full"
            style={{ backgroundColor: dotColor }}
          />
          <div className="line-clamp-3 text-[12px] font-medium leading-[1.45] text-[var(--ink-primary)]">
            {rec.title}
          </div>
        </div>
        <div className="font-mono-tabular mt-2 flex items-center justify-between text-[10px] text-[var(--ink-faint)]">
          <span>
            {st.label} · {statusLabel(rec.status, rec.type)}
          </span>
          <span>{rec.id}</span>
        </div>
        <Handle type="source" position={Position.Bottom} className="!h-1.5 !w-1.5 !border-0 !bg-gray-300" />
      </div>
    </div>
  );
}

const PINWHY_NODE_TYPES = { pinwhyNative: PinwhyOriginalNode };

function buildPinwhyLayout(
  visibleNodes: PinwhyNodeRecord[],
  edges: PinwhyGraphData["edges"],
  selectedId: string | null,
): { flowNodes: Node<PinwhyFlowData>[]; flowEdges: Edge[] } {
  // 自顶向下分层布局：目标 -> 活跃意图/发现 -> 已确认事实 -> 待验证假设
  // 每层最多 4 列居中换行，保证画布比例紧凑舒展、默认缩放即可清晰阅读全部标题
  const layerRank: Record<string, number> = {
    goal: 0,
    finding: 1,
    intent: 1,
    fact: 2,
    hypothesis: 3,
    hint: 3,
  };
  const groups = new Map<number, PinwhyNodeRecord[]>();
  for (const n of visibleNodes) {
    const r = layerRank[n.type] ?? 2;
    const arr = groups.get(r) ?? [];
    arr.push(n);
    groups.set(r, arr);
  }

  const MAX_COLS = 4;
  const CARD_W = 228;
  const COL_GAP = 258;
  const ROW_GAP = 122;
  const LAYER_GAP = 36;
  const maxSpanCols = Math.max(
    1,
    Math.min(
      MAX_COLS,
      ...Array.from(groups.values()).map((arr) => Math.min(arr.length, MAX_COLS)),
    ),
  );
  const canvasCenterX = ((maxSpanCols - 1) * COL_GAP + CARD_W) / 2 + 40;

  const visSet = new Set(visibleNodes.map((n) => n.id));
  const visibleEdges = edges.filter((e) => visSet.has(e.from) && visSet.has(e.to));

  // 当选中某个节点且存在关联边时，高亮其直接上下游链路，其余非关联节点轻度退隐以便一眼看清推导链
  const neighborSet = new Set<string>();
  if (selectedId) {
    neighborSet.add(selectedId);
    for (const e of visibleEdges) {
      if (e.from === selectedId) neighborSet.add(e.to);
      if (e.to === selectedId) neighborSet.add(e.from);
    }
  }
  const hasSelectionEdges = Boolean(selectedId && neighborSet.size > 1);

  const flowNodes: Node<PinwhyFlowData>[] = [];
  let cursorY = 48;

  for (const rank of Array.from(groups.keys()).sort((a, b) => a - b)) {
    const list = (groups.get(rank) ?? []).sort(
      (a, b) => Number(b.hot) - Number(a.hot) || a.seq - b.seq,
    );
    const totalRows = Math.ceil(list.length / MAX_COLS);
    for (let r = 0; r < totalRows; r++) {
      const slice = list.slice(r * MAX_COLS, (r + 1) * MAX_COLS);
      const rowWidth = (slice.length - 1) * COL_GAP + CARD_W;
      const startX = canvasCenterX - rowWidth / 2;
      slice.forEach((rec, c) => {
        flowNodes.push({
          id: rec.id,
          type: "pinwhyNative",
          position: { x: Math.round(startX + c * COL_GAP), y: cursorY },
          data: {
            record: rec,
            selected: rec.id === selectedId,
            dimmed: hasSelectionEdges && !neighborSet.has(rec.id),
          },
        });
      });
      cursorY += ROW_GAP;
    }
    cursorY += LAYER_GAP;
  }

  const flowEdges: Edge[] = visibleEdges.map((e) => {
    const isDerived = e.kind === "derived-from";
    const stroke = isDerived ? "#10b981" : e.kind === "proves" ? "#e11d48" : "#818cf8";
    const isLinked = Boolean(selectedId && (e.from === selectedId || e.to === selectedId));
    return {
      id: e.id,
      source: e.from,
      target: e.to,
      type: "smoothstep",
      animated: isLinked,
      style: {
        stroke,
        strokeWidth: isLinked ? 2 : 1.25,
        opacity: hasSelectionEdges ? (isLinked ? 1 : 0.22) : 0.85,
        strokeDasharray: isDerived ? undefined : "4 3",
      },
      markerEnd: { type: MarkerType.ArrowClosed, width: 12, height: 12, color: stroke },
    };
  });

  return { flowNodes, flowEdges };
}

function FloatingCanvasToolbar({
  showAll,
  onToggleShowAll,
  totalCount,
  visibleCount,
  zoomPct,
  onSyncZoom,
}: {
  showAll: boolean;
  onToggleShowAll: () => void;
  totalCount: number;
  visibleCount: number;
  zoomPct: number;
  onSyncZoom: () => void;
}) {
  const { zoomIn, zoomOut, fitView } = useReactFlow();

  return (
    <div className="pointer-events-auto absolute bottom-4 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1 rounded-xl border border-separator-border bg-background-primary-default/95 px-2 py-1 text-xs shadow-md backdrop-blur">
      <button
        type="button"
        onClick={() => {
          void fitView({ padding: 0.16, duration: 220, maxZoom: 1 });
          setTimeout(onSyncZoom, 240);
        }}
        title="适应画布"
        className="cursor-pointer rounded-md p-1.5 text-text-secondary hover:bg-background-secondary-default"
      >
        <Maximize2 className="h-3.5 w-3.5" />
      </button>
      <span className="h-3.5 w-px bg-separator-border" />
      <button
        type="button"
        onClick={onToggleShowAll}
        className="cursor-pointer whitespace-nowrap rounded-md px-2 py-1 text-[11px] font-medium text-text-secondary hover:bg-background-secondary-default"
      >
        {showAll ? `全局 (${totalCount})` : `现场 (${visibleCount}/${totalCount})`}
      </button>
      <span className="h-3.5 w-px bg-separator-border" />
      <button
        type="button"
        onClick={() => {
          void zoomOut({ duration: 150 });
          setTimeout(onSyncZoom, 180);
        }}
        className="cursor-pointer rounded-md p-1 text-text-secondary hover:bg-background-secondary-default"
      >
        <Minus className="h-3.5 w-3.5" />
      </button>
      <span className="font-mono-tabular w-10 text-center text-[11px] text-text-tertiary">
        {zoomPct}%
      </span>
      <button
        type="button"
        onClick={() => {
          void zoomIn({ duration: 150 });
          setTimeout(onSyncZoom, 180);
        }}
        className="cursor-pointer rounded-md p-1 text-text-secondary hover:bg-background-secondary-default"
      >
        <Plus className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

function PinwhyInner({ runId, targetCode, pinwhy, onJumpToTrajectory }: PinwhyNativeViewProps) {
  const { setCenter, getZoom } = useReactFlow();
  const [viewMode, setViewMode] = useState<"graph" | "dossier">("graph");
  const [showAll, setShowAll] = useState(pinwhy.nodes.length <= 20);
  const [zoomPct, setZoomPct] = useState(100);
  const [query, setQuery] = useState("");
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set(["dead"]));
  const [selectedId, setSelectedId] = useState<string | null>(
    pinwhy.nodes.find((n) => n.hot)?.id ?? pinwhy.nodes[0]?.id ?? null,
  );
  const [copiedEv, setCopiedEv] = useState(false);
  const [evidencePreview, setEvidencePreview] = useState<{
    path: string;
    content: string;
    truncated: boolean;
  } | null>(null);
  const [evidenceError, setEvidenceError] = useState<string | null>(null);

  const edgeConnected = useMemo(() => {
    const s = new Set<string>();
    for (const e of pinwhy.edges) {
      s.add(e.from);
      s.add(e.to);
    }
    return s;
  }, [pinwhy.edges]);

  const outlineGroups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const match = (n: PinwhyNodeRecord) =>
      !q || `${n.id} ${n.title} ${n.detail ?? ""}`.toLowerCase().includes(q);
    const all = pinwhy.nodes.filter(match);
    return [
      { id: "goal", title: "目标", items: all.filter((n) => n.type === "goal") },
      { id: "intent", title: "活跃意图", items: all.filter((n) => n.type === "intent" && n.status !== "dead") },
      { id: "finding", title: "发现", items: all.filter((n) => n.type === "finding") },
      { id: "fact", title: "已确认事实", items: all.filter((n) => n.type === "fact" && n.status !== "dead") },
      {
        id: "hypothesis",
        title: "待验证",
        items: all.filter(
          (n) =>
            n.type === "hypothesis" &&
            n.status !== "dead" &&
            n.status !== "refuted" &&
            n.status !== "superseded",
        ),
      },
      {
        id: "dead",
        title: "已排除 / 合并",
        items: all.filter(
          (n) => n.status === "dead" || n.status === "refuted" || n.status === "superseded",
        ),
      },
    ].filter((g) => g.items.length > 0);
  }, [pinwhy.nodes, query]);

  const visibleGraphNodes = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q) {
      return pinwhy.nodes.filter((n) =>
        `${n.id} ${n.title} ${n.detail ?? ""}`.toLowerCase().includes(q),
      );
    }
    if (showAll) return pinwhy.nodes;

    // 现场模式：优先呈现目标 + 发现 + 活跃意图 + HOT 活跃链，最多聚焦 18 个高信号节点，确保默认缩放一眼可读
    const core = pinwhy.nodes.filter(
      (n) =>
        n.type === "goal" ||
        n.type === "finding" ||
        (n.type === "intent" && n.status !== "dead") ||
        n.id === selectedId,
    );
    const picked = new Map<string, PinwhyNodeRecord>(core.map((n) => [n.id, n]));
    const extras = pinwhy.nodes
      .filter((n) => !picked.has(n.id) && (n.hot || edgeConnected.has(n.id)))
      .sort(
        (a, b) =>
          Number(b.hot) - Number(a.hot) ||
          Number(b.type === "fact") - Number(a.type === "fact") ||
          b.seq - a.seq,
      );
    const MAX_FOCUS_NODES = 18;
    for (const n of extras) {
      if (picked.size >= MAX_FOCUS_NODES) break;
      picked.set(n.id, n);
    }
    return Array.from(picked.values());
  }, [pinwhy.nodes, showAll, query, edgeConnected, selectedId]);

  const { flowNodes, flowEdges } = useMemo(
    () => buildPinwhyLayout(visibleGraphNodes, pinwhy.edges, selectedId),
    [visibleGraphNodes, pinwhy.edges, selectedId],
  );

  const selectedNode = useMemo(
    () => pinwhy.nodes.find((n) => n.id === selectedId) ?? null,
    [pinwhy.nodes, selectedId],
  );

  const relatedNodes = useMemo(() => {
    if (!selectedNode) return { upstream: [] as PinwhyNodeRecord[], downstream: [] as PinwhyNodeRecord[] };
    const byId = new Map(pinwhy.nodes.map((n) => [n.id, n]));
    const upstream: PinwhyNodeRecord[] = [];
    const downstream: PinwhyNodeRecord[] = [];
    for (const e of pinwhy.edges) {
      if (e.from === selectedNode.id && byId.has(e.to)) upstream.push(byId.get(e.to)!);
      if (e.to === selectedNode.id && byId.has(e.from)) downstream.push(byId.get(e.from)!);
    }
    return { upstream, downstream };
  }, [selectedNode, pinwhy.nodes, pinwhy.edges]);

  const focusNode = (id: string) => {
    setSelectedId(id);
    setEvidencePreview(null);
    setEvidenceError(null);
    const target = flowNodes.find((n) => n.id === id);
    if (target && viewMode === "graph") {
      void setCenter(target.position.x + 114, target.position.y + 45, { zoom: 0.9, duration: 280 });
    }
  };

  const openEvidence = async (ev: string) => {
    setEvidenceError(null);
    setEvidencePreview(null);
    const cleaned = ev.split(/\s+/)[0].replace(/[;,]+$/, "");
    try {
      const res = await studioApi.getFilePreview(runId, targetCode, cleaned);
      setEvidencePreview({ path: res.relPath, content: res.content, truncated: res.truncated });
    } catch (err) {
      setEvidenceError(err instanceof Error ? err.message : "无法读取证据文件");
    }
  };

  const hiddenCount = Math.max(0, pinwhy.nodes.length - visibleGraphNodes.length);

  if (pinwhy.nodes.length === 0) {
    return (
      <div className="panel-box flex h-[480px] flex-col items-center justify-center gap-1.5 text-[var(--ink-muted)]">
        <GitBranch className="h-6 w-6 text-[var(--ink-faint)]" />
        <p className="text-sm font-medium text-[var(--ink-primary)]">暂无 Pinwhy 认知图谱</p>
        <p className="text-xs">未检测到 .pinwhy/events.jsonl</p>
      </div>
    );
  }

  return (
    <div className="grid h-full min-h-0 grid-cols-1 overflow-hidden bg-background-primary-default lg:grid-cols-[264px_1fr]">
      {/* 左侧 Pinwhy 原生分组大纲栏 */}
      <aside className="flex min-h-0 flex-col border-r border-separator-border bg-background-primary-default">
        <div className="border-b border-separator-border p-2.5">
          <SearchField
            size="small"
            shape="rounded"
            placeholder="搜索节点..."
            value={query}
            onChange={setQuery}
          />
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
          {outlineGroups.map((g) => {
            const collapsed = collapsedGroups.has(g.id) && !query.trim();
            return (
              <div key={g.id} className="mb-2">
                <button
                  type="button"
                  onClick={() =>
                    setCollapsedGroups((prev) => {
                      const next = new Set(prev);
                      if (next.has(g.id)) next.delete(g.id);
                      else next.add(g.id);
                      return next;
                    })
                  }
                  className="flex w-full items-center justify-between rounded px-1.5 py-1 text-[11px] font-medium text-[var(--ink-muted)] hover:bg-[var(--surface-hover)]"
                >
                  <span className="inline-flex items-center gap-1">
                    {collapsed ? (
                      <ChevronRight className="h-3 w-3" />
                    ) : (
                      <ChevronDown className="h-3 w-3" />
                    )}
                    {g.title}
                  </span>
                  <span className="font-mono-tabular text-[10.5px]">{g.items.length}</span>
                </button>

                {!collapsed && (
                  <div className="mt-0.5 space-y-0.5">
                    {g.items.map((n) => {
                      const st = PINWHY_STYLE[n.type] ?? PINWHY_STYLE.fact;
                      const isDead =
                        n.status === "dead" || n.status === "refuted" || n.status === "superseded";
                      const active = n.id === selectedId;
                      return (
                        <button
                          key={n.id}
                          type="button"
                          onClick={() => focusNode(n.id)}
                          className={`flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors ${
                            active
                              ? "bg-blue-50/80 text-[var(--ink-primary)] dark:bg-blue-950/40"
                              : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)]"
                          }`}
                        >
                          <span
                            className="mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full"
                            style={{ backgroundColor: isDead ? "#9ca3af" : st.dot }}
                          />
                          <div className="min-w-0 flex-1">
                            <div className="line-clamp-2 text-[11.5px] font-medium leading-snug">
                              {n.title}
                            </div>
                            <div className="font-mono-tabular mt-0.5 flex items-center gap-1.5 text-[10px] text-[var(--ink-faint)]">
                              <span>{n.id}</span>
                              <span>·</span>
                              <span>{statusLabel(n.status, n.type)}</span>
                              {n.downgraded && <span className="text-amber-600">降级</span>}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* 底部 Pinwhy 经典统计底栏 */}
        <div className="font-mono-tabular border-t border-[var(--border-line)] px-3 py-2 text-[10.5px] text-[var(--ink-muted)]">
          {pinwhy.counts.total} 节点 · {pinwhy.edges.length} 关系 · {pinwhy.counts.facts} 事实
          {pinwhy.counts.downgraded > 0 && (
            <span className="ml-1.5 text-amber-600">{pinwhy.counts.downgraded} 降级</span>
          )}
        </div>
      </aside>

      {/* 右侧：论证图 / 卷宗双视角 */}
      <div className="relative flex min-h-0 flex-col overflow-hidden bg-[var(--surface-page)]">
        {/* 顶部轻量视角切换条（对标 Pinwhy audit-light.webp 顶栏 + 联动轨迹按钮） */}
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-line)] bg-[var(--surface-card)] px-4 py-2">
          <div className="font-mono-tabular truncate text-xs text-[var(--ink-muted)]">
            {selectedNode ? `${selectedNode.id} · ${selectedNode.title}` : "未选中节点"}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {selectedNode && onJumpToTrajectory && (selectedNode.ts > 0 || selectedNode.author) && (
              <Button
                variant="secondary"
                size="xs"
                leadingIcon={Terminal}
                onClick={() =>
                  onJumpToTrajectory({
                    ts: selectedNode.ts,
                    workerId: selectedNode.author,
                    label: `Pinwhy ${selectedNode.id}`,
                  })
                }
              >
                定位轨迹
              </Button>
            )}
            <SegmentedControl
              aria-label="Pinwhy 视图切换"
              selectedKeys={[viewMode]}
              onSelectionChange={(keys) => {
                const first = Array.from(keys)[0];
                if (first === "graph" || first === "dossier") setViewMode(first);
              }}
            >
              <SegmentedControlItem id="graph" className="gap-1 py-0.5 text-[11.5px]">
                <GitBranch className="h-3.5 w-3.5" />
                论证图
              </SegmentedControlItem>
              <SegmentedControlItem id="dossier" className="gap-1 py-0.5 text-[11.5px]">
                <BookOpen className="h-3.5 w-3.5" />
                卷宗
              </SegmentedControlItem>
            </SegmentedControl>
          </div>
        </div>

        {viewMode === "graph" ? (
          <div className="relative min-h-0 flex-1">
            {hiddenCount > 0 && !showAll && !query.trim() && (
              <div className="pointer-events-auto absolute top-3 left-1/2 z-10 -translate-x-1/2">
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() => setShowAll(true)}
                  className="rounded-full px-3"
                >
                  另有 {hiddenCount} 个冷节点未显示 · 查看全部
                </Button>
              </div>
            )}

            <ReactFlow
              key={`${showAll ? "all" : "focus"}-${visibleGraphNodes.length}`}
              nodes={flowNodes}
              edges={flowEdges}
              nodeTypes={PINWHY_NODE_TYPES}
              fitView
              fitViewOptions={{ padding: 0.16, minZoom: 0.3, maxZoom: 1 }}
              minZoom={0.2}
              maxZoom={1.6}
              onInit={(inst) => setTimeout(() => setZoomPct(Math.round(inst.getZoom() * 100)), 80)}
              onMove={(_, viewport) => setZoomPct(Math.round(viewport.zoom * 100))}
              onNodeClick={(_, node) => {
                setSelectedId(node.id);
                setEvidencePreview(null);
                setEvidenceError(null);
              }}
              onNodeDoubleClick={(_, node) => {
                setSelectedId(node.id);
                setViewMode("dossier");
              }}
            >
              <Background gap={18} size={1} color="var(--color-border-button-default)" />
              {/* 左下角极轻语义色标图例 */}
              <div className="pointer-events-none absolute bottom-4 left-4 z-10 hidden items-center gap-3 rounded-lg border border-separator-border bg-background-primary-default/90 px-2.5 py-1 text-[10.5px] text-text-tertiary shadow-2xs backdrop-blur xl:flex">
                {(["goal", "intent", "fact", "hypothesis", "finding"] as const).map((k) => (
                  <span key={k} className="inline-flex items-center gap-1">
                    <span
                      className="size-1.5 rounded-full"
                      style={{ backgroundColor: PINWHY_STYLE[k].dot }}
                    />
                    {PINWHY_STYLE[k].label}
                  </span>
                ))}
              </div>
              <FloatingCanvasToolbar
                showAll={showAll}
                onToggleShowAll={() => setShowAll((v) => !v)}
                totalCount={pinwhy.nodes.length}
                visibleCount={visibleGraphNodes.length}
                zoomPct={zoomPct}
                onSyncZoom={() => setZoomPct(Math.round(getZoom() * 100))}
              />
            </ReactFlow>
          </div>
        ) : (
          /* Pinwhy 原生「卷宗」视图（对标 audit-light.webp） */
          <div className="min-h-0 flex-1 overflow-y-auto p-5">
            {selectedNode ? (
              <div className="mx-auto max-w-4xl space-y-4">
                {/* 顶部主档案卡 */}
                <div className="panel-box p-5">
                  <div className="flex flex-wrap items-start justify-between gap-4">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span
                          className="h-2 w-2 rounded-full"
                          style={{ backgroundColor: (PINWHY_STYLE[selectedNode.type] ?? PINWHY_STYLE.fact).dot }}
                        />
                        <span className="font-medium text-[var(--ink-secondary)]">
                          {(PINWHY_STYLE[selectedNode.type] ?? PINWHY_STYLE.fact).label}
                        </span>
                        <span className="font-mono-tabular rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[11px] text-[var(--ink-muted)]">
                          {selectedNode.id}
                        </span>
                        {selectedNode.hot && (
                          <span className="rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[10.5px] font-medium text-emerald-700">
                            HOT 活跃链
                          </span>
                        )}
                        {selectedNode.downgraded && (
                          <span className="rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10.5px] font-medium text-amber-800">
                            VerifierGate 降级
                          </span>
                        )}
                      </div>

                      <h3 className="mt-2 text-[17px] font-semibold leading-snug text-[var(--ink-primary)]">
                        {selectedNode.title}
                      </h3>
                    </div>

                    <div className="grid shrink-0 grid-cols-3 divide-x divide-[var(--border-line)] rounded-md border border-[var(--border-line)] bg-[var(--surface-page)] text-[11px]">
                      <div className="px-3 py-1.5">
                        <div className="text-[10px] text-[var(--ink-faint)]">状态</div>
                        <div className="mt-0.5 font-medium">
                          {statusLabel(selectedNode.status, selectedNode.type)}
                        </div>
                      </div>
                      <div className="px-3 py-1.5">
                        <div className="text-[10px] text-[var(--ink-faint)]">来源</div>
                        <div className="font-mono-tabular mt-0.5 font-medium">
                          {selectedNode.author ?? "kernel"}
                        </div>
                      </div>
                      <div className="px-3 py-1.5">
                        <div className="text-[10px] text-[var(--ink-faint)]">记录时间</div>
                        <div className="font-mono-tabular mt-0.5 font-medium">
                          {fmtTime(selectedNode.ts)}
                        </div>
                      </div>
                    </div>
                  </div>

                  {selectedNode.detail && (
                    <div className="mt-3.5 whitespace-pre-wrap text-xs leading-relaxed text-[var(--ink-secondary)]">
                      {selectedNode.detail}
                    </div>
                  )}

                  {selectedNode.evidence && (
                    <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-line)] bg-[var(--surface-page)] px-3 py-2 text-xs">
                      <span className="font-mono-tabular truncate text-[11.5px] text-[var(--ink-secondary)]">
                        {selectedNode.evidence}
                      </span>
                      <div className="flex shrink-0 items-center gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            void navigator.clipboard.writeText(selectedNode.evidence!);
                            setCopiedEv(true);
                            setTimeout(() => setCopiedEv(false), 1400);
                          }}
                          className="inline-flex items-center gap-1 text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                        >
                          {copiedEv ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
                          {copiedEv ? "已复制" : "复制"}
                        </button>
                        {!selectedNode.evidence.startsWith("platform:") && (
                          <button
                            type="button"
                            onClick={() => void openEvidence(selectedNode.evidence!)}
                            className="inline-flex items-center gap-1 rounded border border-[var(--border-line)] bg-[var(--surface-card)] px-2 py-0.5 text-[11px] font-medium text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]"
                          >
                            <FileText className="h-3 w-3" />
                            查看文件
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {evidenceError && <p className="mt-2 text-xs text-rose-600">{evidenceError}</p>}

                  {evidencePreview && (
                    <div className="mt-3 overflow-hidden rounded-md border border-[var(--border-line)] bg-[#f8f9fb] dark:bg-[#0d1117]">
                      <div className="flex items-center justify-between border-b border-[var(--border-line)] px-3 py-1.5 text-[11px]">
                        <span className="font-mono-tabular text-[var(--ink-secondary)]">
                          {evidencePreview.path}
                        </span>
                        <button
                          type="button"
                          onClick={() => setEvidencePreview(null)}
                          className="text-[var(--ink-muted)] hover:text-[var(--ink-primary)]"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                      <pre className="font-mono-tabular max-h-60 overflow-auto p-3 text-[11px] leading-relaxed">
                        {evidencePreview.content}
                      </pre>
                    </div>
                  )}
                </div>

                {/* 下方双栏：支持与推导 / 决策检查点 */}
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1.3fr_1fr]">
                  <div className="panel-box p-4">
                    <div className="mb-3 flex items-center justify-between text-xs font-semibold">
                      <span className="inline-flex items-center gap-1.5">
                        <span className="h-2 w-2 rounded-full bg-emerald-600" />
                        支持与推导链
                      </span>
                      <span className="font-mono-tabular text-[11px] font-normal text-[var(--ink-muted)]">
                        {relatedNodes.upstream.length + relatedNodes.downstream.length}
                      </span>
                    </div>

                    {relatedNodes.upstream.length === 0 && relatedNodes.downstream.length === 0 ? (
                      <p className="py-6 text-center text-xs text-[var(--ink-muted)]">
                        该节点暂无显式上下游边关联
                      </p>
                    ) : (
                      <div className="space-y-2">
                        {relatedNodes.upstream.map((u) => (
                          <button
                            key={u.id}
                            type="button"
                            onClick={() => focusNode(u.id)}
                            className="w-full rounded-md border border-[var(--border-line)] bg-[var(--surface-page)] p-3 text-left transition-colors hover:border-[var(--border-strong)]"
                            style={{ borderLeftWidth: "2.5px", borderLeftColor: "#10b981" }}
                          >
                            <div className="mb-1 flex items-center justify-between text-[10.5px] text-[var(--ink-muted)]">
                              <span className="rounded bg-emerald-50 px-1.5 py-0.2 font-medium text-emerald-700">
                                支撑依据
                              </span>
                              <span className="font-mono-tabular">{u.id}</span>
                            </div>
                            <div className="text-xs font-medium text-[var(--ink-primary)]">{u.title}</div>
                          </button>
                        ))}
                        {relatedNodes.downstream.map((d) => (
                          <button
                            key={d.id}
                            type="button"
                            onClick={() => focusNode(d.id)}
                            className="w-full rounded-md border border-[var(--border-line)] bg-[var(--surface-page)] p-3 text-left transition-colors hover:border-[var(--border-strong)]"
                            style={{ borderLeftWidth: "2.5px", borderLeftColor: "#3b82f6" }}
                          >
                            <div className="mb-1 flex items-center justify-between text-[10.5px] text-[var(--ink-muted)]">
                              <span className="rounded bg-blue-50 px-1.5 py-0.2 font-medium text-blue-700">
                                派生意图
                              </span>
                              <span className="font-mono-tabular">{d.id}</span>
                            </div>
                            <div className="text-xs font-medium text-[var(--ink-primary)]">{d.title}</div>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="panel-box p-4">
                    <div className="mb-3 flex items-center justify-between text-xs font-semibold">
                      <span className="inline-flex items-center gap-1.5">
                        <span className="h-2 w-2 rounded-full bg-blue-600" />
                        决策检查点
                      </span>
                      <span className="font-mono-tabular text-[11px] font-normal text-[var(--ink-muted)]">
                        {pinwhy.checkpoints.length}
                      </span>
                    </div>
                    <div className="max-h-80 space-y-2 overflow-y-auto pr-1">
                      {pinwhy.checkpoints.map((cp) => (
                        <div
                          key={cp.id}
                          className="rounded-md border border-[var(--border-line)] bg-[var(--surface-page)] p-2.5 text-xs"
                        >
                          <div className="font-mono-tabular mb-1 flex items-center justify-between text-[10.5px] text-[var(--ink-muted)]">
                            <span className="font-medium text-[var(--ink-primary)]">
                              {cp.trigger ?? "checkpoint"}
                            </span>
                            <span>{fmtTime(cp.ts)}</span>
                          </div>
                          <p className="leading-snug text-[var(--ink-secondary)]">{cp.summary}</p>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex h-full items-center justify-center text-xs text-[var(--ink-muted)]">
                请从左侧大纲选择任意节点查看卷宗
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function PinwhyNativeView(props: PinwhyNativeViewProps) {
  return (
    <ReactFlowProvider>
      <PinwhyInner {...props} />
    </ReactFlowProvider>
  );
}
