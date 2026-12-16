# Changelog — agint-tool-stats

> 本文件此前缺失（manifest 声明了 `CHANGELOG.md` 但文件不存在），2026-10-02 补建。
> 条目来源：`git log -- plugins/agint-tool-stats`，只记录有提交可查的变更。

## Unreleased (2026-12-16) — 恢复 Timeline 规划工具

### Fixed

- **工具闸门误藏 Timeline 规则所依赖的 5 个工具**：DSH 0.3.0-rc.3 已在 AGINT 中挂载
  `@deepseek-ai/dsh-timeline` 并注入任务规划规则，但 `DEFAULT_DENY` 仍 deny
  `timeline_tree` / `timeline_tasks` / `timeline_pull` / `timeline_reply`，
  `cordis.patch.yml` 的 `extraDeny` 又 deny `timeline_read`。结果：规则要求建树和
  更新进度，模型却看不到任何 `timeline_*` 工具。本次从两处名单移除这 5 个名字，
  其余名单不动。
- **回归保护**：`test/gate.test.mjs` 新增默认名单与 `cordis.patch.yml` 两项检查；
  dryRun/allow 用例改用非 Timeline 工具作样本，避免断言因名单解除而空转。

## 0.4.0 (2026-12-13) — turn 级精确 token：接上游 `deriveTurnTokenUsage`

`deltaTokens` 不动。新增一条并列数据源，补上精度与覆盖率。

### Added

- **`lib/turn-usage.js`** —— 折叠一个完整 turn 的会话事件流，取 provider 上报用量
  （`@deepseek-ai/dsh-token-meter/client` 的 `deriveTurnTokenUsage(events)`）。
  - `input_tokens` = `uncachedInputTokens`；`output_tokens` = `outputTokens`；
    `total_tokens` = provider 上报总量（**含缓存**）。
  - 上游未上报的缓存分桶写 `null`，不写 0。
  - 事件不全 / usage 缺失 / 计数不安全 ⇒ 返回 `undefined` ⇒ 不落盘（fail-closed）。
  - 上游包用**懒动态 import**，缺失时出声一次并停用 —— 顶层 import 会让仓库侧
    `plugin-check` 逐插件 import 整片红。
- **`ctx.on('session/event')` 接线** —— `turn/start … turn/end` 收口后追加
  `agint_turn_usage.jsonl`，`source: 'session-events'`。单 turn 超过 2000 个折叠事件
  ⇒ 整轮放弃（fail-closed），不写半份读数。
- **`agint.toolStats.backfillTurnUsage({ days })`** —— 扫历史会话补 turn 记录。
  按文件 mtime 过滤（默认 30 天）；已落盘的 `(sessionId, turn)` 不重写（幂等）。
  这是覆盖率的那一半：`deriveTurnTokenUsage` 吃事件流 ⇒ 装上新版本之前的 turn 也能算。

### Changed

- **`resource-window.js` 三处口径**：
  1. turn 总量以 `total_tokens` 为准。四字段相加会漏缓存 —— 实测同一 turn：
     `input 14758 + output 1062 = 15820`，provider 报 `total 44474`。
     旧行（`turn.complete`）没有该字段 ⇒ 仍按四字段相加，行为不回归。
  2. 同一 `(sessionId, turn)` 出现两条记录时**优先 `turn.complete`**（宿主计费引擎直给），
     不重复计。
  3. `turnTokens.coverage` 由恒 1 改为「窗口内有读数的任务数 / 任务数」。
     无工具任务时（tasks=0）退回 1，不伪造 0 覆盖率。
- **修 2 条存量测试**：`summarizeResourceWindow(records, { sinceMs })` 把 opts 当成了
  `turnRecords`，时间窗断言因此失真（7/9 通过）。改为传 `[]` 占位。

### 为什么 `deltaTokens` 不替换（这是本条的设计判据）

量纲不同。`deltaTokens` 是**一次工具调用**的读数；`deriveTurnTokenUsage` 是**一个 turn**
的读数。一个 turn 可以含多次工具调用：

