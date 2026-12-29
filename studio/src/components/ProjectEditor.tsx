import { useEffect, useState, type ReactNode } from "react";
import {
  FolderOpen,
  Layers,
  BookOpen,
  Box,
  Compass,
  Code,
  Check,
  ChevronLeft,
  ChevronRight,
  FileUp,
  MessagesSquare,
  FolderKanban,
} from "lucide-react";
import { Modal, ModalHeader, ModalBody, ModalFooter } from "@/components/base/modal/modal";
import { Button } from "@/components/base/buttons/button";
import { Input } from "@/components/base/input/input";
import { SearchField } from "@/components/base/search-field/search-field";
import { SkeletonText } from "@/components/base/skeleton/skeleton";
import {
  projectIcons,
  projectColors,
  type ProjectChange,
  type ProjectInfo,
  type ProjectDocument,
  type ProjectDetails,
} from "../../shared/projects";
import type { RunOverview, ChatSessionSummary } from "../../shared/types";
import { studioApi } from "../api";
import { recall, stash } from "../restore";

const iconSet = {
  folder: FolderOpen,
  layers: Layers,
  book: BookOpen,
  box: Box,
  compass: Compass,
  code: Code,
};
const icons = {
  folder: "文件夹",
  layers: "图层",
  book: "书本",
  box: "方盒",
  compass: "指南针",
  code: "代码",
};
const colors = { blue: "蓝色", violet: "紫色", teal: "青色", amber: "琥珀", rose: "玫红", slate: "石板灰" };
export function ProjectIcon({ info }: { info: ProjectInfo }) {
  const Icon = iconSet[info.icon];
  return (
    <span className="project-icon" data-hue={info.color}>
      <Icon size={21} strokeWidth={1.85} />
    </span>
  );
}
export type Editor =
  | { type: "create" | "edit" | "conversation" | "mission" | "chat" }
  | { type: "document"; doc?: ProjectDocument };
const titles = {
  create: "新建项目",
  edit: "项目设置",
  conversation: "新建项目对话",
  mission: "关联任务",
  chat: "关联对话",
  document: "添加资料",
};
const initial: ProjectInfo = { name: "", description: "", color: "blue", icon: "folder" };

