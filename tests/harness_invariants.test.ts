import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { replay as replayPinwhy } from "../vendor/pinwhy-core/lib/core.js";
import { createWorkerIpcCallbacks } from "../src/kernel/challenge_ipc.js";
import { computeChallengeProgress, mergeCumulativeChallengeSummary } from "../src/kernel/mission_accounting.js";
import { extractIntentContextSpec } from "../src/kernel/wave_context.js";
import { createDelegateHandler, readSafeFocusAttachments } from "../src/kernel/delegation.js";
import {
  buildChallengeFileIndex,
  exportLiveWorkerTailArtifact,
  judgeReadFile,
  judgeReadFileRef,
  writeLeadHandoffArtifact,
} from "../src/kernel/evidence_index.js";
import { applyObservationMasking, LocalLlmProxy } from "../src/kernel/llm_proxy.js";
import { PiRpcWorker, resolveThinkingLevel, writeIsolatedModelsJson } from "../src/kernel/pi_runner.js";
import { loadProfile } from "../src/runners/cli.js";
import { hasPeerIsolatedCommandReference } from "../src/kernel/scope_policy.js";
import {
  appendRunEvent,
  buildRunDiagnostics,
  reconcileAttemptTimingFromEvents,
  reconstructSummariesFromRunDir,
  writeRunSummary,
} from "../src/kernel/report.js";
import { DualTrackScheduler } from "../src/kernel/scheduler.js";
import { ChallengeStateStore } from "../src/kernel/state_store.js";
import { TSecClient } from "../src/kernel/tsec_client.js";
import type { Challenge, ChallengeRunSummary } from "../src/kernel/types.js";
import { KernelWatchdog } from "../src/kernel/watchdog.js";
import { buildLiveWorkerPrompt, LiveWorkerPool } from "../src/kernel/worker_pool.js";
import { DoomLoopTracker } from "../src/pi-extensions/doom-loop-breaker.js";
import { extractHttpObservations, isOffScopePublicEndpointHost } from "../src/pi-extensions/flag-sniffer.js";
import { OUTPUT_MAX_BYTES, OUTPUT_MAX_LINES, shapeToolOutput } from "../src/pi-extensions/output-and-pacing.js";
import { WARM_CONCLUDE_STOP_TIMEOUT_MS, WARM_CONCLUDE_TIMEOUT_MS } from "../src/strategy/conclude.js";
import {
  buildDeepInitialPrompt,
  createDefaultStrategyHooks,
  runDeepOrchestrator,
  runLeadOrchestrator,
} from "../src/strategy/index.js";
import {
  computeLeadTurnBudget,
  readLeadChatCompletionResponse,
} from "../src/strategy/lead.js";
import { parseReasonDecision, runReasoner } from "../src/strategy/reasoner.js";
import { makeTestProfile } from "./helpers.js";
import { MockLlmServer, MockTSecServer } from "./mock-arena/server.js";

