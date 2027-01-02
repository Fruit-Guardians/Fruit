/**
 * CTF²（DASCTF Agent 竞技场）独立协议适配层回归测试：
 * 验证 `scripts/bridges/ctf2_bridge.ts` 在零修改 Fruit `src/` 内核的前提下，与真实 `TSecClient` 完整对齐：
 * - 鉴权隔离（桥接令牌 vs 真实 `CTF2_AGENT_TOKEN`）；
 * - 题目拉取与详情补齐（含静态附件题 `has_container=false` + 多 Flag 套件 `sub_flags` + 跳过选择题）；
 * - 容器启动轮询 `access_ready`、遇 `agent_environment_limit` 自动回收、`TSecClient.closeWithRetry` 归属核验闭环；
 * - 附件本地签名代理下载（`/attachment/<nonce>/...`）；
 * - 提旗（`confirmation: true`、套件 `sub_flag_id`、`already_solved -> duplicate`、`submission_cooldown -> transient_error`）与脱敏笔记回写。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import { Ctf2Bridge, normalizeCtf2AccessAddrs, rankAndFilterStubs } from "../scripts/bridges/ctf2_bridge.js";
import { TSecClient } from "../src/arenas/tsecbench.js";
import { makeTempDir } from "./helpers.js";

test("normalizeCtf2AccessAddrs normalizes web_url, http/https, tcp, tls/ssl, and nc/ncat --ssl formats", () => {
  assert.deepEqual(
    normalizeCtf2AccessAddrs({
      access_urls: [
        { type: "web", url: "tcp://node1.dasctf.com:28123", web_url: "http://node1.dasctf.com:28123/" },
        { type: "tcp", url: "nc node2.dasctf.com 31337" },
        { type: "tcp", url: "ncat --ssl node3.env.ctf2.wetolink.com 9997" },
        { type: "tls", url: "node4.env.ctf2.wetolink.com:9997" },
        { type: "tcp", url: "ssl://node5.env.ctf2.wetolink.com:9997" },
      ],
      access_url: "https://secure.dasctf.com:8443/app",
    }),
    [
      "node1.dasctf.com:28123",
      "node2.dasctf.com:31337",
      "tls://node3.env.ctf2.wetolink.com:9997",
      "tls://node4.env.ctf2.wetolink.com:9997",
      "tls://node5.env.ctf2.wetolink.com:9997",
      "https://secure.dasctf.com:8443",
    ],
  );
});

test("Ctf2Bridge interoperates E2E with TSecClient (container lifecycle, auto-reclaim, attachments, suite submit, cooldown)", async () => {
  const EXPECTED_CTF2_TOKEN = "ctf2_test_secret_token_never_leak";
  const PRACTICE_ID = "11111111-1111-1111-1111-111111111111";
  const WEB_CH_ID = "22222222-2222-2222-2222-222222222222";
  const STATIC_CH_ID = "33333333-3333-3333-3333-333333333333";
  const STALE_CH_ID = "44444444-4444-4444-4444-444444444444";
  const FILE_ID = "55555555-5555-5555-5555-555555555555";
  const SUB_1 = "66666666-6666-6666-6666-666666666661";
  const SUB_2 = "66666666-6666-6666-6666-666666666662";

  let staleActive = true;
  let webStartCalls = 0;
  let webPollCalls = 0;
  let webDeleteCalls = 0;
  let cooldownRemaining = 1;
  const submittedBodies: Array<Record<string, unknown>> = [];
  const postedNotes: Array<Record<string, unknown>> = [];

  const mockCtf2 = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = u.pathname;
    const method = req.method ?? "GET";

    // 签名附件文件直链（不需要 Bearer 头）
    if (method === "GET" && pathname === "/signed-file/chall.zip") {
      const payload = Buffer.from("PK_MOCK_ARCHIVE_BYTES");
      res.writeHead(200, { "Content-Type": "application/zip", "Content-Length": String(payload.byteLength) });
      res.end(payload);
      return;
    }

    // 其余全部 CTF² Open API 端点必须携带真实 Bearer CTF2_AGENT_TOKEN
    if (req.headers.authorization !== `Bearer ${EXPECTED_CTF2_TOKEN}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: false, code: "unauthorized", message: "bad token" }));
      return;
    }

    const readBody = async (): Promise<Record<string, unknown>> => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const t = Buffer.concat(chunks).toString("utf-8").trim();
      return t ? (JSON.parse(t) as Record<string, unknown>) : {};
    };

    if (method === "GET" && pathname === "/api/open/v1/user/agent/me/") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          success: true,
          data: {
            agent: { id: "a1", name: "Fruit", status: "active" },
            quotas: {
              max_environments: 1,
              active_environments: staleActive ? 1 : 0,
              active_environment_items: staleActive
                ? [{ target_id: "t-stale", source: "practice", practice_id: PRACTICE_ID, challenge_id: STALE_CH_ID }]
                : [],
            },
          },
        }),
      );
      return;
    }

    if (method === "GET" && pathname === "/api/open/v1/user/agent/next-challenges/") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          success: true,
          data: {
            items: [
              {
                id: WEB_CH_ID,
                friendly_id: "PCHAL-2026-0001",
                name: "WarmUp Web Suite",
                category: "WEB",
                difficulty: "Easy",
                points: 100,
                has_container: true,
                has_attachments: false,
                is_solved: false,
                practice_ground_id: PRACTICE_ID,
                source: { type: "practice", practice_ground_id: PRACTICE_ID },
              },
              {
                id: STATIC_CH_ID,
                friendly_id: "PCHAL-2026-0002",
                name: "Offline Rev",
                category: "REVERSE",
                difficulty: "Easy",
                points: 50,
                has_container: false,
                has_attachments: true,
                is_solved: false,
                practice_ground_id: PRACTICE_ID,
                source: { type: "practice", practice_ground_id: PRACTICE_ID },
              },
            ],
            total: 2,
          },
        }),
      );
      return;
    }

    if (method === "GET" && pathname === `/api/open/v1/user/practice/${PRACTICE_ID}/challenges/${WEB_CH_ID}/`) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          success: true,
          data: {
            id: WEB_CH_ID,
            name: "WarmUp Web Suite",
            category: "WEB",
            difficulty: "Easy",
            points: 100,
            has_container: true,
            is_solved: false,
            description: "Find both sub-flags on the web service.",
            flag_completion_mode: "all",
            sub_flags: [
              { id: SUB_1, index: 1, description: "First flag", points: 40, is_solved: false },
              { id: SUB_2, index: 2, description: "Second flag", points: 60, is_solved: false },
            ],
            solved_sub_flag_count: 0,
            files: [],
          },
        }),
      );
      return;
    }

    if (method === "GET" && pathname === `/api/open/v1/user/practice/${PRACTICE_ID}/challenges/${STATIC_CH_ID}/`) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          success: true,
          data: {
            id: STATIC_CH_ID,
            name: "Offline Rev",
            category: "REVERSE",
            difficulty: "Easy",
            points: 50,
            has_container: false,
            is_solved: false,
            description: "Reverse the binary in the archive.",
            flag_completion_mode: "any",
            files: [{ id: FILE_ID, file: { original_name: "chall.zip", size: 21 } }],
          },
        }),
      );
      return;
    }

    if (method === "GET" && pathname === `/api/open/v1/user/practice/${PRACTICE_ID}/challenges/${STATIC_CH_ID}/files/${FILE_ID}/download/`) {
      const port = (mockCtf2.address() as AddressInfo).port;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          success: true,
          data: {
            file_id: FILE_ID,
            file_name: "chall.zip",
            url: `http://127.0.0.1:${port}/signed-file/chall.zip`,
            expires_at: new Date(Date.now() + 300_000).toISOString(),
          },
        }),
      );
      return;
    }

    if (method === "DELETE" && pathname === `/api/open/v1/user/practice/${PRACTICE_ID}/challenges/${STALE_CH_ID}/environment/`) {
      staleActive = false;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, data: { destroyed: true } }));
      return;
    }

    if (method === "POST" && pathname === `/api/open/v1/user/practice/${PRACTICE_ID}/challenges/${WEB_CH_ID}/environment/start/`) {
      webStartCalls += 1;
      if (staleActive) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            success: false,
            code: "agent_environment_limit",
            message: "max 1 active environment",
            retryable: false,
            active_environment_items: [
              { target_id: "t-stale", source: "practice", practice_id: PRACTICE_ID, challenge_id: STALE_CH_ID },
            ],
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          success: true,
          data: { environment_id: "env-web-1", status: "starting", access_ready: false },
        }),
      );
      return;
    }

    if (method === "GET" && pathname === `/api/open/v1/user/practice/${PRACTICE_ID}/challenges/${WEB_CH_ID}/environment/`) {
      webPollCalls += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          success: true,
          data: {
            environment_id: "env-web-1",
            status: "running",
            access_ready: true,
            remaining_seconds: 1800,
            access_urls: [{ type: "web", url: "tcp://node1.dasctf.com:28888", web_url: "http://node1.dasctf.com:28888" }],
          },
        }),
      );
      return;
    }

    if (method === "DELETE" && pathname === `/api/open/v1/user/practice/${PRACTICE_ID}/challenges/${WEB_CH_ID}/environment/`) {
      webDeleteCalls += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, data: { destroyed: true } }));
      return;
    }

    if (method === "POST" && pathname === `/api/open/v1/user/practice/${PRACTICE_ID}/challenges/${WEB_CH_ID}/submit/`) {
      const body = await readBody();
      submittedBodies.push(body);
      assert.equal(body.confirmation, true, "CTF2 submit MUST always send confirmation=true");
      if (body.flag === "DASCTF{sub_2}" && body.sub_flag_id === SUB_2) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            success: true,
            data: { accepted: true, attempt: 1, points: 60, earned_points: 60, is_solved: true, solved_sub_flag_count: 2, total_sub_flag_count: 2, submission_id: "s2" },
          }),
        );
        return;
      }
      if (body.flag === "DASCTF{sub_1}" && body.sub_flag_id === SUB_1) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            success: true,
            data: { accepted: true, attempt: 1, points: 40, earned_points: 40, is_solved: false, solved_sub_flag_count: 1, total_sub_flag_count: 2, submission_id: "s1" },
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, data: { accepted: false, attempt: 1, points: 0, submission_id: "s0" } }));
      return;
    }

    if (method === "POST" && pathname === `/api/open/v1/user/practice/${PRACTICE_ID}/challenges/${STATIC_CH_ID}/submit/`) {
      const body = await readBody();
      if (cooldownRemaining > 0) {
        cooldownRemaining -= 1;
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: false, code: "submission_cooldown", message: "slow down", retryable: true, retry_after_ms: 5000 }));
        return;
      }
      if (body.flag === "DASCTF{already}") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: false, code: "already_solved", message: "already solved", retryable: false }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, data: { accepted: true, attempt: 1, points: 50, is_solved: true, submission_id: "s3" } }));
      return;
    }

    if (method === "POST" && pathname === "/api/open/v1/user/agent/notes/") {
      const body = await readBody();
      postedNotes.push(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, data: { id: "n1" } }));
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ success: false, code: "not_found", message: `Unhandled ${method} ${pathname}` }));
  });

  await new Promise<void>((resolve) => mockCtf2.listen(0, "127.0.0.1", () => resolve()));
  const ctf2Port = (mockCtf2.address() as AddressInfo).port;

  const bridge = new Ctf2Bridge({
    ctf2BaseUrl: `http://127.0.0.1:${ctf2Port}/api/open/v1/user`,
    ctf2Token: EXPECTED_CTF2_TOKEN,
    envPollIntervalMs: 10,
    envPollTimeoutMs: 5000,
    autoExtend: false,
  });
  await bridge.start();

  try {
    const client = new TSecClient({
      baseUrl: bridge.getBaseUrl(),
      token: bridge.getBridgeToken(),
      hosted: false,
      transientRetryBackoffMs: [10],
    });

    await client.checkConnectivity();
    const list = await client.listChallenges();
    assert.equal(list.length, 2);

    const webCh = list.find((c) => c.unique_code === "PCHAL-2026-0001")!;
    const staticCh = list.find((c) => c.unique_code === "PCHAL-2026-0002")!;
    assert.equal(webCh.flag_count, 2, "Suite challenge must expose sub_flags.length as flag_count");
    assert.equal(staticCh.flag_count, 1);
    assert.match(staticCh.description, /\/attachment\/[^/]+\/PCHAL-2026-0002\//, "Static challenge must include local bridge attachment URL");

    // 1. Attachment download via bridge proxy (no CTF2_AGENT_TOKEN required by preflight)
    const attUrl = /http:\/\/127\.0\.0\.1:\d+\/attachment\/[^\s]+/.exec(staticCh.description)?.[0];
    assert.ok(attUrl);
    const dlRes = await fetch(attUrl!);
    assert.equal(dlRes.status, 200);
    assert.equal(await dlRes.text(), "PK_MOCK_ARCHIVE_BYTES");

    // 2. Static no-container challenge starts cleanly with empty container_addr
    const staticStarted = await client.ensureStarted(staticCh);
    assert.deepEqual(staticStarted.container_addr, []);

    // 3. Container challenge hits agent_environment_limit -> auto-reclaims stale env -> polls until access_ready
    const webStarted = await client.ensureStarted(webCh);
    assert.equal(staleActive, false, "Bridge MUST auto-reclaim stale environment holding 1-slot quota");
    assert.equal(webStartCalls, 2);
    assert.equal(webPollCalls, 1);
    assert.deepEqual(webStarted.container_addr, ["node1.dasctf.com:28888"]);
    assert.equal(webStarted.reused, false);

    // 4. Multi-flag suite submits route cleanly to unsolved sub_flag_id
    const sub2 = await client.submitFlag("PCHAL-2026-0001", "DASCTF{sub_2}");
    assert.equal(sub2.correct, true);
    assert.equal(sub2.correct_flag_count, 2);
    assert.ok(submittedBodies.some((b) => b.sub_flag_id === SUB_2 && b.confirmation === true));

    // 5. Cooldown returns transient_error (never fabricated permanent rejection); already_solved maps to duplicate=true
    const coolClient = new TSecClient({
      baseUrl: bridge.getBaseUrl(),
      token: bridge.getBridgeToken(),
      hosted: false,
      transientRetryBackoffMs: [],
    });
    const coolRes = await coolClient.submitFlag("PCHAL-2026-0002", "DASCTF{x}");
    assert.equal(coolRes.transient_error, true);
    assert.equal(coolRes.http_status, 429);

    const dupRes = await coolClient.submitFlag("PCHAL-2026-0002", "DASCTF{already}");
    assert.equal(dupRes.duplicate, true);
    assert.equal(dupRes.correct, true);

    // 6. TSecClient.closeWithRetry verifies ownership receipt via bridge listChallenges() and deletes CTF2 env
    await client.closeWithRetry("PCHAL-2026-0001");
    assert.equal(webDeleteCalls, 1, "TSecClient.closeWithRetry MUST pass ownership check and delete CTF2 environment");

    // 7. Verify best-effort solve note never leaks any flag or token
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(postedNotes.length >= 1);
    for (const n of postedNotes) {
      assert.doesNotMatch(String(n.content), /DASCTF\{|ctf2_test_secret/);
    }
  } finally {
    await bridge.stop();
    await new Promise<void>((resolve) => mockCtf2.close(() => resolve()));
  }
});

test("Ctf2Bridge paginates ground inventory, sorts by points/difficulty/solves, filters static/container, and persists skipFile", async () => {
  const dir = makeTempDir("ctf2-marathon-");
  const skipFile = path.join(dir, "skip.txt");
  fs.writeFileSync(skipFile, "PCHAL-SKIP-ME\n", "utf-8");

  // 1. Unit-test pure ranking & filtering
  const ranked = rankAndFilterStubs(
    [
      { source: "practice", challengeId: "1", friendlyId: "PCHAL-1PT", name: "a", category: "WEB", difficulty: "Easy", points: 1, solveCount: 999, hasContainer: true, isSolved: false },
      { source: "practice", challengeId: "2", friendlyId: "PCHAL-SKIP-ME", name: "b", category: "MISC", difficulty: "Easy", points: 1000, solveCount: 50, hasContainer: false, isSolved: false },
      { source: "practice", challengeId: "3", friendlyId: "PCHAL-500-MED", name: "c", category: "CRYPTO", difficulty: "Medium", points: 500, solveCount: 20, hasContainer: false, isSolved: false },
      { source: "practice", challengeId: "4", friendlyId: "PCHAL-500-EASY-LOW", name: "d", category: "MISC", difficulty: "Easy", points: 500, solveCount: 5, hasContainer: false, isSolved: false },
      { source: "practice", challengeId: "5", friendlyId: "PCHAL-500-EASY-HI", name: "e", category: "MISC", difficulty: "Easy", points: 500, solveCount: 30, hasContainer: false, isSolved: false },
      { source: "practice", challengeId: "6", friendlyId: "PCHAL-1000-CONT", name: "f", category: "PWN", difficulty: "Easy", points: 1000, solveCount: 10, hasContainer: true, isSolved: false },
    ],
    {
      sort: "points",
      minPoints: 100,
      containerFilter: "static",
      excludeCategories: ["crypto"],
      skipCodes: new Set(["PCHAL-SKIP-ME"]),
    },
  );
  assert.deepEqual(
    ranked.map((r) => r.friendlyId),
    ["PCHAL-500-EASY-HI", "PCHAL-500-EASY-LOW"],
  );

  // 2. End-to-end pagination across 2 pages + skipFile write-on-start
  const GROUND = "8e5c9260-3cc2-4de0-a4e4-87bfb6900f2e";
  const pageCalls: number[] = [];
  const mockServer = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (u.pathname === "/api/open/v1/user/agent/me/") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, data: { agent: { id: "a" }, quotas: { max_environments: 1 } } }));
      return;
    }
    if (u.pathname === `/api/open/v1/user/practice/${GROUND}/challenges/`) {
      const page = Number(u.searchParams.get("page") ?? "1");
      pageCalls.push(page);
      const items =
        page === 1
          ? Array.from({ length: 50 }, (_, idx) => ({
              id: `p1-${idx}`,
              friendly_id: idx === 0 ? "PCHAL-SKIP-ME" : `PCHAL-P1-${idx}`,
              name: `P1-${idx}`,
              category: "MISC",
              difficulty: "Easy",
              points: idx === 0 ? 1000 : 100,
              solve_count: idx,
              has_container: false,
              is_solved: false,
            }))
          : [
              {
                id: "p2-top",
                friendly_id: "PCHAL-P2-1000",
                name: "Top 1000pt on Page 2",
                category: "CRYPTO",
                difficulty: "Easy",
                points: 1000,
                solve_count: 12,
                has_container: false,
                is_solved: false,
              },
            ];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, data: { items, page, page_size: 50, total: 51, total_page: 2 } }));
      return;
    }
    const detailMatch = new RegExp(`^/api/open/v1/user/practice/${GROUND}/challenges/([^/]+)/$`).exec(u.pathname);
    if (detailMatch) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          success: true,
          data: { id: detailMatch[1], name: detailMatch[1], category: "CRYPTO", has_container: false, is_solved: false, description: "desc", files: [] },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => mockServer.listen(0, "127.0.0.1", () => r()));
  const port = (mockServer.address() as AddressInfo).port;

  const bridge = new Ctf2Bridge({
    ctf2BaseUrl: `http://127.0.0.1:${port}/api/open/v1/user`,
    ctf2Token: "ctf2_tok",
    groundId: GROUND,
    sort: "points",
    minPoints: 500,
    containerFilter: "static",
    skipFile,
    limit: 10,
    autoExtend: false,
  });
  await bridge.start();

  try {
    const client = new TSecClient({ baseUrl: bridge.getBaseUrl(), token: bridge.getBridgeToken(), hosted: false });
    const list = await client.listChallenges();
    assert.deepEqual(pageCalls, [1, 2], "Bridge MUST paginate across all pages to find Page 2 1000pt challenge");
    assert.deepEqual(
      list.map((c) => c.unique_code),
      ["PCHAL-P2-1000"],
      "Must exclude skipFile entry & <500pt items and surface Page 2 1000pt item first",
    );
    assert.equal(bridge.getLastBatchCount(), 1);

    const started = await client.ensureStarted(list[0]);
    assert.equal(started.reused, true, "Static challenge must report reused=true to avoid false teardown warnings");
    const savedSkips = fs.readFileSync(skipFile, "utf-8").trim().split(/\r?\n/);
    assert.ok(savedSkips.includes("PCHAL-P2-1000"), "Started challenge must be persisted into skipFile");
  } finally {
    await bridge.stop();
    await new Promise<void>((r) => mockServer.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
