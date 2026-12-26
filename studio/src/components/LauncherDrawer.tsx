import { useEffect, useRef, useState } from "react";
import { Check, Copy, ExternalLink, Play, Square, Stethoscope, Trash2 } from "lucide-react";
import { Chip } from "@/components/base/badges/chip";
import { StatusDot } from "@/components/base/badges/status-dot";
import { Button } from "@/components/base/buttons/button";
import {
  Drawer,
  DrawerBody,
  DrawerFooter,
  DrawerHeader,
} from "@/components/base/drawer/drawer";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "@/components/base/segmented-control/segmented-control";
import { Select, SelectItem } from "@/components/base/select/select";
import type {
  LauncherAction,
  LauncherEnvHints,
  LauncherJobDetail,
  LauncherJobSummary,
  RunOverview,
} from "../../shared/types";
import { fmtTime, studioApi } from "../api";

interface LauncherDrawerProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  runs: RunOverview[];
  onOpenRun: (runId: string) => void;
  onRunningCountChange?: (count: number) => void;
  developer: boolean;
  initialTab?: "new" | "jobs";
}

/**
 * 物理隔离外置任务启动器抽屉：
 * - 通过后端 `SubprocessLauncher` 独立拉起 Fruit CLI 子进程（`run` / `doctor` / `clean`），绝不侵入内核源码；
 * - 密钥字段仅内存注入子进程环境变量，绝不落盘、绝不回传，且实时终端输出自动脱敏。
 */
