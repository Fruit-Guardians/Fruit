import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildWorkerCommandEnv } from "../src/kernel/security/offline_guard.js";
import {
  buildBwrapLaunch,
  buildSeatbeltLaunch,
  buildSeatbeltProfile,
  createCommandSandboxWrapper,
  probeOsSandbox,
  resetOsSandboxProbeCacheForTests,
  shouldEnableOsNetIsolation,
} from "../src/kernel/security/os_sandbox.js";
import { checkCommandScope, hasCrossRunIsolationViolation } from "../src/kernel/security/scope_policy.js";
import { OUTPUT_MAX_BYTES, OUTPUT_MAX_LINES, shapeToolOutput, SleepPollingTracker } from "../src/pi-extensions/output-and-pacing.js";

function setupMockChallengeTree(): {
  root: string;
  runsRoot: string;
  runDir: string;
  chDir: string;
  siblingChDir: string;
  roDir: string;
  w1Dir: string;
  w2Dir: string;
  ctrlDir: string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-os-sandbox-"));
  const runsRoot = path.join(root, "runs");
  const runDir = path.join(runsRoot, "run-a");
  const chDir = path.join(runDir, "ch-1");
  const siblingChDir = path.join(runDir, "ch-2");
  const roDir = path.join(chDir, "ro");
  const w1Dir = path.join(chDir, "workers", "w1");
  const w2Dir = path.join(chDir, "workers", "w2");
  const ctrlDir = path.join(chDir, ".control");
  const pinwhyDir = path.join(chDir, ".pinwhy");
  fs.mkdirSync(roDir, { recursive: true });
  fs.mkdirSync(w1Dir, { recursive: true });
  fs.mkdirSync(w2Dir, { recursive: true });
  fs.mkdirSync(path.join(w1Dir, ".pi-sessions"), { recursive: true });
  fs.mkdirSync(path.join(w1Dir, ".pi-agent"), { recursive: true });
  fs.mkdirSync(path.join(w2Dir, ".pi-sessions"), { recursive: true });
  fs.mkdirSync(ctrlDir, { recursive: true });
  fs.mkdirSync(pinwhyDir, { recursive: true });
  fs.mkdirSync(siblingChDir, { recursive: true });
  fs.writeFileSync(path.join(roDir, "chall.txt"), "RO_SECRET_INPUT\n", "utf-8");
  fs.writeFileSync(path.join(w2Dir, "notes.txt"), "PEER_NOTE\n", "utf-8");
  fs.writeFileSync(path.join(w1Dir, ".pi-sessions", "s1.jsonl"), "SESSION_INTERNAL_SECRET\n", "utf-8");
  fs.writeFileSync(path.join(w1Dir, ".pi-agent", "models.json"), "AGENT_MODEL_CFG\n", "utf-8");
  fs.writeFileSync(path.join(w2Dir, ".pi-sessions", "s2.jsonl"), "PEER_SESSION_SECRET\n", "utf-8");
  fs.writeFileSync(path.join(ctrlDir, "w1.json"), '{"workerToken":"top_secret"}\n', "utf-8");
  fs.writeFileSync(path.join(pinwhyDir, "events.jsonl"), '{"id":"f1"}\n', "utf-8");
  fs.writeFileSync(path.join(siblingChDir, "assets.json"), '{"flags":["OLD_FLAG"]}\n', "utf-8");
  return { root, runsRoot, runDir, chDir, siblingChDir, roDir, w1Dir, w2Dir, ctrlDir };
}

test("shouldEnableOsNetIsolation enables kernel net isolation ONLY for static offline challenges", () => {
  const bwrap = { mode: "bwrap" as const, netIsolationSupported: true, detail: "bubblewrap (fs+pid+net)" };
  const bwrapNoNet = { mode: "bwrap" as const, netIsolationSupported: false, detail: "bubblewrap (fs+pid)" };
  const none = { mode: "none" as const, netIsolationSupported: false, detail: "app_guard_only" };

  assert.equal(shouldEnableOsNetIsolation(bwrap, { offline: true, allowedTargets: [], allowedHosts: [] }), true);
  assert.equal(shouldEnableOsNetIsolation(bwrap, { offline: true, allowedTargets: ["http://10.0.1.5:8080"] }), false);
  assert.equal(shouldEnableOsNetIsolation(bwrap, { offline: true, allowedHosts: ["10.0.1.5"] }), false);
  assert.equal(shouldEnableOsNetIsolation(bwrap, { offline: false, allowedTargets: [] }), false);
  assert.equal(shouldEnableOsNetIsolation(bwrapNoNet, { offline: true, allowedTargets: [] }), false);
  assert.equal(shouldEnableOsNetIsolation(none, { offline: true, allowedTargets: [] }), false);
});

