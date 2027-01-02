# CHANGELOG

## 未发版（2027-01-02）— 宿主升级自动承接：dsh-adopt-watch（daily 07:45）

**背景**：`dsh-surface-watch`（07:15）只报「宿主换版本待承接」，但信号没人收 —— `needsTakeover` 全仓无读取方、`warn` 进不了外部出口。承接动作也自动化。

**新增**
1. job `dsh-adopt-watch`（`lib/jobs.js`，`45 7 * * *`）+ 本体 `lib/dsh-adopt.js`：探 `dsh-surface --json`；宿主换版本（`upgrade.hostChanged`）即跑 `bin/adopt-dsh.mjs --record-surface --home <DSH_HOME>`（解包 / 逐文件 sha256 校验 / 切 5 条解析链 / 重录能力面 / 跑 6 项门禁），复探 `dsh-surface` 回 exit 0 才算完；发事件 `agint.dshAdopt.ran`（观测出口）。
2. 门禁红（真兼容破坏）不硬修：抛错并带 adopt 输出尾巴，交给人改代码。
3. 子进程用异步 `execFile`（解包两万文件要几分钟，`spawnSync` 会冻住宿主事件循环）。
4. 不重启宿主（只许老板双击）；结果标 `needsRestart`。

**验证**：`test/dsh-adopt-watch.test.mjs` 6/6；真机跑一次 `hostChanged=false` ⇒ `skipped=no-upgrade`、0 事件。

## 未发版（2026-12-18）— 归档读失败仍删文件：改为「没进包就不删」

**缺陷**：`buildTarGz` 用 `try { readFileSync } catch { continue }` 静默跳过读失败的文件，
但 `applyBackupArchive` 随后按整份 `toArchive` 逐个 `unlinkSync`，并把 `toArchive.map(f => f.name)`
全量写进 `archived`。后果：归档里没有这个文件，文件却被永久删除，审计还记成「已归档」。
一份都没读进包时更糟——写出空归档，然后把整批 `.bak` 删光。

**修法**：
1. `buildTarGz` 返回 `{ buffer, included, skipped }`，读失败进 `skipped` 并留错误原因。
2. `applyBackupArchive` 只删 `included` 里的文件；未入包的**原地保留**。
3. `archived` 改为实际入包名单（不再是计划名单）；新增 `archiveSkipped`。
4. 一份都没入包时不写归档文件（`archivePath: null`），一个都不删。
5. `runStoragePrune` 把 `archiveSkipped` 写进 `files.backups` 与 `files.errors`
   （`.bak 归档跳过 N 份（读不到，已保留不删）…`）——少回收要可见，不许静默。

**语义边界**：`bytes` 仍是真删字节，`plannedBytes` 仍是计划字节。跳过归档的文件两个都不计。

**验证**：`node --test plugins/agint-cron/test/*.test.mjs` 295/295。
新增回归 `storage-prune.test.mjs`「读不到的文件不进归档、也不许删（没有备份的永久删除）」
（用目录造 `EISDIR`，断言原文件仍在盘上）、「全部读不到 ⇒ 不落空归档、一个都不删」。

## 未发版（2026-12-18）— 存储回收三处记账不实收口

**缺陷 1（已释放字节虚报）**：`storage-prune.js` 的 `applyBackupArchive` / `applyTmpCleanup`
按**计划**字节求和，`unlinkSync` 失败被 `catch {}` 吞掉。文件留在盘上，`totalFreedBytes`、
指标 `storage.prune.freedBytes`、审计 jsonl 仍宣称已释放。Windows 上文件被占用
（`EBUSY`/`EPERM`）即可复现。

**修法**：已释放字节改为**删成功后再累加**，删失败进 `deleteFailed[]`，
`runStoragePrune` 把它写进 `files.errors`（`.bak 删除失败 N 份…` / `孤儿 tmp 删除失败 N 份…`）。
新增 `plannedBytes` 供对照：`bytes` = 真释放，`plannedBytes` = 计划。

**缺陷 2（窗口口径写死）**：`files.tmp.maxAgeHours` 恒为 `TMP_MAX_AGE_HOURS`(24)，
忽略 `config.storagePrune.tmpMaxAgeHours`。配置 48 时审计记录谎称 24。

**修法**：实际生效窗口先算一次（`effectiveTmpMaxAgeHours`），规划与报告同源；
job 的 summary 与审计新增 `tmpMaxAgeHours` 字段。

**缺陷 3（旁路失败冒充回收失败）**：审计或 `metrics.record` 抛错时被塞进 `summary.errors`，
末尾统一 `throw` ⇒ 回收已跑完却被 `cron_health` 记 failed。磁盘打满正是本功能要处理的场景。

**修法**：新增 `summary.warnings` 承接审计/指标失败并 `console.warn`；
`errors` 只留步骤错误、keep 自检失败、文件删不掉。`throw` 语义收窄到「回收本身失败」。

**验证**：`node --test plugins/agint-cron/test/*.test.mjs` 293/293；
新增回归 `storage-prune.test.mjs`「会计口径：删失败的文件不计入已释放字节」、
「tmpMaxAgeHours 透传到执行与报告」；`storage-jobs.test.mjs`「指标写失败不把回收判失败」、
「tmpMaxAgeHours 配置进 summary」。

**影响面**：只改 `agint-cron` 两个 lib 文件与两个测试文件；返回值只增字段（`deleteFailed` /
`plannedBytes`），不删不改既有字段语义。

## 未发版（2026-12-15）— prop-watch 静默停跑：schema 漏声明 contentRoot

**症状**：`cron_state` 里 `prop-watch` 自 `2026-12-15T03:20` 起每次 `lastResult=error`，
`lastError` 为「未配置 agint-cron.config.propWatch」，而 `cordis.patch.yml` 明明写了
`root / script / contentRoot / python / timeoutMs`，`.env` 三个 `AGINT_PROPWATCH_*` 也都有值。

**根因**：`Config.propWatch` 的 zod 定义漏了 `contentRoot`。zod object 默认 strip 未声明键
⇒ patch 里的 contentRoot 解析后消失 ⇒ job 的 `!cfg.contentRoot` 恒真 ⇒ 每次抛错。
与 2026-10-19 `agentsSizeGuard` 漏声明是同一类洞（K134：配置写了、能力静默不可用）。

**修法**：`lib/index.js` 的 `propWatch` schema 加 `contentRoot: z.string().min(1)`；
新增回归 `test/prop-watch.test.mjs`「Config schema 保留 contentRoot」（`Config.parse`
后该键必须仍在，钉住「schema 少一句、生产停跑」这一类）。已同步部署位
`.agint-bundle/plugins` 与 `profiles/desktop/plugins`。

**验证**：`node --test plugins/agint-cron/test/prop-watch.test.mjs` 11/11。

**影响面**：只让 job 拿到本来就配好的值；不改 job 行为，不改 cordis.patch.yml。

## 未发版（2026-12-15）— 事件桥「每次触发都报失败」收口

**缺陷**：`lib/index.js` 的桥包装写 `return runOne(job)`，而 `runOne` 在 `finally`
之后没有 return ⇒ 恒 `undefined` ⇒ 桥的 `result?.ok === true` 恒 false ⇒ **每一次
事件触发都发一条 `curator.run-failed`（error = "runNow 未返回 ok"）**，而 `cron_state`
里同一轮 `lastResult` 是 `ok`。生产证据：12-15 00:51 重启后 2 条（curator-weekly /
evolve-review，两者 `lastResult` 均 ok），旧存储里同类共 45 条。

**副作用（比日志更重）**：失败分支把 `lastTriggeredAt` 清空 ⇒ 6h / 24h 冷却被绕过，
技能目录每批变更都能再跑一次全量策展。

