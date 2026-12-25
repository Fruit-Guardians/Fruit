import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Cpu,
  Database,
  Download,
  FileText,
  Flag,
  GitBranch,
  GitCompareArrows,
  LayoutDashboard,
  Network,
  PanelLeft,
  Play,
  RefreshCw,
  Search,
  Target,
  Terminal,
} from "lucide-react";
import { Counter } from "@/components/base/badges/counter";
import { StatusDot } from "@/components/base/badges/status-dot";
import { Button, ButtonLink } from "@/components/base/buttons/button";
import {
  CommandPalette,
  CommandPaletteItem,
  CommandPaletteSection,
} from "@/components/base/command-palette/command-palette";
import { Kbd } from "@/components/base/kbd/kbd";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "@/components/base/segmented-control/segmented-control";
import { Select, SelectItem } from "@/components/base/select/select";
import { Spinner } from "@/components/base/spinner/spinner";
import { ThemeToggle } from "@/components/application/theme/theme-toggle";
import type {
  DashboardData,
  GlobalAssetsData,
  RunDetail,
  RunEventItem,
  StudioHealth,
  SystemConfigData,
  TargetDetail,
} from "../shared/types";
import { DOMAIN_META, studioApi } from "./api";
import { RunDiffPanel, TriageBoardView } from "./components/DiffTriageViews";
import { LauncherDrawer } from "./components/LauncherDrawer";
import { OverviewHomeView } from "./components/OverviewHomeView";
import { RunTableView } from "./components/RunTableView";
import { TargetWorkbench, type TargetTab } from "./components/TargetWorkbench";
import {
  AssetsBoardView,
  FindingsBoardView,
  ModelsConfigView,
  RunsCompareView,
  SkillsBoardView,
} from "./components/WorkspaceViews";

type NavSection = "home" | "targets" | "triage" | "findings" | "assets" | "compare" | "models" | "skills";

const VALID_NAVS = new Set<NavSection>([
  "home",
  "targets",
  "triage",
  "findings",
  "assets",
  "compare",
  "models",
  "skills",
]);
const VALID_TABS = new Set<TargetTab>(["trajectory", "pinwhy", "assets", "telemetry"]);

const NAV_TITLE: Record<NavSection, string> = {
  home: "概览首页",
  targets: "任务目标",
  triage: "失败诊断",
  findings: "战果与发现",
  assets: "资产库",
  compare: "运行对比",
  models: "模型与档位",
  skills: "Skill 方法论",
};

function readInitialUrlState() {
  const sp = new URLSearchParams(window.location.search);
  const run = sp.get("run") ?? "";
  const rawNav = sp.get("nav") as NavSection | null;
  const nav: NavSection = rawNav && VALID_NAVS.has(rawNav) ? rawNav : "home";
  const target = sp.get("target") ?? "";
  const rawTab = sp.get("tab") as TargetTab | null;
  const tab: TargetTab = rawTab && VALID_TABS.has(rawTab) ? rawTab : "trajectory";
  return { run, nav, target, tab };
}

/**
 * Fruit Studio 主壳（BoardUI 设计体系 + Pinwhy 极简工作台结构）：
 * - 48px 单行顶栏（含 URL 状态同步与相邻目标快切）+ 可折叠 244px BoardUI 侧栏；
 * - 严格只读消费 `runs/` 与仓库配置，不触碰 Fruit 控制面或内核源码。
 */
