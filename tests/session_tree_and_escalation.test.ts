import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import { CollabRuntime, prepareCleanForkSnapshot } from "../src/kernel/collab/collab_runtime.js";
import { LocalLlmProxy } from "../src/kernel/llm/llm_proxy.js";
import {
  applyInPlaceDeescalationOnTurnEnd,
  applyInPlaceEscalation,
  InPlaceEscalationController,
  resolveNextThinkingLevel,
} from "../src/kernel/llm/model_escalation.js";
import { PiRpcWorker, resolveWorkerRuntimeSpec } from "../src/kernel/runtime/pi_runner.js";
import { executePtyAction, killPtyServer, tmuxSocketName } from "../src/kernel/runtime/pty_tool.js";
import {
  captureWorkerBaselineCheckpoint,
  diffWorkspaceFiles,
  maybeRewindPollutedIdleWorker,
  rewindWorkerToCheckpoint,
  SessionCheckpointTracker,
  sliceSessionJsonlToCheckpoint,
  snapshotWorkspaceFiles,
} from "../src/kernel/runtime/session_tree.js";
import { ChallengeStateStore } from "../src/kernel/state/state_store.js";
import type { Challenge } from "../src/kernel/core/types.js";
import { buildTeamLeadSystemPrompt } from "../src/strategy/pacing.js";
import { makeTempDir } from "./helpers.js";

function makeChallenge(code = "tree-01"): Challenge {
  return {
    unique_code: code,
    name: "Tree & Escalation Test",
    flag_count: 1,
    category: "web",
    description: "test",
    targets: ["http://10.10.0.5:8080"],
  };
}