test("buildBwrapLaunch generates exact same-path mounts, hides .control/runs/$HOME, and toggles --unshare-net", () => {
  const t = setupMockChallengeTree();
  try {
    const staticLaunch = buildBwrapLaunch(
      "/bin/bash",
      ["-c", "echo hi"],
      t.w1Dir,
      { mode: "bwrap", challengeDir: t.chDir, workerDir: t.w1Dir, runDir: t.runDir, isolateNet: true },
      {},
    );
    assert.equal(staticLaunch.command, "bwrap");
    assert.ok(staticLaunch.args.includes("--unshare-pid"));
    assert.ok(staticLaunch.args.includes("--die-with-parent"));
    assert.ok(staticLaunch.args.includes("--unshare-net"));
    const joined = staticLaunch.args.join(" ");
    assert.ok(joined.includes(`--tmpfs ${fs.realpathSync(t.chDir)}`), "challengeDir must be masked by tmpfs");
    assert.ok(joined.includes(`--ro-bind ${fs.realpathSync(t.roDir)} ${fs.realpathSync(t.roDir)}`), "ro/ must be mounted read-only");
    assert.ok(joined.includes(`--bind ${fs.realpathSync(t.w1Dir)} ${fs.realpathSync(t.w1Dir)}`), "own workerDir must be mounted read-write");
    assert.ok(joined.includes(`--tmpfs ${fs.realpathSync(path.join(t.w1Dir, ".pi-sessions"))}`), "own .pi-sessions must be masked");
    assert.ok(joined.includes(`--tmpfs ${fs.realpathSync(path.join(t.w2Dir, ".pi-sessions"))}`), "peer .pi-sessions must be masked");
    assert.equal(joined.includes(".control"), false, ".control must never be bind-mounted into bwrap");

    const dynamicLaunch = buildBwrapLaunch(
      "/bin/bash",
      ["-c", "curl http://10.0.1.5"],
      t.w1Dir,
      { mode: "bwrap", challengeDir: t.chDir, workerDir: t.w1Dir, runDir: t.runDir, isolateNet: false },
      {},
    );
    assert.equal(dynamicLaunch.args.includes("--unshare-net"), false, "dynamic target challenge must share network namespace");
  } finally {
    fs.rmSync(t.root, { recursive: true, force: true });
  }
});

test("buildWorkerCommandEnv disables DEBUGINFOD_URLS and skips HTTP_PROXY when osNetIsolated is true", () => {
  const envDynamic = buildWorkerCommandEnv(
    { PATH: "/usr/bin", DEBUGINFOD_URLS: "https://debuginfod.ubuntu.com", DEEPSEEK_API_KEY: "sk-secret" },
    {
      challengeDir: "/tmp/ch",
      workerDir: "/tmp/ch/workers/w1",
      allowedTargets: ["http://10.0.1.5:8080"],
      offlineProxyPort: 45678,
      osNetIsolated: false,
    },
  );
  assert.equal(envDynamic.DEBUGINFOD_URLS, "");
  assert.equal(envDynamic.DEEPSEEK_API_KEY, undefined);
  assert.equal(envDynamic.HTTP_PROXY, "http://127.0.0.1:45678");

  const envStaticNetIsolated = buildWorkerCommandEnv(
    { PATH: "/usr/bin", HTTP_PROXY: "http://127.0.0.1:9999" },
    {
      challengeDir: "/tmp/ch",
      workerDir: "/tmp/ch/workers/w1",
      allowedTargets: [],
      offlineProxyPort: 45678,
      osNetIsolated: true,
    },
  );
  assert.equal(envStaticNetIsolated.DEBUGINFOD_URLS, "");
  assert.equal(envStaticNetIsolated.HTTP_PROXY, undefined, "kernel-isolated static net must not inject unreachable host proxy");
  assert.equal(envStaticNetIsolated.HTTPS_PROXY, undefined);

  const envSeatbelt = buildWorkerCommandEnv(
    { PATH: "/usr/bin" },
    {
      challengeDir: "/tmp/ch",
      workerDir: "/tmp/ch/workers/w1",
      allowedTargets: [],
      osSandboxMode: "seatbelt",
    },
  );
  assert.equal(envSeatbelt.XDG_CACHE_HOME, path.join("/tmp/ch/workers/w1", ".sandbox_tmp", "xdg", "cache"));
  assert.equal(envSeatbelt.XDG_CONFIG_HOME, path.join("/tmp/ch/workers/w1", ".sandbox_tmp", "xdg", "config"));
  assert.equal(envSeatbelt.XDG_DATA_HOME, path.join("/tmp/ch/workers/w1", ".sandbox_tmp", "xdg", "data"));
});

