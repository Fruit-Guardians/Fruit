import type { AuditLogEntry, ChatSessionSummary } from "./types.js";

export const projectColors = ["blue", "violet", "teal", "amber", "rose", "slate"] as const;
export const projectIcons = ["folder", "layers", "book", "box", "compass", "code"] as const;
export interface ProjectInfo {
  name: string;
  description: string;
  color: (typeof projectColors)[number];
  icon: (typeof projectIcons)[number];
}
export interface Project extends ProjectInfo {
  id: string;
  archived: boolean;
  starred: boolean;
  createdAt: number;
  updatedAt: number;
  revision: number;
  runs: string[];
  chats: number;
  documents: number;
}
export interface ProjectDocument {
  id: string;
  title: string;
  body: string;
  updatedAt: number;
}
export interface ProjectDetails {
  project: Project;
  conversations: ChatSessionSummary[];
  documents: ProjectDocument[];
  activity: AuditLogEntry[];
}
export type ProjectChange =
  | { kind: "edit"; info: ProjectInfo }
  | { kind: "archive" | "star"; value: boolean }
  | { kind: "link" | "unlink"; type: "mission" | "chat"; id: string }
  | { kind: "conversation"; title: string }
  | { kind: "document"; id?: string; title: string; body: string }
  | { kind: "removeDocument"; id: string };
export const sections = {
  overview: "概览",
  tasks: "任务",
  findings: "发现",
  reports: "报告",
  documents: "资料",
  chats: "对话",
  activity: "活动",
};
export type ProjectSection = keyof typeof sections;
