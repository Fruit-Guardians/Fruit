# ADR-0009：资源归属与运行对账

- 状态：Accepted
- 背景：[PM-007](../postmortems/007-cross-run-cleanup.md)。账户列表是可见性范围，不是所有权清单；同一目录可能包含多次运行。
- 代码：`src/arenas/tsecbench.ts`、`lifecycle.ts`、`scheduler.ts`、`run_accounting.ts`。回归：[collab_accounting.test.ts](../../tests/collab_accounting.test.ts)。

## 决策

取消启动异常时的账户级回收。仅对本客户端成功新建且未复用的实例登记释放凭证。每次关闭前核对唯一匹配、可释放状态、启动地址集合和平台提供的可选实例 ID，变化或无法核实则拒绝；并发关闭共享一次请求。清理命令只盘点，不认领。宁可人工核对，也不把陌生资源判为孤儿。

平台仅按题号关闭，没有服务端原子条件删除。前置核对不能消除核对后瞬间换实例的竞态，也无法辨别没有实例 ID 且复用了原地址的替换。客户端凭证仅覆盖本次正常退出；跨进程不恢复释放权。

运行实例与尝试采用独立标识，报告只投影现有事件与 Pinwhy，不把任务自动改成 done。旧事件只承认可证实的状态；不按墙钟超时猜进程存活。具体字段见 [CLI 参考](../reference/configuration-and-cli.md)。

## 未采用

不新增跨进程资源服务、第二份任务账本或 Worker 记账工具。不得为得到完整的报表而补写历史终态。
