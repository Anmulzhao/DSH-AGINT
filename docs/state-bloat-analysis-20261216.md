# DSH-AGINT 状态膨胀分析

> 快照：2026-12-16 · 范围：本仓代码 / 配置 / 文档 + wiki「研究-状态膨胀问题」
> 边界：**未读取** `$DSH_HOME/storages` 等运行时数据。文中体积数字只有两种来源，逐条标注：
> `[文档实测]`（仓库文档里已记录的生产读数）、`[代码默认]`（schema/常量推导）、`[推导]`（由上两者算出）。

---

## 0. 结论先行

1. **真正的问题不是「总量大」，而是「有策略、无调度」。** 容量与保留期基本都写进了 schema 和 `prune()` 里，但把 `prune()` 按时调起来的链路有三处断点（§4 P0-1），因此多数保留策略当前等价于注释。
2. **放大倍数最高的是写放大，不是数据量。** `events` 域是 single-unit 布局：一条事件 = 整文件重序列化重写一遍，写盘量 ∝ 日事件数 × 文件体积 ⇒ 随时间**二次增长**（§3 M1）。
3. **唯一真正会删数据的常态化保留机制只有两处**：dream recall store 的 30 天重写、以及少数域在写入时对 `ROLLING_TABLES` 的滚动淘汰。其余全是 `warn-only`。
4. **检索侧成本随存量线性上升，且没有索引**：`wiki_search` 每次 walk + 逐文件读；`tool_stats` / `memory_hits` / `turn_usage` 每次全量读入内存。
5. **wiki 研究稿（P6 时期）有两条结论与当前代码不符**（归因轨迹全量存储、自我模型版本追加），一条部分成立（种群快照），两条机制成立但成因不同（失败模式无合并、报告累积）。逐条见 §5。

---

## 1. 判定口径

对每个状态面问四个问题，缺一项就记一条问题：

| 口径 | 含义 |
|---|---|
| capacity | 表/文件有没有硬上界（`maxRows`、条数上限） |
| retention | 有没有保留期或轮转 |
| scheduler | **谁**按时调用清理（cron job / 写入时内联） |
| fail-mode | 超限、写失败、清理失败时是拒绝、丢弃、还是只 warn |

---

## 2. 状态面地图

| 状态面 | 写入者 | 触发频率 | 增长方式 | 上界 | 保留机制 | 调度现状 |
|---|---|---|---|---|---|---|
| `storages/agint_event_bus.json`（events） | agint-event-bus `publish` | 每事件 | 每事件 +≈930 B，整文件重写 | 无 | `agint.eventBus.prune`（30d，pinned 主题不删）已实现 | ❌ 未调度 |
| `storages/agint_metrics.json`（metric） | agint-metrics `doCollect` / `inc` | 每日 + 事件计数项 | 每 key 每条**新 uuid 行** | 无（`defineDomain` 无 `maxRows`） | `lib/prune.js`（90d + 周降采样）已实现 | ❌ 未调度，**且未 provide** |
| `storages/agint_tool_stats.jsonl` | agint-tool-stats（`tools/result` 监听） | 每次工具调用 | append 1 行（≈1.08 KB/行） | 无 | `pruneToolStats`（30d → 周 rollup） | ⚠️ 服务已 provide，无调度 |
| `storages/agint_turn_usage.jsonl` | 同上（turn 结束）+ 每日 backfill | 每 turn | append 1 行 | 无 | 无 | ❌ |
| `storages/agint_memory_hits.jsonl` | agint-memory `noteHits` | 每次检索命中 | append 1 行 id 列表 | 无 | 无 | ❌ |
| `agint` 域 `memory` 表 | `memory_write` / dream 提升 | 每次写入、每晚 | 按 id upsert，**无内容去重** | 无 | 仅降级；`clear` 需 L4+resolved/replaced+730d | 每周 `memory-decay`（`apply:true`） |
| `storages/agint_dream_recall.jsonl` | agint-dream sweep | 每晚 03:00 | append 每候选，读时去重 | 无 | 30 天 prune（整体重写） | ✅ 每晚随 sweep 跑 |
| `agint_compress_guard`（insights / guard_log） | agint-compress-guard | 每次宿主压缩 | 写入 | insights 5000 只 warn；guard_log 2000 滚动 | 仅 guard_log | ✅ 写入时内联 |
| `agint_memory_provider`（pre_compress_checkpoints，存 raw） | memory-provider | 每次压缩 | 写入 | 500 **只 warn** | 无（不在 `ROLLING_TABLES`） | ❌ |
| `agint_trajectory` | trajectory subscribers | 生产 `recordMode=live`，≤200 条/天 | 每事件一行，payload ≤256 KB | 90d / 1800 条 / 64 MB **只写进 stats.budget** | `prune()` 已实现 | ❌ 未调度 |
| 软上限族：evolution / diagnosis / population / self-model / curriculum / skill-autocreate / abtest / mutator | 各自 | 低频（周/事件） | 写入 | 100–5000，均 `warn-only` | 除 autocreate `audit_log` 外无 | — |
| `budget-prior/audit/<date>.jsonl` | agint-budget-prior | 每次决策 | 按天分文件、只追加 | 无 | **明确不删**（设计选择） | — |
| `reviews/*.md`、wiki 文件树、dreams 日记 | evolve / wiki / dream | 每周 / 写入时 | 文件追加 | 无 | 无合并、无索引 | — |
| `.bak-*` + 孤儿 `.tmp` | 宿主持久化 + 快照 | 每次快照 / 被 SIGKILL | 文件 | 无 | `storage-prune` 能收 | ❌ 未调度且默认 dry-run |