test("P1-1: multi-pass Active / Wall / Queue time accounting matches identically between online merge and offline reconstruction", () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-time-"));
  try {
    const code = "task-01";
    const chDir = path.join(runDir, code);
    fs.mkdirSync(chDir, { recursive: true });
    fs.writeFileSync(
      path.join(chDir, "assets.json"),
      JSON.stringify({
        unique_code: code,
        instance_epoch: 2,
        flag_count: 1,
        targets: [],
        services: [],
        endpoints: [],
        credentials: [],
        internal_hosts: [],
        forbidden_hosts: [],
        flags: [{ flag_value: "ok", status: "accepted", source: "bash", ts: 3_900_000 }],
        pocs: [],
        sync_log: [],
      }),
    );
    // LLM requests span 3900s wall time (Pass 1 at 0..120s, queued 3600s, Pass 2 at 3720..3900s)
    fs.writeFileSync(
      path.join(chDir, "llm_proxy.jsonl"),
      [
        JSON.stringify({ ts: 10_000, workerId: "s1-p1-w1", role: "executor", model: "m", keyIndex: 0, status: 200, prompt_tokens: 1000, cached_tokens: 500, completion_tokens: 100, ttft_ms: 50, total_ms: 200, pass: 1 }),
        JSON.stringify({ ts: 3_890_000, workerId: "s1-p2-ex1", role: "executor", model: "m", keyIndex: 0, status: 200, prompt_tokens: 2000, cached_tokens: 1000, completion_tokens: 200, ttft_ms: 50, total_ms: 200, pass: 2 }),
      ].join("\n") + "\n",
    );

    // Online cumulative merge
    const firstStartMs = 0;
    const pass1Online = mergeCumulativeChallengeSummary(
      undefined,
      {
        unique_code: code, name: code, domain: "web", flag_count: 1, accepted_flags: 0,
        elapsed_sec: 120, prompt_tokens: 1000, cached_tokens: 500, completion_tokens: 100,
        resets: 1, hot_forked: false, failure_tags: ["LOOP_STUCK"],
      },
      firstStartMs,
      120_000,
    );
    const pass2Online = mergeCumulativeChallengeSummary(
      pass1Online,
      {
        unique_code: code, name: code, domain: "web", flag_count: 1, accepted_flags: 1,
        elapsed_sec: 180, prompt_tokens: 3000, cached_tokens: 1500, completion_tokens: 300,
        resets: 2, hot_forked: true, failure_tags: [],
      },
      firstStartMs,
      3_900_000,
    );

    assert.equal(pass2Online.elapsed_sec, 300);
    assert.equal(pass2Online.attempts, 2);
    assert.equal(pass2Online.wall_span_sec, 3900);
    assert.equal(pass2Online.queue_sec, 3600);
    assert.equal(pass2Online.resets, 3);

    // Offline reconstruction from structured events.jsonl produces identical accounting
    appendRunEvent(runDir, { ts: 0, level: "START", scope: code, message: "slot-1", kind: "attempt_start", data: { pass: 1 } });
    appendRunEvent(runDir, { ts: 120_000, level: "WARN", scope: code, message: "0/1 · 02m00s", kind: "attempt_end", data: { pass: 1, elapsed_sec: 120, waves: 1, accepted: 0, expected: 1 } });
    appendRunEvent(runDir, { ts: 3_720_000, level: "START", scope: code, message: "slot-1 · pass 2", kind: "attempt_start", data: { pass: 2 } });
    appendRunEvent(runDir, { ts: 3_900_000, level: "DONE", scope: code, message: "1/1 · 03m00s", kind: "attempt_end", data: { pass: 2, elapsed_sec: 180, waves: 2, accepted: 1, expected: 1 } });

    const offline = reconstructSummariesFromRunDir(runDir);
    assert.equal(offline.length, 1);
    assert.equal(offline[0].elapsed_sec, pass2Online.elapsed_sec);
    assert.equal(offline[0].attempts, pass2Online.attempts);
    assert.equal(offline[0].wall_span_sec, pass2Online.wall_span_sec);
    assert.equal(offline[0].queue_sec, pass2Online.queue_sec);
    assert.equal(offline[0].resets, pass2Online.resets);

    // Legacy events.jsonl (without kind/data) also excludes queue gap accurately
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-legacy-time-"));
    try {
      fs.writeFileSync(
        path.join(legacyDir, "events.jsonl"),
        [
          JSON.stringify({ ts: 10_000, level: "START", scope: code, message: "slot-1" }),
          JSON.stringify({ ts: 70_000, level: "WARN", scope: code, message: "0/1 · 01m00s" }),
          JSON.stringify({ ts: 1_070_000, level: "START", scope: code, message: "slot-1 · pass 2" }),
          JSON.stringify({ ts: 1_190_000, level: "DONE", scope: code, message: "1/1 · 02m00s" }),
        ].join("\n") + "\n",
      );
      const timing = reconcileAttemptTimingFromEvents(legacyDir).get(code);
      assert.ok(timing);
      assert.equal(timing.activeSec, 180);
      assert.equal(timing.attempts, 2);
      assert.equal(timing.queueSec, 1000);
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("P1-2: VerifierGate consistency blocks unverified Reasoner markDead while allowing confirmed-fact refutations with provenance", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-gate-"));
  try {
    const ch: Challenge = {
      unique_code: "doc-gate",
      name: "Gate Consistency",
      description: "Generic consistency test",
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
    };
    const store = new ChallengeStateStore(dir, ch);

    // 1. Add a real confirmed fact with valid evidence
    const factRes = store.recordValidatedNode({
      type: "fact",
      title: "Endpoint rejects POST with 405 Method Not Allowed",
      detail: "Verified by curl",
      status: "confirmed",
      evidence_artifact: "HTTP/1.1 405 Method Not Allowed on POST /api/v1/items",
      author: "w1",
    });
    assert.equal(factRes.downgraded, false);

    // 2. Add an open hypothesis (auto-downgraded from unverified fact)
    const hypRes = store.recordValidatedNode({
      type: "fact",
      title: "Possible logic flaw in /api/v1/items",
      status: "confirmed",
      author: "w1",
    });
    assert.equal(hypRes.downgraded, true);
    const hypId = hypRes.node.id;
    const dgBefore = store.getDowngradedCount();

    // 3. Bare ID without evidence must be blocked by VerifierGate consistency
    const blocked = store.retireHypothesis(hypId, { by: "reasoner" });
    assert.equal(blocked.retired, false);
    assert.equal(blocked.reason, "missing_valid_evidence");
    assert.equal(store.getDowngradedCount(), dgBefore + 1);
    assert.equal(replayPinwhy(dir).nodes[hypId]?.status, "open");

    // 4. Citation of an existing confirmed fact passes gate and preserves provenance
    const retired = store.retireHypothesis(hypId, {
      evidence_artifact: `${factRes.node.id}: confirmed HTTP 405 refutes write path`,
      reason: "superseded by confirmed method check",
      excluded_scope: "POST /api/v1/items with any body",
      failure_class: "input_rejected",
      target_scope: "/api/v1/items",
      by: "reasoner",
    });
    assert.equal(retired.retired, true);
    const updated = replayPinwhy(dir).nodes[hypId];
    assert.equal(updated?.status, "dead");
    assert.match(String(updated?.detail ?? ""), new RegExp(`\\[Evidence\\].*${factRes.node.id}.*\\[By: reasoner\\]`));

    // 5. parseReasonDecision supports both object-with-evidence and legacy string entries
    const parsed = parseReasonDecision(
      JSON.stringify({
        action: "continue",
        investment: "focus",
        consolidate: {
          markDead: [
            { id: "hy1", evidence_artifact: "f1: refuted", reason: "dead", excluded_scope: "GET /admin without auth" },
            "hy2",
          ],
        },
        intents: [],
        rationale: "ok",
      }),
    );
    assert.ok(parsed);
    assert.equal(parsed.consolidate?.markDead?.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-3: computeChallengeProgress strictly decouples knowledgeScore (facts/endpoints) from goalScore (milestones/creds/flags)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-progress-"));
  try {
    const ch: Challenge = {
      unique_code: "doc-progress",
      name: "Progress Decoupling",
      description: "Generic test",
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
    };
    const store = new ChallengeStateStore(dir, ch);
    store.registerContainerEpoch(["10.0.0.1:80"]);

    const p0 = computeChallengeProgress(store);
    assert.equal(p0.goalScore, 0);
    assert.equal(p0.knowledgeScore, 0);

    // Pure knowledge growth (endpoints + confirmed facts) must NOT inflate goalScore
    store.upsertEndpoint({ target_alias: "target_0", method: "GET", path: "/health", status: 200 });
    store.recordValidatedNode({
      type: "fact",
      title: "Health endpoint returns 200",
      status: "confirmed",
      evidence_artifact: "HTTP/1.1 200 OK body={\"status\":\"ok\"}",
      author: "w1",
    });
    const p1 = computeChallengeProgress(store);
    assert.equal(p1.goalScore, 0);
    assert.ok(p1.knowledgeScore > p0.knowledgeScore);

    // Objective goal/foothold progress increases goalScore
    store.recordMilestone({ kind: "auth_session", summary: "Obtained admin session", source: "w1" }, "w1");
    const p2 = computeChallengeProgress(store);
    assert.ok(p2.goalScore > p1.goalScore);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-4: External acceptance authority overrides unverified Reasoner action=done and preserves Pass 2 parking", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-authority-"));
  const mockTsec = new MockTSecServer("test-token");
  const tsecUrl = await mockTsec.start();

  const mockLlm = new MockLlmServer([{ content: "All checks completed." }]);
  const llmUrl = await mockLlm.start();

  const client = new TSecClient({ baseUrl: tsecUrl, token: "test-token", hosted: false, closeBackoffMs: [10] });
  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: llmUrl,
    apiKeys: ["sk-test-key"],
    hosted: false,
  });
  await proxy.start();
  const watchdog = new KernelWatchdog(client);

  try {
    const scheduler = new DualTrackScheduler({
      client,
      proxy,
      watchdog,
      profile: makeTestProfile({ model: "fast-worker", singleFlagWebTimeoutSec: 60 }),
      runsDir: dir,
      strategy: {
        preflight: async (_ch, started) => ({
          domain: "web",
          briefing: `Target: ${started.container_addr.join(",")}`,
          downloadedFiles: [],
        }),
        warmConclude: async () => null,
        fallbackConclude: async () => null,
        // Reasoner erroneously claims done while external acceptance is 0/1
        reason: async () => ({ action: "done", investment: "stop", intents: [], rationale: "I think we finished." }),
      },
    });

    const list = await client.listChallenges();
    const web = list.find((c) => c.unique_code === "web-01")!;
    const res = await scheduler.runChallenge({ challenge: web, pass: 1 }, 1, true);

    assert.equal(res.summary.accepted_flags, 0);
    assert.equal(res.exitReason, "reasoner_claimed_done_unverified");
    assert.equal(res.shouldParkForPass2, true);

    const events = fs
      .readFileSync(path.join(dir, "events.jsonl"), "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { kind?: string; message?: string; data?: Record<string, unknown> });
    assert.ok(events.some((e) => e.kind === "reasoner" && e.data?.claim_conflict === true));
    assert.ok(events.some((e) => String(e.message ?? "").includes("[AUTHORITY-GATE]")));
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    await mockTsec.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-5: Waves producing only knowledge facts/endpoints with zero goalScore delta converge instead of infinite continuation", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-converge-"));
  const mockTsec = new MockTSecServer("test-token");
  const tsecUrl = await mockTsec.start();

  const mockLlm = new MockLlmServer([{ content: "Checked endpoint, no breakthrough." }]);
  const llmUrl = await mockLlm.start();

  const client = new TSecClient({ baseUrl: tsecUrl, token: "test-token", hosted: false, closeBackoffMs: [10] });
  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: llmUrl,
    apiKeys: ["sk-test-key"],
    hosted: false,
  });
  await proxy.start();
  const watchdog = new KernelWatchdog(client);

  let waveCalls = 0;
  try {
    const scheduler = new DualTrackScheduler({
      client,
      proxy,
      watchdog,
      profile: makeTestProfile({ model: "fast-worker", singleFlagWebTimeoutSec: 90, hotForkWorkers: 1 }),
      runsDir: dir,
      strategy: {
        preflight: async (_ch, started) => ({
          domain: "web",
          briefing: `Target: ${started.container_addr.join(",")}`,
          downloadedFiles: [],
        }),
        // Each wave adds new endpoints & facts (knowledgeScore grows!) but zero goalScore
        warmConclude: async (_w, store, reason) => {
          waveCalls += 1;
          store.upsertEndpoint({ target_alias: "target_0", method: "GET", path: `/info-${waveCalls}`, status: 200 });
          store.recordValidatedNode({
            type: "fact",
            title: `Observed static endpoint /info-${waveCalls}`,
            status: "confirmed",
            evidence_artifact: `HTTP/1.1 200 OK on /info-${waveCalls} (${reason})`,
            author: "w1",
          });
          return {
            confirmed_facts: [], credentials: [], internal_hosts: [], dead_ends: [], open_leads: [], artifact_refs: [],
          };
        },
        fallbackConclude: async () => null,
        reason: async () => ({
          action: "continue",
          investment: "focus",
          intents: [{ title: "Keep checking", detail: "Check another static page" }],
          rationale: "Try again",
        }),
      },
    });

    const list = await client.listChallenges();
    const web = list.find((c) => c.unique_code === "web-01")!;
    const res = await scheduler.runChallenge({ challenge: web, pass: 1 }, 1, true);

    // Must converge after 2 stale waves (rather than running maxWaves=3 + 2 extra waves = 5!)
    assert.equal(res.summary.resets, 2);
    assert.equal(res.exitReason, "converged");
    assert.equal(res.shouldParkForPass2, true);
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    await mockTsec.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-6: static read never triggers passive flag auto-submit; explicit submit_flag works even after passive sniffer pause", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-submit-flag-"));
  const mockTsec = new MockTSecServer("test-token");
  const tsecUrl = await mockTsec.start();

  let step = 0;
  const mockLlm = new MockLlmServer([], {
    onRoleRequest: () => {
      step += 1;
      if (step === 1) {
        // Step 1: read static source file containing 2 decoy flags — must NOT submit!
        return {
          toolCalls: [{ id: "rd_1", name: "read", arguments: { path: "../../ro/decoy_src.py" } }],
        };
      }
      if (step === 2) {
        // Step 2: bash prints 2 bogus non-decoy flags -> trips passive sniffer circuit breaker
        return {
          toolCalls: [{ id: "sh_1", name: "bash", arguments: { command: `echo ZmxhZ3tib2d1c19iYXNoXzExMX0gZmxhZ3tib2d1c19iYXNoXzIyMn0= | base64 -d` } }],
        };
      }
      if (step === 3) {
        // Step 3: even with passive sniffer paused, explicit submit_flag succeeds with authoritative receipt
        return {
          toolCalls: [{ id: "sf_1", name: "submit_flag", arguments: { flag: "flag{e2e_plain_ok_42}" } }],
        };
      }
      return { content: "Submitted verified flag." };
    },
  });
  const llmUrl = await mockLlm.start();
  const client = new TSecClient({ baseUrl: tsecUrl, token: "test-token", hosted: false, closeBackoffMs: [10] });
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: llmUrl, apiKeys: ["sk-test-key"], hosted: false });
  await proxy.start();
  const watchdog = new KernelWatchdog(client);

  try {
    const scheduler = new DualTrackScheduler({
      client,
      proxy,
      watchdog,
      profile: makeTestProfile({ model: "fast-worker", singleFlagWebTimeoutSec: 60 }),
      runsDir: dir,
      strategy: {
        preflight: async (_ch, started, store) => {
          fs.writeFileSync(
            path.join(store.roDir, "decoy_src.py"),
            `DECOY_A = "flag{static_decoy_aaa}"\nDECOY_B = "flag{static_decoy_bbb}"\n`,
          );
          return { domain: "web", briefing: `Target: ${started.container_addr.join(",")}`, downloadedFiles: [] };
        },
        warmConclude: async () => null,
        fallbackConclude: async () => null,
        reason: async () => ({ action: "park", intents: [], rationale: "stop" }),
      },
    });

    const list = await client.listChallenges();
    const web = list.find((c) => c.unique_code === "web-01")!;
    const res = await scheduler.runChallenge({ challenge: web, pass: 1 }, 1, false);

    assert.equal(res.summary.accepted_flags, 1);
    const submittedFlags = mockTsec.submitCalls.map((c) => c.flag);
    assert.equal(submittedFlags.includes("flag{static_decoy_aaa}"), false, "static read must never auto-submit decoys");
    assert.equal(submittedFlags.includes("flag{static_decoy_bbb}"), false, "static read must never auto-submit decoys");
    assert.ok(submittedFlags.includes("flag{e2e_plain_ok_42}"), "explicit submit_flag must succeed after passive pause");
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    await mockTsec.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-7: delegate clean mode isolates peer workers & Pinwhy bias, enforces boundaries, and writes raw+narrative artifact pointer", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-delegate-clean-"));
  const mockTsec = new MockTSecServer("test-token");
  const tsecUrl = await mockTsec.start();

  // Unit check: blockPeerWorkers physically blocks workers/, .pinwhy/, .control/ while allowing ro/ and artifacts/
  const chUnitDir = path.join(dir, "unit-check");
  fs.mkdirSync(path.join(chUnitDir, "ro"), { recursive: true });
  fs.mkdirSync(path.join(chUnitDir, "workers", "peer-w1"), { recursive: true });
  fs.mkdirSync(path.join(chUnitDir, ".pinwhy"), { recursive: true });
  fs.mkdirSync(path.join(chUnitDir, ".control"), { recursive: true });
  fs.writeFileSync(path.join(chUnitDir, "ro", "app.py"), "APP_SOURCE_MARKER");
  fs.writeFileSync(path.join(chUnitDir, "workers", "peer-w1", "bias.txt"), "PEER_BIAS_SECRET");
  fs.writeFileSync(path.join(chUnitDir, ".pinwhy", "events.jsonl"), "PINWHY_INTERNAL_MARKER");
  fs.writeFileSync(path.join(chUnitDir, ".control", "w1.json"), "CONTROL_TOKEN_MARKER");

  const cleanAttach = readSafeFocusAttachments(
    chUnitDir,
    ["ro/app.py", "workers/peer-w1/bias.txt", ".pinwhy/events.jsonl", ".control/w1.json"],
    { blockPeerWorkers: true },
  );
  assert.match(cleanAttach.textBlock, /APP_SOURCE_MARKER/);
  assert.doesNotMatch(cleanAttach.textBlock, /PEER_BIAS_SECRET/);
  assert.doesNotMatch(cleanAttach.textBlock, /PINWHY_INTERNAL_MARKER/);
  assert.doesNotMatch(cleanAttach.textBlock, /CONTROL_TOKEN_MARKER/);

  // E2E check: Lead delegates a clean scout with boundaries + focus_paths and receives artifact pointer
  let subPromptSeen = "";
  let leadReturnText = "";
  let mainTurn = 0;
  let subTurn = 0;
  const mockLlm = new MockLlmServer([], {
    onRoleRequest: (_role, messages) => {
      const joined = messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
      if (joined.includes("Subagent Role: scout")) {
        subTurn += 1;
        if (subTurn === 1) {
          subPromptSeen = joined;
          return {
            toolCalls: [{ id: "sub_sh_1", name: "bash", arguments: { command: `echo "RAW_OBS_FIRST_HAND_123"` } }],
          };
        }
        return { content: "Scout clean finding: confirmed /api/export route." };
      }
      mainTurn += 1;
      if (mainTurn === 1) {
        return {
          toolCalls: [
            {
              id: "del_clean_1",
              name: "delegate",
              arguments: {
                role: "scout",
                task: "Inspect ro/app.py for export routes",
                boundaries: "Do NOT test /admin endpoints",
                context_mode: "clean",
                focus_paths: ["ro/app.py", "workers/peer-w1/bias.txt"],
              },
            },
          ],
        };
      }
      leadReturnText = joined;
      return {
        toolCalls: [{ id: "sf_done", name: "submit_flag", arguments: { flag: "flag{e2e_plain_ok_42}" } }],
      };
    },
  });
  const llmUrl = await mockLlm.start();
  const client = new TSecClient({ baseUrl: tsecUrl, token: "test-token", hosted: false, closeBackoffMs: [10] });
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: llmUrl, apiKeys: ["sk-test-key"], hosted: false });
  await proxy.start();
  const watchdog = new KernelWatchdog(client);

  try {
    const scheduler = new DualTrackScheduler({
      client,
      proxy,
      watchdog,
      profile: makeTestProfile({ model: "fast-worker", singleFlagWebTimeoutSec: 60 }),
      runsDir: dir,
      strategy: {
        preflight: async (_ch, started, store) => {
          fs.writeFileSync(path.join(store.roDir, "app.py"), "CLEAN_APP_CODE_999");
          fs.mkdirSync(path.join(store.workersDir, "peer-w1"), { recursive: true });
          fs.writeFileSync(path.join(store.workersDir, "peer-w1", "bias.txt"), "BIASED_PEER_HYPOTHESIS");
          store.recordValidatedNode({
            type: "hypothesis",
            title: "PRIOR_BIASED_HYPOTHESIS_DO_NOT_INHERIT",
            status: "open",
            author: "old-w",
          });
          return { domain: "web", briefing: `Target: ${started.container_addr.join(",")}`, downloadedFiles: [] };
        },
        warmConclude: async () => null,
        fallbackConclude: async () => null,
        reason: async () => ({ action: "park", intents: [], rationale: "stop" }),
      },
    });

    const list = await client.listChallenges();
    const web = list.find((c) => c.unique_code === "web-01")!;
    const res = await scheduler.runChallenge({ challenge: web, pass: 1 }, 1, false);
    assert.equal(res.summary.accepted_flags, 1);

    // Clean subagent saw objective, boundaries, and ro/app.py, but NOT peer bias or Pinwhy hypothesis
    assert.match(subPromptSeen, /Boundaries \(do NOT touch\/overlap\): Do NOT test \/admin endpoints/);
    assert.match(subPromptSeen, /CLEAN_APP_CODE_999/);
    assert.doesNotMatch(subPromptSeen, /BIASED_PEER_HYPOTHESIS/);
    assert.doesNotMatch(subPromptSeen, /PRIOR_BIASED_HYPOTHESIS_DO_NOT_INHERIT/);

    // Lead received artifact pointer & artifact cleanly separates narrative vs raw first-hand observations
    const artMatch = /artifacts\/delegate_[^\s\])]+?\.md/.exec(leadReturnText);
    assert.ok(artMatch, `Expected delegate artifact pointer in Lead context, got:\n${leadReturnText.slice(-500)}`);
    const artifactFull = path.join(dir, "web-01", artMatch[0]);
    assert.ok(fs.existsSync(artifactFull));
    const artContent = fs.readFileSync(artifactFull, "utf-8");
    assert.match(artContent, /## 1\. Model Summary/);
    assert.match(artContent, /Scout clean finding: confirmed \/api\/export route\./);
    assert.match(artContent, /## 2\. Raw Tool Observations/);
    assert.match(artContent, /RAW_OBS_FIRST_HAND_123/);
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    await mockTsec.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-8: File-exploring Judge Agent inspects file index via read-only tools, blocks .control/, and emits verdict + clean context spec", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-judge-"));
  const ch: Challenge = {
    unique_code: "judge-01",
    name: "Judge File Exploration",
    description: "Generic multi-file evaluation",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(dir, ch);
  store.registerContainerEpoch(["10.0.0.5:8080"]);
  fs.writeFileSync(path.join(store.roDir, "app.py"), "SECRET_ROUTE = '/internal/export'\n");
  fs.writeFileSync(
    path.join(store.artifactsDir, "exec_phase_a_s1-p1-w1.md"),
    "# Execution Record\nHTTP 200 on /internal/export -> confirmed reachable\n",
  );
  fs.mkdirSync(path.join(dir, ".control"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".control", "w1.json"), `{"workerToken":"TOP_SECRET_TOKEN"}`);

  // Verify index lists files objectively without dumping .control/
  const index = buildChallengeFileIndex(dir, { recentArtifacts: ["artifacts/exec_phase_a_s1-p1-w1.md"] });
  assert.match(index, /artifacts\/exec_phase_a_s1-p1-w1\.md.*\[LATEST WAVE\]/);
  assert.match(index, /ro\/app\.py/);
  assert.doesNotMatch(index, /\.control/);
  assert.match(judgeReadFile(dir, ".control/w1.json"), /forbidden|outside/i);

  // Mock LLM that first calls read_file + grep_files + attempts .control/ read, then returns final JSON
  let round = 0;
  let sawBlockedControl = false;
  let sawRealTraceContent = false;
  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c.toString("utf-8"); });
    req.on("end", () => {
      round += 1;
      const body = JSON.parse(raw) as { messages: Array<{ role: string; content: string }> };
      if (round === 1) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    { id: "tc1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "artifacts/exec_phase_a_s1-p1-w1.md" }) } },
                    { id: "tc2", type: "function", function: { name: "grep_files", arguments: JSON.stringify({ pattern: "SECRET_ROUTE", path: "ro" }) } },
                    { id: "tc3", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: ".control/w1.json" }) } },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 400, completion_tokens: 60 },
          }),
        );
        return;
      }
      const toolTexts = body.messages.filter((m) => m.role === "tool").map((m) => m.content).join("\n");
      if (toolTexts.includes("confirmed reachable")) sawRealTraceContent = true;
      if (!toolTexts.includes("TOP_SECRET_TOKEN") && /forbidden|outside/i.test(toolTexts)) sawBlockedControl = true;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: {
                role: "assistant",
                content: JSON.stringify({
                  progress_verdict: "breakthrough",
                  evidence_basis: "artifacts/exec_phase_a_s1-p1-w1.md confirmed HTTP 200 on /internal/export",
                  grant_time_extension: true,
                  action: "hot_fork",
                  investment: "expand",
                  intents: [
                    {
                      title: "Clean audit of /internal/export",
                      detail: "Inspect export handler independently",
                      context_mode: "clean",
                      boundaries: "Do not re-test /login",
                      focus_files: ["ro/app.py"],
                    },
                  ],
                  rationale: "First-hand trace confirmed export endpoint; run clean lane on app.py.",
                }),
              },
            },
          ],
          usage: { prompt_tokens: 650, completion_tokens: 120 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
  const upPort = (upstream.address() as AddressInfo).port;
  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: `http://127.0.0.1:${upPort}/v1`,
    apiKeys: ["sk-dummy"],
    hosted: false,
  });
  await proxy.start();

  try {
    const decision = await runReasoner(ch, store, {
      proxyPort: proxy.getPort(),
      modelId: "judge-model",
      hasUnstartedChallenges: false,
      meta: {
        pass: 1,
        wave: 1,
        stagnantWaves: 0,
        remainingSec: 1200,
        recentArtifacts: ["artifacts/exec_phase_a_s1-p1-w1.md"],
      },
    });
    assert.equal(round, 2);
    assert.equal(sawRealTraceContent, true);
    assert.equal(sawBlockedControl, true);
    assert.equal(decision.progress_verdict, "breakthrough");
    assert.equal(decision.grant_time_extension, true);
    assert.ok(decision.files_inspected?.includes("artifacts/exec_phase_a_s1-p1-w1.md"));

    // Created Pinwhy intent preserves context_mode=clean, boundaries, and focus_files
    const g = replayPinwhy(dir);
    const createdIntent = Object.values(g.nodes).find((n) => n.type === "intent");
    assert.ok(createdIntent);
    const spec = extractIntentContextSpec(String(createdIntent.detail ?? ""));
    assert.equal(spec.contextMode, "clean");
    assert.equal(spec.boundaries, "Do not re-test /login");
    assert.deepEqual(spec.focusFiles, ["ro/app.py"]);
  } finally {
    await proxy.stop();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-9: poc filename writes never inflate goalScore/bonus, Judge stagnant converges, and clean Explorer physically blocks sibling workers/", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-poc-clean-"));
  const ch: Challenge = {
    unique_code: "poc-01",
    name: "No Fake PoC Bonus",
    description: "Generic",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(dir, ch);
  let stallResets = 0;
  let bonuses = 0;
  const { onAsset } = createWorkerIpcCallbacks({
    worker: { abort: async () => undefined } as never,
    workerId: "w1",
    challenge: ch,
    effectiveDomain: "web",
    isMultiFlag: false,
    store,
    client: {} as never,
    proxyPort: 9999,
    siblingTargetIps: () => [],
    submittingFlags: new Set(),
    doomReasons: new Set(),
    log: () => undefined,
    onFlagsUpdated: () => undefined,
    onMilestoneResetStall: () => { stallResets += 1; },
    extendMultiFlagDeadline: () => undefined,
    grantSingleFlagMilestoneBonus: () => { bonuses += 1; },
    abortAllChallengeWorkers: () => undefined,
  });

  await onAsset({ kind: "poc", path: "solve_attempt_1.py" });
  await onAsset({ kind: "poc", path: "poc_attempt_2.py" });
  assert.equal(store.getAssets().pocs.length, 2);
  assert.equal(computeChallengeProgress(store).goalScore, 0, "scratch poc filenames must NOT inflate goalScore");
  assert.equal(stallResets, 0, "scratch poc filenames must NOT reset stall");
  assert.equal(bonuses, 0, "scratch poc filenames must NOT grant +600s bonus");

  // E2E check: clean Explorer physically blocks bash access to ../s1-p1-w1 and Judge stagnant converges after 2 waves
  const e2eDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-clean-iso-"));
  const mockTsec = new MockTSecServer("test-token");
  const tsecUrl = await mockTsec.start();

  let sawCleanBlocked = false;
  let cleanAttempted = false;
  const mockLlm = new MockLlmServer([], {
    onRoleRequest: (_role, messages) => {
      const joined = messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
      if (joined.includes("[CleanContext BLOCKED]")) {
        sawCleanBlocked = true;
        return { content: "Acknowledged clean isolation." };
      }
      if (joined.includes("mode=clean") && !cleanAttempted) {
        cleanAttempted = true;
        return {
          toolCalls: [{ id: "peek_1", name: "bash", arguments: { command: "cat ../s1-p1-w1/notes.txt" } }],
        };
      }
      return { content: "No breakthrough." };
    },
  });
  const llmUrl = await mockLlm.start();
  const client = new TSecClient({ baseUrl: tsecUrl, token: "test-token", hosted: false, closeBackoffMs: [10] });
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: llmUrl, apiKeys: ["sk-test"], hosted: false });
  await proxy.start();
  const watchdog = new KernelWatchdog(client);

  let judgeCalls = 0;
  try {
    const scheduler = new DualTrackScheduler({
      client,
      proxy,
      watchdog,
      profile: makeTestProfile({ model: "fast-worker", singleFlagWebTimeoutSec: 90, hotForkWorkers: 1 }),
      runsDir: e2eDir,
      strategy: {
        preflight: async (_c, started) => ({
          domain: "web",
          briefing: `Target: ${started.container_addr.join(",")}`,
          downloadedFiles: [],
        }),
        warmConclude: async () => null,
        fallbackConclude: async () => null,
        reason: async (_c, st) => {
          judgeCalls += 1;
          if (judgeCalls === 1) {
            st.createIntent("Clean independent probe", "[context_mode=clean] Probe independently");
          }
          return {
            action: "continue",
            investment: "focus",
            progress_verdict: "stagnant",
            evidence_basis: "artifacts/exec_phase_a_s1-p1-w1.md showed zero new attack surface",
            intents: [],
            rationale: "Stagnant",
          };
        },
      },
    });

    const list = await client.listChallenges();
    const web = list.find((c) => c.unique_code === "web-01")!;
    const res = await scheduler.runChallenge({ challenge: web, pass: 1 }, 1, true);

    assert.equal(sawCleanBlocked, true, "clean mode Explorer must physically block bash access to sibling worker dir");
    assert.equal(res.exitReason, "converged", "2 consecutive stagnant Judge verdicts must converge cleanly");
    assert.equal(res.summary.resets, 2);
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    await mockTsec.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(e2eDir, { recursive: true, force: true });
  }
});

