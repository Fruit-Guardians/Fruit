# ADR-0017：非破坏性前台转后台 `bash` 执行原语与零轮询结果送达

- **状态**：Accepted
- **日期**：2027-01-02
- **代码锚点**：`src/kernel/runtime/bg_jobs.ts`、`src/pi-extensions/env-and-scope-guard.ts`、`src/pi-extensions/common.ts`
- **验证测试**：`tests/bash_background.test.ts`

## 背景（Context）

此前 `env-and-scope-guard.ts` 直接包装 Pi 内置 `bash` 工具并设置硬超时（默认 45s、上限 180s）：一旦命令超过前台等待时间，底层立即对进程组下发 `SIGTERM`/`SIGKILL` 强杀。这在真实安全工程任务中引发三类高频失效：

1. **长任务中间成果归零**：Sage/LLL 格规约、Z3 约束求解、AFL++/libFuzzer 模糊测试、大型 APK/JAR `jadx` 反编译、全量编译与深度差异扫描经常持续数分钟至数十分钟；45s/180s 强杀会直接摧毁已经算到一半的进度；
2. **退化为脆弱的手工后台与忙等轮询**：模型被迫反复手写 `nohup ... > out.log 2>&1 &` 再配 `sleep` 循环查日志，一方面容易撞上 `SleepPollingTracker` 轮询守卫，另一方面易把日志写乱或忘记清理进程；
3. **无意义的固定秒数斩杀线**：如果在后台阶段再叠加一个武断的 600s 硬 TTL，同样会在 10+ 分钟的合法重型求解/模糊测试/编译任务中误杀成果。

## 决策（Decision）

1. **零新增工具，原位增强 `bash`（小而精）**：
   - 在 `src/kernel/runtime/bg_jobs.ts` 实现零第三方依赖的 `BackgroundJobManager`，通过 `env-and-scope-guard.ts` 原位复写内置 `bash` 工具，仅增加 1 个可选布尔参数 `background?: boolean`；绝不新增 `bash_status` / `bash_output` / `bash_kill` 等多余工具 Schema 膨胀工具面。
2. **非破坏性前台转后台（按意图区分探活与长任务）**：
   - **默认超时（45s，支持 `FRUIT_BASH_FG_TIMEOUT_SEC` 覆写）或显式 `timeout >= 30s`（前台等待封顶 180s）**：到期**绝不杀进程**，而是暂停管道 → 无损刷盘并搬迁前段输出至 `workers/<wid>/bg_jobs/bg_<N>.log` → 持续通过同步 fd 追加写入后段输出 → 立即返回 `[BACKGROUNDED]`（含 `job_id`、`pid`、`bg_jobs/bg_<N>.log` 路径与最后 30 行预览）；
   - **显式短探活（`timeout < 30s` 且非 `background=true`）**：保留原语义，到期强杀进程组，避免 `curl`/`nc` 等快探针残留；
   - **显式 `background=true`**：零阻塞直接后台启动并立即返回 `job_id`/`pid`/日志路径；
   - **快命令零污染**：正常在前台完成的命令绝不创建 `bg_jobs/` 目录。
3. **无武断 600s TTL 斩杀线 + 严格资源硬边界**：
   - 后台作业默认**不设固定秒数上限**（`resolveBgJobTtlSec` 默认返回 `0`，生命周期天然绑定所属 Worker/任务预算窗口；运维确需上限时可显式设 `FRUIT_BASH_BG_TTL_SEC >= 30`）；
   - 用三条硬不变量守住资源底线：
     - **并发上限**：单 Worker 最多 `4` 个并发后台作业，超出时立即停掉新任务并列出所有活跃 `job_id`/`pid` 供显式 `kill <pid>`；
     - **日志封顶**：单日志上限 `16 MiB`，达上限后写入截断标记并关闭 fd，同时继续排空子进程 stdout/stderr 管道防 `SIGPIPE` 或写阻塞；
     - **三层零孤儿回收**：① `pi.on("session_shutdown")` 异步 `killAll()`（`-pgid` `SIGTERM` → `SIGKILL`）；② `process.once("exit")` 同步 `killAllSync()`；③ `PiRpcWorker.shutdown()` 既有进程组强杀 + `reapWorkerDetachedResources()`；此外当 Agent 通过 `kill <pid>` 信号杀掉复合命令 shell 组长时，后台管理器自动对同进程组 `-pid` 补发 `SIGTERM` 清理孙进程。
4. **零轮询可信尾部送达（严守提示词注入边界）**：
   - 任意工具（`bash`/`pty`/`read`/`ls`/`edit` 等）的 `tool_result` 返回时，`env-and-scope-guard.ts` 将单次消费的 `[BG JOB DONE] bg_1 (pid=..., exit=0, 1m52s, 1.4KB/28L) -> read bg_jobs/bg_1.log` 与紧凑单行 `[BG JOBS] N running: ...` 追加在 L0 可信尾部（严格位于 `</untrusted_tool_output>` 之外，并纳入 `TRUSTED_L0_FOOTER_RE`）；
   - 通知行**严禁夹带任何命令原始 stdout**，仅含 L0 确定性元数据与受控相对路径；Agent 随后用原生 `read`/`grep` 查阅 `bg_jobs/bg_<N>.log`，自然走完常规隔离通道。

## 放弃的备选（Alternatives Considered）

- **新增 3 个异步作业工具（`bg_start`/`bg_wait`/`bg_kill`）**：增加工具 Schema 与认知噪声，违背 Pi 极简工具面哲学；现有 `read`/`grep`/`kill <pid>` 与 `bash(background=true)` 已完全覆盖需求。
- **把后台输出截断正文直接塞入 `[BG JOB DONE]`**：会绕过 `<untrusted_tool_output>` 边界引入提示词注入面，也会在多任务并行时污染主会话上下文。
- **强制 600s 后台硬超时**：对重型密码求解、模糊测试与大仓库构建/反编译构成武断斩杀线，不如绑定 Worker 生命周期 + 并发/日志封顶 + 三层退出回收。

## 后果与演进边界（Consequences）

- **正面收益**：彻底消除 45s/180s 前台硬杀长任务的成果损失，大幅降低 `nohup ... &` + `sleep` 忙等轮询，保持零新增工具与零孤儿进程。
- **已知边界**：后台作业仅随所在 Worker 生命周期存活（跨 Pass 容器/Worker 重建后自动回收，不会跨题泄漏）；若需要交互式持久会话或跨 Worker 共享隧道，仍使用 `pty(scope="shared")`。
