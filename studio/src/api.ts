import type {
  DashboardData,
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
} from "../shared/types";

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    throw new Error(String((body as { error?: string }).error ?? `HTTP ${res.status}`));
  }
  return (await res.json()) as T;
}

export const studioApi = {
  getHealth: () => fetchJson<StudioHealth>("/api/health"),
  getDashboard: (runId?: string) =>
    fetchJson<DashboardData>(
      runId ? `/api/dashboard?runId=${encodeURIComponent(runId)}` : "/api/dashboard",
    ),
  getGlobalAssets: (runId?: string) =>
    fetchJson<GlobalAssetsData>(
      runId ? `/api/assets?runId=${encodeURIComponent(runId)}` : "/api/assets",
    ),
  getSystemConfig: () => fetchJson<SystemConfigData>("/api/system"),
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
  getTarget: (runId: string, code: string) =>
    fetchJson<TargetDetail>(
      `/api/runs/${encodeURIComponent(runId)}/targets/${encodeURIComponent(code)}`,
    ),
  getFilePreview: (runId: string, code: string, relPath: string) =>
    fetchJson<{ relPath: string; content: string; truncated: boolean; sizeBytes: number }>(
      `/api/runs/${encodeURIComponent(runId)}/targets/${encodeURIComponent(code)}/file?path=${encodeURIComponent(relPath)}`,
    ),
  reportDownloadUrl: (runId: string) => `/api/runs/${encodeURIComponent(runId)}/report`,
  streamUrl: (runId: string) => `/api/runs/${encodeURIComponent(runId)}/stream`,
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
