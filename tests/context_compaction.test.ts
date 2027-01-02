/**
 * 原生同会话上下文压缩回归与真实 Pi 1.11.0 RPC 端到端测试：
 * 1. 验证 `resolvePiCompactionSettings` 与 `writeIsolatedModelsJson` 跨 1M/262k/128k/64k/32k 窗口单调生成 `settings.json`；
 * 2. 验证 `pruneMessagesForCompaction` 压缩前确定性预折叠并保留 `[Ref: ...]` / `archived at` 指针，杜绝摘要自身溢出；
 * 3. 验证 `buildCompactionRehydrationBlock` + `mergeCompactionRehydration` 幂等替换旧重注段不重复堆积；
 * 4. 验证 `CompactionCircuitBreaker` 连续失败与总次数熔断；
 * 5. REAL Pi 1.11.0 RPC E2E：验证真实 Pi 进程在多轮工具循环越过阈值时原地触发 `session_before_compact` -> 安全领域摘要 + L0 实时态重注 -> 写入 `CompactionEntry` -> 清零 L2 掩码切点 -> 同进程无缝续跑（零 `abort()` 硬杀）。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  buildCompactionRehydrationBlock,
  CompactionCircuitBreaker,
  mergeCompactionRehydration,
  pruneMessagesForCompaction,
  REHYDRATION_SECTION_MARKER,
  resolvePiCompactionSettings,
} from "../src/kernel/runtime/compaction_policy.js";
import { LocalLlmProxy } from "../src/kernel/llm/llm_proxy.js";
import { PiRpcWorker, writeIsolatedModelsJson } from "../src/kernel/runtime/pi_runner.js";
import {
  resolveEffectiveContextResetTokens,
  resolveEffectiveContextWindow,
  resolveEffectiveMaxTokens,
} from "../src/kernel/llm/proxy_helpers.js";
import { ChallengeStateStore } from "../src/kernel/state/state_store.js";
import { makeTempDir } from "./helpers.js";
import { MockLlmServer } from "./mock-arena/server.js";

test("resolvePiCompactionSettings scales reserveTokens and keepRecentTokens monotonically across windows and writes settings.json", () => {
  const cases = [
    { label: "1M DeepSeek", model: "deepseek-v4.1-flash", env: {}, wantTrigger: 650_000 },
    { label: "262k Qwen", model: "qwen4-35b", env: {}, wantTrigger: 204_472 },
    { label: "128k", model: "custom-model", env: { FRUIT_CONTEXT_WINDOW: "131072" }, wantTrigger: 102_236 },
    { label: "64k", model: "custom-model", env: { FRUIT_CONTEXT_WINDOW: "65536" }, wantTrigger: 45_056 },
    { label: "32k", model: "custom-model", env: { FRUIT_CONTEXT_WINDOW: "32768" }, wantTrigger: 20_480 },
  ];

  for (const tc of cases) {
    const win = resolveEffectiveContextWindow(tc.model, tc.env);
    const maxTok = resolveEffectiveMaxTokens(win, tc.env);
    const target = resolveEffectiveContextResetTokens(650_000, tc.model, tc.env);
    const cfg = resolvePiCompactionSettings({
      contextWindow: win,
      maxTokens: maxTok,
      targetCompactTokens: target,
    });
    assert.equal(cfg.enabled, true, tc.label);
    assert.equal(win - cfg.reserveTokens, tc.wantTrigger, `${tc.label}: Pi trigger threshold`);
    assert.ok(cfg.keepRecentTokens >= 6_000 && cfg.keepRecentTokens <= 32_000, `${tc.label}: keepRecent bounds`);
    assert.ok(cfg.keepRecentTokens < tc.wantTrigger * 0.5, `${tc.label}: keepRecent frees space`);
  }

  // Verify writeIsolatedModelsJson writes both models.json and settings.json cleanly
  const dir = makeTempDir("fruit-compact-cfg-");
  const prevWin = process.env.FRUIT_CONTEXT_WINDOW;
  const prevReset = process.env.FRUIT_CONTEXT_RESET_TOKENS;
  delete process.env.FRUIT_CONTEXT_WINDOW;
  delete process.env.FRUIT_CONTEXT_RESET_TOKENS;
  try {
    writeIsolatedModelsJson(dir, 12345, "qwen4-35b", "w1", "executor", undefined, "tok-1", 650_000);
    const settingsPath = path.join(dir, "settings.json");
    assert.ok(fs.existsSync(settingsPath), "settings.json must be written alongside models.json");
    const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf-8")) as {
      compaction: { enabled: boolean; reserveTokens: number; keepRecentTokens: number };
    };
    assert.equal(parsed.compaction.enabled, true);
    assert.equal(262_144 - parsed.compaction.reserveTokens, 204_472);
    assert.ok(parsed.compaction.keepRecentTokens >= 20_000);
  } finally {
    if (prevWin !== undefined) process.env.FRUIT_CONTEXT_WINDOW = prevWin;
    if (prevReset !== undefined) process.env.FRUIT_CONTEXT_RESET_TOKENS = prevReset;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pruneMessagesForCompaction caps oversized transcripts without mutating inputs while preserving artifact refs", () => {
  const originalToolText =
    `HTTP/1.1 200 OK\n${"X".repeat(12_000)}\n[Ref: ro/server.py:10-45]\n` +
    `[output-governor archived at artifacts/w1/step_0003_bash.log]\nTAIL_ANCHOR_999`;
  const messages = Array.from({ length: 40 }, (_, idx) => ({
    role: idx % 2 === 0 ? "assistant" : "toolResult",
    content: [{ type: "text", text: idx % 2 === 0 ? `Analyzing step ${idx}: ${"A".repeat(4_000)}` : originalToolText }],
  }));

  const res = pruneMessagesForCompaction(messages, 65_536);
  assert.ok(res.prunedCount > 0);
  assert.ok(res.totalCharsAfter <= Math.floor(65_536 * 2.2), `Expected totalChars <= budget, got ${res.totalCharsAfter}`);
  // Original array elements must remain untouched
  assert.equal((messages[1].content[0] as { text: string }).text, originalToolText);
  // Preserved pointers survive pre-pruning
  const prunedToolText = (res.messages[1].content[0] as { text: string }).text;
  assert.match(prunedToolText, /\[Ref: ro\/server\.py:10-45\]/);
  assert.match(prunedToolText, /archived at artifacts\/w1\/step_0003_bash\.log/);
});

test("buildCompactionRehydrationBlock and mergeCompactionRehydration replace stale rehydration idempotently", () => {
  const dir = makeTempDir("fruit-rehydrate-");
  try {
    const ch = {
      unique_code: "rehyd-01",
      name: "Rehydration Test",
      description: "Test live rehydration",
      flag_count: 2,
      correct_flag_count: 0,
      is_completed: false,
    };
    const store = new ChallengeStateStore(dir, ch);
    store.registerContainerEpoch(["10.10.0.5:8080"]);
    store.upsertCredential({ kind: "cookie", principal: "admin", secret: "sess=xyz", scope: "target_0" }, "w1");
    store.upsertPivot({ host: "10.10.0.9", access: "user", pty_session: "piv1" }, "w1", { proxyPort: 9999 });

    const block1 = buildCompactionRehydrationBlock({
      challenge: ch,
      store,
      sharedPtys: [{ name: "piv1" }],
      teamRosterBlock: "## Active Team Pool\n- w1 [running] auth audit",
    });
    assert.match(block1, /10\.10\.0\.5:8080/);
    assert.match(block1, /principal=admin/);
    assert.match(block1, /Verified Pivot: 10\.10\.0\.9/);
    assert.match(block1, /Live shared PTYs: piv1/);
    assert.match(block1, /w1 \[running\] auth audit/);

    const firstMerged = mergeCompactionRehydration("## Goal\nAudit target", block1);
    assert.equal(firstMerged.split(REHYDRATION_SECTION_MARKER).length - 1, 1);

    const block2 = buildCompactionRehydrationBlock({
      challenge: ch,
      store,
      teamRosterBlock: "## Active Team Pool\n- w1 [idle] auth audit done",
    });
    const secondMerged = mergeCompactionRehydration(firstMerged, block2);
    assert.equal(secondMerged.split(REHYDRATION_SECTION_MARKER).length - 1, 1, "Must replace old rehydration block instead of duplicating");
    assert.match(secondMerged, /w1 \[idle\] auth audit done/);
    assert.equal(secondMerged.includes("w1 [running] auth audit"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CompactionCircuitBreaker trips after consecutive failures or max compactions and resets failure streak on success", () => {
  const breaker = new CompactionCircuitBreaker(2, 3);
  assert.equal(breaker.canCompact().allowed, true);
  assert.equal(breaker.recordFailure().tripped, false);
  breaker.recordSuccess();
  assert.equal(breaker.getStats().consecutiveFailures, 0);
  assert.equal(breaker.getStats().totalCompactions, 1);

  assert.equal(breaker.recordFailure().tripped, false);
  const secondFail = breaker.recordFailure();
  assert.equal(secondFail.tripped, true);
  assert.equal(breaker.canCompact().allowed, false);

  const capBreaker = new CompactionCircuitBreaker(2, 2);
  capBreaker.recordSuccess();
  capBreaker.recordSuccess();
  assert.equal(capBreaker.canCompact().allowed, false);
});

test("REAL Pi 1.11.0 RPC E2E: native in-session compaction replaces CTX-RESET abort, rehydrates live state, resets L2 mask, and continues in the same process", async () => {
  const dir = makeTempDir("fruit-real-compact-");
  const prevWin = process.env.FRUIT_CONTEXT_WINDOW;
  const prevReset = process.env.FRUIT_CONTEXT_RESET_TOKENS;
  const prevMaxTok = process.env.FRUIT_MAX_TOKENS;

  let mainTurn = 0;
  let sawCompactionSummarizerCall = false;
  let sawSecurityInstructions = false;
  let postCompactionTurnSawRehydratedState = false;
  let postCompactionTurnCount = 0;

  const mockLlm = new MockLlmServer([], {
    onRoleRequest: (_role, messages) => {
      const joined = messages
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
        .join("\n");

      // Pi native compaction summarization call routed through L0 proxy (both full history and split-turn prefix)
      if (
        (joined.includes("<conversation>") && joined.includes("context checkpoint summary")) ||
        (joined.includes("# Conversation") && joined.includes("earlier context from an ongoing conversation"))
      ) {
        sawCompactionSummarizerCall = true;
        if (joined.includes("autonomous security engineering")) {
          sawSecurityInstructions = true;
        }
        return {
          content: [
            "## Goal",
            "Complete multi-step security verification without losing session state.",
            "",
            "## Progress",
            "### Done",
            "- [x] Verified step 1 and step 2 markers via bash.",
            "",
            "### In Progress",
            "- [ ] Finish final verification step.",
            "",
            "## Key Decisions",
            "- **Keep session live**: Continue directly from exact anchors.",
            "",
            "## Next Steps",
            "1. Output final verified completion message.",
            "",
            "## Critical Context",
            "- Exact marker: COMPACT_E2E_OK",
          ].join("\n"),
          promptTokens: 2_500,
          cachedTokens: 0,
          completionTokens: 160,
        };
      }

      mainTurn += 1;
      if (mainTurn === 1) {
        return {
          toolCalls: [{ id: "tc_1", name: "bash", arguments: { command: "python3 -c 'print(\"STEP_1_MARKER \" + \"A\"*14000)'" } }],
          promptTokens: 11_000,
          cachedTokens: 0,
          completionTokens: 400,
        };
      }
      if (mainTurn === 2) {
        // Exceed 16,000 target threshold (32,768 window - 16,768 reserveTokens) with enough message bytes > keepRecentTokens (6,000)
        return {
          toolCalls: [{ id: "tc_2", name: "bash", arguments: { command: "python3 -c 'print(\"STEP_2_MARKER \" + \"B\"*14000)'" } }],
          promptTokens: 19_500,
          cachedTokens: 10_000,
          completionTokens: 400,
        };
      }
      postCompactionTurnCount += 1;
      if (joined.includes("Live Runtime State (Rehydrated by L0)") && joined.includes("w1 [running] auth audit")) {
        postCompactionTurnSawRehydratedState = true;
      }
      return {
        content: "Final answer after seamless in-session compaction: COMPACT_E2E_OK",
        promptTokens: 4_200,
        cachedTokens: 0,
        completionTokens: 30,
      };
    },
  });

  const llmUrl = await mockLlm.start();
  const proxy = new LocalLlmProxy({
    upstreamBaseUrl: llmUrl,
    apiKeys: ["compact-test-key"],
    hosted: false,
    requireV1Auth: true,
  });
  await proxy.start();

  let compactionDoneNotified = false;
  let worker: PiRpcWorker | null = null;
  try {
    process.env.FRUIT_CONTEXT_WINDOW = "32768";
    process.env.FRUIT_CONTEXT_RESET_TOKENS = "16000";
    process.env.FRUIT_MAX_TOKENS = "4096";

    const chDir = path.join(dir, "compact-e2e");
    const store = new ChallengeStateStore(chDir, {
      unique_code: "compact-e2e",
      name: "Compaction E2E",
      description: "Verify Pi native in-session compaction",
      flag_count: 1,
      correct_flag_count: 0,
      is_completed: false,
    });
    store.registerContainerEpoch(["10.20.0.5:8080"]);

    const workerDir = store.ensureWorkerDir("s1-p1-lead");
    const sessionDir = path.join(workerDir, ".pi-sessions");
    worker = new PiRpcWorker({
      workerId: "s1-p1-lead",
      challengeCode: "compact-e2e",
      challengeDir: chDir,
      workerDir,
      roDir: store.roDir,
      artifactsDir: store.artifactsDir,
      proxyPort: proxy.getPort(),
      modelId: "qwen4-35b",
      role: "executor",
      systemPrompt: "You are a concise test security agent. Follow tool calls and finish cleanly.",
      allowedTargets: ["10.20.0.5:8080"],
      forbiddenHosts: [],
      domain: "web",
      maxNoProgressTurns: 10,
      maxTurns: 10,
      contextResetTokens: 16_000,
      sessionDir,
      enableCodemode: false,
    });

    proxy.registerWorker({
      workerId: worker.workerId,
      workerToken: worker.workerToken,
      challengeCode: "compact-e2e",
      challengeDir: chDir,
      proxyLogPath: store.proxyLogPath,
      pass: 1,
      deadlineMs: Date.now() + 120_000,
      contextResetTokens: 16_000,
      onFlag: async () => ({ accepted: false }),
      onAsset: async (payload) => {
        if (payload.kind === "compaction_done") {
          compactionDoneNotified = true;
          proxy.resetWorkerMaskState(worker!.workerId);
          return { accepted: true };
        }
        return { accepted: true };
      },
      getCompactionState: () =>
        buildCompactionRehydrationBlock({
          challenge: {
            unique_code: "compact-e2e",
            name: "Compaction E2E",
            description: "",
            flag_count: 1,
            correct_flag_count: 0,
            is_completed: false,
          },
          store,
          teamRosterBlock: "## Active Team Pool\n- w1 [running] auth audit",
        }),
      getTeamSync: () => [],
      getFlagStatus: () => ({ collected: 0, total: 1, completed: false }),
    });

    await worker.start();
    await worker.promptAndWait("Run step 1, step 2, then report final marker.", 30_000);

    assert.equal(worker.wasAbortRequested(), false, "In-session compaction MUST NOT abort the worker");
    assert.equal(sawCompactionSummarizerCall, true, "Pi must invoke native compaction summarizer");
    assert.equal(sawSecurityInstructions, true, "Extension must inject SECURITY_COMPACTION_INSTRUCTIONS");
    assert.equal(compactionDoneNotified, true, "session_compact must notify L0 to reset L2 mask state");
    assert.ok(worker.getCompactionCount() >= 1, "PiRpcWorker must observe compaction_end");
    assert.equal(postCompactionTurnCount, 1, "Same Pi process must seamlessly continue after compaction");
    assert.equal(
      postCompactionTurnSawRehydratedState,
      true,
      "Post-compaction turn must receive L0 rehydrated live runtime state",
    );
    assert.match(worker.getLastAssistantText(), /COMPACT_E2E_OK/);

    // Verify first-class CompactionEntry was persisted in session JSONL
    const sessFile = worker.getSessionFile();
    assert.ok(sessFile && fs.existsSync(sessFile), "Session JSONL must exist");
    const entries = fs
      .readFileSync(sessFile, "utf-8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { type?: string; summary?: string });
    const compactionEntry = entries.find((e) => e.type === "compaction");
    assert.ok(compactionEntry, "Session JSONL must contain a first-class CompactionEntry");
    assert.match(String(compactionEntry.summary ?? ""), /Live Runtime State \(Rehydrated by L0\)/);
  } finally {
    if (worker) await worker.shutdown().catch(() => undefined);
    await proxy.stop();
    await mockLlm.stop();
    if (prevWin !== undefined) process.env.FRUIT_CONTEXT_WINDOW = prevWin;
    else delete process.env.FRUIT_CONTEXT_WINDOW;
    if (prevReset !== undefined) process.env.FRUIT_CONTEXT_RESET_TOKENS = prevReset;
    else delete process.env.FRUIT_CONTEXT_RESET_TOKENS;
    if (prevMaxTok !== undefined) process.env.FRUIT_MAX_TOKENS = prevMaxTok;
    else delete process.env.FRUIT_MAX_TOKENS;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