---

## 3. 膨胀机制（六条）

**M1 单文件全量重写 ⇒ 写放大且二次增长。** 总线/指标/轨迹三域 `manifest.json` 均为 `atomic: "json"`（single-unit）。每 put 一次整域序列化重写，写盘量 = 日事件数 × 当前文件体积；文件体积又线性于累计事件数 ⇒ 日写盘量随时间递增。`[文档实测]` 2026-11-06：29,185 事件 / 27.4 MB / ≈940 B/事件，四采样点线性；推算 ≈23 GB/天（该文档自认是算术推算，非 I/O 实测）。

**M2 append-only 无轮转。** `tool_stats` / `turn_usage` / `memory_hits` / `dream_recall` / `cua_audit` 五个 JSONL 都是纯 append。前三个的读路径都是 `readFile` 全量 + 逐行 `JSON.parse`。

**M3 软上限只 warn，不构成上界。** evolution-memory 写满 `LIMITS.FAILURE_PATTERNS` 后仍落盘、只在返回值里带 `_warn`；compress-guard、memory-provider、diagnosis、population、self-model 同形。含义：上限是**告警线**，不是容量线。

**M4 保留期实现，调度缺失（唯一的结构性断点）。** 三处断点叠加：
① `runStoragePrune()` 在仓内**零调用点**（30 条 cron job 定义里没有存储回收）；
② 即便接上，`agint-cron/lib/index.js:484` 起的 `services` 是**白名单**，不含 `agint.eventBus.prune` / `agint.toolStats.prune` 等清理键 ⇒ 五步全走 `skipped`；
③ `metrics` 连 prune 服务都没 provide，`agint-trajectory` / `agint.skillAutocreate` 只 provide 对象、没有扁平键 ⇒ 按 `agint.<domain>.prune` 取必为 `undefined`。
另：`storage-prune` 默认 `dryRun=true`（无人值守删除不可逆，这是刻意的安全选择），且 `storage-guard`（本可产出占用率/日增指标）同样**未被任何 job 调用**。

**M5 去重只在读时 / 只精确匹配。** `dream_recall` 的 dedupe 在 `readStoreRobust` 里做（文件里仍是一候选一行）；`memory` 表按 id upsert，**内容重复不合并**；`failure_pattern` 去重是 `rec.pattern === pattern` 精确字符串比较，无语义相似度。

**M6 失败兜底路径会留垃圾。** `writeAtomic` 只在 `catch` 里删 tmp，进程被 SIGKILL 时 tmp 落盘残留；`storage-prune` 的 apply 标记文件设计成"一次性例外"，用不到就永远 dry-run；prune 的 publish 失败静默（不影响回收），但**跳过原因只写进返回值**，不进任何告警通道。

