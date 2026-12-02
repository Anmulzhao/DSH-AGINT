# agint-budget-prior · 预算先验

> 把「这类任务过去实际花了多少」沉淀成先验，下一次同类请求按先验选档位。
> 不做难度分类，只做后验统计。默认 **观察模式**：只落审计，不改任何配置。

设计方案：`docs/DSH预算先验插件设计方案.docx`（v1.0，2026-12-02）。
本 README 记录的是**落地时改了什么、为什么改**，与设计稿冲突处以本文为准。

---

## 1. 它解决什么

用户侧的诉求是「简单问题快答、复杂问题先查证再认真答」。学术界的正式说法是
**测试时计算分配**（test-time compute allocation）。

现有生态把这件事拆成了两张互不相连的皮：

| 能力 | 谁在做 | 缺什么 |
|---|---|---|
| 成本计量 | 计量/预算告警类插件 | 只记账，不把结论回写成策略 |
| 经验沉淀 | 记忆/技能演化类插件 | 沉淀「怎么做」，不沉淀「花多少」 |
| 难度路由 | 各类静态分类/正则路由 | 一次性判断，不积累，标签会随模型换代漂移 |

本插件补的是那条**回写边**：

```
任务指纹 → 选档位 → 实际执行 → 实测 token/步数/耗时/质量信号
      → 聚合为该指纹的先验（EWMA + 时间衰减）→ 下一轮同类请求消费
```

---

## 2. 与设计稿的两处必要偏离（都已在本机 host 核实）

### 2.1 读取路径不能挂 `agent/request`

设计稿 §5.2 的判断是「请求组装位点 = 模型调用配置的唯一修改点，本插件挂在下游覆盖」。
在本机 host（`@deepseek-ai/dsh@0.2.2-rc.5`）这个判断**不成立**：

- `agent/request` 的文档已标 `@deprecated ... do not add new listeners`
  （`dsh-agent/lib/types/runtime-types.d.ts:352`）；
- 更硬的是运行期：agent-loop 在 `model` / `provider` / `reasoningEffort`
  与 step 准备时固化的值不一致时**直接 throw**
  （`dsh-agent-loop/lib/index.js:1013-1014`）：

  ```
  agent "x": agent/request proposed "p/m2" after step preparation fixed "p/m1";
  use agent.model.select() before step preparation
  ```

⇒ 改用宿主唯一支持的 `agent.model.select()`（`dsh-agent/lib/types/runtime-types.d.ts:63`），
挂在两处：

| 挂载点 | 时机 | 生效范围 |
|---|---|---|
| `agent/inbox/inserted` | 新用户提示入队，step 尚未固化 | 本 turn 第一个 step |
| `agent/pre-step` | 每个 step 的准入点（waterfall） | **下一个** step |

pre-step 里的选择从下一 step 生效 —— 这段滞后在审计 `detail.effectiveFrom` 里显式标注，
不假装当步生效。这也是同一 turn 内多步才真正吃到档位调整的原因。

### 2.2 `modelVersion` 取模型 id

`ModelSelection` 只有 `provider` / `model` / `reasoningEffort`，宿主不提供模型版本号。
「换模型即隔离」仍成立（模型 id 变则指纹键变），但「同模型换小版本」隔离不了。

### 2.3 首个样本直接初始化，不从 0 起 EWMA

设计稿 §7.1 的公式 `pXX = old*(1-alpha) + sample*alpha` 作用在空先验（p50=0）上时，
首条 1000 token 的样本会得到 `p50 = 300` —— **系统性低估约 3 倍**。
低估会被读侧判成「很便宜，可以降级」，正好是最危险的方向。
实现里 n=0 直接初始化，n≥1 完全按设计稿 EWMA。

### 2.4 默认只调档位，不换模型

设计稿配置里有 `cheap-model` / `mid-model` / `strong-model` 这类占位名，直接下发会把请求
打到不存在的模型上。本实现的 `tiers.*.model` 默认 `null`：**只改 `reasoningEffort`**，
换模型必须显式配。没配模型时，用档位（off/low→cheap，medium→mid，high/max→strong）
反推「当前处在哪一档」，否则方向判据无从谈起。

