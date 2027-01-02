# ADR-0005：双重密钥洁净室、三层安全边界、原生 OS 执行沙箱与 5 环扩展加载顺序

- **状态**：Accepted（2027-01-02 增补原生 OS 执行沙箱与 6 维契约）
- **日期**：2026-12-27（更新：2027-01-02）
- **代码锚点**：`src/kernel/security/os_sandbox.ts`、`src/kernel/security/scope_policy.ts`、`src/kernel/security/scope_cross_run.ts`、`src/kernel/security/offline_guard.ts`、`src/kernel/security/process_isolation.ts`、`src/kernel/security/resource_limits.ts`、`src/kernel/runtime/pi_runner.ts`、`src/kernel/runtime/bg_jobs.ts`、`src/kernel/runtime/pty_tool.ts`、`src/pi-extensions/`
- **验证测试**：`tests/os_sandbox.test.ts`、`tests/security_boundaries.test.ts`、`tests/runtime_and_extensions.test.ts`（真实 Pi RPC 管道顺序与洁净室）、`tests/harness_invariants.test.ts`（`P1-6`、`P1-7`、`P1-12`）

## 背景（Context）
自主攻防 Agent 会直接读取不可信靶机响应并执行任意 `bash` 命令。若仅靠提示词约束或应用层字符串正则拦截，面临四类高危或摩擦问题：
1. 靶机提示词注入或误操作泄露 `BENCHMARK_TOKEN` / LLM API Key 或读取 Worker 鉴权配置；
2. 误扫 Docker 默认网关（`.1`/`.254`）、宿主机管理端口、云元数据或邻槽靶机触发平台反作弊违规；
3. Pi 扩展顺序错误会提前截断输出，吞掉隐藏在 HTML 中段的 Flag 或 HTTP 头（[PM-001](../postmortems/001-extension-pipeline-order-and-token-isolation.md)）；
4. 仅靠 Bash 字符串正则防文件系统越界既容易被脚本间接访问绕过，又天然误杀发往远端靶机的合法 RCE/LFI/SSRF 利用载荷（如 `cat ~/.ssh/id_rsa`、`http://169.254.169.254/`）。

## 决策（Decision）
1. **双重物理密钥洁净室**：真实密钥仅留 L0 内存；Worker 进程经 `stripSensitiveEnv` + `buildWorkerCommandEnv` 双重剥离（同步注入 `DEBUGINFOD_URLS=""` 与 `GIT_CEILING_DIRECTORIES`）；模型请求全走 `127.0.0.1` 本地代理；Worker 凭据外置在 `challengeDir/.control/<wid>.json`（`0700`），所有 `/internal/*` IPC 强验随机 `x-fruit-worker-token`。
2. **三层 Fail-Closed 安全边界（`scope_policy.ts` + `scope_cross_run.ts`）**：
   - **Layer 1 `runtime_baseline`（永不可关）**：L0 代理端口、敏感密钥变量名、`.control/`（含 symlink 穿越）、内部遥测与会话文件（`.pinwhy/`、`mailbox.jsonl`、`trace.jsonl`、`llm_proxy.jsonl`、`.pi-sessions/`、`.pi-agent/`）、云元数据（直连封锁，豁免发往远端靶机的 SSRF 请求参数/脚本正文）、本机代理 Fake-IP（`198.18.0.0/15`）；文件工具（`read`/`grep`/`find`/`ls`/`write`/`edit`）在 `pi` 进程内统一经精确 `realpath` 校验阻断跨 run、宿主机 `$HOME` 与内部目录访问；
   - **Layer 2 `env_constraint`（默认全开）**：平台 API（`/api/v1/ranges`、`.tsecbench.gw`、`benchmarkHost`）、宿主机端口（`2375`/`2376`/`6443`/`10250`）、私网默认网桥网关（`.1`/`.254`；豁免显式分配靶机与客户端伪造头）；
   - **Layer 3 `authorization_policy`（Deny Overrides）**：`extraForbidden`（含邻槽 IP）永远优先于 `allowedHosts`。
3. **默认轻量级原生 OS 执行沙箱（`os_sandbox.ts`，零第三方依赖，仅包裹 `bash` 与 `pty` 子进程）**：
   - **边界切割**：`pi` RPC 进程留在外层（保持最小 TCB、读写 `.control/<wid>.json` 与 L0 通信，其原生 `read`/`write`/`edit` 走精确 `realpath` 校验）；真正执行任意命令/二进制的 `bash`（`bg_jobs.ts`）与 `pty`（`pty_tool.ts` pane 命令）默认套 OS 内核沙箱：
     - **Linux / WSL2（`bwrap`）**：原路径只读根（`--ro-bind / /`）+ `--tmpfs` 物理遮蔽 `$HOME`、`allRunsRoot`、`challengeDir` 与 `workers/*/.pi-sessions`/`.pi-agent` + 仅挂回 `ro/`（RO）、`artifacts/`（RO）、`workers/`（RO，对齐 ADR-0016）、自身 `workerDir`（RW）、持久化私有 `/tmp`（`<workerDir>/.sandbox_tmp`）与白名单只读工具链（`src/tools/`、`src/skills/`、`~/.local`、`~/.cache/ms-playwright`、`$PATH` 下受控工具目录、`~/.gdbinit` 及其 `source` 调试插件、`FRUIT_SANDBOX_EXTRA_RO_PATHS`）；默认遮蔽 `/run/docker.sock`（`FRUIT_ALLOW_DOCKER_IN_SANDBOX=1` 可放开）；附带 `--unshare-pid --die-with-parent`。
     - **macOS（`sandbox-exec` Seatbelt）**：等价 SBPL 规则（放行 `file-read-metadata` 保 `getcwd`，拒读 `$HOME`/兄弟 run/内部目录，仅放行 `workerDir` + `/tmp` + `/dev` 写，并将 `XDG_CACHE_HOME`/`XDG_CONFIG_HOME`/`XDG_DATA_HOME` 重定向至 `workerDir/.sandbox_tmp/xdg` 防写缓存报 EPERM）。
     - **网络按静态/动态二分**：纯静态无靶机离线题（`offline && allowedTargets/allowedHosts 为空`）叠加内核级断网（Linux `--unshare-net` / macOS `(deny network-outbound)` 保留 `remote ip "localhost:*"`）且不注入不可达的宿主机 `HTTP_PROXY`；动态有靶机题共享网卡直通（支持任意 TCP/UDP/反弹 Shell/隧道），由 `OfflineEgressProxy` 在连接层拦截公网。
   - **按实测生效等级松绑正则（新增防线与撤销正则分离）**：仅当 `osSandboxMode` 实测为 `bwrap`/`seatbelt` 时，跳过 `bash`/`pty` 的 `hasCrossRunIsolationViolation` 路径正则；仅当 `osNetIsolated=true` 时跳过离线公网文本正则；降级为 `none` 时完整保留应用层兜底。
   - **6 维安全契约与显式可审计降级**：

