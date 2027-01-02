/**
 * Phase 0 / Phase 1.1 行为保持契约、分层与环路守卫及全路径生命周期回归测试：
 * 1. 模型静态输入历史基线：SHA-256 锁定 6 领域完整 System Prompt、完整递归 Tool JSON Schema 与实际运行时装配顺序，
 *    并对归一化后的波次/Stage1 完整 Prompt 文本做精确匹配；
 * 2. 解析路径版分层边界与环路守卫（Layer Boundary + Cycle Guard）：按真实文件系统路径解析任意深度的相对导入，
 *    校验层间单向依赖并执行 DFS 环路检测；
 * 3. P0/P1 生命周期与账本回归：
 *    - Worker 部分初始化失败（spawn 成功但 get_state 握手失败）零子进程/代理注册残留；
 *    - AttemptLease 与 KernelWatchdog 并发退出共享同一幂等 Promise（零重复关容器/停 Worker）；
 *    - 远端释放失败诚实标记 `releaseStatus="failed"` + `unconfirmedResources` 且不误解除 Watchdog 追踪；
 *    - 三维终态字段在正常/异常 `attempt_end` 事件中完全对齐，且混合异常重试的在线/离线累计耗时一致。
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { LocalLlmProxy } from "../src/kernel/llm/llm_proxy.js";
import {
  AttemptLease,
  mapExitReasonToTerminationReason,
  resolveObjectiveResult,
  type StoppableWorker,
} from "../src/kernel/runtime/lifecycle.js";
import {
  mergeAttemptWithPriorFailures,
  mergeFailedAttemptsSummary,
} from "../src/kernel/accounting/mission_accounting.js";
import {
  PiRpcWorker,
  resolveWorkerRuntimeSpec,
  writeIsolatedModelsJson,
} from "../src/kernel/runtime/pi_runner.js";
import ptyTool from "../src/kernel/runtime/pty_tool.js";
import { appendRunEvent, reconstructSummariesFromRunDir } from "../src/kernel/observability/report.js";
import { DualTrackScheduler } from "../src/kernel/runtime/scheduler.js";
import { ChallengeStateStore } from "../src/kernel/state/state_store.js";
import { TSecClient } from "../src/arenas/tsecbench.js";
import type { Challenge, ChallengeDomain, ChallengeRunSummary } from "../src/kernel/core/types.js";
import { KernelWatchdog } from "../src/kernel/runtime/watchdog.js";
import { buildStage1InitialPrompt, buildWaveExplorerPrompt } from "../src/kernel/runtime/wave_context.js";
import flagSniffer from "../src/pi-extensions/flag-sniffer.js";
import subagentDelegate from "../src/pi-extensions/subagent-delegate.js";
import { buildMissionSystemPrompt, buildMissionTeamLeadSystemPrompt } from "../src/strategy/mission_prompt.js";
import { buildStaticSystemPrompt, buildTeamLeadSystemPrompt } from "../src/strategy/pacing.js";
import { buildTeamLeadInitialPrompt } from "../src/strategy/team.js";
import { makeTempDir, makeTestProfile } from "./helpers.js";
import { MockTSecServer } from "./mock-arena/server.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function sha16(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function walkTsFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "dist-server") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(full));
    else if (entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out.sort();
}

function extractImportSpecifiers(source: string): Array<{ spec: string; typeOnly: boolean }> {
  const specs: Array<{ spec: string; typeOnly: boolean }> = [];
  const re = /(?:import|export)\s+(type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  for (const m of source.matchAll(re)) {
    if (m[2]) specs.push({ spec: m[2], typeOnly: Boolean(m[1]) });
  }
  return specs;
}

function resolveRelativeTsTarget(fromFile: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [
    base,
    base.replace(/\.js$/, ".ts"),
    base.replace(/\.js$/, ".tsx"),
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return path.resolve(path.dirname(fromFile), spec.replace(/\.js$/, ".ts"));
}

test("Phase 0 contract: default System Prompt is domain-neutral & identical across domains (progressive disclosure), while explicit injectDomainSop remains deterministic", () => {
  const domains: ChallengeDomain[] = [
    "general",
    "web",
    "binary_pwn",
    "reverse",
    "java_audit",
    "intranet_pivot",
    "cloud_k8s",
    "waf_evasion",
  ];
  const neutralHash = sha16(buildStaticSystemPrompt("general"));
  for (const domain of domains) {
    const prompt = buildStaticSystemPrompt(domain);
    assert.equal(sha16(prompt), neutralHash, `Default prompt must be domain-neutral and cache-identical for domain=${domain}`);
    assert.ok(!prompt.includes("\n---\n"), `Default prompt for ${domain} must NOT force-inject a guessed domain SOP`);
    assert.match(prompt, /<role>[\s\S]*<\/role>/);
    assert.match(prompt, /<operating_principles>[\s\S]*<\/operating_principles>/);
    assert.match(prompt, /<boundaries>[\s\S]*<\/boundaries>/);
    assert.match(prompt, /<skills>[\s\S]*Domain methodology guides[\s\S]*<\/skills>/);
    assert.doesNotMatch(prompt, /<collaboration>/, "Base worker prompt must not include Lead collaboration section");
    assert.match(prompt, /bash\(background=true\)/, "System prompt must explicitly document bash(background=true) because Pi skips extension toolGuidelines under --system-prompt");
    assert.match(prompt, /\[BG JOB WAKEUP\]/);
    assert.match(prompt, /\.\.\/\.\.\/ro\//, "System prompt must use exact ../../ro/ relative path from workers/<wid>/");
    assert.equal(prompt.includes(" ../ro/"), false, "System prompt must not emit broken ../ro/ path");
    assert.ok(!/\b20\d{2}-\d{2}-\d{2}T/.test(prompt), `${domain} prompt must not embed ISO timestamps`);
  }

  // Team Lead & Mission prompts preserve semantic sections, single-source collaboration rules, offline placement, and real-world neutrality
  const benchLead = buildTeamLeadSystemPrompt("general", { offline: true });
  assert.match(benchLead, /<collaboration>[\s\S]*<\/collaboration>/);
  assert.match(benchLead, /<boundaries>[\s\S]*OFFLINE SANDBOX MODE[\s\S]*<\/boundaries>/);
  assert.match(benchLead, /bash\(background=true\)/);

  const missionBase = buildMissionSystemPrompt("general", { offline: true });
  const missionLead = buildMissionTeamLeadSystemPrompt("general", { offline: true });
  for (const mp of [missionBase, missionLead]) {
    assert.match(mp, /<role>[\s\S]*<\/role>/);
    assert.match(mp, /<operating_principles>[\s\S]*non-destructive[\s\S]*<\/operating_principles>/i);
    assert.match(mp, /<boundaries>[\s\S]*OFFLINE SANDBOX MODE[\s\S]*<\/boundaries>/);
    assert.match(mp, /<skills>[\s\S]*Domain methodology guides[\s\S]*<\/skills>/);
    assert.match(mp, /bash\(background=true\)/);
    assert.doesNotMatch(mp, /\bsubmit_flag\b|TSecBench|\bflag_count\b/i, "Mission system prompts must remain free of CTF/benchmark coupling");
  }
  assert.doesNotMatch(missionBase, /<collaboration>/);
  assert.match(missionLead, /<collaboration>[\s\S]*<\/collaboration>/);

  // Lead initial user prompt must NOT duplicate the static Team Lead Operating Model already defined in <collaboration>
  const tmpLead = makeTempDir("fruit-p0-lead-dedup-");
  try {
    const ch: Challenge = {
      unique_code: "demo-dedup",
      name: "Demo Dedup",
      description: "Test",
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
    };
    const store = new ChallengeStateStore(tmpLead, ch);
    store.registerContainerEpoch(["10.0.0.10:8080"], false);
    const { prompt: leadInit } = buildTeamLeadInitialPrompt({
      challenge: ch,
      challengeDir: tmpLead,
      store,
      preflight: { domain: "general", briefing: "Targets: 10.0.0.10:8080", downloadedFiles: [], reconSummary: "" },
      workerDir: path.join(tmpLead, "workers", "lead"),
      pass: 1,
      segment: 0,
      maxActiveWorkers: 3,
      maxWarmWorkers: 5,
      isContextResetRelay: false,
    });
    assert.doesNotMatch(leadInit, /Team Lead Operating Model/i, "Lead initial prompt must not duplicate static System Prompt collaboration rules");
  } finally {
    fs.rmSync(tmpLead, { recursive: true, force: true });
  }

  // Explicit operator override (`injectDomainSop: true`) still injects the requested SOP deterministically
  const explicitWeb = buildStaticSystemPrompt("web", { injectDomainSop: true });
  assert.ok(explicitWeb.includes("\n---\n"));
  assert.match(explicitWeb, /Web & API Security Assessment Principles/);
  assert.equal(sha16(explicitWeb), sha16(buildStaticSystemPrompt("web", { injectDomainSop: true })));
});

test("Phase 0 historical baseline: complete recursive Tool JSON Schemas & real runtime assembly order", () => {
  const mainSpec = resolveWorkerRuntimeSpec({ isSubagent: false, enableCodemode: false });
  assert.deepEqual(
    mainSpec.extensionPaths.map((p) => path.basename(p).replace(/\.(?:ts|js)$/, "")),
    ["pty_tool", "flag-sniffer", "output-and-pacing", "doom-loop-breaker", "env-and-scope-guard", "subagent-delegate"],
  );
  assert.equal(mainSpec.toolsList, "read,write,edit,bash,grep,find,ls,pty,submit_flag,delegate");

  const subSpec = resolveWorkerRuntimeSpec({ isSubagent: true, enableCodemode: true });
  assert.deepEqual(
    subSpec.extensionPaths.map((p) => path.basename(p).replace(/\.(?:ts|js)$/, "")),
    ["pty_tool", "flag-sniffer", "output-and-pacing", "doom-loop-breaker", "env-and-scope-guard"],
  );
  assert.equal(subSpec.toolsList, "read,write,edit,bash,grep,find,ls,pty,submit_flag");

  const tmp = makeTempDir("fruit-p0-tools-");
  const prevCfgEnv = process.env.FRUIT_WORKER_CONFIG;
  try {
    const cfgPath = path.join(tmp, "worker.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        workerId: "w1",
        workerToken: "tok",
        proxyPort: 41234,
        challengeCode: "demo-01",
        challengeDir: tmp,
        workerDir: tmp,
        roDir: tmp,
        artifactsDir: tmp,
        allowedTargets: [],
        forbiddenHosts: [],
        maxNoProgressTurns: 8,
        isSubagent: false,
      }),
      "utf-8",
    );
    process.env.FRUIT_WORKER_CONFIG = cfgPath;

    const registered: Array<{ name: string; description: string; parameters: unknown }> = [];
    const fakePi = {
      registerTool(spec: { name: string; description: string; parameters: unknown }) {
        registered.push({ name: spec.name, description: spec.description, parameters: spec.parameters });
      },
      on() {
        // no-op for schema inspection
      },
    };

    // 按 resolveWorkerRuntimeSpec 的实际加载顺序注册并比对完整递归 Schema SHA-256
    ptyTool(fakePi as never);
    flagSniffer(fakePi as never);
    subagentDelegate(fakePi as never);

    assert.deepEqual(
      registered.map((t) => [t.name, sha16(JSON.stringify(t))]),
      [
        ["pty", "068adf7c844d336d"],
        ["submit_flag", "3dfabe2efc7214bf"],
        ["delegate", "41da737db5af551a"],
      ],
    );
  } finally {
    if (prevCfgEnv === undefined) delete process.env.FRUIT_WORKER_CONFIG;
    else process.env.FRUIT_WORKER_CONFIG = prevCfgEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Phase 0 historical baseline: writeIsolatedModelsJson emits exact request parameters", () => {
  const tmp = makeTempDir("fruit-p0-models-");
  try {
    const dsDir = path.join(tmp, "ds");
    writeIsolatedModelsJson(dsDir, 41234, "deepseek-flash", "s1-p1-w1", "worker", 0);
    const dsCfg = JSON.parse(fs.readFileSync(path.join(dsDir, "models.json"), "utf-8"));
    assert.equal(dsCfg.providers["fruit-proxy"].baseUrl, "http://127.0.0.1:41234/v1");
    assert.equal(dsCfg.providers["fruit-proxy"].apiKey, "local-proxy");
    assert.deepEqual(dsCfg.providers["fruit-proxy"].headers, {
      "x-fruit-worker-id": "s1-p1-w1",
      "x-fruit-role": "worker",
      "x-fruit-lane-index": "0",
    });
    assert.deepEqual(dsCfg.providers["fruit-proxy"].models[0].compat, {
      maxTokensField: "max_tokens",
      thinkingFormat: "deepseek",
      requiresReasoningContentOnAssistantMessages: true,
      supportsReasoningEffort: false,
      supportsDeveloperRole: false,
      supportsStore: false,
      supportsMidConvoSystemMessages: false,
    });

    const genDir = path.join(tmp, "gen");
    writeIsolatedModelsJson(genDir, 41234, "qwen3-coder", "s1-p1-w2", "subagent");
    const genCfg = JSON.parse(fs.readFileSync(path.join(genDir, "models.json"), "utf-8"));
    assert.deepEqual(genCfg.providers["fruit-proxy"].headers, {
      "x-fruit-worker-id": "s1-p1-w2",
      "x-fruit-role": "subagent",
    });
    assert.deepEqual(genCfg.providers["fruit-proxy"].models[0].compat, {
      maxTokensField: "max_tokens",
      requiresReasoningContentOnAssistantMessages: false,
      supportsReasoningEffort: false,
      supportsDeveloperRole: false,
      supportsStore: false,
      supportsMidConvoSystemMessages: false,
    });

    // OpenAI reasoning models (o3/gpt-5/codex) emit explicit max_completion_tokens and never inject reasoning_content
    const oaiDir = path.join(tmp, "oai");
    writeIsolatedModelsJson(oaiDir, 41234, "o3-mini", "s1-p1-w3", "sniper");
    const oaiCfg = JSON.parse(fs.readFileSync(path.join(oaiDir, "models.json"), "utf-8"));
    assert.equal(oaiCfg.providers["fruit-proxy"].models[0].compat.maxTokensField, "max_completion_tokens");
    assert.equal(oaiCfg.providers["fruit-proxy"].models[0].compat.requiresReasoningContentOnAssistantMessages, false);
    assert.equal(oaiCfg.providers["fruit-proxy"].models[0].compat.supportsReasoningEffort, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Phase 0 historical baseline: exact normalized text of Stage 1 and Wave Explorer prompts", () => {
  const tmp = makeTempDir("fruit-p0-wave-");
  const norm = (s: string) => s.replaceAll(tmp, "<CHALLENGE_DIR>");
  try {
    const ch: Challenge = {
      unique_code: "demo-01",
      name: "Demo Web",
      description: "Test",
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
    };
    const store = new ChallengeStateStore(tmp, ch);
    store.registerContainerEpoch(["10.0.0.10:8080"], false);
    fs.writeFileSync(path.join(store.roDir, "app.py"), "print('hello')\n", "utf-8");

    const s1 = buildStage1InitialPrompt({
      challenge: ch,
      store,
      workerId: "s1-p1-w1",
      briefing: "Targets: 10.0.0.10:8080",
    });
    assert.equal(
      norm(s1),
      [
        "Challenge: demo-01 — Demo Web",
        "Target flags to capture: 1",
        "Read-only shared files (attachments/SourceMaps): <CHALLENGE_DIR>/ro",
        "Your isolated writable workspace: <CHALLENGE_DIR>/workers/s1-p1-w1",
        "",
        "## Preflight Briefing",
        "Targets: 10.0.0.10:8080",
        "",
        "Begin investigation and capture all flags.",
      ].join("\n"),
    );

    const cleanRes = buildWaveExplorerPrompt({
      challenge: ch,
      challengeDir: tmp,
      store,
      wid: "s1-p1-w2-ex2",
      idx: 1,
      k: 2,
      wave: 1,
      wantsSniper: true,
      isWorkSteal: false,
      intent: {
        id: "i2",
        title: "Fresh audit",
        detail: "Re-read app [context_mode=clean] [boundaries=only /auth] [focus_files=ro/app.py]",
      },
    });
    assert.equal(cleanRes.isCleanMode, true);
    assert.equal(
      norm(cleanRes.prompt),
      [
        "Challenge: demo-01 — Demo Web (Parallel Explorer 2/2, Wave 1, mode=clean, Sniper)",
        "Read-only shared files: <CHALLENGE_DIR>/ro",
        "Your isolated writable workspace: <CHALLENGE_DIR>/workers/s1-p1-w2-ex2",
        "Active targets: 10.0.0.10:8080",
        "Boundaries (do NOT touch/overlap): only /auth",
        "",
        "## Judge-Selected Focus Files",
        "### File: ro/app.py",
        "print('hello')\n",
        "",
        "## Your Assigned Intent [i2]",
        "Title: Fresh audit",
        "Task: Re-read app [context_mode=clean] [boundaries=only /auth] [focus_files=ro/app.py]",
        "You are running in CLEAN unanchored mode: analyze independently from first-hand observations and ro/ inputs without relying on prior assumptions.",
      ].join("\n"),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Phase 1.1 Layer Boundary + Cycle Guard: resolved-path boundaries & zero circular imports across src/", () => {
  const kernelRoot = path.join(REPO_ROOT, "src/kernel");
  const strategyRoot = path.join(REPO_ROOT, "src/strategy");
  const runnersRoot = path.join(REPO_ROOT, "src/runners");
  const extRoot = path.join(REPO_ROOT, "src/pi-extensions");
  const srcRoot = path.join(REPO_ROOT, "src");
  const studioRoot = path.join(REPO_ROOT, "studio");

  const inDir = (file: string, dir: string) => file === dir || file.startsWith(dir + path.sep);
  const violations: string[] = [];
  const graph = new Map<string, string[]>();

  for (const file of walkTsFiles(srcRoot)) {
    const rel = path.relative(REPO_ROOT, file);
    const src = fs.readFileSync(file, "utf-8");
    const runtimeEdges: string[] = [];
    for (const { spec, typeOnly } of extractImportSpecifiers(src)) {
      const target = resolveRelativeTsTarget(file, spec);
      if (!target) continue;
      if (!typeOnly && inDir(target, srcRoot)) runtimeEdges.push(target);

      // 分层边界同时覆盖值导入与 import type
      if (inDir(file, kernelRoot) && (inDir(target, strategyRoot) || inDir(target, runnersRoot) || inDir(target, extRoot))) {
        violations.push(`layer: ${rel} -> ${path.relative(REPO_ROOT, target)}`);
      }
      if (inDir(file, strategyRoot) && inDir(target, runnersRoot)) {
        violations.push(`layer: ${rel} -> ${path.relative(REPO_ROOT, target)}`);
      }
    }
    graph.set(file, runtimeEdges);
  }

  for (const file of walkTsFiles(studioRoot)) {
    const rel = path.relative(REPO_ROOT, file);
    const src = fs.readFileSync(file, "utf-8");
    for (const { spec } of extractImportSpecifiers(src)) {
      const target = resolveRelativeTsTarget(file, spec);
      if (target && inDir(target, srcRoot)) {
        violations.push(`studio-isolation: ${rel} -> ${path.relative(REPO_ROOT, target)}`);
      }
    }
  }

  // DFS 环路检测（涵盖层内与跨层循环依赖）
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const cycles: string[] = [];
  const dfs = (u: string) => {
    color.set(u, 1);
    stack.push(u);
    for (const v of graph.get(u) ?? []) {
      const c = color.get(v) ?? 0;
      if (c === 1) {
        const idx = stack.indexOf(v);
        cycles.push(stack.slice(idx).concat(v).map((p) => path.relative(REPO_ROOT, p)).join(" -> "));
      } else if (c === 0) {
        dfs(v);
      }
    }
    stack.pop();
    color.set(u, 2);
  };
  for (const node of graph.keys()) {
    if ((color.get(node) ?? 0) === 0) dfs(node);
  }

  assert.deepEqual(violations, [], `Layer boundary violations:\n${violations.join("\n")}`);
  assert.deepEqual(cycles, [], `Circular imports detected in src/:\n${cycles.join("\n")}`);
});

test("Phase 1.1 P0: PiRpcWorker partial-init failure (spawn ok, handshake fails) self-cleans child process", async () => {
  const tmp = makeTempDir("fruit-p11-partial-init-");
  const fakePi = path.join(tmp, "fake-pi.mjs");
  // 子进程立刻启动成功但立即非法退出/拒绝握手，模拟 spawn 成功后的部分初始化失败
  fs.writeFileSync(
    fakePi,
    `#!/usr/bin/env node\nprocess.stdin.resume();\nsetTimeout(() => process.exit(42), 60);\n`,
    { mode: 0o755 },
  );

  try {
    const worker = new PiRpcWorker({
      workerId: "w-partial",
      challengeCode: "c-partial",
      challengeDir: tmp,
      workerDir: path.join(tmp, "w"),
      roDir: path.join(tmp, "ro"),
      artifactsDir: path.join(tmp, "art"),
      proxyPort: 41234,
      modelId: "deepseek-flash",
      systemPrompt: "test",
      allowedTargets: [],
      forbiddenHosts: [],
      domain: "web",
      maxNoProgressTurns: 4,
      piBinary: fakePi,
    });

    await assert.rejects(() => worker.start(), /exited|handshake|timed out/i);
    assert.equal(worker.isRunning(), false, "child process must not remain alive after failed start()");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Phase 1.1 P0+P1: Watchdog & AttemptLease concurrent release is single-shot, and close failure stays honest", async () => {
  const runningMissions = new Set<string>();
  const activeTargetIpsByMission = new Map<string, Set<string>>();
  const activeWorkersByMission = new Map<string, Set<StoppableWorker>>();

  // 1. 并发验证：AttemptLease.release() 与 KernelWatchdog.gracefulShutdown() 重叠时，容器与 Worker 均仅释放一次
  let closeCalls = 0;
  let workerShutdowns = 0;
  let ptyKills = 0;
  const fakeClient = {
    closeWithRetry: async () => {
      closeCalls += 1;
      await new Promise((r) => setTimeout(r, 25));
    },
  } as unknown as TSecClient;
  const watchdog = new KernelWatchdog(fakeClient);

  let workerRunning = true;
  const fakeWorker: StoppableWorker = {
    workerId: "w-concurrent",
    isRunning: () => workerRunning,
    abort: async () => undefined,
    shutdown: async () => {
      workerShutdowns += 1;
      await new Promise((r) => setTimeout(r, 15));
      workerRunning = false;
    },
  };
  const lease = new AttemptLease({
    missionCode: "m-concurrent",
    slotId: 1,
    runningMissions,
    activeTargetIpsByMission,
    activeWorkersByMission,
    closeContainer: async () => {
      await fakeClient.closeWithRetry("m-concurrent");
    },
    untrackContainer: (c) => watchdog.untrackContainer(c),
    killSharedPty: () => {
      ptyKills += 1;
    },
  });
  lease.begin();
  watchdog.trackLease(lease);
  watchdog.trackContainer("m-concurrent");
  lease.markContainerTracked();
  lease.attachWorker(fakeWorker);
  watchdog.trackWorker(fakeWorker as unknown as PiRpcWorker);

  const [relRes] = await Promise.all([lease.release(), watchdog.gracefulShutdown(3_000)]);
  assert.equal(relRes.status, "confirmed");
  assert.deepEqual(relRes.unconfirmedResources, []);
  assert.equal(closeCalls, 1, "Watchdog + Lease overlap must close container exactly once");
  assert.equal(workerShutdowns, 1, "Watchdog + Lease overlap must shut down worker exactly once");
  assert.equal(ptyKills, 1, "Watchdog + Lease overlap must kill shared PTY exactly once");

  // 2. 释放失败诚实性验证：closeContainer 抛错时必须报告 failed + unconfirmedResources，且不得提前 untrackContainer
  let untrackedOnFail = 0;
  const failingLease = new AttemptLease({
    missionCode: "m-close-fail",
    slotId: 2,
    runningMissions,
    activeTargetIpsByMission,
    activeWorkersByMission,
    closeContainer: async () => {
      throw new Error("503 upstream unavailable");
    },
    untrackContainer: () => {
      untrackedOnFail += 1;
    },
    killSharedPty: () => undefined,
  });
  failingLease.begin();
  failingLease.markContainerTracked();

  const failRes = await failingLease.release();
  assert.equal(failRes.status, "failed");
  assert.equal(failingLease.releaseStatus, "failed");
  assert.deepEqual(failRes.unconfirmedResources, ["container:m-close-fail"]);
  assert.equal(untrackedOnFail, 0, "must not untrack container when remote close failed");

  // 3. 组合异常验证：Lease 关闭容器失败 + Watchdog 并发 gracefulShutdown -> Watchdog 必须执行兜底重试，若仍失败则诚实保留在 unconfirmedContainers
  let fallbackCloseCalls = 0;
  const alwaysFailingClient = {
    closeWithRetry: async () => {
      fallbackCloseCalls += 1;
      throw new Error("504 close still failing");
    },
  } as unknown as TSecClient;
  const comboWatchdog = new KernelWatchdog(alwaysFailingClient);
  const comboLease = new AttemptLease({
    missionCode: "m-combo-fail",
    slotId: 3,
    runningMissions,
    activeTargetIpsByMission,
    activeWorkersByMission,
    closeContainer: async () => {
      await alwaysFailingClient.closeWithRetry("m-combo-fail");
    },
    untrackContainer: (c) => comboWatchdog.untrackContainer(c),
    killSharedPty: () => undefined,
  });
  comboLease.begin();
  comboWatchdog.trackLease(comboLease);
  comboWatchdog.trackContainer("m-combo-fail");
  comboLease.markContainerTracked();

  const [comboRes] = await Promise.all([comboLease.release(), comboWatchdog.gracefulShutdown(3_000)]);
  assert.equal(comboRes.status, "failed");
  assert.equal(fallbackCloseCalls, 2, "1 call from Lease + 1 fallback retry from Watchdog for unconfirmed container");
  assert.equal(
    comboWatchdog.unconfirmedContainers.has("m-combo-fail"),
    true,
    "Watchdog must keep unconfirmed container honestly recorded when fallback close also fails",
  );
});

test("Phase 1.1 P1: 3D outcome semantics distinguish strategy_stop from cancelled & mixed-error accounting aligns online/offline", async () => {
  assert.equal(resolveObjectiveResult(2, 2), "met");
  assert.equal(resolveObjectiveResult(1, 2), "partial");
  assert.equal(resolveObjectiveResult(0, 2, false), "unmet");
  assert.equal(resolveObjectiveResult(0, 2, true), "unknown");
  assert.equal(mapExitReasonToTerminationReason("solved"), "objective_met");
  assert.equal(mapExitReasonToTerminationReason("stopped"), "strategy_stop");
  assert.equal(mapExitReasonToTerminationReason("pinwhy_gate_stop"), "strategy_stop");
  assert.equal(mapExitReasonToTerminationReason("reasoner_park"), "strategy_stop");
  assert.equal(mapExitReasonToTerminationReason("cancelled"), "cancelled");
  assert.equal(mapExitReasonToTerminationReason("timeout"), "budget_exhausted");
  assert.equal(mapExitReasonToTerminationReason("error"), "error");

  // 混合异常重试账本一致性：Attempt 1 失败 30s -> Attempt 2 失败 20s -> Attempt 3 正常结束 100s
  const tmp = makeTempDir("fruit-p11-mixed-acct-");
  try {
    const ch: Challenge = {
      unique_code: "web-mixed",
      name: "Mixed Accounting",
      description: "Test mixed failed + succeeded attempt accounting",
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
    };
    const chDir = path.join(tmp, ch.unique_code);
    const store = new ChallengeStateStore(chDir, ch);
    store.registerContainerEpoch(["10.0.0.1:80"], false);

    const t0 = 1_700_000_000_000;
    appendRunEvent(tmp, { ts: t0, level: "START", scope: ch.unique_code, message: "a1", kind: "attempt_start", data: { pass: 1 } });
    appendRunEvent(tmp, {
      ts: t0 + 30_000, level: "ERROR", scope: ch.unique_code, message: "a1 fail", kind: "attempt_end",
      data: { pass: 1, execution_state: "finished", exit_reason: "error", termination_reason: "error", objective_result: "unknown", release_status: "confirmed", elapsed_sec: 30 },
    });
    appendRunEvent(tmp, { ts: t0 + 35_000, level: "START", scope: ch.unique_code, message: "a2", kind: "attempt_start", data: { pass: 1 } });
    appendRunEvent(tmp, {
      ts: t0 + 55_000, level: "ERROR", scope: ch.unique_code, message: "a2 fail", kind: "attempt_end",
      data: { pass: 1, execution_state: "finished", exit_reason: "error", termination_reason: "error", objective_result: "unknown", release_status: "confirmed", elapsed_sec: 20 },
    });
    appendRunEvent(tmp, { ts: t0 + 60_000, level: "START", scope: ch.unique_code, message: "a3", kind: "attempt_start", data: { pass: 1 } });
    appendRunEvent(tmp, {
      ts: t0 + 160_000, level: "DONE", scope: ch.unique_code, message: "a3 ok", kind: "attempt_end",
      data: { pass: 1, execution_state: "finished", exit_reason: "solved", termination_reason: "objective_met", objective_result: "met", release_status: "confirmed", elapsed_sec: 100 },
    });

    const attempt3Summary: ChallengeRunSummary = {
      unique_code: ch.unique_code, name: ch.name, domain: "web",
      flag_count: 1, accepted_flags: 1, elapsed_sec: 100,
      prompt_tokens: 1000, cached_tokens: 500, completion_tokens: 100,
      resets: 0, hot_forked: false, failure_tags: [],
    };
    const onlineMerged = mergeAttemptWithPriorFailures({
      prevSummary: undefined,
      priorFailedSec: 30 + 20,
      priorFailedAttempts: 2,
      current: attempt3Summary,
      firstStartMs: t0,
      nowMs: t0 + 160_000,
    });
    const offline = reconstructSummariesFromRunDir(tmp).find((s) => s.unique_code === ch.unique_code)!;
    assert.equal(onlineMerged.elapsed_sec, 150);
    assert.equal(onlineMerged.attempts, 3);
    assert.equal(onlineMerged.wall_span_sec, 160);
    assert.equal(onlineMerged.queue_sec, 10);
    assert.equal(offline.elapsed_sec, onlineMerged.elapsed_sec);
    assert.equal(offline.attempts, onlineMerged.attempts);
    assert.equal(offline.wall_span_sec, onlineMerged.wall_span_sec);
    assert.equal(offline.queue_sec, onlineMerged.queue_sec);

    // 彻底失败路径同样保留真实累计耗时与尝试次数（不再写死 elapsed_sec: 0）
    const finalFailed = mergeFailedAttemptsSummary({
      prev: undefined,
      challenge: ch,
      failedElapsedSec: 50,
      failedAttempts: 2,
      firstStartMs: t0,
      nowMs: t0 + 55_000,
    });
    assert.equal(finalFailed.elapsed_sec, 50);
    assert.equal(finalFailed.attempts, 2);
    assert.equal(finalFailed.queue_sec, 5);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Phase 1.1 E2E: DualTrackScheduler emits unified 3D attempt_end fields and single-closes on preflight failure", async () => {
  const tmp = makeTempDir("fruit-p11-preflight-err-");
  const arena = new MockTSecServer("test-token");
  const baseUrl = await arena.start();
  const client = new TSecClient({ baseUrl, token: "test-token", hosted: false, closeBackoffMs: [5] });
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: "http://127.0.0.1:9/v1", apiKeys: ["k"], hosted: false });
  const watchdog = new KernelWatchdog(client);
  await proxy.start();

  try {
    const scheduler = new DualTrackScheduler({
      client,
      proxy,
      watchdog,
      profile: makeTestProfile({ maxConcurrency: 1 }),
      runsDir: tmp,
      onlyCodes: ["java-01"],
      strategy: {
        preflight: async () => {
          throw new Error("preflight_boom");
        },
      },
    });
    const summaries = await scheduler.runAll();
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].unique_code, "java-01");
    assert.equal(summaries[0].attempts, 1);
    assert.equal(arena.closeCalls.filter((c) => c === "java-01").length, 1);

    const events = fs
      .readFileSync(path.join(tmp, "events.jsonl"), "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { kind?: string; data?: Record<string, unknown> });
    const endEv = events.find((e) => e.kind === "attempt_end");
    assert.ok(endEv?.data);
    assert.equal(endEv.data.execution_state, "finished");
    assert.equal(endEv.data.termination_reason, "error");
    assert.equal(endEv.data.objective_result, "unknown");
    assert.equal(endEv.data.release_status, "confirmed");
  } finally {
    await proxy.stop();
    await arena.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