---

## 3. 结构

```
lib/
  index.js       插件入口：事件挂载、决策编排、服务出口
  config.js      zod 配置声明 + 深合并归一化（缺省值只有一份）
  constants.js   schema 版本 / 层级 / 原因枚举 / 空先验 / 硬负信号
  hash.js        稳定序列化 + 稳定摘要（键顺序不影响 key）
  fingerprint.js 任务指纹 + 分层回退键
  prior.js       EWMA + 时间衰减 + 推荐推导 + 三重安全阀（纯函数）
  quality.js     质量代理信号（截断/错误/重试/纠正/升级请求）
  store.js       先验库：原子写、schema 版本、缓存、归档、人工覆盖
  audit.js       决策审计（按天 JSONL，仅追加）
  report.js      统计视图
  tools.js       model-visible 工具 budget_prior_report
```

### 3.1 指纹与分层回退

```ts
interface TaskFingerprint {
  workspaceId, skillNames[], toolSequencePrefix[], fileTypes[],
  inputShape: { hasAttachment, mentionCount, promptLengthBucket },
  modelId, modelVersion, harnessVersion, key
}
```

| 层 | 维度 | 命中率 | 说明 |
|---|---|---|---|
| L3 | 技能 + 工具前缀 + 文件类型 + 输入形态 | 最低 | 写侧写，读侧**不查**（工具序列在执行前未知，键必然不同） |
| L2 | 技能 + 工具前缀 | 中 | 同上 |
| L1 | 技能 + 文件类型 | 最高 | **读侧主力层** |
| L0 | 无（兜底） | — | 命中即记 `matchedLevel=L0`，是核心观测指标 |

写侧三层全写（让 L3/L2 也有数据，将来工具序列可预知时直接用），读侧只查 L1 并如实记
`triedLevels` —— 不写「L3 也试过了」这种没发生的动作。

### 3.2 存储

```
$DSH_HOME/budget-prior/
  priors/L1|L2|L3/<key>.json     单条先验
  audit/YYYY-MM-DD.jsonl         决策审计，按天切分，仅追加（本插件不删除）
  archive/L1|L2|L3/              样本 <3 且 90 天未更新的条目（归档不删）
  overrides.json                 人工固定档位（优先级高于自动学习）
  meta.json                      schema 版本 / 上次压缩时间
```

- **原子写**：同目录 `tmp` → `rename`（跨目录 rename 会退化成 copy+unlink，中途被杀就是半截文件）。
- **版本不匹配读空**：不做兼容迁移。
- **损坏不修复**：坏 JSON 挪成 `.corrupt-<ts>` 并返回 null，让它重建。
- **路径校验**：指纹键必须匹配 `^[A-Za-z0-9_-]{1,64}$`，`../` 之类直接拒绝。

### 3.3 安全三重 + 两道（v0.1.1 入族后补）

| 保护 | 规则 | 目的 |
|---|---|---|
| 模型换代失效 | 指纹含 model/modelVersion/harnessVersion；冷启动期禁降级 | 防旧先验误判新模型 |
| 置信度门控 | `confidence < confidenceThreshold` 只记审计 | 防样本稀少时乱降级 |
| 单向棘轮 | 降级额外要求 `successRate>0.9` 且 `userCorrectionRate<0.05` 且不在 `neverDowngradeSkills` | 宁可少省钱，不可悄悄变差 |
| **范围隔离** | 子代理（`meta.origin==='subagent'` / `meta.parentSession`）默认**不读不写** | AGINT 有 8 个插件用 `agents.create()` 起子代理；它们的任务书最容易命中 L0 泛指纹，不该被省钱逻辑改思考深度 |
| **跨子系统否决** | 降级前查 `agint.selfModel` 的 `capability_map`：域被判定 `vetoStatuses` 且 `confidence >= minConfidence` 即否决 | 两个独立证据源都同意才降档；单一子系统说「便宜」不足以动手 |

升级不受棘轮限制（升级可以自动，降级必须过门槛）。

### 3.3.1 与 AGINT 的协同面