---

## 4. 问题清单（按严重度）

### P0-1 存储回收链路三重断点：策略存在、永不执行
- **证据**：`plugins/agint-cron/lib/storage-prune.js` 导出 `runStoragePrune`，全仓无调用方；`agint-cron/lib/jobs.js` 30 条 job 无一条涉及回收；`agint-cron/lib/index.js:484-540` 的 services 白名单无清理键；`agint-metrics/lib/prune.js` 全仓无 import；`storage-guard.js` 仅被自身测试引用。
- **影响**：所有"保留期"结论不成立；存储只增。这是**所有下游膨胀问题的共同放大器**。
- **建议（小步）**：a) 先把 5 个清理键加入 services 白名单，加 `check-wiring` 断言"清理清单里的键必须有人 provide"；b) 新增周 job `storage-prune`，`dryRun` 起步，连续两周产出 `steps[].status` 后才允许一次 `apply`（走既有 `APPLY_ONCE` 标记，不常开）；c) 验收判据：job 返回里 ≥2 步 `status=ok`，其余 `skipped` 必须带具体 reason，且不能出现"全是 skipped"仍判成功。

### P0-2 `events` 表无保留期 + 单文件全量重写
- **证据**：`docs/known-limitations/event-bus-single-file-full-rewrite.md`（`[文档实测]` 930 B/事件、29,185 条 / 27.4 MB、≈23 GB/天推算、93.1% 为 ov.* 噪声，2026-12-04 起该噪声已停止新增）；`agint-event-bus/lib/index.js:336` 的 prune 已实现（30d，pinned 主题不删）。
- **影响**：磁盘写放大 + 单次写窗口变长（更易撞 SIGKILL 留孤儿 tmp）+ 查询/巡检需扫全表。**信噪比问题比体积问题更早伤害运维判断**。
- **建议**：只做"保留期"不做"条数 cap"（丢历史比丢性能更贵）；先 dry-run 输出 `wouldRemove`，确认 pinned 主题覆盖决策链后，以 30d 起跑；同时把 `storage.writeAmplification` 的真实值从"恒 -1"改成读 `/proc/<pid>/io`（可选，需宿主运行时）。

### P0-3 `metric` 表无上限，prune 是孤儿代码
- **证据**：`agint-metrics/lib/service.js` 每次采集为每个 key `put` 一条**新 uuid 行**；`defineDomain` 无上限；`lib/prune.js` 头注自述 `[文档实测]` 4,624 行 / 1.59 MB 且"27 个 job 逐条核对，负责清理的 0 个"；`ctx.provide` 只有 `agint.metrics`，无 prune。
- **影响**：行数随天数线性、且同一 key 每天一行冗余存 label/unit；`series()` 与面板读取成本同步上升。
- **建议**：先接线 prune（90d 周降采样）拿到真实可释放量；再评估把"采集"从"新 uuid 行"改为"key+day 幂等 upsert"（改动在插件内，不动存储层；需回归 `series()` / `summary()` 语义）。

### P1-1 `memory` 表无上限、写入无内容去重、遗忘不释放空间
- **证据**：`agint-memory/lib/index.js` 的 `write()` 仅按 `id` upsert（未传 id 即新随机 id），无 content hash 去重；`decay.js` 的 `decayScan` 只产生 `downgrade`，`shouldClear` 要求 **L4 + resolved/replaced + 730 天**；任何一次 recall 都会刷新 `lastRecall` 使年龄归零。
- **影响**：① 语义重复条目累积（dream 每晚提升 + 模型主动写）；② 降级不省字节，只改 `level` 字段；③ 检索注入面变宽（`search` 只有 `limit`，无动态预算/阈值）。
- **建议**：a) `write()` 增加"归一化 content 的 hash 命中即 `recalls+1`、不新增行"，**先只统计**"若去重将省下多少行"（只读干跑），确认无副作用再启用；b) 给 memory 表加占用率指标（条数/字节），阈值告警而非驱逐；c) `clear` 条件属遗忘哲学范畴，需老板裁定，不在本报告主张。

