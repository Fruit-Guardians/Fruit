import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { replay } from "../src/vendor/pinwhy-core/lib/core.js";
import { buildTeammateInitialPrompt } from "../src/kernel/collab/collab_context.js";
import { SharedTaskBoard } from "../src/kernel/collab/collab_tasks.js";
import {
  buildCompactionRehydrationBlock,
  SECURITY_COMPACTION_INSTRUCTIONS,
} from "../src/kernel/runtime/compaction_policy.js";
import {
  ingestCriticExhaustedToPinwhy,
  ingestTaskTerminalToPinwhy,
  ingestTeammateReportToPinwhy,
  renderLiveWorkingMemoryBlock,
} from "../src/kernel/state/live_memory.js";
import { LocalLlmProxy } from "../src/kernel/llm/llm_proxy.js";
import { InPlaceEscalationController } from "../src/kernel/llm/model_escalation.js";
import {
  buildColdSummaryRequestParams,
  prepareColdSummaryProxyBody,
  resolveModelReasoningProfile,
} from "../src/kernel/llm/model_profile.js";
import type { PiRpcWorker } from "../src/kernel/runtime/pi_runner.js";
import { isDuplicateMemoryTitle, projectActivePinwhy } from "../src/kernel/state/pinwhy_projection.js";
import { hasCrossRunIsolationViolation } from "../src/kernel/security/scope_cross_run.js";
import { buildRewindContinuationPrompt } from "../src/kernel/runtime/session_tree.js";
import { ChallengeStateStore } from "../src/kernel/state/state_store.js";
import type { Challenge, PreflightResult } from "../src/kernel/core/types.js";
import {
  buildConcludeInstruction,
  ingestConcludeReport,
  parseConcludeJson,
  runFallbackConclude,
  runWarmConclude,
} from "../src/strategy/conclude.js";
import { buildTeamLeadInitialPrompt, runTeamOrchestrator } from "../src/strategy/team.js";
import { makeTempDir } from "./helpers.js";

function makeChallenge(code = "lm-01"): Challenge {
  return {
    unique_code: code,
    name: "Live Memory & Thinking Test",
    flag_count: 1,
    category: "web",
    description: "test",
    targets: ["http://10.10.0.5:8080"],
  };
}

function makePreflight(): PreflightResult {
  return {
    domain: "web",
    briefing: "Target http://10.10.0.5:8080 running Flask app.",
    targets: ["http://10.10.0.5:8080"],
    ready: true,
  };
}

test("LM-1: ingestTeammateReportToPinwhy ingests anchored confirmed/ruled-out verdicts, blocks unanchored/internal refs, and deduplicates", () => {
  const dir = makeTempDir("fruit-lm-1-");
  const ch = makeChallenge("lm-01");
  const store = new ChallengeStateStore(dir, ch);
  const wDir = store.ensureWorkerDir("s1-p1-w1");
  fs.writeFileSync(path.join(store.roDir, "app.py"), "def admin(): pass\n");
  fs.writeFileSync(path.join(wDir, "poc.py"), "print('ok')\n");
  fs.mkdirSync(path.join(dir, ".control"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".control", "secret.txt"), "top-secret\n");

  // 1. Anchored confirmed report with `(1)` syntax -> accepted
  const r1 = ingestTeammateReportToPinwhy(store, {
    workerId: "w1",
    title: "Auth Audit",
    turnOutcome: "completed",
    workerDir: wDir,
    reportText: [
      "(1) Verdict: Confirmed SQLi auth bypass on /api/login.",
      "(2) Exact Anchors: `ro/app.py:1-1`, `poc.py`",
      "(3) Artifacts: `workers/s1-p1-w1/poc.py`",
      "(4) Unresolved / Next: Pivot to admin endpoint.",
    ].join("\n"),
  });
  assert.equal(r1.factsAdded, 1);
  assert.equal(r1.deadEndsAdded, 0);

  // 2. Duplicate report -> deduplicated
  const rDup = ingestTeammateReportToPinwhy(store, {
    workerId: "w1",
    title: "Auth Audit",
    turnOutcome: "completed",
    workerDir: wDir,
    reportText: [
      "1. **Verdict**: Confirmed SQLi auth bypass on /api/login.",
      "2. **Exact Anchors**: `ro/app.py:1-1`",
    ].join("\n"),
  });
  assert.equal(rDup.factsAdded, 0);
  assert.equal(rDup.skipped, 1);

  // 3. Anchored ruled-out report -> recorded as dead end
  const rDead = ingestTeammateReportToPinwhy(store, {
    workerId: "w2",
    title: "JWT Check",
    turnOutcome: "completed",
    workerDir: wDir,
    reportText: [
      "### 1. Verdict",
      "Ruled out JWT alg=none forgery; strict HS256 secret check enforced.",
      "### 2. Exact Anchors",
      "`../../ro/app.py:1`",
    ].join("\n"),
  });
  assert.equal(rDead.deadEndsAdded, 1);

  // 4. Unanchored verbal claim -> skipped (EvidenceGate anti-hallucination)
  const rNoAnchor = ingestTeammateReportToPinwhy(store, {
    workerId: "w3",
    title: "Unverified Guess",
    turnOutcome: "completed",
    workerDir: wDir,
    reportText: "(1) Verdict: Confirmed RCE via pickle deserialization.\n(2) Exact Anchors: ro/nonexistent.py:99",
  });
  assert.equal(rNoAnchor.factsAdded, 0);
  assert.equal(rNoAnchor.skipped, 1);

  // 5. Harness-internal ref -> blocked
  const rInternal = ingestTeammateReportToPinwhy(store, {
    workerId: "w4",
    title: "Internal Leak Attempt",
    turnOutcome: "completed",
    workerDir: wDir,
    reportText: "(1) Verdict: Confirmed secret.\n(2) Exact Anchors: `.control/secret.txt`",
  });
  assert.equal(rInternal.factsAdded, 0);
  assert.equal(rInternal.skipped, 1);

  // 6. Non-completed turn outcome -> skipped
  const rAborted = ingestTeammateReportToPinwhy(store, {
    workerId: "w5",
    title: "Aborted Run",
    turnOutcome: "thinking_exhausted",
    workerDir: wDir,
    reportText: "(1) Verdict: Confirmed bug.\n(2) Exact Anchors: `ro/app.py:1`",
  });
  assert.equal(rAborted.factsAdded, 0);
  assert.equal(rAborted.skipped, 1);

  const nodes = Object.values(replay(dir).nodes);
  assert.ok(nodes.some((n) => n.type === "fact" && n.status === "confirmed" && n.title.includes("Auth Audit")));
  assert.ok(nodes.some((n) => n.type === "hypothesis" && n.status === "dead" && n.title.includes("JWT Check")));
});

