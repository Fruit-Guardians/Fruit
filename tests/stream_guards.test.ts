import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { LocalLlmProxy } from "../src/kernel/llm/llm_proxy.js";
import { checkProcessKillCommand } from "../src/kernel/security/process_isolation.js";
import { hasCrossRunIsolationViolation } from "../src/kernel/security/scope_policy.js";
import { transformNonStreamingCompletion } from "../src/kernel/llm/sse_bridge.js";
import { ChallengeStateStore } from "../src/kernel/state/state_store.js";
import {
  extractDeclaredToolSchemas,
  extractLeakedToolCalls,
  healToolCall,
  isAnnouncedNextStep,
  isFruitGuardAbortMessage,
  parseRelaxedJson,
  RunawayToolInputGuard,
  stitchSplitReasoningToolCall,
} from "../src/kernel/llm/stream_guards.js";
import { DoomLoopTracker } from "../src/pi-extensions/doom-loop-breaker.js";
import { extractFlagsFromText, isStructurallyValidFlag } from "../src/pi-extensions/flag-sniffer.js";
import { makeTempDir } from "./helpers.js";

const SAMPLE_TOOLS = [
  {
    type: "function",
    function: {
      name: "bash",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string" },
          timeout: { type: "integer" },
        },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          offset: { type: "integer" },
          limit: { type: "integer" },
        },
        required: ["path"],
      },
    },
  },
];

const TOOL_SCHEMAS = extractDeclaredToolSchemas({ tools: SAMPLE_TOOLS });

test("Leaked DSML, DeepSeek raw tokens, Qwen XML/JSON, and split reasoning->content tool calls recover strictly for declared tools", () => {
  // 1. DeepSeek V4 DSML with alias tool + stringified int + undeclared tool ignored
  const dsml = [
    "Checking target:",
    "<｜DSML｜ function_calls>",
    '<｜DSML｜ invoke name="shell">',
    '<｜DSML｜ parameter name="cmd" string="true">id && whoami</｜DSML｜ parameter>',
    '<｜DSML｜ parameter name="timeout" string="false">"30"</｜DSML｜ parameter>',
    "</｜DSML｜ invoke>",
    '<｜DSML｜ invoke name="undeclared_tool"><｜DSML｜ parameter name="x">1</｜DSML｜ parameter></｜DSML｜ invoke>',
    "</｜DSML｜ function_calls>",
  ].join("\n");
  const r1 = extractLeakedToolCalls("", dsml, TOOL_SCHEMAS);
  assert.equal(r1.calls.length, 1);
  assert.equal(r1.calls[0].name, "bash");
  assert.deepEqual(JSON.parse(r1.calls[0].arguments), { command: "id && whoami", timeout: 30 });

  // 2. DeepSeek V3/R1 raw special tokens
  const rawTok =
    '<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>bash\n```json\n{"command":"uname -a"}\n```<｜tool▁call▁end｜><｜tool▁calls▁end｜>';
  const r2 = extractLeakedToolCalls("", rawTok, TOOL_SCHEMAS);
  assert.equal(r2.calls.length, 1);
  assert.deepEqual(JSON.parse(r2.calls[0].arguments), { command: "uname -a" });

  // 3. Split <tool_call> opened in reasoning_content and closed in content
  const r3 = extractLeakedToolCalls(
    'Thinking...\n<tool_call>{"name": "read_file", "arguments": {"file_path": "/etc/hosts", ',
    '"start_line": "5",}}</tool_call>',
    TOOL_SCHEMAS,
  );
  assert.equal(r3.calls.length, 1);
  assert.equal(r3.calls[0].name, "read");
  assert.deepEqual(JSON.parse(r3.calls[0].arguments), { path: "/etc/hosts", offset: 5 });

  // 4. Plain prose mentioning XML-like tags without declared tools stays untouched
  const r4 = extractLeakedToolCalls("", "<tool_call>not a real call</tool_call>", TOOL_SCHEMAS);
  assert.equal(r4.calls.length, 0);
});

