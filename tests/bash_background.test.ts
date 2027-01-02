/**
 * 非破坏性前台转后台 `bash` 作业管理器与真实 Pi 1.11.0 RPC 端到端测试（ADR-0017）：
 * 1. 验证默认无武断 600s TTL 斩杀线（绑定 Worker 生命周期），同时尊重显式 `FRUIT_BASH_BG_TTL_SEC` 覆写；
 * 2. 验证快命令同步返回且不污染 `bg_jobs/` 目录，显式短探活（`timeout < 30s`）到期强杀且零残余进程；
 * 3. 验证默认/长前台超时自动无损切入后台（前段+后段字节零丢失写入 `bg_jobs/bg_1.log`），完成后单次推送纯 L0 元数据 `[BG JOB DONE]`；
 * 4. 验证显式 `background=true` 立即返回、并发上限拦截、日志大小封顶不阻塞管道、`kill <pid>` 同步清扫复合命令子进程、`killAll()` 零孤儿残留；
 * 5. REAL Pi 1.11.0 RPC E2E：验证真实 Pi 进程经 5 环扩展管道自动切后台 -> `[BG JOB DONE]` 严格落在 `</untrusted_tool_output>` 之外且零不可信 stdout 泄漏 -> `read bg_jobs/bg_1.log` 无损读取 -> `shutdown()` 零孤儿进程。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  BackgroundJobManager,
  resolveBgJobTtlSec,
  resolveDefaultFgTimeoutSec,
} from "../src/kernel/runtime/bg_jobs.js";
import { buildWorkerIsolationLaunch } from "../src/kernel/security/process_isolation.js";
import {
  buildCgroupScopedLaunch,
  formatExit137MemoryHint,
  formatMemoryLimitBanner,
  resolveBashCommandMaxRssMb,
  resolveWorkerMaxMemoryMb,
  startProcessGroupRssGuard,
  wrapCommandWithOomScoreAdj,
} from "../src/kernel/security/resource_limits.js";
import { LocalLlmProxy } from "../src/kernel/llm/llm_proxy.js";
import { PiRpcWorker } from "../src/kernel/runtime/pi_runner.js";
import { ChallengeStateStore } from "../src/kernel/state/state_store.js";
import { splitTrustedL0Footer } from "../src/pi-extensions/common.js";
import { makeTempDir } from "./helpers.js";
import { MockLlmServer } from "./mock-arena/server.js";

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 4_000, pollMs = 30): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise<void>((r) => setTimeout(r, pollMs));
  }
  return predicate();
}

test("resolveBgJobTtlSec defaults to unlimited (0, bound to worker lifecycle) and honors explicit FRUIT_BASH_BG_TTL_SEC", () => {
  assert.equal(resolveBgJobTtlSec({}), 0);
  assert.equal(resolveBgJobTtlSec({ FRUIT_BASH_BG_TTL_SEC: "0" }), 0);
  assert.equal(resolveBgJobTtlSec({ FRUIT_BASH_BG_TTL_SEC: "invalid" }), 0);
  assert.equal(resolveBgJobTtlSec({ FRUIT_BASH_BG_TTL_SEC: "10" }), 30);
  assert.equal(resolveBgJobTtlSec({ FRUIT_BASH_BG_TTL_SEC: "1800" }), 1800);

  assert.equal(resolveDefaultFgTimeoutSec({}), 45);
  assert.equal(resolveDefaultFgTimeoutSec({ FRUIT_BASH_FG_TIMEOUT_SEC: "1.5" }), 1.5);
  assert.equal(resolveDefaultFgTimeoutSec({ FRUIT_BASH_FG_TIMEOUT_SEC: "999" }), 180);
});

test("BackgroundJobManager: fast command completes synchronously without creating bg_jobs, and explicit short probe kills on timeout", async () => {
  const dir = makeTempDir("fruit-bg-fast-");
  const mgr = new BackgroundJobManager({
    workerDir: dir,
    defaultFgTimeoutSec: 5,
    shortProbeKillThresholdSec: 30,
  });
  try {
    const okRes = await mgr.runCommand({
      command: "echo FAST_OK && echo ERR_LINE >&2",
      cwd: dir,
      env: process.env,
    });
    assert.equal(okRes.kind, "completed");
    assert.equal(okRes.exitCode, 0);
    assert.match(okRes.output, /FAST_OK/);
    assert.match(okRes.output, /ERR_LINE/);
    assert.equal(fs.existsSync(path.join(dir, "bg_jobs")), false, "Fast commands must not clutter workerDir with bg_jobs/");

    const failRes = await mgr.runCommand({
      command: "echo NONZERO && exit 7",
      cwd: dir,
      env: process.env,
    });
    assert.equal(failRes.kind, "completed");
    assert.equal(failRes.exitCode, 7);
    assert.match(failRes.output, /NONZERO/);

    // Explicit short probe (timeoutSec < 30) kills on expiry
    const pidFile = path.join(dir, "short_probe.pid");
    const probeRes = await mgr.runCommand({
      command: `python3 -c 'import os,time; open(${JSON.stringify(pidFile)},"w").write(str(os.getpid())); print("PROBE_OUT", flush=True); time.sleep(20)'`,
      cwd: dir,
      env: process.env,
      timeoutSec: 0.4,
    });
    assert.equal(probeRes.kind, "timed_out_killed");
    assert.match(probeRes.output, /PROBE_OUT/);
    assert.equal(mgr.getActiveCount(), 0);
    if (fs.existsSync(pidFile)) {
      const probePid = Number(fs.readFileSync(pidFile, "utf-8").trim());
      const dead = await waitForCondition(() => !isPidAlive(probePid), 2_000);
      assert.equal(dead, true, `Short probe PID ${probePid} must be terminated on timeout`);
    }
  } finally {
    await mgr.killAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("BackgroundJobManager: default timeout auto-yields to background losslessly and emits one-shot [BG JOB DONE] notice", async () => {
  const dir = makeTempDir("fruit-bg-yield-");
  const mgr = new BackgroundJobManager({
    workerDir: dir,
    defaultFgTimeoutSec: 0.45,
    shortProbeKillThresholdSec: 30,
  });
  try {
    const res = await mgr.runCommand({
      command: `python3 -c 'import time; print("BEFORE_HANDOFF_1"); print("BEFORE_HANDOFF_2", flush=True); time.sleep(0.9); print("AFTER_HANDOFF_FINAL", flush=True)'`,
      cwd: dir,
      env: process.env,
    });
    assert.equal(res.kind, "backgrounded");
    assert.equal(res.explicit, false);
    assert.equal(res.jobId, "bg_1");
    assert.equal(res.logRelPath, "bg_jobs/bg_1.log");
    assert.ok(res.pid > 1);
    assert.match(res.tailPreview, /BEFORE_HANDOFF_1/);
    assert.match(res.tailPreview, /BEFORE_HANDOFF_2/);

    const activeLine = mgr.formatActiveSummary();
    assert.ok(activeLine && activeLine.includes("[BG JOBS] 1 running: bg_1("), `Expected active summary, got ${activeLine}`);

    const finished = await waitForCondition(() => mgr.getActiveCount() === 0, 4_000);
    assert.equal(finished, true, "Background job should complete naturally");
    assert.equal(mgr.formatActiveSummary(), null);

    const notices = mgr.drainCompletedNotices();
    assert.equal(notices.length, 1);
    assert.match(notices[0], /^\[BG JOB DONE\] bg_1 \(pid=\d+, exit=0, .+\) -> read bg_jobs\/bg_1\.log$/);
    // Strict prompt-injection invariant: notice must NEVER carry raw untrusted stdout
    assert.equal(notices[0].includes("AFTER_HANDOFF_FINAL"), false);
    // Draining is one-shot
    assert.deepEqual(mgr.drainCompletedNotices(), []);

    const fullLog = fs.readFileSync(res.logAbsPath, "utf-8");
    assert.match(fullLog, /BEFORE_HANDOFF_1/);
    assert.match(fullLog, /BEFORE_HANDOFF_2/);
    assert.match(fullLog, /AFTER_HANDOFF_FINAL/);
  } finally {
    await mgr.killAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("BackgroundJobManager: explicit background=true, concurrency cap, log cap, TTL override, and zero-orphan cleanup", async () => {
  const dir = makeTempDir("fruit-bg-limits-");
  const mgr = new BackgroundJobManager({
    workerDir: dir,
    maxConcurrentBgJobs: 2,
    maxLogBytes: 64 * 1024,
    defaultFgTimeoutSec: 0.3,
  });
  try {
    // 1. Explicit background=true returns immediately and caps runaway log at 64KB without stalling process
    const t0 = Date.now();
    const noisy = await mgr.runCommand({
      command: `python3 -c 'print("A" * 200000, flush=True)'`,
      cwd: dir,
      env: process.env,
      background: true,
    });
    assert.equal(noisy.kind, "backgrounded");
    assert.equal(noisy.explicit, true);
    assert.ok(Date.now() - t0 < 1_000, "background=true must return immediately");

    const noisyDone = await waitForCondition(() => mgr.getActiveCount() === 0, 4_000);
    assert.equal(noisyDone, true, "Runaway stdout process must exit cleanly after log cap");
    const noisyNotices = mgr.drainCompletedNotices();
    assert.equal(noisyNotices.length, 1);
    assert.match(noisyNotices[0], /exit=0/);
    assert.match(noisyNotices[0], /truncated/);
    const noisyLog = fs.readFileSync(noisy.logAbsPath, "utf-8");
    assert.match(noisyLog, /\[bg-job log truncated at size limit/);
    assert.ok(Buffer.byteLength(noisyLog, "utf-8") < 70 * 1024);

    // 3. Signal-killing shell leader of a compound background command also reaps child processes in its group
    const childPidFile = path.join(dir, "compound_child.pid");
    const compound = await mgr.runCommand({
      command: `echo COMPOUND_START; python3 -c 'import os,time; open(${JSON.stringify(childPidFile)},"w").write(str(os.getpid())); time.sleep(30)'; echo NEVER`,
      cwd: dir,
      env: process.env,
      background: true,
    });
    assert.equal(compound.kind, "backgrounded");
    const childFileReady = await waitForCondition(() => fs.existsSync(childPidFile), 2_000);
    assert.equal(childFileReady, true);
    const compoundChildPid = Number(fs.readFileSync(childPidFile, "utf-8").trim());
    assert.ok(compoundChildPid > 1 && isPidAlive(compoundChildPid));
    process.kill(compound.pid, "SIGTERM");
    const compoundDead = await waitForCondition(
      () => mgr.getActiveCount() === 0 && !isPidAlive(compound.pid) && !isPidAlive(compoundChildPid),
      3_000,
    );
    assert.equal(compoundDead, true, "Killing background job shell PID must also reap its compound child process");
    mgr.drainCompletedNotices();

    // 4. Concurrency cap (maxConcurrentBgJobs = 2): 3rd bg job is rejected cleanly & lists active PIDs
    const sleeper1 = await mgr.runCommand({
      command: `python3 -c 'import time; time.sleep(30)'`,
      cwd: dir,
      env: process.env,
      background: true,
    });
    const sleeper2 = await mgr.runCommand({
      command: `python3 -c 'import time; time.sleep(30)'`,
      cwd: dir,
      env: process.env,
      background: true,
    });
    assert.equal(sleeper1.kind, "backgrounded");
    assert.equal(sleeper2.kind, "backgrounded");
    assert.equal(mgr.getActiveCount(), 2);

    const overflow = await mgr.runCommand({
      command: `python3 -c 'import time; time.sleep(30)'`,
      cwd: dir,
      env: process.env,
      background: true,
    });
    assert.equal(overflow.kind, "bg_limit_exceeded");
    assert.equal(overflow.maxConcurrent, 2);
    assert.equal(overflow.activeJobs.length, 2);

    // 3. killAll() terminates all running jobs with zero orphans
    await mgr.killAll();
    assert.equal(mgr.getActiveCount(), 0);
    const allDead = await waitForCondition(() => !isPidAlive(sleeper1.pid) && !isPidAlive(sleeper2.pid), 2_000);
    assert.equal(allDead, true, "All background jobs must be dead after killAll()");

    // 4. Explicit bgTtlSec kills long-running job on expiry and reports KILLED (TTL)
    const ttlMgr = new BackgroundJobManager({
      workerDir: dir,
      bgTtlSec: 0.4,
    });
    try {
      const ttlJob = await ttlMgr.runCommand({
        command: `python3 -c 'import time; time.sleep(30)'`,
        cwd: dir,
        env: process.env,
        background: true,
      });
      assert.equal(ttlJob.kind, "backgrounded");
      const ttlKilled = await waitForCondition(() => ttlMgr.getActiveCount() === 0, 3_000);
      assert.equal(ttlKilled, true);
      const ttlNotices = ttlMgr.drainCompletedNotices();
      assert.equal(ttlNotices.length, 1);
      assert.match(ttlNotices[0], /^\[BG JOB KILLED \(TTL 0\.4s\)\]/);
      const ttlDead = await waitForCondition(() => !isPidAlive(ttlJob.pid), 2_000);
      assert.equal(ttlDead, true);
    } finally {
      await ttlMgr.killAll();
    }
  } finally {
    await mgr.killAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("REAL Pi 1.11.0 RPC E2E: bash auto-backgrounds, injects trusted [BG JOB DONE] outside <untrusted_tool_output>, preserves log, and reaps orphans on shutdown", async () => {
  const dir = makeTempDir("fruit-real-bg-e2e-");
  const prevFgTimeout = process.env.FRUIT_BASH_FG_TIMEOUT_SEC;

  let turn = 0;
  let bgPidFromTurn1 = 0;
  let orphanPidFromTurn4 = 0;
  let sawBackgroundedNotice = false;
  let sawBgDoneOutsideUntrustedTag = false;
  let leakedStdoutInFooter = false;
  let sawFullLogInRead = false;
  let sawActiveBgSummaryOnNonBashTool = false;
  let challengeCompleted = false;

  const mockLlm = new MockLlmServer([], {
    onRoleRequest: (_role, messages) => {
      const lastToolMsg = [...messages].reverse().find((m) => m.role === "tool");
      const lastToolText =
        typeof lastToolMsg?.content === "string"
          ? lastToolMsg.content
          : JSON.stringify(lastToolMsg?.content ?? "");

      turn += 1;

      if (turn === 1) {
        // Trigger foreground -> background auto-yield (> 0.6s fg wait)
        return {
          toolCalls: [
            {
              id: "tc_bg_1",
              name: "bash",
              arguments: {
                command: `python3 -c 'import time; print("E2E_PHASE_1", flush=True); time.sleep(1.3); print("E2E_SECRET_BG_OUTPUT", flush=True)'`,
              },
            },
          ],
        };
      }

      if (turn === 2) {
        if (lastToolText.includes("[BACKGROUNDED]") && lastToolText.includes("bg_jobs/bg_1.log")) {
          sawBackgroundedNotice = true;
        }
        const pidMatch = /- pid: (\d+)/.exec(lastToolText);
        if (pidMatch) bgPidFromTurn1 = Number(pidMatch[1]);

        // Do other work (~1.4s) with explicit 5s timeout so it completes synchronously while bg_1 finishes in background
        return {
          toolCalls: [
            {
              id: "tc_bg_2",
              name: "bash",
              arguments: {
                command: `python3 -c 'import time; time.sleep(1.4); print("OTHER_WORK_OK")'`,
                timeout: 5,
              },
            },
          ],
        };
      }

      if (turn === 3) {
        const { body, footer } = splitTrustedL0Footer(lastToolText);
        // Verify [BG JOB DONE] is strictly in the trusted L0 footer (outside </untrusted_tool_output>)
        if (
          body.includes("</untrusted_tool_output>") &&
          footer.includes("[BG JOB DONE] bg_1") &&
          footer.includes("bg_jobs/bg_1.log")
        ) {
          sawBgDoneOutsideUntrustedTag = true;
        }
        if (footer.includes("E2E_SECRET_BG_OUTPUT")) {
          leakedStdoutInFooter = true;
        }
        // Read the completed background log via native `read`
        return {
          toolCalls: [
            {
              id: "tc_bg_3",
              name: "read",
              arguments: { path: "bg_jobs/bg_1.log" },
            },
          ],
        };
      }

      if (turn === 4) {
        if (lastToolText.includes("E2E_PHASE_1") && lastToolText.includes("E2E_SECRET_BG_OUTPUT")) {
          sawFullLogInRead = true;
        }
        // Launch an explicit long-lived background job right before finishing so shutdown must reap it
        return {
          toolCalls: [
            {
              id: "tc_bg_4",
              name: "bash",
              arguments: {
                command: `python3 -c 'import time; time.sleep(60)'`,
                background: true,
              },
            },
          ],
        };
      }

      if (turn === 5) {
        const orphanMatch = /- pid: (\d+)/.exec(lastToolText);
        if (orphanMatch) orphanPidFromTurn4 = Number(orphanMatch[1]);
        // Run a non-bash tool (`ls`) while bg_2 is running to verify [BG JOBS] footer attaches to any tool result
        return {
          toolCalls: [
            {
              id: "tc_bg_5",
              name: "ls",
              arguments: { path: "." },
            },
          ],
        };
      }

      if (lastToolText.includes("[BG JOBS] 1 running: bg_2(")) {
        sawActiveBgSummaryOnNonBashTool = true;
      }
      // Simulate challenge completion while bg_2 (sleep 60) is still running so agent_before_settle releases immediately and shutdown() reaps bg_2
      challengeCompleted = true;
      return { content: "BG_E2E_ALL_DONE" };
    },
  });

  const llmUrl = await mockLlm.start();
  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: llmUrl,
    apiKeys: ["bg-e2e-test-key"],
    hosted: false,
    requireV1Auth: true,
  });
  await proxy.start();

  let worker: PiRpcWorker | null = null;
  try {
    process.env.FRUIT_BASH_FG_TIMEOUT_SEC = "0.6";
    const chDir = path.join(dir, "bg-e2e-01");
    const ch = {
      unique_code: "bg-e2e-01",
      name: "Background Bash E2E",
      description: "Verify non-destructive foreground-to-background bash in real Pi 1.11.0",
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
    };
    const store = new ChallengeStateStore(chDir, ch);
    const workerDir = store.ensureWorkerDir("w1");
    const sessionDir = path.join(workerDir, ".pi-sessions");

    worker = new PiRpcWorker({
      workerId: "w1",
      challengeCode: ch.unique_code,
      challengeDir: chDir,
      workerDir,
      roDir: store.roDir,
      artifactsDir: store.artifactsDir,
      proxyPort: proxy.getPort(),
      modelId: "deepseek-v4.1-flash",
      role: "executor",
      systemPrompt: "You are an autonomous security engineer.",
      allowedTargets: [],
      forbiddenHosts: [],
      domain: "general",
      maxNoProgressTurns: 10,
      maxTurns: 10,
      sessionDir,
      enableCodemode: false,
    });

    proxy.registerWorker({
      workerId: worker.workerId,
      workerToken: worker.workerToken,
      challengeCode: ch.unique_code,
      challengeDir: chDir,
      proxyLogPath: store.proxyLogPath,
      pass: 1,
      deadlineMs: Date.now() + 120_000,
      onFlag: async () => ({ accepted: false }),
      onAsset: async () => ({ accepted: true }),
      getTeamSync: () => [],
      getFlagStatus: () => ({ collected: challengeCompleted ? 1 : 0, total: 1, completed: challengeCompleted }),
    });

    await worker.start();
    const out = await worker.promptAndWait("Run background bash verification.", 30_000);
    assert.match(out, /BG_E2E_ALL_DONE/);
    assert.equal(sawBackgroundedNotice, true, "Turn 1 must auto-yield to background with bg_jobs/bg_1.log");
    assert.ok(bgPidFromTurn1 > 1, "Turn 1 must report real background PID");
    assert.equal(
      sawBgDoneOutsideUntrustedTag,
      true,
      "[BG JOB DONE] notice must be injected strictly outside </untrusted_tool_output> in trusted L0 footer",
    );
    assert.equal(leakedStdoutInFooter, false, "Trusted footer must NEVER leak raw untrusted stdout");
    assert.equal(sawFullLogInRead, true, "read bg_jobs/bg_1.log must contain both pre-handoff and post-handoff stdout");
    assert.equal(
      sawActiveBgSummaryOnNonBashTool,
      true,
      "Running background job summary [BG JOBS] must appear on non-bash tool results as well",
    );
    assert.ok(orphanPidFromTurn4 > 1, "Turn 4 must start explicit background job with real PID");

    await worker.shutdown();
    worker = null;

    const orphanDead = await waitForCondition(() => !isPidAlive(orphanPidFromTurn4), 3_000);
    assert.equal(orphanDead, true, `Background job PID ${orphanPidFromTurn4} must be reaped cleanly on worker shutdown`);
  } finally {
    if (worker) await worker.shutdown();
    await proxy.stop();
    await mockLlm.stop();
    if (prevFgTimeout !== undefined) process.env.FRUIT_BASH_FG_TIMEOUT_SEC = prevFgTimeout;
    else delete process.env.FRUIT_BASH_FG_TIMEOUT_SEC;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("REAL Pi 1.11.0 RPC E2E (ADR-0019): agent_before_settle reactively wakes idle-waiting worker on bg_job completion without killing it, and never blocks warmConclude", async () => {
  const dir = makeTempDir("fruit-real-bg-wakeup-");
  let turn = 0;
  let sawBgWakeupPrompt = false;
  let leakedStdoutInWakeup = false;
  let sawCompletedPayloadAfterRead = false;
  let concludeSettledImmediately = false;
  let longBgPid = 0;

  const mockLlm = new MockLlmServer([], {
    onRoleRequest: (_role, messages) => {
      const joined = messages
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
        .join("\n");
      const lastMsg = messages[messages.length - 1];
      const lastText =
        typeof lastMsg?.content === "string" ? lastMsg.content : JSON.stringify(lastMsg?.content ?? "");

      // Warm conclude prompt must NEVER be blocked by an active background job
      if (lastText.includes("STOP calling any tools.")) {
        concludeSettledImmediately = true;
        return {
          content: JSON.stringify({
            confirmed_facts: [],
            credentials: [],
            internal_hosts: [],
            dead_ends: [],
            open_leads: [],
            artifact_refs: [],
          }),
        };
      }

      turn += 1;
      if (turn === 1) {
        return {
          toolCalls: [
            {
              id: "tc_wake_1",
              name: "bash",
              arguments: {
                command: `python3 -c 'import time; time.sleep(1.1); print("REACTIVE_WAKEUP_PAYLOAD_999", flush=True)'`,
                background: true,
              },
            },
          ],
        };
      }

      if (turn === 2) {
        // Agent pauses with NO tool calls to wait for bg_1 -> agent_before_settle must keep session alive & wake on completion!
        return { content: "Waiting for bg_1 to finish before inspecting results." };
      }

      if (turn === 3) {
        if (lastText.includes("[BG JOB WAKEUP]") && lastText.includes("[BG JOB DONE] bg_1")) {
          sawBgWakeupPrompt = true;
        }
        if (lastText.includes("REACTIVE_WAKEUP_PAYLOAD_999")) {
          leakedStdoutInWakeup = true;
        }
        return {
          toolCalls: [
            {
              id: "tc_wake_2",
              name: "read",
              arguments: { path: "bg_jobs/bg_1.log" },
            },
          ],
        };
      }

      if (turn === 4) {
        if (joined.includes("REACTIVE_WAKEUP_PAYLOAD_999")) {
          sawCompletedPayloadAfterRead = true;
        }
        // Start a 60s background job so we can test that warmConclude settles immediately without waiting 60s
        return {
          toolCalls: [
            {
              id: "tc_wake_3",
              name: "bash",
              arguments: {
                command: `python3 -c 'import time; time.sleep(60)'`,
                background: true,
              },
            },
          ],
        };
      }

      const pidMatch = /- pid: (\d+)/.exec(lastText);
      if (pidMatch) longBgPid = Number(pidMatch[1]);
      return { content: "REACTIVE_WAKEUP_VERIFIED" };
    },
  });

  const llmUrl = await mockLlm.start();
  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: llmUrl,
    apiKeys: ["bg-wakeup-test-key"],
    hosted: false,
    requireV1Auth: true,
  });
  await proxy.start();

  let worker: PiRpcWorker | null = null;
  let allowExternalWake = false;
  try {
    const chDir = path.join(dir, "bg-wake-01");
    const ch = {
      unique_code: "bg-wake-01",
      name: "Background Reactive Wakeup E2E",
      description: "Verify Pi agent_before_settle wakes on bg_job completion",
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
    };
    const store = new ChallengeStateStore(chDir, ch);
    const workerDir = store.ensureWorkerDir("w1");
    const sessionDir = path.join(workerDir, ".pi-sessions");

    worker = new PiRpcWorker({
      workerId: "w1",
      challengeCode: ch.unique_code,
      challengeDir: chDir,
      workerDir,
      roDir: store.roDir,
      artifactsDir: store.artifactsDir,
      proxyPort: proxy.getPort(),
      modelId: "deepseek-v4.1-flash",
      role: "executor",
      systemPrompt: "You are an autonomous security engineer.",
      allowedTargets: [],
      forbiddenHosts: [],
      domain: "general",
      maxNoProgressTurns: 10,
      maxTurns: 10,
      sessionDir,
      enableCodemode: false,
    });

    proxy.registerWorker({
      workerId: worker.workerId,
      workerToken: worker.workerToken,
      challengeCode: ch.unique_code,
      challengeDir: chDir,
      proxyLogPath: store.proxyLogPath,
      pass: 1,
      deadlineMs: Date.now() + 120_000,
      contextResetTokens: 650_000,
      isAbortRequested: () => worker!.wasAbortRequested(),
      hasExternalWake: () => allowExternalWake,
      onFlag: async () => ({ accepted: false }),
      onAsset: async () => ({ accepted: true }),
      getTeamSync: () => [],
      getFlagStatus: () => ({ collected: 0, total: 1, completed: false }),
    });

    await worker.start();
    // After turn 4 spawns a 60s bg_2 and turn 5 says REACTIVE_WAKEUP_VERIFIED, trigger external wake so prompt settles cleanly!
    const wakeFlipTimer = setInterval(() => {
      if (turn >= 5) allowExternalWake = true;
    }, 100);
    wakeFlipTimer.unref();
    try {
      const out = await worker.promptAndWait("Run background job and wait reactively for completion.", 25_000);
      assert.match(out, /REACTIVE_WAKEUP_VERIFIED/);
    } finally {
      clearInterval(wakeFlipTimer);
    }

    assert.equal(sawBgWakeupPrompt, true, "agent_before_settle must wake worker with [BG JOB WAKEUP] when bg_1 finishes");
    assert.equal(leakedStdoutInWakeup, false, "Wakeup message must NEVER leak raw untrusted stdout");
    assert.equal(sawCompletedPayloadAfterRead, true, "Worker must read bg_jobs/bg_1.log cleanly after reactive wakeup");

    // Verify warmConclude settles immediately (< 3s) even while bg_2 (sleep 60) is still running and allowExternalWake=false!
    allowExternalWake = false;
    const tConclude = Date.now();
    const concludeOut = await worker.promptAndWait(
      "STOP calling any tools. Do NOT run commands. Output JSON.",
      8_000,
    );
    assert.ok(Date.now() - tConclude < 4_000, "warmConclude must settle immediately even while bg_2 is active");
    assert.equal(concludeSettledImmediately, true);
    assert.match(concludeOut, /confirmed_facts/);

    await worker.shutdown();
    worker = null;

    if (longBgPid > 1) {
      const dead = await waitForCondition(() => !isPidAlive(longBgPid), 3_000);
      assert.equal(dead, true, `Background job PID ${longBgPid} must be reaped cleanly on shutdown`);
    }
  } finally {
    if (worker) await worker.shutdown();
    await proxy.stop();
    await mockLlm.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("OOM Guard: adaptive memory caps, systemd cgroup v2 scope wrapping (OOMPolicy=continue), oom_score_adj wrapper, and exit 137 hints", () => {
  const fifteenGb = 15 * 1024 * 1024 * 1024;
  assert.equal(resolveWorkerMaxMemoryMb({}, fifteenGb), 4608);
  assert.equal(resolveBashCommandMaxRssMb({}, fifteenGb), 4096);
  assert.equal(resolveWorkerMaxMemoryMb({}, 64 * 1024 * 1024 * 1024), 6144);
  assert.equal(resolveWorkerMaxMemoryMb({}, 4 * 1024 * 1024 * 1024), 2048);

  assert.equal(resolveWorkerMaxMemoryMb({ FRUIT_WORKER_MAX_MEM_MB: "0" }, fifteenGb), 0);
  assert.equal(resolveBashCommandMaxRssMb({ FRUIT_WORKER_MAX_MEM_MB: "0" }, fifteenGb), 0);
  assert.equal(resolveBashCommandMaxRssMb({ FRUIT_BASH_MAX_MEM_MB: "128" }, fifteenGb), 128);
  assert.equal(resolveBashCommandMaxRssMb({ FRUIT_BASH_MAX_MEM_MB: "off" }, fifteenGb), 0);

  const scoped = buildWorkerIsolationLaunch("pi", ["--mode", "rpc"], true, { enabled: true, maxMemoryMb: 4096 });
  assert.equal(scoped.command, "systemd-run");
  assert.equal(scoped.isolated, true);
  assert.equal(scoped.cgroupIsolated, true);
  assert.ok(scoped.args.includes("MemoryMax=4096M"));
  assert.ok(scoped.args.includes("OOMPolicy=continue"));
  assert.ok(scoped.args.includes("unshare"));
  assert.ok(scoped.args.includes("pi"));

  const cg = buildCgroupScopedLaunch("node", ["app.js"], { maxMemoryMb: 2048 });
  assert.ok(cg.args.includes("MemoryMax=2048M"));
  assert.ok(cg.args.includes("MemorySwapMax=256M"));
  assert.ok(cg.args.includes("TasksMax=512"));

  assert.equal(wrapCommandWithOomScoreAdj("echo hi", "powershell.exe", 800), "echo hi");
  assert.match(formatMemoryLimitBanner(4500, 4096), /MEMORY LIMIT EXCEEDED.*4096MB.*4500MB/);
  assert.match(formatExit137MemoryHint(137, null, 4096) ?? "", /137\/SIGKILL/);
  assert.equal(formatExit137MemoryHint(1, null, 4096), null);

  let fired = "";
  const guard = startProcessGroupRssGuard({
    pid: 12345,
    maxRssMb: 100,
    intervalMs: 100,
    measureFn: () => 150 * 1024 * 1024,
    onExceeded: (obs, lim) => { fired = `${obs}/${lim}`; },
  });
  return new Promise<void>((resolve) => {
    setTimeout(() => {
      guard.stop();
      assert.equal(fired, "150/100");
      resolve();
    }, 180);
  });
});

test("OOM Guard E2E: BackgroundJobManager actively terminates a runaway foreground command exceeding physical RSS cap and emits [MEMORY LIMIT EXCEEDED]", async () => {
  const dir = makeTempDir("fruit-oom-rss-e2e-");
  const mgr = new BackgroundJobManager({
    workerDir: dir,
    defaultFgTimeoutSec: 15,
    maxCommandRssMb: 64,
    rssPollIntervalMs: 120,
  });
  try {
    const res = await mgr.runCommand({
      command: `node -e "const b = Buffer.alloc(140 * 1024 * 1024, 0x41); console.log('ALLOCATED', b.length); setTimeout(() => console.log('SHOULD_NOT_REACH'), 8000);"`,
      cwd: dir,
      env: process.env,
    });
    assert.equal(res.kind, "completed");
    if (res.kind === "completed") {
      assert.equal(res.exitCode, 137);
      assert.match(res.output, /\[MEMORY LIMIT EXCEEDED\]/);
      assert.doesNotMatch(res.output, /SHOULD_NOT_REACH/);
    }
  } finally {
    await mgr.killAll();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