test("LM-2: SharedTaskBoard terminal done/abandoned syncs verified evidence to Pinwhy while unverified abandoned intents stay out of live memory", () => {
  const dir = makeTempDir("fruit-lm-2-");
  const ch = makeChallenge("lm-02");
  const store = new ChallengeStateStore(dir, ch);
  fs.writeFileSync(path.join(store.roDir, "server.js"), "app.get('/export', ...)\n");
  fs.writeFileSync(path.join(store.roDir, "waf.conf"), "deny all\n");

  const board = new SharedTaskBoard(store);
  const t1 = board.createTask({ title: "Audit /export handler", owner: "w1", owner_principal: "s1-p1-w1" });
  const t2 = board.createTask({ title: "Probe SSRF on /proxy", owner: "w2", owner_principal: "s1-p1-w2" });
  const t3 = board.createTask({ title: "Unanchored abandoned branch", owner: "w3", owner_principal: "s1-p1-w3" });

  const u1 = board.updateTask(
    t1.id,
    { status: "done", result_summary: "Confirmed path traversal in /export", evidence_paths: ["ro/server.js"] },
    "s1-p1-w1",
  );
  assert.equal(u1.ok, true);

  const u2 = board.updateTask(
    t2.id,
    { status: "abandoned", result_summary: "Strict allowlist blocks SSRF", evidence_paths: ["ro/waf.conf"] },
    "s1-p1-w2",
  );
  assert.equal(u2.ok, true);

  // Abandoned task WITHOUT evidence_paths MUST NOT appear in live working memory
  const u3 = board.updateTask(
    t3.id,
    { status: "abandoned", result_summary: "Ran out of time, no proof" },
    "s1-p1-w3",
  );
  assert.equal(u3.ok, true);

  // Direct dedup check
  const dupRes = ingestTaskTerminalToPinwhy(store, u1.ok ? u1.task : t1, "s1-p1-w1");
  assert.equal(dupRes.factsAdded, 0);

  const block = renderLiveWorkingMemoryBlock(store, 1200);
  assert.match(block, /Confirmed path traversal in \/export/);
  assert.match(block, /Strict allowlist blocks SSRF/);
  assert.doesNotMatch(block, /Unanchored abandoned branch/);
});

test("LM-3: P0 bash/pty guard blocks $HOME and runs-parent ancestor traversal while preserving awk ~ and src/tools/skills access", () => {
  const tmp = makeTempDir("fruit-sec-ancestor-");
  const runsRoot = path.join(tmp, "runs");
  const runDir = path.join(runsRoot, "run-ab");
  const chDir = path.join(runDir, "ch-01");
  const wDir = path.join(chDir, "workers", "s1-p1-lead");
  fs.mkdirSync(wDir, { recursive: true });
  const homeDir = os.homedir();

  // P0 regressions caught in live A/B test on PCHAL-2027-0117
  assert.equal(hasCrossRunIsolationViolation(`timeout 90 find ${homeDir} /tmp /opt -maxdepth 7 -name "*flag*"`, chDir, wDir, runDir), true);
  assert.equal(hasCrossRunIsolationViolation("find $HOME -maxdepth 4 -name '*.env'", chDir, wDir, runDir), true);
  assert.equal(hasCrossRunIsolationViolation("find ~ -maxdepth 3 -name '*.txt'", chDir, wDir, runDir), true);
  assert.equal(hasCrossRunIsolationViolation("ls ~", chDir, wDir, runDir), true);
  assert.equal(hasCrossRunIsolationViolation(`find ${tmp} -maxdepth 3 -name assets.json`, chDir, wDir, runDir), true);

  // Zero false positives on legitimate commands
  assert.equal(hasCrossRunIsolationViolation("awk '$1 ~ /foo/ {print $2}' data.txt", chDir, wDir, runDir), false);
  assert.equal(hasCrossRunIsolationViolation("find /tmp -maxdepth 1 -name 'probe*'", chDir, wDir, runDir), false);
  assert.equal(hasCrossRunIsolationViolation(`cd ${chDir} && ls -la ro/`, chDir, wDir, runDir), false);
  assert.equal(hasCrossRunIsolationViolation(`cat ${path.resolve("src/skills/reverse.md")}`, chDir, wDir, runDir), false);
});

