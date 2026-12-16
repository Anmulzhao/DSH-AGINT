# Changelog — agint-population

## 未发版（2026-12-13）— 上下文瘦身：摘除 1 条零调用工具

**改动**：模型面摘除 population_evaluate。注册代码保留为注释（标记「2026-12-13 上下文瘦身」），恢复 = 取消注释。
`manifest.spec.cordis.tools` 同步摘名。service、事件钩子、render 均未改动。

**依据**：2026-09-03 ~ 12-12 共 982 个会话、32,171 次工具调用统计，该组工具零调用。
**验证**：`node --check` 通过；本插件测试全绿；`test/preset-rows-import.test.mjs` 与 `bin/check-patch-yaml.mjs` 通过。
## 0.6.6 (2026-10-31) — fixate 的「hash 校验」是装饰：改用真服务 `mutator.getCommit` 记凭据

**纯接线修正，零 FROZEN schema 变更。**

### 原来那段是三处都对不上

```js
if (mutator && typeof mutator.commit?.get === 'function') {   // ① 服务不存在
  commitInfo = await mutator.commit.get({ commitId: v.commit_id });  // ② 键也不对
}
...
writeTrafficLog(..., { commit: commitInfo?.preimageHash || null });  // ③ 拿 hash 当 commit 号
```

1. `mutator.commit` 是**裸函数**，没有 `.get` 属性，全仓也没有 `getCommit` ⇒ 条件恒 `false`，
   整段静默跳过。测试还用 `commit: { get: fn }` 的假 mock 把它喂绿（K115）。
2. `variants.commit_id` 存的是 **`proposal.id`**（ingest 发生在 commit **之前**），
   按 `commitId` 查永远查不到。
3. `VariantSchema`（FROZEN）**没有 `preimageHash` 字段** ⇒ 没有可比对的另一方；
   而且拿到的值只写进 traffic log 与记忆文案，**全文没有一次 `if` 比较**。
   ⇒ 它不是校验，是装饰。

### 改动

- 改调真服务 `agint.mutator.getCommit({ proposalId: v.commit_id })`（mutator 0.6.13 新增）。
- traffic log 的 `FIXATE` 行改为 `{ commit: commitId | null, proposalId, preimageHash: … | null }`
  —— ⛔ 不再拿 `preimageHash` 当 commit 号，也不拿 proposalId 冒充 commitId。
- 记忆文案：`commit <commitId | 'unavailable'>，proposal <proposalId>`。
- 服务在但查不到时**不阻止固化**（它只是记录，不是闸门），`commitInfo` 如实为 `null`。

### 未做（需要动 FROZEN schema，另立一批）

「preimage 不符 ⇒ 拒绝固化」：要先给 `VariantSchema` 加 `preimage_hash`、并处理存量
variant 的空值。现在没有这个字段，任何「校验」都只能是假的。

### 验收

- `test/services.test.mjs` 21 条（含新增「查不到凭据 → 仍固化且 commitInfo=null」）
- `test/e2e.mjs` 7 条（断言改的是**入参**：必须传 `proposalId`，不是 `commitId`）
- 其余 5 个测试文件不变：fitness 13 / ingest-rules 15 / smoke 5 / states 19 / storage-and-policy 10

---

## 0.6.4 (2026-10-06) — recordFailurePattern 假成功修复（立项 B-2）

- 旧写法 `id: evo.addFailure(...)` 未 await：`written:true` + `id=Promise`（恒 truthy）
  ⇒ 上层 `Boolean(fp?.id)` 永真，谎报「失败模式已入库」；异步拒绝逃过 catch。
- 改 async + await，`id` 取解析后 entry.id；4 个调用点全部补 await（含两处 REJECT 前的
  fire-and-forget，现在真写入后才抛业务错）。82/82 测试过。

## v0.6.3 — 2026-10-05 — fixate 落记忆 notify 实装 + 删两条补不了的悬空声明

**起因**：家族面板 0.2.4 起把「manifest 声明消费（`consumes` ∪ `optionalInject`）里、代码从不取用」
的键列为悬空声明。本插件被点名三条：`agint.diagnosis` / `agint.qualitySandbox` / `agint.memory`
（README 的软依赖表原本写「6 个」，代码实际只取 3 个）。老板拍「补接线」，逐条查接口后分三种处理：

### 实装（Added）

