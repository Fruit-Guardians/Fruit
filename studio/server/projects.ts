import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  projectColors,
  projectIcons,
  type Project,
  type ProjectInfo,
  type ProjectChange,
  type ProjectDetails,
} from "../shared/projects.js";
import type { WorkspaceDb } from "./workspace_db.js";

function text(value: unknown, max: number, optional = false) {
  if (typeof value !== "string" || value.length > max || (!optional && !value.trim()))
    throw new Error("Invalid project field");
  return value.trim();
}
function infoFields(info: ProjectInfo) {
  if (!info || !projectColors.includes(info.color) || !projectIcons.includes(info.icon))
    throw new Error("Invalid project style");
  return [text(info.name, 80), text(info.description, 1200, true), info.color, info.icon] as const;
}

/** 项目仅拥有本地资料与引用。运行记录保留外部 ID，会话删除时由外键解除关联。 */
export class Projects {
  constructor(
    private db: DatabaseSync,
    private workspace: WorkspaceDb,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS projects(
      id TEXT PRIMARY KEY,name TEXT NOT NULL,description TEXT NOT NULL,color TEXT NOT NULL,icon TEXT NOT NULL,
      archived INTEGER NOT NULL DEFAULT 0,starred INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 1,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS project_runs(
        project_id TEXT NOT NULL REFERENCES projects(id),run_id TEXT NOT NULL,PRIMARY KEY(project_id,run_id));
      CREATE TABLE IF NOT EXISTS project_chats(
        project_id TEXT NOT NULL REFERENCES projects(id),session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
        PRIMARY KEY(project_id,session_id));
      CREATE INDEX IF NOT EXISTS project_chat_session ON project_chats(session_id);
      CREATE TABLE IF NOT EXISTS project_documents(
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), title TEXT NOT NULL, body TEXT NOT NULL,updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS project_docs ON project_documents(project_id,updated_at DESC);
      CREATE INDEX IF NOT EXISTS project_activity ON audit_log(resource,id DESC);`);
  }

  list(query = "", id?: string): Project[] {
    const term = query.trim().toLowerCase();
    const where = id
      ? "WHERE p.id=?"
      : term
        ? `WHERE instr(lower(p.name||' '||p.description),?) OR
      EXISTS(SELECT 1 FROM project_documents d WHERE d.project_id=p.id AND instr(lower(d.title||' '||d.body),?)) OR
      EXISTS(SELECT 1 FROM project_chats c JOIN chat_sessions s ON c.session_id=s.id WHERE c.project_id=p.id AND instr(lower(s.title),?)) OR
      EXISTS(SELECT 1 FROM project_runs r WHERE r.project_id=p.id AND instr(lower(r.run_id),?))`
        : "";
    const rows = this.db
      .prepare(
        `SELECT p.*,
      (SELECT json_group_array(run_id) FROM project_runs WHERE project_id=p.id) AS runs,
      (SELECT count(*) FROM project_chats WHERE project_id=p.id) AS chats,
      (SELECT count(*) FROM project_documents WHERE project_id=p.id) AS documents
      FROM projects p ${where} ORDER BY archived,starred DESC,updated_at DESC,rowid DESC`,
      )
      .all(...(id ? [id] : term ? [term, term, term, term] : []));
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      description: String(r.description),
      color: r.color as Project["color"],
      icon: r.icon as Project["icon"],
      starred: Boolean(r.starred),
      archived: Boolean(r.archived),
      revision: Number(r.revision),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      runs: JSON.parse(String(r.runs)),
      chats: Number(r.chats),
      documents: Number(r.documents),
    }));
  }

  detail(id: string): ProjectDetails {
    const project = this.list("", id)[0];
    if (!project) throw new Error("Project not found");
    const documents = this.db
      .prepare(
        "SELECT id,title,body,updated_at FROM project_documents WHERE project_id=? ORDER BY updated_at DESC",
      )
      .all(id)
      .map((r) => ({
        id: String(r.id),
        title: String(r.title),
        body: String(r.body),
        updatedAt: Number(r.updated_at),
      }));
    const activity = this.db
      .prepare(
        "SELECT * FROM audit_log WHERE resource=? AND action LIKE 'project.%' ORDER BY id DESC LIMIT 100",
      )
      .all(id)
      .map((r) => ({
        id: Number(r.id),
        ts: Number(r.ts),
        actor: String(r.actor),
        action: String(r.action),
        resource: id,
        detail: JSON.parse(String(r.detail_json)),
      }));
    return {
      project,
      documents,
      activity,
      conversations: this.workspace.listChatSessions({ projectId: id, limit: -1 }),
    };
  }

  // 同一事务提交资料、版本和审计；避免另一标签页用旧表单静默覆盖新版本。
  private transaction<T>(fn: () => T) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
  create(info: ProjectInfo) {
    const id = randomUUID(),
      now = Date.now();
    return this.transaction(() => {
      this.db
        .prepare(
          "INSERT INTO projects(id,name,description,color,icon,created_at,updated_at) VALUES(?,?,?,?,?,?,?)",
        )
        .run(id, ...infoFields(info), now, now);
      this.workspace.recordAudit({ action: "project.create", resource: id });
      return this.detail(id);
    });
  }
  change(id: string, revision: number, action: ProjectChange) {
    if (!action || !Number.isSafeInteger(revision)) throw new Error("Invalid project change");
    return this.transaction(() => {
      const current = this.db.prepare("SELECT revision,archived FROM projects WHERE id=?").get(id);
      if (!current) throw new Error("Project not found");
      if (current.revision !== revision) throw new ProjectConflict("项目已有更新，请刷新后再试。");
      if (current.archived && action.kind !== "archive") throw new ProjectConflict("请先恢复已归档的项目。");
      const now = Date.now();
      let detail: Record<string, unknown> = {};
      let createdSession: string | undefined;
      switch (action.kind) {
        case "edit":
          this.db
            .prepare("UPDATE projects SET name=?,description=?,color=?,icon=? WHERE id=?")
            .run(...infoFields(action.info), id);
          break;
        case "archive":
        case "star": {
          if (typeof action.value !== "boolean") throw new Error("Invalid project state");
          this.db
            .prepare(`UPDATE projects SET ${action.kind === "star" ? "starred" : "archived"}=? WHERE id=?`)
            .run(Number(action.value), id);
          detail = { value: action.value };
          break;
        }
        case "conversation": {
          const session = this.workspace.createChatSession({ title: text(action.title, 120) });
          this.db.prepare("INSERT INTO project_chats VALUES(?,?)").run(id, session.id);
          createdSession = session.id;
          detail = { id: session.id };
          break;
        }
        case "link":
        case "unlink": {
          const ref = text(action.id, 256);
          if (action.type !== "mission" && action.type !== "chat") throw new Error("Invalid reference type");
          const [table, col] =
            action.type === "chat" ? ["project_chats", "session_id"] : ["project_runs", "run_id"];
          if (
            action.kind === "link" &&
            action.type === "chat" &&
            !this.db.prepare("SELECT 1 FROM chat_sessions WHERE id=?").get(ref)
          )
            throw new Error("Conversation not found");
          const sql =
            action.kind === "link"
              ? `INSERT OR IGNORE INTO ${table} VALUES(?,?)`
              : `DELETE FROM ${table} WHERE project_id=? AND ${col}=?`;
          if (!this.db.prepare(sql).run(id, ref).changes)
            throw new ProjectConflict("关联已更新，请刷新后再试。");
          detail = { type: action.type, id: ref };
          break;
        }
        case "document": {
          const title = text(action.title, 120);
          text(action.body, 60000);
          const docId = action.id === undefined ? randomUUID() : text(action.id, 64);
          if (action.id === undefined)
            this.db
              .prepare("INSERT INTO project_documents VALUES(?,?,?,?,?)")
              .run(docId, id, title, action.body, now);
          else if (
            !this.db
              .prepare("UPDATE project_documents SET title=?,body=?,updated_at=? WHERE id=? AND project_id=?")
              .run(title, action.body, now, docId, id).changes
          )
            throw new Error("Document not found");
          detail = { id: docId, edit: action.id !== undefined };
          break;
        }
        case "removeDocument": {
          const docId = text(action.id, 64);
          if (
            !this.db.prepare("DELETE FROM project_documents WHERE id=? AND project_id=?").run(docId, id)
              .changes
          )
            throw new Error("Document not found");
          detail = { id: docId };
          break;
        }
        default:
          throw new Error("Invalid project change");
      }
      this.db.prepare("UPDATE projects SET revision=revision+1, updated_at=? WHERE id=?").run(now, id);
      this.workspace.recordAudit({ action: "project." + action.kind, resource: id, detail });
      return { ...this.detail(id), createdSession };
    });
  }
}
export class ProjectConflict extends Error {}
