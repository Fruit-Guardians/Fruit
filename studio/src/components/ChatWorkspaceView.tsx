import { useEffect, useRef, useState } from "react";
import { ArrowUp, ExternalLink, MessageSquare, Plus, Trash2 } from "lucide-react";
import type { ChatSessionDetail, ChatSessionSummary } from "../../shared/types";
import { fmtRelative, studioApi } from "../api";
import { Markdown } from "./DocumentView";

export type ChatScope = { runId: string; targetCode: string };
export type Question = { text: string; workspace: boolean };

// 同一个讨论页供独立会话和任务会话使用。任务范围由已有会话或任务 URL 决定。
export function ChatWorkspaceView({
  sessions,
  scope,
  id,
  select,
  onTarget,
  initial,
  consume,
  refresh,
}: {
  sessions: ChatSessionSummary[];
  scope?: ChatScope;
  id?: string;
  select: (id?: string, replace?: boolean) => void;
  onTarget: (runId: string, code: string) => void;
  initial?: Question & { send: boolean };
  consume: () => void;
  refresh: () => void;
}) {
  const [detail, setDetail] = useState<ChatSessionDetail>();
  const [input, setInput] = useState(initial?.text ?? "");
  const [workspace, setWorkspace] = useState(initial?.workspace ?? false);
  const [pending, setPending] = useState<Question>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(!!id);
  const [expanded, setExpanded] = useState(false);
  const started = useRef(false);
  const active = useRef(true);
  const created = useRef<string | undefined>(undefined);
  const bottom = useRef<HTMLDivElement>(null);
  const list = sessions.filter(
    (s) => !scope || (s.runId === scope.runId && s.targetCode === scope.targetCode),
  );
  const linked = detail?.session.runId || scope?.runId;
  const canSend = !pending && !loading && (!id || detail?.session.id === id);

  useEffect(() => {
    active.current = true;
    let ignore = false;
    if (id) {
      void studioApi
        .getChatSession(id)
        .then((d) => {
          if (ignore) return;
          if (scope && (scope.runId !== d.session.runId || scope.targetCode !== d.session.targetCode)) {
            throw new Error("会话不属于当前任务。");
          }
          setDetail(d);
        })
        .catch((e) => {
          if (!ignore) setError(e.message);
        })
        .finally(() => {
          if (!ignore) setLoading(false);
        });
    }
    if (initial && !started.current) {
      started.current = true;
      consume();
      if (initial.send) void send();
    }
    return () => {
      ignore = true;
      active.current = false;
    };
  }, []);

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end" });
  }, [pending, detail]);

  async function send() {
    const text = input.trim();
    if (!canSend || !text) return;
    const question = { text, workspace: !linked && workspace };
    setError("");
    setPending(question);
    setInput("");
    let newlyCreatedId: string | undefined;
    try {
      if (!id && !created.current) {
        newlyCreatedId = (await studioApi.createChatSession(scope ?? {})).id;
        created.current = newlyCreatedId;
      }
      const sid = id ?? created.current!;
      const reply = await studioApi.askInChatSession(sid, text, question.workspace);
      refresh();
      // 切换页面后不抢回焦点；答复始终归属原会话。
      if (!active.current) return;
      if (!id) select(sid, true);
      else
        setDetail({
          session: reply.session,
          messages: [...(detail?.messages ?? []), reply.userMessage, reply.assistantMessage],
        });
    } catch (e) {
      // 首问失败时回收刚刚新建的 0 消息空会话，避免 SQLite 残留孤立空记录
      if (newlyCreatedId) {
        created.current = undefined;
        void studioApi.deleteChatSession(newlyCreatedId).catch(() => undefined);
      }
      setError(e instanceof Error ? e.message : "发送失败");
      setInput(text);
    } finally {
      setPending(undefined);
    }
  }

  async function remove(s: ChatSessionSummary) {
    if (!confirm(`删除「${s.title}」和全部对话记录？`)) return;
    try {
      await studioApi.deleteChatSession(s.id);
      refresh();
      if (s.id === id) select(undefined, true);
    } catch (e) {
      setError(String(e));
    }
  }

  return (
    <div className="relative flex min-h-0 flex-1 overflow-hidden bg-background-primary-default">
      <aside
        className={`${expanded ? "absolute inset-y-0 left-0 z-10 flex" : "hidden"} w-60 shrink-0 flex-col border-r border-separator-border bg-background-primary-default md:static md:flex`}
      >
        <div className="flex items-center justify-between p-3 text-sm font-medium">
          {scope ? "任务会话" : "对话记录"}
          <button
            className="studio-link"
            onClick={() => {
              setExpanded(false);
              select();
            }}
          >
            <Plus size={14} />
            新建
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto px-2">
          {!list.length && <p className="p-3 text-sm text-text-tertiary">还没有对话记录</p>}
          {list.map((s) => (
            <div
              key={s.id}
              className={`group flex items-center rounded-lg p-2 hover:bg-background-secondary-default ${s.id === id ? "bg-background-tertiary-default" : ""}`}
            >
              <button
                className="min-w-0 flex-1 text-left"
                onClick={() => {
                  setExpanded(false);
                  select(s.id);
                }}
              >
                <span className="block truncate text-sm">{s.title}</span>
                <span className="mt-1 block truncate text-xs text-text-tertiary">
                  {s.targetCode || "独立对话"} · {fmtRelative(s.updatedAt)}
                </span>
              </button>
              <button
                aria-label="删除对话"
                className="p-1 text-text-tertiary opacity-50 hover:text-status-rose-text focus:opacity-100 group-hover:opacity-100"
                disabled={!!pending}
                onClick={() => void remove(s)}
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
        </div>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center gap-3 border-b border-separator-border px-4 py-3 text-xs text-text-secondary">
          <button className="studio-link md:hidden" onClick={() => setExpanded(!expanded)}>
            历史
          </button>
          <span className="mr-auto truncate text-sm font-medium text-text-primary">
            {detail?.session.title || "新对话"}
          </span>
          {detail?.session.runId && detail.session.targetCode && !scope && (
            <button
              className="studio-link"
              onClick={() => onTarget(detail.session.runId!, detail.session.targetCode!)}
            >
              关联任务
              <ExternalLink size={13} />
            </button>
          )}
          <span className="shrink-0">只读对话</span>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-4 md:p-7">
          <div className="mx-auto flex max-w-[760px] flex-col gap-6">
            {loading
              ? "正在加载…"
              : !detail?.messages.length &&
                !pending &&
                !error && (
                  <div className="my-16 text-center">
                    <MessageSquare className="mx-auto mb-4 text-accent-500" />
                    <h2 className="text-lg font-medium">{scope ? "讨论这项任务" : "开始新对话"}</h2>
                    <p className="mt-2 text-sm text-text-secondary">
                      {scope
                        ? "已关联当前任务的记录与报告摘要。"
                        : "默认只使用当前对话。需要回顾历史工作时，可附上工作空间摘要。"}
                    </p>
                  </div>
                )}
            {detail?.messages.map((m) =>
              m.role === "user" ? (
                <div key={m.id} className="user-bubble">
                  {m.content}
                </div>
              ) : (
                <div key={m.id} className="min-w-0">
                  <div className="mb-2 text-xs font-medium text-text-secondary">
                    Fruit · {m.model} · {fmtRelative(m.createdAt)}
                  </div>
                  <Markdown text={m.content} />
                  {!!m.citations.length && (
                    <details className="mt-3 text-xs text-text-secondary">
                      <summary className="cursor-pointer">本次参考资料 · {m.citations.length}</summary>
                      {m.citations.map((c, i) => (
                        <button
                          key={i}
                          className="studio-link mr-2 mt-2"
                          onClick={() => onTarget(c.runId, c.targetCode)}
                        >
                          {c.label}
                          <ExternalLink size={12} />
                        </button>
                      ))}
                    </details>
                  )}
                </div>
              ),
            )}
            {pending && (
              <>
                <div className="user-bubble">{pending.text}</div>
                <div role="status" className="animate-pulse text-sm text-text-secondary">
                  正在整理回答…
                </div>
              </>
            )}
            {error && (
              <div role="alert" className="text-sm text-status-rose-text">
                {error}
              </div>
            )}
            <div ref={bottom} />
          </div>
        </div>
        <div className="px-4 pb-4">
          <div className="mx-auto max-w-[760px] rounded-2xl border border-border-button-default p-3 shadow-card focus-within:border-accent-500">
            <textarea
              aria-label="对话输入"
              placeholder="输入消息，Shift + Enter 换行"
              rows={2}
              maxLength={8000}
              disabled={!canSend}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              className="w-full resize-none p-1 text-sm outline-none"
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            <div className="flex items-center justify-between text-xs text-text-secondary">
              {linked ? (
                "已关联任务资料"
              ) : (
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    disabled={!canSend}
                    checked={workspace}
                    onChange={(e) => setWorkspace(e.target.checked)}
                  />
                  附上工作空间摘要
                </label>
              )}
              <button
                aria-label="发送"
                className="rounded-full bg-button-primary p-2 text-white disabled:opacity-35"
                disabled={!canSend || !input.trim()}
                onClick={() => void send()}
              >
                <ArrowUp size={18} />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
