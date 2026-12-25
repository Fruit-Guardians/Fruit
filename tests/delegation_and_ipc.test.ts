import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import { createWorkerIpcCallbacks, DualTrackTaskQueue } from "../src/kernel/challenge_ipc.js";
import { readSafeFocusAttachments } from "../src/kernel/delegation.js";
import { LocalLlmProxy } from "../src/kernel/llm_proxy.js";
import type { PiRpcWorker } from "../src/kernel/pi_runner.js";
import { DualTrackScheduler } from "../src/kernel/scheduler.js";
import { ChallengeStateStore } from "../src/kernel/state_store.js";
import { TSecClient } from "../src/kernel/tsec_client.js";
import { KernelWatchdog } from "../src/kernel/watchdog.js";
import { makeTempDir, makeTestProfile } from "./helpers.js";
import { MockLlmServer, MockTSecServer } from "./mock-arena/server.js";

test("readSafeFocusAttachments blocks symlink and path traversal escapes while reading in-scope text and PNG files", () => {
  const outerDir = makeTempDir("fruit-outer-secret-");
  const challengeDir = makeTempDir("fruit-focus-ch-");
  try {
    const outsideSecret = path.join(outerDir, "host_secret.txt");
    fs.writeFileSync(outsideSecret, "TOP_SECRET_OUTSIDE_WORKSPACE");

    const roDir = path.join(challengeDir, "ro");
    fs.mkdirSync(roDir, { recursive: true });
    fs.writeFileSync(path.join(roDir, "app.py"), "print('safe in-scope source')\n");
    fs.writeFileSync(
      path.join(roDir, "captcha.png"),
      Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"),
    );
    fs.symlinkSync(outsideSecret, path.join(roDir, "escape_link.txt"));

    const res = readSafeFocusAttachments(challengeDir, [
      "ro/app.py",
      "ro/captcha.png",
      "ro/escape_link.txt",
      `../${path.basename(outerDir)}/host_secret.txt`,
      outsideSecret,
    ]);

    assert.match(res.textBlock, /safe in-scope source/);
    assert.equal(res.textBlock.includes("TOP_SECRET_OUTSIDE_WORKSPACE"), false, "Symlink & traversal escapes MUST be blocked");
    assert.equal(res.images.length, 1);
    assert.equal(res.images[0].relPath, path.join("ro", "captcha.png"));
    assert.match(res.images[0].dataUri, /^data:image\/png;base64,/);
  } finally {
    fs.rmSync(challengeDir, { recursive: true, force: true });
    fs.rmSync(outerDir, { recursive: true, force: true });
  }
});

