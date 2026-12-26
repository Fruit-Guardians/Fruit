import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  ArrowLeft,
  BookOpen,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Cpu,
  Database,
  FileText,
  FolderKanban,
  GitCompareArrows,
  Home,
  LayoutDashboard,
  MessageSquare,
  PanelLeft,
  RefreshCw,
  Search,
  ShieldCheck,
  Target,
  Terminal,
  Settings,
  ListChecks,
  Bot,
  AlertTriangle,
  SquarePen,
  Leaf,
} from "lucide-react";
import { ThemeToggle } from "@/components/application/theme/theme-toggle";
import {
  CommandPalette,
  CommandPaletteItem,
  CommandPaletteSection,
} from "@/components/base/command-palette/command-palette";
import type {
  DashboardData,
  ChatSessionSummary,
  FindingReviewRecord,
  GlobalAssetsData,
  RunOverview,
  RunDetail,
  RunEventItem,
  StudioHealth,
  TargetDetail,
  SystemConfigData,
} from "../shared/types";
import { setStudioAuthToken, studioApi, StudioApiError, fmtDuration, formatMissionOutcome } from "./api";
import { benchPages, pages, tabs, useWorkspaceRoute, type Route, type Page, type Tab } from "./workspace";
import { ChatWorkspaceView, type Question } from "./components/ChatWorkspaceView";
import { RunDiffPanel, TriageBoardView } from "./components/DiffTriageViews";
import { LauncherDrawer } from "./components/LauncherDrawer";
import { OverviewHomeView } from "./components/OverviewHomeView";
import { RunTableView } from "./components/RunTableView";
import { TargetWorkbench, buildTargetMarkdown } from "./components/TargetWorkbench";
import { TasksHubView } from "./components/TasksHubView";
import { WorkspaceHomeView } from "./components/WorkspaceHomeView";
import {
  AssetsBoardView,
  FindingsBoardView,
  ModelsConfigView,
  RunsCompareView,
  SkillsBoardView,
} from "./components/WorkspaceViews";
import { ReportView } from "./components/DocumentView";
import { ManagementView } from "./components/ManagementView";

const icons = {
  home: Home,
  chat: MessageSquare,
  tasks: FolderKanban,
  findings: ShieldCheck,
  assets: Database,
  reports: FileText,
  bench: LayoutDashboard,
  targets: Target,
  compare: GitCompareArrows,
  triage: AlertTriangle,
  records: ListChecks,
  models: Cpu,
  agents: Bot,
  skills: BookOpen,
  audit: Activity,
  settings: Settings,
};
const mainPages: Page[] = ["home", "chat", "tasks", "findings", "assets", "reports"];
const management: Page[] = ["models", "agents", "skills", "audit", "settings"];

