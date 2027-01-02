import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { evaluateWaveDecision } from "../src/kernel/runtime/attempt_control.js";
import { computeChallengeProgress, inferDomain } from "../src/kernel/accounting/mission_accounting.js";
import { detectImageMimeType } from "../src/kernel/llm/vision.js";
import { parseCliArgs } from "../src/runners/cli.js";
import {
  executePtyAction,
  killSharedPtyServer,
  listSharedPtySessions,
  sharedTmuxSocketName,
} from "../src/kernel/runtime/pty_tool.js";
import {
  appendRunEvent,
  formatChallengeInspectReport,
  reconstructSummariesFromRunDir,
  writeRunSummary,
} from "../src/kernel/observability/report.js";
import { ChallengeStateStore, partitionHotColdNodes } from "../src/kernel/state/state_store.js";
import {
  compactEventMessage,
  displayWidth,
  formatDuration,
  formatScopeCol,
  formatTokens,
  formatToolAction,
  maskSecret,
  middleTruncateToWidth,
  renderDashboardLines,
  renderProgressBar,
  sanitizeInlineText,
  shortDomainTag,
  shortWorkerLabel,
  TerminalUI,
} from "../src/kernel/observability/ui.js";
import {
  checkCommandScope,
  isForbiddenTarget,
  isFrameworkMetaNoise,
  sanitizeBoardWrite,
} from "../src/kernel/state/verifier_gate.js";
import { ingestConcludeReport, parseConcludeJson, runWarmConclude } from "../src/strategy/conclude.js";
import type { PiRpcWorker } from "../src/kernel/runtime/pi_runner.js";
import {
  formatDomainToolsForBriefing,
  loadToolManifest,
  probeToolCapabilities,
  summarizeMissingTier1Capabilities,
  verifyCliBinIdentity,
} from "../src/strategy/preflight/capabilities.js";
import { resolveInitialDomain } from "../src/strategy/preflight/index.js";
import { replay as replayGraph } from "../src/vendor/pinwhy-core/lib/core.js";
import { makeTempDir } from "./helpers.js";