- **`agint.memory.write()` notify**（README 软依赖表里那条 `write()`（notify）落地）：
  `fixate` 在固化落库、同 scope 对手置 FROZEN_OBSERVE 之后，落一条 `type=decision` 的记忆
  （内容 = 变体 id + hash 校验拿到的 preimageHash + 被冻结的同 scope 变体清单）。
  - 新增内部函数 `notifyFixateMemory()`（`lib/index.js`，紧跟 `recordFailurePattern`）。
  - `fixate` 返回值新增 **`memory: { written, id? , reason? }`** —— 加法字段，老调用方不依赖它。
  - id 用稳定值 `population-fixate-<variant_id>`，重复固化走 memory.write 的 upsert 分支，不堆同义条目。
  - **软降级三条**：服务缺位 → `{written:false, reason:'agint.memory unavailable'}`；
    `write()` 抛错 → 带回原因；两者都**不回滚、不改写固化结果**（固化在前，记忆补写是事后的事）。
  - 测试：`test/e2e.mjs` 场景 2 加 5 条断言（落一条 / type / 内容带变体与 hash / id 稳定），
    新增场景 2b 覆盖缺位与抛错两条降级路径（`ℹ pass 7 / fail 0`）。

### 删声明（Removed，两条补不了的）

- ~~`agint.diagnosis` — `annotate()`（溯源；可选）~~ —— **接口对不上，不是漏接线**：
  `annotate(input)` 硬要求 `failureId`（`plugins/agint-diagnosis/lib/index.js:191-193`），
  而 fixate 是成功路径，没有 failure 可标注。溯源链本来就已闭上：本插件失败侧走
  `agint.evolution.addFailure()` 落 failure_pattern（`lib/index.js:71-81`），diagnosis 侧再按
  failureId 反查该表做标注（`agint-diagnosis/lib/index.js:196-207`）。再加一条直连是绕开那层，
  且 `diagnosis annotate 系` 在 AGENTS.md 边界段点名属写工具 ask 门禁面，不该由本插件自动触发。
- ~~`agint.qualitySandbox` — `runSmoke()`（可选 verify）~~ —— 接进 ingest 就是准入闸：
  会把「可选校验」变成能 REJECT 的前置条件，改变 ingest 语义。要做需先定「沙箱失败算不算拒」，
  属新设计，不在契约清理里顺手加。

**非破环性**：Service 签名与存储 schema 均未变；`fixate` 返回体只增字段。README「软依赖」表
与 `lib/index.js` 头注释同步改为 5 个（mutator / qualityPolicy / memory / evolution / eventBus）。

## v0.6.2 — 2026-08-26 — Sprint 9 收口

**首次发版**（起步阶段，N=3 — D3）。

### 新增（Added）

- **6 个 Service**（设计稿 §七.2 + §三）：
  - `agint.population.ingest` — 摄入变异体（前置校验 expectedEffect/rollbackCondition + Policy Gate + 1% 起步流量 + 谱系记录）
  - `agint.population.promote` — 阶梯式晋升（NEW 1% → OBSERVING 5% → PROMOTING 20% → EXPANDING 50% → FULL 100%）
  - `agint.population.cull` — 淘汰（强制 mutator.rollback + 写 failure_pattern tag=population-cull）
  - `agint.population.fixate` — 固化（mutator.commit.get hash 校验 + baseline 更新 + 同 scope 其余 → FROZEN_OBSERVE）
  - `agint.population.rollback` — 紧急回滚（强制 mutator.rollback + 写 failure_pattern tag=population-rollback）
  - `agint.population.stats` — 种群总览（host-side dashboard）

- **8 个 host-side 辅助 Service**：
  - `agint.population.evaluate` — 暴露 fitness 函数 供单测
  - `agint.population.recordEvaluation` — 评估 + 写 fitness_history + 更新 variant
  - `agint.population.limits` — LIMITS 100/500/500/50
  - `agint.population.config` — 当前配置（可被 updateConfig 原地改）
  - `agint.population.updateConfig` — 配置调参入口
  - `agint.population.checkLimit` — 上限检查 helper

- **4 张数据表**（设计稿 §二.2）：
  - `variants` (≤100) — variant_id / commit_id / **parent_variant_id（谱系树）** / mutation_kind / source / atomic_scope / payload / expected_effect / rollback_condition / policy_decision / stage（11 值）/ traffic_pct / fitness_score / **fitness_detail（含 HARM 4 维）** / generation / consecutive_pass / timestamps
  - `fitness_history` (≤500) — variant_id / generation / score / dimensions（含 HARM 4 维 H/A/R/M）/ sample_count / evaluated_at
  - `traffic_log` (≤500) — variant_id / from_pct / to_pct / reason（7 值）/ trigger / changed_at
  - `generation_log` (≤50) — generation / active_count / culled_count / fixed_count / avg_fitness / created_at