export function App() {
  const { route, go, revision } = useWorkspaceRoute();
  const { nav, target, session } = route;
  const [sidebar, setSidebar] = useState(() => innerWidth >= 900);
  const [search, setSearch] = useState(false);
  const [launcher, setLauncher] = useState<{
    mode: "mission" | "bench";
    tab?: "new" | "jobs";
  } | null>(null);
  const [jobs, setJobs] = useState(0);
  const [error, setError] = useState("");
  const [auth, setAuth] = useState(false);
  const [token, setToken] = useState("");
  const [version, refresh] = useState(0);
  const [health, setHealth] = useState<StudioHealth>();
  const [dashboard, setDashboard] = useState<DashboardData>();
  const [benchDashboard, setBenchDashboard] = useState<DashboardData>();
  const [records, setRecords] = useState<DashboardData["recentFindings"]>([]);
  const [config, setConfig] = useState<SystemConfigData | null>(null);
  const [reviews, setReviews] = useState<Record<string, FindingReviewRecord>>({});
  const [sessions, setSessions] = useState<ChatSessionSummary[]>([]);
  const [draft, setDraft] = useState<Question & { send: boolean }>();
  const [detail, setDetail] = useState<TargetDetail>();
  const [batch, setBatch] = useState<RunDetail>();
  const [assets, setAssets] = useState<GlobalAssetsData | null>(null);
  const [events, setEvents] = useState<RunEventItem[]>([]);
  const [diff, setDiff] = useState(false);
  const runs = dashboard?.runs ?? [];
  const missions = useMemo(() => runs.filter((r) => r.mode === "mission"), [runs]);
  const benchmarks = useMemo(() => runs.filter((r) => r.mode !== "mission"), [runs]);
  const bench = benchPages.includes(nav);
  const choices =
    bench || (nav === "assets" && benchmarks.some((r) => r.runId === route.run))
      ? benchmarks
      : nav === "agents"
        ? runs
        : missions;
  const runId = route.run || (bench || nav === "assets" || nav === "agents" ? choices[0]?.runId : undefined);
  const run = runs.find((r) => r.runId === runId);
  const isMission = run?.mode === "mission";
  const tab = route.tab ?? (isMission ? "overview" : "trajectory");
  const current = detail?.runId === runId && detail?.summary.unique_code === target ? detail : undefined;
  const currentBatch = batch?.runId === runId ? batch : undefined;
  const findings = dashboard?.missionFindings ?? [];
  const pending = findings.filter((f) => !reviews[f.id] || reviews[f.id].status === "pending").length;
  const badge = {
    findings: pending,
    tasks: missions.length,
    reports: missions.filter((r) => r.hasReport).length,
  } as Partial<Record<Page, number>>;
  const [group, setGroup] = useState<"dev" | "manage" | null>(() =>
    bench ? "dev" : management.includes(nav) ? "manage" : null,
  );

  function fail(e: unknown) {
    if (e instanceof StudioApiError && e.status === 401) setAuth(true);
    setError(e instanceof Error ? e.message : String(e));
  }
  function navigate(next: Route, replace = false) {
    setError("");
    setSearch(false);
    if (innerWidth < 900) setSidebar(false);
    go(next, replace);
  }
  function openTarget(id: string, code: string, nextTab?: Tab) {
    const mission = runs.find((r) => r.runId === id)?.mode === "mission";
    navigate({ nav: mission ? "tasks" : "targets", run: id, target: code, tab: nextTab });
  }
  function openRun(r: RunOverview) {
    if (r.targetCode) openTarget(r.runId, r.targetCode);
    else navigate({ nav: "targets", run: r.runId });
  }
  function showSession(s: ChatSessionSummary) {
    if (s.runId && s.targetCode && runs.some((r) => r.runId === s.runId)) {
      navigate({
        nav: runs.find((r) => r.runId === s.runId)?.mode === "mission" ? "tasks" : "targets",
        run: s.runId,
        target: s.targetCode,
        tab: "discussion",
        session: s.id,
      });
    } else navigate({ nav: "chat", session: s.id });
  }
  useEffect(() => {
    if (bench) setGroup("dev");
    else if (management.includes(nav)) setGroup("manage");
  }, [nav, bench]);
  useEffect(() => {
    const shortcut = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearch((v) => !v);
      }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);

  // 仅任务详情或评测页订阅对应运行，首页和独立会话不选择默认批次。
  useEffect(() => {
    if (auth) return;
    let active = true;
    Promise.all([
      studioApi.getHealth(),
      studioApi.getDashboard(),
      studioApi.listFindingReviews(),
      studioApi.listChatSessions(),
    ])
      .then(([h, d, r, s]) => {
        if (!active) return;
        setHealth(h);
        setDashboard(d);
        setReviews(Object.fromEntries(r.reviews.map((item) => [item.findingId, item])));
        setSessions(s.sessions);
      })
      .catch((e) => {
        if (active) fail(e);
      });
    return () => {
      active = false;
    };
  }, [auth, version]);
  useEffect(() => {
    if (auth) return;
    let active = true;
    const guard = (e: unknown) => {
      if (active) fail(e);
    };
    if (runId && (target || bench || nav === "agents"))
      void studioApi
        .getRun(runId)
        .then((d) => {
          if (active) setBatch(d);
        })
        .catch(guard);
    if (runId && target)
      void studioApi
        .getTarget(runId, target)
        .then((d) => {
          if (active) setDetail(d);
        })
        .catch(guard);
    if (runId && nav === "assets")
      void studioApi
        .getGlobalAssets(runId)
        .then((d) => {
          if (active) setAssets(d);
        })
        .catch(guard);
    if (nav === "models" || nav === "skills")
      void studioApi
        .getSystemConfig()
        .then((d) => {
          if (active) setConfig(d);
        })
        .catch(guard);
    if (nav === "bench" && !target)
      void studioApi
        .getDashboard(undefined, true)
        .then((d) => {
          if (active) setBenchDashboard(d);
        })
        .catch(guard);
    if (nav === "records" && runId)
      void studioApi
        .getDashboard(runId, true)
        .then((d) => {
          if (active) setRecords(d.recentFindings);
        })
        .catch(guard);
    return () => {
      active = false;
    };
  }, [runId, target, nav, version, auth]);
  useEffect(() => {
    setEvents([]);
    if (!runId || auth || (!target && !bench)) return;
    const es = new EventSource(studioApi.streamUrl(runId));
    es.addEventListener("run_event", (e) => {
      try {
        const event = JSON.parse((e as MessageEvent).data);
        setEvents((prev) => [...prev.slice(-99), { ...event, runId }]);
      } catch {
        /* 忽略不完整事件 */
      }
    });
    es.addEventListener("refresh", () => refresh((n) => n + 1));
    return () => es.close();
  }, [runId, auth, target, bench]);

  const navButton = (page: Page) => {
    const Icon = icons[page];
    return (
      <button
        key={page}
        aria-current={nav === page ? "page" : undefined}
        className="studio-nav"
        onClick={() => navigate({ nav: page, run: bench && benchPages.includes(page) ? runId : undefined })}
      >
        <Icon size={17} />
        {pages[page]}
        {!!badge[page] && <span className="ml-auto text-xs">{badge[page]}</span>}
      </button>
    );
  };
  const chat = () => (
    <ChatWorkspaceView
      key={revision}
      sessions={sessions}
      id={session}
      scope={target && runId ? { runId, targetCode: target } : undefined}
      initial={draft}
      consume={() => setDraft(undefined)}
      refresh={() => refresh((n) => n + 1)}
      onTarget={openTarget}
      select={(id, replace) => navigate({ ...route, session: id }, replace)}
    />
  );
  const board = (benchmark = false) => (
    <FindingsBoardView
      key={`${runId}-${target}-${route.pending}`}
      benchmark={benchmark}
      pendingOnly={!!route.pending}
      findings={
        benchmark
          ? records.filter((f) => f.runId === runId)
          : target
            ? findings.filter((f) => f.runId === runId && f.targetCode === target)
            : findings
      }
      selectedRunId={target || benchmark ? runId || "" : ""}
      reviews={reviews}
      onSaveReview={async (data) => {
        const saved = await studioApi.saveFindingReview(data);
        setReviews((prev) => ({ ...prev, [saved.findingId]: saved }));
      }}
      onOpenTarget={(id, code) => openTarget(id, code, "trajectory")}
      onAskAboutFinding={(f) => {
        setDraft({
          text: `请整理「${f.title}」的现有证据、可信度和仍待核实的部分。`,
          workspace: false,
          send: false,
        });
        openTarget(f.runId, f.targetCode, "discussion");
      }}
    />
  );

  function targetPage(d: TargetDetail) {
    const t = d.summary;
    const neighbors = currentBatch?.targets ?? [];
    const index = neighbors.findIndex((item) => item.unique_code === target);
    const changeTab = (next: Tab) => {
      const recent =
        next === "discussion"
          ? sessions.find((s) => s.runId === runId && s.targetCode === target)
          : undefined;
      navigate({ ...route, tab: next, session: recent?.id });
    };
    return (
      <>
        <section className="shrink-0 border-b border-separator-border bg-background-primary-default px-4 pt-4 md:px-6">
          <div className="flex items-center gap-3">
            <button
              aria-label="返回列表"
              onClick={() => navigate(isMission ? { nav: "tasks" } : { nav: "targets", run: runId })}
            >
              <ArrowLeft size={18} />
            </button>
            <h1 className="min-w-0 truncate text-lg font-semibold" title={t.name}>
              {t.name || t.unique_code}
            </h1>
            <span className="shrink-0 rounded-full bg-background-secondary-default px-2 py-1 text-xs">
              {isMission
                ? run?.status === "running"
                  ? "进行中"
                  : formatMissionOutcome(t.mission_outcome).label
                : `${t.accepted_flags}/${t.flag_count}`}
            </span>
            {index >= 0 && neighbors.length > 1 && (
              <div className="ml-auto flex gap-3">
                <button
                  aria-label="上一目标"
                  disabled={index === 0}
                  onClick={() => openTarget(d.runId, neighbors[index - 1].unique_code, tab)}
                >
                  <ChevronLeft size={16} />
                </button>
                <button
                  aria-label="下一目标"
                  disabled={index === neighbors.length - 1}
                  onClick={() => openTarget(d.runId, neighbors[index + 1].unique_code, tab)}
                >
                  <ChevronRight size={16} />
                </button>
              </div>
            )}
          </div>
          <div className="mt-3 flex gap-5 overflow-x-auto text-sm">
            {(Object.keys(tabs) as Tab[])
              .filter((k) => isMission || k !== "findings")
              .map((k) => (
                <button
                  key={k}
                  className={`shrink-0 border-b-2 pb-2.5 ${tab === k ? "border-accent-500 font-medium text-accent-500" : "border-transparent text-text-secondary"}`}
                  aria-current={tab === k ? "page" : undefined}
                  onClick={() => changeTab(k)}
                >
                  {tabs[k]}
                </button>
              ))}
          </div>
        </section>
        {tab === "discussion" ? (
          chat()
        ) : tab === "report" ? (
          isMission && !run?.hasReport ? (
            <p className="p-8">任务报告尚未生成。</p>
          ) : (
            <ReportView
              key={d.runId + t.unique_code}
              runId={d.runId}
              content={isMission ? undefined : buildTargetMarkdown(d)}
              onError={fail}
            />
          )
        ) : tab === "findings" ? (
          board()
        ) : tab === "overview" ? (
          <div className="flex-1 overflow-auto p-5 md:p-8">
            <div className="mx-auto max-w-4xl space-y-5">
              <section className="panel-box space-y-4 p-6">
                <h2 className="font-semibold">任务目标</h2>
                <p className="whitespace-pre-wrap break-words text-sm leading-7">
                  {d.missionResult?.goal || t.name}
                </p>
                <div className="flex flex-wrap gap-4 text-sm text-text-secondary">
                  <span>{t.unique_code}</span>
                  <span>耗时 {fmtDuration(t.elapsed_sec)}</span>
                  <span>已验证 {t.verified_findings ?? 0} 项</span>
                  <span>待核实 {t.unverified_leads ?? 0} 项</span>
                </div>
                <div className="flex flex-wrap gap-3">
                  <button className="studio-action" onClick={() => changeTab("discussion")}>
                    讨论这项任务
                  </button>
                  <button className="studio-action" onClick={() => changeTab("report")}>
                    阅读报告
                  </button>
                </div>
              </section>
              {d.missionResult?.verifiedFindings.map((f) => (
                <article className="panel-box space-y-2 p-5" key={f.id}>
                  <h3 className="font-medium">{f.title}</h3>
                  <p className="text-sm text-text-secondary">{f.summary}</p>
                  {f.evidencePath && <p className="break-all text-xs">证据 · {f.evidencePath}</p>}
                </article>
              ))}
              {d.missionResult?.unverifiedLeads.map((l, i) => (
                <article className="panel-box p-5 text-sm" key={i}>
                  待核实 · {l.title}
                  <p className="mt-2 text-text-secondary">{l.detail}</p>
                </article>
              ))}
            </div>
          </div>
        ) : (
          <TargetWorkbench key={d.runId + t.unique_code} detail={d} activeTab={tab} onSelectTab={changeTab} />
        )}
      </>
    );
  }

  function body(d: DashboardData) {
    if (target) return current ? targetPage(current) : !error && <p className="p-6">正在读取任务…</p>;
    switch (nav) {
      case "home":
        return (
          <WorkspaceHomeView
            missions={missions}
            sessions={sessions}
            pending={pending}
            onNew={() => setLauncher({ mode: "mission", tab: "new" })}
            onSession={showSession}
            onTask={openRun}
            onStart={(text, workspace) => {
              setDraft({ text, workspace, send: true });
              navigate({ nav: "chat" });
            }}
            onPending={() => navigate({ nav: "findings", pending: "1" })}
            onReports={() => navigate({ nav: "reports" })}
          />
        );
      case "chat":
        return chat();
      case "tasks":
      case "reports":
        return nav === "reports" && runId ? (
          <ReportView key={runId} runId={runId} onError={fail} />
        ) : (
          <TasksHubView
            key={nav}
            runs={missions}
            reports={nav === "reports"}
            onNew={() => setLauncher({ mode: "mission", tab: "new" })}
            onOpen={openRun}
            onReport={(r) =>
              r.targetCode
                ? openTarget(r.runId, r.targetCode, "report")
                : navigate({ nav: "reports", run: r.runId })
            }
            onBench={() => navigate({ nav: "compare" })}
          />
        );
      case "findings":
        return board();
      case "records":
        return board(true);
      case "assets":
        return !runId ? (
          <p className="p-8 text-sm">还没有任务资产。评测资产可在对应目标中查阅。</p>
        ) : (
          <AssetsBoardView data={assets?.runId === runId ? assets : null} onOpenTarget={openTarget} />
        );
      case "bench":
        return (
          benchDashboard && (
            <OverviewHomeView
              dashboard={benchDashboard}
              activeRun={currentBatch ?? null}
              onOpenTarget={openTarget}
              onNavigate={(dest) => {
                navigate({ nav: dest === "findings" ? "records" : dest, run: runId });
              }}
            />
          )
        );
      case "targets":
        return currentBatch ? (
          <RunTableView run={currentBatch} liveEvents={events} onOpenTarget={openTarget} />
        ) : (
          <p className="p-8">{runId ? "正在加载批次…" : "暂无评测记录"}</p>
        );
      case "triage":
        return runId ? (
          <TriageBoardView runId={runId} onOpenTarget={openTarget} />
        ) : (
          <p className="p-8">暂无评测记录</p>
        );
      case "compare":
        return (
          <>
            <div className="flex gap-4 p-4 text-sm">
              <button
                className={!diff ? "font-semibold" : "text-text-secondary"}
                onClick={() => setDiff(false)}
              >
                历史批次
              </button>
              <button
                className={diff ? "font-semibold" : "text-text-secondary"}
                onClick={() => setDiff(true)}
              >
                双批次对比
              </button>
            </div>
            {diff ? (
              <RunDiffPanel runs={benchmarks} defaultHeadRunId={runId ?? ""} onOpenTarget={openTarget} />
            ) : (
              <RunsCompareView
                runs={benchmarks}
                selectedRunId={runId ?? ""}
                onSelectRun={(id) => navigate({ nav: "targets", run: id })}
              />
            )}
          </>
        );
      case "models":
        return <ModelsConfigView dashboard={d} systemConfig={config} />;
      case "skills":
        return <SkillsBoardView systemConfig={config} />;
      default:
        return (
          <ManagementView
            key={nav + version}
            page={nav}
            health={health!}
            batch={currentBatch}
            onTarget={openTarget}
            sessions={sessions}
            reviews={reviews}
          />
        );
    }
  }

  return (
    <div className="flex h-dvh overflow-hidden bg-background-secondary-default text-text-primary">
      {sidebar && !auth && (
        <>
          <button
            aria-label="关闭目录"
            className="fixed inset-0 z-20 bg-black/25 min-[900px]:hidden"
            onClick={() => setSidebar(false)}
          />
          <aside className="fixed inset-y-0 left-0 z-30 flex w-[224px] shrink-0 flex-col border-r border-separator-border bg-background-secondary-default p-3 min-[900px]:static min-[900px]:z-auto">
            <button
              className="flex items-center gap-2 px-2 py-3 text-lg font-semibold tracking-tight"
              onClick={() => navigate({ nav: "home" })}
            >
              <Leaf className="text-accent-500" size={22} />
              Fruit Studio
            </button>
            <button className="studio-action my-3 justify-center" onClick={() => navigate({ nav: "chat" })}>
              <SquarePen size={15} />
              新建对话
            </button>
            <div className="min-h-0 flex-1 overflow-y-auto">
              <nav>{mainPages.map(navButton)}</nav>
              {sessions.length > 0 && (
                <div className="mt-6">
                  <h2 className="mb-1 px-3 text-xs text-text-tertiary">最近对话</h2>
                  {sessions.slice(0, 5).map((s) => (
                    <button className="studio-nav" key={s.id} onClick={() => showSession(s)}>
                      <span className="truncate">{s.title}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="border-t border-separator-border pt-2">
              {(["manage", "dev"] as const).map((g) => (
                <div key={g}>
                  <button
                    className="studio-nav"
                    aria-expanded={group === g}
                    onClick={() => setGroup(group === g ? null : g)}
                  >
                    {g === "dev" ? "开发者" : "管理"}
                    <ChevronDown size={14} className={`ml-auto ${group === g ? "rotate-180" : ""}`} />
                  </button>
                  {group === g && (
                    <div className="max-h-[35vh] overflow-y-auto pl-2">
                      {(g === "dev" ? benchPages : management).map(navButton)}
                      {g === "dev" && (
                        <button className="studio-nav" onClick={() => setLauncher({ mode: "bench", tab: "new" })}>
                          <Terminal size={16} />
                          评测与运维
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </aside>
        </>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-3 border-b border-separator-border bg-background-primary-default px-4 text-sm">
          <button aria-label="切换目录" onClick={() => setSidebar((v) => !v)}>
            <PanelLeft size={18} />
          </button>
          <button className="shrink-0 font-medium" onClick={() => navigate({ nav })}>
            {pages[nav]}
          </button>
          {!auth && !target && (bench || nav === "assets" || nav === "agents") && choices.length > 0 && (
            <select
              aria-label="选择记录"
              className="max-w-[28vw] truncate rounded-md border border-separator-border bg-background-primary-default p-1 text-xs"
              value={runId}
              onChange={(e) => navigate({ nav, run: e.target.value })}
            >
              {choices.map((r) => (
                <option key={r.runId} value={r.runId}>
                  {r.title || r.runId}
                </option>
              ))}
            </select>
          )}
          <div className="ml-auto flex items-center gap-4 text-text-secondary">
            {!auth && (
              <>
                {!!jobs && (
                  <button onClick={() => setLauncher({ mode: "mission", tab: "jobs" })}>
                    进程 {jobs}
                  </button>
                )}
                {bench && runId && !target && (
                  <a className="hidden sm:inline" href={studioApi.reportDownloadUrl(runId)}>
                    导出成绩单
                  </a>
                )}
                <button className="studio-link" onClick={() => setSearch(true)} aria-label="快速跳转">
                  <Search size={16} />
                  <span className="hidden md:inline">搜索 ⌘K</span>
                </button>
                <button
                  aria-label="刷新数据"
                  onClick={() => {
                    setError("");
                    refresh((n) => n + 1);
                  }}
                >
                  <RefreshCw size={15} />
                </button>
              </>
            )}
            <ThemeToggle appearance="segmented" />
          </div>
        </header>
        <main className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {error && (
            <p role="alert" className="bg-status-rose-background p-3 text-sm text-status-rose-text">
              {error}
            </p>
          )}
          {auth ? (
            <form
              className="panel-box m-auto space-y-4 p-6"
              onSubmit={(e) => {
                e.preventDefault();
                setStudioAuthToken(token);
                setToken("");
                setError("");
                setAuth(false);
              }}
            >
              <h1>需要访问令牌</h1>
              <input
                className="block rounded border p-2"
                type="password"
                required
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="Studio 访问令牌"
              />
              <button className="studio-action">验证并进入工作台</button>
            </form>
          ) : dashboard ? (
            body(dashboard)
          ) : (
            !error && <p className="m-auto text-sm">正在打开工作空间…</p>
          )}
        </main>
      </div>
      {!auth && (
        <>
          <LauncherDrawer
            isOpen={!!launcher}
            developer={launcher?.mode === "bench"}
            initialTab={launcher?.tab ?? "new"}
            onOpenChange={(open) => {
              if (!open) {
                setLauncher(null);
                refresh((n) => n + 1);
              }
            }}
            runs={benchmarks}
            onRunningCountChange={setJobs}
            onOpenRun={(id) => {
              setLauncher(null);
              refresh((n) => n + 1);
              const item = runs.find((r) => r.runId === id);
              if (item) openRun(item);
              else navigate({ nav: "tasks" });
            }}
          />
          <CommandPalette
            isOpen={search}
            onOpenChange={setSearch}
            aria-label="快速跳转"
            placeholder="搜索页面、任务、对话或批次"
            emptyState="无匹配结果"
          >
            <CommandPaletteSection title="页面">
              {(Object.keys(pages) as Page[]).map((p) => (
                <CommandPaletteItem
                  id={`page:${p}`}
                  key={p}
                  textValue={pages[p]}
                  onAction={() => navigate({ nav: p })}
                >
                  {pages[p]}
                </CommandPaletteItem>
              ))}
            </CommandPaletteSection>
            <CommandPaletteSection title="对话">
              {sessions.map((s) => (
                <CommandPaletteItem key={s.id} id={s.id} textValue={s.title} onAction={() => showSession(s)}>
                  {s.title}
                </CommandPaletteItem>
              ))}
            </CommandPaletteSection>
            <CommandPaletteSection title="任务与批次">
              {runs.map((r) => (
                <CommandPaletteItem
                  key={r.runId}
                  id={`run:${r.runId}`}
                  textValue={`${r.title ?? ""} ${r.runId}`}
                  onAction={() => openRun(r)}
                >
                  {r.title || r.runId}
                </CommandPaletteItem>
              ))}
            </CommandPaletteSection>
            {runId && currentBatch && (
              <CommandPaletteSection title="当前目标">
                {currentBatch.targets.map((t) => (
                  <CommandPaletteItem
                    key={t.unique_code}
                    id={`target:${t.unique_code}`}
                    textValue={`${t.unique_code} ${t.name}`}
                    onAction={() => openTarget(runId, t.unique_code)}
                  >
                    {t.unique_code}
                  </CommandPaletteItem>
                ))}
              </CommandPaletteSection>
            )}
          </CommandPalette>
        </>
      )}
    </div>
  );
}
export default App;
