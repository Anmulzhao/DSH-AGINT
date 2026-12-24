# dsh 0.3.0-rc.5 承接（2026-12-24）

> 仓库级记录。回答：宿主从 0.3.0-rc.4 升到 0.3.0-rc.5 后，AGINT 做了什么、结论是什么。
> 方法见 `docs/dsh-upgrade-handbook.md`。上一版承接见 `docs/dsh-0.3.0-rc.4-承接-20261219.md`。

## 1. 事实

| 项 | 值 | 来源 |
|---|---|---|
| 真实宿主 | 0.3.0-rc.5（npm 全局 / node v26.14.0） | `dsh --version` + `package.json` 双复核 |
| 升级前 | 0.3.0-rc.4 | 本机安装树 |
| 通道 | 安装前 `latest=0.3.0-rc.4`、`next=0.3.0-rc.5`、`alpha=0.4.0-alpha.1`；本次走 `next`，忽略 alpha | `npm view @deepseek-ai/dsh dist-tags` |
| 发布时刻 | 2026-12-23 08:53Z（rc.4 为 2026-12-17 12:17Z） | `npm view @deepseek-ai/dsh time` |
| 包集合 | `@deepseek-ai/*` 388 → 388，零增删 | 安装树对比 |
| 版本变化 | 377 个（dsh 全族 rc.4→rc.5）；11 个非 dsh 包不变 | 安装树对比 |
| 依赖 | cordis 4.2.1、zod 4.6.6、cosmokit 1.10.1 均不变 | 安装树对比 |

## 2. 差异（rc.4 ⇒ rc.5）

升级前把 rc.4 安装树 `cp -a` 留底，装完逐文件 `diff -rq`：

- 415 条差异 = `package.json` × 377 + 实质文件 38 个。
- 全部 `package.json` 差异规范化 `0.3.0-rc.4 → 0.3.0-rc.5` 后**零残留** ⇒ 只有版本号与包间 pin 变，无依赖增删。
- 38 个实质文件只落 10 个包：

| 包 | 文件数 | 内容 |
|---|---|---|
| `dsh-tool-pwsh` | 7 | `description` 执行期改为可选（模型 schema 仍 required），源码 + README |
| `dsh-client-ui-tool` | 11 | 终端卡片模型、bash 样例视图 |
| `dsh-cua-windows` | 13 | Windows 原生二进制与包装（本机 Linux 不用） |
| `dsh-client-ui-connectors` / `-settings-account` / `-settings-general` / `-sidebar` | 各 1 | 客户端 UI |
| `dsh-client-modules` | 1 | 打包 commit 号 |
| `dsh-timeline` | 1 | 客户端进度条组件 |
| `dsh-exec-host` | 1 | daemon 头注释版本号 |

AGINT 依赖面：

- `@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-storage-domain`：除 `package.json` 版本外**逐字相同**。
- `@deepseek-ai/dsh-web-app`（shipped presets）、`@deepseek-ai/dsh-official-bundles`：除 `package.json` 外**逐字相同**。
- 能力面：`dsh-cordis-host-runner/lib/types/api-catalog.js`（及 `.ts`）rc.4 / rc.5 **逐字相同**
  ⇒ 服务键 / 事件键 / 类型无变化（与 rc.4 基线一致：服务 139 / 事件 113 / 类型 1716）。
- inspector：rc.5 的 `dsh-experimental-inspector/lib/index.js` 与 rc.4 逐字相同
  （`setState` closed 抛错上游仍未修）⇒ `tools/patch-dsh-inspector.mjs` 必须重打。

## 3. AGINT 代码影响

零改动。判据：

- 真实 import 面只有 `@deepseek-ai/dsh-tools`（`defineTool`）与 `@deepseek-ai/dsh-storage-domain`
  （`defineDomain` / `domainTable`），两包 rc.5 源码零改动 ⇒ 导出未减。
- 实质代码改动全在 client UI / Windows CUA / pwsh 工具描述 / 时间线组件，不碰 core / session / storage / host。
- preset 引用的官方包仍存在且形态未变。

## 4. 本次改了什么

1. **宿主**：`npm install -g @deepseek-ai/dsh@0.3.0-rc.5`（`changed 665 packages in 3m`，EXIT=0）；
   双复核 `dsh --version` 与 `require(package.json).version` 均 `0.3.0-rc.5`；无暂存目录残留。
