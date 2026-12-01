# 2026-11-17 evolution 重试风暴复盘

> 只读复盘。数据源：`AGINT-data/storages/agint_event_bus.json` +
> `AGINT-data/storages/agint_event_bus/events/`（双源按 `envelope.id` 合并去重），
> topic `evolution.cycle.summary`，`occurredAt` 前缀 `2026-11-17`，共 **33 条**。
> 复算命令：`DSH_HOME=<AGINT-data> node bin/evolution-cohort-report.mjs`。

## 一、结论先行

1. **这不是「一天里失败了 33 次」，是 6 小时 41 分里四段不同故障串在一起。**
   33 条里没有任何两条是同一个根因的独立复发：类型 4 类，时间上首尾相接或重叠。
2. **33 这个数字本身是重试放大的结果，不是故障规模。** cron 节奏中位间隔 601s，
   一段持续 40 分钟的问题会被记成 4~5 条。把它当 33 个独立负样本算成功率，
   等于用「重试次数」衡量「系统健康度」——两者方向相反。
3. **按轮次段（1800s 合并）算，这一天是 5 段失败**，其中 2 段是环境问题、
   2 段是 provider 问题、1 段是自家的 PENDING 闸门自锁。
4. **四段里只有一段是「进化能力」问题**（TypeError）。其余三段都不该记在
   闭环成功率的账上——这也正是 L1 口径必须先分层的理由。

## 二、时间线（UTC）

| 时段 | 时长 | 条数 | 症状 | 归类 |
|---|---:|---:|---|---|
| 11:26:22 ～ 12:30:33 | 64 min | 12 | `transaction construct: llm unavailable: llm error: Cannot read properties of undefined (reading 'id')` | 自家代码缺陷 |
| 14:58:47 ～ 14:58:57 | 10 s | 2 | `agent has no active runtime owner` | 宿主运行时 |
| 15:11:24 ～ 17:05:45 | 1 h 54 min | 5 | `propose: atomicScope='prompt' 已有 PENDING proposal（id=05d2cddd…）` | 自家闸门自锁 |
| 15:28:03 ～ 18:07:57 | 2 h 40 min | 12 | `construct: LLM stopReason=error (provider=minimax-cn model=MiniMax-M3.1-Flash …)` | provider |
| 16:18:38 ～ 16:59:57 | 41 min | 2 | `llm error: timeout after 600000ms` | provider / 超时配置 |

provider 分布：`minimax-cn` 11 次、`workbuddy` 1 次（`hy4flash-free`，9.2s 即失败，
与 minimax 的 32~43s 失败形态不同 —— 后者像「生成到一半被掐」，前者像「入口即拒」）。

## 三、四类根因

### ① `reading 'id'` ×12 —— 自家代码缺陷，却被当偶发重试

- 症状串是 `Cannot read properties of undefined (reading 'id')`，被包成了
  `llm unavailable`，实际是 construct 路径里某处对 `undefined` 取 `.id`。
- **放大机制**：`classifyFailureKind()`（`driver/lib/index.js`）对未匹配任何
  `DETERMINISTIC_FAILURE_PATTERNS` 的文本一律返回 `transient` ——「宁可多烧一次
  token，也不要把偶发判成死刑」。这条默认本身是对的，但它让**代码缺陷**享受了
  偶发失败的待遇，连试 12 次、64 分钟。
- 待办：给这类 TypeError 加一条确定性判据（或至少降级为「需人看」而不是重试）。

### ② `no active runtime owner` ×2 —— 宿主运行时

- 两次相隔 10 秒，说明是同一时刻的两次尝试，不是持续故障。
- 典型成因：宿主重启/子代理运行时被回收后，任务仍持有旧 owner 引用。
- 属宿主侧，AGINT 只能兜底（判成 env-blocked 而不是继续重试）。
  当前 `agint-executor/lib/verdict.js` 的 `INTERRUPTED_PATTERNS` 已覆盖同类，
  本条串未列入 —— 待补。

### ③ 同 scope PENDING 自锁 ×5 —— 自家闸门，已在本次修掉

- `05d2cddd` 于 **15:11:23.818Z** 由这一轮的第一次 `propose` 自己创建；
  **0.6 秒后**同一轮的第二次 `propose` 就被它挡住，此后 15:24 / 16:30 / 16:39 / 17:05
  连续 4 次撞同一条，持续 **1 小时 54 分**。
- 根因是「唯一索引 + 无过期」：规则本身（同 scope 只允许 1 条 PENDING）没错，
  错在没有出口。被挡方还看不出它挂了 5 分钟还是 5 天 —— 旧错误串只有 id。
- **已修**（`agint-mutator` 0.7.1）：TTL 回收（默认 24h）+ 错误串带年龄 +
  回收写 finding + 结果外送供 driver 广播。

### ④ provider `stopReason=error` ×12 + 600s 超时 ×2 —— 上游

- 12 次里 11 次是 `minimax-cn / MiniMax-M3.1-Flash`，失败耗时常在 32~43s，
  形态是「生成中途被掐」而不是连不上。
- 另有 2 次 `timeout after 600000ms`（10 分钟），与 120s 超时那批（10-28）
  不是同一代配置。
- 待办：provider 失败要区分「可换模型重试」与「本窗口内不可用」，不要让同一个
  provider 在同一小时内被重试 11 次。

## 四、为什么会被记成 33 条（两层放大）

1. **cron 节奏**：evolution 的重试间隔中位数 601s。一段 40 分钟的问题 ⇒ 4~5 条记录。
   实测 33 条的最小间隔 10s、最大 8894s，明显是两个节奏叠在一起。
2. **`classifyFailureKind` 默认 transient**：执行器不会把未识别的失败判成确定性失败，
   于是一条本该「停下来等人看」的代码缺陷被反复重试。

⇒ 结论：**成功率的分母必须先做轮次去重，再做分层（环境 / provider / 能力）。**
`bin/evolution-cohort-report.mjs` 已实现去重（1800s 阈值，附 600/1800/3600 敏感性）；
分层尚未做，属于口径待修项。

## 五、本次已修 / 未修

| 项 | 状态 |
|---|---|
| 同 scope PENDING 自锁（③） | ✅ 已修：mutator 0.7.1 TTL 回收 + 结构化错误 + finding 留痕 |
| 被拒提案在总线无痕（05d2cddd 表里 REJECTED、总线 0 条） | ✅ 已修：driver 0.11.2 发 `evolution.mutation.rejected` |
| 成功轮次不发 summary（分母缺口的根因） | ✅ 已修：driver 0.11.1 |
| 粘性 `lastError` 污染每一轮判定 | ✅ 已修：driver 0.11.1 本轮/粘性分离 |
| TypeError 当偶发重试（①） | ⬜ 未修：需补确定性判据 |
| `no active runtime owner` 归 interrupted（②） | ⬜ 未修：executor 的 patterns 待补 |
| provider 失败不区分「换模型重试」（④） | ⬜ 未修：需要 provider 选择策略 |
| L1 分层（环境 / provider / 能力） | ⬜ 未修：口径待修项 |

## 六、复验判据

- 同类 PENDING 冲突再现时：应看到 `pending-ttl-reclaimed` finding，且若超 24h
  应能提出新提案；冲突串里应带「已挂 Nh」。
- policy 拒绝再现时：`agint_mutator.json` 里该条为 REJECTED 的同时，总线应有
  1 条 `evolution.mutation.rejected`。
- 下一次跑 `bin/evolution-cohort-report.mjs`：`exitReason` 应出现
  `committed` / `resolved-without-commit`（此前 50 条里一条都没有）。
