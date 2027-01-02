import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { applyObservationMasking, computeNextMaskThreshold, LocalLlmProxy } from "../src/kernel/llm/llm_proxy.js";
import { loadProfile } from "../src/runners/cli.js";
import { TSecClient } from "../src/arenas/tsecbench.js";
import { rewriteHostedUrl } from "../src/kernel/security/hosted_gateway.js";
import { formatLeadBudgetSuffix } from "../src/strategy/team.js";
import { makeTempDir } from "./helpers.js";
import { MockLlmServer, MockTSecServer } from "./mock-arena/server.js";

test("TSecClient rewrites Hosted URLs, reuses available containers, retries 409 stop_pending, and only inventories unowned containers", async () => {
  assert.equal(
    rewriteHostedUrl("https://api.deepseek.com/v1", true),
    "http://api.deepseek.com.tsecbench.gw/v1",
  );
  assert.equal(
    rewriteHostedUrl("https://tsecbench.zc.tencent.com", true),
    "http://tsecbench.zc.tencent.com.tsecbench.gw",
  );
  assert.equal(rewriteHostedUrl("http://127.0.0.1:8080/v1", true), "http://127.0.0.1:8080/v1");
  assert.equal(rewriteHostedUrl("http://10.0.1.5:8000/v1", true), "http://10.0.1.5:8000/v1");
  assert.equal(rewriteHostedUrl("http://internal-llm:8000/v1", true), "http://internal-llm:8000/v1");
  assert.equal(rewriteHostedUrl("http://judge.tsecbench.svc.cluster.local:8080", true), "http://judge.tsecbench.svc.cluster.local:8080");
  assert.equal(rewriteHostedUrl("http://[::1]:8000/v1", true), "http://[::1]:8000/v1");

  const prevBudget = process.env.FRUIT_TOTAL_BUDGET_SEC;
  process.env.FRUIT_TOTAL_BUDGET_SEC = "7200";
  try {
    const p2h = loadProfile("balanced");
    assert.equal(p2h.totalBudgetSec, 7200);
    assert.ok(p2h.endgameNoNewSec <= 1080);
    assert.ok(p2h.endgameGraceSec <= 576);
  } finally {
    if (prevBudget === undefined) delete process.env.FRUIT_TOTAL_BUDGET_SEC;
    else process.env.FRUIT_TOTAL_BUDGET_SEC = prevBudget;
  }

  const mock = new MockTSecServer("test-token");
  const baseUrl = await mock.start();
  try {
    const client = new TSecClient({ baseUrl, token: "test-token", hosted: false, closeBackoffMs: [20, 40] });
    await client.checkConnectivity();
    const list = await client.listChallenges();
    assert.equal(list.length, 6);

    const bin = list.find((c) => c.unique_code === "bin-01")!;
    const reused = await client.ensureStarted(bin);
    assert.equal(reused.reused, true);
    assert.equal(mock.startCalls.includes("bin-01"), false);

    const web = list.find((c) => c.unique_code === "web-01")!;
    const started = await client.ensureStarted(web);
    assert.equal(started.reused, false);
    assert.equal(mock.startCalls.includes("web-01"), true);

    const sub = await client.submitFlag("web-01", "flag{e2e_plain_ok_42}");
    assert.equal(sub.correct, true);

    await client.closeWithRetry("web-01");
    assert.equal(mock.closeCalls.filter((c) => c === "web-01").length, 2);

    const before = [...mock.closeCalls];
    assert.ok((await client.listCleanupCandidates()).includes("bin-01"));
    await assert.rejects(client.closeWithRetry("bin-01"), /ownership unknown/);
    assert.deepEqual(mock.closeCalls, before);
  } finally {
    await mock.stop();
  }
});

test("TSecClient retries idempotent GET and /submit on transient 502/503", async () => {
  let listHits = 0;
  let submitHits = 0;
  const flaky = http.createServer((req, res) => {
    if (req.url?.includes("/openapi/v1/challenges/submit")) {
      submitHits++;
      if (submitHits === 1) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "temporary unavailable" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ correct: true, message: "accepted" }));
      return;
    }
    listHits++;
    if (listHits === 1) {
      res.writeHead(502, { "content-type": "text/plain" });
      res.end("Bad Gateway");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify([{ unique_code: "retry-01", name: "Retry Test", flag_count: 1, is_completed: false }]));
  });
  await new Promise<void>((resolve) => flaky.listen(0, "127.0.0.1", () => resolve()));
  const port = (flaky.address() as { port: number }).port;

  try {
    const client = new TSecClient({
      baseUrl: `http://127.0.0.1:${port}`,
      token: "tok",
      hosted: false,
      transientRetryBackoffMs: [10, 20],
    });
    const list = await client.listChallenges();
    assert.equal(list.length, 1);
    assert.equal(listHits, 2);

    const sub = await client.submitFlag("retry-01", "flag{ok}");
    assert.equal(sub.correct, true);
    assert.equal(submitHits, 2);
  } finally {
    await new Promise<void>((resolve) => flaky.close(() => resolve()));
  }
});

