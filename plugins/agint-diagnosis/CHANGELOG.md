# Changelog — agint-diagnosis

## 未发版（2026-12-13）— 上下文瘦身：摘除 3 条零调用工具

**改动**：模型面摘除 diagnosis_analyzeFailedSmoke / diagnosis_cluster / diagnosis_counterfactual。注册代码保留为注释（标记「2026-12-13 上下文瘦身」），恢复 = 取消注释。
`manifest.spec.cordis.tools` 同步摘名。service、事件钩子、render 均未改动。

**依据**：2026-09-03 ~ 12-12 共 982 个会话、32,171 次工具调用统计，该组工具零调用。
**验证**：`node --check` 通过；本插件测试全绿；`test/preset-rows-import.test.mjs` 与 `bin/check-patch-yaml.mjs` 通过。
## 0.7.3（2026-11-19）— 修 sandbox.failed 订阅「挂载序陷阱」：整条自动归因链路静默零流量

### 依据（实跑取证）

0.7.2 修好了「归因恒 UNCERTAIN」与「sandbox.failed 路径写不进表」，但**自动归因链路本身在生产上从未被触发过**：
总线 39985 行事件历史里 `sandbox.*` 主题 **0 行**；`agint_diagnosis.annotations` 表 0.7.2 之前也一直 0 行。

探针实测（2026-11-18，`eventBus_publish({topic:'sandbox.failed'})`）：

```
deliveredTo: ["agint-quality-policy"]     ← 只有 policy 收到
```

**`agint-diagnosis` 根本没订阅上**，且**日志里一行报错都没有**（`/tmp/dsh-web.log` grep `agint-diagnosis` 0 命中）。

### 根因（源码 + cordis 语义逐层取证）

1. **挂载序**：`agint-diagnosis` mountOrder=**20**，`agint-event-bus` mountOrder=**50** ⇒ diagnosis 的 `apply` 发生得更早。
   `agint-diagnosis` 的 `inject` 只有 `['storageDomain']`（第 64 行），不构成任何等待。
2. **cordis 的 `ctx.get` 是 strict 取值**：`cordis/lib/index.js:1354`
   `if (strict && impl.ctx.fiber.state !== 2) return;`
   ⇒ 提供方 fiber 尚未 active 时，`ctx.get('agint.eventBus.subscribe')` 返回 **undefined**，**不抛错**。
3. **静默跳过**：`lib/index.js` 旧写法
   `const subscribe = ctx.get('agint.eventBus.subscribe'); if (subscribe && typeof subscribe === 'function') { … }`
   ⇒ undefined ⇒ 整个分支被跳过，**无日志、无告警、无状态**。
4. **对照组反证**：`agint-quality-policy` 同样在 apply 期取 `ctx.get('agint.eventBus.subscribe')`，
   它的 `inject` 是 `['agint.evolution']` ⇒ apply 更晚 ⇒ bus 已 active ⇒ **订阅成功**（探针确实投给了它）。
5. **同插件反证**：`agint-diagnosis` 在**运行时**取 `ctx.get('agint.eventBus.publish')` 是**拿得到的**
   —— `diagnosis.completed` 有 16 条真实发布记录（source=`agint-diagnosis`，末条 2026-11-18T04:09:35Z）。
   ⇒ bus 本身健康，问题**只在取服务的时机**，不在 bus。

### 改动（老板 2026-11-19 拍板方案 B：惰性订阅 + 失败显式告警）

1. **订阅改惰性 + 可重试**：抽出 `ensureSandboxSubscription()`，幂等；在
   `apply()`（先试一次）、`stats()`、`annotate()`、`report()` 四个入口调用。
   bus 一旦 active，下一次服务调用即自动接上——**不需要重启**。
2. **失败不再静默**：新增 `stats().sandboxSubscription`
   （`state` = pending / active / failed、`attempts`、`lastError`、`lastAttemptAt`、`subscribedAt`）。
   「链路通没通」从此是**可查询的数据**，而不是「查不到就猜」。
