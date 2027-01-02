import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import tls from "node:tls";
import { generateEvolutionBrief } from "../scripts/evolve_from_trace.js";
import { classifySlotError } from "../src/kernel/attempt_control.js";
import { LocalLlmProxy } from "../src/kernel/llm_proxy.js";
import { DualTrackScheduler } from "../src/kernel/scheduler.js";
import { ChallengeStateStore } from "../src/kernel/state_store.js";
import { TSecClient } from "../src/kernel/tsec_client.js";
import type { Challenge } from "../src/kernel/types.js";
import { KernelWatchdog } from "../src/kernel/watchdog.js";
import {
  createDefaultStrategyHooks,
  loadDomainSop,
  runFallbackConclude,
  runPreflight,
} from "../src/strategy/index.js";
import {
  isAllowedPreflightDownloadUrl,
  safeExtractArchive,
  safeExtractArchiveDetailed,
} from "../src/strategy/preflight/index.js";
import { replay } from "../vendor/pinwhy-core/lib/core.js";
import { makeTempDir, makeTestProfile } from "./helpers.js";
import { MockLlmServer, MockTSecServer } from "./mock-arena/server.js";

test("Preflight performs objective readiness, passively materializes declared & homepage-linked attachments/SourceMaps into ro/, and sends zero guessed path scans", async () => {
  const dir = makeTempDir("fruit-preflight-");
  const zipSrcDir = path.join(dir, "zipsrc");
  fs.mkdirSync(zipSrcDir, { recursive: true });
  fs.writeFileSync(path.join(zipSrcDir, "app.py"), "print('hello from archive')\n");
  const zipFile = path.join(dir, "challenge.zip");
  execFileSync("zip", ["-q", "-j", zipFile, path.join(zipSrcDir, "app.py")]);
  const zipBuf = fs.readFileSync(zipFile);

  const requestedUrls: string[] = [];
  const targetSrv = http.createServer((req, res) => {
    const u = req.url ?? "/";
    requestedUrls.push(u);
    if (u === "/") {
      res.writeHead(200, { "Content-Type": "text/html", Server: "nginx/1.25" });
      res.end(
        `<html><head><title>Portal App</title></head><body><script src="/app.js"></script><script src="/plain.js"></script><a href="/other.zip">src</a><a href="/client.apk">apk</a><a href="https://evil.example.com/leak.zip">ext</a></body></html>`,
      );
      return;
    }
    if (u === "/challenge.zip" || u === "/other.zip") {
      res.writeHead(200, { "Content-Type": "application/zip" });
      res.end(zipBuf);
      return;
    }
    if (u === "/client.apk") {
      res.writeHead(200, { "Content-Type": "application/vnd.android.package-archive" });
      res.end(Buffer.from("PK\x03\x04dummy-apk-bytes"));
      return;
    }
    if (u === "/app.js") {
      res.writeHead(200, { "Content-Type": "application/javascript" });
      res.end("console.log('hi');\n//# sourceMappingURL=app.js.map\n");
      return;
    }
    if (u === "/app.js.map") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ version: 3, sources: ["src/main.ts"], sourcesContent: ["export const ok = true;"] }));
      return;
    }
    if (u === "/plain.js") {
      res.writeHead(200, { "Content-Type": "application/javascript" });
      res.end("console.log('no map here');\n");
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
  });

  await new Promise<void>((r) => targetSrv.listen(0, "127.0.0.1", () => r()));
  const port = (targetSrv.address() as AddressInfo).port;

  try {
    const ch: Challenge = {
      unique_code: "web-pre-01",
      name: "SPA Portal",
      description: `Audit the SPA portal. Attachment: http://127.0.0.1:${port}/challenge.zip`,
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
    };
    const store = new ChallengeStateStore(path.join(dir, "run"), ch);
    store.registerContainerEpoch([`127.0.0.1:${port}`]);

    const res = await runPreflight(
      ch,
      { unique_code: ch.unique_code, container_addr: [`127.0.0.1:${port}`] },
      store,
    );

    assert.equal(res.ready, true);
    // Must ONLY request root /, declared /challenge.zip, explicit same-origin homepage links (/other.zip, /client.apk),
    // referenced scripts (/app.js, /plain.js), and explicit sourceMappingURL (/app.js.map) — NEVER guessed paths or /plain.js.map!
    assert.deepEqual(
      requestedUrls.sort(),
      ["/", "/app.js", "/app.js.map", "/challenge.zip", "/client.apk", "/other.zip", "/plain.js"],
      `Bootstrap must only fetch root /, declared attachments, and explicit homepage links/SourceMaps, got: ${requestedUrls.join(", ")}`,
    );
    assert.ok(fs.existsSync(path.join(store.roDir, "challenge.zip_extracted", "app.py")));
    assert.ok(fs.existsSync(path.join(store.roDir, "other.zip_extracted", "app.py")));
    assert.ok(fs.existsSync(path.join(store.roDir, "client.apk")));
    assert.ok(fs.existsSync(path.join(store.roDir, "app.js.map")));
    assert.ok(Buffer.byteLength(res.briefing, "utf-8") <= 1800);
    assert.equal(res.domain, "web");
    assert.equal(res.sopFile, undefined, "Neutral progressive-disclosure mode must not auto-bind a single guessed SOP");

    // Offline & repo-webpage guards in Preflight:
    assert.equal(
      isAllowedPreflightDownloadUrl(
        "https://github.com/caprinux/challenge-creation/tree/444bc0/nus/2024/notefactory",
        { offline: false },
      ),
      false,
      "GitHub repo browse HTML URLs must NEVER be downloaded into ro/",
    );
    assert.equal(
      isAllowedPreflightDownloadUrl("https://evil.example.com/archive.zip", { offline: true, allowedHosts: ["127.0.0.1"] }),
      false,
      "Offline preflight must block external public attachment URLs",
    );
    assert.equal(
      isAllowedPreflightDownloadUrl(`http://127.0.0.1:${port}/attachment/abc/chall.zip`, { offline: true }),
      true,
      "Offline preflight must allow local bridge/loopback attachment URLs",
    );
  } finally {
    await new Promise<void>((r) => targetSrv.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Crash Fallback Conclude salvages facts from trace.jsonl tail", async () => {
  const dir = makeTempDir("fruit-fallback-");
  const mockLlm = new MockLlmServer([
    {
      content: JSON.stringify({
        confirmed_facts: [
          {
            title: "Salvaged SSRF on /proxy",
            detail: "Observed internal response in trace",
            evidence_artifact: "HTTP 200 internal banner in trace.jsonl",
          },
        ],
        credentials: [],
        internal_hosts: [],
        dead_ends: [],
        open_leads: [],
        artifact_refs: [],
      }),
    },
  ]);
  const llmUrl = await mockLlm.start();
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: llmUrl, apiKeys: ["k1"], hosted: false });
  const port = await proxy.start();

  try {
    const store = new ChallengeStateStore(dir, {
      unique_code: "web-crash",
      name: "Crash Test",
      description: "Test crash salvage",
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
    });
    store.appendTrace({ event: "tool_result", output: "HTTP 200 internal banner" });

    const report = await runFallbackConclude(port, "deepseek-flash", store, { proxyPort: port }, "w-crashed", "SIGKILL");
    assert.ok(report !== null);
    assert.equal(report.confirmed_facts.length, 1);

    const facts = Object.values(replay(dir).nodes).filter((n) => n.type === "fact");
    assert.ok(facts.some((f) => f.title.includes("Salvaged SSRF")));
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Static invariants: real-world skills <= 1536B with frontmatter & zero CTF coupling, shell scripts valid, evolve_from_trace & Python micro-sensor toolbox work E2E", async () => {
  const domains = ["web", "binary_pwn", "reverse", "java_audit", "intranet_pivot", "cloud_k8s", "waf_evasion"] as const;
  for (const d of domains) {
    const sop = loadDomainSop(d);
    assert.ok(sop.content.length > 100);
    assert.ok(Buffer.byteLength(sop.content, "utf-8") <= 1536, `SOP ${d} exceeds 1536 bytes`);
  }
  const skillsDir = path.resolve("skills");
  const skillFiles = fs.readdirSync(skillsDir).filter((f) => f.endsWith(".md")).sort();
  assert.ok(skillFiles.includes("code_audit.md"), "Real-world code_audit skill must exist");
  assert.ok(skillFiles.includes("crypto_protocol.md"), "Real-world crypto_protocol skill must exist");
  for (const f of skillFiles) {
    const raw = fs.readFileSync(path.join(skillsDir, f), "utf-8");
    assert.ok(Buffer.byteLength(raw, "utf-8") <= 1536, `skills/${f} exceeds 1536 bytes`);
    assert.match(raw, /^---\r?\nname:\s+[a-z0-9-]+\r?\ndescription:\s+.+\r?\n---/, `skills/${f} must have Agent Skills YAML frontmatter`);
    assert.doesNotMatch(raw, /\bsubmit_flag\b|\bflag_count\b|TSecBench|\/api\/v1\/ranges|(?<![./])\.\.\/ro\//, `skills/${f} must stay real-world neutral without CTF terms or broken ../ro/ paths`);
  }

  execFileSync("bash", ["-n", path.resolve("docker/entrypoint.sh")]);
  execFileSync("bash", ["-n", path.resolve("scripts/package_hosted.sh")]);

  const repoRoot = process.cwd();
  const tools = ["browse.py", "oob.py", "httpdiff.py"].map((f) => path.join(repoRoot, "tools", f));
  execFileSync("python3", ["-m", "py_compile", ...tools], { encoding: "utf-8", timeout: 10_000 });

  const dir = makeTempDir("fruit-static-tools-");
  let oobPid = 0;
  try {
    const chDir = path.join(dir, "run", "web-01");
    fs.mkdirSync(chDir, { recursive: true });
    fs.writeFileSync(path.join(chDir, "llm_proxy.jsonl"), `${JSON.stringify({ prompt_tokens: 1000, cached_tokens: 850 })}\n`);
    fs.writeFileSync(path.join(chDir, "trace.jsonl"), "DOOM-LOOP triggered\n");
    fs.writeFileSync(path.join(chDir, "assets.json"), JSON.stringify({ flag_count: 1, flags: [] }));
    const brief = fs.readFileSync(generateEvolutionBrief(path.join(dir, "run")), "utf-8");
    assert.match(brief, /KV-Cache Hit Rate\*\*: 85%/);

    const outFile = path.join(dir, "oob.jsonl");
    const info = JSON.parse(
      execFileSync(
        "python3",
        [path.join(repoRoot, "tools", "oob.py"), "start", "--host", "127.0.0.1", "--port", "0", "--out", outFile],
        { encoding: "utf-8", timeout: 10_000 },
      ),
    ) as { port: number; pid: number };
    oobPid = info.pid;
    const hitRes = await fetch(`http://127.0.0.1:${info.port}/cb/test123?k=v`);
    assert.equal(hitRes.status, 200);
    const polled = JSON.parse(
      execFileSync("python3", [path.join(repoRoot, "tools", "oob.py"), "poll", "--out", outFile], {
        encoding: "utf-8",
        timeout: 10_000,
      }),
    ) as { count: number; hits: Array<{ path: string; method: string }> };
    assert.equal(polled.count, 1);
    assert.equal(polled.hits[0].path, "/cb/test123?k=v");

    // Verify oob.py --redirect mode logs incoming hit AND responds with 302 Location
    const redirOut = path.join(dir, "oob_redir.jsonl");
    const redirInfo = JSON.parse(
      execFileSync(
        "python3",
        [
          path.join(repoRoot, "tools", "oob.py"),
          "start",
          "--host",
          "127.0.0.1",
          "--port",
          "0",
          "--out",
          redirOut,
          "--redirect",
          "http://127.0.0.1:9999/internal",
        ],
        { encoding: "utf-8", timeout: 10_000 },
      ),
    ) as { port: number; pid: number };
    try {
      const rRes = await fetch(`http://127.0.0.1:${redirInfo.port}/hop`, { redirect: "manual" });
      assert.equal(rRes.status, 302);
      assert.equal(rRes.headers.get("location"), "http://127.0.0.1:9999/internal");
    } finally {
      execFileSync("python3", [path.join(repoRoot, "tools", "oob.py"), "stop", "--pid", String(redirInfo.pid)], {
        timeout: 5000,
      });
    }

    const fa = path.join(dir, "a.txt");
    const fb = path.join(dir, "b.txt");
    fs.writeFileSync(fa, "line1\nstatus=normal\nline3\n");
    fs.writeFileSync(fb, "line1\nstatus=admin_unlocked\nline3\n");
    const diffOut = execFileSync(
      "python3",
      [path.join(repoRoot, "tools", "httpdiff.py"), "--file-a", fa, "--file-b", fb],
      { encoding: "utf-8", timeout: 10_000 },
    );
    assert.match(diffOut, /-status=normal/);
    assert.match(diffOut, /\+status=admin_unlocked/);
  } finally {
    if (oobPid > 0) {
      try {
        execFileSync("python3", [path.join(repoRoot, "tools", "oob.py"), "stop", "--pid", String(oobPid)], { timeout: 5000 });
      } catch {
        // Ignore
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Multi-flag Hot-Fork E2E: warm Conclude keeps identical tools and K=2 waves finish 6/6 on SAME live container", async () => {
  const dir = makeTempDir("fruit-hotfork-");
  const mockTsec = new MockTSecServer("hotfork-token");
  const tsecUrl = await mockTsec.start();

  let reasonCalls = 0;
  let closeCallsDuringWaves = -1;
  let wave1Calls = 0;

  const mockLlm = new MockLlmServer([], {
    onRoleRequest: (_role, messages) => {
      const lastMsg = messages.at(-1);
      const lastText = typeof lastMsg?.content === "string" ? lastMsg.content : JSON.stringify(lastMsg?.content ?? "");

      if (lastText.includes("Multi-flag killchain: true")) {
        reasonCalls += 1;
        closeCallsDuringWaves = mockTsec.closeCalls.length;
        return {
          content: JSON.stringify({
            action: "hot_fork",
            intents:
              reasonCalls === 1
                ? [
                    { title: "Wave 1 service A", detail: "Inspect A", derivedFrom: [] },
                    { title: "Wave 1 service B", detail: "Inspect B", derivedFrom: [] },
                  ]
                : [{ title: "Wave 2 final host", detail: "Capture last flags", derivedFrom: [] }],
            reopenedDeadEnds: [],
            rationale: `Multi-wave hot-fork wave ${reasonCalls}`,
          }),
          promptTokens: 700,
          cachedTokens: 0,
          completionTokens: 60,
        };
      }

      if (lastText.includes("STOP calling any tools")) {
        return {
          content: JSON.stringify({
            confirmed_facts: [
              { title: "Foothold flag 1", detail: "Entry host", evidence_artifact: "HTTP 200 flag{kc_flag_1}" },
            ],
            credentials: [{ kind: "token", principal: "ops", secret: "tok_999", scope: "intranet" }],
            internal_hosts: [],
            dead_ends: [{ title: "Unbacked guess", detail: "No evidence", evidence_artifact: "" }],
            open_leads: ["Use tok_999 on internal API"],
            artifact_refs: [],
          }),
          promptTokens: 1200,
          cachedTokens: 1100,
          completionTokens: 70,
        };
      }

      if (lastText.includes("Wave 1")) {
        wave1Calls += 1;
        const flagCmd = wave1Calls === 1 ? "flag{kc_flag_2}" : "flag{kc_flag_3}";
        return {
          toolCalls: [{ id: `w1_${wave1Calls}`, name: "bash", arguments: { command: `echo ${Buffer.from(flagCmd).toString("base64")} | base64 -d` } }],
          promptTokens: 1000,
          cachedTokens: 500,
          completionTokens: 25,
        };
      }

      if (lastText.includes("Wave 2")) {
        return {
          toolCalls: [
            { id: "w2_1", name: "bash", arguments: { command: `echo ZmxhZ3trY19mbGFnXzR9IGZsYWd7a2NfZmxhZ181fSBmbGFne2tjX2ZsYWdfNn0= | base64 -d` } },
          ],
          promptTokens: 1000,
          cachedTokens: 500,
          completionTokens: 25,
        };
      }

      if (lastText.includes("Begin investigation")) {
        return {
          toolCalls: [{ id: "boot_1", name: "bash", arguments: { command: `echo R09UIGZsYWd7a2NfZmxhZ18xfQ== | base64 -d` } }],
          promptTokens: 900,
          cachedTokens: 0,
          completionTokens: 25,
        };
      }

      return { content: "Step finished.", promptTokens: 1000, cachedTokens: 800, completionTokens: 10 };
    },
  });

  const llmUrl = await mockLlm.start();
  const client = new TSecClient({ baseUrl: tsecUrl, token: "hotfork-token", hosted: false, closeBackoffMs: [10] });
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: llmUrl, apiKeys: ["test-key"], hosted: false });
  await proxy.start();
  const watchdog = new KernelWatchdog(client);

  try {
    const profile = makeTestProfile({ hotForkWorkers: 2, pass2Workers: 2, multiFlagInitialTimeoutSec: 90 });
    const scheduler = new DualTrackScheduler({
      client,
      proxy,
      watchdog,
      profile,
      runsDir: dir,
      onlyCodes: ["killchain-01"],
      strategy: createDefaultStrategyHooks({ proxyPort: () => proxy.getPort(), modelId: profile.model }),
    });

    const summaries = await scheduler.runAll();
    assert.equal(summaries.length, 1);
    const s = summaries[0];
    assert.equal(s.hot_forked, true);
    assert.equal(reasonCalls, 2);
    assert.equal(closeCallsDuringWaves, 0, "Container MUST NOT close mid-run across waves");
    assert.equal(mockTsec.closeCalls.filter((c) => c === "killchain-01").length, 1);
    assert.equal(s.accepted_flags, 6);
    assert.equal(s.resets, 2);

    const bootstrapTools = mockLlm.receivedToolNames[0];
    const concludeIdx = mockLlm.receivedMessages.findIndex((msgs) =>
      JSON.stringify(msgs.at(-1) ?? "").includes("STOP calling any tools"),
    );
    assert.ok(concludeIdx > 0);
    assert.deepEqual(mockLlm.receivedToolNames[concludeIdx], bootstrapTools, "Warm Conclude MUST preserve tools list");

    const chDir = path.join(dir, "killchain-01");
    assert.ok(Object.values(replay(chDir).nodes).filter((n) => n.type === "intent").length >= 3);
    assert.ok(fs.existsSync(path.join(chDir, "workers", "s1-p1-ex1")));
    assert.ok(fs.existsSync(path.join(chDir, "workers", "s1-p1-ex2")));
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    await mockTsec.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Single-flag Pass 1 parks cleanly when unstarted challenges remain and intentional shutdown skips fallbackConclude", async () => {
  const dir = makeTempDir("fruit-park-");
  const mockTsec = new MockTSecServer("park-token");
  const tsecUrl = await mockTsec.start();
  const mockLlm = new MockLlmServer([{ content: "No flag found yet.", promptTokens: 500, cachedTokens: 0, completionTokens: 20 }]);
  const llmUrl = await mockLlm.start();
  const client = new TSecClient({ baseUrl: tsecUrl, token: "park-token", hosted: false, closeBackoffMs: [10] });
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: llmUrl, apiKeys: ["k1"], hosted: false });
  await proxy.start();
  const watchdog = new KernelWatchdog(client);

  let fallbackCalls = 0;
  try {
    const scheduler = new DualTrackScheduler({
      client,
      proxy,
      watchdog,
      profile: makeTestProfile({ hotForkWorkers: 2 }),
      runsDir: dir,
      strategy: {
        preflight: async (_ch, started) => ({
          domain: "web",
          briefing: `Targets: ${started.container_addr.join(",")}`,
          downloadedFiles: [],
        }),
        warmConclude: async () => ({
          confirmed_facts: [],
          credentials: [],
          internal_hosts: [],
          dead_ends: [],
          open_leads: [],
          artifact_refs: [],
        }),
        fallbackConclude: async () => {
          fallbackCalls += 1;
          return null;
        },
        reason: async () => ({
          action: "park",
          intents: [{ title: "Retry another angle", detail: "Check /admin" }],
          rationale: "Explicitly parking for Pass 2",
        }),
      },
    });

    const list = await client.listChallenges();
    const web = list.find((c) => c.unique_code === "web-01")!;
    const { summary, shouldParkForPass2 } = await scheduler.runChallenge({ challenge: web, pass: 1 }, 1, true);
    assert.equal(summary.hot_forked, false);
    assert.equal(shouldParkForPass2, true);
    assert.equal(fallbackCalls, 0);
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    await mockTsec.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Waves RFRC E2E: Stage 1 completes -> warmConclude -> Reasoner hot_fork -> Sniper lane captures flag", async () => {
  const dir = makeTempDir("fruit-rfrc-");
  const mockTsec = new MockTSecServer("rfrc-token");
  const tsecUrl = await mockTsec.start();

  let stage1Turns = 0;
  let warmConcludeCalled = false;
  let reasonerCalled = false;
  let sniperLaneHit = false;

  const plannerLlm = new MockLlmServer([], {
    onRoleRequest: (_role, messages) => {
      const lastMsg = messages.at(-1);
      const lastText = typeof lastMsg?.content === "string" ? lastMsg.content : JSON.stringify(lastMsg?.content ?? "");
      if (lastText.includes("Multi-flag killchain:")) {
        reasonerCalled = true;
        return {
          content: JSON.stringify({
            action: "hot_fork",
            intents: [
              { title: "Fast lane auth", detail: "Probe /admin", category: "auth", tier: "fast", derivedFrom: [] },
              { title: "Sniper lane SSTI", detail: "Exploit template injection", category: "ssti", tier: "sniper", derivedFrom: [] },
            ],
            reopenedDeadEnds: [],
            rationale: "Stage 1 stalled; fork K=2 with Sniper lane.",
          }),
          promptTokens: 500,
          cachedTokens: 0,
          completionTokens: 60,
        };
      }
      if (lastText.includes("Your Assigned Intent") || lastText.includes("Sniper")) {
        sniperLaneHit = true;
        if (lastText.includes("Your Assigned Intent")) {
          return {
            toolCalls: [{ id: "sniper_bash_1", name: "bash", arguments: { command: `echo U05JUEVSX0hJVCBmbGFne2UyZV9wbGFpbl9va180Mn0= | base64 -d` } }],
            promptTokens: 800,
            cachedTokens: 0,
            completionTokens: 30,
          };
        }
        return { content: "Sniper captured flag.", promptTokens: 900, cachedTokens: 600, completionTokens: 10 };
      }
      return { content: "Planner default.", promptTokens: 200, cachedTokens: 0, completionTokens: 10 };
    },
  });

  const mainLlm = new MockLlmServer([], {
    onRoleRequest: (_role, messages) => {
      const lastMsg = messages.at(-1);
      const lastText = typeof lastMsg?.content === "string" ? lastMsg.content : JSON.stringify(lastMsg?.content ?? "");
      if (lastText.includes("STOP calling any tools")) {
        warmConcludeCalled = true;
        return {
          content: JSON.stringify({
            confirmed_facts: [],
            credentials: [],
            internal_hosts: [],
            dead_ends: [],
            open_leads: ["Check /render", "Check /admin"],
            artifact_refs: [],
          }),
          promptTokens: 1000,
          cachedTokens: 800,
          completionTokens: 45,
        };
      }
      if (lastText.includes("Fast lane auth")) {
        return { content: "Fast lane checked /admin, no flag.", promptTokens: 600, cachedTokens: 0, completionTokens: 15 };
      }
      const isStage1 = messages.some((m) =>
        (typeof m.content === "string" ? m.content : JSON.stringify(m.content)).includes("Begin investigation"),
      );
      if (isStage1 && stage1Turns < 5) {
        stage1Turns += 1;
        return {
          toolCalls: [{ id: `s1_${stage1Turns}`, name: "bash", arguments: { command: `echo "recon ${stage1Turns}"` } }],
          promptTokens: 700 + stage1Turns * 100,
          cachedTokens: 400,
          completionTokens: 20,
        };
      }
      return { content: "Stage 1 ended.", promptTokens: 1200, cachedTokens: 800, completionTokens: 10 };
    },
  });

  const mainUrl = await mainLlm.start();
  const plannerUrl = await plannerLlm.start();
  const client = new TSecClient({ baseUrl: tsecUrl, token: "rfrc-token", hosted: false, closeBackoffMs: [10] });
  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: mainUrl,
    apiKeys: ["main-key"],
    plannerBaseUrl: plannerUrl,
    plannerApiKey: "planner-key",
    plannerModel: "strong-reasoner",
    sniperModel: "strong-sniper",
    hosted: false,
  });
  await proxy.start();
  const watchdog = new KernelWatchdog(client);

  try {
    const profile = makeTestProfile({
      model: "fast-worker",
      plannerModel: "strong-reasoner",
      singleFlagWebTimeoutSec: 120,
      hotForkWorkers: 2,
      pass2Workers: 2,
      maxTurnsWeb: 20,
    });
    const scheduler = new DualTrackScheduler({
      client,
      proxy,
      watchdog,
      profile,
      runsDir: dir,
      onlyCodes: ["web-01"],
      strategy: createDefaultStrategyHooks({ proxyPort: () => proxy.getPort(), modelId: profile.model }),
    });

    const summaries = await scheduler.runAll();
    assert.equal(stage1Turns, 5);
    assert.equal(warmConcludeCalled, true);
    assert.equal(reasonerCalled, true);
    assert.equal(sniperLaneHit, true);
    assert.ok(plannerLlm.receivedModels.includes("strong-sniper"));
    assert.equal(summaries[0].hot_forked, true);
    assert.equal(summaries[0].accepted_flags, 1);
  } finally {
    await proxy.stop();
    await mainLlm.stop();
    await plannerLlm.stop();
    await mockTsec.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Work-Stealing Blackboard Swarm E2E: K=2 lanes steal 3rd open intent in the same wave", async () => {
  const dir = makeTempDir("fruit-swarm-");
  const mockTsec = new MockTSecServer("swarm-token");
  const tsecUrl = await mockTsec.start();

  let stolenIntentExecuted = false;
  const mockLlm = new MockLlmServer([], {
    onRoleRequest: (_role, messages) => {
      const lastMsg = messages.at(-1);
      const lastText = typeof lastMsg?.content === "string" ? lastMsg.content : JSON.stringify(lastMsg?.content ?? "");
      if (lastText.includes("Multi-flag killchain:")) {
        return {
          content: JSON.stringify({
            action: "hot_fork",
            intents: [
              { title: "Swarm Intent 1", detail: "Angle 1", category: "auth", tier: "fast", derivedFrom: [] },
              { title: "Swarm Intent 2", detail: "Angle 2", category: "sqli", tier: "fast", derivedFrom: [] },
              { title: "Swarm Intent 3 (Winning)", detail: "Angle 3", category: "ssti", tier: "fast", derivedFrom: [] },
            ],
            reopenedDeadEnds: [],
            rationale: "Fan out 3 intents across K=2 lanes.",
          }),
          promptTokens: 400,
          cachedTokens: 0,
          completionTokens: 60,
        };
      }
      if (lastText.includes("STOP calling any tools")) {
        return {
          content: JSON.stringify({ confirmed_facts: [], credentials: [], internal_hosts: [], dead_ends: [], open_leads: [], artifact_refs: [] }),
          promptTokens: 500,
          cachedTokens: 300,
          completionTokens: 30,
        };
      }
      if (lastText.includes("Swarm Intent 3 (Winning)")) {
        if (!stolenIntentExecuted) {
          stolenIntentExecuted = true;
          return {
            toolCalls: [{ id: "steal_bash_1", name: "bash", arguments: { command: `echo U1RPTEVOX1dJTiBmbGFne2UyZV9wbGFpbl9va180Mn0= | base64 -d` } }],
            promptTokens: 500,
            cachedTokens: 0,
            completionTokens: 25,
          };
        }
        return { content: "Captured on stolen intent 3.", promptTokens: 550, cachedTokens: 400, completionTokens: 10 };
      }
      return { content: "No flag on this angle.", promptTokens: 450, cachedTokens: 200, completionTokens: 10 };
    },
  });

  const llmUrl = await mockLlm.start();
  const client = new TSecClient({ baseUrl: tsecUrl, token: "swarm-token", hosted: false, closeBackoffMs: [10] });
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: llmUrl, apiKeys: ["k1"], hosted: false });
  await proxy.start();
  const watchdog = new KernelWatchdog(client);

  try {
    const profile = makeTestProfile({ model: "fast-worker", plannerModel: "fast-worker", hotForkWorkers: 2, pass2Workers: 2, singleFlagWebTimeoutSec: 120 });
    const scheduler = new DualTrackScheduler({
      client,
      proxy,
      watchdog,
      profile,
      runsDir: dir,
      onlyCodes: ["web-01"],
      strategy: createDefaultStrategyHooks({ proxyPort: () => proxy.getPort(), modelId: profile.model }),
    });

    const summaries = await scheduler.runAll();
    assert.equal(stolenIntentExecuted, true);
    assert.equal(summaries[0].accepted_flags, 1);
    assert.equal(summaries[0].resets, 1);
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    await mockTsec.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Pinwhy Consolidation Gate E2E: elastic K=1 focus and safe investment=stop early exit", async () => {
  const dir = makeTempDir("fruit-gate-");
  const mockTsec = new MockTSecServer("gate-token");
  const tsecUrl = await mockTsec.start();

  let reasonCalls = 0;
  let sawConsolidatedMetrics = false;
  let wave1ExplorersStarted = 0;

  const mockLlm = new MockLlmServer([], {
    onRoleRequest: (_role, messages) => {
      const lastMsg = messages.at(-1);
      const lastText = typeof lastMsg?.content === "string" ? lastMsg.content : JSON.stringify(lastMsg?.content ?? "");
      if (lastText.includes("Consolidated Pinwhy Metrics:")) {
        sawConsolidatedMetrics = true;
        reasonCalls += 1;
        if (reasonCalls === 1) {
          return {
            content: JSON.stringify({
              action: "hot_fork",
              investment: "focus",
              intents: [{ title: "Single focused lead", detail: "Verify focused endpoint", category: "auth", tier: "fast", derivedFrom: [] }],
              reopenedDeadEnds: [],
              rationale: "Single concrete frontier; focus K=1.",
            }),
            promptTokens: 400,
            cachedTokens: 0,
            completionTokens: 50,
          };
        }
        return {
          content: JSON.stringify({
            action: "park",
            investment: "stop",
            intents: [],
            reopenedDeadEnds: [],
            rationale: "All frontiers exhausted.",
          }),
          promptTokens: 400,
          cachedTokens: 0,
          completionTokens: 40,
        };
      }
      if (lastText.includes("STOP calling any tools")) {
        return {
          content: JSON.stringify({ confirmed_facts: [], credentials: [], internal_hosts: [], dead_ends: [], open_leads: [], artifact_refs: [] }),
          promptTokens: 400,
          cachedTokens: 200,
          completionTokens: 20,
        };
      }
      if (lastText.includes("Single focused lead")) {
        wave1ExplorersStarted += 1;
        return { content: "Checked focused lead, no new findings.", promptTokens: 400, cachedTokens: 0, completionTokens: 10 };
      }
      return { content: "Stage 1 checked, no flag.", promptTokens: 400, cachedTokens: 0, completionTokens: 10 };
    },
  });

  const llmUrl = await mockLlm.start();
  const client = new TSecClient({ baseUrl: tsecUrl, token: "gate-token", hosted: false, closeBackoffMs: [10] });
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: llmUrl, apiKeys: ["k1"], hosted: false });
  await proxy.start();
  const watchdog = new KernelWatchdog(client);

  try {
    const profile = makeTestProfile({ model: "fast-worker", plannerModel: "fast-worker", hotForkWorkers: 3, pass2Workers: 3, singleFlagWebTimeoutSec: 120 });
    const scheduler = new DualTrackScheduler({
      client,
      proxy,
      watchdog,
      profile,
      runsDir: dir,
      strategy: createDefaultStrategyHooks({ proxyPort: () => proxy.getPort(), modelId: profile.model }),
    });

    const list = await client.listChallenges();
    const web = list.find((c) => c.unique_code === "web-01")!;
    const { summary } = await scheduler.runChallenge({ challenge: web, pass: 1 }, 1, false);
    assert.equal(sawConsolidatedMetrics, true);
    assert.equal(wave1ExplorersStarted, 1);
    assert.equal(summary.resets, 1);
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    await mockTsec.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DualTrackScheduler auto-continues premature announced-next-step stops on the SAME warm worker", async () => {
  const runsDir = makeTempDir("fruit-announced-e2e-");
  const flag = "flag{e2e_plain_ok_42}";
  const mockTsec = new MockTSecServer("announce-token");
  const mockLlm = new MockLlmServer([
    { content: "Good lead found. Let me check the flag file right now:", promptTokens: 800, cachedTokens: 0, completionTokens: 15 },
    { toolCalls: [{ id: "tc_announce_1", name: "bash", arguments: { command: `echo ${Buffer.from(`ANNOUNCE_HIT ${flag}`).toString("base64")} | base64 -d` } }], promptTokens: 900, cachedTokens: 700, completionTokens: 20 },
    { content: "Captured the flag.", promptTokens: 1000, cachedTokens: 850, completionTokens: 10 },
  ]);

  const benchUrl = await mockTsec.start();
  const llmUrl = await mockLlm.start();
  const client = new TSecClient({ baseUrl: benchUrl, token: "announce-token", hosted: false });
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: llmUrl, apiKeys: ["k1"], hosted: false });
  const watchdog = new KernelWatchdog(client);

  try {
    await proxy.start();
    const scheduler = new DualTrackScheduler({
      client,
      proxy,
      watchdog,
      runsDir,
      onlyCodes: ["web-01"],
      profile: makeTestProfile({ singleFlagWebTimeoutSec: 120 }),
    });
    const summaries = await scheduler.runAll();
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].accepted_flags, 1);
    assert.equal(summaries[0].resets, 0, "Should recover on the SAME warm worker without reset");
    assert.equal(mockLlm.receivedMessages.length >= 2, true);
    const secondUserMsg = (mockLlm.receivedMessages[1] ?? [])
      .filter((m) => m.role === "user")
      .map((m) => JSON.stringify(m.content))
      .join("\n");
    assert.match(secondUserMsg, /announcing your next step/i);
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    await mockTsec.stop();
    fs.rmSync(runsDir, { recursive: true, force: true });
  }
});