test("createWorkerIpcCallbacks deduplicates concurrent in-flight flag submissions for the same flag", async () => {
  const dir = makeTempDir("fruit-ipc-race-");
  let submitCount = 0;
  const slowSubmitServer = http.createServer((req, res) => {
    req.resume();
    submitCount++;
    setTimeout(() => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ correct: true, message: "accepted" }));
    }, 60);
  });
  await new Promise<void>((r) => slowSubmitServer.listen(0, "127.0.0.1", () => r()));
  const port = (slowSubmitServer.address() as AddressInfo).port;

  try {
    const ch = {
      unique_code: "race-01",
      name: "Race",
      description: "Test concurrent flag submission",
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
    };
    const store = new ChallengeStateStore(dir, ch);
    const client = new TSecClient({ baseUrl: `http://127.0.0.1:${port}`, token: "tok", hosted: false });
    const submittingFlags = new Set<string>();
    let abortAllCalled = 0;

    const { onFlag } = createWorkerIpcCallbacks({
      worker: { abort: async () => undefined } as unknown as PiRpcWorker,
      workerId: "w1",
      challenge: ch,
      effectiveDomain: "web",
      isMultiFlag: false,
      store,
      client,
      proxyPort: 9999,
      siblingTargetIps: () => [],
      submittingFlags,
      doomReasons: new Set(),
      log: () => undefined,
      onFlagsUpdated: () => undefined,
      onMilestoneResetStall: () => undefined,
      extendMultiFlagDeadline: () => undefined,
      grantSingleFlagMilestoneBonus: () => undefined,
      abortAllChallengeWorkers: () => {
        abortAllCalled++;
      },
    });

    // Fire two simultaneous submissions of the exact same flag
    const [r1, r2] = await Promise.all([
      onFlag("flag{concurrent_dedup_ok}", "sniffer:1"),
      onFlag("flag{concurrent_dedup_ok}", "sniffer:2"),
    ]);

    assert.equal(submitCount, 1, "Concurrent duplicate flag MUST only invoke platform /submit once");
    assert.equal(r1.accepted, true);
    assert.equal(r2.duplicate, true);
    assert.equal(abortAllCalled, 1);
  } finally {
    await new Promise<void>((r) => slowSubmitServer.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Native delegate Single E2E: advisor routes to planner upstream & Depth=1 scout propagates flag", async () => {
  const dir = makeTempDir("fruit-delegate-single-");
  const mockTsec = new MockTSecServer("del-token");
  const tsecUrl = await mockTsec.start();

  let advisorCalled = false;
  let scoutCalled = false;

  const plannerLlm = new MockLlmServer([], {
    onRoleRequest: () => {
      advisorCalled = true;
      return {
        content: "Advisor diagnosis: check ../ro/config.txt and run scout.",
        promptTokens: 300,
        cachedTokens: 0,
        completionTokens: 20,
      };
    },
  });

  const mainLlm = new MockLlmServer([], {
    onRoleRequest: (_role, messages) => {
      const lastMsg = messages.at(-1);
      const lastText = typeof lastMsg?.content === "string" ? lastMsg.content : JSON.stringify(lastMsg?.content ?? "");

      if (lastText.includes("Subagent Role: scout")) {
        if (!scoutCalled) {
          scoutCalled = true;
          const subTools = mainLlm.receivedToolNames.at(-1) ?? [];
          assert.equal(subTools.includes("delegate"), false, "Depth=1 subagent MUST NOT have delegate tool");
          return {
            toolCalls: [
              { id: "sub_bash_1", name: "bash", arguments: { command: `echo "SCOUT_FOUND flag{e2e_plain_ok_42}"` } },
            ],
            promptTokens: 600,
            cachedTokens: 0,
            completionTokens: 25,
          };
        }
        return { content: "Scout summary: found flag.", promptTokens: 700, cachedTokens: 400, completionTokens: 15 };
      }

      if (lastText.includes("Begin investigation")) {
        return {
          toolCalls: [{ id: "del_adv_1", name: "delegate", arguments: { role: "advisor", task: "Where should I look first?" } }],
          promptTokens: 900,
          cachedTokens: 0,
          completionTokens: 25,
        };
      }

      if (lastText.includes("Advisor diagnosis")) {
        return {
          toolCalls: [{ id: "del_scout_1", name: "delegate", arguments: { role: "scout", task: "Sweep workspace", max_turns: 4 } }],
          promptTokens: 1100,
          cachedTokens: 800,
          completionTokens: 25,
        };
      }

      return { content: "Parent done.", promptTokens: 1200, cachedTokens: 900, completionTokens: 10 };
    },
  });

  const mainUrl = await mainLlm.start();
  const plannerUrl = await plannerLlm.start();
  const client = new TSecClient({ baseUrl: tsecUrl, token: "del-token", hosted: false, closeBackoffMs: [10] });
  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: mainUrl,
    apiKeys: ["main-key"],
    plannerBaseUrl: plannerUrl,
    plannerApiKey: "planner-key",
    advisorModel: "strong-advisor",
    hosted: false,
  });
  await proxy.start();
  const watchdog = new KernelWatchdog(client);

  try {
    const scheduler = new DualTrackScheduler({
      client,
      proxy,
      watchdog,
      profile: makeTestProfile({ plannerModel: "strong-advisor" }),
      runsDir: dir,
      onlyCodes: ["web-01"],
      strategy: {
        preflight: async (_ch, started) => ({
          domain: "web",
          briefing: `Targets: ${started.container_addr.join(",")}`,
          downloadedFiles: [],
        }),
        warmConclude: async () => null,
      },
    });

    const summaries = await scheduler.runAll();
    assert.equal(summaries.length, 1);
    assert.equal(advisorCalled, true);
    assert.equal(scoutCalled, true);
    assert.equal(summaries[0].accepted_flags, 1);
  } finally {
    await proxy.stop();
    await mainLlm.stop();
    await plannerLlm.stop();
    await mockTsec.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Native delegate Parallel & Chain E2E: concurrent fan-out and {previous} substitution", async () => {
  const dir = makeTempDir("fruit-delegate-batch-");
  const mockTsec = new MockTSecServer("batch-del-token");
  const tsecUrl = await mockTsec.start();

  let parallelScoutA = false;
  let parallelScoutB = false;
  let chainAdvisorSawPrevious = false;

  const plannerLlm = new MockLlmServer([], {
    onRoleRequest: (_role, messages) => {
      const lastMsg = messages.at(-1);
      const lastText = typeof lastMsg?.content === "string" ? lastMsg.content : JSON.stringify(lastMsg?.content ?? "");
      if (lastText.includes("SCOUT_CHAIN_FINDING_JWT_NONE")) {
        chainAdvisorSawPrevious = true;
        return { content: "Advisor chain step 2: exploit alg:none confirmed.", promptTokens: 250, cachedTokens: 0, completionTokens: 15 };
      }
      return { content: "Advisor default.", promptTokens: 200, cachedTokens: 0, completionTokens: 10 };
    },
  });

  const mainLlm = new MockLlmServer([], {
    onRoleRequest: (_role, messages) => {
      const lastMsg = messages.at(-1);
      const lastText = typeof lastMsg?.content === "string" ? lastMsg.content : JSON.stringify(lastMsg?.content ?? "");

      if (lastText.includes("Task: Chain step 1 scout")) {
        return { content: "SCOUT_CHAIN_FINDING_JWT_NONE", promptTokens: 300, cachedTokens: 0, completionTokens: 15 };
      }
      if (lastText.includes("Task: Parallel probe A")) {
        parallelScoutA = true;
        return { content: "Probe A clean.", promptTokens: 300, cachedTokens: 0, completionTokens: 10 };
      }
      if (lastText.includes("Task: Parallel probe B")) {
        if (!parallelScoutB) {
          parallelScoutB = true;
          return {
            toolCalls: [{ id: "par_b_bash", name: "bash", arguments: { command: `echo "PARALLEL_B_HIT flag{e2e_plain_ok_42}"` } }],
            promptTokens: 350,
            cachedTokens: 0,
            completionTokens: 20,
          };
        }
        return { content: "Probe B captured flag.", promptTokens: 400, cachedTokens: 200, completionTokens: 10 };
      }

      if (lastText.includes("Begin investigation")) {
        return {
          toolCalls: [
            {
              id: "del_chain_1",
              name: "delegate",
              arguments: {
                chain: [
                  { role: "scout", task: "Chain step 1 scout", max_turns: 2 },
                  { role: "advisor", task: "Analyze step 1 finding: {previous}" },
                ],
              },
            },
          ],
          promptTokens: 600,
          cachedTokens: 0,
          completionTokens: 30,
        };
      }

      if (lastText.includes("Advisor chain step 2")) {
        return {
          toolCalls: [
            {
              id: "del_par_1",
              name: "delegate",
              arguments: {
                tasks: [
                  { role: "scout", task: "Parallel probe A", max_turns: 2 },
                  { role: "scout", task: "Parallel probe B", max_turns: 3 },
                ],
              },
            },
          ],
          promptTokens: 800,
          cachedTokens: 500,
          completionTokens: 30,
        };
      }

      return { content: "Parent finished.", promptTokens: 900, cachedTokens: 700, completionTokens: 10 };
    },
  });

  const mainUrl = await mainLlm.start();
  const plannerUrl = await plannerLlm.start();
  const client = new TSecClient({ baseUrl: tsecUrl, token: "batch-del-token", hosted: false, closeBackoffMs: [10] });
  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: mainUrl,
    apiKeys: ["main-key"],
    plannerBaseUrl: plannerUrl,
    plannerApiKey: "planner-key",
    advisorModel: "strong-advisor",
    hosted: false,
  });
  await proxy.start();
  const watchdog = new KernelWatchdog(client);

  try {
    const scheduler = new DualTrackScheduler({
      client,
      proxy,
      watchdog,
      profile: makeTestProfile({ model: "fast-worker", plannerModel: "strong-advisor" }),
      runsDir: dir,
      onlyCodes: ["web-01"],
      strategy: {
        preflight: async (_ch, started) => ({
          domain: "web",
          briefing: `Targets: ${started.container_addr.join(",")}`,
          downloadedFiles: [],
        }),
        warmConclude: async () => null,
      },
    });

    const summaries = await scheduler.runAll();
    assert.equal(summaries.length, 1);
    assert.equal(chainAdvisorSawPrevious, true);
    assert.equal(parallelScoutA, true);
    assert.equal(parallelScoutB, true);
    assert.equal(summaries[0].accepted_flags, 1);
  } finally {
    await proxy.stop();
    await mainLlm.stop();
    await plannerLlm.stop();
    await mockTsec.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Multimodal Advisor sends image_url with text-only fallback and null warmConclude triggers fallbackConclude", async () => {
  const dir = makeTempDir("fruit-multimodal-adv-");
  const mockTsec = new MockTSecServer("mm-token");
  const tsecUrl = await mockTsec.start();

  let sawImageUrlPart = false;
  let sawTextFallbackRetry = false;
  let fallbackConcludeCalls = 0;

  const plannerSrv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
      messages?: Array<{ role: string; content: unknown }>;
    };
    const userMsg = body.messages?.find((m) => m.role === "user");
    if (Array.isArray(userMsg?.content)) {
      const hasImg = (userMsg.content as Array<Record<string, unknown>>).some((p) => p.type === "image_url");
      if (hasImg) {
        sawImageUrlPart = true;
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "model does not support image_url" }));
        return;
      }
    } else if (typeof userMsg?.content === "string" && userMsg.content.includes("advisor model is text-only")) {
      sawTextFallbackRetry = true;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id: "cmpl-adv",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "Advisor text fallback OK." }, finish_reason: "stop" }],
        usage: { prompt_tokens: 200, completion_tokens: 15, total_tokens: 215 },
      }),
    );
  });
  await new Promise<void>((r) => plannerSrv.listen(0, "127.0.0.1", () => r()));
  const plannerUrl = `http://127.0.0.1:${(plannerSrv.address() as AddressInfo).port}`;

  const mainLlm = new MockLlmServer([], {
    onRoleRequest: (_role, messages) => {
      const lastMsg = messages.at(-1);
      const lastText = typeof lastMsg?.content === "string" ? lastMsg.content : JSON.stringify(lastMsg?.content ?? "");
      if (lastText.includes("Begin investigation")) {
        return {
          toolCalls: [
            { id: "adv_img_1", name: "delegate", arguments: { role: "advisor", task: "Read captcha", focus_paths: ["ro/captcha.png"] } },
          ],
          promptTokens: 500,
          cachedTokens: 0,
          completionTokens: 20,
        };
      }
      return { content: "Done without flag.", promptTokens: 600, cachedTokens: 400, completionTokens: 10 };
    },
  });
  const mainUrl = await mainLlm.start();
  const client = new TSecClient({ baseUrl: tsecUrl, token: "mm-token", hosted: false, closeBackoffMs: [10] });
  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: mainUrl,
    apiKeys: ["main-key"],
    plannerBaseUrl: plannerUrl,
    plannerApiKey: "planner-key",
    advisorModel: "vision-advisor",
    hosted: false,
  });
  await proxy.start();
  const watchdog = new KernelWatchdog(client);

  try {
    const scheduler = new DualTrackScheduler({
      client,
      proxy,
      watchdog,
      profile: makeTestProfile({ model: "fast-worker", plannerModel: "vision-advisor" }),
      runsDir: dir,
      strategy: {
        preflight: async (_ch, started, store) => {
          fs.writeFileSync(
            path.join(store.roDir, "captcha.png"),
            Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"),
          );
          return { domain: "web", briefing: `Targets: ${started.container_addr.join(",")}`, downloadedFiles: [] };
        },
        warmConclude: async () => null,
        fallbackConclude: async () => {
          fallbackConcludeCalls += 1;
          return null;
        },
        reason: async () => ({ action: "done", intents: [], rationale: "Stop" }),
      },
    });

    const list = await client.listChallenges();
    const web = list.find((c) => c.unique_code === "web-01")!;
    await scheduler.runChallenge({ challenge: web, pass: 1 }, 1, false);

    assert.equal(sawImageUrlPart, true);
    assert.equal(sawTextFallbackRetry, true);
    assert.equal(fallbackConcludeCalls, 1);
  } finally {
    await proxy.stop();
    await mainLlm.stop();
    await new Promise<void>((r) => plannerSrv.close(() => r()));
    await mockTsec.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DualTrackTaskQueue balances single-flag fast lanes with immediate multi-flag execution without starvation", () => {
  const mk = (code: string, flags: number) => ({
    unique_code: code,
    name: code,
    description: "",
    flag_count: flags,
    correct_flag_count: 0,
    is_completed: false,
  });

  // 3 slots with 4 single-flag + 2 multi-flag: Slot 1 & 2 grab single-flag, Slot 3 immediately starts multi-flag
  const q3 = new DualTrackTaskQueue(
    [mk("s1", 1), mk("s2", 1), mk("s3", 1), mk("s4", 1), mk("m1", 4), mk("m2", 6)],
    3,
  );
  const t1 = q3.dequeue(0, 0);
  const t2 = q3.dequeue(1, 0);
  const t3 = q3.dequeue(2, 0);
  assert.equal(t1?.challenge.unique_code, "s1");
  assert.equal(t2?.challenge.unique_code, "s2");
  assert.equal(t3?.challenge.unique_code, "m1", "3rd concurrent slot MUST pick multi-flag immediately");

  // While m1 is active (activeMulti=1 hits multiSlotCap=1), freed single slot keeps draining single-flag
  const t4 = q3.dequeue(1, 1);
  assert.equal(t4?.challenge.unique_code, "s3");

  // When m1 finishes (activeMulti=0, activeSingle=2), freed slot immediately picks m2
  const t5 = q3.dequeue(2, 0);
  assert.equal(t5?.challenge.unique_code, "m2");

  // Retry requeue routes back to the proper queue
  q3.requeueFront({ challenge: mk("m2", 6), pass: 1, retries: 1 });
  assert.equal(q3.dequeue(2, 0)?.challenge.unique_code, "m2");

  // Single-slot mode drains single-flag before multi-flag
  const q1 = new DualTrackTaskQueue([mk("s1", 1), mk("m1", 4)], 1);
  assert.equal(q1.dequeue(0, 0)?.challenge.unique_code, "s1");
  assert.equal(q1.dequeue(0, 0)?.challenge.unique_code, "m1");
});

