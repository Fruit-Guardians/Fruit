/**
 * Fruit Studio L2 安全守卫 + Mission/Benchmark 生产消费契约测试：
 * 1. 验证非回环监听默认拒绝（Fail-Closed）、DNS Rebinding Host 拦截、跨站 Origin/Sec-Fetch-Site CSRF 拦截与全局 Bearer 鉴权；
 * 2. 验证 Studio 数据面（GET /api/*）同样受 Host 与 Bearer 保护（只读不等于匿名暴露）；
 * 3. 验证 Mission 落盘产物 -> Studio Reader 端到端契约：不污染 Benchmark Flag 计分、防御性清洗历史 MAX_SAFE_INTEGER 哨兵、
 *    并直接返回原生 Mission report.md（单一事实源）。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildDashboardData,
  buildRunOverview,
  generateRunMarkdownReport,
  getTargetDetail,
} from "../server/reader.js";
import {
  assertSafeStudioBindHost,
  validateLauncherControlRequest,
  validateStudioDataRequest,
} from "../server/security.js";

test("Studio L2 security: refuses unauthenticated non-loopback bind (Fail-Closed)", () => {
  assert.doesNotThrow(() => assertSafeStudioBindHost("127.0.0.1"));
  assert.doesNotThrow(() => assertSafeStudioBindHost("localhost"));
  assert.doesNotThrow(() => assertSafeStudioBindHost("::1"));

  assert.throws(() => assertSafeStudioBindHost("0.0.0.0"), /Refusing to bind/);
  assert.throws(
    () => assertSafeStudioBindHost("0.0.0.0", { allowRemote: "true", authToken: "short" }),
    /Refusing to bind/,
  );
  assert.doesNotThrow(() =>
    assertSafeStudioBindHost("0.0.0.0", {
      allowRemote: "true",
      authToken: "strong-studio-auth-token-0123456789",
    }),
  );
});

test("Studio L2 security: blocks cross-origin CSRF, cross-site fetch, DNS rebinding, and enforces Bearer auth", () => {
  // 合法本地回环浏览器请求放行
  assert.equal(
    validateLauncherControlRequest(
      { host: "127.0.0.1:4318", origin: "http://localhost:5173", "sec-fetch-site": "same-site" },
      { bindHost: "127.0.0.1" },
    ).allowed,
    true,
  );

  // 恶意网页发起的跨站 CSRF 拦截
  const evilOrigin = validateLauncherControlRequest(
    { host: "127.0.0.1:4318", origin: "https://evil.attacker.test" },
    { bindHost: "127.0.0.1" },
  );
  assert.equal(evilOrigin.allowed, false);
  assert.equal(evilOrigin.status, 403);

  // Sec-Fetch-Site: cross-site 拦截
  const crossSite = validateLauncherControlRequest(
    { host: "127.0.0.1:4318", "sec-fetch-site": "cross-site" },
    { bindHost: "127.0.0.1" },
  );
  assert.equal(crossSite.allowed, false);
  assert.equal(crossSite.status, 403);

  // DNS Rebinding 非回环 Host 拦截
  const rebind = validateLauncherControlRequest(
    { host: "rebind.attacker.test:4318" },
    { bindHost: "127.0.0.1" },
  );
  assert.equal(rebind.allowed, false);
  assert.equal(rebind.status, 403);

  // 显式开启 authToken 时强制 Bearer 校验
  const token = "strong-studio-auth-token-0123456789";
  assert.equal(
    validateLauncherControlRequest(
      { host: "127.0.0.1:4318" },
      { bindHost: "127.0.0.1", authToken: token },
    ).status,
    401,
  );
  assert.equal(
    validateLauncherControlRequest(
      { host: "127.0.0.1:4318", authorization: `Bearer ${token}` },
      { bindHost: "127.0.0.1", authToken: token },
    ).allowed,
    true,
  );
});

test("Studio data-plane security: protects GET /api/* against DNS rebinding and enforces Bearer auth when configured", () => {
  const token = "strong-studio-auth-token-0123456789";

  // 本地回环模式拦截非回环 Host（防 DNS Rebinding 窃取评估数据）
  assert.equal(
    validateStudioDataRequest({ host: "evil.rebind.test:4318" }, null, { bindHost: "127.0.0.1" }).status,
    403,
  );
  assert.equal(
    validateStudioDataRequest({ host: "127.0.0.1:4318" }, null, { bindHost: "127.0.0.1" }).allowed,
    true,
  );

  // 开启 authToken 后拒绝匿名读取数据面
  assert.equal(
    validateStudioDataRequest({ host: "127.0.0.1:4318" }, null, { bindHost: "127.0.0.1", authToken: token }).status,
    401,
  );
  // 非 SSE/Report 路由不接受 query token
  assert.equal(
    validateStudioDataRequest({ host: "127.0.0.1:4318" }, token, {
      bindHost: "127.0.0.1",
      authToken: token,
      allowQueryToken: false,
    }).status,
    401,
  );
  // SSE/Report 路由允许 query token，普通路由接受 Bearer header
  assert.equal(
    validateStudioDataRequest({ host: "127.0.0.1:4318" }, token, {
      bindHost: "127.0.0.1",
      authToken: token,
      allowQueryToken: true,
    }).allowed,
    true,
  );
  assert.equal(
    validateStudioDataRequest(
      { host: "127.0.0.1:4318", authorization: `Bearer ${token}` },
      null,
      { bindHost: "127.0.0.1", authToken: token },
    ).allowed,
    true,
  );
});

test("Producer-Consumer contract: Mission artifacts read cleanly in Studio without polluting Benchmark scores or synthesizing fake scorecard", () => {
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), "fruit-studio-contract-"));
  try {
    // 1. 构造一个 Benchmark 批次（3/4 旗 = 75%）
    const benchDir = path.join(runsDir, "bench-01");
    fs.mkdirSync(path.join(benchDir, "web-01"), { recursive: true });
    fs.writeFileSync(
      path.join(benchDir, "live_status.json"),
      JSON.stringify({
        status: "completed",
        updated_at: "2026-12-26T10:00:00.000Z",
        model: "deepseek-flash",
        summaries: [
          {
            unique_code: "web-01",
            name: "Web Bench",
            domain: "web",
            flag_count: 4,
            accepted_flags: 3,
            elapsed_sec: 120,
            prompt_tokens: 10000,
            cached_tokens: 6000,
            completion_tokens: 500,
            resets: 1,
            hot_forked: false,
            failure_tags: [],
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(benchDir, "web-01", "assets.json"),
      JSON.stringify({ unique_code: "web-01", instance_epoch: 1, flag_count: 4, flags: [] }),
    );

    // 2. 构造一个 Mission 批次（含原生 report.md + mission_result.json + 甚至故意放一个历史遗留 MAX_SAFE_INTEGER 测防御清洗）
    const missionRunDir = path.join(runsDir, "mission-01");
    const missionTargetDir = path.join(missionRunDir, "audit-auth");
    fs.mkdirSync(missionTargetDir, { recursive: true });
    const nativeReport = "# Fruit 自主安全评估报告 — audit-auth\n\n- **安全评估结论**: completed_with_findings\n";
    fs.writeFileSync(path.join(missionTargetDir, "report.md"), nativeReport);
    fs.writeFileSync(
      path.join(missionTargetDir, "assets.json"),
      JSON.stringify({
        unique_code: "audit-auth",
        instance_epoch: 1,
        flag_count: Number.MAX_SAFE_INTEGER,
        flags: [],
      }),
    );
    fs.writeFileSync(
      path.join(missionTargetDir, "mission_result.json"),
      JSON.stringify({
        missionId: "audit-auth",
        goal: "Audit auth bypass",
        domain: "web",
        assessmentOutcome: "completed_with_findings",
        elapsedSec: 45,
        promptTokens: 5000,
        cachedTokens: 2000,
        completionTokens: 300,
        verifiedFindings: [
          {
            id: "fd1",
            title: "Header Admin Bypass",
            severity: "critical",
            target: "ro/auth.js:1",
            summary: "Spoofable x-role header",
            source: "m1-w1",
            ts: Date.now(),
          },
        ],
        unverifiedLeads: [],
      }),
    );
    fs.writeFileSync(
      path.join(missionRunDir, "live_status.json"),
      JSON.stringify({
        mode: "mission",
        status: "completed",
        updated_at: "2026-12-26T10:05:00.000Z",
        model: "deepseek-flash",
        mission_outcome: "completed_with_findings",
        verified_findings: 1,
        unverified_leads: 0,
        summaries: [
          {
            unique_code: "audit-auth",
            name: "Audit auth bypass",
            domain: "web",
            mode: "mission",
            flag_count: 0,
            accepted_flags: 0,
            mission_outcome: "completed_with_findings",
            verified_findings: 1,
            unverified_leads: 0,
            elapsed_sec: 45,
            prompt_tokens: 5000,
            cached_tokens: 2000,
            completion_tokens: 300,
            resets: 0,
            hot_forked: false,
            failure_tags: [],
          },
        ],
      }),
    );

    const { overview, targets } = buildRunOverview(runsDir, "mission-01");
    assert.equal(overview.mode, "mission");
    assert.equal(overview.flagsTotal, 0, "Mission run must never leak MAX_SAFE_INTEGER or fake flag_count");
    assert.equal(overview.targetsSolved, 1);
    assert.equal(overview.scorePct, 100);
    assert.equal(overview.verifiedFindings, 1);
    assert.equal(targets[0].flag_count, 0);

    const dash = buildDashboardData(runsDir);
    assert.equal(dash.totalFlagsCaptured, 3, "Benchmark flags total must remain isolated from Mission runs");
    assert.equal(dash.totalFlagsCount, 4, "Mission MAX_SAFE_INTEGER must never pollute global totalFlagsCount");
    assert.ok(
      dash.recentFindings.some((f) => f.title === "Header Admin Bypass"),
      "Studio dashboard must surface native verified Mission findings",
    );

    // 单一事实源：下载 Mission 报告必须直接返回原生 report.md，而非合成假 Benchmark Scorecard
    const downloaded = generateRunMarkdownReport(runsDir, "mission-01");
    assert.equal(downloaded, nativeReport);

    // TargetWorkbench 详情接口同样原生返回 mission 模式、零伪旗标、report.md 与结构化 verifiedFindings
    const targetDetail = getTargetDetail(runsDir, "mission-01", "audit-auth");
    assert.equal(targetDetail.summary.mode, "mission");
    assert.equal(targetDetail.summary.flag_count, 0);
    assert.equal(targetDetail.summary.verified_findings, 1);
    assert.equal(targetDetail.nativeReport, nativeReport);
    assert.equal(targetDetail.missionResult?.assessmentOutcome, "completed_with_findings");
    assert.equal(targetDetail.missionResult?.verifiedFindings.length, 1);
    assert.equal(targetDetail.missionResult?.verifiedFindings[0].title, "Header Admin Bypass");
  } finally {
    fs.rmSync(runsDir, { recursive: true, force: true });
  }
});
