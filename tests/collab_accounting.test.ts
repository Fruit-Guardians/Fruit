import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { addNode, ensure, replay } from "../src/vendor/pinwhy-core/lib/core.js";
import { buildRunDiagnostics, writeRunSummary } from "../src/kernel/observability/report.js";
import { LocalLlmProxy } from "../src/kernel/llm/llm_proxy.js";
import { DualTrackScheduler } from "../src/kernel/runtime/scheduler.js";
import { KernelWatchdog } from "../src/kernel/runtime/watchdog.js";
import { TSecClient } from "../src/arenas/tsecbench.js";
import { makeTempDir, makeTestProfile } from "./helpers.js";
import { MockTSecServer } from "./mock-arena/server.js";

test("两个调度器：借用、启动失败和账户盘点都不得关闭另一运行的实例", async (t) => {
  const root = makeTempDir("ownership-");
  const server = new MockTSecServer("fixture");
  const baseUrl = await server.start();
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: "http://127.0.0.1:9", apiKeys: ["fixture"], hosted: false });
  t.after(async () => { await server.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const a = new TSecClient({ baseUrl, token: "fixture", hosted: false });
  const b = new TSecClient({ baseUrl, token: "fixture", hosted: false });
  const watchdog = new KernelWatchdog(b);
  const opts = {
    proxy, profile: makeTestProfile(), maxPlatformRetries: 1, platformBackoffBaseMs: 10,
    slotRetryDelayMs: 1, onlyCodes: ["java-01"],
  };
  const borrower = new DualTrackScheduler({
    ...opts, client: b, watchdog, runsDir: path.join(root, "borrower"),
    strategy: { preflight: async () => { throw new Error("stop at fixture"); } },
  });
  b.startChallenge = async () => { throw new Error("startChallenge(web-01) failed: HTTP 503 resource_unavailable"); };
  const failing = new DualTrackScheduler({
    ...opts, client: b, watchdog, onlyCodes: ["web-01"], runsDir: path.join(root, "failure"),
  });
  const owner = new DualTrackScheduler({
    ...opts, client: a, watchdog: new KernelWatchdog(a), runsDir: path.join(root, "owner"),
    strategy: { preflight: async () => {
      await borrower.runAll();
      await failing.runAll();
      await watchdog.gracefulShutdown();
      beforeRelease = [...server.closeCalls];
      throw new Error("stop at fixture");
    } },
  });
  let beforeRelease: string[] | undefined;
  await owner.runAll();
  assert.deepEqual(beforeRelease, []);
  assert.deepEqual(server.closeCalls, ["java-01"]);
  const events = fs.readFileSync(path.join(root, "failure", "events.jsonl"), "utf8")
    .trim().split("\n").map(line => JSON.parse(line));
  const end = events.filter(e => e.kind === "attempt_end");
  assert.equal(end.length, 2);
  assert.equal(new Set(end.map(e => e.data.attempt_id)).size, 2);
  for (const e of end) {
    assert.equal(e.data.release_status, "not_started");
    assert.ok(events.some(s => s.kind === "attempt_start" && s.data.run_id === e.data.run_id &&
      s.data.attempt_id === e.data.attempt_id));
  }
});

test("同名实例被替换后旧凭证失效；并发释放只能产生一次关闭", async t => {
  const server = new MockTSecServer("fixture");
  const baseUrl = await server.start();
  t.after(() => server.stop());
  const a = new TSecClient({ baseUrl, token: "fixture", hosted: false });
  const b = new TSecClient({ baseUrl, token: "fixture", hosted: false });
  await a.startChallenge("java-01");
  await b.startChallenge("java-01");
  await assert.rejects(a.closeWithRetry("java-01"), /instance changed/);
  assert.deepEqual(server.closeCalls, []);
  await Promise.all([b.closeWithRetry("java-01"), b.closeWithRetry("java-01")]);
  assert.deepEqual(server.closeCalls, ["java-01"]);
});