**修法**：
1. 新增 `outcomeOf(job)` 纯函数，把 job 状态翻成桥期待的 `{ok,lastResult,lastError}`；
   包装层改为 `runOne(job).then(() => outcomeOf(job))`。
2. 桥对 `{skipped:true}`（已在跑 / 无此 job）按**跳过**处理：不发终态事件、不动冷却、
   失败计数不加、pending 保持。
3. 单测原先直接传 `runNowResult: {ok:true}`，把这条接线遮住了；新增两条回归用例
   （`outcomeOf` 换算 / `skipped` 不算失败）。

**未修（同批发现，属另一主题）**：`runNow` 第二参 `triggerSource` 在包装层被吞掉，
`runOne(job)` 也不接收 —— 注释里「终态事件自证是事件触发」这一条实际未落地。

**验证**：`event-trigger.test.mjs` + `event-trigger-wiring.test.mjs` 25/25；
本插件全包 272/272。

## 未发版（2026-12-13）— 上下文瘦身：摘除 1 条零调用工具

**改动**：模型面摘除 cron_event_trigger_status。注册代码保留为注释（标记「2026-12-13 上下文瘦身」），恢复 = 取消注释。
`manifest.spec.cordis.tools` 同步摘名。service、事件钩子、render 均未改动。

**依据**：2026-09-03 ~ 12-12 共 982 个会话、32,171 次工具调用统计，该组工具零调用。
**验证**：`node --check` 通过；本插件测试全绿；`test/preset-rows-import.test.mjs` 与 `bin/check-patch-yaml.mjs` 通过。
## [Unreleased]

### Fixed
- **`cron_list` / `health` 里刚跑完的 job 摘要恒为 null**：`summarizeResult()` 只在
  `persistJobState()` 里算，算完只写盘，**没有回填 `job.lastResultSummary`** ⇒ 本轮
  跑出了什么，在同一个进程内查不到，要等重启 hydrate 才有值。2026-12-05 加
  `agents-rule-audit` 的 apply 级测试时撞到（断言「落盘摘要可读」直接拿到 `'null'`）。
  修法是回填那份刚算出来的字符串 —— 不是推断，只是让内存与磁盘两个出口一致。
- **事件快路径自 2026-11-17 起静默失聪**（提案 268d0850）：`apply` 期只取一次
  `agint.eventBus.subscribe`，宿主里 event-bus 的 provide 晚于本插件 apply ⇒ 取到 null
  ⇒ 桥整个进程生命周期 `attached:false`，只有一行 `console.warn`，**不重试**。
  生产证据：`skills-change` 的 deliveries 自 2026-11-17T11:50 起只剩 `agint-curator`，
  `curator.run-completed` 在 11-17→11-22 之间一次没出现。
  改成「可用即挂」+ 退避重试（5s→…→60s 封顶，直到挂上）+ 幂等（先 dispose 再重建）；
  范式与 `agint-diagnosis` 的订阅重试同源。
- **桥失效不可观测**：`health()` 新增 `blocking`（缺陷通道，不改 `healthy` 语义）与
  `eventTrigger` 读数；`cron_health` 把它们渲染成 `✗ ERROR`；新增工具
  `cron_event_trigger_status`（`attached/phase/attempts/lastError/nextRetryAt` + 逐 trigger 计数）。

### Added
- `bin/check-event-trigger-config.mjs`（已接 `plugin-check.sh` 阻断）：patch.yml 里
  `eventTrigger.enabled` 被删/被关，或重试护栏被删回一次性 attach ⇒ 红灯。
  这条补的是 2026-11-18「收口」把开关整段删掉、四道门禁全绿的那次失效。
- **事件触发桥接进入口**（评估报告 §七 步骤 1，2026-12-01 补齐）：`lib/event-trigger.js`
  与 `test/event-trigger-wiring.test.mjs` 早已存在，但 `lib/index.js` 从未调用
  `createEventTriggerBridge` ⇒ 五条接线用例稳定红，`svc.eventTrigger` 恒为 undefined。
  现在 `config.eventTrigger.enabled === true` 才挂桥（默认关）；未挂时 `status()` 也带
  `reason`，能回答「为什么没挂」而不只是「没挂」。`ctx.effect` 的 disposer 收回两条订阅
  与挂起的去抖 timer，不留野订阅。
- **`agents-rule-audit`** job（daily 12:00）：AGENTS.md 的「引用是否还成立」体检。
  核 6 类可机器判定的引用（仓库相对路径 / `node bin/x.mjs` 脚本 / 本机绝对路径 /
  `agint.x.*` 服务根 / cron id / 技能目录），另加重复规则。判定逻辑在
  `lib/agents-rule-audit.js`（零依赖、只读），`bin/agents-rule-audit.mjs` 只剩参数解析
  —— **方向不能反**：cron job 不能 spawn 仓库脚本（部署位没有 `bin/`），所以逻辑必须
  住在插件里，CLI 反过来 import 它。
  背景：2026-12-05 拆 LOCAL-STATE 哨兵时，两处悬挂引用（「数量看文末实况块」、
  「版本看 `AGENTS.local.md`」）全靠人肉回读全文才发现 —— 这类失效运行时完全静默。
- **发现项的去向**：block/warn 经 `agint.evolution.addFailure` 落进进化记忆，
  pattern 固定为 `agents-rule-audit:<check>:<target>`（addFailure 按 pattern 去重 ⇒
  同一问题反复检出只涨 occurrences，不会每次新建一行污染能力图谱）。**只报不改文档**：
  自动改守则等于让被约束者改约束。
- 复用已有的 `config.repoRoot`（与 `agents-size-guard` 共用同一个键）⇒ **不新增 config
  键**，也就不给 zod strip 留新的洞。
- **`prop-watch`** job（daily 11:20）：命题自动跟踪重判。委托 `lib/prop-watch.js` 跑决策系统的
  `prop_watch.py`（轮询已登记源 → 发现新公告 → 抽指标 → 写证据 → 算状态评估 → 重判 → 追加判定行）。
  背景：`17` 号 7.6.4 要求「同一命题在证据截止时点变化后必须重算，并追加新日志行」，系统里原先
  没有入口在执行它 —— 活命题的输出停在入库那一刻，而世界里还在继续走。
- **services 白名单 +1 键**：`agint.propWatch`（config 而非 ctx.get：被跑的脚本与工作目录是机器私有
  绝对路径，与 `agint.repoRoot` / `agint.agentsSizeGuard` 同一处理方式）。
- **config schema +`propWatch`**：`{root, script, python[], timeoutMs}`。⛔ 必须显式声明 ——
  zod 默认 strip 未声明键，漏声明则 patch.yml 里写了 config 也不生效（与 `agentsSizeGuard` 同洞）。
- **观测出口**：job 发 `agint.propWatch.ran` 事件（`{topic, version, source, payload}`），
  载荷含 `propsScanned / propsUpdated / newItems / newEvidence / judgmentsAppended`。
  `return` 只把 lastResult 写成字符串 `'ok'`，不存结果内容 ⇒ 外部看不到「这轮跑出了什么」。

### 失败语义
- 未配置 `config.propWatch` → **抛错**（不 soft-skip）：静默 skip 会让这个 job 看起来在跑、
  实际一次都没跑过（K134：能力不可用与实现有 bug 要能分开）。
- 脚本超时 / 非零退出码 / 输出不是合法 JSON → 一律抛错，错误信息带退出码与 stderr 尾部（截断 1500 字符）。

### Tests
- `test/prop-watch.test.mjs` 8/8；schedule-layout 全约束绿（11:20 与相邻 job ≥15min，无同分钟冲突）；
  services-map R1 绿（jobs.js 引用的服务键都在 index.js 快照表里）；smoke 绿（29 个默认 job）。