test("LM-4: Live Pinwhy projects into Compaction (deduping redundant scope), team-mode spawn, and Rewind — and is STRICTLY omitted from clean-mode spawn", () => {
  const dir = makeTempDir("fruit-lm-4-");
  const ch = makeChallenge("lm-04");
  const store = new ChallengeStateStore(dir, ch);
  const wDir = store.ensureWorkerDir("s1-p1-w1");
  fs.writeFileSync(path.join(store.roDir, "target.c"), "int main() {}\n");

  ingestTeammateReportToPinwhy(store, {
    workerId: "w1",
    title: "Binary Recon",
    turnOutcome: "completed",
    workerDir: wDir,
    reportText: "(1) Verdict: Confirmed heap UAF in parse_req.\n(2) Exact Anchors: `ro/target.c:1`",
  });
  const criticRes = ingestCriticExhaustedToPinwhy(
    store,
    ["Stack buffer overflow on login() is mitigated by canary"],
    ["ro/target.c"],
  );
  assert.equal(criticRes.deadEndsAdded, 1);

  // 1. Compaction rehydration includes live Pinwhy and avoids redundant [scope=...] echo when scope === title
  const compactBlock = buildCompactionRehydrationBlock({ challenge: ch, store, sharedPtys: [] });
  assert.match(compactBlock, /Verified Team Facts \(Live Pinwhy\)/);
  assert.match(compactBlock, /Confirmed heap UAF in parse_req/);
  assert.match(compactBlock, /Stack buffer overflow on login\(\) is mitigated/);
  assert.doesNotMatch(compactBlock, /\[scope=Stack buffer overflow/);
  assert.match(SECURITY_COMPACTION_INSTRUCTIONS, /<= 1,500 words/);

  // 2. Team-mode teammate spawn includes live Pinwhy
  const teamPrompt = buildTeammateInitialPrompt({
    challenge: ch,
    challengeDir: dir,
    store,
    preflight: makePreflight(),
    workerId: "w2",
    workerDir: store.ensureWorkerDir("s1-p1-w2"),
    spec: { title: "Heap Exploit", task: "Build heap UAF chain", mode: "team" },
    mode: "team",
    tier: "fast",
    roster: [],
    tasks: [],
  });
  assert.match(teamPrompt, /Verified Team Facts \(Live Pinwhy\)/);
  assert.match(teamPrompt, /Confirmed heap UAF in parse_req/);

  // 3. Clean-mode teammate spawn MUST NOT receive live Pinwhy facts or dead ends
  const cleanPrompt = buildTeammateInitialPrompt({
    challenge: ch,
    challengeDir: dir,
    store,
    preflight: makePreflight(),
    workerId: "w3",
    workerDir: store.ensureWorkerDir("s1-p1-w3"),
    spec: { title: "Fresh Audit", task: "Independent analysis", mode: "clean" },
    mode: "clean",
    tier: "fast",
    roster: [],
    tasks: [],
  });
  assert.doesNotMatch(cleanPrompt, /Live Pinwhy/);
  assert.doesNotMatch(cleanPrompt, /Confirmed heap UAF in parse_req/);
  assert.doesNotMatch(cleanPrompt, /Stack buffer overflow on login/);

  // 4. Rewind continuation prompt includes live Pinwhy
  const rewindPrompt = buildRewindContinuationPrompt({
    challenge: ch,
    store,
    workerDir: wDir,
    checkpointLabel: "baseline",
    abandonedLesson: "Dead end branch",
    workspaceDelta: [],
    nextDirective: "Try alternative angle",
  });
  assert.match(rewindPrompt, /Verified Team Facts \(Live Pinwhy\)/);
  assert.match(rewindPrompt, /Confirmed heap UAF in parse_req/);
});

test("TE-1: Escalation protects KV-Cache on default-high single model, supports opt-in medium->high boost, and skips binary-only models", async () => {
  const qwenProfile = resolveModelReasoningProfile("qwen4-35b-a3b-uncensored", {});
  const dsProfile = resolveModelReasoningProfile("deepseek-reasoner", {});
  assert.equal(qwenProfile.compat.supportsReasoningEffort, true);
  assert.equal(dsProfile.compat.supportsReasoningEffort, false);

  // 1. Single model already at default "high": no mid-session thinking shift (preserves Prefix KV-Cache across all vendors)
  const singleHigh = new InPlaceEscalationController({
    primaryModelId: "qwen4-35b-a3b-uncensored",
    primaryThinkingLevel: "high",
    primarySupportsReasoning: true,
    primarySupportsReasoningEffort: true,
    env: {},
  });
  assert.deepEqual(singleHigh.requestEscalation("post_compaction_stagnation", 300_000), {
    action: "skip",
    why: "no_higher_tier",
  });

  // 2. Single model explicitly configured at "medium": post_compaction_stagnation boosts medium -> high and restores on quota
  const singleMed = new InPlaceEscalationController({
    primaryModelId: "qwen4-35b-a3b-uncensored",
    primaryThinkingLevel: "medium",
    primarySupportsReasoning: true,
    primarySupportsReasoningEffort: true,
    thinkingEscalationTurns: 2,
    env: {},
  });
  const boost = singleMed.requestEscalation("post_compaction_stagnation", 300_000);
  assert.equal(boost.action, "escalate_thinking");
  if (boost.action === "escalate_thinking") assert.equal(boost.thinkingLevel, "high");
  assert.equal(singleMed.onTurnEnd(false).action, "none");
  const d1 = singleMed.onTurnEnd(false);
  assert.equal(d1.action, "deescalate");
  if (d1.action === "deescalate") {
    assert.equal(d1.restoreThinkingLevel, "medium");
    assert.equal(d1.why, "quota_exhausted");
  }

  // 3. Binary-only model (DeepSeek): safely skips upward thinking switches
  const binaryCtrl = new InPlaceEscalationController({
    primaryModelId: "deepseek-reasoner",
    primaryThinkingLevel: "high",
    primarySupportsReasoning: true,
    primarySupportsReasoningEffort: false,
    env: {},
  });
  assert.deepEqual(binaryCtrl.requestEscalation("post_compaction_stagnation", 300_000), {
    action: "skip",
    why: "no_higher_tier",
  });
});

test("TE-2: Zero-output length truncation NEVER bumps global max_tokens; cold compaction & fallbackConclude enforce bounded non-thinking and warmConclude aborts on timeout", async () => {
  // 1. Unit contract for cold summary params across model families
  assert.deepEqual(buildColdSummaryRequestParams("deepseek-reasoner", 4096, {}), {
    max_tokens: 4096,
    thinking: { type: "disabled" },
  });
  assert.deepEqual(buildColdSummaryRequestParams("qwen4-35b-a3b-uncensored", 4096, {}), {
    max_tokens: 4096,
    enable_thinking: false,
  });
  assert.deepEqual(buildColdSummaryRequestParams("o3-mini", 4096, {}), {
    max_completion_tokens: 4096,
    reasoning_effort: "low",
  });

  // DashScope keeps top-level enable_thinking only; self-hosted OpenAI-compatible mirrors chat_template_kwargs
  const rawCompact = Buffer.from(JSON.stringify({ model: "qwen4", max_tokens: 49152, enable_thinking: false }));
  const selfHosted = prepareColdSummaryProxyBody(rawCompact, {
    isCompactionReq: true,
    isConcludeRole: false,
    targetBaseUrl: "http://127.0.0.1:8000/v1",
    isJson: true,
  });
  const shJson = JSON.parse(selfHosted.body.toString("utf-8")) as Record<string, unknown>;
  assert.equal(shJson.max_tokens, 8192);
  assert.deepEqual(shJson.chat_template_kwargs, { enable_thinking: false });

  const dashScope = prepareColdSummaryProxyBody(rawCompact, {
    isCompactionReq: true,
    isConcludeRole: false,
    targetBaseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    isJson: true,
  });
  const dsJson = JSON.parse(dashScope.body.toString("utf-8")) as Record<string, unknown>;
  assert.equal(dsJson.max_tokens, 8192);
  assert.equal(dsJson.chat_template_kwargs, undefined);

  // 2. Live LocalLlmProxy test: zero-output thinking length != bump; visible content length == bump; compaction capped & non-thinking; fallbackConclude mirrors chat_template_kwargs
  const capturedBodies: Array<Record<string, unknown>> = [];
  let reqSeq = 0;
  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      reqSeq += 1;
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>;
      capturedBodies.push(body);
      if (reqSeq === 1) {
        // Pure thinking exhaustion (0 visible content, 0 tool_calls) -> MUST NOT bump max_tokens
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "looping thoughts" }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "length" }], usage: { prompt_tokens: 1000, completion_tokens: 32768 } })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      if (reqSeq === 2) {
        // Real visible content truncation -> MUST bump max_tokens
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ id: "c2", choices: [{ index: 0, delta: { role: "assistant", content: "long python script..." }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: "c2", choices: [{ index: 0, delta: {}, finish_reason: "length" }], usage: { prompt_tokens: 1000, completion_tokens: 32768 } })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      // req 3 (after bump), req 4 (compaction), req 5 (fallbackConclude)
      const isFallback = reqSeq === 5;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: `c${reqSeq}`,
        choices: [{
          index: 0,
          message: {
            role: "assistant",
            content: isFallback
              ? JSON.stringify({ confirmed_facts: [], credentials: [], internal_hosts: [], dead_ends: [], open_leads: [] })
              : "ok",
          },
          finish_reason: "stop",
        }],
        usage: { prompt_tokens: 500, completion_tokens: 20 },
      }));
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
  const upPort = (upstream.address() as AddressInfo).port;
  const dir = makeTempDir("fruit-te2-proxy-");
  const ch = makeChallenge("te2-02");
  const store = new ChallengeStateStore(dir, ch);
  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: `http://127.0.0.1:${upPort}/v1`,
    apiKeys: ["test-key-te2"],
    requireV1Auth: true,
  });
  const proxyPort = await proxy.start();
  proxy.registerChallengeLog(ch.unique_code, store.proxyLogPath, 1);

  try {
    const post = async (extraHeaders: Record<string, string>, payload: Record<string, unknown>) => {
      const r = await fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${proxy.getInternalLlmToken()}`,
          "x-fruit-challenge-code": ch.unique_code,
          "x-fruit-worker-id": "s1-p1-lead",
          ...extraHeaders,
        },
        body: JSON.stringify(payload),
      });
      await r.text();
    };

    // Req 1: zero-output thinking length -> adaptive ceiling stays 32768
    await post({ "x-fruit-role": "sniper" }, { model: "qwen4-35b-a3b-uncensored", stream: true, max_tokens: 16384, messages: [{ role: "user", content: "hi" }] });
    assert.equal(capturedBodies[0].max_tokens, 32768);

    // Req 2: STILL 32768 (NOT bumped after zero-output!), returns visible content length -> bumps to 49152
    await post({ "x-fruit-role": "sniper" }, { model: "qwen4-35b-a3b-uncensored", stream: true, max_tokens: 16384, messages: [{ role: "user", content: "hi2" }] });
    assert.equal(capturedBodies[1].max_tokens, 32768);

    // Req 3: bumped to 49152 after genuine visible truncation
    await post({ "x-fruit-role": "sniper" }, { model: "qwen4-35b-a3b-uncensored", stream: false, max_tokens: 16384, messages: [{ role: "user", content: "hi3" }] });
    assert.equal(capturedBodies[2].max_tokens, 49152);

    // Req 4: Compaction stays capped at 8192 AND mirrors chat_template_kwargs.enable_thinking=false
    await post(
      { "x-fruit-role": "conclude", "x-fruit-compaction": "1" },
      { model: "qwen4-35b-a3b-uncensored", stream: false, max_tokens: 16384, enable_thinking: false, messages: [{ role: "user", content: "compact" }] },
    );
    assert.equal(capturedBodies[3].max_tokens, 8192);
    assert.deepEqual(capturedBodies[3].chat_template_kwargs, { enable_thinking: false });

    // Req 5: runFallbackConclude sends bounded 4096 + enable_thinking=false + mirrored chat_template_kwargs
    const fb = await runFallbackConclude(
      proxyPort,
      "qwen4-35b-a3b-uncensored",
      store,
      { proxyPort },
      "s1-p1-lead",
      "warm_timeout",
      proxy.getInternalLlmToken(),
    );
    assert.ok(fb);
    assert.equal(capturedBodies[4].max_tokens, 4096);
    assert.equal(capturedBodies[4].enable_thinking, false);
    assert.deepEqual(capturedBodies[4].chat_template_kwargs, { enable_thinking: false });

    // Verify llm_proxy.jsonl recorded length_zero_output_no_bump on req 1 and max_tokens_bump:49152 on req 2
    const logs = fs.readFileSync(store.proxyLogPath, "utf-8").trim().split("\n").map((l) => JSON.parse(l) as { guards?: string[] });
    assert.ok(logs[0].guards?.includes("length_zero_output_no_bump"));
    assert.ok(logs[1].guards?.includes("max_tokens_bump:49152"));

    // 3. runWarmConclude aborts in-flight worker stream when promptAndWait times out
    let abortCalled = 0;
    const hangingWorker = {
      workerId: "s1-p1-lead",
      isRunning: () => true,
      canAcceptCommands: () => true,
      wasAbortRequested: () => false,
      abort: async () => { abortCalled += 1; },
      promptAndWait: async () => { throw new Error("timed out waiting for agent_settled"); },
    } as unknown as PiRpcWorker;
    await assert.rejects(
      () => runWarmConclude(hangingWorker, store, { proxyPort }, "team_lead_seg3_complete", 100),
      /timed out/,
    );
    assert.equal(abortCalled, 1);
  } finally {
    await proxy.stop();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("CR-1: runTeamOrchestrator fires up to 2 sparse stagnation Critic rounds, ingests exhaustedPaths into live Pinwhy, and recovers zero_output_thinking without breaking KV-Cache", async () => {
  const dir = makeTempDir("fruit-cr1-team-");
  const ch = makeChallenge("cr1-01");
  const store = new ChallengeStateStore(dir, ch);
  fs.writeFileSync(path.join(store.roDir, "app.py"), "print('hi')\n");

  const criticCalls: Array<{ trigger: string; recentSummary?: string }> = [];
  const escalationReasons: string[] = [];
  const events: Array<{ action: string; data?: Record<string, unknown> }> = [];
  let getBudgetSuffix: (() => string) | undefined;
  let promptCalls = 0;

  const fakeLead = {
    workerId: "s1-p1-lead",
    getSessionFile: () => undefined,
    isRunning: () => true,
    wasAbortRequested: () => false,
    getTurnCount: () => promptCalls,
    getLastMessageText: () => (promptCalls === 1 ? "" : "done"),
    getLastStopReason: () => (promptCalls === 1 ? "length" : "stop"),
    didLastMessageCallTools: () => promptCalls !== 1,
    abort: async () => undefined,
    shutdown: async () => undefined,
    promptAndWait: async () => {
      promptCalls += 1;
      if (promptCalls === 1) {
        // Tick twice to fire Critic Check-in #1
        getBudgetSuffix?.();
        getBudgetSuffix?.();
        await new Promise((r) => setTimeout(r, 30));
        // Simulate zero_output_thinking on Turn 1 so Lead recovers via short-script steer without mutating thinkingLevel
        return "";
      }
      // Turn 2: tick 4 more times with cooldown to fire Check-in #2 (and verify #3 never fires!)
      await new Promise((r) => setTimeout(r, 25));
      getBudgetSuffix?.();
      getBudgetSuffix?.();
      await new Promise((r) => setTimeout(r, 30));
      getBudgetSuffix?.();
      getBudgetSuffix?.();
      await new Promise((r) => setTimeout(r, 20));
      return "Finished investigation.";
    },
  };

  await runTeamOrchestrator({
    challenge: ch,
    challengeDir: dir,
    store,
    preflight: makePreflight(),
    slotId: 1,
    pass: 1,
    maxActiveWorkers: 2,
    maxWarmWorkers: 4,
    pass2ForceSniper: false,
    criticStagnationTurns: 2,
    criticStagnationMinElapsedMs: 10,
    criticStagnationMinRemainingMs: 1000,
    getDeadlineMs: () => Date.now() + 180_000,
    consumeContextResetFlag: () => false,
    getWorkerContextTokens: () => 12_000,
    spawnWorker: async (_wid, wOpts) => {
      getBudgetSuffix = wOpts?.getBudgetSuffix;
      wOpts?.onBindEscalation?.(async (reason) => {
        escalationReasons.push(reason);
        return true;
      });
      return fakeLead as unknown as PiRpcWorker;
    },
    concludeWorker: async () => undefined,
    cleanupWorker: async () => undefined,
    onWorkerErrorTag: () => undefined,
    onUiPhase: () => undefined,
    log: () => undefined,
    recordEvent: (_lvl, _scope, msg, _kind, data) => {
      events.push({ action: msg, data });
    },
    runSparseCritic: async (input) => {
      criticCalls.push({ trigger: input.trigger, recentSummary: input.recentSummary });
      const seq = criticCalls.length;
      return {
        ok: true,
        verdict: "needs_second_opinion",
        briefMarkdown: `## Alternative Angles (Round ${seq})\n- Try angle #${seq}`,
        exhaustedPaths: [`Exhausted vector round ${seq} on ro/app.py`],
        durationMs: 5,
        filesInspected: ["ro/app.py"],
      };
    },
  });

  // 1. Exactly 2 stagnation Critic check-ins fired (capped at 2)
  assert.equal(criticCalls.length, 2);
  assert.match(criticCalls[0].recentSummary ?? "", /Check-in #1\/2/);
  assert.match(criticCalls[1].recentSummary ?? "", /Check-in #2\/2/);
  assert.equal(fs.existsSync(path.join(store.artifactsDir, "critic_brief_p1_stagnation.md")), true);
  assert.equal(fs.existsSync(path.join(store.artifactsDir, "critic_brief_p1_stagnation_2.md")), true);

  // 2. Both rounds' exhaustedPaths were ingested into live Pinwhy working memory
  const liveBlock = renderLiveWorkingMemoryBlock(store, 1200);
  assert.match(liveBlock, /Exhausted vector round 1 on ro\/app\.py/);
  assert.match(liveBlock, /Exhausted vector round 2 on ro\/app\.py/);

  // 3. Lead received critic_needs_second_opinion and recovered from Turn 1 length without mid-session thinking_exhausted shift
  assert.ok(promptCalls >= 2, `expected >= 2 prompt turns after zero_output_thinking recovery (got ${promptCalls})`);
  assert.ok(
    escalationReasons.includes("critic_needs_second_opinion"),
    `expected critic_needs_second_opinion in ${JSON.stringify(escalationReasons)}`,
  );
  assert.ok(events.some((e) => e.data?.check_in === 2));
});

