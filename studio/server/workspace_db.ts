/**
 * Fruit Studio 2.0 本地工作区 SQLite 持久化层（Node 22 原生 `node:sqlite`，零外部依赖）：
 * - 存储边界严格分离：仅保存 Studio 工作区元数据（Findings 人工复核状态、持久会话与消息、审计日志），
 *   绝不修改 `runs/` 下的任何 Engine 原始产物，保持原始证据不可变；
 * - 默认落盘于 `<fruitRoot>/.studio/workspace.db`（支持 `STUDIO_DB_PATH` 覆盖），开启 WAL 模式与外键约束。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AuditLogEntry,
  ChatCitation,
  ChatMessageRecord,
  ChatSessionDetail,
  ChatSessionSummary,
  FindingReviewRecord,
  FindingReviewStatus,
} from "../shared/types.js";

const VALID_REVIEW_STATUS = new Set<FindingReviewStatus>(["pending", "confirmed", "dismissed"]);

export class WorkspaceDb {
  readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS finding_reviews (
        finding_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        target_code TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending', 'confirmed', 'dismissed')),
        note TEXT NOT NULL DEFAULT '',
        reviewer TEXT NOT NULL DEFAULT 'local-user',
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_finding_reviews_run
        ON finding_reviews(run_id, target_code);

      CREATE TABLE IF NOT EXISTS chat_sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        run_id TEXT,
        target_code TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chat_sessions_updated
        ON chat_sessions(updated_at DESC);

      CREATE INDEX IF NOT EXISTS idx_chat_sessions_scope
        ON chat_sessions(run_id, target_code);

      CREATE TABLE IF NOT EXISTS chat_messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
        content TEXT NOT NULL,
        citations_json TEXT NOT NULL DEFAULT '[]',
        model TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chat_messages_session
        ON chat_messages(session_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        resource TEXT NOT NULL,
        detail_json TEXT NOT NULL DEFAULT '{}'
      );

      CREATE INDEX IF NOT EXISTS idx_audit_log_ts
        ON audit_log(ts DESC);
    `);
  }

  close(): void {
    this.db.close();
  }

  // ==================== Finding 人工复核 ====================

  listFindingReviews(runId?: string): FindingReviewRecord[] {
    const stmt = runId
      ? this.db.prepare(
          `SELECT finding_id, run_id, target_code, status, note, reviewer, updated_at
           FROM finding_reviews WHERE run_id = ? ORDER BY updated_at DESC`,
        )
      : this.db.prepare(
          `SELECT finding_id, run_id, target_code, status, note, reviewer, updated_at
           FROM finding_reviews ORDER BY updated_at DESC`,
        );
    const rows = (runId ? stmt.all(runId) : stmt.all()) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      findingId: String(r.finding_id),
      runId: String(r.run_id),
      targetCode: String(r.target_code),
      status: String(r.status) as FindingReviewStatus,
      note: String(r.note ?? ""),
      reviewer: String(r.reviewer ?? "local-user"),
      updatedAt: Number(r.updated_at ?? 0),
    }));
  }

  upsertFindingReview(input: {
    findingId: string;
    runId: string;
    targetCode: string;
    status: FindingReviewStatus;
    note?: string;
    reviewer?: string;
  }): FindingReviewRecord {
    const findingId = input.findingId.trim();
    const runId = input.runId.trim();
    const targetCode = input.targetCode.trim();
    if (!findingId || !runId || !targetCode) {
      throw new Error("findingId, runId, and targetCode are required");
    }
    if (!VALID_REVIEW_STATUS.has(input.status)) {
      throw new Error(`Invalid review status: ${String(input.status)}`);
    }
    const note = String(input.note ?? "").slice(0, 4000);
    const reviewer = String(input.reviewer ?? "local-user").trim().slice(0, 64) || "local-user";
    const updatedAt = Date.now();

    this.db
      .prepare(
        `INSERT INTO finding_reviews (finding_id, run_id, target_code, status, note, reviewer, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(finding_id) DO UPDATE SET
           run_id = excluded.run_id,
           target_code = excluded.target_code,
           status = excluded.status,
           note = excluded.note,
           reviewer = excluded.reviewer,
           updated_at = excluded.updated_at`,
      )
      .run(findingId, runId, targetCode, input.status, note, reviewer, updatedAt);

    this.recordAudit({
      actor: reviewer,
      action: "finding.review",
      resource: `${runId}/${targetCode}#${findingId}`,
      detail: { status: input.status, noteLength: note.length },
    });

    return { findingId, runId, targetCode, status: input.status, note, reviewer, updatedAt };
  }

  // ==================== 持久只读会话与侧问 ====================

  listChatSessions(scope?: { runId?: string; targetCode?: string }): ChatSessionSummary[] {
    let sql = `
      SELECT s.id, s.title, s.run_id, s.target_code, s.created_at, s.updated_at,
             COUNT(m.id) AS message_count
      FROM chat_sessions s
      LEFT JOIN chat_messages m ON m.session_id = s.id
    `;
    const params: string[] = [];
    if (scope?.runId && scope?.targetCode) {
      sql += " WHERE s.run_id = ? AND s.target_code = ?";
      params.push(scope.runId, scope.targetCode);
    } else if (scope?.runId) {
      sql += " WHERE s.run_id = ?";
      params.push(scope.runId);
    }
    sql += " GROUP BY s.id ORDER BY s.updated_at DESC LIMIT 100";

    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      runId: r.run_id ? String(r.run_id) : undefined,
      targetCode: r.target_code ? String(r.target_code) : undefined,
      createdAt: Number(r.created_at ?? 0),
      updatedAt: Number(r.updated_at ?? 0),
      messageCount: Number(r.message_count ?? 0),
    }));
  }

  createChatSession(input: {
    title?: string;
    runId?: string;
    targetCode?: string;
    actor?: string;
  }): ChatSessionSummary {
    const id = `chat-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
    const runId = input.runId?.trim() || undefined;
    const targetCode = input.targetCode?.trim() || undefined;
    const defaultTitle = runId && !targetCode ? `任务讨论 · ${runId}` : "新建只读对话";
    const title = (input.title?.trim() || defaultTitle).slice(0, 120);
    const now = Date.now();

    this.db
      .prepare(
        `INSERT INTO chat_sessions (id, title, run_id, target_code, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, title, runId ?? null, targetCode ?? null, now, now);

    this.recordAudit({
      actor: input.actor ?? "local-user",
      action: "chat.create",
      resource: id,
      detail: { runId: runId ?? null, targetCode: targetCode ?? null },
    });

    return { id, title, runId, targetCode, createdAt: now, updatedAt: now, messageCount: 0 };
  }

  getChatSession(sessionId: string): ChatSessionDetail | null {
    const sRow = this.db
      .prepare(
        `SELECT id, title, run_id, target_code, created_at, updated_at
         FROM chat_sessions WHERE id = ?`,
      )
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!sRow) return null;

    const mRows = this.db
      .prepare(
        `SELECT id, session_id, role, content, citations_json, model, created_at
         FROM chat_messages WHERE session_id = ? ORDER BY created_at ASC`,
      )
      .all(sessionId) as Array<Record<string, unknown>>;

    const messages: ChatMessageRecord[] = mRows.map((m) => {
      let citations: ChatCitation[] = [];
      try {
        const parsed = JSON.parse(String(m.citations_json ?? "[]")) as unknown;
        if (Array.isArray(parsed)) citations = parsed as ChatCitation[];
      } catch {
        citations = [];
      }
      return {
        id: String(m.id),
        sessionId: String(m.session_id),
        role: String(m.role) as "user" | "assistant",
        content: String(m.content ?? ""),
        citations,
        model: m.model ? String(m.model) : undefined,
        createdAt: Number(m.created_at ?? 0),
      };
    });

    return {
      session: {
        id: String(sRow.id),
        title: String(sRow.title),
        runId: sRow.run_id ? String(sRow.run_id) : undefined,
        targetCode: sRow.target_code ? String(sRow.target_code) : undefined,
        createdAt: Number(sRow.created_at ?? 0),
        updatedAt: Number(sRow.updated_at ?? 0),
        messageCount: messages.length,
      },
      messages,
    };
  }

  deleteChatSession(sessionId: string, actor = "local-user"): boolean {
    const res = this.db.prepare("DELETE FROM chat_sessions WHERE id = ?").run(sessionId);
    if (res.changes > 0) {
      this.recordAudit({
        actor,
        action: "chat.delete",
        resource: sessionId,
        detail: {},
      });
      return true;
    }
    return false;
  }

  appendChatMessage(input: {
    sessionId: string;
    role: "user" | "assistant";
    content: string;
    citations?: ChatCitation[];
    model?: string;
    updateTitleIfDefault?: boolean;
  }): ChatMessageRecord {
    const id = `msg-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
    const now = Date.now();
    const citations = input.citations ?? [];

    this.db
      .prepare(
        `INSERT INTO chat_messages (id, session_id, role, content, citations_json, model, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.sessionId,
        input.role,
        input.content,
        JSON.stringify(citations),
        input.model ?? null,
        now,
      );

    if (input.updateTitleIfDefault && input.role === "user") {
      const snippet = input.content.replace(/\s+/g, " ").trim().slice(0, 40);
      if (snippet) {
        this.db
          .prepare(
            `UPDATE chat_sessions
             SET title = CASE WHEN title = '新建只读对话' THEN ? ELSE title END,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(snippet, now, input.sessionId);
      } else {
        this.db.prepare("UPDATE chat_sessions SET updated_at = ? WHERE id = ?").run(now, input.sessionId);
      }
    } else {
      this.db.prepare("UPDATE chat_sessions SET updated_at = ? WHERE id = ?").run(now, input.sessionId);
    }

    return {
      id,
      sessionId: input.sessionId,
      role: input.role,
      content: input.content,
      citations,
      model: input.model,
      createdAt: now,
    };
  }

  // ==================== 审计日志 ====================

  recordAudit(input: {
    actor?: string;
    action: string;
    resource: string;
    detail?: Record<string, unknown>;
  }): AuditLogEntry {
    const ts = Date.now();
    const actor = (input.actor ?? "local-user").slice(0, 64);
    const detail = input.detail ?? {};
    const res = this.db
      .prepare(
        `INSERT INTO audit_log (ts, actor, action, resource, detail_json)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(ts, actor, input.action, input.resource, JSON.stringify(detail));

    return {
      id: Number(res.lastInsertRowid),
      ts,
      actor,
      action: input.action,
      resource: input.resource,
      detail,
    };
  }

  listAuditLogs(limit = 100): AuditLogEntry[] {
    const capped = Math.min(500, Math.max(1, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT id, ts, actor, action, resource, detail_json
         FROM audit_log ORDER BY id DESC LIMIT ?`,
      )
      .all(capped) as Array<Record<string, unknown>>;

    return rows.map((r) => {
      let detail: Record<string, unknown> = {};
      try {
        detail = JSON.parse(String(r.detail_json ?? "{}")) as Record<string, unknown>;
      } catch {
        detail = {};
      }
      return {
        id: Number(r.id),
        ts: Number(r.ts),
        actor: String(r.actor),
        action: String(r.action),
        resource: String(r.resource),
        detail,
      };
    });
  }
}
