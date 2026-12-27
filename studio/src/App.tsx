import { lazy, Suspense, useEffect, useMemo, useState } from "react";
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
  Folders,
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
import { Button, ButtonLink } from "@/components/base/buttons/button";
import { Chip } from "@/components/base/badges/chip";
import { Counter } from "@/components/base/badges/counter";
import { Kbd } from "@/components/base/kbd/kbd";
import { Select, SelectItem } from "@/components/base/select/select";
import { Tabs, TabList, Tab as BoardTab, TabPanel } from "@/components/base/tabs/tabs";
import { Toaster } from "@/components/base/toast/toast";
import { Skeleton, SkeletonText } from "@/components/base/skeleton/skeleton";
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
import type { Question } from "./components/ChatWorkspaceView";
import { LauncherDrawer } from "./components/LauncherDrawer";
import { TargetWorkbench, buildTargetMarkdown } from "./components/TargetWorkbench";
import { WorkspaceHomeView } from "./components/WorkspaceHomeView";
import { stash, recall } from "./restore";

// 首屏只需打开工作台。图表、图谱、Markdown 和开发者视图按访问路径加载。
import type { Project } from "../shared/projects";
const ProjectsView = lazy(() =>
  import("./components/ProjectsView").then((m) => ({ default: m.ProjectsView })),
);
const ChatWorkspaceView = lazy(() =>
  import("./components/ChatWorkspaceView").then((m) => ({ default: m.ChatWorkspaceView })),
);
const ReportView = lazy(() => import("./components/DocumentView").then((m) => ({ default: m.ReportView })));
const TasksHubView = lazy(() =>
  import("./components/TasksHubView").then((m) => ({ default: m.TasksHubView })),
);
const ManagementView = lazy(() =>
  import("./components/ManagementView").then((m) => ({ default: m.ManagementView })),
);
const RunTableView = lazy(() =>
  import("./components/RunTableView").then((m) => ({ default: m.RunTableView })),
);
const OverviewHomeView = lazy(() =>
  import("./components/OverviewHomeView").then((m) => ({ default: m.OverviewHomeView })),
);
const RunDiffPanel = lazy(() =>
  import("./components/DiffTriageViews").then((m) => ({ default: m.RunDiffPanel })),
);
const TriageBoardView = lazy(() =>
  import("./components/DiffTriageViews").then((m) => ({ default: m.TriageBoardView })),
);
const RunsCompareView = lazy(() =>
  import("./components/WorkspaceViews").then((m) => ({ default: m.RunsCompareView })),
);
const AssetsBoardView = lazy(() =>
  import("./components/WorkspaceViews").then((m) => ({ default: m.AssetsBoardView })),
);
const FindingsBoardView = lazy(() =>
  import("./components/WorkspaceViews").then((m) => ({ default: m.FindingsBoardView })),
);
const ModelsConfigView = lazy(() =>
  import("./components/WorkspaceViews").then((m) => ({ default: m.ModelsConfigView })),
);
const SkillsBoardView = lazy(() =>
  import("./components/WorkspaceViews").then((m) => ({ default: m.SkillsBoardView })),
);

function ReadingSkeleton() {
  return (
    <div
      className="mx-auto w-full max-w-4xl space-y-6 p-8"
      role="status"
      aria-label="正在加载"
      aria-busy="true"
    >
      <Skeleton className="h-7 w-52" />
      <SkeletonText lines={4} />
      <Skeleton className="h-32 w-full" />
      <SkeletonText lines={3} />
    </div>
  );
}

