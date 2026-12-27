import { useEffect, useState } from "react";
import { Archive, ArchiveRestore, Ellipsis, Pencil, Pin, PinOff, Plus, Star, Trash2 } from "lucide-react";
import { AlertDialog } from "@/components/base/modal/modal";
import { Button } from "@/components/base/buttons/button";
import {
  Dropdown,
  DropdownTrigger,
  DropdownPopover,
  DropdownItem,
  DropdownDivider,
} from "@/components/base/dropdown/dropdown";
import { SearchField } from "@/components/base/search-field/search-field";
import { SkeletonText } from "@/components/base/skeleton/skeleton";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "@/components/base/segmented-control/segmented-control";
import { toast } from "@/components/base/toast/toast";
import type { ChatSessionPatch, ChatSessionSummary } from "../../shared/types";
import { studioApi, fmtRelative } from "../api";
import { recall, stash, useTabState, useScrollMemory } from "../restore";
import type { ChatScope } from "./ChatWorkspaceView";

const pageSize = 30;
export function ConversationList({
  scope,
  id,
  select,
  refresh,
  onChange,
  version,
  pending,
}: {
  scope?: ChatScope;
  id?: string;
  select: (id?: string, replace?: boolean) => void;
  refresh: () => void;
  onChange: (patch: ChatSessionPatch) => void;
  version: number;
  pending: boolean;
}) {
  const slot = "history:" + JSON.stringify(scope ?? null);
  const [query, setQuery] = useTabState(slot + ":query", "");
  const [mode, setMode] = useTabState(slot + ":mode", "active");
  const [page, setPage] = useTabState(slot + ":page", 0);
  const [list, setList] = useState<ChatSessionSummary[]>([]);
  const [more, setMore] = useState(false);
  const [rename, setRename] = useState("");
  const [dialog, setDialog] = useState<{ item: ChatSessionSummary; action: "delete" | "rename" }>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  const scroll = useScrollMemory(`${slot}:${mode}:${page}`, !loading);
  useEffect(() => {
    let stale = false;
    setError("");
    // 快速搜索或更新收藏时保留原有列表，不让整列反复闪成加载骨架。
    const timer = setTimeout(
      () => {
        void studioApi
          .listChatSessions({
            ...scope,
            archived: mode === "archive",
            favorites: mode === "starred",
            query: query.trim(),
            limit: pageSize,
            offset: page * pageSize,
          })
          .then((data) => {
            if (stale) return;
            if (!data.sessions.length && page > 0) {
              setPage(0);
              return;
            }
            setList(data.sessions);
            setMore(data.hasMore);
          })
          .catch((e) => {
            if (!stale) setError(e.message);
          })
          .finally(() => {
            if (!stale) setLoading(false);
          });
      },
      query ? 180 : 0,
    );
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [page, query, mode, version, retry, scope?.runId, scope?.targetCode]);

  async function update(item: ChatSessionSummary, patch: ChatSessionPatch) {
    await studioApi.updateChatSession(item.id, patch);
    if (id === item.id) onChange(patch);
    refresh();
    toast.success(
      patch.title
        ? "已更新名称"
        : patch.archived !== undefined
          ? patch.archived
            ? "已归档，可从归档列表恢复"
            : "已恢复对话"
          : patch.pinned
            ? "已置顶"
            : "已取消置顶",
    );
  }
  async function confirm() {
    if (!dialog) return;
    const { item, action } = dialog;
    try {
      if (action === "rename") {
        if (!rename.trim()) throw new Error("请输入对话名称");
        await update(item, { title: rename.trim() });
      } else {
        await studioApi.deleteChatSession(item.id);
        if (item.runId && item.targetCode) {
          const slot = `last-discussion:${JSON.stringify([item.runId, item.targetCode])}`;
          if (recall(slot, "") === item.id) stash(slot, undefined);
        }
        stash("draft:" + item.id, undefined);
        stash("scroll:chat:" + item.id, undefined);
        refresh();
        if (id === item.id) select(undefined, true);
        toast.success("已删除对话");
      }
    } catch (e) {
      toast.error(String(e));
      throw e;
    }
  }
  return (
    <>
      <AlertDialog
        isOpen={!!dialog}
        onOpenChange={(open) => {
          if (!open) setDialog(undefined);
        }}
        title={dialog?.action === "delete" ? "删除这段对话？" : "重命名对话"}
        variant={dialog?.action === "delete" ? "danger" : "default"}
        description={
          dialog?.action === "delete"
            ? `「${dialog.item.title}」和收藏的消息将一并删除，无法恢复。`
            : undefined
        }
        confirmLabel={dialog?.action === "delete" ? "删除对话" : "保存"}
        cancelLabel="取消"
        pendingLabel="保存中"
        onConfirm={confirm}
      >
        {dialog?.action === "rename" && (
          <input
            autoFocus
            maxLength={120}
            className="w-full rounded-lg border border-separator-border bg-background-secondary-default p-2 text-text-primary"
            aria-label="对话名称"
            value={rename}
            onChange={(e) => setRename(e.target.value)}
          />
        )}
      </AlertDialog>
      <div className="flex items-center justify-between p-3 text-body-medium">
        {scope ? "任务会话" : "对话记录"}
        <Button size="xs" leadingIcon={Plus} variant="secondary" onClick={() => select()}>
          新建
        </Button>
      </div>
      <div className="space-y-3 px-3 pb-2">
        <SearchField
          size="small"
          placeholder="搜索标题或消息"
          aria-label="搜索标题或消息"
          value={query}
          clearLabel="清除搜索"
          onChange={(v) => {
            setQuery(v.slice(0, 200));
            setPage(0);
          }}
        />
        <SegmentedControl
          aria-label="对话分组"
          selectedKeys={[mode]}
          onSelectionChange={(keys) => {
            setMode(String([...keys][0]));
            setPage(0);
          }}
        >
          <SegmentedControlItem id="active">最近</SegmentedControlItem>
          <SegmentedControlItem id="starred">有收藏</SegmentedControlItem>
          <SegmentedControlItem id="archive">归档</SegmentedControlItem>
        </SegmentedControl>
      </div>
      <div ref={scroll} className="min-h-0 flex-1 overflow-auto px-2 pb-3" aria-busy={loading}>
        {loading ? (
          <SkeletonText lines={4} className="p-3" />
        ) : error ? (
          <div role="alert" className="p-3 text-sm">
            {error}
            <Button size="xs" onClick={() => setRetry((n) => n + 1)}>
              重试
            </Button>
          </div>
        ) : !list.length ? (
          <p className="px-3 py-8 text-center text-sm text-text-tertiary">
            {query
              ? "没有匹配的对话"
              : mode === "archive"
                ? "尚未归档对话"
                : mode === "starred"
                  ? "收藏一条消息后，对话会显示在这里"
                  : "还没有对话记录"}
          </p>
        ) : (
          list.map((s) => (
            <div
              key={s.id}
              className={`group my-1 flex items-center gap-1 rounded-xl px-2.5 py-2 hover:bg-background-secondary-default ${s.id === id ? "bg-background-tertiary-default" : ""}`}
            >
              <button
                className="min-w-0 flex-1 text-left"
                aria-current={s.id === id ? "page" : undefined}
                onClick={() => select(s.id)}
              >
                <span className="flex items-center gap-1 text-sm font-medium">
                  {s.pinned && <Pin className="shrink-0 text-accent-500" size={13} />}
                  <span className="truncate">{s.title}</span>
                </span>
                <span className="mt-1 flex items-center gap-1 truncate text-xs text-text-secondary">
                  {mode === "starred" && <Star size={12} />}
                  {s.runId ? "任务" : "独立"} · {s.messageCount} 条 · {fmtRelative(s.updatedAt)}
                </span>
              </button>
              <Dropdown>
                <DropdownTrigger
                  aria-label={`管理对话 ${s.title}`}
                  className="rounded-lg p-1.5 text-text-secondary hover:bg-background-primary-default focus-visible:ring-2"
                >
                  <Ellipsis size={16} />
                </DropdownTrigger>
                <DropdownPopover aria-label="对话操作" variant="compact" placement="bottom end">
                  <DropdownItem
                    onSelect={() => {
                      setRename(s.title);
                      setDialog({ item: s, action: "rename" });
                    }}
                  >
                    <Pencil size={15} />
                    重命名
                  </DropdownItem>
                  <DropdownItem
                    onSelect={() =>
                      void update(s, { pinned: !s.pinned }).catch((e) => toast.error(e.message))
                    }
                  >
                    {s.pinned ? <PinOff size={15} /> : <Pin size={15} />}
                    {s.pinned ? "取消置顶" : "置顶"}
                  </DropdownItem>
                  <DropdownItem
                    onSelect={() =>
                      void update(s, { archived: !s.archived }).catch((e) => toast.error(e.message))
                    }
                  >
                    {s.archived ? <ArchiveRestore size={15} /> : <Archive size={15} />}
                    {s.archived ? "恢复对话" : "归档"}
                  </DropdownItem>
                  {!(pending && s.id === id) && (
                    <>
                      <DropdownDivider />
                      <DropdownItem
                        className="text-status-rose-text"
                        onSelect={() => setDialog({ item: s, action: "delete" })}
                      >
                        <Trash2 size={15} />
                        删除对话
                      </DropdownItem>
                    </>
                  )}
                </DropdownPopover>
              </Dropdown>
            </div>
          ))
        )}
      </div>
      {(page > 0 || more) && (
        <div className="flex items-center justify-between border-t border-separator-border p-3 text-xs">
          <Button disabled={page === 0} size="xs" variant="secondary" onClick={() => setPage(page - 1)}>
            上一页
          </Button>
          {page + 1}
          <Button disabled={!more} size="xs" variant="secondary" onClick={() => setPage(page + 1)}>
            下一页
          </Button>
        </div>
      )}
    </>
  );
}
