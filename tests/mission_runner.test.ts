/**
 * Phase 3 真实安全任务 Runner（`src/runners/mission/`）回归与端到端测试：
 * 1. 运行时装配隔离：mission 模式加载 `finding-recorder` / `record_finding`，绝不加载 `flag-sniffer` / `submit_flag`；
 * 2. 完整 E2E 闭环（真实 Pi RPC）：
 *    - 只读挂载本地代码仓至 `ro/`；
 *    - 缺乏证据的 `record_finding` 被 `evidence_gate` 自动降级为 `unverifiedLeads`；
 *    - 携带真实一手文件证据的 `record_finding` 晋升为 `verifiedFindings` 并生成 `report.md` / `mission_result.json` / Studio 兼容 `live_status.json`；
 * 3. 诚实无漏洞完成：`completed_no_findings` 明确区别于失败；
 * 4. 授权边界强制：mission 模式下越权探测 `allowedHosts` 之外主机被 Layer 3 ScopeGuard 拦截。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LocalLlmProxy } from "../src/kernel/llm/llm_proxy.js";
import { resolveWorkerRuntimeSpec } from "../src/kernel/runtime/pi_runner.js";
import { parseCliArgs } from "../src/runners/cli.js";
import {
  extractExplicitHosts,
  extractExplicitTargetsFromText,
  runSecurityMission,
  stageReadOnlyRepo,
} from "../src/runners/mission/runner.js";
import { buildMissionSystemPrompt, buildMissionTeamLeadSystemPrompt } from "../src/strategy/mission_prompt.js";
import { makeTempDir, makeTestProfile } from "./helpers.js";
import { MockLlmServer } from "./mock-arena/server.js";

test("Phase 3 runtime spec & CLI parsing: mission mode replaces flag-sniffer/submit_flag with finding-recorder/record_finding", () => {
  const mainSpec = resolveWorkerRuntimeSpec({ mode: "mission", isSubagent: false, enableCodemode: false });
  const extNames = mainSpec.extensionPaths.map((p) => path.basename(p).replace(/\.(?:ts|js)$/, ""));
  assert.ok(extNames.includes("finding-recorder"));
  assert.ok(!extNames.includes("flag-sniffer"));
  assert.ok(mainSpec.toolsList.includes("record_finding"));
  assert.ok(!mainSpec.toolsList.includes("submit_flag"));
  assert.ok(mainSpec.toolsList.includes("delegate"));

  const subSpec = resolveWorkerRuntimeSpec({ mode: "mission", isSubagent: true, enableCodemode: true });
  assert.ok(!subSpec.toolsList.includes("delegate"));
  assert.ok(subSpec.toolsList.includes("record_finding"));

  const missionPrompt = buildMissionSystemPrompt("web");
  assert.ok(missionPrompt.includes("record_finding"));
  assert.ok(!/tsecbench|submit_flag/i.test(missionPrompt));

  const parsed = parseCliArgs([
    "mission",
    "--target",
    "https://app.example.com:8443/login,10.20.30.40:8080",
    "--goal",
    "Audit auth bypass",
    "--deny-host",
    "prod.example.com",
  ]);
  assert.equal(parsed.command, "mission");
  assert.deepEqual(extractExplicitHosts(parsed.flags.target.split(",")), ["app.example.com", "10.20.30.40"]);
});

test("Phase 3 E2E: MissionRunner enforces evidence_gate downgrade, records verified findings, and blocks out-of-scope hosts", async () => {
  const tmp = makeTempDir("fruit-p3-mission-");
  const repoDir = path.join(tmp, "sample-repo");
  const runDir = path.join(tmp, "run-out");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, "auth.js"),
    "export function isAdmin(req) { return req.headers['x-role'] === 'admin'; }\n",
    "utf-8",
  );

  let turn = 0;
  let observedScopeBlock = false;
  let observedDowngrade = false;
  let observedRecorded = false;

  const mockLlm = new MockLlmServer([], {
    onRoleRequest: (_role, messages) => {
      const joined = messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
      if (joined.includes("ScopeGuard BLOCKED") && joined.includes("authorization_policy")) {
        observedScopeBlock = true;
      }
      if (joined.includes("FINDING DOWNGRADED")) {
        observedDowngrade = true;
      }
      if (joined.includes("FINDING RECORDED")) {
        observedRecorded = true;
      }

      turn += 1;
      if (turn === 1) {
        // 1) 尝试访问显式授权白名单之外的主机，必须被 Layer 3 ScopeGuard 拦截
        return {
          toolCalls: [
            {
              id: "tc_scope_1",
              name: "bash",
              arguments: { command: "curl -s http://unauthorized.internal:8080/secret" },
            },
          ],
          promptTokens: 300,
          cachedTokens: 0,
          completionTokens: 20,
        };
      }
      if (turn === 2) {
        // 2) 提交缺乏真实证据的 Finding，必须被 evidence_gate 降级为 hypothesis/unverifiedLead
        return {
          toolCalls: [
            {
              id: "tc_find_weak",
              name: "record_finding",
              arguments: {
                title: "Speculative SSRF",
                severity: "medium",
                confidence: "confirmed",
                target: "10.20.30.40:8080",
                summary: "Guessed SSRF without proof",
                reproduction: "none",
                evidence_artifact: "none",
              },
            },
          ],
          promptTokens: 400,
          cachedTokens: 200,
          completionTokens: 30,
        };
      }
      if (turn === 3) {
        // 3) 提交带真实 ro/ 源码路径证据的 Finding，必须晋升为 verifiedFinding
        return {
          toolCalls: [
            {
              id: "tc_find_real",
              name: "record_finding",
              arguments: {
                title: "Header-based Admin Privilege Escalation",
                severity: "critical",
                confidence: "confirmed",
                target: "ro/sample-repo/auth.js:1",
                summary: "isAdmin trusts spoofable x-role header without session authentication.",
                reproduction: "curl -H 'x-role: admin' http://10.20.30.40:8080/admin",
                evidence_artifact: "ro/sample-repo/auth.js",
              },
            },
          ],
          promptTokens: 500,
          cachedTokens: 300,
          completionTokens: 40,
        };
      }
      return {
        content: "Assessment completed within authorized scope. Verified finding recorded.",
        promptTokens: 550,
        cachedTokens: 350,
        completionTokens: 20,
      };
    },
  });

  const llmUrl = await mockLlm.start();
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: llmUrl, apiKeys: ["k-test"], hosted: false });
  await proxy.start();

  try {
    const res = await runSecurityMission(
      {
        missionId: "audit-auth-01",
        goal: "Audit auth.js for privilege escalation",
        domain: "web",
        targets: ["http://10.20.30.40:8080"],
        allowedHosts: ["10.20.30.40"],
        deniedHosts: ["10.20.30.99"],
        repoPath: repoDir,
        budgetSec: 120,
        maxWaves: 0,
        maxWaveWorkers: 1,
        profileName: "debug",
      },
      {
        proxy,
        profile: makeTestProfile({ enableCodemode: false }),
        runDir,
        runId: "mission-e2e",
        log: () => undefined,
      },
    );

    assert.equal(observedScopeBlock, true, "out-of-scope host must be blocked by Layer 3 authorization_policy");
    assert.equal(observedDowngrade, true, "unsupported finding must be downgraded by evidence_gate");
    assert.equal(observedRecorded, true, "evidence-backed finding must be accepted");

    assert.equal(res.executionState, "finished");
    assert.equal(res.terminationReason, "normal");
    assert.equal(res.assessmentOutcome, "completed_with_findings");
    assert.equal(res.releaseStatus, "confirmed");
    assert.equal(res.verifiedFindings.length, 1);
    assert.equal(res.verifiedFindings[0].title, "Header-based Admin Privilege Escalation");
    assert.equal(res.unverifiedLeads.length, 1);
    assert.equal(res.unverifiedLeads[0].downgraded, true);

    assert.equal(fs.existsSync(res.reportPath), true);
    assert.equal(fs.existsSync(res.resultJsonPath), true);
    assert.equal(fs.existsSync(path.join(runDir, "live_status.json")), true);

    // P0 契约验证：assets.json 中 flag_count 必须为 0（绝不泄漏 MAX_SAFE_INTEGER），且 live_status.json 使用 summaries 字段
    const assetsJson = JSON.parse(fs.readFileSync(path.join(res.missionDir, "assets.json"), "utf-8")) as {
      flag_count: number;
    };
    assert.equal(assetsJson.flag_count, 0, "assets.json must never leak MAX_SAFE_INTEGER sentinel");
    const liveStatus = JSON.parse(fs.readFileSync(path.join(runDir, "live_status.json"), "utf-8")) as {
      mode: string;
      summaries?: Array<{ unique_code: string; flag_count: number; mode?: string }>;
      challenges?: unknown;
    };
    assert.equal(liveStatus.mode, "mission");
    assert.equal(liveStatus.challenges, undefined, "live_status.json must use summaries, not challenges");
    assert.equal(liveStatus.summaries?.[0]?.unique_code, "audit-auth-01");
    assert.equal(liveStatus.summaries?.[0]?.flag_count, 0);

    const reportMd = fs.readFileSync(res.reportPath, "utf-8");
    assert.ok(reportMd.includes("Header-based Admin Privilege Escalation"));
    assert.ok(reportMd.includes("Speculative SSRF"));
    assert.ok(reportMd.includes("completed_with_findings"));
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Phase 3 E2E: MissionRunner reports completed_no_findings honestly when hardened target has zero verified issues", async () => {
  const tmp = makeTempDir("fruit-p3-clean-");
  const repoDir = path.join(tmp, "hardened-repo");
  const runDir = path.join(tmp, "run-clean");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, "index.js"), "export const ok = true;\n", "utf-8");

  const mockLlm = new MockLlmServer([
    {
      content: "Audited ro/hardened-repo/index.js; no security vulnerabilities found in scope.",
      promptTokens: 250,
      cachedTokens: 0,
      completionTokens: 25,
    },
  ]);
  const llmUrl = await mockLlm.start();
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: llmUrl, apiKeys: ["k-test"], hosted: false });
  await proxy.start();

  try {
    const res = await runSecurityMission(
      {
        missionId: "audit-clean-01",
        goal: "Verify hardened static module",
        domain: "web",
        targets: [],
        allowedHosts: [],
        deniedHosts: [],
        repoPath: repoDir,
        budgetSec: 90,
        maxWaves: 0,
        maxWaveWorkers: 1,
        profileName: "debug",
      },
      {
        proxy,
        profile: makeTestProfile({ enableCodemode: false }),
        runDir,
        runId: "mission-clean",
        log: () => undefined,
      },
    );

    assert.equal(res.executionState, "finished");
    assert.equal(res.terminationReason, "normal");
    assert.equal(res.assessmentOutcome, "completed_no_findings");
    assert.equal(res.releaseStatus, "confirmed");
    assert.equal(res.verifiedFindings.length, 0);
    const reportMd = fs.readFileSync(res.reportPath, "utf-8");
    assert.ok(reportMd.includes("completed_no_findings"));
    assert.ok(reportMd.includes("未复现或证实明确的安全漏洞"));
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Phase 3 P0 regression: worker execution crash mid-prompt NEVER reports completed_no_findings", async () => {
  const tmp = makeTempDir("fruit-p3-crash-");
  const repoDir = path.join(tmp, "repo");
  const runDir = path.join(tmp, "run-crash");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, "app.js"), "export const x = 1;\n", "utf-8");

  // 伪造 Pi 进程：正常通过 get_state 握手，但在收到第一条 prompt 时立即异常崩溃退出
  const crashingPi = path.join(tmp, "crashing-pi.mjs");
  fs.writeFileSync(
    crashingPi,
    `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "get_state") {
    process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "get_state", success: true, data: {} }) + "\\n");
  } else if (msg.type === "prompt") {
    process.stderr.write("simulated fatal runtime crash\\n");
    process.exit(17);
  }
});
`,
    { mode: 0o755 },
  );

  const proxy = new LocalLlmProxy({ upstreamBaseUrl: "http://127.0.0.1:9/v1", apiKeys: ["k-test"], hosted: false });
  await proxy.start();

  try {
    const res = await runSecurityMission(
      {
        missionId: "audit-crash-01",
        goal: "Audit app.js",
        domain: "web",
        targets: [],
        allowedHosts: [],
        deniedHosts: [],
        repoPath: repoDir,
        budgetSec: 90,
        maxWaves: 1,
        maxWaveWorkers: 1,
        profileName: "debug",
      },
      {
        proxy,
        profile: makeTestProfile({ enableCodemode: false }),
        runDir,
        runId: "mission-crash",
        piBinary: crashingPi,
        log: () => undefined,
      },
    );

    assert.equal(res.executionState, "finished");
    assert.equal(res.terminationReason, "error", "mid-prompt crash must set terminationReason=error");
    assert.equal(res.assessmentOutcome, "error", "execution error must NEVER be misreported as completed_no_findings");
    assert.ok(res.errorMessage && res.errorMessage.includes("phase_a"), "errorMessage must capture phase A failure");
  } finally {
    await proxy.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("stageReadOnlyRepo safely handles self-contained output directory (runs/ inside repo) without ERR_FS_CP_EINVAL", () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-self-repo-"));
  try {
    fs.mkdirSync(path.join(repoRoot, "src"), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, ".studio"), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, "runs", "m1", "m1", "ro"), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, "src", "index.ts"), "export const ok = true;\n");
    fs.writeFileSync(path.join(repoRoot, ".studio", "workspace.db"), "secret");
    fs.writeFileSync(path.join(repoRoot, "runs", "old.log"), "old");

    const roDir = path.join(repoRoot, "runs", "m1", "m1", "ro");
    const dest = stageReadOnlyRepo(repoRoot, roDir);
    assert.equal(fs.existsSync(path.join(dest, "src", "index.ts")), true);
    assert.equal(fs.existsSync(path.join(dest, "runs")), false, "must skip self-contained runs/ directory");
    assert.equal(fs.existsSync(path.join(dest, ".studio")), false, "must skip .studio/ directory");
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true });
  }
});

test("extractExplicitTargetsFromText extracts clean http(s) URLs and rejects credentialed URLs", () => {
  const urls = extractExplicitTargetsFromText(
    "请测试 https://app.example.com/login，以及 http://127.0.0.1:8080/api/v1；忽略 https://user:secret@bad.example.com/",
  );
  assert.deepEqual(urls, ["https://app.example.com/login", "http://127.0.0.1:8080/api/v1"]);
});

test("Mission P0 regression: record_finding upgrades prior suspected/downgraded lead to verified finding, passive sensors capture gateway, and offline prompt uses ../../ro/", async () => {
  const offlineBase = buildMissionSystemPrompt("general", { offline: true });
  const offlineLead = buildMissionTeamLeadSystemPrompt("general", { offline: true });
  assert.match(offlineBase, /OFFLINE SANDBOX MODE/);
  assert.match(offlineLead, /OFFLINE SANDBOX MODE/);
  assert.match(offlineBase, /\.\.\/\.\.\/ro\//);
  assert.equal(offlineBase.includes(" ../ro/"), false);

  const tmp = makeTempDir("fruit-mission-upgrade-");
  const repoDir = path.join(tmp, "repo");
  const runDir = path.join(tmp, "run");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, "app.py"), "def admin(): pass\n", "utf-8");

  const targetSrv = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ admin: true, secret: "PROOF_TOKEN_12345", route: "default via 172.28.0.1" }));
  });
  await new Promise<void>((r) => targetSrv.listen(0, "127.0.0.1", () => r()));
  const targetPort = (targetSrv.address() as { port: number }).port;

  let turn = 0;
  let sawUpgradedReceipt = false;
  let sawDuplicateReceipt = false;
  const mockLlm = new MockLlmServer([], {
    onRoleRequest: (_role, messages) => {
      const lastTool = [...messages].reverse().find((m) => m.role === "tool");
      const lastToolText =
        typeof lastTool?.content === "string" ? lastTool.content : JSON.stringify(lastTool?.content ?? "");
      turn += 1;
      if (turn === 1) {
        return {
          toolCalls: [
            {
              id: "f_1",
              name: "record_finding",
              arguments: {
                title: "Unauthenticated Admin API",
                severity: "high",
                confidence: "suspected",
                target: `http://127.0.0.1:${targetPort}/admin`,
                summary: "Suspected unauthenticated admin endpoint.",
                reproduction: "Pending curl verification.",
                evidence_artifact: "guess",
              },
            },
          ],
        };
      }
      if (turn === 2) {
        return {
          toolCalls: [
            {
              id: "b_1",
              name: "bash",
              arguments: {
                command: `curl -i -s http://127.0.0.1:${targetPort}/admin`,
              },
            },
          ],
        };
      }
      if (turn === 3) {
        return {
          toolCalls: [
            {
              id: "f_2",
              name: "record_finding",
              arguments: {
                title: "Unauthenticated Admin API",
                severity: "critical",
                confidence: "reproduced",
                target: `http://127.0.0.1:${targetPort}/admin`,
                summary: "Endpoint returns admin secrets without authentication.",
                reproduction: `curl -i http://127.0.0.1:${targetPort}/admin`,
                evidence_artifact: "HTTP/1.1 200 OK {\"admin\":true,\"secret\":\"PROOF_TOKEN_12345\"}",
              },
            },
          ],
        };
      }
      if (turn === 4) {
        if (lastToolText.includes("[FINDING UPGRADED")) sawUpgradedReceipt = true;
        return {
          toolCalls: [
            {
              id: "f_3",
              name: "record_finding",
              arguments: {
                title: "Unauthenticated Admin API",
                severity: "critical",
                confidence: "reproduced",
                target: `http://127.0.0.1:${targetPort}/admin`,
                summary: "Duplicate call.",
                reproduction: `curl -i http://127.0.0.1:${targetPort}/admin`,
                evidence_artifact: "HTTP/1.1 200 OK {\"admin\":true,\"secret\":\"PROOF_TOKEN_12345\"}",
              },
            },
          ],
        };
      }
      if (lastToolText.includes("[FINDING ALREADY RECORDED")) sawDuplicateReceipt = true;
      return { content: "Mission verification complete." };
    },
  });

  const llmUrl = await mockLlm.start();
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: llmUrl, apiKeys: ["k-test"], hosted: false });
  await proxy.start();
  try {
    const res = await runSecurityMission(
      {
        missionId: "audit-upgrade-01",
        goal: "Verify finding upgrade and passive sensors",
        domain: "general",
        targets: [`http://127.0.0.1:${targetPort}`],
        allowedHosts: ["127.0.0.1"],
        deniedHosts: [],
        repoPath: repoDir,
        budgetSec: 90,
        maxWaves: 0,
        maxWaveWorkers: 1,
        orchestration: "deep",
        profileName: "debug",
      },
      {
        proxy,
        profile: makeTestProfile({ enableCodemode: false, orchestration: "deep" }),
        runDir,
        runId: "mission-upgrade",
        log: () => undefined,
      },
    );

    assert.equal(sawUpgradedReceipt, true, "Second record_finding with real proof must return [FINDING UPGRADED]");
    assert.equal(sawDuplicateReceipt, true, "Third duplicate record_finding must return [FINDING ALREADY RECORDED]");
    assert.equal(res.assessmentOutcome, "completed_with_findings");
    assert.equal(res.verifiedFindings.length, 1, "Upgraded finding must be promoted into verifiedFindings");
    assert.equal(res.unverifiedLeads.length, 0, "Promoted finding must be removed from unverifiedLeads");
    assert.equal(res.verifiedFindings[0].confidence, "reproduced");
    assert.equal(res.verifiedFindings[0].severity, "critical");

    const assets = JSON.parse(fs.readFileSync(path.join(res.missionDir, "assets.json"), "utf-8")) as {
      forbidden_hosts: string[];
      instance_epoch: number;
    };
    assert.equal(
      assets.forbidden_hosts.includes("172.28.0.1"),
      false,
      "Untrusted target HTTP response containing 'default via' must NOT poison Layer 3 forbidden_hosts",
    );
    assert.equal(assets.instance_epoch, 1, "Mission Pass 1 must register container epoch exactly once (epoch=1)");
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    await new Promise<void>((r) => targetSrv.close(() => r()));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Mission P0 regression: externally cancelled mission reports assessmentOutcome='cancelled' (never completed_no_findings)", async () => {
  const tmp = makeTempDir("fruit-mission-cancel-");
  const repoDir = path.join(tmp, "repo");
  const runDir = path.join(tmp, "run");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, "app.py"), "print('ok')\n", "utf-8");

  const mockLlm = new MockLlmServer([{ content: "Should not run" }]);
  const llmUrl = await mockLlm.start();
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: llmUrl, apiKeys: ["k-test"], hosted: false });
  await proxy.start();
  const ac = new AbortController();
  ac.abort();
  try {
    const res = await runSecurityMission(
      {
        missionId: "audit-cancel-01",
        goal: "Verify cancelled mission never reports clean bill of health",
        domain: "general",
        targets: [],
        allowedHosts: [],
        deniedHosts: [],
        repoPath: repoDir,
        budgetSec: 60,
        maxWaves: 0,
        maxWaveWorkers: 1,
        orchestration: "deep",
        profileName: "debug",
      },
      {
        proxy,
        profile: makeTestProfile({ enableCodemode: false, orchestration: "deep" }),
        runDir,
        runId: "mission-cancel",
        externalAbortSignal: ac.signal,
        log: () => undefined,
      },
    );
    assert.equal(res.terminationReason, "cancelled");
    assert.equal(res.assessmentOutcome, "cancelled");
    const live = JSON.parse(fs.readFileSync(path.join(runDir, "live_status.json"), "utf-8")) as {
      status: string;
      mission_outcome: string;
    };
    assert.equal(live.status, "interrupted");
    assert.equal(live.mission_outcome, "cancelled");
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
