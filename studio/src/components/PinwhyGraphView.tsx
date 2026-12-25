import { useEffect, useMemo, useState } from "react";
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
  Bug,
  Compass,
  FileText,
  Flag,
  FlaskConical,
  GitBranch,
  LayoutGrid,
  Lightbulb,
  Network,
  Pause,
  Play,
  RotateCcw,
  Search,
  ShieldAlert,
  Target,
  X,
} from "lucide-react";
import type { PinwhyGraphData, PinwhyNodeRecord } from "../../shared/types";
import { fmtTime, studioApi } from "../api";

interface PinwhyGraphViewProps {
  runId: string;
  targetCode: string;
  pinwhy: PinwhyGraphData;
}

const NODE_META: Record<
  string,
  {
    label: string;
    iconBg: string;
    dotColor: string;
    statusPill: string;
    Icon: typeof Flag;
  }
> = {
  goal: {
    label: "目标",
    iconBg: "bg-[#0f4c3a] text-white",
    dotColor: "#0f4c3a",
    statusPill: "bg-emerald-50 text-emerald-800 border-emerald-200",
    Icon: Target,
  },
  intent: {
    label: "意图",
    iconBg: "bg-sky-600 text-white",
    dotColor: "#0284c7",
    statusPill: "bg-sky-50 text-sky-700 border-sky-200",
    Icon: Compass,
  },
  fact: {
    label: "事实",
    iconBg: "bg-amber-500 text-white",
    dotColor: "#d97706",
    statusPill: "bg-amber-50 text-amber-800 border-amber-200",
    Icon: FlaskConical,
  },
  hypothesis: {
    label: "假设",
    iconBg: "bg-violet-600 text-white",
    dotColor: "#7c3aed",
    statusPill: "bg-violet-50 text-violet-700 border-violet-200",
    Icon: Lightbulb,
  },
  finding: {
    label: "发现",
    iconBg: "bg-rose-600 text-white",
    dotColor: "#e11d48",
    statusPill: "bg-rose-50 text-rose-700 border-rose-200",
    Icon: Bug,
  },
  hint: {
    label: "提示",
    iconBg: "bg-stone-600 text-white",
    dotColor: "#57534e",
    statusPill: "bg-stone-100 text-stone-700 border-stone-200",
    Icon: Flag,
  },
};

type FlowNodeData = {
  record: PinwhyNodeRecord;
  selected: boolean;
};

function statusText(status?: string | null): string {
  switch (status) {
    case "confirmed":
      return "已确认";
    case "done":
      return "已完成";
    case "active":
      return "执行中";
    case "dead":
    case "refuted":
      return "已排除";
    case "superseded":
      return "已合并";
    default:
      return "待验证";
  }
}