### 观测出口
- **`input-gateway-watchdog` 的结论改为发事件**（topic `agint.inputGateway.stale`，
  `severity: critical | warning`，载荷带 `criticals / warnings / summary`）。
  原实现只 `console.warn` + `throw` —— 告警止步于宿主 stdout，面板与外部都读不到（K113）。
  实证代价：2026-11-07 起五条采集线陆续饿死，watchdog 每天 06:00 照常跑、照常喊，
  **23 天无人察觉**。有结论就必须发事件。
  发事件是 best-effort，失败不改变原 `throw` 的 failed 语义。

### Fixed
- **`evolution-reconcile` 双介质读取**（提案 b8f5123c）：event bus 切到 per-record 布局后，
  判据只读冻结的单文件 ⇒ 新数据一条都看不见。`test/evolution-reconcile-per-record.test.mjs`
  先写了 5 条断言、实现没跟，稳定红。现在新增 `readPerRecordCommitted` /
  `mergeCommitted`：读 `agint_event_bus/events/*.json`，与 legacy 合并**去重（legacy 优先）**。
  匿名事件（无 proposalId）不去重 —— 没有 id 就没有「同一条」的依据。
  `counts` 新增 `eventBusCommittedLegacy / PerRecord / PerRecordFiles / DuplicatesMerged /
  MalformedRecords`，`sources` 新增 `eventBusLayout / eventBusPerRecordPresent`。
  unavailable 判据同步扩到三个源；解析失败单独计数进 `notes`，不冒充「零差异通过」。
- **`storage-guard` 块占用口径**（提案 d6994da2）：per-record 布局一条事件一个文件，
  200 字节的记录在盘上占满 4KB。按逻辑字节求和会系统性少报 5–20 倍 ⇒ 「只长了 3MB」
  和「盘快满了」可以同时为真。现在导出 `BLOCK_SIZE` / `MEASUREMENT_VERSION`，
  `scanPerRecordDir` 增 `allocatedBytes`，`scanStorage` 增 `allocatedBytes / legacy /
  legacyBytes`，指标增 `.allocatedBytes` / `.blockAmplification` / `storage.legacy.bytes.*`。
  **同名非空 per-record 目录存在时，同名 `*.json` 单文件归入 legacy**，不再冒充运行态
  （否则同一批数据算两次、行数翻倍）。快照带 `measurementVersion`；口径不一致时
  delta 的 `meta.accountingNote` 标注「口径切换」，不静默给出可被误读的增长数。

## [0.5.1] — outcome-measure 摘要带知识桶计数（2026-11-19 · 测量可信度 B 包）

### Changed
- `outcome-measure` 的 job summary 追加 `bucketsWritten` / `bucketSampleTotal`
  （来自 driver `measureOutcomes` 返回的 `buckets` 段）。服务未接线时取 0，不新增失败面。

## [0.5.0] — abtest-observe job：A/B 实验观察打分（2026-11-18 · 方案 v2.1）

### Added
- **`abtest-observe`** job（daily 06:30，LLM 密集型登记 HEAVY）：委托 agint-abtest/lib/observe.js 跑候选对→语料→执行+打分→配对 report。服务缺席 / repoRoot 未配 / 无候选对 → soft-skip，不做定时空洞实验。
- **services 白名单 +6 键**：agint.abtest / agint.population.stats（⛔ 子键非伞键——伞键取用会激活 check-wiring A2 对 population 9 个模型平面方法的死方法检查）/ agint.eventBus.publish / host.agents / host.subagents / host.agentDefaultModel。

### Tests
- abtest-observe 5/5；schedule-layout 全约束绿（06:30 与 HEAVY 邻 job ≥30min）。

## [0.4.0] — 失效拆两个维度：过期未跑 / 久未活动（2026-11-08 · 提案 cdf41d63）

**背景**：`health()` 只有一个失效口径（过期未跑）。`agint-metrics` 据此产出的
`cron.staleJobs` 在 series 里同一分钟出现过 7 和 3 两个值 —— 阈值是悬崖，delta
失去意义，运维也分不清「该跑没跑」和「早就不跑了」。

**改动**：

1. 新增 `lib/staleness.js`（纯函数、零 IO、零依赖）：`classifyInactivity()` 判久未活动，
   判据常量 `INACTIVE_PERIOD_FACTOR = 2`（距上次运行 > 2 × 调度周期）。
2. `health()` 输出加两个通道：`staleOverdue`（= 原 `issues`，**同源同数组**）与
   `staleInactive`。`issues` 保留为历史别名，语义与取值均未变。
3. 每个 job 的 status 加 `staleOverdue` / `staleInactive` / `inactiveMs` / `periodMs`。
4. `cron_health` 工具面渲染久未活动条目（接了不消费 = 新的观测侧假绿）。

**口径要点（别想当然）**：

- 对**跑过**的 job，久未活动 ⇒ 必然也已过期（idle > 2P ⇒ > 1.5P），是过期维度的子集：
  只标注严重程度，不新增计数。
- 真正新增的信号是**从未运行**的 job：过期通道对它们用固定 7 天窗口兜底，久未活动用
  真实周期 ⇒「每日任务从没跑过」从此可见。
- `healthy` 仍只看过期维度（沿用 2026-10-07「只报不拦」口径），未改判定。

**验证**：`test/smoke.mjs` 新增 4 组两维度判据（含从未运行的 job 与倍数常量）；
`test/run-state-accounting.test.mjs` 新增 5 条（两通道同源、never-run 归类、周期逐 job
暴露、刚跑过不报、工具面消费）。agint-cron 测试 226/226 通过。

**破坏性**：`health()` 输出**新增**字段，向后兼容；`issues` 与 `healthy` 判定未动。

## [0.3.1] — 门禁 skipped 必须留痕（2026-11-07）

**背景**：0.3.0 的写盘条件是 `level !== 'ok' || hostDropRisk || memoryIndexFail || wikiIndexDrift`。
两道门禁任一为 `skipped`（`agint.repoRoot` 未配、或 `agint.wiki` 没暴露 `root`）时
**不写任何报告** —— 而 `skipped` 的语义正是「一次都没核过」。
于是报告目录里空空如也，看起来像「在跑且没问题」。这是 K134 明令禁止的静默降级。

**修复**：`skipped` 现在也触发写盘，报告里写明「未执行：<reason>」。
`disabled`（用户主动关掉）**不**因此写盘 —— 停用不该产生每日噪音。

**判据**：`wroteReport` 由「有没有未核过的门禁」决定，不再由「有没有判红」决定。

**验证**：`test/agents-size-guard.test.mjs` 31/31（原 29）。
新增负控制：`memoryIndex` 与 `wikiIndex` 同时 `disabled` 时 `wroteReport` 仍为 `false`。

**发现路径**：用加载位字节做端到端（真 `agint-wiki` 插件 → 真服务对象 → 真 job action），
负控制「服务对象去掉 root」暴露出「记 skipped 但不写盘」。

## [0.3.0] — agents-size-guard 兼作两道索引门禁（2026-11-07）

**背景**：AGINT 有两处「索引容易腐坏但没人每天核」的地方 —— 顶层注入的 `MEMORY.md`
（历史四次超限被截断）和 `agint-wiki` 的表示层（生成页可能落后于源文档）。
两者都不值得新开排期位，所以都挂到已有的 `agents-size-guard`（daily 06:45）上，
**不新增 cron job、不占 schedule 槽**。

### 新增

