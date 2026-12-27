import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowDown, Bookmark, Copy, ExternalLink, MessageSquare, Quote, RotateCcw, Star } from "lucide-react";
import { AgentThinking } from "@/components/application/agent-thinking/agent-thinking";
import { Button } from "@/components/base/buttons/button";
import { Chip } from "@/components/base/badges/chip";
import { SkeletonText } from "@/components/base/skeleton/skeleton";
import { toast } from "@/components/base/toast/toast";
import { QuestionBox } from "./QuestionBox";
import type { ChatMessageRecord, ChatSessionDetail, ChatReply } from "../../shared/types";
import { fmtRelative, studioApi, StudioApiError } from "../api";
import { recall, stash, useScrollMemory } from "../restore";
import { Markdown } from "./DocumentView";
import { ConversationList } from "./ConversationList";

export type ChatScope = { runId: string; targetCode: string };
export type Question = { text: string; workspace: boolean };

// 正在等待的请求属于会话。跨页再打开时复用同一个 Promise，不重发问题。
const waiting = new Map<string, { question: Question; result: Promise<ChatReply> }>();

// 原始进程异常可能带有本机路径，界面只展示用户可以处理的原因。
function chatError(err: unknown) {
  if (err instanceof StudioApiError) {
    if (err.status === 401 || err.status === 403) return "无法访问这段对话，请检查工作空间凭据。";
    if (err.status === 404) return "找不到这段对话，请刷新会话列表。";
    if (/timed out|timeout/i.test(err.message)) return "等待回答超时，输入已保留。";
    if (/ERR_MODULE_NOT_FOUND|Failed to spawn/i.test(err.message))
      return "对话服务未能启动，请检查本地运行环境后重试。";
  }
  if (err instanceof TypeError) return "连接已中断，请检查网络和本地服务。";
  return "对话服务暂时不可用，请稍后重试。";
}

