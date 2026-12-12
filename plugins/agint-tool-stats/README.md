# agint-tool-stats — 工具使用画像

> 监听 `tools/result` 事件追加写 JSONL，形成工具调用画像。

## 提供什么

| 项 | 值 |
|---|---|
| Service | `agint.toolStats` |
| Tool | `tool_stats_summary` |
| 监听事件 | `session/created`、`tools/result` |
| 注入 | `tools` |
| 存储 | `~/.dsh/storages/agint_tool_stats.jsonl`（atomic jsonl，非 storage domain） |

## 落盘格式

每执行一次工具，追加一行 JSONL：`{ exec, result, sessionId, ... }`。
路径可通过 `config.jsonlPath` 覆盖，默认取 `$DSH_HOME/storages/agint_tool_stats.jsonl`。

## 读取方法

Service 暴露 5 个读取方法（均基于 `readAllRecords`，即全量读 JSONL 后聚合）：

- 调用次数
- 失败率
- p95 延迟
- 按会话维度的汇总
- `backfill(sessionsRoot, jsonlPath)` —— 从会话目录回填历史数据

### backfill 的一个历史 bug

早期 `backfill` 只认 `session.jsonl.zstd`，**漏读全部 v3 会话**，导致画像严重偏小。
2026-09-17 起会话解析统一走中立提取器（双格式 v3/jsonl + 去重）修复。
入口 `sessionsRoot` 可通过 `config.sessionsRoot` 覆盖。

## 节流

为防止画像写入本身压垮系统，`tool_stats_summary` 带每小时调用上限
（`THROTTLE_PER_HOUR`，窗口 3600_000 ms）。触顶时返回等待分钟数，
并提示可直接读 `agint_tool_stats.jsonl` 取原始数据 —— **节流只挡工具，不挡数据**。

## token 口径：两条并列，不互相替代

| 口径 | 字段 | 粒度 | 来源 |
|---|---|---|---|
| 工具级压力差 | `deltaTokens` / `tokenSource` | 一次工具调用 | `ctx.tokenMeter.measure(session)` |
| turn 级精确用量 | `agint_turn_usage.jsonl` 的 `total_tokens` 等 | 一个完整 turn | `deriveTurnTokenUsage(events)`，provider 上报 |

`deltaTokens` 是「调用前后会话累计之差」。它含该轮模型回复，且同 turn 只有首次调用拿到非零值。
**不是**计费额。

turn 级读数落 `agint_turn_usage.jsonl`。`source` 区分两个来源：

- `turn.complete` —— 宿主 mod hook。本机没有该 provider 时永不产出。
- `session-events` —— `ctx.on('session/event')` + `deriveTurnTokenUsage`。历史会话可回填。

`agint.toolStats.resourceWindow()` 优先用 turn 级读数（`turnTokens`）。没有时才回退 `deltaTokens`。

历史回填：`agint.toolStats.backfillTurnUsage({ days: 30 })`。幂等，按 mtime 过滤。

## 测试

- `test/aggregate.test.js` —— 聚合逻辑（9 个用例）。**当前作为 manifest 的 `tests.entry`**，
  即 `bin/check-wiring.mjs` 查 I 的 smoke 入口。
- `test/throttle.test.js` —— 节流逻辑（5 个用例）
- `test/backfill-v3.test.mjs` —— v3 会话回填
- `test/turn-usage.test.mjs` —— turn 级精确 token（10 个用例，含接线用例）
- `test/resource-window.test.mjs` —— 资源窗口口径（14 个用例）

⚠️ `tests.entry` 只能指向单个文件，其余文件不会被查 I 跑到；修改本插件时需手动跑全部。
