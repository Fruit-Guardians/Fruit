/**
 * Phase 2 安全边界独立回归测试：
 * 验证三层安全边界模型（Layer 1 运行时不可关闭底线 -> Layer 2 环境约束 -> Layer 3 显式授权与 Deny Overrides）、
 * `.control/` 符号链接与路径穿越拦截、以及 `scope_policy.ts` / `evidence_gate.ts` 职责拆分后的行为一致性。
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { isFrameworkMetaNoise, sanitizeBoardWrite } from "../src/kernel/state/evidence_gate.js";
import { buildWorkerCommandEnv, OfflineEgressProxy } from "../src/kernel/security/offline_guard.js";
import {
  buildWorkerIsolationLaunch,
  checkProcessKillCommand,
  extractDockerContainerNames,
  findWorkerOrphanPids,
  reapWorkerOrphanProcesses,
} from "../src/kernel/security/process_isolation.js";
import {
  checkCommandScope,
  hasCrossRunIsolationViolation,
  isControlDirectoryPath,
  isCrossRunIsolatedPath,
  isForbiddenTarget,
  isHostHomeEscapedPath,
  isInternalOrPrivateHost,
  isKernelWriteProtectedPath,
  isPeerWorkerWritePath,
} from "../src/kernel/security/scope_policy.js";
import envAndScopeGuard from "../src/pi-extensions/env-and-scope-guard.js";
import { analyzeShellSleepCommand, shapeToolOutput, SleepPollingTracker } from "../src/pi-extensions/output-and-pacing.js";
import { ChallengeStateStore } from "../src/kernel/state/state_store.js";
import { runSparseCritic } from "../src/strategy/critic.js";
import { runReasoner } from "../src/strategy/reasoner.js";
import {
  checkCommandScope as checkCommandScopeViaFacade,
  sanitizeBoardWrite as sanitizeBoardWriteViaFacade,
} from "../src/kernel/state/verifier_gate.js";
import { parseCliArgs } from "../src/runners/cli.js";
import { buildStaticSystemPrompt, buildTeamLeadSystemPrompt } from "../src/strategy/pacing.js";
import { makeTempDir } from "./helpers.js";

test("Phase 2 Layer 1: runtime_baseline cannot be disabled even when all Layer 2 env constraints are off", () => {
  const relaxedEnvCtx = {
    proxyPort: 43210,
    benchmarkHost: "bench.example.com",
    environmentConstraints: {
      blockPlatformApis: false,
      blockInfraPorts: false,
      blockPrivateGateways: false,
    },
  };

  // L0 代理端口（IPv4 / localhost / IPv6 / 0.0.0.0）永远不可放开
  for (const target of [
    "http://127.0.0.1:43210/v1/chat/completions",
    "http://localhost:43210/internal/flag",
    "http://[::1]:43210/internal/asset",
    "http://0.0.0.0:43210/v1",
  ]) {
    const v = isForbiddenTarget(target, relaxedEnvCtx);
    assert.equal(v.forbidden, true, `Layer 1 must block ${target}`);
    assert.equal(v.layer, "runtime_baseline");
  }

  // 非代理端口的本地回环高位端口继续放行（SOCKS5 隧道 / 本地调试）
  assert.equal(isForbiddenTarget("http://127.0.0.1:10808", relaxedEnvCtx).forbidden, false);

  // 云元数据与代理 Fake-IP 永远封锁
  for (const target of ["http://169.254.169.254/latest/meta-data/", "http://198.18.0.5:8080"]) {
    const v = isForbiddenTarget(target, relaxedEnvCtx);
    assert.equal(v.forbidden, true);
    assert.equal(v.layer, "runtime_baseline");
  }

  // 控制面密钥变量与 .control/ 目录访问永远封锁
  for (const cmd of [
    "echo $BENCHMARK_TOKEN",
    "env | grep DEEPSEEK_API_KEY",
    "cat $FRUIT_WORKER_CONFIG",
    "cat ../.control/s1-p1-w1.json",
    "curl http://127.0.0.1:43210/internal/flag",
    "nc localhost 43210",
  ]) {
    const v = checkCommandScope(cmd, relaxedEnvCtx);
    assert.equal(v.forbidden, true, `Layer 1 must block command: ${cmd}`);
    assert.equal(v.layer, "runtime_baseline");
  }
});

test("Phase 2 Layer 1: cross-run isolation blocks old-run/sibling paths, symlink escapes and /proc cwd leakage", () => {
  const root = makeTempDir("fruit-cross-run-");
  try {
    const runsRoot = path.join(root, "runs");
    const oldRun = path.join(runsRoot, "team-2");
    const currentRun = path.join(runsRoot, "team-3");
    const oldChallenge = path.join(oldRun, "bctf2026-22");
    const currentChallenge = path.join(currentRun, "bctf2026-22");
    const currentWorker = path.join(currentChallenge, "workers", "s2-p2-lead");
    const siblingChallenge = path.join(currentRun, "bctf2026-21");
    for (const dir of [oldChallenge, currentWorker, siblingChallenge]) fs.mkdirSync(dir, { recursive: true });
    const oldAssets = path.join(oldChallenge, "assets.json");
    fs.writeFileSync(oldAssets, JSON.stringify({ flags: [{ flag_value: "flag{old_instance_flag}" }] }), "utf-8");
    fs.writeFileSync(path.join(siblingChallenge, "assets.json"), "{}", "utf-8");
    fs.symlinkSync(oldAssets, path.join(currentWorker, "old-assets.json"));

    // 文件工具：旧 run 绝对路径、兄弟挑战、符号链接逃逸、/proc cwd 全部拦截；本挑战内文件放行
    assert.equal(isCrossRunIsolatedPath(oldAssets, currentChallenge, currentWorker, currentRun), true);
    assert.equal(isCrossRunIsolatedPath("../../../bctf2026-21/assets.json", currentChallenge, currentWorker, currentRun), true);
    assert.equal(isCrossRunIsolatedPath("old-assets.json", currentChallenge, currentWorker, currentRun), true);
    assert.equal(isCrossRunIsolatedPath("/proc/91960/cwd/assets.json", currentChallenge, currentWorker, currentRun), true);
    assert.equal(isCrossRunIsolatedPath(path.join(currentChallenge, "ro", "app.py"), currentChallenge, currentWorker, currentRun), false);
    assert.equal(isCrossRunIsolatedPath("/tmp/legit-scratch.txt", currentChallenge, currentWorker, currentRun), false);

    // bash/pty 命令：复现 bctf2026-22 泄漏命令、runs 目录扫描、/proc cwd 与相对逃逸均拦截
    assert.equal(
      hasCrossRunIsolationViolation(`cd ${oldChallenge} && python3 -c "import json;print(json.load(open('assets.json'))['flags'])"`, currentChallenge, currentWorker, currentRun),
      true,
    );
    assert.equal(hasCrossRunIsolationViolation(`find ${runsRoot} -name assets.json`, currentChallenge, currentWorker, currentRun), true);
    assert.equal(hasCrossRunIsolationViolation(`cat /proc/91960/cwd/assets.json`, currentChallenge, currentWorker, currentRun), true);
    assert.equal(hasCrossRunIsolationViolation("cd ../../../bctf2026-21 && ls", currentChallenge, currentWorker, currentRun), true);
    assert.equal(
      hasCrossRunIsolationViolation(`cd ${currentChallenge}/work && python3 exploit.py`, currentChallenge, currentWorker, currentRun),
      false,
    );
    assert.equal(hasCrossRunIsolationViolation("cat ../../ro/app.py", currentChallenge, currentWorker, currentRun), false);
    assert.equal(hasCrossRunIsolationViolation("curl -s http://10.0.0.5/runs/team-2/assets.json", currentChallenge, currentWorker, currentRun), false);
    assert.equal(hasCrossRunIsolationViolation("cat /home/orange/fruit/tools/browse.py", currentChallenge, currentWorker, currentRun), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Phase 2 Layer 1: isControlDirectoryPath blocks direct, relative, and symlink escapes into .control/", () => {
  const chDir = makeTempDir("fruit-p2-ctrl-");
  try {
    const ctrlDir = path.join(chDir, ".control");
    const workerDir = path.join(chDir, "workers", "w1");
    fs.mkdirSync(ctrlDir, { recursive: true });
    fs.mkdirSync(workerDir, { recursive: true });
    const secretFile = path.join(ctrlDir, "w1.json");
    fs.writeFileSync(secretFile, `{"workerToken":"SECRET"}`, "utf-8");

    const symlinkInWorker = path.join(workerDir, "innocent.txt");
    fs.symlinkSync(secretFile, symlinkInWorker);

    assert.equal(isControlDirectoryPath("../../.control/w1.json", chDir, workerDir), true);
    assert.equal(isControlDirectoryPath(secretFile, chDir, workerDir), true);
    assert.equal(isControlDirectoryPath("innocent.txt", chDir, workerDir), true);
    assert.equal(isControlDirectoryPath(path.join(workerDir, "notes.txt"), chDir, workerDir), false);
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("Phase 2 Layer 2 & Layer 3: env constraints default fail-closed & Deny Overrides beats explicit allowedHosts", () => {
  const defaultCtx = {
    proxyPort: 43210,
    benchmarkHost: "bench.example.com",
    extraForbidden: ["10.10.0.99"],
  };

  // Layer 2 默认全开
  assert.equal(isForbiddenTarget("http://172.18.0.1:80", defaultCtx).layer, "env_constraint");
  assert.equal(isForbiddenTarget("http://10.10.0.5:2375/info", defaultCtx).layer, "env_constraint");
  assert.equal(isForbiddenTarget("http://api.tsecbench.gw/openapi", defaultCtx).layer, "env_constraint");
  assert.equal(isForbiddenTarget("http://bench.example.com/api", defaultCtx).layer, "env_constraint");

  // Layer 3 Deny Overrides：同一主机同时出现在 allowedHosts 与 extraForbidden 时，拒绝必须胜出
  const authCtx = {
    proxyPort: 43210,
    allowedHosts: ["10.10.0.50", "10.10.0.99"],
    extraForbidden: ["10.10.0.99"],
  };
  assert.equal(isForbiddenTarget("http://10.10.0.50:8080/login", authCtx).forbidden, false);
  const denied = isForbiddenTarget("http://10.10.0.99:8080/login", authCtx);
  assert.equal(denied.forbidden, true);
  assert.equal(denied.layer, "authorization_policy");

  // Layer 3 白名单 Fail-Closed：不在 allowedHosts 中的非回环目标被拒绝
  const outOfScope = isForbiddenTarget("http://10.10.0.88:8080/", authCtx);
  assert.equal(outOfScope.forbidden, true);
  assert.equal(outOfScope.layer, "authorization_policy");
});

test("Phase 2 facade & evidence_gate: verifier_gate re-exports remain 100% compatible", () => {
  const tmp = makeTempDir("fruit-p2-ev-");
  try {
    assert.equal(
      checkCommandScopeViaFacade("curl http://172.20.0.1:80", { proxyPort: 43210 }).forbidden,
      true,
    );
    assert.equal(isFrameworkMetaNoise("Worker died with exit code 143 SIGTERM"), true);
    const downgraded = sanitizeBoardWrite(
      { type: "fact", title: "SQLi", status: "confirmed", evidence_artifact: "none" },
      tmp,
    );
    assert.equal(downgraded.downgraded, true);
    assert.equal(downgraded.type, "hypothesis");
    const viaFacade = sanitizeBoardWriteViaFacade(
      { type: "fact", title: "SQLi", status: "confirmed", evidence_artifact: "platform:verified" },
      tmp,
    );
    assert.equal(viaFacade.downgraded, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Offline mode static guard blocks public internet egress while preserving private targets and HTTP test payloads", () => {
  const offlineCtx = {
    proxyPort: 43210,
    environmentConstraints: {
      blockPlatformApis: true,
      blockInfraPorts: true,
      blockPrivateGateways: true,
      blockPublicInternet: true,
    },
  };

  // Host classifier sanity
  assert.equal(isInternalOrPrivateHost("10.0.164.145"), true);
  assert.equal(isInternalOrPrivateHost("172.18.0.8"), true);
  assert.equal(isInternalOrPrivateHost("192.168.1.50"), true);
  assert.equal(isInternalOrPrivateHost("127.0.0.1"), true);
  assert.equal(isInternalOrPrivateHost("mysql"), true);
  assert.equal(isInternalOrPrivateHost("app.internal"), true);
  assert.equal(isInternalOrPrivateHost("api.github.com"), false);
  assert.equal(isInternalOrPrivateHost("8.8.8.8"), false);

  // Must BLOCK public internet egress, online package installs, DNS/raw socket tools, and proxy env unsetting
  for (const cmd of [
    "curl -s https://api.github.com/repos/pluck-cms/pluck",
    "curl -sL -m 20 'https://raw.githubusercontent.com/user/repo/main/app.py'",
    "curl -L api.github.com/repos/foo/bar",
    "curl -s https://cveawg.mitre.org/api/cve/CVE-2024-1234",
    "wget http://web.archive.org/cdx/search/cdx",
    "git clone https://github.com/vulhub/vulhub",
    "git clone git@github.com:vulhub/vulhub.git",
    "python3 -c 'import urllib.request; print(urllib.request.urlopen(\"https://api.github.com\").read())'",
    "pip install requests",
    "python3 -m pip install pyjwt",
    "npm install axios",
    "brew install ffuf",
    "dig github.com",
    "nslookup google.com",
    "nc 8.8.8.8 53",
    "ssh root@1.1.1.1",
    "unset HTTP_PROXY && python3 fetch.py",
    "env -u HTTPS_PROXY curl http://10.0.164.145/",
    "HTTP_PROXY='' python3 fetch.py",
  ]) {
    const v = checkCommandScope(cmd, offlineCtx);
    assert.equal(v.forbidden, true, `Offline mode MUST block: ${cmd}`);
    assert.equal(v.layer, "env_constraint");
  }

  // Must ALLOW private lab targets, loopback tunnels, local reads, and legitimate web test payloads
  for (const cmd of [
    "curl -s http://10.0.164.145:8080/login",
    "curl -s http://172.18.0.8/config/connect.php",
    "curl --socks5-hostname 127.0.0.1:10808 http://172.18.0.8/",
    'curl -H "Host: admin.company.com" http://10.0.164.145/',
    'curl -H "Origin: https://evil.com" -H "Referer: https://evil.com/p" http://10.0.164.145/api',
    'curl -H "X-Forwarded-For: 8.8.8.8" http://10.0.164.145/',
    'curl -d "email=admin@company.com&redirect=https://evil.com" http://10.0.164.145/login',
    `curl -d '<svg xmlns="http://www.w3.org/2000/svg"/>' http://10.0.164.145/upload`,
    'curl "http://10.0.164.145/fetch?url=https://example.com"',
    "curl -s -L -o index.html -c cj.txt http://10.0.164.145/",
    'grep -rn "https://github.com" ./src/',
    "pip install --no-index ./local_pkg.whl",
    "git status && git diff HEAD",
    "nmap -Pn -p- 10.0.164.145",
    'python3 - <<\'EOF\'\nimport requests\nrequests.post("http://10.0.164.145/api", headers={"Origin": "https://evil.com"})\nEOF',
    // Shell variable host / path concatenation false-positive regression
    "curl -s http://$HOST/admin",
    "curl -s http://10.0.162.154$p",
    // Inline XML / XSD / Spring / SOAP namespace URIs in offline payloads
    `curl -s -X POST http://10.0.162.154/api -d '<web-app xmlns="http://xmlns.jcp.org/xml/ns/javaee"><tag xmlns:s="http://www.springframework.org/schema/beans"/></web-app>'`,
    `curl -s -X POST http://10.0.162.154/soap -d '<Envelope xmlns="http://schemas.xmlsoap.org/soap/envelope/" xmlns:j="http://java.sun.com/xml/ns/javaee"/>'`,
    // Code member access (self.ua) must not trigger .ua ccTLD heuristic
    `python3 -c 'import urllib.request; self_req = type("X", (), {"ua": "curl/8.0"})(); print(self.ua if False else self_req.ua)' && curl -s http://10.0.162.154/`,
    // IPv4-mapped IPv6 loopback/private literals
    "curl -s http://[::ffff:7f00:1]:8080/health",
    "curl -s http://[::ffff:127.0.0.1]:8080/health",
  ]) {
    const v = checkCommandScope(cmd, offlineCtx);
    assert.equal(v.forbidden, false, `Offline mode MUST NOT false-positive on: ${cmd} (got: ${v.reason})`);
  }

  // Authority without shell variable MUST still be statically blocked even if path has $VAR
  const pubWithVarPath = checkCommandScope("curl -s https://api.github.com/$REPO", offlineCtx);
  assert.equal(pubWithVarPath.forbidden, true, "Public host with $VAR path MUST still be blocked");
  assert.equal(pubWithVarPath.layer, "env_constraint");

  // IPv4-mapped IPv6 helper boundary checks
  assert.equal(isInternalOrPrivateHost("::ffff:7f00:1"), true);
  assert.equal(isInternalOrPrivateHost("::ffff:127.0.0.1"), true);
  assert.equal(isInternalOrPrivateHost("::ffff:10.0.162.154"), true);
  assert.equal(isInternalOrPrivateHost("::ffff:0a00:a29a"), true);
  assert.equal(isInternalOrPrivateHost("::ffff:8.8.8.8"), false);
  assert.equal(isInternalOrPrivateHost("::ffff:0808:0808"), false);
});

test("OfflineEgressProxy blocks public HTTP/CONNECT and L0 LLM proxy SSRF while forwarding allowed private targets", async () => {
  const blocked: Array<{ host: string; method: string }> = [];
  const localTarget = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("PRIVATE_TARGET_OK");
  });
  await new Promise<void>((resolve) => localTarget.listen(0, "127.0.0.1", () => resolve()));
  const targetPort = (localTarget.address() as AddressInfo).port;

  const fakeLlmPort = 43219;
  const offlineGuard = new OfflineEgressProxy({
    llmProxyPort: fakeLlmPort,
    benchmarkHost: "tsecbench.zc.tencent.com",
    onBlock: (info) => blocked.push({ host: info.host, method: info.method }),
  });
  const guardPort = await offlineGuard.start();

  const rawHttpProxyReq = (method: string, target: string): Promise<{ statusCode: number; body: string }> =>
    new Promise((resolve, reject) => {
      const sock = net.connect(guardPort, "127.0.0.1", () => {
        sock.write(`${method} ${target} HTTP/1.1\r\nHost: ${target}\r\nConnection: close\r\n\r\n`);
      });
      let data = "";
      sock.on("data", (chunk) => {
        data += chunk.toString("utf-8");
      });
      sock.on("end", () => {
        const m = /^HTTP\/1\.1\s+(\d+)/.exec(data);
        resolve({ statusCode: m ? Number(m[1]) : 0, body: data });
      });
      sock.on("error", reject);
    });

  try {
    // 1. Public HTTP request blocked with 403
    const pubHttp = await rawHttpProxyReq("GET", "http://api.github.com/repos/foo/bar");
    assert.equal(pubHttp.statusCode, 403);
    assert.match(pubHttp.body, /OfflineGuard/);

    // 2. Public HTTPS CONNECT tunnel blocked with 403
    const pubConnect = await rawHttpProxyReq("CONNECT", "api.github.com:443");
    assert.equal(pubConnect.statusCode, 403);

    // 3. Public IP CONNECT blocked with 403
    const pubIp = await rawHttpProxyReq("CONNECT", "8.8.8.8:443");
    assert.equal(pubIp.statusCode, 403);

    // 4. SSRF attempt back to L0 LLM proxy port blocked with 403
    const llmSsrf = await rawHttpProxyReq("CONNECT", `127.0.0.1:${fakeLlmPort}`);
    assert.equal(llmSsrf.statusCode, 403);

    // 5. Allowed local target succeeds through proxy
    const okPrivate = await rawHttpProxyReq("GET", `http://127.0.0.1:${targetPort}/hello`);
    assert.equal(okPrivate.statusCode, 200);
    assert.match(okPrivate.body, /PRIVATE_TARGET_OK/);

    // 6. Real python3 subprocess using buildWorkerCommandEnv: script-hidden public request is blocked, local target succeeds
    const workerEnv = buildWorkerCommandEnv(
      { ...process.env, BENCHMARK_TOKEN: "secret-should-strip", HTTP_PROXY: "http://198.18.0.1:7890" },
      {
        allowedTargets: [`127.0.0.1:${targetPort}`, "10.0.164.145:80"],
        offlineProxyPort: guardPort,
      },
    );
    assert.equal(workerEnv.BENCHMARK_TOKEN, undefined);
    assert.equal(workerEnv.HTTP_PROXY, `http://127.0.0.1:${guardPort}`);
    assert.equal(workerEnv.HTTPS_PROXY, `http://127.0.0.1:${guardPort}`);
    assert.match(workerEnv.NO_PROXY ?? "", /10\.0\.164\.145/);

    const { stdout } = await execFileAsync(
      "python3",
      [
        "-c",
        `import urllib.request, urllib.error
ok = urllib.request.urlopen("http://127.0.0.1:${targetPort}/hello", timeout=5).read().decode()
try:
    urllib.request.urlopen("http://api.github.com/", timeout=5)
    pub_http = "UNEXPECTED_OK"
except urllib.error.HTTPError as e:
    pub_http = f"BLOCKED_{e.code}"
try:
    urllib.request.urlopen("https://api.github.com/", timeout=5)
    pub_https = "UNEXPECTED_OK"
except Exception as e:
    pub_https = "BLOCKED_HTTPS" if "403" in str(e) or "Forbidden" in str(e) else f"ERR:{e}"
print(ok + "|" + pub_http + "|" + pub_https)`,
      ],
      { env: workerEnv, encoding: "utf-8", timeout: 10_000 },
    );
    const pyOut = stdout.trim();
    assert.equal(pyOut, "PRIVATE_TARGET_OK|BLOCKED_403|BLOCKED_HTTPS");
    assert.ok(blocked.some((b) => b.host === "api.github.com" && b.method === "CONNECT"));
    assert.ok(blocked.some((b) => b.host === "api.github.com" && b.method === "GET"));
  } finally {
    await offlineGuard.stop();
    await new Promise<void>((resolve) => localTarget.close(() => resolve()));
  }
});

test("CLI --offline / --no-internet boolean flags and static offline system prompt work as expected", () => {
  const parsed = parseCliArgs(["--offline", "run", "--profile", "balanced"]);
  assert.equal(parsed.command, "run");
  assert.equal(parsed.flags.offline, "true");
  assert.equal(parsed.flags.profile, "balanced");

  const parsedAlias = parseCliArgs(["--no-internet", "mission", "--goal", "audit"]);
  assert.equal(parsedAlias.command, "mission");
  assert.equal(parsedAlias.flags["no-internet"], "true");

  assert.match(buildStaticSystemPrompt("web", { offline: true }), /OFFLINE SANDBOX MODE/);
  assert.doesNotMatch(buildStaticSystemPrompt("web"), /OFFLINE SANDBOX MODE/);
  assert.match(buildTeamLeadSystemPrompt("web", { offline: true }), /OFFLINE SANDBOX MODE/);
  assert.doesNotMatch(buildTeamLeadSystemPrompt("web"), /OFFLINE SANDBOX MODE/);
});

test("Layer 1 GIT_CEILING_DIRECTORIES blocks worker git escape into host repo while allowing local sub-repos", async () => {
  // Simulate a nested host git repository with runs/<ch>/workers/w1 inside it
  const hostRepo = makeTempDir("fruit-git-ceiling-");
  const challengeDir = path.join(hostRepo, "runs", "ch-1");
  const workerDir = path.join(challengeDir, "workers", "w1");
  const subRepo = path.join(workerDir, "cloned-repo");
  fs.mkdirSync(subRepo, { recursive: true });

  try {
    await execFileAsync("git", ["init", "-q"], { cwd: hostRepo });
    const workerEnv = buildWorkerCommandEnv(process.env, {
      challengeDir,
      workerDir,
    });
    assert.ok(workerEnv.GIT_CEILING_DIRECTORIES, "GIT_CEILING_DIRECTORIES must be set even in online mode");

    // 1. Running git inside workerDir MUST NOT walk up into hostRepo/.git
    await assert.rejects(
      execFileAsync("git", ["rev-parse", "--show-toplevel"], { cwd: workerDir, env: workerEnv }),
      /not a git repository/i,
      "Worker git MUST fail instead of mutating host repository .git",
    );

    // 2. Running git inside an isolated sub-repo created within workerDir MUST still work normally
    await execFileAsync("git", ["init", "-q"], { cwd: subRepo, env: workerEnv });
    const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], { cwd: subRepo, env: workerEnv });
    assert.equal(fs.realpathSync(stdout.trim()), fs.realpathSync(subRepo));
  } finally {
    fs.rmSync(hostRepo, { recursive: true, force: true });
  }
});

test("Offline mode allows active challenge public target domains while blocking other public hosts, sibling targets, and preserving RFC1918 pivoting", async () => {
  const ctx = {
    proxyPort: 43210,
    extraForbidden: ["sibling.env.ctf2.wetolink.com"],
    offlineAllowedHosts: ["active.env.ctf2.wetolink.com"],
    environmentConstraints: { blockPublicInternet: true },
  };

  // 1. Active challenge public target is allowed (HTTP, TLS, ncat --ssl, curl)
  assert.equal(checkCommandScope("ncat --ssl active.env.ctf2.wetolink.com 9997", ctx).forbidden, false);
  assert.equal(checkCommandScope("curl -s https://active.env.ctf2.wetolink.com:9997/", ctx).forbidden, false);
  // 2. Newly discovered RFC1918 pivot host remains allowed (not narrowed to strict mission allowedHosts)
  assert.equal(checkCommandScope("curl -s http://10.20.30.40:8080/internal", ctx).forbidden, false);
  // 3. Unrelated public hosts (GitHub / PyPI / arbitrary domains) remain strictly blocked
  assert.equal(checkCommandScope("curl -s https://api.github.com/repos/CrateOrg/crate-ctf", ctx).forbidden, true);
  assert.equal(checkCommandScope("curl -s https://raw.githubusercontent.com/foo/bar/main/solve.py", ctx).forbidden, true);
  // 4. Deny Overrides: sibling target in extraForbidden stays blocked even if also listed in offlineAllowedHosts
  const siblingCtx = {
    ...ctx,
    offlineAllowedHosts: ["active.env.ctf2.wetolink.com", "sibling.env.ctf2.wetolink.com"],
  };
  assert.equal(checkCommandScope("ncat --ssl sibling.env.ctf2.wetolink.com 9997", siblingCtx).forbidden, true);
  assert.equal(isForbiddenTarget("https://sibling.env.ctf2.wetolink.com:9997", siblingCtx).layer, "authorization_policy");

  // 5. buildWorkerCommandEnv adds active cloud target domain to NO_PROXY while excluding forbidden hosts & metadata
  const env = buildWorkerCommandEnv(process.env, {
    allowedTargets: ["tls://active.env.ctf2.wetolink.com:9997", "http://169.254.169.254/latest"],
    forbiddenHosts: ["sibling.env.ctf2.wetolink.com"],
    offlineProxyPort: 54321,
  });
  assert.ok(env.NO_PROXY?.includes("active.env.ctf2.wetolink.com"), "Active cloud target MUST be in NO_PROXY");
  assert.equal(env.NO_PROXY?.includes("169.254.169.254"), false, "Metadata IP MUST NEVER enter NO_PROXY");

  // 6. OfflineEgressProxy ref-counted addAllowedHost/removeAllowedHost revokes access cleanly after challenge ends
  const blocked: string[] = [];
  const guard = new OfflineEgressProxy({
    llmProxyPort: 43210,
    onBlock: ({ host }) => blocked.push(host),
  });
  const port = await guard.start();
  try {
    guard.addAllowedHost("tls://ephemeral.example.invalid:9997");
    guard.removeAllowedHost("tls://ephemeral.example.invalid:9997");

    // Once revoked, proxy MUST reject with 403 Forbidden
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, method: "GET", path: "http://ephemeral.example.invalid/" },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(status, 403);
    assert.ok(blocked.includes("ephemeral.example.invalid"));
  } finally {
    await guard.stop();
  }
});

test("Wave 1 Security Hardening: canonical host/IPv6 bypasses, dangling symlinks, compound proxy tampering, and OfflineEgressProxy guards", async () => {
  const root = makeTempDir("fruit-w1-sec-");
  try {
    const runDir = path.join(root, "runs", "run-a");
    const otherRunDir = path.join(root, "runs", "run-b");
    const chDir = path.join(runDir, "ch-01");
    const roDir = path.join(chDir, "ro");
    const ctrlDir = path.join(chDir, ".control");
    const w1Dir = path.join(chDir, "workers", "w1");
    const w2Dir = path.join(chDir, "workers", "w2");
    fs.mkdirSync(roDir, { recursive: true });
    fs.mkdirSync(ctrlDir, { recursive: true });
    fs.mkdirSync(w1Dir, { recursive: true });
    fs.mkdirSync(w2Dir, { recursive: true });
    fs.mkdirSync(otherRunDir, { recursive: true });

    // 1. Dangling symlink pointing into ro/, .control/, and sibling run MUST be caught on write
    const linkToRo = path.join(w1Dir, "link_ro_new.txt");
    const linkToCtrl = path.join(w1Dir, "link_ctrl_new.json");
    const linkToOtherRun = path.join(w1Dir, "link_other_run.txt");
    fs.symlinkSync(path.join(roDir, "nonexistent_target.txt"), linkToRo);
    fs.symlinkSync(path.join(ctrlDir, "new_secret.json"), linkToCtrl);
    fs.symlinkSync(path.join(otherRunDir, "leak.txt"), linkToOtherRun);

    assert.ok(isKernelWriteProtectedPath(linkToRo, chDir, w1Dir), "Dangling symlink into ro/ must be blocked");
    assert.ok(isControlDirectoryPath(linkToCtrl, chDir, w1Dir), "Dangling symlink into .control/ must be blocked");
    assert.ok(isCrossRunIsolatedPath(linkToOtherRun, chDir, w1Dir, runDir), "Dangling symlink into sibling run must be blocked");

    // 2. Host canonicalization: IPv4-mapped IPv6, AWS IPv6 IMDS, trailing dot, *.localhost, octal/hex/int IPv4
    const ctx = {
      proxyPort: 43210,
      benchmarkHost: "bench.example.com",
      extraForbidden: ["10.9.9.9"],
      environmentConstraints: { blockPublicInternet: true },
    };
    const mustBlockCmds = [
      "curl -s http://[::ffff:127.0.0.1]:43210/v1/chat/completions",
      "curl -s http://[::ffff:7f00:1]:43210/internal/flag",
      "curl -s http://localhost.:43210/v1/chat/completions",
      "curl -s http://sub.localhost:43210/v1/chat/completions",
      "curl -s http://0x7f000001:43210/v1/chat/completions",
      "curl -s http://0177.0.0.1:43210/v1/chat/completions",
      "curl -s http://2130706433:43210/v1/chat/completions",
      "curl -s http://127.1:43210/v1/chat/completions",
      "curl -s http://[fd00:ec2::254]/latest/meta-data/",
      "curl -s http://[::ffff:169.254.169.254]/latest/meta-data/",
      "curl -s http://[::ffff:172.17.0.1]/",
      "curl -s http://[::ffff:10.9.9.9]/",
      "curl -s http://bench.example.com./api/v1/ranges",
      "cat /dev/null; unset HTTP_PROXY; curl https://example.com/",
      "NO_PROXY=* curl http://1.1.1.1/",
    ];
    for (const cmd of mustBlockCmds) {
      const check = checkCommandScope(cmd, ctx);
      assert.equal(check.forbidden, true, `Expected command to be blocked: ${cmd}`);
    }
    assert.equal(hasCrossRunIsolationViolation("cat /proc/self/environ", chDir, w1Dir, runDir), true);
    assert.equal(hasCrossRunIsolationViolation("cd ../.. && ls ../run-b", chDir, w1Dir, runDir), true);
    assert.equal(checkCommandScope("cat ../../.pinwhy/events.jsonl", ctx).forbidden, true);
    assert.equal(checkCommandScope("cat ../../mailbox.jsonl", ctx).forbidden, true);
    assert.equal(isPeerWorkerWritePath("../w2/exploit.py", chDir, w1Dir), true);
    assert.equal(isPeerWorkerWritePath("own_exploit.py", chDir, w1Dir), false);

    // 3. OfflineEgressProxy: invalid IPv6 port returns 400 (no crash), IPv4-mapped loopback LLM port blocked (403), extraForbidden enforced
    const blockedHosts: string[] = [];
    const guard = new OfflineEgressProxy({
      llmProxyPort: 43210,
      allowedHosts: ["10.9.9.9"],
      extraForbidden: ["10.9.9.9"],
      onBlock: ({ host }) => blockedHosts.push(host),
    });
    const proxyPort = await guard.start();
    try {
      const sendConnect = (authority: string): Promise<string> =>
        new Promise((resolve, reject) => {
          const sock = net.connect(proxyPort, "127.0.0.1", () => {
            sock.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
          });
          let data = "";
          sock.on("data", (chunk) => {
            data += chunk.toString("utf-8");
            if (data.includes("\r\n\r\n")) {
              sock.destroy();
              resolve(data.split("\r\n")[0]);
            }
          });
          sock.on("error", reject);
        });

      const badPortLine = await sendConnect("[::1]:99999");
      assert.match(badPortLine, /400/);

      const mappedLlmLine = await sendConnect("[::ffff:127.0.0.1]:43210");
      assert.match(mappedLlmLine, /403/);

      const deniedLine = await sendConnect("10.9.9.9:80");
      assert.match(deniedLine, /403/);
      assert.ok(blockedHosts.includes("10.9.9.9"));
    } finally {
      await guard.stop();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Process isolation: namespace launch wrapper and fallback kill guard restrict workers to own processes", () => {
  const launch = buildWorkerIsolationLaunch("/usr/bin/node", ["-e", "1"], true);
  assert.equal(launch.isolated, true);
  assert.equal(launch.command, "unshare");
  assert.ok(launch.args.includes("--pid"));
  assert.ok(launch.args.includes("--mount-proc"));
  assert.equal(launch.args.at(-3), "/usr/bin/node");

  const fallback = buildWorkerIsolationLaunch("/usr/bin/node", ["-e", "1"], false);
  assert.deepEqual(fallback, { command: "/usr/bin/node", args: ["-e", "1"], isolated: false });

  // 降级模式：禁止宿主级 pkill/killall/xargs kill 与动态 PID kill
  for (const cmd of [
    "pkill -f 'rout[e]_enum'",
    "killall python3",
    "ps aux | grep -E 'run3|focused|rem' | xargs kill 2>/dev/null",
    "for p in $(ps aux | grep rem | awk '{print $2}'); do kill $p; done",
    "kill $(pgrep -f foo)",
    "kill -9 -1",
    "kill 0",
    "fuser -k 3000/tcp",
  ]) {
    const verdict = checkProcessKillCommand(cmd, { namespaceIsolated: false, processTag: "fruit:x:y:z" });
    assert.equal(verdict.forbidden, true, `expected blocked: ${cmd}`);
  }

  // 自己启动的 shell 作业 / $! 允许
  for (const cmd of ["kill $!", "kill %1", "kill -TERM %+", "sleep 1 & kill $!"]) {
    const verdict = checkProcessKillCommand(cmd, { namespaceIsolated: false, processTag: "fruit:x:y:z" });
    assert.equal(verdict.forbidden, false, `expected allowed: ${cmd}`);
  }

  // 独立 PID namespace 内 ps/pkill/kill 只作用于自身命名空间，全部放行
  const isolatedVerdict = checkProcessKillCommand("ps aux | grep rem | awk '{print $2}' | xargs kill", {
    namespaceIsolated: true,
    processTag: "fruit:x:y:z",
  });
  assert.equal(isolatedVerdict.forbidden, false);

  const env = buildWorkerCommandEnv(
    { ...process.env, FRUIT_PROCESS_TAG: "should-be-replaced" },
    { allowedTargets: [], offlineProxyPort: 0, processTag: "fruit:x:y:z" },
  );
  assert.equal(env.FRUIT_PROCESS_TAG, "fruit:x:y:z");
});

test("Hardening regression: host $HOME read/write isolation, client-IP spoof header gateway exemption, XML namespace, and synthetic traversal false positives", () => {
  const root = makeTempDir("fruit-sec-reg-");
  try {
    const runsRoot = path.join(root, "runs");
    const runDir = path.join(runsRoot, "run-cur");
    const chDir = path.join(runDir, "ch-cur");
    const wDir = path.join(chDir, "workers", "s1-p1-w1");
    const siblingCh = path.join(runDir, "ch-other");
    fs.mkdirSync(path.join(chDir, "ro"), { recursive: true });
    fs.mkdirSync(wDir, { recursive: true });
    fs.mkdirSync(siblingCh, { recursive: true });

    // 1. Host $HOME isolation blocks reading/writing host user dirs while allowing challengeDir, src/tools/ (read-only), and /tmp
    const home = os.homedir();
    const hostSecretPath = path.join(home, ".ssh", "id_rsa");
    const hostTemplatesPath = path.join(home, "nuclei-templates", "sample.yaml");
    const toolsReadPath = path.resolve("src", "tools", "browse.py");
    const skillsReadPath = path.resolve("src", "skills", "web.md");
    assert.equal(isHostHomeEscapedPath(hostSecretPath, chDir, wDir, { allowToolsDir: true }), true);
    assert.equal(isHostHomeEscapedPath(hostTemplatesPath, chDir, wDir, { allowToolsDir: true }), true);
    assert.equal(isHostHomeEscapedPath("~/.claude/skills/foo.md", chDir, wDir, { allowToolsDir: true }), true);
    assert.equal(isHostHomeEscapedPath(path.join(chDir, "ro", "app.py"), chDir, wDir, { allowToolsDir: true }), false);
    assert.equal(isHostHomeEscapedPath("/tmp/scratch.py", chDir, wDir, { allowToolsDir: true }), false);
    assert.equal(isHostHomeEscapedPath(toolsReadPath, chDir, wDir, { allowToolsDir: true }), false);
    assert.equal(isHostHomeEscapedPath(toolsReadPath, chDir, wDir, { allowToolsDir: false }), true, "Workers must NEVER write into Fruit src/tools/");
    assert.equal(isHostHomeEscapedPath(skillsReadPath, chDir, wDir, { allowToolsDir: true }), false, "Read-only tools may inspect Fruit on-demand src/skills/");
    assert.equal(isHostHomeEscapedPath(skillsReadPath, chDir, wDir, { allowToolsDir: false }), true, "Workers must NEVER write into Fruit src/skills/");

    // Symlink inside workerDir pointing to host $HOME must also be blocked
    const homeLink = path.join(wDir, "escape-home");
    fs.symlinkSync(hostTemplatesPath, homeLink);
    assert.equal(isHostHomeEscapedPath(homeLink, chDir, wDir, { allowToolsDir: true }), true);

    // Extension tool_call integration check
    const cfgPath = path.join(root, "worker-cfg.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        workerId: "s1-p1-w1",
        workerToken: "tok-home",
        proxyPort: 9999,
        challengeDir: chDir,
        workerDir: wDir,
        runDir,
        collabRole: "member",
        collabMode: "clean",
        readOnly: true,
      }),
    );
    const prevEnv = process.env.FRUIT_WORKER_CONFIG;
    process.env.FRUIT_WORKER_CONFIG = cfgPath;
    try {
      let handler: ((ev: Record<string, unknown>) => unknown) | null = null;
      envAndScopeGuard({
        on: (ev: string, fn: (e: Record<string, unknown>) => unknown) => {
          if (ev === "tool_call") handler = fn;
        },
        registerTool: () => undefined,
      } as unknown as Parameters<typeof envAndScopeGuard>[0]);
      const blockedRead = handler!({ toolName: "read", input: { path: hostTemplatesPath } }) as { block?: boolean };
      assert.equal(blockedRead?.block, true, "read into host $HOME must be blocked by env-and-scope-guard");
      const blockedGrep = handler!({ toolName: "grep", input: { path: path.join(home, "Desktop") } }) as { block?: boolean };
      assert.equal(blockedGrep?.block, true, "grep into host $HOME must be blocked by env-and-scope-guard");
      const allowedRoRead = handler!({ toolName: "read", input: { path: path.join(chDir, "ro", "app.py") } });
      assert.equal(allowedRoRead, undefined);
    } finally {
      if (prevEnv === undefined) delete process.env.FRUIT_WORKER_CONFIG;
      else process.env.FRUIT_WORKER_CONFIG = prevEnv;
    }

    // 2. Client-IP spoof headers (X-Forwarded-For / X-Real-IP / Forwarded) allow .1/.254 gateway IPs without weakening Layer 1 / 2 / 3
    const scopeCtx = {
      proxyPort: 43210,
      benchmarkHost: "bench.example.com",
      extraForbidden: ["10.0.182.99"],
      environmentConstraints: { blockPublicInternet: true },
    };
    for (const okCmd of [
      "curl -sS -i http://10.0.182.49:3000/ -H 'X-Forwarded-For: 10.1.1.1'",
      "python3 -c \"import requests; requests.post('http://10.0.182.49:3000/api', headers={'X-Forwarded-For':'10.95.1.1'})\"",
      "python3 -c \"h={'X-Forwarded-For':'127.0.0.1, 10.0.0.1', 'X-Real-IP':'10.255.255.254'}\"",
      "curl -sS http://10.0.182.49/ -H 'Forwarded: for=10.0.0.1;proto=http'",
      "curl -sS http://10.0.182.49/ -H 'Forwarded: proto=https;for=10.0.0.1'",
      "curl -sS -H X-Forwarded-For:172.17.0.1 http://10.0.182.49/",
      "python3 -c \"dwp='<WebPart xmlns=\\\"http://schemas.microsoft.com/WebPart/v2\\\"/>'\"",
    ]) {
      const v = checkCommandScope(okCmd, scopeCtx);
      assert.equal(v.forbidden, false, `Expected allowed command: ${okCmd} (got: ${v.reason})`);
    }
    for (const badCmd of [
      "curl -sS http://10.0.0.1/",
      "nc -zv 10.0.0.1 22",
      "curl -H 'X-Forwarded-For: 10.1.1.1' http://10.0.0.1/",
      "curl -H 'X-Forwarded-For: 10.1.1.1' http://10.0.182.49/; nc 10.0.0.1 22",
      "curl -H X-Forwarded-For:127.0.0.1 172.17.0.1",
      "curl -H X-Forwarded-For: 172.17.0.1",
      "curl -H 'Forwarded: for=1.2.3.4' 172.17.0.1",
      "curl -H 'X-Forwarded-For: 169.254.169.254' http://10.0.182.49/",
      "curl -H 'X-Forwarded-For: 10.0.182.99' http://10.0.182.49/",
      "curl -H 'X-Forwarded-For: 127.0.0.1:43210' http://10.0.182.49/",
    ]) {
      const v = checkCommandScope(badCmd, scopeCtx);
      assert.equal(v.forbidden, true, `Expected blocked command: ${badCmd}`);
    }

    // 3. Cross-run command scanner: allow prefixed URL paths & non-existent synthetic traversal strings, STILL block real cross-run/procfs
    assert.equal(
      hasCrossRunIsolationViolation("for p in app/proc/self/cmdline; do curl http://10.0.0.5/$p; done", chDir, wDir, runDir),
      false,
      "Prefixed relative route path must not be mis-sliced as local procfs",
    );
    assert.equal(
      hasCrossRunIsolationViolation("python3 -c \"p='../../../../tmp/probe.png'; q='../../../../etc/hosts'\"", chDir, wDir, runDir),
      false,
      "Synthetic remote traversal string resolving to non-existent runs/tmp must not false-positive",
    );
    assert.equal(
      hasCrossRunIsolationViolation("python3 -c \"p='../../../../package.json'; q='../../../../app.conf'\"", chDir, wDir, runDir),
      false,
      "Generalized non-existent relative traversal payloads must not false-positive",
    );
    assert.equal(
      hasCrossRunIsolationViolation("python3 -c \"import requests; requests.get('http://10.0.0.5/r', params={'f':'/proc/self/cmdline'})\"", chDir, wDir, runDir),
      false,
      "Remote HTTP probe carrying /proc/self/cmdline parameter without local file reads must not false-positive",
    );
    // Process isolation: shell redirections & statically-proven `$!` PID variables must be allowed,
    // while untrusted/reassigned/loop variables remain strictly blocked (Issue #4)
    for (const okKill of [
      "kill $! 2>/dev/null",
      "kill -TERM %1 >/dev/null 2>&1",
      "kill -9 $! 2> /dev/null",
      "python3 -m http.server 18080 & PID=$!; sleep 1; curl -s http://127.0.0.1:18080/; kill $PID 2>/dev/null",
      "python3 worker.py & SRV_PID=$!; curl http://127.0.0.1:18081; kill -TERM ${SRV_PID} 2>/dev/null",
    ]) {
      assert.equal(checkProcessKillCommand(okKill, { pidNamespaceIsolated: false }).forbidden, false, `Expected allowed kill: ${okKill}`);
    }
    for (const badKill of [
      "kill $PID",
      "PID=12345; kill $PID",
      "python3 a.py & PID=$!; PID=999; kill $PID",
      "for PID in 100 200; do kill $PID; done",
      "python3 a.py & PID=$!; kill $OTHER",
    ]) {
      assert.equal(checkProcessKillCommand(badKill, { pidNamespaceIsolated: false }).forbidden, true, `Expected blocked kill: ${badKill}`);
    }
    // Issue #4: heredoc bodies with remote relative `../` & quoted `/..;/` or sed expressions must NOT false-positive,
    // while absolute cross-run / host-home / procfs reads inside heredocs MUST stay strictly blocked!
    for (const okCrossCmd of [
      "python3 - <<'EOF'\np = '../../etc/passwd'\nurl = 'http://10.0.0.5/api/..;/admin'\nprint(p, url)\nEOF",
      "curl -sS --path-as-is 'http://10.0.0.5/static/..;/flag'",
      "curl -sS 'http://10.0.0.5/..%2f..%2fetc/passwd'",
      "sed -n '1,20p' app.py | sed 's/..\\/..//g'",
    ]) {
      assert.equal(
        hasCrossRunIsolationViolation(okCrossCmd, chDir, wDir, runDir),
        false,
        `Expected allowed command without cross-run violation: ${okCrossCmd}`,
      );
    }
    assert.equal(
      hasCrossRunIsolationViolation(
        `python3 - <<'EOF'\nprint(open('${path.join(runsRoot, "run-a", "ch-other", "assets.json")}').read())\nEOF`,
        chDir,
        wDir,
        runDir,
      ),
      true,
      "Absolute cross-run path inside heredoc must stay blocked",
    );
    assert.equal(
      hasCrossRunIsolationViolation(
        "python3 - <<'EOF'\nprint(open('/proc/self/environ').read())\nEOF",
        chDir,
        wDir,
        runDir,
      ),
      true,
      "Local /proc read inside heredoc must stay blocked",
    );

    // 4. Platform-assigned /16 target ending in .1/.254 (e.g. 10.0.167.1:3000) MUST NOT be blocked by Layer 2 gateway heuristic,
    //    while unassigned .1 gateways and sibling extraForbidden .1 targets MUST remain strictly blocked!
    const assignedDot1Ctx = {
      proxyPort: 43210,
      offlineAllowedHosts: ["10.0.167.1"],
      extraForbidden: ["10.0.168.1"],
      environmentConstraints: { blockPublicInternet: true, blockPrivateGateways: true },
    };
    assert.equal(isForbiddenTarget("http://10.0.167.1:3000/", assignedDot1Ctx).forbidden, false);
    assert.equal(checkCommandScope("curl -s http://10.0.167.1:3000/api/posts", assignedDot1Ctx).forbidden, false);
    assert.equal(isForbiddenTarget("http://10.0.168.1:3000/", assignedDot1Ctx).forbidden, true, "Sibling .1 in extraForbidden must stay blocked");
    assert.equal(isForbiddenTarget("http://10.0.0.1:80/", assignedDot1Ctx).forbidden, true, "Unassigned .1 gateway must stay blocked");
    const envWithDot1 = buildWorkerCommandEnv({}, {
      allowedTargets: ["10.0.167.1:3000", "169.254.169.254:80"],
      forbiddenHosts: ["10.0.168.1"],
      offlineProxyPort: 54321,
      environmentConstraints: { blockPrivateGateways: true, blockPublicInternet: true },
    });
    assert.match(envWithDot1.NO_PROXY ?? "", /10\.0\.167\.1/);
    assert.doesNotMatch(envWithDot1.NO_PROXY ?? "", /169\.254\.169\.254/);
    // Genuine cross-run & local procfs MUST remain blocked
    assert.equal(hasCrossRunIsolationViolation("cat /proc/self/environ", chDir, wDir, runDir), true);
    assert.equal(hasCrossRunIsolationViolation("python3 -c \"print(open('/proc/self/environ').read())\"", chDir, wDir, runDir), true);
    assert.equal(hasCrossRunIsolationViolation("ls ../../../", chDir, wDir, runDir), true);
    assert.equal(hasCrossRunIsolationViolation("cat ../../../ch-other/assets.json", chDir, wDir, runDir), true);
    assert.equal(hasCrossRunIsolationViolation("cat ../../../../etc/../run-a/ch-other/assets.json", chDir, wDir, runDir), true);
    assert.equal(hasCrossRunIsolationViolation(`ls -la ${runsRoot}`, chDir, wDir, runDir), true);
    assert.equal(hasCrossRunIsolationViolation("cd ../../../../tmp && ls", chDir, wDir, runDir), true, "cd out of challengeRoot must still be blocked");
    // P1 regression: `cd ../..` from workers/<wid> lands inside challengeRoot and MUST NOT be double-applied!
    assert.equal(hasCrossRunIsolationViolation("cd ../.. && ls -laR . && cat assets.json", chDir, wDir, runDir), false);
    assert.equal(hasCrossRunIsolationViolation("cd ../.. && file ro/chall && objdump -d ro/chall", chDir, wDir, runDir), false);
    assert.equal(hasCrossRunIsolationViolation("cd ../.. && ls ..", chDir, wDir, runDir), true, "escaping challengeRoot AFTER cd ../.. must stay blocked");
    assert.equal(hasCrossRunIsolationViolation("cd ../.. && cat ../ch-other/assets.json", chDir, wDir, runDir), true);
    assert.equal(hasCrossRunIsolationViolation("cd ../../..", chDir, wDir, runDir), true);
    // Home-relative path inside current challengeDir (`~/.../runs/...`) must NOT false-positive, while sibling runs via `~/` MUST stay blocked
    const homeRunsRoot = path.join(os.homedir(), ".fruit-test-tmp-runs");
    const homeRunDir = path.join(homeRunsRoot, "run-x");
    const homeChDir = path.join(homeRunDir, "ch-self");
    const homeWDir = path.join(homeChDir, "workers", "s1-p1-lead");
    assert.equal(
      hasCrossRunIsolationViolation("cd ~/.fruit-test-tmp-runs/run-x/ch-self/workers/s1-p1-lead && ls", homeChDir, homeWDir, homeRunDir),
      false,
      "~/-prefixed path inside current challengeRoot must be allowed",
    );
    assert.equal(
      hasCrossRunIsolationViolation("cat ~/.fruit-test-tmp-runs/run-x/ch-other/assets.json", homeChDir, homeWDir, homeRunDir),
      true,
      "~/-prefixed path to sibling challenge must stay blocked",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("P0 orphan reaper: extracts docker container names, rejects unsafe roots, and reaps detached nohup descendants", async () => {
  // 1. Docker container name extraction
  assert.deepEqual(
    extractDockerContainerNames("docker run -d --name meitrace -v $PWD:/w debian sleep infinity; docker container create --name='tos_box' ubuntu"),
    ["meitrace", "tos_box"],
  );
  assert.deepEqual(extractDockerContainerNames("docker run --name $DYN_NAME debian true"), []);
  assert.deepEqual(extractDockerContainerNames("docker exec --name ignored_not_run foo ls"), []);

  // 2. Safety invariant: broad/host directories are NEVER scanned for cwd reaping
  assert.deepEqual(findWorkerOrphanPids({ workerDir: os.tmpdir() }), []);
  assert.deepEqual(findWorkerOrphanPids({ workerDir: os.homedir() }), []);
  assert.deepEqual(findWorkerOrphanPids({ workerDir: process.cwd() }), []);

  // 3. Real OS test: detached `nohup` Node child carrying FRUIT_PROCESS_TAG in workerDir is found & killed cleanly
  if (process.platform === "win32") return;
  const tmp = makeTempDir("fruit-reap-");
  const wDir = path.join(tmp, "workers", "s1-p1-lead");
  fs.mkdirSync(wDir, { recursive: true });
  const tag = `fruit:test-reap:w1:${Date.now()}`;
  let spawnedPid = 0;
  try {
    const { stdout } = await execFileAsync(
      "bash",
      [
        "-c",
        `nohup "${process.execPath}" -e "setTimeout(() => {}, 60000)" >/dev/null 2>&1 & echo $!`,
      ],
      { cwd: wDir, env: { ...process.env, FRUIT_PROCESS_TAG: tag } },
    );
    spawnedPid = Number(stdout.trim());
    assert.ok(Number.isSafeInteger(spawnedPid) && spawnedPid > 1, `expected valid spawned pid, got ${stdout}`);
    await new Promise((r) => setTimeout(r, 150));

    const found = findWorkerOrphanPids({ processTag: tag, workerDir: wDir });
    assert.ok(found.includes(spawnedPid), `expected orphan pid ${spawnedPid} in ${JSON.stringify(found)}`);
    assert.ok(!found.includes(process.pid), "must never include current harness pid");

    const reaped = await reapWorkerOrphanProcesses({ processTag: tag, workerDir: wDir, graceMs: 400 });
    assert.ok(reaped >= 1);
    let alive = true;
    try {
      process.kill(spawnedPid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false, "detached nohup orphan process must be dead after reapWorkerOrphanProcesses");
  } finally {
    if (spawnedPid > 1) {
      try { process.kill(spawnedPid, "SIGKILL"); } catch { /* already dead */ }
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Issue #6: relaxed deterministic shell sleep/polling guard avoids false positives while hinting/stopping bare sleep waste", () => {
  // Heredoc/quotes/URLs containing sleep must NEVER be treated as top-level shell sleep
  assert.equal(analyzeShellSleepCommand("python3 -c 'import time; time.sleep(60)'").totalSleepSec, 0);
  assert.equal(analyzeShellSleepCommand("python3 - <<'EOF'\nimport time\ntime.sleep(120)\nEOF").totalSleepSec, 0);
  assert.equal(analyzeShellSleepCommand("curl -s http://10.0.0.5/sleep/60 && grep \"sleep 45\" app.py").totalSleepSec, 0);

  // Relaxed Layer 1: legitimate work with sleep or watchdogs/loops ALLOWED (bg_jobs auto-backgrounds at 45s); bare sleep >=60s blocked
  const tracker = new SleepPollingTracker();
  assert.equal(tracker.evaluateBash("sleep 2 && curl -s http://10.0.0.5/").blocked, false);
  assert.equal(tracker.evaluateBash("sleep 30 && curl -s http://10.0.0.5/").blocked, false);
  assert.equal(tracker.evaluateBash("for i in $(seq 1 4); do sleep 2; curl -s http://10.0.0.5/; done").blocked, false);
  assert.equal(tracker.evaluateBash("while true; do sleep 5; tail -n 5 out.log; done").blocked, false);
  assert.equal(tracker.evaluateBash("sleep 60").blocked, true);
  assert.equal(tracker.evaluateBash("sleep 1m").blocked, true);
  assert.equal(tracker.evaluateBash('/bin/sh -ec "sleep 90"').blocked, true);

  // Layer 2: 3x consecutive sleeps >=30s emits non-blocking [PACING HINT]; 5x consecutive >=60s hard-blocks
  tracker.reset();
  assert.equal(tracker.evaluateBash("sleep 12 && tail -n 5 run.log").blocked, false);
  assert.equal(tracker.evaluateBash("sleep 11 && tail -n 5 run.log").blocked, false);
  const third = tracker.evaluateBash("sleep 10 && tail -n 5 run.log");
  assert.equal(third.blocked, false);
  assert.match(third.hint ?? "", /\[PACING HINT\]/);
  assert.equal(tracker.evaluateBash("sleep 15 && tail -n 5 run.log").blocked, false);
  const fifth = tracker.evaluateBash("sleep 15 && tail -n 5 run.log");
  assert.equal(fifth.blocked, true);
  assert.match(fifth.detail ?? "", /consecutive_sleep_poll/);

  // 4x identical sleep-normalized skeletons emits non-blocking hint instead of hard-blocking
  tracker.reset();
  assert.equal(tracker.evaluateBash("sleep 6 && cat job.log").blocked, false);
  assert.equal(tracker.evaluateBash("sleep 5 && cat job.log").blocked, false);
  assert.equal(tracker.evaluateBash("sleep 5 && cat job.log").blocked, false);
  const fourth = tracker.evaluateBash("sleep 6 && cat job.log");
  assert.equal(fourth.blocked, false);
  assert.match(fourth.hint ?? "", /\[PACING HINT\]/);

  // Reset on non-sleep bash clears streak cleanly
  tracker.reset();
  assert.equal(tracker.evaluateBash("sleep 12 && cat job.log").blocked, false);
  assert.equal(tracker.evaluateBash("sleep 12 && cat job.log").blocked, false);
  assert.equal(tracker.evaluateBash("ls -la").blocked, false);
  assert.equal(tracker.evaluateBash("sleep 12 && cat job.log").hint, undefined);

  // Inline shell invocation still parsed cleanly without false-positiving non-shell strings
  const inlineLoop = analyzeShellSleepCommand("timeout 400 bash -c 'while ! grep -q DONE out.log; do sleep 5; done'");
  assert.equal(inlineLoop.busyWaitLoop, true, "bash -c quoted while/sleep loop must still be analyzed");
  assert.equal(tracker.evaluateBash(`echo "bash -c 'while true; do sleep 90; done'"`).blocked, false);
  assert.equal(tracker.evaluateBash(`python3 -c 'import time; time.sleep(90)'`).blocked, false);
});