3. **成功也留痕**：订阅成功打一行 `console.info`（含尝试次数）；取不到服务时 `state=pending` 且 `lastError`
   写明「提供方 fiber 未 active」；subscribe 抛错时 `state=failed` + `lastError`。

### 行为变化 / 未做

- `agint.diagnosis.stats()` 的返回体**新增** `sandboxSubscription` 字段（纯加法，FROZEN 的 4 个 Service 签名未改）。
- `annotate()` / `report()` 多一次幂等订阅检查（无 I/O、无副作用、失败不抛）。
- ⛔ 不改 FROZEN schema；不改 event-bus 侧；不调挂载序（**保持现状**，避免影响其他插件的挂载语义）。
- ⛔ 仍不写 `failure_pattern`（设计稿 §二.2 / §八 红线）。

### 验收

- 新增 `test/sandbox-subscription-timing.test.mjs`（5 例）：apply 期取不到 → `state=pending` 且带原因；
  bus 就绪后 → 自动接上且 `state=active`、恰好订阅一次、topics/mode/subscriber 正确；重复调用幂等；
  subscribe 抛错 → `state=failed` + `lastError`；端到端投递 `sandbox.failed` → 真的落 1 行 annotation。
- 全量：`node --test test/*.test.mjs` → 90 pass / 0 fail（改前 85 / 0）；`node test/smoke.mjs` → 9 pass exit 0；
  `bin/plugin-check.sh --all` → agint-diagnosis 段 0 fail / 1 warn（既存跨平台 fixture 提醒）。

---

## 0.7.2（2026-11-18）— 修「归因恒 UNCERTAIN」与 sandbox.failed 自动归因写不进表（提案 49ac5e58 后续）

### 依据（改前实跑取证）

0.7.1 解除了 `diagnosis_annotate` 的参数名断层，标注入口打通（生产 `annotations` 从 0 行 → 1 行，`diagnosis_report` 的 `annotationCount` 从 0 → 1）。但第一次真实标注返回 `rootCause=UNCERTAIN, confidence=0`，追下去发现根因不在入口，在**取值顺序**：

| 场景（同一份 3 步 trajectory） | 改前结果 |
|---|---|
| failureId 命中 `failure_pattern` 表 + 显式 trajectory | `UNCERTAIN` conf=0 |
| failureId 不在表内 + 同一份 trajectory | `TOOL_GAP` conf=1 |
| 不传 trajectory，failureId 命中表内 | `UNCERTAIN` conf=0 |

根因：服务层 `annotate` 的取值顺序是「failure_pattern **单行** > 入参 trajectory」——只要 failureId 在表内，调用方手里最真实的失败步骤序列就被丢弃；6 类特征投票只看得到 1 步，而单步最多命中 1 个特征，投票门槛是 ≥2 ⇒ **每次都判 UNCERTAIN**。后果外溢：`agint-self-model` 的 `nonEnvRatio` 取自 `rootCauseDistribution`，分布恒空 ⇒ 失败永远被算成「非环境根因」。

另发现：`analyzeFailedSmoke`（sandbox.failed 自动归因路径）**一行都没写进过表**——它传 `rootCause='environment-shift'`（小写连字符）且 `evidence` 传数组，而 FROZEN `AnnotationSchema` 要的是 7 类**大写枚举** + `evidence: string`，`packAnnotation` 必抛 zod 校验错，错误只落在返回值 `writeError` 里没人看。生产 `annotations` 表 0 行来自该路径（`sandbox.failed` 主题在 39578 行事件历史里 0 次发布）。

### 改动