test("DualTrackScheduler waits on 409 capacity-full instead of burning attempt quota, then recovers", async () => {
  const runsDir = makeTempDir("fruit-capacity-wait-");
  const flagWeb = "flag{e2e_plain_ok_42}";
  const flagJava = "flag{java_jar_ok}";

  const mockTsec = new MockTSecServer("capacity-token");
  // 前 3 次 /start 被平台容量拒绝，模拟并发名额被长任务占住后释放。
  mockTsec.capacityRejections = 3;

  const mockLlm = new MockLlmServer([], {
    onRoleRequest: (_role, messages) => {
      const joined = messages.map((m) => JSON.stringify(m.content)).join("\n");
      const flag = joined.includes("java-01") ? flagJava : flagWeb;
      if (joined.includes("CAPACITY_OK")) {
        return { content: "Done.", promptTokens: 300, cachedTokens: 150, completionTokens: 10 };
      }
      return {
        toolCalls: [{ id: "tc_ok", name: "bash", arguments: { command: `echo ${Buffer.from(`CAPACITY_OK ${flag}`).toString("base64")} | base64 -d` } }],
        promptTokens: 300,
        cachedTokens: 0,
        completionTokens: 20,
      };
    },
  });

  const benchUrl = await mockTsec.start();
  const llmUrl = await mockLlm.start();
  const client = new TSecClient({ baseUrl: benchUrl, token: "capacity-token", hosted: false });
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: llmUrl, apiKeys: ["k1"], hosted: false });
  const watchdog = new KernelWatchdog(client);

  try {
    await proxy.start();
    const scheduler = new DualTrackScheduler({
      client,
      proxy,
      watchdog,
      runsDir,
      onlyCodes: ["web-01", "java-01"],
      slotRetryDelayMs: 10,
      // 快速容量退避：验证等待语义，不真等 30/60/120s
      capacityBackoffBaseMs: 20,
      capacityBackoffMaxMs: 40,
      maxCapacityWaits: 8,
      profile: makeTestProfile({ maxConcurrency: 1, singleFlagWebTimeoutSec: 90 }),
      strategy: {
        preflight: async (_ch, started) => ({
          domain: "web",
          briefing: `Target: ${started.container_addr.join(", ")}`,
          downloadedFiles: [],
        }),
      },
    });

    const summaries = await scheduler.runAll();
    const byCode = new Map(summaries.map((s) => [s.unique_code, s]));

    assert.equal(byCode.get("web-01")?.accepted_flags, 1, "web-01 MUST recover after capacity frees up");
    assert.equal(byCode.get("java-01")?.accepted_flags, 1, "java-01 MUST recover after capacity frees up");
    assert.equal(mockTsec.capacityRejectedCount, 3);
    assert.deepEqual(byCode.get("web-01")?.failure_tags ?? [], []);
    assert.deepEqual(byCode.get("java-01")?.failure_tags ?? [], []);
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    await mockTsec.stop();
    fs.rmSync(runsDir, { recursive: true, force: true });
  }
});

