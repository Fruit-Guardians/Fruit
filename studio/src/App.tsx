import { useCallback, useEffect, useMemo, useState } from "react";
import { Button, Kbd, Spinner, Tooltip } from "@heroui/react";
import {
  Box,
  ChevronRight,
  Compass,
  Cpu,
  Download,
  Moon,
  RefreshCw,
  ScrollText,
  Search,
  ShieldAlert,
  Sparkles,
  Sprout,
  Sun,
  Target,
  X,
} from "lucide-react";
import type {
  DashboardData,
  GlobalAssetsData,
  RunDetail,
  RunEventItem,
  StudioHealth,
  SystemConfigData,
  TargetDetail,
} from "../shared/types";
import { studioApi } from "./api";
import { CockpitView } from "./components/CockpitView";
import { FindingsView } from "./components/FindingsView";
import { FruitSelect } from "./components/FruitSelect";
import { GlobalAssetsView } from "./components/GlobalAssetsView";
import { GlobalLogsPage, LlmSystemPage, SkillsSystemPage } from "./components/SystemPages";
import { TargetWorkbench } from "./components/TargetWorkbench";
import { TasksView } from "./components/TasksView";

type NavPage = "cockpit" | "tasks" | "findings" | "assets" | "llm" | "skills" | "logs";