export function App() {
  const initialUrl = useMemo(() => readInitialUrlState(), []);

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [nav, setNav] = useState<NavSection>(initialUrl.nav);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [reportModalOpen, setReportModalOpen] = useState(false);
  const [launcherOpen, setLauncherOpen] = useState(false);
  const [runningJobsCount, setRunningJobsCount] = useState(0);
  const [compareMode, setCompareMode] = useState<"history" | "diff">("history");
  const [sidebarTargetFilter, setSidebarTargetFilter] = useState("");

  const [health, setHealth] = useState<StudioHealth | null>(null);
  const [dashboard, setDashboard] = useState<DashboardData | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string>(initialUrl.run);
  const [runDetail, setRunDetail] = useState<RunDetail | null>(null);
  const [globalAssets, setGlobalAssets] = useState<GlobalAssetsData | null>(null);
  const [systemConfig, setSystemConfig] = useState<SystemConfigData | null>(null);

  const [openTarget, setOpenTarget] = useState<{ runId: string; code: string } | null>(
    initialUrl.run && initialUrl.target
      ? { runId: initialUrl.run, code: initialUrl.target }
      : null,
  );
  const [targetTab, setTargetTab] = useState<TargetTab>(initialUrl.tab);
  const [targetDetail, setTargetDetail] = useState<TargetDetail | null>(null);

  const [liveEvents, setLiveEvents] = useState<RunEventItem[]>([]);
  const [sseLive, setSseLive] = useState(false);
  const [loading, setLoading] = useState(true);
  const [targetLoading, setTargetLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeTargetBtnRef = useRef<HTMLButtonElement | null>(null);

  // 同步当前所在批次 / 视图 / 目标 / 子标签至浏览器地址栏，刷新不丢现场
  useEffect(() => {
    const sp = new URLSearchParams();
    if (selectedRunId) sp.set("run", selectedRunId);
    if (openTarget) {
      sp.set("target", openTarget.code);
      if (targetTab !== "trajectory") sp.set("tab", targetTab);
    } else if (nav !== "home") {
      sp.set("nav", nav);
    }
    const qs = sp.toString();
    const nextUrl = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
    window.history.replaceState(null, "", nextUrl);
  }, [selectedRunId, nav, openTarget, targetTab]);

  // 切换目标时自动把侧栏当前目标滚动到视野内
  useEffect(() => {
    activeTargetBtnRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [openTarget?.code]);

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
    if (nav === "assets" && selectedRunId) {
      void studioApi.getGlobalAssets(selectedRunId).then(setGlobalAssets).catch(() => undefined);
    } else if (nav === "models" || nav === "skills") {
      void studioApi.getSystemConfig().then(setSystemConfig).catch(() => undefined);
    }
  }, [nav, selectedRunId]);

  useEffect(() => {
    if (!openTarget) {
      setTargetDetail(null);
      setReportModalOpen(false);
      return;
    }
    setTargetLoading(true);
    void studioApi
      .getTarget(openTarget.runId, openTarget.code)
      .then((d) => {
        setTargetDetail(d);
        setError(null);
      })
      .catch((err) => setError(err instanceof Error ? err.message : "加载目标详情失败"))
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
        setLiveEvents((prev) => [...prev.slice(-100), { ...rec, runId: sseRunId }]);
      } catch {
        // Ignore malformed SSE payload
      }
    });
    es.addEventListener("refresh", () => {
      void loadCore();
      if (selectedRunId) {
        void studioApi.getRun(selectedRunId).then(setRunDetail).catch(() => undefined);
      }
    });
    es.onerror = () => setSseLive(false);
    return () => {
      es.close();
      setSseLive(false);
    };
  }, [sseRunId, selectedRunId, loadCore]);

  const handleOpenTarget = (runId: string, code: string, tab?: TargetTab) => {
    setSelectedRunId(runId);
    setOpenTarget({ runId, code });
    if (tab) setTargetTab(tab);
    setCmdOpen(false);
  };

  // 相邻目标快切（上一个 / 下一个目标）
  const neighborTargets = useMemo(() => {
    if (!openTarget || !runDetail || runDetail.runId !== openTarget.runId) {
      return { prev: null as string | null, next: null as string | null };
    }
    const idx = runDetail.targets.findIndex((t) => t.unique_code === openTarget.code);
    if (idx < 0) return { prev: null, next: null };
    return {
      prev: idx > 0 ? runDetail.targets[idx - 1].unique_code : null,
      next: idx + 1 < runDetail.targets.length ? runDetail.targets[idx + 1].unique_code : null,
    };
  }, [openTarget, runDetail]);

  const filteredSidebarTargets = useMemo(() => {
    const all = runDetail?.targets ?? [];
    const q = sidebarTargetFilter.trim().toLowerCase();
    if (!q) return all;
    return all.filter((t) => `${t.unique_code} ${t.name}`.toLowerCase().includes(q));
  }, [runDetail, sidebarTargetFilter]);

  const runFindingsCount = useMemo(
    () =>
      (dashboard?.recentFindings ?? []).filter((f) => !selectedRunId || f.runId === selectedRunId)
        .length,
    [dashboard, selectedRunId],
  );

  const targetTabs = useMemo(
    () => [
      {
        id: "trajectory" as const,
        label: "轨迹",
        count: targetDetail?.trajectory.steps.length,
        icon: Terminal,
      },
      {
        id: "pinwhy" as const,
        label: "Pinwhy",
        count: targetDetail?.pinwhy.counts.total,
        icon: GitBranch,
      },
      {
        id: "assets" as const,
        label: "资产",
        count: targetDetail
          ? targetDetail.assets.credentials.length + targetDetail.assets.internal_hosts.length
          : undefined,
        icon: Network,
      },
      {
        id: "telemetry" as const,
        label: "遥测",
        count: targetDetail?.telemetry.totalRequests,
        icon: Activity,
      },
    ],
    [targetDetail],
  );

  const unsolvedTargetsCount = useMemo(
    () =>
      (runDetail?.targets ?? []).filter(
        (t) => !(t.flag_count > 0 && t.accepted_flags >= t.flag_count),
      ).length,
    [runDetail],
  );

  const workspaceNav: Array<{
    id: NavSection;
    label: string;
    icon: typeof Target;
    count?: number;
  }> = [
    { id: "home", label: "概览首页", icon: LayoutDashboard },
    { id: "targets", label: "任务目标", icon: Target, count: runDetail?.targetsTotal },
    { id: "triage", label: "失败诊断", icon: AlertTriangle, count: unsolvedTargetsCount || undefined },
    { id: "findings", label: "战果与发现", icon: Flag, count: runFindingsCount || undefined },
    { id: "assets", label: "资产库", icon: Database },
    { id: "compare", label: "运行对比", icon: GitCompareArrows, count: dashboard?.runs.length },
  ];

  const systemNav: Array<{ id: NavSection; label: string; icon: typeof Cpu }> = [
    { id: "models", label: "模型与档位", icon: Cpu },
    { id: "skills", label: "Skill 方法论", icon: BookOpen },
  ];

  const handleRefresh = () => {
    void loadCore();
    if (selectedRunId) {
      void studioApi.getRun(selectedRunId).then(setRunDetail).catch(() => undefined);
    }
    if (openTarget) {
      void studioApi
        .getTarget(openTarget.runId, openTarget.code)
        .then(setTargetDetail)
        .catch(() => undefined);
    }
  };

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-background-secondary-default text-text-primary">
      {/* BoardUI + Pinwhy 风格 48px 单行顶栏 */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-separator-border bg-background-primary-default px-3">
        {/* 左侧：侧栏开关 + 面包屑 + 相邻目标快切 */}
        <div className="flex min-w-0 items-center gap-1.5">
          <Button
            variant="secondary"
            size="small"
            iconOnly
            leadingIcon={PanelLeft}
            aria-label={sidebarOpen ? "收起左侧目录" : "展开左侧目录"}
            onClick={() => setSidebarOpen((v) => !v)}
          />

          <button
            type="button"
            onClick={() => {
              setOpenTarget(null);
              setNav("home");
            }}
            className="cursor-pointer rounded-md px-1 py-0.5 text-body-semibold tracking-tight text-text-primary transition-colors hover:bg-background-secondary-default"
          >
            Fruit
          </button>

          <ChevronRight className="size-3.5 shrink-0 text-text-disabled" />
          <button
            type="button"
            onClick={() => setOpenTarget(null)}
            className={`max-w-[180px] cursor-pointer truncate rounded-md px-1 py-0.5 text-body-2-medium transition-colors hover:bg-background-secondary-default ${
              openTarget ? "text-text-secondary" : "text-text-primary"
            }`}
            title={openTarget ? selectedRunId : NAV_TITLE[nav]}
          >
            {openTarget ? selectedRunId : NAV_TITLE[nav]}
          </button>

          {openTarget && (
            <>
              <ChevronRight className="size-3.5 shrink-0 text-text-disabled" />
              <span className="font-mono-tabular text-body-2-semibold text-text-primary">
                {openTarget.code}
              </span>
              {targetDetail && (
                <Counter
                  color={
                    targetDetail.summary.accepted_flags >= targetDetail.summary.flag_count &&
                    targetDetail.summary.flag_count > 0
                      ? "primary"
                      : "neutral"
                  }
                  className="font-mono-tabular ms-0.5"
                >
                  {targetDetail.summary.accepted_flags}/{targetDetail.summary.flag_count}
                </Counter>
              )}
              {(neighborTargets.prev || neighborTargets.next) && (
                <div className="ms-1 hidden items-center gap-0.5 lg:inline-flex">
                  <Button
                    variant="secondary"
                    size="xs"
                    iconOnly
                    leadingIcon={ChevronLeft}
                    aria-label="上一目标"
                    disabled={!neighborTargets.prev}
                    onClick={() =>
                      neighborTargets.prev && handleOpenTarget(openTarget.runId, neighborTargets.prev)
                    }
                  />
                  <Button
                    variant="secondary"
                    size="xs"
                    iconOnly
                    leadingIcon={ChevronRight}
                    aria-label="下一目标"
                    disabled={!neighborTargets.next}
                    onClick={() =>
                      neighborTargets.next && handleOpenTarget(openTarget.runId, neighborTargets.next)
                    }
                  />
                </div>
              )}
            </>
          )}
        </div>

        {/* 中间：BoardUI 滑动胶囊四视图切换器 */}
        {openTarget && (
          <SegmentedControl
            aria-label="目标工作台视图"
            selectedKeys={[targetTab]}
            onSelectionChange={(keys) => {
              const first = Array.from(keys)[0];
              if (first) setTargetTab(String(first) as TargetTab);
            }}
          >
            {targetTabs.map((t) => {
              const Icon = t.icon;
              return (
                <SegmentedControlItem key={t.id} id={t.id} className="gap-1.5 py-0.5 text-body-2-medium">
                  <Icon className="size-3.5 shrink-0 opacity-75" />
                  <span>{t.label}</span>
                  {t.count !== undefined && (
                    <span className="font-mono-tabular text-[11px] text-text-tertiary">
                      {t.count}
                    </span>
                  )}
                </SegmentedControlItem>
              );
            })}
          </SegmentedControl>
        )}

        {/* 右侧：同步状态 + 快捷跳转 + 报告 + 刷新 + BoardUI 主题切换 */}
        <div className="flex items-center gap-1.5">
          <div
            className="hidden items-center gap-1.5 px-2 text-caption-1-medium text-text-secondary sm:flex"
            title={health?.runsDir ? `只读目录: ${health.runsDir}` : "只读伴生面板"}
          >
            <StatusDot color={sseLive ? "green" : "yellow"} halo={sseLive} />
            <span>{sseLive ? "已同步" : "离线"}</span>
          </div>

          <Button
            variant="secondary"
            size="small"
            leadingIcon={Search}
            onClick={() => setCmdOpen(true)}
            aria-label="快速跳转"
            className="gap-1.5"
          >
            <span className="hidden text-body-2-medium text-text-secondary md:inline">跳转</span>
            <Kbd className="ms-0.5 hidden md:inline-flex">⌘K</Kbd>
          </Button>

          <Button
            variant={runningJobsCount > 0 ? "primary" : "secondary"}
            size="small"
            leadingIcon={Play}
            onClick={() => setLauncherOpen(true)}
          >
            <span>{runningJobsCount > 0 ? `运行中 (${runningJobsCount})` : "启动任务"}</span>
          </Button>

          {openTarget ? (
            <Button
              variant="secondary"
              size="small"
              leadingIcon={FileText}
              onClick={() => setReportModalOpen(true)}
            >
              报告
            </Button>
          ) : (
            selectedRunId && (
              <ButtonLink
                variant="secondary"
                size="small"
                leadingIcon={Download}
                href={studioApi.reportDownloadUrl(selectedRunId)}
              >
                导出报告
              </ButtonLink>
            )
          )}

          <Button
            variant="secondary"
            size="small"
            iconOnly
            leadingIcon={RefreshCw}
            aria-label="刷新数据"
            onClick={handleRefresh}
          />

          <ThemeToggle appearance="segmented" size="small" />
        </div>
      </header>

      {/* 下方主体：BoardUI 功能侧边栏 + 右侧工作区 */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {sidebarOpen && (
          <aside className="flex w-[244px] shrink-0 flex-col border-r border-separator-border bg-background-primary-default">
            {/* 顶部：当前批次快速切换器 */}
            {(dashboard?.runs.length ?? 0) > 0 && (
              <div className="border-b border-separator-border p-2.5">
                <div className="mb-1 px-0.5 text-[10.5px] font-medium text-text-tertiary">
                  当前批次
                </div>
                <Select
                  aria-label="选择运行批次"
                  size="sm"
                  variant="compact"
                  selectedKey={selectedRunId}
                  onSelectionChange={(key) => {
                    if (key !== null) {
                      setSelectedRunId(String(key));
                      setOpenTarget(null);
                      setSidebarTargetFilter("");
                    }
                  }}
                  className="w-full"
                >
                  {(dashboard?.runs ?? []).map((r) => (
                    <SelectItem key={r.runId} id={r.runId} textValue={r.runId}>
                      <div className="flex w-full items-center justify-between gap-2">
                        <span className="flex min-w-0 items-center gap-1.5">
                          <StatusDot
                            color={
                              r.status === "running"
                                ? "green"
                                : r.scorePct >= 60
                                  ? "green"
                                  : "yellow"
                            }
                            halo={false}
                          />
                          <span className="font-mono-tabular truncate">{r.runId}</span>
                        </span>
                        <span className="font-mono-tabular shrink-0 text-[10.5px] text-text-tertiary">
                          {r.flagsCaptured}/{r.flagsTotal}
                        </span>
                      </div>
                    </SelectItem>
                  ))}
                </Select>
              </div>
            )}

            {/* 中间：功能导航 + 当前批次目标列表 */}
            <div className="flex-1 overflow-y-auto px-2 py-2.5">
              <div className="px-2 pb-1 text-[10.5px] font-semibold tracking-wider text-text-tertiary uppercase">
                工作区
              </div>
              <nav className="space-y-0.5">
                {workspaceNav.map((item) => {
                  const Icon = item.icon;
                  const active = !openTarget && nav === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        setOpenTarget(null);
                        setNav(item.id);
                      }}
                      className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-body-2-medium transition-colors ${
                        active
                          ? "bg-button-primary text-text-white shadow-nav-selected"
                          : "text-text-secondary hover:bg-background-secondary-default hover:text-text-primary"
                      }`}
                    >
                      <span className="flex items-center gap-2">
                        <Icon className="size-4 shrink-0" />
                        <span>{item.label}</span>
                      </span>
                      {item.count !== undefined && (
                        <Counter color={active ? "primary" : "neutral"}>{item.count}</Counter>
                      )}
                    </button>
                  );
                })}
              </nav>

              <div className="mt-4 px-2 pb-1 text-[10.5px] font-semibold tracking-wider text-text-tertiary uppercase">
                系统与策略
              </div>
              <nav className="space-y-0.5">
                {systemNav.map((item) => {
                  const Icon = item.icon;
                  const active = !openTarget && nav === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        setOpenTarget(null);
                        setNav(item.id);
                      }}
                      className={`flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-body-2-medium transition-colors ${
                        active
                          ? "bg-button-primary text-text-white shadow-nav-selected"
                          : "text-text-secondary hover:bg-background-secondary-default hover:text-text-primary"
                      }`}
                    >
                      <Icon className="size-4 shrink-0" />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </nav>

              {/* 当前批次目标快切列表 */}
              {runDetail && runDetail.targets.length > 0 && (
                <div className="mt-4 border-t border-separator-border pt-3">
                  <div className="flex items-center justify-between px-2 pb-1.5">
                    <span className="text-[10.5px] font-semibold tracking-wider text-text-tertiary uppercase">
                      批次目标
                    </span>
                    <Counter>{filteredSidebarTargets.length}</Counter>
                  </div>
                  {runDetail.targets.length > 12 && (
                    <div className="mb-1.5 px-1">
                      <input
                        value={sidebarTargetFilter}
                        onChange={(e) => setSidebarTargetFilter(e.target.value)}
                        placeholder="快速过滤目标..."
                        className="h-7 w-full rounded-md border border-separator-border bg-background-secondary-default px-2 text-caption-1-medium text-text-primary outline-none placeholder:text-text-tertiary focus:border-border-button-hover"
                      />
                    </div>
                  )}
                  <div className="space-y-0.5">
                    {filteredSidebarTargets.map((t) => {
                      const active =
                        openTarget?.runId === runDetail.runId && openTarget.code === t.unique_code;
                      const solved = t.accepted_flags >= t.flag_count && t.flag_count > 0;
                      const partial = !solved && t.accepted_flags > 0;
                      return (
                        <button
                          key={t.unique_code}
                          ref={active ? activeTargetBtnRef : undefined}
                          type="button"
                          onClick={() => handleOpenTarget(runDetail.runId, t.unique_code)}
                          className={`flex w-full cursor-pointer items-center justify-between gap-1.5 rounded-lg px-2.5 py-1 text-left text-body-2-medium transition-colors ${
                            active
                              ? "bg-background-tertiary-default font-semibold text-text-primary shadow-2xs"
                              : "text-text-secondary hover:bg-background-secondary-default hover:text-text-primary"
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            {solved ? (
                              <StatusDot color="green" halo={false} />
                            ) : partial ? (
                              <StatusDot color="yellow" halo={false} />
                            ) : (
                              <span className="size-1.5 shrink-0 rounded-full bg-border-button-hover" />
                            )}
                            <span className="font-mono-tabular truncate">{t.unique_code}</span>
                          </span>
                          <span className="font-mono-tabular shrink-0 text-caption-1-medium text-text-tertiary">
                            {t.accepted_flags}/{t.flag_count}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            <div className="border-t border-separator-border px-3 py-2 text-caption-1-medium text-text-tertiary">
              <div className="font-mono-tabular truncate" title={health?.runsDir}>
                RO · {health?.runsDir ?? "runs/"}
              </div>
            </div>
          </aside>
        )}

        {/* 右侧主视图 */}
        <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {error && (
            <div className="border-b border-separator-border bg-status-rose-background px-4 py-2 text-body-2-medium text-status-rose-text">
              {error}
            </div>
          )}

          {loading ? (
            <div className="flex flex-1 items-center justify-center gap-2.5 text-body-2-medium text-text-secondary">
              <Spinner size="sm" />
              <span>正在加载运行记录...</span>
            </div>
          ) : openTarget ? (
            targetLoading && !targetDetail ? (
              <div className="flex flex-1 items-center justify-center gap-2.5 text-body-2-medium text-text-secondary">
                <Spinner size="sm" />
                <span>正在加载 {openTarget.code}...</span>
              </div>
            ) : targetDetail ? (
              <TargetWorkbench
                detail={targetDetail}
                activeTab={targetTab}
                onSelectTab={setTargetTab}
                showReportModal={reportModalOpen}
                onCloseReportModal={() => setReportModalOpen(false)}
              />
            ) : null
          ) : nav === "home" && dashboard ? (
            <OverviewHomeView
              dashboard={dashboard}
              activeRun={runDetail}
              onOpenTarget={handleOpenTarget}
              onNavigate={(dest) => setNav(dest)}
            />
          ) : nav === "targets" && runDetail ? (
            <RunTableView
              run={runDetail}
              liveEvents={liveEvents}
              onOpenTarget={handleOpenTarget}
            />
          ) : nav === "triage" && selectedRunId ? (
            <TriageBoardView runId={selectedRunId} onOpenTarget={handleOpenTarget} />
          ) : nav === "findings" && dashboard ? (
            <FindingsBoardView
              findings={dashboard.recentFindings}
              selectedRunId={selectedRunId}
              onOpenTarget={handleOpenTarget}
            />
          ) : nav === "assets" ? (
            <AssetsBoardView data={globalAssets} onOpenTarget={handleOpenTarget} />
          ) : nav === "compare" && dashboard ? (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <div className="flex shrink-0 items-center justify-between border-b border-separator-border bg-background-primary-default px-6 py-2.5">
                <SegmentedControl
                  aria-label="运行对比模式"
                  selectedKeys={[compareMode]}
                  onSelectionChange={(keys) => {
                    const k = Array.from(keys)[0];
                    if (k === "history" || k === "diff") setCompareMode(k);
                  }}
                >
                  <SegmentedControlItem id="history" className="py-0.5 text-body-2-medium">
                    历史批次列表
                  </SegmentedControlItem>
                  <SegmentedControlItem id="diff" className="py-0.5 text-body-2-medium">
                    双批次 A/B Diff
                  </SegmentedControlItem>
                </SegmentedControl>
              </div>
              {compareMode === "history" ? (
                <RunsCompareView
                  runs={dashboard.runs}
                  selectedRunId={selectedRunId}
                  onSelectRun={(id) => {
                    setSelectedRunId(id);
                    setNav("targets");
                  }}
                />
              ) : (
                <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
                  <div className="mx-auto max-w-[1360px]">
                    <RunDiffPanel
                      runs={dashboard.runs}
                      defaultHeadRunId={selectedRunId}
                      onOpenTarget={handleOpenTarget}
                    />
                  </div>
                </div>
              )}
            </div>
          ) : nav === "models" ? (
            <ModelsConfigView dashboard={dashboard} systemConfig={systemConfig} />
          ) : nav === "skills" ? (
            <SkillsBoardView systemConfig={systemConfig} />
          ) : (
            <div className="flex flex-1 items-center justify-center text-body-2-medium text-text-secondary">
              未发现运行记录（检查 runs/ 目录）
            </div>
          )}
        </main>
      </div>

      {/* 外置隔离任务启动器 Drawer */}
      <LauncherDrawer
        isOpen={launcherOpen}
        onOpenChange={setLauncherOpen}
        runs={dashboard?.runs ?? []}
        onOpenRun={(rid) => {
          setSelectedRunId(rid);
          setOpenTarget(null);
          setNav("targets");
          void loadCore();
        }}
        onRunningCountChange={setRunningJobsCount}
      />

      {/* BoardUI 原生 ⌘K 命令面板 */}
      <CommandPalette
        isOpen={cmdOpen}
        onOpenChange={setCmdOpen}
        aria-label="快速跳转"
        placeholder="搜索目标编号、功能页面或运行批次..."
        emptyState="无匹配结果"
      >
        <CommandPaletteSection title="功能导航">
          {[...workspaceNav, ...systemNav].map((item) => (
            <CommandPaletteItem
              key={`nav:${item.id}`}
              id={`nav:${item.id}`}
              textValue={item.label}
              onAction={() => {
                setOpenTarget(null);
                setNav(item.id);
              }}
            >
              {item.label}
            </CommandPaletteItem>
          ))}
        </CommandPaletteSection>

        {runDetail && runDetail.targets.length > 0 && (
          <CommandPaletteSection title={`当前批次目标 (${runDetail.runId})`}>
            {runDetail.targets.map((t) => (
              <CommandPaletteItem
                key={`t:${runDetail.runId}:${t.unique_code}`}
                id={`t:${runDetail.runId}:${t.unique_code}`}
                textValue={`${t.unique_code} ${t.name} ${t.domain}`}
                description={`${DOMAIN_META[t.domain]?.label ?? t.domain} · ${t.accepted_flags}/${t.flag_count}`}
                onAction={() => handleOpenTarget(runDetail.runId, t.unique_code)}
              >
                <span className="font-mono-tabular">{t.unique_code}</span>
              </CommandPaletteItem>
            ))}
          </CommandPaletteSection>
        )}

        {dashboard && dashboard.runs.length > 0 && (
          <CommandPaletteSection title="运行批次">
            {dashboard.runs.map((r) => (
              <CommandPaletteItem
                key={`r:${r.runId}`}
                id={`r:${r.runId}`}
                textValue={r.runId}
                description={`${r.flagsCaptured}/${r.flagsTotal} (${r.scorePct}%)`}
                onAction={() => {
                  setSelectedRunId(r.runId);
                  setOpenTarget(null);
                  setNav("targets");
                }}
              >
                <span className="font-mono-tabular">{r.runId}</span>
              </CommandPaletteItem>
            ))}
          </CommandPaletteSection>
        )}
      </CommandPalette>
    </div>
  );
}

export default App;
