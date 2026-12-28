# PM-006：空失败标签掩盖运行异常

- 涉及模块：`diagnostics.ts`、`runtime_health.ts`、`report.ts`
- 回归：[runtime_health.test.ts](../../tests/runtime_health.test.ts)

## 现象
已完成的运行显示无失败标签，但客户端有本地连接重试、消息空投递、中断后 Idle 及关闭总结失败。旧版离线重建又把没有标签的未解任务推断为死循环。

## 根因与处理
平台验收、分类标签与运行健康度含义不同。按 [ADR-0007](../adr/0007-local-llm-proxy-stream-guards-and-accounting.md) 将三者分开显示。终态报告只聚合已有结构化记录，不从工具正文或耗时猜测事故原因。此次变更修复误报，不改变历史事件、超时策略或执行行为。
