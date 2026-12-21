# Proposal: A 组三件事 —— 采集供给线补采、运维债清零、差集口径收口

> **状态**：草案（draft） · 类别 `gateway / test-debt / wiring-gate`
> **目标范围**：`plugins/agint-input-gateway/` · `bin/` 门禁与测试 · `plugins/agint-rules|agint-aesthetic-oracle|agint-trajectory` 测试夹具
> **作者**：智进（agint preset 会话） · **日期**：2026-12-21
> **风险等级**：P2（EP-1 改调度启动行为；EP-2/EP-3 只改测试夹具、断言与门禁口径，不改生产业务语义）
> **基线**：仓库 `d58f214` · `@agint/host` **v0.34.3** · **37** 个已挂载插件 · `test/known-red.json` 共 **21** 条（`fix 18 / env 2 / known-red 1`）

---

## 0. 结论先行

本轮只做 A 组三件确定性较高的事，三者无强依赖、可独立交付、独立回滚：

| EP | 交付包 | 类型 | 建议顺序 |
|---|---|---|---|
| EP-1 | 网关启动补采 + 采集失明排查 | 需真机存储配合 | 1（先恢复供给线，给闭环验证 / M1 存活技能输血） |
| EP-2 | 运维债 18 条 `fix` 清零（6 簇） | 纯仓库 | 2，簇内可并行 |
| EP-3 | 仓库↔部署位差集口径收口 | 纯仓库门禁 | 3 |

**明确不做（本轮范围外）**：P8 元进化、多 Agent 编排；预算先验切 `apply`；`eventTrigger` 设默认开；沙箱后端 / GUI / 远程移动 / 插件市场（属 dsh 官方路线，AGINT 只适配）。`known-red.json` 里 `env` 2 条、`known-red` 1 条是环境特有 / 并发抖动，不在本轮清零范围，保留基线。

**基线口径纠正（相对前期口头盘点）**：版本不是 v0.17.0 / v0.34.2，本地为 **v0.34.3**；挂载插件 **37**（`plugins/` 目录 43 项含 `_shared` 与 `agint-quality` 分组壳，42 不是挂载口径）；`fix` 债 **18** 条（不是 20）。

> 运行时指标（闭环通过率、存活技能数、召回行数、通道滞留时长等）在本沙箱无生产存储，本提案不写死数字；相关判据以真机 `$DSH_HOME/storages` 实读为准，回填位见 §6.2。

---

## 1. 背景与取证（2026-12-21 对照最新源码）

### 1.1 网关补采机制现状

- 补跑判定**已存在**：`plugins/agint-input-gateway/lib/gateway.js:211-218` 的 `_tick()` 内 `dueByBackfill`，`planned > last` 即补，首次部署 `last=0` 恒判 due；`_latestCronTime`（`gateway.js:175-197`）注释写明"存在的唯一理由是补跑"。
- 轮询间隔 **60s**：`plugins/agint-input-gateway/lib/schema.js:39` `cronCheckIntervalMs: 60*1000`。
- 真实缺口：`startScheduler`（`gateway.js:98-118`）启动只起 `setInterval`，**不立即跑一轮**，要等首个 60s tick。
- 通道默认开：`storage.js:89,128`，`enabled !== false` 即开（`gateway.js:568`）；采集出错记 `errorCount/lastError/lastFetchAt` 后由 `_debug` 收口（`gateway.js:279-300`）。

⇒ 前期把"重启后 20 分钟零采集"归到"无 boot 补采"与源码不符：tick 内 backfill 已在，60s 内应自愈。若真机仍长时间零采集，根因更可能是通道 `enabled=false`、采集抛错被吞、或上游返空 / 过滤去重全拦，需按形态分别归因。

### 1.2 运维债现状

`test/known-red.json` 立项时 18 条 `fix` 按根因分 6 簇（明细 §4）。**进度**：簇①（`db1c564`）、簇②（`3520b45`）、簇③（`97c0698`）、簇④（`c487d50`）、簇⑤（`814a985`）清零；簇⑥ 1/3（`065d026`，余 #1/#19 待真机）。余 3 条 fix（#1、#19、#7 待拍板）。**EP-3 口径收口已落地**（coverage.excluded + scopeNote，阻断面未改；noLayout 环境待真机复核）。立项时现状：`check-zero-deps.mjs` 有 1 条 violation —— `bin/check-preset-registry.mjs` `import js-yaml`，未进 `docs/zero-deps-allowlist.json`（白名单只有宿主提供的 `yaml`）。

### 1.3 差集门禁现状