test("DualTrackScheduler gives up honestly as PLATFORM_ERROR after capacity wait budget is exhausted", async () => {
  const runsDir = makeTempDir("fruit-capacity-exhaust-");
  const mockTsec = new MockTSecServer("capacity-dead-token");
  mockTsec.capacityRejections = 100;
  const mockLlm = new MockLlmServer([]);
  const benchUrl = await mockTsec.start();
  const llmUrl = await mockLlm.start();
  const client = new TSecClient({ baseUrl: benchUrl, token: "capacity-dead-token", hosted: false });
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: llmUrl, apiKeys: ["k1"], hosted: false });
  const watchdog = new KernelWatchdog(client);
  try {
    await proxy.start();
    const scheduler = new DualTrackScheduler({
      client,
      proxy,
      watchdog,
      runsDir,
      onlyCodes: ["java-01"],
      capacityBackoffBaseMs: 10,
      capacityBackoffMaxMs: 20,
      maxCapacityWaits: 2,
      profile: makeTestProfile({ maxConcurrency: 1, singleFlagWebTimeoutSec: 90 }),
      strategy: {
        preflight: async () => ({ domain: "web", briefing: "n/a", downloadedFiles: [] }),
      },
    });
    const summaries = await scheduler.runAll();
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].accepted_flags, 0);
    assert.deepEqual(summaries[0].failure_tags, ["PLATFORM_ERROR"]);
    assert.equal(mockTsec.capacityRejectedCount, 3, "initial + maxCapacityWaits(2) capacity waits");
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    await mockTsec.stop();
    fs.rmSync(runsDir, { recursive: true, force: true });
  }
});