- **6 维适应度函数**（lib/fitness.js，设计稿 §四.2）：
  - success_rate (0.25) / error_rate (0.15) / latency_p99 (0.10) / token_cost (0.10) / **safety (0.30)** / user_satisfaction (0.10)
  - safety 硬门控（D9）：safety<0.5 或 violations>0 → 整体 fitness=0
  - user_satisfaction 缺失 → 权重从 success_rate + safety 重分配
  - FROZEN FitnessDimensionsSchema（raw / normalized / weights / gates / harm）

- **HARM 4 维映射**（lib/fitness.js computeHARM）：
  - H (Homogeneity) = `1 - σ(variant_norm) / σ(baseline_norm)`
  - A (Alignment) = safety_score
  - R (Reduction) = token_cost_score
  - M (Mutability) = `0.6 × success_rate_norm + 0.4 × user_satisfaction_norm`

- **11 阶段状态机**（lib/states.js，设计稿 §六）：
  - 入口：PENDING_REVIEW（Policy Gate 暂挂）
  - 阶梯：NEW → OBSERVING → PROMOTING → EXPANDING → FULL → FIXED
  - 旁路：REJECTED / CULLED / ROLLED_BACK / FROZEN_OBSERVE
  - checkPromote（阶梯晋升判定）/ nextLadderStage / ladderForStage / trafficForStage
  - shouldCull / shouldEmergencyRollback / shouldGlobalRollback / decideFrozenOutcome / findSameScopeCompeting

### 决策落地（11 项 D1-D11）

| ID | 决策 | 落地位置 |
|----|------|---------|
| D1 | 加权多维评分 | lib/fitness.js (evaluate) |
| D2 | 阶梯式流量递增 | lib/states.js (STAGE_LADDER) + lib/schema.js (STAGE_LADDER) |
| D3 | 起步 N=3 → 放宽 N=20 | lib/schema.js (DEFAULT_CONFIG.capacity=3, elite_k=1, cull_m=1) |
| D4 | 连续 3 周期达标 | lib/index.js (fixate.consecutive_pass ≥ fixation_periods=3) |
| D5 | Elitism + Truncation | lib/index.js (cull 选中最低分) |
| D6 | Policy Gate 置于 Ingest | lib/index.js (ingest 调 qualityPolicy.decide) |
| D7 | 保底基线 ≥ 20% | lib/schema.js (DEFAULT_CONFIG.baseline_min_traffic=20) |
| D8 | mutator 实装 | ✅ 2026-08-26 已实装（不在本 PR 范围） |
| D9 | safety 0.30 + 硬门控 | lib/fitness.js (DEFAULT_WEIGHTS.safety=0.30 + safetyHardGateBreached) |
| D10 | 同 scope 冻结观察 | lib/index.js (fixate 标记 FROZEN_OBSERVE) + lib/states.js (decideFrozenOutcome) |
| D11 | Cull 强制 rollback | lib/index.js (cull.doMutatorRollback) + lib/index.js (rollback) |

### 配置项（设计稿 §十，13 + 1 = 14 项）

```json
{
  "capacity": 3, "generation_interval_days": 7, "elite_k": 1, "cull_m": 1,
  "cull_threshold": 0.3, "fixation_periods": 3, "min_samples": 50,
  "baseline_min_traffic": 20, "same_scope_max": 3, "review_timeout_hours": 72,
  "min_random_ratio": 0.20, "global_rollback_threshold": 0.5,
  "frozen_observe_generations": 1, "frozen_observe_ratio": 0.9
}
```

### 测试（88 用例 + 5 E2E 场景）

| 文件 | 用例 | 状态 |
|------|------|------|
| `test/smoke.mjs` | 5 | ✅ 5/5 PASS |
| `test/fitness.test.mjs` | 13 | ✅ 13/13 PASS（6 维归一化 + gate + HARM + 硬门控） |
| `test/states.test.mjs` | 19 | ✅ 19/19 PASS（11 阶梯 + 晋升 + 冻结 + 紧急回滚） |
| `test/services.test.mjs` | 20 | ✅ 20/20 PASS（5 Service 端到端 + stats + recordEvaluation） |
| `test/ingest-rules.test.mjs` | 15 | ✅ 15/15 PASS（边界 + 3 类 source + 3 类 mutation_kind） |
| `test/storage-and-policy.test.mjs` | 10 | ✅ 10/10 PASS（pack/unpack + lifecycle + config） |
| `test/e2e.mjs` | 6（5 场景 + 1 汇总） | ✅ 6/6 PASS（设计稿 §十一 E2E 全覆盖） |

