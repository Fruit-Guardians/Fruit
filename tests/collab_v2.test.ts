import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { replay as replayPinwhy } from "../vendor/pinwhy-core/lib/core.js";
import {
  CollabMailbox,
  formatTeamInboxBlock,
  SharedTaskBoard,
} from "../src/kernel/collab_mailbox.js";
import {
  CollabRuntime,
  prepareCleanForkSnapshot,
} from "../src/kernel/collab_runtime.js";
import { LocalLlmProxy } from "../src/kernel/llm_proxy.js";
import { PiRpcWorker, resolveWorkerRuntimeSpec } from "../src/kernel/pi_runner.js";
import {
  appendRunEvent,
  buildRunDiagnostics,
  formatChallengeInspectReport,
  formatRunDiagnosticsMarkdown,
} from "../src/kernel/report.js";
import { DualTrackScheduler } from "../src/kernel/scheduler.js";
import { ChallengeStateStore } from "../src/kernel/state_store.js";
import { TSecClient } from "../src/kernel/tsec_client.js";
import type { Challenge } from "../src/kernel/types.js";
import { KernelWatchdog } from "../src/kernel/watchdog.js";
import { createDefaultStrategyHooks } from "../src/strategy/index.js";
import { makeTestProfile } from "./helpers.js";
import { MockLlmServer, MockTSecServer } from "./mock-arena/server.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("C2-1: CollabMailbox enforces team P2P vs clean isolation, chat-storm rate limiting, safe attachment slices, and mailbox.jsonl persistence", () => {
  const chDir = makeTempDir("fruit-c2-mailbox-");
  try {
    fs.mkdirSync(path.join(chDir, "ro"), { recursive: true });
    fs.mkdirSync(path.join(chDir, ".control"), { recursive: true });
    fs.mkdirSync(path.join(chDir, "workers", "w1"), { recursive: true });
    fs.writeFileSync(path.join(chDir, "ro", "app.py"), "line1\nSECRET_ROUTE='/admin'\nline3\n", "utf-8");
    fs.writeFileSync(path.join(chDir, ".control", "w1.json"), '{"workerToken":"TOP_SECRET"}', "utf-8");
    fs.writeFileSync(path.join(chDir, "workers", "w1", "notes.txt"), "peer-private-note", "utf-8");

    const mb = new CollabMailbox(chDir);
    mb.registerMember({ memberId: "w1", title: "Code Auditor", mode: "team" });
    mb.registerMember({ memberId: "w2", title: "Live Tester", mode: "team" });
    mb.registerMember({ memberId: "w3", title: "Clean Fresh Eyes", mode: "clean" });

    // 1. team <-> team P2P succeeds
    const p2p = mb.postMessage({
      from: "w1",
      to: "w2",
      kind: "finding",
      content: "Found admin route in ro/app.py:1-3",
      attachments: ["ro/app.py:1-3", ".control/w1.json"],
    });
    assert.equal(p2p.ok, true);
    if (p2p.ok) assert.deepEqual(p2p.recipients, ["w2"]);

    // 2. clean isolation: w3 cannot message w1 or all; w1 cannot message w3; broadcast excludes w3
    assert.equal(mb.postMessage({ from: "w3", to: "w1", kind: "update", content: "hi peer" }).ok, false);
    assert.equal(mb.postMessage({ from: "w3", to: "all", kind: "update", content: "hi all" }).ok, false);
    assert.equal(mb.postMessage({ from: "w1", to: "w3", kind: "update", content: "contaminate clean" }).ok, false);
    assert.equal(mb.postMessage({ from: "w3", to: "lead", kind: "finding", content: "independent finding" }).ok, true);

    const bcast = mb.postMessage({ from: "lead", to: "all", kind: "directive", content: "Team sync update" });
    assert.equal(bcast.ok, true);
    if (bcast.ok) {
      assert.deepEqual(bcast.recipients.sort(), ["w1", "w2"], "Broadcast must exclude clean-mode w3");
    }

    // 3. Inbox formatting strips .control/ and blocks peer workers/ in clean mode
    const w2Unread = mb.drainUnread("w2");
    assert.equal(w2Unread.length, 2);
    const w2Block = formatTeamInboxBlock(w2Unread, chDir, { blockPeerWorkers: false });
    assert.match(w2Block, /SECRET_ROUTE/);
    assert.doesNotMatch(w2Block, /TOP_SECRET/);

    assert.equal(mb.postMessage({ from: "lead", to: "w3", kind: "directive", content: "check ro", attachments: ["workers/w1/notes.txt", "ro/app.py:1-2"] }).ok, true);
    const w3Block = formatTeamInboxBlock(mb.drainUnread("w3"), chDir, { blockPeerWorkers: true });
    assert.doesNotMatch(w3Block, /peer-private-note/);
    assert.match(w3Block, /SECRET_ROUTE/);

    // 4. Chat-storm guard trips on 4th consecutive non-work outbound message, resets on concrete tool work, and exempts idle_report
    mb.recordConcreteWork("w1");
    assert.equal(mb.postMessage({ from: "w1", to: "lead", kind: "update", content: "m1" }).ok, true);
    assert.equal(mb.postMessage({ from: "w1", to: "lead", kind: "update", content: "m2" }).ok, true);
    assert.equal(mb.postMessage({ from: "w1", to: "lead", kind: "update", content: "m3" }).ok, true);
    const blocked = mb.postMessage({ from: "w1", to: "lead", kind: "update", content: "m4" });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.match(blocked.error, /Chat-storm guard/i);

    assert.equal(mb.postMessage({ from: "w1", to: "lead", kind: "idle_report", content: "Final report always allowed" }).ok, true);
    mb.recordConcreteWork("w1");
    assert.equal(mb.postMessage({ from: "w1", to: "lead", kind: "update", content: "after work ok" }).ok, true);

    // 5. mailbox.jsonl persisted cleanly on disk
    const lines = fs.readFileSync(mb.getMailboxPath(), "utf-8").trim().split("\n");
    assert.ok(lines.length >= 7);
    assert.equal(JSON.parse(lines[0]).from, "w1");
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("C2-2: SharedTaskBoard projects onto Pinwhy intents, resolves blocked_by DAG unlocking, and enforces explicit claimable opt-in", () => {
  const chDir = makeTempDir("fruit-c2-tasks-");
  try {
    const ch: Challenge = {
      unique_code: "tasks-01",
      name: "Shared Task Board",
      description: "Verify DAG task board on Pinwhy",
      flag_count: 2,
      correct_flag_count: 0,
      is_completed: false,
    };
    const store = new ChallengeStateStore(chDir, ch);
    const board = new SharedTaskBoard(store);

    const t1 = board.createTask({ title: "Map auth module", claimable: false });
    const t2 = board.createTask({ title: "Verify auth flow", blocked_by: [t1.id], claimable: true });
    const t3 = board.createTask({ title: "Lead-assigned follow-up", claimable: false });

    assert.equal(t1.status, "open");
    assert.equal(t2.status, "blocked");
    assert.equal(t3.status, "open");
    // Neither blocked t2 nor non-claimable t3 should be auto-claimed
    assert.equal(board.claimNextClaimable("w1"), null);

    // Complete t1 -> t2 unlocks automatically AND Pinwhy intent transitions to done
    const upd = board.updateTask(t1.id, { status: "done", result_summary: "Mapped 3 routes", evidence_paths: ["ro/auth.py"] });
    assert.equal(upd.ok, true);
    if (upd.ok) {
      assert.equal(upd.unblocked.length, 1);
      assert.equal(upd.unblocked[0].id, t2.id);
      assert.equal(upd.unblocked[0].status, "open");
    }

    // Now team worker w1 can claim unblocked claimable t2
    const claimed = board.claimNextClaimable("w1");
    assert.equal(claimed?.id, t2.id);
    assert.equal(claimed?.owner, "w1");
    assert.equal(claimed?.status, "in_progress");

    // Verify Pinwhy Single Source of Truth holds all 3 intents with t1 done
    const graph = replayPinwhy(chDir);
    const intents = Object.values(graph.nodes).filter((n) => n.type === "intent");
    assert.equal(intents.length, 3);
    assert.equal(graph.nodes[t1.id]?.status, "done");

    // Clean-mode member is rejected from task board actions
    const cleanRes = board.handleAction({
      senderId: "w3",
      isLead: false,
      senderMode: "clean",
      body: { action: "list" },
      roster: [],
    });
    assert.equal(cleanRes.ok, false);
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("C2-3: prepareCleanForkSnapshot strips trailing dangling mid-turn assistant(toolCall) while preserving completed turns verbatim", () => {
  const tmp = makeTempDir("fruit-c2-fork-snap-");
  try {
    const src = path.join(tmp, "source.jsonl");
    const dst = path.join(tmp, "snapshot.jsonl");
    const entries = [
      { type: "session", version: 3, id: "sess-lead-1", timestamp: "2026-12-28T00:00:00Z", cwd: tmp },
      { type: "message", id: "e1", parentId: null, message: { role: "user", content: "Inspect ro/" } },
      {
        type: "message",
        id: "e2",
        parentId: "e1",
        message: { role: "assistant", content: [{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } }] },
      },
      {
        type: "message",
        id: "e3",
        parentId: "e2",
        message: { role: "toolResult", toolCallId: "call_1", toolName: "bash", content: [{ type: "text", text: "app.py" }] },
      },
      {
        type: "message",
        id: "e4",
        parentId: "e3",
        message: { role: "assistant", content: [{ type: "text", text: "Completed initial recon." }] },
      },
      // Dangling mid-turn multi-tool call where call_2 completed but call_3 (team_fork) is still in-flight!
      {
        type: "message",
        id: "e5",
        parentId: "e4",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "call_2", name: "read", arguments: { path: "ro/app.py" } },
            { type: "toolCall", id: "call_3", name: "team_fork", arguments: { source: "self" } },
          ],
        },
      },
      {
        type: "message",
        id: "e6",
        parentId: "e5",
        message: { role: "toolResult", toolCallId: "call_2", toolName: "read", content: [{ type: "text", text: "code" }] },
      },
    ];
    fs.writeFileSync(src, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf-8");

    const res = prepareCleanForkSnapshot(src, dst);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.entriesKept, 5);
      assert.equal(res.entriesTrimmed, 2);
      const outLines = fs.readFileSync(dst, "utf-8").trim().split("\n").map((l) => JSON.parse(l) as { id?: string; type: string });
      assert.equal(outLines[0].type, "session");
      assert.equal(outLines[outLines.length - 1].id, "e4");
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("C2-4: CollabRuntime three-state warm lifecycle — running -> idle with verbatim report -> wake on message -> LRU eviction -> zero zombies", async () => {
  const chDir = makeTempDir("fruit-c2-lifecycle-");
  const ch: Challenge = {
    unique_code: "collab-life",
    name: "Warm Lifecycle",
    description: "Verify running/idle/wake/LRU/shutdown",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(chDir, ch);

  const promptCounts = new Map<string, number>();
  const cleanedUp: string[] = [];
  const runtime = new CollabRuntime({
    challenge: ch,
    challengeDir: chDir,
    store,
    preflight: { domain: "web", briefing: "Target: http://127.0.0.1:8080", downloadedFiles: [] },
    slotId: 1,
    pass: 1,
    maxActiveWorkers: 2,
    maxWarmWorkers: 2,
    getDeadlineMs: () => Date.now() + 300_000,
    getWorkerContextTokens: (wid) => (wid.endsWith("-w1") ? 95_000 : 30_000),
    spawnWorker: async (runtimeWid, opts) => {
      let running = true;
      let turns = 0;
      let lastText = "";
      const alias = runtimeWid.split("-").pop() ?? runtimeWid;
      return {
        workerId: runtimeWid,
        isRunning: () => running,
        getTurnCount: () => turns,
        getSessionFile: () => path.join(opts.sessionDir, `${alias}.jsonl`),
        getLastAssistantText: () => lastText,
        promptAndWait: async (msg: string) => {
          const n = (promptCounts.get(alias) ?? 0) + 1;
          promptCounts.set(alias, n);
          turns += 3;
          lastText = `${alias}_REPORT_TURN_${n}_SAW_${msg.includes("FOLLOW_UP_CLUE") ? "FOLLOW_UP" : "INIT"}`;
          return lastText;
        },
        steer: async () => undefined,
        abort: async () => undefined,
        shutdown: async () => {
          running = false;
        },
      } as unknown as PiRpcWorker;
    },
    concludeWorker: async () => undefined,
    cleanupWorker: async (w) => {
      cleanedUp.push(w.workerId);
      await w.shutdown();
    },
  });

  try {
    // 1. Spawn w1 -> completes Turn 1 -> enters idle (NOT closed!) with verbatim final_report
    const sp1 = await runtime.spawnMembers([{ title: "Investigate API", task: "Check endpoints", mode: "team" }]);
    assert.equal(sp1.spawned[0].ok, true);
    const w1Id = sp1.spawned[0].worker_id!;

    const wait1 = await runtime.waitEvents({ mode: "all", timeout_sec: 10 });
    const idleEv1 = wait1.events.find((e) => e.kind === "worker_idle" && e.worker_id === w1Id);
    assert.ok(idleEv1, "Expected worker_idle event");
    assert.equal(idleEv1.final_report, "w1_REPORT_TURN_1_SAW_INIT");
    assert.equal(wait1.members.find((m) => m.worker_id === w1Id)?.status, "idle");
    assert.equal(wait1.members.find((m) => m.worker_id === w1Id)?.context_tokens, 95_000);
    assert.equal(cleanedUp.length, 0, "Idle worker must remain warm in memory and not be killed");

    // 2. Lead messages idle w1 -> wakes THE SAME warm process (promptCount becomes 2, no respawn!)
    const msgRes = await runtime.sendMessage("lead", { to: w1Id, kind: "directive", content: "FOLLOW_UP_CLUE verify token" });
    assert.equal(msgRes.ok, true);
    assert.deepEqual(msgRes.delivered, [`${w1Id}:woken_from_idle`]);

    const wait2 = await runtime.waitEvents({ mode: "all", timeout_sec: 10 });
    const idleEv2 = wait2.events.find((e) => e.kind === "worker_idle" && e.worker_id === w1Id);
    assert.equal(idleEv2?.final_report, "w1_REPORT_TURN_2_SAW_FOLLOW_UP");
    assert.equal(promptCounts.get(w1Id), 2);

    // 3. maxWarmWorkers=2: spawn w2 (warm=2), wait idle, then spawn w3 -> oldest idle (w1) is LRU-evicted!
    await new Promise((r) => setTimeout(r, 15));
    await runtime.spawnMembers([{ title: "Check DB", task: "Inspect schema", mode: "team" }]);
    await runtime.waitEvents({ mode: "all", timeout_sec: 10 });
    await new Promise((r) => setTimeout(r, 15));
    await runtime.spawnMembers([{ title: "Clean Review", task: "Fresh eyes", mode: "clean" }]);
    await runtime.waitEvents({ mode: "all", timeout_sec: 10 });

    assert.ok(cleanedUp.some((id) => id === `s1-p1-${w1Id}`), "Oldest idle worker w1 must be LRU-evicted using globally unique runtimeWorkerId");
    assert.equal(runtime.listMemberSnapshots().find((m) => m.worker_id === w1Id)?.status, "closed");
    // Verify waitEvents deduplicated idle_report from unread_messages when worker_idle was already delivered
    assert.equal(wait1.unread_messages.some((m) => m.kind === "idle_report"), false, "waitEvents must not duplicate idle_report in unread_messages");
  } finally {
    await runtime.shutdownAll();
    assert.equal(
      runtime.listMemberSnapshots().every((m) => m.status === "closed"),
      true,
      "shutdownAll must close all remaining warm workers with zero zombies",
    );
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("C2-5: REAL Pi 1.11.0 RPC E2E — Full-Capability Lead forks ITSELF mid-turn (--fork), forked teammate inherits context & messages Lead, wakes from idle to submit flag", async () => {
  const dir = makeTempDir("fruit-c2-real-pi-e2e-");
  const mockTsec = new MockTSecServer("c2-real-token");
  const tsecUrl = await mockTsec.start();

  // Verify extension/tool whitelist isolation before launch
  const leadSpec = resolveWorkerRuntimeSpec({ isSubagent: false, enableCodemode: true, collabRole: "lead", collabMode: "team" });
  assert.ok(leadSpec.toolsList.includes("team_fork") && leadSpec.toolsList.includes("team_spawn"));
  const memberSpec = resolveWorkerRuntimeSpec({ isSubagent: false, enableCodemode: true, collabRole: "member", collabMode: "team" });
  assert.ok(memberSpec.toolsList.includes("send_message") && memberSpec.toolsList.includes("team_tasks"));
  assert.equal(memberSpec.toolsList.includes("delegate"), false, "Teammate must physically lock Depth=1 (no delegate)");
  assert.equal(memberSpec.toolsList.includes("team_fork"), false, "Teammate must not spawn/fork recursively");

  let leadStep = 0;
  let w1Step = 0;
  let forkedWorkerSawLeadHistory = false;
  let leadSawW1IdleReport = false;
  let w1ReceivedWakeDirective = false;

  const mockLlm = new MockLlmServer([], {
    onRoleRequest: (_role, messages) => {
      const joined = messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
      const isForkedW1 = joined.includes("[CONTEXT FORK] You are teammate 'w1'");

      if (isForkedW1) {
        w1Step += 1;
        if (w1Step === 1) {
          // CRITICAL PROOF: real Pi --fork inherited Lead's earlier bash output marker!
          forkedWorkerSawLeadHistory = joined.includes("LEAD_RECON_MARKER=alpha42");
          return {
            toolCalls: [
              {
                id: "w1_msg_1",
                name: "send_message",
                arguments: {
                  to: "lead",
                  kind: "finding",
                  content: "Saw LEAD_RECON_MARKER=alpha42 via native fork; ready for submit directive.",
                },
              },
            ],
          };
        }
        if (w1Step === 2) {
          return { content: "W1_FINAL_REPORT_READY_FOR_FOLLOWUP" };
        }
        if (w1Step === 3) {
          w1ReceivedWakeDirective = joined.includes("CONFIRMED_SUBMIT_FLAG_NOW");
          return {
            toolCalls: [
              {
                id: "w1_flag_1",
                name: "submit_flag",
                arguments: { flag: "flag{e2e_plain_ok_42}" },
              },
            ],
          };
        }
        return { content: "Submitted flag successfully." };
      }

      // Full-Capability Lead script
      leadStep += 1;
      if (leadStep === 1) {
        return {
          toolCalls: [
            {
              id: "lead_bash_1",
              name: "bash",
              arguments: { command: 'echo "LEAD_RECON_MARKER=alpha42"' },
            },
          ],
        };
      }
      if (leadStep === 2) {
        return {
          toolCalls: [
            {
              id: "lead_fork_1",
              name: "team_fork",
              arguments: {
                source: "self",
                title: "Forked Flag Branch",
                task: "Use inherited recon context, notify Lead, and wait for submit confirmation.",
                mode: "team",
              },
            },
          ],
        };
      }
      if (leadStep === 3) {
        return {
          toolCalls: [
            {
              id: "lead_wait_1",
              name: "team_wait",
              arguments: { mode: "all", timeout_sec: 30 },
            },
          ],
        };
      }
      if (leadStep === 4) {
        leadSawW1IdleReport = joined.includes("W1_FINAL_REPORT_READY_FOR_FOLLOWUP");
        return {
          toolCalls: [
            {
              id: "lead_msg_1",
              name: "team_message",
              arguments: {
                to: "w1",
                kind: "directive",
                content: "CONFIRMED_SUBMIT_FLAG_NOW",
              },
            },
          ],
        };
      }
      if (leadStep === 5) {
        return {
          toolCalls: [
            {
              id: "lead_wait_2",
              name: "team_wait",
              arguments: { mode: "all", timeout_sec: 30 },
            },
          ],
        };
      }
      return { content: "Team mission complete." };
    },
  });
  const llmUrl = await mockLlm.start();

  const client = new TSecClient({ baseUrl: tsecUrl, token: "c2-real-token", hosted: false });
  const proxy = new LocalLlmProxy({ upstreamBaseUrl: llmUrl, apiKeys: ["k-test"], hosted: false });
  await proxy.start();
  const watchdog = new KernelWatchdog(client);

  try {
    const profile = makeTestProfile({
      orchestration: "team",
      maxLiveWorkers: 3,
      singleFlagWebTimeoutSec: 120,
    });
    const scheduler = new DualTrackScheduler({
      client,
      proxy,
      watchdog,
      profile,
      runsDir: dir,
      onlyCodes: ["web-01"],
      strategy: createDefaultStrategyHooks({
        proxyPort: () => proxy.getPort(),
        modelId: profile.model,
      }),
    });

    const summaries = await scheduler.runAll();
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].accepted_flags, 1, "Platform must accept flag captured by woken forked teammate");
    assert.equal(forkedWorkerSawLeadHistory, true, "Forked w1 MUST inherit Lead's prior bash output via native Pi --fork");
    assert.equal(leadSawW1IdleReport, true, "Lead MUST receive w1's verbatim natural-language final report on worker_idle");
    assert.equal(w1ReceivedWakeDirective, true, "Idle w1 MUST wake up in its warm session upon receiving team_message");

    // Verify mailbox.jsonl & inspect report integration
    const chDir = path.join(dir, "web-01");
    const mailboxPath = path.join(chDir, "mailbox.jsonl");
    assert.ok(fs.existsSync(mailboxPath), "mailbox.jsonl must be written on disk");
    const mailboxRaw = fs.readFileSync(mailboxPath, "utf-8");
    assert.match(mailboxRaw, /W1_FINAL_REPORT_READY_FOR_FOLLOWUP/);
    assert.match(mailboxRaw, /CONFIRMED_SUBMIT_FLAG_NOW/);

    const inspectOut = formatChallengeInspectReport(chDir, { all: true });
    assert.match(inspectOut, /mailbox=\d+ msgs/);
    assert.match(inspectOut, /MAIL\(w1->lead\)/);
  } finally {
    await proxy.stop();
    await mockLlm.stop();
    await mockTsec.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("C2-6: Production hardening — unique multi-slot runtime IDs, strict maxActiveWorkers wake queue, transparent LRU --session resume, and diagnostics team aggregation", async () => {
  const chDir = makeTempDir("fruit-c2-hardening-");
  const ch: Challenge = {
    unique_code: "hard-01",
    name: "Collab Hardening",
    description: "Verify capacity queue, LRU session resume, runtime ID isolation, and diagnostics",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(chDir, ch);

  const spawnedRuntimeIds: string[] = [];
  const resumedPaths: string[] = [];
  let holdW2Resolve: (() => void) | null = null;
  let w1Turns = 0;

  const runtime = new CollabRuntime({
    challenge: ch,
    challengeDir: chDir,
    store,
    preflight: { domain: "web", briefing: "http://127.0.0.1:8080", downloadedFiles: [] },
    slotId: 2,
    pass: 2,
    maxActiveWorkers: 1,
    maxWarmWorkers: 2,
    getDeadlineMs: () => Date.now() + 300_000,
    getWorkerContextTokens: () => 50_000,
    spawnWorker: async (runtimeWid, opts) => {
      spawnedRuntimeIds.push(runtimeWid);
      if (opts.resumeSessionPath) resumedPaths.push(opts.resumeSessionPath);
      const sessFile = opts.resumeSessionPath ?? path.join(opts.sessionDir, `${runtimeWid}.jsonl`);
      fs.mkdirSync(path.dirname(sessFile), { recursive: true });
      if (!fs.existsSync(sessFile)) {
        fs.writeFileSync(sessFile, `${JSON.stringify({ type: "session", id: runtimeWid })}\n`, "utf-8");
      }
      let running = true;
      return {
        workerId: runtimeWid,
        isRunning: () => running,
        getTurnCount: () => 2,
        getSessionFile: () => sessFile,
        getLastAssistantText: () => `${runtimeWid}_done`,
        promptAndWait: async () => {
          if (runtimeWid.endsWith("-w1")) {
            w1Turns += 1;
            return `w1_reply_${w1Turns}`;
          }
          if (runtimeWid.endsWith("-w2")) {
            await new Promise<void>((r) => {
              holdW2Resolve = r;
            });
            return "w2_reply";
          }
          return "w3_reply";
        },
        steer: async () => undefined,
        abort: async () => {
          holdW2Resolve?.();
        },
        shutdown: async () => {
          running = false;
        },
      } as unknown as PiRpcWorker;
    },
    concludeWorker: async () => undefined,
    cleanupWorker: async (w) => w.shutdown(),
  });

  try {
    // 1. Spawn w1 on slot 2 / pass 2 -> runtimeWorkerId is s2-p2-w1 (globally unique across slots & passes!)
    await runtime.spawnMembers([{ title: "Task 1", task: "Do 1", mode: "team" }]);
    await runtime.waitEvents({ mode: "all", timeout_sec: 5 });
    assert.equal(spawnedRuntimeIds[0], "s2-p2-w1");

    // 2. Spawn w2 (now 1/1 active slots busy), then message idle w1 -> queued_at_capacity (never breaches maxActiveWorkers=1!)
    await new Promise((r) => setTimeout(r, 15));
    await runtime.spawnMembers([{ title: "Task 2", task: "Hold slot", mode: "team" }]);
    const wakeAtCap = await runtime.sendMessage("lead", { to: "w1", kind: "directive", content: "Queued wake" });
    assert.equal(wakeAtCap.ok, true);
    assert.deepEqual(wakeAtCap.delivered, ["w1:queued_at_capacity"]);
    assert.equal(runtime.getStats().active, 1, "Active running workers must strictly stay <= maxActiveWorkers");

    // Release w2 -> w2 goes idle AND queued w1 auto-flushes and runs Turn 2!
    holdW2Resolve?.();
    await runtime.waitEvents({ mode: "all", timeout_sec: 5 });
    // Wait once more if w1 just started running from flushPendingWakeQueue
    if (runtime.hasRunningMembers()) {
      await runtime.waitEvents({ mode: "all", timeout_sec: 5 });
    }
    assert.equal(w1Turns, 2, "Queued idle wake for w1 must auto-flush once w2 releases active slot");

    // 3. Spawn w3 (warm cap 2 -> oldest idle w2 is LRU-evicted), then Lead messages evicted w2 -> transparently resumes via --session!
    await new Promise((r) => setTimeout(r, 15));
    await runtime.spawnMembers([{ title: "Task 3", task: "Evict oldest", mode: "team" }]);
    await runtime.waitEvents({ mode: "all", timeout_sec: 5 });
    const w2Snap = runtime.listMemberSnapshots().find((m) => m.worker_id === "w2");
    assert.equal(w2Snap?.status, "closed");

    const resumeRes = await runtime.sendMessage("lead", { to: "w2", kind: "directive", content: "Resume from disk" });
    assert.equal(resumeRes.ok, true);
    assert.deepEqual(resumeRes.delivered, ["w2:resumed_from_session"]);
    assert.equal(resumedPaths.length, 1);
    assert.match(resumedPaths[0], /s2-p2-w2\.jsonl$/);
    holdW2Resolve?.();
    await runtime.waitEvents({ mode: "all", timeout_sec: 5 });
  } finally {
    holdW2Resolve?.();
    await runtime.shutdownAll();
  }

  // 4. Diagnostics aggregates team events cleanly
  const runDir = makeTempDir("fruit-c2-diag-");
  try {
    appendRunEvent(runDir, { ts: Date.now(), level: "INFO", scope: "c1", message: "team:team_spawn", kind: "team", data: { action: "team_spawn" } });
    appendRunEvent(runDir, { ts: Date.now(), level: "INFO", scope: "c1", message: "team:team_fork", kind: "team", data: { action: "team_fork" } });
    appendRunEvent(runDir, { ts: Date.now(), level: "INFO", scope: "c1", message: "team:team_message", kind: "team", data: { action: "team_message" } });
    appendRunEvent(runDir, { ts: Date.now(), level: "INFO", scope: "c1", message: "team:worker_idle", kind: "team", data: { action: "worker_idle" } });
    appendRunEvent(runDir, { ts: Date.now(), level: "INFO", scope: "c1", message: "team:worker_resume", kind: "team", data: { action: "worker_resume" } });
    appendRunEvent(runDir, { ts: Date.now(), level: "INFO", scope: "c1", message: "team pass=1", kind: "team", data: { exit_reason: "solved" } });
    const diag = buildRunDiagnostics(runDir, [], { profile: "balanced", model: "m", plannerModel: "m" });
    assert.deepEqual(diag.team, { sessions: 1, spawns: 1, forks: 1, messages: 1, idleReports: 1, resumes: 1 });
    const md = formatRunDiagnosticsMarkdown(diag, {}).join("\n");
    assert.match(md, /\*\*Team Collaboration \(Collab V2\)\*\*: 1 session\(s\) · spawns=1 · forks=1 · msgs=1 · idleReports=1 · resumes=1/);
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});