- `runMemoryIndexGate({script, repo, memoryDir})`：直接调 `bin/check-memory.mjs --enforce --json`。
  有 FAIL 判 `fail`；脚本崩或输出不是 JSON **一律抛错，绝不当绿**。
- `runWikiIndexGate({script, root, maxRatio})`：直接调 `bin/wiki-build.mjs --check --json`。
  ⚠️ 退出码必须分清：**0 = 最新，1 = 漂移（正常业务结果），2 = 硬失败**。
  把 1 当崩溃处理，门禁就会每天报一次假警；把 2 当漂移处理，等于把判据失效说成「该重建了」。
  本实现按 `drift` 字段判，不从退出码反推。
- 配置均带 `enabled: false` kill-switch（K51：出厂即开，能关）。

### 接线（jobs.js）

- `memoryIndex.script` 由 `agint.repoRoot` 推 `bin/check-memory.mjs`；未配 repoRoot 记 `skipped` 并写进报告。
- `wikiIndex.root` **取运行中 `agint.wiki` 服务暴露的 `root`**，不在配置里复制
  `cordis.patch.yml` 那串 `!!js` 回退链 —— 复制出来就是第二种口径，改了 wiki 根之后
  门禁会静默核到另一个目录（K133）。
- 两个门禁任一「有事要说」都写报告，避免每天丢一份无信息量的文件。

### 配置

```yaml
agentsSizeGuard:
  memoryIndex: { enabled: true }                 # 默认开
  wikiIndex:   { enabled: true, maxRatio: 1.0 }  # 默认开；root 自动取
```

⚠️ zod 默认剥离未声明键：`wikiIndex` 三个字段都必须在 schema 里显式声明，
少一个就静默失效，门禁看起来在跑其实一次没核过（K134）。

### 测试

`test/agents-size-guard.test.mjs` 23 → 29 条。新增 6 条覆盖：无漂移判 ok、漂移（exit 1）
判 stale **不抛错**、exit 2 抛错、输出非 JSON 抛错、缺 root/script 抛错、漂移也写报告且摘要带
`wikiIndexLevel`、kill-switch 与缺 root 的降级理由。

## [0.2.16] — 修 input-gateway-watchdog 判据：即投通道误判为「采集器失明」（2026-10-09）

### 问题（门禁在校验，但校验的是错的东西）
0.2.15 上线后 `cron_run_now` 实跑立刻报 `WARN adversarial 空转`。查生产数据：
`fetchCount=5, signalsEmitted=0, signalsFiltered=0`。

**这是误报。** `agint-input-gateway/lib/channels/adversarial.js:200` 明写它的
`fetch()` 是「空 drain（心跳保留）」，信号走事件到达时的 `ingestImmediate`
（v0.1.4 起不再入队）。所以 `signalsEmitted` 恒为 0 是**设计如此**，不是失明。

真实的 channel health：`status:ok`、`mode:immediate-emit`、`detectors` 3 个全
`active`、`ingestFailed:0` —— 订阅完全健康。0 摄入的真因是 `eventBus` 上
`diagnosis.completed` 主题 0 条事件（上游未 publish，符合 AGENTS.md 记的
「event bus 仍是 T1 影子期 publish-only，主路径直连」）。

### 根因
本 job 初版把「fetch 产出型通道」的空转判据（`signalsEmitted=0 && signalsFiltered=0`）
套到了「即投型通道」上。即投通道的产出在 `health().ingestedSignals`，counters 对它无意义。

**这类错误比没有门禁更坏**：它让人以为「这件事已经有人在管」，
而实际输出的是一条指向假因的告警。

### 改动
判据先读 `health()` 再走 counters，两种产信号方式分开判：

| 通道类型 | 判据来源 |
|---|---|
| `health.mode === 'immediate-emit'` | `health.ingestedSignals` / `ingestFailed` / `status` / `detectors` |
| 其余（fetch 产出型） | `counters.*` |

新增两条判据：
- **CRITICAL** 即投通道 `status === 'degraded'` 或 `initError` 非空 ⇒ 订阅未建立
- **WARN** `ingestFailed > 0` ⇒ 订阅在但即投失败

即投通道订阅正常但 `ingestedSignals === 0` 时，告警文案指向真因
（「查上游是否真的 publish 了订阅主题」），不再指向假因（「采集器失明」）。

### 测试
15 → 18 条。新增【核心回归】：即投通道 counters 产出为 0 时，判据**不得**走
fetch 空转分支。修测试时另发现阈值笔误（周频 7d 阈值是 426h 不是 186h ——
7 天 = 168 小时），已一并订正。

## [0.2.15] — 新增 job input-gateway-watchdog：补输入网关采集活性的监控盲区（2026-10-09）

### 问题
`agint-input-gateway` 的四条采集线走**插件自带调度器**（`lib/gateway.js:101`
`startScheduler` 的 `setInterval`），**不经过 agint-cron** —— 所以 `cron_list` 里
根本看不到它们，也没有任何 job 在巡检它们的活性。

2026-10-09 实测：`input_gateway_status` 显示 4 个 Channel 里 3 个 `lastFetch=never`、
4 个 `signalsEmitted` 全为 0，而**没有任何监控会报警**。外部输入整条链路静默空转
了一周，无人知晓。这与 `agint-dream` 2026-09 的静默失效是同一类问题
（宿主把会话日志从 v3 改成 v4，`dream_status` 仍报 `validation=OK`，失效 7 天）。

### 改动
- `lib/index.js`：`services` 白名单新增 `'agint.inputGateway'`。
  ⛔ `services` 是硬编码白名单而非 `ctx` 全量透传；漏这行 job 不会报错、只会每天
  报 `skipped`（同 `ledger-anchor` 漏 `'agint.evolution'` 的历史坑，2026-10-03 踩过）。
- `lib/jobs.js`：新增 `input-gateway-watchdog`，daily 06:00（在 C4 03:30 采集之后）。

### 判据
| 级别 | 触发条件 |
|---|---|
| **CRITICAL（抛错）** | 探针失明：`getStatus()` 返回 0 个通道 |
| **CRITICAL（抛错）** | 静默失效：超过 2.5 × 设计周期 + 6h 宽限未采集 |
| **CRITICAL（抛错）** | 报错累计 ≥ 3 次 |
| WARN（只记不抛） | 已启用但 `fetchCount=0`（从未采集） |
| WARN（只记不抛） | 采集 N 次但 `signalsEmitted` 与 `signalsFiltered` 均为 0（空转） |

周期表源 `agint-input-gateway/lib/schema.js` 的 C2-C5_CRON：adversarial 日频，
其余三条周频。

### 设计要点
- **看门狗自己不能是 silent-zero**：`getStatus()` 返回空数组时判 CRITICAL，
  绝不按「0 问题 = 健康」处理。2026-09-29 input-gateway 5 个检测器 4 个恒返回 0
  却报 `ok=true`，正是这个坑。
- **WARN 只记不抛**（沿用 `diagnosis-watchdog` 2026-10-05 口径）：纯观测任务的提示
  不该被调度层记成 `failed`，否则真正的 CRITICAL 会被淹没。
- **格式回归防护**：`lastFetchAt` 在 schema 里是 `z.string().nullable()` 而非 epoch
  数字（`agint-input-gateway/lib/storage.js:44`）。用 `Number()` 解析会得到 `NaN`，
  静默失效判据永不触发而表现仍是「一切正常」—— 测试已钉死该形态。

### 测试
`test/input-gateway-watchdog.test.mjs`，15 条：探针失明、正负样本、阈值边界、
周期差异、disabled 豁免、WARN/CRITICAL 共存、ISO 字符串回归、接线白名单。

## [0.2.14] — health() 增 failures 通道：报上轮失败，但不改 healthy（2026-10-07，老板拍板口径）