- 查 H 已算差集：`repoOnly`（仓库有 / 部署位无，`bin/check-wiring.mjs:891-893`）、`hostOnly`（反向，`check-wiring.mjs:904-906`）。
- 口径盲区：`listPluginFiles`（`check-wiring.mjs:754-778`）只收入口 + `lib/**/*.js`，**测试文件不比对**；查 H 默认只报清单、不进退出码（注释 `check-wiring.mjs:852-853`；退出码条件 `:978` 未含 `!driftOk`）。

---

## 2. 全局约束

- **不发版**：实现完提交并推送，默认不打 tag / 不发 npm；版本号仅在对应插件 `package.json` + `manifest.json` 需要同步时对齐。
- **降级不装绿**：任一数据源缺失 / 读挂，显式标 `unavailable/error`，不拿 0 占位。
- **归属不猜**：归因落到具体通道 / 文件 / 夹具；无法证实的运行时状态标"待真机复核"，不写成既定结论。
- **注释精简**：改动处只留必要的 why 注释，不堆砌历史过程。
- **红线**：不动 dsh 安装目录；不改 FROZEN 的 EventEnvelope / Subscription schema；不改引擎自保护语义；不改判尺常量（判尺滞后时改测试断言，不反向改 lib）。
- **门禁基线**：每个 EP 完成后，`node bin/run-tests.mjs` 对应用例转绿；`node bin/check-wiring.mjs`、`node bin/check-zero-deps.mjs` 不新增红。
- **回滚**：每个 EP 独立提交， revert 单个提交即可回退，不串改。

---

## 3. EP-1 网关启动补采 + 采集失明排查

### 3.1 任务

- [ ] **T1.1 启动即跑一轮**：`startScheduler` 注册完通道后异步触发一次 `_tick()`，不阻塞 dispose 返回；保留现有 60s 轮询。不绕过 `enabled` 判定、配额与去重口径；首轮不并发打上游（复用现有配额 / 去重兜底，必要时降并发）。
- [ ] **T1.2 失明可观测补全**：核对五通道重启后首个 tick 的状态落盘（`enabled` / `lastFetchAt` / `errorCount` / `emitted`）；若采集抛错被 `_debug` 吞掉，补一条 warn 级可见日志（不阻断 fetch，对齐零命中告警的自伤规避原则 `gateway.js:313-317`）。
- [ ] **T1.3 真机排查（不改仓库代码）**：挂 `$DSH_HOME/storages` 读五通道 `channel_state`，分三形态归因：① `enabled=false`；② 采集抛错（`errorCount>0` + `lastError`）；③ 成功但 `emitted=0`（上游返空 / 过滤去重全拦）。

### 3.2 验收判据

- 单测：启动后不等首个 60s interval 即有一次采集判定；首次部署 / 错过窗口仍走 backfill 语义；disabled 通道不被强制采。
- 真机：重启后 1 分钟内五通道 `lastFetchAt` 有更新；`errorCount/emitted` 可读数。
- 回归：`plugins/agint-input-gateway/test/backfill.test.mjs`、`smoke.mjs`、`tools.test.mjs` 全绿。

### 3.3 风险与回滚

- 风险：启动即跑可能在重启瞬间并发打上游。缓解：走现有配额 / 去重，首轮可降并发。
- 回滚：去掉启动触发一行即可；backfill 补跑逻辑本就存在，不受影响。

---

## 4. EP-2 运维债 18 条 `fix` 清零（6 簇）

> 每簇独立成 PR；转绿后从 `test/known-red.json` 移出对应条目并更新 `updatedAt`。

### 簇 ① js-yaml 违规连带（2 条，同根因）

| # | 测试文件 | 根因 |
|---|---|---|
| 10 | `bin/check-zero-deps.test.mjs`（`--json` 可解析且含必需字段） | 受 js-yaml 违规连带；门禁非 0 时 `--json` 断言不成立 |
| 11 | `bin/check-zero-deps.test.mjs`（exit 0 且 stdout 非空） | `check-preset-registry.mjs:25` 用 `js-yaml` 未进白名单，门禁 exit 1 |

- [x] **T2.1 路径二选一（已拍板 A，落地 db1c564）**：
  - **A. 替换为白名单 `yaml` 包**（已采用）：registry 去掉 js-yaml 自定义 SCHEMA，改 `createRequire(kernel 真实路径)` 解析宿主 `yaml`；实测 `!!js` 标量 / 序列元素取回字符串与原 SCHEMA 等价。未用 yaml 包 customTags 注册，与 `check-preset-parity` 保持同口径。
  - **B. 补 `js-yaml` 进白名单**（未采用）。