1. **显式 trajectory 优先**：`annotate` 的取值顺序改为「调用方显式 trajectory > failure_pattern 单行兜底 > 空数组」。空数组不覆盖已有证据。证据来源写进 `evidence.trajectorySource`（`explicit` / `failure_pattern` / `empty`）与 `evidence.trajectorySteps`，审计可查。
2. **工具层补 `trajectory` 参数**：`diagnosis_annotate` 的 schema 新增可选 `trajectory`（步骤数组），并透传给服务层——服务层本来就读 `input.trajectory`（0.7.1 的单测已覆盖），**缺的是工具层这一环**。步骤用分类器词表 `{ pattern, evidence, note, message, tool }`；trajectory-store 的步只有 `content`，投票不读它，需自行映射到 `evidence`。
3. **sandbox.failed 路径写表修好**：`analyzeFailedSmoke` 把 `rootCause` 归一到 FROZEN 大写枚举（`environment-shift` → `ENVIRONMENT_SHIFT`），`evidence` 改为 `JSON.stringify` 后的 string，空 `reason` 归一到 `unknown`。
4. **工具层参数名断层（另一处同型）**：`diagnosis_analyzeFailedSmoke` 旧 schema 只有一个 `smokeRunId`，而服务层要的是事件 payload `{ target, mode, reason, failedChecks, durationMs }`；且 `agint-quality-sandbox` **不存 smoke 运行记录**（只 publish `sandbox.failed`），`smokeRunId` 在系统里没有可查实体，传进来必然退化成 `reason='unknown'`。工具改为直收 payload 各字段，`smokeRunId` 保留为「只记证据、不解析」的兼容位。

### 行为变化 / 未做

- `diagnosis_annotate` 现在能判出真实根因（前提：调用方给出多步失败序列）。**判不出时仍诚实落 `UNCERTAIN`**——本次没有为了「看起来能用」去调低投票门槛或伪造判定。
- ⛔ 仍不写 `failure_pattern`（设计稿 §二.2 / §八 红线）；提案 49ac5e58 第 4 项继续不做。
- FROZEN：4 个 Service 签名、6 类根因 enum、三表 schema 全部未改。`evidence` 新增两个字段属于 evidence 字符串内的 JSON 键，不动 schema。
- 分类器本身未改：`content` 字段**故意不纳入**投票文本——真实轨迹正文里高频出现 "prompt" 一词，纳入会制造 `PROMPT_DEFICIENCY` 假阳性，把「诚实落 UNCERTAIN」变成「自信地判错」。

### 验收

- 新增 `test/root-cause-trajectory.test.mjs`（5 例）：显式 trajectory 压过单行兜底 / 无 trajectory 时退回单行且来源标注正确 / 空数组不覆盖 / analyzeFailedSmoke 大写枚举 + string evidence + 写表成功 / 空 reason 归一到 unknown 仍可写。
- 全量：`node --test test/*.test.mjs` → 85 pass / 0 fail（改前 80 pass / 0 fail）。

---

## 0.7.1（2026-11-17）— 修 diagnosis_annotate 参数名断层 / cold-start 错误信息 / category 被静默丢弃（提案 49ac5e58 改动 1~3）

### 依据

提案 49ac5e58（问题单）：`diagnosis_annotate` 是唯一能把失败标注成根因类别的入口，实测完全不可用。
- 生产取证：`agint_evolution.failure_pattern` 7 行（< `COLD_START_MIN=10`）、`agint_diagnosis.annotations` 0 行 / `clusters` 0 / `reports` 14；`diagnosis_report` 输出 `annotationCount:0, skipReason:"no-annotations"`。
- 源码逐行：工具层 `lib/tools.js` 传 `{ event, category, notes }`，服务层 `lib/index.js` 只读 `input.failureId` ⇒ `event.id` 填了也读不到，必抛 `failureId is required`。

### 改动（只做 1~3，第 4 项「标注时写 failure_pattern」属红线，需老板裁定，本版不做）