### P1-2 四个 append-only JSONL 无轮转，且读路径全量
- **证据**：`tool_stats`（`pruneToolStats` 30d 已实现、无调度；`[文档实测]` 7,331 行 / 7.9 MB，≈1.08 KB/行）；`turn_usage`（`turn-usage.js` append，backfill 时 `readTurnUsageKeys` 全量读）；`memory_hits`（每次命中一行，`createHitStore` 首次全量读入 Map）；`dream_recall`（30d prune 是**当前唯一在跑的**保留机制）。
- **影响**：宿主启动/首次查询的 O(rows) 内存与延迟随月增长；`turn_usage` backfill 与 `hits` 快照会成为慢查询点。
- **建议**：`turn_usage` / `hits` 复用 `tool_stats` 同一套 30 天基线（同一 `prune` 形状、同一 dry-run 纪律），先在 dry-run 下量化可释放字节；`hits` 可改为"按 id 汇总重写"（读时已有 Map，写时合并成本低），顺带消除重复行。

### P1-3 存量治理缺度量：`storage-guard` 未接线
- **证据**：`agint-cron/lib/storage-guard.js` 完整实现（域字节、表行数、日增、备份占用、Top topic），全仓仅测试引用；`storage.writeAmplification` 因取不到写入量恒为 -1（文件自述）。
- **影响**：无法回答"哪个域在长、长多快"，导致任何阈值都只能拍脑袋；也违反仓内 `measure-before-quota` 纪律。
- **建议**：先把 storage-guard 挂成每日 job（只读、只写 2 份快照），让 `storage.rows.*` / `storage.dailyDelta.*` 进 metrics；首日 delta=0 是基线，不判故障（文件已内置 `meta.baseline`）。

### P1-4 检索侧随存量线性变差（无索引）
- **证据**：`agint-wiki/lib/index.js` 的 `search()` 每次 `walk(root)` 后**逐文件读取**；`tool_stats` 的 `readAllRecords` 全量读；`turn_usage` backfill 全量读 keys。
- **影响**：wiki 条目越多，单次检索 I/O 越大；这是"膨胀 → 变慢"最先被感知的路径，且与体积无关（小文件多也会慢）。
- **建议**：先加一个最小索引（文件名 + domain + mtime + 命中行号缓存），只在写入时增量更新；或至少给 `walk` 上界并在超界时出声。

### P2-1 `agint_trajectory` 生产 `live`，但容量约束只出现在 stats 里
- **证据**：`cordis.patch.yml` 该插件 `recordMode: live`；`schema.js` 有 90d / 1800 条 / 64 MB，但写入端只拦 `maxPerDay=200`；README 自述"prune cron 不自注册"；`governance.js` 把 `countPressure` / `bytePressure` 只放进 `getStats()`。
- **影响**：`[推导]` 200 条/天配额 × P50 737 B ≈ 147 KB/天，90 天量级 ≈13 MB（未计失败大轨迹）——绝对值不大，但**无驱逐**，且 `atomic: "json"` 使其每次写入都整文件重写。
- **建议**：接线 prune（随 P0-1 一起，不需新代码）；把 `countPressure` / `bytePressure` 提为 metrics 键做阈值告警。

### P2-2 `.bak-*` 与孤儿 `.tmp` 无回收
- **证据**：`storage-prune.js` 头注 `[文档实测]` 80 份 `.bak` 84.5 MB + 11 个孤儿 `.tmp` 19.4 MB；`writeAtomic` 只在 `catch` 删 tmp；`APPLY_ONCE` 标记设计为一次性。
- **影响**：备份目录静默膨胀；孤儿 tmp 会被误当成"域数据"计入体积（`storage-guard` 已把二者单列，口径正确）。
- **建议**：随 P0-1 的周 job 一起跑（默认 dry-run + 一次性 apply 标记），不额外发明机制。

### P2-3 `compress-guard` 与 raw 检查点的上限不对称
- **证据**：`agint-compress-guard/lib/schema.js` 中 `insights: 5000` 只 warn、`guard_log: 2000` 滚动；raw **不复制**（只存 `checkpointRef` + `rawBytes`），真正存 raw 的是 `agint-memory-provider` 的 `pre_compress_checkpoints`，上限 500 但**不在 `ROLLING_TABLES`** 里 ⇒ 只 warn。
- **影响**：raw 是唯一"高字节密度"的状态；一旦 P1-1 打通，raw 检查点会成为下一处无界点。
- **建议**：给 `pre_compress_checkpoints` 定义保留期（与事件同理按时间而非条数），先把"当前条数/字节"接进 metrics。

