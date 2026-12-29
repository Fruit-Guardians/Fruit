import { useEffect, useState } from "react";
import { ThemeToggle } from "@/components/application/theme/theme-toggle";
import { clearStudioAuthToken, fmtDateTime, fmtDuration, getStudioAuthToken, studioApi } from "../api";
import type {
  AuditLogEntry,
  RunDetail,
  StudioHealth,
  ChatSessionSummary,
  FindingReviewRecord,
} from "../../shared/types";
import type { Tab } from "../workspace";

const actions: Record<string, string> = {
  "chat.ask": "提问",
  "chat.ask_failed": "提问失败",
  "chat.update": "更新会话",
  "chat.favorite": "更新消息收藏",
  "chat.create": "创建对话",
  "chat.delete": "删除对话",
  "finding.review": "复核发现",
  "launcher.start": "启动进程",
  "launcher.stop": "停止进程",
  "project.create": "创建项目",
  "project.edit": "编辑项目",
  "project.archive": "调整归档状态",
  "project.link": "关联记录",
  "project.unlink": "解除关联",
  "project.star": "调整项目收藏",
  "project.conversation": "创建项目对话",
  "project.document": "保存资料",
  "project.removeDocument": "删除资料",
};

export function ManagementView({
  page,
  health,
  batch,
  onTarget,
  sessions,
  reviews,
}: {
  page: "agents" | "audit" | "settings";
  health: StudioHealth;
  batch?: RunDetail;
  onTarget: (id: string, code: string, tab?: Tab) => void;
  sessions: ChatSessionSummary[];
  reviews: Record<string, FindingReviewRecord>;
}) {
  const [logs, setLogs] = useState<AuditLogEntry[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (page === "audit")
      void studioApi
        .listAuditLogs()
        .then((r) => setLogs(r.entries))
        .catch((e) => setError(e.message));
  }, [page]);
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-5 md:p-8">
      <div className="mx-auto max-w-4xl space-y-5 text-sm">
        {page === "settings" && (
          <>
            <h1 className="text-2xl font-semibold">设置与数据</h1>
            <section className="panel-box space-y-4 p-5">
              <div className="flex items-center justify-between">
                界面主题
                <ThemeToggle appearance="segmented" />
              </div>
              <p>Studio 版本 · {health.version}</p>
              <p className="break-all">
                只读运行目录 · {health.runsDir} {health.runsDirExists ? "" : "（尚未创建）"}
              </p>
              {getStudioAuthToken() && (
                <button
                  className="studio-action"
                  onClick={() => {
                    clearStudioAuthToken();
                    location.replace(location.pathname);
                  }}
                >
                  清除本次访问令牌
                </button>
              )}
            </section>
            <section className="panel-box space-y-3 p-5">
              <h2 className="font-semibold">本地工作区数据</h2>
              <p>对话和人工复核保存在本机。导出文件包含私人记录，请妥善保管。</p>
              <button
                className="studio-action"
                onClick={async () => {
                  try {
                    const conversations = [];
                    for (const s of sessions) conversations.push(await studioApi.getChatSession(s.id));
                    const blob = new Blob([JSON.stringify({ conversations, reviews }, null, 2)], {
                      type: "application/json",
                    });
                    const a = document.createElement("a");
                    a.download = "fruit-workspace.json";
                    a.href = URL.createObjectURL(blob);
                    a.click();
                    URL.revokeObjectURL(a.href);
                  } catch (e) {
                    setError(String(e));
                  }
                }}
              >
                导出最近 {sessions.length} 个对话及 {Object.keys(reviews).length} 条复核记录
              </button>
            </section>
          </>
        )}
        {page === "audit" && (
          <>
            <h1 className="text-2xl font-semibold">操作审计</h1>
            <p className="text-text-secondary">最近 100 条工作空间操作</p>
            <div className="panel-box divide-y divide-separator-border">
              {logs?.map((log) => (
                <div key={log.id} className="flex flex-wrap items-center gap-3 p-4">
                  <span>{fmtDateTime(log.ts)}</span>
                  <strong>{actions[log.action] ?? log.action}</strong>
                  <span className="min-w-0 flex-1 truncate" title={log.resource}>
                    {log.resource}
                  </span>
                  <span className="text-text-secondary">{log.actor}</span>
                </div>
              ))}
              {!logs?.length && <p className="p-5">{logs ? "暂无操作记录" : "正在加载…"}</p>}
            </div>
          </>
        )}
        {page === "agents" && (
          <>
            <h1 className="text-2xl font-semibold">Agent 执行记录</h1>
            <p className="text-text-secondary">选择上方任务或批次，查看对应的执行历史和用量。</p>
            {batch?.activeLanes.map((l) => (
              <div key={l.workerId + l.targetCode} className="panel-box p-4">
                {l.workerId} · {l.targetCode} · {fmtDuration(l.elapsedSec)}
              </div>
            ))}
            <div className="panel-box divide-y divide-separator-border">
              {batch?.targets.map((t) => (
                <div key={t.unique_code} className="flex flex-wrap items-center gap-4 p-4">
                  <span className="min-w-0 flex-1 truncate">{t.name}</span>
                  <span>{fmtDuration(t.elapsed_sec)}</span>
                  <button
                    className="studio-link"
                    onClick={() => onTarget(batch.runId, t.unique_code, "trajectory")}
                  >
                    执行记录
                  </button>
                  <button
                    className="studio-link"
                    onClick={() => onTarget(batch.runId, t.unique_code, "telemetry")}
                  >
                    用量与性能
                  </button>
                </div>
              ))}
              {!batch?.targets.length && <p className="p-5">暂无执行记录</p>}
            </div>
          </>
        )}
        {error && <p role="alert">{error}</p>}
      </div>
    </div>
  );
}
