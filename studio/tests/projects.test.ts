import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WorkspaceDb } from "../server/workspace_db.js";
import { ProjectConflict } from "../server/projects.js";
import type { ProjectInfo } from "../shared/projects.js";
import { readRoute } from "../src/workspace.js";
const sample: ProjectInfo = {
  name: "设计系统",
  description: "已授权的资料审阅",
  icon: "book",
  color: "teal",
};

test("旧会话升级后可跨项目关联、查询和解除，归档恢复后原资料仍存在", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-projects-"));
  const file = path.join(dir, "workspace.db");
  const prev = new DatabaseSync(file);
  prev.exec(`CREATE TABLE chat_sessions(id TEXT PRIMARY KEY,title TEXT NOT NULL,run_id TEXT,target_code TEXT,created_at INTEGER,updated_at INTEGER,pinned INTEGER,archived INTEGER);
 INSERT INTO chat_sessions VALUES('history','Alignment check',null,null,1,1,1,0);`);
  prev.close();
  let db = new WorkspaceDb(file);
  try {
    const a = db.projects.create(sample).project,
      b = db.projects.create({ ...sample, name: "另一项目" }).project;
    const link = { kind: "link", type: "chat", id: "history" } as const;
    const first = db.projects.change(a.id, 1, link);
    db.projects.change(b.id, 1, link);
    assert.equal(first.conversations[0].title, "Alignment check");
    assert.equal(db.projects.list("align").length, 2);
    db.projects.change(a.id, 2, { ...link, kind: "unlink" });
    assert.equal(db.projects.detail(a.id).conversations.length, 0);
    assert.equal(db.getChatSession("history")?.session.pinned, true);
    db.projects.change(b.id, 2, { kind: "archive", value: true });
    assert.throws(() => db.projects.change(b.id, 3, { kind: "edit", info: sample }), ProjectConflict);
    db.close();
    db = new WorkspaceDb(file);
    assert.equal(
      db.projects.change(b.id, 3, { kind: "archive", value: false }).conversations[0].id,
      "history",
    );
    assert.deepEqual(
      db.projects.list("ALIGN").map((p) => p.id),
      [b.id],
    );
    db.deleteChatSession("history");
    assert.equal(db.projects.detail(b.id).project.chats, 0);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("资料隔离、跨页冲突与项目事务回滚，审计不写入正文", () => {
  const db = new WorkspaceDb(":memory:");
  try {
    const a = db.projects.create(sample).project,
      b = db.projects.create(sample).project;
    const d = db.projects.change(a.id, 1, { kind: "document", title: "Notes", body: "独有的文字%_" })
      .documents[0];
    assert.throws(() => db.projects.change(b.id, 1, { kind: "removeDocument", id: d.id }), /not found/);
    assert.throws(() => db.projects.change(a.id, 1, { kind: "star", value: true }), ProjectConflict);
    assert.throws(
      () => db.projects.change(a.id, 2, { kind: "document", title: "空内容", body: " " }),
      /Invalid/,
    );
    assert.equal(db.projects.detail(a.id).project.revision, 2);
    assert.equal(db.projects.detail(a.id).documents[0].body, d.body);
    assert.equal(db.projects.detail(b.id).activity.length, 1);
    assert.deepEqual(
      db.projects.list("%_").map((p) => p.id),
      [a.id],
    );
    assert.ok(!JSON.stringify(db.listAuditLogs()).includes(d.body));
    const c = db.projects.change(a.id, 2, { kind: "conversation", title: "资料讨论" });
    assert.equal(c.conversations[0].id, c.createdSession);
    assert.equal(c.conversations[0].messageCount, 0);
    const linked = db.projects.change(a.id, 3, { kind: "link", type: "mission", id: "old-run" });
    assert.deepEqual(linked.project.runs, ["old-run"]);
    assert.throws(
      () => db.projects.change(a.id, 4, { kind: "link", type: "mission", id: "old-run" }),
      ProjectConflict,
    );
    assert.deepEqual(
      db.projects.change(a.id, 4, { kind: "unlink", type: "mission", id: "old-run" }).project.runs,
      [],
    );
    assert.equal(db.projects.change(a.id, 5, { kind: "removeDocument", id: d.id }).documents.length, 0);
    assert.throws(() => db.projects.create({ ...sample, color: "pink" as ProjectInfo["color"] }), /Invalid/);
  } finally {
    db.close();
  }
});

test("项目深链在报告和会话间保留来源，未知分区不进入资料页", () => {
  const d = readRoute("?nav=projects&project=abc&section=documents&document=xyz");
  assert.equal(d.document, "xyz");
  assert.equal(d.project, "abc");
  assert.equal(readRoute("?nav=projects&project=abc&section=other&document=xyz").document, undefined);
  const report = readRoute("?nav=reports&run=r&target=x&tab=report&project=abc&section=reports");
  assert.equal(report.section, "reports");
  assert.equal(report.tab, "report");
  assert.equal(report.project, "abc");
  assert.equal(readRoute("?nav=chat&project=abc&section=chats&session=s").session, "s");
  assert.equal(readRoute("?nav=projects&project=p&section=findings&pending=1").pending, "1");
});