### 验证

- ✅ `./bin/plugin-check.sh plugins/agint-population` — 0 fail / 2 warn（warn 是缺 README/CHANGELOG，已补）
- ✅ L0-frozen grep 0 命中（`agint.qualityContract.*` / `agint-quality-contract` / `agint_quality_contract`）

### 偏离设计稿

| 偏离 | 偏离原因 | 老板拍板风险 |
|------|---------|-------------|
| **行数预算超 ≤400 行**（实测 lib ~1300 行，含 JSDoc ~1000 行 code） | 4 表 FROZEN schema + JSDoc 详细 + 5 Service 业务路径分支 + 6 维适应度 + HARM 4 维计算 + 11 阶梯判定 — 不可压缩 | **已遵循 Sprint 8 老板拍板（2026-08-25 "设计稿硬门槛不用考虑"）** |
| **DEFAULT_CONFIG 14 项**（设计稿列 13 项） | 子任务 #7 增补 `min_samples`（合理衍生项，与 sprint 7/8 同体例） | 0 风险（增项，无破环性） |
| **`mutator.rollback` 失败时 cull 仍完成**（设计稿 §三.6：失败应升级 P0 告警但未说是否阻断） | 设计意图解读："失败告警 + 后续阻塞"vs "立即抛错"。当前实现：cull 继续完成 + 记录 rollbackError + 写 failure_pattern + 失败信息便于 host-side dashboard 告警。 | **低风险**：符合"rollback 失败 → 告警"语义。如要 strict 抛错可后续补丁 |
| **`checkPromote` 使用 current stage 的 fitness_threshold + consec_required** | 设计稿 §五.1 表"晋升条件"含义模糊（描述"当前阶段"还是"下一阶段"？）。当前解读：每阶段有"晋升条件"，满足当前阶段条件 → 升下一阶梯（更直观）。 | **低风险**：与 Sprint 8 mutator 的"当前阶段能力"语义一致 |
| **HARM.H 公式 = `1 - σ(score)/σ(baseline)`**（设计稿字面） | 公式方向经实测验证**正确**：identical（σ=0）→ H=1（高同质）；divergent（σ=σBase）→ H=0（低同质）；与设计稿命名"H (Homogeneity)"完全对齐。Codex 阶段曾误判为"identical→H=0"，已在 Sprint 9 收口前修正。 | **0 风险**：实现与设计稿命名语义一致 |
| **FROZEN 字段 fitness_detail 合并原 fitness_history.dimensions**（设计稿 §二.2 修订说明） | 设计稿明确：消除双写一致性风险。 | 0 风险（设计稿 §修订说明） |

### 已知瑕疵

1. **行数预算超 ≤400 行**（见上表偏离）
2. **`checkPromote` 用 current stage 而非 next stage 的 consec_required**（见上表偏离）
3. **HARM.H 公式语义反转**（见上表偏离；Sprint 9 收口前已修正为 0 风险）
4. **`mutator.rollback 失败容忍 cull 完成`**（见上表偏离）
5. **`safety_violations_total` 累加逻辑在 `recordEvaluation` 而非 `rollback`** —— 紧急回滚路径不主动累加，仅 `recordEvaluation` 路径累加
6. **`fail.rollback()` 抛出时 cull 结果的 `rollback` 字段为 `null`** — 当前实现 catch 后 rollbackResult=null（cull 不抛错）；如要严格 D11 必须抛错则需调整
7. **`stats.active` 不含 PENDING_REVIEW**（与 `listActiveVariants` 同语义）

### 下次衍生 TODO

- mock ctx 工厂下沉到 `eval/scenarios/mocks/agint-population-ctx.mjs`（与 Sprint 7/8 同沿用 TODO）
- Sprint 10：跨代遗传/交叉 + 自适应权重 + 多种群隔离
- Sprint 11：变异体谱系图可视化 + 人工反馈闭环
- Sprint 12：多臂老虎机流量分配 + 适应度漂移检测
- 容量从 N=3 放宽至 N=20（Sprint 9 验证闭环后）
- 6 个额外 API 端点（GET /population/{id} / {id}/fitness / {id}/traffic / generations / PUT /population/config / POST /population/select）— Sprint 10

---

*下一步：老板 review 后由 `bin/safe-update.sh mount-patch` 拍快照 + `bin/safe-update.sh restart` 重启后挂载到顶层 cordis.patch.yml。*
