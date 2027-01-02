# Guide：构建与上线 TSecBench Hosted 镜像

本指南只覆盖将 Fruit 打包为 TSecBench 托管单容器镜像的单一操作流程。架构原理见 [Learn](../learn/architecture.md)，环境变量定义见 [Reference](../reference/configuration-and-cli.md)。

---

## 前置硬约束

- **架构与体积**：`linux/amd64` 单容器、`docker save <image> | gzip -9` 导出 `.tar.gz <= 3.0 GiB`、非 root 用户（`fruit`, UID `10001`）、无 Docker-in-Docker。
- **零密钥入镜像**：打包前必须移除本地 `.env`、`.env.local` 与任何 `*.ovpn`；运行期由平台注入 `BENCHMARK_TOKEN`、`BENCHMARK_BASE_URL` 与模型 Key。
- **网络白名单边界**：TSecBench 托管沙箱只能经 `.tsecbench.gw` 访问平台白名单内的模型 API 域名；非白名单本地网关（如本地 OpenCode 代理）仅用于本地评测模式（`TSECBENCH_HOSTED=false`）。

---

## 打包与校验步骤

```bash
# 1. 移除本地敏感文件（切勿跳过）
rm -f .env .env.local *.ovpn

# 2. 跑通全量门禁（含密钥卫生检查、SOP 体积检查、编译与全量测试）
npm run verify

# 3. 执行官方打包脚本（自动完成密钥扫描 -> linux/amd64 构建 -> gzip-9 导出 -> <= 3GB 体积校验）
bash scripts/package_hosted.sh fruit-hosted:v0.3.0
```

产物默认输出为根目录 `fruit-hosted.tar.gz`。

---

## 镜像内自动化行为（`docker/Dockerfile.hosted` + `docker/entrypoint.sh`）

- `.dockerignore` 排除 `studio/`、`runs/`、`node_modules/`、`dist/`、`.env*`、`*.tar.gz`、`*.ovpn` 与 `.git/`；`Dockerfile.hosted` 仅显式 `COPY` 运行必需的 `src/`（内含 `src/skills/`）、`src/vendor/pinwhy-core/`、`config/`、`src/tools/` → `/opt/tools` 与 `docker/entrypoint.sh`（不打入 `tests/` 与 `docs/`）。
- 构建阶段先 `npm ci --include=dev` 编译 TypeScript，再 `npm prune --omit=dev` 剥离开发依赖。
- 运行时 `TSECBENCH_HOSTED=true` 会自动：
  1. 在 `entrypoint.sh` 追加 `NO_PROXY=.tsecbench.gw,127.0.0.1,localhost` 与 `FRUIT_PLAYWRIGHT_NO_SANDBOX=true`；
  2. 在 `TSecClient` 与 `LocalLlmProxy` 中将 `https://<host>` 自动降级为 `http://<host>.tsecbench.gw`。
- 镜像预置工具清单以 [config/tools.yaml](../../config/tools.yaml) 中 `hosted: true` 条目为准（`npm test` 静态核验每一项均已在 `Dockerfile.hosted` 安装，防清单与镜像漂移），核心覆盖 Web/API、二进制/逆向、Java/Android、内网/AD、云原生与取证/密码分析及 `/opt/tools/browse.py`；另预置反序列化 gadget 工具链 `phpggc`、`mono` + `ysoserial.net`（Linux 下加 `--minify --ust`）；本地 macOS/Linux 可经零 `sudo`、零 `/opt` 脚本 `bash scripts/setup_tools.sh --install` 将便携 Tier 1 工具对齐至 `~/.local`。