| 对象 | 方向 | 现状 |
|---|---|---|
| `agint-self-model` | 读 | 降级前查 `snapshot().capabilities`；**域映射必须显式配置**（`selfModel.domainHints`），无映射则 fail-open 并计入 `counters.selfModelUnmapped` |
| `agint-family-panel` | 呈现 | 归入 `governance`（调度与治理）组 —— 与 metrics / tool-stats 同类：观察面，不是闭环因果 |
| `agint-metrics` | 未接 | metrics 的 `METRIC_DEFS` 目前没有任何 token/费用键；要回流需在那边加原子 key |
| `agint-trajectory` | 未接 | 它按 step 聚合 `tokensIn/tokensOut`，可按差值交叉校验本插件按 turn 的聚合 |
| 事件总线 | **不接** | 产出是文件态审计 + 只读服务，没有「按某条决策发生」的订阅方；已在 `docs/wiring-exemptions.json` 登记 |

> 为什么不自动推断「任务 → 能力域」：生产 `capability_map` 实测只有
> `integration / other / unknown` 三条粗域（2026-12-02 读 `AGINT-data/storages/agint_self_model.json`），
> 拿 workspace 名或文件后缀去猜域就是假精度。宁可 `unmapped` 记出来，也不假装查过。

**观察模式是上线必经阶段**：先跑一到两周只记录，用审计回答「如果按先验走会怎样」，
确认降级方向正确再切 `apply`。任何时刻改回 `observe` 即等于停用，不需要卸载。

---

## 4. 配置

```yaml
- id: agint-budget-prior
  name: ./plugins/agint-budget-prior/lib/index.js
  config:
    enabled: true
    mode: observe            # observe 只记审计；apply 才改写；off 完全停
    workspaceIsolation: true
    scope: { includeSubagents: false }   # true = 子代理也纳入学习与决策（默认不许，见 §3.3）
    quality: { blockedCountsAsFailure: false }  # blocked 是策略拦截，默认不计入 successRate
    selfModel:
      enabled: true
      minConfidence: 0.4                 # 「确信做不到」的门槛
      vetoStatuses: ['CANNOT']           # UNCERTAIN 不否决（未知 ≠ 不能）
      domainHints: { xlsx: integration } # 显式映射；键 = 技能名 / 文件后缀 / 工作区目录名
    fingerprint: { toolPrefixLength: 3, promptLengthBuckets: [200, 1000, 5000] }
    update: { halfLifeDays: 30, minSamples: 20, coldStartSamples: 20, confidenceThreshold: 0.5 }
    safety:
      allowDowngrade: true
      downgradeRequires: { successRate: 0.9, userCorrectionRate: 0.05 }
      neverDowngradeSkills: ['release', 'security-review']
    thresholds: { cheapTokensP90: 20000 }
    allowEfforts: ['off', 'low', 'medium', 'high', 'max']
    tiers:
      cheap:  { model: null, effort: 'low' }     # model: null = 只调档位
      mid:    { model: null, effort: null }      # null = 不动
      strong: { model: null, effort: 'high' }
    pricing: { inputPerMTok: null, outputPerMTok: null }   # 配了才估 usd
    compact: { minSamples: 3, staleDays: 90, intervalHours: 24 }
```

> `allowEfforts` 是白名单：档位 id 由适配器自治（deepseek 实测 `off/low/high/max`），
> 写错的值要到 `select()` 之后才由适配器抛，那时已经影响主链路。空数组 = 不校验。

**观察模式是上线必经阶段**：先跑一到两周只记录，用审计回答「如果按先验走会怎样」，
确认降级方向正确再切 `apply`。任何时刻改回 `observe` 即等于停用，不需要卸载。

---

## 5. Service `agint.budgetPrior`

