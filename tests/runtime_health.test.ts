import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildRunDiagnostics, reconstructSummariesFromRunDir, writeRunSummary } from "../src/kernel/observability/report.js";

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "report-health-"));
  const dir = path.join(root, "sample");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "assets.json"), JSON.stringify({ unique_code: "sample", flags: [], flag_count: 1 }));
  const write = (file: string, rows: unknown[]) =>
    fs.writeFileSync(path.join(dir, file), rows.map((r) => JSON.stringify(r)).join("\n"));
  return { root, dir, write, cleanup: () => fs.rmSync(root, { force: true, recursive: true }) };
}

test("终态战报区分验收、客户端重试、空投递与关闭总结，既不回显正文也不伪造失败标签", (t) => {
  const { root, write, cleanup } = fixture();
  t.after(cleanup);
  write("../events.jsonl", [
    { kind: "conclude", data: { mode: "warm", trigger: "team_close:test", outcome: "worker_exited" } },
    { kind: "conclude", data: { mode: "warm", trigger: "team_close:test", outcome: "ok" } },
    { kind: "conclude", data: { mode: "warm", outcome: "parse_error" } },
    { kind: "conclude", data: { mode: "fallback", outcome: "ok" } },
  ]);
  write("trace.jsonl", [
    { type: "auto_retry_start", errorMessage: "EADDRNOTAVAIL private-marker" },
    { type: "auto_retry_start", errorMessage: "Stream ended without finish_reason" },
    { type: "auto_retry_end", success: true },
    { type: "tool_execution_end", toolName: "team_message", result: { details: { ok: true, delivered: [] } } },
    { type: "tool_execution_end", toolName: "send_message", result: { details: { delivered: ["lead:notified"] } } },
    { type: "tool_execution_end", toolName: "read", result: { details: { delivered: [] } } },
  ]);
  const summaries = reconstructSummariesFromRunDir(root);
  assert.deepEqual(summaries[0].failure_tags, []);
  assert.equal(buildRunDiagnostics(root, summaries, { status: "running" }).runtimeHealth, undefined);
  const report = fs.readFileSync(writeRunSummary(root, summaries), "utf8");
  const status = fs.readFileSync(path.join(root, "live_status.json"), "utf8");
  assert.doesNotMatch(report + status, /private-marker|LOOP_STUCK/);
  assert.match(report, /空列表 1 次/);
  const live = JSON.parse(status);
  assert.equal(live.challenges_solved, 0);
  const h = live.diagnostics.runtimeHealth;
  assert.deepEqual([h.retryStarts, h.addressUnavailable, h.incompleteStreams], [2, 1, 1]);
  assert.deepEqual([h.sendResults, h.emptyDeliveries], [2, 1]);
  assert.deepEqual([h.closeSummaries, h.closeFailures, h.warmParseErrors], [2, 1, 1]);
});

test("按完整身份关联每次结算，跨 Pass、重复报告、旧版无身份记录均不得猜成自然停止", (t) => {
  const { root, write, cleanup } = fixture();
  t.after(cleanup);
  const turn = (workerId: string, ts: number, stopReason: string) => [
    { workerId, ts, type: "message_end", message: { role: "assistant", stopReason } },
    { workerId, ts, type: "agent_settled" },
  ];
  write("trace.jsonl", [
    ...turn("s1-p1-w1", 1, "aborted"), ...turn("s1-p2-w1", 2, "stop"), ...turn("s1-p2-w1", 5, "aborted"),
  ]);
  const idle = (ts: number, from_principal?: string) => ({ ts, kind: "idle_report", from: "w1", from_principal });
  write("mailbox.jsonl", [idle(2, "s1-p1-w1"), idle(3, "s1-p2-w1"), idle(4, "s1-p2-w1"), idle(6, "s1-p2-w1"), idle(7)]);
  const h = buildRunDiagnostics(root, []).runtimeHealth!;
  assert.deepEqual([h.idleReports, h.stoppedIdle, h.abortedIdle, h.unknownIdle], [5, 1, 2, 2]);
});

test("残行、分块、缺失与软链接不应导致崩溃或静默报健康", (t) => {
  const { root, dir, write, cleanup } = fixture();
  t.after(cleanup);
  write("../events.jsonl", [{ kind: "team", scope: "sample", data: { action: "worker_idle" } }]);
  write("trace.jsonl", [{ type: "auto_retry_start", errorMessage: "文".repeat(50000) + " EADDRNOTAVAIL" }]);
  fs.appendFileSync(path.join(dir, "trace.jsonl"), "\n{");
  const h = buildRunDiagnostics(root, []).runtimeHealth!;
  assert.deepEqual([h.addressUnavailable, h.skippedRecords, h.missingMailboxes], [1, 1, 1]);
  fs.renameSync(path.join(dir, "trace.jsonl"), path.join(root, "outside"));
  fs.symlinkSync(path.join(root, "outside"), path.join(dir, "trace.jsonl"));
  const other = buildRunDiagnostics(root, []).runtimeHealth!;
  assert.deepEqual([other.missingTraces, other.retryStarts], [1, 0]);
});
