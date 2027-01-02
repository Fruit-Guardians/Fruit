# ADR-0005：双重密钥洁净室、三层安全边界与 5 环扩展加载顺序

- **状态**：Accepted
- **日期**：2026-12-27
- **代码锚点**：`src/kernel/scope_policy.ts`、`src/kernel/pi_runner.ts`、`src/kernel/llm_proxy.ts`、`src/pi-extensions/`
- **验证测试**：`tests/security_boundaries.test.ts`、`tests/runtime_and_extensions.test.ts`（真实 Pi RPC 管道顺序与洁净室）、`tests/harness_invariants.test.ts`（`P1-6`、`P1-7`、`P1-12`）

## 背景（Context）
自主攻防 Agent 会直接读取不可信靶机响应并执行任意 `bash` 命令。若仅靠提示词约束或单点拦截，面临三类高危风险：
1. 靶机提示词注入或误操作泄露 `BENCHMARK_TOKEN` / LLM API Key 或读取 Worker 鉴权配置；
2. 误扫 Docker 默认网关（`.1`/`.254`）、宿主机管理端口、云元数据或邻槽靶机触发平台反作弊违规；
3. Pi 扩展顺序错误会提前截断输出，吞掉隐藏在 HTML 中段的 Flag 或 HTTP 头（[PM-001](../postmortems/001-extension-pipeline-order-and-token-isolation.md)）。

## 决策（Decision）
1. **双重物理密钥洁净室**：真实密钥仅留 L0 内存；Worker 进程经 `stripSensitiveEnv` + `BashSpawnHook` 双重剥离；模型请求全走 `127.0.0.1` 本地代理；Worker 凭据外置在 `challengeDir/.control/<wid>.json`（`0700`），所有 `/internal/*` IPC 强验随机 `x-fruit-worker-token`。
2. **三层 Fail-Closed 安全边界（`scope_policy.ts`）**：
   - **Layer 1 `runtime_baseline`（永不可关）**：L0 代理端口、敏感密钥变量名、`.control/`（含 symlink 穿越）、内部遥测与会话文件（`trace.jsonl`、`llm_proxy.jsonl`、`.pi-sessions/`、`.pi-agent/`）、云元数据、本机代理 Fake-IP（`198.18.0.0/15`）；放行非代理高位回环端口供隧道/OOB 使用；`runDir` 为边界的跨 run/跨挑战路径（含 realpath symlink 与 `/proc/<pid>/(cwd|root|environ|cmdline|fd)` 旁路）在文件工具与命令入口统一拒绝，防止历史 run 的 `assets.json`/旧 Flag 泄漏污染当前评测；文件工具（`read`/`grep`/`find`/`ls`/`write`/`edit`）同时经 `isHostHomeEscapedPath` 阻断 `challengeDir` 外的宿主机 `$HOME` 越界访问（含 `~`/`$HOME` 与软链穿越，只读工具仅额外放行 Fruit 自带 `tools/`）；
   - **Layer 2 `env_constraint`（默认全开）**：平台 API（`/api/v1/ranges`、`.tsecbench.gw`）、宿主机端口（`2375`/`2376`/`6443`/`10250`）、私网默认网桥网关（`.1`/`.254`；对平台显式分配在 `allowedHosts`/`offlineAllowedHosts` 中的当前题真实靶机如 `/16` 网段 `10.0.167.1` 及显式客户端 IP 伪造头中的无端口私网 IP 豁免误杀，绝不豁免 Layer 1 与 Layer 3 Deny Overrides）；
   - **Layer 3 `authorization_policy`（Deny Overrides）**：`extraForbidden`（含邻槽 IP）永远优先于 `allowedHosts`；`clean` 模式额外物理封锁兄弟 `workers/<other>`、`.pinwhy/`、`mailbox.jsonl` 与既往叙事产物（Pass 2 洁净重置 Lead 仅隔离历史 Pass 目录与产物、放行本 Pass 下属，且不误拦相对 Web 路由 `"/v1/workers"`）。
3. **锁死 5 环扩展顺序（`pi_runner.ts`）**：`pty_tool` → `flag-sniffer`/`finding-recorder`（最先见未截断原文且跳过静态 `read`）→ `output-and-pacing` → `doom-loop-breaker` → `env-and-scope-guard`（最末包 `<untrusted_tool_output>`）。
4. **跨平台脱管孤儿进程、本机容器回收与三层 OOM 爆炸半径隔离（`process_isolation.ts` + `resource_limits.ts` + `bg_jobs.ts` + `pi_runner.ts` + `pty_tool.ts`）**：
   - Linux 优先经非特权 `user+PID+mount` namespace 自动隔离回收，并在支持 `systemd-run --user --scope` 时为每个 Worker 外套独立 cgroup v2 物理内存上限（`MemoryMax` + `MemorySwapMax` + `TasksMax` + `OOMPolicy=continue`，绝不使用误杀 Node/JVM/Go/Chromium 的 `RLIMIT_AS`）；
   - Linux 同步分层设置 `oom_score_adj`（L0 `0` < Worker `pi` `+300` < `bash` 子命令 `+800`），且 `BackgroundJobManager` 在 Linux/Docker/macOS 全平台提供周期物理 RSS 看门狗，确保单个失控 Python/GDB/Z3 脚本仅终止自身进程组并输出 `[MEMORY LIMIT EXCEEDED]`，绝不拖死 L0 控制面、tmux 会话或兄弟槽位；
   - 非 PID namespace 环境（如 macOS 开发机）在 `PiRpcWorker.shutdown()` 时基于 `FRUIT_PROCESS_TAG` 环境标记与独占 `workerDir` 的 `cwd` 确定性清理脱管后台子进程（如 `nohup ... &`），并对触碰过 `docker` 的 Worker 精准回收其挂载 `workerDir` 或显式 `--name` 创建的本机容器；同时 `scope="shared"` 跨波次共享 PTY 剥离单 Worker 标记并置于 `challengeDir`，保证单 Worker 退出绝不误杀共享隧道。

## 放弃的备选（Alternatives Considered）
- **将真实 API Key 传入子进程仅靠 Hook 擦除**：一旦 Hook 漏拦或子进程派生方式变化即发生真实泄密。
- **在本地强制引入 macOS `sandbox-exec` / 嵌套容器沙箱**：运维复杂度与跨平台维护成本过高，当前阶段优先把 Hosted 单容器与确定性三层策略守牢。

## 后果与演进边界（Consequences）
- **收益**：在全部测试与实战跑测中实现零密钥泄露与可控越界拦截，且由 `tests/security_boundaries.test.ts` 与 `tests/runtime_and_extensions.test.ts` 锁死回归。
- **已知代价与边界**：本地非容器模式下仍属工具/策略级隔离而非 OS 内核级沙箱，未来如需执行完全不可信本地负载，可在 `PiRpcWorker` 边界叠加外置沙箱。
