import assert from "node:assert/strict";
import { test } from "node:test";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { taskRevision, readMissionActivity } from "../server/mission_events.js";
import { buildRunOverview, getTargetDetail } from "../server/reader.js";
import { taskState } from "../src/missionStatus.js";
import { readRoute } from "../src/workspace.js";

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-activity-"));
  const dir = path.join(root, "review");
  const target = path.join(dir, "docs");
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, "assets.json"), "{}");
  return {
    root,
    dir,
    target,
    file: path.join(dir, "events.jsonl"),
    clean: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}
const start = {
  scope: "docs",
  ts: 1234567890000,
  kind: "attempt_start",
  data: { mode: "mission" },
  level: "START",
  message: "开始任务",
};

test("明确的启动事件识别待确认任务，落盘完成后采用最终结果，评测不混入任务", (t) => {
  const f = fixture();
  t.after(f.clean);
  const initial = taskRevision(f.root);
  fs.writeFileSync(f.file, JSON.stringify({ ...start, data: { mode: "benchmark" } }) + "\n");
  assert.equal(buildRunOverview(f.root, "review").overview.mode, "benchmark");
  fs.writeFileSync(f.file, JSON.stringify(start) + "\n");
  const revision = taskRevision(f.root);
  assert.notEqual(revision, initial);
  assert.equal(taskRevision(f.root), revision);
  const r = buildRunOverview(f.root, "review").overview;
  assert.equal(r.mode, "mission");
  assert.equal(taskState(r), "awaiting");
  assert.equal(getTargetDetail(f.root, "review", "docs").summary.mode, "mission");
  fs.writeFileSync(
    path.join(f.target, "mission_result.json"),
    JSON.stringify({ assessmentOutcome: "completed_no_findings", terminationReason: "normal" }),
  );
  fs.writeFileSync(
    path.join(f.dir, "live_status.json"),
    JSON.stringify({ mode: "mission", status: "completed" }),
  );
  assert.notEqual(taskRevision(f.root), revision);
  assert.equal(taskState(buildRunOverview(f.root, "review").overview), "completed");
  assert.equal(readRoute("?nav=tasks&run=review&target=docs&tab=activity").tab, "activity");
});

test("按任务筛选，保留 UTF-8 字节位置，半行写完后再计数，摘要不携带原始消息", (t) => {
  const f = fixture();
  t.after(f.clean);
  const prefix = JSON.stringify(start) + "\n" + JSON.stringify({ ...start, scope: "other" }) + "\ninvalid\n";
  const err = JSON.stringify({
    ts: start.ts + 1,
    level: "ERROR",
    scope: "docs",
    message: "Worker error: private-text",
    data: { detail: "private-data" },
  });
  fs.writeFileSync(f.file, prefix + err + '\n{"scope":"docs"');
  const partial = readMissionActivity(f.file, "docs");
  assert.deepEqual(
    partial.events.map((e) => e.type),
    ["start", "worker"],
  );
  assert.equal(partial.invalid, 1);
  assert.equal(partial.events[1].offset, Buffer.byteLength(prefix));
  assert.doesNotMatch(JSON.stringify(partial), /private/);
  fs.appendFileSync(
    f.file,
    ',"level":"WARN","ts":1234567890123}\n' +
      JSON.stringify({
        ...start,
        kind: "attempt_end",
        level: "DONE",
        data: {
          mode: "mission",
          termination_reason: "normal",
          release_status: "failed",
          elapsed_sec: 0,
          secret: "private",
        },
      }),
  );
  const updated = readMissionActivity(f.file, "docs");
  assert.deepEqual(
    updated.events.map((e) => e.severity),
    ["info", "error", "warning", "error"],
  );
  assert.equal(updated.events.at(-1)?.elapsed, 0);
  assert.doesNotMatch(JSON.stringify(updated), /private/);
});

test("截断标记覆盖字节和条数限制，其他目标的高频事件不会挤掉当前任务", (t) => {
  const f = fixture();
  t.after(f.clean);
  const line = JSON.stringify(start) + "\n";
  fs.writeFileSync(
    f.file,
    line +
      JSON.stringify({ ...start, scope: "other" })
        .concat("\n")
        .repeat(430),
  );
  assert.equal(readMissionActivity(f.file, "docs").events.length, 1);
  fs.writeFileSync(f.file, line.repeat(401));
  const limited = readMissionActivity(f.file, "docs");
  assert.equal(limited.events.length, 400);
  assert.ok(limited.truncated);
  assert.equal(limited.events[0].offset, Buffer.byteLength(line));
  fs.writeFileSync(f.file, "x".repeat(540000) + "\n" + line);
  const tail = readMissionActivity(f.file, "docs");
  assert.ok(tail.truncated);
  assert.equal(tail.events[0].offset, 540001);
  assert.deepEqual(readMissionActivity(path.join(f.dir, "missing"), "docs").events, []);
});