- [x] 验收：`check-zero-deps.mjs` violation 0；两条断言转绿后移出基线（`db1c564`）。

### 簇 ② 判尺 r4→r5 滞后（2 条）

| # | 测试文件 | 根因 |
|---|---|---|
| 12 | `plugins/agint-aesthetic-oracle/test/capability-vector.test.js` | 实现自 v0.28.0 起 `FORMULA_VERSION=r5`（managed 口径），测试仍钉 `r4` / 旧 `scaleHash` |
| 13 | `plugins/agint-aesthetic-oracle/test/scoring.test.js` | 同上，期望 r4、实际 r5 |

- [x] **T2.2（已落地 3520b45）**：断言期望值改到 r5。`scaleHash=f4f5c879` 经核为当前真实值（阈值/权重/效应量未改），保留；SCALE_SPEC deepEqual 与 lib 现状逐值一致，未反向改判尺。
- [x] 验收：两条转绿；`aesthetic-oracle` 套件 50 过。

### 簇 ③ 规则夹具撞自保护（4 条）

| # | 测试文件 | 根因 |
|---|---|---|
| 14 | `plugins/agint-rules/test/bus-publish.test.mjs`（bus 缺席照常成功） | 复用 deny 级规则删除动作，先撞自保护；需分离夹具 |
| 15 | `plugins/agint-rules/test/bus-publish.test.mjs`（remove 只在真删掉时发布） | 夹具 deny 级 `r-test-1` remove 被拒；v0.29.0 起 deny 规则不可变 |
| 16 | `plugins/agint-rules/test/bus-publish.test.mjs`（setEnabled 发布且区分启停） | 同上 deny 被拒 |
| 17 | `plugins/agint-rules/test/tool-output-conformance.test.mjs`（正向 schema） | 夹具 `bash-rm-rf-root`（deny）做 setEnabled 被自保护拒绝 |

- [x] **T2.3（已落地 97c0698）**：改动 / 删除类夹具换 advisory 级。`bus-publish` 全局夹具 RULE 改 advisory；`conformance` 的 set_enabled/remove 用例自建 advisory 规则，不再动种子 deny。引擎自保护（deny 不可变）语义未改；`tool-output-conformance` 里 deny 命中（`deny.length>0`）断言保留未动。
- [x] 验收：4 条转绿；rules 总线发布语义不变。

### 簇 ④ TOPIC_RE 契约漂移（1 条）

| # | 测试文件 | 根因 |
|---|---|---|
| 18 | `plugins/agint-trajectory/test/event-contract.test.mjs` | 本地 `TOPIC_RE` 与 event-bus `TopicSchema` 规则不一致 |

- [x] **T2.4（已落地 c487d50）**：本地 TOPIC_RE 对齐 bus TopicSchema / yaml `topic.pattern`（首段 `[a-z0-9-]*`，2026-09-23 放宽口径）。契约比对用例抽取锚点同步修正，并补形状正负例（首段连字符合法、大写/下划线/无分段/空段/超限/数字开头仍非法）防再漂。
- [x] 验收：转绿；`verify-event-topics` 一致性门禁绿。

### 簇 ⑤ spec / protocol 门禁判据分叉（5 条）

| # | 测试文件 | 根因 |
|---|---|---|
| 4 | `bin/check-protocol-gates.test.mjs`（生成器与门禁判据同源回归） | 回归用例自己红 |
| 5 | `bin/check-protocol-gates.test.mjs`（`build-spec-index --check` 通过） | 生成器与门禁对"非规范文件"判据分叉（2 处） |
| 6 | `bin/check-protocol-gates.test.mjs`（缺升级策略矩阵时阻塞） | 缺矩阵给 WARN（`1 !== 0`），期望阻塞；判据与文档约定漂移 |
| 8 | `bin/check-spec-versioning.test.mjs`（缺 upgradePolicy 规范必须被点名） | `evaluation-protocol` 在沙箱没被点到（输出空） |
| 9 | `bin/check-spec-versioning.test.mjs`（真实矩阵 0 ERROR） | `makeSandbox` 拷贝清单过期：缺 `verify-ledger-chain.mjs` / `anchor-ledger.mjs` / `rebuild-ledger-history.mjs` / `eval/scenarios/driver.js` ⇒ 4 ERROR |

