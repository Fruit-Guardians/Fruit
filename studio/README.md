# Fruit Studio

**Fruit Studio** 是面向自主攻防安全框架 [Fruit](https://github.com/Fruit-Guardians/Fruit) 的**完全物理隔离、浅色优先（Light-First）伴生控制台**。

## 快速启动

在 Fruit 主仓库根目录执行（首次需安装面板独立依赖，不影响根 `package.json`）：

```bash
npm run studio:install
npm run studio:build
npm run studio:start   # 访问 http://127.0.0.1:4318

# 或开发热更新模式（前端 5178 + 伴生 API 4318）
npm run studio:dev
```

> 数据面只读边界、L2 安全监听配置与环境变量请参阅 [Fruit Studio 指南](../docs/guides/studio.md)，物理隔离架构取舍请参阅 [ADR-0006](../docs/adr/0006-studio-physical-isolation.md)。
