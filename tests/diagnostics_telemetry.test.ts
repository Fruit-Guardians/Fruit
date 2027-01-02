import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { classifyWarmConcludeOutcome } from "../src/kernel/runtime/attempt_control.js";
import { LocalLlmProxy } from "../src/kernel/llm/llm_proxy.js";
import {
  appendRunEvent,
  buildRunDiagnostics,
  formatChallengeInspectReport,
  writeRunSummary,
} from "../src/kernel/observability/report.js";
import { transformNonStreamingCompletion } from "../src/kernel/llm/sse_bridge.js";
import type { ChallengeRunSummary } from "../src/kernel/core/types.js";

test("LocalLlmProxy persists finish_reason and pass on SSE and non-streaming responses without altering payload", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-diag-proxy-"));
  const proxyLogPath = path.join(tmpDir, "llm_proxy.jsonl");

  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c.toString("utf-8"); });
    req.on("end", () => {
      const body = JSON.parse(raw) as { stream?: boolean };
      if (body.stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            id: "cmpl-1",
            choices: [{ index: 0, delta: { content: "truncated output" }, finish_reason: "length" }],
            usage: { prompt_tokens: 1200, completion_tokens: 8192, prompt_tokens_details: { cached_tokens: 900 } },
          })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "cmpl-2",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 500, completion_tokens: 42, cached_tokens: 400 },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
  const upstreamPort = (upstream.address() as AddressInfo).port;

  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
    apiKeys: ["sk-dummy-test-key"],
  });
  await proxy.start();

  try {
    proxy.registerWorker({
      workerId: "s1-p2-w1",
      workerToken: "tok-test",
      challengeCode: "c-01",
      challengeDir: tmpDir,
      proxyLogPath,
      pass: 2,
      deadlineMs: Date.now() + 60_000,
      contextResetTokens: 200_000,
      onFlag: async () => ({ accepted: false }),
      onAsset: async () => ({ accepted: true }),
      getTeamSync: () => [],
      getFlagStatus: () => ({ collected: 0, total: 1, completed: false }),
    });

    // 1. Streaming SSE with finish_reason=length
    const r1 = await fetch(`http://127.0.0.1:${proxy.getPort()}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-fruit-worker-id": "s1-p2-w1",
        "x-fruit-role": "conclude",
      },
      body: JSON.stringify({ model: "test-model", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(r1.status, 200);
    const sseText = await r1.text();
    assert.match(sseText, /truncated output/);

    // 2. Non-streaming JSON with finish_reason=stop
    const r2 = await fetch(`http://127.0.0.1:${proxy.getPort()}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-fruit-worker-id": "s1-p2-w1",
        "x-fruit-role": "executor",
      },
      body: JSON.stringify({ model: "test-model", stream: false, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(r2.status, 200);
    const jsonBody = (await r2.json()) as { choices: Array<{ message: { content: string } }> };
    assert.equal(jsonBody.choices[0].message.content, "ok");

    const records = fs
      .readFileSync(proxyLogPath, "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(records.length, 2);
    assert.equal(records[0].finish_reason, "length");
    assert.equal(records[0].pass, 2);
    assert.equal(records[0].role, "conclude");
    assert.equal(records[1].finish_reason, "stop");
    assert.equal(records[1].pass, 2);
    assert.equal(records[1].role, "executor");

    // Non-streaming helper preserves upstream finishReason directly
    const direct = transformNonStreamingCompletion(
      Buffer.from(JSON.stringify({ choices: [{ finish_reason: "length", message: { content: "x" } }] })),
      new Map(),
      () => null,
    );
    assert.equal(direct.finishReason, "length");
  } finally {
    await proxy.stop();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("classifyWarmConcludeOutcome deterministically distinguishes timeout, truncation, tool drift, exit, empty, and parse error", () => {
  const mk = (ov: Partial<{ run: boolean; stop: string; tools: boolean; text: string }>) => ({
    isRunning: () => ov.run ?? true,
    getLastStopReason: () => ov.stop ?? "stop",
    didLastMessageCallTools: () => ov.tools ?? false,
    getLastMessageText: () => ov.text ?? "{bad json",
  });

  assert.equal(classifyWarmConcludeOutcome(mk({}), new Error("RPC prompt timed out after 45000ms")), "timeout");
  assert.equal(classifyWarmConcludeOutcome(mk({ stop: "length", text: "" })), "truncated");
  assert.equal(classifyWarmConcludeOutcome(mk({ run: false })), "worker_exited");
  assert.equal(classifyWarmConcludeOutcome(mk({ tools: true })), "tool_drift");
  assert.equal(classifyWarmConcludeOutcome(mk({ text: "   " })), "empty");
  assert.equal(classifyWarmConcludeOutcome(mk({ text: "not valid json" })), "parse_error");
});

test("buildRunDiagnostics & writeRunSummary surface parameter alerts, effective_profile snapshot, and inspect finish stats", () => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-diag-report-"));
  try {
    const ch1Dir = path.join(runDir, "ch-01");
    const ch2Dir = path.join(runDir, "ch-02");
    fs.mkdirSync(ch1Dir, { recursive: true });
    fs.mkdirSync(ch2Dir, { recursive: true });

    fs.writeFileSync(
      path.join(ch1Dir, "assets.json"),
      JSON.stringify({
        unique_code: "ch-01",
        instance_epoch: 1,
        flag_count: 1,
        targets: [],
        services: [],
        endpoints: [],
        credentials: [],
        internal_hosts: [],
        forbidden_hosts: [],
        flags: [],
        pocs: [],
        sync_log: [],
      }),
    );

    // ch-01: high context peak, Conclude truncated at 8192, plus a malformed line (fail-open)
    fs.writeFileSync(
      path.join(ch1Dir, "llm_proxy.jsonl"),
      [
        JSON.stringify({ ts: 1000, workerId: "s1-p1-w1", role: "executor", model: "m", keyIndex: 0, status: 200, prompt_tokens: 180_000, cached_tokens: 90_000, completion_tokens: 400, ttft_ms: 200, total_ms: 800, finish_reason: "tool_calls", pass: 1, guards: ["tool_healed"] }),
        JSON.stringify({ ts: 2000, workerId: "s1-p1-w1", role: "conclude", model: "m", keyIndex: 0, status: 200, prompt_tokens: 182_000, cached_tokens: 170_000, completion_tokens: 8192, ttft_ms: 300, total_ms: 9000, finish_reason: "length", pass: 1 }),
        "{broken_json_line",
      ].join("\n") + "\n",
    );

    // Structured control-plane events
    appendRunEvent(runDir, {
      ts: 1500, level: "WARN", scope: "ch-01", message: "flag circuit open",
      kind: "flag", data: { status: "circuit_open", source: "sniffer:read", worker: "s1-p1-w1" },
    });
    appendRunEvent(runDir, {
      ts: 2100, level: "INFO", scope: "ch-01", message: "conclude warm truncated",
      kind: "conclude", data: { worker: "s1-p1-w1", pass: 1, mode: "warm", outcome: "truncated", output_tokens: 8192, facts: 10, downgraded: 6 },
    });
    appendRunEvent(runDir, {
      ts: 2200, level: "INFO", scope: "ch-01", message: "conclude fallback ok",
      kind: "conclude", data: { worker: "s1-p1-w1", pass: 1, mode: "fallback", outcome: "ok", facts: 10, downgraded: 5 },
    });
    appendRunEvent(runDir, {
      ts: 2300, level: "INFO", scope: "ch-01", message: "reasoner done",
      kind: "reasoner", data: { pass: 1, wave: 1, action: "done", mark_dead: 4, reopened: 1, intents: 0, stale_waves: 0 },
    });
    appendRunEvent(runDir, {
      ts: 2400, level: "INFO", scope: "ch-01", message: "delegate scout ok",
      kind: "delegate", data: { role: "scout", ok: true, duration_ms: 1200, flags_found: 0 },
    });
    appendRunEvent(runDir, {
      ts: 2500, level: "WARN", scope: "ch-01", message: "0/1 · 1700s",
      kind: "attempt_end", data: { pass: 1, exit_reason: "reasoner_done", elapsed_sec: 1700, waves: 1, accepted: 0, expected: 1 },
    });
    appendRunEvent(runDir, {
      ts: 2600, level: "DONE", scope: "ch-02", message: "1/1 · 120s",
      kind: "attempt_end", data: { pass: 1, exit_reason: "solved", elapsed_sec: 120, waves: 0, accepted: 1, expected: 1 },
    });

    const summaries: ChallengeRunSummary[] = [
      { unique_code: "ch-01", name: "ch-01", domain: "web", flag_count: 1, accepted_flags: 0, elapsed_sec: 1700, prompt_tokens: 362_000, cached_tokens: 260_000, completion_tokens: 8592, resets: 1, hot_forked: false, failure_tags: ["LOOP_STUCK"] },
      { unique_code: "ch-02", name: "ch-02", domain: "web", flag_count: 1, accepted_flags: 1, elapsed_sec: 120, prompt_tokens: 10_000, cached_tokens: 8_000, completion_tokens: 500, resets: 0, hot_forked: false, failure_tags: [] },
    ];

    const effectiveProfile = {
      effectiveContextWindow: 262_144,
      effectiveMaxTokens: 16_384,
      contextResetTokens: 200_000,
      effectiveMaskWatermarkTokens: 140_000,
      singleFlagWebTimeoutSec: 1800,
      stage1StallTurns: 22,
      waveStallTurns: 24,
      hotForkWorkers: 2,
      pass2Workers: 3,
    };

    const summaryPath = writeRunSummary(runDir, summaries, {
      profile: "balanced",
      model: "test-model",
      plannerModel: "test-planner",
      gitSha: "abc1234",
      effectiveProfile,
      wallElapsedSec: 1800,
      status: "completed",
    });

    const diag = buildRunDiagnostics(runDir, summaries, { effectiveProfile, gitSha: "abc1234" });
    assert.equal(diag.context.peakTokensMax, 182_000);
    assert.equal(diag.llmByRole.conclude.lengthTruncations, 1);
    assert.equal(diag.llmByRole.conclude.minTruncCompTokens, 8192);
    assert.equal(diag.conclude.warmOutcomes.truncated, 1);
    assert.equal(diag.conclude.downgraded, 11);
    assert.equal(diag.guards.flagCircuitOpen.length, 1);
    assert.equal(diag.guards.flagCircuitOpen[0].code, "ch-01");
    assert.deepEqual(diag.pacing.reasonerDoneIncompleteCodes, ["ch-01"]);
    assert.equal(diag.delegates.scout.calls, 1);

    // Alerts directly pinpoint exact parameters and affected challenge codes
    assert.ok(diag.alerts.some((a) => a.includes("[flag-sniffer]") && a.includes("ch-01")));
    assert.ok(diag.alerts.some((a) => a.includes("[max_tokens]") && a.includes("8192") && a.includes("ch-01")));
    assert.ok(diag.alerts.some((a) => a.includes("[reasoner]") && a.includes("ch-01")));
    assert.ok(diag.alerts.some((a) => a.includes("[contextResetTokens]")));
    assert.ok(diag.alerts.some((a) => a.includes("[VerifierGate]") && a.includes("markDead=4")));

    const md = fs.readFileSync(summaryPath, "utf-8");
    assert.match(md, /## Harness Diagnostics/);
    assert.match(md, /Effective Config.*git=`abc1234`.*ctxWin=262\.1k.*maxTok=16\.4k.*ctxReset=200\.0k.*maskWm=140\.0k/);
    assert.match(md, /8192 tok/);

    const liveStatus = JSON.parse(fs.readFileSync(path.join(runDir, "live_status.json"), "utf-8")) as Record<string, unknown>;
    assert.equal(liveStatus.git_sha, "abc1234");
    assert.equal(liveStatus.planner_model, "test-planner");
    assert.deepEqual(liveStatus.effective_profile, effectiveProfile);
    assert.ok(liveStatus.diagnostics);

    // Inspect report shows finish_reason breakdown and peak ctx
    const inspectOut = formatChallengeInspectReport(ch1Dir);
    assert.match(inspectOut, /peak ctx 182\.0k/);
    assert.match(inspectOut, /Finish\s+tool_calls:1, length:1/);
    assert.match(inspectOut, /FLAG\s+flag circuit open/);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});
