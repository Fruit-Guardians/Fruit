/**
 * 诚实预算窗口、Pass 1 -> Pass 2 洁净交接与历史运行目录离线回放兼容测试：
 * - 验证单旗模式不存在隐式正则里程碑续命（预算严格等于单次窗口，仅保留宿主机休眠补偿与多旗外部验收顺延）；
 * - 验证 Team 模式 Pass 1 落盘 `lead_handoff.md`，Pass 2 洁净重置仅保留已证事实/凭据/死胡同且剥离未验证假设；
 * - 验证离线 `buildRunDiagnostics` / `writeRunSummary` 对历史包含旧 `progress` 事件与 `milestones` 字段的目录 100% 兼容。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAttemptBudget } from "../src/kernel/runtime/attempt_control.js";
import { buildRunDiagnostics } from "../src/kernel/observability/diagnostics.js";
import type { PiRpcWorker } from "../src/kernel/runtime/pi_runner.js";
import { appendRunEvent, formatChallengeInspectReport, writeRunSummary } from "../src/kernel/observability/report.js";
import { ChallengeStateStore } from "../src/kernel/state/state_store.js";
import type { Challenge } from "../src/kernel/core/types.js";
import { parseConcludeJson, ingestConcludeReport } from "../src/strategy/conclude.js";
import { buildTeamLeadInitialPrompt, runTeamOrchestrator } from "../src/strategy/team.js";
import { makeTestProfile } from "./helpers.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeChallenge(code: string, flagCount = 1): Challenge {
  return {
    unique_code: code,
    name: `Challenge ${code}`,
    description: "Test challenge",
    flag_count: flagCount,
    correct_flag_count: 0,
    is_completed: false,
  };
}

test("createAttemptBudget enforces honest single-window budget (no implicit single-flag bonus) while preserving multi-flag external extension and suspend compensation", () => {
  const startMs = 1_000_000;
  const profile = makeTestProfile({
    singleFlagWebTimeoutSec: 1200,
    singleFlagBinaryTimeoutSec: 1800,
    multiFlagInitialTimeoutSec: 1800,
    multiFlagProgressBonusSec: 600,
    multiFlagMaxTimeoutSec: 3600,
    totalBudgetSec: 7200,
    endgameGraceSec: 10,
  });

  // 1. Single-flag web: deadline == hardCap == start + 1200s; extendMultiFlagDeadline is a no-op
  const singleBudget = createAttemptBudget({
    profile,
    domain: "web",
    isMultiFlag: false,
    startMs,
    benchmarkStartMs: startMs,
  });
  assert.equal(singleBudget.getDeadlineMs(), startMs + 1_200_000);
  assert.equal(singleBudget.getHardCapMs(), startMs + 1_200_000);
  singleBudget.extendMultiFlagDeadline();
  assert.equal(singleBudget.getDeadlineMs(), startMs + 1_200_000, "Single-flag attempt must not extend via multi-flag helper");

  // 2. Multi-flag: external flag acceptance extends deadline by multiFlagProgressBonusSec up to multiFlagMaxTimeoutSec
  const multiBudget = createAttemptBudget({
    profile,
    domain: "web",
    isMultiFlag: true,
    startMs,
    benchmarkStartMs: startMs,
  });
  assert.equal(multiBudget.getDeadlineMs(), startMs + 1_800_000);
  multiBudget.extendMultiFlagDeadline();
  assert.equal(multiBudget.getDeadlineMs(), startMs + 2_400_000);
  for (let i = 0; i < 5; i++) multiBudget.extendMultiFlagDeadline();
  assert.equal(multiBudget.getDeadlineMs(), startMs + 3_600_000, "Multi-flag extension must clamp to multiFlagMaxTimeoutSec");

  // 3. Host suspend wall-clock jump compensation shifts deadline cleanly
  let shiftedSec = 0;
  const suspendBudget = createAttemptBudget({
    profile,
    domain: "reverse",
    isMultiFlag: false,
    startMs: Date.now(),
    benchmarkStartMs: Date.now(),
    onHostSuspendCompensated: (sec) => {
      shiftedSec = sec;
    },
  });
  const before = suspendBudget.getDeadlineMs();
  const shiftMs = suspendBudget.compensateWallClockJump(Date.now() + 95_000);
  assert.ok(shiftMs >= 85_000, "Suspend jump >30s must shift deadline forward");
  assert.ok(shiftedSec >= 85);
  assert.equal(suspendBudget.getDeadlineMs(), before + shiftMs);
});

test("team Pass 1 writes handoff and Pass 2 first prompt preserves verified facts/creds/dead-ends while excluding open hypotheses", async () => {
  const dir = makeTempDir("fruit-team-handoff-");
  const ch = makeChallenge("team-handoff-01");
  const store = new ChallengeStateStore(dir, ch);
  const preflight = { ready: true, domain: "web" as const, briefing: "Target: http://127.0.0.1:8080", downloadedFiles: [] };
  try {
    store.registerContainerEpoch(["127.0.0.1:8080"]);
    const fact = store.recordValidatedNode({
      type: "fact",
      title: "VERIFIED_FACT_PANEL_SQLI",
      detail: "UNION SELECT reads admin sessions",
      status: "confirmed",
      evidence_artifact: "HTTP/1.1 200 OK union dump=admin",
      author: "w1",
    }).node;
    const hyp = store.recordValidatedNode({
      type: "hypothesis",
      title: "UNVERIFIED_OPEN_HYPOTHESIS_MUST_NOT_LEAK",
      status: "open",
      confidence: "suspected",
      author: "w1",
    }).node;
    const deadHyp = store.recordValidatedNode({
      type: "hypothesis",
      title: "DEAD_END_SSTI_CONFIRMED_FALSE",
      status: "open",
      confidence: "suspected",
      author: "w1",
    }).node;
    assert.equal(
      store.retireHypothesis(deadHyp.id, {
        evidence_artifact: fact.id,
        reason: "proven false",
        excluded_scope: "SSTI probe against /preview using plain context",
        failure_class: "no_observable_effect",
        target_scope: "/preview",
      }).retired,
      true,
    );
    assert.ok(hyp.id);
    store.upsertCredential(
      { kind: "password", principal: "admin", secret: "ADMIN_SECRET_42", scope: "target_0/panel", source: "conclude" },
      "w1",
    );

    const leadPrompts: string[] = [];
    const result = await runTeamOrchestrator({
      challenge: ch,
      challengeDir: dir,
      store,
      preflight,
      slotId: 1,
      pass: 1,
      maxActiveWorkers: 2,
      maxWarmWorkers: 3,
      pass2ForceSniper: false,
      getDeadlineMs: () => Date.now() + 300_000,
      consumeContextResetFlag: () => false,
      getWorkerContextTokens: () => 5_000,
      spawnWorker: async (wid, opts) => {
        let running = true;
        return {
          workerId: wid,
          isRunning: () => running,
          wasAbortRequested: () => false,
          didLastMessageCallTools: () => false,
          getLastMessageText: () => "Pass 1 done for now.",
          getLastAssistantText: () => "Pass 1 done for now.",
          getTurnCount: () => 1,
          getSessionFile: () => path.join(opts.sessionDir ?? dir, "lead.jsonl"),
          promptAndWait: async (msg: string) => {
            leadPrompts.push(msg);
            return "Pass 1 done for now.";
          },
          abort: async () => undefined,
          shutdown: async () => {
            running = false;
          },
        } as unknown as PiRpcWorker;
      },
      concludeWorker: async () => undefined,
      cleanupWorker: async (w) => w.shutdown(),
      onWorkerErrorTag: () => undefined,
      onUiPhase: () => undefined,
      log: () => undefined,
      recordEvent: () => undefined,
    });
    assert.equal(result.exitReason, "completed");
    assert.ok(leadPrompts.length >= 1);
    assert.ok(fs.existsSync(path.join(store.artifactsDir, "lead_handoff.md")), "Pass 1 team must write lead_handoff.md");

    const p2 = buildTeamLeadInitialPrompt({
      challenge: ch,
      challengeDir: dir,
      store,
      preflight,
      workerDir: store.ensureWorkerDir("s1-p2-lead"),
      pass: 2,
      segment: 0,
      maxActiveWorkers: 2,
      maxWarmWorkers: 3,
      isContextResetRelay: false,
    });
    assert.equal(p2.isolatePeerWorkers, true);
    assert.match(p2.prompt, /Clean Fresh-Perspective Reset/);
    assert.match(p2.prompt, /VERIFIED_FACT_PANEL_SQLI/);
    assert.match(p2.prompt, /ADMIN_SECRET_42/);
    assert.match(p2.prompt, /DEAD_END_SSTI_CONFIRMED_FALSE/);
    assert.match(p2.prompt, /Prior Pass Lead Handoff \(Optional On-Demand Reference/);
    assert.doesNotMatch(p2.prompt, /UNVERIFIED_OPEN_HYPOTHESIS_MUST_NOT_LEAK/);

    // ADR-0018: warmConclude artifact_refs ingestion validates real files, blocks harness internals, and surfaces workerDir-relative reusable scripts to Pass 2
    const p1Dir = store.ensureWorkerDir("s1-p1-lead");
    fs.writeFileSync(path.join(p1Dir, "disasm_main.asm"), "main:\n  ret\n", "utf-8");
    fs.mkdirSync(path.join(p1Dir, "recon"), { recursive: true });
    fs.writeFileSync(path.join(p1Dir, "recon", "rpc_client.py"), "import socket\n", "utf-8");
    fs.mkdirSync(path.join(dir, ".control"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".control", "s1-p1-lead.json"), "{\"workerToken\":\"secret\"}", "utf-8");

    const parsed = parseConcludeJson(
      JSON.stringify({
        confirmed_facts: [],
        credentials: [],
        internal_hosts: [],
        dead_ends: [],
        open_leads: [],
        artifact_refs: [
          "disasm_main.asm — objdump disassembly of target binary",
          { path: "recon/rpc_client.py", note: "working protobuf handshake client" },
          ".control/s1-p1-lead.json — must be rejected",
          "../outside_nonexistent.py — must be rejected",
          "does_not_exist.py",
        ],
      }),
    );
    assert.ok(parsed);
    ingestConcludeReport(parsed, store, { proxyPort: 9999 }, "s1-p1-lead", "test_conclude");
    const savedRefs = store.getArtifactRefs();
    assert.deepEqual(
      savedRefs.map((r) => r.path),
      ["workers/s1-p1-lead/disasm_main.asm", "workers/s1-p1-lead/recon/rpc_client.py"],
    );
    assert.equal(savedRefs[0].note, "objdump disassembly of target binary");
    assert.equal(savedRefs[1].note, "working protobuf handshake client");

    const p2WithRefs = buildTeamLeadInitialPrompt({
      challenge: ch,
      challengeDir: dir,
      store,
      preflight,
      workerDir: store.ensureWorkerDir("s1-p2-lead"),
      pass: 2,
      segment: 0,
      maxActiveWorkers: 2,
      maxWarmWorkers: 3,
      isContextResetRelay: false,
    });
    assert.match(p2WithRefs.prompt, /Reusable Pass 1 Artifacts & Scripts/);
    assert.match(p2WithRefs.prompt, /\.\.\/s1-p1-lead\/disasm_main\.asm.*objdump disassembly of target binary/);
    assert.match(p2WithRefs.prompt, /\.\.\/s1-p1-lead\/recon\/rpc_client\.py.*working protobuf handshake client/);
    assert.doesNotMatch(p2WithRefs.prompt, /\.control\/s1-p1-lead\.json/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("offline diagnostics and inspect remain 100% backward-compatible with historical runs containing legacy milestones and progress events", () => {
  const runDir = makeTempDir("fruit-legacy-compat-");
  try {
    const chDir = path.join(runDir, "legacy-01");
    const store = new ChallengeStateStore(chDir, makeChallenge("legacy-01"));
    store.registerContainerEpoch(["10.0.0.9:8080"]);
    // Simulate a legacy assets.json on disk that still has deprecated `milestones` and `primitives` fields
    const rawAssets = JSON.parse(fs.readFileSync(path.join(chDir, "assets.json"), "utf-8")) as Record<string, unknown>;
    rawAssets.milestones = [{ kind: "rce_or_shell", summary: "uid=0(root)", source: "sniffer:bash", epoch: 1, ts: 1000 }];
    rawAssets.primitives = [{ kind: "rce_or_shell", command: "id", summary: "uid=0(root)", workerId: "w1", epoch: 1, ts: 1000 }];
    fs.writeFileSync(path.join(chDir, "assets.json"), JSON.stringify(rawAssets, null, 2));

    // Simulate legacy progress events in events.jsonl
    appendRunEvent(runDir, {
      ts: 1000,
      level: "INFO",
      scope: "legacy-01",
      message: "progress(70pct) legacy",
      kind: "progress",
      data: { trigger: "70pct", granted: false, last_progress_age_sec: 120 },
    });
    appendRunEvent(runDir, {
      ts: 2000,
      level: "WARN",
      scope: "legacy-01",
      message: "0/1",
      kind: "attempt_end",
      data: { accepted: 0, expected: 1, progress_end_class: "STALLED", last_progress_age_sec: 950 },
    });

    const summaries = [
      {
        unique_code: "legacy-01",
        name: "Legacy",
        domain: "web" as const,
        flag_count: 1,
        accepted_flags: 0,
        elapsed_sec: 100,
        prompt_tokens: 1000,
        cached_tokens: 800,
        completion_tokens: 100,
        resets: 0,
        hot_forked: false,
        failure_tags: [],
      },
    ];
    const diag = buildRunDiagnostics(runDir, summaries);
    assert.ok(diag);
    writeRunSummary(runDir, summaries);
    assert.ok(fs.existsSync(path.join(runDir, "summary.md")));

    const inspectOut = formatChallengeInspectReport(chDir);
    assert.match(inspectOut, /Inspect: legacy-01/);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});
