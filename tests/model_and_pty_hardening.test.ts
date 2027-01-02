/**
 * ADR-0019 专项回归测试：
 * 1. 通用模型推理画像（`model_profile.ts`）：不再硬编码 `isDeepSeek`，正确覆盖 DeepSeek、Qwen4/QwQ、GPT-5/Codex/o3、
 *    GLM-5、Kimi-K2、Claude-4、Gemini-2.5+ 与显式环境变量覆写，同时保持非思考模型（`qwen3-coder`/`gpt-4o`）零污染；
 * 2. `team_fork` 继承父会话 L2 粘性掩码切点与水位（`LocalLlmProxy`）：子队友首轮即复用父会话掩码前缀，保 KV-Cache 命中；
 * 3. `pty` 交互控制键（`control_key: "C-c" | "C-d"` 与 `no_enter: true`）与非法键白名单拦截。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import {
  AdaptiveMaxTokensController,
  parseUpstreamMaxTokensError,
} from "../src/kernel/llm/adaptive_tokens.js";
import { isHarnessInternalRef } from "../src/kernel/collab/collab_mailbox.js";
import { sanitizeBoardWrite } from "../src/kernel/state/evidence_gate.js";
import { buildChallengeFileIndex, exportWorkerTraceArtifact, judgeReadFileRef } from "../src/kernel/state/evidence_index.js";
import { applyObservationMasking, LocalLlmProxy } from "../src/kernel/llm/llm_proxy.js";
import {
  adaptChatPayloadForModel,
  resolveModelReasoningProfile,
  resolveThinkingLevel,
  writeIsolatedModelsJson,
} from "../src/kernel/llm/model_profile.js";
import { resolveEffectiveContextWindow } from "../src/kernel/llm/proxy_helpers.js";
import { executePtyAction, killPtyServer, tmuxSocketName } from "../src/kernel/runtime/pty_tool.js";
import { makeTempDir } from "./helpers.js";

test("resolveModelReasoningProfile supports multi-family reasoning models and env overrides without polluting non-thinking coder models", () => {
  const ds = resolveModelReasoningProfile("deepseek-v4.1-flash", {});
  assert.equal(ds.reasoning, true);
  assert.equal(ds.defaultThinkingLevel, "high");
  assert.equal(ds.compat.thinkingFormat, "deepseek");
  assert.equal(ds.compat.requiresReasoningContentOnAssistantMessages, true);

  const qwen4 = resolveModelReasoningProfile("qwen4-35b-a3b-uncensored", {});
  assert.equal(qwen4.reasoning, true);
  assert.equal(qwen4.defaultThinkingLevel, "high");
  assert.equal(qwen4.compat.thinkingFormat, "qwen");
  assert.equal(qwen4.compat.requiresReasoningContentOnAssistantMessages, true);
  assert.equal(qwen4.compat.supportsReasoningEffort, true);

  const gpt5 = resolveModelReasoningProfile("gpt-5.4-codex", {});
  assert.equal(gpt5.reasoning, true);
  assert.equal(gpt5.compat.thinkingFormat, "openai");
  assert.equal(gpt5.compat.supportsReasoningEffort, true);

  const o3 = resolveModelReasoningProfile("o3-mini", {});
  assert.equal(o3.reasoning, true);
  assert.equal(o3.compat.thinkingFormat, "openai");

  const glm5 = resolveModelReasoningProfile("glm-5", {});
  assert.equal(glm5.reasoning, true);
  assert.equal(glm5.compat.thinkingFormat, "zai");
  assert.equal(glm5.compat.requiresReasoningContentOnAssistantMessages, true);

  const kimi = resolveModelReasoningProfile("kimi-k2-thinking", {});
  assert.equal(kimi.reasoning, true);
  assert.equal(kimi.compat.requiresReasoningContentOnAssistantMessages, true);

  const claude4 = resolveModelReasoningProfile("claude-sonnet-4-5", {});
  assert.equal(claude4.reasoning, true);

  // Non-thinking coder / base models stay neutral by default
  const qwenCoder = resolveModelReasoningProfile("qwen3-coder", {});
  assert.equal(qwenCoder.reasoning, false);
  assert.equal(qwenCoder.defaultThinkingLevel, undefined);
  assert.deepEqual(qwenCoder.compat, {
    maxTokensField: "max_tokens",
    requiresReasoningContentOnAssistantMessages: false,
    supportsReasoningEffort: false,
    supportsDeveloperRole: false,
    supportsStore: false,
    supportsMidConvoSystemMessages: false,
  });

  const gpt4o = resolveModelReasoningProfile("gpt-4o", {});
  assert.equal(gpt4o.reasoning, false);

  // Explicit env overrides work for any custom/proxy model (e.g. terra-v1)
  const terraEnabled = resolveModelReasoningProfile("terra-v1", {
    FRUIT_MODEL_REASONING: "true",
    FRUIT_THINKING_FORMAT: "qwen-chat-template",
  });
  assert.equal(terraEnabled.reasoning, true);
  assert.equal(terraEnabled.compat.thinkingFormat, "qwen-chat-template");
  assert.equal(resolveThinkingLevel("terra-v1", undefined, undefined, { FRUIT_MODEL_REASONING: "true" }), "high");

  // Explicit FRUIT_MODEL_REASONING=false disables reasoning even on detected reasoning families
  const dsDisabled = resolveModelReasoningProfile("deepseek-v4.1-flash", { FRUIT_MODEL_REASONING: "false" });
  assert.equal(dsDisabled.reasoning, false);
  assert.equal(dsDisabled.compat.thinkingFormat, undefined);

  // writeIsolatedModelsJson persists reasoning=true & qwen compat for qwen4
  const tmp = makeTempDir("fruit-model-profile-");
  try {
    writeIsolatedModelsJson(tmp, 43210, "qwen4-35b-a3b-uncensored", "w1", "executor");
    const parsed = JSON.parse(fs.readFileSync(path.join(tmp, "models.json"), "utf-8")) as {
      providers: { "fruit-proxy": { models: Array<{ reasoning: boolean; compat: Record<string, unknown> }> } };
    };
    assert.equal(parsed.providers["fruit-proxy"].models[0].reasoning, true);
    assert.equal(parsed.providers["fruit-proxy"].models[0].compat.thinkingFormat, "qwen");
    assert.equal(parsed.providers["fruit-proxy"].models[0].compat.requiresReasoningContentOnAssistantMessages, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("LocalLlmProxy: forked teammate inherits parent L2 sticky mask cutIndex and watermark on Turn 1 for KV-Cache reuse", async () => {
  const seenPayloads: Array<{ workerId: string; messages: Array<{ role: string; content: string }> }> = [];
  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
        messages: Array<{ role: string; content: string }>;
      };
      seenPayloads.push({
        workerId: String(req.headers["x-fruit-worker-id"] ?? ""),
        messages: body.messages,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: `req-${seenPayloads.length}`,
          object: "chat.completion",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 80_000, completion_tokens: 20 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
  const upstreamPort = (upstream.address() as { port: number }).port;

  const tmp = makeTempDir("fruit-fork-mask-");
  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
    apiKeys: ["test-key"],
    observationMaskWatermarkTokens: 40_000,
    requireV1Auth: true,
  });
  await proxy.start();
  try {
    const regBase = {
      challengeCode: "fork-mask-01",
      challengeDir: tmp,
      proxyLogPath: path.join(tmp, "llm_proxy.jsonl"),
      deadlineMs: Date.now() + 120_000,
      contextResetTokens: 200_000,
      onFlag: async () => ({ accepted: false }),
      onAsset: async () => ({ accepted: true }),
      getTeamSync: () => [],
      getFlagStatus: () => ({ collected: 0, total: 1, completed: false }),
    };

    proxy.registerWorker({ ...regBase, workerId: "s1-p1-lead", workerToken: "tok-lead" });

    // Build a long history with 9 tool results so Lead crosses 40k watermark and sets cutIndex > 0
    const baseHistory: Array<{ role: string; content: string; tool_call_id?: string }> = [
      { role: "system", content: "You are Lead." },
      { role: "user", content: "Start audit." },
    ];
    for (let i = 1; i <= 9; i++) {
      baseHistory.push({ role: "assistant", content: `Step ${i}` });
      baseHistory.push({
        role: "tool",
        tool_call_id: `call_${i}`,
        content: `TOOL_BODY_${i}_` + "X".repeat(1200) + `\narchived at /tmp/step_${i}.log`,
      });
    }

    const sendChat = async (workerId: string, token: string, messages: unknown[]) => {
      const r = await fetch(`http://127.0.0.1:${proxy.getPort()}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
          "x-fruit-worker-id": workerId,
          "x-fruit-role": "executor",
        },
        body: JSON.stringify({ model: "deepseek-flash", stream: false, messages }),
      });
      assert.equal(r.status, 200);
      await r.json();
    };

    // Lead Turn 1 records prompt_tokens=80_000; Lead Turn 2 activates L2 masking on older tool outputs!
    await sendChat("s1-p1-lead", "tok-lead", baseHistory);
    await sendChat("s1-p1-lead", "tok-lead", [...baseHistory, { role: "user", content: "Next step" }]);

    const leadMaskedTool1 = seenPayloads[1].messages.find((m) => m.role === "tool")?.content ?? "";
    assert.match(leadMaskedTool1, /\[masked-observation:/, "Lead Turn 2 must have L2 masked old tool outputs");

    // Register forked teammate inheriting Lead's L2 mask state
    proxy.registerWorker({
      ...regBase,
      workerId: "s1-p1-w1",
      workerToken: "tok-w1",
      inheritMaskFromWorkerId: "s1-p1-lead",
    });

    // Teammate Turn 1 sends the forked history + branch prompt -> MUST receive identical L2 masked prefix on Turn 1!
    await sendChat("s1-p1-w1", "tok-w1", [
      ...baseHistory,
      { role: "user", content: "Fork branch task: audit /admin" },
    ]);

    const forkTool1 = seenPayloads[2].messages.find((m) => m.role === "tool")?.content ?? "";
    assert.match(
      forkTool1,
      /\[masked-observation:/,
      "Forked teammate Turn 1 must inherit parent L2 cutIndex to hit parent KV-Cache immediately",
    );
    assert.equal(forkTool1, leadMaskedTool1, "Forked teammate masked prefix must match Lead byte-for-byte");
  } finally {
    await proxy.stop();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("pty_tool: supports control_key (C-c, C-d), no_enter literal send, and rejects invalid control keys", async () => {
  const tmp = makeTempDir("fruit-pty-ctrl-");
  const challengeCode = `ptyctrl-${process.pid}`;
  const workerId = "w1";
  const socket = tmuxSocketName(challengeCode, workerId);
  try {
    await executePtyAction(socket, tmp, { action: "open", session: "s1", cmd: "/bin/bash", wait_ms: 250 });

    // 1. Start a blocking command, interrupt with C-c, then verify shell responds immediately
    await executePtyAction(socket, tmp, { action: "send", session: "s1", input: "sleep 30", wait_ms: 250 });
    await executePtyAction(socket, tmp, { action: "send", session: "s1", control_key: "C-c", wait_ms: 250 });
    const afterCtrlC = await executePtyAction(socket, tmp, {
      action: "send",
      session: "s1",
      input: "echo AFTER_CTRL_C_OK",
      wait_ms: 300,
    });
    assert.match(afterCtrlC, /AFTER_CTRL_C_OK/);

    // 2. Test no_enter partial input + finishing input + C-d EOF on `cat`
    await executePtyAction(socket, tmp, { action: "send", session: "s1", input: "cat", wait_ms: 200 });
    await executePtyAction(socket, tmp, { action: "send", session: "s1", input: "PARTIAL", no_enter: true, wait_ms: 150 });
    await executePtyAction(socket, tmp, { action: "send", session: "s1", input: "_JOINED_OK", wait_ms: 200 });
    await executePtyAction(socket, tmp, { action: "send", session: "s1", control_key: "C-d", wait_ms: 250 });
    const afterEof = await executePtyAction(socket, tmp, {
      action: "send",
      session: "s1",
      input: "echo AFTER_EOF_OK",
      wait_ms: 300,
    });
    assert.match(afterEof, /PARTIAL_JOINED_OK/);
    assert.match(afterEof, /AFTER_EOF_OK/);

    // 3. Reject non-whitelisted control_key
    await assert.rejects(
      () => executePtyAction(socket, tmp, { action: "send", session: "s1", control_key: "C-c; id" as never }),
      /Unsupported pty control_key/,
    );
  } finally {
    killPtyServer(challengeCode, workerId);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("LocalLlmProxy: resolveModelForRole aligns heterogeneous Sniper models, adapts cross-family failover payloads, and handles bg_active peek heartbeats without side effects", async () => {
  // 1. adaptChatPayloadForModel strips/translates thinking params across families
  const dsToOpenAi = adaptChatPayloadForModel(
    { model: "deepseek-flash", thinking: { type: "enabled" }, messages: [] },
    "gpt-5.4-codex",
    "deepseek-flash",
    {},
  );
  assert.equal(dsToOpenAi.thinking, undefined);
  assert.equal(dsToOpenAi.reasoning_effort, "high");

  const dsToNonReasoning = adaptChatPayloadForModel(
    { model: "deepseek-flash", thinking: { type: "enabled" }, messages: [] },
    "gpt-4o",
    "deepseek-flash",
    {},
  );
  assert.equal(dsToNonReasoning.thinking, undefined);
  assert.equal(dsToNonReasoning.reasoning_effort, undefined);

  const dsToQwen4 = adaptChatPayloadForModel(
    { model: "deepseek-flash", thinking: { type: "enabled" }, messages: [] },
    "qwen4-35b",
    "deepseek-flash",
    {},
  );
  assert.equal(dsToQwen4.thinking, undefined);
  assert.equal(dsToQwen4.enable_thinking, true);
  assert.equal(dsToQwen4.reasoning_effort, "high");

  // 2. End-to-end failover strips DeepSeek thinking field before hitting non-thinking fallback upstream
  const fallbackBodies: Array<Record<string, unknown>> = [];
  const primarySrv = http.createServer((_req, res) => {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "primary overloaded" }));
  });
  const fallbackSrv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      fallbackBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "fb-1",
          object: "chat.completion",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "fallback ok" } }],
          usage: { prompt_tokens: 100, completion_tokens: 10 },
        }),
      );
    });
  });
  await Promise.all([
    new Promise<void>((r) => primarySrv.listen(0, "127.0.0.1", () => r())),
    new Promise<void>((r) => fallbackSrv.listen(0, "127.0.0.1", () => r())),
  ]);
  const primaryPort = (primarySrv.address() as { port: number }).port;
  const fallbackPort = (fallbackSrv.address() as { port: number }).port;

  const tmp = makeTempDir("fruit-sniper-fb-");
  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: `http://127.0.0.1:${primaryPort}/v1`,
    apiKeys: ["k-primary"],
    sniperModels: ["gpt-5.4-codex", "qwen4-35b"],
    plannerModel: "deepseek-v4-pro",
    fallbackBaseUrl: `http://127.0.0.1:${fallbackPort}/v1`,
    fallbackApiKey: "k-fallback",
    fallbackModel: "gpt-4o",
    retryBackoffMs: [],
    requireV1Auth: true,
  });
  await proxy.start();
  try {
    assert.equal(proxy.resolveModelForRole("executor", "deepseek-flash", 0), "deepseek-flash");
    assert.equal(proxy.resolveModelForRole("sniper", "deepseek-flash", 0), "gpt-5.4-codex");
    assert.equal(proxy.resolveModelForRole("sniper", "deepseek-flash", 1), "qwen4-35b");
    assert.equal(proxy.resolveModelForRole("reasoner", "deepseek-flash", 0), "deepseek-v4-pro");

    let bgHeartbeatCount = 0;
    let lastBgActive = 0;
    let teamSyncReads = 0;
    let budgetSuffixReads = 0;
    proxy.registerWorker({
      workerId: "w1",
      workerToken: "tok-hb",
      challengeCode: "hb-01",
      challengeDir: tmp,
      proxyLogPath: path.join(tmp, "llm_proxy.jsonl"),
      deadlineMs: Date.now() + 120_000,
      contextResetTokens: 200_000,
      onBackgroundHeartbeat: (n) => {
        bgHeartbeatCount += 1;
        lastBgActive = n;
      },
      onFlag: async () => ({ accepted: false }),
      onAsset: async () => ({ accepted: true }),
      getTeamSync: () => {
        teamSyncReads += 1;
        return ["[TEAM SYNC] should not be drained on peek"];
      },
      getBudgetSuffix: () => {
        budgetSuffixReads += 1;
        return "Team: 1 active";
      },
      getFlagStatus: () => ({ collected: 0, total: 1, completed: false }),
    });

    // Peek heartbeat refreshes bg heartbeat without draining team sync or triggering Lead tick
    const peekRes = await fetch(`http://127.0.0.1:${proxy.getPort()}/internal/pacing-and-sync?peek=1&bg_active=2`, {
      headers: { "x-fruit-worker-token": "tok-hb" },
    });
    assert.equal(peekRes.status, 200);
    assert.equal(bgHeartbeatCount, 1);
    assert.equal(lastBgActive, 2);
    assert.equal(teamSyncReads, 0);
    assert.equal(budgetSuffixReads, 0);

    // Cross-family failover strips DeepSeek `thinking` field before calling gpt-4o fallback
    const chatRes = await fetch(`http://127.0.0.1:${proxy.getPort()}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer tok-hb",
        "x-fruit-worker-id": "w1",
        "x-fruit-role": "executor",
      },
      body: JSON.stringify({
        model: "deepseek-flash",
        stream: false,
        thinking: { type: "enabled" },
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(chatRes.status, 200);
    assert.equal(fallbackBodies.length, 1);
    assert.equal(fallbackBodies[0].model, "gpt-4o");
    assert.equal(fallbackBodies[0].thinking, undefined);
  } finally {
    await proxy.stop();
    await Promise.all([
      new Promise<void>((r) => primarySrv.close(() => r())),
      new Promise<void>((r) => fallbackSrv.close(() => r())),
    ]);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("AdaptiveMaxTokensController & LocalLlmProxy: auto-lifts reasoning ceiling, learns 400 caps with transparent retry, and escalates on length truncation", async () => {
  // 1. Pure error parser across vLLM, DashScope/DeepSeek, OpenAI, and generic 400 shapes
  const vllmErr = parseUpstreamMaxTokensError(
    "This model's maximum context length is 65536 tokens. However, you requested 82768 tokens (50000 in the messages, 32768 in the completion).",
    32768,
  );
  assert.ok(vllmErr);
  assert.equal(vllmErr.kind, "context_overflow");
  assert.equal(vllmErr.maxContext, 65536);
  assert.equal(vllmErr.suggestedMaxTokens, 15024);

  const rangeErr = parseUpstreamMaxTokensError("Valid range of max_tokens is [1, 8192]", 32768);
  assert.ok(rangeErr);
  assert.equal(rangeErr.kind, "max_tokens_cap");
  assert.equal(rangeErr.hardCap, 8192);
  assert.equal(rangeErr.suggestedMaxTokens, 8192);

  const openaiErr = parseUpstreamMaxTokensError("max_completion_tokens must be <= 16384", 32768);
  assert.ok(openaiErr);
  assert.equal(openaiErr.suggestedMaxTokens, 16384);

  const genericErr = parseUpstreamMaxTokensError("Invalid parameter: max_tokens is too large for this deployment", 32768);
  assert.ok(genericErr);
  assert.equal(genericErr.kind, "generic_halve");
  assert.equal(genericErr.suggestedMaxTokens, 16384);

  // Prompt itself exceeds context -> do NOT retry pointlessly
  assert.equal(
    parseUpstreamMaxTokensError(
      "maximum context length is 32768 tokens. However, you requested 40000 tokens (32500 in the messages, 7500 in the completion).",
      7500,
    ),
    null,
  );
  assert.equal(parseUpstreamMaxTokensError("Invalid JSON in tool arguments", 16384), null);

  // Explicit FRUIT_MAX_TOKENS locks upward escalation
  const ctrl = new AdaptiveMaxTokensController();
  const locked = ctrl.applyToTargetBody(
    Buffer.from(JSON.stringify({ model: "qwen4-35b", max_tokens: 16384, messages: [] })),
    { baseUrl: "http://example/v1", model: "qwen4-35b", isJson: true, env: { FRUIT_MAX_TOKENS: "16384" } },
  );
  assert.equal(locked.sentMaxTokens, 16384);
  assert.equal(locked.adjusted, false);
  assert.equal(ctrl.recordLengthTruncation("http://example/v1", "qwen4-35b", 16384, 16384, { FRUIT_MAX_TOKENS: "16384" }), undefined);

  // 2. End-to-end LocalLlmProxy test:
  //    - Reasoning model auto-lifts 16384 -> 32768, hits 400 cap [1, 24576], transparently retries with 24576, and caches 24576;
  //    - Non-reasoning model starts at 16384, hits finish_reason="length", and auto-escalates next turn to 24576.
  const seenMaxTokens: Array<{ model: string; maxTokens: number }> = [];
  let coderHits = 0;
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as { model: string; max_tokens: number };
      seenMaxTokens.push({ model: body.model, maxTokens: body.max_tokens });
      if (body.model === "qwen4-35b-a3b-uncensored" && body.max_tokens > 24576) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Valid range of max_tokens is [1, 24576]" } }));
        return;
      }
      if (body.model === "qwen3-coder") {
        coderHits += 1;
        const trunc = coderHits === 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `c-${coderHits}`,
            object: "chat.completion",
            choices: [{ index: 0, finish_reason: trunc ? "length" : "stop", message: { role: "assistant", content: "ok" } }],
            usage: { prompt_tokens: 1000, completion_tokens: trunc ? body.max_tokens : 40 },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "ok-1",
          object: "chat.completion",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 1000, completion_tokens: 40 },
        }),
      );
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const srvPort = (srv.address() as { port: number }).port;

  const prevFruitMax = process.env.FRUIT_MAX_TOKENS;
  delete process.env.FRUIT_MAX_TOKENS;
  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: `http://127.0.0.1:${srvPort}/v1`,
    apiKeys: ["k-test"],
    retryBackoffMs: [],
  });
  await proxy.start();
  try {
    // Turn 1: reasoning model lifted 16384 -> 32768 -> 400 -> transparent retry at 24576 -> 200
    const r1 = await fetch(`http://127.0.0.1:${proxy.getPort()}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-fruit-worker-id": "w1" },
      body: JSON.stringify({ model: "qwen4-35b-a3b-uncensored", stream: false, max_tokens: 16384, messages: [{ role: "user", content: "a" }] }),
    });
    assert.equal(r1.status, 200);
    assert.deepEqual(seenMaxTokens.slice(0, 2), [
      { model: "qwen4-35b-a3b-uncensored", maxTokens: 32768 },
      { model: "qwen4-35b-a3b-uncensored", maxTokens: 24576 },
    ]);
    assert.deepEqual(proxy.getHealth().adaptiveMaxTokens, { current: 24576, adjusted: "down" });

    // Turn 2: cached hard cap 24576 -> single direct 200 without hitting 400 again
    const r2 = await fetch(`http://127.0.0.1:${proxy.getPort()}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-fruit-worker-id": "w1" },
      body: JSON.stringify({ model: "qwen4-35b-a3b-uncensored", stream: false, max_tokens: 16384, messages: [{ role: "user", content: "b" }] }),
    });
    assert.equal(r2.status, 200);
    assert.equal(seenMaxTokens.length, 3);
    assert.equal(seenMaxTokens[2].maxTokens, 24576);

    // Turn 3 & 4: non-reasoning model starts at 16384, truncates (finish_reason=length), next turn auto-bumps to 24576
    const r3 = await fetch(`http://127.0.0.1:${proxy.getPort()}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-fruit-worker-id": "w2" },
      body: JSON.stringify({ model: "qwen3-coder", stream: false, max_tokens: 16384, messages: [{ role: "user", content: "c" }] }),
    });
    assert.equal(r3.status, 200);
    assert.deepEqual(proxy.getHealth().adaptiveMaxTokens, { current: 24576, adjusted: "up" });

    const r4 = await fetch(`http://127.0.0.1:${proxy.getPort()}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-fruit-worker-id": "w2" },
      body: JSON.stringify({ model: "qwen3-coder", stream: false, max_tokens: 16384, messages: [{ role: "user", content: "d" }] }),
    });
    assert.equal(r4.status, 200);
    assert.equal(seenMaxTokens[3].maxTokens, 16384);
    assert.equal(seenMaxTokens[4].maxTokens, 24576);
  } finally {
    if (prevFruitMax !== undefined) process.env.FRUIT_MAX_TOKENS = prevFruitMax;
    await proxy.stop();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test("Batch 2 hardening: compaction Sniper routing + non-1024 clamping, archive-only L2 masking, adaptive_tokens non-poisoning, cross-family failover, evidence_gate & unified paths", async () => {
  // 1. Official 128k DeepSeek IDs vs 1M DeepSeek v4
  assert.equal(resolveEffectiveContextWindow("deepseek-reasoner", {}), 131_072);
  assert.equal(resolveEffectiveContextWindow("deepseek-chat", {}), 131_072);
  assert.equal(resolveEffectiveContextWindow("deepseek-v4.1-flash", {}), 1_000_000);

  // 2. adaptive_tokens: never halve downward on "greater than thinking.budget_tokens", never latch permanent hardCap on generic_halve, and ignore base64 image bytes
  assert.equal(
    parseUpstreamMaxTokensError("Invalid max_tokens: max_tokens must be greater than thinking.budget_tokens (16384)", 16384),
    null,
  );
  const genericHalve = parseUpstreamMaxTokensError("Invalid parameter: max_tokens is too large", 32768);
  assert.ok(genericHalve);
  assert.equal(genericHalve.kind, "generic_halve");
  assert.equal(genericHalve.hardCap, undefined, "generic_halve must NOT latch a permanent global hardCap");

  const ctrl = new AdaptiveMaxTokensController();
  const hugeImgPayload = Buffer.from(
    JSON.stringify({
      model: "qwen4-35b",
      max_tokens: 16384,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Analyze screenshot" },
            { type: "image_url", image_url: { url: `data:image/png;base64,${"A".repeat(1_500_000)}` } },
          ],
        },
      ],
    }),
  );
  const imgPrep = ctrl.applyToTargetBody(hugeImgPayload, {
    baseUrl: "http://example/v1",
    model: "qwen4-35b",
    isJson: true,
    env: {},
  });
  assert.ok((imgPrep.sentMaxTokens ?? 0) >= 16384, "Base64 image bytes must NOT clamp max_tokens down to 1024");

  // 3. Cross-family failover adapts max_tokens <-> max_completion_tokens and strips reasoning_content for OpenAI models
  const fbPayload: Record<string, unknown> = {
    model: "deepseek-v4.1-flash",
    max_tokens: 16384,
    thinking: { type: "enabled" },
    messages: [{ role: "assistant", content: "ok", reasoning_content: "secret thought" }],
  };
  adaptChatPayloadForModel(fbPayload, "o3-mini", "deepseek-v4.1-flash", {});
  assert.equal(fbPayload.max_tokens, undefined);
  assert.equal(fbPayload.max_completion_tokens, 16384);
  assert.equal((fbPayload.messages as Array<Record<string, unknown>>)[0].reasoning_content, undefined);

  // 4. L2 observation masking MUST NOT blindly erase unarchived tool outputs
  const unarchived = applyObservationMasking(
    [{ role: "tool", content: "def vulnerable_auth():\n" + "x = 1\n".repeat(300) }],
    1,
    600,
    { leadSession: true },
  );
  assert.equal(unarchived.maskedCount, 0, "Unarchived tool outputs without disk pointer must never be masked");

  // 5. Sniper Compaction routes to plannerBaseUrl AND does NOT clamp max_tokens using pre-compaction workerContextTokens
  let plannerCompactionHits = 0;
  let mainHits = 0;
  let compactionMaxTokens = 0;
  const mainSrv = http.createServer((_req, res) => {
    mainHits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "main" } }], usage: { prompt_tokens: 258_000, completion_tokens: 10 } }));
  });
  const plannerSrv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as { max_tokens?: number };
      if (req.headers["x-fruit-compaction"] === "1" || body.max_tokens) {
        plannerCompactionHits += 1;
        compactionMaxTokens = body.max_tokens ?? 0;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "compacted" } }], usage: { prompt_tokens: 12_000, completion_tokens: 200 } }));
    });
  });
  await Promise.all([
    new Promise<void>((r) => mainSrv.listen(0, "127.0.0.1", () => r())),
    new Promise<void>((r) => plannerSrv.listen(0, "127.0.0.1", () => r())),
  ]);
  const mainPort = (mainSrv.address() as { port: number }).port;
  const plannerPort = (plannerSrv.address() as { port: number }).port;
  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: `http://127.0.0.1:${mainPort}/v1`,
    apiKeys: ["k-main"],
    plannerBaseUrl: `http://127.0.0.1:${plannerPort}/v1`,
    plannerApiKey: "k-planner",
    hosted: false,
  });
  await proxy.start();
  try {
    // Seed high pre-compaction context usage on worker w-sniper
    await fetch(`http://127.0.0.1:${proxy.getPort()}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-fruit-worker-id": "w-sniper", "x-fruit-role": "executor" },
      body: JSON.stringify({ model: "qwen4-35b", stream: false, max_tokens: 8192, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(mainHits, 1);

    // Now send Sniper compaction request -> MUST route to plannerSrv and preserve full max_tokens (NOT clamped to 1024)
    const compRes = await fetch(`http://127.0.0.1:${proxy.getPort()}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-fruit-worker-id": "w-sniper",
        "x-fruit-role": "sniper",
        "x-fruit-compaction": "1",
      },
      body: JSON.stringify({ model: "qwen4-35b", stream: false, max_tokens: 8192, messages: [{ role: "user", content: "summarize" }] }),
    });
    assert.equal(compRes.status, 200);
    assert.equal(plannerCompactionHits, 1, "Sniper compaction MUST route to plannerBaseUrl");
    assert.ok(compactionMaxTokens >= 8192, `Compaction max_tokens must not be starved by pre-compaction context (got ${compactionMaxTokens})`);
  } finally {
    await proxy.stop();
    await Promise.all([
      new Promise<void>((r) => mainSrv.close(() => r())),
      new Promise<void>((r) => plannerSrv.close(() => r())),
    ]);
  }

  // 6. Unified path resolution, evidence_gate real-world proofs, verified_mitigated, deep repo + dotfile visibility, and head+tail trace export
  const tmpCh = makeTempDir("fruit-b2-paths-");
  try {
    const deepFile = path.join(tmpCh, "ro", "repo", "src", "main", "java", "com", "app", "Auth.java");
    fs.mkdirSync(path.dirname(deepFile), { recursive: true });
    fs.writeFileSync(deepFile, "class Auth { boolean ok() { return true; } }\n", "utf-8");
    const ghWf = path.join(tmpCh, "ro", ".github", "workflows", "ci.yml");
    fs.mkdirSync(path.dirname(ghWf), { recursive: true });
    fs.writeFileSync(ghWf, "name: CI\n", "utf-8");
    const workerDir = path.join(tmpCh, "workers", "lead");
    fs.mkdirSync(workerDir, { recursive: true });
    fs.writeFileSync(path.join(workerDir, "poc.py"), "print('poc')\n", "utf-8");

    // Worker-relative ../../ro/... works cleanly in isHarnessInternalRef, judgeReadFileRef, and evidence_gate
    assert.equal(isHarnessInternalRef(tmpCh, "../../ro/repo/src/main/java/com/app/Auth.java:1-5"), false);
    assert.match(judgeReadFileRef(tmpCh, "../../ro/repo/src/main/java/com/app/Auth.java:1-5"), /class Auth/);
    assert.match(judgeReadFileRef(tmpCh, "poc.py", 20, workerDir), /print\('poc'\)/);

    const fileIdx = buildChallengeFileIndex(tmpCh, { workerView: { workerDir } });
    assert.ok(fileIdx.includes("Auth.java"), "Deep repo files (>depth 3) must appear in file index");
    assert.ok(fileIdx.includes(".github/workflows/ci.yml"), "Security-relevant dotfiles under ro/ must appear in file index");

    // evidence_gate: real SIGTERM/killed-by finding with file artifact, ../../ro/...:line, concise uid=0(root), and verified_mitigated dead end
    const sigtermFinding = sanitizeBoardWrite(
      {
        type: "finding",
        title: "Remote DoS: server killed by OOM after SIGTERM handler leak",
        detail: "Verified crash via poc.py",
        status: "confirmed",
        confidence: "reproduced",
        author: "lead",
        evidence_artifact: "poc.py",
      },
      tmpCh,
    );
    assert.equal(sigtermFinding.downgraded, false, "Real finding mentioning SIGTERM/killed-by with workspace artifact must NOT be downgraded");

    const workerRelFinding = sanitizeBoardWrite(
      {
        type: "finding",
        title: "Auth logic flaw",
        status: "confirmed",
        confidence: "static-confirmed",
        author: "lead",
        evidence_artifact: "../../ro/repo/src/main/java/com/app/Auth.java:1-1",
      },
      tmpCh,
    );
    assert.equal(workerRelFinding.downgraded, false);

    const shortProof = sanitizeBoardWrite(
      { type: "fact", title: "Root RCE", status: "confirmed", author: "lead", evidence_artifact: "uid=0(root)" },
      tmpCh,
    );
    assert.equal(shortProof.downgraded, false, "Concise canonical proof uid=0(root) must pass evidence gate");

    const mitigatedDeadEnd = sanitizeBoardWrite(
      {
        type: "hypothesis",
        title: "SQLi on /users",
        status: "dead",
        author: "lead",
        evidence_artifact: "../../ro/repo/src/main/java/com/app/Auth.java:1-1",
        excluded_scope: "parameterized PreparedStatement on /users",
        failure_class: "verified_mitigated",
        target_scope: "ro/repo/Auth.java",
      },
      tmpCh,
    );
    assert.equal(mitigatedDeadEnd.downgraded, false);
    assert.equal(mitigatedDeadEnd.failure_class, "verified_mitigated");

    // Head+Tail trace export retains BOTH Step 1 recon AND late-turn breakthrough Step 120!
    const tracePath = path.join(tmpCh, "trace.jsonl");
    const traceLines: string[] = [];
    for (let i = 1; i <= 120; i++) {
      traceLines.push(JSON.stringify({ workerId: "w1", type: "tool_execution_start", toolName: "bash", args: { command: `step_${i}` } }));
      traceLines.push(
        JSON.stringify({
          workerId: "w1",
          type: "message_end",
          message: {
            role: "toolResult",
            toolName: "bash",
            content: [{ type: "text", text: i === 120 ? "FINAL_BREAKTHROUGH_STEP_120" : `payload_${i}_${"Z".repeat(900)}` }],
          },
        }),
      );
    }
    fs.writeFileSync(tracePath, `${traceLines.join("\n")}\n`, "utf-8");
    const artRel = exportWorkerTraceArtifact({
      challengeDir: tmpCh,
      artifactsDir: path.join(tmpCh, "artifacts"),
      tracePath,
      workerId: "w1",
      label: "team",
    });
    assert.ok(artRel);
    const artText = fs.readFileSync(path.join(tmpCh, artRel!), "utf-8");
    assert.ok(artText.includes("Step 1 —"), "Head recon step must be preserved");
    assert.ok(artText.includes("FINAL_BREAKTHROUGH_STEP_120"), "Late-turn breakthrough step 120 must be preserved in tail");
    assert.equal(artText.includes("see raw trace.jsonl"), false, "Worker-facing trace artifact must not point to Layer-1-blocked trace.jsonl");
  } finally {
    fs.rmSync(tmpCh, { recursive: true, force: true });
  }
});
