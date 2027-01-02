export declare const EVENT_VERSION: number;
export declare const NODE_TYPES: readonly string[];
export declare const EDGE_KINDS: readonly string[];
export declare const NODE_STATES: readonly string[];
export declare const SEVERITIES: readonly string[];
export declare const CONFIDENCE_LEVELS: readonly string[];
export declare const PINWHY_DIR: string;

export interface PinwhyNode {
  id: string;
  type: string;
  title: string;
  detail?: string;
  ts: number;
  updated?: number;
  session?: string;
  status?: string | null;
  severity?: string | null;
  confidence?: string | null;
  tags?: string[];
  author?: string;
  [key: string]: unknown;
}

export interface PinwhyEdge {
  id: string;
  from: string;
  to: string;
  kind: string;
  ts: number;
  label?: string;
  author?: string;
}

export interface PinwhyCheckpoint {
  id: string;
  agentId: string;
  summary: string;
  trigger?: string;
  /** Pinwhy core 持久化时间戳字段为 `at`，保留可选 `ts` 兼容历史快照 */
  at?: number;
  ts?: number;
}

export interface PinwhyGraph {
  meta: Record<string, unknown>;
  nodes: Record<string, PinwhyNode>;
  edges: Record<string, PinwhyEdge>;
  cursors: Record<string, unknown>;
  cursorTrail: unknown[];
  activities: Record<string, unknown>;
  checkpoints: Record<string, PinwhyCheckpoint>;
  retiredIds: Record<string, boolean>;
  integrity: {
    corruptLines: number;
    rejected: number;
    futureEvents: number;
    unknownOps: number;
  };
}

export interface AddNodeInput {
  type?: string;
  title: string;
  detail?: string;
  status?: string | null;
  severity?: string | null;
  confidence?: string | null;
  tags?: string[];
  extra?: Record<string, unknown>;
  to?: string | string[];
  relation?: string;
  label?: string;
  agentId?: string;
  author?: string;
  requestId?: string;
}

export interface PatchNodeInput {
  id: string;
  set?: Record<string, unknown>;
  title?: string;
  detail?: string;
  status?: string | null;
  severity?: string | null;
  confidence?: string | null;
  tags?: string[];
  extra?: Record<string, unknown>;
  agentId?: string;
  author?: string;
  requestId?: string;
}

export interface AddEdgeInput {
  from: string;
  to: string;
  kind?: string;
  relation?: string;
  label?: string;
  author?: string;
  requestId?: string;
}

export interface AddCheckpointInput {
  summary: string;
  trigger?: string;
  agentId?: string;
  requestId?: string;
}

export interface AgentContextPacket {
  objectives?: PinwhyNode[];
  openThreads?: PinwhyNode[];
  findings?: PinwhyNode[];
  confirmedFacts?: PinwhyNode[];
  retiredNodes?: PinwhyNode[];
  notes?: PinwhyNode[];
  checkpoints?: PinwhyCheckpoint[];
  truncated?: boolean;
  estimatedTokens?: number;
  [key: string]: unknown;
}

export declare function ensure(cwd?: string, options?: { title?: string }): unknown;
export declare function isInitialized(cwd?: string): boolean;
export declare function replay(cwd?: string): PinwhyGraph;
export declare function addNode(input: AddNodeInput, cwd?: string): { node: PinwhyNode; [key: string]: unknown };
export declare function patchNode(
  ref: string,
  set: Record<string, unknown>,
  cwd?: string,
  options?: { by?: string | null; expected?: Record<string, unknown> | null; requestId?: string | null; rejectTruncation?: boolean },
): PinwhyNode;
export declare function addEdge(input: AddEdgeInput, cwd?: string): { edge: PinwhyEdge; [key: string]: unknown };
export declare function addCheckpoint(input: AddCheckpointInput, cwd?: string): { checkpoint: PinwhyCheckpoint; [key: string]: unknown };
export declare function writeBatch(operations: unknown[], cwd?: string, options?: Record<string, unknown>): unknown;
export declare function buildAgentContext(
  g: PinwhyGraph,
  options?: {
    budgetTokens?: number;
    agentId?: string;
    depth?: number;
    focus?: string;
    since?: string;
  },
): AgentContextPacket;
export declare function renderAgentContext(packet: AgentContextPacket): string;
export declare function searchGraph(g: PinwhyGraph, query?: Record<string, unknown>): unknown;
