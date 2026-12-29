import { useRef, useState } from "react";
import {
  ArrowLeft,
  Ban,
  ChevronDown,
  CircleAlert,
  Clock3,
  FolderOpen,
  Globe,
  Loader2,
  Paperclip,
  Play,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import { Chip } from "@/components/base/badges/chip";
import { Button } from "@/components/base/buttons/button";
import { Input } from "@/components/base/input/input";
import { Select, SelectItem } from "@/components/base/select/select";
import type { LauncherEnvHints, LauncherJobSummary, UploadedAttachment } from "../../shared/types";
import { fmtBytes, studioApi } from "../api";
import {
  validateMission,
  type MissionDomain,
  type MissionFields,
  type MissionProfile,
} from "../missionForm";

const domainLabels: Record<MissionDomain, string> = {
  web: "Web 渗透",
  java_audit: "代码审计",
  binary_pwn: "二进制安全",
  intranet_pivot: "内网横向",
  cloud_k8s: "云原生 / K8s",
  waf_evasion: "WAF 绕过",
};

const profileLabels: Record<MissionProfile, string> = {
  balanced: "balanced（均衡推荐）",
  eco: "eco（快筛低开销）",
  max: "max（深度多波次）",
  debug: "debug（调试）",
};

const QUICK_GOALS = [
  {
    label: "全面 Web 渗透评估",
    text: "全面评估目标站点的安全风险，重点排查认证授权、越权、注入、敏感信息泄露与高危逻辑漏洞，输出带一手复现证据的报告。",
  },
  {
    label: "API 越权与逻辑排查",
    text: "梳理公开与鉴权 API 接口，重点测试 IDOR 越权、参数篡改、未授权访问与业务逻辑缺陷，附请求响应证据。",
  },
  {
    label: "源码白盒安全审计",
    text: "审计上传附件或代码目录中的认证鉴权、输入处理、命令/文件执行与反序列化路径，整理有代码行号佐证的风险清单。",
  },
];

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result ?? "");
      const comma = s.indexOf(",");
      resolve(comma >= 0 ? s.slice(comma + 1) : s);
    };
    reader.onerror = () => reject(new Error(`读取文件失败：${file.name}`));
    reader.readAsDataURL(file);
  });
}

/**
 * 极简单步新建任务页（对齐 ARTEX 交互范式）：
 * - 主区域只需填写「测试对象与背景（自动识别 URL + 支持直接上传附件）」与「任务目标（附快捷模板）」；
 * - 领域、时限、排除主机、本地只读代码目录与档位均提供合理默认值并收拢到「高级设置」；
 * - 点击「创建并启动」后立即跳入该任务的实时工作区，不再强弹终端日志黑框。
 */