test("Schema-driven tool repair coerces aliases/types and rejects prototype-pollution payloads", () => {
  const healed = healToolCall("run_command", '{"cmd": "ls -la", "timeout_seconds": "45",}', TOOL_SCHEMAS);
  assert.equal(healed.name, "bash");
  assert.equal(healed.repaired, true);
  assert.deepEqual(JSON.parse(healed.arguments), { command: "ls -la", timeout: 45 });

  // Prototype-pollution payload MUST be rejected cleanly without mutating Object.prototype
  const protoRaw = '{"__proto__": {"fruitPolluted": true}, "command": "id"}';
  assert.equal(parseRelaxedJson(protoRaw).ok, false);
  const protoLeaked = extractLeakedToolCalls("", `<tool_call>{"name":"bash","arguments":${protoRaw}}</tool_call>`, TOOL_SCHEMAS);
  assert.equal(protoLeaked.calls.length, 0);
  assert.equal(({} as Record<string, unknown>).fruitPolluted, undefined);
});

test("Non-streaming JSON completion heals native tool calls and recovers leaked Qwen XML calls", () => {
  const noopUsage = () => null;

  // Native malformed tool call
  const nativePayload = Buffer.from(
    JSON.stringify({
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            tool_calls: [{ id: "tc1", type: "function", function: { name: "shell", arguments: '{"cmd":"id","timeout":"15",}' } }],
          },
        },
      ],
    }),
  );
  const t1 = transformNonStreamingCompletion(nativePayload, TOOL_SCHEMAS, noopUsage);
  const o1 = JSON.parse(t1.body.toString("utf-8")) as {
    choices: Array<{ message: { tool_calls: Array<{ function: { name: string; arguments: string } }> } }>;
  };
  assert.equal(o1.choices[0].message.tool_calls[0].function.name, "bash");
  assert.deepEqual(JSON.parse(o1.choices[0].message.tool_calls[0].function.arguments), { command: "id", timeout: 15 });

  // Leaked Qwen XML call inside plain content
  const leakedPayload = Buffer.from(
    JSON.stringify({
      choices: [
        {
          finish_reason: "stop",
          message: {
            role: "assistant",
            content: "<tool_call><function=read><parameter=file_path>/etc/passwd</parameter></function></tool_call>",
          },
        },
      ],
    }),
  );
  const t2 = transformNonStreamingCompletion(leakedPayload, TOOL_SCHEMAS, noopUsage);
  const o2 = JSON.parse(t2.body.toString("utf-8")) as {
    choices: Array<{ finish_reason: string; message: { tool_calls: Array<{ function: { name: string; arguments: string } }> } }>;
  };
  assert.equal(o2.choices[0].finish_reason, "tool_calls");
  assert.equal(o2.choices[0].message.tool_calls[0].function.name, "read");
  assert.deepEqual(JSON.parse(o2.choices[0].message.tool_calls[0].function.arguments), { path: "/etc/passwd" });
});

