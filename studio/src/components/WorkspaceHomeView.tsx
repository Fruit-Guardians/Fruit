import { useState } from "react";
import {
  ArrowUp,
  ArrowUpRight,
  ClipboardCheck,
  FileText,
  FolderPlus,
  MessageSquare,
  PanelsTopLeft,
  Sparkles,
} from "lucide-react";
import type { ChatSessionSummary, RunOverview } from "../../shared/types";
import { fmtRelative } from "../api";

interface Props {
  sessions: ChatSessionSummary[];
  missions: RunOverview[];
  pending: number;
  onStart: (question: string, workspace: boolean) => void;
  onSession: (session: ChatSessionSummary) => void;
  onTask: (run: RunOverview) => void;
  onNew: () => void;
  onPending: () => void;
  onReports: () => void;
}

export function WorkspaceHomeView({
  sessions,
  missions,
  pending,
  onStart,
  onSession,
  onTask,
  onNew,
  onPending,
  onReports,
}: Props) {
  const [text, setText] = useState("");
  const [workspace, setWorkspace] = useState(false);
  const recent = [
    ...sessions
      .filter((s) => s.messageCount > 0)
      .map((s) => ({
        id: `chat:${s.id}`,
        title: s.title,
        icon: MessageSquare,
        time: s.updatedAt,
        kind: s.runId ? "任务讨论" : "对话",
        open: () => onSession(s),
      })),
    ...missions.map((r) => ({
      id: `task:${r.runId}`,
      title: r.title || r.runId,
      icon: PanelsTopLeft,
      time: Date.parse(r.updatedAt),
      kind: r.status === "running" ? "进行中" : "任务",
      open: () => onTask(r),
    })),
  ]
    .sort((a, b) => b.time - a.time)
    .slice(0, 6);
  const submit = () => {
    if (text.trim()) onStart(text.trim(), workspace);
  };
  return (
    <div className="flex-1 overflow-y-auto bg-background-primary-default">
      <div className="mx-auto max-w-[790px] px-5 pt-[clamp(40px,11vh,136px)] pb-12 md:px-10">
        <div className="flex items-center gap-3">
          <Sparkles className="text-accent-500" size={28} />
          <h1 className="text-[clamp(23px,3vw,32px)] font-semibold tracking-tight">今天想做点什么？</h1>
        </div>
        <div className="mt-6 rounded-[20px] border border-border-button-default p-3 shadow-card focus-within:border-accent-500">
          <textarea
            aria-label="向 Fruit 提问"
            className="w-full resize-none p-2 text-base outline-none"
            rows={3}
            maxLength={8000}
            placeholder="向 Fruit 提问，或讨论已有工作…"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
          />
          <div className="flex items-center justify-between gap-2">
            <label className="flex items-center gap-2 px-2 text-sm text-text-secondary">
              <input type="checkbox" checked={workspace} onChange={(e) => setWorkspace(e.target.checked)} />
              附上工作空间摘要
            </label>
            <button
              className="flex size-9 items-center justify-center rounded-full bg-button-primary text-white disabled:opacity-35"
              aria-label="发送"
              onClick={submit}
              disabled={!text.trim()}
            >
              <ArrowUp size={19} />
            </button>
          </div>
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          <button className="studio-action" onClick={onNew}>
            <FolderPlus size={16} />
            新建任务
          </button>
          <button className="studio-action" onClick={onPending}>
            <ClipboardCheck size={16} />
            待复核{pending ? ` · ${pending}` : ""}
          </button>
          <button className="studio-action" onClick={onReports}>
            <FileText size={16} />
            阅读报告
          </button>
        </div>
        <section className="mt-12">
          <h2 className="mb-3 text-sm font-medium text-text-secondary">继续工作</h2>
          {!recent.length && (
            <p className="rounded-xl border border-dashed border-separator-border p-6 text-sm text-text-secondary">
              从上方开始对话或新建任务，最近的工作会保留在这里。
            </p>
          )}
          {recent.map(({ id, title, time, kind, open, icon: Icon }) => (
            <button
              key={id}
              onClick={open}
              className="flex w-full items-center gap-3 border-t border-separator-border px-1 py-4 text-left text-sm hover:bg-background-secondary-default"
            >
              <Icon className="shrink-0 text-text-tertiary" size={17} />
              <span className="flex-1 truncate font-medium">{title}</span>
              <span className="text-xs text-text-tertiary">
                {kind} · {fmtRelative(time)}
              </span>
              <ArrowUpRight className="text-text-tertiary" size={15} />
            </button>
          ))}
        </section>
      </div>
    </div>
  );
}