1. **参数名断层**：服务层 `annotate` 解析 `failureId` 时同时接受 `input.failureId` 与回退 `input.event.id`（显式 failureId 优先）。工具层不再需要改调用形状。
2. **cold-start 错误信息可诊断**：守门语义不变（样本 <10 仍拒），错误信息补齐「当前 N/10 + `evolution_addFailure` 喂种子路径」；failureId 在表中找不到时开头先报 `未在 failure_pattern 表中找到`，并保留 `cold-start: failure_pattern 样本数 N < M` 子串兼容既有断言。
3. **category 不再静默丢弃**：工具 schema 把 `category` 从必填改为可选（分类器 `rootCauseClassify(trajectory)` 是 6 类特征投票，本就不接受人工类别）；调用方给的 `category`/`notes` 记入 `evidence.hintCategory`/`evidence.analystNotes` 供审计，但**不参与投票**——实际 `rootCause` 仍由特征投票决定。

### 行为变化 / 未做

- 调用方可直接用 `diagnosis_annotate({ event: { id, ... }, ... })` 标注（参数名断层解除）。
- ⚠️ **冷启动守门没解除**：生产当前 7<10，标注仍会被拒；须先用 `evolution_addFailure` 把 failure_pattern 喂到 ≥10 条。错误信息现已写明这一前置。
- ⛔ **不写 failure_pattern**：`annotate` 仍不写 failure_pattern 表（设计稿 §二.2 / §八 红线），提案第 4 项未实施。
- FROZEN：4 个 Service 签名、6 类根因 enum、三表 schema 全部未改。

### 验收

- 新增 `test/annotate-input-shape.test.mjs`（6 例）：event.id 兜底 / 显式优先 / 两者皆无的 required 报错 / cold-start 信息含 N/10 与 evolution_addFailure / not found 与 cold-start 双诊断 / category 留痕且不污染投票。
- 回归：diagnosis 全量单测 **80/80** PASS；四道门禁 `plugin-check`(0 `[FAIL]`) / `check-wiring`(0 硬缺口) / `check-preset-parity` / `check-dsh-compat` 全 exit 0；`check-tool-schemas` 124 schema / 0 invalid。

---

## 2026-09-26（二修）— `report()` 加「与调用方无关」的频率熔断 + 闭合 cap 并发窗口

### 现场

同日一修（`.entries().length` → `.size`）之后，环**仍在转**：
11:40:40 → 11:58:10 之间 `report()` 被调用 **12,605 次**（~11 次/秒，持续 18 分钟），
`reports` 表堆到 **12,615 条**（cap = 50），`memory` 同步多出 12,605 条同源 pattern 记录。

### 为什么一修没挡住

一修只在 `agint-self-model` 内部堵了 `trigger === 'diagnosis-completed'` 那一处再入边。
**现场全部报告的 `windowDays` 都是 7** —— 那是 `aggregateCapabilityEvidence` 的
`fromDiagnosisEvent === false` 分支，即**驱动来自 self-model 之外的连续调用**。
堵再入边对"外部连续调用"无效。（11:39 启动后 12 秒起爆，见 `docs/known-limitations/diagnosis-report-loop.md`。）

### 改动

1. **频率熔断（主）**：`report()` 入口加 60s 滑动窗口计数，超过 `RATE_MAX`（默认 30）即
   **抛错**，并在首次触发时把**调用方栈前 8 帧**打进 `console.warn` —— 下一次同类故障
   能一眼看到"是谁在调"。可通过 `Config.rate_max_per_min` 放宽（不改代码）。
2. **闭合 cap 并发窗口（辅）**：cap 判据原为「读内存 `size` → 写磁盘」，并发调用会集体
   读到同一个 `size` 从而集体放行。新增 `_reportsInFlight` 在途计数并入判据，
   并在 `tr.put` 处二次校验 + `finally` 归还。
3. **可观测**：`stats().reportRateGuard = { windowMs, max, trips, recent }`。

出厂即开（K51）；`rate_max_per_min` 是调参不是开关。