function SemanticGraphNode({ data }: NodeProps<Node<FlowNodeData>>) {
  const rec = data.record;
  const meta = NODE_META[rec.type] ?? NODE_META.fact;
  const Icon = meta.Icon;
  const isDead = rec.status === "dead" || rec.status === "refuted" || rec.status === "superseded";

  return (
    <div
      className={`w-[244px] rounded-2xl border bg-white px-3.5 py-3 shadow-[0_2px_10px_rgba(15,76,58,0.05)] transition-all dark:bg-[#141a18] ${
        data.selected
          ? "border-[#0f4c3a] ring-2 ring-[#0f4c3a]/20 dark:border-emerald-400"
          : isDead
            ? "border-dashed border-stone-300 opacity-70 dark:border-stone-700"
            : "border-[#e6e4de] hover:border-[#c8c4b8] dark:border-[#242e2a]"
      }`}
    >
      <Handle type="target" position={Position.Left} className="!h-2 !w-2 !border-white !bg-stone-300" />
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span
            className={`flex h-6 w-6 items-center justify-center rounded-lg shadow-2xs ${
              isDead ? "bg-stone-300 text-stone-600 dark:bg-stone-700 dark:text-stone-300" : meta.iconBg
            }`}
          >
            <Icon className="h-3.5 w-3.5" />
          </span>
          <span className="text-xs font-semibold text-[var(--fruit-text)]">{meta.label}</span>
        </div>
        <div className="flex items-center gap-1">
          {rec.hot && (
            <span className="rounded-md bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold text-[#0f4c3a] dark:bg-emerald-950/60 dark:text-emerald-300">
              HOT
            </span>
          )}
          {rec.downgraded && (
            <span title="VerifierGate 无证据降级">
              <ShieldAlert className="h-3.5 w-3.5 text-amber-500" />
            </span>
          )}
          {rec.reopened && (
            <span title="Reasoner 复活死胡同">
              <RotateCcw className="h-3 w-3 text-sky-600" />
            </span>
          )}
        </div>
      </div>

      <div className="line-clamp-2 min-h-[34px] text-[12px] font-medium leading-snug text-[var(--fruit-text-secondary)]">
        {rec.title}
      </div>

      <div className="mt-2.5 flex items-center justify-between border-t border-[var(--fruit-border)] pt-2">
        <span
          className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-medium ${
            isDead
              ? "border-stone-200 bg-stone-100 text-stone-500 dark:border-stone-700 dark:bg-stone-800"
              : meta.statusPill
          }`}
        >
          <span
            className="h-1.5 w-1.5 rounded-full"
            style={{ backgroundColor: isDead ? "#a8a29e" : meta.dotColor }}
          />
          {statusText(rec.status)}
        </span>
        <span className="font-mono-tabular text-[11px] text-[var(--fruit-text-faint)]">
          #{rec.id}
        </span>
      </div>
      <Handle type="source" position={Position.Right} className="!h-2 !w-2 !border-white !bg-stone-300" />
    </div>
  );
}

const NODE_TYPES = { semantic: SemanticGraphNode };

function layoutSemanticGraph(
  visibleNodes: PinwhyNodeRecord[],
  edges: PinwhyGraphData["edges"],
  selectedId: string | null,
): { flowNodes: Node<FlowNodeData>[]; flowEdges: Edge[] } {
  const rankOrder: Record<string, number> = {
    goal: 0,
    hint: 0,
    intent: 1,
    fact: 2,
    hypothesis: 3,
    finding: 3,
  };

  const groups = new Map<number, PinwhyNodeRecord[]>();
  for (const n of visibleNodes) {
    const r = rankOrder[n.type] ?? 2;
    const list = groups.get(r) ?? [];
    list.push(n);
    groups.set(r, list);
  }

  const MAX_ROWS = 6;
  const COL_GAP = 304;
  const ROW_GAP = 148;

  const flowNodes: Node<FlowNodeData>[] = [];
  let cursorCol = 0;

  for (const rank of Array.from(groups.keys()).sort((a, b) => a - b)) {
    const list = (groups.get(rank) ?? []).sort(
      (a, b) => Number(b.hot) - Number(a.hot) || a.seq - b.seq,
    );
    const subCols = Math.max(1, Math.ceil(list.length / MAX_ROWS));
    const rows = Math.ceil(list.length / subCols);

    list.forEach((rec, idx) => {
      const subCol = Math.floor(idx / rows);
      const row = idx % rows;
      flowNodes.push({
        id: rec.id,
        type: "semantic",
        position: {
          x: (cursorCol + subCol) * COL_GAP + 32,
          y: row * ROW_GAP + 28,
        },
        data: { record: rec, selected: rec.id === selectedId },
      });
    });

    cursorCol += subCols;
  }

  const visibleIds = new Set(visibleNodes.map((n) => n.id));
  const flowEdges: Edge[] = edges
    .filter((e) => visibleIds.has(e.from) && visibleIds.has(e.to))
    .map((e) => {
      const isDerived = e.kind === "derived-from";
      const color = isDerived ? "#10b981" : e.kind === "proves" ? "#e11d48" : "#d97706";
      return {
        id: e.id,
        source: e.to,
        target: e.from,
        label: isDerived ? "派生" : e.kind,
        type: "default",
        animated: isDerived,
        style: { stroke: color, strokeWidth: 1.6 },
        labelStyle: { fontSize: 10, fill: color, fontWeight: 500 },
        labelBgStyle: { fill: "#ffffff", fillOpacity: 0.92 },
        labelBgPadding: [4, 2] as [number, number],
        markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color },
      };
    });

  return { flowNodes, flowEdges };
}

/**
 * Fruit 独创 · Pinwhy 认知回放图谱（Time-Travel Cognitive Replay）：
 * - 支持底部时间轴步进/自动播放（Step 1 -> N），直观回放认知图谱生长过程；
 * - 内置 VerifierGate 门禁降级审计与 Reasoner 死胡同复活高亮筛选。
 */
export function PinwhyGraphView({ runId, targetCode, pinwhy }: PinwhyGraphViewProps) {
  const hasRichEdges = pinwhy.edges.length > 0 && pinwhy.nodes.length > 20;
  const [viewMode, setViewMode] = useState<"focus_graph" | "board" | "full_graph">(
    hasRichEdges ? "focus_graph" : "full_graph",
  );
  const [query, setQuery] = useState("");
  const [auditFilter, setAuditFilter] = useState<"none" | "downgraded" | "reopened">("none");
  const [hideDead, setHideDead] = useState(false);

  // 时间回放步数（默认完整全量）
  const maxStep = Math.max(1, pinwhy.nodes.length);
  const [replayStep, setReplayStep] = useState<number>(maxStep);
  const [playing, setPlaying] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [inspectorTab, setInspectorTab] = useState<"node" | "checkpoints">("node");
  const [evidencePreview, setEvidencePreview] = useState<{
    path: string;
    content: string;
    truncated: boolean;
  } | null>(null);
  const [evidenceError, setEvidenceError] = useState<string | null>(null);

  useEffect(() => {
    setReplayStep(Math.max(1, pinwhy.nodes.length));
    setPlaying(false);
  }, [pinwhy.nodes.length, targetCode]);

  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => {
      setReplayStep((cur) => {
        if (cur >= maxStep) {
          setPlaying(false);
          return maxStep;
        }
        return cur + 2;
      });
    }, 320);
    return () => clearInterval(timer);
  }, [playing, maxStep]);

  const edgeConnectedIds = useMemo(() => {
    const s = new Set<string>();
    for (const e of pinwhy.edges) {
      s.add(e.from);
      s.add(e.to);
    }
    return s;
  }, [pinwhy.edges]);

  const visibleNodes = useMemo(() => {
    const q = query.trim().toLowerCase();
    const sliced = pinwhy.nodes.slice(0, replayStep);
    return sliced.filter((n) => {
      if (hideDead && (n.status === "dead" || n.status === "refuted" || n.status === "superseded")) {
        return false;
      }
      if (auditFilter === "downgraded" && !n.downgraded) return false;
      if (auditFilter === "reopened" && !n.reopened) return false;
      if (
        viewMode === "focus_graph" &&
        auditFilter === "none" &&
        !q &&
        replayStep >= maxStep &&
        !n.hot &&
        n.type !== "goal" &&
        n.type !== "intent" &&
        n.type !== "finding" &&
        !edgeConnectedIds.has(n.id)
      ) {
        return false;
      }
      if (q && !`${n.id} ${n.title} ${n.detail ?? ""}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [pinwhy.nodes, replayStep, maxStep, viewMode, auditFilter, hideDead, query, edgeConnectedIds]);

  const { flowNodes, flowEdges } = useMemo(
    () => layoutSemanticGraph(visibleNodes, pinwhy.edges, selectedId),
    [visibleNodes, pinwhy.edges, selectedId],
  );

  const boardColumns = useMemo(() => {
    const facts = visibleNodes.filter((n) => n.type === "fact" && n.status !== "dead");
    const intents = visibleNodes.filter((n) => n.type === "intent" || n.type === "finding");
    const hyps = visibleNodes.filter(
      (n) => n.type === "hypothesis" && n.status !== "dead" && n.status !== "refuted" && n.status !== "superseded",
    );
    const dead = visibleNodes.filter(
      (n) => n.status === "dead" || n.status === "refuted" || n.status === "superseded",
    );
    return [
      { id: "facts", title: "已确认事实", dot: "#d97706", items: facts },
      { id: "intents", title: "意图与发现", dot: "#0284c7", items: intents },
      { id: "hyps", title: "待验证假设", dot: "#7c3aed", items: hyps },
      { id: "dead", title: "已排除 / 合并", dot: "#a8a29e", items: dead },
    ];
  }, [visibleNodes]);

  const selectedNode = useMemo(
    () => pinwhy.nodes.find((n) => n.id === selectedId) ?? null,
    [pinwhy.nodes, selectedId],
  );

  const openEvidenceFile = async (ev: string) => {
    setEvidenceError(null);
    setEvidencePreview(null);
    const cleaned = ev.split(/\s+/)[0].replace(/[;,]+$/, "");
    try {
      const data = await studioApi.getFilePreview(runId, targetCode, cleaned);
      setEvidencePreview({ path: data.relPath, content: data.content, truncated: data.truncated });
    } catch (err) {
      setEvidenceError(err instanceof Error ? err.message : "无法读取该证据文件");
    }
  };

  if (pinwhy.nodes.length === 0) {
    return (
      <div className="fruit-card flex h-[480px] flex-col items-center justify-center gap-2 text-[var(--fruit-text-muted)]">
        <GitBranch className="h-7 w-7 text-[var(--fruit-text-faint)]" />
        <p className="text-sm font-medium text-[var(--fruit-text)]">暂无认知图谱记录</p>
        <p className="text-xs">未检测到 .pinwhy/events.jsonl 文件</p>
      </div>
    );
  }

  return (
    <div className="relative flex h-[calc(100vh-230px)] min-h-[540px] gap-4">
      <div className="fruit-card relative flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* 顶部控制条 */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--fruit-border)] px-4 py-2.5">
          <div className="inline-flex items-center rounded-xl bg-[var(--fruit-subtle)] p-0.5">
            <button
              type="button"
              onClick={() => setViewMode("focus_graph")}
              className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1 text-xs font-medium transition-all ${
                viewMode === "focus_graph"
                  ? "bg-[var(--fruit-surface)] text-[var(--fruit-text)] shadow-2xs"
                  : "text-[var(--fruit-text-muted)] hover:text-[var(--fruit-text)]"
              }`}
            >
              <Network className="h-3.5 w-3.5" />
              因果聚焦图
            </button>
            <button
              type="button"
              onClick={() => setViewMode("board")}
              className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1 text-xs font-medium transition-all ${
                viewMode === "board"
                  ? "bg-[var(--fruit-surface)] text-[var(--fruit-text)] shadow-2xs"
                  : "text-[var(--fruit-text-muted)] hover:text-[var(--fruit-text)]"
              }`}
            >
              <LayoutGrid className="h-3.5 w-3.5" />
              分栏看板 ({pinwhy.counts.total})
            </button>
            <button
              type="button"
              onClick={() => setViewMode("full_graph")}
              className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1 text-xs font-medium transition-all ${
                viewMode === "full_graph"
                  ? "bg-[var(--fruit-surface)] text-[var(--fruit-text)] shadow-2xs"
                  : "text-[var(--fruit-text-muted)] hover:text-[var(--fruit-text)]"
              }`}
            >
              <GitBranch className="h-3.5 w-3.5" />
              全量图谱
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <label className="relative flex items-center">
              <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[var(--fruit-text-faint)]" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="检索节点..."
                className="h-7 w-36 rounded-lg border border-[var(--fruit-border)] bg-[var(--fruit-canvas)] pl-8 pr-2 text-xs outline-none focus:border-[var(--fruit-forest)]"
              />
            </label>
            {pinwhy.counts.downgraded > 0 && (
              <button
                type="button"
                onClick={() =>
                  setAuditFilter((cur) => (cur === "downgraded" ? "none" : "downgraded"))
                }
                className={`inline-flex items-center gap-1 whitespace-nowrap rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors ${
                  auditFilter === "downgraded"
                    ? "border-amber-500 bg-amber-50 text-amber-800"
                    : "border-[var(--fruit-border)] text-[var(--fruit-text-secondary)] hover:bg-[var(--fruit-subtle)]"
                }`}
              >
                <ShieldAlert className="h-3 w-3 text-amber-500" />
                门禁降级 {pinwhy.counts.downgraded}
              </button>
            )}
            {pinwhy.counts.reopened > 0 && (
              <button
                type="button"
                onClick={() =>
                  setAuditFilter((cur) => (cur === "reopened" ? "none" : "reopened"))
                }
                className={`inline-flex items-center gap-1 whitespace-nowrap rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors ${
                  auditFilter === "reopened"
                    ? "border-sky-500 bg-sky-50 text-sky-800"
                    : "border-[var(--fruit-border)] text-[var(--fruit-text-secondary)] hover:bg-[var(--fruit-subtle)]"
                }`}
              >
                <RotateCcw className="h-3 w-3 text-sky-600" />
                死胡同复活 {pinwhy.counts.reopened}
              </button>
            )}
            <button
              type="button"
              onClick={() => setHideDead((v) => !v)}
              className={`whitespace-nowrap rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors ${
                hideDead
                  ? "border-[var(--fruit-forest)] bg-[var(--fruit-forest)] text-white"
                  : "border-[var(--fruit-border)] text-[var(--fruit-text-secondary)] hover:bg-[var(--fruit-subtle)]"
              }`}
            >
              隐藏排除 ({pinwhy.counts.dead})
            </button>
            <button
              type="button"
              onClick={() => {
                setInspectorTab("checkpoints");
                if (!selectedId) setSelectedId(pinwhy.nodes[0]?.id ?? null);
              }}
              className="whitespace-nowrap rounded-lg border border-[var(--fruit-border)] px-2 py-1 text-[11px] font-medium text-[var(--fruit-text-secondary)] hover:bg-[var(--fruit-subtle)]"
            >
              检查点 ({pinwhy.checkpoints.length})
            </button>
          </div>
        </div>

        {/* 画布或分栏看板 */}
        {viewMode === "board" ? (
          <div className="grid min-h-0 flex-1 grid-cols-1 gap-3.5 overflow-auto bg-[var(--fruit-canvas)] p-4 md:grid-cols-2 lg:grid-cols-4">
            {boardColumns.map((col) => (
              <div key={col.id} className="flex min-h-0 flex-col">
                <div className="mb-2.5 flex items-center justify-between px-1">
                  <div className="flex items-center gap-2 text-xs font-semibold">
                    <span className="h-2 w-2 rounded-full" style={{ backgroundColor: col.dot }} />
                    {col.title}
                  </div>
                  <span className="font-mono-tabular text-[11px] text-[var(--fruit-text-faint)]">
                    {col.items.length}
                  </span>
                </div>
                <div className="space-y-2 overflow-y-auto pr-0.5">
                  {col.items.map((n) => {
                    const meta = NODE_META[n.type] ?? NODE_META.fact;
                    const active = n.id === selectedId;
                    return (
                      <button
                        key={n.id}
                        type="button"
                        onClick={() => {
                          setSelectedId(n.id);
                          setInspectorTab("node");
                          setEvidencePreview(null);
                          setEvidenceError(null);
                        }}
                        className={`w-full rounded-xl border bg-[var(--fruit-surface)] p-3 text-left transition-all ${
                          active
                            ? "border-[var(--fruit-forest)] shadow-xs"
                            : "border-[var(--fruit-border)] hover:border-[var(--fruit-border-strong)]"
                        }`}
                      >
                        <div className="mb-1.5 flex items-center justify-between gap-2">
                          <span className="font-mono-tabular text-[11px] font-semibold" style={{ color: meta.dotColor }}>
                            #{n.id}
                          </span>
                          <span className="font-mono-tabular truncate text-[10px] text-[var(--fruit-text-faint)]">
                            {n.author ?? ""}
                          </span>
                        </div>
                        <div className="line-clamp-2 text-xs font-medium leading-snug text-[var(--fruit-text)]">
                          {n.title}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col bg-[#f9f9f6] dark:bg-[#0d1110]">
            {/* 独立单行图例横条：零遮挡画布节点 */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--fruit-border)] bg-[var(--fruit-surface)]/80 px-4 py-1.5 text-[11px] text-[var(--fruit-text-secondary)]">
              <div className="flex flex-wrap items-center gap-3 font-medium">
                {(["goal", "intent", "fact", "hypothesis", "finding"] as const).map((k) => {
                  const m = NODE_META[k];
                  const Ico = m.Icon;
                  return (
                    <span key={k} className="inline-flex items-center gap-1.5">
                      <span className={`flex h-4 w-4 items-center justify-center rounded ${m.iconBg}`}>
                        <Ico className="h-2.5 w-2.5" />
                      </span>
                      {m.label}
                    </span>
                  );
                })}
              </div>
              <div className="flex items-center gap-4 text-[10px] text-[var(--fruit-text-muted)]">
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-0.5 w-3 rounded bg-emerald-500" /> 派生
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-0.5 w-3 rounded bg-amber-500" /> 产出关联
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <ShieldAlert className="h-3 w-3 text-amber-500" /> 门禁降级
                </span>
                <span className="font-mono-tabular text-[var(--fruit-text-faint)]">
                  展示 {visibleNodes.length}/{pinwhy.counts.total}
                </span>
              </div>
            </div>

            <div className="min-h-0 flex-1">
              <ReactFlow
                key={`${viewMode}-${auditFilter}-${replayStep === maxStep ? "all" : "replay"}`}
                nodes={flowNodes}
                edges={flowEdges}
                nodeTypes={NODE_TYPES}
                fitView
                fitViewOptions={{ padding: 0.08, minZoom: 0.22, maxZoom: 1 }}
                minZoom={0.2}
                maxZoom={1.6}
                onNodeClick={(_, node) => {
                  setSelectedId(node.id);
                  setInspectorTab("node");
                  setEvidencePreview(null);
                  setEvidenceError(null);
                }}
              >
                <Background gap={20} size={1.1} color="#d6d3cb" className="opacity-70 dark:opacity-20" />
                <Controls showInteractive={false} />
              </ReactFlow>
            </div>
          </div>
        )}

        {/* Fruit 独创 · 底部认知推演时间轴回放条 */}
        <div className="flex flex-wrap items-center gap-3 border-t border-[var(--fruit-border)] bg-[var(--fruit-surface)] px-4 py-2 text-xs">
          <button
            type="button"
            onClick={() => {
              if (!playing && replayStep >= maxStep) setReplayStep(1);
              setPlaying((p) => !p);
            }}
            className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-[var(--fruit-forest)] px-2.5 text-[11px] font-medium text-white transition-opacity hover:opacity-90"
          >
            {playing ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />}
            {playing ? "暂停回放" : "推演回放"}
          </button>

          <input
            type="range"
            min={1}
            max={maxStep}
            value={replayStep}
            onChange={(e) => {
              setPlaying(false);
              setReplayStep(Number(e.target.value));
            }}
            className="h-1.5 flex-1 cursor-pointer accent-[#0f4c3a]"
          />

          <span className="font-mono-tabular text-[11px] text-[var(--fruit-text-muted)]">
            认知步数 <strong className="text-[var(--fruit-text)]">{replayStep}</strong> / {maxStep}
          </span>
        </div>
      </div>

      {/* 右侧节点与检查点抽屉 */}
      {selectedNode && (
        <aside className="fruit-card flex w-[360px] shrink-0 flex-col overflow-hidden">
          <div className="flex items-center justify-between border-b border-[var(--fruit-border)] px-3.5 py-2.5">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setInspectorTab("node")}
                className={`rounded-lg px-2.5 py-1 text-xs font-medium ${
                  inspectorTab === "node"
                    ? "bg-[var(--fruit-subtle)] text-[var(--fruit-text)]"
                    : "text-[var(--fruit-text-muted)] hover:text-[var(--fruit-text)]"
                }`}
              >
                节点详情
              </button>
              <button
                type="button"
                onClick={() => setInspectorTab("checkpoints")}
                className={`rounded-lg px-2.5 py-1 text-xs font-medium ${
                  inspectorTab === "checkpoints"
                    ? "bg-[var(--fruit-subtle)] text-[var(--fruit-text)]"
                    : "text-[var(--fruit-text-muted)] hover:text-[var(--fruit-text)]"
                }`}
              >
                检查点 ({pinwhy.checkpoints.length})
              </button>
            </div>
            <button
              type="button"
              onClick={() => setSelectedId(null)}
              className="rounded-md p-1 text-[var(--fruit-text-muted)] hover:bg-[var(--fruit-subtle)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          {inspectorTab === "node" ? (
            <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto p-4">
              <div>
                <div className="flex items-center justify-between text-xs">
                  <span className="font-mono-tabular font-semibold">
                    #{selectedNode.id} · {(NODE_META[selectedNode.type] ?? NODE_META.fact).label}
                  </span>
                  <span className="rounded-full bg-[var(--fruit-subtle)] px-2 py-0.5 text-[10px]">
                    {statusText(selectedNode.status)}
                  </span>
                </div>
                <h4 className="mt-1.5 text-sm font-semibold leading-snug">{selectedNode.title}</h4>
                <div className="font-mono-tabular mt-1 text-[11px] text-[var(--fruit-text-faint)]">
                  {selectedNode.author ? `${selectedNode.author}` : ""}
                  {selectedNode.ts ? ` · ${fmtTime(selectedNode.ts)}` : ""}
                </div>
              </div>

              {selectedNode.detail && (
                <div className="rounded-xl border border-[var(--fruit-border)] bg-[var(--fruit-canvas)] p-3 text-xs leading-relaxed whitespace-pre-wrap text-[var(--fruit-text-secondary)]">
                  {selectedNode.detail}
                </div>
              )}

              {selectedNode.evidence && (
                <div className="rounded-xl border border-emerald-200/80 bg-emerald-50/50 p-3 dark:border-emerald-900 dark:bg-emerald-950/30">
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="text-[11px] font-semibold text-[#0f4c3a] dark:text-emerald-300">
                      证据引用
                    </span>
                    {!selectedNode.evidence.startsWith("platform:") && (
                      <button
                        type="button"
                        onClick={() => void openEvidenceFile(selectedNode.evidence!)}
                        className="inline-flex items-center gap-1 rounded-md border border-emerald-200 bg-white px-2 py-0.5 text-[11px] font-medium text-[#0f4c3a] hover:bg-emerald-50 dark:border-emerald-800 dark:bg-zinc-900 dark:text-emerald-300"
                      >
                        <FileText className="h-3 w-3" />
                        预览原文
                      </button>
                    )}
                  </div>
                  <p className="font-mono-tabular break-all text-[11px] text-emerald-950/90 dark:text-emerald-200">
                    {selectedNode.evidence}
                  </p>
                </div>
              )}

              {evidenceError && <p className="text-xs text-rose-600">{evidenceError}</p>}

              {evidencePreview && (
                <div className="overflow-hidden rounded-xl border border-[var(--fruit-border)] bg-zinc-950 text-zinc-100">
                  <div className="flex items-center justify-between border-b border-zinc-800 px-3 py-1.5 text-[11px]">
                    <span className="font-mono-tabular truncate text-zinc-300">
                      {evidencePreview.path}
                    </span>
                    <button
                      type="button"
                      onClick={() => setEvidencePreview(null)}
                      className="text-zinc-400 hover:text-white"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <pre className="font-mono-tabular max-h-52 overflow-auto p-3 text-[11px] leading-relaxed">
                    {evidencePreview.content}
                  </pre>
                </div>
              )}
            </div>
          ) : (
            <div className="min-h-0 flex-1 divide-y divide-[var(--fruit-border)] overflow-y-auto">
              {pinwhy.checkpoints.map((cp) => (
                <div key={cp.id} className="px-4 py-3">
                  <div className="mb-1 flex items-center justify-between text-[11px]">
                    <span className="font-mono-tabular font-medium">{cp.trigger ?? "checkpoint"}</span>
                    <span className="font-mono-tabular text-[10px] text-[var(--fruit-text-faint)]">
                      {fmtTime(cp.ts)}
                    </span>
                  </div>
                  <p className="text-xs leading-relaxed text-[var(--fruit-text-secondary)]">{cp.summary}</p>
                </div>
              ))}
            </div>
          )}
        </aside>
      )}
    </div>
  );
}
