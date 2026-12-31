import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAttemptBudget } from "../src/kernel/attempt_control.js";
import { buildRunDiagnostics, writeRunSummary } from "../src/kernel/report.js";
import {
  classifyProgressAtEnd,
  evaluateProgressRenewalGate,
  ProgressTracker,
} from "../src/kernel/progress_snapshot.js";
import { DualTrackScheduler } from "../src/kernel/scheduler.js";
import { ChallengeStateStore } from "../src/kernel/state_store.js";
import { TSecClient } from "../src/kernel/tsec_client.js";
import type { Challenge, ProgressEndClass } from "../src/kernel/types.js";
import { KernelWatchdog } from "../src/kernel/watchdog.js";
import { buildTeamLeadInitialPrompt, runTeamOrchestrator } from "../src/strategy/team.js";
import { extractMilestonesFromText } from "../src/pi-extensions/flag-sniffer.js";
import { makeTempDir, makeTestProfile } from "./helpers.js";
import { MockLlmServer, MockTSecServer } from "./mock-arena/server.js";
import { LocalLlmProxy } from "../src/kernel/llm_proxy.js";
import type { PiRpcWorker } from "../src/kernel/pi_runner.js";

function makeChallenge(code: string, flagCount = 1): Challenge {
  return {
    unique_code: code,
    name: "Progress Test",
    description: "Generic progress renewal target",
    flag_count: flagCount,
    correct_flag_count: 0,
    is_completed: false,
  };
}