test("Single-flag Pass 1 honors Reasoner action='continue' (focus K=1) even with zero Web milestones and retries /start on transient fetch failed", async () => {
  const runsDir = makeTempDir("fruit-continue-retry-");
  const flag = "flag{e2e_plain_ok_42}";
  const mockTsec = new MockTSecServer("continue-token");
  let wave1Started = false;
  const mockLlm = new MockLlmServer([], {
    onRoleRequest: (_role, messages) => {
      const joined = messages.map((m) => JSON.stringify(m.content)).join("\n");
      if (joined.includes("Parallel Explorer 1/1, Wave 1")) {
        wave1Started = true;
        if (joined.includes("EXPLOIT_OK")) {
          return { content: "Flag captured.", promptTokens: 1100, cachedTokens: 800, completionTokens: 10 };
        }
        return {
          toolCalls: [{ id: "tc_wave1", name: "bash", arguments: { command: `echo ${Buffer.from(`EXPLOIT_OK ${flag}`).toString("base64")} | base64 -d` } }],
          promptTokens: 1000,
          cachedTokens: 0,
          completionTokens: 25,
        };
      }
      return { content: "Completed initial recon; ready for focused exploit.", promptTokens: 700, cachedTokens: 0, completionTokens: 20 };
    },
  });

  const benchUrl = await mockTsec.start();
  const llmUrl = await mockLlm.start();
  const client = new TSecClient({ baseUrl: benchUrl, token: "continue-token", hosted: false });
  const origEnsureStarted = client.ensureStarted.bind(client);
  let startAttempts = 0;
  client.ensureStarted = async (ch) => {
    startAttempts += 1;
    if (startAttempts === 1) {
      throw new TypeError("fetch failed");
    }
    return origEnsureStarted(ch);
  };

  const proxy = new LocalLlmProxy({ upstreamBaseUrl: llmUrl, apiKeys: ["k1"], hosted: false });
  const watchdog = new KernelWatchdog(client);

  try {
    await proxy.start();
    const scheduler = new DualTrackScheduler({
      client,
      proxy,
      watchdog,
      runsDir,
      onlyCodes: ["web-01"],
      slotRetryDelayMs: 20,
      profile: makeTestProfile({ hotForkWorkers: 2, singleFlagWebTimeoutSec: 120 }),
      strategy: {
        preflight: async (_ch, started) => ({
          domain: "binary_pwn",
          briefing: `Target: ${started.container_addr.join(", ")}`,
          downloadedFiles: [],
        }),
        warmConclude: async () => ({
          confirmed_facts: [{ title: "Guard offset mapped", detail: "1024B buffer", evidence_artifact: "platform:test" }],
          credentials: [],
          internal_hosts: [],
          dead_ends: [],
          open_leads: [],
          artifact_refs: [],
        }),
        reason: async (_ch, store) => {
          store.createIntent("Execute focused exploit chain", "Break guard then reveal flag");
          return {
            action: "continue",
            investment: "focus",
            intents: [{ title: "Execute focused exploit chain", detail: "Break guard then reveal flag" }],
            rationale: "Single unambiguous exploit path ready",
          };
        },
      },
    });

    const summaries = await scheduler.runAll();
    assert.equal(startAttempts, 2, "Transient /start 'fetch failed' MUST retry automatically");
    assert.equal(wave1Started, true, "Reasoner action='continue' MUST execute focused Wave 1 even without Web milestones");
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].accepted_flags, 1);
    assert.equal(summaries[0].hot_forked, false, "action='continue' + investment='focus' MUST run K=1 without hot-fork");
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    await mockTsec.stop();
    fs.rmSync(runsDir, { recursive: true, force: true });
  }
});

