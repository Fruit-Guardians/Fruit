import assert from "node:assert/strict";
import test from "node:test";
import {
  emptyMission,
  extractTargetsFromText,
  inferMissionDomain,
  resolveMissionTargets,
  validateMission,
} from "../src/missionForm.js";
import { readRoute } from "../src/workspace.js";

test("新建页不接受地址栏中的运行目标或授权字段", () => {
  assert.deepEqual(readRoute("?nav=create&run=old&target=host&tab=report&confirmed=true"), { nav: "create" });
});

const base = { ...emptyMission, description: "测试 https://example.invalid 站点", goal: "复核安全风险" };

test("自动从自然语言描述提取显式 URL 并推断默认领域，同时拒绝含凭据 URL", () => {
  assert.deepEqual(
    extractTargetsFromText("请测试 https://app.example.invalid/admin，以及 http://127.0.0.1:8080/；忽略 https://u:p@bad.invalid"),
    ["https://app.example.invalid/admin", "http://127.0.0.1:8080/"],
  );
  const res = validateMission({ ...emptyMission, description: "渗透测试 https://example.invalid/" });
  assert.deepEqual(res.errors, {});
  assert.deepEqual(res.resolvedTargets, ["https://example.invalid/"]);
  assert.equal(res.inferredDomain, "web");

  const repoOnly = validateMission({ ...emptyMission, goal: "审计代码", repo: "./docs" });
  assert.deepEqual(repoOnly.errors, {});
  assert.equal(repoOnly.inferredDomain, "java_audit");

  const attachmentOnly = validateMission(
    { ...emptyMission, goal: "分析上传的接口文档" },
    { hasAttachments: true },
  );
  assert.deepEqual(attachmentOnly.errors, {});
  assert.equal(inferMissionDomain({ ...emptyMission, goal: "分析上传的接口文档" }, true), "java_audit");
});

test("空说明和未声明范围分别报错，禁止名单不能替代授权，逗号后空格自动归一", () => {
  const { errors } = validateMission({
    ...emptyMission,
    description: "  ",
    goal: "  ",
    target: " ",
    repo: " ",
    denyHosts: "excluded.invalid",
  });
  assert.ok(errors.description);
  assert.ok(errors.target);

  assert.deepEqual(validateMission(base).errors, {});
  assert.deepEqual(validateMission({ ...base, denyHosts: "one.invalid, two.invalid" }).errors, {});
  assert.equal(validateMission({ ...base, denyHosts: "one.invalid, two.invalid" }).normalizedDenyHosts, "one.invalid,two.invalid");
  assert.ok(validateMission({ ...base, description: "字".repeat(2001) }).errors.description);
  assert.ok(validateMission({ ...base, repo: "x".repeat(401) }).errors.repo);
  assert.ok(validateMission({ ...base, target: "https://user:secret@example.invalid" }).errors.target);
  assert.ok(validateMission({ ...base, runId: "not a valid id" }).errors.runId);
  assert.deepEqual(
    resolveMissionTargets({ ...emptyMission, description: "看 https://a.invalid/", target: "https://a.invalid/, b.invalid" }),
    ["https://a.invalid/", "b.invalid"],
  );
});

test("限制以整秒提交，保留精度且拒绝无效时长", () => {
  for (const [minutes, seconds, budget] of [
    ["1", "0", 60],
    ["15", "0", 900],
    ["15", "01", 901],
    ["239", "59", 14399],
    ["240", "0", 14400],
  ] as const) {
    const parsed = validateMission({ ...base, minutes, seconds });
    assert.deepEqual(parsed.errors, {});
    assert.equal(parsed.budgetSec, budget);
  }
  for (const [minutes, seconds] of [
    ["", "0"],
    ["1", ""],
    ["0", "59"],
    ["1.5", "0"],
    ["1", "60"],
    ["1", "-1"],
    ["240", "1"],
    ["241", "0"],
  ]) {
    assert.ok(validateMission({ ...base, minutes, seconds }).errors.minutes);
  }
});