2. **inspector 补丁**：`node tools/patch-dsh-inspector.mjs` → 已打补丁 + 语法检查通过；`--check` → 补丁在位。
3. **本机 profile 豁免**（机器私有，不入库）：`dsh plugin --profile web allow-version` 为
   `dsh-workbuddy-connect@0.7.9`、`@deepseek-ai/dsh-subagent-codex@0.2.3-alpha.4` 补 `0.3.0-rc.5` 精确豁免；
   `dsh --profile web --dump-config` exit 0，`skipping profile bundle` = 0。
4. **真源快进 v0.34.4**：本地 `main` 落后 `origin/main` 27 提交（v0.34.4：`dsh-surface-watch` 进 cron 等），
   `git merge --ff-only origin/main` 到 `41e4673`；`./install/redeploy.sh --no-restart` exit 0
   （bundle 挂载声明 37 / 插件目录 44 / 工具行 23+24×4 全锚 `.agint-bundle` / 母 preset 逐字一致 / parity CRITICAL 0）。
5. **重启真机**：`systemctl --user restart dsh-web`，PID 680275 → 1643006，端口即起。
6. **台账**：`VERSION` 补 rc.5 承接段与 v0.34.4 行 tested 列；本文件。

## 5. 验证（原始要点）

| 判据 | 结果 |
|---|---|
| `node bin/check-dsh-compat.mjs` | exit 0，CRITICAL 0（INFO 2 存量：`renamed-package` / `host-version-not-applicable`） |
| `node bin/dsh-surface.mjs` | **EXIT 2（没查）**：本机是 npm/CLI 安装，无 Electron `app.asar`；按纪律不宣称一致。替代取证 = 上节 `api-catalog` 逐字相同 + 388/388 包集合 |
| `node bin/check-wiring.mjs` | exit 0，0 硬缺口 / 0 新增死方法，PASS |
| `node bin/check-preset-parity.mjs` | exit 0，CRITICAL 0（INFO 82 存量） |
| `node bin/check-preset-resolve.mjs --profile web` | exit 0，`agint-investor` 57 条 name 全可解析 |
| `check-roots` / `check-patch-yaml` / `check-tool-schemas` / `check-boundary` / `check-l0-frozen` / `check-arch-edges` / `check-spec-versioning` / `verify-manifests` / `check-event-trigger-config` | 全部 exit 0 |
| `plugin-check.sh --all` | exit 0，0 FAIL |

真机数据面（`/api/agint-family/v2/data`，token cookie 握手，HTTP 200）：

| 字段 | 升级前 | 重启后 |
|---|---|---|
| `ok` | true | true |
| `panelVersion` | 0.13.3 | **0.14.0**（v0.34.4 代码生效） |
| `cron.count` | 34 | **35**（新增 `dsh-surface-watch`） |
| `scan.errors` | [] | [] |
| provided keys | 102 | 102 |
| `bus.deadletter` | 0 | 0 |
| `oracle.state` / `subscriptionAudit.state` | ok / ok | ok / ok |
| `mountState.mountedCount` | 46 | 46 |

启动日志（重启后的增量区间）：`fatal uncaught` / `did not activate` / `disabling profile plugin row` /
`skipping profile bundle` / `startup failed` / `Host source is closed` 计数全部为 0。

## 6. 未闭环 / 下次注意

1. `dsh-surface` 的 EXIT 2 在本机是常态（CLI 安装无 asar）；`dsh-surface-watch` cron job
   在 CLI 形态下只会记 skipped。本机宿主换版本感知依赖 `check-dsh-compat` 的 `version-drift` INFO
   （需先更新 `VERSION` tested 列才会变绿）。
2. `latest` 标签仍指 `0.3.0-rc.4`，rc.5 在 `next`；下轮升级先看 `dist-tags` 再决定升到哪个。
3. 每次 rc 升级都要：重打 inspector 补丁 + 往本机 `profiles/web/compatibility.json` 追加 rc 精确豁免。
4. 按 §0a 纪律本轮未「发版」：不动 `package.json` 版本号、不写 CHANGELOG、不同步 wiki、不 push。