test("SSE bridge repairs chunked tool calls, recovers leaked calls, trips reasoning/runaway breakers, and fails over keepalive-only stalls", async () => {
  let mode: "heal_sse" | "qwen_sse" | "reasoning_loop" | "runaway_tool" | "keepalive_stall" = "heal_sse";

  const upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      if (mode === "heal_sse") {
        res.write(
          `data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "tc1", type: "function", function: { name: "shell", arguments: '{"cmd":"echo ok",' } }] }, finish_reason: null }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"timeout":"20",}' } }] }, finish_reason: null }] })}\n\n`,
        );
        res.write(`data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      } else if (mode === "qwen_sse") {
        res.write(
          `data: ${JSON.stringify({ id: "c2", choices: [{ index: 0, delta: { role: "assistant", content: "<tool_call><function=bash><parameter=command>uname -a</parameter></function></tool_call>" }, finish_reason: null }] })}\n\n`,
        );
        res.write(`data: ${JSON.stringify({ id: "c2", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      } else if (mode === "reasoning_loop") {
        const unit = "Wait let me reconsider the exact same step again and again without changing anything. ";
        let sent = 0;
        const iv = setInterval(() => {
          if (res.destroyed || res.writableEnded || sent >= 60) {
            clearInterval(iv);
            if (!res.writableEnded) res.end();
            return;
          }
          sent++;
          res.write(
            `data: ${JSON.stringify({ id: "c3", choices: [{ index: 0, delta: { reasoning_content: unit }, finish_reason: null }] })}\n\n`,
          );
        }, 5);
        iv.unref();
        res.on("close", () => clearInterval(iv));
      } else if (mode === "runaway_tool") {
        res.write(
          `data: ${JSON.stringify({ id: "c4", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "tc4", type: "function", function: { name: "bash", arguments: '{"command":"' } }] }, finish_reason: null }] })}\n\n`,
        );
        let sent = 0;
        const iv = setInterval(() => {
          if (res.destroyed || res.writableEnded || sent >= 80) {
            clearInterval(iv);
            if (!res.writableEnded) res.end();
            return;
          }
          sent++;
          res.write(
            `data: ${JSON.stringify({ id: "c4", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "time time time time " } }] }, finish_reason: null }] })}\n\n`,
          );
        }, 4);
        iv.unref();
        res.on("close", () => clearInterval(iv));
      } else {
        const iv = setInterval(() => {
          if (res.destroyed || res.writableEnded) {
            clearInterval(iv);
            return;
          }
          res.write(": keepalive\n\n");
        }, 40);
        iv.unref();
        res.on("close", () => clearInterval(iv));
      }
    });
  });

  const fallback = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ id: "fb1", choices: [{ index: 0, delta: { content: "fallback-alive" }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: "fb1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });

  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  await new Promise<void>((r) => fallback.listen(0, "127.0.0.1", () => r()));
  const upPort = (upstream.address() as { port: number }).port;
  const fbPort = (fallback.address() as { port: number }).port;

  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: `http://127.0.0.1:${upPort}/v1`,
    apiKeys: ["k1"],
    hosted: false,
    fallbackBaseUrl: `http://127.0.0.1:${fbPort}/v1`,
    fallbackApiKey: "fb-k",
    retryBackoffMs: [20],
    streamIdleTimeoutMs: 250,
    reasoningLoopOptions: { windowChars: 2048, needleChars: 40, minSpanChars: 400, minRepeats: 4, checkEveryChars: 80 },
    runawayToolInputOptions: { windowChars: 400, maxPeriodChars: 32, checkEveryChars: 60 },
  });
  const port = await proxy.start();

  const callProxySse = async () => {
    const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", stream: true, tools: SAMPLE_TOOLS, messages: [{ role: "user", content: "go" }] }),
    });
    return { status: r.status, text: await r.text() };
  };

  try {
    mode = "heal_sse";
    const r1 = await callProxySse();
    const tcFrames = r1.text
      .split("\n")
      .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
      .map((l) => JSON.parse(l.slice(6)) as { choices?: Array<{ delta?: { tool_calls?: Array<{ function?: { name?: string; arguments?: string } }> } }> })
      .flatMap((c) => c.choices?.[0]?.delta?.tool_calls ?? []);
    assert.equal(tcFrames.length, 1);
    assert.equal(tcFrames[0].function?.name, "bash");
    assert.deepEqual(JSON.parse(tcFrames[0].function?.arguments ?? "{}"), { command: "echo ok", timeout: 20 });

    mode = "qwen_sse";
    const r2 = await callProxySse();
    assert.match(r2.text, /"name":"bash"/);
    assert.match(r2.text, /"finish_reason":"tool_calls"/);

    mode = "reasoning_loop";
    const r3 = await callProxySse();
    assert.match(r3.text, /\[Fruit Guard: reasoning loop detected/);
    assert.match(r3.text, /\[DONE\]/);

    mode = "runaway_tool";
    const r4 = await callProxySse();
    assert.match(r4.text, /\[Fruit Guard: runaway bash call arguments degenerated/);
    assert.doesNotMatch(r4.text, /"tool_calls"/);

    mode = "keepalive_stall";
    const r5 = await callProxySse();
    assert.equal(r5.status, 200);
    assert.match(r5.text, /fallback-alive/);
  } finally {
    await proxy.stop();
    upstream.closeAllConnections?.();
    fallback.closeAllConnections?.();
    await new Promise<void>((r) => upstream.close(() => r()));
    await new Promise<void>((r) => fallback.close(() => r()));
  }
});