export function App() {
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [page, setPage] = useState<NavPage>("cockpit");
  const [cmdOpen, setCmdOpen] = useState(false);
  const [cmdQuery, setCmdQuery] = useState("");

  const [health, setHealth] = useState<StudioHealth | null>(null);
  const [dashboard, setDashboard] = useState<DashboardData | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string>("");
  const [runDetail, setRunDetail] = useState<RunDetail | null>(null);
  const [globalAssets, setGlobalAssets] = useState<GlobalAssetsData | null>(null);
  const [systemConfig, setSystemConfig] = useState<SystemConfigData | null>(null);

  const [openTarget, setOpenTarget] = useState<{ runId: string; code: string } | null>(null);
  const [targetDetail, setTargetDetail] = useState<TargetDetail | null>(null);
  const [liveEvents, setLiveEvents] = useState<RunEventItem[]>([]);
  const [sseLive, setSseLive] = useState(false);

  const [loading, setLoading] = useState(true);
  const [targetLoading, setTargetLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const html = document.documentElement;
    html.classList.remove("light", "dark");
    html.classList.add(theme);
    html.setAttribute("data-theme", theme);
  }, [theme]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCmdOpen((v) => !v);
      } else if (e.key === "Escape") {
        setCmdOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const loadCore = useCallback(async () => {
    try {
      const [h, d] = await Promise.all([studioApi.getHealth(), studioApi.getDashboard()]);
      setHealth(h);
      setDashboard(d);
      setError(null);
      setSelectedRunId((cur) => {
        if (cur && d.runs.some((r) => r.runId === cur)) return cur;
        const now = Date.now();
        const active = d.runs.find(
          (r) => r.status === "running" && now - Date.parse(r.updatedAt) < 30 * 60 * 1000,
        );
        if (active) return active.runId;
        return d.runs.find((r) => r.targetsTotal >= 5)?.runId ?? d.runs[0]?.runId ?? "";
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "无法连接到 Fruit Studio 伴生服务");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCore();
  }, [loadCore]);

  useEffect(() => {
    if (!selectedRunId) return;
    void studioApi.getRun(selectedRunId).then(setRunDetail).catch(() => undefined);
  }, [selectedRunId]);

  useEffect(() => {
    if (page === "assets") {
      void studioApi
        .getGlobalAssets(selectedRunId || undefined)
        .then(setGlobalAssets)
        .catch(() => undefined);
    } else if (page === "llm" || page === "skills") {
      void studioApi.getSystemConfig().then(setSystemConfig).catch(() => undefined);
    }
  }, [page, selectedRunId]);

  useEffect(() => {
    if (!openTarget) {
      setTargetDetail(null);
      return;
    }
    setTargetLoading(true);
    void studioApi
      .getTarget(openTarget.runId, openTarget.code)
      .then((d) => {
        setTargetDetail(d);
        setError(null);
      })
      .catch((err) => setError(err instanceof Error ? err.message : "加载目标失败"))
      .finally(() => setTargetLoading(false));
  }, [openTarget]);

  const sseRunId = openTarget?.runId || selectedRunId;
  useEffect(() => {
    if (!sseRunId) {
      setSseLive(false);
      return;
    }
    const es = new EventSource(studioApi.streamUrl(sseRunId));
    es.addEventListener("connected", () => setSseLive(true));
    es.addEventListener("run_event", (ev) => {
      try {
        const rec = JSON.parse((ev as MessageEvent).data) as RunEventItem;
        setLiveEvents((prev) => [...prev.slice(-80), { ...rec, runId: sseRunId }]);
      } catch {
        // Ignore
      }
    });
    es.addEventListener("refresh", () => {
      void loadCore();
      if (selectedRunId) void studioApi.getRun(selectedRunId).then(setRunDetail).catch(() => undefined);
    });
    es.onerror = () => setSseLive(false);
    return () => {
      es.close();
      setSseLive(false);
    };
  }, [sseRunId, selectedRunId, loadCore]);

  const handleOpenTarget = (runId: string, code: string) => {
    setSelectedRunId(runId);
    setOpenTarget({ runId, code });
    setCmdOpen(false);
  };

  const runOptions = useMemo(
    () =>
      (dashboard?.runs ?? []).map((r) => ({
        id: r.runId,
        label: r.runId,
        meta: `${r.flagsCaptured}/${r.flagsTotal}`,
      })),
    [dashboard],
  );

  const quickSearchItems = useMemo(() => {
    const q = cmdQuery.trim().toLowerCase();
    const out: Array<{ label: string; sub: string; action: () => void }> = [];
    for (const r of dashboard?.runs ?? []) {
      if (!q || r.runId.toLowerCase().includes(q)) {
        out.push({
          label: r.runId,
          sub: `任务批次 · ${r.flagsCaptured}/${r.flagsTotal} (${r.scorePct}%)`,
          action: () => {
            setSelectedRunId(r.runId);
            setOpenTarget(null);
            setPage("cockpit");
            setCmdOpen(false);
          },
        });
      }
    }
    for (const t of runDetail?.targets ?? []) {
      if (!q || `${t.unique_code} ${t.domain}`.toLowerCase().includes(q)) {
        out.push({
          label: t.unique_code,
          sub: `${selectedRunId} · ${t.domain} · ${t.accepted_flags}/${t.flag_count}`,
          action: () => handleOpenTarget(selectedRunId, t.unique_code),
        });
      }
    }
    return out.slice(0, 14);
  }, [cmdQuery, dashboard, runDetail, selectedRunId]);

  const railPrimary: Array<{ id: NavPage; label: string; icon: typeof Compass }> = [
    { id: "cockpit", label: "战局驾驶舱", icon: Compass },
    { id: "tasks", label: "目标矩阵与列表", icon: Target },
    { id: "findings", label: "战果与发现", icon: ShieldAlert },
    { id: "assets", label: "全局资产库", icon: Box },
  ];

  const railSystem: Array<{ id: NavPage; label: string; icon: typeof Cpu }> = [
    { id: "llm", label: "LLM 与档位", icon: Cpu },
    { id: "skills", label: "Skill 方法论", icon: Sparkles },
    { id: "logs", label: "控制面日志", icon: ScrollText },
  ];

  const pageTitleMap: Record<NavPage, string> = {
    cockpit: "战局驾驶舱",
    tasks: "目标任务",
    findings: "战果与发现",
    assets: "全局资产库",
    llm: "LLM 与档位",
    skills: "Skill 实验室",
    logs: "控制面日志",
  };

  return (
    <div className="flex h-screen overflow-hidden bg-[var(--fruit-canvas)] text-[var(--fruit-text)]">
      {/* Fruit 专属 64px 极简悬浮图标轨（把 95% 视口空间留给战局矩阵与认知图谱） */}
      <aside className="flex w-[64px] shrink-0 flex-col items-center justify-between border-r border-[var(--fruit-border)] bg-[var(--fruit-surface)] py-3.5">
        <div className="flex flex-col items-center gap-4">
          <Tooltip delay={200}>
            <Tooltip.Trigger>
              <button
                type="button"
                onClick={() => {
                  setOpenTarget(null);
                  setPage("cockpit");
                }}
                className="flex h-10 w-10 items-center justify-center rounded-2xl bg-[var(--fruit-forest)] text-white shadow-sm transition-transform hover:scale-[1.03] active:scale-[0.97]"
              >
                <Sprout className="h-5 w-5" />
              </button>
            </Tooltip.Trigger>
            <Tooltip.Content placement="right" className="rounded-lg bg-zinc-900 px-2.5 py-1 text-xs text-white shadow-md">
              Fruit Studio · 只读伴生台
            </Tooltip.Content>
          </Tooltip>

          <nav className="flex flex-col items-center gap-1.5">
            {railPrimary.map((item) => {
              const Icon = item.icon;
              const active = !openTarget && page === item.id;
              return (
                <Tooltip key={item.id} delay={180}>
                  <Tooltip.Trigger>
                    <button
                      type="button"
                      onClick={() => {
                        setOpenTarget(null);
                        setPage(item.id);
                      }}
                      className={`relative flex h-10 w-10 items-center justify-center rounded-xl transition-all ${
                        active
                          ? "bg-[var(--fruit-mint-soft)] text-[var(--fruit-forest)] shadow-2xs"
                          : "text-[var(--fruit-text-muted)] hover:bg-[var(--fruit-subtle)] hover:text-[var(--fruit-text)]"
                      }`}
                    >
                      {active && (
                        <span className="absolute -left-3 h-5 w-[3px] rounded-r-full bg-[var(--fruit-forest)]" />
                      )}
                      <Icon className="h-[18px] w-[18px]" />
                    </button>
                  </Tooltip.Trigger>
                  <Tooltip.Content placement="right" className="rounded-lg bg-zinc-900 px-2.5 py-1 text-xs text-white shadow-md">
                    {item.label}
                  </Tooltip.Content>
                </Tooltip>
              );
            })}
          </nav>

          <div className="h-px w-6 bg-[var(--fruit-border)]" />

          <nav className="flex flex-col items-center gap-1.5">
            {railSystem.map((item) => {
              const Icon = item.icon;
              const active = !openTarget && page === item.id;
              return (
                <Tooltip key={item.id} delay={180}>
                  <Tooltip.Trigger>
                    <button
                      type="button"
                      onClick={() => {
                        setOpenTarget(null);
                        setPage(item.id);
                      }}
                      className={`relative flex h-10 w-10 items-center justify-center rounded-xl transition-all ${
                        active
                          ? "bg-[var(--fruit-mint-soft)] text-[var(--fruit-forest)] shadow-2xs"
                          : "text-[var(--fruit-text-muted)] hover:bg-[var(--fruit-subtle)] hover:text-[var(--fruit-text)]"
                      }`}
                    >
                      {active && (
                        <span className="absolute -left-3 h-5 w-[3px] rounded-r-full bg-[var(--fruit-forest)]" />
                      )}
                      <Icon className="h-[18px] w-[18px]" />
                    </button>
                  </Tooltip.Trigger>
                  <Tooltip.Content placement="right" className="rounded-lg bg-zinc-900 px-2.5 py-1 text-xs text-white shadow-md">
                    {item.label}
                  </Tooltip.Content>
                </Tooltip>
              );
            })}
          </nav>
        </div>

        {/* 底部实时监听指示灯 */}
        <Tooltip delay={150}>
          <Tooltip.Trigger>
            <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-[var(--fruit-border)] bg-[var(--fruit-canvas)]">
              <span
                className={`h-2.5 w-2.5 rounded-full ${
                  sseLive ? "bg-emerald-500 animate-pulse" : "bg-stone-300 dark:bg-stone-600"
                }`}
              />
            </div>
          </Tooltip.Trigger>
          <Tooltip.Content placement="right" className="rounded-lg bg-zinc-900 px-2.5 py-1 text-xs text-white shadow-md">
            {sseLive ? `SSE 实时监听中 · ${health?.runsDir ?? ""}` : "等待 SSE 连接"}
          </Tooltip.Content>
        </Tooltip>
      </aside>

      {/* 主工作区 */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* 顶部 56px 毛玻璃指挥栏 */}
        <header className="fruit-glass-header sticky top-0 z-20 flex h-14 shrink-0 items-center justify-between gap-4 px-6">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="text-[14px] font-bold tracking-tight text-[var(--fruit-forest)]">
              Fruit Studio
            </span>
            <ChevronRight className="h-3.5 w-3.5 text-[var(--fruit-text-faint)]" />
            <button
              type="button"
              onClick={() => setOpenTarget(null)}
              className={`text-[13px] transition-colors ${
                openTarget
                  ? "text-[var(--fruit-text-muted)] hover:text-[var(--fruit-text)]"
                  : "font-semibold text-[var(--fruit-text)]"
              }`}
            >
              {pageTitleMap[page]}
            </button>
            {openTarget && (
              <>
                <ChevronRight className="h-3.5 w-3.5 text-[var(--fruit-text-faint)]" />
                <span className="font-mono-tabular text-[13px] font-semibold text-[var(--fruit-text)]">
                  {openTarget.code}
                </span>
              </>
            )}
          </div>

          <div className="flex items-center gap-2.5">
            {/* HeroUI v3 精致批次选择器 */}
            {runOptions.length > 0 && (
              <FruitSelect
                ariaLabel="选择当前任务批次"
                value={selectedRunId}
                options={runOptions}
                onChange={(id) => {
                  setSelectedRunId(id);
                  if (openTarget) setOpenTarget(null);
                }}
                className="w-56"
              />
            )}

            <button
              type="button"
              onClick={() => setCmdOpen(true)}
              className="hidden h-9 items-center gap-2 rounded-xl border border-[var(--fruit-border)] bg-[var(--fruit-surface)] px-3 text-xs text-[var(--fruit-text-muted)] shadow-2xs transition-colors hover:border-[var(--fruit-border-strong)] hover:text-[var(--fruit-text)] md:inline-flex"
            >
              <Search className="h-3.5 w-3.5" />
              <span>快速跳转</span>
              <Kbd className="ml-1 text-[10px]">⌘K</Kbd>
            </button>

            {selectedRunId && (
              <a
                href={studioApi.reportDownloadUrl(selectedRunId)}
                className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-[var(--fruit-forest)] px-3.5 text-xs font-medium text-white shadow-xs transition-opacity hover:opacity-90"
              >
                <Download className="h-3.5 w-3.5" />
                导出报告
              </a>
            )}

            <Button
              size="sm"
              variant="outline"
              isIconOnly
              aria-label="刷新数据"
              onPress={() => {
                void loadCore();
                if (selectedRunId) void studioApi.getRun(selectedRunId).then(setRunDetail).catch(() => undefined);
              }}
              className="h-9 w-9 min-w-9 rounded-xl border-[var(--fruit-border)] bg-[var(--fruit-surface)]"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </Button>

            <Button
              size="sm"
              variant="outline"
              isIconOnly
              aria-label="切换主题"
              onPress={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
              className="h-9 w-9 min-w-9 rounded-xl border-[var(--fruit-border)] bg-[var(--fruit-surface)]"
            >
              {theme === "light" ? <Moon className="h-3.5 w-3.5" /> : <Sun className="h-3.5 w-3.5" />}
            </Button>
          </div>
        </header>

        {/* 主内容区 */}
        <main className="flex-1 overflow-y-auto px-6 py-5">
          <div className="mx-auto max-w-[1460px]">
            {error && (
              <div className="mb-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-700">
                {error}
              </div>
            )}

            {loading ? (
              <div className="flex h-72 items-center justify-center gap-2.5 text-xs text-[var(--fruit-text-muted)]">
                <Spinner size="sm" />
                正在同步 Fruit 运行数据...
              </div>
            ) : openTarget ? (
              targetLoading && !targetDetail ? (
                <div className="flex h-72 items-center justify-center gap-2.5 text-xs text-[var(--fruit-text-muted)]">
                  <Spinner size="sm" />
                  正在加载实验室工作台 {openTarget.code}...
                </div>
              ) : targetDetail ? (
                <TargetWorkbench detail={targetDetail} onBack={() => setOpenTarget(null)} />
              ) : null
            ) : page === "cockpit" && dashboard ? (
              <CockpitView
                dashboard={dashboard}
                activeRun={runDetail}
                liveEvents={liveEvents}
                onOpenTarget={handleOpenTarget}
                onNavigate={(p) => setPage(p)}
              />
            ) : page === "tasks" && dashboard ? (
              <TasksView
                runs={dashboard.runs}
                selectedRunId={selectedRunId}
                runDetail={runDetail}
                onSelectRun={setSelectedRunId}
                onOpenTarget={handleOpenTarget}
              />
            ) : page === "findings" && dashboard ? (
              <FindingsView
                findings={dashboard.recentFindings}
                onOpenTarget={handleOpenTarget}
              />
            ) : page === "assets" && dashboard ? (
              <GlobalAssetsView
                runs={dashboard.runs}
                data={globalAssets}
                onChangeRun={(id) => {
                  setSelectedRunId(id);
                  void studioApi.getGlobalAssets(id).then(setGlobalAssets).catch(() => undefined);
                }}
                onOpenTarget={handleOpenTarget}
              />
            ) : page === "llm" ? (
              <LlmSystemPage dashboard={dashboard} systemConfig={systemConfig} />
            ) : page === "skills" ? (
              <SkillsSystemPage systemConfig={systemConfig} />
            ) : (
              <GlobalLogsPage
                events={[...liveEvents.slice().reverse(), ...(dashboard?.recentActivity ?? [])]}
              />
            )}
          </div>
        </main>
      </div>

      {/* ⌘K 快速跳转浮层 */}
      {cmdOpen && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/25 pt-24 backdrop-blur-[3px]"
          onClick={() => setCmdOpen(false)}
        >
          <div
            className="w-full max-w-lg overflow-hidden rounded-2xl border border-[var(--fruit-border)] bg-[var(--fruit-surface)] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2.5 border-b border-[var(--fruit-border)] px-4 py-3">
              <Search className="h-4 w-4 text-[var(--fruit-text-muted)]" />
              <input
                autoFocus
                value={cmdQuery}
                onChange={(e) => setCmdQuery(e.target.value)}
                placeholder="输入批次名或目标编号快速直达..."
                className="flex-1 bg-transparent text-sm outline-none"
              />
              <button
                type="button"
                onClick={() => setCmdOpen(false)}
                className="rounded-lg p-1 text-[var(--fruit-text-muted)] hover:bg-[var(--fruit-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="max-h-80 divide-y divide-[var(--fruit-border)] overflow-y-auto p-1.5">
              {quickSearchItems.length === 0 ? (
                <p className="py-8 text-center text-xs text-[var(--fruit-text-muted)]">无匹配目标</p>
              ) : (
                quickSearchItems.map((it, idx) => (
                  <button
                    key={`${it.label}-${idx}`}
                    type="button"
                    onClick={it.action}
                    className="flex w-full items-center justify-between rounded-xl px-3 py-2.5 text-left text-xs transition-colors hover:bg-[var(--fruit-subtle)]"
                  >
                    <span className="font-mono-tabular font-semibold">{it.label}</span>
                    <span className="text-[11px] text-[var(--fruit-text-muted)]">{it.sub}</span>
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;