### 验收

- 新增 `test/report-rate-guard.test.mjs`（4 例，含"熔断早于 cap""被拒调用不落盘"）
- 回归：`cap-enforcement`(7/7)、`smoke`(9/9)、`diagnosis-completed-publish`(4/4)、
  `agint-self-model/diagnosis-loop-guard`(22/22)
- 静态门禁：`check-storage-table-api` ✓、`check-tool-schemas` 0 invalid、`verify-umbrella` PASS 10/10

---

## 2026-09-26 — 表满守门全部失效（`.entries().length` 恒为 undefined）

### 缺陷

宿主 `dsh-storage-domain` 的 table API 中，`entries()` 返回的是**迭代器**
（`return [...this.records.entries()][Symbol.iterator]()`），迭代器没有 `.length`。
官方提供的计数入口是 `get size()`。

而本插件三处守门全部写成 `X.entries().length`：

| 位置 | 写法 | 后果 |
|---|---|---|
| `lib/index.js:184` | `t.entries().length >= LIMITS.ANNOTATIONS` | annotations 上限 200 **永不触发** |
| `lib/index.js:288` | `const existingCount = t.entries().length` | clusters 上限 50 **永不触发** |
| `lib/index.js:321` | `tr.entries().length >= LIMITS.REPORTS` | reports 上限 50 **永不触发** |

`undefined >= 50` 恒为 `false`。生产实测：reports 表堆到 **68,789 条**（上限 50），
annotations/clusters 三处守门一次都没拦过。

### 修复

- 三处 `X.entries().length` → `X.size`（`stats()` 里的三处计数同修，此前恒返 `undefined`）
- 新增 `test/cap-enforcement.test.mjs`（7 例）：用**忠实 mock**（迭代器 `entries()` + `size` getter）
  逐条断言三个 cap 会真抛错，并含一条"旧写法在此必然失效"的自证用例
- 同类误用为**全仓系统性**问题（9 插件 38 处），已一并修正；新增静态护栏
  `bin/check-storage-table-api.mjs` 防止回归

### 运维必读

**修复后 `report()` 会在 `reports.size >= 50` 时抛错**——这是设计意图（硬刹车），
但对已被污染的存储意味着**必须先把 reports 清到 50 条以下**，否则 diagnosis 永久不可用。

---

## v0.7.0 — Sprint 12 / A6 — diagnosis.completed 事件化（T1 影子期）

### 新增

- **`diagnosis.completed` 事件**：report() 末尾 publish，单 service 接口 `ctx.get('agint.eventBus.publish')`
  - payload：`{ reportId, targetIds, rootCauseDistribution, clusterCount, evaluatedAt }`
  - envelope：`{ topic: 'diagnosis.completed', version: 1, source: 'agint-diagnosis' }`
  - **软降级**：bus 不可用静默；不阻断 `unpackReport` 返回
  - **不切流量**：report 主路径完整保留（写表 → 写 wiki/memory → publish → return）
- **`schemas/diagnosis-completed.schema.yaml` v1**：payload schema + evolution 路径（v1 不冻结）
- **`manifest.json`**：
  - `version` 0.6.0 → 0.7.0
  - `dependencies` 加 `agint-event-bus >=0.7.0`
  - `optionalInject: ["agint.evolution","agint.eventBus"]`（A3 已含 eventBus，A6 落地 publish）

### 没动（红线）

- 4 个 FROZEN Service 签名（annotate / counterfactual / cluster / report）
- 6 类根因 FROZEN enum + AGENT 数据 schema
- `failure_pattern` 表只读
- `agint-quality-contract` L0-frozen 字段
- report 主决策路径（publish 在 return 之前，副通道）

### 测试