test("probeOsSandbox honors FRUIT_DISABLE_OS_SANDBOX=1 and createCommandSandboxWrapper returns undefined on none", () => {
  resetOsSandboxProbeCacheForTests();
  const disabled = probeOsSandbox({ FRUIT_DISABLE_OS_SANDBOX: "1" });
  assert.equal(disabled.mode, "none");
  assert.equal(disabled.netIsolationSupported, false);
  assert.equal(
    createCommandSandboxWrapper({
      osSandboxMode: "none",
      challengeDir: "/tmp/ch",
      workerDir: "/tmp/ch/workers/w1",
    }),
    undefined,
  );
});

test("live OS sandbox enforcement (macOS Seatbelt / Linux bwrap) isolates FS, .control, sibling runs, and static net", {
  skip: process.platform !== "darwin" && process.platform !== "linux",
}, () => {
  resetOsSandboxProbeCacheForTests();
  const probe = probeOsSandbox();
  if (probe.mode === "none") return;

  const t = setupMockChallengeTree();
  try {
    const spec = {
      mode: probe.mode,
      challengeDir: t.chDir,
      workerDir: t.w1Dir,
      runDir: t.runDir,
      isolateNet: probe.netIsolationSupported,
    };
    const launch = (cmd: string) =>
      probe.mode === "bwrap"
        ? buildBwrapLaunch("/bin/bash", ["-c", cmd], t.w1Dir, spec)
        : buildSeatbeltLaunch("/bin/bash", ["-c", cmd], spec);

    const runInBox = (cmd: string) => {
      const l = launch(cmd);
      return spawnSync(l.command, l.args, { cwd: t.w1Dir, encoding: "utf-8", timeout: 5_000 });
    };

    // 1. Reading ro/ and peer worker succeeds, writing own workerDir succeeds
    const rOk = runInBox(`cat "${t.roDir}/chall.txt" && cat "${t.w2Dir}/notes.txt" && echo WROTE > "${t.w1Dir}/ok.txt" && cat "${t.w1Dir}/ok.txt"`);
    assert.equal(rOk.status, 0, `expected allowed ops to succeed, stderr=${rOk.stderr}`);
    assert.match(rOk.stdout, /RO_SECRET_INPUT/);
    assert.match(rOk.stdout, /PEER_NOTE/);
    assert.match(rOk.stdout, /WROTE/);
    assert.doesNotMatch(rOk.stderr, /getcwd: cannot access parent directories/i);

    // 2. Reading .control/, .pi-sessions/, .pi-agent/, and sibling challenge fails at kernel level
    const rCtrl = runInBox(`cat "${t.ctrlDir}/w1.json"`);
    assert.notEqual(rCtrl.status, 0, ".control must be unreadable inside OS sandbox");
    assert.doesNotMatch(rCtrl.stdout, /top_secret/);

    const rPiSess = runInBox(`cat "${t.w1Dir}/.pi-sessions/s1.jsonl" "${t.w2Dir}/.pi-sessions/s2.jsonl" "${t.w1Dir}/.pi-agent/models.json"`);
    assert.notEqual(rPiSess.status, 0, ".pi-sessions and .pi-agent must be hidden/unreadable inside OS sandbox");
    assert.doesNotMatch(rPiSess.stdout, /SESSION_INTERNAL_SECRET|PEER_SESSION_SECRET|AGENT_MODEL_CFG/);

    const rSib = runInBox(`cat "${t.siblingChDir}/assets.json"`);
    assert.notEqual(rSib.status, 0, "sibling challenge must be unreadable inside OS sandbox");
    assert.doesNotMatch(rSib.stdout, /OLD_FLAG/);

    // 3. Writing ro/ and peer worker dir fails at kernel level
    const rRoWrite = runInBox(`echo hacked > "${t.roDir}/evil.txt"`);
    assert.notEqual(rRoWrite.status, 0, "ro/ must be non-writable inside OS sandbox");
    assert.equal(fs.existsSync(path.join(t.roDir, "evil.txt")), false);

    const rPeerWrite = runInBox(`echo hacked > "${t.w2Dir}/evil.txt"`);
    assert.notEqual(rPeerWrite.status, 0, "peer worker dir must be non-writable inside OS sandbox");
    assert.equal(fs.existsSync(path.join(t.w2Dir, "evil.txt")), false);

    // 4. Static offline net isolation blocks public internet while keeping localhost bind working
    if (probe.netIsolationSupported) {
      const rLo = runInBox(`python3 -c "import socket; s=socket.socket(); s.bind(('127.0.0.1', 0)); print('LO_BIND_OK')"`);
      assert.equal(rLo.status, 0, `localhost bind must work inside isolated net, stderr=${rLo.stderr}`);
      assert.match(rLo.stdout, /LO_BIND_OK/);

      const rExt = runInBox(`python3 -c "import socket; s=socket.socket(); s.settimeout(1.5); s.connect(('1.1.1.1', 80)); print('EXT_OK')"`);
      assert.notEqual(rExt.status, 0, "public internet connect must fail under static offline OS net isolation");
      assert.doesNotMatch(rExt.stdout, /EXT_OK/);
    }

    if (probe.mode === "seatbelt") {
      const sbpl = buildSeatbeltProfile(spec);
      assert.match(sbpl, /\(deny file-write\*\)/);
      assert.match(sbpl, /\(deny network-outbound\)/);
    }
  } finally {
    fs.rmSync(t.root, { recursive: true, force: true });
  }
});