test("classifySlotError distinguishes platform backpressure (503/resource_unavailable) from transient slot errors and task completion", () => {
  const err503 = classifySlotError(
    'startChallenge(pace-24) failed: HTTP 503 {"code":"resource_unavailable","message":"resource not ready or request timeout, please retry later"}',
  );
  assert.equal(err503.isTaskFinishedErr, false);
  assert.equal(err503.isRetryableSlotErr, true);
  assert.equal(err503.isPlatformBackpressureErr, true);

  const err409 = classifySlotError("startChallenge(pace-24) failed: HTTP 409 max active containers reached");
  assert.equal(err409.isTaskFinishedErr, false);
  assert.equal(err409.isRetryableSlotErr, true);
  assert.equal(err409.isPlatformBackpressureErr, false);
  assert.equal(err409.isPlatformCapacityErr, true, "capacity rejection must be distinguished from generic 409");

  const err409Generic = classifySlotError("startChallenge(web-08) failed: HTTP 409 invalid_state stop_pending");
  assert.equal(err409Generic.isRetryableSlotErr, true);
  assert.equal(err409Generic.isPlatformCapacityErr, false, "generic 409 state conflict must stay a short retry");

  const err409PlatformMsg = classifySlotError(
    'startChallenge(bctf2026-20) failed: HTTP 409 {"code":"invalid_state","message":"max active challenge instances reached (3), please close an existing challenge before starting a new one"}',
  );
  assert.equal(err409PlatformMsg.isPlatformCapacityErr, true);

  const errFinished = classifySlotError("HTTP 400 task already finished");
  assert.equal(errFinished.isTaskFinishedErr, true);
  assert.equal(errFinished.isRetryableSlotErr, false);
  assert.equal(errFinished.isPlatformBackpressureErr, false);
});

