import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import {
  Archive,
  ArchiveRestore,
  ArrowUpRight,
  ChevronRight,
  Clock3,
  Ellipsis,
  FileText,
  FolderKanban,
  FolderPlus,
  Link2,
  MessageSquare,
  Pencil,
  Plus,
  Star,
  Trash2,
  Unlink,
  CheckCircle2,
} from "lucide-react";
import { Button } from "@/components/base/buttons/button";
import { Chip } from "@/components/base/badges/chip";
import { Breadcrumb, BreadcrumbItem } from "@/components/base/breadcrumb/breadcrumb";
import {
  Dropdown,
  DropdownTrigger,
  DropdownPopover,
  DropdownItem,
} from "@/components/base/dropdown/dropdown";
import { AlertDialog } from "@/components/base/modal/modal";
import { SearchField } from "@/components/base/search-field/search-field";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "@/components/base/segmented-control/segmented-control";
import { SkeletonText } from "@/components/base/skeleton/skeleton";
import { Tabs, TabList, Tab, TabPanel } from "@/components/base/tabs/tabs";
import { Select, SelectItem } from "@/components/base/select/select";
import { toast } from "@/components/base/toast/toast";
import {
  sections,
  type Project,
  type ProjectDetails,
  type ProjectSection,
  type ProjectChange,
} from "../../shared/projects";
import type { FindingReviewRecord, GlobalFindingItem, RunOverview } from "../../shared/types";
import { fmtDateTime, fmtRelative, studioApi } from "../api";
import { states, taskState } from "../missionStatus";
import { useScrollMemory, useTabState } from "../restore";
import type { Route } from "../workspace";
import { ProjectEditor, ProjectIcon, type Editor } from "./ProjectEditor";

const Markdown = lazy(() => import("./DocumentView").then((m) => ({ default: m.Markdown })));
interface Props {
  projects: Project[];
  missions: RunOverview[];
  findings: GlobalFindingItem[];
  reviews: Record<string, FindingReviewRecord>;
  route: Route;
  go: (next: Route) => void;
  version: number;
  refresh: (session: boolean) => void;
  reviewBoard: (project: Project) => ReactNode;
}

