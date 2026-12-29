import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readRoute } from "../src/workspace.js";
import { reportedScope, reviewCounts, taskResult, taskState } from "../src/missionStatus.js";
import { buildDashboardData, getTargetDetail } from "../server/reader.js";

test("任务默认路由兼容旧首页，目标和对话深链不丢失", () => {
  assert.equal(readRoute("").nav, "tasks");
  assert.equal(readRoute("?nav=home&run=batch").nav, "tasks");
  assert.equal(readRoute("?nav=chat&session=one").session, "one");
  assert.equal(readRoute("?run=batch&target=a").nav, "targets");
  assert.equal(readRoute("?nav=tasks&run=r&target=t&tab=evidence").tab, "evidence");
  assert.equal(readRoute("?nav=tasks&run=r&target=t&tab=findings&pending=1").pending, "1");
});

test("停止原因优先于通用结束状态，缺失记录不等于执行成功", () => {
  assert.equal(taskState({ status: "completed", terminationReason: "cancelled" }), "cancelled");
  assert.equal(taskState({ status: "completed", missionOutcome: "partial_budget_exhausted" }), "partial");
  assert.equal(taskState({ status: "interrupted", missionOutcome: "error" }), "error");
  assert.equal(taskState({ status: "unknown" }), "unknown");
  assert.equal(taskState({ status: "unknown", missionOutcome: "completed_no_findings" }), "completed");
  assert.equal(taskState({ status: "interrupted" }), "interrupted");
  assert.equal(taskState({ status: "running" }), "running");
});

test("只展示报告声明的范围，不把发现或未知报告格式解释为授权", () => {
  const scope =
    "## 2. 显式授权范围（Authorization Scope）\n\n- **授权目标**: `docs.test`\n- **显式禁止名单 (`deniedHosts`)**: `other.test`\n";
  assert.deepEqual(reportedScope(scope + "## 3. 发现\n- **授权目标**: `unknown`"), [
    { label: "授权目标", value: "docs.test" },
    { label: "显式禁止名单", value: "other.test" },
  ]);
  assert.deepEqual(reportedScope("## 发现\n- **授权目标**: `unknown`"), []);
  assert.deepEqual(reportedScope(scope + scope), []);
});

test("历史任务没有实时摘要时，保留释放、耗时、证据路径和复核计数", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-status-"));
  try {
    const dir = path.join(root, "daily", "app");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "assets.json"), "{}");
    fs.writeFileSync(
      path.join(dir, "mission_result.json"),
      JSON.stringify({
        goal: "文档复核",
        assessmentOutcome: "completed_with_findings",
        terminationReason: "normal",
        releaseStatus: "failed",
        elapsedSec: 88,
        verifiedFindings: [
          { title: "a", id: "a", evidence_artifact: "records/a" },
          { title: "b", id: "b" },
        ],
        unverifiedLeads: [{ title: "c", summary: "复核说明" }],
      }),
    );
    const data = buildDashboardData(root);
    const run = data.runs[0];
    assert.equal(taskState(run), "completed");
    assert.equal(taskResult(run), "资源释放未确认");
    assert.equal(run.wallElapsedSec, 88);
    const detail = getTargetDetail(root, "daily", "app");
    assert.equal(detail.missionResult?.verifiedFindings[0].evidencePath, "records/a");
    assert.equal(detail.missionResult?.unverifiedLeads[0].detail, "复核说明");
    const pending = reviewCounts(data.missionFindings, {});
    assert.equal(pending.size, 1);
    assert.equal(pending.get("daily"), 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