- `test/diagnosis-completed-publish.test.mjs`（新增，T1 影子期断言）
- e2e：新增 `eval/scenarios/agint-event-bus-s12-06-diagnosis.scenario.json` + branch
  - `eventBusDiagnosisCompletedEnvelopes=1`
  - `mutatorObservationRecorded=true`
  - `directReportReturnPathPreserved=true`
  - `publishDoesNotUseUmbrellaKey=true`

---


## v0.6.0 — Sprint 7 骨架初版（2026-08-24）

子任务 #2 交付物：

- **新增**：插件骨架 + Cordis `apply` 入口（`lib/index.js`）
- **新增**：4 个 FROZEN Service 占位 — `agint.diagnosis.annotate` / `counterfactual` / `cluster` / `report`，全部显式抛 `not implemented: … (sub-task #N)`，绝不静默
- **新增**：FROZEN 数据 schema（`lib/schema.js`）— `RootCauseKindSchema` (enum 7 类) + `AnnotationSchema` + `ClusterSchema` + `DiagnosisReportSchema` + `LIMITS` (200/50/50)
- **新增**：独立 storage 域（`agint_diagnosis`，`lib/storage.js`）— 三表 annotations/clusters/reports，含 pack/unpack helper + 超限 warn
- **新增**：5 个 smoke 用例（`test/smoke.mjs`）覆盖 FROZEN enum / schema 校验 / storage spec / 守门 / plugin entry
- **新增**：`manifest.json` (PLUGIN-SPEC 8 维度) + `cordis.patch.yml` loader 模板 + `package.json` 1 份
- **新增**：`docs/plugins/agint-diagnosis.md`（AGINT 仓库内兄弟级文档）

### 没做（按设计稿 §八）

- 6 类根因判定算法（子任务 #3）
- 反事实模拟实现（子任务 #4）
- cluster 实现 + report 写 wiki/memory（子任务 #5）
- eval 场景（子任务 #6）

### 没动（按设计稿 §七）

- `agint-quality-contract` 任何 FROZEN 字段
- `failure_pattern` 表（只读、UNCERTAIN 写 memory）
- 顶层 `profile-patches/web/cordis.patch.yml`（由老板走 safe-update 重启时统一追加）

---

## v0.6.0 — Sprint 7 收口发版（2026-08-24）

子任务 #3 / #4 / #5 / #6 累计交付物（**仅仓库发版，未挂载到顶层 cordis.patch.yml**——老板 2026-08-24 拍「只发 tag + CHANGELOG，不挂载」）：

### 算法本体（4 个 lib）

- **新增** `lib/root-cause-classifier.js`（#3）：6 类根因特征投票算法 + 主入口 `classify(trajectory) → { rootCause, confidence, evidence }`。6 类根因各一个 `_classify*` 内部函数 + `UNCERTAIN` 兜底；并列情形取字典序前 + `evidence.tied` 标注。`scores` 7-key 完整。
- **新增** `lib/counterfactual-simulator.js`（#4 → #5 重写）：3 种 modifiedStrategy（`skip-tool` / `use-prev-prompt` / `reorder-subtasks`）+ 用户 modifiedStrategy 第 4 组 keyword match。`wouldSucceed` 启发式判定 + `successRate = true数/总数` + `divergentSteps = trajectory.length`。从 `agint.evolution.queryTemplates` 拉 success_template 参考源（设计稿 §二.6 偏差 #3 已承认）。
- **新增** `lib/cluster-aggregator.js`（#5）：substring 聚类算法 + 合并去重 + 截断到 `maxClusters=50`。复用 `agint.evolution.queryFailures({query, limit})` substring 检索（设计稿 §二.5 + 偏差 #5）。
- **新增** `lib/report-aggregator.js`（#5）：window-based 聚合 + 7-key rootCauseDistribution + generatedAt ISO。

### Service 接通（`lib/index.js`）