function LinkPicker({
  data,
  missions,
  kind,
  choose,
  busy,
}: {
  data: ProjectDetails;
  missions: RunOverview[];
  kind: "mission" | "chat";
  choose: (id: string) => void;
  busy: boolean;
}) {
  const [term, search] = useState("");
  const [page, move] = useState(0);
  const [sessions, setSessions] = useState<ChatSessionSummary[]>([]);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(kind === "chat");
  const [error, setError] = useState("");
  useEffect(() => {
    if (kind !== "chat") return;
    let live = true;
    setLoading(true);
    setError("");
    const timer = setTimeout(
      () =>
        void studioApi
          .listChatSessions({ query: term, limit: 20, offset: page * 20 })
          .then((res) => {
            if (live) {
              setSessions(res.sessions);
              setMore(res.hasMore);
            }
          })
          .catch((e) => {
            if (live) setError(e.message);
          })
          .finally(() => {
            if (live) setLoading(false);
          }),
      term ? 160 : 0,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [page, term, kind]);
  const Icon = kind === "chat" ? MessagesSquare : FolderKanban;
  const rows =
    kind === "mission"
      ? missions
          .filter((r) => `${r.title} ${r.runId}`.toLowerCase().includes(term.toLowerCase()))
          .map((r) => ({
            id: r.runId,
            title: r.title || r.runId,
            sub: r.runId,
            linked: data.project.runs.includes(r.runId),
          }))
      : sessions.map((s) => ({
          id: s.id,
          title: s.title,
          sub: `${s.messageCount} 条消息`,
          linked: data.conversations.some((c) => c.id === s.id),
        }));
  return (
    <div className="space-y-3">
      <SearchField
        aria-label="搜索可关联记录"
        placeholder={kind === "chat" ? "搜索对话标题或正文" : "搜索任务名称或编号"}
        value={term}
        onChange={(v) => {
          search(v);
          move(0);
        }}
        clearLabel="清除搜索"
      />
      {loading ? (
        <SkeletonText lines={4} />
      ) : error ? (
        <p role="alert">{error}</p>
      ) : (
        <div className="max-h-[45vh] overflow-y-auto">
          {!rows.length && (
            <p className="py-8 text-center text-text-secondary">
              {term
                ? "没有匹配的记录"
                : kind === "mission"
                  ? "还没有日常任务，评测记录单独保留。"
                  : "没有可关联的对话。"}
            </p>
          )}
          {rows.map((row) => (
            <button
              type="button"
              className="project-row"
              key={row.id}
              disabled={busy || row.linked}
              onClick={() => choose(row.id)}
            >
              <Icon size={18} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-text-primary">{row.title}</span>
                <span className="block truncate text-xs text-text-tertiary">{row.sub}</span>
              </span>
              {row.linked ? "已关联" : "关联"}
            </button>
          ))}
        </div>
      )}
      {(more || page > 0) && (
        <div className="flex items-center justify-between">
          <Button
            size="xs"
            variant="secondary"
            leadingIcon={ChevronLeft}
            disabled={!page}
            onClick={() => move(page - 1)}
          >
            上一页
          </Button>
          {page + 1}
          <Button
            size="xs"
            variant="secondary"
            trailingIcon={ChevronRight}
            disabled={!more}
            onClick={() => move(page + 1)}
          >
            下一页
          </Button>
        </div>
      )}
    </div>
  );
}

export function ProjectEditor({
  editor,
  data,
  missions,
  close,
  create,
  change,
}: {
  editor: Editor;
  data?: ProjectDetails;
  missions: RunOverview[];
  close: () => void;
  create: (info: ProjectInfo) => Promise<void>;
  change: (action: ProjectChange) => Promise<void>;
}) {
  const type = editor.type;
  const doc = editor.type === "document" ? editor.doc : undefined;
  const p = data?.project;
  const [info, setInfo] = useState<ProjectInfo>(
    p ? { name: p.name, color: p.color, icon: p.icon, description: p.description } : initial,
  );
  const draft = `project-doc:${p?.id}:${doc?.id ?? "new"}`;
  const [note, setNote] = useState(() =>
    recall(draft, { title: doc?.title ?? "", body: doc?.body ?? "", base: doc?.updatedAt }),
  );
  const stale = note.base !== doc?.updatedAt;
  useEffect(() => {
    if (type !== "document") return;
    const changed = note.title !== (doc?.title ?? "") || note.body !== (doc?.body ?? "");
    stash(draft, changed ? note : undefined);
  }, [note, type, draft, doc]);
  const [subject, setSubject] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const linking = type === "mission" || type === "chat";
  async function submit(linkId?: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (type === "create") await create(info);
      else if (type === "edit") await change({ kind: "edit", info });
      else if (type === "conversation") await change({ kind: "conversation", title: subject });
      else if (type === "document") {
        // 草稿跨刷新恢复时也要核对原文版本，过期内容只能另存，不覆盖其他页面的编辑。
        await change({
          kind: "document",
          id: stale ? undefined : doc?.id,
          title: note.title,
          body: note.body,
        });
        stash(draft, undefined);
      } else if (linkId) await change({ kind: "link", type, id: linkId });
      close();
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存失败");
    } finally {
      setBusy(false);
    }
  }
  let body: ReactNode;
  if (linking && data)
    body = (
      <LinkPicker data={data} kind={type} missions={missions} busy={busy} choose={(id) => void submit(id)} />
    );
  else if (type === "conversation")
    body = (
      <Input
        autoFocus
        label="对话标题"
        value={subject}
        onChange={setSubject}
        maxLength={120}
        placeholder="如：整理本周复核意见"
      />
    );
  else if (type === "document")
    body = (
      <>
        {stale && (
          <p role="alert" className="text-status-rose-text">
            原资料已更新，保存时会将本地草稿另存为新资料。
          </p>
        )}
        <Input
          autoFocus
          label="资料标题"
          maxLength={120}
          value={note.title}
          onChange={(title) => setNote((n) => ({ ...n, title }))}
        />
        <label className="block">
          内容
          <textarea
            className="project-textarea"
            rows={10}
            maxLength={60000}
            placeholder="撰写 Markdown 备注，或导入文本资料…"
            value={note.body}
            onChange={(e) => setNote({ ...note, body: e.target.value })}
          />
        </label>
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <label className="studio-action cursor-pointer focus-within:ring-2">
            <FileUp size={14} />
            导入 Markdown / TXT
            <input
              className="sr-only"
              type="file"
              accept=".md,.txt,.markdown"
              onChange={async (e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (!file) return;
                if (file.size > 240000 || !/\.(md|txt|markdown)$/i.test(file.name)) {
                  setError("请选择 240 KB 以内的 Markdown 或 TXT 文件。");
                  return;
                }
                try {
                  const body = await file.text();
                  if (!body.trim() || body.length > 60000 || body.includes("\u0000")) {
                    setError("仅支持非空文本，最多 60,000 字符。");
                    return;
                  }
                  if (note.body && !confirm("用导入的文字替换当前编辑内容？")) return;
                  setNote({ ...note, title: note.title || file.name.slice(0, 120), body });
                  setError("");
                } catch {
                  setError("无法读取此文件。");
                }
              }}
            />
          </label>
          <span>{note.body.length.toLocaleString()} / 60,000</span>
        </div>
      </>
    );
  else
    body = (
      <>
        <div className="flex items-end gap-3">
          <ProjectIcon info={info} />
          <div className="flex-1">
            <Input
              label="项目名称"
              autoFocus
              maxLength={80}
              value={info.name}
              placeholder="例如：用户中心"
              onChange={(name) => setInfo({ ...info, name })}
            />
          </div>
        </div>
        <label className="block">
          简介
          <textarea
            className="project-textarea"
            rows={3}
            maxLength={1200}
            value={info.description}
            placeholder="项目背景、工作范围或备注"
            onChange={(e) => setInfo({ ...info, description: e.target.value })}
          />
        </label>
        <fieldset>
          <legend className="mb-2">项目图标</legend>
          <div className="flex flex-wrap gap-2">
            {projectIcons.map((icon) => {
              const Icon = iconSet[icon];
              return (
                <button
                  key={icon}
                  className="project-choice"
                  aria-label={icons[icon]}
                  aria-pressed={info.icon === icon}
                  onClick={() => setInfo({ ...info, icon })}
                >
                  <Icon size={17} />
                </button>
              );
            })}
          </div>
        </fieldset>
        <fieldset>
          <legend className="mb-2">识别色</legend>
          <div className="flex flex-wrap gap-2">
            {projectColors.map((color) => (
              <button
                key={color}
                aria-label={colors[color]}
                data-hue={color}
                className="project-choice"
                aria-pressed={info.color === color}
                onClick={() => setInfo({ ...info, color })}
              >
                <span className="project-swatch">{color === info.color && <Check size={14} />}</span>
              </button>
            ))}
          </div>
        </fieldset>
      </>
    );
  const invalid =
    type === "document"
      ? !note.title.trim() || !note.body.trim()
      : type === "conversation"
        ? !subject.trim()
        : !info.name.trim();
  return (
    <Modal
      isOpen
      isDismissable={!busy}
      onOpenChange={(v) => {
        if (!v && !busy) close();
      }}
      size={type === "document" ? "lg" : "md"}
    >
      <ModalHeader
        closeLabel="关闭"
        showCloseButton={!busy}
        title={doc ? "编辑资料" : titles[type]}
        description={
          linking
            ? "只建立引用，原始记录与访问权限保持不变。"
            : type === "document"
              ? "仅保存在本机，不自动附加到对话。"
              : type === "conversation"
                ? "从空白对话开始，仅关联到当前项目。"
                : undefined
        }
      />
      <ModalBody className="space-y-4">
        {body}
        {error && (
          <p role="alert" className="text-status-rose-text">
            {error}
          </p>
        )}
      </ModalBody>
      {!linking && (
        <ModalFooter>
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => {
              if (type === "document") stash(draft, undefined);
              close();
            }}
          >
            {type === "document" ? "放弃草稿" : "取消"}
          </Button>
          <Button disabled={invalid || busy} onClick={() => void submit()}>
            {busy
              ? "保存中…"
              : type === "create"
                ? "创建项目"
                : type === "conversation"
                  ? "创建对话"
                  : "保存"}
          </Button>
        </ModalFooter>
      )}
    </Modal>
  );
}