test("LocalLlmProxy enforces /internal auth, rotates dual keys on 429, and logs exact cached_tokens", async () => {
  const dir = makeTempDir("fruit-proxy-");
  const mockLlm = new MockLlmServer(
    [{ content: "ok", promptTokens: 2000, cachedTokens: 1600, completionTokens: 50 }],
    { failFirstWith429: true },
  );
  const upstreamUrl = await mockLlm.start();
  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: upstreamUrl,
    apiKeys: ["real-key-1", "real-key-2"],
    hosted: false,
    retryBackoffMs: [20, 40],
  });
  const port = await proxy.start();

  try {
    const proxyLogPath = path.join(dir, "llm_proxy.jsonl");
    proxy.registerWorker({
      workerId: "w-proxy",
      workerToken: "secret-worker-tok",
      challengeCode: "web-01",
      challengeDir: dir,
      proxyLogPath,
      deadlineMs: Date.now() + 120_000,
      contextResetTokens: 65000,
      onFlag: async () => ({ accepted: true, completed: false }),
      onAsset: async () => ({ accepted: true }),
      getTeamSync: () => ["[TEAM SYNC] cred found"],
      getFlagStatus: () => ({ collected: 0, total: 1, completed: false }),
    });

    const unauth = await fetch(`http://127.0.0.1:${port}/internal/pacing-and-sync`);
    assert.equal(unauth.status, 401);

    const authRes = await fetch(`http://127.0.0.1:${port}/internal/pacing-and-sync`, {
      headers: { "x-fruit-worker-token": "secret-worker-tok" },
    });
    assert.equal(authRes.status, 200);
    const pacing = (await authRes.json()) as { budgetLine: string; teamSyncLines: string[] };
    assert.match(pacing.budgetLine, /\[Budget:/);
    assert.equal(pacing.teamSyncLines[0], "[TEAM SYNC] cred found");

    const llmRes = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer local-proxy",
        "x-fruit-worker-id": "w-proxy",
      },
      body: JSON.stringify({ model: "deepseek-flash", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(llmRes.status, 200);
    assert.deepEqual(mockLlm.receivedAuthHeaders, ["Bearer real-key-1", "Bearer real-key-2"]);
    assert.equal(proxy.getTotalUsage().cached, 1600);
    assert.equal(proxy.getWorkerContextTokens("w-proxy"), 2000);
    assert.ok(fs.existsSync(proxyLogPath));
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LocalLlmProxy routes advisor/sniper/cross-family lanes to planner upstream and isolates context tokens", async () => {
  const dir = makeTempDir("fruit-hetero-");
  const mainLlm = new MockLlmServer([
    { content: "main-ok", promptTokens: 70000, cachedTokens: 10000, completionTokens: 40 },
    { content: "minimax-ok", promptTokens: 20, cachedTokens: 0, completionTokens: 5 },
  ]);
  const plannerLlm = new MockLlmServer([
    { content: "reasoner-reply", promptTokens: 95000, cachedTokens: 0, completionTokens: 20 },
    { content: "advisor-reply", promptTokens: 500, cachedTokens: 0, completionTokens: 25 },
    { content: "lane-0", promptTokens: 200, cachedTokens: 0, completionTokens: 10 },
    { content: "lane-1", promptTokens: 200, cachedTokens: 0, completionTokens: 10 },
  ]);
  const mainUrl = await mainLlm.start();
  const plannerUrl = await plannerLlm.start();

  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: mainUrl,
    apiKeys: ["main-key"],
    plannerBaseUrl: plannerUrl,
    plannerApiKey: "planner-key",
    plannerModel: "strong-reasoner",
    advisorModel: "strong-advisor",
    sniperModels: ["model-family-a", "model-family-b"],
    hosted: false,
  });
  const port = await proxy.start();

  let thresholdFiredCount = 0;
  let thresholdTokens = 0;
  let liveDeadline = Date.now() + 60_000;

  try {
    assert.equal(proxy.getSniperModelCount(), 2);
    proxy.registerWorker({
      workerId: "w-ctx",
      workerToken: "tok-ctx",
      challengeCode: "ch-A",
      challengeDir: dir,
      proxyLogPath: path.join(dir, "proxy.jsonl"),
      deadlineMs: liveDeadline,
      getDeadlineMs: () => liveDeadline,
      contextResetTokens: 65_000,
      onFlag: async () => ({ accepted: false }),
      onAsset: async () => ({ accepted: true }),
      onContextThreshold: (_wid, tokens) => {
        thresholdFiredCount += 1;
        thresholdTokens = tokens;
      },
      getTeamSync: () => [],
      getFlagStatus: () => ({ collected: 0, total: 1, completed: false }),
    });

    // 1. High-token Reasoner call MUST NOT pollute w-ctx or fire CTX-RESET
    await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-fruit-worker-id": "reasoner",
        "x-fruit-role": "reasoner",
        "x-fruit-challenge-code": "ch-A",
      },
      body: JSON.stringify({ model: "fast-worker", messages: [{ role: "user", content: "decide" }] }),
    });
    assert.equal(proxy.getWorkerContextTokens("w-ctx"), 0);
    assert.equal(thresholdFiredCount, 0);

    // 2. Dynamic deadline extension reflects immediately via live getDeadlineMs
    liveDeadline = Date.now() + 600_000;
    const pRes = await fetch(`http://127.0.0.1:${port}/internal/pacing-and-sync`, {
      headers: { "x-fruit-worker-token": "tok-ctx" },
    });
    const pacing = (await pRes.json()) as { budgetLine: string };
    assert.match(pacing.budgetLine, /\[Budget: (?:9|10)m/);

    // 3. Executor call on w-ctx DOES fire 65k threshold callback
    await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-fruit-worker-id": "w-ctx", "x-fruit-role": "executor" },
      body: JSON.stringify({ model: "fast-worker", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(thresholdFiredCount, 1);
    assert.equal(thresholdTokens, 70000);
    assert.equal(mainLlm.receivedAuthHeaders[0], "Bearer main-key");

    // 4. Advisor + cross-family sniper lanes route to planner upstream with expected models
    await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-fruit-worker-id": "w-ctx-adv", "x-fruit-role": "advisor" },
      body: JSON.stringify({ model: "fast-worker", messages: [{ role: "user", content: "help" }] }),
    });
    for (const lane of [0, 1]) {
      await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-fruit-worker-id": `ex-${lane}`,
          "x-fruit-role": "sniper",
          "x-fruit-lane-index": String(lane),
        },
        body: JSON.stringify({ model: "fast-worker", messages: [{ role: "user", content: "go" }] }),
      });
    }
    assert.deepEqual(plannerLlm.receivedModels, [
      "strong-reasoner",
      "strong-advisor",
      "model-family-a",
      "model-family-b",
    ]);
    assert.equal(proxy.getChallengeUsage("ch-B").prompt, 0);

    // 5. Explicit per-worker model override (Pass 2 hetero peer) wins over role/sniper routing and uses main upstream
    proxy.registerWorker({
      workerId: "s1-p2-p1",
      workerToken: "tok-minimax",
      challengeCode: "ch-A",
      challengeDir: dir,
      proxyLogPath: path.join(dir, "proxy.jsonl"),
      modelOverride: "minimax-m4",
      deadlineMs: liveDeadline,
      getDeadlineMs: () => liveDeadline,
      contextResetTokens: 65_000,
      onFlag: async () => ({ accepted: false }),
      onAsset: async () => ({ accepted: true }),
      getTeamSync: () => [],
      getFlagStatus: () => ({ collected: 0, total: 1, completed: false }),
    });
    await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer tok-minimax",
        "x-fruit-worker-id": "s1-p2-p1",
        "x-fruit-role": "sniper",
        "x-fruit-lane-index": "0",
      },
      body: JSON.stringify({ model: "fast-worker", messages: [{ role: "user", content: "minimax check" }] }),
    });
    assert.equal(mainLlm.receivedModels.at(-1), "minimax-m4");
    assert.equal(plannerLlm.receivedModels.at(-1), "model-family-b");
  } finally {
    proxy.unregisterWorker("tok-minimax");
    proxy.unregisterWorker("tok-ctx");
    await proxy.stop();
    await mainLlm.stop();
    await plannerLlm.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LocalLlmProxy pre-first-byte failover handles 402 quota errors and stalled upstream headers", async () => {
  let quotaHits = 0;
  const quotaPrimary = http.createServer((_req, res) => {
    quotaHits++;
    res.writeHead(402, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "quota_exceeded" } }));
  });
  await new Promise<void>((r) => quotaPrimary.listen(0, "127.0.0.1", () => r()));
  const quotaPort = (quotaPrimary.address() as { port: number }).port;

  const stalledPrimary = http.createServer((_req, _res) => {
    // Intentionally stall before writing response headers
  });
  await new Promise<void>((r) => stalledPrimary.listen(0, "127.0.0.1", () => r()));
  const stalledPort = (stalledPrimary.address() as { port: number }).port;

  const fallback = new MockLlmServer([
    { content: "rescued-402", promptTokens: 200, cachedTokens: 0, completionTokens: 10 },
    { content: "rescued-timeout", promptTokens: 200, cachedTokens: 0, completionTokens: 10 },
  ]);
  const fallbackUrl = await fallback.start();

  const proxy402 = new LocalLlmProxy({
    upstreamBaseUrl: `http://127.0.0.1:${quotaPort}/v1`,
    apiKeys: ["k-402"],
    fallbackBaseUrl: fallbackUrl,
    fallbackApiKey: "fb-key",
    fallbackModel: "fb-model",
    retryBackoffMs: [5],
    hosted: false,
  });
  const proxyTimeout = new LocalLlmProxy({
    upstreamBaseUrl: `http://127.0.0.1:${stalledPort}/v1`,
    apiKeys: ["k-stall"],
    fallbackBaseUrl: fallbackUrl,
    fallbackApiKey: "fb-key",
    fallbackModel: "fb-model",
    upstreamHeadersTimeoutMs: 120,
    retryBackoffMs: [10],
    hosted: false,
  });

  const p1 = await proxy402.start();
  const p2 = await proxyTimeout.start();

  try {
    const r1 = await fetch(`http://127.0.0.1:${p1}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "primary", messages: [{ role: "user", content: "ping" }] }),
    });
    assert.equal(r1.status, 200);
    assert.equal(((await r1.json()) as { choices: Array<{ message: { content: string } }> }).choices[0].message.content, "rescued-402");
    assert.equal(quotaHits, 1, "Single-key 402 MUST skip futile same-key retries when fallback exists");

    const r2 = await fetch(`http://127.0.0.1:${p2}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "primary", messages: [{ role: "user", content: "ping" }] }),
    });
    assert.equal(r2.status, 200);
    assert.equal(((await r2.json()) as { choices: Array<{ message: { content: string } }> }).choices[0].message.content, "rescued-timeout");
    assert.deepEqual(fallback.receivedAuthHeaders, ["Bearer fb-key", "Bearer fb-key"]);
    assert.deepEqual(fallback.receivedModels, ["fb-model", "fb-model"]);
  } finally {
    await proxy402.stop();
    await proxyTimeout.stop();
    await fallback.stop();
    quotaPrimary.closeAllConnections?.();
    stalledPrimary.closeAllConnections?.();
    await new Promise<void>((r) => quotaPrimary.close(() => r()));
    await new Promise<void>((r) => stalledPrimary.close(() => r()));
  }
});

