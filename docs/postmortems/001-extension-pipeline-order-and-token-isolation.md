# PM-001：Pi 扩展管道顺序吞掉 Flag/Header，且 Worker Token 落在工作目录

- **涉及模块**：[pi_runner.ts](../../src/kernel/runtime/pi_runner.ts)、[env-and-scope-guard.ts](../../src/pi-extensions/env-and-scope-guard.ts)、[output-and-pacing.ts](../../src/pi-extensions/output-and-pacing.ts)、[flag-sniffer.ts](../../src/pi-extensions/flag-sniffer.ts)
- **回归测试**：[runtime_and_extensions.test.ts](../../tests/runtime_and_extensions.test.ts)

## 现象
1. 藏在超过 6KB HTML 中段的 Flag 在送进 `flag-sniffer` 之前就被输出裁剪截断丢弃。
2. `output-and-pacing` 提取 HTML 骨架时把原始 `HTTP/1.1` 响应头（`Set-Cookie`、`Location`）一起清掉了。
3. `env-and-scope-guard` 把 L0 注入的可信尾注（`[Budget:]`、`[TEAM SYNC]`、`[FLAG ...]`）错误包进了 `<untrusted_tool_output>` 标签内。
4. 含 `workerToken` 的配置文件原本直接放在 `workerDir`（即 bash 的 `cwd`）下，容易被命令误读或因提示词注入泄露。

## 根因
Pi 按 `-e` 注册顺序串行执行 `tool_result` 钩子。原先将裁剪与注入防护排在嗅探之前，导致原始完整输出还没被 `flag-sniffer` 扫描就已被改写；同时把控制面凭据落盘在 Worker 可写目录内破坏了物理隔离。

## 修复机制（用代码兜底，不靠提示词打补丁）
1. 在 `pi_runner.ts` 锁死扩展加载顺序：`flag-sniffer` → `output-and-pacing` → `doom-loop-breaker` → `env-and-scope-guard`。
2. `output-and-pacing.ts` 在做 HTML 骨架提取前显式保留原始 HTTP 响应头。
3. `env-and-scope-guard.ts` 拆分尾部可信 L0 尾注，仅将不可信外部输出正文包裹进 `<untrusted_tool_output>`。
4. Worker 配置文件外置到 `<challengeDir>/.control/<workerId>.json`（目录 `0700`、文件 `0600`），与 `workerDir` 物理隔离。

## 教训
- 扩展注册顺序是硬安全与正确性契约，调整 `-e` 顺序前必须跑通真实 Pi E2E 管道测试。
- 控制面凭据绝不能存放在 Worker 可写的工作目录中。