export function ChatWorkspaceView({
  scope,
  id,
  select,
  onTarget,
  initial,
  consume,
  refresh,
  version,
}: {
  scope?: ChatScope;
  id?: string;
  select: (id?: string, replace?: boolean) => void;
  onTarget: (runId: string, code: string) => void;
  initial?: Question & { send: boolean };
  consume: () => void;
  refresh: () => void;
  version: number;
}) {
  const slot = id ?? `new:${JSON.stringify(scope ?? null)}`;
  const draftKey = "draft:" + slot;
  const [detail, setDetail] = useState<ChatSessionDetail>();
  const [input, setInput] = useState(() => initial?.text ?? recall(draftKey, ""));
  const [workspace, setWorkspace] = useState(initial?.workspace ?? false);
  const [pending, setPending] = useState<Question | undefined>(() => waiting.get(slot)?.question);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(!!id);
  const [loadVersion, reload] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [savedOnly, setSavedOnly] = useState(false);
  const [away, setAway] = useState(false);
  const [bookmarking, setBookmarking] = useState("");
  const started = useRef(false);
  const active = useRef(true);
  const composing = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const scroll = useScrollMemory("chat:" + slot, !loading && !savedOnly, true);
  const linked = detail?.session.runId || scope?.runId;
  const canSend = !pending && !loading && (!id || detail?.session.id === id);
  const messages = detail?.messages ?? [];
  const saved = messages.filter((m) => m.favorite);

  function edit(text: string) {
    setInput(text);
    stash(draftKey, text);
  }
  useEffect(() => {
    active.current = true;
    let stale = false;
    const read = async () => {
      if (!id) return;
      setLoading(true);
      setError("");
      try {
        const d = await studioApi.getChatSession(id);
        if (stale) return;
        if (scope && (scope.runId !== d.session.runId || scope.targetCode !== d.session.targetCode))
          throw new Error("会话不属于当前任务");
        setDetail(d);
      } catch (e) {
        if (!stale) setError(chatError(e));
      } finally {
        if (!stale) setLoading(false);
      }
    };
    const request = waiting.get(slot);
    if (request) {
      void request.result.then(
        async (reply) => {
          if (!stale) {
            setPending(undefined);
            setInput("");
            if (!id) select(reply.session.id, true);
            else await read();
          }
        },
        async (e) => {
          if (stale) return;
          setPending(undefined);
          await read();
          if (!stale) {
            setInput(request.question.text);
            setError(chatError(e));
          }
        },
      );
    }
    void read();
    if (initial && !started.current) {
      started.current = true;
      consume();
      if (initial.send) void send();
      else stash(draftKey, initial.text);
    }
    return () => {
      stale = true;
      active.current = false;
    };
  }, [loadVersion]);

  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el || loading || savedOnly) return;
    if (!follow.current || !started.current) {
      follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 48;
      setAway(!follow.current);
    } else el.scrollTop = el.scrollHeight;
  }, [pending, loading, messages.length, savedOnly]);

  async function send() {
    const text = input.trim();
    if (!text || !canSend || waiting.has(slot)) return;
    const question = { text, workspace: !linked && workspace };
    started.current = true;
    follow.current = true;
    setAway(false);
    setSavedOnly(false);
    setError("");
    setPending(question);
    setInput("");
    const previousCount = messages.length;
    const result = (async () => {
      const sid = id ?? (await studioApi.createChatSession(scope ?? {})).id;
      try {
        return await studioApi.askInChatSession(sid, text, question.workspace);
      } catch (err) {
        // 连接断开时服务端可能已写入。只有核对原消息序列后才认领结果，绝不盲删已保存的会话。
        const stored = await studioApi.getChatSession(sid).catch(() => null);
        const userMessage = stored?.messages[previousCount];
        const assistantMessage = stored?.messages[previousCount + 1];
        if (
          stored &&
          userMessage?.role === "user" &&
          userMessage.content === text &&
          assistantMessage?.role === "assistant"
        ) {
          return { session: stored.session, userMessage, assistantMessage };
        }
        if (!id && stored?.messages.length === 0)
          await studioApi.deleteChatSession(sid).catch(() => undefined);
        throw err;
      }
    })();
    waiting.set(slot, { question, result });
    try {
      const reply = await result;
      if (recall(draftKey, "").trim() === text) stash(draftKey, undefined);
      if (initial?.send && recall("home:draft", "").trim() === text) stash("home:draft", undefined);
      refresh();
      if (!active.current) {
        toast.success("回答已保存在对话记录中");
        return;
      }
      if (!id) select(reply.session.id, true);
      else
        setDetail((prev) => ({
          session: reply.session,
          messages: [...(prev?.messages ?? []), reply.userMessage, reply.assistantMessage],
        }));
    } catch (e) {
      if (!active.current) {
        toast.error("发送失败，草稿已保留");
        return;
      }
      setError(chatError(e));
      edit(text);
    } finally {
      waiting.delete(slot);
      setPending(undefined);
    }
  }

  async function toggleFavorite(m: ChatMessageRecord) {
    setBookmarking(m.id);
    try {
      await studioApi.favoriteMessage(m.sessionId, m.id, !m.favorite);
      setDetail(
        (d) =>
          d && {
            ...d,
            messages: d.messages.map((row) => (row.id === m.id ? { ...row, favorite: !m.favorite } : row)),
          },
      );
      toast.success(m.favorite ? "已取消收藏" : "已收藏消息");
      refresh();
    } catch (e) {
      toast.error(String(e));
    } finally {
      setBookmarking("");
    }
  }
  function quote(m: ChatMessageRecord) {
    const selection = window.getSelection()?.toString().trim();
    const source = selection && m.content.includes(selection) ? selection : m.content;
    const next = `${input ? input + "\n\n" : ""}${source.replace(/^/gm, "> ")}\n\n`;
    if (next.length >= 8000) {
      toast.info("引用过长，请选中一段文字后引用");
      return;
    }
    edit(next);
    composing.current?.querySelector("textarea")?.focus();
  }
  return (
    <div className="relative flex min-h-0 flex-1 overflow-hidden bg-background-primary-default">
      {expanded && (
        <button
          aria-label="关闭对话记录"
          className="absolute inset-0 z-10 bg-black/20 md:hidden"
          onClick={() => setExpanded(false)}
        />
      )}
      <aside
        className={`${expanded ? "absolute inset-y-0 left-0 z-20 flex" : "hidden"} w-[265px] max-w-[90%] shrink-0 flex-col border-r border-separator-border bg-background-primary-default md:static md:flex`}
      >
        <ConversationList
          id={id}
          scope={scope}
          select={(next, replace) => {
            setExpanded(false);
            select(next, replace);
          }}
          version={version}
          refresh={refresh}
          pending={!!pending}
          onChange={(patch) => setDetail((d) => d && { ...d, session: { ...d.session, ...patch } })}
        />
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center gap-2 border-b border-separator-border px-3 py-2.5 text-xs text-text-secondary">
          <div className="md:hidden">
            <Button size="xs" variant="secondary" onClick={() => setExpanded(true)}>
              历史
            </Button>
          </div>
          <span className="mr-auto truncate text-sm font-medium text-text-primary">
            {detail?.session.title || "新对话"}
          </span>
          {detail?.session.archived && (
            <Chip color="soft" variant="caption">
              已归档
            </Chip>
          )}
          {detail?.session.runId && detail.session.targetCode && !scope && (
            <button
              className="studio-link"
              onClick={() => onTarget(detail.session.runId!, detail.session.targetCode!)}
            >
              关联任务
              <ExternalLink size={13} />
            </button>
          )}
          {(saved.length > 0 || savedOnly) && (
            <Button
              variant={savedOnly ? "primary" : "secondary"}
              size="xs"
              leadingIcon={Star}
              onClick={() => setSavedOnly((v) => !v)}
            >
              {savedOnly ? "全部消息" : `收藏 ${saved.length}`}
            </Button>
          )}
          <Chip variant="caption" color="soft">
            只读对话
          </Chip>
        </div>
        <div className="relative min-h-0 flex-1">
          <div
            ref={scroll}
            className="h-full overflow-y-auto overscroll-contain p-4 md:p-6"
            onScroll={(e) => {
              const el = e.currentTarget;
              follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 48;
              setAway(!follow.current);
            }}
          >
            <div className="mx-auto flex max-w-[760px] flex-col gap-5">
              {loading ? (
                <SkeletonText lines={5} />
              ) : (
                !messages.length &&
                !pending &&
                !error && (
                  <div className="my-12 text-center">
                    <MessageSquare className="mx-auto mb-4 text-accent-500" />
                    <h2 className="text-lg font-medium">{scope ? "讨论这项任务" : "开始新对话"}</h2>
                    <p className="mt-2 text-sm text-text-secondary">
                      {scope
                        ? "已关联当前任务的记录与报告摘要。"
                        : "默认只使用当前对话。需要回顾历史工作时，可附上工作空间摘要。"}
                    </p>
                  </div>
                )
              )}
              {savedOnly && !saved.length && <p className="text-sm text-text-secondary">暂无收藏消息</p>}
              {(savedOnly ? saved : messages).map((m) => (
                <article key={m.id} className="group flex min-w-0 flex-col">
                  {m.role === "user" ? (
                    <div className="user-bubble">{m.content}</div>
                  ) : (
                    <>
                      <div className="mb-2 text-xs font-medium text-text-secondary">
                        Fruit {m.model && `· ${m.model}`} · {fmtRelative(m.createdAt)}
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
                    </>
                  )}
                  <div
                    className={`mt-1 flex items-center gap-1 text-text-secondary ${m.role === "user" ? "self-end" : ""} ${m.favorite ? "" : "message-actions"}`}
                  >
                    <button
                      className="message-tool"
                      aria-label="复制消息"
                      title="复制原文"
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(m.content);
                          toast.success("已复制消息");
                        } catch {
                          toast.error("剪贴板不可用，请手动复制");
                        }
                      }}
                    >
                      <Copy size={15} />
                    </button>
                    <button
                      className="message-tool"
                      aria-label="引用消息"
                      title="引用消息"
                      disabled={!canSend}
                      onClick={() => quote(m)}
                    >
                      <Quote size={15} />
                    </button>
                    <button
                      className="message-tool"
                      aria-label={m.favorite ? "取消收藏" : "收藏消息"}
                      title={m.favorite ? "取消收藏" : "收藏消息"}
                      disabled={!!bookmarking}
                      aria-pressed={m.favorite}
                      onClick={() => void toggleFavorite(m)}
                    >
                      <Bookmark size={15} fill={m.favorite ? "currentColor" : "none"} />
                    </button>
                  </div>
                </article>
              ))}
              {pending && (
                <>
                  <div className="user-bubble">{pending.text}</div>
                  <AgentThinking variant="wave" label="正在整理回答" tone="accent" />
                </>
              )}
            </div>
          </div>
          {away && (
            <div className="absolute inset-x-0 bottom-2 flex justify-center pointer-events-none">
              <Button
                size="small"
                variant="secondary"
                className="pointer-events-auto"
                leadingIcon={ArrowDown}
                onClick={() => {
                  const el = scroll.current;
                  if (el) el.scrollTop = el.scrollHeight;
                }}
              >
                回到最新
              </Button>
            </div>
          )}
        </div>
        <div ref={composing} className="mx-auto w-full max-w-[792px] px-4 pb-5">
          {error && (
            <div
              role="alert"
              className="mb-2 flex items-center justify-between gap-3 rounded-xl bg-status-rose-background px-3 py-2 text-sm text-status-rose-text"
            >
              <span className="min-w-0">{error}</span>
              <Button
                className="shrink-0"
                disabled={!!detail && !input.trim()}
                size="small"
                variant="secondary"
                leadingIcon={RotateCcw}
                onClick={() => (id && !detail ? reload((n) => n + 1) : void send())}
              >
                重试
              </Button>
            </div>
          )}
          <QuestionBox
            text={input}
            setText={edit}
            workspace={workspace}
            setWorkspace={setWorkspace}
            send={send}
            disabled={!canSend}
            linked={!!linked}
          />
        </div>
      </div>
    </div>
  );
}