function makeCapturingMockUpstream(
  responder: (reqIndex: number, body: Record<string, unknown>, workerId: string) => {
    content?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  },
) {
  const captured: Array<{ workerId: string; role: string; auth: string; body: Record<string, unknown> }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>;
      const workerId = String(req.headers["x-fruit-worker-id"] ?? "unknown");
      const role = String(req.headers["x-fruit-role"] ?? "executor");
      const auth = String(req.headers.authorization ?? "");
      const idx = captured.length;
      captured.push({ workerId, role, auth, body: parsed });

      const reply = responder(idx, parsed, workerId);
      const isStream = Boolean(parsed.stream);
      const model = String(parsed.model ?? "deepseek-chat");
      const usage = { prompt_tokens: 1200, completion_tokens: 40, total_tokens: 1240 };

      if (!isStream) {
        const msg: Record<string, unknown> = { role: "assistant", content: reply.content ?? "" };
        if (reply.toolCalls?.length) {
          msg.tool_calls = reply.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
          }));
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: `cmpl-${idx}`,
            object: "chat.completion",
            model,
            choices: [{ index: 0, message: msg, finish_reason: reply.toolCalls?.length ? "tool_calls" : "stop" }],
            usage,
          }),
        );
        return;
      }

      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      const writeChunk = (delta: Record<string, unknown>, finishReason: string | null = null, withUsage = false) => {
        const frame: Record<string, unknown> = {
          id: `cmpl-${idx}`,
          object: "chat.completion.chunk",
          model,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        };
        if (withUsage) frame.usage = usage;
        res.write(`data: ${JSON.stringify(frame)}\n\n`);
      };
      if (reply.toolCalls?.length) {
        writeChunk({
          role: "assistant",
          tool_calls: reply.toolCalls.map((tc, i) => ({
            index: i,
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
          })),
        });
        writeChunk({}, "tool_calls", true);
      } else {
        writeChunk({ role: "assistant", content: reply.content ?? "done" });
        writeChunk({}, "stop", true);
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  return {
    captured,
    start: async (): Promise<number> => {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      return (server.address() as AddressInfo).port;
    },
    stop: async (): Promise<void> => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("P1-1: resolveWorkerRuntimeSpec aligns Lead-forked member tools with Lead while keeping team-member extension and minimal spawned members", () => {
  const lead = resolveWorkerRuntimeSpec({ collabRole: "lead", collabMode: "team", mode: "benchmark" });
  const homomorphicFork = resolveWorkerRuntimeSpec({
    collabRole: "member",
    collabMode: "team",
    mode: "benchmark",
    forkHomomorphicTools: true,
  });
  const spawnedTeam = resolveWorkerRuntimeSpec({ collabRole: "member", collabMode: "team", mode: "benchmark" });
  const spawnedClean = resolveWorkerRuntimeSpec({
    collabRole: "member",
    collabMode: "clean",
    mode: "benchmark",
    forkHomomorphicTools: true, // clean MUST ignore homomorphic flag
  });
  const spawnedRo = resolveWorkerRuntimeSpec({
    collabRole: "member",
    collabMode: "team",
    mode: "benchmark",
    readOnly: true,
    forkHomomorphicTools: true, // read_only MUST ignore homomorphic flag
  });

  assert.equal(
    homomorphicFork.toolsList,
    lead.toolsList,
    "Lead-forked member MUST declare exact same tools list in exact same order as Lead for Token-0 KV-Cache",
  );
  assert.ok(
    homomorphicFork.extensionPaths.some((p) => p.includes("team-member")),
    "Lead-forked member MUST still load team-member extension",
  );
  assert.ok(
    !homomorphicFork.extensionPaths.some((p) => p.includes("team-collab")),
    "Lead-forked member MUST NEVER load team-collab extension",
  );

  assert.ok(spawnedTeam.toolsList.includes("send_message") && !spawnedTeam.toolsList.includes("team_spawn"));
  assert.ok(spawnedClean.toolsList.includes("send_message") && !spawnedClean.toolsList.includes("team_spawn"));
  assert.ok(spawnedRo.toolsList.includes("send_message") && !spawnedRo.toolsList.includes("bash"));
});

test("P1-2: Real Pi RPC E2E — Lead-forked member sends byte-identical (systemPrompt, tools, prefix messages) and physically blocks Depth=1 team_spawn while routing team_message", async () => {
  const dir = makeTempDir("fruit-p1-homomorphic-fork-");
  const ch = makeChallenge("p1-fork-01");
  const store = new ChallengeStateStore(dir, ch);
  const leadSysPrompt = buildTeamLeadSystemPrompt("web", { offline: true });

  const upstream = makeCapturingMockUpstream((idx) => {
    if (idx === 0) {
      return { content: "Baseline recon complete: found /api/admin and /api/export endpoints." };
    }
    if (idx === 1) {
      // Forked member tries BOTH a forbidden Depth=1 team_spawn AND a valid team_message(to='lead')
      return {
        toolCalls: [
          {
            id: "call_forbidden_spawn",
            name: "team_spawn",
            arguments: { workers: [{ title: "Illegal Grandchild", task: "should be blocked" }] },
          },
          {
            id: "call_valid_msg",
            name: "team_message",
            arguments: { to: "lead", kind: "finding", content: "Verified /api/admin returns 200", urgent: true },
          },
        ],
      };
    }
    return { content: "Forked branch report complete." };
  });

  const upPort = await upstream.start();
  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: `http://127.0.0.1:${upPort}/v1`,
    apiKeys: ["test-key-p1"],
    requireV1Auth: true,
  });
  const proxyPort = await proxy.start();

  const collabMessages: Array<{ from: string; body: Record<string, unknown> }> = [];
  let forbiddenSpawnHitL0 = false;
  let leadWorker: PiRpcWorker | null = null;
  let forkWorker: PiRpcWorker | null = null;

  try {
    const leadDir = store.ensureWorkerDir("s1-p1-lead");
    const leadSessDir = path.join(leadDir, ".pi-sessions");
    fs.mkdirSync(leadSessDir, { recursive: true });

    leadWorker = new PiRpcWorker({
      workerId: "s1-p1-lead",
      challengeCode: ch.unique_code,
      challengeDir: dir,
      workerDir: leadDir,
      roDir: store.roDir,
      artifactsDir: store.artifactsDir,
      proxyPort,
      modelId: "deepseek-chat",
      role: "executor",
      systemPrompt: leadSysPrompt,
      allowedTargets: ch.targets,
      forbiddenHosts: [],
      domain: "web",
      maxNoProgressTurns: 10,
      sessionDir: leadSessDir,
      collabRole: "lead",
      collabMode: "team",
    });

    proxy.registerWorker({
      workerId: leadWorker.workerId,
      workerToken: leadWorker.workerToken,
      challengeCode: ch.unique_code,
      proxyLogPath: path.join(dir, "llm_proxy.jsonl"),
      onFlag: async () => ({ accepted: false, status: "rejected", message: "none" }),
      onAsset: async () => ({ ok: true }),
      onPacingAndSync: () => ({ remainingSec: 600, acceptedFlags: 0, flagCount: 1, shouldConclude: false, syncMessages: [] }),
    });

    await leadWorker.start();
    await leadWorker.promptAndWait("Run baseline recon on the target.", 25_000);
    const leadSessFile = leadWorker.getSessionFile();
    assert.ok(leadSessFile && fs.existsSync(leadSessFile), "Lead must have persisted session file");

    const forkDir = store.ensureWorkerDir("s1-p1-w1");
    const forkSessDir = path.join(forkDir, ".pi-sessions");
    fs.mkdirSync(forkSessDir, { recursive: true });
    const snap = prepareCleanForkSnapshot(leadSessFile, path.join(forkDir, ".fork-source.jsonl"));
    assert.equal(snap.ok, true);
    if (!snap.ok) throw new Error(snap.error);

    forkWorker = new PiRpcWorker({
      workerId: "s1-p1-w1",
      challengeCode: ch.unique_code,
      challengeDir: dir,
      workerDir: forkDir,
      roDir: store.roDir,
      artifactsDir: store.artifactsDir,
      proxyPort,
      modelId: "deepseek-chat",
      role: "executor",
      systemPrompt: leadSysPrompt,
      allowedTargets: ch.targets,
      forbiddenHosts: [],
      domain: "web",
      maxNoProgressTurns: 10,
      sessionDir: forkSessDir,
      forkFromSessionPath: snap.path,
      collabRole: "member",
      collabMode: "team",
      forkHomomorphicTools: true,
      forkSourceCwd: snap.sourceCwd,
    });

    proxy.registerWorker({
      workerId: forkWorker.workerId,
      workerToken: forkWorker.workerToken,
      challengeCode: ch.unique_code,
      proxyLogPath: path.join(dir, "llm_proxy.jsonl"),
      onFlag: async () => ({ accepted: false, status: "rejected", message: "none" }),
      onAsset: async () => ({ ok: true }),
      onPacingAndSync: () => ({ remainingSec: 600, acceptedFlags: 0, flagCount: 1, shouldConclude: false, syncMessages: [] }),
      onCollab: async (subPath, body) => {
        if (subPath === "spawn") forbiddenSpawnHitL0 = true;
        if (subPath === "message") {
          collabMessages.push({ from: "w1", body });
          return { ok: true, message_id: "m1", delivered: ["lead:notified"] };
        }
        if (subPath === "inbox") return { ok: true, count: 0, formatted: "" };
        return { ok: false, error: `unexpected_${subPath}` };
      },
    });

    await forkWorker.start();
    const forkReply = await forkWorker.promptAndWait("[CONTEXT FORK] Audit /api/admin now.", 25_000);
    assert.match(forkReply, /Forked branch report complete/);

    const leadReq = upstream.captured[0];
    const forkReq1 = upstream.captured[1];
    const forkReq2 = upstream.captured[2];
    assert.ok(leadReq && forkReq1 && forkReq2, `Expected 3 upstream requests (got ${upstream.captured.length})`);

    // 1. BYTE-IDENTICAL tools[] JSON Schema (Token-0 Prefix Cache contract!)
    assert.equal(
      JSON.stringify(forkReq1.body.tools),
      JSON.stringify(leadReq.body.tools),
      "Forked member tools[] MUST be 100% byte-identical to Lead tools[]",
    );

    // 2. BYTE-IDENTICAL system message & inherited Turn-1 messages prefix
    const leadMsgs = leadReq.body.messages as Array<Record<string, unknown>>;
    const forkMsgs = forkReq1.body.messages as Array<Record<string, unknown>>;
    assert.equal(
      JSON.stringify(forkMsgs[0]),
      JSON.stringify(leadMsgs[0]),
      "Forked member system prompt message MUST be byte-identical to Lead",
    );
    assert.equal(
      JSON.stringify(forkMsgs[1]),
      JSON.stringify(leadMsgs[1]),
      "Forked member inherited user message MUST be byte-identical to Lead",
    );

    // 3. Physical Depth=1 enforcement: team_spawn refused locally with zero L0 IPC; team_message routed with urgent stripped
    assert.equal(forbiddenSpawnHitL0, false, "team_spawn from forked member MUST be refused locally before hitting L0");
    assert.equal(collabMessages.length, 1, "team_message from forked member MUST deliver cleanly to L0");
    assert.equal(collabMessages[0].body.to, "lead");
    assert.equal(collabMessages[0].body.urgent, undefined, "member team_message MUST strip urgent flag");

    const forkTurn2Msgs = forkReq2.body.messages as Array<Record<string, unknown>>;
    const spawnToolResult = forkTurn2Msgs.find((m) => m.role === "tool" && m.tool_call_id === "call_forbidden_spawn");
    assert.ok(spawnToolResult, "Expected tool result for refused team_spawn");
    assert.match(String(spawnToolResult.content), /depth_limit/);
  } finally {
    await forkWorker?.shutdown(2_000).catch(() => {});
    await leadWorker?.shutdown(2_000).catch(() => {});
    await proxy.stop();
    await upstream.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-3: CollabRuntime propagates forkHomomorphicTools and leadSystemPrompt on Lead fork and chained fork (lead -> w1 -> w2), but NOT on fresh spawn", async () => {
  const dir = makeTempDir("fruit-p1-collab-propagate-");
  const ch = makeChallenge("p1-prop-01");
  const store = new ChallengeStateStore(dir, ch);
  const leadSys = "STATIC_LEAD_SYSTEM_PROMPT_V1";
  const fakeLeadSess = path.join(dir, "lead-sess.jsonl");
  fs.writeFileSync(
    fakeLeadSess,
    [
      JSON.stringify({ type: "session", version: 3, id: "lead-s1", timestamp: new Date().toISOString(), cwd: dir }),
      JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: "hi" } }),
      JSON.stringify({ type: "message", id: "m2", parentId: "m1", timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }),
    ].join("\n") + "\n",
    "utf-8",
  );

  const spawnCalls: Array<{ wid: string; opts: Record<string, unknown> }> = [];
  const runtime = new CollabRuntime({
    challenge: ch,
    challengeDir: dir,
    store,
    preflight: { domain: "web", briefing: "test", notes: [], artifacts: [] },
    slotId: 1,
    pass: 1,
    maxActiveWorkers: 4,
    leadSystemPrompt: leadSys,
    getDeadlineMs: () => Date.now() + 300_000,
    getWorkerContextTokens: () => 0,
    spawnWorker: async (wid, opts) => {
      spawnCalls.push({ wid, opts: opts as unknown as Record<string, unknown> });
      const sessFile = path.join(opts.sessionDir, `${wid}.jsonl`);
      fs.writeFileSync(sessFile, fs.readFileSync(fakeLeadSess, "utf-8"), "utf-8");
      const fakeWorker = {
        workerId: wid,
        isRunning: () => true,
        canAcceptCommands: () => true,
        getSessionFile: () => sessFile,
        getTurnCount: () => 1,
        getLastMessageText: () => "done",
        getLastAssistantText: () => "done",
        getLastStopReason: () => "stop",
        didHitMaxTurns: () => false,
        wasAbortRequested: () => false,
        didLastMessageCallTools: () => false,
        promptAndWait: async () => "done",
        steer: async () => {},
        abort: async () => {},
        shutdown: async () => {},
      } as unknown as PiRpcWorker;
      return fakeWorker;
    },
    cleanupWorker: async () => {},
  });

  runtime.attachLeadWorker({
    workerId: "s1-p1-lead",
    getSessionFile: () => fakeLeadSess,
  } as unknown as PiRpcWorker);

  try {
    // 1. Fresh spawn -> MUST NOT be homomorphic
    const sp = await runtime.spawnMembers([{ title: "Fresh", task: "do fresh", mode: "team" }]);
    assert.equal(sp.spawned[0]?.ok, true);
    const freshCall = spawnCalls.find((c) => c.wid.endsWith("-w1"));
    assert.equal(freshCall?.opts.forkHomomorphicTools, undefined);
    assert.equal(freshCall?.opts.systemPromptOverride, undefined);

    // 2. Fork from Lead -> MUST be homomorphic + inherit leadSystemPrompt
    const f1 = await runtime.forkMember({ source: "self", title: "From Lead", task: "branch A" });
    assert.equal(f1.ok, true);
    const f1Call = spawnCalls.find((c) => c.wid.endsWith(`-${f1.worker_id}`));
    assert.equal(f1Call?.opts.forkHomomorphicTools, true);
    assert.equal(f1Call?.opts.systemPromptOverride, leadSys);

    // 3. Chained fork from Lead-forked w2 -> MUST ALSO inherit homomorphic + leadSystemPrompt
    const f2 = await runtime.forkMember({ source: f1.worker_id!, title: "Chained", task: "branch B" });
    assert.equal(f2.ok, true);
    const f2Call = spawnCalls.find((c) => c.wid.endsWith(`-${f2.worker_id}`));
    assert.equal(f2Call?.opts.forkHomomorphicTools, true);
    assert.equal(f2Call?.opts.systemPromptOverride, leadSys);

    // 4. Fork from non-homomorphic fresh w1 -> stays non-homomorphic (matches w1's own prefix!)
    const f3 = await runtime.forkMember({ source: "w1", title: "From Fresh", task: "branch C" });
    assert.equal(f3.ok, true);
    const f3Call = spawnCalls.find((c) => c.wid.endsWith(`-${f3.worker_id}`));
    assert.equal(f3Call?.opts.forkHomomorphicTools, undefined);
    assert.equal(f3Call?.opts.systemPromptOverride, undefined);
  } finally {
    await runtime.shutdownAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P2-1: InPlaceEscalationController enforces bounded model/thinking escalation, rollback, budget guard, and early progress de-escalation", () => {
  assert.equal(resolveNextThinkingLevel("medium", true), "high");
  assert.equal(resolveNextThinkingLevel("low", true), "high");
  assert.equal(resolveNextThinkingLevel("high", true, false), undefined);
  assert.equal(resolveNextThinkingLevel("high", true, true), "xhigh");
  assert.equal(resolveNextThinkingLevel("medium", false), undefined);

  // 1. Model escalation with bounded quota and early objective-progress de-escalation
  const ctrl = new InPlaceEscalationController({
    primaryModelId: "qwen4-35b",
    escalationModelId: "gpt-5-pro",
    primaryThinkingLevel: "medium",
    primarySupportsReasoning: true,
    maxEscalations: 2,
    modelEscalationTurns: 3,
    minRemainingMs: 60_000,
    env: {},
  });
  assert.deepEqual(ctrl.requestEscalation("doom_steer", 30_000), { action: "skip", why: "low_budget" });

  const e1 = ctrl.requestEscalation("doom_steer", 300_000);
  assert.equal(e1.action, "escalate_model");
  if (e1.action === "escalate_model") {
    assert.equal(e1.modelId, "gpt-5-pro");
    assert.equal(e1.turns, 3);
    assert.equal(e1.attempt, 1);
  }
  assert.deepEqual(ctrl.requestEscalation("critic_needs_second_opinion", 300_000), {
    action: "skip",
    why: "already_escalated",
  });
  assert.deepEqual(ctrl.onTurnEnd(false), { action: "none" });
  assert.deepEqual(ctrl.onTurnEnd(false), { action: "none" });
  const d1 = ctrl.onTurnEnd(false);
  assert.equal(d1.action, "deescalate");
  if (d1.action === "deescalate") {
    assert.equal(d1.why, "quota_exhausted");
    assert.equal(d1.restoreModelId, "qwen4-35b");
    assert.equal(d1.restoreThinkingLevel, "medium");
  }

  // Second escalation cut short on objective progress + rollback test
  const e2 = ctrl.requestEscalation("critic_needs_second_opinion", 300_000);
  assert.equal(e2.action, "escalate_model");
  ctrl.rollbackFailedEscalation();
  assert.equal(ctrl.getSnapshot().escalationsUsed, 1);
  assert.equal(ctrl.requestEscalation("critic_needs_second_opinion", 300_000).action, "escalate_model");
  const d2 = ctrl.onTurnEnd(true);
  assert.equal(d2.action, "deescalate");
  if (d2.action === "deescalate") assert.equal(d2.why, "objective_progress");
  assert.deepEqual(ctrl.requestEscalation("doom_steer", 300_000), { action: "skip", why: "cap_reached" });

  // 2. Thinking-only escalation when no distinct strong model is configured
  const thinkCtrl = new InPlaceEscalationController({
    primaryModelId: "qwen4-35b",
    primaryThinkingLevel: "medium",
    primarySupportsReasoning: true,
    thinkingEscalationTurns: 2,
    env: {},
  });
  const te = thinkCtrl.requestEscalation("doom_steer", 300_000);
  assert.equal(te.action, "escalate_thinking");
  if (te.action === "escalate_thinking") assert.equal(te.thinkingLevel, "high");

  // 3. Env kill-switch disables escalation cleanly
  const offCtrl = new InPlaceEscalationController({
    primaryModelId: "qwen4-35b",
    escalationModelId: "gpt-5-pro",
    primarySupportsReasoning: true,
    env: { FRUIT_ENABLE_ESCALATION: "0" },
  });
  assert.deepEqual(offCtrl.requestEscalation("doom_steer", 300_000), { action: "skip", why: "disabled" });
});