test("MEM-1: Trust boundaries block fallbackConclude meta-noise, fake credentials/local pivots, duplicate bootstraps, and silent dead-end revival", () => {
  const dir = makeTempDir("fruit-mem1-trust-");
  const ch = makeChallenge("mem1-01");
  const store = new ChallengeStateStore(dir, ch);
  store.registerContainerEpoch(["10.10.0.5:8080"]);
  const proof = path.join(store.artifactsDir, "probe.log");
  fs.writeFileSync(proof, "HTTP/1.1 403 Forbidden\n");

  // 1. Idempotent Environment bootstrap (no Pass 2 duplicates)
  assert.equal(store.recordBootstrapFact("Environment bootstrap (web, 1/1 target(s) ready)", "ok", proof), true);
  assert.equal(store.recordBootstrapFact("Environment bootstrap (web, 1/1 target(s) ready)", "ok", proof), false);

  // 2. Scoped dead end must NOT be silently reopened by credentials/pivots
  const dead = store.recordValidatedNode({
    type: "hypothesis",
    title: "Unauth admin login probe",
    detail: "Returned 403",
    status: "dead",
    evidence_artifact: proof,
    excluded_scope: "unauth GET /admin",
    failure_class: "access_denied",
    target_scope: "target_0:/admin",
  });
  assert.equal(replay(dir).nodes[dead.node.id]?.status, "dead");

  // 3. Reject noisy non-credentials & local-only docker pivots; accept genuine ones
  assert.equal(
    store.upsertCredential(
      { kind: "password", principal: "CHOPper master", secret: "0xDEADBEEF (int32; getline input '-559038737')", scope: "target_0" },
      "lead",
    ),
    false,
  );
  assert.equal(
    store.upsertCredential(
      { kind: "token", principal: "original flag (rejected by platform — do not resubmit)", secret: "CCSC{fake}", scope: "target_0" },
      "lead",
    ),
    false,
  );
  assert.equal(
    store.upsertCredential(
      { kind: "password", principal: "Administrator", secret: "UNKNOWN (NTLM=abc)", scope: "target_0" },
      "lead",
    ),
    false,
  );
  assert.equal(
    store.upsertCredential(
      { kind: "jwt", principal: "admin", secret: "eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYWRtaW4ifQ.sig", scope: "target_0" },
      "lead",
    ),
    true,
  );
  assert.equal(
    store.upsertPivot(
      { host: "10.10.0.5", access: "root", note: "uid=0(root) shell verified LOCALLY (docker chop1) — remote shell requires H" },
      "lead",
      { proxyPort: 9999 },
    ).accepted,
    false,
  );
  assert.equal(
    store.upsertPivot({ host: "127.0.0.1", access: "root", note: "local" }, "lead", { proxyPort: 9999 }).accepted,
    false,
  );
  assert.equal(
    store.upsertPivot({ host: "10.10.0.5", access: "user", via: "direct", note: "confirmed remote shell" }, "lead", { proxyPort: 9999 }).accepted,
    true,
  );
  // Dead end MUST stay dead after real cred + real pivot
  assert.equal(replay(dir).nodes[dead.node.id]?.status, "dead");

  // 4. Fallback conclude meta-noise MUST NOT enter Pinwhy as [BLOCKING] or confirmed fact
  ingestConcludeReport(
    {
      confirmed_facts: [
        { title: "Team pool empty; critic advisory pending", detail: "no workers", evidence_artifact: proof },
        { title: "Real SQLi endpoint verified on /search", detail: "Confirmed union select", evidence_artifact: proof },
      ],
      credentials: [],
      internal_hosts: [],
      dead_ends: [],
      blocking_anomalies: [
        {
          title: "Conclude turn opened a provider stream but emitted zero tokens",
          detail: "warm_conclude_empty",
          observed: "zero tokens",
          evidence_artifact: proof,
        },
        {
          title: "WAF strips space bytes inside JSON body",
          expected: "spaces preserved",
          observed: "spaces removed",
          evidence_artifact: proof,
        },
      ],
      open_leads: [],
      artifact_refs: [],
    },
    store,
    { proxyPort: 9999 },
    "s1-p1-lead",
    "test",
  );

  const view = projectActivePinwhy(dir);
  assert.equal(view.facts.length, 1);
  assert.match(view.facts[0].title, /Real SQLi endpoint verified/);
  assert.equal(view.blockers.length, 1);
  assert.match(view.blockers[0].title, /WAF strips space bytes/);
  assert.equal(view.deadEnds.length, 1);
});

