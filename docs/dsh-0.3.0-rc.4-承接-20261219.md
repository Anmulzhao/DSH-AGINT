# dsh 0.3.0-rc.4 承接（2026-12-19）

> 仓库级记录。回答：宿主从 0.3.0-rc.3 升到 0.3.0-rc.4 后，AGINT 做了什么、结论是什么。
> 方法见 `docs/dsh-upgrade-handbook.md`。上一版承接见 `docs/dsh-0.3.0-rc.2-能力面承接-20261214.md`。

## 1. 事实

| 项 | 值 | 来源 |
|---|---|---|
| 真实宿主 | 0.3.0-rc.4，hostProtocolVersion 5 | `asar:dsh/node_modules/@deepseek-ai/dsh`（`bin/host-version.mjs`） |
| 解析根内核副本 | 0.3.0-rc.4，388 个 `@deepseek-ai/*` | `$DSH_HOME/.agint-deps/kernel-0.3.0`（2026-12-19 对齐） |
| cordis | 4.2.0 ⇒ 4.2.1 | 内核依赖树 |
| zod | 4.6.6（不变） | 内核依赖树 |
| 能力面 | 服务 139 / 事件 113 / 类型 1716 / 继承 ctx 9 / 包 389 | `node bin/dsh-surface.mjs` |
| 源码仓 | `project源码/dsh` master 快进到 `9e7a095561`（rc.4），8015 文件，rc.1 之后 428 提交 | `git log` |

升级前状态：宿主已是 rc.4（App 于 2026-12-19 14:59 启动），解析根与 `VERSION` 台账停在 rc.3。
`check-dsh-compat` 报 1 条 critical `runtime-copy-drift`。

## 2. 能力面差异（基线 rc.2 ⇒ 当前 rc.4）

`node bin/dsh-surface.mjs --record` 已重录基线。差异只有新增，无删除：

- 服务键 +1：`appCastOverlays`
- 类型 +5：`AppCastOverlayData`、`AppCastOverlaySource`、`AppCastTarget`、`QuestionTimeoutEvent`、`QuestionTimeoutId`
- 事件键：0 变化（113 ⇒ 113）
- 包：新增 0 / 删除 0 / 版本变 388（cordis 家族 4.2.0 ⇒ 4.2.1，dsh 全族 0.3.0-rc.4）

### 2.1 rc.3 ⇒ rc.4 源码级判据

`git diff 1f07cdf5ed..8039a8d2a7`（rc.3 发布提交 → rc.4 发布提交）：487 文件 / +2076 / −586。

- 分布：`packages/client` 82、`packages/experimental` 81、`packages/computer-use` 39、`packages/util` 26、
  `packages/session` 24、`packages/host` 12、`packages/core` + `packages/api` 21。
- **`packages/core` / `packages/api` / `packages/util` / `packages/session` / `packages/host` 的改动全部是
  `package.json` 的 `version` 字段**（21/36/71 文件 = 21/36/71 行），没有 API 代码改动。
  实质代码只在 `client`（本地 App UI）、`experimental`、`computer-use`。
- preset / cordis 组合行增删：仅 +`@deepseek-ai/dsh-cua`（`cua-approval-timeout` runtime bundle）。
  `dsh-tool-workflow` / `dsh-tool-ralph` 在 rc.4 组合里仍保留。

## 3. AGINT 代码影响

零改动。判据：

- 真实 import 面只有两个包：`@deepseek-ai/dsh-tools`（`defineTool`）与 `@deepseek-ai/dsh-storage-domain`（`defineDomain`、`domainTable`）。rc.4 两者导出均未减，且 `dsh-tools` 源码在 rc.3⇒rc.4 零改动。
- rc.4 的实质代码改动集中在 client / experimental / computer-use；core / api / util / session / host 只有版本号变化 ⇒ 服务与事件的实现面未动。
- 能力面无删除项，事件键无变化 ⇒ 订阅面不受影响。
- preset 引用的官方包仍存在且仍可作插件行：`dsh-workflow-ptc`（default 导出类）、`dsh-tool-workflow`、`dsh-tool-ralph`、`dsh-plugin-manager/tools`、`dsh-plugin-market/tools`（子路径导出在 rc.4 保留）。

## 4. 本次改了什么

1. 解析根内核 `kernel-0.3.0/package.json` 的 `@deepseek-ai/dsh` 由 `0.3.0-rc.3` 改 `0.3.0-rc.4`，`npm install` 对齐 394 个包。
2. 重录 `docs/dsh-surface-baseline.json`（rc.4）。
3. `VERSION` 兼容矩阵 tested 列更新为 0.3.0-rc.4。
4. 补 `plugins/agint-family-panel/package.json` 版本：`0.13.3` ⇒ `0.14.0`。
   并发会话的 `7a3ef9b` 改了 manifest / CHANGELOG / README，漏改 package.json ⇒
   `verify-manifests` 报 `VERSION_DRIFT`，连带 `bin/verify-manifests.test.mjs` 两条转红。只补版本行，不动面板代码。

## 5. 验证

| 判据 | 结果 |
|---|---|
| `node bin/check-dsh-compat.mjs` | critical 0；判据来源 `asar:…/dsh`；副本与宿主一致 |
| `node bin/dsh-surface.mjs` | L2 完整性通过；L1/L3 与基线一致，EXIT 0 |
| `node bin/check-patch-yaml.mjs` | 8/8 patch 可解析 |
| `node bin/check-roots.mjs` | 解析根形状 + 行为全过 |
| `node bin/check-preset-parity.mjs --target=shipped` | EXIT 0（repo 与 deployed 均 61 行） |
| `node bin/check-wiring.mjs` | PASS，0 硬缺口 |

## 6. 未闭环

1. 宿主进程未重启。当前运行实例启动于 rc.4 安装之后（14:59），但解析根内核在 15:20 才对齐 rc.4；
   重启后按 install 三步复核（profile 清单含 `@agint/host`、软链在位、stderr 无 `skipping profile bundle`）。
2. `bin/dsh-surface.mjs` 尚未进 cron：宿主换版本靠人发现（本次延迟即为此）。候选改动见下。
3. `check-preset-resolve` 对 `agint-blockchain` / `agint-investor` / `agint-ops` 报「preset 文件不存在」（存量红，
   这三个 preset 在各自 bundle，不在本仓 `presets/`）；`verify-manifests` 报 `agint-family-panel`
   manifest 0.14.0 ≠ package 0.13.3（并发会话在改该插件，未代改）。