test("P1-10: Live Lead Studio Collaboration E2E fans out 3 workers, wakes on first finisher, reads artifact, stops slow peer, steers live worker to capture flag, and logs diagnostics", async () => {
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-lead-live-"));
  const mockTsec = new MockTSecServer("lead-live-token");
  const tsecUrl = await mockTsec.start();

  let leadTurn = 0;
  let w1ArtifactPath = "";
  let w3SawLeadSteer = false;

  const mockLlm = new MockLlmServer([], {
    onRoleRequest: (_role, messages) => {
      const joined = messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
      const last = messages.at(-1);
      const lastText = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
      const isLead = String(messages[0]?.content ?? "").includes("Lead Orchestrator");

      if (isLead) {
        leadTurn += 1;
        if (leadTurn === 1) {
          // Turn 1: Lead sees multi-surface challenge and immediately fans out 3 concurrent workers (no rigid Phase A!)
          return {
            toolCalls: [
              {
                id: "lead_spawn_1",
                name: "spawn_workers",
                arguments: {
                  workers: [
                    { title: "Fast Recon A", task: "Discover internal endpoint quickly", context_mode: "clean", boundaries: "Only recon A" },
                    { title: "Slow Probe B", task: "Run slow scan on secondary port", context_mode: "clean", boundaries: "Only port B" },
                    { title: "Exploit Partner C", task: "Stand by for endpoint exploit", context_mode: "clean", boundaries: "Wait and exploit" },
                  ],
                },
              },
            ],
            promptTokens: 800,
            cachedTokens: 0,
            completionTokens: 80,
          };
        }
        if (leadTurn === 2) {
          return {
            toolCalls: [{ id: "lead_wait_1", name: "wait_events", arguments: { mode: "any", timeout_sec: 30 } }],
            promptTokens: 900,
            cachedTokens: 700,
            completionTokens: 20,
          };
        }
        if (leadTurn === 3) {
          // Extract w1's archived artifact path from wait_events result
          const m = lastText.match(/artifacts\/exec_live_s1-p1-w1\.md/);
          w1ArtifactPath = m ? m[0] : "artifacts/exec_live_s1-p1-w1.md";
          return {
            toolCalls: [
              { id: "lead_read_1", name: "read_file", arguments: { path: w1ArtifactPath, start_line: 1, end_line: 60 } },
              { id: "lead_stop_2", name: "stop_worker", arguments: { worker_id: "s1-p1-w2", reason: "slow dead branch" } },
              {
                id: "lead_steer_3",
                name: "steer_worker",
                arguments: {
                  worker_id: "s1-p1-w3",
                  instruction: "Switch immediately to /secret-flag discovered by Fast Recon A and submit the flag.",
                  attach_files: [w1ArtifactPath],
                },
              },
            ],
            promptTokens: 1100,
            cachedTokens: 850,
            completionTokens: 70,
          };
        }
        if (leadTurn === 4 || (leadTurn <= 6 && !lastText.includes(`"accepted_flags":1`))) {
          return {
            toolCalls: [{ id: `lead_wait_${leadTurn}`, name: "wait_events", arguments: { mode: "any", timeout_sec: 20 } }],
            promptTokens: 1300,
            cachedTokens: 1000,
            completionTokens: 20,
          };
        }
        return {
          toolCalls: [
            {
              id: "lead_done",
              name: "finish_session",
              arguments: { status: "done", rationale: "Verified platform accepted 1/1 flag after live steer." },
            },
          ],
          promptTokens: 1400,
          cachedTokens: 1100,
          completionTokens: 30,
        };
      }

      if (lastText.includes("STOP calling any tools")) {
        return {
          content: JSON.stringify({ confirmed_facts: [], credentials: [], internal_hosts: [], dead_ends: [], open_leads: [], artifact_refs: [] }),
          promptTokens: 600,
          cachedTokens: 400,
          completionTokens: 20,
        };
      }

      // Worker 1: fast recon finishes right away with concrete evidence
      if (joined.includes("Assigned Mission: Fast Recon A")) {
        if (!joined.includes("FOUND_ADMIN_ENDPOINT")) {
          return {
            toolCalls: [{ id: "w1_b1", name: "bash", arguments: { command: `echo "FOUND_ADMIN_ENDPOINT=/secret-flag"` } }],
            promptTokens: 500,
            cachedTokens: 0,
            completionTokens: 20,
          };
        }
        return { content: "Recon A complete: FOUND_ADMIN_ENDPOINT=/secret-flag", promptTokens: 550, cachedTokens: 400, completionTokens: 15 };
      }

      // Worker 2: slow probe so it is still running when Lead calls stop_worker
      if (joined.includes("Assigned Mission: Slow Probe B")) {
        if (!joined.includes("SLOW_DONE")) {
          return {
            toolCalls: [{ id: "w2_b1", name: "bash", arguments: { command: `sleep 6 && echo "SLOW_DONE"` } }],
            promptTokens: 500,
            cachedTokens: 0,
            completionTokens: 20,
          };
        }
        return { content: "Slow probe finished.", promptTokens: 550, cachedTokens: 400, completionTokens: 10 };
      }

      // Worker 3: alive long enough to receive Lead's live steer + attached artifact excerpt, then submits flag!
      if (joined.includes("Assigned Mission: Exploit Partner C")) {
        if (joined.includes("[LEAD LIVE STEER") && joined.includes("FOUND_ADMIN_ENDPOINT=/secret-flag")) {
          w3SawLeadSteer = true;
          if (!joined.includes("[FLAG ACCEPTED]") && !joined.includes("FLAG ACCEPTED")) {
            return {
              toolCalls: [{ id: "w3_submit", name: "submit_flag", arguments: { flag: "flag{e2e_plain_ok_42}" } }],
              promptTokens: 700,
              cachedTokens: 500,
              completionTokens: 20,
            };
          }
          return { content: "Submitted flag after live steer.", promptTokens: 750, cachedTokens: 600, completionTokens: 10 };
        }
        return {
          toolCalls: [{ id: `w3_wait_${messages.length}`, name: "bash", arguments: { command: `sleep 1 && echo "PROBE_TICK_${messages.length}"` } }],
          promptTokens: 500,
          cachedTokens: 300,
          completionTokens: 20,
        };
      }

      return { content: "Done.", promptTokens: 400, cachedTokens: 200, completionTokens: 10 };
    },
  });

  const llmUrl = await mockLlm.start();
  const client = new TSecClient({ baseUrl: tsecUrl, token: "lead-live-token", hosted: false, closeBackoffMs: [10] });
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: llmUrl, apiKeys: ["sk-test"], hosted: false });
  await proxy.start();
  const watchdog = new KernelWatchdog(client);

  try {
    const profile = makeTestProfile({
      model: "fast-worker",
      plannerModel: "fast-worker",
      orchestration: "lead",
      maxLiveWorkers: 4,
      singleFlagWebTimeoutSec: 120,
    });
    const scheduler = new DualTrackScheduler({
      client,
      proxy,
      watchdog,
      profile,
      runsDir,
      onlyCodes: ["web-01"],
      strategy: createDefaultStrategyHooks({ proxyPort: () => proxy.getPort(), modelId: profile.model }),
    });

    const summaries = await scheduler.runAll();
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].accepted_flags, 1, "Live steered worker must capture and submit the flag");
    assert.equal(summaries[0].hot_forked, true, "Parallel 3-worker fan-out must set hot_forked=true");
    assert.equal(w3SawLeadSteer, true, "Running worker w3 must receive Lead's live steer + attached w1 artifact excerpt");
    assert.ok(w1ArtifactPath.includes("exec_live_s1-p1-w1.md"));

    const summaryPath = writeRunSummary(runsDir, summaries, {
      profile: "balanced",
      model: profile.model,
      effectiveProfile: { ...profile },
      status: "completed",
    });
    const diag = buildRunDiagnostics(runsDir, summaries, { effectiveProfile: { ...profile } });
    assert.equal(diag.lead.sessions, 1);
    assert.equal(diag.lead.spawns, 3);
    assert.ok(diag.lead.maxConcurrent >= 2, `Expected maxConcurrent>=2, got ${diag.lead.maxConcurrent}`);
    assert.ok(diag.lead.steersDelivered >= 1, `Expected steersDelivered>=1, got ${diag.lead.steersDelivered}`);
    assert.ok(diag.lead.earlyStops >= 1, `Expected earlyStops>=1, got ${diag.lead.earlyStops}`);
    assert.ok(diag.lead.filesInspected >= 1, `Expected filesInspected>=1, got ${diag.lead.filesInspected}`);
    const summaryMd = fs.readFileSync(summaryPath, "utf-8");
    assert.match(summaryMd, /Lead Collaboration/);
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    await mockTsec.stop();
    fs.rmSync(runsDir, { recursive: true, force: true });
  }
});

