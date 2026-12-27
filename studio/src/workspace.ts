import { useEffect, useState } from "react";
import { sections, type ProjectSection } from "../shared/projects";
import type { TargetTab } from "./components/TargetWorkbench";

export const pages = {
  home: "首页",
  projects: "项目",
  chat: "对话",
  tasks: "任务",
  findings: "发现与证据",
  assets: "资产",
  reports: "报告",
  models: "模型与档位",
  agents: "Agent 记录",
  skills: "Skills",
  audit: "操作审计",
  settings: "设置与数据",
  bench: "评测总览",
  targets: "批次明细",
  compare: "批次与回归",
  triage: "异常诊断",
  records: "评测记录",
};
export type Page = keyof typeof pages;
export const tabs = {
  overview: "总览",
  discussion: "会话",
  findings: "发现",
  report: "报告",
  trajectory: "执行记录",
  pinwhy: "知识图谱",
  assets: "资产",
  telemetry: "用量与性能",
} satisfies Record<TargetTab | "overview" | "discussion" | "findings" | "report", string>;
export type Tab = keyof typeof tabs;
export type Route = {
  nav: Page;
  run?: string;
  target?: string;
  tab?: Tab;
  session?: string;
  pending?: string;
  project?: string;
  section?: ProjectSection;
  document?: string;
};
export const benchPages: Page[] = ["bench", "targets", "compare", "triage", "records"];

// 历史链接使用 run + target。全局页面忽略旧版自动写入的批次，防止普通对话继承批次。
export function readRoute(search: string): Route {
  const sp = new URLSearchParams(search);
  const get = (key: string) => sp.get(key) || undefined;
  const target = get("run") ? get("target") : undefined;
  const requested = get("nav");
  const nav =
    requested && Object.hasOwn(pages, requested) ? (requested as Page) : target ? "targets" : "home";
  const tab = get("tab");
  const project = get("project");
  const section = get("section");
  return {
    nav,
    target,
    project,
    section: project && section && Object.hasOwn(sections, section) ? (section as ProjectSection) : undefined,
    document: project && section === "documents" ? get("document") : undefined,
    run:
      target || benchPages.includes(nav) || ["assets", "reports", "agents"].includes(nav)
        ? get("run")
        : undefined,
    tab: target && tab && Object.hasOwn(tabs, tab) ? (tab as Tab) : undefined,
    session: nav === "chat" || tab === "discussion" ? get("session") : undefined,
    pending: nav === "findings" ? get("pending") : undefined,
  };
}

export function useWorkspaceRoute() {
  const [route, setRoute] = useState(() => readRoute(location.search));
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const back = () => {
      setRoute(readRoute(location.search));
      setRevision((n) => n + 1);
    };
    window.addEventListener("popstate", back);
    return () => window.removeEventListener("popstate", back);
  }, []);
  const go = (next: Route, replace = false) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(next)) if (v && !(k === "nav" && v === "home")) params.set(k, v);
    const url = location.pathname + (params.size ? `?${params}` : "");
    if (url !== location.pathname + location.search) {
      if (replace) history.replaceState(null, "", url);
      else history.pushState(null, "", url);
    }
    setRevision((n) => n + 1);
    setRoute(next);
  };
  return { route, go, revision };
}
