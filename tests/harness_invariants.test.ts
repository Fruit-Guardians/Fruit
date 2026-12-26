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
import { readSafeFocusAttachments } from "../src/kernel/delegation.js";
import { buildChallengeFileIndex, judgeReadFile } from "../src/kernel/evidence_index.js";
import { LocalLlmProxy } from "../src/kernel/llm_proxy.js";
import {
  appendRunEvent,
  reconcileAttemptTimingFromEvents,
  reconstructSummariesFromRunDir,
} from "../src/kernel/report.js";
import { DualTrackScheduler } from "../src/kernel/scheduler.js";
import { ChallengeStateStore } from "../src/kernel/state_store.js";
import { TSecClient } from "../src/kernel/tsec_client.js";
import type { Challenge, ChallengeRunSummary } from "../src/kernel/types.js";
import { KernelWatchdog } from "../src/kernel/watchdog.js";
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
            { id: "hy1", evidence_artifact: "f1: refuted", reason: "dead" },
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
        // Step 2: bash prints 2 decoy flags -> trips passive sniffer circuit breaker
        return {
          toolCalls: [{ id: "sh_1", name: "bash", arguments: { command: `echo "flag{decoy_bash_111} flag{decoy_bash_222}"` } }],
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
