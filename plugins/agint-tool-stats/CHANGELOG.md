# Changelog — agint-tool-stats

> 本文件此前缺失（manifest 声明了 `CHANGELOG.md` 但文件不存在），2026-10-02 补建。
> 条目来源：`git log -- plugins/agint-tool-stats`，只记录有提交可查的变更。

## 0.2.1 (2026-12-08) — 工具面减法：`tools.restrict` 静态收窄（默认 dryRun）

### Added

- **`lib/gate.js`** —— `installToolGate()`：在 `agent/created`（`{ global: true }`）
  用 `agent.ctx.tools.restrict({ deny })` 收窄工具面，`agent/disposed` 释放。
  内置 `DEFAULT_DENY` 40 项，入选三条同时成立：任何来源（root/subagent/cron）零调用、
  仓库无内部引用、语义属观测/统计/诊断/管理面。
- 配置 `toolGate: { enabled, dryRun, extraDeny, allow }`。**默认 `dryRun: true`**：
  只打一行日志报「命中几个、省多少字节」，不改行为。

### 为什么是 restrict 而不是 deferLoading

2026-12-08 实测两条路都关着：

1. `conversationUpdates()`（`dsh-llm-pi-ai/lib/index.js:824`）要求 compat 带
   `supportsMidConvoSystemMessages`，否则直接 `return {}`。线上三条路由
   （MiniMax-M4 / MiniMax-M3.1-Flash / workbuddy-hy4flash）的 compat 都没有它
   ⇒ `toolUpdate=undefined` ⇒ `projectToolUpdates()` 把 `deferLoading` **主动剥掉**。
2. 手工把 `defer_loading: true` 直发 MiniMax anthropic 端点（`smoke-defer-minimax.mjs`），
   对照组与实验组行为完全一致 —— 模型照常列出并调用被延迟的工具，字段被静默丢弃（200，不报错）。

`tools.restrict` 是宿主现成、且不依赖 provider 能力的唯一减法。

### 口径与取证

- 名单来源：`bin/tool-call-provenance.mjs`（984 会话 / 749 请求头 / 11,401 次调用，
  按 root 432 / subagent 323 / cron 229 拆开）+ 源码引用交叉。
- 关键反例：`structured_output` 在 root 会话 **0 次**、subagent 135 + cron 176 次
  ⇒ 「零调用」必须按来源拆，否则会把只在自动流程用的工具误删。
- 明确排除（零调用但保留）：`apply_patch`、`exit_plan_mode`、`bash-exec`。
- 测试 `test/gate.test.mjs`（8 条，含「名单不得含内部调用方工具」的硬断言）。

## 0.2.0 (2026-10-26) — D2 收口：资源窗口聚合（给「有效进化增量」供料）

### Added

- **`toolStats.resourceWindow({ days, offsetDays, nowMs })`** —— 时间窗内的资源读数：
  任务数 / 完成任务数 / 完成率 / 步数 / 耗时 / token 求和 + **token 覆盖率**。
  窗口语义 `[now-(offsetDays+days), now-offsetDays)`，左闭右开。
- **`lib/resource-window.js`** —— 纯函数 `summarizeResourceWindow()` + `taskKeyOf()`，
  口径只在文件头定义一次：
  - 任务 = `(sessionId, turn)`；缺一半的记录**计步数、不计任务**（不可归属就不猜）
  - 完成任务 = 组内**全部** ok（与 curator / skill-autocreate 的 `groupTaskCalls` 同构）
  - token 只累加**测得**值；`null`（没测）与 `0`（测得零）严格分开，并给出覆盖率
- 测试 `test/resource-window.test.mjs`（9 条，含 3 条阴性对照）。

### 为什么（背景）

D-QAF §5.2 的有效进化增量 = Δ完成率 / Δ(token + 步数 + 时间)，其中 token 项
自 v0.1.0 起恒缺（`docs/capability-boundary.md` §4 F3）⇒ 公式算不出来 ⇒
「无效进化拒绝部署」这条宪法约束从未生效。窗口读数由 tool-stats 出是刻意的：
JSONL 字段与口径是本插件的契约，让下游自己解析文件会让同一口径出现两份实现。

## 0.1.0

### Fixed

- **数组字段去掉 `required`**（2026-09-20 `062b1b5`）：tool output schema 里
  数组字段带 `required` 不合法，导致校验失败。

### Changed

- **会话解析改走中立提取器**（2026-09-17 `3bdd453`，随 skill-autocreate Phase 0/1/2 落地）：
  双格式（v3 / jsonl）+ 去重。**修了 backfill 只认 `session.jsonl.zstd`、
  漏读全部 v3 会话的历史 bug** —— 该 bug 会让工具画像持续偏小而不报错。

### Added

- **补 manifest.json**（2026-09-07 `6101540`）：此前该插件无 manifest，
  `install.sh` 的 manifest 同步校验与 `plugin-check` 对它失明。

## 初始

- 2026-08-18 `319e87f` — `feat(v0.1.1)`: D-QAF evaluation contract + integration patches。
- 2026-08-17 `bc28ee8` — `feat(v0.1)`: AGINT 自演化框架首发。