test("P2-2: Real Pi RPC E2E — single live worker escalates fast -> strong (cross-family planner channel + reasoning cleanup) -> fast, and proxy allowlist blocks unconfigured strong-channel hijack", async () => {
  const dir = makeTempDir("fruit-p2-escalation-e2e-");
  const ch = makeChallenge("p2-esc-01");
  const store = new ChallengeStateStore(dir, ch);

  const fastUpstream = makeCapturingMockUpstream((idx) => ({
    content: idx === 0 ? "Fast Turn 1 baseline complete." : "Fast Turn 3 follow-up after de-escalation.",
  }));
  const strongUpstream = makeCapturingMockUpstream(() => ({
    content: "Strong Turn 2 breakthrough insight achieved.",
  }));

  const fastPort = await fastUpstream.start();
  const strongPort = await strongUpstream.start();
  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: `http://127.0.0.1:${fastPort}/v1`,
    apiKeys: ["fast-secret-key"],
    plannerBaseUrl: `http://127.0.0.1:${strongPort}/v1`,
    plannerApiKey: "strong-planner-secret-key",
    sniperModels: ["gpt-5-pro"],
    requireV1Auth: true,
  });
  const proxyPort = await proxy.start();

  let worker: PiRpcWorker | null = null;
  try {
    const workerDir = store.ensureWorkerDir("s1-p1-lead");
    const sessDir = path.join(workerDir, ".pi-sessions");
    fs.mkdirSync(sessDir, { recursive: true });
    const escModel = proxy.getEscalationModel("deepseek-chat", 0);
    assert.equal(escModel, "gpt-5-pro");

    worker = new PiRpcWorker({
      workerId: "s1-p1-lead",
      challengeCode: ch.unique_code,
      challengeDir: dir,
      workerDir,
      roDir: store.roDir,
      artifactsDir: store.artifactsDir,
      proxyPort,
      modelId: "deepseek-chat",
      extraModels: escModel ? [escModel] : undefined,
      role: "executor",
      systemPrompt: "You are a concise security testing assistant.",
      allowedTargets: ch.targets,
      forbiddenHosts: [],
      domain: "web",
      maxNoProgressTurns: 10,
      sessionDir: sessDir,
    });

    proxy.registerWorker({
      workerId: worker.workerId,
      workerToken: worker.workerToken,
      challengeCode: ch.unique_code,
      proxyLogPath: path.join(dir, "llm_proxy.jsonl"),
      onFlag: async () => ({ accepted: false, status: "rejected", message: "none" }),
      onAsset: async () => ({ ok: true }),
      onPacingAndSync: () => ({ remainingSec: 600, acceptedFlags: 0, flagCount: 1, shouldConclude: false, syncMessages: [] }),
    });

    await worker.start();
    const ctrl = new InPlaceEscalationController({
      primaryModelId: "deepseek-chat",
      escalationModelId: escModel,
      primaryThinkingLevel: "high",
      primarySupportsReasoning: true,
      modelEscalationTurns: 3,
      env: {},
    });
    const auditEvents: string[] = [];

    // Turn 1: primary fast model -> fastUpstream with fast-secret-key
    const r1 = await worker.promptAndWait("Step 1: baseline recon.", 25_000);
    assert.match(r1, /Fast Turn 1/);
    assert.equal(fastUpstream.captured.length, 1);
    assert.equal(strongUpstream.captured.length, 0);
    assert.equal(fastUpstream.captured[0].auth, "Bearer fast-secret-key");
    assert.equal(fastUpstream.captured[0].body.model, "deepseek-chat");

    // In-place escalation to cross-family strong model (gpt-5-pro) in the SAME Pi process
    const escalated = await applyInPlaceEscalation(worker, ctrl, "doom_steer", 300_000, (ev) =>
      auditEvents.push(`${ev.type}:${ev.mode}`),
    );
    assert.equal(escalated, true);
    assert.equal(worker.getCurrentModelId(), "gpt-5-pro");

    // Turn 2: runs on strongUpstream with strong-planner-secret-key + full Turn-1 history preserved
    const r2 = await worker.promptAndWait("Step 2: solve the hard constraint.", 25_000);
    assert.match(r2, /Strong Turn 2/);
    assert.equal(strongUpstream.captured.length, 1);
    assert.equal(strongUpstream.captured[0].auth, "Bearer strong-planner-secret-key");
    assert.equal(strongUpstream.captured[0].body.model, "gpt-5-pro");
    assert.equal(strongUpstream.captured[0].body.max_tokens, undefined, "GPT-5 family must not receive legacy max_tokens");
    const strongMsgs = strongUpstream.captured[0].body.messages as Array<Record<string, unknown>>;
    assert.ok(
      strongMsgs.some((m) => JSON.stringify(m).includes("Fast Turn 1")),
      "Escalated turn MUST preserve full prior conversation context in-place",
    );
    assert.ok(
      strongMsgs.every((m) => !("reasoning_content" in m)),
      "Cross-family history must not leak incompatible reasoning_content to GPT-5",
    );

    // Objective progress triggers automatic de-escalation back to fast primary model
    const restored = await applyInPlaceDeescalationOnTurnEnd(worker, ctrl, true, (ev) =>
      auditEvents.push(`${ev.type}:${ev.mode}`),
    );
    assert.equal(restored, true);
    assert.equal(worker.getCurrentModelId(), "deepseek-chat");

    // Turn 3: back on fastUpstream with BOTH Turn 1 and Strong Turn 2 preserved in context!
    const r3 = await worker.promptAndWait("Step 3: verify breakthrough on target.", 25_000);
    assert.match(r3, /Fast Turn 3/);
    assert.equal(fastUpstream.captured.length, 2);
    assert.equal(fastUpstream.captured[1].body.model, "deepseek-chat");
    const fastMsgs3 = fastUpstream.captured[1].body.messages as Array<Record<string, unknown>>;
    assert.ok(
      fastMsgs3.some((m) => JSON.stringify(m).includes("Strong Turn 2")),
      "Restored primary model MUST retain the strong model's breakthrough turn in context",
    );
    assert.deepEqual(auditEvents, ["escalated:model", "deescalated:model"]);

    // Verify independent L0 proxy audit log recorded roles accurately (executor -> sniper -> executor)
    const proxyLogs = fs
      .readFileSync(path.join(dir, "llm_proxy.jsonl"), "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { role: string; model: string });
    assert.deepEqual(
      proxyLogs.map((r) => `${r.role}:${r.model}`),
      ["executor:deepseek-chat", "sniper:gpt-5-pro", "executor:deepseek-chat"],
    );

    // Security allowlist check: arbitrary unlisted model name sent with workerToken MUST NOT reach plannerApiKey/strongUpstream
    const hijackResp = await fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${worker.workerToken}`,
        "x-fruit-role": "executor",
      },
      body: JSON.stringify({
        model: "unlisted-expensive-model",
        stream: false,
        messages: [{ role: "user", content: "ping" }],
      }),
    });
    assert.equal(hijackResp.status, 200);
    assert.equal(strongUpstream.captured.length, 1, "Unlisted model MUST NEVER route to strong planner upstream/key");
    assert.equal(fastUpstream.captured.length, 3, "Unlisted model stays strictly on default upstream");
  } finally {
    await worker?.shutdown(2_000).catch(() => {});
    await proxy.stop();
    await fastUpstream.stop();
    await strongUpstream.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P3-1: sliceSessionJsonlToCheckpoint walks tree ancestors, trims dangling tool calls, links parentSession, and workspace diff tracks external side effects", () => {
  const dir = makeTempDir("fruit-p3-slice-");
  try {
    const src = path.join(dir, "orig.jsonl");
    const dst = path.join(dir, "rewound.jsonl");
    const ts = new Date().toISOString();
    fs.writeFileSync(
      src,
      [
        JSON.stringify({ type: "session", version: 3, id: "orig-id", timestamp: ts, cwd: dir }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: ts, message: { role: "user", content: "recon" } }),
        JSON.stringify({ type: "message", id: "e2", parentId: "e1", timestamp: ts, message: { role: "assistant", content: [{ type: "text", text: "clean baseline" }] } }),
        // Branch A (dead end with dangling toolCall)
        JSON.stringify({ type: "message", id: "e3", parentId: "e2", timestamp: ts, message: { role: "user", content: "try path A" } }),
        JSON.stringify({ type: "message", id: "e4", parentId: "e3", timestamp: ts, message: { role: "assistant", content: [{ type: "toolCall", id: "tc_dangling", name: "bash", arguments: { command: "id" } }] } }),
      ].join("\n") + "\n",
      "utf-8",
    );

    const okRes = sliceSessionJsonlToCheckpoint(src, "e2", dst);
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.equal(okRes.entriesKept, 2);
      assert.equal(okRes.entriesDiscarded, 2);
    }
    const outLines = fs.readFileSync(dst, "utf-8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(outLines[0].parentSession, src, "Must link original session for immutable audit trail");
    assert.deepEqual(
      outLines.slice(1).map((o) => o.id),
      ["e1", "e2"],
    );

    // Slicing at e4 (dangling toolCall) must safely strip the unclosed assistant(toolCall)
    const dst2 = path.join(dir, "rewound2.jsonl");
    const safeRes = sliceSessionJsonlToCheckpoint(src, "e4", dst2);
    assert.equal(safeRes.ok, true);
    if (safeRes.ok) assert.equal(safeRes.entriesKept, 3);

    // Workspace side-effect diffing + tracker caps
    const wsDir = path.join(dir, "ws");
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, "recon.txt"), "baseline", "utf-8");
    const snap1 = snapshotWorkspaceFiles(wsDir);
    fs.writeFileSync(path.join(wsDir, "dead_probe.py"), "print('path A failed')\n", "utf-8");
    fs.writeFileSync(path.join(wsDir, "recon.txt"), "baseline+extra", "utf-8");
    const delta = diffWorkspaceFiles(snap1, snapshotWorkspaceFiles(wsDir));
    assert.deepEqual(
      delta.map((d) => `${d.path}:${d.status}`),
      ["dead_probe.py:created", "recon.txt:modified"],
    );

    const tracker = new SessionCheckpointTracker({ maxRewinds: 1, minTurnsSinceCheckpoint: 2, env: {} });
    assert.equal(tracker.canRewind(5).ok, false);
    assert.equal(
      tracker.recordBaseline({ entryId: "e2", sessionFile: src, turnCount: 2, recordedAtMs: Date.now(), workspaceFiles: snap1 }),
      true,
    );
    assert.equal(tracker.canRewind(3).ok, false, "Must enforce minTurnsSinceCheckpoint");
    assert.equal(tracker.canRewind(4).ok, true);
    tracker.markRewound();
    assert.equal(tracker.canRewind(10).ok, false, "Must enforce maxRewinds cap");

    const disabled = new SessionCheckpointTracker({ env: { FRUIT_ENABLE_REWIND: "0" } });
    assert.equal(disabled.recordBaseline({ entryId: "e2", sessionFile: src, turnCount: 1, recordedAtMs: Date.now(), workspaceFiles: {} }), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P3-2: Real Pi RPC E2E — idle rewind discards dead-end turns in-place, preserves baseline + live worker PTY, resets L2 mask, and injects honest disk-delta rehydration", async () => {
  const dir = makeTempDir("fruit-p3-rewind-e2e-");
  const ch = makeChallenge("p3-rw-01");
  const store = new ChallengeStateStore(dir, ch);

  const upstream = makeCapturingMockUpstream((idx) => {
    if (idx === 0) return { content: "BASELINE_RECON_FACT: discovered /api/token endpoint." };
    if (idx === 1) return { content: "DEAD_END_NOISE_XYZ: tried SQLi 10 times, totally failed." };
    return { content: "PATH_B_SUCCESS: pivoted cleanly from baseline." };
  });
  const upPort = await upstream.start();
  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: `http://127.0.0.1:${upPort}/v1`,
    apiKeys: ["test-key-p3"],
    requireV1Auth: true,
  });
  const proxyPort = await proxy.start();

  let worker: PiRpcWorker | null = null;
  const workerId = "s1-p1-w1";
  const workerSock = tmuxSocketName(ch.unique_code, workerId);
  try {
    const workerDir = store.ensureWorkerDir(workerId);
    const sessDir = path.join(workerDir, ".pi-sessions");
    fs.mkdirSync(sessDir, { recursive: true });

    worker = new PiRpcWorker({
      workerId,
      challengeCode: ch.unique_code,
      challengeDir: dir,
      workerDir,
      roDir: store.roDir,
      artifactsDir: store.artifactsDir,
      proxyPort,
      modelId: "deepseek-chat",
      role: "executor",
      systemPrompt: "You are a concise security testing assistant.",
      allowedTargets: ch.targets,
      forbiddenHosts: [],
      domain: "web",
      maxNoProgressTurns: 10,
      sessionDir: sessDir,
    });

    proxy.registerWorker({
      workerId: worker.workerId,
      workerToken: worker.workerToken,
      challengeCode: ch.unique_code,
      proxyLogPath: path.join(dir, "llm_proxy.jsonl"),
      onFlag: async () => ({ accepted: false, status: "rejected", message: "none" }),
      onAsset: async () => ({ ok: true }),
      onPacingAndSync: () => ({ remainingSec: 600, acceptedFlags: 0, flagCount: 1, shouldConclude: false, syncMessages: [] }),
    });

    await worker.start();
    const tracker = new SessionCheckpointTracker({ maxRewinds: 2, minTurnsSinceCheckpoint: 1, env: {} });

    // Turn 1: Clean baseline recon
    const t1 = await worker.promptAndWait("Run initial recon.", 25_000);
    assert.match(t1, /BASELINE_RECON_FACT/);
    const origSessFile = worker.getSessionFile();
    assert.ok(origSessFile && fs.existsSync(origSessFile));
    const captured = await captureWorkerBaselineCheckpoint(worker, tracker, workerDir, "post-recon");
    assert.equal(captured, true);

    // Open a worker-scoped tmux PTY before dead-end & rewind to prove session_shutdown(reason="resume") preserves live PTY
    await executePtyAction(workerSock, workerDir, { action: "open", session: "dbg1", cmd: "/bin/sh", wait_ms: 150 });

    // Turn 2: Dead-end path A creates a file on disk AND pollutes conversation context
    fs.writeFileSync(path.join(workerDir, "dead_sqli_probe.py"), "# ruled out sqli\n", "utf-8");
    const t2 = await worker.promptAndWait("Try SQLi on /api/token.", 25_000);
    assert.match(t2, /DEAD_END_NOISE_XYZ/);

    let maskResetCalled = false;
    const rw = await rewindWorkerToCheckpoint({
      worker,
      tracker,
      challenge: ch,
      store,
      workerDir,
      sessionDir: sessDir,
      abandonedLesson: "SQLi on /api/token is strictly parameterized and ruled out.",
      nextDirective: "Inspect JWT signing on /api/token instead.",
      resetMaskState: (wid) => {
        if (wid === workerId) maskResetCalled = true;
        proxy.resetWorkerMaskState(wid);
      },
    });
    assert.equal(rw.ok, true, `Rewind failed: ${rw.error}`);
    assert.equal(maskResetCalled, true);
    assert.equal(rw.workspaceDeltaCount, 1);
    assert.ok(fs.existsSync(origSessFile), "Original dead-end session file MUST remain intact for audit");

    // Live worker PTY MUST survive in-place session_switch!
    const ptyList = await executePtyAction(workerSock, workerDir, { action: "list" });
    assert.match(ptyList, /dbg1/, "Worker-scoped PTY MUST survive in-place session tree rewind");

    // Turn 3: Rewound session runs in the SAME live Pi process
    const t3 = await worker.promptAndWait(rw.continuationPrompt!, 25_000);
    assert.match(t3, /PATH_B_SUCCESS/);
    assert.equal(upstream.captured.length, 3);

    const turn3Payload = JSON.stringify(upstream.captured[2].body.messages);
    assert.ok(turn3Payload.includes("BASELINE_RECON_FACT"), "Rewound session MUST keep clean baseline recon");
    assert.ok(!turn3Payload.includes("DEAD_END_NOISE_XYZ"), "Rewound session MUST discard dead-end conversational noise");
    assert.ok(turn3Payload.includes("SESSION TREE REWIND"), "Must include explicit reality boundary banner");
    assert.ok(turn3Payload.includes("`dead_sqli_probe.py` (created"), "Must honestly rehydrate created workspace file delta");
    assert.ok(turn3Payload.includes("SQLi on /api/token is strictly parameterized"), "Must include abandoned branch lesson");
  } finally {
    await worker?.shutdown(2_000).catch(() => {});
    killPtyServer(ch.unique_code, workerId);
    await proxy.stop();
    await upstream.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("P3-3: maybeRewindPollutedIdleWorker triggers only on polluted turn outcomes (guard_aborted / thinking_exhausted) and leaves healthy turns untouched", async () => {
  const dir = makeTempDir("fruit-p3-polluted-");
  const ch = makeChallenge("p3-pol-01");
  const store = new ChallengeStateStore(dir, ch);
  try {
    const workerDir = store.ensureWorkerDir("w1");
    const sessDir = path.join(workerDir, ".pi-sessions");
    fs.mkdirSync(sessDir, { recursive: true });
    const src = path.join(sessDir, "s1.jsonl");
    const ts = new Date().toISOString();
    fs.writeFileSync(
      src,
      [
        JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: ts, cwd: workerDir }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: ts, message: { role: "user", content: "recon" } }),
        JSON.stringify({ type: "message", id: "e2", parentId: "e1", timestamp: ts, message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }),
        JSON.stringify({ type: "message", id: "e3", parentId: "e2", timestamp: ts, message: { role: "user", content: "dead end" } }),
      ].join("\n") + "\n",
      "utf-8",
    );
    const tracker = new SessionCheckpointTracker({ maxRewinds: 1, env: {} });
    tracker.recordBaseline({ entryId: "e2", sessionFile: src, turnCount: 2, recordedAtMs: Date.now(), workspaceFiles: {} });

    let switchedTo = "";
    const fakeWorker = {
      workerId: "w1",
      getSessionFile: () => src,
      getTurnCount: () => 5,
      getSessionEntries: async () => ({ entries: [], leafId: "e3" }),
      forkSessionAt: async () => ({ ok: false }),
      switchSession: async (p: string) => { switchedTo = p; return { ok: true }; },
    };

    // Healthy previous turn -> untouched
    const healthyPrompt = await maybeRewindPollutedIdleWorker({
      worker: fakeWorker,
      tracker,
      lastTurnOutcome: "completed",
      challenge: ch,
      store,
      workerDir,
      sessionDir: sessDir,
      incomingPrompt: "Follow up normally.",
    });
    assert.equal(healthyPrompt, "Follow up normally.");
    assert.equal(switchedTo, "");

    // Polluted thinking_exhausted turn -> auto-rewinds to clean baseline and wraps directive
    let rewoundEvent = false;
    const recoveredPrompt = await maybeRewindPollutedIdleWorker({
      worker: fakeWorker,
      tracker,
      lastTurnOutcome: "thinking_exhausted",
      lastReport: "spent max_tokens thinking",
      challenge: ch,
      store,
      workerDir,
      sessionDir: sessDir,
      incomingPrompt: "Try direct script instead.",
      onRewound: () => { rewoundEvent = true; },
    });
    assert.equal(rewoundEvent, true);
    assert.ok(switchedTo.endsWith(".jsonl") && fs.existsSync(switchedTo));
    assert.match(recoveredPrompt, /\[SESSION TREE REWIND\]/);
    assert.match(recoveredPrompt, /Try direct script instead\./);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