export function LauncherDrawer({
  isOpen,
  onOpenChange,
  runs,
  onOpenRun,
  onRunningCountChange,
  developer,
  initialTab = "new",
}: LauncherDrawerProps) {
  const [tab, setTab] = useState<"new" | "jobs">("new");
  const action: LauncherAction = developer ? "run" : "mission";
  const [profile, setProfile] = useState<"eco" | "balanced" | "max" | "debug">("balanced");
  const [runId, setRunId] = useState("");
  const [resumeRunId, setResumeRunId] = useState("");
  const [only, setOnly] = useState("");
  const [maxConcurrency, setMaxConcurrency] = useState("2");
  const [baseUrl, setBaseUrl] = useState("");
  const [token, setToken] = useState("");
  const [missionTarget, setMissionTarget] = useState("");
  const [missionRepo, setMissionRepo] = useState("");
  const [missionGoal, setMissionGoal] = useState("");
  const [missionDomain, setMissionDomain] = useState<
    "web" | "binary_pwn" | "java_audit" | "intranet_pivot" | "cloud_k8s" | "waf_evasion"
  >("web");
  const [missionDenyHosts, setMissionDenyHosts] = useState("");
  const [missionBudgetSec, setMissionBudgetSec] = useState("900");

  const [envHints, setEnvHints] = useState<LauncherEnvHints | null>(null);
  const [jobs, setJobs] = useState<LauncherJobSummary[]>([]);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [jobDetail, setJobDetail] = useState<LauncherJobDetail | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedLogs, setCopiedLogs] = useState(false);
  const logEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (isOpen) {
      setTab(initialTab);
      setError(null);
    }
  }, [isOpen, developer, initialTab]);

  const pollJobs = async () => {
    try {
      const res = await studioApi.getLauncherJobs();
      setJobs(res.jobs);
      setEnvHints(res.envHints);
      onRunningCountChange?.(res.jobs.filter((j) => j.status === "running").length);
      if (!selectedJobId && res.jobs[0]) setSelectedJobId(res.jobs[0].id);
    } catch {
      // Ignore transient poll errors
    }
  };

  useEffect(() => {
    void pollJobs();
    const timer = setInterval(() => void pollJobs(), isOpen ? 2000 : 8000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !selectedJobId) return;
    const loadDetail = () => {
      void studioApi
        .getLauncherJob(selectedJobId)
        .then(setJobDetail)
        .catch(() => undefined);
    };
    loadDetail();
    const timer = setInterval(loadDetail, 1500);
    return () => clearInterval(timer);
  }, [isOpen, selectedJobId]);

  useEffect(() => {
    if (jobDetail?.status === "running") {
      logEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [jobDetail?.logs.length, jobDetail?.status]);

  const handleLaunch = async (overrideAction?: LauncherAction) => {
    const act = overrideAction ?? action;
    setSubmitting(true);
    setError(null);
    try {
      const parsedConc = Number(maxConcurrency);
      const parsedBudget = Number(missionBudgetSec);
      const job = await studioApi.startLauncherJob({
        action: act,
        ...(act === "mission"
          ? {
              profile,
              runId: runId.trim() || undefined,
              target: missionTarget.trim() || undefined,
              repo: missionRepo.trim() || undefined,
              goal: missionGoal.trim() || undefined,
              domain: missionDomain,
              denyHosts: missionDenyHosts.trim() || undefined,
              budgetSec:
                Number.isInteger(parsedBudget) && parsedBudget >= 60 && parsedBudget <= 14400
                  ? parsedBudget
                  : undefined,
            }
          : act === "run"
            ? {
                profile,
                runId: !resumeRunId && runId.trim() ? runId.trim() : undefined,
                resumeRunId: resumeRunId || undefined,
                only: only.trim() || undefined,
                maxConcurrency:
                  Number.isInteger(parsedConc) && parsedConc >= 1 && parsedConc <= 8
                    ? parsedConc
                    : undefined,
                baseUrl: baseUrl.trim() || undefined,
                token: token.trim() || undefined,
              }
            : {}),
      });
      setToken(""); // 启动后立即清空内存中的表单令牌
      setSelectedJobId(job.id);
      setTab("jobs");
      await pollJobs();
    } catch (err) {
      setError(err instanceof Error ? err.message : "启动进程失败");
    } finally {
      setSubmitting(false);
    }
  };

  const handleStop = async (id: string) => {
    try {
      await studioApi.stopLauncherJob(id);
      await pollJobs();
      if (selectedJobId === id) {
        const d = await studioApi.getLauncherJob(id);
        setJobDetail(d);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "停止进程失败");
    }
  };

  const runningCount = jobs.filter((j) => j.status === "running").length;

  return (
    <Drawer
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      placement="end"
      size="lg"
      aria-label={developer ? "评测与运维" : "新建任务"}
    >
      <DrawerHeader
        title={developer ? "评测与运维" : "新建任务"}
        description={developer ? "环境检查、批量评测与进程记录" : "仅限已获授权的范围。关闭面板不会停止正在运行的任务。"}
      />

      <div className="flex items-center justify-between gap-2 border-b border-separator-border px-4 pb-3">
        <SegmentedControl
          aria-label="启动器标签"
          selectedKeys={[tab]}
          onSelectionChange={(keys) => {
            const k = Array.from(keys)[0];
            if (k === "new" || k === "jobs") setTab(k);
          }}
        >
          <SegmentedControlItem id="new" className="py-0.5 text-body-2-medium">
            {developer ? "评测与运维" : "任务信息"}
          </SegmentedControlItem>
          <SegmentedControlItem id="jobs" className="py-0.5 text-body-2-medium">
            任务进程 ({jobs.length})
          </SegmentedControlItem>
        </SegmentedControl>

        {envHints && (
          <div className="flex items-center gap-1.5 text-caption-1-medium">
            <Chip variant="caption" color={envHints.hasLlmKey ? "lime" : "rose"} className="py-0.5">
              LLM {envHints.hasLlmKey ? "就绪" : "缺密钥"}
            </Chip>
            {developer && <Chip
              variant="caption"
              color={envHints.hasBenchmarkToken ? "lime" : "yellow"}
              className="py-0.5"
            >
              评测凭据{envHints.hasBenchmarkToken ? "已配置" : "未配置"}
            </Chip>}
          </div>
        )}
      </div>

      <DrawerBody className="space-y-4">
        {error && (
          <div className="rounded-xl border border-separator-border bg-status-rose-background px-3.5 py-2 text-body-2-medium text-status-rose-text">
            {error}
          </div>
        )}

        {tab === "new" ? (
          <div className="space-y-4">
            {/* 快捷运维按钮：doctor 体检 & clean-orphans 清理 */}
            {developer && (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleLaunch("doctor")}
                className="flex cursor-pointer items-center justify-between rounded-xl border border-border-table bg-background-secondary-default px-3.5 py-2.5 text-left transition-colors hover:bg-background-primary-hover"
              >
                <div className="flex items-center gap-2.5">
                  <Stethoscope className="size-4 text-accent-500" />
                  <div>
                    <div className="text-body-2-semibold text-text-primary">起跑前 6 项体检</div>
                    <div className="font-mono-tabular text-caption-1-regular text-text-tertiary">
                      fruit doctor --plain
                    </div>
                  </div>
                </div>
                <Play className="size-3.5 text-text-tertiary" />
              </button>

              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleLaunch("clean")}
                className="flex cursor-pointer items-center justify-between rounded-xl border border-border-table bg-background-secondary-default px-3.5 py-2.5 text-left transition-colors hover:bg-background-primary-hover"
              >
                <div className="flex items-center gap-2.5">
                  <Trash2 className="size-4 text-status-yellow-text" />
                  <div>
                    <div className="text-body-2-semibold text-text-primary">清理平台孤儿容器</div>
                    <div className="font-mono-tabular text-caption-1-regular text-text-tertiary">
                      fruit clean --plain
                    </div>
                  </div>
                </div>
                <Play className="size-3.5 text-text-tertiary" />
              </button>
            </div>

            )}
            {/* 自主安全评估 / 批量评测表单 */}
            <div className="space-y-3 rounded-2xl border border-border-table bg-background-primary-default p-4 shadow-card">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-sm font-medium">{developer ? "批量评测" : "评估任务"}</span>
                <Chip variant="caption" color="soft" className="font-mono-tabular py-0.5">
                  {envHints?.llmModel ?? "读取 .env 默认模型"}
                </Chip>
              </div>

              {action === "mission" ? (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="sm:col-span-2">
                    <label className="mb-1 block text-caption-1-medium text-text-tertiary">
                      任务目标（必填）
                    </label>
                    <input
                      value={missionGoal}
                      onChange={(e) => setMissionGoal(e.target.value)}
                      placeholder="说明任务目标、限制与预期交付内容"
                      className="h-8 w-full rounded-lg border border-border-button-default bg-background-primary-default px-2.5 text-xs text-text-primary outline-none focus:border-accent-500"
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-caption-1-medium text-text-tertiary">
                      授权目标（网址或主机与端口）
                    </label>
                    <input
                      value={missionTarget}
                      onChange={(e) => setMissionTarget(e.target.value)}
                      placeholder="http://127.0.0.1:8080"
                      className="h-8 w-full rounded-lg border border-border-button-default bg-background-primary-default px-2.5 font-mono-tabular text-xs text-text-primary outline-none focus:border-accent-500"
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-caption-1-medium text-text-tertiary">
                      本地只读代码仓（可选）
                    </label>
                    <input
                      value={missionRepo}
                      onChange={(e) => setMissionRepo(e.target.value)}
                      placeholder="/path/to/repo"
                      className="h-8 w-full rounded-lg border border-border-button-default bg-background-primary-default px-2.5 font-mono-tabular text-xs text-text-primary outline-none focus:border-accent-500"
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-caption-1-medium text-text-tertiary">
                      评估领域
                    </label>
                    <Select
                      aria-label="选择评估领域"
                      size="sm"
                      variant="compact"
                      selectedKey={missionDomain}
                      onSelectionChange={(k) => k && setMissionDomain(String(k) as typeof missionDomain)}
                    >
                      <SelectItem id="web" textValue="web">web（Web 渗透）</SelectItem>
                      <SelectItem id="java_audit" textValue="java_audit">java_audit（代码审计）</SelectItem>
                      <SelectItem id="binary_pwn" textValue="binary_pwn">binary_pwn（二进制）</SelectItem>
                      <SelectItem id="intranet_pivot" textValue="intranet_pivot">intranet_pivot（内网横向）</SelectItem>
                      <SelectItem id="cloud_k8s" textValue="cloud_k8s">cloud_k8s（云原生）</SelectItem>
                      <SelectItem id="waf_evasion" textValue="waf_evasion">waf_evasion（WAF 绕过）</SelectItem>
                    </Select>
                  </div>

                  <div>
                    <label className="mb-1 block text-caption-1-medium text-text-tertiary">
                      时间上限（秒，60–14400）
                    </label>
                    <input
                      type="number"
                      min={60}
                      max={14400}
                      value={missionBudgetSec}
                      onChange={(e) => setMissionBudgetSec(e.target.value)}
                      className="h-8 w-full rounded-lg border border-border-button-default bg-background-primary-default px-2.5 font-mono-tabular text-xs text-text-primary outline-none focus:border-accent-500"
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-caption-1-medium text-text-tertiary">
                      禁止访问的主机（可选）
                    </label>
                    <input
                      value={missionDenyHosts}
                      onChange={(e) => setMissionDenyHosts(e.target.value)}
                      placeholder="prod.internal,10.0.0.2"
                      className="h-8 w-full rounded-lg border border-border-button-default bg-background-primary-default px-2.5 font-mono-tabular text-xs text-text-primary outline-none focus:border-accent-500"
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-caption-1-medium text-text-tertiary">
                      自定义任务编号（可选）
                    </label>
                    <input
                      value={runId}
                      onChange={(e) => setRunId(e.target.value)}
                      placeholder="如 audit-auth-service"
                      className="h-8 w-full rounded-lg border border-border-button-default bg-background-primary-default px-2.5 font-mono-tabular text-xs text-text-primary outline-none focus:border-accent-500"
                    />
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-caption-1-medium text-text-tertiary">
                    运行档位 (--profile)
                  </label>
                  <Select
                    aria-label="选择运行档位"
                    size="sm"
                    variant="compact"
                    selectedKey={profile}
                    onSelectionChange={(k) => k && setProfile(String(k) as typeof profile)}
                  >
                    <SelectItem id="balanced" textValue="balanced">
                      balanced（均衡推荐）
                    </SelectItem>
                    <SelectItem id="eco" textValue="eco">
                      eco（低预算快筛）
                    </SelectItem>
                    <SelectItem id="max" textValue="max">
                      max（高深度多波次）
                    </SelectItem>
                    <SelectItem id="debug" textValue="debug">
                      debug（调试）
                    </SelectItem>
                  </Select>
                </div>

                <div>
                  <label className="mb-1 block text-caption-1-medium text-text-tertiary">
                    并发槽位 (--max-concurrency, 1–8)
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={8}
                    value={maxConcurrency}
                    onChange={(e) => setMaxConcurrency(e.target.value)}
                    className="h-8 w-full rounded-lg border border-border-button-default bg-background-primary-default px-2.5 font-mono-tabular text-xs text-text-primary outline-none focus:border-accent-500"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-caption-1-medium text-text-tertiary">
                    自定义批次名 (--run-id，可选)
                  </label>
                  <input
                    value={runId}
                    disabled={Boolean(resumeRunId)}
                    onChange={(e) => setRunId(e.target.value)}
                    placeholder="如 tsecbench-v2-qwen"
                    className="h-8 w-full rounded-lg border border-border-button-default bg-background-primary-default px-2.5 font-mono-tabular text-xs text-text-primary outline-none disabled:opacity-50 focus:border-accent-500"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-caption-1-medium text-text-tertiary">
                    断点续跑已有批次 (--resume，可选)
                  </label>
                  <Select
                    aria-label="选择续跑批次"
                    size="sm"
                    variant="compact"
                    selectedKey={resumeRunId || "__none__"}
                    onSelectionChange={(k) => {
                      const val = String(k ?? "");
                      setResumeRunId(val === "__none__" ? "" : val);
                    }}
                  >
                    <SelectItem id="__none__" textValue="不续跑">
                      不续跑（新建批次）
                    </SelectItem>
                    {runs.slice(0, 12).map((r) => (
                      <SelectItem key={r.runId} id={r.runId} textValue={r.runId}>
                        {r.runId} ({r.flagsCaptured}/{r.flagsTotal})
                      </SelectItem>
                    ))}
                  </Select>
                </div>

                <div className="sm:col-span-2">
                  <label className="mb-1 block text-caption-1-medium text-text-tertiary">
                    限定目标编号 (--only，逗号分隔，可选)
                  </label>
                  <input
                    value={only}
                    onChange={(e) => setOnly(e.target.value)}
                    placeholder="如 b-02,c-03,a-18（留空运行全量题集）"
                    className="h-8 w-full rounded-lg border border-border-button-default bg-background-primary-default px-2.5 font-mono-tabular text-xs text-text-primary outline-none focus:border-accent-500"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-caption-1-medium text-text-tertiary">
                    平台地址 (--base-url，可选)
                  </label>
                  <input
                    value={baseUrl}
                    onChange={(e) => setBaseUrl(e.target.value)}
                    placeholder={envHints?.benchmarkBaseUrl || "https://tsecbench.zc.tencent.com"}
                    className="h-8 w-full rounded-lg border border-border-button-default bg-background-primary-default px-2.5 font-mono-tabular text-xs text-text-primary outline-none focus:border-accent-500"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-caption-1-medium text-text-tertiary">
                    BENCHMARK_TOKEN（可选，仅内存注入）
                  </label>
                  <input
                    type="password"
                    autoComplete="off"
                    value={token}
                    onChange={(e) => setToken(e.target.value)}
                    placeholder="留空自动沿用本地 .env"
                    className="h-8 w-full rounded-lg border border-border-button-default bg-background-primary-default px-2.5 font-mono-tabular text-xs text-text-primary outline-none focus:border-accent-500"
                  />
                </div>
                </div>
              )}

              <div className="flex items-center justify-between border-t border-separator-border pt-3">
                <span className="text-caption-1-regular text-text-tertiary">
                  可在任务进程中查看日志或停止任务。
                </span>
                <Button
                  variant="primary"
                  size="small"
                  leadingIcon={Play}
                  disabled={submitting || runningCount > 0}
                  onClick={() => {
                    const mode: LauncherAction = action === "run" ? "run" : "mission";
                    void handleLaunch(mode);
                  }}
                >
                  {runningCount > 0
                    ? "已有任务运行中"
                    : submitting
                      ? "启动中..."
                      : action === "run"
                        ? "启动批量评测"
                        : "启动自主评估"}
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            {jobs.length === 0 ? (
              <p className="py-12 text-center text-body-2-medium text-text-tertiary">
                本次会话尚无受管任务进程
              </p>
            ) : (
              <>
                <div className="space-y-1.5">
                  {jobs.map((j) => {
                    const active = j.id === selectedJobId;
                    return (
                      <div
                        key={j.id}
                        onClick={() => setSelectedJobId(j.id)}
                        className={`flex cursor-pointer items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs transition-colors ${
                          active
                            ? "border-accent-500 bg-background-secondary-default"
                            : "border-separator-border bg-background-primary-default hover:bg-background-primary-hover"
                        }`}
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <StatusDot
                            color={
                              j.status === "running"
                                ? "green"
                                : j.status === "exited"
                                  ? "indigo"
                                  : "yellow"
                            }
                            halo={j.status === "running"}
                          />
                          <div className="min-w-0">
                            <div className="font-mono-tabular truncate font-semibold text-text-primary">
                              {j.commandPreview}
                            </div>
                            <div className="font-mono-tabular text-[10.5px] text-text-tertiary">
                              PID {j.pid ?? "—"} · {fmtTime(j.startedAt)} · {j.status}
                            </div>
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          {j.runId && (
                            <Button
                              variant="secondary"
                              size="xs"
                              leadingIcon={ExternalLink}
                              onClick={(e) => {
                                e.stopPropagation();
                                onOpenRun(j.runId!);
                                onOpenChange(false);
                              }}
                            >
                              查看批次
                            </Button>
                          )}
                          {j.status === "running" && (
                            <Button
                              variant="danger"
                              size="xs"
                              leadingIcon={Square}
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleStop(j.id);
                              }}
                            >
                              停止
                            </Button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {jobDetail && (
                  <div className="overflow-hidden rounded-xl border border-separator-border bg-background-secondary-default">
                    <div className="flex items-center justify-between border-b border-separator-border bg-background-primary-default px-3 py-2 text-xs">
                      <span className="font-mono-tabular font-medium text-text-primary">
                        脱敏输出流 ({jobDetail.logs.length} 行)
                      </span>
                      <Button
                        variant="secondary"
                        size="xs"
                        leadingIcon={copiedLogs ? Check : Copy}
                        onClick={() => {
                          void navigator.clipboard.writeText(
                            jobDetail.logs.map((l) => l.text).join("\n"),
                          );
                          setCopiedLogs(true);
                          setTimeout(() => setCopiedLogs(false), 1400);
                        }}
                      >
                        {copiedLogs ? "已复制" : "复制日志"}
                      </Button>
                    </div>
                    <div className="font-mono-tabular max-h-80 overflow-auto p-3 text-[11px] leading-relaxed">
                      {jobDetail.logs.map((l, idx) => (
                        <div
                          key={idx}
                          className={
                            l.stream === "stderr"
                              ? "text-status-rose-text"
                              : l.stream === "system"
                                ? "text-accent-500"
                                : "text-text-secondary"
                          }
                        >
                          {l.text}
                        </div>
                      ))}
                      <div ref={logEndRef} />
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </DrawerBody>

      <DrawerFooter>
        <Button variant="secondary" size="small" onClick={() => onOpenChange(false)}>
          关闭
        </Button>
      </DrawerFooter>
    </Drawer>
  );
}
