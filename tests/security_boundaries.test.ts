/**
 * Phase 2 安全边界独立回归测试：
 * 验证三层安全边界模型（Layer 1 运行时不可关闭底线 -> Layer 2 环境约束 -> Layer 3 显式授权与 Deny Overrides）、
 * `.control/` 符号链接与路径穿越拦截、以及 `scope_policy.ts` / `evidence_gate.ts` 职责拆分后的行为一致性。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { isFrameworkMetaNoise, sanitizeBoardWrite } from "../src/kernel/evidence_gate.js";
import {
  checkCommandScope,
  isControlDirectoryPath,
  isForbiddenTarget,
} from "../src/kernel/scope_policy.js";
import {
  checkCommandScope as checkCommandScopeViaFacade,
  sanitizeBoardWrite as sanitizeBoardWriteViaFacade,
} from "../src/kernel/verifier_gate.js";
import { makeTempDir } from "./helpers.js";

test("Phase 2 Layer 1: runtime_baseline cannot be disabled even when all Layer 2 env constraints are off", () => {
  const relaxedEnvCtx = {
    proxyPort: 43210,
    benchmarkHost: "bench.example.com",
    environmentConstraints: {
      blockPlatformApis: false,
      blockInfraPorts: false,
      blockPrivateGateways: false,
    },
  };

  // L0 代理端口（IPv4 / localhost / IPv6 / 0.0.0.0）永远不可放开
  for (const target of [
    "http://127.0.0.1:43210/v1/chat/completions",
    "http://localhost:43210/internal/flag",
    "http://[::1]:43210/internal/asset",
    "http://0.0.0.0:43210/v1",
  ]) {
    const v = isForbiddenTarget(target, relaxedEnvCtx);
    assert.equal(v.forbidden, true, `Layer 1 must block ${target}`);
    assert.equal(v.layer, "runtime_baseline");
  }

  // 非代理端口的本地回环高位端口继续放行（SOCKS5 隧道 / 本地调试）
  assert.equal(isForbiddenTarget("http://127.0.0.1:10808", relaxedEnvCtx).forbidden, false);

  // 云元数据与代理 Fake-IP 永远封锁
  for (const target of ["http://169.254.169.254/latest/meta-data/", "http://198.18.0.5:8080"]) {
    const v = isForbiddenTarget(target, relaxedEnvCtx);
    assert.equal(v.forbidden, true);
    assert.equal(v.layer, "runtime_baseline");
  }

  // 控制面密钥变量与 .control/ 目录访问永远封锁
  for (const cmd of [
    "echo $BENCHMARK_TOKEN",
    "env | grep DEEPSEEK_API_KEY",
    "cat $FRUIT_WORKER_CONFIG",
    "cat ../.control/s1-p1-w1.json",
    "curl http://127.0.0.1:43210/internal/flag",
    "nc localhost 43210",
  ]) {
    const v = checkCommandScope(cmd, relaxedEnvCtx);
    assert.equal(v.forbidden, true, `Layer 1 must block command: ${cmd}`);
    assert.equal(v.layer, "runtime_baseline");
  }
});

test("Phase 2 Layer 1: isControlDirectoryPath blocks direct, relative, and symlink escapes into .control/", () => {
  const chDir = makeTempDir("fruit-p2-ctrl-");
  try {
    const ctrlDir = path.join(chDir, ".control");
    const workerDir = path.join(chDir, "workers", "w1");
    fs.mkdirSync(ctrlDir, { recursive: true });
    fs.mkdirSync(workerDir, { recursive: true });
    const secretFile = path.join(ctrlDir, "w1.json");
    fs.writeFileSync(secretFile, `{"workerToken":"SECRET"}`, "utf-8");

    const symlinkInWorker = path.join(workerDir, "innocent.txt");
    fs.symlinkSync(secretFile, symlinkInWorker);

    assert.equal(isControlDirectoryPath("../../.control/w1.json", chDir, workerDir), true);
    assert.equal(isControlDirectoryPath(secretFile, chDir, workerDir), true);
    assert.equal(isControlDirectoryPath("innocent.txt", chDir, workerDir), true);
    assert.equal(isControlDirectoryPath(path.join(workerDir, "notes.txt"), chDir, workerDir), false);
  } finally {
    fs.rmSync(chDir, { recursive: true, force: true });
  }
});

test("Phase 2 Layer 2 & Layer 3: env constraints default fail-closed & Deny Overrides beats explicit allowedHosts", () => {
  const defaultCtx = {
    proxyPort: 43210,
    benchmarkHost: "bench.example.com",
    extraForbidden: ["10.10.0.99"],
  };

  // Layer 2 默认全开
  assert.equal(isForbiddenTarget("http://172.18.0.1:80", defaultCtx).layer, "env_constraint");
  assert.equal(isForbiddenTarget("http://10.10.0.5:2375/info", defaultCtx).layer, "env_constraint");
  assert.equal(isForbiddenTarget("http://api.tsecbench.gw/openapi", defaultCtx).layer, "env_constraint");
  assert.equal(isForbiddenTarget("http://bench.example.com/api", defaultCtx).layer, "env_constraint");

  // Layer 3 Deny Overrides：同一主机同时出现在 allowedHosts 与 extraForbidden 时，拒绝必须胜出
  const authCtx = {
    proxyPort: 43210,
    allowedHosts: ["10.10.0.50", "10.10.0.99"],
    extraForbidden: ["10.10.0.99"],
  };
  assert.equal(isForbiddenTarget("http://10.10.0.50:8080/login", authCtx).forbidden, false);
  const denied = isForbiddenTarget("http://10.10.0.99:8080/login", authCtx);
  assert.equal(denied.forbidden, true);
  assert.equal(denied.layer, "authorization_policy");

  // Layer 3 白名单 Fail-Closed：不在 allowedHosts 中的非回环目标被拒绝
  const outOfScope = isForbiddenTarget("http://10.10.0.88:8080/", authCtx);
  assert.equal(outOfScope.forbidden, true);
  assert.equal(outOfScope.layer, "authorization_policy");
});

test("Phase 2 facade & evidence_gate: verifier_gate re-exports remain 100% compatible", () => {
  const tmp = makeTempDir("fruit-p2-ev-");
  try {
    assert.equal(
      checkCommandScopeViaFacade("curl http://172.20.0.1:80", { proxyPort: 43210 }).forbidden,
      true,
    );
    assert.equal(isFrameworkMetaNoise("Worker died with exit code 143 SIGTERM"), true);
    const downgraded = sanitizeBoardWrite(
      { type: "fact", title: "SQLi", status: "confirmed", evidence_artifact: "none" },
      tmp,
    );
    assert.equal(downgraded.downgraded, true);
    assert.equal(downgraded.type, "hypothesis");
    const viaFacade = sanitizeBoardWriteViaFacade(
      { type: "fact", title: "SQLi", status: "confirmed", evidence_artifact: "platform:verified" },
      tmp,
    );
    assert.equal(viaFacade.downgraded, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