| 边界 | Linux / WSL2 (`bwrap`) | macOS (`seatbelt`) | Hosted Docker（无 userns）/ 原生 Windows (`none`) |
| :--- | :--- | :--- | :--- |
| 密钥隔离 | 独立进程 + 环境变量剥离 + L0 代理 | 同左 | 同左 |
| 文件隔离 | 内核 mount namespace（VFS 隐身 + EROFS） | 内核 Seatbelt MAC 规则 | 依赖外层容器 + 应用层路径/命令守卫 |
| 网络隔离 | 静态题 `--unshare-net` 内核断网；动态题直通 + `OfflineEgressProxy` | 静态题 Seatbelt 禁出网；动态题直通 + `OfflineEgressProxy` | `OfflineEgressProxy` + `scope_policy` |
| 进程 / OOM | `unshare(pid)` + `bwrap --unshare-pid` + `systemd-run` cgroup v2 + RSS 看门狗 | 进程组 + `FRUIT_PROCESS_TAG` 孤儿清理 + RSS 看门狗 | 外层容器 + `oom_score_adj` + RSS 看门狗 + `checkProcessKillCommand` |
| 降级行为 | 自动探测；`FRUIT_DISABLE_OS_SANDBOX=1` 可显式关闭 | 同左 | 显式声明 `os_sandbox=none (app_guard_only)`，绝不静默降级 |
| 审计可观测 | `npm run doctor`、`events.jsonl`（`guard=sandbox_audit`）与 `live_status.json` 落盘实际等级 | 同左 | 同左 |

4. **锁死 5 环扩展顺序（`pi_runner.ts`）**：`pty_tool` → `flag-sniffer`/`finding-recorder`（最先见未截断原文且跳过静态 `read`）→ `output-and-pacing`（保留原生 `read` 不二次截断，取消有损 HTML 改写，`bash`/`pty` 放宽至 32KB/600 行）→ `doom-loop-breaker` → `env-and-scope-guard`（最末包 `<untrusted_tool_output>`）。
5. **跨平台脱管孤儿进程、本机容器回收与三层 OOM 爆炸半径隔离（`process_isolation.ts` + `resource_limits.ts` + `bg_jobs.ts`）**：保留 `systemd-run --user --scope`（`MemoryMax` + `OOMPolicy=continue`）、`oom_score_adj` 分层（`0`/`+300`/`+800`）与全平台物理 RSS 看门狗，绝不使用误杀 Node/JVM/Go/Chromium 的 `RLIMIT_AS`。

## 放弃的备选（Alternatives Considered）
- **将真实 API Key 传入子进程仅靠 Hook 擦除**：一旦 Hook 漏拦或子进程派生方式变化即发生真实泄密。
- **把 OS 沙箱包在 `pi` 进程外或改为 `/workspace` 虚拟路径**：包在 `pi` 外会导致 `.control/<wid>.json` 与 L0 代理端口同时暴露给 `bash`；虚拟路径会导致原生 `read` 与 `bash` 路径视图割裂。
- **为原生 Windows 单独编写 Win32 AppContainer / WFP 二进制**：原生 Windows 缺少 `tmux` 与 Linux 攻防工具链（Windows 用户应走 WSL2 或 Docker），引入独立原生二进制违背 Small & Sharp。

## 后果与演进边界（Consequences）
- **收益**：在 WSL2 2 小时 568 次真实工具调用中实现 0 次 `bwrap` 报错、0 次路径/离线误拦，并实战在内核层拦截了模型对宿主 Harness 目录的 `grep -rl` 探针；同时在 Hosted 受限容器与原生 Windows 下保持零崩溃平滑降级与全链路审计。
- **已知代价与边界**：`bwrap` 启用 `NO_NEW_PRIVS` 禁用沙箱内 SUID 提权与默认遮蔽 `/run/docker.sock`；若本地自定义工具装在冷门 `$HOME` 子目录，可通过 `FRUIT_SANDBOX_EXTRA_RO_PATHS` 放行只读，或通过 `FRUIT_DISABLE_OS_SANDBOX=1` 一键退回 `app_guard_only`。