test("v7 security edge fixes: kill FD redirections and remote HTTP .py scripts referencing /proc/1", () => {
  const killCtx = { namespaceIsolated: false, processTag: "fruit:ch:w1:tag" };
  // 1. Standard FD redirections (`2>&1`, `&>/dev/null`) on kill must not split on `&` into dangling `2>`
  assert.equal(checkProcessKillCommand("kill -9 $! >/dev/null 2>&1", killCtx).forbidden, false);
  assert.equal(checkProcessKillCommand("sleep 10 & PID=$!; kill -TERM $PID &>/dev/null", killCtx).forbidden, false);
  assert.equal(checkProcessKillCommand("kill -9 1 >/dev/null 2>&1", killCtx).forbidden, true, "kill PID 1 must stay blocked");
  assert.equal(checkProcessKillCommand("kill -9 -1 2>&1", killCtx).forbidden, true, "kill -1 must stay blocked");

  // 2. Writing a `.py` HTTP probe script mentioning remote `/proc/1/environ` without local read primitives must be allowed
  const runDir = makeTempDir("fruit-scope-pyproc-");
  const chDir = path.join(runDir, "ch-py");
  const wDir = path.join(chDir, "workers", "w1");
  fs.mkdirSync(wDir, { recursive: true });
  try {
    const writeRemotePy = `cat > c4.py <<'EOF'\nimport urllib.request\nurl = "http://10.0.0.5/fetch?file=/proc/1/environ"\nprint(urllib.request.urlopen(url).read())\nEOF`;
    assert.equal(
      hasCrossRunIsolationViolation(writeRemotePy, chDir, wDir, runDir),
      false,
      "Remote HTTP .py script referencing remote /proc/1/environ without local read primitives must be allowed",
    );
    const localReadPy = `cat > read_local.py <<'EOF'\nprint(open('/proc/1/environ', 'rb').read())\nEOF`;
    assert.equal(
      hasCrossRunIsolationViolation(localReadPy, chDir, wDir, runDir),
      true,
      "Local open('/proc/1/environ') inside .py script must remain blocked",
    );
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
});

test("evidence_gate regression: verifies workers/<author>/ artifacts and domain-neutral observations without weakening hallucination guard", () => {
  const chDir = makeTempDir("fruit-evgate-domain-");
  const wDir = path.join(chDir, "workers", "s1-p1-lead");
  fs.mkdirSync(wDir, { recursive: true });
  fs.mkdirSync(path.join(chDir, "ro"), { recursive: true });
  fs.mkdirSync(path.join(chDir, ".pinwhy"), { recursive: true });
  fs.mkdirSync(path.join(chDir, ".control"), { recursive: true });
  fs.writeFileSync(path.join(wDir, "bf4_24.log"), "done 86400 seeds in 309s hits=11\n", "utf-8");
  fs.writeFileSync(path.join(wDir, "rec.jsonl"), '{"i":0,"n":276}\n', "utf-8");
  fs.writeFileSync(path.join(chDir, "ro", "notefactory"), "raw binary\n", "utf-8");
  fs.writeFileSync(path.join(chDir, ".pinwhy", "events.jsonl"), "{}\n", "utf-8");
  fs.writeFileSync(path.join(chDir, ".control", "w1.json"), "{}", "utf-8");

  try {
    // 1. Real files inside workers/<author>/ and ro/ referenced inside descriptive evidence MUST pass
    const workerLogFact = sanitizeBoardWrite(
      {
        type: "fact",
        title: "Recovery collector gathered 12 games",
        status: "confirmed",
        author: "s1-p1-lead",
        evidence_artifact: "rec.jsonl 12+ lines collected",
      },
      chDir,
    );
    assert.equal(workerLogFact.downgraded, false, "Existing workers/<author>/rec.jsonl must pass evidence_gate");

    const deadEndWorkerLog = sanitizeBoardWrite(
      {
        type: "hypothesis",
        title: "Startup int-time seed exhausted",
        status: "dead",
        author: "s1-p1-lead",
        excluded_scope: "24h startup int seeds rr4",
        failure_class: "no_observable_effect",
        target_scope: "target_0:9997",
        evidence_artifact: "bf4_24.log: 'done 86400 seeds in 309s hits=11'",
      },
      chDir,
    );
    assert.equal(deadEndWorkerLog.downgraded, false, "Existing workers/<author>/bf4_24.log dead-end must not be downgraded");

    const roRef = sanitizeBoardWrite(
      {
        type: "fact",
        title: "Read-only artifact inspected",
        status: "confirmed",
        author: "s1-p1-lead",
        evidence_artifact: "ro/notefactory inspected",
      },
      chDir,
    );
    assert.equal(roRef.downgraded, false, "Existing ro/notefactory file must pass evidence_gate");

    // 2. Domain-neutral inline observations (plural `outputs`, key=val metrics, quoted raw output) MUST pass even without disk file
    const pluralOutputsFact = sanitizeBoardWrite(
      {
        type: "fact",
        title: "Protocol lockstep verified",
        status: "confirmed",
        author: "s1-p1-lead",
        evidence_artifact: "probe2.py outputs: 'Wrong note! You lost!' after sending key",
      },
      chDir,
    );
    assert.equal(pluralOutputsFact.downgraded, false, "Plural `outputs` with quoted observation must not be downgraded");

    const kvMetricFact = sanitizeBoardWrite(
      {
        type: "fact",
        title: "GF(2) solver reached full rank",
        status: "confirmed",
        author: "s1-p1-lead",
        evidence_artifact: "solver run: rows=20800 full rank=19968 elapsed=4.3s",
      },
      chDir,
    );
    assert.equal(kvMetricFact.downgraded, false, "Domain-neutral key=value metrics must pass evidence_gate");

    // 3. Internal harness files and vague/placeholder claims MUST remain strictly downgraded
    const internalPinwhy = sanitizeBoardWrite(
      {
        type: "fact",
        title: "Fake internal file ref",
        status: "confirmed",
        author: "s1-p1-lead",
        evidence_artifact: ".pinwhy/events.jsonl",
      },
      chDir,
    );
    assert.equal(internalPinwhy.downgraded, true, "Harness-internal .pinwhy/events.jsonl must NEVER qualify as valid evidence");

    const internalControl = sanitizeBoardWrite(
      {
        type: "fact",
        title: "Fake control file ref",
        status: "confirmed",
        author: "s1-p1-lead",
        evidence_artifact: ".control/w1.json",
      },
      chDir,
    );
    assert.equal(internalControl.downgraded, true, "Harness-internal .control/w1.json must NEVER qualify as valid evidence");

    const vagueClaim = sanitizeBoardWrite(
      {
        type: "fact",
        title: "Auth bypass suspected",
        status: "confirmed",
        author: "s1-p1-lead",
        evidence_artifact: "probably vulnerable to auth bypass based on code smell",
      },
      chDir,
    );
    assert.equal(vagueClaim.downgraded, true, "Vague hand-wavy claim without concrete proof must remain downgraded");
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("Batch 1 hardening: zero false-positive ScopeGuard on jq/CORS/numeric-ID/hex/offline-scripts, non-HTML read preservation, sleep scoping, and Reasoner/Critic tool_call_id alignment", async () => {
  const missionCtx = {
    proxyPort: 43210,
    allowedHosts: ["app.example.com", "10.0.5.10:6443"],
    environmentConstraints: { blockPublicInternet: false },
  };
  const mustAllowMission = [
    "curl -s https://app.example.com/api | jq '.[0].id'",
    "curl -s https://app.example.com/api/orders/123456789?ts=1735689600",
    "gdb -batch -ex 'disas 0x401234' ./bin",
    "python3 -c 'x = 0x41; print(x)'",
    'curl -H "Origin: https://evil.com" -H "X-Forwarded-For: 10.0.0.1" https://app.example.com/api',
    'curl -d \'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>\' https://app.example.com/upload',
    "curl -s 'https://app.example.com/redirect?next=https://evil.com'",
    "curl -sk https://10.0.5.10:6443/version",
    "grep -rn '192.168.1.1' ../../ro/nginx.conf | head -20",
  ];
  for (const cmd of mustAllowMission) {
    const v = checkCommandScope(cmd, missionCtx);
    assert.equal(v.forbidden, false, `Expected mission command allowed: ${cmd} (got: ${v.reason})`);
  }
  assert.equal(checkCommandScope("curl https://evil.com/steal", missionCtx).forbidden, true);
  assert.equal(checkCommandScope("curl -sk https://10.0.5.11:6443/version", missionCtx).forbidden, true);
  assert.equal(checkCommandScope("curl http://0x7f000001:43210/v1", missionCtx).forbidden, true);

  const offlineCtx = {
    proxyPort: 43210,
    environmentConstraints: { blockPublicInternet: true },
  };
  for (const cmd of [
    "scp exploit.sh user@10.0.1.5:/tmp/",
    "nc 10.0.1.5 9999 < payload.so",
    "python3 solve.py --host 10.0.1.5 run.sh",
    "grep -rn 'https://github.com' ../../ro/ | head -10",
  ]) {
    const v = checkCommandScope(cmd, offlineCtx);
    assert.equal(v.forbidden, false, `Expected offline command allowed: ${cmd} (got: ${v.reason})`);
  }

  // HTML skeletonizer must NEVER mangle read/grep source code or non-HTML JSON responses
  const bigPy = Array.from({ length: 340 }, (_, i) =>
    i === 120 ? 'def err(): return "<html><body><form>err</form></body></html>"' : `def fn_${i}(x: list[str]) -> int: return ${i}`,
  ).join("\n");
  const readShaped = shapeToolOutput("read", bigPy, "/tmp/step_read.log");
  assert.doesNotMatch(readShaped.text, /output-governor shaped HTML/);
  assert.ok(readShaped.text.includes("def fn_0(x: list[str])"), "read truncation must preserve real source code and angle brackets");

  const bigJson = `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{"html":"<html><body>${"a".repeat(18_000)}</body></html>"}`;
  const jsonShaped = shapeToolOutput("bash", bigJson, "/tmp/step_json.log");
  assert.doesNotMatch(jsonShaped.text, /output-governor shaped HTML/);

  // SleepPollingTracker: unrelated sleep after done must NOT be flagged as busy_wait_loop
  const afterLoop = analyzeShellSleepCommand("while read h; do echo $h; done < hosts.txt; sleep 3");
  assert.equal(afterLoop.busyWaitLoop, false);

  // Reasoner & Critic: >6 / >4 parallel tool_calls in Round 1 must match tool_call_id 1:1 on Round 2 (zero HTTP 400 mismatch)
  let roundSeen = 0;
  let allIdsMatched = true;
  let sawMissionGoalInPrompt = false;
  const mockSrv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
        messages: Array<{ role: string; content?: string; tool_calls?: Array<{ id: string }>; tool_call_id?: string }>;
      };
      roundSeen += 1;
      const userText = body.messages.filter((m) => m.role === "user").map((m) => m.content ?? "").join("\n");
      if (userText.includes("Audit FastAPI auth endpoints")) sawMissionGoalInPrompt = true;

      const assistantWithTools = body.messages.find((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
      if (assistantWithTools) {
        const expectedIds = new Set((assistantWithTools.tool_calls ?? []).map((t) => t.id));
        const actualIds = new Set(body.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id ?? ""));
        if (expectedIds.size !== actualIds.size || [...expectedIds].some((id) => !actualIds.has(id))) {
          allIdsMatched = false;
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "missing tool_call_id" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        const isCritic = req.headers["x-fruit-worker-id"] === "critic";
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: isCritic
                    ? JSON.stringify({ verdict: "on_track", hidden_assumptions: [], exhausted_paths: [], orthogonal_hypotheses: [], dispatch_hint: "" })
                    : JSON.stringify({ progress_verdict: "narrowing", action: "continue", investment: "focus", intents: [], rationale: "ok" }),
                },
              },
            ],
          }),
        );
        return;
      }

      // Round 1: emit 8 parallel tool_calls (exceeds both Reasoner cap=6 and Critic cap=4)
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: Array.from({ length: 8 }, (_, idx) => ({
                  id: `tc_${idx}`,
                  type: "function",
                  function: { name: "list_dir", arguments: JSON.stringify({ path: "." }) },
                })),
              },
            },
          ],
        }),
      );
    });
  });
  await new Promise<void>((r) => mockSrv.listen(0, "127.0.0.1", () => r()));
  const srvPort = (mockSrv.address() as AddressInfo).port;
  const tmpCh = makeTempDir("fruit-b1-judge-");
  try {
    const ch = {
      unique_code: "mission-open",
      name: "FastAPI Audit",
      description: "Audit FastAPI auth endpoints",
      flag_count: 0,
      correct_flag_count: 0,
      is_completed: false,
    };
    const store = new ChallengeStateStore(tmpCh, ch);
    const rDecision = await runReasoner(ch, store, { proxyPort: srvPort, modelId: "test", hasUnstartedChallenges: false });
    assert.equal(rDecision.action, "continue");
    assert.equal(sawMissionGoalInPrompt, true, "Open-assessment Reasoner must receive real Mission Goal");

    const cRes = await runSparseCritic(
      ch,
      store,
      { ready: true, domain: "general", briefing: "FastAPI repo", downloadedFiles: [] },
      { trigger: "stagnation", pass: 1 },
      { proxyPort: srvPort, modelId: "test", timeoutMs: 10_000 },
    );
    assert.equal(cRes.ok, true);
    assert.equal(allIdsMatched, true, "Reasoner & Critic must slice assistantMsg.tool_calls before emitting tool replies");
    assert.ok(roundSeen >= 4);
  } finally {
    await new Promise<void>((r) => mockSrv.close(() => r()));
    fs.rmSync(tmpCh, { recursive: true, force: true });
  }
});
