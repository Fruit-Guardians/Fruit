import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import envAndScopeGuard from "../src/pi-extensions/env-and-scope-guard.js";
import { buildPass2PeerPrompt, Pass2SwarmRuntime, resolvePass2PeerCount, MAX_PASS2_PEERS } from "../src/strategy/pass2_swarm.js";
import { SharedTaskBoard } from "../src/kernel/collab/collab_tasks.js";
import { isBlackboxFuzzCommand } from "../src/kernel/state/perspective_lock.js";
import { ChallengeStateStore } from "../src/kernel/state/state_store.js";
import type { Challenge, CriticRunResult, Pass2SwarmContext } from "../src/kernel/core/types.js";
import type { PiRpcWorker } from "../src/kernel/runtime/pi_runner.js";
import { makeTempDir } from "./helpers.js";

function makeChallenge(): Challenge {
  return {
    unique_code: "p2-swarm-test",
    name: "Pass2 Swarm Test",
    description: "Test clean Pass 2 peer swarm behavior",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
}

function makeContext(
  chDir: string,
  ch: Challenge,
  store: ChallengeStateStore,
  spawnWorker: Pass2SwarmContext["spawnWorker"],
  overrides: Partial<Pass2SwarmContext> = {},
): Pass2SwarmContext {
  return {
    challenge: ch,
    challengeDir: chDir,
    store,
    preflight: { domain: "web", briefing: "Objective environment briefing only", downloadedFiles: [] },
    slotId: 1,
    pass: 2,
    maxPeers: 2,
    pass2ForceSniper: false,
    getDeadlineMs: () => Date.now() + 300_000,
    getWorkerContextTokens: () => 0,
    spawnWorker,
    cleanupWorker: async () => undefined,
    onWorkerErrorTag: () => undefined,
    onUiPhase: () => undefined,
    log: () => undefined,
    recordEvent: () => undefined,
    ...overrides,
  };
}

function makeFakeWorker(
  wid: string,
  onPrompt: (prompt: string, turn: number) => Promise<void> | void,
): PiRpcWorker & { prompts: string[] } {
  let running = true;
  let turns = 0;
  const prompts: string[] = [];
  const worker = {
    workerId: wid,
    isRunning: () => running,
    getTurnCount: () => turns,
    getSessionFile: () => undefined,
    getLastAssistantText: () => "",
    promptAndWait: async (prompt: string) => {
      turns += 1;
      prompts.push(prompt);
      await onPrompt(prompt, turns);
      return "";
    },
    abort: async () => undefined,
    shutdown: async () => {
      running = false;
    },
  } as unknown as PiRpcWorker & { prompts: string[] };
  Object.defineProperty(worker, "prompts", { value: prompts, enumerable: true });
  return worker;
}

test("Pass2 peer count is hard-capped at 4 and always at least 1", () => {
  assert.equal(MAX_PASS2_PEERS, 4);
  assert.equal(resolvePass2PeerCount(10), 4);
  assert.equal(resolvePass2PeerCount(3), 3);
  assert.equal(resolvePass2PeerCount(0), 1);
  assert.equal(resolvePass2PeerCount(undefined), 4);
});

test("buildPass2PeerPrompt contains only the three cold lists and excludes Pass1 narrative, open leads, and worker script paths", () => {
  const chDir = makeTempDir("fruit-p2-prompt-");
  try {
    const ch = makeChallenge();
    const store = new ChallengeStateStore(chDir, ch);
    store.registerContainerEpoch(["10.0.0.5:8080"]);
    store.addGoal("Capture 1 flag for p2-swarm-test", ch.description);
    store.upsertCredential({ kind: "cookie", principal: "alice", secret: "session=abc", scope: "target_0" }, "w1");
    store.recordValidatedNode({
      type: "fact",
      title: "Narrative fact must stay out of Pass 2",
      detail: "GET /api/alpha returns a structured lease record",
      status: "confirmed",
      evidence_artifact: "ro/source.js",
      author: "test",
    });
    store.recordValidatedNode({
      type: "hypothesis",
      title: "Open lead must stay out of Pass 2 cold lists",
      detail: "Try something unverified",
      status: "open",
      confidence: "suspected",
      author: "test",
    });
    store.recordValidatedNode({
      type: "hypothesis",
      title: "Dead path old trap",
      detail: "403 on anonymous admin",
      status: "dead",
      evidence_artifact: "HTTP/1.1 403 Forbidden on /admin",
      excluded_scope: "GET /admin anonymous",
      failure_class: "access_denied",
      target_scope: "/admin",
      author: "w1",
    });
    store.recordValidatedNode({
      type: "hypothesis",
      title: "Quarantined missing fields trap",
      detail: "tried login payload without evidence",
      status: "dead",
      evidence_artifact: "",
      author: "w1",
    });
    store.upsertEndpoint({ target_alias: "target_0", method: "GET", path: "/api/untouched" });
    store.upsertEndpoint({ target_alias: "target_0", method: "GET", path: "/api/lightly" });
    store.recordAttempt({ endpoint: "/api/lightly", method: "GET", status: 200, outcome: "HTTP 200", source: "sniffer:bash" });
    const handoffSecret = "PASS1_ANCHOR_SECRET_DO_NOT_INHERIT";
    fs.mkdirSync(store.artifactsDir, { recursive: true });
    fs.writeFileSync(path.join(store.artifactsDir, "lead_handoff.md"), handoffSecret);
    const workerDir = store.ensureWorkerDir("s1-p1-w1");
    const scriptPath = path.join(workerDir, "pass1_exploit.py");
    fs.writeFileSync(scriptPath, "print('secret')");

    const prompt = buildPass2PeerPrompt({
      challenge: ch,
      store,
      preflight: { domain: "web", briefing: "Objective environment briefing", downloadedFiles: [] },
      peerId: "s1-p2-p1",
      peerIds: ["s1-p2-p1", "s1-p2-p2"],
      workerDir: store.ensureWorkerDir("s1-p2-p1"),
      roDir: store.roDir,
    });
    assert.match(prompt, /p2-swarm-test/);
    assert.match(prompt, /capture 1 flag/);
    assert.match(prompt, /## 1\. Hard Assets In Hand/);
    assert.match(prompt, /Credential \[cookie\] alice \/ session=abc/);
    assert.match(prompt, /## 2\. Untouched or Lightly Touched Surface/);
    assert.match(prompt, /Untouched endpoint \[GET\] \/api\/untouched/);
    assert.match(prompt, /Lightly touched \[GET\] \/api\/lightly · attempts=1/);
    assert.match(prompt, /## 3\. Dead Ends & Forbidden Repeats/);
    assert.match(prompt, /Dead path old trap/);
    assert.match(prompt, /Quarantined missing fields trap/);
    assert.match(prompt, /\[QUARANTINED\]/);
    assert.ok(!prompt.includes("Narrative fact must stay out of Pass 2"), "Pass 2 must not get Pass 1 confirmed-fact narrative");
    assert.ok(!prompt.includes("Open lead must stay out of Pass 2 cold lists"), "Pass 2 cold lists must not include open leads");
    assert.ok(!prompt.includes("## Confirmed Facts") && !prompt.includes("## Open Leads"), "no narrative KG sections in Pass 2 prompt");
    assert.match(prompt, /team_tasks\(action='create'/);
    assert.match(prompt, /send_message\(to='all'/);
    assert.ok(!prompt.includes(handoffSecret), "Pass 2 prompt MUST NOT include Pass 1 handoff narrative");
    assert.ok(!prompt.includes("s1-p1-w1/pass1_exploit.py"), "Pass 2 prompt MUST NOT expose Pass 1 worker script paths");
    assert.ok(!prompt.includes("Reusable Scripts"), "Pass 2 prompt MUST NOT include reusable worker script section");
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("Pass 2 cold lists aggregate attempts across epochs after container reallocation", () => {
  const chDir = makeTempDir("fruit-p2-epoch-");
  try {
    const ch = makeChallenge();
    const store = new ChallengeStateStore(chDir, ch);
    store.registerContainerEpoch(["10.0.0.5:8080"]); // epoch 1 (Pass 1)
    store.upsertEndpoint({ target_alias: "target_0", method: "GET", path: "/api/heavily" });
    store.upsertEndpoint({ target_alias: "target_0", method: "GET", path: "/api/lightly" });
    store.upsertEndpoint({ target_alias: "target_0", method: "GET", path: "/api/untouched" });
    for (let i = 0; i < 4; i++) {
      store.recordAttempt({ endpoint: "/api/heavily", method: "GET", status: 403, outcome: "HTTP 403", source: "sniffer:bash" });
    }
    store.recordAttempt({ endpoint: "/api/lightly", method: "GET", status: 200, outcome: "HTTP 200", source: "sniffer:bash" });
    // Pass 2 重新分配容器 → instance_epoch 递增为 2，Pass 1 尝试仍记为 epoch 1
    store.registerContainerEpoch(["10.0.0.6:8080"]);
    assert.equal(store.getAssets().instance_epoch, 2);

    const prompt = buildPass2PeerPrompt({
      challenge: ch,
      store,
      preflight: { domain: "web", briefing: "Objective environment briefing", downloadedFiles: [] },
      peerId: "s1-p2-p1",
      peerIds: ["s1-p2-p1", "s1-p2-p2"],
      workerDir: store.ensureWorkerDir("s1-p2-p1"),
      roDir: store.roDir,
    });
    assert.match(prompt, /epoch=2/);
    assert.match(prompt, /Coverage: 5 logged attempts/, "Pass 2 cold lists must count Pass 1 attempts across epochs");
    assert.ok(!/Untouched endpoint \[GET\] \/api\/heavily/.test(prompt), "heavily probed Pass 1 endpoint must not reappear as untouched");
    assert.ok(!/Lightly touched \[GET\] \/api\/heavily/.test(prompt), "heavily probed Pass 1 endpoint must not be listed as lightly touched");
    assert.match(prompt, /Untouched endpoint \[GET\] \/api\/untouched/);
    assert.match(prompt, /Lightly touched \[GET\] \/api\/lightly · attempts=1/);
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("Pass2SwarmRuntime launches clean peers, shares peer messages/tasks, avoids duplicates, and stops on objective flag", async () => {
  const chDir = makeTempDir("fruit-p2-swarm-");
  try {
    const ch = makeChallenge();
    const store = new ChallengeStateStore(chDir, ch);
    const workers = new Map<string, PiRpcWorker & { prompts: string[] }>();
    let p1TaskCreate: Record<string, unknown> | undefined;
    let p2TaskList: Record<string, unknown> | undefined;
    const spawnWorker: Pass2SwarmContext["spawnWorker"] = async (wid, opts) => {
      const fake = makeFakeWorker(wid, async (prompt, turn) => {
        if (wid.endsWith("-p1") && opts?.onCollab && opts.onToolActivity) {
          opts.onToolActivity("bash", "claim plan");
          p1TaskCreate = await opts.onCollab("tasks", {
            action: "create",
            title: "Test /api/alpha leased endpoint",
            description: "Check lease reuse behavior",
          });
          await opts.onCollab("message", {
            to: "s1-p2-p2",
            kind: "finding",
            content: "CLAIM_SHARE: I am testing GET /api/alpha lease behavior; do not duplicate.",
          });
        } else if (wid.endsWith("-p2") && opts?.onCollab) {
          if (turn >= 2) {
            p2TaskList = await opts.onCollab("tasks", { action: "list" });
            store.recordFlag("FLAG{peer_swarm_ok}", "accepted", "test", wid);
          }
        }
        void prompt;
      });
      workers.set(wid, fake);
      assert.equal(opts?.collabRole, "peer");
      assert.equal(opts?.collabMode, "team");
      assert.equal(opts?.isolatePeerWorkers, true);
      return fake;
    };

    const ctx = makeContext(chDir, ch, store, spawnWorker, { maxPeers: 2 });
    const res = await new Pass2SwarmRuntime(ctx).run();
    assert.equal(res.exitReason, "solved");
    assert.equal(res.peers, 2);
    assert.ok(res.messages >= 1, "peer message must be counted");
    assert.equal(workers.size, 2);
    assert.equal(p1TaskCreate?.ok, true, "peer create task must succeed");
    assert.equal(p2TaskList?.ok, true, "peer list tasks must succeed");
    const tasks = (p2TaskList?.tasks ?? []) as Array<{ title?: string }>;
    assert.ok(tasks.some((t) => t.title === "Test /api/alpha leased endpoint"), "other peer must see the shared claim task");
    const p2Prompts = workers.get("s1-p2-p2")?.prompts ?? [];
    assert.ok(p2Prompts.some((p) => p.includes("CLAIM_SHARE")), "peer 2 must receive peer 1 message in its inbox");
    assert.ok(p2Prompts.some((p) => p.includes("Before starting a substantial direction")), "initial prompt carries collaboration contract");
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("Pass2SwarmRuntime assigns exactly one peer to the heterogeneous model and keeps other peers on default", async () => {
  const chDir = makeTempDir("fruit-p2-hetero-");
  try {
    const ch = makeChallenge();
    const store = new ChallengeStateStore(chDir, ch);
    store.registerContainerEpoch(["10.0.0.5:8080"]);
    for (let i = 0; i < 6; i++) {
      store.recordAttempt({
        endpoint: `/api/fuzz-${i}`,
        method: "GET",
        vuln_class: "sqli",
        status: 403,
        outcome: "HTTP 403",
        source: "sniffer:bash",
      });
    }
    const modelsByPeer = new Map<string, string | undefined>();
    const promptsByPeer = new Map<string, string[]>();
    const spawnWorker: Pass2SwarmContext["spawnWorker"] = async (wid, opts) => {
      modelsByPeer.set(wid, opts?.modelId);
      const fake = makeFakeWorker(wid, async (prompt, turn) => {
        const arr = promptsByPeer.get(wid) ?? [];
        arr.push(prompt);
        promptsByPeer.set(wid, arr);
        if (turn >= 1) store.recordFlag("FLAG{hetero_ok}", "accepted", "test", wid);
      });
      return fake;
    };
    const ctx = makeContext(chDir, ch, store, spawnWorker, {
      maxPeers: 2,
      pass2HeterogeneousModel: "minimax-m4",
    });
    const res = await new Pass2SwarmRuntime(ctx).run();
    assert.equal(res.exitReason, "solved");
    assert.equal(modelsByPeer.get("s1-p2-p1"), "minimax-m4", "exactly one peer must route to heterogeneous model");
    assert.equal(modelsByPeer.get("s1-p2-p2"), undefined, "other peers keep default model route");
    assert.match(promptsByPeer.get("s1-p2-p1")?.[0] ?? "", /minimax-m4 \(heterogeneous peer model family\)/);
    assert.ok(!(promptsByPeer.get("s1-p2-p2")?.[0] ?? "").includes("minimax-m4"), "only the assigned peer should be told the hetero model");
    assert.ok(!(promptsByPeer.get("s1-p2-p1")?.[0] ?? "").includes("L0 Perspective Lock"), "hetero model present must not trigger single-model lock");
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("Pass2SwarmRuntime falls back to L0 perspective lock on single-model when Pass 1 was black-box probing", async () => {
  const chDir = makeTempDir("fruit-p2-lock-");
  try {
    const ch = makeChallenge();
    const store = new ChallengeStateStore(chDir, ch);
    store.registerContainerEpoch(["10.0.0.5:8080"]);
    for (let i = 0; i < 6; i++) {
      store.recordAttempt({
        endpoint: `/api/probe-${i}`,
        method: "GET",
        vuln_class: i < 4 ? "sqli" : undefined,
        status: 403,
        outcome: "HTTP 403",
        source: "sniffer:bash",
      });
    }
    // 模拟 Pass 2 重新分配容器：epoch 递增后视角锁仍必须看到 Pass 1 的尝试
    store.registerContainerEpoch(["10.0.0.6:8080"]);
    assert.equal(store.getAssets().instance_epoch, 2);
    let lockTaskId: string | undefined;
    let lockInjected = false;
    const spawnWorker: Pass2SwarmContext["spawnWorker"] = async (wid, opts) => {
      lockTaskId = opts?.perspectiveLockTaskId ?? lockTaskId;
      const fake = makeFakeWorker(wid, async (prompt, turn) => {
        if (prompt.includes("L0 Perspective Lock") && prompt.includes("Business-logic flow")) lockInjected = true;
        if (turn === 1 && opts?.onCollab && opts.perspectiveLockTaskId && wid.endsWith("-p1")) {
          await opts.onCollab("tasks", { action: "claim" });
          await opts.onCollab("tasks", {
            action: "update",
            task_id: opts.perspectiveLockTaskId,
            status: "done",
            result_summary: "Mapped login state transitions and PHP session logic from ro/ source.",
            evidence_paths: ["ro/app.php"],
          });
          store.recordFlag("FLAG{lock_ok}", "accepted", "test", wid);
        }
      });
      return fake;
    };
    const ctx = makeContext(chDir, ch, store, spawnWorker, { maxPeers: 2 });
    const res = await new Pass2SwarmRuntime(ctx).run();
    assert.equal(res.exitReason, "solved");
    assert.ok(lockTaskId, "both peers must receive L0 perspective lock task id");
    assert.equal(lockInjected, true, "peer prompt must contain L0 perspective lock first-task requirement");
    assert.equal(isBlackboxFuzzCommand("ffuf -u http://10.0.0.5:8080/FUZZ -w list"), true);
    assert.equal(isBlackboxFuzzCommand("curl -s http://10.0.0.5:8080/login -d 'username=a'"), false);
    const taskBoard = new SharedTaskBoard(store);
    const lockTask = taskBoard.getTask(lockTaskId!);
    assert.equal(lockTask?.status, "done");
    assert.ok(lockTask?.title?.includes("L0 PERSPECTIVE LOCK"));
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("env-and-scope-guard hard-blocks black-box tools until the L0 perspective lock task is done", async () => {
  const chDir = makeTempDir("fruit-p2-lock-guard-");
  let server: http.Server | undefined;
  const prevCfgEnv = process.env.FRUIT_WORKER_CONFIG;
  try {
    let done = false;
    server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/internal/collab/tasks") {
        res.end(JSON.stringify({ ok: true, tasks: [{ id: "t-lock", status: done ? "done" : "open" }] }));
      } else {
        res.end(JSON.stringify({ ok: true }));
      }
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    const wDir = path.join(chDir, "workers", "s1-p2-p1");
    fs.mkdirSync(wDir, { recursive: true });
    const cfgPath = path.join(chDir, ".control", "p2-lock-guard.json");
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        workerId: "s1-p2-p1",
        workerToken: "tok-p2-lock",
        proxyPort: port,
        challengeCode: "p2-swarm-test",
        challengeDir: chDir,
        runDir: chDir,
        workerDir: wDir,
        roDir: path.join(chDir, "ro"),
        artifactsDir: path.join(chDir, "artifacts"),
        allowedTargets: ["10.0.0.5:8080"],
        forbiddenHosts: [],
        domain: "web",
        maxNoProgressTurns: 10,
        collabRole: "peer",
        collabMode: "team",
        perspectiveLockTaskId: "t-lock",
      }),
    );
    process.env.FRUIT_WORKER_CONFIG = cfgPath;

    const handlers: Array<(ev: Record<string, unknown>) => unknown> = [];
    envAndScopeGuard({
      on: (ev: string, fn: (e: Record<string, unknown>) => unknown) => {
        if (ev === "tool_call") handlers.push(fn);
      },
      registerTool: () => undefined,
    } as never);
    const runHandlers = async (command: string): Promise<{ block?: boolean; reason?: string } | undefined> => {
      let blocked: { block?: boolean; reason?: string } | undefined;
      for (const h of handlers) {
        const res = (await h({ toolName: "bash", input: { command } })) as
          | { block?: boolean; reason?: string }
          | undefined;
        if (res?.block) blocked = res;
      }
      return blocked;
    };

    const blocked = await runHandlers("ffuf -u http://10.0.0.5:8080/FUZZ -w /opt/wordlists/common.txt");
    assert.equal(blocked?.block, true, "ffuf must be hard-blocked while L0 lock task is open");
    assert.match(blocked?.reason ?? "", /Perspective Lock BLOCKED/);
    assert.equal(await runHandlers("grep -R auth ro/"), undefined, "non-blackbox source analysis stays allowed");
    assert.equal(
      await runHandlers("curl -s http://10.0.0.5:8080/login -d 'username=a'"),
      undefined,
      "plain business-logic request stays allowed",
    );

    done = true;
    assert.equal(await runHandlers("ffuf -u http://10.0.0.5:8080/FUZZ -w /opt/wordlists/common.txt"), undefined);
  } finally {
    if (prevCfgEnv === undefined) delete process.env.FRUIT_WORKER_CONFIG;
    else process.env.FRUIT_WORKER_CONFIG = prevCfgEnv;
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("Pass2SwarmRuntime runs a blank Sparse Critic once per stagnant peer and delivers advisory into its session", async () => {
  const chDir = makeTempDir("fruit-p2-critic-");
  try {
    const ch = makeChallenge();
    const store = new ChallengeStateStore(chDir, ch);
    let criticCalls = 0;
    let criticTriggerInput = "";
    let criticResolve: ((r: CriticRunResult) => void) | undefined;
    let secondPromptHasAdvisory = false;
    const spawnWorker: Pass2SwarmContext["spawnWorker"] = async (wid, opts) => {
      return makeFakeWorker(wid, async (prompt, turn) => {
        if (turn === 1 && opts?.onToolActivity) {
          for (let i = 0; i < 2; i++) opts.onToolActivity("bash", "repeated low-signal probe");
          // Deterministically release the in-flight Critic promise (no wall-clock sleep).
          await Promise.resolve();
          criticResolve?.({
            ok: true,
            briefMarkdown: "CRITIC_ADVICE_UNIQUE_TOKEN: question your assumption and test the orthogonal angle.",
            durationMs: 5,
            filesInspected: [],
          });
          await Promise.resolve();
          await Promise.resolve();
        } else if (turn >= 2) {
          if (prompt.includes("CRITIC_ADVICE_UNIQUE_TOKEN")) secondPromptHasAdvisory = true;
          for (let i = 0; i < 4; i++) opts?.onToolActivity?.("bash", "stalled again");
          store.recordFlag("FLAG{critic_done}", "accepted", "test", wid);
        }
        void prompt;
        void turn;
      });
    };
    const ctx = makeContext(chDir, ch, store, spawnWorker, {
      maxPeers: 1,
      criticStagnationTurns: 2,
      criticStagnationMinElapsedMs: 0,
      criticStagnationMinRemainingMs: 0,
      runSparseCritic: async (input): Promise<CriticRunResult> => {
        criticCalls += 1;
        criticTriggerInput = input.trigger;
        return await new Promise<CriticRunResult>((resolve) => {
          criticResolve = resolve;
        });
      },
    });
    const res = await new Pass2SwarmRuntime(ctx).run();
    assert.equal(res.exitReason, "solved");
    assert.equal(criticCalls, 1, "sparse critic must fire at most once per peer");
    assert.equal(criticTriggerInput, "stagnation");
    assert.equal(secondPromptHasAdvisory, true, "blank critic advice must be delivered to the peer session");
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});