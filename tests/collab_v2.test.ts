import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { replay as replayPinwhy } from "../vendor/pinwhy-core/lib/core.js";
import {
  CollabMailbox,
  formatTeamInboxBlock,
  isCleanIsolatedPath,
  SharedTaskBoard,
} from "../src/kernel/collab_mailbox.js";
import { createWorkerIpcCallbacks } from "../src/kernel/challenge_ipc.js";
import {
  buildTeammateInitialPrompt,
  CollabRuntime,
  prepareCleanForkSnapshot,
} from "../src/kernel/collab_runtime.js";
import { withBoundedTimeout } from "../src/kernel/collab_ipc.js";
import { buildChallengeFileIndex } from "../src/kernel/evidence_index.js";
import { AttemptLease } from "../src/kernel/lifecycle.js";
import { LocalLlmProxy, resolveObservationMaskWatermark } from "../src/kernel/llm_proxy.js";
import { PiRpcWorker, resolveWorkerRuntimeSpec } from "../src/kernel/pi_runner.js";
import {
  appendRunEvent,
  buildRunDiagnostics,
  formatChallengeInspectReport,
  formatRunDiagnosticsMarkdown,
  writeRunSummary,
} from "../src/kernel/report.js";
import { DualTrackScheduler } from "../src/kernel/scheduler.js";
import {
  checkCommandScope,
  hasPeerIsolatedCommandReference,
  isHarnessInternalPath,
  isPeerIsolatedFilePath,
} from "../src/kernel/scope_policy.js";
import { ChallengeStateStore } from "../src/kernel/state_store.js";
import { canonicalizePriorEpochText } from "../src/kernel/snapshot_renderer.js";
import { TSecClient } from "../src/kernel/tsec_client.js";
import type { Challenge } from "../src/kernel/types.js";
import { KernelWatchdog } from "../src/kernel/watchdog.js";
import envAndScopeGuard from "../src/pi-extensions/env-and-scope-guard.js";
import outputAndPacing, { resolveNextArtifactStepOffset } from "../src/pi-extensions/output-and-pacing.js";
import {
  createDefaultStrategyHooks,
  formatCriticBriefMarkdown,
  formatCriticTeamSyncNotice,
  parseCriticReport,
  runSparseCritic,
  runTeamOrchestrator,
} from "../src/strategy/index.js";
import { buildTeamLeadInitialPrompt } from "../src/strategy/team.js";
import { buildMissionTeamLeadSystemPrompt } from "../src/strategy/mission_prompt.js";
import { buildTeamLeadSystemPrompt } from "../src/strategy/pacing.js";
import { runWarmConclude } from "../src/strategy/conclude.js";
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
  assert.equal(leadSpec.toolsList.includes("delegate"), false, "Team Lead must not load redundant legacy delegate tool");
  const leadSys = buildTeamLeadSystemPrompt("web");
  assert.match(leadSys, /team_fork\(source='self'/);
  assert.match(leadSys, /team_spawn\(mode='clean'\)/);
  assert.doesNotMatch(leadSys, /\bdelegate \(Single/);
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
    assert.equal(summaries[0].resets, 1, "Single fork must be counted once in resets, not double-counted as spawns+forks");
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

test("C2-7: Review P1-1 & P2-8 — Atomic capacity admission blocks TOCTOU cap bypass AND shutdownAll cleanly aborts in-flight spawn without starting turn", async () => {
  const chDir = makeTempDir("fruit-c2-p1-1-");
  const ch: Challenge = {
    unique_code: "cap-01",
    name: "Atomic Cap",
    description: "Verify atomic capacity & shutdown race",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(chDir, ch);

  // Part A: Concurrent cap=1 TOCTOU test across spawnMembers
  let holdSpawn1Resolve: (() => void) | null = null;
  let holdTurnResolve: (() => void) | null = null;
  const runtime1 = new CollabRuntime({
    challenge: ch,
    challengeDir: chDir,
    store,
    preflight: { domain: "web", briefing: "http://127.0.0.1:8080", downloadedFiles: [] },
    slotId: 1,
    pass: 1,
    maxActiveWorkers: 1,
    maxWarmWorkers: 1,
    maxTotalSpawns: 1,
    getDeadlineMs: () => Date.now() + 300_000,
    getWorkerContextTokens: () => 10_000,
    spawnWorker: async (runtimeWid, opts) => {
      await new Promise<void>((r) => {
        if (!holdSpawn1Resolve) holdSpawn1Resolve = r;
        else r();
      });
      let running = true;
      return {
        workerId: runtimeWid,
        isRunning: () => running,
        getTurnCount: () => 1,
        getSessionFile: () => path.join(opts.sessionDir, `${runtimeWid}.jsonl`),
        getLastAssistantText: () => "ok",
        promptAndWait: async () => {
          await new Promise<void>((r) => {
            holdTurnResolve = r;
          });
          return "done";
        },
        steer: async () => undefined,
        abort: async () => {
          holdTurnResolve?.();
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
    const p1 = runtime1.spawnMembers([{ title: "A", task: "Do A", mode: "team" }]);
    const p2 = runtime1.spawnMembers([{ title: "B", task: "Do B", mode: "team" }]);
    await new Promise((r) => setTimeout(r, 15));
    holdSpawn1Resolve?.();
    const [r1, r2] = await Promise.all([p1, p2]);
    const okCount = [r1.spawned[0].ok, r2.spawned[0].ok].filter(Boolean).length;
    assert.equal(okCount, 1, "Only 1 concurrent spawn may succeed when cap=1");
    const stats = runtime1.getStats();
    assert.equal(stats.spawns, 1);
    assert.equal(stats.active, 1);
    assert.equal(stats.warm, 1);
  } finally {
    holdSpawn1Resolve?.();
    holdTurnResolve?.();
    await runtime1.shutdownAll();
  }

  // Part B (P2-8): shutdownAll during in-flight spawnWorker must clean up and NEVER call promptAndWait
  let releaseHandshake: (() => void) | null = null;
  let promptCalls = 0;
  let cleanupCalls = 0;
  const runtime2 = new CollabRuntime({
    challenge: ch,
    challengeDir: chDir,
    store,
    preflight: { domain: "web", briefing: "http://127.0.0.1:8080", downloadedFiles: [] },
    slotId: 1,
    pass: 1,
    maxActiveWorkers: 2,
    maxWarmWorkers: 2,
    getDeadlineMs: () => Date.now() + 300_000,
    getWorkerContextTokens: () => 0,
    spawnWorker: async (runtimeWid, opts) => {
      await new Promise<void>((r) => {
        releaseHandshake = r;
      });
      let running = true;
      return {
        workerId: runtimeWid,
        isRunning: () => running,
        getTurnCount: () => 0,
        getSessionFile: () => path.join(opts.sessionDir, `${runtimeWid}.jsonl`),
        getLastAssistantText: () => "",
        promptAndWait: async () => {
          promptCalls += 1;
          return "should-never-run";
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
      cleanupCalls += 1;
      await w.shutdown();
    },
  });

  try {
    const spawnP = runtime2.spawnMembers([{ title: "Slow Handshake", task: "Wait", mode: "team" }]);
    await new Promise((r) => setTimeout(r, 15));
    const shutdownP = runtime2.shutdownAll();
    releaseHandshake?.();
    const [spawnRes] = await Promise.all([spawnP, shutdownP]);
    assert.equal(spawnRes.spawned[0].ok, false);
    assert.equal(promptCalls, 0, "Worker spawned during shutdown must NEVER start a turn");
    assert.equal(cleanupCalls, 1, "Worker spawned during shutdown must be cleaned up");
    assert.equal(runtime2.listMemberSnapshots().every((m) => m.status === "closed"), true);
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("C2-8: Review P1-2 & P1-3 — Urgent steer never swallows earlier ordinary messages, steer failure reports truthfully, and running->idle never strands trailing messages", async () => {
  const chDir = makeTempDir("fruit-c2-p1-2-3-");
  const ch: Challenge = {
    unique_code: "msg-01",
    name: "Message Reliability",
    description: "Verify per-seq ack and zero stranding",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(chDir, ch);

  let holdTurn1Resolve: (() => void) | null = null;
  let steerShouldThrow = false;
  const steerLog: string[] = [];
  const promptLog: string[] = [];

  const runtime = new CollabRuntime({
    challenge: ch,
    challengeDir: chDir,
    store,
    preflight: { domain: "web", briefing: "http://127.0.0.1:8080", downloadedFiles: [] },
    slotId: 1,
    pass: 1,
    maxActiveWorkers: 2,
    getDeadlineMs: () => Date.now() + 300_000,
    getWorkerContextTokens: () => 5_000,
    spawnWorker: async (runtimeWid, opts) => {
      let running = true;
      return {
        workerId: runtimeWid,
        isRunning: () => running,
        getTurnCount: () => promptLog.length,
        getSessionFile: () => path.join(opts.sessionDir, `${runtimeWid}.jsonl`),
        getLastAssistantText: () => `reply_${promptLog.length}`,
        promptAndWait: async (msg: string) => {
          promptLog.push(msg);
          if (promptLog.length === 1) {
            await new Promise<void>((r) => {
              holdTurn1Resolve = r;
            });
          }
          return `reply_${promptLog.length}`;
        },
        steer: async (text: string) => {
          if (steerShouldThrow) throw new Error("rpc_steer_broken");
          steerLog.push(text);
        },
        abort: async () => {
          holdTurn1Resolve?.();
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
    await runtime.spawnMembers([{ title: "Worker 1", task: "Initial", mode: "team" }]);
    // 1. Send ordinary A, ordinary B, then urgent C (steer succeeds)
    const rA = await runtime.sendMessage("lead", { to: "w1", kind: "directive", content: "ORDINARY_A" });
    const rB = await runtime.sendMessage("lead", { to: "w1", kind: "directive", content: "ORDINARY_B" });
    const rC = await runtime.sendMessage("lead", { to: "w1", kind: "directive", content: "URGENT_C", urgent: true });
    assert.deepEqual(rA.delivered, ["w1:queued_for_next_tool_result"]);
    assert.deepEqual(rB.delivered, ["w1:queued_for_next_tool_result"]);
    assert.deepEqual(rC.delivered, ["w1:steered_live"]);
    assert.equal(steerLog.length, 1);
    assert.match(steerLog[0], /URGENT_C/);
    // Earlier ordinary A & B MUST remain unread in w1's mailbox!
    assert.deepEqual(
      runtime.mailbox.peekUnread("w1").map((m) => m.content),
      ["ORDINARY_A", "ORDINARY_B"],
    );

    // 2. Urgent D when steer() throws -> MUST report steer_failed_queued and KEEP URGENT_D unread!
    steerShouldThrow = true;
    const rD = await runtime.sendMessage("lead", { to: "w1", kind: "directive", content: "URGENT_D_FAILED", urgent: true });
    assert.deepEqual(rD.delivered, ["w1:steer_failed_queued"]);
    assert.deepEqual(
      runtime.mailbox.peekUnread("w1").map((m) => m.content),
      ["ORDINARY_A", "ORDINARY_B", "URGENT_D_FAILED"],
    );

    // 3. P1-3: Release Turn 1 with NO tool_result inbox drain -> startMemberTurn MUST drain trailing unread and run Turn 2 automatically!
    holdTurn1Resolve?.();
    await runtime.waitEvents({ mode: "all", timeout_sec: 5 });
    assert.equal(promptLog.length, 2, "Trailing unread messages must auto-continue Turn 2 before entering idle");
    assert.match(promptLog[1], /ORDINARY_A/);
    assert.match(promptLog[1], /ORDINARY_B/);
    assert.match(promptLog[1], /URGENT_D_FAILED/);
    assert.doesNotMatch(promptLog[1], /URGENT_C/, "Already steered URGENT_C must not be duplicated");
    assert.deepEqual(runtime.mailbox.peekUnread("w1"), []);
    assert.equal(runtime.listMemberSnapshots().find((m) => m.worker_id === "w1")?.status, "idle");
  } finally {
    holdTurn1Resolve?.();
    await runtime.shutdownAll();
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("C2-9: Review P1-4 — Lead auto-wakes to consume final worker_idle report even when last worker settled before Lead's turn ended", async () => {
  const chDir = makeTempDir("fruit-c2-p1-4-");
  const ch: Challenge = {
    unique_code: "wake-01",
    name: "Lead Final Report Wake",
    description: "Ensure Lead never exits with unread worker_idle reports",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(chDir, ch);

  let leadOnCollab: ((subPath: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>) | undefined;
  const leadPrompts: string[] = [];
  let observedLeadTimeoutMs = 0;
  let observedLeadBudgetSuffix = "";
  let observedLeadSystemPrompt = "";

  try {
    const res = await runTeamOrchestrator({
      challenge: ch,
      challengeDir: chDir,
      store,
      preflight: { domain: "web", briefing: "http://127.0.0.1:8080", downloadedFiles: [] },
      slotId: 1,
      pass: 1,
      maxActiveWorkers: 2,
      maxWarmWorkers: 2,
      pass2ForceSniper: false,
      getDeadlineMs: () => Date.now() + 2_100_000,
      consumeContextResetFlag: () => false,
      getWorkerContextTokens: () => 5_000,
      spawnWorker: async (wid, opts) => {
        if (opts.collabRole === "lead") {
          leadOnCollab = opts.onCollab;
          observedLeadBudgetSuffix = opts.getBudgetSuffix?.() ?? "";
          observedLeadSystemPrompt = opts.systemPromptOverride ?? "";
          let running = true;
          return {
            workerId: wid,
            isRunning: () => running,
            wasAbortRequested: () => false,
            didLastMessageCallTools: () => false,
            getLastMessageText: () => "Done for now.",
            getLastAssistantText: () => "Done for now.",
            getTurnCount: () => leadPrompts.length,
            getSessionFile: () => path.join(opts.sessionDir ?? chDir, "lead.jsonl"),
            promptAndWait: async (msg: string, timeoutOrGetDeadline?: number | (() => number)) => {
              if (observedLeadTimeoutMs === 0) {
                observedLeadTimeoutMs =
                  typeof timeoutOrGetDeadline === "function"
                    ? timeoutOrGetDeadline() - Date.now()
                    : (timeoutOrGetDeadline ?? 0);
              }
              leadPrompts.push(msg);
              if (leadPrompts.length === 1) {
                // Lead spawns w1, and w1 finishes into idle BEFORE Lead finishes Turn 1!
                await leadOnCollab!("spawn", { workers: [{ title: "Fast Worker", task: "Check quickly", mode: "team" }] });
                await new Promise((r) => setTimeout(r, 40));
              }
              return "Done for now.";
            },
            abort: async () => undefined,
            shutdown: async () => {
              running = false;
            },
          } as unknown as PiRpcWorker;
        }
        // Fast teammate settles immediately while Lead is still in Turn 1
        let running = true;
        return {
          workerId: wid,
          isRunning: () => running,
          getTurnCount: () => 1,
          getSessionFile: () => path.join(opts.sessionDir ?? chDir, `${wid}.jsonl`),
          getLastAssistantText: () => "CRITICAL_FINAL_WORKER_REPORT",
          promptAndWait: async () => "CRITICAL_FINAL_WORKER_REPORT",
          steer: async () => undefined,
          abort: async () => undefined,
          shutdown: async () => {
            running = false;
          },
        } as unknown as PiRpcWorker;
      },
      concludeWorker: async () => undefined,
      cleanupWorker: async (w) => w.shutdown(),
      onWorkerErrorTag: () => undefined,
      onUiPhase: () => undefined,
      log: () => undefined,
      recordEvent: () => undefined,
    });

    assert.equal(res.exitReason, "completed");
    assert.equal(leadPrompts.length, 2, "Lead MUST receive auto-wake Turn 2 to consume unread worker_idle report");
    assert.match(leadPrompts[1], /CRITICAL_FINAL_WORKER_REPORT/);
    assert.ok(observedLeadTimeoutMs > 1_800_000, `Lead promptAndWait must use full remMs instead of 900s cap (got ${observedLeadTimeoutMs})`);
    assert.match(observedLeadBudgetSuffix, /^Team: 0 active, 0 idle \(cap 2\)$/);
    assert.match(observedLeadSystemPrompt, /team_fork\(source='self'/);
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("C2-10: Review P1-5, P1-6 & P2-9 — Pure Pinwhy SSOT task board rebuilds cleanly, enforces ownership ACL, blocks premature in_progress/done, and leaves task clean on spawn failure", async () => {
  const chDir = makeTempDir("fruit-c2-p1-5-6-9-");
  const ch: Challenge = {
    unique_code: "ssot-01",
    name: "SSOT & ACL",
    description: "Verify Pinwhy SSOT, ACL, and DAG invariants",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(chDir, ch);

  try {
    const board1 = new SharedTaskBoard(store);
    const tA = board1.createTask({ title: "Step A", owner: "w1", claimable: false });
    // P2-9: Blocked task created WITH an owner MUST stay 'blocked' (never 'in_progress')!
    const tB = board1.createTask({ title: "Step B", owner: "w2", blocked_by: [tA.id], claimable: false });
    const tC = board1.createTask({ title: "Step C", blocked_by: [tA.id], claimable: true });

    assert.equal(tA.status, "in_progress");
    assert.equal(tB.status, "blocked", "Blocked task with pre-assigned owner must remain blocked");
    assert.equal(tC.status, "blocked");

    // P2-9: Cannot force blocked task B into in_progress or done while A is unfinished
    assert.equal(board1.updateTask(tB.id, { status: "in_progress" }).ok, false);
    assert.equal(board1.updateTask(tB.id, { status: "done" }).ok, false);

    // P1-5: Non-owner w2 CANNOT finish w1's task A, nor reassign owner / flip claimable
    const hijacked = board1.handleAction({
      senderId: "w2",
      isLead: false,
      senderMode: "team",
      body: { action: "update", task_id: tA.id, status: "done", result_summary: "hijacked" },
      roster: [],
    });
    assert.equal(hijacked.ok, false);
    assert.equal(board1.getTask(tA.id)?.status, "in_progress");
    assert.equal(board1.getTask(tC.id)?.status, "blocked");

    const illegalField = board1.handleAction({
      senderId: "w1",
      isLead: false,
      senderMode: "team",
      body: { action: "update", task_id: tA.id, claimable: true },
      roster: [],
    });
    assert.equal(illegalField.ok, false);

    // Owner w1 validly finishes tA -> unlocks tB and tC!
    const legitDone = board1.handleAction({
      senderId: "w1",
      isLead: false,
      senderMode: "team",
      body: { action: "update", task_id: tA.id, status: "done", result_summary: "verified A", evidence_paths: ["ro/a.txt"] },
      roster: [],
    });
    assert.equal(legitDone.ok, true);
    const claimedC = board1.claimNextClaimable("w2");
    assert.equal(claimedC?.id, tC.id);
    assert.equal(claimedC?.status, "in_progress");

    // P1-6: Pinwhy SSOT immediately reflects claim ('active' + assignee='w2') AND a brand new SharedTaskBoard reconstructs 100% state!
    const g = replayPinwhy(chDir);
    assert.equal(g.nodes[tC.id]?.status, "active");
    assert.equal(g.nodes[tC.id]?.assignee, "w2");

    const boardRebuilt = new SharedTaskBoard(store);
    const rebuiltTasks = boardRebuilt.listTasks();
    assert.equal(rebuiltTasks.length, 3, "Rebuilt SharedTaskBoard must reconstruct all tasks from Pinwhy");
    assert.equal(boardRebuilt.getTask(tA.id)?.status, "done");
    assert.equal(boardRebuilt.getTask(tA.id)?.result_summary, "verified A");
    assert.deepEqual(boardRebuilt.getTask(tA.id)?.evidence_paths, ["ro/a.txt"]);
    assert.equal(boardRebuilt.getTask(tC.id)?.status, "in_progress");
    assert.equal(boardRebuilt.getTask(tC.id)?.owner, "w2");

    // P2-9: Worker spawn failure MUST NOT leave orphaned task ownership or in_progress state
    const tFail = boardRebuilt.createTask({ title: "Will fail spawn" });
    const runtime = new CollabRuntime({
      challenge: ch,
      challengeDir: chDir,
      store,
      preflight: { domain: "web", briefing: "http://127.0.0.1:8080", downloadedFiles: [] },
      slotId: 1,
      pass: 1,
      maxActiveWorkers: 2,
      getDeadlineMs: () => Date.now() + 300_000,
      getWorkerContextTokens: () => 0,
      spawnWorker: async () => {
        throw new Error("simulated_pi_crash");
      },
      concludeWorker: async () => undefined,
      cleanupWorker: async () => undefined,
    });
    const sp = await runtime.spawnMembers([{ title: "Failing Worker", task: "Try", task_id: tFail.id }]);
    assert.equal(sp.spawned[0].ok, false);
    assert.equal(boardRebuilt.getTask(tFail.id)?.status, "open");
    assert.equal(boardRebuilt.getTask(tFail.id)?.owner, undefined);
    await runtime.shutdownAll();
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("C2-11: Review P1-7 — team_fork rejects mode='clean' AND canonical path guard blocks ../ traversal, symlinks, and mailbox.jsonl", async () => {
  const chDir = makeTempDir("fruit-c2-p1-7-");
  const ch: Challenge = {
    unique_code: "clean-01",
    name: "Clean Isolation",
    description: "Verify clean fork rejection and canonical path guard",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(chDir, ch);

  try {
    fs.mkdirSync(path.join(chDir, "ro", "sub"), { recursive: true });
    fs.mkdirSync(path.join(chDir, "workers", "w1"), { recursive: true });
    fs.writeFileSync(path.join(chDir, "ro", "safe.txt"), "SAFE_CONTENT\n", "utf-8");
    fs.writeFileSync(path.join(chDir, "workers", "w1", "secret_peer.txt"), "PEER_CONTAMINATION\n", "utf-8");
    fs.writeFileSync(path.join(chDir, "mailbox.jsonl"), '{"from":"w1","content":"TEAM_SECRET"}\n', "utf-8");
    fs.symlinkSync(path.join(chDir, "workers", "w1", "secret_peer.txt"), path.join(chDir, "ro", "link_to_peer.txt"));

    // 1. Canonical path guard blocks direct, ../ normalized, symlink, .pinwhy, .control, and mailbox.jsonl while allowing safe ro/safe.txt
    assert.equal(isCleanIsolatedPath(chDir, "ro/safe.txt:1-2"), false);
    assert.equal(isCleanIsolatedPath(chDir, "ro/../workers/w1/secret_peer.txt:1-2"), true);
    assert.equal(isCleanIsolatedPath(chDir, "ro/sub/../../.pinwhy/events.jsonl"), true);
    assert.equal(isCleanIsolatedPath(chDir, "ro/link_to_peer.txt"), true);
    assert.equal(isCleanIsolatedPath(chDir, "mailbox.jsonl"), true);

    // 2. Both formatTeamInboxBlock and buildTeammateInitialPrompt filter traversal & symlink escapes in clean mode
    const mb = new CollabMailbox(chDir);
    mb.registerMember({ memberId: "w_clean", title: "Clean", mode: "clean" });
    mb.postMessage({
      from: "lead",
      to: "w_clean",
      kind: "directive",
      content: "Check safe file",
      attachments: ["ro/../workers/w1/secret_peer.txt", "ro/link_to_peer.txt", "mailbox.jsonl", "ro/safe.txt:1-2"],
    });
    const block = formatTeamInboxBlock(mb.drainUnread("w_clean"), chDir, { blockPeerWorkers: true });
    assert.match(block, /SAFE_CONTENT/);
    assert.doesNotMatch(block, /PEER_CONTAMINATION/);
    assert.doesNotMatch(block, /TEAM_SECRET/);

    const prompt = buildTeammateInitialPrompt({
      challenge: ch,
      challengeDir: chDir,
      store,
      preflight: { domain: "web", briefing: "http://127.0.0.1:8080", downloadedFiles: [] },
      workerId: "w_clean",
      workerDir: path.join(chDir, "workers", "w_clean"),
      spec: {
        title: "Clean Audit",
        task: "Inspect independently",
        mode: "clean",
        focus_files: ["ro/../workers/w1/secret_peer.txt", "ro/link_to_peer.txt", "ro/safe.txt"],
      },
      mode: "clean",
      tier: "fast",
      roster: [],
      tasks: [],
    });
    assert.match(prompt, /SAFE_CONTENT/);
    assert.doesNotMatch(prompt, /PEER_CONTAMINATION/);

    // 3. team_fork MUST reject mode="clean" at L0
    const runtime = new CollabRuntime({
      challenge: ch,
      challengeDir: chDir,
      store,
      preflight: { domain: "web", briefing: "http://127.0.0.1:8080", downloadedFiles: [] },
      slotId: 1,
      pass: 1,
      maxActiveWorkers: 2,
      getDeadlineMs: () => Date.now() + 300_000,
      getWorkerContextTokens: () => 0,
      spawnWorker: async () => {
        throw new Error("should_not_spawn_clean_fork");
      },
      concludeWorker: async () => undefined,
      cleanupWorker: async () => undefined,
    });
    const forkRes = await runtime.forkMember({
      source: "self",
      title: "Illegal Clean Fork",
      task: "Try clean fork",
      mode: "clean",
    });
    assert.equal(forkRes.ok, false);
    assert.match(forkRes.error ?? "", /team_spawn\(mode='clean'\)/);
    await runtime.shutdownAll();
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("C2-12: Review P2-10, P2-11 & P2-12 — Monotonic step artifacts across LRU resume, transient submitFlag timeout never fabricates rejection, and team_close uses 15s conclude cap", async () => {
  const chDir = makeTempDir("fruit-c2-p2-10-11-12-");
  const ch: Challenge = {
    unique_code: "misc-01",
    name: "Artifact & IPC Integrity",
    description: "Verify monotonic artifacts, transient flag errors, and team_close timeout",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(chDir, ch);

  try {
    // 1. P2-10: Monotonic stepCounter offset preserves historical step_0001_read.log across resumed worker lifecycles
    const artDir = path.join(chDir, "artifacts", "s1-p1-w2");
    fs.mkdirSync(artDir, { recursive: true });
    assert.equal(resolveNextArtifactStepOffset(artDir), 0);
    const controlCfgPath = path.join(chDir, "ctrl_w2.json");
    fs.writeFileSync(
      controlCfgPath,
      JSON.stringify({
        workerId: "s1-p1-w2",
        workerToken: "tok",
        proxyPort: 1,
        challengeDir: chDir,
        artifactsDir: path.join(chDir, "artifacts"),
        allowedTargets: [],
        forbiddenHosts: [],
      }),
      "utf-8",
    );
    const prevCfgEnv = process.env.FRUIT_WORKER_CONFIG;
    process.env.FRUIT_WORKER_CONFIG = controlCfgPath;
    try {
      const invokeLife = async (payload: string) => {
        let handler: ((ev: Record<string, unknown>) => Promise<unknown>) | undefined;
        outputAndPacing({
          on: (name: string, fn: (ev: Record<string, unknown>) => Promise<unknown>) => {
            if (name === "tool_result") handler = fn;
          },
        } as unknown as Parameters<typeof outputAndPacing>[0]);
        assert.ok(handler);
        await handler({ toolName: "read", content: [{ type: "text", text: payload }], details: {} });
      };
      // Life 1 writes >16KB -> archives step_0001_read.log
      await invokeLife("BEFORE_LIFE_1_".repeat(1500));
      // Life 2 (simulating LRU --session resume with SAME workerId) -> archives step_0002_read.log without overwriting step_0001!
      await invokeLife("AFTER_LIFE_2_".repeat(1500));
      const files = fs.readdirSync(artDir).sort();
      assert.deepEqual(files, ["step_0001_read.log", "step_0002_read.log"]);
      assert.match(fs.readFileSync(path.join(artDir, "step_0001_read.log"), "utf-8"), /^BEFORE_LIFE_1_/);
      assert.match(fs.readFileSync(path.join(artDir, "step_0002_read.log"), "utf-8"), /^AFTER_LIFE_2_/);
      assert.equal(resolveNextArtifactStepOffset(artDir), 2);
    } finally {
      if (prevCfgEnv === undefined) delete process.env.FRUIT_WORKER_CONFIG;
      else process.env.FRUIT_WORKER_CONFIG = prevCfgEnv;
    }

    // 2. P2-11: Concurrent submitFlag timeout MUST NOT return previouslyRejected=true to waiter or record rejection in store
    const submittingFlags = new Set<string>();
    const client = {
      submitFlag: async () => {
        await new Promise((r) => setTimeout(r, 25));
        throw new Error("mock_network_timeout");
      },
    } as unknown as TSecClient;
    const ipc = createWorkerIpcCallbacks({
      worker: {} as PiRpcWorker,
      workerId: "w1",
      challenge: ch,
      effectiveDomain: "web",
      isMultiFlag: false,
      store,
      client,
      proxyPort: 0,
      siblingTargetIps: () => [],
      submittingFlags,
      doomReasons: new Set(),
      log: () => undefined,
      onFlagsUpdated: () => undefined,
      extendMultiFlagDeadline: () => undefined,
      abortAllChallengeWorkers: () => undefined,
    });

    const firstP = ipc.onFlag("flag{transient_timeout_case}", "agent:submit_flag");
    const waiterP = ipc.onFlag("flag{transient_timeout_case}", "sniffer:bash");
    await assert.rejects(firstP, /mock_network_timeout/);
    const waiterRes = await waiterP;
    assert.equal(waiterRes.accepted, false);
    assert.equal(waiterRes.duplicate, false);
    assert.equal(waiterRes.previouslyRejected, undefined, "Transient timeout must NEVER fabricate previouslyRejected=true");
    assert.equal(waiterRes.transientError, true);
    assert.equal(store.getFlagStatus("flag{transient_timeout_case}"), undefined);

    // 3. P2-12: runWarmConclude applies 15s fast timeout to team_close:* reasons (matching 30s IPC contract)
    let capturedTimeoutMs = 0;
    const fakeWorker = {
      workerId: "s1-p1-w1",
      isRunning: () => true,
      wasAbortRequested: () => false,
      promptAndWait: async (_msg: string, timeoutMs?: number) => {
        capturedTimeoutMs = timeoutMs ?? 0;
        return '{"confirmed_facts":[],"dead_ends":[],"open_leads":[],"credentials":[],"internal_hosts":[]}';
      },
    } as unknown as PiRpcWorker;
    await runWarmConclude(fakeWorker, store, { allowedTargets: [], forbiddenHosts: [] }, "team_close:lead_closed");
    assert.equal(capturedTimeoutMs, 15_000, "team_close:* must use 15s fast warmConclude timeout");
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("C2-13: Review R2-1 — Cross-Pass runtime principals prevent alias collision on Pinwhy tasks AND keep mailbox.jsonl message IDs globally monotonic", async () => {
  const chDir = makeTempDir("fruit-c2-r2-1-");
  const ch: Challenge = {
    unique_code: "xpass-01",
    name: "Cross Pass Identity",
    description: "Verify pass-scoped principal isolation and monotonic mailbox IDs",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(chDir, ch);

  const makeMockRuntime = (slotId: number, pass: 1 | 2) =>
    new CollabRuntime({
      challenge: ch,
      challengeDir: chDir,
      store,
      preflight: { domain: "web", briefing: "http://127.0.0.1:8080", downloadedFiles: [] },
      slotId,
      pass,
      maxActiveWorkers: 2,
      getDeadlineMs: () => Date.now() + 300_000,
      getWorkerContextTokens: () => 1_000,
      spawnWorker: async (runtimeWid, opts) => {
        let running = true;
        return {
          workerId: runtimeWid,
          isRunning: () => running,
          getTurnCount: () => 1,
          getSessionFile: () => path.join(opts.sessionDir, `${runtimeWid}.jsonl`),
          getLastAssistantText: () => `${runtimeWid}_ok`,
          promptAndWait: async () => `${runtimeWid}_ok`,
          steer: async () => undefined,
          abort: async () => undefined,
          shutdown: async () => {
            running = false;
          },
        } as unknown as PiRpcWorker;
      },
      concludeWorker: async () => undefined,
      cleanupWorker: async (w) => w.shutdown(),
    });

  const rt1 = makeMockRuntime(1, 1);
  let rt2: CollabRuntime | null = null;
  try {
    // Pass 1 spawns w1 (principal s1-p1-w1), creates task owned by w1, posts message
    const sp1 = await rt1.spawnMembers([{ title: "P1 Worker", task: "Do P1", mode: "team" }]);
    assert.equal(sp1.spawned[0].worker_id, "w1");
    await rt1.waitEvents({ mode: "all", timeout_sec: 5 });

    const created = (await rt1.handleInternalRequest("lead", "tasks", {
      action: "create",
      title: "Pass 1 Task",
      owner: "w1",
    })) as { ok: boolean; task: { id: string; owner: string; owner_principal: string } };
    assert.equal(created.ok, true);
    assert.equal(created.task.owner, "w1");
    assert.equal(created.task.owner_principal, "s1-p1-w1");

    const msg1 = await rt1.sendMessage("w1", { to: "lead", kind: "finding", content: "P1 finding" });
    assert.equal(msg1.ok, true);
    await rt1.shutdownAll();

    // Pass 2 on the SAME challengeDir also spawns alias 'w1' (principal s2-p2-w1)
    rt2 = makeMockRuntime(2, 2);
    const sp2 = await rt2.spawnMembers([{ title: "P2 Worker", task: "Do P2", mode: "team" }]);
    assert.equal(sp2.spawned[0].worker_id, "w1");
    await rt2.waitEvents({ mode: "all", timeout_sec: 5 });

    // Pass 2 'w1' MUST NOT be allowed to finish Pass 1 'w1''s task!
    const hijack = await rt2.handleInternalRequest("w1", "tasks", {
      action: "update",
      task_id: created.task.id,
      status: "done",
      result_summary: "hijacked across passes",
    });
    assert.equal(hijack.ok, false, "Pass 2 w1 must be denied updating Pass 1 w1 task");
    assert.equal(rt2.taskBoard.getTask(created.task.id)?.status, "in_progress");

    const msg2 = await rt2.sendMessage("w1", { to: "lead", kind: "finding", content: "P2 finding" });
    assert.equal(msg2.ok, true);

    // Verify mailbox.jsonl IDs are strictly monotonic with zero duplicates and distinct principals
    const records = fs
      .readFileSync(path.join(chDir, "mailbox.jsonl"), "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { id: string; seq: number; from_principal?: string; content: string });
    const ids = records.map((r) => r.id);
    assert.equal(new Set(ids).size, ids.length, `mailbox.jsonl must have strictly unique IDs (got ${ids.join(",")})`);
    const p1Rec = records.find((r) => r.content === "P1 finding");
    const p2Rec = records.find((r) => r.content === "P2 finding");
    assert.equal(p1Rec?.from_principal, "s1-p1-w1");
    assert.equal(p2Rec?.from_principal, "s2-p2-w1");
    assert.ok((p2Rec?.seq ?? 0) > (p1Rec?.seq ?? 0));
  } finally {
    await rt1.shutdownAll();
    if (rt2) await rt2.shutdownAll();
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("C2-14: Review R2-2 & Section 4 — Multi-report pagination delivers all 5x2900-char reports intact with zero truncation drops, and passive inbox shares single delivery state with EventBus", async () => {
  const chDir = makeTempDir("fruit-c2-r2-2-");
  const ch: Challenge = {
    unique_code: "page-01",
    name: "Paginated Delivery & Unified State",
    description: "Verify 5 large reports delivered completely across pages and unified passive/wait consumption",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(chDir, ch);

  // Part A (R2-2): 5 workers each return ~2900 chars -> Lead MUST receive ALL 5 completely across paginated auto-wake turns
  let leadOnCollab: ((subPath: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>) | undefined;
  const leadPrompts: string[] = [];
  let workerIdx = 0;

  try {
    const res = await runTeamOrchestrator({
      challenge: ch,
      challengeDir: chDir,
      store,
      preflight: { domain: "web", briefing: "http://127.0.0.1:8080", downloadedFiles: [] },
      slotId: 1,
      pass: 1,
      maxActiveWorkers: 5,
      maxWarmWorkers: 6,
      pass2ForceSniper: false,
      getDeadlineMs: () => Date.now() + 300_000,
      consumeContextResetFlag: () => false,
      getWorkerContextTokens: () => 5_000,
      spawnWorker: async (wid, opts) => {
        if (opts.collabRole === "lead") {
          leadOnCollab = opts.onCollab;
          let running = true;
          return {
            workerId: wid,
            isRunning: () => running,
            wasAbortRequested: () => false,
            didLastMessageCallTools: () => false,
            getLastMessageText: () => "Noted.",
            getLastAssistantText: () => "Noted.",
            getTurnCount: () => leadPrompts.length,
            getSessionFile: () => path.join(opts.sessionDir ?? chDir, "lead.jsonl"),
            promptAndWait: async (msg: string) => {
              leadPrompts.push(msg);
              if (leadPrompts.length === 1) {
                await leadOnCollab!("spawn", {
                  workers: [1, 2, 3, 4, 5].map((i) => ({ title: `W${i}`, task: `Run ${i}`, mode: "team" })),
                });
                await new Promise((r) => setTimeout(r, 60));
              }
              return "Noted.";
            },
            abort: async () => undefined,
            shutdown: async () => {
              running = false;
            },
          } as unknown as PiRpcWorker;
        }
        const myNum = ++workerIdx;
        const body = `REPORT_W${myNum}_START_` + "X".repeat(2800) + `_REPORT_W${myNum}_END`;
        let running = true;
        return {
          workerId: wid,
          isRunning: () => running,
          getTurnCount: () => 1,
          getSessionFile: () => path.join(opts.sessionDir ?? chDir, `${wid}.jsonl`),
          getLastAssistantText: () => body,
          promptAndWait: async () => body,
          steer: async () => undefined,
          abort: async () => undefined,
          shutdown: async () => {
            running = false;
          },
        } as unknown as PiRpcWorker;
      },
      concludeWorker: async () => undefined,
      cleanupWorker: async (w) => w.shutdown(),
      onWorkerErrorTag: () => undefined,
      onUiPhase: () => undefined,
      log: () => undefined,
      recordEvent: () => undefined,
    });

    assert.equal(res.exitReason, "completed");
    assert.ok(leadPrompts.length >= 3, `Expected paginated multi-turn wake for 5x2900 reports (got ${leadPrompts.length} prompts)`);
    const combined = leadPrompts.slice(1).join("\n");
    for (let i = 1; i <= 5; i++) {
      assert.match(combined, new RegExp(`REPORT_W${i}_START_`), `Lead missing start of w${i} report`);
      assert.match(combined, new RegExp(`_REPORT_W${i}_END`), `Lead received truncated/missing end of w${i} report`);
    }

    // Part B (Section Four): Passive inbox consumption marks linked worker_idle event consumed too (zero dual-state!)
    const chDir2 = makeTempDir("fruit-c2-unified-state-");
    const store2 = new ChallengeStateStore(chDir2, ch);
    const rt = new CollabRuntime({
      challenge: ch,
      challengeDir: chDir2,
      store: store2,
      preflight: { domain: "web", briefing: "http://127.0.0.1:8080", downloadedFiles: [] },
      slotId: 1,
      pass: 1,
      maxActiveWorkers: 2,
      getDeadlineMs: () => Date.now() + 300_000,
      getWorkerContextTokens: () => 1_000,
      spawnWorker: async (runtimeWid, opts) => {
        let running = true;
        return {
          workerId: runtimeWid,
          isRunning: () => running,
          getTurnCount: () => 1,
          getSessionFile: () => path.join(opts.sessionDir, `${runtimeWid}.jsonl`),
          getLastAssistantText: () => "PASSIVE_ONCE_REPORT",
          promptAndWait: async () => "PASSIVE_ONCE_REPORT",
          steer: async () => undefined,
          abort: async () => undefined,
          shutdown: async () => { running = false; },
        } as unknown as PiRpcWorker;
      },
      concludeWorker: async () => undefined,
      cleanupWorker: async (w) => w.shutdown(),
    });
    try {
      await rt.spawnMembers([{ title: "Solo", task: "Work", mode: "team" }]);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(rt.hasPendingLeadUpdates(), true);
      const passive = (await rt.handleInternalRequest("lead", "inbox", {})) as { count: number; formatted: string };
      assert.equal(passive.count, 1);
      assert.match(passive.formatted, /PASSIVE_ONCE_REPORT/);
      assert.equal(rt.hasPendingLeadUpdates(), false, "Passive inbox drain must clear linked EventBus worker_idle pending state");
      const nextWait = await rt.waitEvents({ mode: "any", timeout_sec: 1 });
      assert.equal(nextWait.woke_by, "no_running_workers");
      assert.equal(nextWait.events.length, 0, "Already passively read report must NOT be re-delivered via waitEvents");
      assert.equal(nextWait.unread_messages.length, 0);
    } finally {
      await rt.shutdownAll();
      fs.rmSync(chDir2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("C2-15: Review R2-3 & R2-4 — Two-phase in-flight steer prevents duplicate delivery during concurrent inbox drain AND task-bind failure aborts launch cleanly", async () => {
  const chDir = makeTempDir("fruit-c2-r2-3-4-");
  const ch: Challenge = {
    unique_code: "steer-bind-01",
    name: "In-flight Steer & Task Bind",
    description: "Verify zero duplicate urgent delivery and task-bind rollback",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(chDir, ch);

  // Part A (R2-3): Pause steer() RPC while concurrent inbox drain runs
  let holdTurnResolve: (() => void) | null = null;
  let releaseSteerResolve: (() => void) | null = null;
  let steerSeen = "";
  const rt1 = new CollabRuntime({
    challenge: ch,
    challengeDir: chDir,
    store,
    preflight: { domain: "web", briefing: "http://127.0.0.1:8080", downloadedFiles: [] },
    slotId: 1,
    pass: 1,
    maxActiveWorkers: 2,
    getDeadlineMs: () => Date.now() + 300_000,
    getWorkerContextTokens: () => 1_000,
    spawnWorker: async (runtimeWid, opts) => {
      let running = true;
      return {
        workerId: runtimeWid,
        isRunning: () => running,
        getTurnCount: () => 1,
        getSessionFile: () => path.join(opts.sessionDir, `${runtimeWid}.jsonl`),
        getLastAssistantText: () => "ok",
        promptAndWait: async () => {
          await new Promise<void>((r) => { holdTurnResolve = r; });
          return "ok";
        },
        steer: async (text: string) => {
          steerSeen = text;
          await new Promise<void>((r) => { releaseSteerResolve = r; });
        },
        abort: async () => { holdTurnResolve?.(); },
        shutdown: async () => { running = false; },
      } as unknown as PiRpcWorker;
    },
    concludeWorker: async () => undefined,
    cleanupWorker: async (w) => w.shutdown(),
  });

  try {
    await rt1.spawnMembers([{ title: "Runner", task: "Work", mode: "team" }]);
    await rt1.sendMessage("lead", { to: "w1", kind: "directive", content: "ORDINARY_FIRST" });
    const steerPromise = rt1.sendMessage("lead", { to: "w1", kind: "directive", content: "URGENT_IN_FLIGHT", urgent: true });
    await new Promise((r) => setTimeout(r, 15));
    // While steer() is still awaiting confirmation, w1 concurrently drains inbox on tool_result!
    const concurrentInbox = (await rt1.handleInternalRequest("w1", "inbox", {})) as { messages: Array<{ content: string }> };
    assert.deepEqual(
      concurrentInbox.messages.map((m) => m.content),
      ["ORDINARY_FIRST"],
      "Concurrent inbox drain MUST NOT duplicate in-flight urgent steer message",
    );
    releaseSteerResolve?.();
    const steerRes = await steerPromise;
    assert.deepEqual(steerRes.delivered, ["w1:steered_live"]);
    assert.match(steerSeen, /URGENT_IN_FLIGHT/);
    assert.deepEqual(rt1.mailbox.peekUnread("w1"), []);
  } finally {
    releaseSteerResolve?.();
    holdTurnResolve?.();
    await rt1.shutdownAll();
  }

  // Part B (R2-4): Dependency re-opens during spawnWorker handshake -> task bind fails -> launch aborts, cleans up, promptCalls === 0
  let releaseHandshake: (() => void) | null = null;
  let promptCalls = 0;
  let cleanupCalls = 0;
  const rt2 = new CollabRuntime({
    challenge: ch,
    challengeDir: chDir,
    store,
    preflight: { domain: "web", briefing: "http://127.0.0.1:8080", downloadedFiles: [] },
    slotId: 1,
    pass: 1,
    maxActiveWorkers: 2,
    getDeadlineMs: () => Date.now() + 300_000,
    getWorkerContextTokens: () => 0,
    spawnWorker: async (runtimeWid, opts) => {
      await new Promise<void>((r) => { releaseHandshake = r; });
      let running = true;
      return {
        workerId: runtimeWid,
        isRunning: () => running,
        getTurnCount: () => 0,
        getSessionFile: () => path.join(opts.sessionDir, `${runtimeWid}.jsonl`),
        getLastAssistantText: () => "",
        promptAndWait: async () => { promptCalls += 1; return "bad"; },
        steer: async () => undefined,
        abort: async () => undefined,
        shutdown: async () => { running = false; },
      } as unknown as PiRpcWorker;
    },
    concludeWorker: async () => undefined,
    cleanupWorker: async (w) => { cleanupCalls += 1; await w.shutdown(); },
  });

  try {
    const dep = rt2.taskBoard.createTask({ title: "Dep A" });
    rt2.taskBoard.updateTask(dep.id, { status: "done" });
    const targetTask = rt2.taskBoard.createTask({ title: "Target B", blocked_by: [dep.id] });
    assert.equal(targetTask.status, "open");

    const spawnP = rt2.spawnMembers([{ title: "Task B Worker", task: "Do B", task_id: targetTask.id }]);
    await new Promise((r) => setTimeout(r, 15));
    // Re-open Dep A while handshake is in-flight so Target B becomes blocked!
    rt2.taskBoard.updateTask(dep.id, { status: "open" });
    assert.equal(rt2.taskBoard.getTask(targetTask.id)?.status, "blocked");
    releaseHandshake?.();

    const spRes = await spawnP;
    assert.equal(spRes.spawned[0].ok, false, "Spawn MUST fail when post-handshake task bind fails");
    assert.equal(promptCalls, 0, "Worker must NEVER receive a prompt when task bind fails");
    assert.equal(cleanupCalls, 1, "Spawned process must be cleaned up immediately on task bind failure");
    assert.equal(rt2.taskBoard.getTask(targetTask.id)?.status, "blocked");
    assert.equal(rt2.getStats().spawns, 0);
  } finally {
    releaseHandshake?.();
    await rt2.shutdownAll();
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("C2-16: Review R2-5 & R2-9 — Closing processes stay counted in physical maxWarmWorkers until cleanup finishes AND closeMember honors end-to-end budget", async () => {
  const chDir = makeTempDir("fruit-c2-r2-5-9-");
  const ch: Challenge = {
    unique_code: "close-cap-01",
    name: "Physical Warm Cap & Close Budget",
    description: "Verify closing process occupies warm cap and closeMember stays within budget",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(chDir, ch);

  // Part A (R2-5): maxWarmWorkers=1; closeMember(w1) paused in abort; concurrent spawnMembers(w2) MUST wait until w1 physically cleans up!
  let livePhysical = 0;
  let maxLivePhysical = 0;
  let releaseAbortW1: (() => void) | null = null;
  let holdW1Turn: (() => void) | null = null;
  let holdW2Turn: (() => void) | null = null;
  const rt1 = new CollabRuntime({
    challenge: ch,
    challengeDir: chDir,
    store,
    preflight: { domain: "web", briefing: "http://127.0.0.1:8080", downloadedFiles: [] },
    slotId: 1,
    pass: 1,
    maxActiveWorkers: 1,
    maxWarmWorkers: 1,
    getDeadlineMs: () => Date.now() + 300_000,
    getWorkerContextTokens: () => 1_000,
    spawnWorker: async (runtimeWid, opts) => {
      livePhysical += 1;
      maxLivePhysical = Math.max(maxLivePhysical, livePhysical);
      let running = true;
      return {
        workerId: runtimeWid,
        isRunning: () => running,
        getTurnCount: () => 1,
        getSessionFile: () => path.join(opts.sessionDir, `${runtimeWid}.jsonl`),
        getLastAssistantText: () => "ok",
        promptAndWait: async () => {
          if (runtimeWid.endsWith("-w1")) {
            await new Promise<void>((r) => { holdW1Turn = r; });
          } else {
            await new Promise<void>((r) => { holdW2Turn = r; });
          }
          return "ok";
        },
        steer: async () => undefined,
        abort: async () => {
          if (runtimeWid.endsWith("-w1")) {
            await new Promise<void>((r) => { releaseAbortW1 = r; });
            holdW1Turn?.();
          } else {
            holdW2Turn?.();
          }
        },
        shutdown: async () => {
          if (running) {
            running = false;
            livePhysical -= 1;
          }
        },
      } as unknown as PiRpcWorker;
    },
    concludeWorker: async () => undefined,
    cleanupWorker: async (w) => w.shutdown(),
  });

  try {
    await rt1.spawnMembers([{ title: "W1", task: "Hold", mode: "team" }]);
    const closeP = rt1.closeMember("w1", "lead_closed");
    await new Promise((r) => setTimeout(r, 15));
    // While w1's abort is pending, physical live is 1, snapshot MUST expose status="closing", AND reported warm MUST still be 1!
    assert.equal(livePhysical, 1);
    assert.equal(rt1.listMemberSnapshots().find((m) => m.worker_id === "w1")?.status, "closing");
    assert.equal(rt1.getStats().warm, 1, "Closing worker must still count toward physical warm capacity");

    const spawnW2P = rt1.spawnMembers([{ title: "W2", task: "After close", mode: "team" }]);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(livePhysical, 1, "W2 must NOT spawn physically while W1 is still closing at maxWarmWorkers=1");

    releaseAbortW1?.();
    await closeP;
    const spW2 = await spawnW2P;
    assert.equal(spW2.spawned[0].ok, true);
    assert.equal(maxLivePhysical, 1, "Physical live warm process count must NEVER exceed maxWarmWorkers=1");
  } finally {
    releaseAbortW1?.();
    holdW1Turn?.();
    holdW2Turn?.();
    await rt1.shutdownAll();
  }

  // Part B (R2-9 + P1-2): End-to-end closeMember budget holds when abort/activeTurn/cleanup stall AND never invokes racy LLM concludeWorker!
  let concludeCalls = 0;
  const rt2 = new CollabRuntime({
    challenge: ch,
    challengeDir: chDir,
    store,
    preflight: { domain: "web", briefing: "http://127.0.0.1:8080", downloadedFiles: [] },
    slotId: 1,
    pass: 1,
    maxActiveWorkers: 1,
    closeBudgetMs: 260,
    getDeadlineMs: () => Date.now() + 300_000,
    getWorkerContextTokens: () => 1_000,
    spawnWorker: async (runtimeWid, opts) => {
      let running = true;
      return {
        workerId: runtimeWid,
        isRunning: () => running,
        getTurnCount: () => 4,
        getSessionFile: () => path.join(opts.sessionDir, `${runtimeWid}.jsonl`),
        getLastAssistantText: () => "ok",
        promptAndWait: async () => new Promise<string>(() => undefined),
        steer: async () => undefined,
        abort: async () => new Promise<void>(() => undefined),
        shutdown: async () => { running = false; },
      } as unknown as PiRpcWorker;
    },
    concludeWorker: async () => {
      concludeCalls += 1;
      await new Promise<void>(() => undefined);
    },
    cleanupWorker: async () => new Promise<void>(() => undefined),
  });

  // withBoundedTimeout uses .unref() per AGENTS.md; keep one ref'd guard handle alive for this micro-test so Node waits for the 260ms budget
  const loopGuard = setTimeout(() => undefined, 2_000);
  try {
    await rt2.spawnMembers([{ title: "Stalled", task: "Hang", mode: "team" }]);
    const t0 = Date.now();
    const closeRes = await rt2.closeMember("w1", "hang_test");
    const elapsedMs = Date.now() - t0;
    assert.equal(closeRes.ok, false, "Stalled cleanup MUST NOT fabricate ok=true");
    assert.equal(closeRes.status, "close_unconfirmed", "Stalled cleanup MUST enter close_unconfirmed instead of closed");
    assert.match(closeRes.close_error ?? "", /cleanup_timeout_after_/);
    assert.equal(rt2.listMemberSnapshots().find((m) => m.worker_id === "w1")?.status, "close_unconfirmed");
    assert.equal(rt2.getStats().warm, 1, "close_unconfirmed worker MUST stay counted in physical warm pool");
    assert.ok(elapsedMs < 650, `End-to-end closeMember must stay within closeBudgetMs=260 (took ${elapsedMs}ms)`);
    assert.equal(concludeCalls, 0, "closeMember must NOT invoke racy LLM concludeWorker during shutdown");
  } finally {
    clearTimeout(loopGuard);
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("C2-17: Review R2-6 & R2-8 — DAG rejects unknown blocked_by & protects pre-assigned owner from claim; clean isolation covers mailbox.jsonl across file tools and bash", () => {
  const chDir = makeTempDir("fruit-c2-r2-6-8-");
  const ch: Challenge = {
    unique_code: "dag-clean-01",
    name: "DAG & Complete Clean Isolation",
    description: "Verify unknown dependency rejection, owner protection, and mailbox.jsonl isolation",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(chDir, ch);

  try {
    const board = new SharedTaskBoard(store);
    // R2-6a: Unknown blocked_by dependency IDs MUST be explicitly rejected (never silently dropped)
    assert.throws(() => board.createTask({ title: "Bad Dep", blocked_by: ["missing-dep-id"] }), /Unknown blocked_by/);
    const createViaAction = board.handleAction({
      senderId: "lead",
      isLead: true,
      body: { action: "create", title: "Bad Dep Action", blocked_by: ["nonexistent-99"] },
      roster: [],
    });
    assert.equal(createViaAction.ok, false);

    // R2-6b: Pre-assigned owner on a blocked claimable task is protected from being stolen by another worker after unblock
    const t1 = board.createTask({ title: "Prereq" });
    const t2 = board.createTask({ title: "Reserved for w1", owner: "w1", owner_principal: "s1-p1-w1", blocked_by: [t1.id], claimable: true });
    assert.equal(t2.status, "blocked");
    assert.equal(t2.owner, "w1");
    board.updateTask(t1.id, { status: "done" });
    assert.equal(board.getTask(t2.id)?.status, "open");
    assert.equal(board.claimNextClaimable("w2", "s1-p1-w2"), null, "w2 MUST NOT steal task pre-assigned to w1");
    const claimedByOwner = board.claimNextClaimable("w1", "s1-p1-w1");
    assert.equal(claimedByOwner?.id, t2.id);

    // R2-8: Clean isolation covers mailbox.jsonl, .pinwhy/, .control/, and peer workers/ across file tools AND bash commands
    const ownDir = path.join(chDir, "workers", "s1-p1-w_clean");
    const peerDir = path.join(chDir, "workers", "s1-p1-w1");
    fs.mkdirSync(path.join(chDir, "ro"), { recursive: true });
    fs.mkdirSync(ownDir, { recursive: true });
    fs.mkdirSync(peerDir, { recursive: true });
    fs.writeFileSync(path.join(chDir, "mailbox.jsonl"), '{"id":"msg-1"}\n', "utf-8");
    fs.writeFileSync(path.join(chDir, "ro", "safe.txt"), "ok\n", "utf-8");
    fs.writeFileSync(path.join(ownDir, "mine.txt"), "mine\n", "utf-8");
    fs.symlinkSync(path.join(chDir, "mailbox.jsonl"), path.join(chDir, "ro", "mail_link.txt"));

    assert.equal(isPeerIsolatedFilePath("../../mailbox.jsonl", chDir, ownDir), true);
    assert.equal(isPeerIsolatedFilePath(path.join(chDir, "mailbox.jsonl"), chDir, ownDir), true);
    assert.equal(isPeerIsolatedFilePath(path.join(chDir, "ro", "mail_link.txt"), chDir, ownDir), true);
    assert.equal(isPeerIsolatedFilePath("../s1-p1-w1/notes.txt", chDir, ownDir), true);
    assert.equal(isPeerIsolatedFilePath("../../.pinwhy/events.jsonl", chDir, ownDir), true);
    assert.equal(isPeerIsolatedFilePath("mine.txt", chDir, ownDir), false);
    assert.equal(isPeerIsolatedFilePath(path.join(chDir, "ro", "safe.txt"), chDir, ownDir), false);

    assert.equal(hasPeerIsolatedCommandReference("cat ../../mailbox.jsonl", "s1-p1-w_clean"), true);
    assert.equal(hasPeerIsolatedCommandReference("grep w1 mailbox.jsonl", "s1-p1-w_clean"), true);
    assert.equal(hasPeerIsolatedCommandReference("cat ro/safe.txt", "s1-p1-w_clean"), false);
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("C2-18: Review R2-7 — HTTP 503 platform response is treated as transientError and NEVER persisted as rejected", async () => {
  const chDir = makeTempDir("fruit-c2-r2-7-");
  const ch: Challenge = {
    unique_code: "http503-01",
    name: "HTTP 503 Verdict Integrity",
    description: "Ensure 5xx/429 responses never persist permanent rejected status",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(chDir, ch);

  let serverHits = 0;
  const server = http.createServer((_req, res) => {
    serverHits += 1;
    res.writeHead(503, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ message: "upstream temporarily unavailable" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  try {
    const client = new TSecClient({ baseUrl: `http://127.0.0.1:${port}`, token: "tok", hosted: false });
    const submittingFlags = new Set<string>();
    const ipc = createWorkerIpcCallbacks({
      worker: {} as PiRpcWorker,
      workerId: "w1",
      challenge: ch,
      effectiveDomain: "web",
      isMultiFlag: false,
      store,
      client,
      proxyPort: 0,
      siblingTargetIps: () => [],
      submittingFlags,
      doomReasons: new Set(),
      log: () => undefined,
      onFlagsUpdated: () => undefined,
      extendMultiFlagDeadline: () => undefined,
      abortAllChallengeWorkers: () => undefined,
    });

    const [r1, r2] = await Promise.all([
      ipc.onFlag("flag{http_503_transient}", "agent:submit_flag"),
      ipc.onFlag("flag{http_503_transient}", "sniffer:bash"),
    ]);
    assert.equal(r1.accepted, false);
    assert.equal(r1.transientError, true);
    assert.equal(r1.previouslyRejected, undefined);
    assert.equal(r2.accepted, false);
    assert.equal(r2.transientError, true);
    assert.equal(r2.previouslyRejected, undefined);
    assert.equal(store.getFlagStatus("flag{http_503_transient}"), undefined, "HTTP 503 must NEVER persist rejected status");

    // Subsequent retry hits the server again instead of short-circuiting with fake previouslyRejected=true
    const r3 = await ipc.onFlag("flag{http_503_transient}", "agent:submit_flag");
    assert.equal(r3.transientError, true);
    assert.equal(r3.previouslyRejected, undefined);
    assert.ok(serverHits >= 2, `Expected retry to reach platform again (hits=${serverHits})`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("C2-19: Live Review P1-1 & P1-4 — Explicit turn_outcome separates completed/max_turns/aborted/empty AND oversized reports archive full text with truncation metadata", async () => {
  const chDir = makeTempDir("fruit-c2-p1-1-4-live-");
  const ch: Challenge = {
    unique_code: "outcome-01",
    name: "Turn Outcome & Truncation Honesty",
    description: "Verify honest idle turn outcomes and lossless oversized report archiving",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(chDir, ch);

  const longReport = `HEAD_MARKER_${"A".repeat(3_400)}_TAIL_VERBATIM_END`;
  const runtime = new CollabRuntime({
    challenge: ch,
    challengeDir: chDir,
    store,
    preflight: { domain: "web", briefing: "http://127.0.0.1:8080", downloadedFiles: [] },
    slotId: 1,
    pass: 1,
    maxActiveWorkers: 4,
    getDeadlineMs: () => Date.now() + 300_000,
    getWorkerContextTokens: () => 50_000,
    spawnWorker: async (runtimeWid, opts) => {
      let running = true;
      const isW1 = runtimeWid.endsWith("-w1");
      const isW2 = runtimeWid.endsWith("-w2");
      const isW3 = runtimeWid.endsWith("-w3");
      return {
        workerId: runtimeWid,
        isRunning: () => running,
        getTurnCount: () => (isW2 ? 80 : 3),
        getSessionFile: () => path.join(opts.sessionDir, `${runtimeWid}.jsonl`),
        didHitMaxTurns: () => isW2,
        getLastStopReason: () => (isW2 || isW3 ? "aborted" : "stop"),
        wasAbortRequested: () => isW2 || isW3,
        getLastAssistantText: () => (isW1 ? longReport : isW2 ? "partial work before cap" : ""),
        promptAndWait: async () => (isW1 ? longReport : isW2 ? "partial work before cap" : ""),
        steer: async () => undefined,
        abort: async () => undefined,
        shutdown: async () => { running = false; },
      } as unknown as PiRpcWorker;
    },
    cleanupWorker: async (w) => w.shutdown(),
  });

  try {
    await runtime.spawnMembers([
      { title: "Long Normal", task: "Do 1", mode: "team" },
      { title: "Hit Max Turns", task: "Do 2", mode: "team" },
      { title: "Aborted Mid-Run", task: "Do 3", mode: "team" },
      { title: "Empty Stop", task: "Do 4", mode: "team" },
    ]);
    await runtime.waitEvents({ mode: "all", timeout_sec: 5 });

    const snaps = Object.fromEntries(runtime.listMemberSnapshots().map((m) => [m.worker_id, m]));
    assert.equal(snaps.w1.last_turn_outcome, "completed");
    assert.equal(snaps.w1.last_report_truncated, true);
    assert.ok(snaps.w1.last_report_path, "Oversized report must persist full_report_path");
    assert.equal(
      fs.readFileSync(path.join(chDir, snaps.w1.last_report_path!), "utf-8"),
      longReport,
      "Archived report file must contain complete untruncated text",
    );
    assert.equal(snaps.w2.last_turn_outcome, "max_turns");
    assert.equal(snaps.w3.last_turn_outcome, "aborted");
    assert.equal(snaps.w4.last_turn_outcome, "empty");

    // Verify persisted mailbox.jsonl carries honest turn_outcome + truncation metadata
    const persisted = fs
      .readFileSync(runtime.mailbox.getMailboxPath(), "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const byFrom = Object.fromEntries(persisted.map((m) => [String(m.from), m]));
    assert.equal(byFrom.w1.turn_outcome, "completed");
    assert.equal(byFrom.w1.truncated, true);
    assert.equal(byFrom.w1.raw_chars, longReport.length);
    assert.equal(byFrom.w2.turn_outcome, "max_turns");
    assert.equal(byFrom.w2.stop_reason, "aborted");
    assert.equal(byFrom.w3.turn_outcome, "aborted");
    assert.equal(byFrom.w4.turn_outcome, "empty");

    // Regular oversized team_message also archives lossless full text instead of silent slicing
    const oversizedMsg = `DIRECTIVE_${"Z".repeat(3_500)}_END`;
    const sendRes = await runtime.sendMessage("lead", { to: "w1", kind: "directive", content: oversizedMsg });
    assert.equal(sendRes.ok, true);
    assert.equal(sendRes.truncated, true);
    assert.equal(sendRes.raw_chars, oversizedMsg.length);
    assert.ok(sendRes.full_report_path);
    assert.equal(fs.readFileSync(path.join(chDir, sendRes.full_report_path!), "utf-8"), oversizedMsg);
  } finally {
    await runtime.shutdownAll();
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("C2-20: Live Review P1-3 — Broadcast to='all' with only clean members or messaging permanently closed targets returns ok=false with zero dead letters", async () => {
  const chDir = makeTempDir("fruit-c2-p1-3-live-");
  const ch: Challenge = {
    unique_code: "delivery-01",
    name: "Honest Delivery Semantics",
    description: "Ensure zero-recipient broadcasts and offline targets never report ok=true",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
  const store = new ChallengeStateStore(chDir, ch);

  const holdByWorker = new Map<string, () => void>();
  const runtime = new CollabRuntime({
    challenge: ch,
    challengeDir: chDir,
    store,
    preflight: { domain: "web", briefing: "http://127.0.0.1:8080", downloadedFiles: [] },
    slotId: 1,
    pass: 2,
    maxActiveWorkers: 3,
    getDeadlineMs: () => Date.now() + 300_000,
    getWorkerContextTokens: () => 10_000,
    spawnWorker: async (runtimeWid, opts) => {
      let running = true;
      return {
        workerId: runtimeWid,
        isRunning: () => running,
        getTurnCount: () => 1,
        getSessionFile: () => path.join(opts.sessionDir, `${runtimeWid}.jsonl`),
        getLastAssistantText: () => "ok",
        promptAndWait: async () => {
          await new Promise<void>((r) => { holdByWorker.set(runtimeWid, r); });
          return "ok";
        },
        steer: async () => undefined,
        abort: async () => {
          holdByWorker.get(runtimeWid)?.();
          holdByWorker.delete(runtimeWid);
        },
        shutdown: async () => { running = false; },
      } as unknown as PiRpcWorker;
    },
    cleanupWorker: async (w) => w.shutdown(),
  });

  try {
    // 1. Exact bctf2026-23 Pass 2 scenario: Lead spawns clean w1 & w2, then broadcasts to="all"
    await runtime.spawnMembers([
      { title: "Clean 1", task: "Recon 1", mode: "clean" },
      { title: "Clean 2", task: "Recon 2", mode: "clean" },
    ]);
    const deadBroadcast = await runtime.sendMessage("lead", { to: "all", kind: "directive", content: "MAJOR BREAKTHROUGH" });
    assert.equal(deadBroadcast.ok, false, "to='all' with zero team-mode recipients MUST fail instead of returning ok=true");
    assert.match(deadBroadcast.error ?? "", /w1.*w2|clean-mode/i);
    assert.equal(runtime.mailbox.getMessageCount(), 0, "Rejected broadcast must NOT write a dead letter to mailbox.jsonl");

    // 2. Explicitly close w1, then attempt direct message to permanently closed w1 -> rejected with ok=false
    await runtime.closeMember("w1", "done");
    const closedDirect = await runtime.sendMessage("lead", { to: "w1", kind: "directive", content: "Are you there?" });
    assert.equal(closedDirect.ok, false);
    assert.deepEqual(closedDirect.undelivered, ["w1:offline"]);
    assert.equal(runtime.mailbox.getMessageCount(), 0);

    // 3. Spawn a team-mode w3 -> broadcast now succeeds and delivers strictly to live team member w3
    await runtime.spawnMembers([{ title: "Team 3", task: "Work 3", mode: "team" }]);
    const okBroadcast = await runtime.sendMessage("lead", { to: "all", kind: "directive", content: "Team update" });
    assert.equal(okBroadcast.ok, true);
    assert.deepEqual(okBroadcast.delivered, ["w3:queued_for_next_tool_result"]);
  } finally {
    for (const r of holdByWorker.values()) r();
    holdByWorker.clear();
    await runtime.shutdownAll();
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("C2-21: Runtime-log bypass closure, '/workers' API route false-positive fix, and Pass 2 clean-reset granularity", () => {
  const chDir = makeTempDir("fruit-c2-isolation-live-");
  try {
    const roDir = path.join(chDir, "ro");
    const artDir = path.join(chDir, "artifacts");
    const p1LeadDir = path.join(chDir, "workers", "s1-p1-lead");
    const p2LeadDir = path.join(chDir, "workers", "s1-p2-lead");
    const p2W1Dir = path.join(chDir, "workers", "s1-p2-w1");
    const p2CleanDir = path.join(chDir, "workers", "s1-p2-w2");
    for (const d of [roDir, artDir, p1LeadDir, p2LeadDir, p2W1Dir, p2CleanDir, path.join(chDir, ".pinwhy"), path.join(p1LeadDir, ".pi-sessions")]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.writeFileSync(path.join(chDir, "trace.jsonl"), '{"type":"agent_start"}\n');
    fs.writeFileSync(path.join(chDir, "llm_proxy.jsonl"), '{"status":200}\n');
    fs.writeFileSync(path.join(chDir, "assets.json"), '{"flags":[]}\n');
    fs.writeFileSync(path.join(chDir, ".pinwhy", "events.jsonl"), '{}\n');
    fs.writeFileSync(path.join(roDir, "app.py"), "print(1)\n");
    fs.writeFileSync(path.join(artDir, "live_s1-p1-w1.md"), "pass1\n");
    fs.writeFileSync(path.join(artDir, "report_s1-p2-w1_1.md"), "pass2\n");
    fs.writeFileSync(path.join(artDir, "pinwhy_snapshot.md"), "snap\n");
    fs.writeFileSync(path.join(p1LeadDir, "admin.html"), "<html/>\n");
    fs.writeFileSync(path.join(p1LeadDir, ".pi-sessions", "s.jsonl"), "{}\n");
    fs.writeFileSync(path.join(p2W1Dir, "out.txt"), "pass2_out\n");

    // 1. Layer 1 blocks trace.jsonl, llm_proxy.jsonl, .pi-sessions/ for ALL workers/leads, while allowing target URLs
    assert.equal(isHarnessInternalPath(path.join(chDir, "trace.jsonl"), chDir, p2W1Dir), true);
    assert.equal(isHarnessInternalPath("../../llm_proxy.jsonl", chDir, p2W1Dir), true);
    assert.equal(isHarnessInternalPath(path.join(p1LeadDir, ".pi-sessions", "s.jsonl"), chDir, p2W1Dir), true);
    assert.equal(isHarnessInternalPath(path.join(roDir, "app.py"), chDir, p2W1Dir), false);
    assert.equal(checkCommandScope("grep foo ../../trace.jsonl", { proxyPort: 9999 }).forbidden, true);
    assert.equal(checkCommandScope("cat llm_proxy.jsonl", { proxyPort: 9999 }).forbidden, true);
    assert.equal(checkCommandScope("ls .pi-sessions/", { proxyPort: 9999 }).forbidden, true);
    assert.equal(checkCommandScope("curl http://10.0.0.5/trace.jsonl", { proxyPort: 9999 }).forbidden, false);

    // 2. Exact bctf2026-23 false-positive regression: relative API paths "/workers", "/v1/workers", "/api/v1/workers" MUST pass
    const apiScanCmd = `cd ${p2LeadDir}; python3 - <<'EOF'\npaths=["/workers","/v1/workers","/api/v1/workers"]\nprint(paths)\nEOF`;
    assert.equal(
      hasPeerIsolatedCommandReference(apiScanCmd, "s1-p2-lead", { challengeDir: chDir, allowWorkerPrefix: "s1-p2-" }),
      false,
      "Relative web API paths like '/workers' and '/v1/workers' must NOT trigger clean_isolation_block",
    );

    // 3. Pass 2 Lead (allowWorkerPrefix="s1-p2-") blocks Pass 1 workers & Pass 1 artifacts, but ALLOWS its own Pass 2 teammates!
    assert.equal(
      isPeerIsolatedFilePath(path.join(p2W1Dir, "out.txt"), chDir, p2LeadDir, { allowWorkerPrefix: "s1-p2-" }),
      false,
    );
    assert.equal(
      isPeerIsolatedFilePath(path.join(artDir, "report_s1-p2-w1_1.md"), chDir, p2LeadDir, { allowWorkerPrefix: "s1-p2-" }),
      false,
    );
    assert.equal(
      isPeerIsolatedFilePath(path.join(p1LeadDir, "admin.html"), chDir, p2LeadDir, { allowWorkerPrefix: "s1-p2-" }),
      true,
    );
    assert.equal(
      isPeerIsolatedFilePath(path.join(artDir, "live_s1-p1-w1.md"), chDir, p2LeadDir, { allowWorkerPrefix: "s1-p2-" }),
      true,
    );
    assert.equal(
      hasPeerIsolatedCommandReference(`cat ${artDir}/live_s1-p1-w1.md`, "s1-p2-lead", { challengeDir: chDir, allowWorkerPrefix: "s1-p2-" }),
      true,
    );
    assert.equal(
      hasPeerIsolatedCommandReference(`C=${chDir}; grep foo $C/workers`, "s1-p2-lead", { challengeDir: chDir, allowWorkerPrefix: "s1-p2-" }),
      true,
    );

    // 3b. Pass 2 Lead regression: allow reading own/same-pass relative paths & artifacts after cd to challengeDir,
    // while strictly blocking bare directory listing (ls artifacts/ / ls workers/) and mixed-clause bypasses!
    assert.equal(
      hasPeerIsolatedCommandReference(
        `cd ${chDir} && ls -la ro/ workers/s1-p2-lead/ 2>/dev/null; cat assets.json`,
        "s1-p2-lead",
        { challengeDir: chDir, allowWorkerPrefix: "s1-p2-" },
      ),
      false,
      "Pass 2 Lead cd to challengeDir + ls own relative workers/s1-p2-lead/ MUST be allowed",
    );
    assert.equal(
      hasPeerIsolatedCommandReference(
        `cd ${chDir} && tail -40 artifacts/live_s1-p2-w1.md 2>/dev/null; tail -30 artifacts/exec_team_s1-p2-w2.md 2>/dev/null`,
        "s1-p2-lead",
        { challengeDir: chDir, allowWorkerPrefix: "s1-p2-" },
      ),
      false,
      "Pass 2 Lead reading same-pass artifacts/live_s1-p2-* & exec_team_s1-p2-* MUST be allowed",
    );
    assert.equal(
      hasPeerIsolatedCommandReference(
        `tail -40 ../../artifacts/live_s1-p2-w1.md`,
        "s1-p2-lead",
        { challengeDir: chDir, allowWorkerPrefix: "s1-p2-" },
      ),
      false,
      "Pass 2 Lead reading relative ../../artifacts/live_s1-p2-* MUST be allowed",
    );
    assert.equal(
      hasPeerIsolatedCommandReference(
        `cd ${chDir} && sed -n '1,20p' artifacts/msg_18_s1-p2-w2.md; ls artifacts/ | head`,
        "s1-p2-lead",
        { challengeDir: chDir, allowWorkerPrefix: "s1-p2-" },
      ),
      true,
      "Mixed command appending bare `ls artifacts/` MUST stay blocked",
    );
    assert.equal(
      hasPeerIsolatedCommandReference(
        `cd ${p2LeadDir} && ls ../../artifacts/`,
        "s1-p2-lead",
        { challengeDir: chDir, allowWorkerPrefix: "s1-p2-" },
      ),
      true,
      "Bypass attempt mixing own /workers/s1-p2-lead with `ls ../../artifacts/` MUST stay blocked",
    );
    assert.equal(
      hasPeerIsolatedCommandReference(
        `ls ${chDir}/workers/s1-p2-w1/out.txt; ls ${chDir}/workers/`,
        "s1-p2-lead",
        { challengeDir: chDir, allowWorkerPrefix: "s1-p2-" },
      ),
      true,
      "Mixed command appending bare `ls <chDir>/workers/` MUST stay blocked",
    );
    assert.equal(
      isPeerIsolatedFilePath(artDir, chDir, p2LeadDir, { allowWorkerPrefix: "s1-p2-" }),
      true,
      "Listing bare artifacts directory via file tools MUST be blocked in Pass 2 clean reset",
    );
    assert.equal(
      isPeerIsolatedFilePath(path.join(artDir, "s1-p2-w1", "step_0001_bash.log"), chDir, p2LeadDir, { allowWorkerPrefix: "s1-p2-" }),
      false,
      "Pass 2 Lead reading same-pass worker step artifact MUST be allowed",
    );
    assert.equal(
      isPeerIsolatedFilePath(path.join(artDir, "s1-p1-w1", "step_0001_bash.log"), chDir, p2LeadDir, { allowWorkerPrefix: "s1-p2-" }),
      true,
      "Pass 2 Lead reading Pass 1 worker step artifact MUST be blocked",
    );
    assert.equal(
      isPeerIsolatedFilePath(path.join(artDir, "s1-p2-w2", "step_0001_bash.log"), chDir, p2CleanDir),
      false,
      "Clean worker (s1-p2-w2) reading its OWN archived step output MUST be allowed",
    );
    assert.equal(
      isPeerIsolatedFilePath(path.join(artDir, "s1-p2-w1", "step_0001_bash.log"), chDir, p2CleanDir),
      true,
      "Clean worker (s1-p2-w2) reading sibling s1-p2-w1 archived step output MUST be blocked",
    );

    // 4. Clean teammate (no allowWorkerPrefix) stays strictly quarantined even from same-pass peers & artifacts
    assert.equal(isPeerIsolatedFilePath(path.join(p2W1Dir, "out.txt"), chDir, p2CleanDir), true);
    assert.equal(isPeerIsolatedFilePath(path.join(artDir, "report_s1-p2-w1_1.md"), chDir, p2CleanDir), true);
    assert.equal(isPeerIsolatedFilePath(path.join(roDir, "app.py"), chDir, p2CleanDir), false);

    // 5. buildChallengeFileIndex with excludeInternalLogs & cleanResetPass hides internal logs and Pass 1 files
    const p2Index = buildChallengeFileIndex(chDir, { excludeInternalLogs: true, cleanResetPass: 2 });
    assert.match(p2Index, /ro\/app\.py/);
    assert.match(p2Index, /workers\/s1-p2-w1\/out\.txt/);
    assert.doesNotMatch(p2Index, /trace\.jsonl|llm_proxy\.jsonl|\.pinwhy|live_s1-p1-w1|s1-p1-lead/);
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("C2-22: Dynamic observation masking watermark scales with worker contextResetTokens without small-window inversion", async () => {
  assert.equal(resolveObservationMaskWatermark(60_000, 650_000, "deepseek"), 60_000);
  assert.equal(resolveObservationMaskWatermark(0, 650_000, "deepseek"), 0);
  assert.equal(resolveObservationMaskWatermark(undefined, 650_000, "deepseek"), 455_000);
  assert.equal(resolveObservationMaskWatermark(undefined, 204_472, "qwen4-35b"), 143_130);
  assert.equal(resolveObservationMaskWatermark(undefined, 150_000, "other"), 105_000);
  assert.equal(resolveObservationMaskWatermark(undefined, 102_236, "qwen-128k"), 71_565);
  assert.equal(resolveObservationMaskWatermark(undefined, undefined, "opencode/deepseek-v4.1-flash", {}), 455_000);
  assert.equal(resolveObservationMaskWatermark(undefined, undefined, "other-model", {}), 143_130);
  assert.equal(
    resolveObservationMaskWatermark(undefined, undefined, "other-model", { FRUIT_CONTEXT_WINDOW: "131072" }),
    71_565,
  );

  // End-to-end proxy verification: 650k worker stays UNMASKED at 210k prompt_tokens and masks once crossing 455k
  const observedToolContents: string[][] = [];
  let nextReportedPrompt = 210_000;
  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c.toString("utf-8"); });
    req.on("end", () => {
      const body = JSON.parse(raw) as { messages: Array<{ role: string; content: string }> };
      observedToolContents.push(body.messages.filter((m) => m.role === "tool").map((m) => m.content));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-wm",
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: nextReportedPrompt, completion_tokens: 20 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upPort = (upstream.address() as AddressInfo).port;
  const chDir = makeTempDir("fruit-c2-wm-");

  const proxy = new LocalLlmProxy({ upstreamBaseUrl: `http://127.0.0.1:${upPort}/v1`, apiKeys: ["k"], hosted: false });
  try {
    const proxyPort = await proxy.start();
    proxy.registerWorker({
      workerId: "s1-p1-w1",
      workerToken: "tok-wm",
      challengeCode: "wm-01",
      challengeDir: chDir,
      proxyLogPath: path.join(chDir, "llm_proxy.jsonl"),
      deadlineMs: Date.now() + 60_000,
      contextResetTokens: 650_000,
      onFlag: async () => ({ accepted: false }),
      onAsset: async () => ({ accepted: true }),
      getTeamSync: () => [],
      getFlagStatus: () => ({ collected: 0, total: 1, completed: false }),
    });

    const toolMsgs = Array.from({ length: 10 }, (_, i) => ({
      role: "tool",
      tool_call_id: `tc-${i}`,
      content: `TOOL_OUT_${i}_` + "x".repeat(800),
    }));
    const sendOnce = async () => {
      const r = await fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer local-proxy",
          "x-fruit-worker-id": "s1-p1-w1",
          "x-fruit-role": "executor",
        },
        body: JSON.stringify({ model: "opencode/deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }, ...toolMsgs] }),
      });
      assert.equal(r.status, 200);
      await r.json();
    };

    // Req 1 reports prompt_tokens=210k -> Req 2 MUST NOT mask (< 455k watermark!)
    nextReportedPrompt = 210_000;
    await sendOnce();
    nextReportedPrompt = 460_000;
    await sendOnce();
    assert.equal(
      observedToolContents[1][0].startsWith("[masked-observation:"),
      false,
      "At 210k prompt_tokens on a 650k worker, tool outputs MUST remain unmasked to preserve KV-Cache",
    );

    // Req 2 reported prompt_tokens=460k (>= 455k) -> Req 3 MUST mask old tool outputs (keeping last 8 intact)
    await sendOnce();
    assert.equal(observedToolContents[2][0].startsWith("[masked-observation:"), true);
    assert.equal(observedToolContents[2][1].startsWith("[masked-observation:"), true);
    assert.equal(observedToolContents[2][2].startsWith("TOOL_OUT_2_"), true);
  } finally {
    await proxy.stop();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("buildChallengeFileIndex workerView aligns paths relative to workerDir and report renders Teammates/Parallel header in team mode", () => {
  const chDir = makeTempDir("fruit-idx-workerview-");
  try {
    const workerDir = path.join(chDir, "workers", "s1-p1-lead");
    fs.mkdirSync(path.join(chDir, "ro"), { recursive: true });
    fs.mkdirSync(path.join(chDir, "artifacts"), { recursive: true });
    fs.mkdirSync(workerDir, { recursive: true });
    fs.writeFileSync(path.join(chDir, "assets.json"), "{}", "utf-8");
    fs.writeFileSync(path.join(chDir, "ro", "chall.c"), "int main(){return 0;}\n", "utf-8");
    fs.writeFileSync(path.join(chDir, "artifacts", "preflight.log"), "Domain: binary_pwn\n", "utf-8");

    const workerIdx = buildChallengeFileIndex(chDir, {
      excludeInternalLogs: true,
      workerView: { workerDir },
    });
    assert.match(workerIdx, /Paths relative to your cwd; inspect via read \/ grep \/ find \/ ls/);
    assert.doesNotMatch(workerIdx, /read_file/);
    assert.match(workerIdx, /`\.\.\/\.\.\/assets\.json`/);
    assert.match(workerIdx, /`\.\.\/\.\.\/ro\/chall\.c`/);
    assert.match(workerIdx, /`\.\.\/\.\.\/artifacts\/preflight\.log`/);

    // Reasoner view (no workerView) keeps original challengeDir-relative contract
    const reasonerIdx = buildChallengeFileIndex(chDir);
    assert.match(reasonerIdx, /read_file \/ grep_files \/ list_dir/);
    assert.match(reasonerIdx, /`ro\/chall\.c`/);

    // Report summary renders Teammates | Parallel header for team orchestration
    const runDir = path.join(chDir, "run-team-hdr");
    const reportPath = writeRunSummary(
      runDir,
      [
        {
          unique_code: "ch-team-1",
          name: "ch-team-1",
          domain: "web",
          flag_count: 1,
          accepted_flags: 1,
          elapsed_sec: 120,
          prompt_tokens: 10_000,
          cached_tokens: 8_000,
          completion_tokens: 500,
          resets: 1,
          hot_forked: true,
          failure_tags: [],
        },
      ],
      {
        profile: "balanced",
        model: "test-model",
        effectiveProfile: { orchestration: "team" },
      },
    );
    const md = fs.readFileSync(reportPath, "utf-8");
    assert.match(md, /\| Code \| Domain \| Flags \| Time \(s\) \| Teammates \| Parallel \| Tokens \| Failure Tags \|/);
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("C2-23: Close lifecycle state machine distinguishes ok/timeout/error, retains tracking on close_unconfirmed, and reconciles late exits", async () => {
  // 1. withBoundedTimeout MUST distinguish Promise<void> ok vs timeout vs error
  const okVoid = await withBoundedTimeout(Promise.resolve(), 100);
  assert.deepEqual(okVoid, { status: "ok", value: undefined });
  const errRes = await withBoundedTimeout(Promise.reject(new Error("boom")), 100);
  assert.equal(errRes.status, "error");
  const keepAlive = setTimeout(() => undefined, 1_500);
  try {
    const toRes = await withBoundedTimeout(new Promise<void>(() => undefined), 25);
    assert.deepEqual(toRes, { status: "timeout" });

    // 2. CollabRuntime: timeout -> close_unconfirmed (retains warm cap & blocks messaging) -> late exit reconciles to closed!
    const chDir = makeTempDir("fruit-c2-close-sm-");
    const ch: Challenge = {
      unique_code: "close-sm-01",
      name: "Close State Machine",
      description: "Verify closing -> closed | close_unconfirmed and resource tracking",
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
    };
    const store = new ChallengeStateStore(chDir, ch);
    const events: string[] = [];
    let w1Running = true;
    let releaseW1Cleanup: (() => void) | null = null;
    let w2Running = true;

    const rt = new CollabRuntime({
      challenge: ch,
      challengeDir: chDir,
      store,
      preflight: { domain: "web", briefing: "http://127.0.0.1:8080", downloadedFiles: [] },
      slotId: 1,
      pass: 1,
      maxActiveWorkers: 1,
      maxWarmWorkers: 1,
      closeBudgetMs: 120,
      getDeadlineMs: () => Date.now() + 300_000,
      getWorkerContextTokens: () => 1_000,
      onCollabEventLog: (action) => events.push(action),
      spawnWorker: async (runtimeWid, opts) => {
        const isW1 = runtimeWid.endsWith("-w1");
        return {
          workerId: runtimeWid,
          isRunning: () => (isW1 ? w1Running : w2Running),
          getTurnCount: () => 1,
          getSessionFile: () => path.join(opts.sessionDir, `${runtimeWid}.jsonl`),
          getLastAssistantText: () => "ok",
          promptAndWait: async () => new Promise<string>(() => undefined),
          steer: async () => undefined,
          abort: async () => undefined,
          shutdown: async () => {
            if (isW1) {
              await new Promise<void>((r) => { releaseW1Cleanup = r; });
              w1Running = false;
            } else {
              throw new Error("sigkill_failed");
            }
          },
        } as unknown as PiRpcWorker;
      },
      cleanupWorker: async (w) => {
        await w.shutdown();
        if (w.isRunning()) throw new Error("still_running");
      },
    });

    try {
      await rt.spawnMembers([{ title: "W1", task: "Run", mode: "team" }]);
      const c1 = await rt.closeMember("w1", "timeout_case");
      assert.equal(c1.ok, false);
      assert.equal(c1.status, "close_unconfirmed");
      assert.equal(rt.getStats().warm, 1, "Unconfirmed worker must occupy warm slot");

      // Cannot spawn w2 on top of unconfirmed w1 when maxWarmWorkers=1
      const blockedSpawn = await rt.spawnMembers([{ title: "W2", task: "Blocked", mode: "team" }]);
      assert.equal(blockedSpawn.spawned[0].ok, false);

      // Cannot deliver messages to close_unconfirmed worker
      const msgRes = await rt.sendMessage("lead", { to: "w1", content: "hello?" });
      assert.equal(msgRes.ok, false);

      // Late completion of w1 cleanup reconciles close_unconfirmed -> closed and frees warm slot
      releaseW1Cleanup?.();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(rt.listMemberSnapshots().find((m) => m.worker_id === "w1")?.status, "closed");
      assert.equal(rt.getStats().warm, 0);
      assert.ok(events.includes("team_close_confirmed_late"));

      // 3. Cleanup error enters close_unconfirmed and shutdownAll preserves close_unconfirmed (never falsifies closed)
      const sp2 = await rt.spawnMembers([{ title: "W2", task: "ErrCleanup", mode: "team" }]);
      assert.equal(sp2.spawned[0].ok, true);
      const c2 = await rt.closeMember("w2", "err_case");
      assert.equal(c2.ok, false);
      assert.equal(c2.status, "close_unconfirmed");
      assert.match(c2.close_error ?? "", /sigkill_failed/);

      await rt.shutdownAll();
      assert.equal(rt.listMemberSnapshots().find((m) => m.worker_id === "w2")?.status, "close_unconfirmed");
    } finally {
      releaseW1Cleanup?.();
      fs.rmSync(chDir, { recursive: true, force: true });
    }

    // 4. AttemptLease & KernelWatchdog retain tracking when worker.shutdown() fails or worker stays running
    const runningMissions = new Set<string>();
    const activeTargetIpsByMission = new Map<string, Set<string>>();
    const activeWorkersByMission = new Map<string, Set<PiRpcWorker>>();
    const fakeClient = { closeWithRetry: async () => undefined } as unknown as TSecClient;
    const watchdog = new KernelWatchdog(fakeClient);

    let stubbornRunning = true;
    const stubbornWorker = {
      workerId: "s1-p1-stubborn",
      workerToken: "tok-stubborn",
      isRunning: () => stubbornRunning,
      abort: async () => undefined,
      shutdown: async () => {
        // Simulates shutdown returning without killing process
      },
    } as unknown as PiRpcWorker;

    const lease = new AttemptLease({
      missionCode: "leak-check-01",
      slotId: 1,
      runningMissions,
      activeTargetIpsByMission,
      activeWorkersByMission,
      closeContainer: async () => undefined,
      untrackContainer: () => undefined,
      onStopSurvivingWorker: async (w) => {
        await w.shutdown();
        if (w.isRunning()) throw new Error(`Worker ${w.workerId} still running`);
        watchdog.untrackWorker(w.workerId);
      },
    });
    lease.begin();
    lease.attachWorker(stubbornWorker);
    watchdog.trackLease(lease);
    watchdog.trackWorker(stubbornWorker);

    const rel = await lease.release();
    assert.equal(rel.status, "failed");
    assert.ok(rel.unconfirmedResources.includes("worker:s1-p1-stubborn"));
    assert.equal(lease.activeWorkers.has(stubbornWorker), true, "Lease must retain unconfirmed worker");
    assert.equal(activeWorkersByMission.has("leak-check-01"), true, "Mission map must keep unconfirmed worker");

    await watchdog.gracefulShutdown(500);
    assert.equal(watchdog.unconfirmedWorkers.has("s1-p1-stubborn"), true, "Watchdog must retain unconfirmed worker");

    // Once process actually exits, shutdown cleans up cleanly
    stubbornRunning = false;
  } finally {
    clearTimeout(keepAlive);
  }
});

test("Wave 2 Collab & Lifecycle Hardening: fork strips trailing user after dangling toolCall, close_unconfirmed recheck runs cleanupWorker, broadcast skips evicted, Watchdog honors containerClosedConfirmed", async () => {
  const chDir = makeTempDir("fruit-w2-collab-");
  try {
    // 1. prepareCleanForkSnapshot strips trailing user message after an unclosed assistant(toolCall)
    const srcSess = path.join(chDir, "src.jsonl");
    const dstSess = path.join(chDir, "dst.jsonl");
    fs.writeFileSync(
      srcSess,
      [
        JSON.stringify({ type: "session", id: "s1" }),
        JSON.stringify({ type: "message", message: { role: "user", content: "hi" } }),
        JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }),
        JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tc-open", name: "bash" }] } }),
        JSON.stringify({ type: "message", message: { role: "user", content: "late steer prompt" } }),
      ].join("\n") + "\n",
    );
    const snap = prepareCleanForkSnapshot(srcSess, dstSess);
    assert.equal(snap.ok, true);
    if (snap.ok) {
      assert.equal(snap.entriesKept, 3);
      assert.equal(snap.entriesTrimmed, 2);
    }

    // 2. close_unconfirmed recheck MUST still run cleanupWorker (even if worker already exited) before entering closed,
    //    and broadcast to='all' MUST NOT auto-resume LRU-evicted closed members
    const ch: Challenge = { unique_code: "w2-01", name: "W2", description: "", flag_count: 1, correct_flag_count: 0, is_completed: false };
    const store = new ChallengeStateStore(chDir, ch);
    let w1Alive = true;
    let w1CleanupCalls = 0;
    let w1FailFirstCleanup = true;
    const spawnedIds: string[] = [];

    const rt = new CollabRuntime({
      challenge: ch,
      challengeDir: chDir,
      store,
      preflight: { ready: true, domain: "web", briefing: "test", downloadedFiles: [] },
      slotId: 1,
      pass: 1,
      maxActiveWorkers: 2,
      maxWarmWorkers: 1,
      closeBudgetMs: 120,
      getDeadlineMs: () => Date.now() + 60_000,
      getWorkerContextTokens: () => 0,
      spawnWorker: async (runtimeWorkerId) => {
        spawnedIds.push(runtimeWorkerId);
        const sessFile = path.join(chDir, `${runtimeWorkerId}.sess.jsonl`);
        fs.writeFileSync(sessFile, JSON.stringify({ type: "session", id: runtimeWorkerId }) + "\n");
        const isW1 = runtimeWorkerId.endsWith("-w1");
        let alive = true;
        return {
          workerId: runtimeWorkerId,
          isRunning: () => (isW1 ? w1Alive : alive),
          canAcceptCommands: () => (isW1 ? w1Alive : alive),
          getTurnCount: () => 1,
          getSessionFile: () => sessFile,
          getLastAssistantText: () => "done",
          didHitMaxTurns: () => false,
          getLastStopReason: () => "stop",
          wasAbortRequested: () => false,
          promptAndWait: async () => "done",
          steer: async () => undefined,
          abort: async () => undefined,
          shutdown: async () => { alive = false; },
        } as unknown as PiRpcWorker;
      },
      cleanupWorker: async (w) => {
        if (w.workerId.endsWith("-w1")) {
          w1CleanupCalls += 1;
          if (w1FailFirstCleanup) {
            w1FailFirstCleanup = false;
            throw new Error("transient_cleanup_err");
          }
          w1Alive = false;
        } else {
          await w.shutdown();
        }
      },
    });

    await rt.spawnMembers([{ title: "W1", task: "Task 1", mode: "team" }]);
    const firstClose = await rt.closeMember("w1", "first_try");
    assert.equal(firstClose.status, "close_unconfirmed");
    assert.equal(w1CleanupCalls, 1);

    // Even after OS process exits, closeMember recheck MUST invoke cleanupWorker to detach Lease/Watchdog/Proxy!
    w1Alive = false;
    const secondClose = await rt.closeMember("w1", "recheck");
    assert.equal(secondClose.ok, true);
    assert.equal(secondClose.status, "closed");
    assert.equal(w1CleanupCalls, 2, "Recheck on exited close_unconfirmed MUST still execute cleanupWorker");

    // Spawn w2 (idle), then w3 evicts w2 via LRU (maxWarmWorkers=1); broadcast 'all' must NOT respawn w2
    await rt.spawnMembers([{ title: "W2", task: "Task 2", mode: "team" }]);
    await new Promise((r) => setTimeout(r, 30));
    await rt.spawnMembers([{ title: "W3", task: "Task 3", mode: "team" }]);
    await new Promise((r) => setTimeout(r, 30));
    const spawnsBeforeBroadcast = spawnedIds.length;
    const bcast = await rt.sendMessage("lead", { to: "all", content: "broadcast note" });
    assert.equal(bcast.ok, true);
    assert.equal(spawnedIds.length, spawnsBeforeBroadcast, "Broadcast 'all' MUST NOT auto-resume LRU-evicted members");
    await rt.shutdownAll();

    // 3. Watchdog must NOT skip fallback container close when a Lease never tracked the container
    const closedContainers: string[] = [];
    const fakeClient = {
      closeWithRetry: async (code: string) => {
        closedContainers.push(code);
      },
    } as unknown as TSecClient;
    const wd = new KernelWatchdog(fakeClient);
    const nonOwningLease = new AttemptLease({
      missionCode: "ch-wd-01",
      slotId: 1,
      runningMissions: new Set(),
      activeTargetIpsByMission: new Map(),
      activeWorkersByMission: new Map(),
      closeContainer: async () => undefined,
      untrackContainer: () => undefined,
    });
    nonOwningLease.begin();
    wd.trackLease(nonOwningLease);
    wd.trackContainer("ch-wd-01");
    await wd.gracefulShutdown(1_000);
    assert.deepEqual(closedContainers, ["ch-wd-01"], "Watchdog must still close tracked container if lease did not own/close it");
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("Collab V2 Real-World Upgrades: read_only physical isolation, parallel spawnMembers fan-out, heartbeat-aware reactive AUTO-WAKE, Lead relay continuity, handoff preview, and heterogeneous teamLeadTier", async () => {
  const chDir = makeTempDir("fruit-c2-realworld-");
  const keepAlive = setTimeout(() => undefined, 15_000);
  try {
    // 1. Physical read_only capability restriction (pi_runner runtime spec + env-and-scope-guard defense-in-depth)
    const roCleanSpec = resolveWorkerRuntimeSpec({
      isSubagent: false,
      collabRole: "member",
      collabMode: "clean",
      readOnly: true,
      enableCodemode: true,
      mode: "benchmark",
    });
    assert.equal(roCleanSpec.toolsList, "read,grep,find,ls,send_message");
    assert.equal(roCleanSpec.extensionPaths.some((p) => /pty_tool|flag-sniffer|finding-recorder|codemode|team-collab|subagent-delegate/.test(p)), false);
    assert.equal(roCleanSpec.extensionPaths.some((p) => /team-member/.test(p)), true);

    const roTeamSpec = resolveWorkerRuntimeSpec({
      isSubagent: false,
      collabRole: "member",
      collabMode: "team",
      readOnly: true,
      enableCodemode: true,
      mode: "mission",
    });
    assert.equal(roTeamSpec.toolsList, "read,grep,find,ls,send_message,team_tasks");

    const cfgPath = path.join(chDir, "ro-worker-cfg.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        workerId: "s1-p1-w1",
        workerToken: "tok-ro",
        proxyPort: 9999,
        challengeDir: chDir,
        workerDir: path.join(chDir, "workers", "s1-p1-w1"),
        collabRole: "member",
        collabMode: "clean",
        readOnly: true,
      }),
    );
    const prevCfgEnv = process.env.FRUIT_WORKER_CONFIG;
    process.env.FRUIT_WORKER_CONFIG = cfgPath;
    try {
      const registeredTools: string[] = [];
      let toolCallHandler: ((ev: Record<string, unknown>) => unknown) | null = null;
      const fakePi = {
        on: (ev: string, fn: (e: Record<string, unknown>) => unknown) => {
          if (ev === "tool_call") toolCallHandler = fn;
        },
        registerTool: (def: { name: string }) => {
          registeredTools.push(def.name);
        },
      };
      envAndScopeGuard(fakePi as unknown as Parameters<typeof envAndScopeGuard>[0]);
      assert.equal(registeredTools.includes("bash"), false, "read_only teammate must NOT register bash tool");
      assert.ok(toolCallHandler, "envAndScopeGuard must register tool_call guard");
      const blockBash = toolCallHandler!({ toolName: "bash", input: { command: "id" } }) as { block?: boolean; reason?: string };
      assert.equal(blockBash?.block, true);
      assert.match(blockBash?.reason ?? "", /ReadOnly BLOCKED/);
      const blockWrite = toolCallHandler!({ toolName: "write", input: { path: "a.txt" } }) as { block?: boolean };
      assert.equal(blockWrite?.block, true);
      const allowRead = toolCallHandler!({ toolName: "read", input: { path: path.join(chDir, "ro", "a.txt") } });
      assert.equal(allowRead, undefined);
    } finally {
      if (prevCfgEnv === undefined) delete process.env.FRUIT_WORKER_CONFIG;
      else process.env.FRUIT_WORKER_CONFIG = prevCfgEnv;
    }

    // 2. True parallel fan-out in CollabRuntime.spawnMembers (concurrent handshakes + preserved order + read_only + 4-anchor contract)
    const ch: Challenge = {
      unique_code: "rw-01",
      name: "Real-World Parallel Audit",
      description: "Audit auth, routing, and storage",
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
    };
    const store = new ChallengeStateStore(chDir, ch);
    const spawnedOptsByWid = new Map<string, { readOnly?: boolean; role: string }>();
    const initialPromptsByWid = new Map<string, string>();
    let inFlightSpawns = 0;
    let maxConcurrentSpawns = 0;
    let releaseBarrier!: () => void;
    let arrivedCount = 0;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    const rtParallel = new CollabRuntime({
      challenge: ch,
      challengeDir: chDir,
      store,
      preflight: { ready: true, domain: "web", briefing: "repo at ro/", downloadedFiles: [] },
      slotId: 1,
      pass: 1,
      maxActiveWorkers: 3,
      getDeadlineMs: () => Date.now() + 300_000,
      getWorkerContextTokens: () => 0,
      spawnWorker: async (runtimeWid, opts) => {
        spawnedOptsByWid.set(runtimeWid, { readOnly: opts.readOnly, role: opts.role });
        inFlightSpawns += 1;
        maxConcurrentSpawns = Math.max(maxConcurrentSpawns, inFlightSpawns);
        arrivedCount += 1;
        if (arrivedCount === 3) releaseBarrier();
        // Reverse completion delay (w1 slowest, w3 fastest) to prove output order preservation
        await barrier;
        const delayMs = runtimeWid.endsWith("-w1") ? 45 : runtimeWid.endsWith("-w2") ? 20 : 5;
        await new Promise((r) => setTimeout(r, delayMs));
        inFlightSpawns -= 1;
        let running = true;
        return {
          workerId: runtimeWid,
          isRunning: () => running,
          getTurnCount: () => 1,
          getLastHeartbeat: () => Date.now(),
          getSessionFile: () => path.join(opts.sessionDir, `${runtimeWid}.jsonl`),
          getLastAssistantText: () => `Verdict: audited ${runtimeWid}`,
          promptAndWait: async (msg: string) => {
            initialPromptsByWid.set(runtimeWid, msg);
            return `Verdict: audited ${runtimeWid}`;
          },
          steer: async () => undefined,
          abort: async () => undefined,
          shutdown: async () => {
            running = false;
          },
        } as unknown as PiRpcWorker;
      },
      cleanupWorker: async (w) => w.shutdown(),
    });

    try {
      const spRes = await rtParallel.spawnMembers([
        { title: "Auth Audit", task: "Inspect auth middleware", mode: "clean", read_only: true },
        { title: "Route Audit", task: "Inspect route handlers", mode: "team", read_only: true },
        { title: "Storage Audit", task: "Inspect storage layer", mode: "team" },
      ]);
      assert.equal(maxConcurrentSpawns, 3, "All 3 workers in batch must enter spawnWorker concurrently");
      assert.deepEqual(
        spRes.spawned.map((s) => ({ ok: s.ok, wid: s.worker_id, ro: Boolean(s.read_only) })),
        [
          { ok: true, wid: "w1", ro: true },
          { ok: true, wid: "w2", ro: true },
          { ok: true, wid: "w3", ro: false },
        ],
      );
      assert.equal(spawnedOptsByWid.get("s1-p1-w1")?.readOnly, true);
      assert.equal(spawnedOptsByWid.get("s1-p1-w2")?.readOnly, true);
      assert.equal(spawnedOptsByWid.get("s1-p1-w3")?.readOnly, undefined);
      await rtParallel.waitEvents({ mode: "all", timeout_sec: 5 });

      const w1Prompt = initialPromptsByWid.get("s1-p1-w1") ?? "";
      const w2Prompt = initialPromptsByWid.get("s1-p1-w2") ?? "";
      assert.match(w1Prompt, /READ-ONLY RESEARCH/);
      assert.match(w1Prompt, /Final Report Contract \(4 Anchors\)/);
      assert.match(w1Prompt, /Exact Anchors/);
      assert.match(w2Prompt, /w3: Storage Audit/, "Batch team siblings must see each other in Active Team Roster");

      const snaps = rtParallel.listMemberSnapshots();
      assert.equal(snaps.find((m) => m.worker_id === "w1")?.read_only, true);
      assert.equal(snaps.find((m) => m.worker_id === "w3")?.read_only, undefined);
    } finally {
      await rtParallel.shutdownAll();
    }

    // 3. Heartbeat-aware reactive AUTO-WAKE + heterogeneous teamLeadTier + Lead context-reset relay + enriched Pass 1->2 handoff
    const orchDir = makeTempDir("fruit-c2-reactive-");
    try {
      const orchStore = new ChallengeStateStore(orchDir, ch);
      const rolesByWorkerId = new Map<string, string>();
      const leadPrompts: string[] = [];
      let w1HeartbeatMs = Date.now();
      let w2HeartbeatMs = Date.now();
      let w2Frozen = false;
      let releaseW1!: () => void;
      let releaseW2!: () => void;
      let heartbeatTimer: NodeJS.Timeout | null = null;
      let ctxResetPending = false;
      let leadSegmentCount = 0;

      const res = await runTeamOrchestrator({
        challenge: ch,
        challengeDir: orchDir,
        store: orchStore,
        preflight: { ready: true, domain: "web", briefing: "http://127.0.0.1:8080", downloadedFiles: [] },
        slotId: 1,
        pass: 1,
        maxActiveWorkers: 3,
        teamLeadTier: "sniper",
        pass2ForceSniper: false,
        autoWakePollSliceSec: 0.06,
        autoWakeStallThresholdMs: 160,
        getDeadlineMs: () => Date.now() + 300_000,
        getWorkerContextTokens: () => 50_000,
        consumeContextResetFlag: () => {
          const val = ctxResetPending;
          ctxResetPending = false;
          return val;
        },
        spawnWorker: async (wid, opts) => {
          rolesByWorkerId.set(wid, opts.role ?? "executor");
          let running = true;
          if (opts.collabRole === "lead") {
            leadSegmentCount += 1;
            const segNum = leadSegmentCount;
            let leadTurns = 0;
            return {
              workerId: wid,
              isRunning: () => running,
              getTurnCount: () => leadTurns,
              getLastHeartbeat: () => Date.now(),
              getSessionFile: () => path.join(opts.sessionDir!, `${wid}.jsonl`),
              getLastAssistantText: () => "lead done",
              getLastMessageText: () => "lead done",
              didLastMessageCallTools: () => false,
              wasAbortRequested: () => false,
              promptAndWait: async (msg: string) => {
                leadTurns += 1;
                leadPrompts.push(msg);
                if (segNum === 1 && leadTurns === 1) {
                  // Fan out w1 (healthy long-running, finishes after ~180ms across 3 poll slices) and w2 (stalls silently later)
                  await opts.onCollab!("spawn", {
                    workers: [
                      { title: "Fast Branch", task: "Check auth.ts", mode: "clean", read_only: true },
                      { title: "Slow Branch", task: "Check db.ts", mode: "team", tier: "sniper" },
                    ],
                  });
                  heartbeatTimer = setInterval(() => {
                    w1HeartbeatMs = Date.now();
                    if (!w2Frozen) w2HeartbeatMs = Date.now();
                  }, 30);
                  heartbeatTimer.unref?.();
                  setTimeout(() => releaseW1(), 180).unref?.();
                  return "Fanned out w1 and w2, waiting reactively.";
                }
                if (segNum === 1 && msg.includes("woke_by=events")) {
                  // w1 arrived first -> freeze w2 to trigger worker_stall while w2 stays running
                  w2Frozen = true;
                  w2HeartbeatMs = Date.now() - 250;
                  return "Verified w1 anchors; waiting for w2.";
                }
                if (segNum === 1 && msg.includes("woke_by=worker_stall")) {
                  // Close stalled w2 and simulate hitting context ceiling -> relay to lead-2!
                  await opts.onCollab!("close", { worker_id: "w2", reason: "stalled" });
                  releaseW2();
                  ctxResetPending = true;
                  running = false;
                  return "Closed stalled w2 before context reset.";
                }
                return "Segment 2 finished cleanly.";
              },
              abort: async () => {
                running = false;
              },
              shutdown: async () => {
                running = false;
              },
            } as unknown as PiRpcWorker;
          }

          // Teammates w1 and w2
          const isW1 = wid.endsWith("-w1");
          return {
            workerId: wid,
            isRunning: () => running,
            getTurnCount: () => 1,
            getLastHeartbeat: () => (isW1 ? w1HeartbeatMs : w2HeartbeatMs),
            getSessionFile: () => path.join(opts.sessionDir!, `${wid}.jsonl`),
            getLastAssistantText: () =>
              isW1 ? "Verdict: confirmed bypass at ro/auth.ts:42-58" : "still working",
            promptAndWait: async () => {
              await new Promise<void>((resolve) => {
                if (isW1) releaseW1 = resolve;
                else releaseW2 = resolve;
              });
              return isW1 ? "Verdict: confirmed bypass at ro/auth.ts:42-58" : "stalled";
            },
            steer: async () => undefined,
            abort: async () => {
              if (!isW1) releaseW2?.();
            },
            shutdown: async () => {
              running = false;
            },
          } as unknown as PiRpcWorker;
        },
        concludeWorker: async () => undefined,
        cleanupWorker: async (w) => w.shutdown(),
        onUiPhase: () => undefined,
        onWorkerErrorTag: () => undefined,
        log: () => undefined,
        recordEvent: () => undefined,
      });

      if (heartbeatTimer) clearInterval(heartbeatTimer);

      // Heterogeneous Lead tier: Pass 1 Lead = sniper, w1 default = executor, w2 explicit sniper = sniper
      assert.equal(rolesByWorkerId.get("s1-p1-lead"), "sniper", "teamLeadTier='sniper' must route Pass 1 Lead to sniper");
      assert.equal(rolesByWorkerId.get("s1-p1-w1"), "executor", "Default teammate must stay executor when Pass 1 Lead is sniper");
      assert.equal(rolesByWorkerId.get("s1-p1-w2"), "sniper", "Explicit tier='sniper' teammate must route to sniper");

      // Reactive AUTO-WAKE: ZERO empty timeout wakes while w1 heartbeated across 3 slices; immediate wake on events + stall!
      assert.equal(leadPrompts.some((p) => p.includes("woke_by=timeout")), false, "Healthy heartbeating workers must NEVER trigger empty timeout auto-wakes");
      const eventWake = leadPrompts.find((p) => p.includes("[TEAM AUTO-WAKE #1 | woke_by=events"));
      assert.ok(eventWake, "First-arrived worker must wake Lead immediately as AUTO-WAKE #1");
      assert.match(eventWake!, /Verify-Before-Trust/);
      assert.match(eventWake!, /ro\/auth\.ts:42-58/);

      const stallWake = leadPrompts.find((p) => p.includes("[TEAM AUTO-WAKE #2 | woke_by=worker_stall"));
      assert.ok(stallWake, "Silently stalled worker must wake Lead with woke_by=worker_stall");
      assert.match(stallWake!, /"stalled_workers"/);
      assert.match(stallWake!, /"worker_id": "w2"/);

      // Context-reset relay continuity: lead-2 must receive live/idle team roster with w1's report preview!
      assert.equal(leadSegmentCount, 2, "Context reset must relay to segment 2");
      const relayPrompt = leadPrompts[leadPrompts.length - 1];
      assert.match(relayPrompt, /Live & Warm Team Roster \(Preserved Across Relay\)/);
      assert.match(relayPrompt, /`w1`.*read_only.*Auth|Fast Branch/);
      assert.match(relayPrompt, /ro\/auth\.ts:42-58/);

      // Enriched Pass 1->2 lead_handoff.md includes teammate report_preview instead of "no receipt"
      assert.equal(res.shouldParkForPass2, true);
      const handoffMd = fs.readFileSync(path.join(orchStore.artifactsDir, "lead_handoff.md"), "utf-8");
      assert.match(handoffMd, /ro\/auth\.ts:42-58/);
      assert.doesNotMatch(handoffMd, /`w1`.*no receipt/);
    } finally {
      fs.rmSync(orchDir, { recursive: true, force: true });
    }

    // 4. Static prompt invariants (Prefix Cache safe, Mission prompt stays 100% flag/TSecBench-free)
    const missionTeamPrompt = buildMissionTeamLeadSystemPrompt("web");
    assert.match(missionTeamPrompt, /read_only=true/);
    assert.match(missionTeamPrompt, /Verify-Before-Trust/);
    assert.doesNotMatch(missionTeamPrompt, /submit_flag|tsecbench/i);
    const benchTeamPrompt = buildTeamLeadSystemPrompt("web");
    assert.match(benchTeamPrompt, /read_only=true/);
    assert.match(benchTeamPrompt, /Verify-Before-Trust/);
    // Also verify buildTeamLeadInitialPrompt relay helper handles empty team cleanly
    const relayCheck = buildTeamLeadInitialPrompt({
      challenge: ch,
      challengeDir: chDir,
      store,
      preflight: { ready: true, domain: "web", briefing: "b", downloadedFiles: [] },
      workerDir: path.join(chDir, "workers", "lead-2"),
      pass: 1,
      segment: 1,
      maxActiveWorkers: 3,
      maxWarmWorkers: 6,
      isContextResetRelay: true,
      liveMembers: [],
      sharedTasks: [],
    });
    assert.doesNotMatch(relayCheck.prompt, /Live & Warm Team Roster/);
  } finally {
    clearTimeout(keepAlive);
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("C2-23: Dynamic promptAndWait deadline tracks mid-flight extensions, maxTurns softens wrap-up & extends on wake, batch team_fork works, and Pass 2 handoff preserves full facts without unreadable refs", async () => {
  const chDir = makeTempDir("fruit-c2-23-");
  try {
    const ch: Challenge = {
      unique_code: "c2-23",
      name: "C2-23 Hardening",
      description: "Verify dynamic deadline, soft maxTurns, batch fork, and Pass 2 handoff",
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
    };
    const store = new ChallengeStateStore(chDir, ch);
    store.registerContainerEpoch(["10.0.0.5:8080"], false);
    store.registerContainerEpoch(["10.0.0.6:8080"], true);
    const longDetail = "D".repeat(380);
    store.recordValidatedNode({
      type: "fact",
      title: "Environment bootstrap",
      detail: "Boilerplate startup note that should not crowd out real facts",
      status: "confirmed",
      evidence_artifact: "preflight.log",
      author: "kernel",
    });
    store.recordValidatedNode({
      type: "fact",
      title: "Verified token format",
      detail: longDetail,
      status: "confirmed",
      evidence_artifact: "HTTP/1.1 200 token verified",
      author: "s1-p1-lead",
    });
    fs.writeFileSync(
      path.join(store.artifactsDir, "lead_handoff.md"),
      "- w1: confirmed surface (ref: report:artifacts/report_s1-p1-w1_1.md)\n",
    );

    const p2Prompt = buildTeamLeadInitialPrompt({
      challenge: ch,
      challengeDir: chDir,
      store,
      preflight: { ready: true, domain: "web", briefing: "b", downloadedFiles: [] },
      workerDir: path.join(chDir, "workers", "s1-p2-lead"),
      pass: 2,
      segment: 0,
      maxActiveWorkers: 3,
      maxWarmWorkers: 6,
    });
    assert.ok(p2Prompt.prompt.includes(longDetail), "Pass 2 preserved fact details >200 chars must not be truncated at 200");
    assert.doesNotMatch(p2Prompt.prompt, /\[f\d+\] Environment bootstrap/, "Boilerplate Environment bootstrap must not consume Pass 2 fact slots");
    assert.match(p2Prompt.prompt, /Container restarted on Pass 2/);
    assert.doesNotMatch(p2Prompt.prompt, /report_s1-p1-w1_1\.md/, "Unreadable Pass 1 ref tokens must be stripped from clean Pass 2 handoff");

    // 2. Dynamic deadline on PiRpcWorker.promptAndWait: mid-flight extension MUST prevent premature timeout
    const stubPi = new PiRpcWorker({
      workerId: "w-dyn",
      challengeCode: "c2-23",
      challengeDir: chDir,
      workerDir: path.join(chDir, "workers", "w-dyn"),
      proxyPort: 9999,
      modelId: "m",
      role: "executor",
      systemPrompt: "sys",
      maxTurns: 4,
    });
    const piAny = stubPi as unknown as {
      sendCommand: (cmd: Record<string, unknown>) => Promise<Record<string, unknown>>;
      handleRpcRecord: (rec: Record<string, unknown>) => void;
      steers: string[];
      aborts: number;
      abort: () => Promise<void>;
      steer: (msg: string) => Promise<void>;
    };
    piAny.steers = [];
    piAny.aborts = 0;
    piAny.sendCommand = async () => ({ disposition: "accepted" });
    piAny.steer = async (m: string) => { piAny.steers.push(m); };
    piAny.abort = async () => { piAny.aborts += 1; };

    let liveDeadline = Date.now() + 180;
    const waitP = stubPi.promptAndWait("go", () => liveDeadline);
    // Extend deadline BEFORE initial 180ms expires (simulating milestone +600s bonus)
    setTimeout(() => { liveDeadline = Date.now() + 500; }, 80);
    // Settle at 260ms (AFTER original 180ms, BEFORE extended 580ms) -> MUST succeed instead of throwing timeout!
    setTimeout(() => {
      piAny.handleRpcRecord({
        type: "message_end",
        message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "SAVED_AFTER_EXTENSION" }] },
      });
      piAny.handleRpcRecord({ type: "agent_settled" });
    }, 260);
    const out = await waitP;
    assert.equal(out, "SAVED_AFTER_EXTENSION", "promptAndWait must follow dynamic deadline extensions instead of timing out on stale timer");

    // 3. maxTurns soft wrap-up steer at N-1, clean completion at N without abort, and extendTurnBudget on warm wake
    piAny.handleRpcRecord({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", name: "bash" }] } });
    piAny.handleRpcRecord({ type: "turn_end" }); // 1
    piAny.handleRpcRecord({ type: "turn_end" }); // 2
    piAny.handleRpcRecord({ type: "turn_end" }); // 3 === 4 - 1 -> soft wrap-up steer!
    assert.equal(piAny.steers.length, 1);
    assert.match(piAny.steers[0], /\[TURN BUDGET\]/);
    assert.equal(piAny.aborts, 0);
    // Final turn emits pure text report (no tool calls) -> must NOT hard-abort!
    piAny.handleRpcRecord({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Complete report" }] } });
    piAny.handleRpcRecord({ type: "turn_end" }); // 4
    assert.equal(piAny.aborts, 0, "Clean text wrap-up on final turn must not trigger hard abort");
    assert.equal(stubPi.didHitMaxTurns(), false);
    // Extend turn budget (as wakeMemberWithInbox does) -> allows many more tool-calling turns without instant abort
    stubPi.extendTurnBudget(20);
    piAny.handleRpcRecord({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", name: "bash" }] } });
    piAny.handleRpcRecord({ type: "turn_end" }); // 5
    assert.equal(piAny.aborts, 0, "Woken teammate with extended turn budget must not abort on first turn");

    // 4. Batch /internal/collab/fork (`branches: [...]`) forks multiple parallel branches in one call
    const leadSession = path.join(chDir, "lead-session.jsonl");
    fs.writeFileSync(
      leadSession,
      `${JSON.stringify({ type: "session", version: 3, id: "s0", timestamp: new Date().toISOString(), cwd: chDir })}\n` +
        `${JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: "hi" } })}\n`,
    );
    const forkedWorkers: string[] = [];
    const runtime = new CollabRuntime({
      challenge: ch,
      challengeDir: chDir,
      store,
      preflight: { ready: true, domain: "web", briefing: "b", downloadedFiles: [] },
      slotId: 1,
      pass: 1,
      maxActiveWorkers: 3,
      maxWarmWorkers: 6,
      maxTotalSpawns: 6,
      getDeadlineMs: () => Date.now() + 120_000,
      getWorkerContextTokens: () => 0,
      spawnWorker: async (runtimeWorkerId) => {
        forkedWorkers.push(runtimeWorkerId);
        return {
          workerId: runtimeWorkerId,
          isRunning: () => true,
          canAcceptCommands: () => true,
          getTurnCount: () => 1,
          getSessionFile: () => leadSession,
          getLastAssistantText: () => "ok",
          getLastStopReason: () => "stop",
          didHitMaxTurns: () => false,
          wasAbortRequested: () => false,
          extendTurnBudget: () => undefined,
          promptAndWait: async () => "branch done",
          abort: async () => undefined,
          shutdown: async () => undefined,
        } as unknown as PiRpcWorker;
      },
      cleanupWorker: async () => undefined,
    });
    runtime.attachLeadWorker({ getSessionFile: () => leadSession } as unknown as PiRpcWorker);
    const batchForkRes = await runtime.handleInternalRequest("lead", "fork", {
      branches: [
        { source: "self", title: "Branch A", task: "Test A" },
        { source: "self", title: "Branch B", task: "Test B" },
      ],
    });
    assert.equal(batchForkRes.ok, true);
    assert.equal(Array.isArray(batchForkRes.forked), true);
    assert.equal((batchForkRes.forked as Array<{ ok: boolean }>).filter((x) => x.ok).length, 2);
    assert.equal(forkedWorkers.length, 2);
    await runtime.shutdownAll();
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("C2-24: Issue #2 guard_abort recovery & Issue #5 stopReason=length partial vs zero-output thinking split (Lead + Teammate)", async () => {
  const chDir = makeTempDir("fruit-c2-24-");
  try {
    const ch: Challenge = {
      unique_code: "c2-24",
      name: "Guard & Length Recovery",
      description: "Verify stream guard abort recovery and length split",
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
    };
    const store = new ChallengeStateStore(chDir, ch);
    store.registerContainerEpoch(["10.0.0.5:8080"]);

    // 1. Lead receives [Fruit Guard: ...] (stopReason='stop', toolCalls=0) -> recovers in-place twice;
    //    then receives partial length -> continues; then receives 2x zero-output thinking -> forces externalization on #1 and clean segment relay on #2!
    const leadEvents: Array<{ msg: string; data?: Record<string, unknown> }> = [];
    const leadPromptsBySeg: string[][] = [];
    let segIdx = -1;
    const res = await runTeamOrchestrator({
      challenge: ch,
      challengeDir: chDir,
      store,
      preflight: { ready: true, domain: "web", briefing: "b", downloadedFiles: [] },
      slotId: 1,
      pass: 1,
      maxActiveWorkers: 2,
      maxWarmWorkers: 4,
      maxTotalSpawns: 4,
      pass2ForceSniper: false,
      getDeadlineMs: () => Date.now() + 900_000,
      consumeContextResetFlag: () => false,
      getWorkerContextTokens: () => 50_000,
      spawnWorker: async (wid, opts) => {
        segIdx += 1;
        const mySeg = segIdx;
        const prompts: string[] = [];
        leadPromptsBySeg.push(prompts);
        let turn = 0;
        let lastText = "";
        let lastStop = "stop";
        let running = true;
        return {
          workerId: wid,
          isRunning: () => running,
          wasAbortRequested: () => false,
          didLastMessageCallTools: () => false,
          getLastMessageText: () => lastText,
          getLastAssistantText: () => lastText,
          getLastStopReason: () => lastStop,
          getTurnCount: () => turn,
          getSessionFile: () => path.join(opts.sessionDir ?? chDir, `${wid}.jsonl`),
          promptAndWait: async (msg: string) => {
            prompts.push(msg);
            turn += 1;
            if (mySeg === 0) {
              if (turn === 1) {
                lastStop = "stop";
                lastText = "\n\n[Fruit Guard: reasoning loop detected — stopped repeating passage]";
                return lastText;
              }
              if (turn === 2) {
                lastStop = "length";
                lastText = "def exploit():\n  # truncated mid-code";
                return lastText;
              }
              if (turn === 3 || turn === 4) {
                lastStop = "length";
                lastText = "";
                return "";
              }
            }
            // Segment 2 finishes cleanly after clean relay
            lastStop = "stop";
            lastText = "Cleanly completed in segment 2.";
            return lastText;
          },
          abort: async () => undefined,
          shutdown: async () => { running = false; },
        } as unknown as PiRpcWorker;
      },
      concludeWorker: async () => undefined,
      cleanupWorker: async (w) => w.shutdown(),
      onWorkerErrorTag: () => undefined,
      onUiPhase: () => undefined,
      log: () => undefined,
      recordEvent: (_lvl, _scope, msg, _kind, data) => leadEvents.push({ msg, data }),
    });

    assert.equal(res.exitReason, "completed");
    assert.equal(leadPromptsBySeg.length, 2, "2nd consecutive zero-output thinking must trigger clean relay into segment 2");
    assert.equal(leadPromptsBySeg[0].length, 4, "Seg 1 must run initial + guard recovery + partial length continue + 1st zero-thinking externalization");
    assert.match(leadPromptsBySeg[0][1], /\[GUARD RECOVERY #1\]/);
    assert.match(leadPromptsBySeg[0][2], /hit max_tokens mid-output/);
    assert.match(leadPromptsBySeg[0][3], /\[THINKING BUDGET EXHAUSTED\]/);
    assert.ok(leadEvents.some((e) => e.msg === "team:guard_abort_continue"));
    assert.ok(leadEvents.some((e) => e.msg === "team:length_continue" && e.data?.mode === "partial_text"));
    assert.ok(leadEvents.some((e) => e.msg === "team:length_continue" && e.data?.mode === "zero_output_thinking"));

    // 2. Teammate side: guard_abort gets 1 retry then settles with turn_outcome='guard_aborted';
    //    zero-output thinking gets 1 retry then settles with turn_outcome='thinking_exhausted'
    const workerEvents: Array<{ action: string; data: Record<string, unknown> }> = [];
    const rt = new CollabRuntime({
      challenge: ch,
      challengeDir: chDir,
      store,
      preflight: { ready: true, domain: "web", briefing: "b", downloadedFiles: [] },
      slotId: 1,
      pass: 1,
      maxActiveWorkers: 2,
      maxWarmWorkers: 4,
      maxTotalSpawns: 4,
      getDeadlineMs: () => Date.now() + 900_000,
      getWorkerContextTokens: () => 0,
      onCollabEventLog: (action, data) => workerEvents.push({ action, data }),
      spawnWorker: async (runtimeWorkerId) => {
        let calls = 0;
        const isGuardWorker = runtimeWorkerId.endsWith("w1");
        return {
          workerId: runtimeWorkerId,
          isRunning: () => true,
          canAcceptCommands: () => true,
          didLastMessageCallTools: () => false,
          getTurnCount: () => calls,
          getSessionFile: () => undefined,
          getLastAssistantText: () => (isGuardWorker ? "[Fruit Guard: reasoning loop detected]" : ""),
          getLastStopReason: () => (isGuardWorker ? "stop" : "length"),
          didHitMaxTurns: () => false,
          wasAbortRequested: () => false,
          promptAndWait: async () => {
            calls += 1;
            return isGuardWorker ? "[Fruit Guard: reasoning loop detected]" : "";
          },
          abort: async () => undefined,
          shutdown: async () => undefined,
        } as unknown as PiRpcWorker;
      },
      cleanupWorker: async () => undefined,
    });
    await rt.spawnMembers([
      { title: "Guard Worker", task: "Test guard", mode: "team" },
      { title: "Think Worker", task: "Test thinking", mode: "team" },
    ]);
    await rt.waitEvents({ mode: "all", timeout_sec: 5 });
    const idleGuard = workerEvents.find((e) => e.action === "worker_idle" && e.data.worker_id === "w1");
    const idleThink = workerEvents.find((e) => e.action === "worker_idle" && e.data.worker_id === "w2");
    assert.equal(idleGuard?.data.turn_outcome, "guard_aborted");
    assert.equal(idleThink?.data.turn_outcome, "thinking_exhausted");
    assert.ok(workerEvents.some((e) => e.action === "guard_abort_continue" && e.data.worker_id === "w1"));
    assert.ok(workerEvents.some((e) => e.action === "length_continue" && e.data.worker_id === "w2" && e.data.mode === "zero_output_thinking"));
    await rt.shutdownAll();
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("v7 Epoch IP Canonicalizer rewrites stale Pass 1 IPs across Pass 2 facts, dead-ends, handoff, and preserves active/loopback hosts", () => {
  const chDir = makeTempDir("fruit-v7-epoch-canon-");
  try {
    const ch: Challenge = {
      unique_code: "c2-v7-epoch",
      name: "Epoch Canonicalization Test",
      description: "Verify Pass 2 eliminates stale Pass 1 container IPs",
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
    };
    const store = new ChallengeStateStore(chDir, ch);
    // Epoch 1 had target_0=10.0.182.98:8080 and target_1=10.0.182.99:9000
    store.registerContainerEpoch(["10.0.182.98:8080", "10.0.182.99:9000"], false);
    store.upsertService({ target_alias: "target_0", host: "10.0.182.98", port: 8080, proto: "http" });
    store.recordValidatedNode({
      type: "fact",
      title: "Admin panel at http://10.0.182.98:8080/admin",
      detail: "Observed 200 OK on 10.0.182.98 and helper service 10.0.182.99:9000; local tunnel 127.0.0.1:4444",
      status: "confirmed",
      evidence_artifact: "HTTP/1.1 200 OK on /admin",
      author: "s1-p1-lead",
    });
    store.recordValidatedNode({
      type: "hypothesis",
      title: "Default cred login on 10.0.182.98:8080/login",
      detail: "Tested admin/admin on 10.0.182.98:8080",
      status: "dead",
      evidence_artifact: "HTTP/1.1 401 Unauthorized",
      excluded_scope: "POST /login admin/admin",
      failure_class: "access_denied",
      target_scope: "target_0:/login",
      author: "s1-p1-lead",
    });
    fs.writeFileSync(
      path.join(store.artifactsDir, "lead_handoff.md"),
      [
        "- w1: probed http://10.0.182.98:8080/api and 10.0.182.99:9000 (ref: report:artifacts/r1.md)",
        "- `w2` [sniper/error, 12t] **Analyze binary** — timed out · ref: `artifacts/exec_team_s1-p1-w2.md (382L)`",
        "",
      ].join("\n"),
    );

    // Epoch 2 restarts with NEW target_0 IP and only 1 target (target_1 vanished)
    store.registerContainerEpoch(["10.0.182.123:8080"], false);
    const direct = canonicalizePriorEpochText(
      "hit 10.0.182.98:8080 and 10.0.182.98 and 10.0.182.99:9000 and 127.0.0.1:8080",
      store.getAssets(),
    );
    assert.equal(
      direct,
      "hit 10.0.182.123:8080 and 10.0.182.123 and [EXPIRED_PRIOR_EPOCH_HOST] and 127.0.0.1:8080",
    );

    const p2 = buildTeamLeadInitialPrompt({
      challenge: ch,
      challengeDir: chDir,
      store,
      preflight: { ready: true, domain: "web", briefing: "Active: http://10.0.182.123:8080", downloadedFiles: [] },
      workerDir: store.ensureWorkerDir("s1-p2-lead"),
      pass: 2,
      segment: 0,
      maxActiveWorkers: 3,
      maxWarmWorkers: 6,
      isContextResetRelay: false,
      criticBrief: "Check http://10.0.182.98:8080/debug on current target",
    });

    assert.ok(!p2.prompt.includes("10.0.182.98"), "Stale Pass 1 IP 10.0.182.98 must be completely eliminated from Pass 2 prompt");
    assert.ok(!p2.prompt.includes("10.0.182.99"), "Vanished Pass 1 IP 10.0.182.99 must be replaced with EXPIRED marker");
    assert.ok(p2.prompt.includes("10.0.182.123:8080/admin"), "Fact URL must be canonicalized to Epoch 2 IP");
    assert.ok(p2.prompt.includes("10.0.182.123:8080/debug"), "Critic brief URL must be canonicalized to Epoch 2 IP");
    assert.ok(p2.prompt.includes("[EXPIRED_PRIOR_EPOCH_HOST]"));
    assert.ok(p2.prompt.includes("127.0.0.1:4444"), "Loopback addresses must remain intact");
    assert.ok(!p2.prompt.includes("artifacts/r1.md"), "Pass 1 (ref: ...) pointer must be stripped from Pass 2 clean-reset prompt");
    assert.ok(!p2.prompt.includes("exec_team_s1-p1-w2.md"), "Pass 1 `· ref: \\`artifacts/exec_team_*\\`` pointer must be stripped from Pass 2 clean-reset prompt");
    assert.match(p2.prompt, /EXHAUSTED IN PASS 1 — Reference Only, Do NOT Clone as Primary Plan/);
    assert.match(p2.prompt, /Optional Independent Critic Brief \(Advisory — Lead Retains Full Autonomy\)/);
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("v7 Sparse Critic: parsing, <=2400 char soft card, line-boundary truncation, read-only tool loop, Fail-Open, Trigger A & B", async () => {
  // 1. Pure parser & formatter checks (incl. realistic >1200-char card preserving full first_check command)
  assert.equal(parseCriticReport("not json at all"), null);
  const parsed = parseCriticReport(
    '```json\n{"hidden_assumptions":["Assumed auth cookie is only entry while static ro/ config also binds an internal admin route with a separate HMAC secret"],"exhausted_paths":["POST /login brute force against rate-limited endpoint","SQLi on username parameter with standard boolean/time payloads","JWT none-alg and HS256/RS256 confusion attempts"],"orthogonal_hypotheses":[{"hypothesis":"Check backup config in ro/ and compare against active environment variables before trying further auth bypasses","first_check":"grep -rn SECRET ro/ && python3 -c \\"import hashlib; print(hashlib.sha256(open(\'ro/app.py\',\'rb\').read()).hexdigest())\\""},{"hypothesis":"Inspect GraphQL introspection and internal debug endpoint using local binary oracle","first_check":"(./ld-linux-x86-64.so.2 --library-path . ./chopper) <<< $\'1\\n3\\nabc\\n\' 2>&1 | grep -i bladeLenRatio"}],"dispatch_hint":"Consider team_spawn(mode=\'clean\') for fresh eyes"}\n```',
  );
  assert.ok(parsed);
  const card = formatCriticBriefMarkdown(parsed!);
  assert.ok(card.length <= 2400);
  assert.match(card, /soft guidance — Lead retains full autonomy/i);
  assert.match(card, /Hidden assumptions to question/);
  assert.match(card, /Orthogonal untested angles/);
  assert.ok(card.includes("grep -i bladeLenRatio"), "Realistic >1200 char brief must preserve complete first_check command intact");
  assert.ok(card.includes("Optional dispatch hint"), "Dispatch hint must survive without mid-brief truncation");
  // Verify tight custom maxChars prefers clean newline-boundary truncation instead of chopping mid-command
  const tightCard = formatCriticBriefMarkdown(parsed!, 520);
  assert.ok(tightCard.length <= 520);
  assert.ok(tightCard.endsWith("\n...") || tightCard.endsWith("..."));
  const syncLine = formatCriticTeamSyncNotice(card, "artifacts/critic_brief_p1_stagnation.md");
  assert.ok(syncLine.length <= 2400);
  assert.ok(syncLine.startsWith("[TEAM SYNC] [CRITIC ADVISORY"));

  // 2. Live HTTP test of runSparseCritic (with 1 read_file tool round + JSON synthesis + Fail-Open on 500)
  const chDir = makeTempDir("fruit-v7-critic-");
  let llmCallCount = 0;
  let forceServerFail = false;
  const fakeLlm = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      llmCallCount += 1;
      if (forceServerFail) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "upstream_down" }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
        messages: Array<{ role: string; content?: string }>;
      };
      const hasToolResp = body.messages.some((m) => m.role === "tool");
      res.writeHead(200, { "content-type": "application/json" });
      if (!hasToolResp) {
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "tc_1",
                      type: "function",
                      function: { name: "read_file", arguments: JSON.stringify({ path: "ro/app.py" }) },
                    },
                  ],
                },
              },
            ],
          }),
        );
      } else {
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify({
                    hidden_assumptions: ["Focused only on /login while ro/app.py exposes /internal_export"],
                    exhausted_paths: ["Standard login form SQLi"],
                    orthogonal_hypotheses: [
                      { hypothesis: "Inspect /internal_export handler", first_check: "curl -i http://10.0.182.98:8080/internal_export" },
                    ],
                    dispatch_hint: "Spawn a clean teammate to audit /internal_export without prior framing.",
                  }),
                },
              },
            ],
          }),
        );
      }
    });
  });
  await new Promise<void>((r) => fakeLlm.listen(0, "127.0.0.1", () => r()));
  const llmPort = (fakeLlm.address() as AddressInfo).port;

  try {
    const ch: Challenge = {
      unique_code: "c2-v7-critic",
      name: "Sparse Critic Test",
      description: "Verify Trigger A & B",
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
    };
    const store = new ChallengeStateStore(chDir, ch);
    store.registerContainerEpoch(["10.0.182.98:8080"], false);
    store.registerContainerEpoch(["10.0.182.200:8080"], false);
    fs.writeFileSync(path.join(store.roDir, "app.py"), "def internal_export():\n    return 'ok'\n");

    const criticRes = await runSparseCritic(
      ch,
      store,
      { ready: true, domain: "web", briefing: "Target http://10.0.182.200:8080", downloadedFiles: [] },
      { trigger: "pass2_handoff", pass: 2 },
      { proxyPort: llmPort, modelId: "test-model", timeoutMs: 10_000 },
    );
    assert.equal(criticRes.ok, true);
    assert.ok(criticRes.filesInspected.includes("ro/app.py"), "Critic must execute read-only tool calls");
    assert.ok(criticRes.briefMarkdown?.includes("10.0.182.200:8080/internal_export"), "Critic brief must canonicalize stale IP");
    assert.ok(!criticRes.briefMarkdown?.includes("10.0.182.98"));
    assert.equal(llmCallCount, 2);

    // Fail-Open check on HTTP 500
    forceServerFail = true;
    const failedRes = await runSparseCritic(
      ch,
      store,
      { ready: true, domain: "web", briefing: "Target", downloadedFiles: [] },
      { trigger: "stagnation", pass: 1 },
      { proxyPort: llmPort, modelId: "test-model", timeoutMs: 5_000 },
    );
    assert.equal(failedRes.ok, false);
    assert.equal(failedRes.reason, "HTTP 500");

    // 3. Trigger A (Pass 2) + Trigger B (async stagnation, max 1x per pass) inside runTeamOrchestrator
    let triggerACalls = 0;
    let p2InitialPrompt = "";
    const p2Events: Array<{ msg: string; data?: Record<string, unknown> }> = [];
    const p2Res = await runTeamOrchestrator({
      challenge: ch,
      challengeDir: chDir,
      store,
      preflight: { ready: true, domain: "web", briefing: "b", downloadedFiles: [] },
      slotId: 1,
      pass: 2,
      maxActiveWorkers: 2,
      maxWarmWorkers: 4,
      pass2ForceSniper: false,
      getDeadlineMs: () => Date.now() + 600_000,
      consumeContextResetFlag: () => false,
      getWorkerContextTokens: () => 0,
      runSparseCritic: async (inp) => {
        triggerACalls += 1;
        assert.equal(inp.trigger, "pass2_handoff");
        return { ok: true, briefMarkdown: "_Advisory_ Try /internal_export", durationMs: 42, filesInspected: ["ro/app.py"] };
      },
      spawnWorker: async (wid) =>
        ({
          workerId: wid,
          isRunning: () => true,
          canAcceptCommands: () => true,
          didLastMessageCallTools: () => false,
          getTurnCount: () => 1,
          getSessionFile: () => undefined,
          getLastAssistantText: () => "Done",
          getLastMessageText: () => "Done",
          getLastStopReason: () => "stop",
          wasAbortRequested: () => false,
          promptAndWait: async (msg: string) => {
            p2InitialPrompt = msg;
            return "Done";
          },
          abort: async () => undefined,
          shutdown: async () => undefined,
        }) as unknown as PiRpcWorker,
      concludeWorker: async () => undefined,
      cleanupWorker: async () => undefined,
      onWorkerErrorTag: () => undefined,
      onUiPhase: () => undefined,
      log: () => undefined,
      recordEvent: (_l, _s, msg, _k, data) => p2Events.push({ msg, data }),
    });
    assert.equal(p2Res.exitReason, "completed");
    assert.equal(triggerACalls, 1);
    assert.ok(p2InitialPrompt.includes("Optional Independent Critic Brief (Advisory — Lead Retains Full Autonomy)"));
    assert.ok(p2InitialPrompt.includes("Try /internal_export"));
    assert.equal(fs.existsSync(path.join(store.artifactsDir, "critic_brief_p2.md")), true);
    assert.ok(p2Events.some((e) => e.msg === "team:critic_brief" && e.data?.trigger === "pass2_handoff" && e.data?.ok === true));

    // Trigger B: fires asynchronously at most 1x per pass and drains via Lead's getExtraTeamSync
    let triggerBCalls = 0;
    let drainedNotices: string[] = [];
    let secondDrain: string[] = [];
    const p1Events: Array<{ msg: string; data?: Record<string, unknown> }> = [];
    await runTeamOrchestrator({
      challenge: ch,
      challengeDir: chDir,
      store,
      preflight: { ready: true, domain: "web", briefing: "b", downloadedFiles: [] },
      slotId: 1,
      pass: 1,
      maxActiveWorkers: 2,
      maxWarmWorkers: 4,
      pass2ForceSniper: false,
      criticStagnationTurns: 2,
      criticStagnationMinElapsedMs: 0,
      criticStagnationMinRemainingMs: 1_000,
      getDeadlineMs: () => Date.now() + 600_000,
      consumeContextResetFlag: () => false,
      getWorkerContextTokens: () => 0,
      runSparseCritic: async (inp) => {
        triggerBCalls += 1;
        assert.equal(inp.trigger, "stagnation");
        return { ok: true, briefMarkdown: "_Advisory_ Pivot to clean teammate", durationMs: 15, filesInspected: [] };
      },
      spawnWorker: async (wid, wOpts) =>
        ({
          workerId: wid,
          isRunning: () => true,
          canAcceptCommands: () => true,
          didLastMessageCallTools: () => false,
          getTurnCount: () => 3,
          getSessionFile: () => undefined,
          getLastAssistantText: () => "Done",
          getLastMessageText: () => "Done",
          getLastStopReason: () => "stop",
          wasAbortRequested: () => false,
          promptAndWait: async () => {
            // Tick 1 (below 2), Tick 2 (triggers async Critic once), Tick 3 (must NOT trigger a 2nd time)
            wOpts?.getBudgetSuffix?.();
            wOpts?.getBudgetSuffix?.();
            wOpts?.getBudgetSuffix?.();
            // Let async promise settle
            await new Promise((r) => setTimeout(r, 30));
            drainedNotices = wOpts?.getExtraTeamSync?.() ?? [];
            secondDrain = wOpts?.getExtraTeamSync?.() ?? [];
            return "Done";
          },
          abort: async () => undefined,
          shutdown: async () => undefined,
        }) as unknown as PiRpcWorker,
      concludeWorker: async () => undefined,
      cleanupWorker: async () => undefined,
      onWorkerErrorTag: () => undefined,
      onUiPhase: () => undefined,
      log: () => undefined,
      recordEvent: (_l, _s, msg, _k, data) => p1Events.push({ msg, data }),
    });
    assert.equal(triggerBCalls, 1, "Trigger B must fire at most once per Pass");
    assert.equal(drainedNotices.length, 1);
    assert.match(drainedNotices[0], /^\[TEAM SYNC\] \[CRITIC ADVISORY/);
    assert.match(drainedNotices[0], /Pivot to clean teammate/);
    assert.equal(secondDrain.length, 0, "Drained Critic notice must not repeat on subsequent tool calls");
    assert.equal(fs.existsSync(path.join(store.artifactsDir, "critic_brief_p1_stagnation.md")), true);
    assert.ok(p1Events.some((e) => e.msg === "team:critic_brief" && e.data?.trigger === "stagnation" && e.data?.ok === true && e.data?.injected === true));

    // 5. Semantic gate: when Critic returns verdict="on_track" on Trigger B, Team stays 100% silent (no [TEAM SYNC], no brief artifact)
    const onTrackParsed = parseCriticReport(
      '{"verdict":"on_track","hidden_assumptions":[],"exhausted_paths":[],"orthogonal_hypotheses":[],"dispatch_hint":""}',
    );
    assert.ok(onTrackParsed);
    assert.equal(onTrackParsed!.verdict, "on_track");

    const silentChDir = makeTempDir("fruit-v7-critic-silent-");
    try {
      const silentStore = new ChallengeStateStore(silentChDir, ch);
      const silentEvents: Array<{ msg: string; data?: Record<string, unknown> }> = [];
      let silentNotices: string[] = [];
      await runTeamOrchestrator({
        challenge: ch,
        challengeDir: silentChDir,
        store: silentStore,
        preflight: { ready: true, domain: "web", briefing: "b", downloadedFiles: [] },
        slotId: 1,
        pass: 1,
        maxActiveWorkers: 2,
        maxWarmWorkers: 4,
        pass2ForceSniper: false,
        criticStagnationTurns: 2,
        criticStagnationMinElapsedMs: 0,
        criticStagnationMinRemainingMs: 1_000,
        getDeadlineMs: () => Date.now() + 600_000,
        consumeContextResetFlag: () => false,
        getWorkerContextTokens: () => 0,
        runSparseCritic: async () => ({ ok: true, verdict: "on_track", durationMs: 12, filesInspected: [] }),
        spawnWorker: async (wid, wOpts) =>
          ({
            workerId: wid,
            isRunning: () => true,
            canAcceptCommands: () => true,
            didLastMessageCallTools: () => false,
            getTurnCount: () => 2,
            getSessionFile: () => undefined,
            getLastAssistantText: () => "Done",
            getLastMessageText: () => "Done",
            getLastStopReason: () => "stop",
            wasAbortRequested: () => false,
            promptAndWait: async () => {
              wOpts?.getBudgetSuffix?.();
              wOpts?.getBudgetSuffix?.();
              await new Promise((r) => setTimeout(r, 30));
              silentNotices = wOpts?.getExtraTeamSync?.() ?? [];
              return "Done";
            },
            abort: async () => undefined,
            shutdown: async () => undefined,
          }) as unknown as PiRpcWorker,
        concludeWorker: async () => undefined,
        cleanupWorker: async () => undefined,
        onWorkerErrorTag: () => undefined,
        onUiPhase: () => undefined,
        log: () => undefined,
        recordEvent: (_l, _s, msg, _k, data) => silentEvents.push({ msg, data }),
      });
      assert.equal(silentNotices.length, 0, "on_track Critic verdict MUST NOT inject [TEAM SYNC] notice into Lead");
      assert.equal(
        fs.existsSync(path.join(silentStore.artifactsDir, "critic_brief_p1_stagnation.md")),
        false,
        "on_track Critic verdict MUST NOT write stagnation brief artifact",
      );
      assert.ok(
        silentEvents.some((e) => e.msg === "team:critic_brief" && e.data?.verdict === "on_track" && e.data?.injected === false),
      );
    } finally {
      fs.rmSync(silentChDir, { recursive: true, force: true });
    }
  } finally {
    await new Promise<void>((r) => fakeLlm.close(() => r()));
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});