- [x] **T2.5（已落地 814a985）**：实测两处 NON_SPEC 判据本就同源（consistency `import NON_SPEC_FILES from build-spec-index`）；#4/#5/#6 红的根因是沙箱夹具漂移——baseFiles 缺 REGISTRY 已登记的 2 份 spec md（悬空引用连带）。#9 补全 4 个已实施消费方拷贝（含 eval 嵌套目录）；#8 用例改按 spec 定位。门禁判据未改。
- [x] 验收：5 条转绿；`check-protocol-gates.mjs` / `check-spec-versioning.mjs` 真实仓库 exit 0。

### 簇 ⑥ 基线 / 清单漂移 + 只读纪律（3 条）

| # | 测试文件 | 根因 |
|---|---|---|
| 2 | `bin/build-scenario-inventory.test.mjs`（Frozen 基线落盘） | 首期 4 单元现存 10，增减没走 sidecar + H5；数据漂移 |
| 3 | `bin/build-scenario-inventory.test.mjs`（对账与实测 FAIL 自洽） | 登记 FAIL 与实测不一致（多出 `cron-default-jobs-registered` 等 4 条） |
| 1 | `bin/attribute-eval-fails.test.mjs`（只读纪律不改文件） | 根目录 mtime 快照被并行测试建 `.tmp-test*` 抖动；需缩小快照文件集，**不删测试** |

- [~] **T2.6（部分落地 065d026）**：#26 Frozen 基线锚点 4→10（--check 静态门禁背书 FROZEN 10、hash 自洽）。
  - **#19 对账 FAIL 集合（保留）**：实测 7 个 FAIL，登记 5 个；多出的 `cron-default-jobs-registered` / `sprint6-cron-job-prompt-static-check-registered` 在对账段已归档为 ENV_NOISE 假 fail（2026-10-04 已修），本沙箱 eval 环境未配致其复发。需配好 `eval/setup.sh` 跑 driver 重算 inventory.json 后再更新对账表，不编造实测值。
  - **#1 只读纪律快照（保留）**：单跑 41/41 绿，全仓并发才红；根治是把根目录全量 mtime 快照收窄到脚本读取的受控文件集，需在并发环境复核。
- 验收：#26 转绿；#19/#1 待真机条件闭环。

### 待拍板（不擅自定）

- [ ] **#7 `bin/check-publish-safety.test.mjs`**（待拍板，已核实依据）：包 `@agint/host@0.34.3` 是**有意公开发布到 npm** 的包——`.npmrc` `registry=npmjs.org` / `access=public`，`publish.yml` 在 Release 后发 npm，0.34.1/0.34.3 已上线。门禁脚本现行口径（`check-publish-safety.mjs:157-172`）已接受现状：`private:false` 且前置（`files`/`.npmrc`/workflows）齐备 ⇒ 只 WARN、0 ERROR、exit 0；实测门禁 exit 0、1 WARN、0 ERROR。唯一红的是测试 `:219` 残留旧意图 `assert.match(out, /private=true/)`；门禁脚本头注释 `:7`「当前必须 private:true」同为过时文案。
  - **排除 A**：把 package 改回 `private:true` 会掐断真实 npm 发布通道，与发布事实直接冲突。
  - **推荐 B**：测试断言对齐门禁现行口径——真实仓库 `exit 0` 且 0 ERROR，WARN 仍保留人工复核语义；同步更新脚本头过时注释。原设想的「bundle 不发布」判据不适用（本包走 npm 公开发布，非 dsh bundle 目录分发）。
  - 拍板后再动；不改 `package.json` 的 `private` 字段。

---

## 5. EP-3 仓库↔部署位差集口径收口

### 5.1 任务

- [x] **T3.1 明确测试文件口径**：部署位本就不发 `test/`，纳入比对会恒红——**不纳入**；`coverage.excluded.dirs=['test/']`、人读报告「比对 N 个 lib 文件（不含 test/ 等测试文件）」、JSON `drift.scopeNote` 三处显式标注，避免读报告者误以为已覆盖。
- [x] **T3.2 差集可见性 + strict 策略评估**：`repoOnly` 在人读报告已有固定落点（「仓库独有（新文件尚未部署）」）。**评估结论：不把 `repoOnly` 纳入 `--strict` 退出码**——三类部署漂移（`repoOnly`/`repoNewer`/`hostOnly`）现状口径一致，默认只报清单；`--strict` 当前只作用于 `NOT_YET_FIRED`，单独纳入 `repoOnly` 会割裂口径，且本沙箱探测不到部署位（noLayout）无法实测纳入后不误报。策略写入 `drift.scopeNote`。
- [x] **T3.3 覆盖自证**：`drift.coverage` 补 `excluded`（dirs + note），与既有 plugins/filesPerRoot/nested/rootEntry/mjs 一并自证；测试补 `coverage.excluded.dirs` 与 `drift.scopeNote` 两条断言。