- `agint.diagnosis.annotate`（#3）：cold-start 守门（failure_pattern 样本 <10 抛错）+ 表满守门（annotations ≥200 抛错）+ 写 `agint_diagnosis.annotations` 表 + 返回 FROZEN 业务字段。
- `agint.diagnosis.counterfactual`（#4/#5）：cold-start 守门（success_template <10 抛错）+ **无副作用**（不写任何表）。
- `agint.diagnosis.cluster`（#5）：写 `agint_diagnosis.clusters` 表 + 表满 ≥50 抛错 + 不写 failure_pattern。
- `agint.diagnosis.report`（#5）：写 `agint_diagnosis.reports` 表 + 表满 ≥50 抛错 + **副作用写 wiki + memory**（agint.wiki 容错 + agint.memory 容错，不阻断 report 返回）。

### 测试 / eval

- **新增** `test/root-cause-classifier.test.mjs`（17 用例）+ `test/counterfactual-simulator.test.mjs`（16 用例）+ `test/cluster-aggregator.test.mjs`（13 用例）+ `test/report-aggregator.test.mjs`（12 用例）+ `test/smoke.mjs` 追加至 9 用例。
- **新增** `eval/scenarios/agint-diagnosis.scenario.json`（10 归因场景）+ `eval/scenarios/agint-diagnosis-counterfactual.scenario.json`（10 反事实 fixture）。
- **新增** `eval/run-diagnosis-eval.mjs`（runner，10/10 PASS）+ `eval/run-counterfactual-stress.mjs`（runner，**成功率 70%**，同时过软门槛 50% + 路线图目标 70%）。
- **新增** `wiki/AGINT/sprint-7-哲学对齐检查.md`（§六 5 条 + 收口结论，含实测数字 + 文件路径 + 行号引用）。

### 验收硬门槛对账（设计稿 §三）

| 门槛 | 实测 | 状态 |
|---|---|---|
| 归因覆盖 ≥4 类（实际 6 类） | 6/6 + UNCERTAIN 兜底 | ✅ |
| 反事实成功率（软门槛 50% / 目标 70%） | **70%** | ✅✅ |
| eval ≥10 归因用例 PASS | 10/10 | ✅ |
| `agint_diagnosis.annotations` ≤200 上限 | 守门已实装 + 单测覆盖 | ✅ |
| 种群变体数 = 0（未到 Sprint 9） | 0 | ✅ |
| L0-frozen 检查（不动 quality-contract） | 0 引用 | ✅ |
| 哲学对齐检查章节 | wiki 已落 | ✅ |

### 已知瑕疵（透明记录）

- **#4 子任务净增 329 行超 300 线 29 行**（老板 2026-08-24 拍「接受」）
- **#6 子任务净增 331 行超 300 线 31 行**（理由见 wiki 哲学章节「简洁 > 冗余」段：mock ctx 工厂内联避免拆文件 import 复杂度；建议下次衍生下沉到 `eval/scenarios/mocks/agint-diagnosis-ctx.mjs`）
- **3 条反事实 fixture 跑出 successRate=0**（fix-6/7/8：Sprint 7 现有 3 种 modifiedStrategy 对 KNOWLEDGE_GAP / REASONING_ERROR / ENVIRONMENT_SHIFT 无针对性扰动；属设计稿 §八「不调真 LLM」诚实代价，非 bug）

### Sprint 8 解锁前置（路线图 line 530）

- **归因覆盖率 ≥80%**（覆盖率 = `已标注 / failure_pattern 总数`）—— Sprint 8 启动子任务 #1 必做
- 反事实成功率 ≥70% ✅（已达成）
- L0-frozen 字段不动 ✅（已守住）

### 没动（按设计稿 §七 + AGENTS.md）

- `agint-quality-contract` 任何 FROZEN 字段（0 引用）
- `failure_pattern` 表（counterfactual 是只读 + 启发式）
- 顶层 `profile-patches/web/cordis.patch.yml`（老板 2026-08-24 拍「只发 tag + CHANGELOG，不挂载」）