### 问题
0.2.13 修好了落盘记账，但 `cron_health` 仍报 healthy。根因在读侧另一半：
`health()`（`lib/index.js`）只查 stale / overdue，**不读 `job.lastError`** ——
"job 跑失败了"这件事在健康视图里根本不存在。
`healthy = issues.length === 0`，而 `issues` 只装逾期，两者不是一回事。

### 口径（老板 2026-10-07 拍板：只报不拦）
三个可能的做法，选了影响面最小的一个：

| 方案 | 效果 | 代价 |
|---|---|---|
| 失败进 `issues` | 有失败 ⇒ `healthy=false` | 连锁 agint-metrics / agint-evolve / agint-curator 三处消费方 |
| **新开 `failures` 数组** | **失败照报，`healthy` 语义一字未改** | **仅 `cron_health` 工具面多一行** |
| 失败只进日志 | 改动最小 | 工具面看不见，等于没修 |

**为什么不能塞进 `issues`**：`healthy = issues.length === 0` 是既有契约，塞进去就等于
把"失败"改写成"不健康"，超出老板授权范围。

### 改动
1. `health()` 返回值加 `failures`（`{id, reason, lastRunAt}[]`），`issues` 语义保持原样。
2. 每个 job 的 `status` 元素加 `lastError` 字段 —— 工具面不必反查 `failures`。
3. `lib/tools.js` 的 `cron_health` render 消费 `failures`，措辞把两件事分开：
   `cron_health: healthy，1 个 job 上轮失败` + `  x <id>: <原因>（<时间>）`。
   不并进 healthy 的措辞——并排出现时读的人必须一眼看出 healthy 说的是**调度时效**，不是成败。

### 测试
`test/run-state-accounting.test.mjs` 增 7 条（共 13 条）。`health()` 同样是源码提取 +
`new Function` 真跑，`nextFire` 做成可注入桩，能精确构造"逾期 / 不逾期"。

**两次红绿自证**：
1. 删掉 `failures.push` 块 → 2 条红（13 tests / 11 pass / 2 fail）
2. 把 `const failures = issues`（模拟"塞进 issues 改写 healthy"）→ 3 条红（13 / 10 / 3）
3. 恢复 → 13/13 绿

第 2 次自证是专门加的：它证明测试真能拦住"越过只报不拦口径"的实现，
而不是只测了个恰好为真的分支。

**插件全量** `node --test` 164/164 绿（原 157 + 新增 7）。
`plugin-check` agint-cron **0 fail / 2 warn**（与本改动前完全一致，warn 指向
`lib/jobs.js` 与 `lib/spec-index-audit.js`，未触碰）。
另：`health().failures` **未**出现在 plugin-check 维度 11 observability-reachability
的高危字段清单里 —— 这是 lint 对"render 确实消费了它"的独立确认。

## [0.2.13] — 修假绿记账：job 失败不再落成 lastResult='ok'（2026-10-07，生产存储实证）

### 问题
`cron_health` 报 healthy，而生产存储 `agint_cron` → `cron_state['skill-autocreate-aggregate']`
同一条记录里写着：
```
lastResult = "ok"
lastError  = "EPERM: operation not permitted, rename '...agint_skill_autocreate.json'"
```
一轮真实写盘失败被记成成功。三处叠加：
1. **根因** `runOne` 的 catch 分支只写 `job.lastError`，不清上一次成功留下的 `job.lastResult`。
   于是内存里两者并存。
2. **落盘** `persistJobState` 无条件 `lastResult: job.lastResult ? 'ok' : null`，
   把并存的脏形状原样写成 `ok` + 错误。
3. **读侧** `list()` 的 `lastOk` 先判 `lastResult`（`j.lastResult ? true : ...`），
   残留的成功值盖住错误 ⇒ `cron_health` 一并报绿。

### 修法（四处，全部在 `lib/index.js`）
1. `runOne` catch 分支补 `job.lastResult = null` —— 失败即清。
2. `persistJobState` 改为 `lastError ? 'error' : (lastResult ? 'ok' : null)`，
   且失败轮 `lastResultSummary` 一并置 null（不留上一轮摘要）。`'error'` 是新值域，
   schema 是 `z.string().nullable()`，旧记录仍解析得过。
3. `list()` 的 `lastOk` 改成错误优先：`j.lastError ? false : (j.lastResult ? true : null)`。
4. **hydrate 治存量**：`rec.lastError` 存在时不再恢复 `lastResult`。不修这条，
   存量脏记录在重启后原样搬进内存，下一轮 `list()` 继续报假绿。

### 测试
新增 `test/run-state-accounting.test.mjs`（6 条）。用源码提取 + `new Function`
把 `runOne` / `persistJobState` 构造出来**真跑**，断言落盘结果而不是断言源码文本 ——
本 bug 正是"文本看着对、跑起来错"。

**红绿自证**：删掉第 1 条的 `job.lastResult = null;` 后，
「负例：action 抛错后 lastResult 不得残留上一轮的成功值」变红（6 tests / 5 pass / 1 fail）；
恢复后 6/6 绿。插件全量 `node --test` 157/157 绿。

## [0.2.11] — 修接线缺失：services 快照表补 `agint.evolution`（2026-10-04，手工 runNow 实跑钉出）

### 问题
`ledger-anchor` 每次实跑必报 `agint.evolution.ledger.anchor not available`（部署前后同错）。
根因不在 evolution-memory（其 `ledger.anchor` 接线一直在），而在本插件：`lib/index.js`
的 services 快照表没有 `'agint.evolution'` 键 ⇒ `jobs.js:80` 的 `services['agint.evolution']`
恒 undefined。同理受伤的还有 `prompt-static-check`（`evo` 恒 undefined，失败上报走空）。
既有单测把 services **直传给 action**，绕过快照表，所以从未测出这个洞。

### 修法
快照表补一行懒解析 `'agint.evolution': ctx.get('agint.evolution')`。
新增回归测试 `test/services-map.test.mjs`：静态比对 jobs.js 引用的全部
`services['<key>']` ⊆ 快照表键。已知豁免 `agint.manifestsRoots`（全仓无人 provide，
`??` 兜底成空数组 ⇒ prompt-static-check 恒扫 0 根）——另案处理，本测试留了案底。

## [0.2.10] — 修观测缺口：outcome-measure 补约定式 summary 通道（2026-10-03，重启实跑发现）

### 问题

首次真跑（本次部署后的重启补跑）落在 `cron_state` 的 `lastResultSummary` 只有
`{"scanned":6,"counts":{}}`。原因在 `summarizeResult`（`lib/index.js:278-318`）的自动搬运
**只认 `report.scanned` 与 `report.counts`** —— 我 return 的 `measurable` / `attempted` /
`deferred` / `auditChecked` 全部丢失。后果不是难看，是**读数失真**：`counts:{}` 在报告里
分不清"扫过 6 条、0 条可测"与"根本没跑"。这正是本项目反复踩的静默失败形状。

### 改

`outcome-measure` 的返回值补 `summary`（约定式通道，`summarizeResult` 原样搬进
`lastResultSummary`），六个数一次带全：`scanned / measurable / attempted / deferred / counts /
auditChecked / auditStatus`。`report` 保留不动（自动搬运与其它消费方仍按原形状读）。

### 测试

- 新增一条：断 `summary` 六个字段齐 + 可 JSON 序列化（含循环引用时 cron 会换成 `[unserializable]`）。
- `test/outcome-measure.test.mjs` 9 条全绿。

## [0.2.9] — outcome-measure 增加第二类出声条件（归档校验，2026-10-03）



### 改

`outcome-measure` 的 `throw` 判据从一类扩到两类（driver 0.2.16 起 `measureOutcomes()` 返回值带 `audit` 块）：

