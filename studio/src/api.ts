import { clearWorkspaceState } from './restore';
import type { Project,ProjectInfo,ProjectDetails,ProjectChange } from '../shared/projects';
import type {
  AuditLogEntry,
  ChatReply,
  ChatListQuery,
  ChatSessionPatch,
  ChatSessionDetail,
  ChatSessionSummary,
  DashboardData,
  FindingReviewRecord,
  FindingReviewStatus,
  GlobalAssetsData,
  LauncherEnvHints,
  LauncherJobDetail,
  LauncherJobSummary,
  LauncherRunRequest,
  RunDetail,
  RunDiffData,
  RunOverview,
  RunTriageData,
  StudioHealth,
  SystemConfigData,
  TargetDetail,
  UploadedAttachment,
} from "../shared/types";

const STUDIO_TOKEN_STORAGE_KEY = "fruit_studio_auth_token";

export class StudioApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "StudioApiError";
    this.status = status;
  }
}

export function getStudioAuthToken(): string | null {
  try {
    const sp = new URLSearchParams(window.location.search);
    const fromQuery = sp.get("studio_token")?.trim();
    if (fromQuery) {
      window.sessionStorage.setItem(STUDIO_TOKEN_STORAGE_KEY, fromQuery);
      sp.delete("studio_token");
      const next = sp.toString();
      window.history.replaceState(null, "", next ? `${window.location.pathname}?${next}` : window.location.pathname);
      return fromQuery;
    }
    return window.sessionStorage.getItem(STUDIO_TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function setStudioAuthToken(token: string): void {
  try {
    const trimmed = token.trim();
    if (trimmed) {
      window.sessionStorage.setItem(STUDIO_TOKEN_STORAGE_KEY, trimmed);
    } else {
      window.sessionStorage.removeItem(STUDIO_TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage unavailability
  }
}

export function clearStudioAuthToken(): void {
  try {
    clearWorkspaceState();
    window.sessionStorage.removeItem(STUDIO_TOKEN_STORAGE_KEY);
  } catch {
    // Ignore storage unavailability
  }
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const token = getStudioAuthToken();
  const headers = new Headers(init?.headers);
  if (token && !headers.has("authorization")) {
    headers.set("authorization", `Bearer ${token}`);
  }
  const res = await fetch(url, { ...init, headers });
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    throw new StudioApiError(
      String((body as { error?: string }).error ?? `HTTP ${res.status}`),
      res.status,
    );
  }
  return (await res.json()) as T;
}

export const studioApi = {
  listProjects:(term='')=>fetchJson<Project[]>(`/api/projects${term?'?q='+encodeURIComponent(term):''}`),
  getProject:(id:string)=>fetchJson<ProjectDetails>(`/api/projects/${encodeURIComponent(id)}`),
  createProject:(info:ProjectInfo)=>fetchJson<ProjectDetails>('/api/projects',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(info)}),
  changeProject:(id:string,revision:number,change:ProjectChange)=>fetchJson<ProjectDetails & {createdSession?:string}>(`/api/projects/${encodeURIComponent(id)}`,{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({revision,change})}),
  getHealth: () => fetchJson<StudioHealth>("/api/health"),
  getDashboard: (runId?: string, benchmarkOnly = false) => {
    const params = new URLSearchParams();
    if (runId) params.set('runId', runId);
    if (benchmarkOnly) params.set('mode', 'benchmark');
    return fetchJson<DashboardData>(`/api/dashboard?${params}`);
  },
  getGlobalAssets: (runId?: string) =>
    fetchJson<GlobalAssetsData>(
      runId ? `/api/assets?runId=${encodeURIComponent(runId)}` : "/api/assets",
    ),
  getSystemConfig: () => fetchJson<SystemConfigData>("/api/system"),
  taskRevision:()=>fetchJson<{revision:string}>('/api/task-revision'),
  listRuns: () => fetchJson<{ runsDir: string; runs: RunOverview[] }>("/api/runs"),
  getRun: (runId: string) => fetchJson<RunDetail>(`/api/runs/${encodeURIComponent(runId)}`),
  getRunDiff: (base: string, head: string) =>
    fetchJson<RunDiffData>(
      `/api/diff?base=${encodeURIComponent(base)}&head=${encodeURIComponent(head)}`,
    ),
  getRunTriage: (runId: string) =>
    fetchJson<RunTriageData>(`/api/runs/${encodeURIComponent(runId)}/triage`),
  getLauncherJobs: () =>
    fetchJson<{ jobs: LauncherJobSummary[]; envHints: LauncherEnvHints }>("/api/launcher/jobs"),
  getLauncherJob: (id: string) =>
    fetchJson<LauncherJobDetail>(`/api/launcher/jobs/${encodeURIComponent(id)}`),
  uploadMissionFile: (payload: { draftId?: string; fileName: string; contentBase64: string }) =>
    fetchJson<UploadedAttachment>("/api/launcher/upload", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }),
  startLauncherJob: (req: LauncherRunRequest) =>
    fetchJson<LauncherJobSummary>("/api/launcher/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(req),
    }),
  stopLauncherJob: (id: string) =>
    fetchJson<LauncherJobSummary>(`/api/launcher/jobs/${encodeURIComponent(id)}/stop`, {
      method: "POST",
    }),
  listFindingReviews: (runId?: string) =>
    fetchJson<{ reviews: FindingReviewRecord[] }>(
      runId ? `/api/findings/reviews?runId=${encodeURIComponent(runId)}` : "/api/findings/reviews",
    ),
  saveFindingReview: (payload: {
    findingId: string;
    runId: string;
    targetCode: string;
    status: FindingReviewStatus;
    note?: string;
  }) =>
    fetchJson<FindingReviewRecord>("/api/findings/review", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }),
  listChatSessions: (scope?: ChatListQuery) => {
    const sp = new URLSearchParams();
    if (scope?.runId) sp.set("runId", scope.runId);
    if (scope?.targetCode) sp.set("targetCode", scope.targetCode);
    if(scope?.query) sp.set('q',scope.query);
    if(scope?.archived) sp.set('archived','1');
    if(scope?.favorites) sp.set('favorites','1');
    if(scope?.limit) sp.set('limit',String(scope.limit));
    if(scope?.offset) sp.set('offset',String(scope.offset));
    const qs = sp.toString();
    return fetchJson<{ sessions: ChatSessionSummary[]; hasMore:boolean }>(
      qs ? `/api/chat/sessions?${qs}` : "/api/chat/sessions",
    );
  },
  createChatSession: (payload: { title?: string; runId?: string; targetCode?: string }) =>
    fetchJson<ChatSessionSummary>("/api/chat/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }),
  updateChatSession: (id:string, patch: ChatSessionPatch) => fetchJson<{ok:true}>(`/api/chat/sessions/${encodeURIComponent(id)}`,{
    method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify(patch),
  }),
  favoriteMessage: (id:string, messageId:string, favorite:boolean)=>fetchJson<{ok:true}>(`/api/chat/sessions/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}/favorite`,{
    method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({favorite}),
  }),
  getChatSession: (id: string) =>
    fetchJson<ChatSessionDetail>(`/api/chat/sessions/${encodeURIComponent(id)}`),
  deleteChatSession: (id: string) =>
    fetchJson<{ ok: boolean }>(`/api/chat/sessions/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  askInChatSession: (sessionId: string, question: string, workspace = false) =>
    fetchJson<ChatReply>(`/api/chat/sessions/${encodeURIComponent(sessionId)}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question, workspace }),
    }),
  listAuditLogs: (limit = 100) =>
    fetchJson<{ entries: AuditLogEntry[] }>(`/api/audit?limit=${encodeURIComponent(String(limit))}`),
  getTarget: (runId: string, code: string) =>
    fetchJson<TargetDetail>(
      `/api/runs/${encodeURIComponent(runId)}/targets/${encodeURIComponent(code)}`,
    ),
  getFilePreview: (runId: string, code: string, relPath: string) =>
    fetchJson<{ relPath: string; content: string; truncated: boolean; sizeBytes: number }>(
      `/api/runs/${encodeURIComponent(runId)}/targets/${encodeURIComponent(code)}/file?path=${encodeURIComponent(relPath)}`,
    ),
  getReportMarkdown: async (runId: string, signal?: AbortSignal): Promise<string> => {
    const token = getStudioAuthToken();
    const headers = new Headers();
    if (token) headers.set("authorization", `Bearer ${token}`);
    const res = await fetch(`/api/runs/${encodeURIComponent(runId)}/report`, { headers, signal });
    if (!res.ok) {
      const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      throw new StudioApiError(
        String((body as { error?: string }).error ?? `HTTP ${res.status}`),
        res.status,
      );
    }
    return await res.text();
  },
  reportDownloadUrl: (runId: string) => {
    const token = getStudioAuthToken();
    const base = `/api/runs/${encodeURIComponent(runId)}/report`;
    return token ? `${base}?token=${encodeURIComponent(token)}` : base;
  },
  streamUrl: (runId: string) => {
    const token = getStudioAuthToken();
    const base = `/api/runs/${encodeURIComponent(runId)}/stream`;
    return token ? `${base}?token=${encodeURIComponent(token)}` : base;
  },
};