test("Sticky watermark observation masking compacts old tool outputs while keeping warm Conclude prefix identical", async () => {
  const dir = makeTempDir("fruit-mask-");
  const bigNoise = `${"x".repeat(900)}\narchived at /tmp/a.log\n[TEAM SYNC] New cred`;
  const highSignal = `${"y".repeat(900)}\nuid=0(root) gid=0(root)`;

  const m = applyObservationMasking(
    [
      { role: "system", content: "sys" },
      { role: "tool", content: bigNoise },
      { role: "tool", content: highSignal },
      { role: "tool", content: bigNoise },
    ],
    3,
    600,
  );
  assert.equal(m.maskedCount, 1);
  assert.match(String(m.messages[1].content), /\[masked-observation:.*full output at \/tmp\/a\.log\]/);
  assert.match(String(m.messages[1].content), /\[TEAM SYNC\] New cred/);
  assert.equal(m.messages[2].content, highSignal, "High-signal uid= output MUST NOT be masked");
  assert.equal(m.messages[3].content, bigNoise);

  const mockLlm = new MockLlmServer([
    { content: "t1", promptTokens: 1200, cachedTokens: 0, completionTokens: 10 },
    { content: "t2", promptTokens: 800, cachedTokens: 600, completionTokens: 10 },
    { content: "t3", promptTokens: 850, cachedTokens: 700, completionTokens: 10 },
  ]);
  const llmUrl = await mockLlm.start();
  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: llmUrl,
    apiKeys: ["k1"],
    observationMaskWatermarkTokens: 1000,
    hosted: false,
  });
  const port = await proxy.start();

  try {
    proxy.registerWorker({
      workerId: "w-mask",
      workerToken: "tok-mask",
      challengeCode: "ch-mask",
      challengeDir: dir,
      proxyLogPath: path.join(dir, "proxy.jsonl"),
      deadlineMs: Date.now() + 60_000,
      contextResetTokens: 200_000,
      onFlag: async () => ({ accepted: false }),
      onAsset: async () => ({ accepted: true }),
      getTeamSync: () => [],
      getFlagStatus: () => ({ collected: 0, total: 1, completed: false }),
    });

    const buildHistory = () => [
      { role: "system", content: "sys" },
      ...Array.from({ length: 10 }, (_, i) => ({
        role: "tool",
        content: `${"z".repeat(700)} #${i} archived at /tmp/s${i}.log`,
      })),
    ];

    const sendReq = (role: string) =>
      fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-fruit-worker-id": "w-mask", "x-fruit-role": role },
        body: JSON.stringify({ model: "fast", messages: buildHistory() }),
      });

    await sendReq("executor");
    assert.equal(String(mockLlm.receivedMessages[0][1].content).startsWith("[masked-observation:"), false);

    await sendReq("executor");
    assert.equal(String(mockLlm.receivedMessages[1][1].content).startsWith("[masked-observation:"), true);
    assert.equal(String(mockLlm.receivedMessages[1][2].content).startsWith("[masked-observation:"), true);
    assert.equal(String(mockLlm.receivedMessages[1][3].content).startsWith("[masked-observation:"), false);

    await sendReq("conclude");
    assert.equal(mockLlm.receivedMessages[2][1].content, mockLlm.receivedMessages[1][1].content);
    assert.equal(mockLlm.receivedMessages[2][2].content, mockLlm.receivedMessages[1][2].content);
    assert.equal(mockLlm.receivedMessages[2][3].content, mockLlm.receivedMessages[1][3].content);
  } finally {
    proxy.unregisterWorker("tok-mask");
    await proxy.stop();
    await mockLlm.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LocalLlmProxy retries empty pre-first-byte SSE streams and logs mid-stream incomplete_stream drops", async () => {
  const dir = makeTempDir("fruit-sse-drop-");
  const proxyLogPath = path.join(dir, "llm_proxy.jsonl");
  let mode: "empty_then_ok" | "mid_drop" = "empty_then_ok";
  let reqCount = 0;

  const flakyUpstream = http.createServer((_req, res) => {
    reqCount++;
    if (mode === "empty_then_ok" && reqCount === 1) {
      // Simulate upstream returning HTTP 200 text/event-stream and immediately closing with 0 bytes
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end();
      return;
    }
    if (mode === "empty_then_ok") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          id: "c-ok",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: { role: "assistant", content: "recovered-ok" }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: "c-ok",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 120, completion_tokens: 12 },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    // Mid-stream drop: emit one content chunk then EOF without finish_reason or [DONE]
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(
      `data: ${JSON.stringify({
        id: "c-drop",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { role: "assistant", content: "partial" }, finish_reason: null }],
      })}\n\n`,
    );
    res.end();
  });
  await new Promise<void>((r) => flakyUpstream.listen(0, "127.0.0.1", () => r()));
  const upstreamPort = (flakyUpstream.address() as { port: number }).port;

  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
    apiKeys: ["k1"],
    retryBackoffMs: [5, 10],
    hosted: false,
  });
  const port = await proxy.start();

  try {
    proxy.registerWorker({
      workerId: "w-sse",
      workerToken: "tok-sse",
      challengeCode: "ch-sse",
      challengeDir: dir,
      proxyLogPath,
      deadlineMs: Date.now() + 60_000,
      contextResetTokens: 200_000,
      onFlag: async () => ({ accepted: false }),
      onAsset: async () => ({ accepted: true }),
      getTeamSync: () => [],
      getFlagStatus: () => ({ collected: 0, total: 1, completed: false }),
    });

    // 1. Pre-first-byte empty SSE stream must transparently retry and succeed
    const r1 = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-fruit-worker-id": "w-sse", "x-fruit-role": "executor" },
      body: JSON.stringify({ model: "fast", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(r1.status, 200);
    const body1 = await r1.text();
    assert.match(body1, /recovered-ok/);
    assert.equal(reqCount, 2, "Proxy must retry empty 200 SSE stream before sending bytes to client");
    assert.ok(proxy.getHealth().retries >= 1);

    // 2. Mid-stream EOF without finish_reason must be recorded in llm_proxy.jsonl
    mode = "mid_drop";
    const r2 = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-fruit-worker-id": "w-sse", "x-fruit-role": "executor" },
      body: JSON.stringify({ model: "fast", stream: true, messages: [{ role: "user", content: "hi2" }] }),
    });
    assert.equal(r2.status, 200);
    await r2.text();

    const records = fs
      .readFileSync(proxyLogPath, "utf-8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { finish_reason?: string; guards?: string[] });
    const dropRec = records.find((r) => r.finish_reason === "incomplete_stream");
    assert.ok(dropRec, "Mid-stream drop without finish_reason MUST be logged to llm_proxy.jsonl");
    assert.ok(dropRec.guards?.includes("incomplete_stream"));
  } finally {
    proxy.unregisterWorker("tok-sse");
    await proxy.stop();
    flakyUpstream.closeAllConnections?.();
    await new Promise<void>((r) => flakyUpstream.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TSecClient.closeWithRetry recovers from transient 503, request timeout, and timeout-after-close-took-effect", async () => {
  let closeMode: "503_once" | "timeout_then_ok" | "timeout_already_stopped" = "503_once";
  let closeHits = 0;
  let containerStatus = "stopped";
  let containerAddr: string[] = [];
  let containerId = "";

  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (u.pathname === "/openapi/v1/challenges" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify([
          {
            unique_code: "c-1",
            category: "web",
            flag_count: 1,
            correct_flag_count: 0,
            is_completed: false,
            container_id: containerId,
            container_status: containerStatus,
            container_addr: containerAddr,
          },
        ]),
      );
      return;
    }
    if (u.pathname === "/openapi/v1/challenges/start" && req.method === "POST") {
      containerStatus = "available";
      containerAddr = ["127.0.0.1:21001"];
      containerId = `cid-${Date.now()}-${Math.random()}`;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          unique_code: "c-1",
          container_id: containerId,
          container_status: containerStatus,
          container_addr: containerAddr,
        }),
      );
      return;
    }
    if (u.pathname === "/openapi/v1/challenges/close" && req.method === "POST") {
      closeHits++;
      if (closeMode === "503_once" && closeHits === 1) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "backend_busy" }));
        return;
      }
      if (closeMode === "timeout_then_ok" && closeHits === 1) {
        // Hang past client requestTimeoutMs so AbortError fires
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200);
            res.end();
          }
        }, 400).unref();
        return;
      }
      if (closeMode === "timeout_already_stopped" && closeHits === 1) {
        // Server closes container on backend, but response hangs past client requestTimeoutMs
        containerStatus = "stopped";
        containerAddr = [];
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200);
            res.end();
          }
        }, 400).unref();
        return;
      }
      containerStatus = "stopped";
      containerAddr = [];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;

  try {
    const client = new TSecClient({
      baseUrl: `http://127.0.0.1:${port}`,
      token: "t",
      hosted: false,
      requestTimeoutMs: 80,
      closeBackoffMs: [15, 25],
    });

    // Case A: HTTP 503 on first /close retries and succeeds
    closeMode = "503_once";
    closeHits = 0;
    await client.startChallenge("c-1");
    await client.closeWithRetry("c-1");
    assert.equal(closeHits, 2);
    assert.equal(containerStatus, "stopped");

    // Case B: AbortError timeout on first /close retries and succeeds on attempt 2
    closeMode = "timeout_then_ok";
    closeHits = 0;
    await client.startChallenge("c-1");
    await client.closeWithRetry("c-1");
    assert.equal(closeHits, 2);
    assert.equal(containerStatus, "stopped");

    // Case C: AbortError timeout after backend already transitioned container to stopped resolves cleanly
    closeMode = "timeout_already_stopped";
    closeHits = 0;
    await client.startChallenge("c-1");
    await client.closeWithRetry("c-1");
    assert.equal(closeHits, 1);
    assert.equal(containerStatus, "stopped");
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("formatLeadBudgetSuffix emits purely factual team telemetry without nagging spawn hints", () => {
  assert.equal(
    formatLeadBudgetSuffix({ active: 0, warm: 0, maxActiveWorkers: 3 }),
    "Team: 0 active, 0 idle (cap 3)",
  );
  assert.equal(
    formatLeadBudgetSuffix({ active: 0, warm: 1, maxActiveWorkers: 3 }),
    "Team: 0 active, 1 idle (cap 3)",
  );
  assert.equal(
    formatLeadBudgetSuffix({ active: 1, warm: 3, maxActiveWorkers: 3 }),
    "Team: 1 active, 2 idle (cap 3)",
  );
});

test("LocalLlmProxy /internal/vision forwards images over isolated L0 vision channel, enforces challengeDir containment, and logs role=vision usage", async () => {
  const dir = makeTempDir("fruit-vision-");
  const outsideDir = makeTempDir("fruit-vision-outside-");
  const workerDir = path.join(dir, "workers", "w1");
  const controlDir = path.join(dir, ".control");
  fs.mkdirSync(workerDir, { recursive: true });
  fs.mkdirSync(controlDir, { recursive: true });

  // Minimal valid 1x1 PNG bytes
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  const imgPath = path.join(workerDir, "qr_crop.png");
  const outsideImg = path.join(outsideDir, "secret.png");
  const controlImg = path.join(controlDir, "leak.png");
  fs.writeFileSync(imgPath, pngBytes);
  fs.writeFileSync(outsideImg, pngBytes);
  fs.writeFileSync(controlImg, pngBytes);

  const receivedRequests: Array<{ auth: string; model: string; hasImageUrl: boolean }> = [];
  const visionServer = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
      model: string;
      messages: Array<{ role: string; content: unknown }>;
    };
    const userContent = body.messages.find((m) => m.role === "user")?.content;
    const hasImageUrl =
      Array.isArray(userContent) &&
      userContent.some(
        (p) =>
          p &&
          typeof p === "object" &&
          (p as { type?: string; image_url?: { url?: string } }).type === "image_url" &&
          String((p as { image_url?: { url?: string } }).image_url?.url ?? "").startsWith("data:image/png;base64,"),
      );
    receivedRequests.push({
      auth: String(req.headers.authorization ?? ""),
      model: body.model,
      hasImageUrl,
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: "Bottom-left contains a horizontally stretched QR code." } }],
        usage: { prompt_tokens: 320, completion_tokens: 24, prompt_tokens_details: { cached_tokens: 64 } },
      }),
    );
  });
  await new Promise<void>((r) => visionServer.listen(0, "127.0.0.1", () => r()));
  const visionPort = (visionServer.address() as { port: number }).port;

  const proxyLogPath = path.join(dir, "llm_proxy.jsonl");
  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: "http://127.0.0.1:9/v1",
    apiKeys: ["main-key"],
    visionBaseUrl: `http://127.0.0.1:${visionPort}/v1`,
    visionApiKey: "vision-secret-key",
    visionModel: "workbuddy/hy4.1-flash",
    hosted: false,
  });
  const port = await proxy.start();

  try {
    proxy.registerWorker({
      workerId: "w1",
      workerToken: "tok-vis",
      challengeCode: "ch-vis",
      challengeDir: dir,
      proxyLogPath,
      pass: 2,
      deadlineMs: Date.now() + 60_000,
      contextResetTokens: 200_000,
      onFlag: async () => ({ accepted: false }),
      onAsset: async () => ({ accepted: true }),
      getTeamSync: () => [],
      getFlagStatus: () => ({ collected: 0, total: 1, completed: false }),
    });

    // 1. Valid image inside workerDir succeeds and logs role="vision" usage
    const okRes = await fetch(`http://127.0.0.1:${port}/internal/vision`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-fruit-worker-token": "tok-vis" },
      body: JSON.stringify({ path: "qr_crop.png", cwd: workerDir }),
    });
    assert.equal(okRes.status, 200);
    const okJson = (await okRes.json()) as { ok: boolean; configured: boolean; model: string; description: string };
    assert.equal(okJson.ok, true);
    assert.equal(okJson.configured, true);
    assert.equal(okJson.model, "workbuddy/hy4.1-flash");
    assert.match(okJson.description, /QR code/);
    assert.equal(receivedRequests.length, 1);
    assert.equal(receivedRequests[0].auth, "Bearer vision-secret-key");
    assert.equal(receivedRequests[0].model, "workbuddy/hy4.1-flash");
    assert.equal(receivedRequests[0].hasImageUrl, true);

    const logLines = fs.readFileSync(proxyLogPath, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(logLines[0].role, "vision");
    assert.equal(logLines[0].model, "workbuddy/hy4.1-flash");
    assert.equal(logLines[0].prompt_tokens, 320);
    assert.equal(logLines[0].pass, 2);
    assert.equal(proxy.getChallengeUsage("ch-vis").prompt, 320);

    // 2. Escape outside challengeDir MUST be rejected without calling upstream
    const escRes = await fetch(`http://127.0.0.1:${port}/internal/vision`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-fruit-worker-token": "tok-vis" },
      body: JSON.stringify({ path: outsideImg, cwd: workerDir }),
    });
    const escJson = (await escRes.json()) as { ok: boolean; error: string };
    assert.equal(escJson.ok, false);
    assert.match(escJson.error, /outside_challenge_dir/);

    // 3. Internal .control/ path MUST be rejected without calling upstream
    const ctlRes = await fetch(`http://127.0.0.1:${port}/internal/vision`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-fruit-worker-token": "tok-vis" },
      body: JSON.stringify({ path: controlImg, cwd: workerDir }),
    });
    const ctlJson = (await ctlRes.json()) as { ok: boolean; error: string };
    assert.equal(ctlJson.ok, false);
    assert.match(ctlJson.error, /forbidden_internal_path/);
    assert.equal(receivedRequests.length, 1, "Blocked paths must never hit upstream vision provider");
  } finally {
    proxy.unregisterWorker("tok-vis");
    await proxy.stop();
    visionServer.closeAllConnections?.();
    await new Promise<void>((r) => visionServer.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("Wave 1 LocalLlmProxy hardening: strict /v1/chat/completions allowlist, requireV1Auth, workerToken binding, and NaN usage safety", async () => {
  const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>;
      seen.push({ url: req.url ?? "", body });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
          usage: {
            prompt_tokens: "not-a-number",
            completion_tokens: 12,
            prompt_tokens_details: { cached_tokens: null },
          },
        }),
      );
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  const upPort = (upstream.address() as { port: number }).port;

  const dir = makeTempDir("fruit-w1-proxy-");
  const proxyLogPath = path.join(dir, "llm_proxy.jsonl");
  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: `http://127.0.0.1:${upPort}/v1`,
    apiKeys: ["sk-up"],
    requireV1Auth: true,
    hosted: false,
  });
  const port = await proxy.start();
  try {
    proxy.registerWorker({
      workerId: "w-real",
      workerToken: "tok-real-worker",
      challengeCode: "ch-auth",
      challengeDir: dir,
      proxyLogPath,
      pass: 1,
      deadlineMs: Date.now() + 60_000,
      contextResetTokens: 200_000,
      onFlag: async () => ({ accepted: false }),
      onAsset: async () => ({ accepted: true }),
      getTeamSync: () => [],
      getFlagStatus: () => ({ collected: 0, total: 1, completed: false }),
    });

    // 1. Disallowed method / path rejected before touching upstream
    const getModels = await fetch(`http://127.0.0.1:${port}/v1/models`, {
      headers: { authorization: `Bearer ${proxy.getInternalLlmToken()}` },
    });
    assert.equal(getModels.status, 405);

    const badPath = await fetch(`http://127.0.0.1:${port}/v1/files`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${proxy.getInternalLlmToken()}`,
      },
      body: JSON.stringify({}),
    });
    assert.equal(badPath.status, 404);

    const queryPath = await fetch(`http://127.0.0.1:${port}/v1/chat/completions?foo=1`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${proxy.getInternalLlmToken()}`,
      },
      body: JSON.stringify({}),
    });
    assert.equal(queryPath.status, 400);

    // 2. Unauthorized caller rejected when requireV1Auth=true
    const unauth = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer local-proxy" },
      body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(unauth.status, 401);
    assert.equal(seen.length, 0);

    // 3. Registered workerToken overrides spoofed x-fruit-worker-id and NaN usage never poisons totals
    const authed = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer tok-real-worker",
        "x-fruit-worker-id": "spoofed-victim",
        "x-fruit-challenge-code": "spoofed-ch",
      },
      body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(authed.status, 200);
    assert.equal(seen.length, 1);

    const totals = proxy.getTotalUsage();
    assert.equal(Number.isFinite(totals.prompt), true);
    assert.equal(totals.prompt, 0);
    assert.equal(totals.completion, 12);

    const rows = fs.readFileSync(proxyLogPath, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].workerId, "w-real", "workerToken identity must override spoofed header");
  } finally {
    proxy.unregisterWorker("tok-real-worker");
    await proxy.stop();
    upstream.closeAllConnections?.();
    await new Promise<void>((r) => upstream.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave 2 TSecClient hardening: 409 closed container is never treated as duplicate flag, and closeWithRetry tolerates start_pending and address-cleared stopping", async () => {
  let listCalls = 0;
  let closeCalls = 0;
  const server = http.createServer((req, res) => {
    const url = req.url ?? "";
    if (url.startsWith("/openapi/v1/challenges/submit")) {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as { flag?: string };
        res.writeHead(409, { "Content-Type": "application/json" });
        if (body.flag === "flag{closed_case}") {
          res.end(JSON.stringify({ message: "container already closed" }));
        } else {
          res.end(JSON.stringify({ message: "flag already submitted" }));
        }
      });
      return;
    }
    if (url.startsWith("/openapi/v1/challenges/start")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ unique_code: "c-w2", container_id: "cid-1", container_addr: ["10.0.0.5:80"], container_status: "available" }));
      return;
    }
    if (url.startsWith("/openapi/v1/challenges/close")) {
      closeCalls += 1;
      res.writeHead(409, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "stop_pending" }));
      return;
    }
    if (url === "/openapi/v1/challenges") {
      listCalls += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      // 1st list: start_pending (retryable); 2nd list: running (issues close -> 409 stop_pending);
      // 3rd list: stopping with cleared container_addr (retryable); 4th list: stopped (confirmed!)
      const states = [
        { container_status: "start_pending", container_addr: ["10.0.0.5:80"] },
        { container_status: "running", container_addr: ["10.0.0.5:80"] },
        { container_status: "stopping", container_addr: [] },
        { container_status: "stopped", container_addr: [] },
      ];
      const st = states[Math.min(listCalls - 1, states.length - 1)];
      res.end(JSON.stringify([{ unique_code: "c-w2", name: "W2", flag_count: 1, container_id: "cid-1", ...st }]));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as { port: number }).port;
  try {
    const client = new TSecClient({
      baseUrl: `http://127.0.0.1:${port}`,
      token: "tok-w2",
      hosted: false,
      closeBackoffMs: [10, 10, 10, 10],
    });
    const closedRes = await client.submitFlag("c-w2", "flag{closed_case}");
    assert.equal(closedRes.correct, false, "409 'container already closed' MUST NOT be treated as accepted");
    assert.equal(closedRes.duplicate, false);
    assert.equal(closedRes.invalid_state, true);

    const dupRes = await client.submitFlag("c-w2", "flag{real_dup}");
    assert.equal(dupRes.correct, true);
    assert.equal(dupRes.duplicate, true);

    await client.startChallenge("c-w2");
    await client.closeWithRetry("c-w2");
    assert.equal(closeCalls, 1);
    assert.equal(listCalls, 4);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("LocalLlmProxy sticky masking uses stepped threshold (never locks at 1.15*W rolling every turn)", async () => {
  // 1. Unit checks across watermark scales
  assert.equal(computeNextMaskThreshold(0, 50_000), 50_000);
  assert.equal(computeNextMaskThreshold(60_179, 50_000), 100_179, "Uncompressed 60k at 50k watermark must freeze prefix for +40k");
  assert.equal(computeNextMaskThreshold(30_000, 50_000), 70_000, "Compressed 30k at 50k watermark must still freeze for +40k");
  assert.equal(computeNextMaskThreshold(126_000, 126_000), 189_000);
  assert.equal(computeNextMaskThreshold(460_000, 455_000), 580_000, "650k DeepSeek watermark caps step at 120k so 2nd mask happens before 650k reset");
  assert.equal(computeNextMaskThreshold(280_000, 455_000), 455_000, "Below effectiveWatermark waits until back at effectiveWatermark");
  assert.equal(computeNextMaskThreshold(1_200, 1_000), 2_200);
  assert.equal(computeNextMaskThreshold(0, 0), Number.POSITIVE_INFINITY);

  // 2. End-to-end proxy test reproducing the exact rolling-miss failure (prompt stays ~60k after 1st mask at W=50k)
  const dir = makeTempDir("fruit-sticky-step-");
  const seenMaskedCounts: number[] = [];
  const reportedPrompts = [60_850, 60_179, 60_171, 75_000, 99_500, 100_500, 82_000];
  let reqIdx = 0;

  const mockLlm = new MockLlmServer([], {
    onRoleRequest: (_role, messages) => {
      const maskedCount = messages.filter(
        (m) => m.role === "tool" && typeof m.content === "string" && m.content.startsWith("[masked-observation:"),
      ).length;
      seenMaskedCounts.push(maskedCount);
      const pTok = reportedPrompts[Math.min(reqIdx, reportedPrompts.length - 1)];
      reqIdx += 1;
      return { content: `ok-${reqIdx}`, promptTokens: pTok, cachedTokens: Math.round(pTok * 0.9), completionTokens: 20 };
    },
  });
  const llmUrl = await mockLlm.start();
  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: llmUrl,
    apiKeys: ["k1"],
    observationMaskWatermarkTokens: 50_000,
    hosted: false,
  });
  const port = await proxy.start();

  try {
    proxy.registerWorker({
      workerId: "w-sticky",
      workerToken: "tok-sticky",
      challengeCode: "ch-sticky",
      challengeDir: dir,
      proxyLogPath: path.join(dir, "proxy.jsonl"),
      deadlineMs: Date.now() + 60_000,
      contextResetTokens: 180_000,
      onFlag: async () => ({ accepted: false }),
      onAsset: async () => ({ accepted: true }),
      getTeamSync: () => [],
      getFlagStatus: () => ({ collected: 0, total: 1, completed: false }),
    });

    const msgs: Array<{ role: string; content: string }> = [
      { role: "system", content: "sys" },
      ...Array.from({ length: 10 }, (_, i) => ({
        role: "tool",
        content: `${"x".repeat(700)} #${i} archived at /tmp/step${i}.log`,
      })),
    ];

    const sendTurn = async (extraTools = 0) => {
      for (let k = 0; k < extraTools; k++) {
        msgs.push({ role: "tool", content: `${"y".repeat(700)} #extra${msgs.length} archived at /tmp/e${msgs.length}.log` });
      }
      const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-fruit-worker-id": "w-sticky", "x-fruit-role": "executor" },
        body: JSON.stringify({ model: "qwen", messages: msgs }),
      });
      assert.equal(r.status, 200);
      await r.json();
    };

    // Turn 1: currentCtx=0 -> unmasked (0); response reports 60,850
    await sendTurn(0);
    // Turn 2: currentCtx=60,850 >= 50,000 -> 1st mask fires (masks 2 of 10 tools); response reports 60,179 (lowers baseline to 60,179 -> next threshold 100,179)
    await sendTurn(0);
    // Turn 3..5: add new tool outputs each turn while prompt stays 60,171 -> 75,000 -> 99,500 (< 100,179):
    // cutIndex MUST stay strictly frozen at 2 masked tools (ZERO rolling cache bust!)
    await sendTurn(1);
    await sendTurn(1);
    await sendTurn(1);
    // Turn 6: response from Turn 5 reported 99,500 -> still < 100,179 -> still frozen at 2; response reports 100,500
    await sendTurn(1);
    // Turn 7: currentCtx=100,500 >= 100,179 -> 2nd stepped mask fires ONCE! (masks 6 of 14 tools)
    await sendTurn(0);

    assert.deepEqual(
      seenMaskedCounts,
      [0, 2, 2, 2, 2, 2, 6],
      "cutIndex must freeze completely between stepped watermarks instead of rolling every turn",
    );
  } finally {
    proxy.unregisterWorker("tok-sticky");
    await proxy.stop();
    await mockLlm.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LocalLlmProxy Lead Warm Conclude (role=conclude) freezes sticky masking cutIndex to preserve Prefix Cache", async () => {
  const dir = makeTempDir("fruit-lead-conclude-mask-");
  const seenMaskedCounts: number[] = [];
  let reqIdx = 0;

  const mockLlm = new MockLlmServer([], {
    onRoleRequest: (_role, messages) => {
      const maskedCount = messages.filter(
        (m) => m.role === "tool" && typeof m.content === "string" && m.content.startsWith("[masked-observation:"),
      ).length;
      seenMaskedCounts.push(maskedCount);
      reqIdx += 1;
      // Turn 1 reports 120k (well above 50k watermark), Turn 2 (conclude) should NOT advance cutIndex
      return { content: `ok-${reqIdx}`, promptTokens: 120_000, cachedTokens: 110_000, completionTokens: 20 };
    },
  });
  const llmUrl = await mockLlm.start();
  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: llmUrl,
    apiKeys: ["k1"],
    observationMaskWatermarkTokens: 50_000,
    hosted: false,
  });
  const port = await proxy.start();

  try {
    proxy.registerWorker({
      workerId: "s1-p1-lead",
      workerToken: "tok-lead-c",
      challengeCode: "ch-lead-c",
      challengeDir: dir,
      proxyLogPath: path.join(dir, "proxy.jsonl"),
      deadlineMs: Date.now() + 60_000,
      contextResetTokens: 180_000,
      onFlag: async () => ({ accepted: false }),
      onAsset: async () => ({ accepted: true }),
      getTeamSync: () => [],
      getFlagStatus: () => ({ collected: 0, total: 1, completed: false }),
    });

    const msgs: Array<{ role: string; content: string }> = [
      { role: "system", content: "sys" },
      ...Array.from({ length: 10 }, (_, i) => ({
        role: "tool",
        content: `${"z".repeat(700)} #${i} archived at /tmp/lead${i}.log`,
      })),
    ];

    // Turn 1 (executor): currentCtx=0 -> unmasked (0), response sets currentCtx=120_000
    const r1 = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-fruit-worker-id": "s1-p1-lead", "x-fruit-role": "executor" },
      body: JSON.stringify({ model: "qwen", messages: msgs }),
    });
    assert.equal(r1.status, 200);
    await r1.json();

    // Turn 2 (conclude on same Lead session): currentCtx=120_000 >= 50_000, MUST NOT advance cutIndex!
    msgs.push({ role: "user", content: "Summarize now" });
    const r2 = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-fruit-worker-id": "s1-p1-lead", "x-fruit-role": "conclude" },
      body: JSON.stringify({ model: "qwen", messages: msgs }),
    });
    assert.equal(r2.status, 200);
    await r2.json();

    assert.deepEqual(
      seenMaskedCounts,
      [0, 0],
      "Lead Warm Conclude must freeze cutIndex even when currentCtx exceeds mask watermark",
    );
  } finally {
    proxy.unregisterWorker("tok-lead-c");
    await proxy.stop();
    await mockLlm.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