test("对账：运行身份隔离，旧记录只算净差，不根据同名 Pass 推测退出或补造时间", t => {
  const root = makeTempDir("account-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "events.jsonl");
  const event = (kind: string, run_id?: string, attempt_id?: string) =>
    JSON.stringify({ ts: 100, kind, scope: "demo", data: { run_id, attempt_id, pass: 1, status: "interrupted" } });
  fs.writeFileSync(file, [
    event("attempt_start", "old", "1"), event("run_end", "old"),
    event("attempt_start", "current", "1"), event("attempt_end", "current", "1"),
    event("attempt_end", "current", "1"), event("attempt_start", "current", "2"),
    event("attempt_start"), event("attempt_start"), event("attempt_end"),
  ].join("\n"));
  const a = buildRunDiagnostics(root, [], { currentRunId: "current", status: "running" }).accounting;
  assert.deepEqual([a.starts, a.ends, a.inProgress, a.missingEnds, a.uncertain], [5, 3, 1, 1, 1]);
  assert.equal(a.duplicateEvents, 1);
  assert.equal(a.ambiguousGroups, 1);
  const offline = buildRunDiagnostics(root, [], { status: "completed" }).accounting;
  assert.deepEqual([offline.unmatchedStarts, offline.missingEnds, offline.uncertain], [3, 1, 2]);
});

test("执行超时、总结成功、统一关停、外部验收和未结算任务可并存；回放只读", t => {
  const root = makeTempDir("account-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "sample");
  fs.mkdirSync(dir);
  ensure(dir);
  const task = addNode({ title: "fixture", type: "intent", status: "active", extra: { collabTask: true } }, dir);
  const file = path.join(root, "events.jsonl");
  const rows = [
    ["attempt_start", {}], ["team", { action: "lead_interrupted", cause: "settle_timeout" }],
    ["conclude", { outcome: "ok", trigger: "team_lead_seg1_complete" }],
    ["team", { exit_reason: "solved" }], ["attempt_end", { expected: 1, accepted: 1, release_status: "failed" }],
  ].map(([kind, data]) => JSON.stringify({ ts: 123, kind, scope: "sample", data, message: "secret-marker" })).join("\n");
  fs.writeFileSync(file, rows);
  const g = path.join(dir, ".pinwhy", "events.jsonl");
  const before = fs.readFileSync(g);
  const a = buildRunDiagnostics(root, [], { status: "running" }).accounting;
  assert.deepEqual([a.settleTimeouts, a.leadConcludeOk, a.releaseFailures], [1, 1, 1]);
  assert.deepEqual([a.activeTasks, a.activeOnSolved, a.activeOnEnded, a.doneTasks], [1, 1, 1, 0]);
  const report = fs.readFileSync(writeRunSummary(root, [], { scoreScope: "directory" }), "utf8");
  const status = JSON.parse(fs.readFileSync(path.join(root, "live_status.json"), "utf8"));
  assert.deepEqual(a, status.diagnostics.accounting);
  assert.match(report, /等待超时 1/);
  assert.doesNotMatch(report, /secret-marker/);
  assert.equal(replay(dir).nodes[task.node.id].status, "active");
  assert.deepEqual(fs.readFileSync(g), before);
  assert.equal(fs.readFileSync(file, "utf8"), rows);
});

test("地址相同但平台实例标识变化，或无法核实归属时拒绝关闭", async t => {
  const server = new MockTSecServer("fixture");
  const baseUrl = await server.start();
  t.after(() => server.stop());
  // 快速退避阶梯：清单抖动按阶梯重试，但测试不能真等 2/4/8/16s。
  const client = new TSecClient({ baseUrl, token: "fixture", hosted: false, closeBackoffMs: [5, 10] });
  await client.startChallenge("java-01");
  const list = await client.listChallenges();
  client.listChallenges = async () => { throw new Error("private-body"); };
  await assert.rejects(client.closeWithRetry("java-01"), /close skipped: inventory unavailable/);
  client.listChallenges = async () => list.map(c => ({ ...c, container_id: "different" }));
  await assert.rejects(client.closeWithRetry("java-01"), /instance changed/);
  assert.deepEqual(server.closeCalls, []);
});

test("清单接口抖动按住退避阶梯重试，恢复后仍按归属回收且不误关", async t => {
  const server = new MockTSecServer("fixture");
  const baseUrl = await server.start();
  t.after(() => server.stop());
  const client = new TSecClient({ baseUrl, token: "fixture", hosted: false, closeBackoffMs: [5, 10] });
  await client.startChallenge("java-01");
  const origList = client.listChallenges.bind(client);
  let listCalls = 0;
  client.listChallenges = async () => {
    listCalls += 1;
    if (listCalls <= 2) throw new Error("temporary inventory outage");
    return origList();
  };
  await client.closeWithRetry("java-01");
  assert.equal(listCalls >= 3, true, "must retry inventory check before giving up");
  assert.deepEqual(server.closeCalls, ["java-01"]);
});

test("历史超时仅识别 L0 原格式，不从其他文本推断；软链接图谱不得回放", t => {
  const root = makeTempDir("account-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "demo");
  fs.mkdirSync(dir);
  fs.symlinkSync(root, path.join(dir, ".pinwhy"));
  const message = "[TEAM] Lead s1-p1-lead turn interrupted: Worker s1-p1-lead timed out waiting for agent_settled (500ms)";
  const rows = [
    { kind: "attempt_start", data: { pass: 1 } },
    { level: "WARN", message }, { level: "WARN", message: "other: " + message },
    { level: "WARN", message, kind: "team", data: { action: "team_message" } },
  ];
  fs.writeFileSync(path.join(root, "events.jsonl"), rows.map(r => JSON.stringify({ ...r, scope: "demo" })).join("\n"));
  const a = buildRunDiagnostics(root, []).accounting;
  assert.deepEqual([a.settleTimeouts, a.unreadableGraphs, a.uncertain], [1, 1, 1]);
});
