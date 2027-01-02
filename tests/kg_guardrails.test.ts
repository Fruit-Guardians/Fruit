import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { replay } from "../src/vendor/pinwhy-core/lib/core.js";
import { sanitizeBoardWrite } from "../src/kernel/state/evidence_gate.js";
import { computeCapabilityProfile, computeReopenTier } from "../src/kernel/state/dead_end_revival.js";
import { ChallengeStateStore } from "../src/kernel/state/state_store.js";
import { extractIntentContextSpec } from "../src/kernel/runtime/wave_context.js";
import { ingestConcludeReport } from "../src/strategy/conclude.js";
import type { Challenge } from "../src/kernel/core/types.js";
import { makeTempDir } from "./helpers.js";

function challenge(code: string): Challenge {
  return {
    unique_code: code,
    name: "KG Guardrails",
    description: "Scoped exclusions, tier revival, capability ladder, anti-anchor snapshot",
    flag_count: 1,
    correct_flag_count: 0,
    is_completed: false,
  };
}

function storeFor(dir: string, code: string): ChallengeStateStore {
  const store = new ChallengeStateStore(dir, challenge(code));
  store.registerContainerEpoch(["10.0.0.9:8080"]);
  return store;
}

test("KG-1: dead conclusions require scoped excluded_scope and preserve it on the node", () => {
  const dir = makeTempDir("fruit-kg-scope-");
  try {
    const evidence = "HTTP/1.1 403 Forbidden on GET /admin with anonymous cookie";
    const missing = sanitizeBoardWrite(
      { type: "hypothesis", title: "Admin route is dead", status: "dead", evidence_artifact: evidence },
      dir,
    );
    assert.equal(missing.downgraded, true);
    assert.equal(missing.status, "dead");
    assert.equal(missing.quarantined, true);
    assert.equal(missing.downgradedReason, "missing excluded_scope");
    const missingEvidence = sanitizeBoardWrite(
      { type: "hypothesis", title: "Unbacked dead end", status: "dead", evidence_artifact: "" },
      dir,
    );
    assert.equal(missingEvidence.status, "dead");
    assert.equal(missingEvidence.quarantined, true);
    assert.equal(missingEvidence.downgradedReason, "missing valid evidence_artifact");
    assert.ok(!("open" === missingEvidence.status), "missing-field dead_end must never become an open lead");
    const missingClass = sanitizeBoardWrite(
      {
        type: "hypothesis",
        title: "Missing class",
        status: "dead",
        evidence_artifact: evidence,
        excluded_scope: "GET /admin with anonymous cookie",
        target_scope: "/admin",
      },
      dir,
    );
    assert.equal(missingClass.downgradedReason, "missing_failure_class");
    const missingTarget = sanitizeBoardWrite(
      {
        type: "hypothesis",
        title: "Missing target",
        status: "dead",
        evidence_artifact: evidence,
        excluded_scope: "GET /admin with anonymous cookie",
        failure_class: "access_denied",
      },
      dir,
    );
    assert.equal(missingTarget.downgradedReason, "missing_target_scope");
    const scoped = sanitizeBoardWrite(
      {
        type: "hypothesis",
        title: "Anonymous GET /admin",
        status: "dead",
        evidence_artifact: evidence,
        excluded_scope: "GET /admin with anonymous cookie",
        failure_class: "access_denied",
        target_scope: "/admin",
      },
      dir,
    );
    assert.equal(scoped.downgraded, false);
    assert.equal(scoped.status, "dead");
    assert.equal(scoped.excluded_scope, "GET /admin with anonymous cookie");
    assert.equal(scoped.failure_class, "access_denied");
    assert.equal(scoped.target_scope, "/admin");

    const store = storeFor(dir, "kg-scope-01");
    const res = store.recordValidatedNode({
      type: "hypothesis",
      title: "Anonymous GET /admin",
      status: "dead",
      evidence_artifact: evidence,
      excluded_scope: "GET /admin with anonymous cookie",
      failure_class: "access_denied",
      target_scope: "/admin",
    });
    assert.equal(res.downgraded, false);
    const node = replay(dir).nodes[res.node.id];
    assert.equal(node?.status, "dead");
    assert.equal(node?.excluded_scope, "GET /admin with anonymous cookie");
    assert.equal(node?.failure_class, "access_denied");
    assert.equal(node?.target_scope, "/admin");
    assert.ok((node?.tags ?? []).includes("exhausted_method"));

    // 缺证据的 dead_end 仍被隔离为 dead，且后续能力解锁也不得自动把它变回 open 新线索
    const quarantined = store.recordValidatedNode({
      type: "hypothesis",
      title: "Quarantined unbacked admin dead end",
      status: "dead",
      evidence_artifact: "",
      excluded_scope: "GET /admin with anonymous cookie",
      failure_class: "access_denied",
      target_scope: "/admin",
    });
    assert.equal(quarantined.downgraded, true);
    assert.equal(quarantined.node.status, "dead");
    assert.match(String(quarantined.node.detail ?? ""), /VerifierGate.*Quarantined/);
    store.upsertCredential({ kind: "cookie", principal: "admin", secret: "s=1", scope: "/admin" }, "w1");
    assert.equal(replay(dir).nodes[quarantined.node.id]?.status, "dead", "quarantined dead end must not auto-reopen");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("KG-2: dead-end revival uses structured failure_class/target_scope and capability tier without text keywords", () => {
  const dir = makeTempDir("fruit-kg-tier-");
  try {
    const store = storeFor(dir, "kg-tier-01");
    const evFile = path.join(store.artifactsDir, "ev404.log");
    fs.writeFileSync(evFile, "observed runtime mismatch during probe");

    const related = store.recordValidatedNode({
      type: "hypothesis",
      title: "Admin panel state transition",
      // Deliberately contains none of 401/403/404/empty/nothing-mounted markers.
      detail: "state did not bind while probing the panel",
      status: "dead",
      evidence_artifact: evFile,
      excluded_scope: "probe admin panel without active role",
      failure_class: "access_denied",
      target_scope: "admin-panel",
    });
    const unrelated = store.recordValidatedNode({
      type: "hypothesis",
      title: "Parser edge case",
      detail: "input shape was altered and still no transformation happened",
      status: "dead",
      evidence_artifact: evFile,
      excluded_scope: "single encoding variant against parser",
      failure_class: "input_rejected",
      target_scope: "billing-export",
    });
    assert.equal(replay(dir).nodes[related.node.id]?.status, "dead");
    assert.equal(replay(dir).nodes[unrelated.node.id]?.status, "dead");

    // ADR-0021: upsertCredential MUST NOT silently auto-reopen dead ends in the background;
    // explicit reopenBlockedDeadEndsOnUnlock remains deterministic when deliberately invoked.
    store.upsertCredential({ kind: "cookie", principal: "user1", secret: "s1", scope: "admin-panel" }, "w1");
    assert.equal(replay(dir).nodes[related.node.id]?.status, "dead");
    const reopenedCount = store.reopenBlockedDeadEndsOnUnlock("w1", "credential:cookie", {
      tokens: ["admin-panel", "user1"],
      failureClasses: ["access_denied"],
    });
    assert.equal(reopenedCount, 1);
    const reopened = replay(dir).nodes[related.node.id];
    assert.equal(reopened?.status, "open");
    assert.match(String(reopened?.detail ?? ""), /\[ReopenedTier=/);

    // Same capability tier: another credential with same kind@scope does not change the tier fingerprint.
    store.upsertCredential({ kind: "cookie", principal: "user2", secret: "s2", scope: "admin-panel" }, "w2");
    assert.equal(replay(dir).nodes[unrelated.node.id]?.status, "dead");

    // Unrelated class/entity remains dead even on explicit unlock after a new capability bucket appears.
    store.upsertCredential({ kind: "password", principal: "admin", secret: "p3", scope: "admin-panel" }, "w2");
    store.reopenBlockedDeadEndsOnUnlock("w2", "credential:password", {
      tokens: ["admin-panel", "admin"],
      failureClasses: ["access_denied"],
    });
    assert.equal(replay(dir).nodes[unrelated.node.id]?.status, "dead");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("KG-3: objective state ladder ignores duplicate same-scope credentials while still tracking real foothold/subnet upgrades", () => {
  const dir = makeTempDir("fruit-kg-ladder-");
  try {
    const store = storeFor(dir, "kg-ladder-01");
    store.upsertCredential({ kind: "cookie", principal: "userA", secret: "sess-a", scope: "target_0" }, "w1");
    const cap1 = computeCapabilityProfile(store.getAssets(), store.acceptedFlagCount());
    const tier1 = computeReopenTier(store.getAssets(), store.acceptedFlagCount());
    assert.equal(cap1.level, 1);

    // Same bucket (cookie@target_0), different user: capability score does not inflate
    store.upsertCredential({ kind: "cookie", principal: "userB", secret: "sess-b", scope: "target_0" }, "w2");
    const capDup = computeCapabilityProfile(store.getAssets(), store.acceptedFlagCount());
    assert.equal(capDup.score, cap1.score);
    assert.equal(computeReopenTier(store.getAssets(), store.acceptedFlagCount()), tier1);

    // Real verified foothold pivot (root) escalates both capability level/score and reopen tier
    store.upsertPivot({ host: "10.0.1.5", access: "root", via: "ssh" }, "w2", { proxyPort: 9999 });
    const capRoot = computeCapabilityProfile(store.getAssets(), store.acceptedFlagCount());
    assert.ok(capRoot.score > cap1.score);
    assert.equal(capRoot.level, 3);
    assert.notEqual(computeReopenTier(store.getAssets(), store.acceptedFlagCount()), tier1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("KG-4: blocking anomalies are first-class findings and assets_only snapshot strips noise", () => {
  const dir = makeTempDir("fruit-kg-anchor-");
  try {
    const store = storeFor(dir, "kg-anchor-01");
    store.upsertEndpoint({ target_alias: "target_0", method: "GET", path: "/noise-endpoint", status: 200 });
    store.recordAttempt({
      endpoint: "/noise-endpoint",
      method: "GET",
      status: 200,
      outcome: "HTTP 200",
      source: "sniffer:bash",
    });
    store.recordValidatedNode({
      type: "fact",
      title: "Low-value banner fact",
      status: "confirmed",
      evidence_artifact: "HTTP/1.1 200 OK banner=Server: nginx",
    });
    const report = ingestConcludeReport(
      {
        confirmed_facts: [],
        credentials: [],
        internal_hosts: [],
        dead_ends: [
          {
            title: "Basic SQLi payloads",
            detail: "Only plain single quotes tested",
            evidence_artifact: "HTTP/1.1 403 blocked q=%27",
            excluded_scope: "q=' OR 1=1 -- with single encoding",
            failure_class: "input_rejected",
            target_scope: "/api/search",
          },
        ],
        blocking_anomalies: [
          {
            title: "WAF bypassed but backend returns empty list",
            detail: "Cause unknown; must verify backend received bytes",
            expected: "SQL error or different rows",
            observed: '{"results":[]}',
            evidence_artifact: "HTTP/1.1 200 OK body={\"results\":[]}",
          },
        ],
        open_leads: [],
        artifact_refs: [],
      },
      store,
      { proxyPort: 9999 },
      "w1",
      "test",
    );
    assert.equal(report.factsWritten, 0);
    assert.ok(Object.values(replay(dir).nodes).some((n) => n.type === "finding" && String(n.title).includes("[BLOCKING]")));

    const assetsOnly = store.renderCompactSnapshot(3000, undefined, "assets_only");
    assert.match(assetsOnly, /Blocking Anomalies/);
    assert.match(assetsOnly, /WAF bypassed but backend returns empty list/);
    assert.match(assetsOnly, /Scoped Tried Methods/);
    assert.match(assetsOnly, /single encoding/);
    assert.equal(assetsOnly.includes("## Discovered Endpoints"), false);
    assert.equal(assetsOnly.includes("## Confirmed Facts"), false);

    const full = store.renderCompactSnapshot(6000);
    assert.match(full, /Low-value banner fact/);
    assert.match(full, /Blocking Anomalies/);
    assert.match(full, /Coverage Buckets/);
    assert.ok(!full.includes("## Attempt Ledger"), "raw attempt ledger must be replaced by coverage buckets");

    assert.equal(extractIntentContextSpec("[context_mode=assets_only]").contextMode, "assets_only");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});