export function ProjectsView({
  projects,
  missions,
  findings,
  reviews,
  route,
  go,
  version,
  refresh,
  reviewBoard,
}: Props) {
  const { project: id, section = "overview" } = route;
  const [data, setData] = useState<ProjectDetails>();
  const [error, setError] = useState("");
  const [editor, edit] = useState<Editor>();
  const [confirm, setConfirm] = useState<{ title: string; description: string; action: ProjectChange }>();
  const [query, search] = useTabState("projects:q", "");
  const [filter, setFilter] = useTabState("projects:filter", "open");
  const [matches, setMatches] = useState<Set<string>>();
  const [reload, retry] = useState(0);
  const [busy, setBusy] = useState(false);
  const project = data?.project;
  const scroll = useScrollMemory(
    `project:${id ?? "index"}:${section}:${route.document ?? ""}`,
    id ? !!data : !query || !!matches,
  );
  useEffect(() => {
    let live = true;
    setError("");
    if (id)
      void studioApi
        .getProject(id)
        .then((result) => {
          if (live) setData(result);
        })
        .catch((e) => {
          if (live) setError(e.message);
        });
    else if (query.trim()) {
      const timer = setTimeout(
        () =>
          void studioApi
            .listProjects(query.trim())
            .then((rows) => {
              if (live) setMatches(new Set(rows.map((r) => r.id)));
            })
            .catch((e) => {
              if (live) setError(e.message);
            }),
        180,
      );
      return () => {
        live = false;
        clearTimeout(timer);
      };
    } else setMatches(undefined);
    return () => {
      live = false;
    };
  }, [id, version, reload, query]);

  const rows = missions.filter((m) => project?.runs.includes(m.runId));
  const reports = rows.filter((m) => m.hasReport);
  const items = findings.filter((f) => project?.runs.includes(f.runId));
  const pending = items.filter((f) => !reviews[f.id] || reviews[f.id].status === "pending").length;
  const doc = data?.documents.find((d) => d.id === route.document);
  const linkedChats = data?.conversations ?? [];
  const archived = !!project?.archived;
  const counts = {
    tasks: rows.length,
    reports: reports.length,
    findings: items.length,
    chats: linkedChats.length,
    documents: data?.documents.length,
  };
  function visit(next: ProjectSection, document?: string) {
    go({ nav: "projects", project: id, section: next, document });
  }
  function openChat(session: string) {
    go({ nav: "chat", project: id, section: "chats", session });
  }
  async function change(action: ProjectChange) {
    if (!project) throw new Error("请先选择项目");
    const result = await studioApi.changeProject(project.id, project.revision, action);
    setData(result);
    refresh(!!result.createdSession);
    if (result.createdSession) openChat(result.createdSession);
    else if (action.kind === "removeDocument") visit("documents");
    else if (action.kind === "document") visit("documents", action.id ?? result.documents[0]?.id);
    toast.success(
      action.kind === "unlink"
        ? "已解除关联，原记录仍保留"
        : action.kind === "link"
          ? "已关联到项目"
          : "项目已更新",
    );
  }
  async function quick(p: Project, action: ProjectChange) {
    setBusy(true);
    try {
      const next = await studioApi.changeProject(p.id, p.revision, action);
      if (p.id === id) setData(next);
      refresh(false);
    } catch (e) {
      toast.error(String(e));
    } finally {
      setBusy(false);
    }
  }
  function star(p: Project) {
    return (
      <button
        className="project-small"
        aria-label={p.starred ? "取消收藏项目" : "收藏项目"}
        aria-pressed={p.starred}
        disabled={busy}
        onClick={() => void quick(p, { kind: "star", value: !p.starred })}
      >
        <Star size={17} fill={p.starred ? "currentColor" : "none"} />
      </button>
    );
  }
  function unlink(type: "chat" | "mission", ref: string) {
    return archived ? null : (
      <button
        className="project-small"
        title="解除关联"
        aria-label="解除关联"
        onClick={() =>
          setConfirm({
            title: "解除关联？",
            description: "仅从本项目移除，保留原始记录及其他项目的关联。",
            action: { kind: "unlink", type, id: ref },
          })
        }
      >
        <Unlink size={15} />
      </button>
    );
  }
  function empty(message: string) {
    return (
      <div className="project-empty">
        <FolderKanban size={24} />
        <p>{message}</p>
      </div>
    );
  }
  const term = query.trim().toLowerCase();
  const shown = projects.filter(
    (p) =>
      (term
        ? matches?.has(p.id) ||
          missions.some((m) => p.runs.includes(m.runId) && m.title?.toLowerCase().includes(term))
        : true) && (filter === "archive" ? p.archived : !p.archived && (filter !== "star" || p.starred)),
  );
  const library = (
    <div ref={scroll} className="flex-1 overflow-y-auto p-4 md:p-8">
      <div className="mx-auto max-w-[1150px] space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-title-1-semibold">项目</h1>
            <p className="mt-1 text-sm text-text-secondary">把相关对话、任务和资料放在一起，随时回来继续。</p>
          </div>
          <Button leadingIcon={FolderPlus} onClick={() => edit({ type: "create" })}>
            新建项目
          </Button>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <SegmentedControl
            aria-label="项目筛选"
            selectedKeys={[filter]}
            onSelectionChange={(keys) => setFilter(String([...keys][0]))}
          >
            <SegmentedControlItem id="open">进行中</SegmentedControlItem>
            <SegmentedControlItem id="star">收藏</SegmentedControlItem>
            <SegmentedControlItem id="archive">已归档</SegmentedControlItem>
          </SegmentedControl>
          <SearchField
            size="small"
            className="w-full sm:w-72"
            aria-label="搜索项目"
            placeholder="搜索项目、资料、对话或任务"
            value={query}
            onChange={(q) => search(q.slice(0, 200))}
            clearLabel="清除搜索"
          />
        </div>
        {term && !matches ? (
          <SkeletonText lines={4} />
        ) : shown.length ? (
          <div className="grid gap-4 [grid-template-columns:repeat(auto-fill,minmax(min(100%,300px),1fr))]">
            {shown.map((p) => {
              const unresolved = findings.filter(
                (f) => p.runs.includes(f.runId) && (!reviews[f.id] || reviews[f.id].status === "pending"),
              ).length;
              return (
                <article key={p.id} data-hue={p.color} className="project-card">
                  <div className="flex items-center justify-between">
                    <ProjectIcon info={p} />
                    {p.archived ? (
                      <Chip color="soft" variant="caption">
                        已归档
                      </Chip>
                    ) : (
                      star(p)
                    )}
                  </div>
                  <button
                    className="project-open mt-4 block max-w-full text-left"
                    onClick={() => go({ nav: "projects", project: p.id })}
                  >
                    <span className="block truncate text-title-3-semibold">{p.name}</span>
                  </button>
                  <p className="mt-1 line-clamp-2 min-h-11 break-all text-sm leading-5 text-text-secondary">
                    {p.description || "还没有项目简介"}
                  </p>
                  <div className="my-4 flex flex-wrap gap-x-4 gap-y-1 text-xs text-text-secondary">
                    <span>{p.chats} 个对话</span>
                    <span>{p.runs.length} 项任务</span>
                    <span>{p.documents} 份资料</span>
                  </div>
                  <div className="flex items-center justify-between border-t border-separator-border pt-3 text-xs text-text-tertiary">
                    <span>更新于 {fmtRelative(p.updatedAt)}</span>
                    {unresolved ? (
                      <Chip color="yellow" variant="caption">
                        待复核 {unresolved}
                      </Chip>
                    ) : (
                      <ArrowUpRight size={15} />
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        ) : term || filter !== "open" ? (
          empty(
            term
              ? "当前分组内没有匹配的项目。"
              : filter === "star"
                ? "在项目卡片上点星标，方便快速访问。"
                : "暂无已归档项目。",
          )
        ) : (
          <section className="project-intro" data-hue="blue">
            <div className="project-folders" aria-hidden="true">
              {["violet", "teal", "blue"].map((color) => (
                <span key={color} data-hue={color}>
                  <FolderKanban size={36} />
                </span>
              ))}
            </div>
            <h2 className="text-title-2-semibold">为一项长期工作留个位置</h2>
            <p className="max-w-md text-sm leading-6 text-text-secondary">
              先取一个名字，关联已有任务和对话。报告和待复核事项会随任务一起出现。
            </p>
            <Button variant="secondary" leadingIcon={Plus} onClick={() => edit({ type: "create" })}>
              创建第一个项目
            </Button>
          </section>
        )}
      </div>
    </div>
  );

  function pane(d: ProjectDetails) {
    const p = d.project;
    const taskRow = (r: RunOverview, report = false) => (
      <div key={r.runId} className="flex items-center">
        <button
          className="project-row"
          onClick={() =>
            go({
              nav: report ? "reports" : "tasks",
              project: p.id,
              section,
              run: r.runId,
              target: r.targetCode,
              tab: report ? "report" : "overview",
            })
          }
        >
          {report ? <FileText size={17} /> : <FolderKanban size={17} />}
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium text-text-primary">{r.title || r.runId}</span>
            <span className="text-xs">{fmtDateTime(r.updatedAt)}</span>
          </span>
          <span className="shrink-0 text-xs">
            {report ? (
              "阅读报告"
            ) : (
              <Chip color={states[taskState(r)].chip} variant="caption">
                {states[taskState(r)].label}
              </Chip>
            )}
          </span>
          <ChevronRight size={14} />
        </button>
        {!report && section === "tasks" && unlink("mission", r.runId)}
      </div>
    );
    const docList = (
      <>
        {d.documents.map((note) => (
          <button key={note.id} className="project-row" onClick={() => visit("documents", note.id)}>
            <FileText size={16} />
            <span className="flex-1 truncate text-text-primary">{note.title}</span>
            <span className="text-xs">{fmtRelative(note.updatedAt)}</span>
          </button>
        ))}
      </>
    );
    const activity = d.activity.map((a) => {
      const ref = a.detail.id;
      const title =
        d.documents.find((n) => n.id === ref)?.title ||
        linkedChats.find((s) => s.id === ref)?.title ||
        rows.find((r) => r.runId === ref)?.title;
      const labels: Record<string, string> = {
        "project.create": "创建项目",
        "project.edit": "更新项目设置",
        "project.star": a.detail.value ? "收藏项目" : "取消收藏",
        "project.archive": a.detail.value ? "归档项目" : "恢复项目",
        "project.link": a.detail.type === "chat" ? "关联对话" : "关联任务",
        "project.unlink": a.detail.type === "chat" ? "解除对话关联" : "解除任务关联",
        "project.document": a.detail.edit ? "更新资料" : "添加资料",
        "project.removeDocument": "移除资料",
        "project.conversation": "新建对话",
      };
      return { key: `log:${a.id}`, label: labels[a.action], title, ts: a.ts };
    });
    for (const f of items)
      if (reviews[f.id])
        activity.push({ key: f.id, label: "最新复核", title: f.title, ts: reviews[f.id].updatedAt });
    for (const s of linkedChats)
      if (s.messageCount) activity.push({ key: s.id, label: "对话更新", title: s.title, ts: s.updatedAt });
    activity.sort((a, b) => b.ts - a.ts);
    const heading = (title: string, buttons?: ReactNode) => (
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <h2 className="mr-auto text-title-3-semibold">{title}</h2>
        {!archived && buttons}
      </div>
    );
    const addTask = (
      <Button size="small" leadingIcon={Link2} onClick={() => edit({ type: "mission" })}>
        关联任务
      </Button>
    );
    const addNote = (
      <Button size="small" variant="secondary" leadingIcon={Plus} onClick={() => edit({ type: "document" })}>
        添加资料
      </Button>
    );
    const addChat = (
      <Button
        variant="secondary"
        size="small"
        leadingIcon={Plus}
        onClick={() => edit({ type: "conversation" })}
      >
        新建项目对话
      </Button>
    );
    if (section === "tasks")
      return (
        <>
          {heading("关联任务", addTask)}
          {!p.runs.length && empty("关联已有任务后，可在这里查看任务进度和报告。")}
          {rows.map((r) => taskRow(r))}
          {p.runs
            .filter((key) => !rows.some((r) => r.runId === key))
            .map((key) => (
              <div key={key} className="flex items-center justify-between p-3 text-sm text-text-secondary">
                源任务已不可用 · {key}
                {unlink("mission", key)}
              </div>
            ))}
        </>
      );
    if (section === "reports")
      return (
        <>
          {heading("任务报告")}
          {reports.length ? reports.map((r) => taskRow(r, true)) : empty("关联任务尚无已生成的报告。")}
        </>
      );
    if (section === "chats")
      return (
        <>
          {heading(
            "项目对话",
            <>
              <Button
                variant="secondary"
                size="small"
                leadingIcon={Link2}
                onClick={() => edit({ type: "chat" })}
              >
                关联对话
              </Button>
              {addChat}
            </>,
          )}
          {linkedChats.length
            ? linkedChats.map((s) => (
                <div key={s.id} className="flex items-center">
                  <button className="project-row" onClick={() => openChat(s.id)}>
                    <MessageSquare size={17} />
                    <span className="min-w-0 flex-1 truncate text-text-primary">{s.title}</span>
                    {s.archived && "已归档"}
                    <span className="text-xs">
                      {s.messageCount} 条 · {fmtRelative(s.updatedAt)}
                    </span>
                  </button>
                  {unlink("chat", s.id)}
                </div>
              ))
            : empty("关联已有对话，或开始新的项目讨论。")}
        </>
      );
    if (section === "documents")
      return route.document ? (
        <>
          {heading(
            "项目资料",
            doc && (
              <>
                <Button
                  size="small"
                  variant="secondary"
                  leadingIcon={Pencil}
                  onClick={() => edit({ type: "document", doc })}
                >
                  编辑
                </Button>
                <Button
                  size="small"
                  variant="secondary"
                  iconOnly
                  leadingIcon={Trash2}
                  aria-label="删除资料"
                  onClick={() =>
                    setConfirm({
                      title: "删除这份资料？",
                      description: `「${doc.title}」将从本地项目中删除，此操作无法撤销。`,
                      action: { kind: "removeDocument", id: doc.id },
                    })
                  }
                />
              </>
            ),
          )}
          <button className="studio-link" onClick={() => visit("documents")}>
            返回资料列表
          </button>
          {doc ? (
            <article className="panel-box mt-4 p-5 md:p-8">
              <h1 className="mb-6 break-all text-title-2-semibold">{doc.title}</h1>
              <Suspense fallback={<SkeletonText lines={4} />}>
                <Markdown text={doc.body} />
              </Suspense>
            </article>
          ) : (
            empty("资料不存在或已被移除。")
          )}
        </>
      ) : (
        <>
          {heading("项目资料", addNote)}
          {d.documents.length ? docList : empty("写下项目备注，或从本机导入 Markdown、TXT 文本。")}
        </>
      );
    if (section === "activity")
      return (
        <>
          {heading("近期活动")}
          {activity.map((a) => (
            <div key={a.key} className="project-row">
              <Clock3 size={15} />
              <span className="text-text-primary">{a.label}</span>
              <span className="min-w-0 flex-1 truncate">{a.title}</span>
              <span className="text-xs">{fmtDateTime(a.ts)}</span>
            </div>
          ))}
        </>
      );
    return (
      <div className="space-y-5">
        <section className="panel-box p-5">
          {heading("最近任务", addTask)}
          {rows.length
            ? rows.slice(0, 5).map((r) => taskRow(r))
            : empty("关联已有任务后，相关发现和报告会一并显示。")}
          {rows.length > 5 && (
            <button className="studio-link mt-3" onClick={() => visit("tasks")}>
              全部 {rows.length} 项任务
              <ChevronRight size={14} />
            </button>
          )}
        </section>
        <div className="grid gap-4 lg:grid-cols-[1.25fr_1fr]">
          <section className="panel-box p-5">
            {heading("结果与复核")}
            <button
              className="project-row"
              onClick={() => go({ nav: "projects", project: p.id, section: "findings", pending: "1" })}
            >
              <CheckCircle2 size={17} />
              <span className="flex-1">待人工复核</span>
              <strong>{pending}</strong>
              <ChevronRight size={15} />
            </button>
            <button className="project-row" onClick={() => visit("reports")}>
              <FileText size={17} />
              <span className="flex-1">已生成报告</span>
              <strong>{reports.length}</strong>
              <ChevronRight size={15} />
            </button>
          </section>
          <section className="panel-box min-w-0 p-5">
            {heading("项目资料", addNote)}
            {d.documents.length ? (
              <div className="max-h-32 overflow-auto">{docList}</div>
            ) : (
              <p className="py-4 text-sm leading-6 text-text-tertiary">
                留一份项目说明、会议纪要或复核清单，方便下次继续。
              </p>
            )}
          </section>
        </div>
      </div>
    );
  }

  return (
    <>
      {editor && (
        <ProjectEditor
          editor={editor}
          missions={missions}
          data={data}
          close={() => edit(undefined)}
          change={change}
          create={async (info) => {
            const result = await studioApi.createProject(info);
            refresh(false);
            setFilter("open");
            search("");
            go({ nav: "projects", project: result.project.id });
            toast.success("已创建项目");
          }}
        />
      )}
      <AlertDialog
        isOpen={!!confirm}
        onOpenChange={(v) => {
          if (!v) setConfirm(undefined);
        }}
        title={confirm?.title ?? ""}
        description={confirm?.description}
        confirmLabel="确认"
        cancelLabel="取消"
        pendingLabel="处理中"
        onConfirm={async () => {
          if (confirm)
            try {
              await change(confirm.action);
            } catch (e) {
              toast.error(String(e));
              throw e;
            }
        }}
      />
      {error && (
        <div role="alert" className="p-4 text-sm">
          {error}{" "}
          <Button size="small" variant="secondary" onClick={() => retry((v) => v + 1)}>
            重试
          </Button>
        </div>
      )}
      {!id ? (
        library
      ) : !data || !project ? (
        !error && (
          <div className="p-8">
            <SkeletonText lines={5} />
          </div>
        )
      ) : (
        <Tabs
          selectedKey={section}
          onSelectionChange={(k) => visit(k as ProjectSection)}
          className="min-h-0 flex-1 gap-0 bg-background-primary-default"
        >
          <div className="project-header" data-hue={project.color}>
            <Breadcrumb aria-label="项目路径">
              <BreadcrumbItem onClick={() => go({ nav: "projects" })}>所有项目</BreadcrumbItem>
              <BreadcrumbItem current>{sections[section]}</BreadcrumbItem>
            </Breadcrumb>
            <div className="my-4 flex items-start gap-3">
              <ProjectIcon info={project} />
              <div className="min-w-0 flex-1">
                <h1 className="break-all text-title-2-semibold">{project.name}</h1>
                <p className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap break-words text-sm leading-6 text-text-secondary">
                  {project.description || `创建于 ${fmtDateTime(project.createdAt)}`}
                </p>
              </div>
              {archived ? (
                <Button
                  size="small"
                  variant="secondary"
                  leadingIcon={ArchiveRestore}
                  disabled={busy}
                  onClick={() => void quick(project, { kind: "archive", value: false })}
                >
                  恢复项目
                </Button>
              ) : (
                <>
                  {star(project)}
                  <Dropdown>
                    <DropdownTrigger aria-label="项目选项" className="project-small">
                      <Ellipsis size={19} />
                    </DropdownTrigger>
                    <DropdownPopover aria-label="项目选项" placement="bottom end">
                      <DropdownItem onSelect={() => edit({ type: "edit" })}>
                        <Pencil size={15} />
                        项目设置
                      </DropdownItem>
                      <DropdownItem
                        onSelect={() =>
                          setConfirm({
                            title: "归档项目？",
                            description: "项目会移入已归档分组，保留资料及全部关联。可随时恢复。",
                            action: { kind: "archive", value: true },
                          })
                        }
                      >
                        <Archive size={15} />
                        归档项目
                      </DropdownItem>
                    </DropdownPopover>
                  </Dropdown>
                </>
              )}
            </div>
            <div className="pb-3 sm:hidden">
              <Select
                aria-label="切换项目视图"
                variant="compact"
                size="sm"
                className="w-full"
                selectedKey={section}
                onSelectionChange={(key) => {
                  if (key) visit(key as ProjectSection);
                }}
              >
                {(Object.keys(sections) as ProjectSection[]).map((k) => (
                  <SelectItem key={k} id={k} textValue={sections[k]}>
                    {sections[k]}
                    {k in counts ? ` · ${counts[k as keyof typeof counts]}` : ""}
                  </SelectItem>
                ))}
              </Select>
            </div>
            <div className="hidden overflow-x-auto sm:block">
              <TabList aria-label="项目视图" className="min-w-max">
                {(Object.keys(sections) as ProjectSection[]).map((k) => (
                  <Tab id={k} key={k} count={k in counts ? counts[k as keyof typeof counts] : undefined}>
                    {sections[k]}
                  </Tab>
                ))}
              </TabList>
            </div>
          </div>
          <TabPanel id={section} className="flex min-h-0 flex-1 flex-col bg-background-secondary-default">
            {section === "findings" ? (
              reviewBoard(project)
            ) : (
              <div className="min-h-0 flex-1 overflow-auto" ref={scroll}>
                <div className="mx-auto max-w-5xl p-4 md:p-7">{pane(data)}</div>
              </div>
            )}
          </TabPanel>
        </Tabs>
      )}
    </>
  );
}
