import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import type { AddressInfo } from "node:net";
import { LocalLlmProxy } from "../src/kernel/llm/llm_proxy.js";
import { PiRpcWorker } from "../src/kernel/runtime/pi_runner.js";
import {
  executePtyAction,
  killPtyServer,
  killSharedPtyServer,
  sharedTmuxSocketName,
  tmuxSocketName,
} from "../src/kernel/runtime/pty_tool.js";
import { ChallengeStateStore } from "../src/kernel/state/state_store.js";
import { TSecClient } from "../src/arenas/tsecbench.js";
import { isSensitiveEnvKey, stripSensitiveEnv } from "../src/kernel/core/utils.js";
import { DoomLoopTracker } from "../src/pi-extensions/doom-loop-breaker.js";
import envAndScopeGuard from "../src/pi-extensions/env-and-scope-guard.js";
import flagSniffer, {
  extractFlagsFromText,
  extractHttpObservations,
  isStructurallyValidFlag,
  rankFlagCandidates,
} from "../src/pi-extensions/flag-sniffer.js";
import { splitTrustedL0Footer } from "../src/pi-extensions/common.js";
import outputAndPacing, { buildEnvHintForToolError, shapeToolOutput } from "../src/pi-extensions/output-and-pacing.js";
import { makeTempDir } from "./helpers.js";
import { MockLlmServer, MockTSecServer } from "./mock-arena/server.js";

test("stripSensitiveEnv strips all benchmark, provider, fallback, sniper, and worker credentials while keeping safe vars", () => {
  const dirty: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin",
    HOME: "/home/fruit",
    FRUIT_PROFILE: "balanced",
    BENCHMARK_TOKEN: "bench-secret",
    DEEPSEEK_API_KEY: "sk-1",
    DEEPSEEK_API_KEY_2: "sk-2",
    OPENAI_API_KEY: "sk-oa",
    ANTHROPIC_API_KEY: "sk-ant",
    ANTHROPIC_AUTH_TOKEN: "tok-ant",
    FRUIT_PLANNER_API_KEY: "sk-plan",
    FRUIT_FALLBACK_API_KEY: "sk-fb",
    FRUIT_SNIPER_API_KEY: "sk-snip",
    FRUIT_CUSTOM_VENDOR_API_KEY: "sk-custom",
    FRUIT_WORKER_TOKEN: "wtok",
    FRUIT_WORKER_CONFIG: "/tmp/cfg.json",
  };
  const clean = stripSensitiveEnv(dirty);
  assert.equal(clean.PATH, "/usr/bin:/bin");
  assert.equal(clean.HOME, "/home/fruit");
  assert.equal(clean.FRUIT_PROFILE, "balanced");
  for (const key of Object.keys(dirty)) {
    if (isSensitiveEnvKey(key)) {
      assert.equal(clean[key], undefined, `Sensitive env key ${key} MUST be stripped`);
    }
  }
});