export function fmtTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function fmtDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "—";
  const s = Math.round(sec);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return `${m}m ${remS}s`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return `${h}h ${remM}m`;
}

export function fmtTime(ts: number | string | undefined): string {
  if (!ts) return "—";
  const d = typeof ts === "number" ? new Date(ts) : new Date(ts);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleTimeString("zh-CN", { hour12: false });
}

export function fmtDateTime(ts: number | string | undefined): string {
  if (!ts) return "—";
  const d = typeof ts === "number" ? new Date(ts) : new Date(ts);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function fmtRelative(ts: number | string | undefined): string {
  if (!ts) return "—";
  const ms = typeof ts === "number" ? ts : Date.parse(ts);
  if (!Number.isFinite(ms)) return "—";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m 前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h 前`;
  return fmtDateTime(ms);
}

export function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatMissionOutcome(outcome?: string): {
  label: string;
  isError: boolean;
  dot: "green" | "yellow" | "indigo";
  chip: "lime" | "blue" | "yellow" | "rose" | "neutral";
} {
  switch (outcome) {
    case "completed_with_findings":
      return { label: "已验证发现", isError: false, dot: "green", chip: "lime" };
    case "completed_no_findings":
      return { label: "无已验证发现", isError: false, dot: "indigo", chip: "blue" };
    case "partial_budget_exhausted":
      return { label: "预算耗尽", isError: false, dot: "yellow", chip: "yellow" };
    case "error":
      return { label: "执行异常", isError: true, dot: "yellow", chip: "rose" };
    default:
      return { label: "自主评估", isError: false, dot: "yellow", chip: "neutral" };
  }
}

export const DOMAIN_META: Record<string, { label: string; dot: string; badge: string }> = {
  web: {
    label: "Web & API",
    dot: "bg-blue-500",
    badge: "bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300",
  },
  binary_pwn: {
    label: "二进制 / Pwn",
    dot: "bg-violet-500",
    badge: "bg-violet-50 text-violet-700 dark:bg-violet-950/60 dark:text-violet-300",
  },
  intranet_pivot: {
    label: "内网横向",
    dot: "bg-amber-500",
    badge: "bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300",
  },
  cloud_k8s: {
    label: "云安全",
    dot: "bg-teal-500",
    badge: "bg-teal-50 text-teal-700 dark:bg-teal-950/60 dark:text-teal-300",
  },
  waf_evasion: {
    label: "对抗规避",
    dot: "bg-rose-500",
    badge: "bg-rose-50 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300",
  },
  java_audit: {
    label: "Java 审计",
    dot: "bg-orange-500",
    badge: "bg-orange-50 text-orange-700 dark:bg-orange-950/60 dark:text-orange-300",
  },
};