test("MEM-2: Delta Conclude closes resolved blockers, supersedes refined facts safely, blocks Xerox duplicates, and aligns all readers", () => {
  const dir = makeTempDir("fruit-mem2-lifecycle-");
  const ch = makeChallenge("mem2-01");
  const store = new ChallengeStateStore(dir, ch);
  store.registerContainerEpoch(["10.10.0.5:8080"]);
  const proof = path.join(store.artifactsDir, "disasm.txt");
  fs.writeFileSync(proof, "customizeWeight: sub rsp, 0x80\n");

  // Round 1: seed fact + open blocker + dead end
  ingestConcludeReport(
    {
      confirmed_facts: [
        { title: "Stack frame map rough estimate from getline buffer", detail: "approx 0x70", evidence_artifact: proof },
      ],
      credentials: [],
      internal_hosts: [],
      dead_ends: [
        {
          title: "Naive ROP chain at +0x58 fails canary check",
          detail: "stack canary aborts",
          evidence_artifact: proof,
          excluded_scope: "raw overflow past +0x78 without unwind",
          failure_class: "verified_mitigated",
          target_scope: "customizeWeight",
        },
      ],
      blocking_anomalies: [
        {
          title: "masterPassword write confirmed at H+0x14 yet fly took non-password branch",
          expected: "shell",
          observed: "normal exit",
          evidence_artifact: proof,
        },
      ],
      open_leads: [],
      artifact_refs: [],
    },
    store,
    { proxyPort: 9999 },
    "s1-p1-lead",
    "seg1",
  );

  const v1 = projectActivePinwhy(dir);
  assert.equal(v1.facts.length, 1);
  assert.equal(v1.blockers.length, 1);
  assert.equal(v1.deadEnds.length, 1);
  const f1Id = v1.facts[0].id;
  const fd1Id = v1.blockers[0].id;

  // Conclude instruction automatically includes the compact active index
  const prompt = buildConcludeInstruction(store);
  assert.match(prompt, new RegExp(`\\[${f1Id}\\]`));
  assert.match(prompt, new RegExp(`\\[${fd1Id}\\]`));

  // Round 2:
  // (a) Xerox copy with `(carried)` -> skipped!
  // (b) Unverified claim trying to supersede f1Id -> downgraded, f1Id MUST remain confirmed!
  // (c) Verified refined fact superseding f1Id -> f1Id becomes superseded, new fact active!
  // (d) resolved_blockers closes fd1Id -> status becomes done!
  const parsed = parseConcludeJson(
    JSON.stringify({
      confirmed_facts: [
        { title: "Stack frame map rough estimate from getline buffer (carried)", detail: "dup", evidence_artifact: proof },
        { title: "Unverified bogus replacement", detail: "no proof", evidence_artifact: "", supersedes: [f1Id] },
        {
          title: "Exact verified stack frame map from cw disassembly",
          detail: "canary at +0x78, unwind slot at +0x88",
          evidence_artifact: proof,
          supersedes: [f1Id],
        },
      ],
      credentials: [],
      internal_hosts: [],
      dead_ends: [
        {
          title: "Naive ROP chain at +0x58 fails canary check (carried)",
          detail: "dup",
          evidence_artifact: proof,
          excluded_scope: "raw overflow",
          failure_class: "verified_mitigated",
          target_scope: "customizeWeight",
        },
      ],
      resolved_blockers: [{ id: fd1Id, reason: "wrong password constant off by 0x100", evidence_artifact: proof }],
      open_leads: [],
      artifact_refs: [],
    }),
  );
  assert.ok(parsed);
  ingestConcludeReport(parsed, store, { proxyPort: 9999 }, "s1-p1-lead-2", "seg2");

  // Immutable audit history preserves f1Id (superseded) & fd1Id (done)
  const raw = replay(dir);
  assert.equal(raw.nodes[f1Id]?.status, "superseded");
  assert.equal(raw.nodes[fd1Id]?.status, "done");

  // ALL 4 active consumers agree 100%: 1 refined fact, 0 open blockers, 1 dead end!
  const v2 = projectActivePinwhy(dir);
  assert.equal(v2.facts.length, 1);
  assert.match(v2.facts[0].title, /Exact verified stack frame map/);
  assert.equal(v2.blockers.length, 0);
  assert.equal(v2.counts.resolvedBlockers, 1);
  assert.equal(v2.counts.supersededFacts, 1);
  assert.equal(v2.deadEnds.length, 1);

  const liveBlock = renderLiveWorkingMemoryBlock(store, 1200);
  assert.match(liveBlock, /Exact verified stack frame map/);
  assert.doesNotMatch(liveBlock, /rough estimate/);
  assert.doesNotMatch(liveBlock, /masterPassword write confirmed/);

  const snap = store.renderCompactSnapshot(4000);
  assert.match(snap, /Exact verified stack frame map/);
  assert.doesNotMatch(snap, /rough estimate/);
  assert.doesNotMatch(snap, /masterPassword write confirmed/);

  const pass2 = buildTeamLeadInitialPrompt({
    challenge: ch,
    challengeDir: dir,
    store,
    preflight: makePreflight(),
    workerDir: store.ensureWorkerDir("s1-p2-lead"),
    pass: 2,
    segment: 0,
    maxActiveWorkers: 2,
    maxWarmWorkers: 4,
    isContextResetRelay: false,
  });
  assert.match(pass2.prompt, /Exact verified stack frame map/);
  assert.doesNotMatch(pass2.prompt, /rough estimate/);
  assert.doesNotMatch(pass2.prompt, /masterPassword write confirmed/);

  // Verify numeric/hex discriminator: different offsets/stages must NEVER falsely deduplicate
  assert.equal(isDuplicateMemoryTitle("Stack canary verified at offset 0x88", ["Stack canary verified at offset 0x78"]), false);
  assert.equal(isDuplicateMemoryTitle("Stack canary verified at offset 0x78 (carried)", ["Stack canary verified at offset 0x78"]), true);

  // Verify raw .pinwhy/events.jsonl uses `set` for patch and `at` for checkpoint (Studio alignment invariant)
  const rawLines = fs
    .readFileSync(path.join(dir, ".pinwhy", "events.jsonl"), "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.ok(rawLines.some((e) => e.op === "patch" && e.id === fd1Id && typeof (e.set as Record<string, unknown>)?.status === "string"));
  assert.ok(rawLines.some((e) => e.op === "checkpoint" && typeof (e.checkpoint as Record<string, unknown>)?.at === "number"));
});