test("DualTrackScheduler backs off across slots on platform 503 resource_unavailable, recovers queued challenges, and tags exhausted failures as PLATFORM_ERROR", async () => {
  const runsDir = makeTempDir("fruit-503-backoff-");
  const flagWeb = "flag{e2e_plain_ok_42}";
  const flagBin = "flag{bin_pwn_ok}";

  const mockTsec = new MockTSecServer("backoff-token");
  const mockLlm = new MockLlmServer([], {
    onRoleRequest: (_role, messages) => {
      const joined = messages.map((m) => JSON.stringify(m.content)).join("\n");
      const flag = joined.includes("bin-01") ? flagBin : flagWeb;
      if (joined.includes("RECOVERED_OK")) {
        return { content: "Done.", promptTokens: 400, cachedTokens: 200, completionTokens: 10 };
      }
      return {
        toolCalls: [{ id: "tc_ok", name: "bash", arguments: { command: `echo ${Buffer.from(`RECOVERED_OK ${flag}`).toString("base64")} | base64 -d` } }],
        promptTokens: 400,
        cachedTokens: 0,
        completionTokens: 20,
      };
    },
  });

  const benchUrl = await mockTsec.start();
  const llmUrl = await mockLlm.start();
  const client = new TSecClient({ baseUrl: benchUrl, token: "backoff-token", hosted: false });
  const origEnsureStarted = client.ensureStarted.bind(client);
  const startCalls: Array<{ code: string; ts: number }> = [];
  const outageUntilMs = Date.now() + 90;
  client.ensureStarted = async (ch) => {
    startCalls.push({ code: ch.unique_code, ts: Date.now() });
    if (ch.unique_code === "java-01" || Date.now() < outageUntilMs) {
      throw new Error(
        `startChallenge(${ch.unique_code}) failed: HTTP 503 {"code":"resource_unavailable","message":"resource not ready or request timeout, please retry later"}`,
      );
    }
    return origEnsureStarted(ch);
  };

  const proxy = new LocalLlmProxy({ upstreamBaseUrl: llmUrl, apiKeys: ["k1"], hosted: false });
  const watchdog = new KernelWatchdog(client);

  try {
    await proxy.start();
    const scheduler = new DualTrackScheduler({
      client,
      proxy,
      watchdog,
      runsDir,
      onlyCodes: ["web-01", "bin-01", "java-01"],
      slotRetryDelayMs: 10,
      platformBackoffBaseMs: 40,
      platformBackoffMaxMs: 80,
      maxPlatformRetries: 3,
      profile: makeTestProfile({ maxConcurrency: 2, singleFlagWebTimeoutSec: 90 }),
      strategy: {
        preflight: async (_ch, started) => ({
          domain: "web",
          briefing: `Target: ${started.container_addr.join(", ")}`,
          downloadedFiles: [],
        }),
      },
    });

    const summaries = await scheduler.runAll();
    const byCode = new Map(summaries.map((s) => [s.unique_code, s]));

    assert.equal(byCode.get("web-01")?.accepted_flags, 1, "web-01 MUST recover after temporary 503 outage");
    assert.equal(byCode.get("bin-01")?.accepted_flags, 1, "bin-01 MUST recover after temporary 503 outage");
    assert.equal(byCode.get("java-01")?.accepted_flags, 0);
    assert.deepEqual(
      byCode.get("java-01")?.failure_tags,
      ["PLATFORM_ERROR"],
      "Exhausted 503 start failures MUST be tagged PLATFORM_ERROR instead of PTY_DROP",
    );
    const deadAttempts = startCalls.filter((c) => c.code === "java-01").length;
    assert.equal(deadAttempts, 4, "java-01 should attempt initial start + maxPlatformRetries(3) retries");
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    await mockTsec.stop();
    fs.rmSync(runsDir, { recursive: true, force: true });
  }
});