1. 复原护栏未核过（`needsAttention`）—— 临时换文件没干净收尾，源码树可能仍处基线态。
2. **归档校验发现异常** —— `audit.tampered`（锁重算对不上）或 `audit.orphanPredictions`
   （链上写着 `predictedDelta` 而 `contract_locks` 的行没了 = 删证据）。
   判据依据：`contract_locks` 既不可覆盖也不可删除，缺一行就有一段历史失去外部见证（设计 §2.4.2）。

### 未改（如实记录）

- `audit.ok:false`（服务不可用 / 扫描抛错）**不抛错**，只在 `report.auditChecked=0` 里如实带出。
  理由：插件未重启时每条都会 unavailable，抛错只会变成每周一次的常驻噪声；
  "查不了"与"查出来没问题"靠 `auditChecked` 区分，不靠红色区分。

### 测试

- `test/outcome-measure.test.mjs` 增至 8 条：篡改点名 Contract 且带"不计入任何统计"、删锁行单独一类、unavailable 不抛错但 `auditChecked=0`。

## [0.2.8] — 新增 outcome-measure job（Phase 1.1 支点 1b，2026-10-03）

### 新增

- **job `outcome-measure`**（Tue 10:15，`15 10 * * 2`）：每周唤 `agint-evolution-driver.measureOutcomes()`
  给上一期 evolution-cycle 锁掉的预测补上实测 `actualDelta`（双态跑改动面测试子集），落 `prediction_outcomes`。
  - **时机**：evolution-cycle(Tue 07:00) 与 evolution-reconcile(Tue 08:00) 之后，链上条目与对账都已就位；
    与 09:30 `baseline-regression-suite` 留 45 分钟（原则②）。
    ⛔ 不可取 10:00 / 10:30 —— 每月 1 日恰逢周二时那是 `oracle-monthly` / `spec-index-refresh` 的固定位。
  - **判据不在本插件**：全在 driver 的 `lib/outcome-measurer.js`（部署包无 `bin/`，经验教训 §3.13）。
    本 job 只做三件事：服务没挂 ⇒ soft-skip；正常 ⇒ 计数进 `report`；
    **复原护栏未核过 ⇒ 抛错出声**（那意味着临时换文件没干净收尾，仓库可能仍处基线态）。
  - **成本**：一次测量 = 2× 子集耗时；子集实测插件级 <5 秒，一轮上限 5 条 ⇒ 排得进周窗口。
  - ⚠️ 不进 HEAVY 集合：本 job 零 LLM 调用（只 spawn `node --test`），原则②b 的 30 分钟是给 LLM 任务留的。

### 测试

- `test/outcome-measure.test.mjs`（5）：注册与排期、soft-skip、report 字段、护栏未核必抛、`ok:false` 记 skipped。
- `test/schedule-layout.test.mjs` 仍绿（24 个 job 无同分钟撞车、相邻 ≥15 分钟）。

## [0.2.7] — 新增 evolution-reconcile job（Phase -1.1 收口，2026-10-03）



### 新增

- **job `evolution-reconcile`**（Tue 08:00，排在 evolution-cycle Tue 07:00 之后 1h）：
  每期闭环后按 `event_bus → population → 磁盘 preimage → mutator_stats` 优先级链交叉对账。
  - **动机**：`mutator_stats.commits` 恒为空表，只按它读会把"跑成了"读成"没跑过"（Phase -1.1 要治的病）。
  - **⛔ 只读出声不写盘**：有报告性差异（R1 事件与种群失同步 / R2 committed 磁盘缺 preimage=不可回滚红线）
    时抛错进 cron 健康记录；修复由人做。`ok` 时把 `report.counts` 写进摘要。
  - 排期经 `test/schedule-layout.test.mjs` 门禁（≥15min 间隔，`*/30` watchdog 除外）。
- `lib/evolution-reconcile-core.js`：判据单一源。`reconcileEvolutionStats({storageDir, repoRoot})`
  纯函数，三种结局 `ok` / `diff` / `unavailable` 可区分 —— **存储读不到 = unavailable，绝不冒充零差异通过**。
  repoRoot 未知只降级为跳过 preimage 第 4 源，3 个存储源照常对账。
- `lib/evolution-reconcile-audit.js`：cron job 决策封装，静态 import core（随 bundle 部署，**宿主可跑**）。
- `bin/reconcile-evolution-stats.mjs` 改薄 CLI：反向 import core（判据不分叉；dev-only，不部署）。

### 变更 / 依赖

- 与 `spec-index-refresh` 的差别：那个 job 判据在 `bin/`，常驻宿主无 `bin/` ⇒ 通常 soft-skip；
  本 job 判据**下沉进插件 lib**，故 3 存储源在宿主真跑。preimage 第 4 源需 `config.repoRoot`（可选）。

## [0.2.6] — 新增 spec-index-refresh job（Phase-3 轨道 C，2026-10-03）

### 新增

- **第 21 个 job `spec-index-refresh`**（每月 1 日 10:30）：只读审计
  `docs/specs/INDEX.json` 与磁盘规范文件是否漂移。
  - **动机**：`build-spec-index.mjs --check` 能查出漂移，但没人会想起来跑。
    这是 §0.1 反复出事的那类**静默漂移** —— 索引与代码脱节而不报错。
  - **⛔ 只读**：审计不写盘。索引是**仓库资产**，由开发机上的生成器产出、
    随 code review 走；宿主进程单方面改它等于绕过 review。
  - 判据**复用** `bin/build-spec-index.mjs` 的导出函数，不自造第二份
    （两份校验器必然分叉，且分叉方向恰好是「--check 查得出、巡检查不出」）。
- `lib/spec-index-audit.js`：`auditSpecIndex({ repoRoot })`。三种结果
  `ok` / `drift` / `skipped` 必须可区分 —— **判据不可用绝不报 ok**（那是假防线）。
- 配置项 `repoRoot`（`z.string().min(1).nullish()`，默认 null），
  经 `services()` 的 `agint.repoRoot` 传给 job。
  - ⛔ **默认 null，不猜目录**：宿主上可能有多份 AGINT 检出，猜错会去审计
    另一份仓库并报出一堆并不存在的漂移 —— **假警报比不报警更坏**。
- `services()` 映射加 `agint.repoRoot`，并在 `docs/wiring-exemptions.json`
  的 `nonServiceNames` 登记（它是配置键不是宿主服务，查 F 会判成命名空间错配）。

### 排期理由

⛔ **设计稿建议的「1 日 09:30」不可用**：09:30 已被 4 个周任务占满
（wiki-lint / baseline-regression-suite / curriculum-weekly / skill-graph-weekly），
而 `dom=1` 每月落任意星期几 ⇒ 每月必撞一次。`schedule-layout.test.mjs` 会拦下它。

改用 10:30：全窗口唯一空闲的半点（10:00 是 oracle-monthly），距其 30 分钟，
且不占周一上午链路。原则①/② 由排期门禁强制，8/8 PASS。

### 顺带修掉的真缺陷（比新功能更值钱）

**`validateIndex` 名不副实** —— 它的名字听起来像「全部校验」，实际**不含
schemaHash 漂移检查**：那段判据原先只写在 `main()` 的 `--check` 分支里。
本 job 按名字复用它 ⇒ **最常见的那种漂移永远查不出，一路绿灯** ⇒ 一道假防线。

修法：漂移判据抽成导出的 `validateSchemaHashDrift()`，`--check` 分支与
`auditSpecIndex` 共用同一份（`validateIndex` + `validateSchemaHashDrift` + `computeIndex`）。
回归钉在 `test/spec-index-refresh.test.mjs`：导出面缩回去就红。