test("Pinwhy evidence gate, native intent lifecycle, TEAM SYNC, and gateway/scope invariants", () => {
  const dir = makeTempDir("fruit-state-");
  try {
    const store = new ChallengeStateStore(dir, {
      unique_code: "intranet-01",
      name: "Intranet Pivot",
      description: "Test challenge",
      flag_count: 2,
      correct_flag_count: 0,
      is_completed: false,
    });

    assert.equal(store.registerContainerEpoch(["10.10.0.5:8080"]), 1);
    assert.deepEqual(store.getActiveTargets(), ["10.10.0.5:8080"]);

    // Confirmed node without real evidence MUST downgrade to hypothesis
    const downgraded = store.recordValidatedNode({
      type: "fact",
      title: "Login returns 500 so auth is unreachable",
      status: "confirmed",
      evidence_artifact: "",
    });
    assert.equal(downgraded.downgraded, true);
    assert.equal(downgraded.node.type, "hypothesis");
    assert.equal(downgraded.node.confidence, "suspected");

    // Confirmed node with real artifact succeeds
    const evFile = path.join(store.artifactsDir, "resp.log");
    fs.writeFileSync(evFile, "HTTP/1.1 200 OK\nSQL syntax error");
    const confirmed = store.recordValidatedNode({
      type: "fact",
      title: "Confirmed SQLi on /login",
      status: "confirmed",
      evidence_artifact: evFile,
    });
    assert.equal(confirmed.downgraded, false);
    assert.equal(confirmed.node.type, "fact");

    // Native intent lifecycle + openIntentCount + finishIntent preserves original metadata
    assert.equal(store.openIntentCount(), 0);
    const intent = store.createIntent(
      "Exploit SQLi on /login",
      "[category=sqli] [tier=sniper] Extract admin creds",
      [confirmed.node.id],
    );
    store.createIntent("Second intent", "Check backup path");
    assert.equal(store.openIntentCount(), 2);

    const claimed = store.claimNextOpenIntent("w1");
    assert.equal(claimed?.id, intent.id);
    assert.equal(claimed?.status, "active");
    assert.equal(store.openIntentCount(), 1);

    // Gateway hard-blacklist + entry target IP ignored + valid host triggers TEAM SYNC
    const gwRes = store.upsertInternalHost(
      { ip: "172.19.0.1", source: "default via 172.19.0.1" },
      "w1",
      { proxyPort: 45678 },
    );
    assert.equal(gwRes.accepted, false);
    assert.ok(store.getAssets().forbidden_hosts.includes("172.19.0.1"));

    const entryRes = store.upsertInternalHost(
      { ip: "10.10.0.5", source: "sniffer:bash" },
      "w1",
      { proxyPort: 45678 },
    );
    assert.equal(entryRes.accepted, false);
    assert.equal(entryRes.reason, "entry_target_ip_ignored");

    const okHost = store.upsertInternalHost(
      { ip: "172.19.0.12", source: "arp-scan", ports: [8080] },
      "w1",
      { proxyPort: 45678 },
    );
    assert.equal(okHost.accepted, true);
    const syncForW2 = store.drainTeamSync("w2");
    assert.equal(syncForW2.length, 1);
    assert.match(syncForW2[0], /172\.19\.0\.12/);

    // Scope guard boundaries: blocks proxyPort, .1 gateway, sibling IPs; allows local tunnel port
    assert.equal(isForbiddenTarget("http://127.0.0.1:45678/v1/models", { proxyPort: 45678 }).forbidden, true);
    assert.equal(isForbiddenTarget("http://127.0.0.1:10808", { proxyPort: 45678 }).forbidden, false);
    assert.equal(checkCommandScope("curl http://172.20.0.1:8080/api/v1/ranges", { proxyPort: 45678 }).forbidden, true);
    assert.equal(
      checkCommandScope("curl --socks5 127.0.0.1:10808 http://172.20.0.5/", { proxyPort: 45678 }).forbidden,
      false,
    );
    assert.equal(
      checkCommandScope("curl -s http://10.0.0.129:5000/", { proxyPort: 9999, extraForbidden: ["10.0.0.129"] })
        .forbidden,
      true,
    );

    // Rejects missing evidence and worker SIGTERM exit-143 meta noise
    assert.equal(sanitizeBoardWrite({ type: "fact", title: "x", status: "dead" }, dir).downgraded, true);
    assert.equal(
      sanitizeBoardWrite(
        {
          type: "fact",
          title: "Worker died with exit code 143",
          status: "confirmed",
          evidence_artifact: "Worker terminated by SIGTERM exit 143",
        },
        dir,
      ).downgraded,
      true,
    );

    // finishIntent removes intent from active snapshot while preserving original detail & appending [Result]
    store.finishIntent(intent.id, "done", "Completed by s1-p1-ex1");
    const finishedNode = replayGraph(dir).nodes[intent.id];
    assert.equal(finishedNode?.status, "done");
    assert.match(String(finishedNode?.detail ?? ""), /\[category=sqli\] \[tier=sniper\] Extract admin creds/);
    assert.match(String(finishedNode?.detail ?? ""), /\[Result\] Completed by s1-p1-ex1/);

    store.addGlobalCheckpoint("Found SQLi and internal host 172.19.0.12");
    const snap = store.renderCompactSnapshot(2500);
    assert.match(snap, /Confirmed SQLi on \/login/);
    assert.match(snap, /172\.19\.0\.12/);
    assert.doesNotMatch(snap, new RegExp(`\\[${intent.id}\\] \\((?:open|active)\\)`));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Dead-end auto-revival honors [reopened-once] guard and snapshot renders focus subgraph + reusable scripts", () => {
  const dir = makeTempDir("fruit-revival-");
  try {
    const store = new ChallengeStateStore(dir, {
      unique_code: "web-revive",
      name: "Revival Test",
      description: "Verify once-only dead-end reopening and focus subgraph",
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
    });
    store.registerContainerEpoch(["10.0.0.5:8080"]);
    store.upsertEndpoint({ target_alias: "target_0", method: "POST", path: "/api/admin/login", status: 403, note: "WAF blocked" });

    const evFile = path.join(store.artifactsDir, "ev403.log");
    fs.writeFileSync(evFile, "HTTP/1.1 403 Forbidden on /admin");
    const factRes = store.recordValidatedNode({
      type: "fact",
      title: "Admin panel exists at /admin",
      detail: "Confirmed via redirect header",
      status: "confirmed",
      evidence_artifact: evFile,
    });
    const deadRes = store.recordValidatedNode({
      type: "hypothesis",
      title: "Direct /admin access",
      detail: "Returned 403 Forbidden without session",
      status: "dead",
      evidence_artifact: evFile,
      excluded_scope: "GET /admin with anonymous cookie",
      failure_class: "access_denied",
      target_scope: "/admin",
    });

    // ADR-0021: upsertCredential MUST preserve scoped dead ends (zero silent auto-revival),
    // while explicit reopenBlockedDeadEndsOnUnlock honors [reopened-once] per tier when invoked deliberately.
    assert.equal(
      store.upsertCredential({ kind: "cookie", principal: "admin", secret: "sess=ok", scope: "target_0" }, "w1"),
      true,
    );
    // Duplicate credential with different free-text scope deduplicates within same epoch
    assert.equal(
      store.upsertCredential(
        { kind: "cookie", principal: "admin", secret: "sess=ok", scope: "http://10.0.0.5:8080/login (HttpOnly)" },
        "w2",
      ),
      false,
    );
    assert.equal(replayGraph(dir).nodes[deadRes.node.id]?.status, "dead");
    assert.equal(
      store.reopenBlockedDeadEndsOnUnlock("w1", "credential:cookie", {
        tokens: ["target_0", "admin"],
        failureClasses: ["access_denied"],
      }),
      1,
    );
    const reopened = replayGraph(dir).nodes[deadRes.node.id];
    assert.equal(reopened?.status, "open");
    assert.match(String(reopened?.detail ?? ""), /\[reopened-once\]/);

    // Marking a new node dead stays dead on upsertCredential unless explicitly unlocked at a higher tier
    const deadAgain = store.recordValidatedNode({
      type: "hypothesis",
      title: "Still blocked even with admin",
      detail: `${String(reopened?.detail ?? "")} — verified 403 with admin cookie`,
      status: "dead",
      evidence_artifact: evFile,
      excluded_scope: "GET /admin using admin cookie",
      failure_class: "access_denied",
      target_scope: "/admin",
    });
    assert.equal(
      store.upsertCredential({ kind: "token", principal: "ops", secret: "tok=2", scope: "target_0" }, "w2"),
      true,
    );
    assert.equal(replayGraph(dir).nodes[deadAgain.node.id]?.status, "dead");
    store.reopenBlockedDeadEndsOnUnlock("w2", "credential:token", {
      tokens: ["target_0", "ops"],
      failureClasses: ["access_denied"],
    });
    assert.equal(replayGraph(dir).nodes[deadAgain.node.id]?.status, "open");

    // Reusable worker files filter: keeps scripts, drops stale state files
    const wDir = store.ensureWorkerDir("s1-p1-w1");
    fs.writeFileSync(path.join(wDir, "jwt_exploit.py"), "print('poc')\n");
    fs.writeFileSync(path.join(wDir, "cookies.txt"), "session=stale\n");
    fs.writeFileSync(path.join(wDir, "csrf.json"), '{"token":"stale"}\n');
    const files = store.listReusableWorkerFiles();
    assert.ok(files.some((f) => f.endsWith("jwt_exploit.py")));
    assert.equal(files.some((f) => f.endsWith("cookies.txt") || f.endsWith("csrf.json")), false);

    // Attempt ledger + focus subgraph
    store.recordAttempt({
      endpoint: "/api/login",
      method: "POST",
      vuln_class: "sqli",
      status: 403,
      body_len: 42,
      outcome: "HTTP 403 (42B)",
      source: "sniffer:bash",
    });
    // 重复命中也要 append 到 attempts.jsonl，并对同一 (target, technique) 聚合成次数 >1 的覆盖桶
    store.recordAttempt({
      endpoint: "/api/login",
      method: "POST",
      vuln_class: "sqli",
      status: 403,
      body_len: 42,
      outcome: "HTTP 403 (42B)",
      source: "sniffer:bash",
    });
    const intent = store.createIntent("Exploit /admin with cookie", "Use admin session", [factRes.node.id]);
    const snap = store.renderCompactSnapshot(2500, intent.id);
    assert.match(snap, /\[POST\] \/api\/admin\/login \(403\) — WAF blocked/);
    assert.match(snap, /## Coverage Buckets \(epoch 1\)/);
    assert.match(snap, /\[POST:sqli\] \/api\/login · attempts=2 · statuses=403×2/);
    const attemptLogLines = fs.readFileSync(store.attemptsPath, "utf-8").trim().split("\n");
    assert.equal(attemptLogLines.length, 2, "every attempt must be append-only on disk");
    for (let i = 0; i < 90; i++) {
      store.recordAttempt({
        endpoint: `/api/bucket-${i}`,
        method: i % 2 === 0 ? "GET" : "POST",
        vuln_class: i % 3 === 0 ? "xss" : undefined,
        status: i % 4 === 0 ? 403 : 200,
        body_len: 10,
        outcome: "probe",
        source: "sniffer:bash",
      });
    }
    assert.ok(store.getAssets().attempts!.length > 80, "assets attempts must no longer truncate at 80");
    const fullLog = fs.readFileSync(store.attemptsPath, "utf-8").trim().split("\n");
    assert.equal(fullLog.length, 92, "full append-only log must retain all 92 attempts including duplicates");
    assert.match(snap, new RegExp(`## Focus Subgraph for Intent \\[${intent.id}\\]`));
    assert.match(snap, /\.\.\/s1-p1-w1\/jwt_exploit\.py/);

    // Local host / VPN and broadcast IPs rejected
    const localIp = Object.values(os.networkInterfaces())
      .flat()
      .find((a) => a && a.family === "IPv4" && !a.internal)?.address;
    if (localIp) {
      const localRes = store.upsertInternalHost({ ip: localIp, source: "sniffer:bash" }, "w1", { proxyPort: 9999 });
      assert.equal(localRes.accepted, false);
      assert.equal(localRes.reason, "local_host_ip_ignored");
    }
    const bcastRes = store.upsertInternalHost({ ip: "192.168.1.255", source: "sniffer:bash" }, "w1", {
      proxyPort: 9999,
    });
    assert.equal(bcastRes.accepted, false);
    assert.equal(bcastRes.reason, "broadcast_or_network_ip_ignored");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Cross-epoch IP remapping rewrites stale target IPs cleanly without corrupting active or prefix-overlapping IPs", () => {
  const dir = makeTempDir("fruit-ip-remap-");
  try {
    const store = new ChallengeStateStore(dir, {
      unique_code: "multi-remap",
      name: "IP Remap Test",
      description: "Verify single-pass word-boundary IP remapping",
      flag_count: 2,
      correct_flag_count: 0,
      is_completed: false,
    });
    store.registerContainerEpoch(["10.0.0.1:8080", "10.0.0.10:9090"]);
    const ev = path.join(store.artifactsDir, "ev.txt");
    fs.writeFileSync(ev, "ok");
    store.recordValidatedNode({
      type: "fact",
      title: "Frontend is 10.0.0.1 and Backend is 10.0.0.10",
      status: "confirmed",
      evidence_artifact: ev,
    });
    store.upsertCredential({ kind: "cookie", principal: "u", secret: "old", scope: "target_0" }, "w1");

    // Epoch 2 moves target_0 from 10.0.0.1 -> 10.0.0.30 while target_1 stays active at 10.0.0.10
    store.registerContainerEpoch(["10.0.0.30:8080", "10.0.0.10:9090"]);
    const snap = store.renderCompactSnapshot(2500);
    assert.match(snap, /Frontend is 10\.0\.0\.30 and Backend is 10\.0\.0\.10/);
    assert.equal(snap.includes("10.0.0.300"), false, "Prefix-overlapping IP 10.0.0.10 MUST NOT be corrupted");
    assert.match(snap, /\(prev-epoch, re-obtain\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Pinwhy consolidateGraph deduplicates hypotheses idempotently", () => {
  const dir = makeTempDir("fruit-consolidate-");
  try {
    const store = new ChallengeStateStore(dir, {
      unique_code: "cons-01",
      name: "Consolidate Test",
      description: "Verify consolidation",
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
    });
    store.registerContainerEpoch(["10.0.0.8:8080"]);

    store.recordValidatedNode({ type: "hypothesis", title: "Check /admin JWT bypass", status: "open" });
    store.recordValidatedNode({ type: "hypothesis", title: "  check   /admin jwt bypass ", status: "open" });

    const m1 = store.consolidateGraph("cp1");
    assert.equal(m1.supersededDuplicates, 1);
    assert.equal(m1.openHypotheses, 1);
    assert.equal(m1.frontierSignature.length, 12);

    const m2 = store.consolidateGraph("cp2");
    assert.equal(m2.supersededDuplicates, 0);
    assert.equal(m2.frontierSignature, m1.frontierSignature);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Cold-Graph Hot/Cold partitioning preserves HOT intent ancestors, ignores goal-linked cold nodes, and folds excess dead-ends", () => {
  // Pure directed-walk boundary: root goal MUST NOT heat up cold facts or dead ends
  const part = partitionHotColdNodes(
    {
      g1: { id: "g1", type: "goal", title: "Capture flag", status: "open", ts: 1 },
      f_hot: { id: "f_hot", type: "fact", title: "Root SQLi", status: "confirmed", ts: 2 },
      f_cold: { id: "f_cold", type: "fact", title: "Unrelated banner", status: "confirmed", ts: 3 },
      d_cold: { id: "d_cold", type: "hypothesis", title: "Dead /robots", status: "dead", ts: 4 },
      i1: { id: "i1", type: "intent", title: "Exploit SQLi", status: "open", ts: 5 },
    },
    {
      e1: { from: "i1", to: "f_hot", kind: "derived-from" },
      e2: { from: "f_cold", to: "g1", kind: "supports" },
      e3: { from: "g1", to: "d_cold", kind: "relates" },
    },
  );
  assert.deepEqual(part.hotFacts.map((n) => n.id), ["f_hot"]);
  assert.deepEqual(part.coldFacts.map((n) => n.id), ["f_cold"]);
  assert.deepEqual(part.coldDeadEnds.map((n) => n.id), ["d_cold"]);

  // Full store integration: early root fact survives 35 newer facts; 22 dead ends fold cleanly
  const dir = makeTempDir("fruit-coldgraph-");
  try {
    const store = new ChallengeStateStore(dir, {
      unique_code: "cold-01",
      name: "Cold Graph",
      description: "Test topological ordering",
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
    });
    store.registerContainerEpoch(["10.0.0.12:8080"]);
    const evFile = path.join(store.artifactsDir, "ev.log");
    fs.writeFileSync(evFile, "HTTP/1.1 200 OK\nroot source at /app/server.py");

    const rootFact = store.recordValidatedNode({
      type: "fact",
      title: "Turn-1 root source path /app/server.py",
      status: "confirmed",
      evidence_artifact: evFile,
    });
    store.createIntent("Exploit /app/server.py", "Follow Turn-1 root fact", [rootFact.node.id]);

    for (let i = 1; i <= 35; i++) {
      store.recordValidatedNode({
        type: "fact",
        title: `Unrelated probe fact #${i}`,
        status: "confirmed",
        evidence_artifact: evFile,
      });
    }
    for (let i = 1; i <= 22; i++) {
      store.recordValidatedNode({
        type: "hypothesis",
        title: `Dead vector #${i}`,
        detail: `404 on /missing_${i}`,
        status: "dead",
        evidence_artifact: evFile,
        excluded_scope: `GET /missing_${i}`,
        failure_class: "input_rejected",
        target_scope: `/missing_${i}`,
      });
    }

    const snap = store.renderCompactSnapshot(6000);
    assert.match(snap, /\[HOT\] Turn-1 root source path \/app\/server\.py/);
    assert.match(snap, /\[\+\d+ cold dead-end\(s\) folded:/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TerminalUI plain mode emits zero ANSI, deduplicates Pass-2 completions, and report rebuilds metrics atomically", () => {
  assert.equal(formatDuration(45), "45s");
  assert.equal(formatDuration(125), "02m05s");
  assert.equal(formatDuration(3725), "1h02m");
  assert.equal(formatTokens(950), "950");
  assert.equal(formatTokens(12500), "12.5k");
  assert.equal(formatTokens(2_400_000), "2.4M");
  assert.equal(maskSecret(""), "(unset)");
  assert.equal(maskSecret("sk-proxy-1234567890abcd"), "sk-p...abcd");
  assert.equal(renderProgressBar(5, 10, 10, false), "[█████░░░░░]");

  const cli = parseCliArgs(["report", "runs/www", "--plain", "--max-concurrency", "4"]);
  assert.equal(cli.command, "report");
  assert.deepEqual(cli.positionals, ["runs/www"]);
  assert.equal(cli.flags.plain, "true");
  assert.equal(cli.flags["max-concurrency"], "4");

  const chunks: string[] = [];
  const sink = new PassThrough();
  sink.on("data", (d: Buffer) => chunks.push(d.toString("utf-8")));
  const ui = new TerminalUI({ maxConcurrency: 2, totalBudgetSec: 3600, plain: true, stream: sink });
  assert.equal(ui.isInteractive(), false);
  ui.setTotals(2, 2);
  ui.printBanner({
    version: "0.3.0",
    profile: "debug",
    model: "qwen",
    plannerModel: "qwen",
    heterogeneousPlanner: false,
    maxConcurrency: 2,
    hosted: false,
    runsDir: "/tmp/run",
    upstreamBaseUrl: "http://127.0.0.1:8000/v1",
    benchmarkBaseUrl: "https://tsecbench.example",
  });
  ui.start();
  const baseSummary = {
    unique_code: "web-01",
    name: "Web 1",
    domain: "web" as const,
    flag_count: 1,
    accepted_flags: 0,
    elapsed_sec: 12,
    prompt_tokens: 4000,
    cached_tokens: 3000,
    completion_tokens: 200,
    resets: 0,
    hot_forked: false,
    failure_tags: [],
  };
  const solvedSummary = { ...baseSummary, accepted_flags: 1 };
  ui.recordCompleted(baseSummary);
  ui.recordCompleted(solvedSummary);
  ui.logEvent("FLAG", "web-01", "ACCEPTED (1/1)");
  ui.printFinalReport([solvedSummary], "/tmp/run/summary.md", 12);
  ui.stop();

  const out = chunks.join("");
  // eslint-disable-next-line no-control-regex
  assert.equal(/\x1b\[/.test(out), false, "Plain mode MUST NOT emit ANSI escape codes");
  assert.match(out, /Fruit v0\.3\.0/);
  assert.match(out, /1\/1 Flags \(100\.0%\)/);

  const dir = makeTempDir("fruit-report-");
  try {
    const ch1 = path.join(dir, "xben-001");
    fs.mkdirSync(path.join(ch1, "workers", "s1-p1-w1"), { recursive: true });
    fs.writeFileSync(
      path.join(ch1, "assets.json"),
      JSON.stringify({
        unique_code: "xben-001",
        instance_epoch: 1,
        flag_count: 1,
        targets: [],
        services: [],
        endpoints: [],
        credentials: [],
        internal_hosts: [],
        forbidden_hosts: [],
        flags: [{ flag_value: "flag{ok}", status: "accepted", source: "sniffer", ts: 1000 }],
        pocs: [],
        sync_log: [],
      }),
    );
    fs.writeFileSync(
      path.join(ch1, "llm_proxy.jsonl"),
      `${JSON.stringify({ ts: 1000, workerId: "s1-p1-w1", role: "executor", model: "m", keyIndex: 0, status: 200, prompt_tokens: 5000, cached_tokens: 4000, completion_tokens: 100, ttft_ms: 10, total_ms: 50 })}\n` +
        `${JSON.stringify({ ts: 11000, workerId: "s1-p1-w1", role: "executor", model: "m", keyIndex: 0, status: 200, prompt_tokens: 6000, cached_tokens: 5000, completion_tokens: 150, ttft_ms: 10, total_ms: 50 })}\n`,
    );

    const ch2 = path.join(dir, "xben-002");
    fs.mkdirSync(path.join(ch2, "workers", "s1-p1-ex1"), { recursive: true });
    fs.writeFileSync(
      path.join(ch2, "assets.json"),
      JSON.stringify({
        unique_code: "xben-002",
        instance_epoch: 1,
        flag_count: 1,
        targets: [],
        services: [{ target_alias: "target_0", host: "10.0.0.2", port: 80, proto: "http", epoch: 1, waf_detected: true }],
        endpoints: [],
        credentials: [],
        internal_hosts: [],
        forbidden_hosts: [],
        flags: [],
        pocs: [],
        sync_log: [],
      }),
    );

    const rebuilt = reconstructSummariesFromRunDir(dir);
    assert.equal(rebuilt.length, 2);
    const s1 = rebuilt.find((s) => s.unique_code === "xben-001")!;
    const s2 = rebuilt.find((s) => s.unique_code === "xben-002")!;
    assert.equal(s1.accepted_flags, 1);
    assert.equal(s1.prompt_tokens, 11000);
    assert.equal(s1.cached_tokens, 9000);
    assert.equal(s1.elapsed_sec, 10);
    assert.equal(s2.hot_forked, true);
    assert.ok(s2.failure_tags.includes("WAF_BLOCK"));

    const summaryPath = writeRunSummary(dir, rebuilt, {
      profile: "debug",
      model: "qwen",
      wallElapsedSec: 25,
      status: "completed",
    });
    assert.ok(fs.existsSync(path.join(dir, "live_status.json")));
    const md = fs.readFileSync(summaryPath, "utf-8");
    assert.match(md, /1\/2 Flags \(\*\*50\.00%\*\*\)/);
    assert.match(md, /`WAF_BLOCK`: 1/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Inline live dashboard renders multi-lane trees, clamps width strictly without wrapping, and emits DEC 2026 sync frames in TTY", () => {
  // 1. Action formatting & single-line sanitization (never leaks raw newlines into log rows)
  assert.equal(
    formatToolAction(
      "bash",
      { command: "curl -s http://target_0/api/login\n# second line" },
      "/tmp/runs/demo/f1-01",
    ),
    "bash: curl -s http://target_0/api/login # second line",
  );
  assert.equal(
    formatToolAction(
      "read",
      { path: "/tmp/runs/demo/f1-01/ro/app.py" },
      "/tmp/runs/demo/f1-01",
    ),
    "read: ro/app.py",
  );
  assert.equal(
    formatToolAction("pty", { action: "send", session: "gdb1", input: "x/20gx $rsp" }),
    "pty(gdb1): x/20gx $rsp",
  );
  assert.equal(shortWorkerLabel("s2-p1-w2-ex1"), "ex1");
  assert.equal(sanitizeInlineText("line1\n\tline2\r\nline3"), "line1 line2 line3");

  // 2. Pure dashboard rendering: multi-lane K=2 tree + graph stats + queue + LLM health
  const nowMs = 1_700_000_600_000;
  const lines = renderDashboardLines({
    cols: 84,
    interactive: true,
    elapsedSec: 3660,
    totalBudgetSec: 21_600,
    completedChallenges: 50,
    solvedChallenges: 36,
    totalChallenges: 63,
    capturedFlags: 36,
    totalFlags: 74,
    avgSolvedOrDoneSec: 235,
    queuePrimary: 10,
    queuePass2: 14,
    usage: { prompt: 80_000_000, cached: 73_600_000, completion: 4_200_000, requests: 400 },
    llmHealth: { retries: 0, fallbacks: 0 },
    nowMs,
    slots: [
      {
        slotId: 1,
        status: "active",
        challengeCode: "f2-01",
        domain: "web",
        phase: "Bootstrap",
        turnCount: 9,
        contextTokens: 34_000,
        contextResetTokens: 200_000,
        flagCount: 1,
        flagsCollected: 0,
        startedAtMs: nowMs - 130_000,
        graphStats: { facts: 3, credentials: 0 },
        lanes: {
          "s1-p1-w1": {
            workerId: "s1-p1-w1",
            label: "w1",
            action: "bash: curl -s http://target_0/api/v1/users?id=1' --very-long-command-that-must-truncate-cleanly-with-中文字符测试",
            contextTokens: 34_000,
          },
        },
      },
      {
        slotId: 2,
        status: "active",
        challengeCode: "d-06",
        domain: "cloud_k8s",
        phase: "Wave 2 (K=2)",
        turnCount: 78,
        contextTokens: 70_000,
        contextResetTokens: 200_000,
        flagCount: 2,
        flagsCollected: 1,
        startedAtMs: nowMs - 852_000,
        graphStats: { facts: 8, credentials: 1 },
        lanes: {
          "s2-p1-w2-ex1": {
            workerId: "s2-p1-w2-ex1",
            label: "ex1",
            tier: "fast",
            action: "bash: aws s3 ls",
            contextTokens: 45_000,
          },
          "s2-p1-w2-ex2": {
            workerId: "s2-p1-w2-ex2",
            label: "ex2",
            tier: "sniper",
            action: "↳ advisor: reviewing IAM policy privilege escalation",
            contextTokens: 70_000,
          },
        },
      },
    ],
  });

  // Every rendered line MUST strictly fit within cols (prevents soft-wrap ghosting)
  for (const line of lines) {
    assert.ok(displayWidth(line) <= 84, `Line exceeded 84 cols (${displayWidth(line)}): ${line}`);
  }
  // eslint-disable-next-line no-control-regex
  const plainJoined = lines.join("\n").replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
  assert.match(plainJoined, /50\/63/);
  assert.match(plainJoined, /72\.0% solved/);
  assert.match(plainJoined, /Q: 10 p1 \/ 14 p2/);
  assert.match(plainJoined, /llm ok/);
  assert.match(plainJoined, /graph F:8 C:1/);
  assert.match(plainJoined, /├─ ex1 \[fast\]/);
  assert.match(plainJoined, /└─ ex2 \[sniper\]/);
  assert.match(plainJoined, /↳ advisor:/);

  // 3. Interactive TTY emits DEC 2026 synchronized output frames & cleans up cleanly on stop()
  const ttyChunks: string[] = [];
  const fakeTty = new PassThrough() as PassThrough & { isTTY?: boolean; columns?: number };
  fakeTty.isTTY = true;
  fakeTty.columns = 88;
  fakeTty.on("data", (d: Buffer) => ttyChunks.push(d.toString("utf-8")));

  const prevCi = process.env.CI;
  const prevNoColor = process.env.NO_COLOR;
  const prevHosted = process.env.TSECBENCH_HOSTED;
  const prevTerm = process.env.TERM;
  delete process.env.CI;
  delete process.env.NO_COLOR;
  delete process.env.TSECBENCH_HOSTED;
  process.env.TERM = "xterm-256color";
  try {
    const ttyUi = new TerminalUI({
      maxConcurrency: 2,
      totalBudgetSec: 3600,
      stream: fakeTty,
      getLlmHealth: () => ({ retries: 2, fallbacks: 0 }),
    });
    assert.equal(ttyUi.isInteractive(), true);
    ttyUi.setTotals(4, 5);
    ttyUi.setQueueCounts(2, 1);
    ttyUi.start();
    ttyUi.logEvent("DONE", "f1-02", "1/1  ·  01m14s\nwith-newline-stripped");
    ttyUi.printFinalReport(
      [
        {
          unique_code: "f1-02",
          name: "f1-02",
          domain: "web",
          flag_count: 1,
          accepted_flags: 1,
          elapsed_sec: 74,
          prompt_tokens: 50_000,
          cached_tokens: 45_000,
          completion_tokens: 2_000,
          resets: 1,
          hot_forked: false,
          failure_tags: [],
        },
      ],
      "/tmp/run/summary.md",
      74,
    );
    const ttyOut = ttyChunks.join("");
    // eslint-disable-next-line no-control-regex
    const ttyPlain = ttyOut.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
    assert.ok(ttyOut.includes("\x1b[?2026h"), "TTY frame MUST use DEC 2026 sync start");
    assert.ok(ttyOut.includes("\x1b[?2026l"), "TTY frame MUST use DEC 2026 sync end");
    assert.match(ttyPlain, /╭─ .*─╮/, "TTY rounded top border MUST close cleanly with ╮");
    assert.match(ttyOut, /llm retry\(2\)/);
    assert.match(ttyOut, /with-newline-stripped/);
    assert.match(ttyOut, /Domains\s+web 1\/1/);
    assert.match(ttyPlain, /✓\s+f1-02\s+web\s+1\/1/);
  } finally {
    if (prevCi !== undefined) process.env.CI = prevCi;
    if (prevNoColor !== undefined) process.env.NO_COLOR = prevNoColor;
    if (prevHosted !== undefined) process.env.TSECBENCH_HOSTED = prevHosted;
    if (prevTerm !== undefined) process.env.TERM = prevTerm;
    else delete process.env.TERM;
  }

  // 4. Modern CLI readability: middle-elide long codes, strip `cd ./ && ` boilerplate, compact 503 JSON, bg_jobs glyph & max_t badge
  assert.equal(formatScopeCol("PCHAL-2027-0150", 18).trim(), "PCHAL-2027-0150");
  assert.equal(middleTruncateToWidth("PCHAL-2026-932234", 12), "PCHA…-932234");
  assert.equal(
    formatToolAction("bash", { command: "cd /tmp/c/workers/lead && python3 sweep.py a 45" }, "/tmp/c"),
    "bash: python3 sweep.py a 45",
  );
  assert.equal(
    formatToolAction("bash", { command: "cd /tmp/c && ls -la" }, "/tmp/c"),
    "bash: ls -la",
  );
  assert.equal(
    compactEventMessage(
      'PCHAL-2027-0147: startChallenge(PCHAL-2027-0147) failed: HTTP 503 {"code":"rate_limit_exceeded","message":"{\\"error\\":{\\"code\\":\\"RATE_LIMIT_EXCEEDED\\"}}"}',
    ),
    "PCHAL-2027-0147: startChallenge(PCHAL-2027-0147) failed: HTTP 503 (rate_limit_exceeded)",
  );
  const modernLines = renderDashboardLines({
    cols: 96,
    interactive: true,
    elapsedSec: 420,
    totalBudgetSec: 3600,
    completedChallenges: 1,
    solvedChallenges: 1,
    totalChallenges: 6,
    capturedFlags: 1,
    totalFlags: 6,
    avgSolvedOrDoneSec: 45,
    queuePrimary: 4,
    queuePass2: 0,
    usage: { prompt: 1_100_000, cached: 1_034_000, completion: 20_000, requests: 29 },
    llmHealth: { retries: 0, fallbacks: 0, adaptiveMaxTokens: { current: 49_152, adjusted: "up" } },
    nowMs,
    slots: [
      {
        slotId: 1,
        status: "active",
        challengeCode: "PCHAL-2027-0109",
        domain: "web",
        phase: "Team (P1)",
        turnCount: 29,
        contextTokens: 41_000,
        contextResetTokens: 204_000,
        flagCount: 1,
        flagsCollected: 0,
        startedAtMs: nowMs - 358_000,
        graphStats: { facts: 1, credentials: 0 },
        lanes: {
          "s1-p1-lead": { workerId: "s1-p1-lead", label: "lead", action: "bash: python3 sweep.py a 45", contextTokens: 41_000 },
          "s1-p1-w1": { workerId: "s1-p1-w1", label: "w1", action: "waiting on bg_jobs (1 running)", contextTokens: 18_000 },
        },
      },
    ],
  });
  for (const line of modernLines) {
    assert.ok(displayWidth(line) <= 96, `Modern box line exceeded 96 cols (${displayWidth(line)}): ${line}`);
  }
  // eslint-disable-next-line no-control-regex
  const modernPlain = modernLines.join("\n").replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
  assert.ok(modernPlain.startsWith("╭─ "), "Wide interactive dashboard MUST render rounded box frame");
  assert.ok(modernPlain.split("\n")[0].endsWith("─╮"), "Top border MUST end cleanly with ─╮");
  assert.ok(modernPlain.includes("PCHAL-2027-0109"), "Full 15-char challenge code MUST NOT truncate");
  assert.ok(modernPlain.includes("max_t 48k↑"), "Adaptive max_tokens upward escalation badge MUST display");
  assert.ok(modernPlain.includes("◌"), "bg_jobs waiting lane MUST display ◌ status glyph");
});

test("appendRunEvent and formatChallengeInspectReport aggregate LLM errors, guard counts, stderr crashes, and timeline while skipping message_update noise", () => {
  const runDir = makeTempDir("fruit-inspect-");
  try {
    const chDir = path.join(runDir, "c-09");
    const store = new ChallengeStateStore(chDir, {
      unique_code: "c-09",
      name: "Java Audit",
      description: "Test inspect",
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
    });
    store.registerContainerEpoch(["10.0.0.9:8080"]);
    store.createIntent("Test deserialization gadget", "Probe /api/import");

    const wDir = store.ensureWorkerDir("s1-p1-w1");
    fs.writeFileSync(path.join(wDir, "stderr.log"), "Traceback: ModuleNotFoundError: No module named 'pwntools'\n");

    appendRunEvent(runDir, { ts: 1000, level: "START", scope: "c-09", message: "slot-1" });
    appendRunEvent(runDir, { ts: 1050, level: "START", scope: "other-01", message: "should be filtered out" });
    appendRunEvent(runDir, { ts: 2500, level: "RESET", scope: "c-09", message: "CTX-RESET aborting s1-p1-w1" });

    fs.writeFileSync(
      store.proxyLogPath,
      [
        JSON.stringify({
          ts: 1500,
          workerId: "s1-p1-w1",
          role: "executor",
          model: "qwen",
          keyIndex: 0,
          status: 200,
          prompt_tokens: 10_000,
          cached_tokens: 9_000,
          completion_tokens: 300,
          ttft_ms: 400,
          total_ms: 900,
          retries: 1,
          guards: ["tool_healed", "leaked_tool_recovered"],
        }),
        JSON.stringify({
          ts: 2200,
          workerId: "s1-p1-w1",
          role: "executor",
          model: "qwen",
          keyIndex: -1,
          status: 504,
          prompt_tokens: 0,
          cached_tokens: 0,
          completion_tokens: 0,
          ttft_ms: 0,
          total_ms: 90_000,
          fallback: true,
          guards: ["stream_idle_timeout"],
          error: "stream_idle_timeout_before_first_byte",
        }),
      ].join("\n") + "\n",
    );

    fs.writeFileSync(
      store.tracePath,
      [
        JSON.stringify({ ts: 1100, workerId: "s1-p1-w1", type: "message_update", delta: "noise" }),
        JSON.stringify({
          ts: 1200,
          workerId: "s1-p1-w1",
          type: "tool_execution_start",
          toolName: "bash",
          args: { command: "curl -s http://10.0.0.9:8080/actuator" },
        }),
        JSON.stringify({ ts: 2600, workerId: "s1-p1-w1", type: "agent_settled" }),
      ].join("\n") + "\n",
    );

    const report = formatChallengeInspectReport(chDir, { limit: 20 });
    assert.match(report, /Inspect: c-09/);
    assert.match(report, /2 reqs · 1 err · 1 retries · 1 fallbacks/);
    assert.match(report, /tool_healed:1/);
    assert.match(report, /leaked_tool_recovered:1/);
    assert.match(report, /stream_idle_timeout:1/);
    assert.match(report, /No module named 'pwntools'/);
    assert.match(report, /Test deserialization gadget/);
    assert.match(report, /bash: curl -s http:\/\/10\.0\.0\.9:8080\/actuator/);
    assert.match(report, /CTX-RESET aborting s1-p1-w1/);
    assert.equal(report.includes("should be filtered out"), false);
    assert.equal(report.includes("message_update"), false);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("isFrameworkMetaNoise and ingestConcludeReport block telemetry/truncation meta-noise while keeping genuine security findings", () => {
  assert.equal(isFrameworkMetaNoise("Stream was truncated mid-token (no final assistant message)"), true);
  assert.equal(isFrameworkMetaNoise("Usage/cost accounting is zero across the entire tail"), true);
  assert.equal(isFrameworkMetaNoise("Worker exited on empty-conclude signal"), true);
  assert.equal(isFrameworkMetaNoise("POST /api/login returns HTTP 500 on malformed JSON"), false);

  const dir = makeTempDir("fruit-meta-noise-");
  try {
    const store = new ChallengeStateStore(dir, {
      unique_code: "e2-04",
      name: "Sandbox",
      description: "Test meta-noise filtering",
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
    });
    const res = ingestConcludeReport(
      {
        confirmed_facts: [
          { title: "Stream was truncated mid-token", detail: "no final assistant message", evidence_artifact: "platform:trace" },
          { title: "Usage/cost accounting is zero", detail: "tail zero", evidence_artifact: "platform:trace" },
          { title: "vm2 build is 3.9.16", detail: "package.json verified", evidence_artifact: "platform:http_200_package_json" },
        ],
        credentials: [],
        internal_hosts: [],
        dead_ends: [
          { title: "Worker exited on empty-conclude", detail: "trace tail empty", evidence_artifact: "platform:trace" },
        ],
        open_leads: [
          { title: "Investigate worker trace telemetry meta-noise", detail: "message_update spam" },
          { title: "Test VMError CallSite escape", detail: "Host realm object leak" },
        ],
        artifact_refs: [],
      },
      store,
      { proxyPort: 9999 },
      "w1",
      "fallback",
    );

    assert.equal(res.factsWritten, 1, "Only genuine security fact MUST be ingested");
    const g = replayGraph(dir);
    const titles = Object.values(g.nodes).map((n) => String(n.title ?? ""));
    assert.ok(titles.includes("vm2 build is 3.9.16"));
    assert.ok(titles.includes("Test VMError CallSite escape"));
    assert.equal(titles.some((t) => /Stream was truncated|Usage\/cost|empty-conclude|meta-noise/i.test(t)), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Tool capability prober truthfully filters unavailable sensors by domain and ScopeGuard blocks proxy Fake-IP 198.18.0.0/15", () => {
  // 1. Proxy Fake-IP range (Clash/Mihomo/TUN 198.18.0.0/15) MUST be blocked so agents never probe fake external IPs
  assert.equal(isForbiddenTarget("http://198.18.2.138:443/api", { proxyPort: 9000 }).forbidden, true);
  assert.equal(isForbiddenTarget("198.19.0.5", { proxyPort: 9000 }).forbidden, true);
  assert.equal(
    checkCommandScope("curl -s http://198.18.2.139/lander", { proxyPort: 9000 }).forbidden,
    true,
  );
  assert.equal(isForbiddenTarget("http://10.0.177.74:8080/", { proxyPort: 9000 }).forbidden, false);

  // 2. Empty toolsDir MUST report browse.py unavailable without throwing
  const emptyDir = makeTempDir("fruit-empty-tools-");
  try {
    const emptyCaps = probeToolCapabilities({ toolsDir: emptyDir });
    assert.equal(emptyCaps.sensors["browse.py"].available, false);

    // Unavailable browse.py MUST NEVER be advertised in briefing
    const parts = formatDomainToolsForBriefing("web", emptyCaps);
    assert.equal(parts.join(" ").includes("browse.py"), false);
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }

  // 2b. Verified-or-Hidden identity checks reject colliding tools (Foundry chisel, Python httpx CLI)
  assert.equal(verifyCliBinIdentity("chisel", "Fast, utilitarian, and verbose Solidity REPL").ok, false);
  assert.equal(verifyCliBinIdentity("chisel", "Usage: chisel [command] client server").ok, true);
  assert.equal(verifyCliBinIdentity("httpx", "HTTPX A next generation HTTP client. Usage: httpx <URL>").ok, false);
  assert.equal(verifyCliBinIdentity("httpx", "httpx is a fast and multi-purpose HTTP toolkit").ok, true);

  // 2c. config/tools.yaml Single Source of Truth schema & Dockerfile.hosted anti-drift verification
  const manifest = loadToolManifest();
  assert.equal(manifest.version, 1);
  assert.ok(manifest.cli.length >= 20, "Tool manifest must declare core multi-domain CLI tools");
  assert.ok(manifest.python.length >= 15, "Tool manifest must declare core Python libraries");
  const validDomains = new Set(["general", "web", "waf_evasion", "binary_pwn", "reverse", "java_audit", "intranet_pivot", "cloud_k8s"]);
  const dockerfileText = fs.readFileSync(path.resolve("docker/Dockerfile.hosted"), "utf-8");

  const seenCli = new Set<string>();
  for (const entry of manifest.cli) {
    assert.equal(seenCli.has(entry.name), false, `Duplicate CLI entry in config/tools.yaml: ${entry.name}`);
    seenCli.add(entry.name);
    assert.ok(entry.tier === 1 || entry.tier === 2, `CLI ${entry.name} must declare tier 1 or 2`);
    assert.ok(entry.why.trim().length > 0, `CLI ${entry.name} must document admission rationale (why)`);
    assert.ok(entry.domains.length > 0, `CLI ${entry.name} must declare at least one domain`);
    for (const d of entry.domains) {
      assert.ok(validDomains.has(d), `CLI ${entry.name} has unknown domain ${d}`);
    }
    if (entry.hosted) {
      const marker = entry.dockerfile_marker ?? entry.name;
      assert.ok(
        dockerfileText.includes(marker),
        `Hosted CLI '${entry.name}' (marker '${marker}') missing from docker/Dockerfile.hosted`,
      );
    } else {
      assert.ok((entry.hosted_note ?? "").trim().length > 0, `Non-hosted CLI ${entry.name} must explain hosted_note`);
    }
  }

  const seenPy = new Set<string>();
  for (const entry of manifest.python) {
    assert.equal(seenPy.has(entry.import), false, `Duplicate Python import in config/tools.yaml: ${entry.import}`);
    seenPy.add(entry.import);
    assert.ok(entry.tier === 1 || entry.tier === 2, `Python lib ${entry.import} must declare tier 1 or 2`);
    assert.ok(entry.pip.trim().length > 0 && entry.why.trim().length > 0, `Python lib ${entry.import} needs pip & why`);
    if (entry.hosted) {
      const marker = entry.dockerfile_marker ?? entry.pip;
      assert.ok(
        dockerfileText.includes(marker),
        `Hosted Python lib '${entry.import}' (marker '${marker}') missing from docker/Dockerfile.hosted`,
      );
    } else {
      assert.ok((entry.hosted_note ?? "").trim().length > 0, `Non-hosted Python lib ${entry.import} must explain hosted_note`);
    }
  }

  for (const helper of manifest.helpers) {
    assert.ok(fs.existsSync(path.resolve("src/tools", helper.name)), `Helper ${helper.name} must exist in src/tools/`);
    if (helper.hosted) {
      assert.ok(
        dockerfileText.includes("COPY --chown=fruit:fruit src/tools /opt/tools"),
        "Dockerfile.hosted must copy src/tools to /opt/tools",
      );
    }
  }

  // 3. Synthetic capabilities: non-default python runner for browse.py & altPythonLibs are surfaced verbatim,
  //    domain-matched Tier 1 tools rank before Tier 2, AND cross-domain CLI tools are NOT hidden behind one guessed bucket
  const webBrief = formatDomainToolsForBriefing("web", {
    toolsDir: "/opt/tools",
    pythonVersion: "Python 3.15.0",
    sensors: {
      "browse.py": { name: "browse.py", path: "/opt/tools/browse.py", available: true, runner: "python3.14" },
    },
    availableBins: ["ffuf", "phpggc", "badsecrets", "gdb", "r2", "jq"],
    availablePyLibs: ["requests", "jwt", "z3"],
    altPythonLibs: [
      { runner: "python3.14", libs: ["bs4", "ddddocr", "playwright"] },
    ],
  }).join(" | ");
  assert.match(webBrief, /browser=python3\.14 \/opt\/tools\/browse\.py/);
  assert.match(webBrief, /cli=phpggc,badsecrets,ffuf,jq,gdb,r2/);
  assert.match(webBrief, /py=z3,requests,jwt/);
  assert.match(webBrief, /py3\.14=ddddocr,playwright,bs4/);

  // Neutral general domain MUST expose installed tools across domains without hiding binary/forensics tools
  const generalBrief = formatDomainToolsForBriefing("general", {
    toolsDir: "/opt/tools",
    pythonVersion: "Python 3.15.0",
    sensors: {
      "browse.py": { name: "browse.py", path: "/opt/tools/browse.py", available: false, detail: "missing" },
    },
    availableBins: ["ffuf", "gdb", "r2", "jq", "tshark"],
    availablePyLibs: ["requests", "sympy", "z3"],
  }).join(" | ");
  assert.match(generalBrief, /cli=.*ffuf/);
  assert.match(generalBrief, /cli=.*gdb/);
  assert.match(generalBrief, /cli=.*tshark/);
  assert.match(generalBrief, /py=z3,sympy,requests/);

  // Tier 1 gap summary respects altPythonLibs (must not falsely report ddddocr/z3 missing when present in alt runner)
  const tier1Gaps = summarizeMissingTier1Capabilities({
    toolsDir: "/opt/tools",
    pythonVersion: "Python 3.15.0",
    sensors: { "browse.py": { name: "browse.py", path: "/opt/tools/browse.py", available: true, runner: "python3.14" } },
    availableBins: ["php", "phpggc", "r2", "jadx"],
    availablePyLibs: ["requests"],
    altPythonLibs: [{ runner: "python3.14", libs: ["ddddocr", "z3", "badsecrets"] }],
  });
  assert.deepEqual(tier1Gaps, []);

  // 4. Reverse domain vs binary_pwn decoupling + static-only network sensor/scanner suppression
  const makeCh = (overrides: Partial<{ name: string; description: string; container_addr: string[] }>) => ({
    unique_code: "dom-test",
    name: overrides.name ?? "Sample",
    description: overrides.description ?? "",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
    ...(overrides.container_addr ? { container_addr: overrides.container_addr } : {}),
  });
  assert.equal(inferDomain(makeCh({ name: "CrackMe", description: "[REVERSE] [Static/Attachment-Only]" })), "reverse");
  assert.equal(
    inferDomain(makeCh({ name: "GotYou", description: "[REVERSE] Static ELF linked against glibc 2.35" })),
    "reverse",
    "Explicit [REVERSE] tag MUST win over incidental body keyword 'glibc'",
  );
  assert.equal(inferDomain(makeCh({ name: "StaticGlibc", description: "Linked against glibc 2.39" })), "reverse");
  assert.equal(inferDomain(makeCh({ name: "StaticELF", description: "Analyze this ELF binary" })), "reverse");
  assert.equal(
    inferDomain(makeCh({ name: "LiveELF", description: "Exploit this ELF binary", container_addr: ["10.0.0.5:9999"] })),
    "binary_pwn",
  );
  assert.equal(inferDomain(makeCh({ name: "HeapNote", description: "[PWN] glibc heap challenge" })), "binary_pwn");
  assert.equal(
    resolveInitialDomain({
      ch: makeCh({ name: "DontBeAngry", description: "[REVERSE] [Static/Attachment-Only]" }),
      detectedBinary: true,
      detectedJava: false,
      detectedWaf: false,
      hasHttpService: false,
      hasNetworkTargets: false,
    }),
    "reverse",
  );
  assert.equal(
    resolveInitialDomain({
      ch: makeCh({ name: "OpaqueBin", description: "Check the attachment" }),
      detectedBinary: true,
      detectedJava: false,
      detectedWaf: false,
      hasHttpService: false,
      hasNetworkTargets: false,
    }),
    "reverse",
  );
  assert.equal(
    resolveInitialDomain({
      ch: makeCh({ name: "OpaqueService", description: "Connect to the service", container_addr: ["10.0.0.5:9999"] }),
      detectedBinary: true,
      detectedJava: false,
      detectedWaf: false,
      hasHttpService: false,
      hasNetworkTargets: true,
    }),
    "binary_pwn",
  );
  assert.equal(shortDomainTag("reverse"), "rev");

  const staticReverseBrief = formatDomainToolsForBriefing(
    "reverse",
    {
      toolsDir: "/opt/tools",
      pythonVersion: "Python 3.12.0",
      sensors: {
        "browse.py": { name: "browse.py", path: "/opt/tools/browse.py", available: true, runner: "python3" },
      },
      availableBins: ["ffuf", "sqlmap", "rizin", "objdump", "strings", "jadx"],
      availablePyLibs: ["z3", "sympy", "unicorn", "playwright"],
      wordlistDirs: ["/usr/share/seclists"],
    },
    { hasNetworkTargets: false },
  ).join(" | ");
  assert.equal(staticReverseBrief.includes("browse.py"), false, "Static reverse must omit headless browser");
  assert.equal(staticReverseBrief.includes("playwright"), false, "Static reverse must omit network-only Python libs");
  assert.equal(staticReverseBrief.includes("ffuf"), false, "Reverse briefing must omit web scanners");
  assert.equal(staticReverseBrief.includes("wordlists="), false, "Static reverse must omit web wordlists");
  assert.match(staticReverseBrief, /cli=rizin,objdump,jadx,strings/);

  const staticGeneralBrief = formatDomainToolsForBriefing(
    "general",
    {
      toolsDir: "/opt/tools",
      pythonVersion: "Python 3.12.0",
      sensors: {
        "browse.py": { name: "browse.py", path: "/opt/tools/browse.py", available: false },
      },
      availableBins: ["ffuf", "sqlmap", "nmap", "tshark", "exiftool", "7z", "sage"],
      availablePyLibs: ["Crypto", "z3", "sympy"],
    },
    { hasNetworkTargets: false },
  ).join(" | ");
  assert.equal(staticGeneralBrief.includes("browse.py"), false, "Static general must omit headless browser");
  assert.equal(staticGeneralBrief.includes("sqlmap"), false, "Static general must omit network scanners");
  assert.match(staticGeneralBrief, /cli=tshark,exiftool,sage,7z/);
});

test("Asset denoising filters anonymous/stale cookies and malformed IPs while tracking monotonic pivot topology and live shared PTYs", async () => {
  const dir = makeTempDir("fruit-pivot-denoise-");
  const code = `pivot-test-${Date.now()}`;
  try {
    const store = new ChallengeStateStore(dir, {
      unique_code: code,
      name: "Intranet Pivot Chain",
      description: "Multi-stage intranet test",
      flag_count: 4,
      correct_flag_count: 0,
      is_completed: false,
    });
    store.registerContainerEpoch(["10.0.177.73:80"]);

    // 1. Credential denoising: reject anonymous/captcha/stale cookies; keep authenticated cookies & dedup case-insensitively
    assert.equal(
      store.upsertCredential(
        { kind: "cookie", principal: "anonymous", secret: "PHPSESSID=abc", scope: "target_0 captcha" },
        "w1",
      ),
      false,
    );
    assert.equal(
      store.upsertCredential(
        { kind: "cookie", principal: "unknown", secret: "PHPSESSID=def", scope: "stale from prior worker cj.txt" },
        "w1",
      ),
      false,
    );
    assert.equal(
      store.upsertCredential(
        { kind: "cookie", principal: "guest", secret: "PHPSESSID=guest_ok", scope: "target_0/app" },
        "w1",
      ),
      true,
      "Authenticated low-privilege guest session MUST NOT be wrongly dropped",
    );
    assert.equal(
      store.upsertCredential(
        { kind: "cookie", principal: "admin", secret: "PHPSESSID=real_admin", scope: "target_0/admin" },
        "w1",
      ),
      true,
    );
    assert.equal(
      store.upsertCredential(
        { kind: "COOKIE", principal: "Admin", secret: "PHPSESSID=real_admin", scope: "target_0/admin" },
        "w2",
      ),
      false,
      "Case-insensitive duplicate credential in same epoch MUST be ignored",
    );

    // 2. Internal host validation: reject prose/unknown strings; snapshot prioritizes hosts with verified ports & caps at 20
    const badHost = store.upsertInternalHost(
      { ip: "unknown (Docker alias internal-api)", source: "conclude:w1" },
      "w1",
      { proxyPort: 9999 },
    );
    assert.equal(badHost.accepted, false);
    assert.equal(badHost.reason, "invalid_host_identifier");

    for (let i = 2; i <= 25; i++) {
      store.upsertInternalHost(
        { ip: `172.19.0.${i}`, source: "conclude:w1", ports: i === 24 ? [80, 22] : undefined },
        "w1",
        { proxyPort: 9999 },
      );
    }

    // 3. Conclude ingests pivots; monotonic access upgrade (root MUST NOT downgrade back to unauth); gateways rejected
    ingestConcludeReport(
      {
        confirmed_facts: [],
        credentials: [],
        internal_hosts: [],
        pivots: [
          {
            host: "172.19.0.24",
            access: "root",
            via: "socks5://127.0.0.1:10808",
            pty_session: "oa_ssh",
            reachable_subnets: ["192.168.20.0/24"],
            flags_claimed: 1,
            note: "OA jump server",
          },
          {
            host: "172.19.0.1",
            access: "unauth",
            note: "gateway must be rejected",
          },
        ],
        dead_ends: [],
        open_leads: [],
        artifact_refs: [],
      },
      store,
      { proxyPort: 9999 },
      "w1",
      "wave_complete",
    );

    // Subsequent lower-access report MUST NOT downgrade root -> unauth or reduce flags_claimed
    store.upsertPivot(
      {
        host: "172.19.0.24",
        access: "unauth",
        reachable_subnets: ["10.10.1.0/24"],
        flags_claimed: 0,
      },
      "w2",
      { proxyPort: 9999 },
    );

    const pivots = store.getAssets().pivots ?? [];
    assert.equal(pivots.length, 1);
    assert.equal(pivots[0].access, "root");
    assert.equal(pivots[0].flags_claimed, 1);
    assert.deepEqual(pivots[0].reachable_subnets, ["192.168.20.0/24", "10.10.1.0/24"]);

    // 4. Live shared PTY inspection surfaces running tmux session directly in snapshot and cleans up on kill
    const sharedSock = sharedTmuxSocketName(code);
    await executePtyAction(sharedSock, dir, {
      action: "open",
      session: "socks_10808",
      scope: "shared",
      cmd: "/bin/sh -c 'echo TUNNEL_READY_10808; sleep 30'",
      wait_ms: 250,
    });
    const live = listSharedPtySessions(code);
    assert.equal(live.length, 1);
    assert.equal(live[0].name, "socks_10808");
    assert.match(live[0].preview, /TUNNEL_READY_10808/);

    const snap = store.renderCompactSnapshot(4000);
    assert.match(snap, /## Pivot & Foothold Topology/);
    // oa_ssh is NOT in liveSharedPtys -> deterministically reconciled as dead-reopen
    assert.match(snap, /172\.19\.0\.24 \[root\] via=socks5:\/\/127\.0\.0\.1:10808 pty=oa_ssh\(dead-reopen\)/);
    assert.match(snap, /## Live Shared PTYs/);
    assert.match(snap, /\[socks_10808\].*TUNNEL_READY_10808/);
    assert.match(snap, /172\.19\.0\.24 ports=\[80,22\]/);
    assert.match(snap, /\[\+4 additional internal host\(s\) in assets\.json\]/);

    // When pivot references the actually-live shared PTY, snapshot marks it (live)
    store.upsertPivot({ host: "172.19.0.24", pty_session: "socks_10808" }, "w2", { proxyPort: 9999 });
    const snapLive = store.renderCompactSnapshot(4000);
    assert.match(snapLive, /172\.19\.0\.24 \[root\].*pty=socks_10808\(live\)/);

    killSharedPtyServer(code);
    assert.deepEqual(listSharedPtySessions(code), []);
  } finally {
    killSharedPtyServer(code);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave 3 Kernel Correctness: EvidenceGate, StateStore epoch/sibling invariants, Vision magic bytes, Wave narrowing reset, and TerminalUI height/EPIPE safety", () => {
  const dir = makeTempDir("fruit-w3-kernel-");
  try {
    const ctrlDir = path.join(dir, ".control");
    fs.mkdirSync(ctrlDir, { recursive: true });
    fs.writeFileSync(path.join(ctrlDir, "secret.json"), "{}");

    // 1. EvidenceGate: bare type='fact' requires evidence; directories & .control/ rejected; untrusted author cannot spoof platform:
    assert.equal(sanitizeBoardWrite({ type: "fact", title: "Bare fact" }, dir).downgraded, true);
    assert.equal(sanitizeBoardWrite({ type: "fact", title: "Dir spoof", status: "confirmed", evidence_artifact: "." }, dir).downgraded, true);
    assert.equal(sanitizeBoardWrite({ type: "fact", title: "Ctrl spoof", status: "confirmed", evidence_artifact: ".control/secret.json" }, dir).downgraded, true);
    assert.equal(
      sanitizeBoardWrite({ type: "fact", title: "Spoof platform", status: "confirmed", evidence_artifact: "platform:fake", author: "w1" }, dir).downgraded,
      true,
    );
    assert.equal(
      sanitizeBoardWrite({ type: "fact", title: "Real platform", status: "confirmed", evidence_artifact: "platform:hint", author: "kernel" }, dir).downgraded,
      false,
    );

    // 2. StateStore: siblingTargetIps enforced without persisting to permanent forbidden_hosts; reused=true bumps epoch on addr change;
    //    duplicate internal_host returns added:false
    const ch = { unique_code: "w3-01", name: "W3", description: "", flag_count: 1, correct_flag_count: 0, is_completed: false };
    const store = new ChallengeStateStore(dir, ch);

    const ep1 = store.registerContainerEpoch(["[fd00::10]:8080"], false);
    assert.equal(ep1, 1);
    const sibBlocked = store.upsertInternalHost({ ip: "10.0.5.99", source: "conclude", ports: [80] }, "w1", {
      proxyPort: 9999,
      extraForbidden: ["10.0.5.99"],
    });
    assert.equal(sibBlocked.accepted, false);
    assert.equal(store.getAssets().forbidden_hosts.includes("10.0.5.99"), false, "Transient sibling IP must NOT pollute permanent forbidden_hosts");

    const add1 = store.upsertInternalHost({ ip: "10.0.5.20", source: "conclude", ports: [80] }, "w1", { proxyPort: 9999 });
    assert.equal(add1.accepted, true);
    assert.equal(add1.added, true);
    const addDup = store.upsertInternalHost({ ip: "10.0.5.20", source: "conclude", ports: [443] }, "w1", { proxyPort: 9999 });
    assert.equal(addDup.accepted, true);
    assert.equal(addDup.added, false);

    assert.equal(computeChallengeProgress(store).goalScore, 12);
    // Reused=true with changed address MUST bump epoch and exclude prior-epoch internal_hosts from goalScore
    const ep2 = store.registerContainerEpoch(["[fd00::20]:9090"], true);
    assert.equal(ep2, 2);
    assert.equal(computeChallengeProgress(store).goalScore, 0);

    const rendered = store.renderCompactSnapshot(2000);
    assert.match(rendered, /\[fd00::20\]:9090/);

    // 3. Vision magic-byte enforcement: text file disguised as .png MUST be rejected
    assert.equal(detectImageMimeType(Buffer.from("not-a-png-text-secret"), "fake.png"), null);

    // 4. Wave narrowing verdict resets consecutive staleWaves counter
    const narrowEval = evaluateWaveDecision({
      decision: { action: "continue", investment: "focus", progress_verdict: "narrowing", rationale: "ruled out A" },
      pass: 1,
      wave: 2,
      maxWaves: 4,
      extraWavesGranted: 0,
      staleWaves: 1,
      lastRunHitContextReset: false,
      acceptedFlags: 0,
      expectedFlags: 1,
      remainingMs: 300_000,
    });
    assert.equal(narrowEval.nextStaleWaves, 0);
    assert.equal(narrowEval.shouldBreak, false);

    // 5. TerminalUI: destroyed stream never throws, and tall footer clamps to terminal rows - 2
    const fakeTty = new PassThrough() as PassThrough & { isTTY?: boolean; columns?: number; rows?: number };
    fakeTty.isTTY = true;
    fakeTty.columns = 80;
    fakeTty.rows = 8;
    const chunks: string[] = [];
    fakeTty.on("data", (c) => chunks.push(c.toString("utf-8")));
    const prevCi = process.env.CI;
    const prevNoColor = process.env.NO_COLOR;
    const prevHosted = process.env.TSECBENCH_HOSTED;
    const prevTerm = process.env.TERM;
    delete process.env.CI;
    delete process.env.NO_COLOR;
    delete process.env.TSECBENCH_HOSTED;
    process.env.TERM = "xterm-256color";
    try {
      const ui = new TerminalUI({ maxConcurrency: 4, totalBudgetSec: 600, stream: fakeTty });
      assert.equal(ui.isInteractive(), true);
      ui.start();
      for (let s = 1; s <= 4; s++) {
        ui.updateSlot(s, { status: "active", challengeCode: `ch-${s}`, phase: "Team", lastAction: "probing" });
      }
      ui.logEvent("INFO", "test", "hello");
      const renderedOut = chunks.join("");
      assert.match(renderedOut, /\+\d+ more line\(s\)/);
      fakeTty.destroy();
      assert.doesNotThrow(() => ui.logEvent("INFO", "test", "after-destroy"));
      ui.stop();
    } finally {
      if (prevCi !== undefined) process.env.CI = prevCi;
      if (prevNoColor !== undefined) process.env.NO_COLOR = prevNoColor;
      if (prevHosted !== undefined) process.env.TSECBENCH_HOSTED = prevHosted;
      if (prevTerm !== undefined) process.env.TERM = prevTerm; else delete process.env.TERM;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Conclude hardening: asset-before-dead_end prevents self-reopening AND JSON repair + warm retry recovers broken quotes", async () => {
  const dir = makeTempDir("fruit-conclude-hard-");
  try {
    // 1. Deterministic JSON repair: unescaped inner double quotes + trailing comma must parse cleanly
    const brokenJson = `\`\`\`json
{
  "confirmed_facts": [
    { "title": "Auth rule", "detail": "Server returned "Invalid Type" error on /api", "evidence_artifact": "HTTP/1.1 403 Invalid Type", }
  ],
  "credentials": [],
  "internal_hosts": [],
  "pivots": [],
  "dead_ends": [],
  "open_leads": [],
  "artifact_refs": []
}
\`\`\``;
    const repaired = parseConcludeJson(brokenJson);
    assert.ok(repaired, "Broken inner double quotes and trailing commas must be deterministically repaired");
    assert.equal(repaired.confirmed_facts.length, 1);
    assert.match(repaired.confirmed_facts[0].detail, /Invalid Type/);

    // 2. runWarmConclude performs 1 warm JSON repair retry before returning null
    const ch = { unique_code: "conc-01", name: "C", description: "", flag_count: 1, correct_flag_count: 0, is_completed: false };
    const store = new ChallengeStateStore(dir, ch);
    store.registerContainerEpoch(["10.0.0.5:8080"]);
    // Pre-existing prior-session dead end (evaluated BEFORE credentials existed)
    store.recordValidatedNode({
      type: "hypothesis",
      title: "Prior unauth admin route check",
      detail: "Denied before login",
      status: "dead",
      evidence_artifact: "HTTP/1.1 403 Forbidden on /admin",
      excluded_scope: "GET /admin unauthenticated",
      failure_class: "access_denied",
      target_scope: "target_0:/admin",
      author: "w0",
    });

    const promptsSeen: string[] = [];
    const fakeWorker = {
      workerId: "s1-p1-lead",
      canAcceptCommands: () => true,
      isRunning: () => true,
      wasAbortRequested: () => false,
      promptAndWait: async (msg: string) => {
        promptsSeen.push(msg);
        if (promptsSeen.length === 1) return "NOT JSON AT ALL";
        return JSON.stringify({
          confirmed_facts: [
            { title: "Admin token acquired", detail: "Logged in as admin", evidence_artifact: "HTTP/1.1 200 admin=true" },
          ],
          credentials: [
            { kind: "password", principal: "admin", secret: "s3cr3t-pass", scope: "target_0" },
          ],
          internal_hosts: [],
          pivots: [],
          dead_ends: [
            {
              title: "Same-session tested static path",
              detail: "Returned 404 after admin login",
              evidence_artifact: "HTTP/1.1 404 Not Found on /static/test",
              excluded_scope: "GET /static/test with admin cookie",
              failure_class: "no_observable_effect",
              target_scope: "target_0:/static",
            },
          ],
          open_leads: [],
          artifact_refs: [],
        });
      },
    } as unknown as PiRpcWorker;

    const warmRes = await runWarmConclude(fakeWorker, store, { proxyPort: 9999 }, "team_lead_seg1_complete");
    assert.ok(warmRes, "Warm conclude should recover on single syntax-repair retry");
    assert.equal(promptsSeen.length, 2, "Exactly one warm repair retry expected");

    // 3. ADR-0021: scoped dead ends are NEVER silently flipped back to open by Conclude credential ingestion!
    const g = replayGraph(dir);
    const nodes = Object.values(g.nodes);
    const sameSessionDead = nodes.find((n) => n.title === "Same-session tested static path");
    const priorDead = nodes.find((n) => n.title === "Prior unauth admin route check");
    assert.ok(sameSessionDead);
    assert.equal(sameSessionDead.status, "dead", "Same-session dead_end must stay DEAD");
    assert.ok(priorDead);
    assert.equal(priorDead.status, "dead", "Prior-session scoped dead_end must NOT be silently auto-reopened by credentials");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