### 5.2 验收判据

- 静态模式跳过查 H 的行为不变；非静态模式 `repoOnly/hostOnly` 清单完整；报告标注比对口径。
- `bin/check-wiring.test.mjs` 全绿；不引入新假绿 / 假红。
- **环境限制**：本沙箱 noLayout（探测不到部署位），查 H 整组（coverage/repoNewer/hostOnly/checked）连带环境红，非本次改动引入；`scopeNote` 断言不依赖 coverage，noLayout 下即通过。coverage.excluded 断言待真机有布局时复核。

### 5.3 风险

- 禁止把 `test/` 纳入比对（会造成部署位恒缺）；改动仅限口径标注与严格模式策略。

---

## 6. 执行顺序与交付流水线

### 6.1 顺序

1. **EP-1**（含真机排查）恢复采集供给；它是闭环验证与 M1 存活技能的前置。
2. **EP-2 六簇并行**：簇① js-yaml 路径与 #7 private 口径先拍板，其余按 ②③④⑤⑥ 推进。
3. **EP-3** 收尾，把差集口径写进门禁报告。

### 6.2 每 EP 交付流水线

实现 → 单测 + 对应门禁 → 文档（README / CHANGELOG / manifest，注释精简）→ git 提交推送（**不发版**）→ `install.sh` 部署 → 重启宿主 → 交付摘要。

### 6.3 执行结果回填（实现后填）

| EP | 提交 | 转绿用例 | 遗留 / 待真机复核 | 日期 |
|---|---|---|---|---|
| EP-1 | fac2fa1 | boot-fetch 4 条；网关套件 92 过 / 2 跳过（zstd 缺失，既有） | T1.3 真机三形态归因（disabled / 抛错 / 零命中）待挂 `$DSH_HOME` 复核 | 2026-12-21 |
| EP-2 ① | db1c564 | check-zero-deps 两条实机断言转绿（套件 17 全过）；registry 最小夹具冒烟：漏写 `disabled:false` 判红 exit 1、全启用 exit 0 | 无遗留。`check-patch-yaml` / `check-llm-selection-parity` 仍用 js-yaml 系刻意复现上游解析口径，保留不迁（非本簇范围） | 2026-12-21 |
| EP-2 ② | 3520b45 | capability-vector 13 过 / scoring 37 过（合计 50） | 无遗留；scaleHash f4f5c879 为当前真实值（参数未改），SCALE_SPEC 断言保留 | 2026-12-21 |
| EP-2 ③ | 97c0698 | bus-publish 8 过 / conformance 9 过 | 无遗留；引擎自保护语义未动，conformance deny 命中（deny 非空）断言保留。domain-version-compat 缺宿主包 dsh-storage-json，属既有 env 红，不在本簇 | 2026-12-21 |
| EP-2 ④ | c487d50 | event-contract 7 过；trajectory 全套 82 过；verify-event-topics 门禁 exit 0 / 9 测试过 | 无遗留；subscribers 两条旧口径用例随新形状一并更新 | 2026-12-21 |
| EP-2 ⑤ | 814a985 | protocol-gates 17 过 / spec-versioning 17 过（合计 34） | 无遗留；门禁判据未改，分叉/悬空均为沙箱夹具漂移连带 | 2026-12-21 |
| EP-2 ⑥ | 065d026 | Frozen 基线用例转绿（scenario-inventory 36/37） | 两条保留待真机：#19 对账 FAIL 集合需配好 eval 环境跑 driver 重算（实测 7 含 2 个已归档 ENV_NOISE 假 fail 复发）；#1 只读纪律快照并发抖动，单跑绿、全仓并发才红，需缩小快照集后在并发下复核 | 2026-12-21 |
| EP-2 #7 | 待拍板 | 已核实：门禁 exit 0 / 0 ERROR / 1 WARN；唯一红是测试 `:219` 残留 `/private=true/` | 推荐 B（测试对齐门禁现行口径，WARN 保留复核）；排除 A（改回 private:true 会掐断 npm 发布）。待用户拍板后改测试与过时注释，不动 package.json private 字段 | 2026-12-21 |
| EP-3 | 6a18109 | coverage.excluded + 报告/JSON scopeNote 标注 test/ 口径；repoOnly 报告落点确认；strict 评估为不纳入部署漂移 | noLayout 环境：查 H 整组连带环境红，scopeNote 断言即过；coverage.excluded 断言待真机有布局复核。退出码阻断面未改 | 2026-12-21 |