**一般教训**：**函数名承诺的覆盖面必须等于实际覆盖面**，否则复用即埋雷 ——
尤其当它是「唯一权威判据」时，下游会理所当然地以为它查全了。

## [0.2.5] — 新增 memory-provider-health job（P1-1 阶段 3，2026-10-01）

### 新增

- **第 20 个 job `memory-provider-health`**（daily 08:30）：巡检已注册记忆
  provider，结果落 `agint_memory_provider` 域的 `health_checks` 表。
  - 与阶段 2 的「运行时降级」互补：降级是**调用失败时**的实时护栏，
    本 job 是**没人调用时**也能发现 provider 悄悄不可用。
  - **只告警不处置**：连续未通过达阈值只发 `memory.provider-unhealthy` 事件 +
    一条 audit_log，切不切 provider 由人工决定（§9.3 自我评估禁止）。
  - 轻量（配置/凭证级校验；provider 实现了 `healthCheck()` 才做真实探活），
    不进 HEAVY 集合。
- `services()` 映射加 `agint.memoryProvider`（懒解析；未挂载 → job soft-skip）。

### 排期理由

08:30 是 08:00（oracle-weekly，周一）与 09:00（oracle-daily）之间唯一的空档 ——
两条排期原则（任意两 job 不同分钟、相邻 ≥15 分钟）由 `schedule-layout.test.mjs`
强制，8/8 PASS。

## [0.2.4] — 约定式 summary 通道：让 job 的运行结果以值落盘（2026-09-29）

### 问题

`summarizeResult` 只在没摘到任何东西时写 `Object.keys(result)`，其余情况只抄
`report.scanned` / `report.counts` / `actions`。于是 job 返回值里**其余字段的值全部丢失**。

真实后果（2026-09-29 实测）：`evolution-cycle` 的 commit 阶段 `policyDecision` 在进程退出后
无从查证 —— 它只出现在 driver 发的事件里而事件未落盘，cron 这边又只写 keys。
更糟的是顶层那个 `policyDecision` 是**提案阶段**的 `variant.policy_decision`，
如果有人图省事抄它，会得到一个**看起来对、其实是另一个阶段**的答案。

### 变更

`summarizeResult` 增加一条约定式摘要通道：job 自己放 `result.summary`（普通对象），
cron 把它搬进 `lastResultSummary.result`。

刻意保持本函数原有的 **`nothing is inferred` 判据**（见函数头注释）：

- **不猜**任何 job 特有字段。cron 只搬「显式约定」的结构 —— 要摘要就自己放。
- 数组 / 字符串 / null 一律不当摘要（`!Array.isArray` + `typeof === 'object'`）。
- summary 单独试一次可序列化性再放。job 若传了循环引用，**不能连带**把已经摘好的
  `scanned` / `counts` / `actions` 一起拖成 `null`（落 `[unserializable]`）。
- 超出 `SUMMARY_MAX_BYTES`（2000）时整体标记 `truncated`，不截半个 JSON。

### 兼容性

没放 `summary` 的 job 行为逐字节不变（仍退化成 `keys`）。现有 19 个 job 全部不受影响。

### 测试

新增 `test/summary-channel.test.mjs`（6 例）：值被搬走、无 summary 时行为不变、
与 report/actions 共存、循环引用不连累已摘好的字段、数组/字符串不被当摘要、超限标 truncated。
自证：把通道判据改成 `false && ...` 后 4/6 变红，恢复后 6/6。

## [0.2.3] — 排期重排 + 排期布局门禁（2026-09-28）

提案 `e6cbe895`：「错开 cron 排期：解 2 组同分钟撞车 + 周度 8 任务去周日单点」。
落地时对原提案做了修正（见下方 Fixed），理由全部写进 `lib/jobs.js` 的时机注释。

### Changed — 排期（19 个 job，改 11 个）

**每日尾段错开（解同分钟撞车）**

| job | 原 | 新 | 理由 |
|---|---|---|---|
| `skill-autocreate-aggregate` | `45 4 * * *` | `15 5 * * *` | 与 `prompt-static-check`(04:45) 撞车；本 job LLM 密集 |
| `skill-autocreate-release` | `15 5 * * *` | `45 5 * * *` | 让位；仍保持「聚合 → 发布 → 观察」30 分钟梯度 |
| `skill-autocreate-observe` | `30 5 * * *` | `15 6 * * *` | 同上 |

**周任务去周日单点（8 个 → 分散周一/周二/周四/周五）**

| job | 原 | 新 |
|---|---|---|
| `curator-weekly` | `0 2 * * 0` | `0 7 * * 1` |
| `evolve-review` | `45 3 * * 0` | `30 7 * * 1` |
| `oracle-weekly` | `0 21 * * 0` | `0 8 * * 1` |
| `wiki-lint` | `0 3 * * 0` | `30 9 * * 1` |
| `evolution-cycle` | `15 4 * * 0` | `0 7 * * 2` |
| `baseline-regression-suite` | `15 3 * * 0` | `30 9 * * 2` |
| `curriculum-weekly` | `0 5 * * 0` | `30 9 * * 4` |
| `skill-graph-weekly` | `0 7 * * 0` | `30 9 * * 5` |

不变：`memory-decay`（Mon 02:30）、`night-dream` / `metrics-collect` /
`tool-stats-backfill` / `prompt-static-check` / `oracle-daily` / `oracle-monthly`、
`diagnosis-watchdog`（限流待验证，不动）。

收益：同分钟撞车 2 组 → 0；周日 02:00–07:00 任务数 13 → 7。

### Added

- `test/schedule-layout.test.mjs`（8 条断言）：把排期原则编码成可自动验证的规则 ——
  同分钟唯一 / 相邻 ≥15 分钟 / LLM 密集 ≥30 分钟 / **curator-weekly 必须早于
  evolve-review（时刻 + 声明顺序各一条）** / 周任务 dow 取值 ≥3 / watchdog
  表达式不得顺手改。
- `docs/operations/cron-schedule-principles.md`：排期原则全文 + 改排期五步操作法
  + 已知边界（补跑风暴、漏跑、watchdog 限流待验证）。

### Fixed — 对原提案的修正

1. **提案阶段 1 自己引入了 4 组新撞车**：`wiki-lint` / `curriculum-weekly` /
   `skill-graph-weekly` 都取 09:00（撞 `oracle-daily` 的固定位），`evolution-cycle`
   取 `0 4 * * 3`（撞 `metrics-collect` 的固定位）。统一改到 `30 9 * * N` 与
   `0 7 * * 2`。
2. **提案反转了 curator-weekly 与 evolve-review 的顺序**（curator 07:30 晚于
   evolve-review 07:00）。这是硬契约而非习惯（P0-2 §8.1 `run_before_evolve_review`）：
   反了不会报错，只会让周复盘静默读到上周的策展报告。已改回 curator 07:00 →
   evolve-review 07:30，并加测试断言钉死。
3. 提案遗漏的边界：三处副本（仓库 / host bundle / profile 镜像）都要同步；
   **改完必须重启 dsh 才生效**（boot 期插件）；`cordis.patch.yml` 有 4 处提到
   cron 时刻的注释要同步改。
4. **补跑场景下排期时刻保证不了顺序**（提案与我第一版落地都没考虑到）：宿主停机后
   重启，`isDue()` 把错过的 job 一次性全判 due，落在同一 tick 内按**声明顺序**串行
   执行。原声明顺序里 `curator-weekly`(第 12 位) 晚于 `evolve-review`(第 4 位)，
   补跑时周复盘会先跑、静默读到上周策展报告。已把 `curator-weekly` 挪到
   `evolve-review` 之前，并加断言钉死声明顺序。

