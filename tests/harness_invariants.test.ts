import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { replay as replayPinwhy } from "../src/vendor/pinwhy-core/lib/core.js";
import { createWorkerIpcCallbacks } from "../src/kernel/collab/challenge_ipc.js";
import { computeChallengeProgress, mergeCumulativeChallengeSummary } from "../src/kernel/accounting/mission_accounting.js";
import { extractIntentContextSpec } from "../src/kernel/runtime/wave_context.js";
import { createDelegateHandler, readSafeFocusAttachments } from "../src/kernel/collab/delegation.js";
import {
  buildChallengeFileIndex,
  exportLiveWorkerTailArtifact,
  extractWorkerExecutionReceipt,
  formatReceiptHighlight,
  judgeReadFile,
  judgeReadFileRef,
  writeLeadHandoffArtifact,
} from "../src/kernel/state/evidence_index.js";
import { buildTeammateInitialPrompt, CollabRuntime } from "../src/kernel/collab/collab_runtime.js";
import { applyObservationMasking, LocalLlmProxy, resolveObservationMaskWatermark } from "../src/kernel/llm/llm_proxy.js";
import { PiRpcWorker, resolveThinkingLevel, writeIsolatedModelsJson } from "../src/kernel/runtime/pi_runner.js";
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  resolveEffectiveContextResetTokens,
  resolveEffectiveContextWindow,
  resolveEffectiveMaxTokens,
} from "../src/kernel/llm/proxy_helpers.js";
import { loadProfile } from "../src/runners/cli.js";
import { checkCommandScope, isHarnessInternalPath, isPeerWorkerWritePath } from "../src/kernel/security/scope_policy.js";
import {
  appendRunEvent,
  buildRunDiagnostics,
  reconcileAttemptTimingFromEvents,
  reconstructSummariesFromRunDir,
  writeRunSummary,
} from "../src/kernel/observability/report.js";
import { DualTrackScheduler } from "../src/kernel/runtime/scheduler.js";
import { ChallengeStateStore } from "../src/kernel/state/state_store.js";
import { TSecClient } from "../src/arenas/tsecbench.js";
import type { Challenge, ChallengeRunSummary } from "../src/kernel/core/types.js";
import { KernelWatchdog } from "../src/kernel/runtime/watchdog.js";
import { DoomLoopTracker } from "../src/pi-extensions/doom-loop-breaker.js";
import { extractHttpObservations, isOffScopePublicEndpointHost } from "../src/pi-extensions/flag-sniffer.js";
import { OUTPUT_MAX_BYTES, OUTPUT_MAX_LINES, shapeToolOutput } from "../src/pi-extensions/output-and-pacing.js";
import { WARM_CONCLUDE_STOP_TIMEOUT_MS, WARM_CONCLUDE_TIMEOUT_MS } from "../src/strategy/conclude.js";
import {
  buildDeepInitialPrompt,
  buildTeamLeadInitialPrompt,
  createDefaultStrategyHooks,
  runDeepOrchestrator,
} from "../src/strategy/index.js";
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

    // Objective verified credential increases goalScore
    store.upsertCredential({ kind: "cookie", principal: "admin", secret: "sess_verified_123", scope: "target_0" }, "w1");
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
  assert.match(cleanAttach.textBlock, /PEER_BIAS_SECRET/, "Lead-explicit workspace file must stay readable (ADR-0016)");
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
                focus_paths: ["ro/app.py", ".pinwhy/events.jsonl", "workers/peer-w1/main.asm"],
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
          fs.writeFileSync(path.join(store.workersDir, "peer-w1", "main.asm"), "LEAD_SHARED_DISASM");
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

    // Clean subagent saw objective, boundaries, ro/app.py, and Lead-explicit main.asm, but NOT Pinwhy bias or .pinwhy/
    assert.match(subPromptSeen, /Boundaries \(do NOT touch\/overlap\): Do NOT test \/admin endpoints/);
    assert.match(subPromptSeen, /CLEAN_APP_CODE_999/);
    assert.match(subPromptSeen, /LEAD_SHARED_DISASM/);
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
    extendMultiFlagDeadline: () => undefined,
    abortAllChallengeWorkers: () => undefined,
  });

  await onAsset({ kind: "poc", path: "solve_attempt_1.py" });
  await onAsset({ kind: "poc", path: "poc_attempt_2.py" });
  assert.equal(store.getAssets().pocs.length, 2);
  assert.equal(computeChallengeProgress(store).goalScore, 0, "scratch poc filenames must NOT inflate goalScore");
  // Deprecated regex milestone IPC must be cleanly rejected
  const msRes = await onAsset({ kind: "milestone", milestoneKind: "rce_or_shell", summary: "uid=0(root)" });
  assert.equal(msRes.accepted, false);
  assert.equal(msRes.reason, "unsupported_asset_kind");

  // E2E check: Layer 1 blocks bash access to internal harness ledger (.pinwhy/) and Judge stagnant converges after 2 waves
  const e2eDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-clean-iso-"));
  const mockTsec = new MockTSecServer("test-token");
  const tsecUrl = await mockTsec.start();

  let sawInternalBlocked = false;
  let cleanAttempted = false;
  const mockLlm = new MockLlmServer([], {
    onRoleRequest: (_role, messages) => {
      const joined = messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
      if (joined.includes("[ScopeGuard BLOCKED]")) {
        sawInternalBlocked = true;
        return { content: "Acknowledged harness internal isolation." };
      }
      if (joined.includes("mode=clean") && !cleanAttempted) {
        cleanAttempted = true;
        return {
          toolCalls: [{ id: "peek_1", name: "bash", arguments: { command: "cat ../../.pinwhy/events.jsonl" } }],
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

    assert.equal(sawInternalBlocked, true, "Layer 1 must physically block bash access to .pinwhy/ internal harness files");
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

test("P1-12: orthogonal Layer 1 internal guard + Layer 2 concurrent write isolation allow shared reads while blocking internals and peer writes", () => {
  const chDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-12-"));
  try {
    const ownDir = path.join(chDir, "workers", "s1-p1-w1");
    const peerDir = path.join(chDir, "workers", "s1-p1-lead");
    const artDir = path.join(chDir, "artifacts");
    fs.mkdirSync(ownDir, { recursive: true });
    fs.mkdirSync(peerDir, { recursive: true });
    fs.mkdirSync(artDir, { recursive: true });

    // Layer 1 blocks internal harness files across bash & file tools
    assert.equal(checkCommandScope("cat ../.pinwhy/events.jsonl", { proxyPort: 9999 }).forbidden, true);
    assert.equal(checkCommandScope("cat ../../mailbox.jsonl", { proxyPort: 9999 }).forbidden, true);
    assert.equal(checkCommandScope("cat ../.control/token", { proxyPort: 9999 }).forbidden, true);
    assert.equal(isHarnessInternalPath(path.join(chDir, ".pinwhy", "events.jsonl"), chDir, ownDir), true);
    assert.equal(isHarnessInternalPath(path.join(chDir, "mailbox.jsonl"), chDir, ownDir), true);

    // Reading Lead's disassembled artifact or HTTP target /workers/ routes MUST be allowed (zero clean read-jail false positives)
    assert.equal(checkCommandScope(`cat ${peerDir}/main.asm`, { proxyPort: 9999 }).forbidden, false);
    assert.equal(checkCommandScope(`curl http://10.0.0.2/workers/status`, { proxyPort: 9999 }).forbidden, false);
    assert.equal(isHarnessInternalPath(path.join(peerDir, "main.asm"), chDir, ownDir), false);

    // Layer 2 Write Isolation blocks writing into peer workers/ or artifacts/, while allowing writes to own workerDir
    assert.equal(isPeerWorkerWritePath(path.join(peerDir, "main.asm"), chDir, ownDir), true);
    assert.equal(isPeerWorkerWritePath(path.join(artDir, "out.log"), chDir, ownDir), true);
    assert.equal(isPeerWorkerWritePath(path.join(ownDir, "my_poc.py"), chDir, ownDir), false);
    assert.equal(isPeerWorkerWritePath("my_poc.py", chDir, ownDir), false);
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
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

test("P1-17: registerChallengeLog routes pre-spawn Lead telemetry cleanly without cross-challenge bleed", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-17-"));
  const chADir = path.join(tmpDir, "ch-a");
  const chBDir = path.join(tmpDir, "ch-b");
  const chA: Challenge = {
    unique_code: "ch-a",
    name: "Challenge A",
    description: "Pre-spawn telemetry isolation",
    difficulty: "medium",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const chB: Challenge = { ...chA, unique_code: "ch-b", name: "Challenge B" };
  const storeA = new ChallengeStateStore(chADir, chA);
  const storeB = new ChallengeStateStore(chBDir, chB);

  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "cmpl-1",
        object: "chat.completion",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
        usage: { prompt_tokens: 500, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 0 } },
      }),
    );
  });

  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const upPort = (upstream.address() as AddressInfo).port;
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: `http://127.0.0.1:${upPort}/v1`, apiKeys: ["test-key"] });
  const proxyPort = await proxy.start();

  try {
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

    const r = await fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-fruit-worker-id": "s2-p1-lead",
        "x-fruit-challenge-code": "ch-a",
        "x-fruit-role": "executor",
      },
      body: JSON.stringify({ model: "deepseek-reasoner", messages: [{ role: "user", content: "ping" }] }),
    });
    assert.equal(r.status, 200);
    await r.json();

    assert.equal(fs.existsSync(storeA.proxyLogPath), true, "Expected ch-a/llm_proxy.jsonl to record pre-spawn Lead turn");
    const linesA = fs.readFileSync(storeA.proxyLogPath, "utf-8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(linesA.length, 1);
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

test("P1-19: extractWorkerExecutionReceipt deterministically extracts surfaces, unique anomalies, created files, and delta highlights", () => {
  const chDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-19-"));
  const ch: Challenge = {
    unique_code: "receipt-01",
    name: "Receipt Extractor",
    description: "Verify deterministic trace receipt extraction",
    difficulty: "medium",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(chDir, ch);
  try {
    const wid = "s1-p1-w1";
    const wDir = store.ensureWorkerDir(wid);
    fs.writeFileSync(path.join(wDir, "probe_sqli.py"), "print('test')\n", "utf-8");
    const events = [
      { workerId: wid, type: "tool_execution_start", toolName: "bash", args: { command: "curl -sS -i -X POST -d \"q='\" http://127.0.0.1:8080/api/search" } },
      {
        workerId: wid,
        type: "message_end",
        message: {
          role: "toolResult",
          toolName: "bash",
          content: [{ type: "text", text: "HTTP/1.1 500 Internal Server Error\nsqlite3.OperationalError: unrecognized token" }],
        },
      },
    ];
    fs.appendFileSync(store.tracePath, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
    const receipt = extractWorkerExecutionReceipt({
      challengeDir: chDir,
      tracePath: store.tracePath,
      workerId: wid,
      workerDir: wDir,
      deltaFindings: ["confirmed fact: SQLite syntax error"],
    });
    assert.equal(receipt.tool_calls, 1);
    assert.ok(receipt.tested_surfaces.some((s) => s.includes("POST /api/search")));
    assert.ok(receipt.unique_anomalies.some((a) => /500|sqlite3/i.test(a)));
    assert.ok(receipt.created_files.some((f) => f.endsWith("probe_sqli.py")));
    assert.match(formatReceiptHighlight(receipt), /SQLite syntax error/);
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("P1-21: clean teammate mounts verified objective credentials without Pinwhy bias, and Pass 2 Team Lead mounts artifacts/lead_handoff.md", () => {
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
  try {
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

    const cleanPrompt = buildTeammateInitialPrompt({
      challenge: ch,
      challengeDir: chDir,
      store,
      preflight: { domain: "web", briefing: "Target: http://127.0.0.1:8080", downloadedFiles: [] },
      workerId: "w2",
      workerDir: store.ensureWorkerDir("s1-p1-w2"),
      spec: { title: "Fresh angle", task: "Audit /export", mode: "clean" },
      mode: "clean",
      tier: "fast",
      roster: [],
      tasks: [],
    });
    assert.match(cleanPrompt, /Verified Objective Infrastructure/);
    assert.match(cleanPrompt, /AlicePass123!/);
    assert.doesNotMatch(cleanPrompt, /SUBJECTIVE_BIAS_HYPOTHESIS_ONLY_SQLI/);

    const p1LeadDir = store.ensureWorkerDir("s1-p1-lead");
    fs.writeFileSync(path.join(p1LeadDir, "proto_client.py"), "print('client')\n", "utf-8");
    store.recordArtifactRef("proto_client.py", "s1-p1-lead", "binary RPC framing client");

    const handoffRel = writeLeadHandoffArtifact({
      challengeDir: chDir,
      artifactsDir: store.artifactsDir,
      pass: 1,
      acceptedFlags: 0,
      flagCount: 1,
      leadStatus: "completed",
      rationale: "Ruled out /login; /api/export returned 500 on template payload.",
      workers: [
        {
          worker_id: "w1",
          title: "Probe export",
          tier: "fast",
          status: "idle",
          turns: 12,
          report_preview: "Verdict: /api/export 500 on {{7*7}}",
          artifact_path: "artifacts/exec_team_s1-p1-w1.md",
          artifact_lines: 180,
        },
      ],
    });
    assert.equal(handoffRel, "artifacts/lead_handoff.md");

    const { prompt: pass2Prompt } = buildTeamLeadInitialPrompt({
      challenge: ch,
      challengeDir: chDir,
      store,
      preflight: { domain: "web", briefing: "Target: http://127.0.0.1:8080", downloadedFiles: [] },
      workerDir: store.ensureWorkerDir("s1-p2-lead"),
      pass: 2,
      segment: 0,
      maxActiveWorkers: 4,
      maxWarmWorkers: 8,
      isContextResetRelay: false,
    });
    assert.match(pass2Prompt, /Prior Pass Lead Handoff \(Optional On-Demand Reference/);
    assert.match(pass2Prompt, /\.\.\/\.\.\/artifacts\/lead_handoff\.md/);
    assert.match(pass2Prompt, /Reusable Pass 1 Artifacts & Scripts/);
    assert.match(pass2Prompt, /\.\.\/s1-p1-lead\/proto_client\.py.*binary RPC framing client/);
    // Anti-anchoring: Pass 1 subjective narrative stays on disk in lead_handoff.md, NOT inlined into Pass 2 initial prompt
    assert.doesNotMatch(pass2Prompt, /\{\{7\*7\}\}/);
    const handoffDisk = fs.readFileSync(path.join(store.artifactsDir, "lead_handoff.md"), "utf-8");
    assert.match(handoffDisk, /\/api\/export returned 500/);
    assert.match(handoffDisk, /artifacts\/exec_team_s1-p1-w1\.md/);
  } finally {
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

  // Verify 650k default contextResetTokens in profiles.yaml & unified 16384 maxTokens in models.json
  const prevModel = process.env.DEEPSEEK_MODEL;
  const prevReset = process.env.FRUIT_CONTEXT_RESET_TOKENS;
  const prevWin = process.env.FRUIT_CONTEXT_WINDOW;
  const prevMax = process.env.FRUIT_MAX_TOKENS;
  delete process.env.DEEPSEEK_MODEL;
  delete process.env.FRUIT_CONTEXT_RESET_TOKENS;
  delete process.env.FRUIT_CONTEXT_WINDOW;
  delete process.env.FRUIT_MAX_TOKENS;
  const tmpAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-25-"));
  try {
    assert.equal(loadProfile("balanced").contextResetTokens, 650_000);
    assert.equal(loadProfile("eco").contextResetTokens, 650_000);
    assert.equal(loadProfile("balanced").maxTurnsWeb, 14);

    writeIsolatedModelsJson(tmpAgentDir, 9999, "opencode/deepseek-v4.1-flash", "w1", "executor");
    const dsCfg = JSON.parse(fs.readFileSync(path.join(tmpAgentDir, "models.json"), "utf-8")) as {
      providers: { "fruit-proxy": { models: Array<{ contextWindow: number; maxTokens: number }> } };
    };
    assert.equal(dsCfg.providers["fruit-proxy"].models[0].contextWindow, 1_000_000);
    assert.equal(dsCfg.providers["fruit-proxy"].models[0].maxTokens, 16_384);

    writeIsolatedModelsJson(tmpAgentDir, 9999, "qwen4-35b", "w2", "executor");
    const qwenCfg = JSON.parse(fs.readFileSync(path.join(tmpAgentDir, "models.json"), "utf-8")) as {
      providers: { "fruit-proxy": { models: Array<{ contextWindow: number; maxTokens: number }> } };
    };
    assert.equal(qwenCfg.providers["fruit-proxy"].models[0].contextWindow, 262_144);
    assert.equal(qwenCfg.providers["fruit-proxy"].models[0].maxTokens, 16_384);
  } finally {
    if (prevModel !== undefined) process.env.DEEPSEEK_MODEL = prevModel;
    if (prevReset !== undefined) process.env.FRUIT_CONTEXT_RESET_TOKENS = prevReset;
    if (prevWin !== undefined) process.env.FRUIT_CONTEXT_WINDOW = prevWin;
    if (prevMax !== undefined) process.env.FRUIT_MAX_TOKENS = prevMax;
    fs.rmSync(tmpAgentDir, { recursive: true, force: true });
  }
});

test("P1-26: CollabRuntime never passes mechanical stallTurnLimit", async () => {
  const chDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-26-"));
  const ch: Challenge = {
    unique_code: "multi-26",
    name: "Zero Mechanical Stall",
    description: "Verify absence of mechanical stall/wall-idle alerts",
    flag_count: 4,
    target_info: { target_0: "127.0.0.1:8080" },
  };
  const store = new ChallengeStateStore(chDir, ch);
  store.recordFlag("flag{aaaa1111-2222-3333-4444-555566667777}", "accepted", "sniffer:bash");

  let receivedSpawnOpts: Record<string, unknown> | undefined;
  let releaseWorker: (() => void) | null = null;
  const runtime = new CollabRuntime({
    challenge: ch,
    challengeDir: chDir,
    store,
    preflight: { domain: "web", briefing: "Target: http://127.0.0.1:8080", downloadedFiles: [] },
    slotId: 1,
    pass: 1,
    maxActiveWorkers: 4,
    getDeadlineMs: () => Date.now() + 600_000,
    getWorkerContextTokens: () => 240_000,
    spawnWorker: async (wid, opts) => {
      receivedSpawnOpts = opts as unknown as Record<string, unknown>;
      let running = true;
      return {
        workerId: wid,
        isRunning: () => running,
        getTurnCount: () => 50,
        getSessionFile: () => path.join(opts.sessionDir, `${wid}.jsonl`),
        getLastAssistantText: () => "deep analysis done",
        promptAndWait: async () => {
          await new Promise<void>((resolve) => { releaseWorker = resolve; });
          return "deep analysis done";
        },
        steer: async () => undefined,
        abort: async () => { releaseWorker?.(); },
        shutdown: async () => { running = false; },
      } as unknown as PiRpcWorker;
    },
    cleanupWorker: async (w) => w.shutdown(),
  });

  try {
    await runtime.spawnMembers([{ title: "long worker", task: "deep analysis", mode: "clean" }]);
    assert.equal("stallTurnLimit" in (receivedSpawnOpts ?? {}), false, "CollabRuntime must not pass mechanical stallTurnLimit");
    const liveSnap = runtime.listMemberSnapshots().find((w) => w.worker_id === "w1")!;
    assert.equal(liveSnap.turns, 50);
    assert.equal(liveSnap.context_tokens, 240_000);

    releaseWorker?.();
    const wait1 = await runtime.waitEvents({ mode: "all", timeout_sec: 5 });
    assert.equal(wait1.events.length, 1);
    assert.equal(wait1.events[0].kind, "worker_idle");
  } finally {
    releaseWorker?.();
    await runtime.shutdownAll();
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
      extendMultiFlagDeadline: () => undefined,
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

  // 2. L1 threshold widened to 32KB / 600 lines; medium outputs stay intact, single-line >32KB slices cleanly without doubling
  assert.equal(OUTPUT_MAX_BYTES, 32_768);
  assert.equal(OUTPUT_MAX_LINES, 600);
  const mediumText = Array.from({ length: 180 }, (_, i) => `line_${i + 1}: payload_value_${i}`).join("\n");
  assert.ok(Buffer.byteLength(mediumText, "utf-8") > 4096 && Buffer.byteLength(mediumText, "utf-8") < 32_768);
  const mediumRes = shapeToolOutput("bash", mediumText, "/tmp/medium.log");
  assert.equal(mediumRes.shaped, false, "Medium output <=32KB and <=600 lines should remain intact");
  assert.equal(mediumRes.text, mediumText);

  const singleLineHuge = "A".repeat(20_000) + "MIDDLE_MARKER" + "Z".repeat(20_000);
  const hugeRes = shapeToolOutput("bash", singleLineHuge, "/tmp/huge.log");
  assert.equal(hugeRes.shaped, true);
  assert.ok(hugeRes.text.length < singleLineHuge.length, "Single-line >32KB text must shrink rather than duplicate");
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

test("P1-32: Unified model token budget & window-scaled contextReset/masking invariants across 1M/262k/200k/128k/64k/32k", () => {
  // 1. Default maxTokens is model-agnostic (16384 for >=64k windows; 8192 protection only on 32k; explicit override wins)
  assert.equal(DEFAULT_MAX_OUTPUT_TOKENS, 16_384);
  assert.equal(resolveEffectiveMaxTokens(1_000_000, {}), 16_384);
  assert.equal(resolveEffectiveMaxTokens(262_144, {}), 16_384);
  assert.equal(resolveEffectiveMaxTokens(131_072, {}), 16_384);
  assert.equal(resolveEffectiveMaxTokens(65_536, {}), 16_384);
  assert.equal(resolveEffectiveMaxTokens(32_768, {}), 8_192);
  assert.equal(resolveEffectiveMaxTokens(262_144, { FRUIT_MAX_TOKENS: "32768" }), 32_768);
  assert.equal(resolveEffectiveMaxTokens(1_000_000, { FRUIT_MAX_TOKENS: "4096" }), 4_096);

  // 2. Context window resolution & upward lift when only FRUIT_CONTEXT_RESET_TOKENS is raised
  assert.equal(resolveEffectiveContextWindow("deepseek-v4.1-flash", {}), 1_000_000);
  assert.equal(resolveEffectiveContextWindow("qwen4-35b-a3b-uncensored", {}), 262_144);
  assert.equal(resolveEffectiveContextWindow("qwen4-35b", { FRUIT_CONTEXT_WINDOW: "131072" }), 131_072);
  assert.equal(resolveEffectiveContextWindow("qwen4-35b", { FRUIT_CONTEXT_RESET_TOKENS: "300000" }), 360_000);

  // 3. Auto contextResetTokens & observation masking watermark stay strictly ordered across all window sizes
  const matrix: Array<{
    label: string;
    model: string;
    env: NodeJS.ProcessEnv;
    wantWindow: number;
    wantMaxTok: number;
    wantReset: number;
    wantMask: number;
  }> = [
    { label: "1M DeepSeek", model: "deepseek-v4.1-flash", env: {}, wantWindow: 1_000_000, wantMaxTok: 16_384, wantReset: 650_000, wantMask: 455_000 },
    { label: "262k Qwen", model: "qwen4-35b-a3b-uncensored", env: {}, wantWindow: 262_144, wantMaxTok: 16_384, wantReset: 204_472, wantMask: 143_130 },
    { label: "200k Claude", model: "claude-sonnet", env: { FRUIT_CONTEXT_WINDOW: "200000" }, wantWindow: 200_000, wantMaxTok: 16_384, wantReset: 156_000, wantMask: 109_200 },
    { label: "128k Open", model: "llama-128k", env: { FRUIT_CONTEXT_WINDOW: "131072" }, wantWindow: 131_072, wantMaxTok: 16_384, wantReset: 102_236, wantMask: 71_565 },
    { label: "64k Local", model: "local-64k", env: { FRUIT_CONTEXT_WINDOW: "65536" }, wantWindow: 65_536, wantMaxTok: 16_384, wantReset: 45_056, wantMask: 31_539 },
    { label: "32k Small", model: "local-32k", env: { FRUIT_CONTEXT_WINDOW: "32768" }, wantWindow: 32_768, wantMaxTok: 8_192, wantReset: 20_480, wantMask: 14_336 },
  ];

  for (const tc of matrix) {
    const win = resolveEffectiveContextWindow(tc.model, tc.env);
    const maxTok = resolveEffectiveMaxTokens(win, tc.env);
    const reset = resolveEffectiveContextResetTokens(650_000, tc.model, tc.env);
    const mask = resolveObservationMaskWatermark(undefined, reset, tc.model, tc.env);
    assert.equal(win, tc.wantWindow, `${tc.label}: contextWindow`);
    assert.equal(maxTok, tc.wantMaxTok, `${tc.label}: maxTokens`);
    assert.equal(reset, tc.wantReset, `${tc.label}: contextResetTokens`);
    assert.equal(mask, tc.wantMask, `${tc.label}: maskWatermark`);
    assert.ok(mask < reset, `${tc.label}: watermark must be strictly below contextResetTokens`);
    assert.ok(reset + maxTok + 4096 <= win, `${tc.label}: reset + maxTokens + Pi headroom must fit contextWindow`);
  }

  // 4. Explicit FRUIT_CONTEXT_RESET_TOKENS: respected within headroom, clamped if conflicting with smaller explicit window
  assert.equal(
    resolveEffectiveContextResetTokens(650_000, "qwen4-35b", {
      FRUIT_CONTEXT_WINDOW: "131072",
      FRUIT_CONTEXT_RESET_TOKENS: "110000",
    }),
    110_000,
  );
  assert.equal(
    resolveEffectiveContextResetTokens(650_000, "qwen4-35b", {
      FRUIT_CONTEXT_WINDOW: "131072",
      FRUIT_CONTEXT_RESET_TOKENS: "200000",
    }),
    110_592,
  );
  assert.equal(
    resolveEffectiveContextResetTokens(650_000, "qwen4-35b", {
      FRUIT_CONTEXT_RESET_TOKENS: "300000",
    }),
    300_000,
  );

  // 5. End-to-end loadProfile + writeIsolatedModelsJson linkage when switching DEEPSEEK_MODEL to a non-DeepSeek model
  const saved = {
    DEEPSEEK_MODEL: process.env.DEEPSEEK_MODEL,
    FRUIT_CONTEXT_WINDOW: process.env.FRUIT_CONTEXT_WINDOW,
    FRUIT_CONTEXT_RESET_TOKENS: process.env.FRUIT_CONTEXT_RESET_TOKENS,
    FRUIT_MAX_TOKENS: process.env.FRUIT_MAX_TOKENS,
  };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-p1-32-"));
  try {
    process.env.DEEPSEEK_MODEL = "qwen4-35b-a3b-uncensored";
    delete process.env.FRUIT_CONTEXT_WINDOW;
    delete process.env.FRUIT_CONTEXT_RESET_TOKENS;
    delete process.env.FRUIT_MAX_TOKENS;

    const qwen262 = loadProfile("balanced");
    assert.equal(qwen262.model, "qwen4-35b-a3b-uncensored");
    assert.equal(qwen262.contextResetTokens, 204_472);

    writeIsolatedModelsJson(tmpDir, 9999, qwen262.model, "w-qwen", "executor");
    const qwenModels = JSON.parse(fs.readFileSync(path.join(tmpDir, "models.json"), "utf-8")) as {
      providers: { "fruit-proxy": { models: Array<{ contextWindow: number; maxTokens: number }> } };
    };
    assert.equal(qwenModels.providers["fruit-proxy"].models[0].contextWindow, 262_144);
    assert.equal(qwenModels.providers["fruit-proxy"].models[0].maxTokens, 16_384);

    process.env.FRUIT_CONTEXT_WINDOW = "131072";
    const qwen128 = loadProfile("balanced");
    assert.equal(qwen128.contextResetTokens, 102_236);
    writeIsolatedModelsJson(tmpDir, 9999, qwen128.model, "w-qwen-128", "executor");
    const qwen128Models = JSON.parse(fs.readFileSync(path.join(tmpDir, "models.json"), "utf-8")) as {
      providers: { "fruit-proxy": { models: Array<{ contextWindow: number; maxTokens: number }> } };
    };
    assert.equal(qwen128Models.providers["fruit-proxy"].models[0].contextWindow, 131_072);
    assert.equal(qwen128Models.providers["fruit-proxy"].models[0].maxTokens, 16_384);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