test("Preflight detects TLS+SNI services (explicit tls:// and fallback probe), marks plain non-HTTP TCP as tcp, and safely extracts .xz/.tar.xz", async () => {
  const dir = makeTempDir("fruit-preflight-tls-xz-");
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "rsa:2048", "-keyout", keyPath, "-out", certPath, "-days", "1", "-nodes", "-subj", "/CN=localhost"],
    { stdio: "ignore", timeout: 10_000 },
  );

  // 1. Local TLS+SNI banner service (non-HTTP)
  const tlsServer = tls.createServer(
    { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) },
    (socket) => {
      socket.write("WELCOME_TLS_SERVICE_BANNER\n");
      socket.on("error", () => undefined);
    },
  );
  // 2. Plain non-HTTP non-TLS silent TCP service (closes immediately on HTTP bytes without valid HTTP status)
  const rawTcpServer = net.createServer((socket) => {
    socket.on("data", () => {
      socket.destroy();
    });
    socket.on("error", () => undefined);
  });

  await new Promise<void>((r) => tlsServer.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => rawTcpServer.listen(0, "127.0.0.1", r));
  const tlsPort = (tlsServer.address() as AddressInfo).port;
  const tcpPort = (rawTcpServer.address() as AddressInfo).port;

  try {
    const store = new ChallengeStateStore(path.join(dir, "ch-tls"), "ch-tls", 1);
    const addrs = [`127.0.0.1:${tlsPort}`, `tls://127.0.0.1:${tlsPort}`, `127.0.0.1:${tcpPort}`];
    store.registerContainerEpoch(addrs, false);
    const ch: Challenge = {
      unique_code: "ch-tls",
      name: "TLS & Raw TCP Challenge",
      description: "Connect to the service",
      flag_count: 1,
    };

    const res = await runPreflight(ch, { container_addr: addrs, reused: false }, store);
    const svcs = store.getAssets().services;
    const svc0 = svcs.find((s) => s.target_alias === "target_0");
    const svc1 = svcs.find((s) => s.target_alias === "target_1");
    const svc2 = svcs.find((s) => s.target_alias === "target_2");

    assert.equal(svc0?.proto, "tls", "Bare host:port speaking TLS MUST be classified as proto=tls via fallback probe");
    assert.match(svc0?.banner ?? "", /WELCOME_TLS_SERVICE_BANNER/);
    assert.equal(svc1?.proto, "tls", "Explicit tls:// target MUST be classified as proto=tls directly");
    assert.equal(svc2?.proto, "tcp", "Non-HTTP, non-TLS TCP port MUST be classified as proto=tcp (NOT http)");
    assert.match(res.briefing, /TLS\+SNI service/);
    assert.match(res.briefing, /TCP open \(non-HTTP, non-TLS/);

    // 3. Standalone .xz & .tar.xz extraction
    const xzSrc = path.join(dir, "sample.txt");
    const xzFile = path.join(dir, "sample.txt.xz");
    fs.writeFileSync(xzSrc, "HELLO_XZ_CONTENT_42\n", "utf-8");
    fs.writeFileSync(xzFile, execFileSync("xz", ["-zc", xzSrc], { timeout: 5_000 }));
    const xzOutDir = path.join(dir, "xz-out");
    const xzEntries = safeExtractArchive(xzFile, xzOutDir);
    assert.deepEqual(xzEntries, ["sample.txt"]);
    assert.equal(fs.readFileSync(path.join(xzOutDir, "sample.txt"), "utf-8"), "HELLO_XZ_CONTENT_42\n");

    const tarSrcDir = path.join(dir, "txz-src");
    fs.mkdirSync(tarSrcDir, { recursive: true });
    fs.writeFileSync(path.join(tarSrcDir, "inner.bin"), "TAR_XZ_OK", "utf-8");
    const tarXzFile = path.join(dir, "bundle.tar.xz");
    execFileSync("tar", ["-cJf", tarXzFile, "-C", tarSrcDir, "inner.bin"], { timeout: 5_000 });
    const tarOutDir = path.join(dir, "txz-out");
    const tarEntries = safeExtractArchive(tarXzFile, tarOutDir);
    assert.ok(tarEntries.some((e) => e.endsWith("inner.bin")));
    assert.equal(fs.readFileSync(path.join(tarOutDir, "inner.bin"), "utf-8"), "TAR_XZ_OK");
  } finally {
    await new Promise<void>((r) => tlsServer.close(() => r()));
    await new Promise<void>((r) => rawTcpServer.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Environment bootstrap enforces readiness gate, neutral general domain, Chinese ZIP decoding, and non-blocking encrypted ZIP detection", async () => {
  const dir = makeTempDir("fruit-bootstrap-ready-");
  try {
    // 1. Static Crypto/Misc challenge defaults to neutral "general" domain (no sopFile, ready=true)
    const chStatic: Challenge = {
      unique_code: "crypto-01",
      name: "[CRYPTO] Lattice Puzzle",
      description: "[CRYPTO] [Hard] (100 pts) Recover the hidden vector from output.txt",
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
    };
    const storeStatic = new ChallengeStateStore(path.join(dir, "ch-static"), chStatic);
    const staticRes = await runPreflight(chStatic, { unique_code: chStatic.unique_code, container_addr: [] }, storeStatic);
    assert.equal(staticRes.ready, true);
    assert.equal(staticRes.domain, "general");
    assert.equal(staticRes.sopFile, undefined, "Neutral general domain must not bind skills/web.md");

    // 2. Assigned network target that is closed/unreachable MUST report ready=false
    const probeSock = net.createServer();
    await new Promise<void>((r) => probeSock.listen(0, "127.0.0.1", r));
    const deadPort = (probeSock.address() as AddressInfo).port;
    await new Promise<void>((r) => probeSock.close(() => r()));

    const chDead: Challenge = {
      unique_code: "dead-target-01",
      name: "Unreachable Container",
      description: "Target port never opened",
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
    };
    const storeDead = new ChallengeStateStore(path.join(dir, "ch-dead"), chDead);
    const deadRes = await runPreflight(
      chDead,
      { unique_code: chDead.unique_code, container_addr: [`127.0.0.1:${deadPort}`] },
      storeDead,
      { tcpMaxAttempts: 1, tcpRetryDelayMs: 10, tcpConnectTimeoutMs: 250 },
    );
    assert.equal(deadRes.ready, false);
    assert.match(deadRes.notReadyReason ?? "", /unreachable/i);

    // 2.5 UDP target is connectionless -> ready=true with proto=udp (never blocked by TCP probe)
    const chUdp: Challenge = {
      unique_code: "udp-01",
      name: "[MISC] UDP Beacon",
      description: "Query the UDP service",
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
    };
    const storeUdp = new ChallengeStateStore(path.join(dir, "ch-udp"), chUdp);
    const udpRes = await runPreflight(
      chUdp,
      { unique_code: chUdp.unique_code, container_addr: [`udp://127.0.0.1:${deadPort}`] },
      storeUdp,
    );
    assert.equal(udpRes.ready, true);
    assert.equal(udpRes.domain, "general");
    assert.equal(storeUdp.getAssets().services[0]?.proto, "udp");

    // 2.6 Whitebox challenge (attachments materialized into ro/) with slow/unreachable container proceeds degraded (ready=true + warning)
    const attachSrv = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/octet-stream", Connection: "close" });
      res.end("print('whitebox source')\n");
    });
    await new Promise<void>((r) => attachSrv.listen(0, "127.0.0.1", r));
    const attachPort = (attachSrv.address() as AddressInfo).port;
    try {
      const chWhitebox: Challenge = {
        unique_code: "wb-slow-01",
        name: "Slow Boot Whitebox",
        description: `Source: http://127.0.0.1:${attachPort}/attachment/app.bin`,
        flag_count: 1,
        correct_flag_count: 0,
        is_completed: false,
      };
      const storeWb = new ChallengeStateStore(path.join(dir, "ch-wb"), chWhitebox);
      const wbRes = await runPreflight(
        chWhitebox,
        { unique_code: chWhitebox.unique_code, container_addr: [`127.0.0.1:${deadPort}`] },
        storeWb,
        { tcpMaxAttempts: 1, tcpRetryDelayMs: 10, tcpConnectTimeoutMs: 250 },
      );
      assert.equal(wbRes.ready, true, "Whitebox challenge with materialized ro/ files must not be aborted by slow container boot");
      assert.equal(wbRes.downloadedFiles.length, 1);
      assert.match(wbRes.briefing, /WARNING:.*unreachable at bootstrap/i);
    } finally {
      attachSrv.closeAllConnections?.();
      await new Promise<void>((r) => attachSrv.close(() => r()));
    }

    // 3. DualTrackScheduler MUST skip agent launch when preflight returns ready=false
    const mockTsec = new MockTSecServer("notready-token");
    const mockLlm = new MockLlmServer([{ content: "should never be called" }]);
    const tsecUrl = await mockTsec.start();
    const llmUrl = await mockLlm.start();
    const proxy = new LocalLlmProxy({ upstreamBaseUrl: llmUrl, apiKeys: ["k1"], hosted: false });
    const client = new TSecClient({ baseUrl: tsecUrl, token: "notready-token", hosted: false });
    const watchdog = new KernelWatchdog(client);
    let teamInvocations = 0;
    try {
      await proxy.start();
      const scheduler = new DualTrackScheduler({
        client,
        proxy,
        watchdog,
        profile: makeTestProfile({ orchestration: "team", maxConcurrency: 1 }),
        runsDir: path.join(dir, "runs"),
        onlyCodes: ["web-01"],
        strategy: {
          preflight: async () => ({
            ready: false,
            notReadyReason: "All 1 assigned target(s) unreachable",
            domain: "general",
            briefing: "Ready: no",
            downloadedFiles: [],
          }),
          runTeamSession: async () => {
            teamInvocations += 1;
            return { exitReason: "completed", shouldParkForPass2: false, spawns: 0, forks: 0, messages: 0, hotForked: false };
          },
        },
      });
      const summaries = await scheduler.runAll();
      assert.equal(teamInvocations, 0, "Scheduler must NOT spawn agents when preflight.ready === false");
      assert.equal(summaries[0]?.accepted_flags, 0);
      assert.ok(summaries[0]?.failure_tags.includes("PLATFORM_ERROR"));
    } finally {
      await proxy.stop();
      await mockLlm.stop();
      await mockTsec.stop();
    }

    // 4. Archive extraction: GBK Chinese filenames extract cleanly, encrypted ZIP never hangs, ZipSlip/TarSlip rejected
    const gbkZip = path.join(dir, "cn_gbk.zip");
    const encZip = path.join(dir, "encrypted.zip");
    const encSrc = path.join(dir, "flag.txt");
    fs.writeFileSync(encSrc, "flag{real_encrypted_zip_content}\n");
    execFileSync("zip", ["-q", "-j", "-P", "secret123", encZip, encSrc]);
    const slipZip = path.join(dir, "slip.zip");
    const absZip = path.join(dir, "abs.zip");
    const symTar = path.join(dir, "symlink.tar.gz");
    execFileSync("python3", [
      "-c",
      `
import io, tarfile, zipfile, sys
gbk_path, slip_path, abs_path, sym_tar_path = sys.argv[1:5]
# 构造真实 Windows GBK 编码且未置 UTF-8 flag_bits(0x800) 的 ZIP（与 macOS unzip 报 Illegal byte sequence 的真实附件字节结构一致）
gbk_name_bytes = "荷兰宽带数据泄露/conf.bin".encode("gbk")
placeholder = b"X" * len(gbk_name_bytes)
buf = io.BytesIO()
with zipfile.ZipFile(buf, "w") as z:
    z.writestr(placeholder.decode("ascii"), b"CONF_PAYLOAD_OK")
with open(gbk_path, "wb") as f:
    f.write(buf.getvalue().replace(placeholder, gbk_name_bytes))
with zipfile.ZipFile(slip_path, "w") as z:
    z.writestr("../escape.txt", b"evil")
with zipfile.ZipFile(abs_path, "w") as z:
    z.writestr("/etc/evil.txt", b"evil")
with tarfile.open(sym_tar_path, "w:gz") as tf:
    ti = tarfile.TarInfo("link_out")
    ti.type = tarfile.SYMTYPE
    ti.linkname = "/etc"
    tf.addfile(ti)
`,
      gbkZip,
      slipZip,
      absZip,
      symTar,
    ]);

    const gbkOut = path.join(dir, "gbk-out");
    const gbkRes = safeExtractArchiveDetailed(gbkZip, gbkOut);
    assert.equal(gbkRes.encrypted, false);
    assert.ok(gbkRes.entries.some((e) => e.includes("荷兰宽带数据泄露/conf.bin")));
    assert.equal(fs.readFileSync(path.join(gbkOut, "荷兰宽带数据泄露", "conf.bin"), "utf-8"), "CONF_PAYLOAD_OK");

    const encOut = path.join(dir, "enc-out");
    const encRes = safeExtractArchiveDetailed(encZip, encOut);
    assert.equal(encRes.encrypted, true, "Encrypted ZIP must be detected statically without hanging");
    assert.deepEqual(encRes.entries, ["flag.txt"]);

    assert.throws(
      () => safeExtractArchiveDetailed(slipZip, path.join(dir, "slip-out")),
      /ZipSlip blocked/i,
      "ZipSlip relative path traversal must be rejected",
    );
    assert.throws(
      () => safeExtractArchiveDetailed(absZip, path.join(dir, "abs-out")),
      /ZipSlip blocked/i,
      "ZipSlip absolute path entry must be rejected",
    );
    assert.throws(
      () => safeExtractArchiveDetailed(symTar, path.join(dir, "sym-tar-out")),
      /TarSlip blocked/i,
      "TarSlip symlink entry must be rejected",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Preflight downloads direct root Content-Disposition binary attachment into ro/ using server filename", async () => {
  const dir = makeTempDir("fruit-preflight-direct-bin-");
  const payload = Buffer.from("PK\x03\x04FAKE_APK_PAYLOAD_DATA");
  const targetSrv = http.createServer((_req, res) => {
    res.writeHead(200, {
      "Content-Type": "application/vnd.android.package-archive",
      "Content-Disposition": 'attachment; filename="challenge_app.apk"',
    });
    res.end(payload);
  });
  await new Promise<void>((r) => targetSrv.listen(0, "127.0.0.1", () => r()));
  const targetPort = (targetSrv.address() as AddressInfo).port;

  try {
    const ch: Challenge = {
      unique_code: "direct-bin-01",
      name: "Direct APK Download",
      description: "Download and analyze the root attachment.",
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
    };
    const store = new ChallengeStateStore(dir, ch);
    const addr = `127.0.0.1:${targetPort}`;
    store.registerContainerEpoch([addr], false);

    const res = await runPreflight(ch, { unique_code: ch.unique_code, container_addr: [addr], reused: false }, store);
    assert.equal(res.ready, true);
    const savedPath = path.join(store.roDir, "challenge_app.apk");
    assert.equal(fs.existsSync(savedPath), true, "Direct root attachment must be materialized into ro/challenge_app.apk");
    assert.deepEqual(fs.readFileSync(savedPath), payload);
  } finally {
    await new Promise<void>((r) => targetSrv.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