### Changed — 声明顺序

`defaultJobs` 中 `curator-weekly` 从第 12 位移到第 4 位（紧邻 `evolve-review`
之前）。`skill-autocreate-aggregate → release → observe` 的相对顺序未变。

### Notes

- 提案 P1 的「周日断电 = 整周停摆 7 天」不成立：`isDue()` 是补跑语义，错过的周
  任务会在宿主下次启动后补跑一次（2026-09-28 22:36 重启即观察到 `memory-decay`
  补跑）。真实收益是**补跑不再成坨 + 结果落在老板在线时段**，不是「不再漏跑」。
- 提案 P2 的「三个 last 全是手动触发、无按排程样本」不成立：UTC 时间戳换算 +8
  后，周日（2026-09-27）的 6 个周任务 lastRunAt 精确落在各自排程分钟上。
- 提案 P0 的「同刻起跑争抢推理资源」理由不准确：同一 tick 内 job 是**串行**
  `await` 执行（`tick()`）。真害处是顺序由声明顺序决定、拖尾、以及归因困难。



### Added

- 新增 `lib/host-schedule.js`：桥接宿主 `@deepseek-ai/dsh-schedule`（0.1.7-rc.2，宿主已带）。
  - 全部 job 用宿主 `canonicalizeCronExpression` 校验；catalog 只读镜像（不写宿主存储）；懒加载（首次访问才 import 宿主包）。
  - 宿主缺失时降级 `hostAvailable:false`，既有 cron 行为完全不变。
- **有意不调用宿主 `create()`**：宿主投递语义是"提醒注入 agent session"，与 cron 的 action 直调不同，投递策略留待拍板。
- Service 面新增只读 `agint.cron.hostSchedule`（`{ hostAvailable, jobs, hostPackage }`）。

### Notes

- 对应《三仓库对比分析报告_20260928.md》§7.1 行动 #2；测试 `test/host-schedule.test.mjs`。


## [0.2.1] — Sprint 16 发布层 cron（2026-09-09）

### Added
- 新增 cron job `skill-autocreate-release`（daily 05:15）：调 agint.skillAutocreate.releaseQueue()，三道门自动发布队列检查（人工确认窗内全部被拦，拍板 2 语义）。
- 新增 cron job `skill-autocreate-observe`（daily 05:30）：调 agint.skillAutocreate.observe()，观察期 STABLE / 0 调用自动回滚 / 展期判定。
- 两 job 均在 skill-autocreate-aggregate(04:45) 之后；插件未挂载时 soft-skip。

## [0.2.0] — Sprint 12 B3 baseline-regression 真 cron hook

### Added
- 新增 cron job `baseline-regression-suite`：周节奏 Sun 03:15（夹在 wiki-lint 03:00 与 evolve-review 03:45 之间），调 `agint.evolve.recordBaselineRun({channel:'mount', passRate:1.0, passed:0, total:0, source:'cron:baseline-regression-suite'})`。
- **不动** `metrics-collect` / `evolve-review` / `night-dream` / `quality-eval-weekly` 4 个被 AGENTS.md §边界 锁的 cron（保持时间表与 action 不变）。
- 默认 job 列表：8 个（memory-decay / wiki-lint / metrics-collect / evolve-review / night-dream / tool-stats-backfill / prompt-static-check / baseline-regression-suite）。

### Notes
- 当前以"占位行"语义写 `baseline_history`（passRate=1.0、passed=0、total=0）；真实 passRate 由 Sprint 13 B4 接入回归 runner 注入（design Sprint12 §B3）。
- 完整测试入口：`eval/run-baseline-regression.mjs`（不通过 cron action，直接 import 真 plugin apply + recordBaselineRun）。

## [Unreleased]

### Added
- 新增 cron job `diagnosis-watchdog`（**每 30 分钟**，2026-09-26 诊断报告自激环事故后新增）：
  巡检 `agint_diagnosis` 各表占用率与 `report()` 频率熔断状态。三条判据全为绝对值
  （故**无需持久化历史**）：① 表占用率 ≥80% cap → WARN、≥cap → CRITICAL；
  ② `reportRateGuard.trips > 0`（★ 频率熔断真被咬过的唯一直接证据）→ WARN；
  ③ 近一个窗口内 `recent > max/2` → WARN。异常走 `throw`，使告警同时进
  `console.error` + `cron_state.lastError` + `cron_list` 的 `lastOk=false`（不静默）。
- `index.js` services map 增补 `agint.diagnosis.stats`（与既有条目同款懒解析；未挂载时 job soft-skip）。
- 测试 `test/diagnosis-watchdog.test.mjs`（11 例）：soft-skip / 健康态无告警输出 /
  80% 阈值边界（78% 不报、80% 报）/ 表满 CRITICAL / annotations 同样受检 /
  熔断被咬 / 调用密集 / `recent = max/2` 不算 / stats 缺字段容错。
- README 的 job 表由 8 个补齐至 **15 个**（此前只列了 8 个，与实际注册数不符）。
- 新增 cron job `curriculum-weekly`（P7 自主课程生成器，Sprint 14 Part B）：**Sun 05:00**（老板拍板），排在周日全家桶（curator 02:00 / wiki-lint 03:00 / baseline-regression 03:15 / evolve-review 03:45）之后。流程：`agint.curriculum.probe()` 找待练域（UNCERTAIN / 校准失准 / CAN 超期未复验）→ 逐域 `generate({count:1})`（自带同域 24h 冷却 + 无模板域诚实留白）。挑战生成后**不自动执行**（P7 §4.5），由 agent 用 `curriculum_next` 领取。插件未挂载 / paused 时 soft-skip，不报错。
- `index.js` services map 增补 `agint.curriculum`（与既有 `agint.curator` 同款懒解析）。

### Added（前次）
- 新增 cron job `curator-weekly`（P0-2 技能策展，Sprint 14）：Sun 02:00，调 `agint.curator.run({trigger:'cron:curator-weekly'})`。刻意排在 `evolve-review`（03:45）**之前**，让周复盘能吃到本周策展报告。插件未挂载时 soft-skip，不报错。
  - 时间说明：Sprint14 设计稿 §3.5 写「周日 05:00」与其自述的「在 evolve-review 之前」互相矛盾（05:00 晚于 03:45），按后者 + P0-2 §8.1 默认 `0 2 * * 0` 取 02:00。
- `index.js` services map 增补 `agint.curator`（与既有 `agint.skillAutocreate` 同款懒解析）。
- 默认 job 列表：10 个（新增 `skill-autocreate-aggregate` / `curator-weekly`）。
- 持久化每个 cron job 的 `lastRunAt` / `lastResult` / `lastError` 到独立的 `agint_cron` storage domain（`cron_state` 表）。host 进程重启后 `cron_list` 能恢复真实的 last-run 时间戳，而不是显示 `never`（与 agint-dream 修复 lastSweep 同类问题）。存储域打开失败时降级为内存-only，不阻塞调度。
- `manifest.json`：按 PLUGIN-SPEC 8 维声明 injection（`timer` + `storageDomain`）、provides（`agint.cron`）、storage domain（`agint_cron`）与生命周期。
- `README.md`、`test/smoke.mjs`：补齐插件准入维度 7（docs）与维度 6（tests）。

## [0.1.0]

### Added
- 基于 `cordis-plugin-timer` 的 5 字段 cron 调度 host Service（`agint.cron`），60 秒 tick + per-job mutex 防重叠。
- 默认 job：memory-decay / wiki-lint / metrics-collect / evolve-review / night-dream / tool-stats-backfill / prompt-static-check。
- preset 侧工具：`cron_list` / `cron_run_now` / `cron_health`。