const icons = {
  home: Home,
  projects: Folders,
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
const mainPages: Page[] = ["home", "projects", "chat", "tasks", "findings", "assets", "reports"];
const management: Page[] = ["models", "agents", "skills", "audit", "settings"];

export function App() {
  const { route, go, revision } = useWorkspaceRoute();
  const { nav, target, session } = route;
  const [sidebar, setSidebar] = useState(() => innerWidth >= 900 && recall("sidebar", true));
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
  const [sessionVersion, refreshSessions] = useState(0);
  const [runVersion, refreshRun] = useState(0);
  const [health, setHealth] = useState<StudioHealth>();
  const [dashboard, setDashboard] = useState<DashboardData>();
  const [benchDashboard, setBenchDashboard] = useState<DashboardData>();
  const [records, setRecords] = useState<DashboardData["recentFindings"]>([]);
  const [config, setConfig] = useState<SystemConfigData | null>(null);
  const [reviews, setReviews] = useState<Record<string, FindingReviewRecord>>({});
  const [sessions, setSessions] = useState<ChatSessionSummary[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectVersion, refreshProjects] = useState(0);
  const fromProject = projects.find((p) => p.id === route.project);
  const favorites = projects.filter((p) => p.starred && !p.archived);
  const returnToProject: Route = { nav: "projects", project: route.project, section: route.section };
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
    projects: projects.filter((p) => !p.archived).length,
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

  useEffect(() => {
    if (auth) return;
    let active = true;
    void studioApi
      .listProjects()
      .then((list) => {
        if (active) setProjects(list);
      })
      .catch((e) => {
        if (active) fail(e);
      });
    return () => {
      active = false;
    };
  }, [auth, version, projectVersion, sessionVersion]);

  // 对话写入仅失效会话列表，运行目录事件不重读设置、审计和历史对话。
  useEffect(() => {
    if (auth) return;
    let active = true;
    void studioApi
      .listChatSessions()
      .then((r) => {
        if (active) setSessions(r.sessions);
      })
      .catch((e) => {
        if (active) fail(e);
      });
    return () => {
      active = false;
    };
  }, [auth, version, sessionVersion]);
  useEffect(() => {
    if (auth) return;
    let active = true;
    Promise.all([studioApi.getHealth(), studioApi.getDashboard(), studioApi.listFindingReviews()])
      .then(([h, d, r]) => {
        if (!active) return;
        setHealth(h);
        setDashboard(d);
        setReviews(Object.fromEntries(r.reviews.map((item) => [item.findingId, item])));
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
    if (runId && (target || nav === "targets" || nav === "bench" || nav === "agents"))
      void studioApi
        .getRun(runId)
        .then((d) => {
          if (active) {
            setBatch(d);
            // 运行详情仅保留当前批次，避免历史列表逐次积累所有事件和目标。
            const { targets, recentEvents, activeLanes, ...overview } = d;
            setDashboard(
              (prev) => prev && { ...prev, runs: prev.runs.map((r) => (r.runId === runId ? overview : r)) },
            );
          }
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
  }, [runId, target, nav, version, auth, runVersion]);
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
    es.addEventListener("refresh", () => refreshRun((n) => n + 1));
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
        {!!badge[page] && (
          <Counter color={nav === page ? "primary" : "neutral"} className="ml-auto">
            {badge[page]}
          </Counter>
        )}
      </button>
    );
  };
  const chat = () => (
    <ChatWorkspaceView
      key={revision}
      version={sessionVersion + version}
      id={session}
      scope={target && runId ? { runId, targetCode: target } : undefined}
      initial={draft}
      consume={() => setDraft(undefined)}
      refresh={() => refreshSessions((n) => n + 1)}
      onTarget={openTarget}
      select={(id, replace) =>
        navigate(nav === "chat" ? { nav: "chat", session: id } : { ...route, session: id }, replace)
      }
    />
  );
  const board = (benchmark = false, project?: Project) => (
    <FindingsBoardView
      key={`${runId}-${target}-${route.pending}-${project?.id}`}
      projectId={project?.id}
      benchmark={benchmark}
      pendingOnly={!!route.pending}
      findings={
        project
          ? findings.filter((f) => project.runs.includes(f.runId))
          : benchmark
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
      onOpenTarget={(id, code) =>
        project
          ? navigate({
              nav: "tasks",
              run: id,
              target: code,
              tab: "trajectory",
              project: project.id,
              section: "findings",
            })
          : openTarget(id, code, "trajectory")
      }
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
      const slot = `last-discussion:${JSON.stringify([runId, target])}`;
      if (tab === "discussion") stash(slot, session ?? null);
      const recent = sessions.find((s) => s.runId === runId && s.targetCode === target);
      const previous =
        next === "discussion" ? recall<string | null | undefined>(slot, recent?.id) : undefined;
      navigate({ ...route, tab: next, session: previous ?? undefined });
    };
    return (
      <Tabs
        className="min-h-0 flex-1 gap-0"
        selectedKey={tab}
        onSelectionChange={(key) => changeTab(String(key) as Tab)}
      >
        <section className="shrink-0 bg-background-primary-default px-4 pt-4 md:px-6">
          <div className="flex items-center gap-3">
            <button
              aria-label="返回列表"
              onClick={() =>
                navigate(
                  route.project
                    ? returnToProject
                    : isMission
                      ? { nav: "tasks" }
                      : { nav: "targets", run: runId },
                )
              }
            >
              <ArrowLeft size={18} />
            </button>
            <h1 className="min-w-0 truncate text-lg font-semibold" title={t.name}>
              {t.name || t.unique_code}
            </h1>
            <Chip color={isMission ? formatMissionOutcome(t.mission_outcome).chip : "soft"} variant="caption">
              {isMission
                ? run?.status === "running"
                  ? "进行中"
                  : formatMissionOutcome(t.mission_outcome).label
                : `${t.accepted_flags}/${t.flag_count}`}
            </Chip>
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
          <div className="mt-3 overflow-x-auto">
            <TabList aria-label="任务视图" className="min-w-max">
              {(Object.keys(tabs) as Tab[])
                .filter((k) => isMission || k !== "findings")
                .map((k) => (
                  <BoardTab key={k} id={k} count={k === "findings" ? t.verified_findings : undefined}>
                    {tabs[k]}
                  </BoardTab>
                ))}
            </TabList>
          </div>
        </section>
        <TabPanel id={tab} className="flex min-h-0 flex-1 flex-col">
          <Suspense fallback={<ReadingSkeleton />}>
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
                      <Button
                        size="small"
                        leadingIcon={MessageSquare}
                        onClick={() => changeTab("discussion")}
                      >
                        讨论这项任务
                      </Button>
                      <Button
                        variant="secondary"
                        size="small"
                        leadingIcon={FileText}
                        onClick={() => changeTab("report")}
                      >
                        阅读报告
                      </Button>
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
              <TargetWorkbench
                key={d.runId + t.unique_code}
                detail={d}
                activeTab={tab}
                onSelectTab={changeTab}
              />
            )}
          </Suspense>
        </TabPanel>
      </Tabs>
    );
  }

  function body(d: DashboardData) {
    if (target) return current ? targetPage(current) : !error && <ReadingSkeleton />;
    switch (nav) {
      case "projects":
        return (
          <ProjectsView
            key={route.project ?? "index"}
            projects={projects}
            missions={missions}
            findings={findings}
            reviews={reviews}
            route={route}
            go={navigate}
            version={version + sessionVersion}
            refresh={(session) => (session ? refreshSessions((n) => n + 1) : refreshProjects((n) => n + 1))}
            reviewBoard={(p) => board(false, p)}
          />
        );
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
          <RunTableView
            key={currentBatch.runId}
            run={currentBatch}
            liveEvents={events}
            onOpenTarget={openTarget}
          />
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
      <Toaster aria-label="工作空间通知" closeLabel="关闭通知" duration={3200} />
      {sidebar && !auth && (
        <>
          <button
            aria-label="关闭目录"
            className="fixed inset-0 z-20 bg-black/25 min-[900px]:hidden"
            onClick={() => setSidebar(false)}
          />
          <aside className="fixed inset-y-2 left-2 z-30 flex w-[260px] max-w-[88vw] shrink-0 flex-col rounded-3xl border border-separator-border bg-background-primary-default p-3 shadow-sidebar min-[900px]:static min-[900px]:z-10 min-[900px]:m-2.5">
            <button
              className="flex items-center gap-2 px-2 py-3 text-lg font-semibold tracking-tight"
              onClick={() => navigate({ nav: "home" })}
            >
              <span className="grid size-8 place-items-center rounded-2lg bg-button-primary text-white">
                <Leaf size={19} />
              </span>
              Fruit Studio
            </button>
            <Button className="my-3" leadingIcon={SquarePen} onClick={() => navigate({ nav: "chat" })}>
              新建对话
            </Button>
            <div className="min-h-0 flex-1 overflow-y-auto">
              <nav>{mainPages.map(navButton)}</nav>
              {!!favorites.length && (
                <div className="mt-5">
                  <h2 className="mb-1 px-3 text-xs text-text-tertiary">收藏项目</h2>
                  {favorites.map((p) => (
                    <button
                      key={p.id}
                      className="studio-nav"
                      data-hue={p.color}
                      onClick={() => navigate({ nav: "projects", project: p.id })}
                    >
                      <span className="project-dot" />
                      <span className="truncate">{p.name}</span>
                    </button>
                  ))}
                </div>
              )}
              {nav !== "chat" && tab !== "discussion" && sessions.length > 0 && (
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
                        <button
                          className="studio-nav"
                          onClick={() => setLauncher({ mode: "bench", tab: "new" })}
                        >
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
          <Button
            variant="secondary"
            size="small"
            iconOnly
            leadingIcon={PanelLeft}
            aria-label="切换目录"
            onClick={() => {
              if (innerWidth >= 900) stash("sidebar", !sidebar);
              setSidebar(!sidebar);
            }}
          />
          <button className="shrink-0 font-medium" onClick={() => navigate({ nav })}>
            {pages[nav]}
          </button>
          {!auth && fromProject && nav !== "projects" && (
            <button
              className="min-w-0 truncate text-xs text-text-secondary hover:text-accent-500"
              onClick={() => navigate(returnToProject)}
            >
              ← {fromProject.name}
            </button>
          )}
          {!auth && !target && (bench || nav === "assets" || nav === "agents") && choices.length > 0 && (
            <Select
              aria-label="选择记录"
              size="sm"
              variant="compact"
              className="w-52 max-w-[28vw]"
              selectedKey={runId}
              onSelectionChange={(key) => {
                if (key) navigate({ nav, run: String(key) });
              }}
            >
              {choices.map((r) => (
                <SelectItem key={r.runId} id={r.runId} textValue={r.title || r.runId}>
                  {r.title || r.runId}
                </SelectItem>
              ))}
            </Select>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-1.5 text-text-secondary sm:gap-2">
            {!auth && (
              <>
                {!!jobs && (
                  <button onClick={() => setLauncher({ mode: "mission", tab: "jobs" })}>进程 {jobs}</button>
                )}
                {bench && runId && !target && (
                  <ButtonLink
                    variant="secondary"
                    size="small"
                    className="hidden sm:inline-flex"
                    href={studioApi.reportDownloadUrl(runId)}
                  >
                    导出成绩单
                  </ButtonLink>
                )}
                <Button
                  variant="secondary"
                  size="small"
                  leadingIcon={Search}
                  onClick={() => setSearch(true)}
                  aria-label="快速跳转"
                >
                  <span className="hidden md:inline">
                    搜索 <Kbd className="ms-1">⌘K</Kbd>
                  </span>
                </Button>
                <Button
                  variant="secondary"
                  size="small"
                  iconOnly
                  leadingIcon={RefreshCw}
                  aria-label="刷新数据"
                  onClick={() => {
                    setError("");
                    refresh((n) => n + 1);
                  }}
                />
              </>
            )}
            <div className="hidden sm:block">
              <ThemeToggle appearance="segmented" />
            </div>
          </div>
        </header>
        <main className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {error && (
            <p role="alert" className="bg-status-rose-background p-3 text-sm text-status-rose-text">
              {error}{" "}
              {!auth && (
                <Button
                  size="xs"
                  variant="secondary"
                  onClick={() => {
                    setError("");
                    refresh((n) => n + 1);
                  }}
                >
                  重试
                </Button>
              )}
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
              <Button type="submit">验证并进入工作台</Button>
            </form>
          ) : dashboard ? (
            <Suspense fallback={<ReadingSkeleton />}>{body(dashboard)}</Suspense>
          ) : (
            !error && <ReadingSkeleton />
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
            placeholder="搜索项目、页面、任务、对话或批次"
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
            {!!projects.length && (
              <CommandPaletteSection title="项目">
                {projects.map((p) => (
                  <CommandPaletteItem
                    key={p.id}
                    id={"project:" + p.id}
                    textValue={`${p.name} ${p.description}`}
                    onAction={() => navigate({ nav: "projects", project: p.id })}
                  >
                    {p.name}
                    {p.archived ? " · 已归档" : ""}
                  </CommandPaletteItem>
                ))}
              </CommandPaletteSection>
            )}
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
