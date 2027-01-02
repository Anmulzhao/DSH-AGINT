<div align="center"><img src="docs/assets/brand/png/agint-logo-512.png" width="300" alt="AGINT"></div>

# AGINT

[English](README.en.md) | 中文

> 基于 DeepSeek Harness (dsh) 的**自进化智能体框架**。

**v0.35.2** · 37 个已挂载插件 · 1 套 preset · 25 个工具行 · 13 个 skills · 34 个 cron job（判据：`VERSION` 首行、`node bin/verify-manifests.mjs`、`presets/agint/`；本机实况见 `AGENTS.local.md`）。

**哲学**：美 = 简洁 + 真实 + 靠谱 + 主动 + 安全，冲突取前者。**定位**：dsh 上游 runtime 之上的规范与插件集（非 fork、非 AGI 实现），补齐记忆/反思/约束/度量/评估骨架，新功能必过 D-QAF。**宪法**：D-QAF 四阶段 + HARM 四维指标 + 进化记忆层（[`docs/evolution-framework.md`](./docs/evolution-framework.md)）——默认自动化、人工兜底，新机制自带 kill-switch、降级与审计出口。

## 四层结构

| 层 | 内容 | 位置 |
|---|---|---|
| **bundle** | `@agint/host`：插件 + 挂载 patch | `package.json` + `cordis.patch.yml` |
| **preset** | 智进人格 + 工具集 + skills（`agint`） | `presets/agint/` |
| **plugin** | 37 个已挂载插件，9 组 | `plugins/agint-*/` |
| **data** | 记忆 / 规则 / 指标 / 梦境 / 复盘（runtime，不入库） | — |

## 安装

前置：Node.js `^24.22.3 || >=26.13.1` · python3 · bash · dsh `>=0.2.2-0 <0.4.0`（[`VERSION`](./VERSION)）· 目标 profile 已初始化。

**推荐用 npm 安装**（需 bash + python3；缺 bash 时 `agint init` 打印手工步骤并以 2 退出）：

```sh
npm i -g @agint/host
agint init --profile=desktop     # 桌面用 desktop，web 用 web
agint verify --profile=desktop
```

源码安装（改插件或参与开发时用）：

```sh
git clone https://github.com/Anmulzhao/DSH-AGINT.git ~/projects/AGINT && cd ~/projects/AGINT
./install/install.sh --profile=desktop
```

装完**重启目标 profile**（bundle/profile 层不热更新），卸载 `./install/uninstall.sh`。一份 preset 服务所有 profile：`$DSH_HOME/.agent-presets/agint/` 仅一份，25 个工具行锚定 `.agint-bundle/plugins/` 并逐条核验。

红线：① 升级 dsh 必须带精确版本号；② 包内 `node_modules` 是指向 dsh 官方包的 junction，`rm -rf` 会删包，卸载须保留；③ 装完无报错但像没装 ⇒ 检查 `dsh.profile.bundles` 注册（步骤 3.5）；④ `cordis.patch.yml` 的 `!!js` 只能写标量，改完跑 `node bin/check-patch-yaml.mjs`。排障见 [`docs/dsh-integration.md`](./docs/dsh-integration.md)，容器见 [`docker/`](./docker/)。

## 自检与发版

改完插件按序跑：`node bin/check-patch-yaml.mjs` → `check-wiring.mjs` → `check-dsh-compat.mjs` → `check-boundary.mjs`（其余脚本见 `bin/`）。

发版：改 `package.json` 的 `version` → 写 `VERSION` 的 `## 当前` → 推 `main` → 建 GitHub Release（tag `v<版本>`）。Release 自动触发 `.github/workflows/publish.yml`：校验 tag/版本 → `check-publish-safety.mjs` → `npm publish --access public --tag latest`。前置：Secrets 配 `NPM_TOKEN`（granular token 仅 `@agint` publish 权限，或用 OIDC）。本包**不走 staged publishing**：发布前确认 npm 组织关闭该功能，否则版本只进暂存区且 CLI 假报成功（CI 第 9 步轮询 5 分钟判红；granular token 看不到暂存条目属正常）。

## 文档地图

| 想看什么 | 去哪 |
|---|---|
| 架构 / 插件 / dsh 集成 | [`docs/architecture.md`](./docs/architecture.md) · [`docs/plugins/`](./docs/plugins/) · [`docs/dsh-integration.md`](./docs/dsh-integration.md) |
| 安全 / 能力边界 / 已知盲区 | [`docs/security-boundary.md`](./docs/security-boundary.md) · [`docs/capability-boundary.md`](./docs/capability-boundary.md) · [`docs/known-limitations/`](./docs/known-limitations/) |
| 运维 / 踩坑 / 评估 / 路线图 | [`docs/operations/`](./docs/operations/) · [`docs/lessons/`](./docs/lessons/) · [`eval/scenarios/`](./eval/scenarios/) · [GitHub Wiki](https://github.com/Anmulzhao/DSH-AGINT/wiki) |

环境变量：`DSH_HOME`（数据根，默认 `$HOME/.dsh`）· `AGINT_PROFILE`（`install.sh` 目标 profile，默认 `web`）· `AGINT_HOME`（**双语义**：安装器当源码根、插件当数据根，设错会写数据进仓库，见 `docker/entrypoint.sh`）。许可：[MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE)（source-available，非 OSI 开源；排除 Anthropic 及其关联方、Claude 系列对本项目的使用）
