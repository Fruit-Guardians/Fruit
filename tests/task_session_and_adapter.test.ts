/**
 * 通用单任务内核（TaskSessionEngine）与平台适配器（ArenaAdapter）回归测试：
 * 1. `isFlagGoalComplete` 单一事实源：正确区分夺旗模式（flagCount > 0）与开放评估模式（flagCount = 0）；
 * 2. 自定义 `ArenaAdapter` 驱动 `DualTrackScheduler`（完全不依赖 TSecClient）；
 * 3. `externalAbortSignal` 提前切题中止与 `AttemptLease` 幂等释放；
 * 4. `onCollabHooksReady` 外部/人类高优指令实时唤醒 Collab V2 Team Lead；
 * 5. `runSecurityMission` 原生支持默认 `orchestration="team"`（flag_count=0 下不触发 0>=0 误判或假 done 冲突）。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createAttemptBudget } from "../src/kernel/runtime/attempt_control.js";
import { createStaticTargetAdapter } from "../src/arenas/static.js";
import type { ArenaAdapter } from "../src/kernel/core/arena_adapter.js";
import { buildTeammateInitialPrompt } from "../src/kernel/collab/collab_context.js";
import { CollabRuntime } from "../src/kernel/collab/collab_runtime.js";
import { AttemptLease, mapExitReasonToTerminationReason } from "../src/kernel/runtime/lifecycle.js";
import { LocalLlmProxy } from "../src/kernel/llm/llm_proxy.js";
import type { PiRpcWorker } from "../src/kernel/runtime/pi_runner.js";
import { DualTrackScheduler } from "../src/kernel/runtime/scheduler.js";
import type { CollabExternalHooks } from "../src/kernel/runtime/scheduler_support.js";
import { ChallengeStateStore } from "../src/kernel/state/state_store.js";
import { runTaskSession } from "../src/kernel/runtime/task_session.js";
import type { Challenge } from "../src/kernel/core/types.js";
import { isFlagGoalComplete } from "../src/kernel/core/utils.js";
import { KernelWatchdog } from "../src/kernel/runtime/watchdog.js";
import { loadProfile } from "../src/runners/cli.js";
import { runSecurityMission } from "../src/runners/mission/runner.js";
import { runDeepOrchestrator } from "../src/strategy/deep.js";
import { buildMissionTeamLeadSystemPrompt } from "../src/strategy/mission_prompt.js";
import { runTeamOrchestrator } from "../src/strategy/team.js";
import { makeTempDir, makeTestProfile } from "./helpers.js";
import { MockLlmServer } from "./mock-arena/server.js";

test("isFlagGoalComplete distinguishes benchmark flag targets from open assessments (flagCount=0)", () => {
  assert.equal(isFlagGoalComplete(0, 0), false, "open assessment (flagCount=0) must never report all-flags-captured");
  assert.equal(isFlagGoalComplete(3, 0), false);
  assert.equal(isFlagGoalComplete(0, 1), false);
  assert.equal(isFlagGoalComplete(1, 1), true);
  assert.equal(isFlagGoalComplete(2, 6), false);
  assert.equal(isFlagGoalComplete(6, 6), true);
});

test("DualTrackScheduler runs end-to-end via custom ArenaAdapter without TSecClient", async () => {
  const tmp = makeTempDir("fruit-adapter-e2e-");
  const flagValue = "flag{custom_adapter_works_100}";
  const lifecycleLog: string[] = [];

  const ch: Challenge = {
    unique_code: "custom-01",
    name: "Custom Arena Challenge",
    description: "Verify generic ArenaAdapter decoupling",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };

  const customAdapter: ArenaAdapter = {
    name: "custom-mock",
    getPlatformHost: () => "arena.internal",
    checkConnectivity: async () => {
      lifecycleLog.push("check");
    },
    listTasks: async () => {
      lifecycleLog.push("list");
      return [ch];
    },
    startTask: async (c) => {
      lifecycleLog.push(`start:${c.unique_code}`);
      return {
        unique_code: c.unique_code,
        container_addr: ["127.0.0.1:18080"],
        container_status: "available",
        reused: false,
      };
    },
    submitFlag: async (code, flag) => {
      lifecycleLog.push(`submit:${code}`);
      return { unique_code: code, flag, correct: flag === flagValue };
    },
    closeTask: async (code) => {
      lifecycleLog.push(`close:${code}`);
    },
  };

  let step = 0;
  const mockLlm = new MockLlmServer([], {
    onRoleRequest: () => {
      step += 1;
      if (step === 1) {
        return {
          toolCalls: [{ id: "tc_sub", name: "submit_flag", arguments: { flag: flagValue } }],
          promptTokens: 200,
          cachedTokens: 0,
          completionTokens: 20,
        };
      }
      return { content: "Done.", promptTokens: 260, cachedTokens: 150, completionTokens: 10 };
    },
  });

  const llmUrl = await mockLlm.start();
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: llmUrl, apiKeys: ["k-test"], hosted: false });
  const watchdog = new KernelWatchdog(customAdapter);
  await proxy.start();

  try {
    const scheduler = new DualTrackScheduler({
      adapter: customAdapter,
      proxy,
      watchdog,
      profile: makeTestProfile({ orchestration: "waves", enableCodemode: false }),
      runsDir: tmp,
    });
    const summaries = await scheduler.runAll();
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].accepted_flags, 1);
    assert.deepEqual(lifecycleLog, ["check", "list", "start:custom-01", "submit:custom-01", "close:custom-01"]);
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("TaskSessionEngine supports externalAbortSignal interruption, external directive hooks on team mode, and default team profile", async () => {
  assert.equal(loadProfile("balanced").orchestration, "team", "Default balanced profile must use Collab V2 team orchestration");
  assert.equal(loadProfile("eco").orchestration, "team");
  assert.equal(loadProfile("max").orchestration, "team");
  assert.equal(loadProfile("debug").orchestration, "team");

  const tmp = makeTempDir("fruit-session-ctrl-");
  const ch: Challenge = {
    unique_code: "ctrl-01",
    name: "External Control Signals",
    description: "Verify external directive wakeup and external abort teardown",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };

  let closedCount = 0;
  const adapter: ArenaAdapter = {
    ...createStaticTargetAdapter({ name: "ctrl-mock", task: ch, targets: ["127.0.0.1:18081"] }),
    closeTask: async () => {
      closedCount += 1;
    },
  };

  const abortCtrl = new AbortController();
  const seenEvents: string[] = [];
  let capturedHooks: CollabExternalHooks | null = null;

  const proxy = new LocalLlmProxy({ upstreamBaseUrl: "http://127.0.0.1:9/v1", apiKeys: ["k-test"], hosted: false });
  await proxy.start();

  try {
    const res = await runTaskSession({
      challenge: ch,
      adapter,
      proxy,
      profile: makeTestProfile({ orchestration: "team", enableCodemode: false }),
      runsDir: tmp,
      externalAbortSignal: abortCtrl.signal,
      onCollabHooksReady: (hooks) => {
        if (hooks) capturedHooks = hooks;
      },
      strategy: {
        runTeamSession: async (ctx) => {
          ctx.bindRuntimeHooks?.({
            onExternalEvent: (kind, summary) => seenEvents.push(`${kind}:${summary}`),
          });
          // 1. 注入高优先级外部指令并确认 onCollabHooksReady 立即转发 external_directive 事件
          assert.ok(capturedHooks, "onCollabHooksReady must expose CollabExternalHooks");
          capturedHooks!.onExternalEvent("external_directive", "Focus on /admin/debug endpoint");

          // 2. 触发外部提前切题中止信号
          abortCtrl.abort();
          ctx.bindRuntimeHooks?.(null);
          return { exitReason: "cancelled", shouldParkForPass2: false, spawns: 0, forks: 0, messages: 0, hotForked: false };
        },
      },
    });

    assert.equal(seenEvents.some((s) => s.includes("external_directive:") && s.includes("/admin/debug")), true);
    assert.equal(res.exitReason, "cancelled");
    assert.equal(res.terminationReason, "cancelled");
    assert.equal(res.releaseStatus, "confirmed");
    assert.equal(closedCount, 1, "external abort must still cleanly run single-shot closeTask");

    // 3. 若传入前 externalAbortSignal 已处于 aborted 状态，应直接跳过 startTask 零开销安全取消
    let lateStartCalls = 0;
    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortRes = await runTaskSession({
      challenge: { ...ch, unique_code: "ext-pre-abort" },
      adapter: {
        ...adapter,
        startTask: async () => {
          lateStartCalls += 1;
          return { unique_code: "ext-pre-abort", container_addr: [], container_status: "available" };
        },
      },
      proxy,
      profile: makeTestProfile({ orchestration: "team", enableCodemode: false }),
      runsDir: tmp,
      externalAbortSignal: preAborted.signal,
    });
    assert.equal(lateStartCalls, 0, "pre-aborted signal must not start target container");
    assert.equal(preAbortRes.exitReason, "cancelled");
    assert.equal(preAbortRes.terminationReason, "cancelled");
    assert.equal(preAbortRes.releaseStatus, "not_started");

    // 4. 遵循 ADR-0009 资源归属不变量：reused=true 的外部既有容器绝不调用 closeTask，releaseStatus 诚实报 not_started
    let reusedClosedCount = 0;
    const reusedAdapter: ArenaAdapter = {
      ...createStaticTargetAdapter({ name: "reused-mock", task: ch, targets: ["127.0.0.1:18082"] }),
      startTask: async (c) => ({
        unique_code: c.unique_code,
        container_addr: ["127.0.0.1:18082"],
        container_status: "available",
        reused: true,
      }),
      closeTask: async () => {
        reusedClosedCount += 1;
      },
    };
    const reusedRes = await runTaskSession({
      challenge: { ...ch, unique_code: "ext-reused-01" },
      adapter: reusedAdapter,
      proxy,
      profile: makeTestProfile({ orchestration: "team", enableCodemode: false }),
      runsDir: tmp,
      strategy: {
        runTeamSession: async () => ({ exitReason: "completed", shouldParkForPass2: false, spawns: 0, forks: 0, messages: 0, hotForked: false }),
      },
    });
    assert.equal(reusedClosedCount, 0, "reused container must NEVER be closed by non-owning run (ADR-0009)");
    assert.equal(reusedRes.releaseStatus, "not_started");
  } finally {
    await proxy.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("MissionRunner E2E with Collab V2 team orchestration: flag_count=0 never short-circuits and records verified finding", async () => {
  const tmp = makeTempDir("fruit-mission-team-");
  const repoDir = path.join(tmp, "repo");
  const runDir = path.join(tmp, "run-team");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, "cmd.js"), "export const run = (x) => exec(x);\n", "utf-8");

  let turn = 0;
  const mockLlm = new MockLlmServer([], {
    onRoleRequest: () => {
      turn += 1;
      if (turn === 1) {
        return {
          toolCalls: [
            {
              id: "team_find_1",
              name: "record_finding",
              arguments: {
                title: "Command Injection in cmd.js",
                severity: "critical",
                confidence: "static-confirmed",
                target: "ro/repo/cmd.js:1",
                summary: "Untrusted parameter passed directly into exec().",
                reproduction: "Pass `; id` to run().",
                evidence_artifact: "ro/repo/cmd.js",
              },
            },
          ],
          promptTokens: 320,
          cachedTokens: 0,
          completionTokens: 45,
        };
      }
      return { content: "Team Lead verified and recorded command injection in cmd.js.", promptTokens: 400, cachedTokens: 250, completionTokens: 18 };
    },
  });

  const llmUrl = await mockLlm.start();
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: llmUrl, apiKeys: ["k-test"], hosted: false });
  await proxy.start();

  try {
    const res = await runSecurityMission(
      {
        missionId: "audit-team-01",
        goal: "Audit repo for command injection",
        domain: "web",
        targets: [],
        allowedHosts: [],
        deniedHosts: [],
        repoPath: repoDir,
        budgetSec: 120,
        maxWaves: 1,
        maxWaveWorkers: 2,
        orchestration: "team",
        profileName: "debug",
      },
      {
        proxy,
        profile: makeTestProfile({ orchestration: "team", maxLiveWorkers: 2, enableCodemode: false }),
        runDir,
        runId: "mission-team-e2e",
        strategy: {
          runTeamSession: (ctx) => runTeamOrchestrator(ctx),
        },
        log: () => undefined,
      },
    );

    assert.equal(res.executionState, "finished");
    assert.equal(res.terminationReason, "normal");
    assert.equal(res.assessmentOutcome, "completed_with_findings");
    assert.equal(res.releaseStatus, "confirmed");
    assert.equal(res.verifiedFindings.length, 1);
    assert.equal(res.verifiedFindings[0].title, "Command Injection in cmd.js");
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CollabRuntime externalAbortSignal wakes blocked waitEvents immediately & external_directive delivers exactly once across inbox/wait", async () => {
  const tmp = makeTempDir("fruit-collab-ext-");
  const ch: Challenge = {
    unique_code: "collab-ext-01",
    name: "Collab External Hooks",
    description: "Test externalAbortSignal and external_directive single-delivery",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(tmp, ch);
  const abortCtrl = new AbortController();

  // 构造永不自行结算的假 Worker，用于测试 waitEvents 阻塞期被 externalAbortSignal 瞬时唤醒
  let releaseFakeTurn: (() => void) | null = null;
  const makeFakeWorker = (wid: string) =>
    ({
      workerId: wid,
      isRunning: () => true,
      getTurnCount: () => 1,
      getSessionFile: () => undefined,
      getLastAssistantText: () => "still probing",
      getLastStopReason: () => "stop",
      didHitMaxTurns: () => false,
      wasAbortRequested: () => false,
      promptAndWait: () =>
        new Promise<void>((resolve) => {
          releaseFakeTurn = resolve;
        }),
      abort: async () => {
        releaseFakeTurn?.();
      },
      shutdown: async () => {
        releaseFakeTurn?.();
      },
    }) as unknown as PiRpcWorker;

  const runtime = new CollabRuntime({
    challenge: ch,
    challengeDir: tmp,
    store,
    preflight: { domain: "web", briefing: "Targets: 127.0.0.1:8080", downloadedFiles: [] },
    slotId: 1,
    pass: 1,
    maxActiveWorkers: 2,
    externalAbortSignal: abortCtrl.signal,
    getDeadlineMs: () => Date.now() + 180_000,
    getWorkerContextTokens: () => 0,
    spawnWorker: async (wid) => makeFakeWorker(wid),
    cleanupWorker: async () => undefined,
  });

  try {
    // 1. 注入第一条外部指令 -> 忙时 Lead 通过被动 inbox 立刻消费，随后 waitEvents 不得重复交付
    runtime.notifyExternalEvent("external_directive", "Check /internal/admin first");
    const inbox1 = (await runtime.handleInternalRequest("lead", "inbox", {})) as {
      count: number;
      formatted: string;
    };
    assert.equal(inbox1.count, 1);
    assert.match(inbox1.formatted, /Check \/internal\/admin first/);
    const afterInboxWait = await runtime.waitEvents({ mode: "any", timeout_sec: 5 });
    assert.equal(
      afterInboxWait.events.some((e) => e.kind === "external_directive"),
      false,
      "Directive already consumed via passive inbox must NOT be duplicated in waitEvents",
    );
    assert.equal(afterInboxWait.unread_messages.length, 0);

    // 2. 注入第二条外部指令 -> 经 waitEvents 消费后，被动 inbox 不得重复交付
    runtime.notifyExternalEvent("external_directive", "Pivot to SSRF metadata check");
    const waitedDir = await runtime.waitEvents({ mode: "any", timeout_sec: 5 });
    assert.equal(
      waitedDir.events.some((e) => e.kind === "external_directive" && e.summary.includes("SSRF metadata")),
      true,
    );
    const inbox2 = (await runtime.handleInternalRequest("lead", "inbox", {})) as { count: number };
    assert.equal(inbox2.count, 0, "Directive already consumed via waitEvents must NOT be duplicated in passive inbox");

    // 3. 启动运行中队友并阻塞在 waitEvents(timeout=120s)，触发 externalAbortSignal 后必须瞬时唤醒（< 1s）
    const spawned = await runtime.spawnMembers([{ title: "Long probe", task: "Run slow check" }]);
    assert.equal(spawned.spawned[0].ok, true);
    const t0 = Date.now();
    setTimeout(() => abortCtrl.abort(), 40);
    const abortedWait = await runtime.waitEvents({ mode: "all", timeout_sec: 120 });
    const elapsedMs = Date.now() - t0;
    assert.equal(abortedWait.woke_by, "timeout");
    assert.ok(elapsedMs < 1500, `Expected immediate externalAbortSignal wakeup (<1500ms), got ${elapsedMs}ms`);

    // 4. 中止后新派生请求必须被原子拒绝
    const rejectedAfterAbort = await runtime.spawnMembers([{ title: "Late worker", task: "Should reject" }]);
    assert.equal(rejectedAfterAbort.spawned[0].ok, false);
  } finally {
    releaseFakeTurn?.();
    await runtime.shutdownAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("MissionRunner crash-honesty across deep & team modes: mid-prompt crash NEVER reports completed_no_findings", async () => {
  const tmp = makeTempDir("fruit-mission-crash-modes-");
  const repoDir = path.join(tmp, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, "app.js"), "export const x = 1;\n", "utf-8");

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
    process.stderr.write("simulated crash\\n");
    process.exit(19);
  }
});
`,
    { mode: 0o755 },
  );

  const proxy = new LocalLlmProxy({ upstreamBaseUrl: "http://127.0.0.1:9/v1", apiKeys: ["k-test"], hosted: false });
  await proxy.start();

  try {
    for (const orch of ["deep", "team"] as const) {
      const runDir = path.join(tmp, `run-${orch}`);
      const res = await runSecurityMission(
        {
          missionId: `crash-${orch}`,
          goal: "Audit app.js",
          domain: "web",
          targets: [],
          allowedHosts: [],
          deniedHosts: [],
          repoPath: repoDir,
          budgetSec: 90,
          maxWaves: 1,
          maxWaveWorkers: 1,
          orchestration: orch,
          profileName: "debug",
        },
        {
          proxy,
          profile: makeTestProfile({ orchestration: orch, enableCodemode: false }),
          runDir,
          runId: `crash-${orch}`,
          piBinary: crashingPi,
          strategy: {
            runDeepSession: (ctx) => runDeepOrchestrator(ctx),
            runTeamSession: (ctx) => runTeamOrchestrator(ctx),
          },
          log: () => undefined,
        },
      );

      assert.equal(res.executionState, "finished");
      assert.equal(res.terminationReason, "error", `${orch} crash must map to terminationReason=error`);
      assert.equal(res.assessmentOutcome, "error", `${orch} crash must NEVER report completed_no_findings`);
      assert.equal(res.releaseStatus, "confirmed");
      assert.ok(res.errorMessage && res.errorMessage.length > 0, `${orch} must preserve errorMessage`);
    }
  } finally {
    await proxy.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Lifecycle exitReason mapping & open-assessment prompts stay semantically clean", () => {
  assert.equal(mapExitReasonToTerminationReason("lead_error"), "error");
  assert.equal(mapExitReasonToTerminationReason("lead_park"), "strategy_stop");
  assert.equal(mapExitReasonToTerminationReason("lead_exhausted"), "strategy_stop");

  const missionTeamLeadPrompt = buildMissionTeamLeadSystemPrompt("web");
  assert.ok(missionTeamLeadPrompt.includes("record_finding"));
  assert.ok(missionTeamLeadPrompt.includes("team_fork"));
  assert.ok(!/submit_flag|tsecbench/i.test(missionTeamLeadPrompt));

  const tmp = makeTempDir("fruit-open-prompt-");
  try {
    const openCh: Challenge = {
      unique_code: "audit-open",
      name: "Open Audit",
      description: "Audit API",
      flag_count: 0,
      correct_flag_count: 0,
      is_completed: false,
    };
    const store = new ChallengeStateStore(tmp, openCh);
    for (const mode of ["team", "clean"] as const) {
      const prompt = buildTeammateInitialPrompt({
        challenge: openCh,
        challengeDir: tmp,
        store,
        preflight: { domain: "web", briefing: "Target: http://127.0.0.1:8080", downloadedFiles: [] },
        workerId: "w1",
        workerDir: store.ensureWorkerDir("w1"),
        spec: { title: "Audit auth", task: "Check auth bypass" },
        mode,
        tier: "fast",
        roster: [],
        tasks: [],
      });
      assert.ok(prompt.includes("record_finding"), `mode=${mode} open prompt must mention record_finding`);
      assert.ok(!prompt.includes("submit_flag"), `mode=${mode} open prompt must NOT mention submit_flag`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v7 kernel resilience: createAttemptBudget compensates host suspend jump and Watchdog reconciles unconfirmed containers (ADR-0009)", async () => {
  // 1. Host suspend wall-clock jump compensation
  const t0 = Date.now();
  const shifts: number[] = [];
  const budget = createAttemptBudget({
    profile: makeTestProfile({ singleFlagWebTimeoutSec: 300, totalBudgetSec: 3600, endgameGraceSec: 60 }),
    domain: "web",
    isMultiFlag: false,
    startMs: t0,
    benchmarkStartMs: t0,
    onHostSuspendCompensated: (sec) => shifts.push(sec),
  });
  const beforeDeadline = budget.getDeadlineMs();
  const beforeHardCap = budget.getHardCapMs();
  assert.equal(budget.compensateWallClockJump(t0 + 5_000), 0, "Normal 5s tick must not shift budget");
  // Simulate 185s host sleep jump -> shifts by 180_000ms (185_000 - 5_000)
  const shiftedMs = budget.compensateWallClockJump(t0 + 190_000);
  assert.ok(Math.abs(shiftedMs - 180_000) <= 50, `Expected ~180000ms shift, got ${shiftedMs}`);
  assert.equal(shifts.length, 1);
  assert.ok(Math.abs(shifts[0] - 180) <= 1);
  assert.ok(Math.abs((budget.getDeadlineMs() - beforeDeadline) - 180_000) <= 50);
  assert.ok(Math.abs((budget.getHardCapMs() - beforeHardCap) - 180_000) <= 50);

  // 2. Watchdog reconcileUnconfirmedContainers strictly closes only own unconfirmed containers not held by active leases
  const closedCodes: string[] = [];
  const fakeClient = {
    closeWithRetry: async (code: string) => {
      closedCodes.push(code);
      if (code === "ch-still-stuck") throw new Error("close_failed_network");
    },
  };
  const watchdog = new KernelWatchdog(fakeClient as unknown as ConstructorParameters<typeof KernelWatchdog>[0]);
  watchdog.unconfirmedContainers.add("ch-reclaim-me");
  watchdog.unconfirmedContainers.add("ch-still-stuck");
  watchdog.unconfirmedContainers.add("ch-active-lease");

  const activeLease = new AttemptLease({
    missionCode: "ch-active-lease",
    slotId: 1,
    runningMissions: new Set(["ch-active-lease"]),
    activeTargetIpsByMission: new Map(),
    activeWorkersByMission: new Map(),
    closeContainer: async () => undefined,
  });
  watchdog.trackLease(activeLease);

  const rec = await watchdog.reconcileUnconfirmedContainers();
  assert.deepEqual(rec.reclaimed, ["ch-reclaim-me"]);
  assert.deepEqual(rec.remaining.sort(), ["ch-active-lease", "ch-still-stuck"]);
  assert.ok(!closedCodes.includes("ch-active-lease"), "Active leased container must never be closed by reconcile");
  assert.equal(watchdog.unconfirmedContainers.has("ch-reclaim-me"), false);
  assert.equal(watchdog.unconfirmedContainers.has("ch-still-stuck"), true);
  assert.equal(watchdog.unconfirmedContainers.has("ch-active-lease"), true);
});