test("P1-11: Live Lead mode enforces external acceptance authority gate on false done claim and isolates clean workers", async () => {
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-lead-auth-"));
  const mockTsec = new MockTSecServer("lead-auth-token");
  const tsecUrl = await mockTsec.start();

  // Pre-seed a sibling worker directory to verify clean-mode physical isolation inside LiveWorkerPool
  const siblingDir = path.join(runsDir, "web-01", "workers", "s1-p1-peer");
  fs.mkdirSync(siblingDir, { recursive: true });
  fs.writeFileSync(path.join(siblingDir, "secret.txt"), "SHOULD_BE_BLOCKED_IN_CLEAN_MODE\n");

  let leadTurn = 0;
  let sawCleanBlocked = false;

  const mockLlm = new MockLlmServer([], {
    onRoleRequest: (_role, messages) => {
      const joined = messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
      const isLead = String(messages[0]?.content ?? "").includes("Lead Orchestrator");
      if (isLead) {
        leadTurn += 1;
        if (leadTurn === 1) {
          return {
            toolCalls: [
              {
                id: "auth_spawn",
                name: "spawn_workers",
                arguments: { workers: [{ title: "Clean Isolation Check", task: "Check isolation", context_mode: "clean" }] },
              },
            ],
            promptTokens: 500,
            cachedTokens: 0,
            completionTokens: 40,
          };
        }
        if (leadTurn === 2) {
          return {
            toolCalls: [{ id: "auth_wait", name: "wait_events", arguments: { mode: "all", timeout_sec: 20 } }],
            promptTokens: 600,
            cachedTokens: 400,
            completionTokens: 20,
          };
        }
        // Lead falsely claims done even though external_acceptance is 0/1!
        return {
          toolCalls: [
            {
              id: "auth_false_done",
              name: "finish_session",
              arguments: { status: "done", rationale: "False claim without accepted flag" },
            },
          ],
          promptTokens: 700,
          cachedTokens: 500,
          completionTokens: 25,
        };
      }

      if (joined.includes("[CleanContext BLOCKED]")) {
        sawCleanBlocked = true;
        return { content: "Blocked as expected.", promptTokens: 500, cachedTokens: 300, completionTokens: 10 };
      }
      if (joined.includes("Assigned Mission: Clean Isolation Check")) {
        return {
          toolCalls: [{ id: "clean_cat", name: "bash", arguments: { command: "cat ../s1-p1-peer/secret.txt" } }],
          promptTokens: 450,
          cachedTokens: 0,
          completionTokens: 20,
        };
      }
      return { content: "Done.", promptTokens: 400, cachedTokens: 200, completionTokens: 10 };
    },
  });

  const llmUrl = await mockLlm.start();
  const client = new TSecClient({ baseUrl: tsecUrl, token: "lead-auth-token", hosted: false, closeBackoffMs: [10] });
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: llmUrl, apiKeys: ["sk-test"], hosted: false });
  await proxy.start();
  const watchdog = new KernelWatchdog(client);

  try {
    const profile = makeTestProfile({
      model: "fast-worker",
      plannerModel: "fast-worker",
      orchestration: "lead",
      maxLiveWorkers: 3,
      singleFlagWebTimeoutSec: 90,
    });
    const scheduler = new DualTrackScheduler({
      client,
      proxy,
      watchdog,
      profile,
      runsDir,
      strategy: createDefaultStrategyHooks({ proxyPort: () => proxy.getPort(), modelId: profile.model }),
    });

    const list = await client.listChallenges();
    const web = list.find((c) => c.unique_code === "web-01")!;
    const res = await scheduler.runChallenge({ challenge: web, pass: 1 }, 1, true);

    assert.equal(sawCleanBlocked, true, "LiveWorkerPool clean worker must physically block sibling worker dir");
    assert.equal(res.summary.accepted_flags, 0);
    assert.equal(res.exitReason, "reasoner_claimed_done_unverified", "L0 Authority Gate must catch Lead false done claim");
    assert.equal(res.shouldParkForPass2, true, "Pass 1 false done claim must preserve Pass 2 parking");

    const diag = buildRunDiagnostics(runsDir, [res.summary], { effectiveProfile: { ...profile } });
    assert.equal(diag.lead.claimConflicts, 1);
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    await mockTsec.stop();
    fs.rmSync(runsDir, { recursive: true, force: true });
  }
});

test("P1-12: clean-mode bash guard allows own workerDir & target /workers URLs while blocking peers/.pinwhy/.control", () => {
  const own = "s1-p1-w1";
  // Must ALLOW own workspace, ro/, and HTTP target /workers/ routes
  assert.equal(hasPeerIsolatedCommandReference(`cd /tmp/run/ch/workers/${own} && ls`, own), false);
  assert.equal(hasPeerIsolatedCommandReference(`mkdir -p /tmp/run/ch/workers/${own}/art`, own), false);
  assert.equal(hasPeerIsolatedCommandReference(`W=/tmp/run/ch/workers/${own} && curl http://10.0.0.2/workers/status -o $W/out.txt`, own), false);
  assert.equal(hasPeerIsolatedCommandReference(`ls -la /tmp/run/ch/ro/`, own), false);
  assert.equal(hasPeerIsolatedCommandReference(`cat ../${own}/notes.txt`, own), false);

  // Must BLOCK peer worker dirs, bare /workers/ listing, .pinwhy, and .control
  assert.equal(hasPeerIsolatedCommandReference(`cat /tmp/run/ch/workers/s1-p1-w2/notes.txt`, own), true);
  assert.equal(hasPeerIsolatedCommandReference(`ls -la /tmp/run/ch/workers/`, own), true);
  assert.equal(hasPeerIsolatedCommandReference(`ls /tmp/run/ch/workers`, own), true);
  assert.equal(hasPeerIsolatedCommandReference(`cat ../s1-p1-w2/secret.txt`, own), true);
  assert.equal(hasPeerIsolatedCommandReference(`ls ../workers`, own), true);
  assert.equal(hasPeerIsolatedCommandReference(`cat ../.pinwhy/events.jsonl`, own), true);
  assert.equal(hasPeerIsolatedCommandReference(`cat ../.control/token`, own), true);
});

