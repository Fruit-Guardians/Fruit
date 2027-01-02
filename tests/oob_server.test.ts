/**
 * 托管 HTTP OOB 回调接收器回归测试（`src/kernel/oob_server.ts`）：
 * 1. 自动预创建 `artifacts/oob.jsonl` 并记录 GET/POST 请求的来源 IP、路径、Header 与 Body；
 * 2. 支持从 `workers/<wid>/oob/<file>` 托管静态文件（短路径 `/f/<file>` 按最新 mtime 命中，显式路径 `/f/<wid>/<file>` 精确命中）；
 * 3. 严格防路径穿越、防隐藏文件与防符号链接逃逸出 `oob/` 边界；
 * 4. 内置 302 跳转路由 `/_r?to=<url>` 并拦截非法协议与 CRLF 注入；
 * 5. `startManagedOobForSession` 正确回写 `assets.json`、`preflight.briefing` 与 `artifacts/preflight.log`，无 `callbackIp` 时 Fail-Open 跳过。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { ManagedOobServer, startManagedOobForSession, type OobHitRecord } from "../src/kernel/oob_server.js";
import type { OobEndpointAsset, PreflightResult } from "../src/kernel/types.js";
import { makeTempDir } from "./helpers.js";

test("ManagedOobServer: logs GET/POST hits to artifacts/oob.jsonl and supports clean shutdown", async () => {
  const chDir = makeTempDir("fruit-oob-basic-");
  const hits: OobHitRecord[] = [];
  const srv = new ManagedOobServer({
    challengeDir: chDir,
    advertiseIp: "127.0.0.1",
    bindHost: "127.0.0.1",
    onHit: (rec) => hits.push(rec),
  });

  const started = await srv.start();
  try {
    assert.ok(started.port > 0);
    assert.equal(started.url, `http://127.0.0.1:${started.port}/`);
    assert.ok(fs.existsSync(started.logPath), "oob.jsonl should be pre-created on start");

    const r1 = await fetch(`${started.url}ping?k=v1`, {
      headers: { "X-Probe": "alpha" },
    });
    assert.equal(r1.status, 200);
    assert.equal(await r1.text(), "ok\n");

    const r2 = await fetch(`${started.url}exfil`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "secret-payload-123",
    });
    assert.equal(r2.status, 200);

    const lines = fs
      .readFileSync(started.logPath, "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as OobHitRecord);
    assert.equal(lines.length, 2);
    assert.equal(lines[0].method, "GET");
    assert.equal(lines[0].path, "/ping?k=v1");
    assert.equal(lines[0].headers["x-probe"], "alpha");
    assert.equal(lines[1].method, "POST");
    assert.equal(lines[1].path, "/exfil");
    assert.equal(lines[1].body, "secret-payload-123");
    assert.equal(hits.length, 2);
    assert.equal(srv.getHitCount(), 2);
  } finally {
    await srv.close();
  }
});

test("ManagedOobServer: serves worker ./oob/ files with MIME types and blocks traversal/symlinks", async () => {
  const chDir = makeTempDir("fruit-oob-serve-");
  const w1Oob = path.join(chDir, "workers", "s1-p1-lead", "oob");
  const w2Oob = path.join(chDir, "workers", "s1-p1-w1", "oob");
  fs.mkdirSync(w1Oob, { recursive: true });
  fs.mkdirSync(w2Oob, { recursive: true });

  const dtdFile = path.join(w1Oob, "probe.dtd");
  fs.writeFileSync(dtdFile, "<!ENTITY % x 'ok'>", "utf-8");
  fs.writeFileSync(path.join(w1Oob, ".hidden"), "secret", "utf-8");

  // 制造一个指向 oob/ 之外敏感文件的符号链接
  const outsideSecret = path.join(chDir, "outside_secret.txt");
  fs.writeFileSync(outsideSecret, "TOP_SECRET", "utf-8");
  fs.symlinkSync(outsideSecret, path.join(w1Oob, "escape.txt"));

  // 同名文件在不同 Worker 下，短路径应命中最新修改者，显式路径应精确区分
  const shared1 = path.join(w1Oob, "shared.txt");
  const shared2 = path.join(w2Oob, "shared.txt");
  fs.writeFileSync(shared1, "from-lead", "utf-8");
  const past = new Date(Date.now() - 10_000);
  fs.utimesSync(shared1, past, past);
  fs.writeFileSync(shared2, "from-w1", "utf-8");

  const srv = new ManagedOobServer({
    challengeDir: chDir,
    advertiseIp: "127.0.0.1",
    bindHost: "127.0.0.1",
  });
  const started = await srv.start();
  try {
    // 1. 正常短路径命中 .dtd 并返回 application/xml
    const rDtd = await fetch(`${started.url}f/probe.dtd`);
    assert.equal(rDtd.status, 200);
    assert.match(rDtd.headers.get("content-type") ?? "", /application\/xml/);
    assert.equal(await rDtd.text(), "<!ENTITY % x 'ok'>");

    // 2. 同名文件：短路径命中更新的 w1，显式路径可精确拿到 lead 版本
    const rShort = await fetch(`${started.url}f/shared.txt`);
    assert.equal(rShort.status, 200);
    assert.equal(await rShort.text(), "from-w1");

    const rExplicit = await fetch(`${started.url}f/s1-p1-lead/shared.txt`);
    assert.equal(rExplicit.status, 200);
    assert.equal(await rExplicit.text(), "from-lead");

    // 3. 安全边界：路径穿越、隐藏文件、符号链接逃逸全部返回 404
    const rDot = await fetch(`${started.url}f/.hidden`);
    assert.equal(rDot.status, 404);

    const rSymlink = await fetch(`${started.url}f/escape.txt`);
    assert.equal(rSymlink.status, 404);

    const rTraversal = await fetch(`${started.url}f/%2e%2e%2foutside_secret.txt`);
    assert.equal(rTraversal.status, 404);
  } finally {
    await srv.close();
  }
});

test("ManagedOobServer: handles /_r 302 redirects and rejects unsafe schemes or CRLF", async () => {
  const chDir = makeTempDir("fruit-oob-redir-");
  const srv = new ManagedOobServer({
    challengeDir: chDir,
    advertiseIp: "127.0.0.1",
    bindHost: "127.0.0.1",
  });
  const started = await srv.start();
  try {
    const rOk = await fetch(`${started.url}_r?to=${encodeURIComponent("http://127.0.0.1:8080/admin")}`, {
      redirect: "manual",
    });
    assert.equal(rOk.status, 302);
    assert.equal(rOk.headers.get("location"), "http://127.0.0.1:8080/admin");

    // 非法协议（javascript:）降级为普通 200 日志，不产生 302
    const rBadScheme = await fetch(`${started.url}_r?to=${encodeURIComponent("javascript:alert(1)")}`, {
      redirect: "manual",
    });
    assert.equal(rBadScheme.status, 200);
    assert.equal(rBadScheme.headers.get("location"), null);

    // CRLF 注入拒绝跳转
    const rCrlf = await fetch(`${started.url}_r?to=${encodeURIComponent("http://127.0.0.1/\r\nX-Injected: 1")}`, {
      redirect: "manual",
    });
    assert.equal(rCrlf.status, 200);
    assert.equal(rCrlf.headers.get("location"), null);

    const lines = fs
      .readFileSync(started.logPath, "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as OobHitRecord);
    assert.equal(lines[0].redirect_to, "http://127.0.0.1:8080/admin");
    assert.equal(lines[1].redirect_to, undefined);
    assert.equal(lines[2].redirect_to, undefined);
  } finally {
    await srv.close();
  }
});

test("startManagedOobForSession: populates assets/briefing/preflight.log and fails open without callbackIp", async () => {
  const chDir = makeTempDir("fruit-oob-session-");
  const artifactsDir = path.join(chDir, "artifacts");
  fs.mkdirSync(artifactsDir, { recursive: true });
  const preflightLog = path.join(artifactsDir, "preflight.log");
  fs.writeFileSync(preflightLog, "Ready: true\n", "utf-8");

  // 1. 无 callbackIp 时 Fail-Open 返回 null
  const noIpPreflight: PreflightResult = {
    ready: true,
    domain: "web",
    briefing: "Ready: yes",
    downloadedFiles: [],
  };
  let savedEndpoint: OobEndpointAsset | null = null;
  const skipped = await startManagedOobForSession({
    challengeDir: chDir,
    artifactsDir,
    preflight: noIpPreflight,
    epoch: 1,
    setOobEndpoint: (ep) => {
      savedEndpoint = ep;
    },
  });
  assert.equal(skipped, null);
  assert.equal(savedEndpoint, null);

  // 2. 提供 callbackIp 时正常启动并同步写入 briefing / preflight.log / assets
  const preflight: PreflightResult = {
    ready: true,
    domain: "web",
    briefing: "Ready: yes",
    downloadedFiles: [],
    callbackIp: "127.0.0.1",
  };
  const srv = await startManagedOobForSession({
    challengeDir: chDir,
    artifactsDir,
    preflight,
    epoch: 2,
    setOobEndpoint: (ep) => {
      savedEndpoint = ep;
    },
  });
  assert.ok(srv !== null);
  try {
    assert.ok(savedEndpoint !== null);
    assert.equal((savedEndpoint as OobEndpointAsset).log_path, "artifacts/oob.jsonl");
    assert.equal((savedEndpoint as OobEndpointAsset).serve_dir, "oob");
    assert.equal((savedEndpoint as OobEndpointAsset).epoch, 2);
    assert.match(preflight.briefing, /OOB Callback: http:\/\/127\.0\.0\.1:\d+\//);
    assert.match(fs.readFileSync(preflightLog, "utf-8"), /OOB Callback: http:\/\/127\.0\.0\.1:\d+\//);
  } finally {
    await srv?.close();
  }
});