### P2-4 `budget-prior` 审计按天永久保留
- **证据**：`lib/audit.js` 明文"本模块不做删除……要清理必须人来删文件"（审计不可篡改 vs 自动删旧的冲突，属有意选择）。
- **影响**：`[推导]` 每天一个小文件，量级取决于决策频次；文件数（inode）比体积更早成为问题。
- **建议**：不做自动删；补一个"审计目录文件数/总字节"指标，超过 365 个文件时告警，由人归档。

---

## 5. 与 wiki 研究稿的对照

| wiki 结论 | 当前代码实况 | 判定 |
|---|---|---|
| 场景 A：failure_pattern 只有 substring 检索 + 去重，无语义合并 | 去重是**精确字符串相等**；上限 100 只 warn；无语义聚类 | ✅ 成立（且比原文更糟：连模糊匹配都没有） |
| 场景 B：`agint-diagnosis` 全量存归因推理链（单条 5K–25K tokens） | `AnnotationSchema` 只有 `{failureId, rootCause, confidence, evidence}`；无推理链正文；200/50/50 上限 | ❌ **过时/不符**：该估算无代码依据 |
| 场景 C：`population` 全量快照，3 变体 90% 冗余 | `VariantSchema.payload: z.unknown` 确是整份 mutation payload；无 diff、无共享引用；100 上限只 warn | ⚠️ 部分成立（"90% 冗余""10 轮/月"是推演，非实测） |
| 场景 D：`self-model` 每次任务更新 ⇒ 6 个月 1,800 个版本 | `capabilityMap` 以能力域为键 **upsert**，上限 200；无版本追加表 | ❌ **过时/不符** |
| 场景 E：D-QAF 报告双写 wiki + memory，逐周累积 | 周复盘落 `reviews/*.md` 文件树；wiki 由工具/人工写文件；无摘要链、无趋势提取 | ✅ 成立（机制不同：文件而非记忆条目） |
| 建议项：`agint-token-budget` 预算管理器 | 不存在该插件；`agint-budget-prior` 是"后验统计 → 选档位"，**默认观察模式、不改配置**，不承担 token 上限 | ❌ 未实现（替代物不提供上限语义） |
| 建议项：检索动态预算 + 两阶段检索 + 相关性阈值 | `memory.search` 只有 `limit`（默认 20）；无预算、无阈值 | ❌ 未实现 |
| 建议项：dream 阶段加 merge pass / 自适应遗忘 | dream 有评分门槛 + 读时 dedupe + 30d prune；**无 merge pass**；遗忘仅 L1→L4 降级 | ⚠️ 部分（prune 有，merge 无） |
| 论文式估算：月度 7.3 MB / 6 个月 44 MB、日均 token 585K–1,455K | 均无仓内数据支撑，且"日均 50 次任务"等假设未取证 | ❌ 不可引用 |

> 结论：该研究稿的价值在**问题分类**（写入端 / 检索端 / 进化端 / 整合端），不在数字。数字全部作废，需按 §6 重算。

---

## 6. 量化（只列可支撑的）

### 6.1 可推导

