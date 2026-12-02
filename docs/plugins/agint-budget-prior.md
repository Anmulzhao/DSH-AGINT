# agint-budget-prior — 预算先验（测试时计算分配）

> 设计稿：`docs/DSH预算先验插件设计方案.docx` v1.0（2026-12-02）。
> 本文是插件规格摘要与**偏离记录**；实施细节、配置全量、运维判读见插件 `README.md`。

## 定位

层归属：**E（进化层）** —— 把「这类任务过去花了多少」沉淀成先验，下一轮同类请求按先验选档位。
判据：消费宿主原语（`session/event` / `agent/pre-step` / `agent.model.select()`），
不自读会话日志、不自建 token 计量、不自建调度 ⇒ 不属宿主层重复建设。
裁决记录见 `docs/capability-boundary.md` §2。

家族位置（v0.1.1）：`agint-family-panel` 的 `governance`（调度与治理）组，与
`agint-metrics` / `agint-tool-stats` 同列 —— 它是**观察面 + 代价策略**，不是进化闭环的因果节点。

不做的事（设计 §2.2 非目标）：不判断语义难度、不改写消息、不干预工具执行、
不跨工作区学习、不承担计费。

## 接线

| 方向 | 挂载点 | 分发 | 说明 |
|---|---|---|---|
| 写先验 | `session/event`（过滤 `turn/start` / `tool/call` / `assistant/message` / `turn/end`） | emit | turn 是完整执行单元，到结束才知道总消耗；持久化事件重启后可重放 |
| 读先验 A | `agent/inbox/inserted` | emit | 新提示入队，step 尚未固化 ⇒ 改动落到本 turn 第一个 step |
| 读先验 B | `agent/pre-step` | **waterfall（必须 next）** | 同 turn 后续 step；此处做的选择从**下一 step** 生效 |
| 决策留痕 | 读取路径内同步落盘 | — | 决策与生效同处，不会「记了但没生效」 |

### ⛔ 与设计稿的必要偏离：读取路径不挂 `agent/request`

设计稿 §5.2 把读取路径定在请求组装位点（`agent/request` 瀑布）改写 `model` / `reasoningEffort`。
本机 host `@deepseek-ai/dsh@0.2.2-rc.5` 上这条路**不通**：

- 事件文档已标 `@deprecated ... do not add new listeners`
  （`dsh-agent/lib/types/runtime-types.d.ts:352`）；
- 运行期硬约束：agent-loop 在 `model` / `provider` / `reasoningEffort` 与 step 准备时
  固化的 selection 不一致时**直接 throw**（`dsh-agent-loop/lib/index.js:1013-1014`）。

⇒ 改用宿主唯一支持的 `agent.model.select()`（`runtime-types.d.ts:63`）。
代价：`pre-step` 里的选择滞后一步生效，审计 `detail.effectiveFrom` 显式标注。

其余偏离（首个样本直接初始化、`tiers.*.model` 默认 null、按档位反推当前等级）
见 README §2。

## 数据流

```
agent/inbox/inserted ─┐
agent/pre-step ───────┴→ 指纹(执行前特征) → readKeys(L1)
                          → lookupWithFallback → override? → 三重安全阀
                          → agent.model.select()（仅 apply 模式）
                          → audit/YYYY-MM-DD.jsonl 一行

session/event(turn/end)
  → 样本（tokens / latency / steps / toolSequence / endReason / retried）
  → 三层先验各 EWMA 一次（L3/L2/L1）
  → 下一轮用户消息若像「纠正/要求升级」→ 回推 userCorrectionRate / upgradeRate
```

## 安全边界

| 保护 | 口径 |
|---|---|
| 冷启动禁降级 | `sampleCount < coldStartSamples` ⇒ 推荐恒为 strong，且 `coldStart` 标记直接拦在决策层 |
| 置信度门控 | `confidence < confidenceThreshold` 只记审计（`low_confidence_hold`） |
| 单向棘轮 | 降级额外要求 `successRate > 0.9` 且 `userCorrectionRate < 0.05` 且不在 `neverDowngradeSkills` |
| 人工优先 | `overrides.json` 命中即压过统计；用户手选模型（不在 tiers 里）不覆盖（`user_override`） |
| 范围隔离 | 子代理（`meta.origin==='subagent'` / `meta.parentSession`）默认不读不写；8 个 AGINT 插件会 `agents.create()` 起子代理，它们的任务书最易命中 L0 |
| 跨子系统否决 | 降级前查 `agint.selfModel.snapshot()`；域判定 `vetoStatuses` 且 `confidence>=minConfidence` 才否决（`self_model_veto`）。无映射 fail-open 并计 `selfModelUnmapped` |
| 故障隔离 | 两个监听器与所有落盘都 try-catch；读路径异常返回原配置，插件错误不上抛主链路 |
| 可逆 | `mode: observe` 即停用；运行期 `setMode` / `setEnabled` 应急；自己写过的选择会被还原（`restored_baseline`） |

## 现状（2026-12-02）

- 版本 0.1.1，`mode: observe`（只审计不改写），`tiers.*.model = null`（只调档位）。
- v0.1.1 三条入族修正：子代理隔离、`blocked` 不计 successRate（改独立 `blockedRate`）、
  self-model 跨域否决。见 `CHANGELOG.md`。
- 自测：`node --test "test/*.test.mjs" test/smoke.mjs` → 76 条全绿。
- 上线路线（设计 §12）：P0 观察一周 → P1 建库（非兜底命中率 ≥30%）→ P2 切 apply → P3 演进。