| 方法 | 作用 |
|---|---|
| `status()` | 模式、根目录、库健康度、内部计数器、`scope` 与 `selfModel` 生效状态 |
| `stats({sinceDays})` | 完整报告（决策/命中分布/原因桶/键数/先验 Top10） |
| `listPriors({level,limit})` | 先验列表（按样本量降序） |
| `getPrior({level,key})` | 取单条 |
| `setOverride({key,tier,effort,note})` | 人工固定档位（压过自动学习） |
| `clearOverride({key})` | 取消固定 |
| `auditTail({limit,since})` | 最近决策 |
| `setMode({mode})` / `setEnabled({enabled})` | 运行期应急开关（不落盘，重启回配置文件） |
| `compact(opts)` | 立即归档稀疏条目 |
| `selfModelProbe({fp})` | 手工探一次跨子系统检查（验收用）；返回 `{checked,veto,reason?,domain?,status?,confidence?}` |

model-visible 工具：`budget_prior_report({sinceDays})` —— 一屏看清「插件是否真在工作」。
比率为 `-1` 表示无数据（不是 0%）。

---

## 6. 运维判读

| 指标 | 健康区间 | 异常含义 |
|---|---|---|
| 兜底命中率（L0 占比） | ≤ 40% | 先验没积累起来，指纹粒度要调 |
| 降级占比 | 20%~60% | 过高查质量，过低说明先验太保守 |
| 安全阀拦截数 | 观测项 | 持续增长 = 质量信号与成本判断在打架 |
| 平均置信度 | ≥ 0.5 | 样本不足或方差过大 |
| 决策数 | > 0 | **恒为 0 = 插件在跑但没生效**，不是「没有问题」 |
| `counters.skippedSubagentDecisions/Samples` | 观测项 | 子代理被正确隔离；若为 0 且确实跑过夜梦/进化，说明 `meta.origin` 没传到（范围隔离失效） |
| `counters.selfModelUnmapped` | 应远小于决策数 | 持续增长 = 域映射没配，self-model 协同等于没接上 |
| `counters.selfModelVetoes` | 观测项 | 跨子系统否决次数；持续很高说明本地 successRate 与能力图谱长期矛盾 |

常见「静默空转」的三种成因：
1. `mode: observe` —— 本来就不改写（先看审计确认方向）；
2. 指纹一直落在 L0 —— 看 `byLevel` 分布；
3. 会话里没有 `agent/inbox/inserted`（例如只有 steer/注入）—— 看 `counters.decisions`。

---

## 7. 已知限制

- **L3/L2 读侧查不到**：工具序列执行前未知，这是设计稿自己承认的结构性限制，不是 bug。
- **分位数是近似**：`p90 ≈ p50*1.4`、`p99 ≈ p50*1.96`，不保留原始样本。长尾敏感时需改成滚动保留近 N 条。
- **usd 默认不估**：没有价目表就不写费用字段（记 0 会被下游当真实成本）。
- **纠正率只在窗口内判**：下一 turn 的用户消息若超过 10 分钟之后才来，不计纠正（避免把隔天的新任务当成纠正）。
- **pre-step 决策滞后一步**：由宿主冻结 selection 的时机决定，无法绕过（见 §2.1）。
- **多进程不安全**：单实例假设。同一 `$DSH_HOME` 跑两个 dsh 进程会互相覆盖先验（原子写保证不写坏，但会丢更新）。
- **self-model 协同依赖手工映射**：域是粗粒度的（integration/other/unknown），自动推断会造假精度，所以 `domainHints` 必须人配；不配就是「查了但没结论」，`unmapped` 计数会如实暴露。
- **子代理默认不受管**：这是刻意的。要让夜梦/进化也走预算，得先说服自己「省下的钱值得用提案质量换」，再显式打开 `scope.includeSubagents`。

---

## 8. 自检

```bash
node --test "test/*.test.mjs" test/smoke.mjs   # 76 条
node test/smoke.mjs                            # 退出码 0
bin/plugin-check.sh plugins/agint-budget-prior
node bin/check-wiring.mjs        # 需 DSH_HOME；busRefs=0 已在 docs/wiring-exemptions.json 登记
```

> 测试临时目录落在插件下 `.tmp-test/`（已 gitignore），**测试不删除它**：
> 本机沙箱的 SAFE_DELETE 钩子按轮累计删除数，测试为了清理去删会让同轮其它插件的测试变红。
> 要清理人工执行 `rm -rf plugins/agint-budget-prior/.tmp-test`（或按 sandbox 规则加阈值）。