test("progress renewal gate: deterministic progress grants; no evidence / model claim / stagnant / knowledge-only deny", () => {
  const dir = makeTempDir("fruit-progress-gate-");
  try {
    const store = new ChallengeStateStore(dir, makeChallenge("pg-01"));
    store.registerContainerEpoch(["127.0.0.1:18080"]);
    const tracker = new ProgressTracker({ store, startedAtMs: Date.now() - 5000, windowSec: 600 });
    // 目标相关高价值增量（里程碑 + 已验事实）→ 同时推进 goalScore 与 knowledgeScore
    store.recordMilestone({ kind: "auth_session", summary: "Admin session obtained", source: "w1" }, "w1");
    store.recordValidatedNode({
      type: "fact",
      title: "Admin session accepted by /panel",
      status: "confirmed",
      evidence_artifact: "HTTP/1.1 200 OK session=admin on /panel",
      author: "w1",
    });
    const snap = tracker.record(Date.now(), { persist: false });
    assert.ok(snap.window_delta.high_value_increments >= 1);
    assert.ok(snap.window_delta.goal_score_delta > 0);
    assert.ok(snap.window_delta.knowledge_score_delta > 0);
    assert.equal(snap.high_value_increments, snap.window_delta.high_value_increments);

    const granted = evaluateProgressRenewalGate({
      snapshot: snap,
      reasonerVerdict: "narrowing",
      isMultiFlag: false,
      bonusesUsed: 0,
      maxBonuses: 2,
      remainingHardCapMs: 600_000,
      remainingGlobalMs: 600_000,
    });
    assert.equal(granted.granted, true);

    // 模型 stagnant 一票否决即使有确定性增量
    const stagnant = evaluateProgressRenewalGate({
      snapshot: snap,
      reasonerVerdict: "stagnant",
      isMultiFlag: false,
      bonusesUsed: 0,
      maxBonuses: 2,
      remainingHardCapMs: 600_000,
      remainingGlobalMs: 600_000,
    });
    assert.equal(stagnant.granted, false);
    assert.equal(stagnant.reason, "reasoner_stagnant_veto");

    // 空窗口 + breakthrough/grant_time_extension 声明（无确定性证据）不得续期
    const emptyTracker = new ProgressTracker({ store, startedAtMs: Date.now(), windowSec: 600 });
    const emptySnap = emptyTracker.record(Date.now(), { persist: false });
    assert.equal(emptySnap.window_delta.high_value_increments, 0);
    const claimOnly = evaluateProgressRenewalGate({
      snapshot: emptySnap,
      reasonerVerdict: "breakthrough",
      grantTimeExtensionRequested: true,
      isMultiFlag: false,
      bonusesUsed: 0,
      maxBonuses: 2,
      remainingHardCapMs: 600_000,
      remainingGlobalMs: 600_000,
    });
    assert.equal(claimOnly.granted, false);
    assert.equal(claimOnly.reason, "model_claim_without_evidence");

    // 纯 knowledgeScore 增长（事实/端点）但 goalScore 不动不得触发续期
    const dir2 = makeTempDir("fruit-progress-knowledge-");
    try {
      const store2 = new ChallengeStateStore(dir2, makeChallenge("pg-02"));
      store2.registerContainerEpoch(["127.0.0.1:18081"]);
      const tracker2 = new ProgressTracker({ store: store2, startedAtMs: Date.now() - 1000, windowSec: 600 });
      store2.upsertEndpoint({ target_alias: "target_0", method: "GET", path: "/health", status: 200 });
      store2.recordValidatedNode({
        type: "fact",
        title: "Health returns 200",
        status: "confirmed",
        evidence_artifact: "HTTP/1.1 200 OK health=ok",
        author: "w1",
      });
      const snap2 = tracker2.record(Date.now(), { persist: false });
      assert.ok(snap2.window_delta.knowledge_score_delta > 0);
      assert.equal(snap2.window_delta.goal_score_delta, 0);
      const knowledgeOnly = evaluateProgressRenewalGate({
        snapshot: snap2,
        reasonerVerdict: "breakthrough",
        grantTimeExtensionRequested: true,
        isMultiFlag: false,
        bonusesUsed: 0,
        maxBonuses: 2,
        remainingHardCapMs: 600_000,
        remainingGlobalMs: 600_000,
      });
      assert.equal(knowledgeOnly.granted, false);
      assert.equal(knowledgeOnly.reason, "knowledge_only_no_goal_delta");
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("attempt budget progress renewal respects hard cap, global budget, and 2-bonus ceiling", () => {
  const dir = makeTempDir("fruit-progress-budget-");
  try {
    const store = new ChallengeStateStore(dir, makeChallenge("pb-01"));
    store.registerContainerEpoch(["127.0.0.1:18082"]);
    const startMs = Date.now() - 75_000;
    const tracker = new ProgressTracker({ store, startedAtMs: startMs, windowSec: 600 });
    store.recordMilestone({ kind: "file_leak", summary: "Read /etc/passwd via LFI", source: "w1" }, "w1");
    const profile = makeTestProfile({
      singleFlagWebTimeoutSec: 100,
      singleFlagProgressBonusSec: 60,
      totalBudgetSec: 600,
      endgameGraceSec: 10,
    });
    const bonusCalls: Array<{ reason: string; bonusSec: number; used: number }> = [];
    const budget = createAttemptBudget({
      profile,
      domain: "web",
      isMultiFlag: false,
      startMs,
      benchmarkStartMs: startMs,
      progressTracker: tracker,
      onSingleFlagBonus: (reason, bonusSec, used) => bonusCalls.push({ reason, bonusSec, used }),
    });
    const initialDeadline = budget.getDeadlineMs();
    const r1 = budget.evaluateProgressRenewal("test");
    assert.equal(r1.evaluated, true);
    assert.equal(r1.granted, true);
    assert.ok(budget.getDeadlineMs() > initialDeadline);
    assert.ok(budget.getDeadlineMs() <= budget.getHardCapMs());
    assert.ok(budget.getDeadlineMs() <= budget.getGlobalBudgetEndMs());

    const r2 = budget.evaluateProgressRenewal("test", startMs + 90_000);
    assert.equal(r2.granted, true);
    assert.ok(budget.getDeadlineMs() <= budget.getHardCapMs());
    assert.equal(bonusCalls.length, 2);

    const r3 = budget.evaluateProgressRenewal("test", startMs + 100_000);
    assert.equal(r3.granted, false);
    assert.ok(r3.reason === "bonus_cap_reached" || r3.reason === "single_flag_hard_cap");
    assert.equal(bonusCalls.length, 2);
    assert.ok(budget.getDeadlineMs() <= budget.getHardCapMs());
    assert.ok(budget.getDeadlineMs() <= budget.getGlobalBudgetEndMs());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 全局 totalBudgetSec 双闸：即使有确定性进展也不能越过全局截止
  const dirGlobal = makeTempDir("fruit-progress-global-");
  try {
    const store = new ChallengeStateStore(dirGlobal, makeChallenge("pb-02"));
    store.registerContainerEpoch(["127.0.0.1:18083"]);
    const startMs = Date.now() - 75_000;
    const tracker = new ProgressTracker({ store, startedAtMs: startMs, windowSec: 600 });
    store.recordMilestone({ kind: "rce_or_shell", summary: "Shell via SSTI", source: "w1" }, "w1");
    const profile = makeTestProfile({
      singleFlagWebTimeoutSec: 100,
      singleFlagProgressBonusSec: 60,
      totalBudgetSec: 85,
      endgameGraceSec: 5,
    });
    const budget = createAttemptBudget({
      profile,
      domain: "web",
      isMultiFlag: false,
      startMs,
      benchmarkStartMs: startMs,
      progressTracker: tracker,
    });
    const initialDeadline = budget.getDeadlineMs();
    const res = budget.evaluateProgressRenewal("test");
    assert.equal(res.granted, false);
    assert.equal(budget.getDeadlineMs(), initialDeadline);
    assert.ok(budget.getDeadlineMs() <= budget.getGlobalBudgetEndMs());
  } finally {
    fs.rmSync(dirGlobal, { recursive: true, force: true });
  }
});

test("progress snapshot records lastProgressAgeSec and terminal class without touching acceptance", () => {
  const dir = makeTempDir("fruit-progress-age-");
  try {
    const ch = makeChallenge("pa-01");
    const store = new ChallengeStateStore(dir, ch);
    const oldTracker = new ProgressTracker({ store, startedAtMs: Date.now() - 1_000_000, windowSec: 600 });
    const staleSnap = oldTracker.record(Date.now(), { persist: false });
    assert.ok(staleSnap.last_progress_age_sec > 900);
    assert.equal(classifyProgressAtEnd(staleSnap.last_progress_age_sec), "STALLED");

    store.recordMilestone({ kind: "auth_session", summary: "valid cookie", source: "w1" }, "w1");
    const freshTracker = new ProgressTracker({ store, startedAtMs: Date.now(), windowSec: 600 });
    const freshSnap = freshTracker.record(Date.now(), { persist: false });
    assert.ok(freshSnap.last_progress_age_sec < 300);
    assert.equal(classifyProgressAtEnd(freshSnap.last_progress_age_sec), "APPROACHING");
    assert.equal(classifyProgressAtEnd(600), "ACTIVE");

    const jsonPath = path.join(store.artifactsDir, "progress_snapshot.json");
    freshTracker.record(Date.now());
    assert.ok(fs.existsSync(jsonPath));
    const persisted = JSON.parse(fs.readFileSync(jsonPath, "utf-8")) as { last_progress_age_sec: number };
    assert.ok(persisted.last_progress_age_sec >= 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("team Pass 1 writes handoff and Pass 2 first prompt preserves verified facts/creds/dead-ends while excluding open hypotheses; budget checkpoint is evaluated", async () => {
  const dir = makeTempDir("fruit-team-progress-");
  const ch = makeChallenge("team-handoff-01");
  const store = new ChallengeStateStore(dir, ch);
  const preflight = { domain: "web" as const, briefing: "Target: http://127.0.0.1:8080", downloadedFiles: [] };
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
    assert.equal(store.retireHypothesis(deadHyp.id, { evidence_artifact: fact.id, reason: "proven false", excluded_scope: "SSTI probe against /preview using plain context", failure_class: "no_observable_effect", target_scope: "/preview" }).retired, true);
    assert.ok(hyp.id);
    store.upsertCredential(
      { kind: "password", principal: "admin", secret: "ADMIN_SECRET_42", scope: "target_0/panel", source: "conclude" },
      "w1",
    );

    let checkpointCalls = 0;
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
      evaluateBudgetCheckpoint: () => { checkpointCalls += 1; },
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
          shutdown: async () => { running = false; },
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
    assert.ok(checkpointCalls >= 1, "team loop must invoke budget progress checkpoint evaluation");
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
    assert.match(p2.prompt, /Prior Pass Lead Handoff/);
    assert.doesNotMatch(p2.prompt, /UNVERIFIED_OPEN_HYPOTHESIS_MUST_NOT_LEAK/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("terminal unfinished completed/timeout records lastProgressAgeSec and class in summary/events/diagnostics without altering acceptance", async () => {
  const dir = makeTempDir("fruit-terminal-progress-");
  const mockTsec = new MockTSecServer("test-token");
  const tsecUrl = await mockTsec.start();
  const mockLlm = new MockLlmServer([{ content: "ok" }]);
  const llmUrl = await mockLlm.start();
  const client = new TSecClient({ baseUrl: tsecUrl, token: "test-token", hosted: false, closeBackoffMs: [10] });
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: llmUrl, apiKeys: ["sk-test"], hosted: false });
  await proxy.start();
  const watchdog = new KernelWatchdog(client);
  try {
    const scheduler = new DualTrackScheduler({
      client,
      proxy,
      watchdog,
      profile: makeTestProfile({ model: "fast-worker", orchestration: "team", singleFlagWebTimeoutSec: 60 }),
      runsDir: dir,
      onlyCodes: ["web-01"],
      strategy: {
        preflight: async (_ch, started) => ({
          domain: "web",
          briefing: `Target: ${started.container_addr.join(",")}`,
          downloadedFiles: [],
        }),
        runTeamSession: async (ctx) => {
          ctx.store.recordMilestone({ kind: "auth_session", summary: "admin session token accepted", source: "stub" }, "stub");
          return { exitReason: "completed", shouldParkForPass2: false, spawns: 0, forks: 0, messages: 0, hotForked: false };
        },
      },
    });
    const summaries = await scheduler.runAll();
    const summary = summaries.find((s) => s.unique_code === "web-01");
    assert.ok(summary);
    assert.equal(summary.accepted_flags, 0);
    assert.ok(typeof summary.last_progress_age_sec === "number");
    assert.ok((summary.last_progress_age_sec ?? 9999) < 300);
    assert.equal(summary.progress_end_class, "APPROACHING");
    assert.equal("APPROACHING" as ProgressEndClass, summary.progress_end_class);

    const eventsPath = path.join(dir, "events.jsonl");
    const events = fs
      .readFileSync(eventsPath, "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { kind?: string; scope?: string; data?: Record<string, unknown> });
    const endEv = events.find((e) => e.kind === "attempt_end" && e.scope === "web-01");
    assert.ok(endEv?.data);
    assert.equal(endEv?.data?.progress_end_class, "APPROACHING");
    assert.ok(typeof endEv?.data?.last_progress_age_sec === "number");
    assert.equal(endEv?.data?.accepted, 0);

    const diag = buildRunDiagnostics(dir, summaries);
    assert.ok(diag.progress);
    assert.equal(diag.progress?.endClasses.APPROACHING, 1);
    assert.ok((diag.progress?.maxLastProgressAgeSec ?? -1) >= 0);
    writeRunSummary(dir, summaries);
    const md = fs.readFileSync(path.join(dir, "summary.md"), "utf-8");
    assert.match(md, /Progress Snapshots & Renewals/);
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    await mockTsec.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("attempt budget expiry checkpoint fires before team exit window AND flag-sniffer detects JSON auth milestones", () => {
  const dir = makeTempDir("fruit-expiry-reach-");
  try {
    const store = new ChallengeStateStore(dir, makeChallenge("exp-01"));
    store.registerContainerEpoch(["127.0.0.1:18089"]);
    const startMs = 1_000_000;
    const tracker = new ProgressTracker({ store, startedAtMs: startMs, windowSec: 600 });
    const profile = makeTestProfile({
      singleFlagWebTimeoutSec: 1800,
      singleFlagProgressBonusSec: 600,
      totalBudgetSec: 7200,
      endgameGraceSec: 10,
    });
    const budget = createAttemptBudget({
      profile,
      domain: "web",
      isMultiFlag: false,
      startMs,
      benchmarkStartMs: startMs,
      progressTracker: tracker,
    });
    const initialDeadline = budget.getDeadlineMs();
    // 70pct and 90pct happen with no progress yet
    assert.equal(budget.evaluateProgressRenewal("team_turn", startMs + 1265_000).granted, false);
    assert.equal(budget.evaluateProgressRenewal("team_turn", startMs + 1625_000).granted, false);
    // Late milestone arrives at +1700s; expiry checkpoint must fire BEFORE team's 23s exit cutoff (at deadline - 45s = +1755s)!
    store.recordMilestone({ kind: "auth_session", summary: "Admin session claim observed", source: "sniffer" }, "w1");
    const beforeExitCutoff = budget.evaluateProgressRenewal("team_expiry", initialDeadline - 35_000);
    assert.equal(beforeExitCutoff.evaluated, true, "expiry checkpoint must be reachable before team exit cutoff");
    assert.equal(beforeExitCutoff.trigger, "expiry");
    assert.equal(beforeExitCutoff.granted, true);
    assert.equal(budget.getDeadlineMs(), initialDeadline + 600_000);

    // Strict 3-segment JWT token triggers auth_session, while public user JSON fields ("role":"admin" / "isAdmin":true) MUST NOT false-positive
    const jwtMilestones = extractMilestonesFromText(
      `{"ok":true,"token":"eyJhbGciOiJIUzI1NiJ9.eyJ1aWQiOjEsInJvbGUiOiJhZG1pbiJ9.sig1234567890"}`,
    );
    assert.ok(jwtMilestones.some((m) => m.kind === "auth_session"));
    assert.equal(extractMilestonesFromText(`{"users":[{"username":"admin","role":"admin"}]}`).length, 0);
    assert.equal(extractMilestonesFromText(`{"user":"alice","isAdmin":true}`).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});