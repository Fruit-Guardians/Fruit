import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  createArenaAdapter,
  listArenaAdapters,
  resolveArenaId,
} from "../src/arenas/index.js";
import { makeTempDir } from "./helpers.js";

test("Arena registry: built-in tsecbench default, credential precedence, and generic fallback", async () => {
  const adapters = listArenaAdapters();
  assert.ok(
    adapters.some(
      (a) => a.id === "tsecbench" && a.baseUrlEnv === "BENCHMARK_BASE_URL" && a.tokenEnv === "BENCHMARK_TOKEN",
    ),
    "built-in tsecbench adapter must be registered with legacy env var names",
  );

  const missing = await createArenaAdapter({ env: {} });
  assert.equal(missing.id, "tsecbench");
  assert.equal(missing.missingCredentials, true);
  assert.equal(missing.adapter.name, "tsecbench");

  const viaLegacy = await createArenaAdapter({
    env: { BENCHMARK_BASE_URL: "https://tsecbench.example.com/", BENCHMARK_TOKEN: "tok-legacy" },
  });
  assert.equal(viaLegacy.missingCredentials, false);
  assert.equal(viaLegacy.baseUrl, "https://tsecbench.example.com/");
  assert.equal(viaLegacy.adapter.getPlatformHost(), "tsecbench.example.com");

  const viaGeneric = await createArenaAdapter({
    env: { BENCHMARK_TOKEN: "tok-a", FRUIT_ARENA_BASE_URL: "http://127.0.0.1:8900" },
  });
  assert.equal(viaGeneric.baseUrl, "http://127.0.0.1:8900");
  assert.equal(viaGeneric.token, "tok-a");

  const viaFlag = await createArenaAdapter({
    baseUrl: "http://127.0.0.1:9000",
    token: "flag-tok",
    env: { BENCHMARK_BASE_URL: "https://ignored.example.com", BENCHMARK_TOKEN: "ignored" },
  });
  assert.equal(viaFlag.baseUrl, "http://127.0.0.1:9000");
  assert.equal(viaFlag.token, "flag-tok");
});

test("Arena registry: external contest adapter module plugs in via FRUIT_ARENA_MODULE", async () => {
  const dir = makeTempDir("arena-ext-");
  const modPath = path.join(dir, "mycontest.mjs");
  fs.writeFileSync(
    modPath,
    `
export const description = "My Contest REST adapter";
export const baseUrlEnv = "MY_CONTEST_URL";
export const tokenEnv = "MY_CONTEST_TOKEN";
export default function createArenaAdapter(ctx) {
  const tasks = [
    { unique_code: "mc-01", name: "My Contest 01", description: "fixture challenge", flag_count: 1, correct_flag_count: 0, is_completed: false },
  ];
  let started = null;
  return {
    name: "my-contest",
    baseUrl: ctx.baseUrl,
    getPlatformHost: () => { try { return new URL(ctx.baseUrl).hostname; } catch { return undefined; } },
    checkConnectivity: async () => undefined,
    listTasks: async () => tasks,
    startTask: async (ch) => {
      started = ch.unique_code;
      return { unique_code: ch.unique_code, container_addr: ["10.0.0.5:8080"], container_status: "available", reused: false };
    },
    submitFlag: async (code, flag) => ({ unique_code: code, flag, correct: flag === "MYFLAG" && started === code }),
    closeTask: async () => undefined,
  };
}
`,
  );
  try {
    const created = await createArenaAdapter({
      env: {
        FRUIT_ARENA: "mycontest",
        FRUIT_ARENA_MODULE: modPath,
        MY_CONTEST_URL: "https://contest.example.org",
        MY_CONTEST_TOKEN: "my-secret",
      },
    });
    assert.equal(created.id, "mycontest");
    assert.equal(created.adapter.name, "my-contest");
    assert.equal(created.missingCredentials, false);
    assert.equal(created.baseUrl, "https://contest.example.org");
    assert.equal(created.baseUrlEnv, "MY_CONTEST_URL");

    const tasks = await created.adapter.listTasks();
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].unique_code, "mc-01");
    await created.adapter.startTask(tasks[0]);
    assert.equal((await created.adapter.submitFlag("mc-01", "WRONG")).correct, false);
    assert.equal((await created.adapter.submitFlag("mc-01", "MYFLAG")).correct, true);
    await created.adapter.closeTask("mc-01");

    // 直接以模块路径作为 --arena 值同样可用，凭据回退到通用 FRUIT_ARENA_* 环境变量
    const viaPath = await createArenaAdapter({
      id: modPath,
      env: { FRUIT_ARENA_BASE_URL: "http://127.0.0.1:7000", FRUIT_ARENA_TOKEN: "generic-tok" },
    });
    assert.equal(viaPath.id, modPath);
    assert.equal(viaPath.baseUrl, "http://127.0.0.1:7000");
    assert.equal(viaPath.token, "generic-tok");
    assert.equal((await viaPath.adapter.listTasks()).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Arena registry: unknown adapter id and malformed external module fail with actionable errors", async () => {
  await assert.rejects(
    async () => createArenaAdapter({ id: "does-not-exist-xyz", env: {} }),
    /Unknown arena adapter|must export/i,
  );
  const dir = makeTempDir("arena-bad-");
  try {
    const badPath = path.join(dir, "bad.mjs");
    fs.writeFileSync(badPath, `export const something = 1;\n`);
    await assert.rejects(async () => createArenaAdapter({ id: badPath, env: {} }), /must export/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Arena registry: requiresCredentials=false custom module skips credential requirement", async () => {
  const dir = makeTempDir("arena-nocred-");
  const modPath = path.join(dir, "local.mjs");
  fs.writeFileSync(
    modPath,
    `export const requiresCredentials = false;
export default function () {
  return {
    name: "local",
    getPlatformHost: () => undefined,
    checkConnectivity: async () => {},
    listTasks: async () => [],
    startTask: async (ch) => ({ unique_code: ch.unique_code, container_addr: [], reused: false }),
    submitFlag: async (code, flag) => ({ unique_code: code, flag, correct: false }),
    closeTask: async () => {},
  };
}
`,
  );
  try {
    const created = await createArenaAdapter({ id: modPath, env: {} });
    assert.equal(created.requiresCredentials, false);
    assert.equal(created.missingCredentials, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Arena registry: resolveArenaId precedence", () => {
  assert.equal(resolveArenaId({ env: {} }), "tsecbench");
  assert.equal(resolveArenaId({ env: { FRUIT_ARENA: "xbow" } }), "xbow");
  assert.equal(resolveArenaId({ id: "pace", env: { FRUIT_ARENA: "xbow" } }), "pace");
  assert.equal(resolveArenaId({ env: { FRUIT_ARENA_MODULE: "/tmp/adapter.mjs" } }), "custom");
});