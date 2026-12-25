# Fruit Studio

**Fruit Studio** 是面向自主攻防安全框架 [Fruit](https://github.com/Fruit-Guardians/Fruit) 的**完全物理隔离、浅色优先（Light-First）伴生控制台**。

## 核心隔离原则

- **零侵入 Fruit 内核**：不 `import` 任何 Fruit 源码，不修改 `Fruit` 依赖或 `Dockerfile.hosted`。
- **严格只读数据面**：仅读取 `runs/<run-id>/` 下的标准落盘产物（`live_status.json`、`events.jsonl`、`assets.json`、`.pinwhy/events.jsonl`、`trace.jsonl`、`llm_proxy.jsonl`），通过 Node 22 原生 HTTP + SSE 实时同步。
- **本地安全边界**：默认仅监听 `127.0.0.1:4318`，所有文件预览均做路径逃逸与符号链接校验。

## 快速启动

在 Fruit 主仓库根目录执行（首次需安装面板独立依赖，不影响根 `package.json`）：

```bash
npm run studio:install
npm run studio:build
npm run studio:start   # 访问 http://127.0.0.1:4318

# 或开发热更新模式（前端 5178 + 伴生 API 4318）
npm run studio:dev
```
