# PM-003：跨 Epoch IP 改写前缀误伤 & Cold-Graph 根节点误加热冷节点

- **涉及模块**：[state_store.ts](../../src/kernel/state/state_store.ts)、[snapshot_renderer.ts](../../src/kernel/state/snapshot_renderer.ts)
- **回归测试**：[state_and_graph.test.ts](../../tests/state_and_graph.test.ts)

## 现象
1. 题目在 Pass 2 切到新容器 Epoch 后，历史快照中残留旧容器 IP；若用逐条 `.replace()` 替换，遇到前缀重叠 IP（如 `10.0.0.1` 与 `10.0.0.10`）会把活跃 IP 误改成 `10.0.0.300`。
2. `partitionHotColdNodes()` 早期以根节点 `goal` 为起点做无向 BFS，导致所有挂在 `goal` 下的无关冷事实与已结案死胡同全部被标成 `[HOT]`，冷图折叠失效。
3. `reopenBlockedDeadEndsOnUnlock()` 缺少单次复活标记，每次拿到新凭据都可能把同一条已证伪死胡同反复复活。

## 根因
逐条字符串替换存在顺序依赖和子串前缀碰撞；以全图通用枢纽节点（`goal`）做无向遍历会让整个连通分量全部变成可达节点。

## 修复机制（用代码兜底，不靠提示词打补丁）
1. `snapshot_renderer.ts` 改用按长度降序排列的单次词边界正则（`/\b(?:ip1|ip2)\b/g`）替换陈旧 IP，同时 `getStaleToActiveIpMap()` 跳过当前仍活跃的 IP，确保不误伤本轮靶标。
2. `partitionHotColdNodes()` 仅从 `open`/`active` 的 `intent` 与 `finding` 出发沿有向依赖边（`adjacencyOut`）上溯，并在 `dead`/`refuted`/`superseded` 边界立即停止。
3. `reopenBlockedDeadEndsOnUnlock()` 引入 `[reopened-once]` 标记防止重复复活；`finishIntent()` 改为追加 `\n[Result] ...`，保留原始分类/层级元数据。

## 教训
- 多键值字符串替换只要存在前缀重叠或域交叉，必须使用单次匹配替换。
- 拓扑相关性遍历绝不能以全局根节点（`goal`）作为种子。