test("IPC internal_host callback rejects unverified passive sniffer IPs while blacklisting default route gateways and accepting verified hosts", async () => {
  const dir = makeTempDir("fruit-ipc-host-gate-");
  try {
    const ch = {
      unique_code: "b-ipc",
      name: "Intranet IPC Gate",
      description: "Multi-stage intranet challenge",
      flag_count: 4,
      correct_flag_count: 0,
      is_completed: false,
    };
    const store = new ChallengeStateStore(dir, ch);
    store.registerContainerEpoch(["10.0.177.73:80"]);

    const { onAsset } = createWorkerIpcCallbacks({
      worker: { abort: async () => undefined } as unknown as PiRpcWorker,
      workerId: "w1",
      challenge: ch,
      effectiveDomain: "intranet_pivot",
      isMultiFlag: true,
      store,
      client: {} as TSecClient,
      proxyPort: 9999,
      siblingTargetIps: () => [],
      submittingFlags: new Set<string>(),
      doomReasons: new Set<string>(),
      log: () => undefined,
      onFlagsUpdated: () => undefined,
      onMilestoneResetStall: () => undefined,
      extendMultiFlagDeadline: () => undefined,
      grantSingleFlagMilestoneBonus: () => undefined,
      abortAllChallengeWorkers: () => undefined,
    });

    // Unverified passive sniffer IP without ports MUST be rejected even on multi-flag intranet challenges
    const noisy = await onAsset({ kind: "internal_host", ip: "10.0.177.60", source: "sniffer:bash" });
    assert.equal(noisy.accepted, false);
    assert.equal(noisy.reason, "unverified_passive_ip_ignored");

    // Default route gateway reported by sniffer MUST still be blacklisted into forbidden_hosts
    const gw = await onAsset({ kind: "internal_host", ip: "172.19.0.1", source: "default via 172.19.0.1" });
    assert.equal(gw.accepted, false);
    assert.ok(store.getAssets().forbidden_hosts.includes("172.19.0.1"));

    // Verified host with open ports is accepted cleanly
    const live = await onAsset({
      kind: "internal_host",
      ip: "172.19.0.5",
      source: "conclude:w1",
      ports: [80, 3306],
    });
    assert.equal(live.accepted, true);
    assert.equal(store.getAssets().internal_hosts.length, 1);
    assert.equal(store.getAssets().internal_hosts[0].ip, "172.19.0.5");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