test("isAnnouncedNextStep distinguishes real action announcements from questions, conditionals, and sign-offs", () => {
  assert.equal(isAnnouncedNextStep("Let me check the login endpoint now:"), true);
  assert.equal(isAnnouncedNextStep("接下来我来测试一下管理后台接口。"), true);
  assert.equal(isAnnouncedNextStep("OK, let me run curl against /admin."), true);
  assert.equal(isAnnouncedNextStep("Should I check the logs?"), false);
  assert.equal(isAnnouncedNextStep("如果你需要的话，我来改配置。"), false);
  assert.equal(isAnnouncedNextStep("All leads exhausted, nothing left to try."), false);
  assert.equal(isAnnouncedNextStep("先到这。"), false);
  assert.equal(isAnnouncedNextStep(""), false);
});

test("Wave 3 Stream Guards & SSE Bridge: role-only pre-first-byte failover, split-stitch guard, empty JSON repair, and mid-stream drop safety", async () => {
  const schemas = extractDeclaredToolSchemas({ tools: SAMPLE_TOOLS });

  // 1. parseRelaxedJson("") marks repaired=true so empty args normalize to "{}"
  const emptyParsed = parseRelaxedJson("");
  assert.equal(emptyParsed.ok, true);
  if (emptyParsed.ok) {
    assert.equal(emptyParsed.repaired, true);
    assert.deepEqual(emptyParsed.value, {});
  }
  const healedEmpty = healToolCall("bash", "", schemas);
  assert.equal(healedEmpty.arguments, "{}");
  assert.equal(healedEmpty.repaired, true);

  // 2. stitchSplitReasoningToolCall must NOT stitch when content starts with a fresh complete <tool_call>...</tool_call>
  const noStitch = stitchSplitReasoningToolCall(
    "thinking <tool_call> abandoned",
    "<tool_call>{\"name\":\"bash\",\"arguments\":{\"command\":\"id\"}}</tool_call>",
  );
  assert.equal(noStitch.stitched, false);

  // 3. SSE bridge: opening role-only delta MUST NOT lock writeHead before real payload (allows failover),
  //    and mid-stream drop MUST NOT flush half-buffered tool_calls!
  let mode: "role_stall" | "mid_drop" = "role_stall";
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (mode === "role_stall") {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] })}\n\n`);
      // Stall without any real tokens -> must fail over to fallback
      return;
    }
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "starting..." }, finish_reason: null }] })}\n\n`);
    res.write(
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "tc_drop", function: { name: "bash", arguments: '{"command":"rm -rf /tmp/par' } }] }, finish_reason: null }],
      })}\n\n`,
    );
    // Abrupt socket destruction mid-tool-call
    res.socket?.destroy();
  });
  const fallback = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "role-failover-ok" }, finish_reason: "stop" }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  await new Promise<void>((r) => fallback.listen(0, "127.0.0.1", () => r()));
  const upPort = (upstream.address() as { port: number }).port;
  const fbPort = (fallback.address() as { port: number }).port;

  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: `http://127.0.0.1:${upPort}/v1`,
    apiKeys: ["k1"],
    fallbackBaseUrl: `http://127.0.0.1:${fbPort}/v1`,
    fallbackApiKey: "k-fb",
    streamIdleTimeoutMs: 180,
    retryBackoffMs: [10],
    hosted: false,
  });
  const proxyPort = await proxy.start();
  try {
    mode = "role_stall";
    const r1 = await fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-fruit-worker-id": "w1", "x-fruit-role": "executor" },
      body: JSON.stringify({ model: "m1", stream: true, tools: SAMPLE_TOOLS, messages: [{ role: "user", content: "hi" }] }),
    });
    const t1 = await r1.text();
    assert.equal(r1.status, 200);
    assert.match(t1, /role-failover-ok/, "Opening role-only delta must stay in pre-first-byte failover window");

    mode = "mid_drop";
    const r2 = await fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-fruit-worker-id": "w1", "x-fruit-role": "executor" },
      body: JSON.stringify({ model: "m1", stream: true, tools: SAMPLE_TOOLS, messages: [{ role: "user", content: "hi" }] }),
    });
    const t2 = await r2.text();
    assert.doesNotMatch(t2, /tc_drop/, "Abrupt mid-stream disconnect must NEVER flush partial tool_calls");
  } finally {
    await proxy.stop();
    upstream.closeAllConnections?.();
    fallback.closeAllConnections?.();
    await new Promise<void>((r) => upstream.close(() => r()));
    await new Promise<void>((r) => fallback.close(() => r()));
  }
});

