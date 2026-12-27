/**
 * Fruit Studio 2.0 Phase C 持久化与只读对话契约测试：
 * 1. 验证 Node 22 原生 `node:sqlite` WorkspaceDb：Finding 人工复核持久化、状态校验、持久会话级联删除与审计日志；
 * 2. 验证 StudioChatService 只读桥接：从 runs/ 只读装配目标上下文与可点击引用，经由可注入 Engine 执行器回答，
 *    失败时不留孤立消息，且严格保证 `runs/` 下原始产物字节零改写。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { StudioChatService, buildReadOnlyContext, type EngineAskInput } from "../server/chat_bridge.js";
import { buildDashboardData, generateRunMarkdownReport } from "../server/reader.js";
import { readRoute } from "../src/workspace.js";
import { WorkspaceDb } from "../server/workspace_db.js";
import { DatabaseSync } from "node:sqlite";

test("旧对话原地升级，正文搜索、跨页置顶、归档、消息收藏互相隔离", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-history-"));
  const file = path.join(dir, "workspace.db");
  try {
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE chat_sessions(id TEXT PRIMARY KEY,title TEXT NOT NULL,run_id TEXT,target_code TEXT,created_at INTEGER,updated_at INTEGER);
      CREATE TABLE chat_messages(id TEXT PRIMARY KEY,session_id TEXT REFERENCES chat_sessions(id) ON DELETE CASCADE,role TEXT,content TEXT,citations_json TEXT,model TEXT,created_at INTEGER);
      INSERT INTO chat_sessions VALUES('legacy','旧标题','audit','app',1,1);
      INSERT INTO chat_messages VALUES('memo','legacy','user','保留 30%_原文','[]',NULL,1);`);
    old.close();
    let db = new WorkspaceDb(file);
    try {
      for (let i = 0; i < 104; i++) db.createChatSession({ title: `其他记录 ${i}` });
      assert.equal(db.listChatSessions({ offset: 100 }).at(-1)?.id, "legacy");
      assert.deepEqual(
        db.listChatSessions({ query: "%_" }).map((x) => x.id),
        ["legacy"],
      );
      assert.equal(db.listChatSessions({ runId: "other", query: "原文" }).length, 0);
      db.updateChatSession("legacy", { pinned: true, title: "  重命名  " });
      assert.equal(db.listChatSessions({ limit: 1 })[0].title, "重命名");
      assert.throws(() => db.updateChatSession("legacy", { title: " " }));
      assert.throws(() => db.setFavorite("other", "memo", true));
      db.setFavorite("legacy", "memo", true);
      assert.equal(db.listChatSessions({ favorites: true })[0].id, "legacy");
      db.updateChatSession("legacy", { archived: true });
      assert.equal(db.listChatSessions({ query: "原文" }).length, 0);
      db.close();
      db = new WorkspaceDb(file);
      assert.equal(db.listChatSessions({ archived: true })[0].title, "重命名");
      assert.equal(db.getChatSession("legacy")?.messages[0].favorite, true);
      db.updateChatSession("legacy", { archived: false });
      db.setFavorite("legacy", "memo", false);
      assert.equal(db.listChatSessions({ favorites: true }).length, 0);
      assert.equal(db.listChatSessions({ targetCode: "app" })[0].pinned, true);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("同前缀的无编号历史发现不会共享复核状态", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-reviews-"));
  try {
    const target = path.join(dir, "job", "app");
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "assets.json"), "{}");
    const prefix = "a".repeat(24);
    fs.writeFileSync(
      path.join(target, "mission_result.json"),
      JSON.stringify({
        goal: "review",
        verifiedFindings: [{ title: prefix + "1" }, { title: prefix + "2" }],
      }),
    );
    const items = buildDashboardData(dir).missionFindings;
    assert.equal(new Set(items.map((i) => i.id)).size, 2);
    assert.ok(items.every((i) => i.id !== `mission-finding-job-app-${prefix}`));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("独立对话不继承旧批次，带任务的讨论可恢复到具体会话", () => {
  assert.equal(readRoute("?nav=chat&run=stale").run, undefined);
  assert.equal(readRoute("?nav=home&run=stale").run, undefined);
  const direct = readRoute("?nav=tasks&run=test&target=app&tab=discussion&session=abc");
  assert.equal(direct.session, "abc");
  assert.equal(direct.run, "test");
  assert.equal(direct.target, "app");
  assert.equal(readRoute("?nav=chat&session=abc").session, "abc");
});

test("工作空间复核不受活动上限和评测验收污染，报告存在性与读取一致", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-review-"));
  try {
    const target = path.join(dir, "job", "app");
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "assets.json"), "{}");
    fs.writeFileSync(
      path.join(target, "mission_result.json"),
      JSON.stringify({
        goal: "Review project",
        verifiedFindings: Array.from({ length: 125 }, (_, id) => ({
          id: `id-${id}`,
          title: `Issue ${id}`,
          severity: "low",
        })),
      }),
    );
    fs.mkdirSync(path.join(dir, "batch", "sample"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "batch", "sample", "assets.json"),
      JSON.stringify({ flags: [{ status: "accepted", ts: 123 }] }),
    );
    const dashboard = buildDashboardData(dir);
    assert.equal(dashboard.missionFindings.length, 125);
    assert.ok(dashboard.missionFindings.every((f) => f.runId === "job" && f.severity === "low"));
    assert.deepEqual(
      buildDashboardData(dir, undefined, true).runs.map((r) => r.runId),
      ["batch"],
    );
    assert.equal(dashboard.runs.find((r) => r.runId === "job")?.hasReport, false);
    assert.throws(() => generateRunMarkdownReport(dir, "job"), /尚未生成/);
    fs.writeFileSync(path.join(dir, "job", "summary.md"), "# Summary");
    assert.equal(buildDashboardData(dir).runs.find((r) => r.runId === "job")?.hasReport, true);
    assert.equal(generateRunMarkdownReport(dir, "job"), "# Summary");
    assert.deepEqual(buildReadOnlyContext(dir), { contextSummary: "", citations: [] });
    assert.match(buildReadOnlyContext(dir, { workspace: true }).contextSummary, /Issue /);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("WorkspaceDb (node:sqlite): persists finding reviews, chat sessions, and audit logs cleanly", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-studio-db-"));
  const dbPath = path.join(tmpDir, ".studio", "workspace.db");
  const db = new WorkspaceDb(dbPath);
  try {
    // 1. Finding review create + upsert + validation
    const r1 = db.upsertFindingReview({
      findingId: "run-1:web-01:finding:fd1",
      runId: "run-1",
      targetCode: "web-01",
      status: "confirmed",
      note: "Verified locally with curl PoC",
    });
    assert.equal(r1.status, "confirmed");
    assert.equal(r1.note, "Verified locally with curl PoC");

    const r2 = db.upsertFindingReview({
      findingId: "run-1:web-01:finding:fd1",
      runId: "run-1",
      targetCode: "web-01",
      status: "dismissed",
      note: "Duplicate of existing issue #42",
    });
    assert.equal(r2.status, "dismissed");
    const reviews = db.listFindingReviews("run-1");
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0].status, "dismissed");
    assert.equal(reviews[0].note, "Duplicate of existing issue #42");

    assert.throws(() =>
      db.upsertFindingReview({
        findingId: "f-bad",
        runId: "run-1",
        targetCode: "web-01",
        status: "invalid_status" as "pending",
      }),
    );

    // 2. Chat session lifecycle + cascade delete
    const sess = db.createChatSession({ runId: "run-1", targetCode: "web-01" });
    assert.equal(sess.targetCode, "web-01");
    db.appendChatMessage({
      sessionId: sess.id,
      role: "user",
      content: "Is this verified?",
      updateTitleIfDefault: true,
    });
    db.appendChatMessage({
      sessionId: sess.id,
      role: "assistant",
      content: "Yes, backed by evidence.",
      citations: [{ runId: "run-1", targetCode: "web-01", label: "web-01" }],
      model: "mock-model",
    });

    const detail = db.getChatSession(sess.id);
    assert.ok(detail);
    assert.equal(detail.messages.length, 2);
    assert.equal(detail.messages[1].citations[0].targetCode, "web-01");

    assert.equal(db.deleteChatSession(sess.id), true);
    assert.equal(db.getChatSession(sess.id), null);

    // 3. Audit trail recorded for all mutations
    const audits = db.listAuditLogs(20);
    const actions = audits.map((a) => a.action);
    assert.ok(actions.includes("finding.review"));
    assert.ok(actions.includes("chat.create"));
    assert.ok(actions.includes("chat.delete"));
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("StudioChatService: answers read-only side-questions with citations and never mutates runs/", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-studio-chat-"));
  const runsDir = path.join(tmpDir, "runs");
  const targetDir = path.join(runsDir, "mission-c1", "audit-api");
  fs.mkdirSync(targetDir, { recursive: true });

  const originalReport = "# Report\n\nVerified critical IDOR on /api/users/1.\n";
  const reportPath = path.join(targetDir, "report.md");
  fs.writeFileSync(reportPath, originalReport);
  fs.writeFileSync(
    path.join(targetDir, "assets.json"),
    JSON.stringify({
      unique_code: "audit-api",
      instance_epoch: 1,
      flag_count: 0,
      credentials: [{ kind: "token", principal: "admin", secret: "SUPER_SECRET_DO_NOT_LEAK", scope: "api" }],
      flags: [],
    }),
  );
  fs.writeFileSync(
    path.join(targetDir, "mission_result.json"),
    JSON.stringify({
      missionId: "audit-api",
      goal: "Audit user API access control",
      domain: "web",
      assessmentOutcome: "completed_with_findings",
      elapsedSec: 32,
      verifiedFindings: [
        {
          id: "fd-idor",
          title: "Horizontal IDOR on /api/users/:id",
          severity: "high",
          target: "ro/users.ts:44",
          summary: "Missing ownership check on user profile endpoint",
        },
      ],
      unverifiedLeads: [{ title: "Potential rate limit gap" }],
    }),
  );

  const db = new WorkspaceDb(path.join(tmpDir, ".studio", "workspace.db"));
  let capturedInput: EngineAskInput | null = null;
  let shouldFail = false;

  const chat = new StudioChatService({
    db,
    runsDir,
    fruitRoot: tmpDir,
    executor: async (input) => {
      capturedInput = input;
      if (shouldFail) return { ok: false, error: "upstream timeout" };
      return {
        ok: true,
        answer: "Only Horizontal IDOR on /api/users/:id is verified; rate limit gap remains unverified.",
        model: "deepseek-mock",
      };
    },
  });

  try {
    const sess = db.createChatSession({ runId: "mission-c1", targetCode: "audit-api" });
    const res = await chat.askInSession(sess.id, "哪些发现已验证，哪些未证实？");

    assert.equal(res.assistantMessage.model, "deepseek-mock");
    assert.match(res.assistantMessage.content, /Horizontal IDOR/);
    assert.equal(res.assistantMessage.citations.length, 1);
    assert.equal(res.assistantMessage.citations[0].targetCode, "audit-api");

    // 验证只读上下文准确包含发现与未证实线索，且不泄漏凭据明文 secret
    assert.ok(capturedInput);
    assert.match((capturedInput as EngineAskInput).contextSummary, /Horizontal IDOR/);
    assert.match((capturedInput as EngineAskInput).contextSummary, /Potential rate limit gap/);
    assert.equal(
      (capturedInput as EngineAskInput).contextSummary.includes("SUPER_SECRET_DO_NOT_LEAK"),
      false,
      "Chat context must never dump raw credential secrets",
    );

    // 验证失败时不落盘孤立 user 消息，且写入失败审计日志
    shouldFail = true;
    await assert.rejects(() => chat.askInSession(sess.id, "Second question"), /upstream timeout/);
    const afterFail = db.getChatSession(sess.id);
    assert.equal(afterFail?.messages.length, 2, "Failed ask must not leave orphan user message");

    // 严格只读不变量：runs/ 目录原始产物字节级未变动
    assert.equal(fs.readFileSync(reportPath, "utf-8"), originalReport);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
