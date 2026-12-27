import { useState } from "react";
import { useTabState, useScrollMemory } from "../restore";
import {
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
import { Button } from "@/components/base/buttons/button";
import { Chip } from "@/components/base/badges/chip";
import { Counter } from "@/components/base/badges/counter";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "@/components/base/segmented-control/segmented-control";
import { QuestionBox } from "./QuestionBox";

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
  const [text, setText] = useTabState("home:draft", "");
  const [filter, setFilter] = useTabState("home:filter", "all");
  const scroll = useScrollMemory("home");
  const [workspace, setWorkspace] = useState(false);
  const recent = [
    ...sessions
      .filter((s) => s.messageCount > 0 && !s.archived)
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
    .filter((row) => filter === "all" || row.id.startsWith(filter + ":"))
    .sort((a, b) => b.time - a.time)
    .slice(0, 6);
  return (
    <div ref={scroll} className="workspace-welcome flex-1 overflow-y-auto bg-background-primary-default">
      <div className="mx-auto max-w-[830px] px-5 pt-[clamp(36px,10vh,124px)] pb-12 md:px-10">
        <div className="mb-7 flex flex-col items-center gap-4">
          <div className="fruit-emblem">
            <Sparkles size={27} strokeWidth={1.7} />
          </div>
          <h1 className="text-title-1-semibold tracking-tight text-text-primary">今天想做点什么？</h1>
        </div>
        <QuestionBox
          home
          text={text}
          setText={setText}
          workspace={workspace}
          setWorkspace={setWorkspace}
          send={() => onStart(text.trim(), workspace)}
        />
        <div className="mt-5 flex flex-wrap justify-center gap-2">
          <Button size="small" variant="secondary" leadingIcon={FolderPlus} onClick={onNew}>
            新建任务
          </Button>
          <Button size="small" variant="secondary" leadingIcon={ClipboardCheck} onClick={onPending}>
            待复核 {!!pending && <Counter>{pending}</Counter>}
          </Button>
          <Button size="small" variant="secondary" leadingIcon={FileText} onClick={onReports}>
            阅读报告
          </Button>
        </div>
        <section className="mt-12">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h2 className="text-body-semibold text-text-primary">继续工作</h2>
            <SegmentedControl
              aria-label="最近工作类型"
              selectedKeys={[filter]}
              onSelectionChange={(keys) => setFilter(String([...keys][0]))}
            >
              <SegmentedControlItem id="all">全部</SegmentedControlItem>
              <SegmentedControlItem id="chat">对话</SegmentedControlItem>
              <SegmentedControlItem id="task">任务</SegmentedControlItem>
            </SegmentedControl>
          </div>
          {!recent.length && (
            <p className="rounded-xl border border-dashed border-separator-border p-6 text-sm text-text-secondary">
              {filter === "task"
                ? "还没有日常任务。"
                : filter === "chat"
                  ? "还没有对话记录。"
                  : "从上方开始对话或新建任务，最近的工作会保留在这里。"}
            </p>
          )}
          {recent.map(({ id, title, time, kind, open, icon: Icon }) => (
            <button
              key={id}
              onClick={open}
              className="group flex w-full items-center gap-3 rounded-xl border border-transparent px-2 py-3 text-left hover:border-separator-border hover:bg-background-secondary-default"
            >
              <span className="grid size-8 shrink-0 place-items-center rounded-2lg border border-separator-border bg-background-primary-default text-text-secondary shadow-card group-hover:text-accent-500">
                <Icon size={16} />
              </span>
              <span className="flex-1 truncate text-body-medium">{title}</span>
              <Chip
                variant="caption"
                color={kind === "进行中" ? "lime" : kind === "任务" ? "purple" : "soft"}
              >
                {kind}
              </Chip>
              <span className="text-caption-1-regular text-text-tertiary">{fmtRelative(time)}</span>
              <ArrowUpRight className="text-text-tertiary group-hover:text-accent-500" size={15} />
            </button>
          ))}
        </section>
      </div>
    </div>
  );
}