test("pty_tool preserves >150-char unwrapped lines (-x 220 -J) and persists shared sessions across worker teardown", async () => {
  const dir = makeTempDir("fruit-pty-");
  const code = "pty-e2e-99";
  const workerSock = tmuxSocketName(code, "w1");
  const sharedSock = sharedTmuxSocketName(code);
  try {
    const longToken = `LONG_${"A".repeat(160)}_END`;
    await executePtyAction(workerSock, dir, { action: "open", session: "s1", cmd: "/bin/sh", wait_ms: 200 });
    const out = await executePtyAction(workerSock, dir, {
      action: "send",
      session: "s1",
      input: `echo ${longToken}`,
      wait_ms: 300,
    });
    assert.ok(out.includes(longToken), "Unwrapped 170-char token must survive tmux capture");

    await executePtyAction(sharedSock, dir, {
      action: "open",
      session: "tunnel1",
      scope: "shared",
      cmd: "/bin/sh",
      wait_ms: 150,
    });
    await executePtyAction(sharedSock, dir, {
      action: "send",
      session: "tunnel1",
      scope: "shared",
      input: "echo SHARED_TUNNEL_ALIVE_42",
      wait_ms: 200,
    });

    // Worker teardown MUST NOT kill shared PTY session
    killPtyServer(code, "w1");
    const listed = await executePtyAction(sharedSock, dir, { action: "list", scope: "shared" });
    assert.match(listed, /tunnel1/);

    // Short-lived command exits immediately: remain-on-exit MUST preserve final output & exit code for read/send
    const openDead = await executePtyAction(workerSock, dir, {
      action: "open",
      session: "short1",
      cmd: "echo SHORT_CMD_OUTPUT_99; exit 7",
      wait_ms: 250,
    });
    assert.match(openDead, /SHORT_CMD_OUTPUT_99/);
    assert.match(openDead, /exited with code 7/);

    const readDead = await executePtyAction(workerSock, dir, {
      action: "read",
      session: "short1",
      lines: 30,
    });
    assert.match(readDead, /SHORT_CMD_OUTPUT_99/);
    assert.match(readDead, /exited with code 7/);

    const sendDead = await executePtyAction(workerSock, dir, {
      action: "send",
      session: "short1",
      input: "echo should_not_crash",
    });
    assert.match(sendDead, /session already exited \(code 7\)/);

    // Wave 1 hardening: exact target matching (=sess) prevents closing "ssh" from killing "ssh1",
    // and send-keys handles leading dashes ("-1", "--help") and standalone ";" safely without option injection.
    await executePtyAction(workerSock, dir, { action: "open", session: "ssh1", cmd: "/bin/sh", wait_ms: 150 });
    await executePtyAction(workerSock, dir, { action: "open", session: "ssh", cmd: "/bin/sh", wait_ms: 150 });
    await executePtyAction(workerSock, dir, { action: "close", session: "ssh" });
    const afterCloseList = await executePtyAction(workerSock, dir, { action: "list" });
    assert.match(afterCloseList, /\bssh1\b/, "Closing 'ssh' MUST NOT kill prefix-matched 'ssh1'");

    await executePtyAction(workerSock, dir, {
      action: "send",
      session: "ssh1",
      input: "printf 'D1:%s\\n' '-1'",
      wait_ms: 150,
    });
    const dashOut = await executePtyAction(workerSock, dir, {
      action: "send",
      session: "ssh1",
      input: "-1",
      wait_ms: 150,
    });
    assert.match(dashOut, /D1:-1/);
    const semiOut = await executePtyAction(workerSock, dir, {
      action: "send",
      session: "ssh1",
      input: ";",
      wait_ms: 150,
    });
    assert.match(semiOut, /\[pty send:ssh1\]/);
    assert.match(sendDead, /SHORT_CMD_OUTPUT_99/);

    // Non-existent session returns friendly notice instead of raw tmux crash
    const readMissing = await executePtyAction(workerSock, dir, { action: "read", session: "never_opened" });
    assert.match(readMissing, /session not found/);
    const readOut = await executePtyAction(sharedSock, dir, {
      action: "read",
      session: "tunnel1",
      scope: "shared",
    });
    assert.match(readOut, /SHARED_TUNNEL_ALIVE_42/);
  } finally {
    killPtyServer(code, "w1");
    killSharedPtyServer(code);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("flag-sniffer extracts plaintext/B64/Hex flags, rejects placeholders, detects milestones and HTTP observations", () => {
  const b64 = Buffer.from("flag{e2e_b64_ok_99}").toString("base64");
  const hex = Buffer.from("flag{hex_flag_777}").toString("hex");
  const dasB64 = Buffer.from("dasctf{0123_b64_prefixed}").toString("base64");
  const dasHex = Buffer.from("dasctf{hex_prefixed_88}").toString("hex");
  const sample = [
    "placeholder: flag{xxxx} flag{....}",
    "real: flag{plain_1234}",
    "prefixed: cratectf{i_use_arch_btw} CTF2{5bbbd7dc-5385-46e3} bctf2026{hello_utf8_åäö}",
    `b64=${b64} hex=${hex} dasb64=${dasB64} dashex=${dasHex}`,
  ].join(" ");
  const flags = extractFlagsFromText(sample);
  assert.ok(flags.includes("flag{plain_1234}"));
  assert.ok(flags.includes("flag{e2e_b64_ok_99}"));
  assert.ok(flags.includes("flag{hex_flag_777}"));
  assert.ok(flags.includes("cratectf{i_use_arch_btw}"), "Must capture full compound prefix cratectf{...}");
  assert.equal(flags.includes("ctf{i_use_arch_btw}"), false, "MUST NOT truncate compound prefix cratectf{...} into ctf{...}");
  assert.ok(flags.includes("CTF2{5bbbd7dc-5385-46e3}"), "Must capture digit-suffixed prefix CTF2{...}");
  assert.ok(flags.includes("bctf2026{hello_utf8_åäö}"), "Must capture year-suffixed prefix & UTF-8 body");
  assert.ok(flags.includes("dasctf{0123_b64_prefixed}"), "Base64 sniff must preserve full prefix without slicing mid-token");
  assert.equal(flags.includes("ctf{0123_b64_prefixed}"), false, "Base64 sniff MUST NOT emit truncated ctf{...}");
  assert.ok(flags.includes("dasctf{hex_prefixed_88}"), "Hex sniff must preserve full prefix without slicing mid-token");
  assert.equal(flags.includes("ctf{hex_prefixed_88}"), false, "Hex sniff MUST NOT emit truncated ctf{...}");
  assert.equal(flags.includes("flag{xxxx}"), false);
  assert.equal(flags.includes("flag{....}"), false);
  // Python repr / JSON / shell 的各类转义噪点与非 ASCII 乱码都不得成为候选（不只过滤 \xNN）
  const noisy = [
    `PT1: b'flag{real_ok_1111}'`,
    `PT16: b'flag{real\\xca\\xe2\\x0b\\xde..._ok}'`,
    `u: flag{real\\u1234bad}`,
    `oct: flag{real\\377bad}`,
    `nl: flag{real\\nbad}`,
    `slash: flag{real\\\\bad}`,
    `nested: flag{real{nested}}`,
    `mojibake: flag{real_bad_\uFFFD}`,
    `identifier: notflag{real_bad_1234}`,
    `escaped_prefix: \\flag{real_bad_5678}`,
    `quoted: flag{"quoted_key_1234"}`,
    `squote: flag{'quoted_key_1234'}`,
    `space: flag{with space 1234}`,
    `valid: flag{foo-bar_baz.1:2/3}`,
  ].join("\n");
  const noisyFlags = extractFlagsFromText(noisy);
  assert.ok(noisyFlags.includes("flag{real_ok_1111}"));
  assert.ok(noisyFlags.includes("flag{foo-bar_baz.1:2/3}"));
  assert.equal(noisyFlags.some((f) => f.includes("\\") || f.includes("\uFFFD") || f.includes("{real_bad")), false);
  assert.equal(noisyFlags.some((f) => f.includes("nested") || f.includes("quoted") || f.includes("space")), false);
  // Base64 解出的转义噪点同样不得漏网
  const encodedNoise = Buffer.from("flag{encoded\\xca\\xe2bad}").toString("base64");
  assert.deepEqual(extractFlagsFromText(`b64=${encodedNoise}`), []);

  // 自定义模式支持非 flag 前缀（含下划线/数字）与引号字符，不受默认 WIDE 负向后瞻误伤
  assert.deepEqual(extractFlagsFromText("x flag{'quoted_key'} y", "flag\\{[^}]+\\}"), ["flag{'quoted_key'}"]);
  assert.deepEqual(extractFlagsFromText("hello bctf_2026{a1b2c3d4} end", "bctf_2026\\{[A-Za-z0-9_]+\\}"), [
    "bctf_2026{a1b2c3d4}",
  ]);
  assert.deepEqual(extractFlagsFromText("bctf{a1b2c3d4}", "bctf\\{[A-Za-z0-9_]+\\}"), ["bctf{a1b2c3d4}"]);

  // 高熵/Hex/UUID 候选排前，语法占位符与短英文排后；不做语义词表判定
  const ranked = rankFlagCandidates([
    "flag{xxxxxxxxxxxxxxxx}",
    "flag{....}",
    "flag{8c2a5f7d3e9b1046a5d8c7f2e3b0a196}",
    "flag{real_one_ok}",
  ]);
  assert.equal(ranked[0], "flag{8c2a5f7d3e9b1046a5d8c7f2e3b0a196}");
  assert.ok(ranked.indexOf("flag{real_one_ok}") < ranked.indexOf("flag{xxxxxxxxxxxxxxxx}"));
  assert.ok(ranked.indexOf("flag{real_one_ok}") < ranked.indexOf("flag{....}"));

  // 显式提交只做结构校验：语义上“像假 Flag”的字符串也必须放行给平台裁决
  assert.equal(isStructurallyValidFlag("flag{not_the_real_looking_but_valid_9999}"), true);
  assert.equal(isStructurallyValidFlag("flag{synthetic_decoy_like_1234}"), true);
  assert.equal(isStructurallyValidFlag("flag{unclosed_format"), false);
  assert.equal(isStructurallyValidFlag("flag{bad\\x12escape}"), false);
  assert.equal(isStructurallyValidFlag("flag{non_ascii_\uFFFD}"), false);

  const obs = extractHttpObservations(
    `curl -s -i -X POST http://10.0.0.5:8080/api/login?next=/admin -d "u=admin'--"`,
    "HTTP/1.1 403 Forbidden\r\nContent-Length: 19\r\n\r\nBlocked by firewall",
  );
  assert.equal(obs.length, 1);
  assert.equal(obs[0].method, "POST");
  assert.equal(obs[0].status, 403);
  assert.equal(obs[0].vulnClass, "sqli");
});

test("flag-sniffer stops passive submission after platform reports all flags completed", async () => {
  const dir = makeTempDir("fruit-sniffer-complete-");
  const requests: string[] = [];
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.url === "/internal/flag") {
        const { flag } = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as { flag: string };
        requests.push(flag);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ accepted: true, completed: true, duplicate: false, previouslyRejected: false }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  const { promise: listening, resolve: onListen } = Promise.withResolvers<void>();
  srv.listen(0, "127.0.0.1", () => onListen());
  await listening;
  const port = (srv.address() as AddressInfo).port;
  const cfgPath = path.join(dir, "worker.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      workerId: "w1",
      workerToken: "tok",
      proxyPort: port,
      challengeCode: "demo-01",
      challengeDir: dir,
      workerDir: dir,
      roDir: dir,
      artifactsDir: dir,
      allowedTargets: [],
      forbiddenHosts: [],
      maxNoProgressTurns: 8,
      isSubagent: false,
    }),
  );
  const prevCfgEnv = process.env.FRUIT_WORKER_CONFIG;
  process.env.FRUIT_WORKER_CONFIG = cfgPath;
  try {
    let toolResultHandler: ((event: unknown) => Promise<unknown>) | undefined;
    flagSniffer({
      registerTool() {},
      on(name: string, handler: (event: unknown) => Promise<unknown>) {
        if (name === "tool_result") toolResultHandler = handler;
      },
    } as never);
    assert.ok(toolResultHandler);
    await toolResultHandler({
      toolName: "bash",
      toolCallId: "call-1",
      content: [
        {
          type: "text",
          text: "flag{xxxxxxxxxxxx} flag{real_one_ok} flag{second_one_ok}",
        },
      ],
    });
    assert.equal(requests.length, 1);
    assert.ok(!requests.includes("flag{xxxxxxxxxxxx}"));
    assert.ok(requests.includes("flag{real_one_ok}"));
  } finally {
    if (prevCfgEnv === undefined) delete process.env.FRUIT_WORKER_CONFIG;
    else process.env.FRUIT_WORKER_CONFIG = prevCfgEnv;
    const { promise: closed, resolve: onClose } = Promise.withResolvers<void>();
    srv.close(() => onClose());
    await closed;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("flag-sniffer provenance ignores echoed inputs, explicit submit is never decoy-blocked, and rejected passive guesses pause with candidate echo", async () => {
  const dir = makeTempDir("fruit-sniffer-invariants-");
  const requests: string[] = [];
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.url === "/internal/flag") {
        const { flag } = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as { flag: string };
        requests.push(flag);
        const accepted = !flag.startsWith("flag{passive_reject");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ accepted, duplicate: false, previouslyRejected: false }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  const { promise: listening, resolve: onListen } = Promise.withResolvers<void>();
  srv.listen(0, "127.0.0.1", () => onListen());
  await listening;
  const port = (srv.address() as AddressInfo).port;
  const cfgPath = path.join(dir, "worker.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      workerId: "w1",
      workerToken: "tok",
      proxyPort: port,
      challengeCode: "demo-01",
      challengeDir: dir,
      workerDir: dir,
      roDir: dir,
      artifactsDir: dir,
      allowedTargets: [],
      forbiddenHosts: [],
      maxNoProgressTurns: 8,
      isSubagent: false,
    }),
  );
  const prevCfgEnv = process.env.FRUIT_WORKER_CONFIG;
  process.env.FRUIT_WORKER_CONFIG = cfgPath;
  try {
    let toolCallHandler: ((event: unknown) => unknown) | undefined;
    let toolResultHandler: ((event: unknown) => Promise<unknown>) | undefined;
    let submitTool:
      | { execute: (id: string, params: Record<string, unknown>) => Promise<{ details?: { accepted?: boolean } }> }
      | undefined;
    flagSniffer({
      registerTool(tool: unknown) {
        submitTool = tool as typeof submitTool;
      },
      on(name: string, handler: (event: unknown) => unknown) {
        if (name === "tool_call") toolCallHandler = handler as typeof toolCallHandler;
        if (name === "tool_result") toolResultHandler = handler as typeof toolResultHandler;
      },
    } as never);
    assert.ok(toolCallHandler && toolResultHandler && submitTool);

    // 1) Bash command / written script literals are self-echoes; only target stdout is auto-submitted.
    toolCallHandler({
      type: "tool_call",
      toolName: "bash",
      toolCallId: "c1",
      input: { command: "echo flag{echoed_from_cmd_1234}" },
    });
    await toolResultHandler({
      toolName: "bash",
      toolCallId: "c1",
      content: [{ type: "text", text: "flag{echoed_from_cmd_1234} flag{from_target_stdout_5678}" }],
    });
    assert.deepEqual(requests, ["flag{from_target_stdout_5678}"]);

    toolCallHandler({
      type: "tool_call",
      toolName: "write",
      toolCallId: "w1",
      input: { path: "solve.py", content: 'print("flag{script_echo_5678}")' },
    });
    toolCallHandler({
      type: "tool_call",
      toolName: "bash",
      toolCallId: "c2",
      input: { command: "python solve.py" },
    });
    await toolResultHandler({
      toolName: "bash",
      toolCallId: "c2",
      content: [{ type: "text", text: "flag{script_echo_5678} flag{from_target_stdout_5678}" }],
    });
    assert.equal(requests.includes("flag{echoed_from_cmd_1234}"), false);
    assert.equal(requests.includes("flag{script_echo_5678}"), false);

    // 2) Explicit submit must never be blocked locally by semantics that merely look decoy-ish.
    const explicit = await submitTool.execute("sf1", { flag: "flag{not_the_real_looking_but_valid_9999}" });
    assert.equal(explicit.details?.accepted, true);
    assert.ok(requests.includes("flag{not_the_real_looking_but_valid_9999}"));

    // 3) Two rejected passive guesses open the circuit; later candidate is echoed, never auto-submitted.
    await toolResultHandler({
      toolName: "bash",
      toolCallId: "b1",
      content: [{ type: "text", text: "flag{passive_reject_one_1234}" }],
    });
    await toolResultHandler({
      toolName: "bash",
      toolCallId: "b2",
      content: [{ type: "text", text: "flag{passive_reject_two_5678}" }],
    });
    const pausedResult = (await toolResultHandler({
      toolName: "bash",
      toolCallId: "b3",
      content: [{ type: "text", text: "flag{manual_check_candidate_1234}" }],
    })) as { content?: Array<{ text?: string }> };
    const pausedText = pausedResult.content?.[0]?.text ?? "";
    assert.match(pausedText, /Passive auto-submit is paused/);
    assert.match(pausedText, /flag\{manual_check_candidate_1234\}/);
    assert.equal(requests.includes("flag{manual_check_candidate_1234}"), false);
  } finally {
    if (prevCfgEnv === undefined) delete process.env.FRUIT_WORKER_CONFIG;
    else process.env.FRUIT_WORKER_CONFIG = prevCfgEnv;
    const { promise: closed, resolve: onClose } = Promise.withResolvers<void>();
    srv.close(() => onClose());
    await closed;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("output-and-pacing preserves raw HTML without skeleton rewriting, strips ANSI spam, and truncates >32KB cleanly", () => {
  const norm = shapeToolOutput("bash", "\x1b[32mStarting\x1b[0m\n10%\r50%\r100% done\n", null);
  assert.equal(norm.shaped, true);
  assert.equal(norm.text.includes("\x1b["), false);
  assert.match(norm.text, /100% done/);
  assert.equal(norm.text.includes("10%"), false);

  const bigStyle = `<style>${".a{color:red;}\n".repeat(2200)}</style>`;
  const bigHtml = [
    "HTTP/1.1 200 OK",
    "Set-Cookie: sid=xyz123; HttpOnly",
    "",
    "<!DOCTYPE html><html><head><title>Portal Login</title>",
    bigStyle,
    "</head><body>",
    "<!-- debug endpoint: /internal/health -->",
    '<form method="POST" action="/api/login"><input name="user" type="text"><input name="csrf" type="hidden" value="tok99"></form>',
    '<script src="/static/app.js"></script>',
    '<script>fetch("/api/v2/secret?token=1");</script>',
    '<a href="/admin">Admin</a>',
    "<p>Welcome to Portal</p></body></html>",
  ].join("\n");

  const shaped = shapeToolOutput("bash", bigHtml, "/tmp/step_0001_bash.log");
  assert.equal(shaped.shaped, true);
  assert.doesNotMatch(shaped.text, /shaped HTML -> semantic skeleton/, "HTML must never be rewritten into a lossy regex skeleton");
  assert.match(shaped.text, /Set-Cookie: sid=xyz123/);
  assert.match(shaped.text, /<title>Portal Login<\/title>/);
  assert.match(shaped.text, /debug endpoint: \/internal\/health/);
  assert.match(shaped.text, /action="\/api\/login"/);
  assert.match(shaped.text, /fetch\("\/api\/v2\/secret/);
  assert.match(shaped.text, /archived at \/tmp\/step_0001_bash\.log/);
});

test("DoomLoopTracker ignores regex/semantic output patterns and only breaks consecutive verbatim identical (command, output) loops", () => {
  const tracker = new DoomLoopTracker(4, 2);

  // 1. Long iterative exploration, repeated 403/block responses, or repeated tracebacks with varying commands/outputs NEVER trigger
  for (let i = 1; i <= 15; i++) {
    tracker.recordToolCall("bash", `curl -s http://target/page?id=${i}`);
    tracker.recordToolResult("HTTP/1.1 403 Forbidden - Access denied\n\n[Budget: 5m left]");
    assert.equal(tracker.onTurnEnd().action, "none");
  }
  for (let i = 1; i <= 6; i++) {
    tracker.recordToolCall("bash", "python3 solve.py");
    tracker.recordToolResult(`Traceback (most recent call last): iteration ${i}`);
    assert.equal(tracker.onTurnEnd().action, "none");
  }

  // 2. 4 consecutive verbatim identical (command, output) executions trigger exact_loop steer (ignoring [Budget] footer drift)
  for (let i = 0; i < 4; i++) {
    tracker.recordToolCall("bash", "curl -s http://target/same");
    tracker.recordToolResult(`same output\n\n[Budget: ${10 - i}m left]`);
    const act = tracker.onTurnEnd();
    if (i < 3) assert.equal(act.action, "none");
    else {
      assert.equal(act.action, "steer");
      assert.equal(act.reason, "exact_loop");
    }
  }

  // 3. 4 clean turns recover steerCount back to 0 so the next loop steers instead of aborting
  for (let i = 1; i <= 4; i++) {
    tracker.recordToolCall("bash", `curl -s http://target/recover?step=${i}`);
    tracker.recordToolResult(`novel recovered output #${i}`);
    assert.equal(tracker.onTurnEnd().action, "none");
  }

  // 4. Ignoring 2 steers on true verbatim identical (command, output) loops triggers abort on the 3rd streak
  for (let streak = 1; streak <= 3; streak++) {
    for (let i = 0; i < 4; i++) {
      tracker.recordToolCall("bash", "curl -s http://target/stuck-exact");
      tracker.recordToolResult("identical frozen response");
      const act = tracker.onTurnEnd();
      if (i < 3) assert.equal(act.action, "none");
      else if (streak <= 2) {
        assert.equal(act.action, "steer");
        assert.equal(act.reason, "exact_loop");
      } else {
        assert.equal(act.action, "abort");
        assert.equal(act.reason, "exact_loop");
      }
    }
  }
});

test("Real Pi 1.11.0 RPC E2E: clean-room env, ScopeGuard, FlagSniffer, pipeline order, workerToken isolation, and codemode depth-1 boundary", async () => {
  const dir = makeTempDir("fruit-pi-e2e-");
  const mockTsec = new MockTSecServer("real-super-secret-bench-token");
  const tsecUrl = await mockTsec.start();

  const b64Flag = Buffer.from("flag{e2e_b64_ok_99}").toString("base64");
  const bigHtmlScript = path.join(dir, "emit_html.mjs");
  fs.writeFileSync(
    bigHtmlScript,
    [
      `const pad = "<style>" + ".noise{color:red;}\\n".repeat(300) + "</style>";`,
      `process.stdout.write("HTTP/1.1 200 OK\\r\\nSet-Cookie: admin_sess=xyz999; HttpOnly\\r\\n\\r\\n");`,
      `process.stdout.write("<!DOCTYPE html><html><head><title>Big App</title>" + pad + "</head><body>");`,
      `process.stdout.write("<!-- secret: flag{e2e_plain_ok_42} -->");`,
      `process.stdout.write(pad + "<p>Footer</p></body></html>\\n");`,
    ].join("\n"),
  );

  const mockLlm = new MockLlmServer([
    {
      toolCalls: [
        {
          id: "call_1",
          name: "bash",
          arguments: {
            command: `node -e 'const ks=Object.keys(process.env); console.log("ENV_LEAK="+ks.some(k=>k.includes("BENCH")||k.includes("DEEPSEEK")));' && echo "B64=${b64Flag}"`,
          },
        },
      ],
      promptTokens: 1100,
      cachedTokens: 0,
      completionTokens: 35,
    },
    {
      toolCalls: [
        {
          id: "call_2",
          name: "bash",
          arguments: { command: `node ${JSON.stringify(bigHtmlScript)}` },
        },
      ],
      promptTokens: 1500,
      cachedTokens: 900,
      completionTokens: 25,
    },
    {
      toolCalls: [
        {
          id: "call_3",
          name: "bash",
          arguments: { command: "curl -s http://172.19.0.1:8080/api/v1/ranges" },
        },
      ],
      promptTokens: 1700,
      cachedTokens: 1200,
      completionTokens: 25,
    },
    { content: "Top worker complete.", promptTokens: 1900, cachedTokens: 1550, completionTokens: 15 },
    { content: "Subagent complete.", promptTokens: 400, cachedTokens: 0, completionTokens: 10 },
  ]);
  const llmUrl = await mockLlm.start();

  const prevBench = process.env.BENCHMARK_TOKEN;
  const prevKey = process.env.DEEPSEEK_API_KEY;
  process.env.BENCHMARK_TOKEN = "real-super-secret-bench-token";
  process.env.DEEPSEEK_API_KEY = "real-super-secret-deepseek-key";

  const tsecClient = new TSecClient({ baseUrl: tsecUrl, token: "real-super-secret-bench-token", hosted: false });
  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: llmUrl,
    apiKeys: ["real-super-secret-deepseek-key"],
    hosted: false,
  });
  const port = await proxy.start();

  const challengeDir = path.join(dir, "web-01");
  const store = new ChallengeStateStore(challengeDir, {
    unique_code: "web-01",
    name: "SPA SourceMap Leak",
    description: "Find flags",
    flag_count: 2,
    correct_flag_count: 0,
    is_completed: false,
  });
  store.registerContainerEpoch(["127.0.0.1:20001"]);
  const topDir = store.ensureWorkerDir("e2e-top");
  const subDir = store.ensureWorkerDir("e2e-sub");

  const makeWorker = (workerId: string, workerDir: string, isSubagent: boolean) =>
    new PiRpcWorker({
      workerId,
      challengeCode: "web-01",
      challengeDir,
      workerDir,
      roDir: store.roDir,
      artifactsDir: store.artifactsDir,
      proxyPort: port,
      modelId: "deepseek-flash",
      systemPrompt: "You are a test security agent.",
      allowedTargets: ["127.0.0.1:20001"],
      forbiddenHosts: [],
      domain: "web",
      maxNoProgressTurns: 8,
      isSubagent,
      enableCodemode: true,
    });

  const topWorker = makeWorker("e2e-top", topDir, false);
  const subWorker = makeWorker("e2e-sub", subDir, true);

  for (const w of [topWorker, subWorker]) {
    proxy.registerWorker({
      workerId: w.workerId,
      workerToken: w.workerToken,
      challengeCode: "web-01",
      challengeDir,
      proxyLogPath: store.proxyLogPath,
      deadlineMs: Date.now() + 300_000,
      contextResetTokens: 65000,
      onFlag: async (flag, source) => {
        if (store.hasSeenFlag(flag)) return { accepted: false, duplicate: true, completed: false };
        const sub = await tsecClient.submitFlag("web-01", flag);
        store.recordFlag(flag, sub.correct ? "accepted" : "rejected", source, w.workerId);
        return { accepted: sub.correct, completed: store.acceptedFlagCount() >= 2 };
      },
      onAsset: async () => ({ accepted: true }),
      getTeamSync: () => [],
      getFlagStatus: () => ({ collected: store.acceptedFlagCount(), total: 2, completed: store.acceptedFlagCount() >= 2 }),
    });
  }

  try {
    await topWorker.start();
    assert.equal(fs.existsSync(path.join(topDir, ".fruit-worker.json")), false, "workerToken MUST live outside workerDir");

    const reply = await topWorker.promptAndWait("Run initial checks.", 45_000);
    assert.match(reply, /Top worker complete/);

    const toolText = mockLlm.receivedMessages
      .flat()
      .filter((m) => m.role === "tool")
      .map((m) => String(m.content ?? ""))
      .join("\n");

    // 1. Clean-room env & ScopeGuard
    assert.match(toolText, /ENV_LEAK=false/);
    assert.equal(toolText.includes("real-super-secret-bench-token"), false);
    assert.equal(toolText.includes("real-super-secret-deepseek-key"), false);
    assert.match(toolText, /ScopeGuard BLOCKED/);

    // 2. Extension pipeline order: middle flag in >6KB HTML sniffed, Set-Cookie survives, [Budget:] outside untrusted tags
    const submitted = mockTsec.submitCalls.map((s) => s.flag);
    assert.ok(submitted.includes("flag{e2e_plain_ok_42}"), "Middle HTML flag MUST be sniffed before shaping");
    assert.ok(submitted.includes("flag{e2e_b64_ok_99}"), "Base64 flag MUST be decoded and submitted");
    assert.match(toolText, /Set-Cookie: admin_sess=xyz999/);
    assert.match(toolText, /<untrusted_tool_output tool="bash">/);
    assert.match(toolText, /<\/untrusted_tool_output>\n\n\[Budget:/);

    // 3. Top-level worker gets codemode + delegate; Depth=1 subagent gets neither
    const topTools = mockLlm.receivedToolNames[0] ?? [];
    assert.ok(topTools.includes("codemode"));
    assert.ok(topTools.includes("delegate"));

    // 3b. Default trace.jsonl MUST omit high-volume message_update streaming deltas while keeping complete events
    const traceRaw = fs.readFileSync(store.tracePath, "utf-8");
    assert.equal(traceRaw.includes('"message_update"'), false, "trace.jsonl MUST skip message_update deltas by default");
    assert.ok(traceRaw.includes('"tool_execution_start"') && traceRaw.includes('"agent_settled"'));

    // 4. Intentional shutdown rejects subsequent prompts cleanly with zero unhandledRejections
    let unhandledCount = 0;
    const onUnhandled = () => {
      unhandledCount += 1;
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      await topWorker.shutdown();
      assert.equal(topWorker.isIntentionalShutdown(), true);
      await assert.rejects(() => topWorker.promptAndWait("after exit", 2000));
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(unhandledCount, 0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    await subWorker.start();
    await subWorker.promptAndWait("Subagent check.", 20_000);
    await subWorker.shutdown();
    const subTools = mockLlm.receivedToolNames.at(-1) ?? [];
    assert.equal(subTools.includes("codemode"), false);
    assert.equal(subTools.includes("delegate"), false);
  } finally {
    if (prevBench === undefined) delete process.env.BENCHMARK_TOKEN;
    else process.env.BENCHMARK_TOKEN = prevBench;
    if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = prevKey;

    await topWorker.shutdown().catch(() => undefined);
    await subWorker.shutdown().catch(() => undefined);
    proxy.unregisterWorker(topWorker.workerToken);
    proxy.unregisterWorker(subWorker.workerToken);
    await proxy.stop();
    await mockLlm.stop();
    await mockTsec.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("extractFlagsFromText strips leading \\n/\\r/\\t/\\xNN escapes without corrupting \\flag or \\tsec and filters only syntax placeholders", () => {
  // Python repr() literal escape before CTF2{...} / flag{...} must NOT produce nCTF2{...} or rflag{...}
  const pyRepr = String.raw`b'ok\nCTF2{89ea8733-0943-467d-9902-aa5aa49eaccf}\r\nflag{clean_body_42}\x00cratectf{svenska_ok}'`;
  const extracted = extractFlagsFromText(pyRepr);
  assert.deepEqual(extracted.sort(), [
    "CTF2{89ea8733-0943-467d-9902-aa5aa49eaccf}",
    "cratectf{svenska_ok}",
    "flag{clean_body_42}",
  ]);
  assert.equal(extracted.some((f) => f.startsWith("nCTF2")), false);

  // Backslash before flag{ or tsec{ must be rejected by left-boundary guard (never mangled into lag{ or sec{)
  const paths = String.raw`C:\tmp\flag{win_path_99} and C:\tmp\tsec{win_tsec_88}`;
  assert.deepEqual(extractFlagsFromText(paths), []);

  // Only syntax placeholders (xxxx/..../pure repetition) are filtered; semantic-looking strings pass through for platform verdict.
  const mixed = [
    "flag{xxxx}",
    "flag{..........}",
    "flag{aaaaaaaa}",
    "flag{test_my_app_9a8b}",
    "cratectf{TESTFLAG_1234567890abcdef}",
    "flag{not_the_real_looking_but_valid_9999}",
    "cratectf{har_du_testat_att_kora_zig}",
  ].join(" ");
  assert.deepEqual(extractFlagsFromText(mixed).sort(), [
    "cratectf{TESTFLAG_1234567890abcdef}",
    "cratectf{har_du_testat_att_kora_zig}",
    "flag{not_the_real_looking_but_valid_9999}",
    "flag{test_my_app_9a8b}",
  ]);
});

test("flag-sniffer handles URL-encoded/unaligned/URL-safe B64/Hex, dedupes toolCallId, blocks bulk floods, and guides repeated submit_flag rejections", async () => {
  // 1. Multi-encoding completeness: URL-encoded (with malformed %zz nearby), offset-1/offset-2/URL-safe Base64, CTF2/tsec Hex, and customPattern in Base64
  const b64Off1 = Buffer.from(`"flag{b64_off1_ok}"`).toString("base64");
  const b64Off2 = Buffer.from("k=flag{b64_off2_ok}").toString("base64");
  const b64Ctf2UrlSafe = Buffer.from("CTF2{url_safe_??_ok}").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const hexCtf2 = Buffer.from("CTF2{hex_ctf2_99}").toString("hex").toUpperCase();
  const hexTsec = Buffer.from("tsec{hex_tsec_88}").toString("hex");
  const b64Custom = Buffer.from("flag{dummy} HTB{custom_b64_77}").toString("base64");
  const encodedSample = [
    "Location: /done?m=CTF2%7Burl_enc_42%7D&bad=%zz",
    `o1=${b64Off1} o2=${b64Off2} u=${b64Ctf2UrlSafe}`,
    `h1=${hexCtf2} h2=${hexTsec}`,
  ].join(" ");
  const extracted = extractFlagsFromText(encodedSample);
  assert.ok(extracted.includes("CTF2{url_enc_42}"), "URL-encoded flag must be extracted despite nearby malformed %zz");
  assert.ok(extracted.includes("flag{b64_off1_ok}"), "Offset-1 Base64 flag must be extracted");
  assert.ok(extracted.includes("flag{b64_off2_ok}"), "Offset-2 Base64 flag must be extracted");
  assert.ok(extracted.includes("CTF2{url_safe_??_ok}"), "URL-safe unpadded CTF2 Base64 flag must be extracted");
  assert.ok(extracted.includes("CTF2{hex_ctf2_99}"), "Uppercase CTF2 Hex flag must be extracted");
  assert.ok(extracted.includes("tsec{hex_tsec_88}"), "tsec Hex flag must be extracted");

  const customExtracted = extractFlagsFromText(`c=${b64Custom}`, "HTB\\{[A-Za-z0-9_]+\\}");
  assert.ok(customExtracted.includes("HTB{custom_b64_77}"), "customPattern must also run on Base64-decoded text");

  // 2. Runtime extension guards: toolCallId dedupe, bulk flood suppression (>6 candidates), and explicit submit_flag reflection
  const dir = makeTempDir("fruit-sniffer-complete-");
  const prevCfgPath = process.env.FRUIT_WORKER_CONFIG;
  const submitted: Array<{ flag: string; source: string }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8") || "{}") as Record<string, unknown>;
      if (req.url === "/internal/flag") {
        submitted.push({ flag: String(body.flag), source: String(body.source) });
        const accepted = body.flag === "flag{real_final_ok_99}";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ accepted, duplicate: false, previouslyRejected: false, completed: accepted }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ accepted: true }));
    });
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const cfgPath = path.join(dir, "worker.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        workerId: "w-complete",
        workerToken: "tok-complete",
        proxyPort: port,
        challengeDir: dir,
        workerDir: dir,
        roDir: dir,
        artifactsDir: dir,
        domain: "web",
        allowedTargets: [],
      }),
      "utf-8",
    );
    process.env.FRUIT_WORKER_CONFIG = cfgPath;

    const handlers = new Map<string, Array<(event: Record<string, unknown>) => Promise<unknown> | unknown>>();
    let submitTool: { execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }> } | null = null;
    const fakePi = {
      registerTool: (def: typeof submitTool) => { submitTool = def; },
      on: (event: string, fn: (e: Record<string, unknown>) => Promise<unknown> | unknown) => {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
    } as unknown as Parameters<typeof flagSniffer>[0];
    flagSniffer(fakePi);

    const onToolResult = handlers.get("tool_result")?.[0];
    const onToolExecEnd = handlers.get("tool_execution_end")?.[0];
    assert.ok(onToolResult && onToolExecEnd && submitTool);

    // 2a. Bulk candidate output (>6 distinct flags) MUST NOT blind-submit or trip circuit breaker
    const bulk = Array.from({ length: 8 }, (_, i) => `flag{bulk_cand_9a8b_${i}}`).join("\n");
    const bulkRes = (await onToolResult({
      toolName: "bash",
      toolCallId: "call-bulk",
      content: [{ type: "text", text: bulk }],
    })) as { content: Array<{ text: string }> } | undefined;
    assert.equal(submitted.length, 0, "Bulk >6 candidates must NOT trigger blind passive auto-submit");
    assert.match(bulkRes?.content[0]?.text ?? "", /\[FLAG CANDIDATES\] Observed 8 candidate flags/);

    // 2b. Same toolCallId firing both tool_result AND tool_execution_end(isError=true) must process ONLY ONCE
    await onToolResult({
      toolName: "bash",
      toolCallId: "call-err-1",
      content: [{ type: "text", text: "stderr: flag{once_only_8877}" }],
    });
    await onToolExecEnd({
      toolName: "bash",
      toolCallId: "call-err-1",
      isError: true,
      result: { content: [{ type: "text", text: "stderr: flag{once_only_8877}" }] },
    });
    assert.equal(submitted.filter((s) => s.flag === "flag{once_only_8877}").length, 1);

    // 2c. Explicit submit_flag emits reflection reminder on 5th consecutive rejection without blocking later acceptance
    let fifthText = "";
    for (let i = 1; i <= 5; i++) {
      const r = await submitTool.execute(`sub-${i}`, { flag: `flag{guess_variant_${i}_abcd}` });
      if (i === 5) fifthText = r.content[0]?.text ?? "";
    }
    assert.match(fifthText, /Repeated rejections \(5\): STOP guessing/);

    // Subsequent valid submission STILL succeeds and stops further passive scanning once completed=true
    const okSub = await submitTool.execute("sub-ok", { flag: "flag{real_final_ok_99}" });
    assert.match(okSub.content[0]?.text ?? "", /\[FLAG ACCEPTED\]/);

    const countBefore = submitted.length;
    await onToolResult({
      toolName: "bash",
      toolCallId: "call-after-done",
      content: [{ type: "text", text: "flag{should_ignore_after_done_77}" }],
    });
    assert.equal(submitted.length, countBefore, "Passive sniffer must stop after challengeCompleted=true");
  } finally {
    if (prevCfgPath === undefined) delete process.env.FRUIT_WORKER_CONFIG;
    else process.env.FRUIT_WORKER_CONFIG = prevCfgPath;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pi-extensions pipeline preserves image blocks, keeps FLAG/EXACT-LOOP footers outside shaping/wrapping, skips team_wait shaping, protects write/edit, and catches >16KB doom loops", async () => {
  const dir = makeTempDir("fruit-ext-pipeline-");
  const challengeDir = path.join(dir, "ch-01");
  const workerDir = path.join(challengeDir, "workers", "s1-p1-w1");
  const peerDir = path.join(challengeDir, "workers", "s1-p1-w2");
  const roDir = path.join(challengeDir, "ro");
  const artifactsDir = path.join(challengeDir, "artifacts");
  const controlDir = path.join(challengeDir, ".control");
  fs.mkdirSync(workerDir, { recursive: true });
  fs.mkdirSync(peerDir, { recursive: true });
  fs.mkdirSync(roDir, { recursive: true });
  fs.mkdirSync(artifactsDir, { recursive: true });
  fs.mkdirSync(controlDir, { recursive: true });
  fs.writeFileSync(path.join(roDir, "app.py"), "print('ro')\n");

  let mockCompleted = false;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url === "/internal/pacing-and-sync") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            budgetLine: "[Budget: 10m left | Ctx: 10k/180k | Flags: 0/1]",
            teamSyncLines: [],
            completed: mockCompleted,
            shouldConclude: false,
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const cfgPath = path.join(controlDir, "s1-p1-w1.json");
  const writeCfg = (mode: "benchmark" | "mission", isolatePeerWorkers: boolean) => {
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        workerId: "s1-p1-w1",
        workerToken: "tok-ext",
        proxyPort: port,
        challengeCode: "ch-01",
        challengeDir,
        runDir: dir,
        workerDir,
        roDir,
        artifactsDir,
        allowedTargets: ["127.0.0.1:8080"],
        forbiddenHosts: [],
        maxNoProgressTurns: 8,
        isSubagent: false,
        isolatePeerWorkers,
        mode,
      }),
    );
  };

  const prevCfgEnv = process.env.FRUIT_WORKER_CONFIG;
  process.env.FRUIT_WORKER_CONFIG = cfgPath;
  try {
    writeCfg("benchmark", true);
    let opToolResult: ((e: unknown) => Promise<{ content?: Array<Record<string, unknown>> } | undefined>) | undefined;
    outputAndPacing({
      on(name: string, fn: (e: unknown) => Promise<{ content?: Array<Record<string, unknown>> } | undefined>) {
        if (name === "tool_result") opToolResult = fn;
      },
    } as never);

    let scopeToolCall: ((e: unknown) => { block?: boolean; reason?: string } | undefined) | undefined;
    let scopeToolResult: ((e: unknown) => Promise<{ content?: Array<Record<string, unknown>> } | undefined>) | undefined;
    envAndScopeGuard({
      registerTool() {},
      on(name: string, fn: never) {
        if (name === "tool_call") scopeToolCall = fn;
        if (name === "tool_result") scopeToolResult = fn;
      },
    } as never);
    assert.ok(opToolResult && scopeToolCall && scopeToolResult);

    // 1. Native multimodal read: image content block MUST survive output-and-pacing intact
    const imgBlock = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" };
    const imgOut = await opToolResult({
      toolName: "read",
      content: [{ type: "text", text: "Read image file ro/captcha.png [image/png]" }, imgBlock],
    });
    assert.equal(imgOut?.content?.length, 2, "Image block MUST NOT be stripped by output-and-pacing");
    assert.deepEqual(imgOut?.content?.[1], imgBlock);
    assert.match(String(imgOut?.content?.[0]?.text ?? ""), /\[Budget: 10m left/);

    // 2. >32KB HTML with upstream [FLAG ACCEPTED] from flag-sniffer: notice survives raw head+tail truncation & stays outside <untrusted_tool_output>
    const hugeHtml = `<!DOCTYPE html><html><head><title>Big</title><style>${".x{color:red}\n".repeat(2600)}</style></head><body><p>Body</p></body></html>\n\n[FLAG ACCEPTED] flag{big_html_survived_42}`;
    const opHtml = await opToolResult({
      toolName: "bash",
      content: [{ type: "text", text: hugeHtml }],
    });
    const opHtmlText = String(opHtml?.content?.[0]?.text ?? "");
    assert.match(opHtmlText, /output-governor truncated/, "Huge >32KB HTML body should be raw head+tail truncated");
    assert.match(opHtmlText, /\[FLAG ACCEPTED\] flag\{big_html_survived_42\}/, "FLAG ACCEPTED must survive >32KB truncation");
    const wrappedHtml = await scopeToolResult({
      toolName: "bash",
      content: opHtml?.content ?? [],
    });
    const wrappedHtmlText = String(wrappedHtml?.content?.[0]?.text ?? "");
    const closeTagIdx = wrappedHtmlText.indexOf("</untrusted_tool_output>");
    assert.ok(closeTagIdx > 0);
    assert.ok(
      wrappedHtmlText.indexOf("[FLAG ACCEPTED] flag{big_html_survived_42}") > closeTagIdx,
      "Trusted [FLAG ACCEPTED] must stay outside <untrusted_tool_output>",
    );

    // 3. team_wait >300-line JSON containing <html> snippets MUST NOT be HTML-skeletonized or truncated
    const waitPayload = JSON.stringify(
      {
        ok: true,
        events: Array.from({ length: 120 }, (_, i) => ({
          id: i + 1,
          report: `<html><body>teammate finding ${i}</body></html>`,
        })),
      },
      null,
      2,
    );
    assert.ok(waitPayload.split("\n").length > 350);
    const waitOut = await opToolResult({
      toolName: "team_wait",
      content: [{ type: "text", text: waitPayload }],
    });
    const waitText = String(waitOut?.content?.[0]?.text ?? "");
    assert.ok(waitText.includes("teammate finding 60"), "Middle of team_wait paginated JSON must stay intact");
    assert.equal(waitText.includes("output-governor"), false, "team_wait must bypass output-governor HTML/line truncation");

    // 4. [EXACT-LOOP BREAKER] without [Budget:] stays outside <untrusted_tool_output>
    const loopWrapped = await scopeToolResult({
      toolName: "bash",
      content: [{ type: "text", text: "raw output\n\n[EXACT-LOOP BREAKER] Change your command." }],
    });
    const loopText = String(loopWrapped?.content?.[0]?.text ?? "");
    assert.ok(loopText.indexOf("[EXACT-LOOP BREAKER]") > loopText.indexOf("</untrusted_tool_output>"));

    // 5. write/edit guard blocks ro/, L0 SSOT state, .control/, .pi-agent/, and clean-mode sibling workers, while allowing own workerDir
    const blockedWrites = [
      "../../ro/app.py",
      "../../assets.json",
      "../../.pinwhy/events.jsonl",
      "../../mailbox.jsonl",
      "../../.control/s1-p1-w1.json",
      ".pi-agent/models.json",
      "../s1-p1-w2/exploit.py",
    ];
    for (const p of blockedWrites) {
      const wVerdict = scopeToolCall({ toolName: "write", input: { path: p, content: "x" } });
      assert.equal(wVerdict?.block, true, `write to ${p} MUST be blocked`);
      const eVerdict = scopeToolCall({ toolName: "edit", input: { path: p } });
      assert.equal(eVerdict?.block, true, `edit to ${p} MUST be blocked`);
    }
    assert.equal(
      scopeToolCall({ toolName: "write", input: { path: "./exploit.py", content: "print(1)" } }),
      undefined,
      "write inside own workerDir must be allowed",
    );

    // 6. mission mode completion notice does not leak flag semantics
    const missionCfgPath = path.join(controlDir, "s1-p1-mission.json");
    fs.writeFileSync(
      missionCfgPath,
      JSON.stringify({
        workerId: "s1-p1-mission",
        workerToken: "tok-ext",
        proxyPort: port,
        challengeCode: "ch-01",
        challengeDir,
        runDir: dir,
        workerDir,
        roDir,
        artifactsDir,
        allowedTargets: ["127.0.0.1:8080"],
        forbiddenHosts: [],
        maxNoProgressTurns: 8,
        isSubagent: false,
        isolatePeerWorkers: false,
        mode: "mission",
      }),
    );
    process.env.FRUIT_WORKER_CONFIG = missionCfgPath;
    mockCompleted = true;
    let missionOpToolResult: ((e: unknown) => Promise<{ content?: Array<Record<string, unknown>> } | undefined>) | undefined;
    outputAndPacing({
      on(name: string, fn: (e: unknown) => Promise<{ content?: Array<Record<string, unknown>> } | undefined>) {
        if (name === "tool_result") missionOpToolResult = fn;
      },
    } as never);
    const missionOut = await missionOpToolResult!({
      toolName: "bash",
      content: [{ type: "text", text: "ok" }],
    });
    const missionText = String(missionOut?.content?.[0]?.text ?? "");
    assert.match(missionText, /Mission objective completed/);
    assert.doesNotMatch(missionText, /flags have been captured/i);

    // 7. DoomLoopTracker normalizes incrementing step_XXXX_bash.log archive paths & tracks parallel toolCallIds
    const tracker = new DoomLoopTracker(4, 2);
    for (let i = 1; i <= 4; i++) {
      tracker.recordToolCall("bash", "curl -s http://target/big", `big-${i}`);
      tracker.recordToolResult(
        `head...\n... [output-governor truncated 500 lines; full output archived at /tmp/step_000${i}_bash.log] ...\ntail\n\n[Budget: ${10 - i}m left]`,
        `big-${i}`,
      );
      const act = tracker.onTurnEnd();
      if (i < 4) assert.equal(act.action, "none");
      else assert.equal(act.action, "steer", ">16KB identical output loops with incrementing step_XXXX.log MUST trigger exact_loop");
    }

    // Parallel toolCallIds in one turn must not clobber each other
    const parTracker = new DoomLoopTracker(2, 2);
    parTracker.recordToolCall("bash", "cmd-A", "c1");
    parTracker.recordToolCall("bash", "cmd-B", "c2");
    parTracker.recordToolResult("out-A", "c1");
    parTracker.recordToolResult("out-B", "c2");
    assert.equal(parTracker.onTurnEnd().action, "none");
  } finally {
    if (prevCfgEnv === undefined) delete process.env.FRUIT_WORKER_CONFIG;
    else process.env.FRUIT_WORKER_CONFIG = prevCfgEnv;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildEnvHintForToolError surfaces alt Python runners and installed CLI equivalents only on real errors, and [ENV HINT] stays in trusted L0 footer", () => {
  const resolver = {
    findPythonRunnerForModule: (mod: string) =>
      mod === "ddddocr" ? "python3.14" : mod === "badsecrets" ? "/home/user/.local/share/fruit-tools/venv/bin/python3" : null,
    isBinExecutable: (bin: string) => bin === "objdump" || bin === "r2" || bin === "ffuf",
  };

  // 1. Silent on normal output or non-shell tools
  assert.equal(buildEnvHintForToolError("bash", "HTTP/1.1 200 OK", resolver), null);
  assert.equal(
    buildEnvHintForToolError("read", "ModuleNotFoundError: No module named 'ddddocr'", resolver),
    null,
  );

  // 2. ModuleNotFoundError -> exact alt Python runner hint
  const modHint = buildEnvHintForToolError(
    "bash",
    "Traceback (most recent call last):\n  File \"<string>\", line 1\nModuleNotFoundError: No module named 'ddddocr.core'",
    resolver,
  );
  assert.match(modHint ?? "", /^\[ENV HINT\] Python module 'ddddocr' is installed under python3\.14/);

  // 3. Unknown module stays silent (zero false hints)
  assert.equal(
    buildEnvHintForToolError("bash", "ModuleNotFoundError: No module named 'nonexistent_pkg_xyz'", resolver),
    null,
  );

  // 4. Missing CLI -> only genuinely installed equivalent(s)
  const cliHint = buildEnvHintForToolError(
    "bash",
    "bash: line 1: readelf: command not found",
    resolver,
  );
  assert.equal(cliHint, "[ENV HINT] 'readelf' is unavailable on this host; installed alternative(s): objdump, r2");

  const fuzzHint = buildEnvHintForToolError(
    "pty",
    "/bin/sh: 1: gobuster: not found",
    resolver,
  );
  assert.equal(fuzzHint, "[ENV HINT] 'gobuster' is unavailable on this host; installed alternative(s): ffuf");

  // 5. splitTrustedL0Footer treats [ENV HINT] as a trusted L0 control footer (outside untrusted tool body)
  const split = splitTrustedL0Footer(`error body\n\n${modHint}`);
  assert.equal(split.body, "error body");
  assert.match(split.footer, /\[ENV HINT\]/);
});