| 量 | 值 | 依据 |
|---|---|---|
| 事件净增 | ≈930 B/事件 | `[文档实测]` 四点采样 928.1→940.0 |
| 事件域日写盘 | 日事件数 × 当前文件字节 | 单文件全量重写，源码级确认 |
| 事件域到 100 MB | ≈(100 MB − 当前) ÷ 日净增 天 | 线性外推；`[文档实测]` 748 事件/天时约 103 天（11-06 基线） |
| metric 行下限 | 18 行/天（`METRIC_DEFS` 18 个 key，每 key 每日 ≥1 行）+ 事件计数行 | `[代码默认]` |
| metric 单行 | ≈344 B（4,624 行 / 1.59 MB） | `[文档实测]` |
| tool_stats 单行 | ≈1.08 KB（7,331 行 / 7.9 MB） | `[文档实测]` |
| tool_stats 日增 | ≈1,074 条/天（9-03→9-08 共 5,368 条 / 5 天） | `[文档实测]`，注意是 2026-09 速率 |
| tool_stats 保留期稳态 | 30 × 日行数（prune 生效时） | `[代码默认]` maxAgeDays=30 |
| trajectory 日增 | ≤200 条/天；P50 737 B ⇒ ≈147 KB/天 | `[代码默认]` + 标定报告读数 |
| trajectory 90d 量级 | ≈13 MB（未计失败大轨迹 65–224 KB/条） | `[推导]` |
| compress-guard guard_log 稳态 | ≤2,000 行（写入时滚动，唯一自带上界） | `[代码默认]` |
| 备份占用 | 84.5 MB（80 份）+ 19.4 MB（11 个 tmp） | `[文档实测]` 2026-11-12 |

### 6.2 触发条件（何时会痛）

1. 事件域写盘量翻倍 ⇔ 文件体积翻倍（同一事件速率下约每 100 天）。
2. `turn_usage` / `hits` 的全量读在**行数破万**后开始被感知（每次首次查询都读全文件）。
3. `memory` 的检索质量下降早于体积问题：条目重复率达到"同义多条同时命中"时，注入 token 上升而信息量不变。
4. `trajectory` 切 `live` 后若失败大轨迹占比升高，64 MB 上限会在 90 天保留期之前先到。

### 6.3 必须实测才能确认（本报告不做断言）

- 当前 `events` 表体积/事件数（2026-12-04 OV 下线后速率已变）。
- 各软上限表的实际行数与占用率。
- `memory` 条目数、dream 每晚 `promoted` 数、内容重复率。
- 宿主是否在写 `.bak-*`、频率与触发条件（不在本仓代码内）。
- 真实写放大（`/proc/<pid>/io` 的 `write_bytes`）与宿主 RSS。

---

## 7. 待确认项

| # | 待确认 | 怎么验（只读优先） |
|---|---|---|
| 1 | 事件域当前体积/事件数/日增 | 文档 §五 的 python 采样脚本，只读 |
| 2 | 各域表行数与字节 | 接 `storage-guard` 后看快照；或一次性只读统计 |
| 3 | `memory` 条数、重复率、每日新增 | 只读统计 content 归一化 hash 的重复分布 |
| 4 | `dream` 每晚 promoted 数与候选数 | `night-dream` job 的 `lastResultSummary` |
| 5 | `trajectory` 实际条数、P95 字节 | `calibrate.js` 报告（需 ready 标定） |
| 6 | `.bak-*` 由谁、何时产生 | 部署位观察 + 宿主 `writeAtomic` 行为 |
| 7 | prune 真跑的影响面 | 先 dry-run 出 `wouldRemove`，再核对"谁读 >30d 事件/指标"（面板、check-wiring 查 C、quality-eval 窗口） |
| 8 | wiki / reviews 文件数与 `wiki_search` 延迟 | 只读统计 + 一次计时 |

---

## 8. 建议的实施顺序（每步都可回退）

1. **接度量**：storage-guard → 每日 job（只读），先把"哪个域在长"变成数字。（无破坏性）
2. **接调度**：`storage-prune` 周 job（dry-run）+ services 白名单 5 个键 + `check-wiring` 断言。（无破坏性）
3. **修 provide 形状**：metrics / trajectory / skillAutocreate 统一成扁平 `agint.<domain>.prune`，或让 storage-prune 支持对象方法解析。（无破坏性）
4. **逐域真删**：按 `wouldRemove` 由小到大逐个开（guard_log 已滚动 → tool_stats → metrics → eventBus），每域一次 `APPLY_ONCE`。（有破坏性，需老板确认）
5. **写入端小步**：`memory_write` 去重（先干跑统计）、`hits` 改汇总重写、`turn_usage` 复用 30 天基线。
6. **检索端**：wiki 最小索引 / walk 上界；`memory.search` 相关性阈值（先只记录"若过滤会少注入多少"）。

> 纪律：1–3 属"不改对外行为"的结构性优化，可独立交付；4 之后每步都要先给出可释放量、影响面与回滚方式。