test("Batch 3 hardening: stream_guards, UTF-8 flags, LFI /proc pipes, kill guard literals, DoomLoopTracker reset, and snapshot finding/blocking separation", () => {
  const schemas = extractDeclaredToolSchemas({ tools: SAMPLE_TOOLS });

  // 1. isAnnouncedNextStep: zero false positives on waiting phrases, markdown bold headings, and IPv6
  assert.equal(isAnnouncedNextStep("正在等待 w1/w2 返回扫描与反编译结果。"), false);
  assert.equal(isAnnouncedNextStep("稍等队友完成探测。"), false);
  assert.equal(isAnnouncedNextStep("I'll review w1's findings once it finishes."), false);
  assert.equal(isAnnouncedNextStep("**Unresolved / Next:**"), false);
  assert.equal(isAnnouncedNextStep("Nothing left to test:"), false);
  assert.equal(isAnnouncedNextStep("Bound address ::"), false);

  // 2. isFruitGuardAbortMessage: anchored to end, never fires on prose quoting a teammate's guard report
  assert.equal(isFruitGuardAbortMessage("Teammate w1 hit [Fruit Guard: reasoning_loop] earlier; I will now pivot cleanly."), false);
  assert.equal(isFruitGuardAbortMessage("partial text\n\n[Fruit Guard: reasoning_loop — aborted]"), true);

  // 3. extractLeakedToolCalls: ignores <tool_call> quoted inside markdown fenced code blocks
  const quoted = 'Audit note:\n```xml\n<tool_call>{"name":"bash","arguments":{"command":"id"}}</tool_call>\n```\nDone.';
  assert.equal(extractLeakedToolCalls(quoted, "", schemas).calls.length, 0);

  // 4. RunawayToolInputGuard: allows 20KB base64 zero-page / NOP-sled exploit payloads without false abort
  const guard = new RunawayToolInputGuard();
  const b64Zeros = `{"command":"echo ${"A".repeat(20_000)} | base64 -d > x.bin"}`;
  assert.equal(guard.push(0, b64Zeros), null, "20KB base64 zero-page payload must not falsely trip RunawayToolInputGuard");
  const nopSled = `{"command":"python3 -c 'b=b\\\"${"\\\\x90".repeat(4_000)}\\\"'"}`;
  assert.equal(guard.push(1, nopSled), null, "4000-byte NOP sled must not falsely trip RunawayToolInputGuard");

  // 5. flag-sniffer: UTF-8, spaces, Windows path backslashes, and substring .../xxxx flags work cleanly while rejecting \x12 & U+FFFD
  assert.equal(isStructurallyValidFlag("cratectf{får_jag_flaggan}"), true);
  assert.equal(isStructurallyValidFlag("flag{hello world}"), true);
  assert.equal(isStructurallyValidFlag("flag{C:\\Windows\\flag}"), true);
  assert.equal(isStructurallyValidFlag("flag{bad\\x12escape}"), false);
  assert.equal(isStructurallyValidFlag("flag{bad_\uFFFD}"), false);
  assert.ok(extractFlagsFromText("Got flag{wait_for_it...} and flag{haxxxxor}").includes("flag{wait_for_it...}"));
  assert.ok(extractFlagsFromText("Got flag{wait_for_it...} and flag{haxxxxor}").includes("flag{haxxxxor}"));
  assert.equal(extractFlagsFromText("placeholder flag{xxxx} and flag{...}").length, 0);

  // 6. CrossRun LFI /proc pipe + -F file= + PID enumeration allowed while local cat /proc still blocked
  const tmpRun = makeTempDir("fruit-b3-scope-");
  const chDir = path.join(tmpRun, "ch1");
  const wDir = path.join(chDir, "workers", "w1");
  fs.mkdirSync(wDir, { recursive: true });
  try {
    assert.equal(
      hasCrossRunIsolationViolation("curl -s -X POST http://10.0.1.5/read -d 'p=/proc/self/environ' | tr '\\0' '\\n'", chDir, wDir, tmpRun),
      false,
    );
    assert.equal(
      hasCrossRunIsolationViolation("curl -s http://10.0.1.5/upload -F file=/proc/self/environ", chDir, wDir, tmpRun),
      false,
    );
    assert.equal(
      hasCrossRunIsolationViolation("curl -s -X POST http://10.0.1.5/lfi -d 'p=/proc/7/cmdline'", chDir, wDir, tmpRun),
      false,
    );
    assert.equal(hasCrossRunIsolationViolation("cat /proc/self/environ", chDir, wDir, tmpRun), true);
  } finally {
    fs.rmSync(tmpRun, { recursive: true, force: true });
  }

  // 7. checkProcessKillCommand: allows grep pkill, heredoc Kill switch, SQL KILL 123; still blocks real pkill / kill 1
  assert.equal(checkProcessKillCommand('grep -rn "pkill" ../../ro/', { namespaceIsolated: false }).forbidden, false);
  assert.equal(
    checkProcessKillCommand("cat <<'EOF' > note.md\nKill switch lacks auth\nEOF", { namespaceIsolated: false }).forbidden,
    false,
  );
  assert.equal(checkProcessKillCommand('mysql -e "KILL 123"', { namespaceIsolated: false }).forbidden, false);
  assert.equal(checkProcessKillCommand("pkill -9 python3", { namespaceIsolated: false }).forbidden, true);
  assert.equal(checkProcessKillCommand("kill -9 1", { namespaceIsolated: false }).forbidden, true);

  // 8. DoomLoopTracker: interleaved productive read calls reset exact-repeat streak
  const doom = new DoomLoopTracker(4, 2);
  for (let i = 0; i < 6; i++) {
    doom.recordToolCall("bash", "curl -s http://target/health");
    doom.recordToolResult("ok");
    doom.recordToolCall("read", `../../ro/file_${i}.py`);
    doom.recordToolResult(`code ${i}`);
    assert.equal(doom.onTurnEnd().action, "none");
  }

  // 9. snapshot_renderer: verified Mission finding MUST render under Findings & Vulns and NEVER under Blocking Anomalies
  const tmpSnap = makeTempDir("fruit-b3-snap-");
  try {
    const store = new ChallengeStateStore(tmpSnap, {
      unique_code: "m-snap",
      name: "Snap",
      description: "Test",
      flag_count: 0,
      correct_flag_count: 0,
      is_completed: false,
    });
    store.recordValidatedNode({
      type: "finding",
      title: "Confirmed SQLi in /login",
      detail: "SQL error reproduced",
      status: "confirmed",
      confidence: "reproduced",
      evidence_artifact: "HTTP/1.1 500 SQL syntax error near 'OR 1=1'",
      author: "lead",
    });
    const snap = store.renderCompactSnapshot(4000);
    assert.match(snap, /## Findings & Vulns[\s\S]*Confirmed SQLi in \/login/);
    assert.doesNotMatch(snap, /## Blocking Anomalies/);
  } finally {
    fs.rmSync(tmpSnap, { recursive: true, force: true });
  }
});