export function MissionForm({
  fields,
  update,
  env,
  blocked,
  onJobs,
  onClose,
  onStarted,
}: {
  fields: MissionFields;
  update: (next: MissionFields) => void;
  env: LauncherEnvHints | null;
  blocked: boolean;
  onJobs: () => void;
  onClose: () => void;
  onStarted: (job: LauncherJobSummary) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [attachments, setAttachments] = useState<UploadedAttachment[]>([]);
  const [error, setError] = useState("");
  const [attempted, setAttempted] = useState(false);
  const [advanced, setAdvanced] = useState(
    Boolean(fields.repo.trim() || fields.denyHosts.trim() || fields.runId.trim()),
  );
  const root = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const validation = validateMission(fields, { hasAttachments: attachments.length > 0 });
  const { errors, budgetSec, resolvedTargets, inferredDomain, normalizedDenyHosts } = validation;
  const valid = Object.keys(errors).length === 0;
  const issues = attempted ? errors : {};
  const model = env?.llmModel || "使用 .env 默认模型";
  const durationLabel = errors.minutes ? "时限无效" : `${Math.floor(budgetSec / 60)} 分钟`;

  function change<K extends keyof MissionFields>(key: K, value: MissionFields[K]) {
    update({ ...fields, [key]: value });
  }

  async function handleFilePick(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) return;
    setUploading(true);
    setError("");
    try {
      let draftId = attachments[0]?.draftId;
      const added: UploadedAttachment[] = [];
      for (const file of Array.from(fileList)) {
        if (file.size > 8 * 1024 * 1024) {
          throw new Error(`文件「${file.name}」超过 8 MB 限制`);
        }
        const contentBase64 = await fileToBase64(file);
        const uploaded = await studioApi.uploadMissionFile({
          draftId,
          fileName: file.name,
          contentBase64,
        });
        draftId = uploaded.draftId;
        added.push(uploaded);
      }
      setAttachments((prev) => [...prev, ...added]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "上传附件失败");
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  async function submit() {
    setAttempted(true);
    if (!valid) {
      if (errors.repo || errors.denyHosts || errors.runId || errors.minutes) setAdvanced(true);
      requestAnimationFrame(() => {
        root.current
          ?.querySelector<HTMLElement>('textarea[aria-invalid="true"],input[aria-invalid="true"]')
          ?.focus();
      });
      return;
    }
    if (blocked || busy) return;
    setBusy(true);
    setError("");
    try {
      const job = await studioApi.startLauncherJob({
        action: "mission",
        profile: fields.profile,
        runId: fields.runId.trim() || undefined,
        description: fields.description.trim() || undefined,
        goal: fields.goal.trim() || undefined,
        target: resolvedTargets.length > 0 ? resolvedTargets.join(",") : undefined,
        repo: fields.repo.trim() || undefined,
        attachmentsDir: attachments[0]?.draftDir || undefined,
        domain: inferredDomain,
        denyHosts: normalizedDenyHosts || undefined,
        budgetSec,
      });
      onStarted(job);
    } catch (err) {
      setError(err instanceof Error ? err.message : "启动失败，请核对运行环境。");
    } finally {
      setBusy(false);
    }
  }

  const scopeSummaryParts: string[] = [];
  if (resolvedTargets.length > 0) {
    scopeSummaryParts.push(
      resolvedTargets.length === 1
        ? resolvedTargets[0]
        : `${resolvedTargets[0]} 等 ${resolvedTargets.length} 个目标`,
    );
  }
  if (attachments.length > 0) scopeSummaryParts.push(`${attachments.length} 个附件`);
  if (fields.repo.trim()) scopeSummaryParts.push(`目录 ${fields.repo.trim().split("/").pop() || fields.repo.trim()}`);
  const scopeSummary = scopeSummaryParts.join(" + ") || "尚未识别范围";

  return (
    <div className="mission-page min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-[820px] px-4 pb-8 pt-5 md:px-8 md:pt-8">
        <header className="mb-5 space-y-2">
          <button className="studio-link" onClick={onClose} disabled={busy}>
            <ArrowLeft size={15} />
            任务中心
          </button>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h1 className="text-title-1-semibold">新建任务</h1>
            <span className="text-xs text-text-secondary">
              模型：<strong className="font-medium text-text-primary">{model}</strong>
            </span>
          </div>
          <p className="text-sm text-text-secondary">
            填写测试对象与目标即可直接启动，系统会自动识别描述中的授权 URL；高级参数可按需展开。
          </p>
        </header>

        <div className="mission-body panel-box p-5 md:p-7">
          <div ref={root} className="space-y-6">
            {/* 1. 描述（测试对象与背景 + 自动识别 URL + 上传附件） */}
            <section className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="mission-description" className="text-body-semibold">
                  描述（测试对象与背景）
                </label>
                <span className="text-xs text-text-secondary">直接粘贴 URL 自动进入授权范围</span>
              </div>
              <textarea
                id="mission-description"
                rows={4}
                maxLength={1500}
                value={fields.description}
                aria-invalid={!!(issues.description || issues.target)}
                onChange={(e) => change("description", e.target.value)}
                className="mission-purpose"
                placeholder="例如：测试 https://example.com 这个站点，重点检查登录后台与 API 接口（也可点下方上传源码包/文档）"
              />

              {/* 实时识别到的授权目标预览 */}
              {resolvedTargets.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-separator-border bg-background-secondary-default px-3 py-2 text-xs">
                  <Globe size={14} className="shrink-0 text-accent-500" />
                  <span className="text-text-secondary">已识别授权目标：</span>
                  {resolvedTargets.map((t) => (
                    <Chip key={t} variant="caption" color="soft" className="font-mono-tabular py-0.5">
                      {t}
                    </Chip>
                  ))}
                </div>
              )}

              {/* 上传附件（对齐 ARTEX：文件安全落盘至 .studio/uploads，自动只读挂载给 Worker） */}
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => void handleFilePick(e.target.files)}
                />
                <Button
                  type="button"
                  variant="secondary"
                  size="small"
                  leadingIcon={uploading ? Loader2 : Paperclip}
                  disabled={uploading || busy}
                  onClick={() => fileInputRef.current?.click()}
                >
                  {uploading ? "上传中…" : "上传文件"}
                </Button>
                <span className="text-xs text-text-secondary">
                  可多选上传接口文档、源码文件或抓包资料（单文件 ≤ 8 MB，自动只读挂载）
                </span>
              </div>

              {attachments.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {attachments.map((att, idx) => (
                    <span
                      key={`${att.path}-${idx}`}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-separator-border bg-background-secondary-default px-2.5 py-1 text-xs text-text-primary"
                    >
                      <Paperclip size={12} className="text-text-tertiary" />
                      <span className="max-w-[200px] truncate">{att.name}</span>
                      <span className="text-text-tertiary">{fmtBytes(att.size)}</span>
                      <button
                        type="button"
                        aria-label={`移除 ${att.name}`}
                        className="text-text-tertiary hover:text-text-primary"
                        onClick={() => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
                      >
                        <X size={12} />
                      </button>
                    </span>
                  ))}
                </div>
              )}

              {(issues.description || issues.target) && (
                <p className="mission-hint" data-error="true">
                  {issues.description || issues.target}
                </p>
              )}
            </section>

            {/* 2. 目标（附快捷模板） */}
            <section className="space-y-2.5 border-t border-separator-border pt-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label htmlFor="mission-goal" className="text-body-semibold">
                  目标
                </label>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Sparkles size={13} className="text-text-tertiary" />
                  {QUICK_GOALS.map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      disabled={busy}
                      onClick={() => change("goal", preset.text)}
                      className="cursor-pointer rounded-full border border-separator-border bg-background-secondary-default px-2.5 py-0.5 text-xs text-text-secondary transition-colors hover:border-accent-500 hover:text-text-primary"
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>
              <textarea
                id="mission-goal"
                rows={3}
                maxLength={1500}
                value={fields.goal}
                aria-invalid={!!issues.goal}
                onChange={(e) => change("goal", e.target.value)}
                className="mission-purpose"
                placeholder="例如：发现并验证高危漏洞、评估认证授权与敏感接口风险，输出带证据的评估报告（留空将直接按上方描述执行）"
              />
            </section>

            {/* 3. 高级设置（默认折叠：默认领域/时限已自动设好，不打扰常规路径） */}
            <details
              open={advanced}
              onToggle={(e) => setAdvanced(e.currentTarget.open)}
              className="mission-extra border-t border-separator-border pt-3"
            >
              <summary className="flex cursor-pointer list-none items-center gap-2 rounded-xl py-2 text-sm font-medium">
                <SlidersHorizontal size={15} />
                高级设置
                <span className="min-w-0 flex-1 truncate text-right text-xs font-normal text-text-secondary">
                  {domainLabels[inferredDomain]} · {durationLabel} · {fields.profile} ·{" "}
                  {fields.runId.trim() || "自动编号"}
                </span>
                <ChevronDown size={14} />
              </summary>

              <div className="space-y-4 pb-2 pt-3">
                <div className="grid gap-4 sm:grid-cols-2">
                  <Input
                    label="授权网络地址（可选，补充或覆盖自动识别）"
                    value={fields.target}
                    onChange={(v) => change("target", v)}
                    leadingIcon={Globe}
                    placeholder="https://example.com, 10.0.0.5:8080"
                    isInvalid={!!issues.target}
                    errorMessage={issues.target}
                  />
                  <Input
                    label="禁止访问的主机（可选）"
                    leadingIcon={Ban}
                    placeholder="prod.internal, 10.0.0.2"
                    value={fields.denyHosts}
                    onChange={(v) => change("denyHosts", v)}
                    isInvalid={!!issues.denyHosts}
                    errorMessage={issues.denyHosts}
                  />
                </div>

                <Input
                  label="本地只读代码目录（可选，仅白盒审计源码时填写被测项目路径）"
                  value={fields.repo}
                  onChange={(v) => change("repo", v)}
                  leadingIcon={FolderOpen}
                  placeholder="黑盒测网站请留空；白盒审计时填写被测代码目录"
                  isInvalid={!!issues.repo}
                  errorMessage={issues.repo}
                />

                <div className="grid gap-4 sm:grid-cols-3">
                  <Select
                    label="评估领域"
                    className="w-full"
                    selectedKey={fields.domain ?? inferredDomain}
                    onSelectionChange={(key) => {
                      if (key) change("domain", String(key) as MissionDomain);
                    }}
                  >
                    {Object.entries(domainLabels).map(([key, label]) => (
                      <SelectItem key={key} id={key} textValue={label}>
                        {label}
                      </SelectItem>
                    ))}
                  </Select>

                  <Input
                    label="时间上限"
                    leadingIcon={Clock3}
                    trailingAddon={<span className="shrink-0 text-xs text-text-secondary">分钟</span>}
                    value={fields.minutes}
                    inputMode="numeric"
                    onChange={(v) => {
                      change("minutes", v);
                      if (fields.seconds !== "0") change("seconds", "0");
                    }}
                    isInvalid={!!issues.minutes}
                    errorMessage={issues.minutes}
                  />

                  <Select
                    label="运行档位"
                    className="w-full"
                    selectedKey={fields.profile}
                    onSelectionChange={(key) => {
                      if (key) change("profile", String(key) as MissionProfile);
                    }}
                  >
                    {Object.entries(profileLabels).map(([key, label]) => (
                      <SelectItem key={key} id={key} textValue={label}>
                        {label}
                      </SelectItem>
                    ))}
                  </Select>
                </div>

                <Input
                  label="自定义任务编号（可选）"
                  value={fields.runId}
                  maxLength={64}
                  placeholder="留空自动生成（如 mission-20261228-...）"
                  onChange={(v) => change("runId", v)}
                  isInvalid={!!issues.runId}
                  errorMessage={issues.runId}
                />
              </div>
            </details>

            {env && !env.hasLlmKey && (
              <div role="status" className="mission-notice">
                <CircleAlert size={17} />
                未检测到模型密钥，请检查根目录 `.env` 配置。请勿在任务说明中粘贴密钥。
              </div>
            )}
          </div>
        </div>

        {/* 底部固定操作栏：一行摘要 + 单击直达启动 */}
        <footer className="sticky bottom-0 mt-4 space-y-2.5 rounded-xl border border-separator-border bg-background-primary-default px-4 py-3 shadow-card">
          {error && (
            <p role="alert" className="max-h-24 overflow-auto break-words text-sm text-status-rose-text">
              {error}
            </p>
          )}
          {blocked && (
            <div className="flex items-center justify-between gap-2 text-sm text-text-secondary">
              <span>当前已有任务在运行，请先等待完成或停止后再启动新任务。</span>
              <button type="button" className="studio-link shrink-0" onClick={onJobs}>
                查看运行中进程
              </button>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-2 text-xs text-text-secondary">
              <ShieldCheck size={15} className="shrink-0 text-accent-500" />
              <span className="truncate" title={scopeSummary}>
                仅限已获授权目标 · 范围：{scopeSummary} · {domainLabels[inferredDomain]} · {durationLabel}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button variant="secondary" disabled={busy} onClick={onClose}>
                取消
              </Button>
              <Button
                leadingIcon={busy ? Loader2 : Play}
                disabled={busy || uploading || blocked}
                onClick={() => void submit()}
              >
                {busy ? "启动中…" : "创建并启动"}
              </Button>
            </div>
          </div>
        </footer>
      </div>
    </div>
  );
}