test("Phase 1 unshackling: remote RCE/SSRF payloads, raw HTML preservation, read passthrough, and relaxed PacingGuard", () => {
  const t = setupMockChallengeTree();
  try {
    // 1. Remote RCE scripts mentioning ~/.ssh or find ~ inside heredocs or HTTP payload args must NOT false-positive
    const remoteRceHeredoc = [
      "cat <<'EOF' > exp.py",
      "import requests",
      "requests.post('http://10.0.1.5/exec', data={'cmd': 'cat ~/.ssh/id_rsa && find ~ -name \"*flag*\"'})",
      "EOF",
    ].join("\n");
    assert.equal(hasCrossRunIsolationViolation(remoteRceHeredoc, t.chDir, t.w1Dir, t.runDir), false);
    assert.equal(
      hasCrossRunIsolationViolation("curl -s http://10.0.1.5/exec -d 'cmd=cat ~/.ssh/id_rsa'", t.chDir, t.w1Dir, t.runDir),
      false,
    );
    // Top-level local home scan still blocked in degraded app_guard_only mode
    assert.equal(hasCrossRunIsolationViolation("find $HOME -maxdepth 3 -name '*.env'", t.chDir, t.w1Dir, t.runDir), true);

    // 2. Remote SSRF payloads targeting target's own 169.254.169.254 must NOT be blocked; direct host fetch still blocked
    const ctx = { proxyPort: 43123, environmentConstraints: { blockPublicInternet: true }, offlineAllowedHosts: ["10.0.1.5"] };
    assert.equal(
      checkCommandScope("curl -s http://10.0.1.5/fetch -d 'url=http://169.254.169.254/latest/meta-data/'", ctx).forbidden,
      false,
    );
    assert.equal(
      checkCommandScope("curl -s 'http://10.0.1.5/ssrf?u=http://169.254.169.254/latest/meta-data/'", ctx).forbidden,
      false,
    );
    assert.equal(
      checkCommandScope("cat <<'EOF' > ssrf.py\nimport requests\nrequests.get('http://10.0.1.5/f', params={'u':'http://169.254.169.254/'})\nEOF", ctx).forbidden,
      false,
    );
    assert.equal(checkCommandScope("curl -s http://169.254.169.254/latest/meta-data/", ctx).forbidden, true);
    assert.equal(checkCommandScope("curl -s http://127.0.0.1:43123/v1/chat/completions", ctx).forbidden, true);

    // 3. Output governor: 32KB/600L ceiling, no HTML rewriting, read passthrough
    assert.equal(OUTPUT_MAX_BYTES, 32_768);
    assert.equal(OUTPUT_MAX_LINES, 600);
    const bigRead = Array.from({ length: 700 }, (_, i) => `line_${i}: ${"x".repeat(60)}`).join("\n");
    const readRes = shapeToolOutput("read", bigRead, "/tmp/read.log");
    assert.equal(readRes.shaped, false, "native read must pass through without double truncation");
    assert.equal(readRes.text, bigRead);

    const bigHtml = `HTTP/1.1 200 OK\nContent-Type: text/html\n\n<!DOCTYPE html><html><body><div>${"x".repeat(35_000)}</div><span id="ssti">49_REFLECTED</span></body></html>`;
    const htmlRes = shapeToolOutput("bash", bigHtml, "/tmp/html.log");
    assert.equal(htmlRes.shaped, true);
    assert.doesNotMatch(htmlRes.text, /shaped HTML -> semantic skeleton/);
    assert.match(htmlRes.text, /49_REFLECTED/, "raw tail HTML reflection must stay intact");

    // 4. PacingGuard: allows legitimate waits/watchdogs (<45s), blocks single sleep >=45s (even with trailing cmd) & 3x >=15s polls
    const tracker = new SleepPollingTracker();
    assert.equal(tracker.evaluateBash("sleep 30 && curl -s http://10.0.1.5/").blocked, false);
    assert.equal(tracker.evaluateBash("(for i in $(seq 1 40); do kill -9 99999 2>/dev/null; sleep 1; done) &").blocked, false);
    assert.equal(tracker.evaluateBash("while ! curl -sf http://10.0.1.5/; do sleep 3; done").blocked, false);
    assert.equal(tracker.evaluateBash("sleep 45 && tail -n 5 bg.log").blocked, true);
    assert.equal(tracker.evaluateBash("sleep 240; wc -c out.log").blocked, true);
    assert.equal(tracker.evaluateBash("sleep 300; echo done").blocked, true);
    assert.equal(tracker.evaluateBash("sleep 60").blocked, true);
    assert.equal(tracker.evaluateBash("sleep 2m").blocked, true);

    tracker.reset();
    assert.equal(tracker.evaluateBash("sleep 30 && wc -l trace.out").blocked, false);
    assert.equal(tracker.evaluateBash("sleep 25 && wc -l trace.out").blocked, false);
    const thirdLong = tracker.evaluateBash("sleep 20 && wc -l trace.out");
    assert.equal(thirdLong.blocked, true, "3x consecutive >=15s sleeps totaling >=60s must hard-block");

    tracker.reset();
    assert.equal(tracker.evaluateBash("sleep 12 && tail -n 5 bg.log").blocked, false);
    assert.equal(tracker.evaluateBash("sleep 11 && tail -n 5 bg.log").blocked, false);
    const third = tracker.evaluateBash("sleep 10 && tail -n 5 bg.log");
    assert.equal(third.blocked, false, "3x moderate sleep poll (<15s each) should emit non-blocking hint");
    assert.match(third.hint ?? "", /\[PACING HINT\]/);
    assert.equal(tracker.evaluateBash("sleep 14 && tail -n 5 bg.log").blocked, false);
    const fifth = tracker.evaluateBash("sleep 14 && tail -n 5 bg.log");
    assert.equal(fifth.blocked, true, "5x consecutive unproductive sleep polls totaling >=60s still hard-blocks");
  } finally {
    fs.rmSync(t.root, { recursive: true, force: true });
  }
});