test("P1-13: concurrent abort/steer/sendCommand during PiRpcWorker shutdown never emits unhandled ERR_STREAM_WRITE_AFTER_END", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-stdin-race-"));
  const chDir = path.join(dir, "web-01");
  const wDir = path.join(chDir, "workers", "s1-p1-w1");
  const roDir = path.join(chDir, "ro");
  const artDir = path.join(chDir, "artifacts");
  fs.mkdirSync(wDir, { recursive: true });
  fs.mkdirSync(roDir, { recursive: true });
  fs.mkdirSync(artDir, { recursive: true });

  const mockLlm = new MockLlmServer([{ content: "ok" }]);
  const llmUrl = await mockLlm.start();
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: llmUrl, apiKeys: ["k1"], hosted: false });
  await proxy.start();

  try {
    const worker = new PiRpcWorker({
      workerId: "s1-p1-w1",
      challengeCode: "web-01",
      challengeDir: chDir,
      workerDir: wDir,
      roDir,
      artifactsDir: artDir,
      proxyPort: proxy.getPort(),
      modelId: "deepseek-flash",
      systemPrompt: "Test worker",
      allowedTargets: ["127.0.0.1:8080"],
      forbiddenHosts: [],
      domain: "web",
      maxNoProgressTurns: 8,
    });
    await worker.start();
    const shut = worker.shutdown();
    await Promise.all([
      worker.abort(),
      worker.steer("late steer after shutdown"),
      worker.sendCommand({ type: "abort" }).catch(() => "caught"),
      shut,
    ]);
    assert.equal(worker.isRunning(), false);
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-14: judgeReadFileRef supports path:start-end slices, defaults trace refs to tail, and exportLiveWorkerTailArtifact writes running tail", () => {
  const chDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-refs-"));
  const artDir = path.join(chDir, "artifacts");
  fs.mkdirSync(artDir, { recursive: true });
  try {
    // 250-line execution trace where breakthrough is at line 220 (past old 1..100 cutoff)
    const traceDocLines = Array.from({ length: 250 }, (_, i) =>
      i + 1 === 220 ? "BREAKTHROUGH_LINE_220: discovered /internal/admin" : `line ${i + 1} routine recon`,
    );
    fs.writeFileSync(path.join(artDir, "exec_live_s1-p1-w1.md"), traceDocLines.join("\n"));

    // 1. Plain exec_live_*.md ref must default to TAIL (last 100 lines -> includes line 220!)
    const tailRead = judgeReadFileRef(chDir, "artifacts/exec_live_s1-p1-w1.md", 100);
    assert.match(tailRead, /BREAKTHROUGH_LINE_220/);
    assert.match(tailRead, /\[Ref: artifacts\/exec_live_s1-p1-w1\.md:151-250\]/);

    // 2. Explicit path:start-end slice returns exact requested lines
    const exactRead = judgeReadFileRef(chDir, "artifacts/exec_live_s1-p1-w1.md:218-222", 100);
    assert.match(exactRead, /220: BREAKTHROUGH_LINE_220/);
    assert.match(exactRead, /\[Ref: artifacts\/exec_live_s1-p1-w1\.md:218-222\]/);
    assert.doesNotMatch(exactRead, /line 1 routine/);

    // 3. exportLiveWorkerTailArtifact exports running worker's recent calls from trace.jsonl
    const tracePath = path.join(chDir, "trace.jsonl");
    fs.writeFileSync(
      tracePath,
      [
        JSON.stringify({ workerId: "s1-p1-w2", type: "tool_execution_start", toolName: "bash", args: { command: "curl /step1" } }),
        JSON.stringify({ workerId: "s1-p1-w2", type: "message_end", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "HTTP/1.1 403 Forbidden" }] } }),
      ].join("\n") + "\n",
    );
    const liveRel = exportLiveWorkerTailArtifact({
      challengeDir: chDir,
      artifactsDir: artDir,
      tracePath,
      workerId: "s1-p1-w2",
    });
    assert.equal(liveRel, "artifacts/live_s1-p1-w2.md");
    const liveContent = judgeReadFile(chDir, liveRel!, 1, 50);
    assert.match(liveContent, /HTTP\/1\.1 403 Forbidden/);
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("P1-15: LiveWorkerPool exposes pure objective telemetry (context_tokens, last_result_preview, exact_loop_steers) and wakes only on real verbatim loops, not mechanical turn counts", async () => {
  const chDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-vitals-"));
  const ch: Challenge = {
    unique_code: "web-vitals",
    name: "Vitals Test",
    description: "Test objective runtime telemetry",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(chDir, ch);

  let releaseWorker!: () => void;
  const holdWorker = new Promise<void>((r) => {
    releaseWorker = r;
  });

  const pool = new LiveWorkerPool({
    challenge: ch,
    challengeDir: chDir,
    store,
    preflight: { domain: "web", briefing: "Target: http://127.0.0.1:8080", downloadedFiles: [] },
    slotId: 1,
    pass: 1,
    maxActiveWorkers: 3,
    getDeadlineMs: () => Date.now() + 120_000,
    callbacks: {
      spawnWorker: async (wid) =>
        ({
          workerId: wid,
          isRunning: () => true,
          getTurnCount: () => 0,
          abort: async () => releaseWorker(),
          steer: async () => undefined,
        }) as unknown as PiRpcWorker,
      runWorker: async () => holdWorker,
      concludeWorker: async () => undefined,
      cleanupWorker: async () => undefined,
    },
  });

  try {
    const sp = await pool.spawnWorkers([{ title: "Deep audit worker", task: "Inspect service" }]);
    const wid = sp.spawned[0].worker_id!;
    assert.ok(wid);

    // High turn count without regex milestones MUST NOT emit any mechanical stall/struggling event
    pool.updateWorkerActivity(wid, "bash: python3 analyze.py", 45, 182_000);
    pool.recordToolResult(
      wid,
      "bash",
      `<untrusted_tool_output tool="bash">\nHTTP/1.1 403 Forbidden\nAccess denied\n</untrusted_tool_output>\n\n[Budget: 5m left]`,
      false,
    );
    const snapBeforeLoop = pool.listWorkers().find((w) => w.worker_id === wid)!;
    assert.equal(snapBeforeLoop.turns, 45);
    assert.equal(snapBeforeLoop.context_tokens, 182_000);
    assert.match(snapBeforeLoop.last_result_preview ?? "", /HTTP\/1\.1 403 Forbidden/);
    assert.doesNotMatch(snapBeforeLoop.last_result_preview ?? "", /Budget:/);

    // Only a genuine physical verbatim loop alert wakes Lead with worker_loop_alert
    pool.recordDoomSteer(wid, "exact_loop");
    const woke = await pool.waitEvents({ mode: "any", timeout_sec: 10 });
    assert.equal(woke.woke_by, "events");
    assert.ok(woke.events.some((e) => e.kind === "worker_loop_alert" && e.worker_id === wid));
    assert.equal(woke.events.length, 1, "No synthetic halfway/turn-count alerts should be emitted");
    const snap = woke.workers.find((w) => w.worker_id === wid)!;
    assert.equal(snap.exact_loop_steers, 1);
    assert.equal(snap.context_tokens, 182_000);
  } finally {
    releaseWorker();
    await pool.shutdownAll();
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("P1-16: stop_worker archives trace before warmConclude and immediately frees concurrency slot without blocking replacement spawn", async () => {
  const chDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-16-"));
  const ch: Challenge = {
    unique_code: "stop-race-01",
    name: "Stop Race",
    description: "Verify stop_worker archives artifact and frees slot before conclude finishes",
    difficulty: "medium",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(chDir, ch);

  let releaseW1!: () => void;
  const holdW1 = new Promise<void>((r) => { releaseW1 = r; });
  let releaseConclude!: () => void;
  const holdConclude = new Promise<void>((r) => { releaseConclude = r; });
  let releaseW2!: () => void;
  const holdW2 = new Promise<void>((r) => { releaseW2 = r; });

  const pool = new LiveWorkerPool({
    challenge: ch,
    challengeDir: chDir,
    store,
    preflight: { domain: "web", briefing: "Target: http://127.0.0.1:8080", downloadedFiles: [] },
    slotId: 1,
    pass: 1,
    maxActiveWorkers: 1,
    getDeadlineMs: () => Date.now() + 120_000,
    callbacks: {
      spawnWorker: async (wid) =>
        ({
          workerId: wid,
          isRunning: () => true,
          getTurnCount: () => 3,
          abort: async () => {
            if (wid.endsWith("-w1")) releaseW1();
            else releaseW2();
          },
          steer: async () => undefined,
        }) as unknown as PiRpcWorker,
      runWorker: async (w) => {
        if (w.workerId.endsWith("-w1")) {
          fs.appendFileSync(
            store.tracePath,
            `${JSON.stringify({ workerId: w.workerId, type: "tool_execution_start", toolName: "bash", args: { command: "curl http://127.0.0.1:8080/dead" } })}\n`,
          );
          await holdW1;
        } else {
          await holdW2;
        }
      },
      concludeWorker: async (_w, wid) => {
        if (wid.endsWith("-w1")) await holdConclude;
      },
      cleanupWorker: async () => undefined,
    },
  });

  try {
    const sp1 = await pool.spawnWorkers([{ title: "Dead branch", task: "Test /dead" }]);
    const w1 = sp1.spawned[0].worker_id!;
    assert.ok(w1);

    // Trigger stop_worker while w1's warmConclude is intentionally slow
    const stopPromise = pool.stopWorker({ worker_id: w1, reason: "dead_end" });
    // Even while concludeWorker is still running, the slot must already be freed for replacement spawn!
    await new Promise((r) => setTimeout(r, 30));
    const sp2 = await pool.spawnWorkers([{ title: "Fresh branch", task: "Test /live" }]);
    assert.equal(sp2.spawned[0].ok, true, `Expected replacement spawn to succeed immediately, got: ${sp2.spawned[0].error}`);

    // Trace artifact must already be exported before warmConclude finishes
    const artFile = path.join(store.artifactsDir, `exec_live_${w1}.md`);
    assert.equal(fs.existsSync(artFile), true, "Expected exec_live artifact to exist before conclude completes");

    releaseConclude();
    const stopped = await stopPromise;
    assert.equal(stopped.ok, true);
    assert.equal(stopped.status, "stopped");
    assert.ok(stopped.artifact_path?.includes(`exec_live_${w1}.md`));
  } finally {
    releaseW1();
    releaseConclude();
    releaseW2();
    await pool.shutdownAll();
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("P1-17: Lead preserves reasoning_content across turns and registerChallengeLog routes pre-spawn Lead telemetry without cross-challenge bleed", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-17-"));
  const chADir = path.join(tmpDir, "ch-a");
  const chBDir = path.join(tmpDir, "ch-b");
  const chA: Challenge = {
    unique_code: "ch-a",
    name: "Challenge A",
    description: "Lead pre-spawn telemetry & reasoning_content",
    difficulty: "medium",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const chB: Challenge = { ...chA, unique_code: "ch-b", name: "Challenge B" };
  const storeA = new ChallengeStateStore(chADir, chA);
  const storeB = new ChallengeStateStore(chBDir, chB);
  fs.writeFileSync(path.join(storeA.roDir, "app.py"), "print('hello')\n", "utf-8");

  let callCount = 0;
  let secondReqMessages: Array<Record<string, unknown>> = [];
  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      callCount += 1;
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as { messages: Array<Record<string, unknown>> };
      if (callCount === 1) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "cmpl-1",
            object: "chat.completion",
            choices: [
              {
                index: 0,
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  reasoning_content: "Inspect ro/app.py first to map the surface.",
                  tool_calls: [
                    { id: "tc-1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "ro/app.py" }) } },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 500, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 0 } },
          }),
        );
      } else {
        secondReqMessages = body.messages;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "cmpl-2",
            object: "chat.completion",
            choices: [
              {
                index: 0,
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  reasoning_content: "Ready to park.",
                  tool_calls: [
                    { id: "tc-2", type: "function", function: { name: "finish_session", arguments: JSON.stringify({ status: "park", rationale: "inspected" }) } },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 600, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 450 } },
          }),
        );
      }
    });
  });

  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = (upstream.address() as AddressInfo).port;
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: `http://127.0.0.1:${upPort}/v1`, apiKeys: ["test-key"] });
  const proxyPort = await proxy.start();

  try {
    // Register an active worker ONLY on Challenge B, while Challenge A has ONLY registerChallengeLog (pre-spawn Lead!)
    proxy.registerWorker({
      workerId: "s1-p1-w1",
      workerToken: "tok-ch-b",
      challengeCode: "ch-b",
      challengeDir: chBDir,
      proxyLogPath: storeB.proxyLogPath,
      pass: 1,
      deadlineMs: Date.now() + 60_000,
      contextResetTokens: 200_000,
      onFlag: async () => ({ accepted: false }),
      onAsset: async () => ({ accepted: true }),
      getTeamSync: () => [],
      getFlagStatus: () => ({ collected: 0, total: 1, completed: false }),
    });
    proxy.registerChallengeLog("ch-a", storeA.proxyLogPath, 1);

    const dummyPool = {
      maxActiveWorkers: 3,
      maxTotalSpawns: 12,
      spawnWorkers: async () => ({ spawned: [], active_count: 0, total_spawns: 0 }),
      waitEvents: async () => ({
        woke_by: "no_active_workers" as const,
        events: [],
        workers: [],
        external_acceptance: { accepted_flags: 0, flag_count: 1, remaining_sec: 300 },
      }),
      steerWorker: async () => ({ ok: false, worker_id: "", status: "unknown", message: "" }),
      stopWorker: async () => ({ ok: false, worker_id: "", status: "unknown", message: "" }),
      listWorkers: () => [],
      getExternalStatus: () => ({ accepted_flags: 0, flag_count: 1, remaining_sec: 300 }),
      getStats: () => ({ totalSpawns: 0, maxConcurrent: 0, steersDelivered: 0, earlyStops: 0 }),
    };

    const res = await runLeadOrchestrator(
      {
        challenge: chA,
        store: storeA,
        preflight: { domain: "web", briefing: "Target: http://127.0.0.1:8080", downloadedFiles: ["ro/app.py"] },
        pool: dummyPool,
        slotId: 2,
        pass: 1,
        hasUnstartedChallenges: true,
      },
      { proxyPort, modelId: "deepseek-reasoner" },
    );
    assert.equal(res.status, "park");

    // 1. reasoning_content from Turn 1 MUST be preserved on Turn 2 assistant message
    const assistantTurn1 = secondReqMessages.find((m) => m.role === "assistant");
    assert.equal(assistantTurn1?.reasoning_content, "Inspect ro/app.py first to map the surface.");

    // 2. Challenge A's pre-spawn Lead turns MUST be logged to ch-a/llm_proxy.jsonl (with s2-p1-lead) and NEVER bleed into ch-b
    assert.equal(fs.existsSync(storeA.proxyLogPath), true, "Expected ch-a/llm_proxy.jsonl to record pre-spawn Lead turns");
    const linesA = fs.readFileSync(storeA.proxyLogPath, "utf-8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(linesA.length, 2);
    assert.equal(linesA[0].workerId, "s2-p1-lead");
    assert.equal(linesA[0].pass, 1);
    assert.equal(fs.existsSync(storeB.proxyLogPath), false, "Challenge A Lead turns must NEVER bleed into Challenge B proxy log");
  } finally {
    proxy.unregisterChallengeLog("ch-a");
    await proxy.stop();
    await new Promise<void>((r) => upstream.close(() => r()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("P1-18: Lead orchestration disables nested parallel delegate fan-out while preserving single delegate", async () => {
  const chDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-18-"));
  const ch: Challenge = {
    unique_code: "del-lead-01",
    name: "Delegate Lead Guard",
    description: "Prevent 2-layer parallel fanout explosion under Lead",
    difficulty: "medium",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(chDir, ch);
  let spawnCalls = 0;

  try {
    const handler = createDelegateHandler({
      workerId: "s1-p1-w1",
      challenge: ch,
      store,
      profile: makeTestProfile({ orchestration: "lead" }),
      systemPrompt: "sys",
      proxyPort: 1,
      getDeadlineMs: () => Date.now() + 120_000,
      disableParallelFanout: true,
      log: () => undefined,
      onAction: () => undefined,
      spawnSubagent: async (subId) => {
        spawnCalls += 1;
        return {
          workerId: subId,
          promptAndWait: async () => "Single scout result",
          getLastAssistantText: () => "Single scout result",
          isRunning: () => true,
          abort: async () => undefined,
          shutdown: async () => undefined,
        } as unknown as PiRpcWorker;
      },
      cleanupSubagent: async () => undefined,
    });

    const parallelRes = await handler({
      tasks: [
        { role: "scout", task: "Scan A" },
        { role: "scout", task: "Scan B" },
      ],
    });
    assert.equal(parallelRes.ok, false);
    assert.equal(parallelRes.error, "parallel_disabled_under_lead");
    assert.equal(spawnCalls, 0);

    const singleRes = await handler({ role: "scout", task: "Inspect ro/app.py" });
    assert.equal(singleRes.ok, true);
    assert.equal(spawnCalls, 1);
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("P1-19: worker_finished emits deterministic WorkerExecutionReceipt (surfaces, unique anomalies, created files, delta) and compacts finished workers in wait_events", async () => {
  const chDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-19-"));
  const ch: Challenge = {
    unique_code: "receipt-01",
    name: "Receipt & Compact Wait",
    description: "Verify deterministic receipt and anti-echo compact wait_events",
    difficulty: "medium",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(chDir, ch);

  const pool = new LiveWorkerPool({
    challenge: ch,
    challengeDir: chDir,
    store,
    preflight: { domain: "web", briefing: "Target: http://127.0.0.1:8080", downloadedFiles: [] },
    slotId: 1,
    pass: 1,
    maxActiveWorkers: 3,
    getDeadlineMs: () => Date.now() + 120_000,
    callbacks: {
      spawnWorker: async (wid) =>
        ({
          workerId: wid,
          isRunning: () => false,
          getTurnCount: () => 4,
          abort: async () => undefined,
          steer: async () => undefined,
        }) as unknown as PiRpcWorker,
      runWorker: async (w) => {
        const wDir = store.ensureWorkerDir(w.workerId);
        fs.writeFileSync(path.join(wDir, "probe_sqli.py"), "print('test')\n", "utf-8");
        store.recordAttempt({ endpoint: "/api/search", method: "POST", status: 500, outcome: "HTTP 500", source: w.workerId });
        store.recordValidatedNode({
          type: "fact",
          title: "Search endpoint leaks SQLite syntax error",
          status: "confirmed",
          evidence_artifact: "HTTP 500 sqlite3.OperationalError near quote",
          author: w.workerId,
        });
        const events = [
          { workerId: w.workerId, type: "tool_execution_start", toolName: "bash", args: { command: "curl -sS -i -X POST -d \"q='\" http://127.0.0.1:8080/api/search" } },
          {
            workerId: w.workerId,
            type: "message_end",
            message: {
              role: "toolResult",
              toolName: "bash",
              content: [{ type: "text", text: "HTTP/1.1 500 Internal Server Error\nsqlite3.OperationalError: unrecognized token" }],
            },
          },
        ];
        fs.appendFileSync(store.tracePath, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
      },
      concludeWorker: async () => undefined,
      cleanupWorker: async () => undefined,
    },
  });

  try {
    const sp = await pool.spawnWorkers([{ title: "Probe search SQLi", task: "Test /api/search" }]);
    const wid = sp.spawned[0].worker_id!;
    pool.updateWorkerActivity(wid, "bash: curl /api/search", 2);
    pool.recordToolResult(wid, "bash", "HTTP/1.1 500 Internal Server Error", false);

    const waited = await pool.waitEvents({ mode: "all", timeout_sec: 10 });
    const fin = waited.events.find((e) => e.kind === "worker_finished" && e.worker_id === wid);
    assert.ok(fin?.receipt, "Expected worker_finished event to carry deterministic receipt");
    assert.equal(fin.receipt.tool_calls, 1);
    assert.ok(fin.receipt.tested_surfaces.some((s) => s.includes("POST /api/search")));
    assert.ok(fin.receipt.unique_anomalies.some((a) => /500|sqlite3/i.test(a)));
    assert.ok(fin.receipt.created_files.some((f) => f.endsWith("probe_sqli.py")));
    assert.ok(fin.receipt.delta_findings.some((d) => d.includes("confirmed fact")));

    // wait_events must compact finished workers (no verbose recent_actions / last_result_preview, has receipt_highlight)
    const snap = waited.workers.find((w) => w.worker_id === wid)!;
    assert.equal(snap.status, "completed");
    assert.equal(snap.recent_actions, undefined);
    assert.equal(snap.last_result_preview, undefined);
    assert.ok(snap.receipt_highlight && snap.receipt_highlight.length > 0);
    // Global Stigmergy frontier_coverage must surface tested_endpoints & anomalous_surfaces
    assert.ok(waited.frontier_coverage?.tested_endpoints.some((e) => e.includes("POST /api/search")));
    assert.ok(waited.frontier_coverage?.anomalous_surfaces.some((a) => a.includes(wid)));
  } finally {
    await pool.shutdownAll();
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("P1-20: LiveWorkerPool reports objective worker completions without injecting mechanical zero-progress hints", async () => {
  const chDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-20-"));
  const ch: Challenge = {
    unique_code: "objective-20",
    name: "Objective Pool Reporting",
    description: "Verify pool reports objective completions without mechanical zero-progress heuristics",
    difficulty: "hard",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(chDir, ch);

  const pool = new LiveWorkerPool({
    challenge: ch,
    challengeDir: chDir,
    store,
    preflight: { domain: "web", briefing: "Target: http://127.0.0.1:8080", downloadedFiles: [] },
    slotId: 1,
    pass: 1,
    maxActiveWorkers: 4,
    getDeadlineMs: () => Date.now() + 120_000,
    callbacks: {
      spawnWorker: async (wid) =>
        ({
          workerId: wid,
          isRunning: () => false,
          getTurnCount: () => 5,
          abort: async () => undefined,
          steer: async () => undefined,
        }) as unknown as PiRpcWorker,
      runWorker: async () => undefined,
      concludeWorker: async () => undefined,
      cleanupWorker: async () => undefined,
    },
  });

  try {
    await pool.spawnWorkers([
      { title: "Angle A", task: "Test A" },
      { title: "Angle B", task: "Test B" },
      { title: "Angle C", task: "Test C" },
    ]);
    const waited = await pool.waitEvents({ mode: "all", timeout_sec: 10 });
    assert.equal(waited.workers.length, 3);
    assert.ok(waited.workers.every((w) => w.status === "completed"));
    assert.equal("representation_reset_hint" in waited, false, "L0 must not inject mechanical zero-progress hints");
  } finally {
    await pool.shutdownAll();
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("P1-21: clean mode mounts verified objective credentials without Pinwhy bias, and Pass 2 Lead mounts artifacts/lead_handoff.md", async () => {
  const chDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-21-"));
  const ch: Challenge = {
    unique_code: "handoff-01",
    name: "Clean Infra & Handoff",
    description: "Decouple objective infra from Pinwhy bias and preserve Pass 1->2 handoff",
    difficulty: "medium",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(chDir, ch);

  // Add both a subjective Pinwhy hypothesis AND a verified objective credential
  store.recordValidatedNode({
    type: "hypothesis",
    title: "SUBJECTIVE_BIAS_HYPOTHESIS_ONLY_SQLI",
    status: "open",
    confidence: "suspected",
    author: "s1-p1-w1",
  });
  store.upsertCredential(
    { kind: "password", principal: "alice", secret: "AlicePass123!", scope: "target_0/login", source: "conclude:s1-p1-w1" },
    "s1-p1-w1",
  );

  // 1. clean mode MUST include verified objective cred while strictly omitting Pinwhy subjective hypothesis!
  const { prompt, isCleanMode } = buildLiveWorkerPrompt({
    challenge: ch,
    challengeDir: chDir,
    store,
    preflight: { domain: "web", briefing: "Target: http://127.0.0.1:8080", downloadedFiles: [] },
    workerId: "s1-p1-w2",
    spec: { title: "Fresh angle", task: "Audit /export", context_mode: "clean" },
    tier: "fast",
  });
  assert.equal(isCleanMode, true);
  assert.match(prompt, /Verified Objective Access Infrastructure/);
  assert.match(prompt, /AlicePass123!/);
  assert.doesNotMatch(prompt, /SUBJECTIVE_BIAS_HYPOTHESIS_ONLY_SQLI/);

  // 2. Write Pass 1 lead_handoff.md and verify Pass 2 Lead receives it on Turn 1!
  const handoffRel = writeLeadHandoffArtifact({
    challengeDir: chDir,
    artifactsDir: store.artifactsDir,
    pass: 1,
    acceptedFlags: 0,
    flagCount: 1,
    leadStatus: "park",
    rationale: "Ruled out /login; /api/export returned 500 on template payload.",
    workers: [
      {
        worker_id: "s1-p1-w1",
        title: "Probe export",
        tier: "fast",
        status: "completed",
        turns: 12,
        artifact_path: "artifacts/exec_live_s1-p1-w1.md",
        artifact_lines: 180,
      },
    ],
  });
  assert.equal(handoffRel, "artifacts/lead_handoff.md");

  let capturedPass2Prompt = "";
  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as { messages: Array<{ role: string; content: string }> };
      capturedPass2Prompt = body.messages.find((m) => m.role === "user")?.content ?? "";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "p2-1",
          object: "chat.completion",
          choices: [
            {
              index: 0,
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [{ id: "tc-p2", type: "function", function: { name: "finish_session", arguments: JSON.stringify({ status: "exhausted", rationale: "checked handoff" }) } }],
              },
            },
          ],
          usage: { prompt_tokens: 400, completion_tokens: 20 },
        }),
      );
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = (upstream.address() as AddressInfo).port;
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: `http://127.0.0.1:${upPort}/v1`, apiKeys: ["k"] });
  const proxyPort = await proxy.start();

  try {
    const dummyPool = {
      maxActiveWorkers: 3,
      maxTotalSpawns: 12,
      spawnWorkers: async () => ({ spawned: [], active_count: 0, total_spawns: 0 }),
      waitEvents: async () => ({
        woke_by: "no_active_workers" as const,
        events: [],
        workers: [],
        external_acceptance: { accepted_flags: 0, flag_count: 1, remaining_sec: 300 },
      }),
      steerWorker: async () => ({ ok: false, worker_id: "", status: "unknown", message: "" }),
      stopWorker: async () => ({ ok: false, worker_id: "", status: "unknown", message: "" }),
      listWorkers: () => [],
      getExternalStatus: () => ({ accepted_flags: 0, flag_count: 1, remaining_sec: 300 }),
      getStats: () => ({ totalSpawns: 0, maxConcurrent: 0, steersDelivered: 0, earlyStops: 0 }),
    };
    await runLeadOrchestrator(
      {
        challenge: ch,
        store,
        preflight: { domain: "web", briefing: "Target: http://127.0.0.1:8080", downloadedFiles: [] },
        pool: dummyPool,
        slotId: 1,
        pass: 2,
        hasUnstartedChallenges: false,
      },
      { proxyPort, modelId: "glm-5" },
    );
    assert.match(capturedPass2Prompt, /Prior Pass Lead Handoff/);
    assert.match(capturedPass2Prompt, /\/api\/export returned 500/);
  } finally {
    await proxy.stop();
    await new Promise<void>((r) => upstream.close(() => r()));
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("P1-22: LocalLlmProxy applies sticky L2 observation masking to Lead sessions while preserving [Ref: path:start-end] handles", async () => {
  const seenRequests: Array<Array<{ role: string; content: string }>> = [];
  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as { messages: Array<{ role: string; content: string }> };
      seenRequests.push(body.messages);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: `lead-${seenRequests.length}`,
          object: "chat.completion",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 70_000, completion_tokens: 20 },
        }),
      );
    });
  });

  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = (upstream.address() as AddressInfo).port;
  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: `http://127.0.0.1:${upPort}/v1`,
    apiKeys: ["k"],
    observationMaskWatermarkTokens: 60_000,
  });
  const proxyPort = await proxy.start();

  try {
    const msgs: Array<{ role: string; content: string; tool_call_id?: string }> = [
      { role: "system", content: "Lead system prompt" },
      { role: "user", content: "Start" },
    ];
    for (let i = 1; i <= 8; i++) {
      msgs.push({ role: "assistant", content: `step ${i}` });
      msgs.push({
        role: "tool",
        tool_call_id: `tc-${i}`,
        content: `File: artifacts/exec_live_s1-p1-w${i}.md (lines 1-50 of 200) [Ref: artifacts/exec_live_s1-p1-w${i}.md:1-50]\n${"X".repeat(900)}`,
      });
    }

    // Request 1 seeds Lead's prompt_tokens = 70k (>= 60k watermark)
    const r1 = await fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-fruit-worker-id": "s1-p1-lead", "x-fruit-role": "reasoner", "x-fruit-challenge-code": "c1" },
      body: JSON.stringify({ model: "deepseek-flash", stream: false, messages: msgs }),
    });
    assert.equal(r1.status, 200);

    // Request 2 crosses watermark -> first 2 tool outputs masked (keeping latest 6 verbatim), preserving [Ref: ...] handles!
    const r2 = await fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-fruit-worker-id": "s1-p1-lead", "x-fruit-role": "reasoner", "x-fruit-challenge-code": "c1" },
      body: JSON.stringify({ model: "deepseek-flash", stream: false, messages: msgs }),
    });
    assert.equal(r2.status, 200);

    const toolMsgsReq2 = seenRequests[1].filter((m) => m.role === "tool");
    assert.equal(toolMsgsReq2.length, 8);
    assert.match(toolMsgsReq2[0].content, /^\[masked-observation:/);
    assert.match(toolMsgsReq2[0].content, /\[Ref: artifacts\/exec_live_s1-p1-w1\.md:1-50\]/);
    assert.match(toolMsgsReq2[1].content, /^\[masked-observation:/);
    // Latest 6 tool messages MUST remain completely unmasked
    assert.doesNotMatch(toolMsgsReq2[2].content, /^\[masked-observation:/);
    assert.doesNotMatch(toolMsgsReq2[7].content, /^\[masked-observation:/);
  } finally {
    await proxy.stop();
    await new Promise<void>((r) => upstream.close(() => r()));
  }
});

test("P1-23: Lead turn/spawn budgets scale with flag_count, extend on progress, and Pass 2 inlines prior Pinwhy snapshot + lead_budget", async () => {
  assert.deepEqual(computeLeadTurnBudget(1), { baseMaxTurns: 140, progressBonusTurns: 30, hardCapTurns: 360 });
  assert.deepEqual(computeLeadTurnBudget(3), { baseMaxTurns: 220, progressBonusTurns: 30, hardCapTurns: 360 });
  assert.deepEqual(computeLeadTurnBudget(4), { baseMaxTurns: 260, progressBonusTurns: 30, hardCapTurns: 360 });
  assert.deepEqual(computeLeadTurnBudget(5), { baseMaxTurns: 280, progressBonusTurns: 30, hardCapTurns: 360 });
  assert.equal(computeLeadTurnBudget(10).baseMaxTurns, 280);

  const chDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-23-"));
  const ch: Challenge = {
    unique_code: "multi-01",
    name: "Multi Objective Workspace",
    description: "Four-stage environment",
    flag_count: 4,
    target_info: { target_0: "127.0.0.1:8080" },
  };
  const store = new ChallengeStateStore(chDir, ch);
  store.upsertCredential({ kind: "password", principal: "ops", secret: "s3cr3t", scope: "app", source: "w1", epoch: 1 });

  // LiveWorkerPool auto-scales maxTotalSpawns by flag_count (4 -> 48)
  const scaledPool = new LiveWorkerPool({
    challenge: ch,
    challengeDir: chDir,
    store,
    preflight: { domain: "web", briefing: "Target: http://127.0.0.1:8080", downloadedFiles: [] },
    slotId: 1,
    pass: 2,
    maxActiveWorkers: 4,
    getDeadlineMs: () => Date.now() + 600_000,
    callbacks: {
      spawnWorker: async () => {
        throw new Error("not spawned");
      },
      runWorker: async () => undefined,
      concludeWorker: async () => undefined,
      cleanupWorker: async () => undefined,
    },
  });
  assert.equal(scaledPool.maxTotalSpawns, 48);

  let reqIdx = 0;
  let acceptedNow = 1;
  let capturedUserPrompt = "";
  let capturedToolMessages: Array<{ role: string; content: string }> = [];
  const leadEvents: Array<{ action: string; data?: Record<string, unknown> }> = [];

  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
        messages: Array<{ role: string; content: string }>;
      };
      reqIdx += 1;
      if (reqIdx === 1) {
        capturedUserPrompt = body.messages.find((m) => m.role === "user")?.content ?? "";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "r1",
            object: "chat.completion",
            choices: [
              {
                index: 0,
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "tc-spawn",
                      type: "function",
                      function: {
                        name: "spawn_workers",
                        arguments: JSON.stringify({ workers: [{ title: "probe", task: "check service" }] }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 500, completion_tokens: 20 },
          }),
        );
        // Simulate external acceptance increasing 1 -> 2 before Turn 2!
        acceptedNow = 2;
        return;
      }
      capturedToolMessages = body.messages.filter((m) => m.role === "tool");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "r2",
          object: "chat.completion",
          choices: [
            {
              index: 0,
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "tc-fin",
                    type: "function",
                    function: { name: "finish_session", arguments: JSON.stringify({ status: "park", rationale: "done check" }) },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 600, completion_tokens: 20 },
        }),
      );
    });
  });

  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = (upstream.address() as AddressInfo).port;
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: `http://127.0.0.1:${upPort}/v1`, apiKeys: ["k"] });
  const proxyPort = await proxy.start();

  try {
    const dummyPool = {
      maxActiveWorkers: 4,
      maxTotalSpawns: 48,
      spawnWorkers: async () => ({
        spawned: [{ worker_id: "s1-p2-w1", title: "probe", tier: "sniper" as const, context_mode: "clean" as const, status: "running" as const }],
        active_count: 1,
        total_spawns: 1,
      }),
      waitEvents: async () => ({
        woke_by: "no_active_workers" as const,
        events: [],
        workers: [],
        external_acceptance: { accepted_flags: acceptedNow, flag_count: 4, remaining_sec: 1200 },
      }),
      steerWorker: async () => ({ ok: false, worker_id: "", status: "unknown", message: "" }),
      stopWorker: async () => ({ ok: false, worker_id: "", status: "unknown", message: "" }),
      listWorkers: () => [],
      getExternalStatus: () => ({ accepted_flags: acceptedNow, flag_count: 4, remaining_sec: 1200 }),
      getStats: () => ({ totalSpawns: 1, maxConcurrent: 1, steersDelivered: 0, earlyStops: 0 }),
    };

    await runLeadOrchestrator(
      {
        challenge: ch,
        store,
        preflight: { domain: "web", briefing: "Target: http://127.0.0.1:8080", downloadedFiles: [] },
        pool: dummyPool,
        slotId: 1,
        pass: 2,
        hasUnstartedChallenges: false,
        onLeadEvent: (action, data) => leadEvents.push({ action, data }),
      },
      { proxyPort, modelId: "deepseek-flash" },
    );

    assert.match(capturedUserPrompt, /max_lead_turns=260/);
    assert.match(capturedUserPrompt, /Verified Prior State Snapshot \(Pinwhy \+ Assets\)/);
    assert.match(capturedUserPrompt, /ops/);
    const spawnRes = JSON.parse(capturedToolMessages[0].content) as {
      lead_budget?: { turn: number; max_turns: number; max_total_spawns: number; idle_slots: number };
    };
    assert.equal(spawnRes.lead_budget?.turn, 1);
    assert.equal(spawnRes.lead_budget?.max_turns, 260);
    assert.equal(spawnRes.lead_budget?.max_total_spawns, 48);
    assert.equal(spawnRes.lead_budget?.idle_slots, 4);
    assert.ok(
      leadEvents.some((e) => e.action === "lead_budget_extended" && e.data?.max_turns === 290),
      "external flag progress must extend Lead turn budget by +30",
    );
  } finally {
    await proxy.stop();
    await new Promise<void>((r) => upstream.close(() => r()));
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("P1-24: Lead inspects workspace files freely without L0 hijacking read_file via mechanical idle-read pacing gates", async () => {
  const chDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-24-"));
  const ch: Challenge = {
    unique_code: "pacing-01",
    name: "Unrestricted Lead Read Test",
    description: "Verify Lead can inspect files freely without mechanical read gates",
    flag_count: 1,
    target_info: { target_0: "127.0.0.1:8080" },
  };
  const store = new ChallengeStateStore(chDir, ch);
  fs.mkdirSync(path.join(chDir, "ro"), { recursive: true });
  fs.writeFileSync(path.join(chDir, "ro", "notes.txt"), "line1\nline2\nline3\n", "utf-8");

  let step = 0;
  const toolOutputsByTurn: string[] = [];

  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
        messages: Array<{ role: string; content: string }>;
      };
      const toolMsgs = body.messages.filter((m) => m.role === "tool");
      if (toolMsgs.length > 0) {
        toolOutputsByTurn.push(toolMsgs[toolMsgs.length - 1].content);
      }
      step += 1;

      const tc =
        step <= 12
          ? {
              id: `tc-${step}`,
              type: "function" as const,
              function: { name: "read_file", arguments: JSON.stringify({ path: "ro/notes.txt", start_line: 1, end_line: 3 }) },
            }
          : {
              id: `tc-${step}`,
              type: "function" as const,
              function: { name: "finish_session", arguments: JSON.stringify({ status: "park", rationale: "reads complete" }) },
            };

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: `pace-${step}`,
          object: "chat.completion",
          choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [tc] } }],
          usage: { prompt_tokens: 500, completion_tokens: 20 },
        }),
      );
    });
  });

  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = (upstream.address() as AddressInfo).port;
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: `http://127.0.0.1:${upPort}/v1`, apiKeys: ["k"] });
  const proxyPort = await proxy.start();

  try {
    const dummyPool = {
      maxActiveWorkers: 3,
      maxTotalSpawns: 24,
      spawnWorkers: async () => ({ spawned: [], active_count: 0, total_spawns: 0 }),
      waitEvents: async () => ({
        woke_by: "no_active_workers" as const,
        events: [],
        workers: [],
        external_acceptance: { accepted_flags: 0, flag_count: 1, remaining_sec: 600 },
      }),
      steerWorker: async () => ({ ok: false, worker_id: "", status: "unknown", message: "" }),
      stopWorker: async () => ({ ok: false, worker_id: "", status: "unknown", message: "" }),
      listWorkers: () => [],
      getExternalStatus: () => ({ accepted_flags: 0, flag_count: 1, remaining_sec: 600 }),
      getStats: () => ({ totalSpawns: 0, maxConcurrent: 0, steersDelivered: 0, earlyStops: 0 }),
    };

    await runLeadOrchestrator(
      {
        challenge: ch,
        store,
        preflight: { domain: "web", briefing: "Target: http://127.0.0.1:8080", downloadedFiles: [] },
        pool: dummyPool,
        slotId: 1,
        pass: 1,
        hasUnstartedChallenges: false,
      },
      { proxyPort, modelId: "deepseek-flash" },
    );

    assert.equal(toolOutputsByTurn.length, 12);
    for (const out of toolOutputsByTurn) {
      assert.match(out, /line1/);
      assert.doesNotMatch(out, /\[Lead Pacing/);
    }
  } finally {
    await proxy.stop();
    await new Promise<void>((r) => upstream.close(() => r()));
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("P1-25: Lead observation masking folds historical uid/root slices with [Ref: ...] while Workers preserve them; DeepSeek 1M window & 500k reset threshold", () => {
  const msgs: Array<Record<string, unknown>> = [
    { role: "system", content: "sys" },
    {
      role: "tool",
      content: `File: artifacts/exec_live_w1.md (lines 1-40) [Ref: artifacts/exec_live_w1.md:1-40]\nuid=0(root) root:x:0:0:root:/root:/bin/bash\n${"A".repeat(800)}`,
    },
    {
      role: "tool",
      content: `[FLAG ACCEPTED] objective verified\n${"B".repeat(800)}`,
    },
  ];

  // Normal worker preserves uid=/root: high-signal output verbatim
  const workerMasked = applyObservationMasking(msgs, 3, 600);
  assert.equal(workerMasked.maskedCount, 0);

  // Lead long session folds old uid=/root: read_file slice down to lossless [Ref: ...] pointer, while STILL preserving [FLAG ACCEPTED]
  const leadMasked = applyObservationMasking(msgs, 3, 600, { leadSession: true });
  assert.equal(leadMasked.maskedCount, 1);
  assert.match(String(leadMasked.messages[1].content), /^\[masked-observation:.*\[Ref: artifacts\/exec_live_w1\.md:1-40\]\]$/);
  assert.match(String(leadMasked.messages[2].content), /\[FLAG ACCEPTED\]/);

  // Verify 650k default contextResetTokens in profiles.yaml & 1M DeepSeek contextWindow in models.json
  const prevReset = process.env.FRUIT_CONTEXT_RESET_TOKENS;
  const prevWin = process.env.FRUIT_CONTEXT_WINDOW;
  delete process.env.FRUIT_CONTEXT_RESET_TOKENS;
  delete process.env.FRUIT_CONTEXT_WINDOW;
  const tmpAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-25-"));
  try {
    assert.equal(loadProfile("balanced").contextResetTokens, 650_000);
    assert.equal(loadProfile("eco").contextResetTokens, 650_000);
    assert.equal(loadProfile("balanced").waveStallTurns, 80);
    assert.equal(loadProfile("balanced").stage1StallTurns, 60);
    assert.equal(loadProfile("balanced").maxTurnsWeb, 14);

    writeIsolatedModelsJson(tmpAgentDir, 9999, "opencode/deepseek-v4.1-flash", "w1", "executor");
    const dsCfg = JSON.parse(fs.readFileSync(path.join(tmpAgentDir, "models.json"), "utf-8")) as {
      providers: { deepseek: { models: Array<{ contextWindow: number }> } };
    };
    assert.equal(dsCfg.providers.deepseek.models[0].contextWindow, 1_000_000);

    writeIsolatedModelsJson(tmpAgentDir, 9999, "qwen4-35b", "w2", "executor");
    const qwenCfg = JSON.parse(fs.readFileSync(path.join(tmpAgentDir, "models.json"), "utf-8")) as {
      providers: { deepseek: { models: Array<{ contextWindow: number }> } };
    };
    assert.equal(qwenCfg.providers.deepseek.models[0].contextWindow, 262_144);
  } finally {
    if (prevReset !== undefined) process.env.FRUIT_CONTEXT_RESET_TOKENS = prevReset;
    if (prevWin !== undefined) process.env.FRUIT_CONTEXT_WINDOW = prevWin;
    fs.rmSync(tmpAgentDir, { recursive: true, force: true });
  }
});

test("P1-26: StateStore deduplicates repeated flag_file listings and LiveWorkerPool never passes mechanical stallTurnLimit or wall-clock struggling interrupts", async () => {
  const chDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-26-"));
  const ch: Challenge = {
    unique_code: "multi-26",
    name: "Milestone Dedup & Zero Mechanical Stall",
    description: "Verify milestone dedup and absence of mechanical stall/wall-idle alerts",
    flag_count: 4,
    target_info: { target_0: "127.0.0.1:8080" },
  };
  const store = new ChallengeStateStore(chDir, ch);
  store.recordFlag("flag{aaaa1111-2222-3333-4444-555566667777}", "accepted", "sniffer:bash");

  // 1. StateStore deduplicates repeated flag_file listings for the same flag filename in the same epoch
  assert.equal(store.recordMilestone({ kind: "flag_file", summary: "-rw-r--r-- 1 root root 42 flag1.txt", source: "w1" }, "w1"), true);
  assert.equal(store.recordMilestone({ kind: "flag_file", summary: "ls output changed size 42 flag1.txt", source: "w2" }, "w2"), false);
  assert.equal(store.recordMilestone({ kind: "flag_file", summary: "-rw-r--r-- 1 root root 42 flag2.txt", source: "w2" }, "w2"), true);

  let receivedSpawnOpts: Record<string, unknown> | undefined;
  let releaseWorker: (() => void) | null = null;
  const pool = new LiveWorkerPool({
    challenge: ch,
    challengeDir: chDir,
    store,
    preflight: { domain: "web", briefing: "Target: http://127.0.0.1:8080", downloadedFiles: [] },
    slotId: 1,
    pass: 1,
    maxActiveWorkers: 4,
    getDeadlineMs: () => Date.now() + 600_000,
    callbacks: {
      spawnWorker: async (wid, opts) => {
        receivedSpawnOpts = opts as unknown as Record<string, unknown>;
        return {
          workerId: wid,
          isRunning: () => Boolean(releaseWorker),
          getTurnCount: () => 50,
          abort: async () => { releaseWorker?.(); },
          shutdown: async () => undefined,
        } as unknown as PiRpcWorker;
      },
      runWorker: async () => {
        await new Promise<void>((resolve) => { releaseWorker = resolve; });
      },
      concludeWorker: async () => undefined,
      cleanupWorker: async () => undefined,
    },
  });

  try {
    await pool.spawnWorkers([{ title: "long worker", task: "deep analysis", context_mode: "clean" }]);
    assert.equal("stallTurnLimit" in (receivedSpawnOpts ?? {}), false, "LiveWorkerPool must not pass mechanical stallTurnLimit");
    pool.updateWorkerActivity("s1-p1-w1", "bash: python3 deep_check.py", 50, 240_000);
    const liveSnap = pool.listWorkers().find((w) => w.worker_id === "s1-p1-w1")!;
    assert.equal(liveSnap.turns, 50);
    assert.equal(liveSnap.context_tokens, 240_000);

    // Release worker -> waitEvents must contain ONLY worker_finished (zero synthetic struggling/wall-idle alerts)
    releaseWorker?.();
    const wait1 = await pool.waitEvents({ mode: "all", timeout_sec: 5 });
    assert.equal(wait1.events.length, 1);
    assert.equal(wait1.events[0].kind, "worker_finished");
  } finally {
    releaseWorker?.();
    await pool.shutdownAll();
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("P1-27: snapshot pins Accepted Objectives ledger for multi-flag runs, and passive HTTP sniffer drops off-scope public FQDNs", () => {
  const chDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-27-"));
  try {
    const ch: Challenge = {
      unique_code: "multi-27",
      name: "Snapshot Ledger & Endpoint Filter",
      description: "Multi-flag snapshot ledger test",
      flag_count: 4,
      target_info: { target_0: "10.0.187.40:80" },
    };
    const store = new ChallengeStateStore(chDir, ch);
    store.recordFlag("flag{1111aaaa-2222-3333-4444-55556666bbbb}", "accepted", "sniffer:bash");
    store.recordFlag("flag{9999cccc-8888-7777-6666-55554444dddd}", "accepted", "agent:submit_flag");
    const snap = store.renderCompactSnapshot(4000);
    assert.match(snap, /## Accepted Objectives \(2\/4 Claimed — Do NOT Re-Harvest\)/);
    assert.match(snap, /flag\{111\.\.\.bbbb\}/);
    assert.match(snap, /agent:submit_flag/);

    // Off-scope public FQDNs filtered out; IPs, single-label internal hosts, .internal, and explicit allowed targets preserved
    assert.equal(isOffScopePublicEndpointHost("mariadb.com", ["10.0.187.40"]), true);
    assert.equal(isOffScopePublicEndpointHost("api.github.com", ["10.0.187.40"]), true);
    assert.equal(isOffScopePublicEndpointHost("172.18.0.3", ["10.0.187.40"]), false);
    assert.equal(isOffScopePublicEndpointHost("intranet", ["10.0.187.40"]), false);
    assert.equal(isOffScopePublicEndpointHost("oa.corp.internal", ["10.0.187.40"]), false);
    assert.equal(isOffScopePublicEndpointHost("app.target.example.com", ["app.target.example.com"]), false);

    const mixedCmd =
      "curl -s https://mariadb.com/docs/connect https://api.github.com/search/repositories?q=test http://172.18.0.3/login.php http://intranet/api/v1";
    const obs = extractHttpObservations(mixedCmd, "HTTP/1.1 200 OK\n", ["10.0.187.40"]);
    const paths = obs.map((o) => o.path);
    assert.deepEqual(paths, ["/login.php", "/api/v1"]);
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("P1-28: previously rejected decoy flag NEVER returns duplicate=true (sequential or concurrent), while accepted flag returns duplicate=true", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-28-"));
  const submitLog: string[] = [];
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as { flag?: string };
      const flag = String(body.flag ?? "");
      submitLog.push(flag);
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        if (flag === "flag{real_valid_2}") {
          res.end(JSON.stringify({ correct: true, message: "accepted" }));
        } else {
          res.end(JSON.stringify({ correct: false, message: "wrong flag" }));
        }
      }, 40);
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as AddressInfo).port;

  try {
    const ch: Challenge = {
      unique_code: "decoy-28",
      name: "Decoy Dedup",
      description: "Verify rejected decoy is not reported as duplicate",
      flag_count: 1,
      target_info: { target_0: "127.0.0.1:8080" },
    };
    const store = new ChallengeStateStore(dir, ch);
    const client = new TSecClient({ baseUrl: `http://127.0.0.1:${port}`, token: "tok", hosted: false });
    const submittingFlags = new Set<string>();
    const { onFlag } = createWorkerIpcCallbacks({
      worker: { abort: async () => undefined } as unknown as PiRpcWorker,
      workerId: "w1",
      challenge: ch,
      effectiveDomain: "web",
      isMultiFlag: false,
      store,
      client,
      proxyPort: 9999,
      siblingTargetIps: () => [],
      submittingFlags,
      doomReasons: new Set(),
      log: () => undefined,
      onFlagsUpdated: () => undefined,
      onMilestoneResetStall: () => undefined,
      extendMultiFlagDeadline: () => undefined,
      grantSingleFlagMilestoneBonus: () => undefined,
      abortAllChallengeWorkers: () => undefined,
    });

    // 1. Sequential: passive sniffer rejects decoy -> explicit submit_flag MUST get previouslyRejected=true & duplicate=false
    const rDecoy1 = await onFlag("flag{decoy_fake_1}", "sniffer:bash");
    assert.equal(rDecoy1.accepted, false);
    assert.equal(rDecoy1.duplicate, false);
    assert.equal(store.getFlagStatus("flag{decoy_fake_1}"), "rejected");

    const rDecoy2 = await onFlag("flag{decoy_fake_1}", "agent:submit_flag");
    assert.equal(rDecoy2.accepted, false);
    assert.equal(rDecoy2.duplicate, false, "Rejected decoy MUST NOT masquerade as duplicate ('already accepted')");
    assert.equal(rDecoy2.previouslyRejected, true);
    assert.equal(submitLog.filter((f) => f === "flag{decoy_fake_1}").length, 1, "Rejected decoy MUST stay deduped locally");

    // 2. Concurrent race on a rejected decoy: second caller awaits verdict and receives previouslyRejected=true, NOT duplicate=true
    const [rc1, rc2] = await Promise.all([
      onFlag("flag{decoy_race_9}", "sniffer:bash"),
      onFlag("flag{decoy_race_9}", "agent:submit_flag"),
    ]);
    assert.equal(rc1.accepted, false);
    assert.equal(rc2.accepted, false);
    assert.equal(rc2.duplicate, false);
    assert.equal(rc2.previouslyRejected, true);
    assert.equal(submitLog.filter((f) => f === "flag{decoy_race_9}").length, 1);

    // 3. Real accepted flag re-submission genuinely returns duplicate=true (and not previouslyRejected)
    const rOk1 = await onFlag("flag{real_valid_2}", "agent:submit_flag");
    assert.equal(rOk1.accepted, true);
    assert.equal(rOk1.completed, true);
    assert.equal(store.getFlagStatus("flag{real_valid_2}"), "accepted");

    const rOk2 = await onFlag("flag{real_valid_2}", "sniffer:bash");
    assert.equal(rOk2.accepted, false);
    assert.equal(rOk2.duplicate, true);
    assert.equal(rOk2.previouslyRejected, undefined);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-29: Lead SSE streaming survives long active thinking streams, assembles fragmented tool_calls/reasoning, and times out on true silence", async () => {
  // 1. Active slow stream whose total time (180ms) exceeds idleTimeoutMs (90ms) MUST succeed when chunks keep arriving
  const encoder = new TextEncoder();
  const slowChunks = [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "第一段思考—" } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "第二段推理" } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "finish_session", arguments: "{\"status\":\"park\"," } }] } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "\"rationale\":\"中文说明\"}" } }] }, finish_reason: "tool_calls" }] })}\n\n`,
    `data: [DONE]\n\n`,
  ];
  const activeStream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const c of slowChunks) {
        await new Promise((r) => setTimeout(r, 45));
        controller.enqueue(encoder.encode(c));
      }
      controller.close();
    },
  });
  const parsed = await readLeadChatCompletionResponse(
    new Response(activeStream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    { idleTimeoutMs: 100, totalTimeoutMs: 2_000 },
  );
  const msg = (parsed.choices as Array<{ message: Record<string, unknown> }>)[0].message;
  assert.equal(msg.reasoning_content, "第一段思考—第二段推理");
  const tcs = msg.tool_calls as Array<{ id: string; function: { name: string; arguments: string } }>;
  assert.equal(tcs.length, 1);
  assert.equal(tcs[0].id, "call_1");
  assert.equal(tcs[0].function.name, "finish_session");
  assert.deepEqual(JSON.parse(tcs[0].function.arguments), { status: "park", rationale: "中文说明" });

  // 2. Truly silent HTTP SSE stream MUST abort promptly once idleTimeoutMs elapses
  let abortedFlag = false;
  const openSilentResponses: http.ServerResponse[] = [];
  const silentSrv = http.createServer((_req, res) => {
    openSilentResponses.push(res);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "start..." } }] })}\n\n`);
  });
  await new Promise<void>((r) => silentSrv.listen(0, "127.0.0.1", () => r()));
  const silentPort = (silentSrv.address() as AddressInfo).port;
  const silentAbort = new AbortController();
  try {
    const silentRes = await fetch(`http://127.0.0.1:${silentPort}/stream`, { signal: silentAbort.signal });
    await assert.rejects(
      readLeadChatCompletionResponse(silentRes, {
        idleTimeoutMs: 80,
        totalTimeoutMs: 2_000,
        onTimeout: (reason) => {
          abortedFlag = true;
          silentAbort.abort(new Error(reason));
        },
      }),
      /lead_stream_idle_timeout/,
    );
    assert.equal(abortedFlag, true);
  } finally {
    for (const r of openSilentResponses) r.destroy();
    await new Promise<void>((r) => silentSrv.close(() => r()));
  }

  // 3. End-to-end runLeadOrchestrator over LocalLlmProxy sends stream:true and preserves reasoning_content across turns
  const chDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-29-"));
  const seenStreams: boolean[] = [];
  const seenReasoningInTurn2: string[] = [];
  let reqCount = 0;
  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      reqCount += 1;
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
        stream?: boolean;
        messages?: Array<Record<string, unknown>>;
      };
      seenStreams.push(Boolean(body.stream));
      if (reqCount === 1) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "checking workspace" } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "tc_ls", type: "function", function: { name: "list_dir", arguments: "{\"path\":\".\"}" } }] }, finish_reason: "tool_calls" }] })}\n\n`);
        res.end("data: [DONE]\n\n");
      } else {
        for (const m of body.messages ?? []) {
          if (m.role === "assistant" && typeof m.reasoning_content === "string") {
            seenReasoningInTurn2.push(m.reasoning_content);
          }
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "tc_fin", type: "function", function: { name: "finish_session", arguments: "{\"status\":\"park\",\"rationale\":\"sse ok\"}" } }] }, finish_reason: "tool_calls" }] })}\n\n`);
        res.end("data: [DONE]\n\n");
      }
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  const upPort = (upstream.address() as AddressInfo).port;
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: `http://127.0.0.1:${upPort}/v1`, apiKeys: ["k"] });
  const proxyPort = await proxy.start();
  try {
    const ch: Challenge = {
      unique_code: "sse-29",
      name: "Lead SSE",
      description: "SSE test",
      flag_count: 1,
      target_info: { target_0: "127.0.0.1:8080" },
    };
    const store = new ChallengeStateStore(chDir, ch);
    const pool = new LiveWorkerPool({
      challenge: ch,
      challengeDir: chDir,
      store,
      preflight: { domain: "web", briefing: "http://127.0.0.1:8080", downloadedFiles: [] },
      slotId: 1,
      pass: 1,
      maxActiveWorkers: 2,
      getDeadlineMs: () => Date.now() + 300_000,
      callbacks: {
        spawnWorker: async () => {
          throw new Error("not spawned");
        },
        concludeWorker: async () => undefined,
        cleanupWorker: async () => undefined,
      },
    });
    const out = await runLeadOrchestrator(
      {
        challenge: ch,
        store,
        pool,
        preflight: { domain: "web", briefing: "http://127.0.0.1:8080", downloadedFiles: [] },
        pass: 1,
        slotId: 1,
        hasUnstartedChallenges: false,
      },
      { proxyPort, modelId: "deepseek-reasoner" },
    );
    assert.equal(out.status, "park");
    assert.deepEqual(seenStreams, [true, true], "Lead MUST send stream:true to prevent non-streaming thinking timeouts");
    assert.deepEqual(seenReasoningInTurn2, ["checking workspace"], "Lead MUST echo SSE reasoning_content back verbatim");
  } finally {
    await proxy.stop();
    await new Promise<void>((r) => upstream.close(() => r()));
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("P1-30: warmConclude default timeout widened to 120s (15s on lead_stop) and diagnostics alert reflects 120s window", () => {
  assert.equal(WARM_CONCLUDE_TIMEOUT_MS, 120_000);
  assert.equal(WARM_CONCLUDE_STOP_TIMEOUT_MS, 15_000);
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-30-"));
  try {
    appendRunEvent(runDir, {
      ts: Date.now(),
      level: "WARN",
      scope: "web-30",
      message: "warm conclude timeout",
      kind: "conclude",
      data: { mode: "warm", outcome: "timeout" },
    });
    const diag = buildRunDiagnostics(runDir, [], { profile: "balanced", model: "m", plannerModel: "m" });
    assert.ok(diag.alerts.some((a) => a.includes("120s")), "Diagnostics alert must reflect 120s warmConclude timeout");
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("P1-31: Phase 1 context unlock — full-command SHA-256 avoids prefix collision, L1 raises threshold to 16KB/300L without long-line duplication, and thinking level resolves cleanly", () => {
  // 1. Long-path inline commands sharing an identical >160-char prefix MUST NOT collide in DoomLoopTracker
  const tracker = new DoomLoopTracker(4, 2);
  const longPrefix =
    "cd /Users/example/workspace/runs/benchmark-long-run-id-2026/challenge-001/workers/s1-p1-w1 && python3 - <<'EOF'\nimport json, urllib.request\n# shared boilerplate header padding\n";
  assert.ok(longPrefix.length > 160);
  for (let i = 1; i <= 5; i++) {
    tracker.recordToolCall("bash", `${longPrefix}print("variant_${i}")\nEOF`);
    tracker.recordToolResult("same_output");
    assert.equal(tracker.onTurnEnd().action, "none", `Distinct script variant #${i} must not collide as exact_loop`);
  }
  // Same command producing changing outputs MUST NOT trigger exact_loop either
  for (let i = 1; i <= 5; i++) {
    tracker.recordToolCall("bash", `${longPrefix}print("poll")\nEOF`);
    tracker.recordToolResult(`dynamic_output_${i}`);
    assert.equal(tracker.onTurnEnd().action, "none", `Same command with changing output #${i} must not trigger exact_loop`);
  }

  // 2. L1 threshold widened to 16KB / 300 lines; medium outputs stay intact, single-line >16KB slices cleanly without doubling
  assert.equal(OUTPUT_MAX_BYTES, 16_384);
  assert.equal(OUTPUT_MAX_LINES, 300);
  const mediumText = Array.from({ length: 180 }, (_, i) => `line_${i + 1}: payload_value_${i}`).join("\n");
  assert.ok(Buffer.byteLength(mediumText, "utf-8") > 4096 && Buffer.byteLength(mediumText, "utf-8") < 16_384);
  const mediumRes = shapeToolOutput("bash", mediumText, "/tmp/medium.log");
  assert.equal(mediumRes.shaped, false, "Medium output <=16KB and <=300 lines should remain intact");
  assert.equal(mediumRes.text, mediumText);

  const singleLineHuge = "A".repeat(12_000) + "MIDDLE_MARKER" + "Z".repeat(12_000);
  const hugeRes = shapeToolOutput("bash", singleLineHuge, "/tmp/huge.log");
  assert.equal(hugeRes.shaped, true);
  assert.ok(hugeRes.text.length < singleLineHuge.length, "Single-line >16KB text must shrink rather than duplicate");
  assert.match(hugeRes.text, /truncated .* chars in long-line output/);
  assert.equal(hugeRes.text.includes("MIDDLE_MARKER"), false);

  // 3. Thinking level resolution
  assert.equal(resolveThinkingLevel("deepseek-flash", undefined, ""), "high");
  assert.equal(resolveThinkingLevel("deepseek-flash", undefined, "xhigh"), "xhigh");
  assert.equal(resolveThinkingLevel("deepseek-flash", "off", "xhigh"), "off");
  assert.equal(resolveThinkingLevel("qwen-coder", undefined, ""), undefined);
  assert.equal(resolveThinkingLevel("qwen-coder", undefined, "medium"), "medium");
});

test("P1-32: Phase 2 --orchestration deep — clean Pass 2 perspective reset, 650k context-reset relay continuity, and external acceptance authority", async () => {
  const chDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-32-deep-"));
  const ch: Challenge = {
    unique_code: "deep-01",
    name: "Deep Continuous Mode",
    description: "Verify long-horizon continuous orchestration and clean Pass 2 reset",
    flag_count: 2,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(chDir, ch);
  store.registerContainerEpoch(["127.0.0.1:18080"]);

  try {
    // Seed both a subjective hypothesis AND objective accepted flag + credential
    store.recordValidatedNode({
      type: "hypothesis",
      title: "PASS1_SUBJECTIVE_DEAD_HYPOTHESIS_DO_NOT_LEAK",
      status: "open",
      confidence: "suspected",
      author: "s1-p1-d1",
    });
    store.recordFlag("flag{deep_part_one}", "accepted", "submit_flag", "s1-p1-d1");
    store.upsertCredential(
      { kind: "token", principal: "svc", secret: "tok_epoch1_valid", scope: "target_0/api", source: "conclude:s1-p1-d1" },
      "s1-p1-d1",
    );

    // 1. Pass 2 Segment 1 MUST run clean fresh-perspective reset: omits subjective Pinwhy bias, keeps objective ledger & creds
    const p2Prompt = buildDeepInitialPrompt({
      challenge: ch,
      store,
      preflight: { domain: "web", briefing: "Target: http://127.0.0.1:18080", downloadedFiles: [] },
      workerId: "s1-p2-d1",
      pass: 2,
      segment: 0,
      isContextResetRelay: false,
    });
    assert.equal(p2Prompt.isolatePeerWorkers, true, "Pass 2 Segment 1 must isolate peer dirs & .pinwhy/");
    assert.match(p2Prompt.prompt, /Clean Fresh-Perspective Reset/);
    assert.match(p2Prompt.prompt, /flag\{deep_part_one\}/);
    assert.match(p2Prompt.prompt, /tok_epoch1_valid/);
    assert.doesNotMatch(p2Prompt.prompt, /PASS1_SUBJECTIVE_DEAD_HYPOTHESIS_DO_NOT_LEAK/);

    // 2. Context-reset relay segment mounts verified snapshot & previous artifact pointer without isolating peer facts
    const relayPrompt = buildDeepInitialPrompt({
      challenge: ch,
      store,
      preflight: { domain: "web", briefing: "Target: http://127.0.0.1:18080", downloadedFiles: [] },
      workerId: "s1-p1-d2",
      pass: 1,
      segment: 1,
      isContextResetRelay: true,
      previousArtifactPath: "artifacts/exec_deep_p1_s1_s1-p1-d1.md",
    });
    assert.equal(relayPrompt.isolatePeerWorkers, false);
    assert.match(relayPrompt.prompt, /Context Window Relay Snapshot/);
    assert.match(relayPrompt.prompt, /exec_deep_p1_s1_s1-p1-d1\.md/);

    // 3. runDeepOrchestrator relays cleanly across a 650k context reset and completes once platform accepts final flag
    const spawnedIds: string[] = [];
    const concludedTags: string[] = [];
    let ctxResetPending = false;
    const events: Array<{ kind: string; data?: Record<string, unknown> }> = [];

    const res = await runDeepOrchestrator({
      challenge: ch,
      challengeDir: chDir,
      store,
      preflight: { domain: "web", briefing: "Target: http://127.0.0.1:18080", downloadedFiles: [] },
      slotId: 1,
      pass: 1,
      pass2ForceSniper: false,
      getDeadlineMs: () => Date.now() + 300_000,
      consumeContextResetFlag: () => {
        const hit = ctxResetPending;
        ctxResetPending = false;
        return hit;
      },
      spawnWorker: async (wid) => {
        spawnedIds.push(wid);
        return {
          workerId: wid,
          isRunning: () => false,
          abort: async () => undefined,
        } as unknown as PiRpcWorker;
      },
      runWorker: async (w, prompt) => {
        if (w.workerId === "s1-p1-d1") {
          ctxResetPending = true;
        } else if (w.workerId === "s1-p1-d2") {
          assert.match(prompt, /Context Window Relay Snapshot/);
          store.recordFlag("flag{deep_part_two}", "accepted", "submit_flag", w.workerId);
        }
      },
      concludeWorker: async (_w, _wid, reason) => {
        concludedTags.push(reason);
      },
      cleanupWorker: async () => undefined,
      onWorkerErrorTag: () => undefined,
      onUiPhase: () => undefined,
      log: () => undefined,
      recordEvent: (_lvl, _scope, _msg, kind, data) => {
        events.push({ kind, data });
      },
    });

    assert.equal(res.exitReason, "solved");
    assert.equal(res.shouldParkForPass2, false);
    assert.equal(res.segments, 2);
    assert.equal(res.hotForked, true);
    assert.deepEqual(spawnedIds, ["s1-p1-d1", "s1-p1-d2"]);
    assert.deepEqual(concludedTags, ["deep_seg1_ctx_reset"]);
    assert.equal(events.at(-1)?.kind, "deep");
    assert.equal(events.at(-1)?.data?.accepted_flags, 2);
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});