- 把 turn 总量写进每一次调用 ⇒ 重复计费；
- 只写给其中一次 ⇒ 其余调用凭空为 0。

两种都叫「精度下降」。所以两条口径并列：工具级 `deltaTokens` 原样保留，
turn 级精确值进 `turnTokens`；消费方（`effectiveDelta`）优先用 turn 级。

### 测试

- `test/turn-usage.test.mjs`（10 条）：真调 `deriveTurnTokenUsage`；覆盖
  缺 `turn/end`、缺 `usage`、缓存分桶缺失、回填幂等、回填窗口外会话；
  另有 1 条 `apply()` 接线用例（只测函数发现不了「监听器没注册」）。
- `test/resource-window.test.mjs`（14 条）：新增 `total_tokens` 优先、双来源去重、
  turn 覆盖率 3 条。

## 0.3.0 (2026-12-13) — 参数指纹化落地 + `prune` 接线 + `isError` 判据

这一版**没有写新能力**，做的是把 2026-11-12 已经设计好、`test/smoke.mjs`
早已写好断言、但实现一直缺一半的三件事补齐。补齐前 smoke 16 条里 8 条红。

### Added

- **`Config.storeArgs`（默认 `false`）** —— 写侧参数指纹化。
  `false`：行内不落 `args` 正文，只落 `argsBytes`（原参数字节数）+ `argsPreview`（前 120 字符）。
  `true`：与旧行为逐字一致，供排障期临时开启。
  依据：每行**已经**有 `argFingerprint`(sha256) + `argsHash`，正文对统计口径零增量。
- **`agint.toolStats.prune`** —— `agint-cron/lib/storage-prune.js` 的清理清单里登记了很久
  （注释原话「eventBus/toolStats/skillAutocreate 至今没有提供 prune 能力」），
  口径本体 `lib/prune.js` 早已实现，缺的只是 `ctx.provide` 这一行 + 事件接线。
  默认**真跑**（`dryRun` 需显式传 true）：调用方是周清理 job，它有自己那层 dryRun 纪律。
- **`test/classify-ok.test.mjs`** —— 6 条，钉住 isError 上位与文本回退两条路径。

### Changed

- **`classifyOk()` 改用上游 `isError`**（dsh `tool/result.message` 的布尔字段，
  `persistence-catalog` 明确定义）。原实现纯文本启发式：正常输出里恰好含
  `Error:` / `exit code: 1`（grep 日志、跑测试都会踩到）会被判成失败。
  无 `isError` 时（v3 会话、旧 emit 形态）仍回退文本判据，行为不回归。
- **`repeatPatterns()` 支持无 args 记录**：`storeArgs:false` 的行没有正文，
  分组键仍是 `argFingerprint`，所以照常分组；结果标 `argsUnavailable: true`、
  `sampleArgs: undefined`、技能名降级为 `${tool}-pattern`。不抛错。
- **`apply()` 入口归一化**：`config = Config.parse(config ?? {})`。
  之前直接读字段，测试或嵌入方只传部分配置时会在 `resolvePath(undefined)` 抛错，
  而抛错发生在 `default()` 生效之前。
- **`persist` 导出**（smoke 的 ①② 直接调它）。

### 测试替身修正

- `test/smoke.mjs` 的 `makeCtx()` 补 `effect()` 桩。`apply` 自 2026-12-09 起用
  `ctx.effect` 登记 mod hook disposer，而替身没有这个 Cordis 标准 API ⇒ apply 级用例全红。
  补桩不改任何断言。

### 实测（本机生产数据，2026-12-13）

| 项 | 值 |
|---|---|
| 存量行数 | 32,171 |
| args 正文占比 | 57.5%（16.1 MB / 28 MB） |
| args 长度分位 | p50=180 / p75=508 / p90=1083 / p99=5314 |
| smoke | 16/16（补齐前 8/16） |
| 插件全量测试 | 55/57（2 条 `resource-window` 为存量债，基线版本同样红） |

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
