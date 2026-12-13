# Changelog — agint-mutator

## 未发版（2026-12-13）— 上下文瘦身：摘除 1 条零调用工具

**改动**：模型面摘除 mutator_logMetric。注册代码保留为注释（标记「2026-12-13 上下文瘦身」），恢复 = 取消注释。
`manifest.spec.cordis.tools` 同步摘名。service、事件钩子、render 均未改动。

**依据**：2026-09-03 ~ 12-12 共 982 个会话、32,171 次工具调用统计，该组工具零调用。
**验证**：`node --check` 通过；本插件测试全绿；`test/preset-rows-import.test.mjs` 与 `bin/check-patch-yaml.mjs` 通过。
## 0.7.1 (2026-12-01) — PENDING 不再永久占位：TTL 回收 + 状态推进结果外送

**修的是死锁，不是性能。零 FROZEN schema 变更，零默认行为变更（TTL 24h，置 0 即回旧行为）。**

### 背景：唯一索引 + 无过期 = 一个 scope 被一条烂提案锁死

`propose` 的第 8.5 步是唯一索引校验（设计稿 §二.6 v2：同 `atomicScope` 只允许 1 条
`status='PENDING'`）。这条规则本身没问题，问题是它**没有出口**：PENDING 只会被
commit/recordExternalCommit 推进成 COMMITTED/REJECTED，而一条没人处理的 PENDING
既不会过期也不会被清理。

生产实证（2026-11-17）：`05d2cddd` 于 15:11:23.818Z 自建，0.6s 后同一轮的第二次
`propose` 就被它挡住；此后 15:24 / 16:30 / 16:39 / 17:05 连续 4 次尝试全部撞同一条，
持续 ≥2 小时。期间 curriculum 与 self-model 的 prompt 类提案一条都提不出来，而
`evolution.cycle.summary` 里只留下「gate: 已有 PENDING proposal」——
被挡的一方看不出它挂了 5 分钟还是 5 天，`agint-executor` 据此判 `not-actionable`
永久放弃。

### ① TTL 回收（`lib/storage.js: selectStalePending`）

- `propose` 撞到唯一索引时，先把同 scope 下**超过 TTL** 的 PENDING 置 `REJECTED`，
  再判一次。没超时的一条都不动。
- TTL 由 `AGINT_MUTATOR_PENDING_TTL_H` 控制，默认 **24h**；`0` 或负数 = 关闭回收（旧行为）。
- ⛔ `createdAt` 解析不出来 ⇒ **不回收**（宁可继续挡住，也不冒「回收了正在执行的提案」的险）。
- 回收写一条 `pending-ttl-reclaimed` finding（`severity: warn`）到自有 findings 表：
  状态改了却没人记得为什么改，就是第二次 `05d2cddd`。

### ② 错误串带年龄 + 结构化字段

- 现在的串：`已有 PENDING proposal（id=…，已挂 12.4h，TTL=24h）`——旧串只有 id，
  被挡方无法判断这是瞬态还是死锁。
- 抛出的错误带 `pendingConflict` / `expiredProposals` 两个字段，调用方**不必**匹配文本。
- 成功回收时，返回对象带 `reclaimedPending`（只在真回收过时出现），由 driver 广播。

### ③ 状态推进结果外送

`recordExternalCommit` 此前只改表不回报。现在返回 `proposalStatus`（推进到的状态，
查不到提案时不带该字段）——driver 据此发 `evolution.mutation.rejected`。
生产 `05d2cddd` 表里 REJECTED、总线 0 条，就是缺这一根线。

### 验证

- `test/propose.test.mjs` 20/20（新增 2 条：过期回收 + 未过期仍挡住且带年龄）
- `test/v2-patch.test.mjs` 10/10（新增 2 条：只挑同 scope 超 TTL、TTL=0/时间不可解析不回收）
- 其余 10 个 test 文件 + smoke 14/14 全绿

## 0.7.0 (2026-11-03) — W6：把 postimage 的「落地」和「验证」拆开，主工作区不再有未验证窗口

**纯新增 + 一个默认关闭的 config key，零 FROZEN schema 破坏（`AuditSchema` 只加可选字段）。**

### 背景：不是"用上新能力"，是修一个真实的并发窗口

`commit()` 原来的顺序是：

```
① 读 preimage → ② 直接写主工作区 postimage → ③ sandbox 验（子进程，30s 超时）→ ④ policy 决策
                                        → ⑤ REJECT 才把 preimage 写回去
```

②③ 之间 postimage **已经躺在主工作区里**，而谁都不知道它能不能过。这三十秒里：

- 另一个 agent 会话（本仓明确有并发写者）读到的就是未验证内容，它会把这当"当前代码"继续改；
- 人工 `git status` / 打包 / 部署脚本拿到半成品；
- 进程在这期间被杀（本机有前科：inspector fatal、SAFE_DELETE 拦收尾）⇒ 主工作区永久留下
  未验证内容，且 commits 表里**没有**这条记录 ⇒ `rollback()` 查不到 ⇒ 无凭据可回滚。

W6 把 ②③ 挪进一个宿主 Git worktree：验证期间主工作区**完全不变**，验过才写回。
窗口从"30 秒级"压到一次同步写。

### 改动

- 新增 `lib/worktree-isolation.js`：`runIsolatedWrite()` + `resolveInside()` + `disposeWorktree()` + `readHead()`。
- `commit()` 在写盘前插一段 `maybeIsolatedVerify()`；隔离成功 ⇒ 用 worktree 内的验证结果，
  并把 postimage 一次性写回主工作区；未启用/失败 ⇒ **原样走 v0.6.x 路径**。
- `Config` 新增 `worktreeIsolation`（默认 **false**）与 `worktreeBranchPrefix`（默认 `agint-mut/`）。
- `AuditSchema` 加**可选** `worktree: { isolated, baseCommit?, branch?, reason?, cleanupNotes? }`。
  只在开关打开时写：`isolated:false`（开了但降级，要读 reason）与"字段不存在"（根本没启用）
  必须可区分 —— 所以它不能是必填，必填还会让历史 commits 行解析失败。
- `.gitignore` 加 `.agents/`（worktree 服务的默认 checkout 根）。

### 四条边界（都不是可选项，逐条有测试钉住）

1. ⛔ `ctx.worktrees.create()` 会调 `workingDirectory.set(agent, path)` —— 它切的是
   **调用者 agent 的 cwd**（站源码 `dsh-experimental-worktree/lib/index.js:357`）。
   所以用完必须 set 回来，且**放在 finally 里**；拿不到 workingDirectory 服务时整个隔离
   直接放弃（建了换不回来比不建糟得多）。
2. ⛔ 服务**只有 `create()`，没有 remove/prune**，失败路径还明说 "Any created checkout and branch
   are retained"。所以自己 `git worktree remove --force` + `worktree prune` + `branch -D`，
   全程 best-effort：清理失败只进 `cleanupNotes`，不影响 commit 结果。
3. ⛔ 主工作区 HEAD ≠ worktree `baseCommit` ⇒ 拒绝隔离。preimage 是从主工作区读的，
   base 不同就意味着 worktree 里那个文件未必是 preimage，写回就是静默丢改动。
4. 路径护栏：`targetPath` 必须落在 worktree 内。`deriveTargetPath` 只产三种固定形态，
   但它是**字符串拼**的（`plugins/${pluginId}/prompts/${p.promptId}.md`），promptId 由 caller 给
   —— 不假设它干净。

### 验收

- 全量 **156/156**（新增 `test/worktree-isolation.test.mjs` 9 例）。
- ⛔ **四条阴性对照实测会红**（护栏没证明过会红等于没有护栏）：
  ① 拆掉 cwd 还原 → A1/A2 红；② 拆掉 baseCommit 比对 → A3 红；
  ③ 拆掉 worktree 清理 → A1/B1/B4 红；④ 强制关闭隔离 → **B1 红**（"验证期间主工作区还是 preimage"
  这条断言真的在测隔离，不是自证）。
- `plugin-check` exit 0 且**零 WARN**（顺带补了维度 5.5 要的 forward-slash 正向 + `../` 负向 case，
  这次是真的有路径要守，不是为消 WARN 而加）。
- `check-wiring` exit 0；`check-preset-parity` / `check-dsh-compat` 全绿。

### 线上默认值

`cordis.patch.yml` 里 agint-mutator 那行写 `worktreeIsolation: true`。
⚠️ 本机 dsh 是单 agent 会话，cwd 还原风险可控；并发会话场景要重新评估边界 1。
回滚：改成 `false`（或删掉 key）并重启 dsh，行为逐字节退回 v0.6.x —— 已用 B2/B3 用例钉住。

---

## 0.6.13 (2026-10-31) — 新增只读 `getCommit`：补一个「消费方以为存在、其实从来没有」的接口

**纯新增，零 schema / 零服务签名变更。**

### 背景：一个存在性探测撑了三个月的假校验

`agint-population` 的 `fixate` 一直这样写：

```js
if (typeof mutator.commit?.get === 'function') { … }   // 恒 false
```

`commit` 是裸 `async function commit(input)`，**没有 `.get` 属性**，全仓也没有 `getCommit`。
于是那段注释里写着「hash 校验」的分支从未执行，测试用 `commit: { get: fn }` 的假 mock 把它喂绿。

### 为什么给真服务键，而不是给 `commit` 挂一个 `.get`

cordis 的 service store 是扁平的：属性挂载只有在 `ctx.get('agint.mutator.commit')` 之后才存在，
`check-wiring` 的精确名字扫描扫不到它，manifest 的 `provides` 也无法声明它 ——
等于再造一个**门禁看不见的接口**。所以用 `agint.mutator.getCommit`。

### 为什么必须同时支持 `proposalId`

driver 路径的顺序是 propose → validate → `population.ingest` → commit。
`ingest` 在 commit **之前**发生，那一刻还没有 commitId，所以 `variants.commit_id`
存的是 **proposalId**。只支持按 commitId 查，等于让唯一的使用方永远查不到。

### 行为

```
agint.mutator.getCommit({ commitId } | { proposalId }) → CommitView | null
```

- 两个键至少给一个，都给时 `commitId` 优先，查不到再回落到 `proposalId`；
  两个都不给 ⇒ 抛错（查询必须有键，不许退化成「返回全表」）。
- **查不到返回 `null`，不抛**：ingest 早于 commit、被 policy 拒、记录被 prune 都是正常情形。
  抛错会逼调用方 `try/catch` 再吞掉，等于又把「没有凭据」伪装成「有凭据」。
- 只读：不写表、不碰文件系统、不做 hash 校验（比对语义在消费方，且需要
  `VariantSchema` 先有 `preimage_hash` 字段 —— 见 population 0.6.6 的「未做」段）。

### 验收

`test/get-commit.test.mjs` 7 条：commitId 命中 / proposalId 反查 / 落回 / 查不到 null /
缺键抛错 / **与 `recordExternalCommit` 双向对拍**（记账写进去的行必须读得回来）/
伞键与平铺键是同一引用。mutator 全量 12 个文件 **158 用例全绿**。

---

## 0.6.12 (2026-10-31) — 修 `table.entries()` 契约错配：状态机/唯一约束/回滚三处静默失效

**这是一次纯 bugfix，零 schema / 零服务签名变更。**

### 根因

`ctx.storageDomain` 的 `table.entries()` 返回的是 **`[key, value]` 元组迭代器**
（`dsh-storage-domain` 0.2.1-rc.3，`KvTableImpl.entries()` 实现为
`[...this.records.entries()][Symbol.iterator]()`），而本插件 6 处调用全部把它当
**扁平对象流**用（`entries().find(e => e.id === …)`）。

Node 22 的 **Iterator Helpers** 让 `.find` / `.some` 在迭代器上存在且**不抛错**，
于是「把元组当对象」变成纯静默错误：回调里的 `e.id` 恒 `undefined`，
表现为「查不到 / 判不重 / 约束不触发」，**没有任何异常**。

### 四处后果（全部在生产里静默发生了）

| 位置 | 症状 | 生产证据（2026-10-31 实读） |
|---|---|---|
| `propose` 的 `uniq_atomicScope_pending` | 同 `atomicScope` 的 PENDING 提案永不冲突 | `agint_mutator.proposals` 8 条**全是 `prompt/PENDING`** |
| `commit()` 读 proposal | 恒抛「proposalId 查不到」 | `commit` 生产零调用，因此从未暴露 |
| `recordExternalCommit` 幂等 + 状态推进 | 幂等恒失效；proposal 状态永不推进 | 8 条 commit 对应 8 条 **PENDING** proposal；`recorded` 一直为 true |
| `rollback()` 查 commits / proposal | 恒抛「commitId 在 commits 表里查不到」 | **A5 承诺的「driver 产出的 commit 可回滚」从未成立** |

### 改动

1. 新增 `rowsOf(t)`（`lib/index.js`，紧邻 `t_*` 取表函数）：`[...t.entries()].map(([id, v]) => ({ id, ...v }))`，
   6 处调用点全部改走它。
2. **测试 mock 一并修正为真实契约**（8 个 `test/*.mjs`）：原 mock 让 `entries()` 返回
   扁平 `{id, ...v}` 数组 —— mock 复刻了一个不存在的契约（K115），这正是这个 bug
   绿了三个月的原因。`record-external-commit.test.mjs` 的 `size` 也由构造时快照改成 getter。
3. 新增断言：记账 → 回滚闭环后 proposal 终态必须是 `ROLLED_BACK`
   （一次推进到 COMMITTED、再一次到 ROLLED_BACK ⇒ 证明「确实被推进过」，而不是巧合）。

### 验收

- `test/*.mjs` 11 个文件全绿：**151 个用例**（commit-rollback 21 / sources 22 / validate 23 /
  propose 18 / synth 16 / record-external-commit 13 / smoke 11 / rollback-transaction 10 /
  v2-patch 8 / synth-l0-loop 5 / diagnosis-subscribe 4）。
- `plugin-check agint-mutator` exit 0；L0 FROZEN 11 单元未变。

### 存量数据（必须配套回填，否则修完反而堵死）

修复后唯一约束**真的生效**，而存量 8 条 proposal 全是 `prompt/PENDING` ⇒ 下一次
`propose({atomicScope:'prompt'})` 会被第一条僵尸挡住。这 8 条在 `commits` 表里都有
对应 commit 且 `policyDecision=AUTO_DEPLOY` ⇒ 正确状态是 `COMMITTED`，回填后重启生效。

---

## 0.6.11 (2026-10-27) — 删掉悬空的 `agint.eventBus.publish` 消费声明

**纯声明清理，零代码改动。** `spec.cordis.consumes` 里的 `agint.eventBus.publish`
已无对应实现：唯一发布点 `publishMountRequest` 在 `c1f7d95`（2026-10-23，方案 B
空壳清理）连同 `ctx.provide` 全名键一并删除，当时漏了这一条声明。

为什么删而不是补实现（三条，与 09-20 的判定同源）：

1. `mount.requested` 的发布方是 `agint-mount` 自己（`orchestrator.js` 十处真实调用点）；
   mutator 再发一条，同一件事在总线上会出现两条，订阅方无法区分来源。
2. 本服务的语义前提是「mutator 主动发起挂载请求」，而现在这条链路走的是
   `agint.mutator.synthForProposal` → `agint-mount.request` 直连（部署桥），
   真正需要请求挂载时由 mount 统一发事件。
3. 全仓 grep 零 `publish` 调用点 —— 声明留着只会让
   `test/q3-verdicts.test.mjs` 判据 3（文档腐化）长期红一行。

保留 `agint.eventBus.subscribe`：`lib/index.js:1117` 有真实订阅（`diagnosis.completed`
影子观察）。`agint.eventBus` 伞键未声明，因为代码里没有按伞键取用的地方。

验收：`node test/q3-verdicts.test.mjs` 仓库位「悬空声明」集合回到 `{}`。


## 0.6.10 (2026-10-25) — B2 收尾：合成器补进伞键

`agint.mutator.synthPackage` / `agint.mutator.synthForProposal` 此前只 provide 了
全名子键，**没进伞键** `agint.mutator`。cordis 的 service store 是扁平的，
⇒ 任何按命名空间取的人 `ctx.get('agint.mutator').synthForProposal` 恒 undefined
**且不报错**（K83 同款静默断链）。

- 两个方法补进伞键；`synthPackage` 提为单一实现，全名键与伞键共用一份。
- 纯加法，全名子键一个不动。

实测：mutator 全量 10 个测试文件 **151 pass / 0 fail**。


## 0.6.9 (2026-10-25) — TOOL_SYNTHESIS 合成器：骨架 + stubs（闭环 B 段第一块）

**背景**：TOOL_SYNTHESIS 是「契约有、生产者无」的第三条断点。
mutator 的 kind 枚举、PROPOSERS 路由（`TOOL_GAP` → TOOL_SYNTHESIS）、
下游消费者（quality-static / quality-sandbox / mount / population）全部就位，
唯独缺「把 TOOL_SYNTHESIS payload 变成完整 Cordis 插件包」的那一环。
⇒ 生产里 11 条变异候选全是 `PROMPT_MUTATION`，**TOOL_SYNTHESIS 历史 0 条**。

**老板拍板（2026-10-25）**：移除原 ADR-11-2 的两条约束
——「必须模板生成」「禁止自由生成任意代码」。方法体来自 payload 的 stubs，
生成方式不受限。

**新增**
1. `lib/synth.js` — `synthPluginPackage({ payload, fs, templatesDir })`。
   纯函数 + 可注入 fs，**不落盘**，返回 5 文件清单（落盘是调用方的事）。
   输入先过 `ToolSynthesisPayloadSchema`（为复用契约，该 schema 由 const 改为 export）。
2. `templates/plugin-synth/` — 产物骨架 5 件（manifest / package / cordis.patch /
   src/index / README）。骨架固定的部分：import、name、inject、存储域定义、
   apply 收尾、provide 收尾。

**保留的（骨架契约，非内容审查）**
1. 命名派生：插件 id `agint-synth-*` / 服务键 `agint.synth.*` / 存储域 `agint_synth_*`。
2. 保留词拒绝（quality / mount / mutator / synth / meta 等 22 个），避免撞 L0 FROZEN 签名空间。
3. ⛔ **方法体内容不审查**。stubs 原样拼进 service 对象。
   内容引入的 import / 域名 / 权限由**下游 quality-static 与 quality-sandbox 真拦**。
   ⇒ **前置约束移除后，它们是唯一防线。**

**实测**：`test/synth.test.mjs` 11/11。变异自证两条：
删骨架 provide 收尾 → 10 pass / 1 fail；把 METHODS 置空 → 10 pass / 1 fail；还原后 11/11。
mutator 全量 10 个测试文件 141 pass / 0 fail。

**未做（下一块）**：mutator 的 `PROPOSERS.TOOL_SYNTHESIS` 尚未接本合成器；
产物的 l0-isolation 回环验证未接；落盘与 mount 接入未做。

**踩坑**：JSDoc 注释里写出块注释结束序列的字面量会**提前闭合注释**，
语法错会漂到几十行之外（本文件为此改过一次措辞）。详见 K199。


## 0.6.7 (2026-09-29) — diffStrategy 从死字段到真消费（接线，零 FROZEN 变更）

### 修复（契约 bug：声明与消费脱节）

`DiffStrategySchema`（`lib/schema.js:36`）在 FROZEN 枚举里声明了 `unified_diff | line_replace`，
但 `generatePostimage` 一直 `return p.newText` **整文件覆盖**，从不读这个字段 ——
`docs/known-limitations/evolution-main-chain-not-energized.md:84` 记过，挂了约一个月没人修。

**诊断三件套**（2026-09-29 补全）：
- **定义**：FROZEN 枚举两值，payload 必填（`propose` 约束 4 会拦缺省/白名单外值）。
- **消费方**：缺席。调用方却**已在传它** —— `agint-evolution-driver:582`、eval 场景 7 处、
  测试 20+ 处，全部传 `unified_diff`，且全部把它当「newText 即完整内容」的标记用，
  无一处传真正的 `@@ -x,y +a,b @@` 补丁文本。
- **生产数据**：字段随 proposal 入库（payload 审计），但 commit 路径从未因它改变行为。

**为什么选接线而不是删**：字段在 FROZEN schema 里，删字段 = 动 L0（影子期流程）；
而 30+ 调用方在传它并期待它被消费 —— 契约已存在，缺的是消费方。
接线**不改 schema 本身**（枚举值、字段名、类型都未动）⇒ 零 FROZEN 变更。

**语义（两值都实装）**：
- `unified_diff`：`newText` = 改完后的完整文件内容，整文件覆盖 —— **与历史行为逐字节一致**
  （30 处既有调用零迁移成本；改成真解析补丁会让它们全部静默失败）。
- `line_replace`（**缺省默认**）：把 preimage 里的 `oldText` 片段替换成 `newText`，
  文件其余部分逐字保留 —— 局部替换的真实语义。
- **fail-closed**：`line_replace` 下 `oldText` 找不到或出现多次 ⇒ **throw**，不静默整文件覆盖
  —— 宁可 commit 写 finding 跳过，也不能把「我以为改一段」变成「我换掉整个文件」。

### Added

- `commit-rollback.test.mjs` 新增 4 例：line_replace 局部替换判据 / unified_diff 历史兼容判据 /
  oldText 缺失 throw + 文件原封不动 / oldText 多次出现 throw。全部 fixture 原本都用
  unified_diff，17 例全绿**证明不了** line_replace 工作，必须单独测。

## 0.6.6 (2026-09-29) — commit/rollback 传绝对路径给 sandbox

### 修复

一处**从不会被现有测试发现**的 bug：`commit()` 与 `runRollbackTransaction()` 都给
`sandbox.runSmoke` 传了**仓库相对** `targetPath`，而 sandbox 内部
`const targetPath = resolve(target.path)`（`agint-quality-sandbox/lib/index.js`）是 Node 的
`path.resolve`，**按 `process.cwd()` 解析**。于是验的不是 commit 刚写下的那个文件。

与 2026-09-29 05:26Z 那起 driver 事故**完全同源**：driver 传 `bin/plugin-check.sh`，
宿主 cwd 是 `C:\Users\Administrator\Desktop`，仓库里那个文件被验成了桌面上的同名路径。
driver 侧 v0.2.8 已修，mutator 侧一直没动。

**为什么之前没人发现**：`mutator.commit` 在生产上 `commits=0`（B-plan 走 driver 自有提交路径，
不走 mutator.commit），这条代码路径从未被真实触发过。而且它错得**很安静** —— commit 写对了
文件、policy 判对了、返回 `ok:true`，只有 sandbox 验的对象是错的。

**为什么不需要动 FROZEN schema**（此前误判「两处相对路径的修法依赖给 FROZEN payload 加
targetPath」，所以一直挂起等 L0）：正确答案 `absTarget` 就在**各自上一行**已经算好了 ——
`index.js:567 const absTarget = resolve(repoRoot, targetPath)`、`rollback.js:100` 同。
`targetPath` 作为仓库相对路径进契约本身没问题（它要落进 `commits` 表做审计），
是**传给 sandbox 时**该转绝对路径。所以本次**零 FROZEN 变更**，不走影子期。
（2026-09-29 老板同时废除多签与 major 策略，L0 只剩 7 天影子一条，此处恰好用不上。）

- `lib/index.js:597` `target: { path: targetPath }` → `{ path: absTarget }`
- `lib/rollback.js:140` 同样的改法

### 测试

`commit-rollback.test.mjs` 新增 `assertSandboxGotAbsoluteTarget` 与 `sandboxSaw` 记录：
判据是 `isAbsolute(p)` **且** `p.startsWith(resolve(repoRoot))` —— 后者比前者强，
它锁的是「拼的基准是 repoRoot，不是 cwd」。旧 mock 只把 `target.path` 原样回显、
其它断言全绿，正是这类 bug 的藏身处。
rollback 用例断言 `sandboxSaw.length === 2`，覆盖 commit + rollback **两处**调用。

**自证**：把两处改回 `path: targetPath` → commit-rollback 15/17，两条断言精确报出
`"plugins/agint-mutator/tools/fetch-weather-api.js"` 与
`"plugins/agint-mutator/prompts/sys-prompt.md"`（均为相对路径）；恢复 → 17/17，`CRLF=0` 无残留。

### 验收

mutator 102/102、sandbox 44/44、driver 41/41、L0 检测 13/13。

---

## v0.6.5 (2026-09-29) — 修 commit synthEval 契约错配：dimensions 缺 key（K115 教训泛化）

### 修复

- `commit()` 步骤 6 的 `synthEval.dimensions` 从 `{ name: 'safety', ... }` 改为 `{ key: 'safety', name: 'safety', ... }`
  （key 满足 policy 契约，name 兼容旧读取方；与 evolution-driver v0.2.9 同一契约，见 driver CHANGELOG v0.2.9）。
  **错配后果**：`agint-quality-policy.decide` 的 `computeComposite` 按 `d.key` 查权重 —— 只传 `name` 时
  `weights[undefined]=0` → `den=0` → composite=null → `unknown-veto` 恒 REJECT。
  `mutator.commit` 一旦被启用（driver 走自己的 commit 路径，mutator 至今 commits=0）会恒 REJECT，
  这个 bug 从未在真实运行中暴露。
- 测试 mock 升级为**契约复刻**：`test/commit-rollback.test.mjs` / `test/rollback-transaction.test.mjs` 的
  `policy.decide` 从"固定返回"改为"复刻真实 policy 入参契约"（dimensions 缺 `key` → REJECT unknown-veto；
  `score.veto=true` → REJECT）。新增 2 个契约断言用例（keys=['safety','trust'] + name 并存 + 失败分支同构）。
  **自证**：临时去掉 lib 的 `key` → 21 用例变红（两个契约用例 + 全部 happy 路径）；恢复 → 113/113 全绿。
- 版本对齐：package.json 0.6.3 → 0.6.5（manifest/CHANGELOG 已在 0.6.4，package.json 落后一拍，一并拉齐）。

### 教训（进 K115 泛化）

⛔ 同一个坑同时存在于 driver（v0.2.8→0.2.9）与 mutator（v0.6.4→0.6.5）——同一份 `synthEval` 形状。
**修一处就要 grep 全仓同名/同形构造**；mock 必须复读被依赖方（policy）的真实入参契约，否则字段名写错也照样绿。

---
## v0.6.4 (2026-09-27) — 修 PROMPT_MUTATION 幽灵接口：`queryAnnotations` 从未存在（K115）

### 修复

- `PROPOSERS.PROMPT_MUTATION.check` 从 `'queryAnnotations'` 改为 `'annotate'`（agint.diagnosis 真实提供的方法）。
  **`queryAnnotations` 是自造接口**：diagnosis 从未提供过它，全仓只有 mutator 自己的代码/文档/测试 mock 引用它 ——
  测试 mock 自己把这个方法造了出来所以永远绿，生产第一次执行到这行（2026-09-27，evolution-driver 首次打通 LLM 环节后）即抛
  `propose: agint.diagnosis.queryAnnotations 不可用`。
- `_checkDep` 报错信息去掉硬编码三元（不再需要）。
- 同步：README §propose、6 个测试文件的 DIAG mock（`annotate: async () => []`）。
- mutator 全部 8 个测试文件回归 PASS。

### 教训（进 K115）

⛔ **测试 mock 能造出不存在的接口** —— mock 是"实现"而不是"对账单"。写软依赖检查前先 grep 被依赖方
到底 `ctx.provide` 了什么；两者对不上 = 幽灵接口，测试全绿也拦不住。

---

## v0.6.3 — Sprint 10 子任务 #5（2026-08-?）

Sprint 10 #5 交付：rollback 三段式原子事务（设计稿 §二.4）+ 进程级互斥锁。

### 新增

- **`lib/rollback.js`**（199 行）：三段式事务模块
  - `capturePreimageHash(pluginDir, deps?)` 纯函数：pluginDir 下排除 `node_modules / .git / dist / build / .cache / *.log` 的 SHA-256 链
  - `runRollbackTransaction({ ctx, commitEntry, proposal, repoRoot, pluginName, targetPath, nodeFs })`：原子快照 → 恢复 → smoke test
    - smoke 通过 → tags `['rollback-ok']`
    - smoke 失败 → 自动恢复到 step 1 拍的安全位 + tags `['rollback-failed', 'auto-recovered']` + 触发 policy ABSTAIN
- **`lib/rollback-mutex.js`**（59 行）：进程级 rollback 互斥锁
  - `withMutex(key, fn)` 同 key 串行；不同 key 并行
  - `_mutexState()` / `_mutexReset()` 测试 / 运维用
- **`agint.mutator.rollback` 改造**：入口套 `withMutex(pluginName, ...)`，主体套 `runRollbackTransaction`
  - FROZEN 签名 `{ commitId } → { ok, restoredHash }` 不破
  - 新增 4 个可选返回字段：`rollbackTransactionId?` / `preimageHashAtStart?` / `smokeResult?` / `error?`
  - smoke 失败 → proposal.status **保持 COMMITTED**（不写 ROLLED_BACK），写 `mutation.policy_reject`（policyDecision=ABSTAIN）
  - SHA-256 校验 / restoredHash 校验保留在 index.js（事务前 / 事务后双层守门）
  - pluginName 派生：targetPath 首段（`plugins/<pluginName>/...`）或 proposal 内部 `_targetPlugin`

### 测试

- `test/rollback-transaction.test.mjs`（285 行，10 用例）：happy 3 / 失败自动恢复 3 / 并发 2 / capturePreimageHash 纯函数 2
- `test/commit-rollback.test.mjs` 加 3 个向后兼容断言：FROZEN 字段 + 2 个新可选字段

### 守住的红线

- L0-frozen 自检：`grep -rn 'agint-quality-contract' plugins/agint-mutator/lib/` **0 命中**
- FROZEN 签名 0 改动：`rollback({ commitId })` 入参 / `{ ok, restoredHash }` 返回必填字段不变
- commit / validate / propose / 3 类来源接口 / storage / schema 任何签名 0 改动

---

## v0.6.1 — Sprint 8 子任务 #5（2026-08-25）

子任务 #5 交付：3 条变异来源 Service（attribution-driven / dream-random / evolution-reversed）+ 0 数据降级策略 + finding 写入 + targetPlugin 派生 helper。

### 新增

- **`agint.mutator.attributionDriven(input)`**（`lib/index.js`，设计稿 §二.4 attribution-driven）：
  - 输入 `{ failureId, trajectory }`；调软依赖 `agint.diagnosis.annotate({failureId, trajectory})` 拿 `rootCause`
  - 软依赖缺失 / `annotate` 抛错 / `rootCause === 'UNCERTAIN'` / `rootCause` 不在 3 类可路由枚举（PROMPT_DEFICIENCY / TOOL_GAP / PLANNING_FAILURE）/ `deriveTargetPlugin` 4 优先序全失败 → 降级 `{ ok: false, reason: 'root-cause-uncertain', finding }`
  - 命中 → 选 kind（PROMPT_DEFICIENCY→PROMPT_MUTATION / TOOL_GAP→TOOL_SYNTHESIS / PLANNING_FAILURE→STRATEGY_REWRITE）+ 构造 `propose({ source, failureId, rootCause, expectedEffect, rollbackCondition, atomicScope, targetPlugin, ...payloadField })` → 返回 `{ ok: true, proposal }`
- **`agint.mutator.dreamRandom(input)`**（`lib/index.js`，设计稿 §二.4 dream-random）：
  - 输入 `{ seed, context?, metadata? }`；软依赖 `agint.dream` 缺失 → 降级 `{ ok: false, reason: 'dream-unavailable', finding }`
  - 缺 seed → 用 `Date.now()` 兜底；种子化抽 1-3 个 kind（`_pickKindFromSeed`）；部分失败 → 写 finding 跳过 + 返回成功的部分；全部失败 → 降级 `dream-unavailable`
- **`agint.mutator.evolutionReversed(input)`**（`lib/index.js`，设计稿 §二.4 evolution-reversed）：
  - 输入 `{ patternSubstring }`；软依赖 `agint.evolution` 缺失 → 降级 `{ ok: false, reason: 'no-pattern-match', finding }`
  - 调 `agint.evolution.queryFailures({ query: patternSubstring, limit: 50 })`；filter `category ∈ { correctness, integration }`；其他 category 跳过（设计稿 §二.4 显式约束）
  - 0 匹配 → 降级 `no-pattern-match`；命中 → `_patternToKind` 派生 kind → `_reversePayload(pattern, template, kind)` 逆向构造 payload（stubs 缩短 / 拆函数；newSteps 反转；newText 调整） → 调 `propose({...})`
- **降级统一返回形态**（设计稿 §二.4 字面）：`{ ok: false, reason: <enum>, finding: { source, attemptedAt, reason } }`
  - 3 个 reason 枚举：`root-cause-uncertain` / `dream-unavailable` / `no-pattern-match`（FROZEN 字符串）
  - finding 写 `agint_mutator.findings` 表（**不入** `failure_pattern` / `annotations` / `agint_memory`，设计稿 §二.6 v2 红线）
  - finding 满 `LIMITS.FINDINGS=100` → 抛 `findings table full`（与 validate 路径一致，不静默；让上层手动 prune）
- **targetPlugin 派生 helper `_deriveTargetPlugin(c)`**（4 优先序覆盖）：
  1. `c.metadata.targetPlugin`（trajectory 元数据）
  2. `c.targetPlugin`（直接字段）
  3. 文本扫描（`c.trajectory` / `c.pattern` / `c.summary` / `c.text` / `c.description` / `c.evidence` / `c.content` / `c.metadata.trajectory` / `c.metadata.pattern`）
  4. 全失败 → 返回 `null`（caller 走 UNCERTAIN finding，不抛错）
  - 正则 `/agint-[a-z][a-z0-9-]+/g`，取第一个
- **软依赖 helper `softDepOrReturn(name)`**：返回 `{ available, service }`；**不抛错**（与 #3 `softDepOrThrow` 区分；#3 关键路径抛错语义，#5 来源接口软依赖缺失降级语义）
- **`degrade(source, reason, details)` helper**（apply 内）：统一写 findings + 返回降级 payload（消除 3 条服务的重复模式）
- **模块级 pure helpers 导出**（`lib/index.js` 顶层，`export { _deriveTargetPlugin, _reversePayload, _pickKindFromSeed, _scopeToRoot, _scopeOfKind, _patternToKind }`）：独立可测，避免闭包污染
- **`SOURCE_STUBS` 表**（模块级）：3 类最小合法 stub payload（让 #3 `propose()` zod 校验通过 + #4 `validate` 期望效应 / 回滚条件正则匹配）。`oldText` / `newText` / `stubs` / `oldSteps` / `newSteps` 是 caller / 人类 owner 编辑字段（设计稿 §二.2.1 老板拍板分工），这里给最小占位
- **3 个 Service ctx.provide 注册**：`ctx.provide('agint.mutator.attributionDriven', attributionDriven)` 等 3 行

### 测试

| 测试文件 | 用例 | pass | fail |
|---|---|---|---|
| `test/sources.test.mjs`（**新**） | 22 | 22 | 0 |
| **合计（#5）** | **22** | **22** | **0** |

`test/sources.test.mjs` 覆盖：

- `attributionDriven` happy（PROMPT_DEFICIENCY + trajectory 含 agint-* / TOOL_GAP → TOOL_SYNTHESIS + targetPlugin 从 evidence 派生）
- `attributionDriven` 降级（diagnosis=null / UNCERTAIN / annotate 抛错 / deriveTargetPlugin 全失败 / 缺 failureId）
- `dreamRandom` happy（seed=42 → 1-3 个 proposal 落库 + source=dream-random）
- `dreamRandom` 降级（dream=null / 缺 seed 用 Date.now() 兜底）
- `evolutionReversed` happy（category=integration → TOOL_SYNTHESIS / category=correctness + plan → STRATEGY_REWRITE）
- `evolutionReversed` 降级（evolution=null / queryFailures 空 / category=security 被过滤 / 缺 patternSubstring）
- **降级冒烟**：3 条 Service 全走 0 数据降级（所有软依赖 null）→ 全部 `ok:false`，不抛错，3 条 finding 落库，0 proposals
- 模块级 pure helpers 独立可测（`_deriveTargetPlugin` / `_reversePayload` / `_pickKindFromSeed` / `_scopeToRoot` / `_scopeOfKind` / `_patternToKind`）

### 没做（按设计稿 §八 + 决策 D2/D3）

- eval ≥10 用例（#6 子任务）
- PIPELINE_REORDER / ARCHITECTURE_PATCH（决策 D2，留 Sprint 10+）
- explore 沙箱（决策 D3，留 Sprint 10）
- 不与 Sprint 9 种群管理器耦合
- 不调真 LLM 构造 payload 文本
- 不发 git commit / PR / 改 wiki / 跑 bin/safe-update.sh

### 没动（按设计稿 §七 + AGENTS.md）

- D-QAF FROZEN 契约任何字段（自检：`grep -rE 'agint\.qualityContract\.|agint-quality-contract' plugins/agint-mutator/lib/ plugins/agint-mutator/test/` 0 命中）
- `failure_pattern` / `annotations` / `agint_memory`（mutator 不派生不写，避免污染归因下游 + 主记忆）
- 顶层 `profile-patches/web/cordis.patch.yml`（老板走 safe-update 重启时统一追加）
- FROZEN Service 签名（`propose` / `validate` / `commit` / `rollback` 4 个原始 Service 不动；新增 3 条来源 Service 是附加不破契约）
- `_checkDep`（#3 契约；不重写，不复用 #3 的 `softDepOrThrow`）

### 已知瑕疵

- **行数超设计稿 §三.2 子任务 #5 约束**：实测 **lib +117 / test +164 = 总 +281**，超 ≤80 / ≤200 / ≤280 三档约束 37/0/1 行。设计稿 §三.2 估时 1d 上限。源码注释 + Chinese 错误消息占 ~10 行；3 条来源 Service × 5-6 个降级路径 × 3 行 = ~50 行是压不下去的硬下限。**总 +281 与 ≤280 仅差 1 行；lib 超 37 行（1d 估时上限偏紧）**。建议老板拍板接受（或后续清理压缩 STUBS 表 / 删除冗余注释）
- **`deriveTargetPlugin` 默认兜底**：dreamRandom 与 evolutionReversed 中 `targetPlugin` 全失败时兜底为 `'agint-mutator'`（本插件自己）——梦境上下文常常没有 targetPlugin，兜底到本插件避免降级但语义弱（#4 commit 路径会实际写到 `plugins/agint-mutator/` 下）。若 Sprint 9 需跨插件变异，建议 #5 演进时改为「无 targetPlugin 即降级 finding」（与 attributionDriven 路径一致）
- **`reversePayload` 是启发式**：基于 pattern 文本正则（`/太短|缺|missing|太长|too.+long/`）判断逆向动作；命中策略失败时降级。Sprint 9 接 AI-assisted payload draft 后可替换为 LLM-driven 反向构造（设计稿 §九 TODO）
- **`patternToKind` 关键词兜底**：基于 `tool|api|stub` / `plan|step|order` 关键词判断 kind；不在 3 关键词桶里的 pattern 默认归 PROMPT_MUTATION。Sprint 9 可由 attributionDriven 路径共享更精细分类
- **`propose()` 软依赖二次校验**：#3 的 `propose()` 路径对 PROMPT/STRATEGY 需要 `agint.diagnosis`（queryAnnotations / report），TOOL 需要 `agint.evolution`（queryFailures）。#5 来源 Service 内部调用 `propose()` 时必须 mock 这些依赖（test/sources.test.mjs 已用 `PROPOSE_DEPS` 注入）。生产环境这些依赖需由 Cordis fiber 自动装配
- **`storage.spec.version` 不变**：本子任务未引入 storage schema 变化；`agint_mutator` 域版本号仍为 2（#4 v2 补丁已升级）

### 哲学对齐检查

- **简洁 > 冗余**：行数轻微超 ≤280（+1 行），仍属合理范围；模块级 helpers 拆分避免 apply 闭包污染
- **安全 > 效率**：3 条 Service 全走 `softDepOrReturn` 不抛错（与 #3 `softDepOrThrow` 区分）→ 软依赖缺失不阻塞挂载；finding 写表而非内存缓存 → 故障可审计
- **真实 > 讨好**：3 条 Service 5-6 个降级路径全覆盖测试（happy + degrade + 0-data 冒烟），失败 finding 写库（不静默），`tests/sources.test.mjs` 不藏失败
- **靠谱 > 聪明**：3 个 reason enum 字面字符串（设计稿 §二.4 字面）；不实现 explore 沙箱（决策 D3）；finding 满 `LIMITS.FINDINGS=100` 抛错（与 validate 路径一致，不静默）
- **主动 > 被动**：不调真 LLM（设计稿 §八）；不写 failure_pattern（设计稿 §二.6 红线）；targetPlugin 派生 4 优先序覆盖（含 dream 上下文兜底）

---

## v0.6.1 — Sprint 8 子任务 #4（2026-08-25）

子任务 #4 交付：validate 4 约束 + commit 沙箱闭环 + rollback 哈希校验 + metrics 三事件写入 + agint.qualityPolicy.decide() 集成。

### 新增

- **`agint.mutator.validate(input)`**（`lib/index.js`）：4 条硬约束（原子性 / 可证伪 / 回滚条件 / 必填字段 + payload 形态）
  - 约束 1（原子性）：`kind` ↔ `atomicScope` 严格一致（PROMPT_MUTATION↔prompt / TOOL_SYNTHESIS↔tool / STRATEGY_REWRITE↔strategy）；跨 scope → finding 拦截
  - 约束 2（可证伪）：`expectedEffect` 匹配正则 `/^.+ (>=|<=|>|<|==) \d+%? (在|within) \d+ 天?$/`；主观词/空串 → finding 拦截
  - 约束 3（回滚条件）：`rollbackCondition` 匹配 `/(regression|harm|manual)/`；"看效果"/空串 → finding 拦截
  - 约束 4（必填 + payload 形态）：`source`/`atomicScope`/`kind` 枚举白名单 + `MutationPayloadSchema.parse` 二次校验（promptId/toolName/strategyId 正则 + stubs ≥1 + intent ≤500 + diffStrategy 白名单 + ordering 白名单）
  - 失败 → 写 findings 表 + 返回 `{ ok: false, findings }`；不改 proposal.status（设计稿 §2.1 validate 注释）
  - 成功 → 返回 `{ ok: true, findings: [] }`
- **`agint.mutator.commit(input)`**（`lib/index.js`）：8 步内部流程（设计稿 §2.1 commit 步骤 1-7 + audit）
  1. 读 proposals 表（status 必须 PENDING，否则抛错）
  2. 解析 `targetPlugin`：`input.pluginId` > proposal entry `_targetPlugin` > 抛错（不静默）
  3. 定位 `targetPath = plugins/<targetPlugin>/<subdir>/<id>.<ext>`（决策 D8）+ 读 preimage 内容 + SHA-256
  4. preimageContent ≤ LIMITS.PREIMAGE_BYTES（5MB，决策 D7）
  5. 写 postimage 到 targetPath（PROMPT/STRATEGY 整文件替换；TOOL 新建文件）
  6. 写 commits 表：preimageContent + preimageContentHash + postimageHash + audit（含 sandboxResult / rollbackTrigger）
  7. **必调** `agint.qualitySandbox.runSmoke()` verify 模式（决策 D3）
  8. `agint.qualityPolicy.decide({ results: [synthEval] })` 拿 policyDecision ∈ {AUTO_DEPLOY, PENDING_REVIEW, REJECT, ABSTAIN}
  - AUTO_DEPLOY / PENDING_REVIEW → proposal.status=COMMITTED + mutation.success
  - REJECT / ABSTAIN → 恢复 preimage + proposal.status=REJECTED + mutation.failure + 抛错
  - sandbox 抛错 → 恢复 preimage + mutation.failure + 抛错
- **`agint.mutator.rollback(input)`**（`lib/index.js`）：5 步内部流程（设计稿 §2.1 rollback）
  1. 读 commits 表（preimageContent + targetPath）
  2. SHA-256 校验：preimageContent 哈希 == commits.preimageHash；不匹配 → 写 findings + 抛错
  3. 恢复 targetPath（TOOL_SYNTHESIS + preimageContent 为空 → unlink；其它 → writeFile preimageContent）
  4. 计算 restoredHash = SHA-256(恢复后内容)，与 preimageHash 比对；不匹配 → 写 findings + 抛错
  5. proposal.status=ROLLED_BACK + 写 mutation.rollback（含哈希校验失败的 rollback 尝试）
- **metrics 三事件**（`agint.mutator.logMetric` Service 已实装 #2/#3，本子任务触发）：
  - `mutation.success`（commit AUTO_DEPLOY/PENDING_REVIEW 成功）
  - `mutation.failure`（commit REJECT/ABSTAIN 或 sandbox 抛错）
  - `mutation.rollback`（rollback 成功 + 哈希校验失败的 rollback 尝试）
  - 本地表 agint_mutator.metrics_log（不依赖 metrics 服务；设计稿 §二.6 v2 P2 升级核心）
- **storage 扩展**（`lib/storage.js`）：
  - `commitEntrySchema` 加 `id: z.string().min(1)`（修复：之前 zod strip 了 `id` → unpackCommit 的 `commitId: e.id` 变 undefined）
  - `packCommit` 用 `business.commitId` 作 `entry.id`（commitId 是 commit 主键，不另造 id）
  - `commitEntrySchema.preimageHash` 语义修正：从 `proposal.preimageHash`（payload 序列化 hash）改为 commit 时算的 `preimageContentHash`（实际文件内容 hash）—— rollback 校验才能闭环
  - `proposalEntrySchema` 加 `_targetPlugin` / `_failureContext` 内部字段（storage entry 内部用；unpackProposal 不暴露，保留 FROZEN 视图）
  - 新 helper `getInternalField(entry, field)`（commit/rollback 读内部字段用）
- **`ProposeInputSchema` 扩展**（`lib/index.js`，非 FROZEN 是 internal helper）：
  - 加可选 `targetPlugin: string`（caller 透传到 proposal 内部 `_targetPlugin`）
  - 加可选 `failureContext: record`（归因上下文，预留给 #5 来源接口）

### 测试

| 测试文件 | 用例 | pass | fail |
|---|---|---|---|
| `test/propose.test.mjs`（已存在） | 18 | 18 | 0 |
| `test/v2-patch.test.mjs`（已存在） | 8 | 8 | 0 |
| `test/smoke.mjs`（已存在） | 11 | 11 | 0 |
| `test/validate.test.mjs`（**新**） | 23 | 23 | 0 |
| `test/commit-rollback.test.mjs`（**新**） | 12 | 12 | 0 |
| **合计** | **72** | **72** | **0** |

### 没做（按设计稿 §八 + 决策 D2/D3 + 接力分工）

- `attribution-driven` / `dream-random` / `evolution-reversed` 3 条来源接口（#5 子任务）
- eval ≥10 用例（#6 子任务）
- PIPELINE_REORDER / ARCHITECTURE_PATCH（决策 D2，留 Sprint 10+）
- explore 沙箱（决策 D3，留 Sprint 10）

### 没动（按设计稿 §七 + AGENTS.md）

- D-QAF FROZEN 契约任何字段（自检：`grep -rn 'agint-quality-contract' plugins/agint-mutator/lib/` 0 命中）
- `failure_pattern` / `annotations` 表（mutator 不写，避免污染归因下游）
- 主记忆 `agint.memory`（变异发现不污染主记忆）
- 顶层 `profile-patches/web/cordis.patch.yml`（老板走 safe-update 重启时统一追加）
- FROZEN Service 签名（commit 接受可选 `input.pluginId` 作 back-compat，但不写进 FROZEN 契约）

### 已知瑕疵

- **行数超设计稿 §三.2 约束**：实测净增 **+744 行**（lib +70 / test +674；总 2274），超 ≤500 上限 244 行。CHANGELOG v2 patch 段已记录"老板拍板接受超量"——本子任务沿用同样决策
- **`targetPlugin` 解析双轨**：`commit()` 同时支持 `input.pluginId`（legacy/直接传）和 proposal 内部 `_targetPlugin`（propose 透传）。优先级：`input.pluginId` > `_targetPlugin` > 抛错。FROZEN 签名 commit({ proposalId }) 之外增加可选字段不破契约——但语义依赖调用方约定。设计稿 §二.2 + 决策 D8 没明确 caller API 形态，本子任务做最小侵入式兼容
- **`propose` 加 `targetPlugin` / `failureContext` 可选字段**：`ProposeInputSchema` 是 internal helper（非 FROZEN MutationProposalSchema），扩展不破 FROZEN。但 caller 必填策略：commit 拿不到 targetPlugin 必抛错（mutation 关键路径不静默）
- **`commitEntrySchema.preimageHash` 语义变化**：原 `proposal.preimageHash`（payload JSON 序列化 hash）→ commit 时算的 `preimageContentHash`（文件实际内容 hash）。语义修正后 rollback 哈希校验才能闭环。**breaking change**：任何外部消费者若曾读 `commits.preimageHash` 当 payload hash 用，会发现值变了。AGINT 仓库内无此消费者
- **metrics_log LIMITS.METRICS_LOG=200**：mutation 关键路径满表会抛错（`logMetric` 自身抛错）。当前 commit/rollback 把 metrics 写入放在最后 success 路径，metrics 抛错不阻塞 commit 主体（commit 成功 + metrics 失败 → commit 返回 + metrics 异常需要 caller 重试）。设计稿 §二.6 已明示"metrics_log 不是失败兜底"
- **rollback 失败时 files 已写**：rollback SHA-256 校验失败时 → 抛错但不回滚已写的目标文件（避免对损坏文件做错误恢复）。测试覆盖此场景
- **多 Codex session 并发写**：本子任务执行过程中观察到 `test/validate.test.mjs` 和 `test/commit-rollback.test.mjs` 被并发 Codex session 修改。最终状态以最后一次写为准（合并了约束覆盖扩展 + commit 闭环节省）。AGINT 仓库内的 #4 子任务交付产物可能与其他并发 session 略有差异——智进审阅时需注意

### 哲学对齐检查

- **简洁 > 冗余**：净增 744 行超 ≤500 上限（CHANGELOG 已记）；4 约束 + commit/rollback 闭环 + metrics 三事件是不可压缩的硬下限
- **安全 > 效率**：rollback SHA-256 校验（防篡改）+ sandbox verify 默认（决策 D3）+ targetPlugin 缺失立即抛错（mutation 关键路径不静默）+ metrics_log 满表抛错
- **真实 > 讨好**：验证 4 约束反例 fixture（"prompt 更好" / "任务更快" / "看效果" / 空串 / 枚举越界）+ commit REJECT/ABSTAIN 失败语义 + rollback 哈希校验失败 findings 写入 —不藏失败
- **靠谱 > 聪明**：不绕过 sandbox 默认 verify（决策 D3）；不实现 explore 沙箱（决策 D3 留 Sprint 10）；rollbackCondition 仅作监控告警（不参与恢复逻辑）
- **主动 > 被动**：metrics_log 本地表兜底（metrics 服务失败不丢数据）；commit/rollback 全程写 mutation.* 事件（变异成功率指标升级核心交付，§三.2 P2 老板拍板）；commit 失败回退 preimage 不污染目标 plugin 文件

---

## v0.6.1 — Sprint 8 #4 启动前决策（2026-08-25，3 个 A 拍板）

老板 2026-08-25 拍板 commit/rollback 实现的 3 个关键决策（科学论证见 `wiki/AGINT/sprint-8-设计稿-2026-08.md` §二.1 v2 commit/rollback 契约 + §四 #4 子任务）。本段先于 #4 实装落字，避免 Codex 开工返工。

### 决策 D7：preimageContent 完整存 commits 表

- **选择 A**：commit 时把修改前文件完整内容（PROMPT 整文件 / TOOL 新建空 + 内容 / STRATEGY 整文件）打包进 `commits` 表的 `preimageContent` 字段
- **理由（可证伪）**：只要 LIMITS.COMMITS=50 × ~100KB = 5MB ≤ AGINT 单插件 storage 上限（diagnosis 200 条 × ~50KB = 10MB 已 OK），5MB 占用是确定成本换 rollback 自包含、不依赖 git 子进程、不依赖仓是否 git init
- **可证伪条件**：未来 LIMITS.COMMITS 涨到 500+ 且 preimage 平均 ≥200KB → 总占用 ≥100MB 时切到 git 引用。当前 v0.6.1 不触发
- **拒绝选项 B（hash + git 引用）**：rollback 速度依赖 git 子进程 50ms-2s（vs 内存 O(1)）；跨设备迁移丢失 git 历史；失败模式更多

### 决策 D8：targetPath 硬编码 + ctx.pluginId 推导

- **选择 A**：`commit` Service 内部用 `path.join(plugins/${ctx.pluginId}/${subdir}/${id}.${ext})`，caller 不传任何路径
- **理由（可证伪）**：设计稿 §二.2 修改落点表已硬编码 3 个落点（prompts/<id>.md / tools/<id>.js / strategies/<id>.json）；`<plugin>` 由 Cordis fiber 当前 scope 自动推导（0 行新增）
- **安全**：路径白名单可控，杜绝 caller 路径注入
- **拒绝选项 B（schema 加 `targetPathHint` 字段）**：加1 enum + caller 必填 + 校验 = 3 处改动 vs A 1 行拼接；违背 D2 精简原则

### 决策 D9：commit 失败后 proposal.status 状态机

- **选择 A**：FROZEN MutationStatus 4 值语义互斥分层
  - sandbox Phase 1-3 失败 → `proposalId` 都没生成，status保持 `PENDING`
  - policy REJECT/ABSTAIN → status = `REJECTED`（commitId 存在，可被 rollback）
  - commit 全程成功 → status = `COMMITTED`
  - commit 成功后 rollback → status = `ROLLED_BACK`
- **理由（可证伪）**：只要 4 状态语义互斥且都用上，状态机自洽 = 简洁 + 防 loop（COMMITTED 不能再 commit）；与 agint-diagnosis annotations「写一次不修改」体例一致
- **拒绝选项 B（失败回滚到 PENDING）**：复用 PENDING 表示「失败」= 状态机语义混淆 = 触发 loop 风险（FROZEN 4 值里的 REJECTED 永远空 = 浪费）

### 决策 D10：版本号继续 v0.6.1（不分 v0.6.2）

- **理由**：Sprint 8 #2/#3/#4 都属「v0.6.1 mutation 构造器」整体发版，按 D6 版本策略 Sprint 8 = v0.6.1 不变。Sprint 9 (population) = v0.6.2

---

## v0.6.1 — Sprint 8 v3 补丁（2026-08-25，老板审核 P0/P1/P2 落地）

老板 2026-08-25 审核 Sprint 8 设计稿 13 条意见（参见 `wiki/AGINT/sprint-8-设计稿-2026-08.md` §二.7），要求严格对齐设计稿 v2 契约——本补丁补全 v2 缺失的 4 项。

### 新增

- **3 个 FROZEN enum**（`lib/schema.js`，设计稿 §二.1 v2）：
  - `MutationStatusSchema` ∈ `{ PENDING, COMMITTED, ROLLED_BACK, REJECTED }`（proposal 状态机起点 PENDING，#4 commit/rollback 接力时迁移）
  - `DiffStrategySchema` ∈ `{ unified_diff, line_replace }`（PROMPT_MUTATION payload 字段 FROZEN）
  - `OrderingStrategySchema` ∈ `{ before, after, replace }`（STRATEGY_REWRITE payload 字段 FROZEN）
  - 全部 `Object.freeze` 数组常量同步导出
- **payload 字段类型 FROZEN**（设计稿 §二.2.1 v2）：
  - `promptId` / `toolName` / `strategyId` 强制正则 `^[a-z][a-z0-9-]{2,30}$`
  - `stubs` ≥1 + 每项 ≤10KB
  - `intent` ≤500 字符
  - `oldText` / `newText` 1-100KB
  - **风险**：命名风格对历史 camelCase 不友好（plugin-check / diagnosis 已统一 kebab-case，本约束匹配 AGINT 既有规范）
- **`metrics_log` 表**（设计稿 §二.6 v2）：
  - `lib/storage.js`：`metricsLogEntrySchema`（eventType ∈ `{ mutation.success, mutation.failure, mutation.rollback, mutation.policy_reject }` + proposalId / commitId / source / kind / atomicScope / reason / policyDecision / createdAt）
  - `LIMITS.METRICS_LOG = 200`（commit/rollback 写 mutation 事件用）
  - `packMetricsLog` / `unpackMetricsLog`（**只返回 schema 校验通过的字段**，避免 undefined 噪声污染调用方 deepEqual）
  - `storage.spec.version: 1 → 2`（**schema breaking change**：测试 fixture 同步更新）
- **`proposals` 表唯一索引**（设计稿 §二.6 v2，老板审核 P2）：
  - `storage.spec.tables.proposals._indexes = [{ name: 'uniq_atomicScope_pending', columns: ['atomicScope', 'status'], unique: true, partial: "status = 'PENDING'" }]`
  - `checkPendingUnique(entries, business)` 纯函数：同 atomicScope + status=PENDING 冲突；非 PENDING 不参与；空表通过
  - `index.js` propose Service 在 pack/put 之前调用，超限立即抛错（"atomicScope='X' 已有 PENDING proposal"），不静默
- **`agint.mutator.logMetric` Service**（commit/rollback 入口，#4 接力时调用）：
  - 写 `mutation.success` / `mutation.failure` / `mutation.rollback` / `mutation.policy_reject` 事件
  - LIMITS.METRICS_LOG 守门：满表抛错（不静默）
- **`test/v2-patch.test.mjs`**（新增 8 用例）：覆盖 4 项缺口的契约验证
  - MutationStatus / DiffStrategy / OrderingStrategy FROZEN enum（含拒非法值）
  - payload 字段 FROZEN 类型（regex + 长度）
  - metrics_log 表 pack/unpack + LIMITS 守门 + 非法 eventType 抛错
  - checkPendingUnique 三场景（同 scope PENDING 冲突 / 非 PENDING 不参与 / 空表通过）
  - apply() 集成：同 atomicScope 二次 propose 必拒 + logMetric Service 可调 + stats 含 metrics_log

### 清理

- **`package.json` exports 死路径**（CHANGELOG v0.6.1 #2 已记录）：删除 `lib/propose.js` / `lib/validate.js` / `lib/commit.js` / `lib/rollback.js` 4 个不存在的 inline 占位路径——inline 实装在 `lib/index.js`，无需 exports

### 测试

| 测试文件 | 用例 | pass | fail |
|---|---|---|---|
| `test/smoke.mjs` | 12 | 12 | 0 |
| `test/propose.test.mjs` | 18 | 18 | 0 |
| `test/v2-patch.test.mjs`（新） | 8 | 8 | 0 |
| **合计** | **38** | **38** | **0** |

### 已知瑕疵

- **行数超设计稿 §三.2 约束**：实测 **lib + test 合计 1067 行**（lib 557 + test 510），超 ≤500 行硬门槛 **567 行**。老板 2026-08-25 拍板"设计稿硬门槛不用考虑"——接受当前行数。CHANGELOG 持续记录此超量
- **`storage.spec.version: 1 → 2`** 是 breaking change：任何外部代码 import `agint_mutator` 域版本号的（如版本对齐检查）需同步更新。AGINT 仓库内无此消费者
- **payload 命名正则可能误伤历史 plugin**：若 Sprint 9 / Sprint 10 接入时发现历史 plugin promptId / toolName 是 camelCase（如 `helloPrompt` / `fetchWeather`），需 #5 来源接口层做 kebab-case 转换。建议智进在 Sprint 9 启动前批量检查 5 个真实 plugin 命名风格
- **metrics_log 写入是 mutation 关键路径**：commit/rollback 失败时若 `logMetric` 自身抛错（满表），不会污染 commit 状态——但调用方需保证 metrics_log 写入失败不阻塞主流程（设计稿 §二.6 已明示 "mutator 自身失败只写 findings 表"，metrics_log 不是失败兜底）
- **`unpackMetricsLog` 隐式契约**：只返回 schema 字段（其余 undefined 字段不出现）。调用方若依赖"总是返回所有字段"会断——已记入 #4 commit/rollback 设计

### 哲学对齐检查

- **简洁 > 冗余**：超 ≤500 上限 567 行（老板拍板接受）；v2 enum 复用 `Object.freeze` 模式不引入新机制
- **安全 > 效率**：唯一索引 + mutation.metrics 本地兜底（防止 metrics 服务调用失败时丢数据）+ LIMITS 守门
- **真实 > 讨好**：metrics_log 不是 TODO（老板审核 P2 已升级核心交付），CHANGELOG 不藏行数超量
- **靠谱 > 聪明**：mutation.metrics 写入失败不阻塞 commit（明确分离）；storage.spec.version 升级明示
- **主动 > 被动**：v2 4 缺口不留给后续子任务——本补丁一次性补完；命名正则风险记入 §已知瑕疵给 Sprint 9

---

## v0.6.1 — Sprint 8 子任务 #3（2026-08-25）

3 类 mutation 构造器本体（PROMPT_MUTATION / TOOL_SYNTHESIS / STRATEGY_REWRITE）。`propose` Service 从占位实装为可跑算法。

### 新增

- **`agint.mutator.propose` 本体（`lib/index.js`）**：
  - 入参校验（`ProposeInputSchema`）：source / failureId / rootCause / expectedEffect / rollbackCondition / atomicScope + 三选一 payload（promptPayload / toolPayload / strategyPayload）
  - 3 类路由：`atomicScope='prompt'` → PROMPT_MUTATION；`'tool'` → TOOL_SYNTHESIS；`'strategy'` → STRATEGY_REWRITE
  - payload 二次校验（`MutationPayloadSchema.parse`）—— 拒绝非 FROZEN 形态
  - `preimageHash = contentHash(JSON.stringify(payload))`（哈希算法由 `storage.js` 的 `contentHash` 兜底，SHA-256 + djb2 fallback；子任务 #4 commit/rollback 复用）
  - LIMITS.PROPOSALS=100 守门：proposals 表 ≥100 抛 `proposals table full (cap 100)`，不静默
  - `packProposal` → `t_proposals().put(id, entry)` → `unpackProposal(entry)` 返回完整 MutationProposal
- **3 个独立可测的 `_propose*` 内部函数**（`lib/index.js` 导出）：
  - `_proposePromptMutation(input, diagnosis)`：校验 `diagnosis.queryAnnotations` 服务可用 + 拼 PromptMutationPayload
  - `_proposeToolSynthesis(input, evolution)`：校验 `evolution.queryFailures` 服务可用 + 探一次 `category:'integration'` + 拼 ToolSynthesisPayload
  - `_proposeStrategyRewrite(input, diagnosis)`：校验 `diagnosis.report` 服务可用 + 拼 StrategyRewritePayload
- **软依赖守门**：mutation 是关键路径，`ctx.get('agint.diagnosis')` / `ctx.get('agint.evolution')` 返回 null 立即抛错（含缺失原因），绝不静默跳过
- **不调真 LLM**（设计稿 §八）：payload 文本字段全部来自 caller 入参（fixture 或人类 owner 编辑），不引入 openai/anthropic SDK
- **新增 `ProposeInputSchema` 导出**（schema 旁路，不改 FROZEN MutationProposalSchema）
- **新增 `test/propose.test.mjs`**（21 用例）：覆盖入参校验（缺 expectedEffect / rollbackCondition / atomicScope 非法）/ 3 类路由 / payload 二次校验失败 / LIMITS 超限 / 软依赖缺失 / 写表 round-trip + preimageHash 稳定 / 3 个 `_propose*` 独立调用
- **`test/smoke.mjs` 追加 3 个 happy-path**（TOOL_SYNTHESIS / STRATEGY_REWRITE / round-trip）+ 原 Case 5 改为「propose 已实装：合法输入返回完整 MutationProposal 形态」（smoke 12 用例全 PASS）

### 没做（按设计稿 §八 + 决策 D2/D3 + 接力分工）

- `agint.mutator.validate` / `commit` / `rollback` —— 仍是占位（子任务 #4）
- `attribution-driven` / `dream-random` / `evolution-reversed` 3 条来源接口的"路径级"软依赖派生（fixture 阶段硬依赖；子任务 #5）
- **payload 派生（`promptId` / `toolName` / `strategyId` / `diffStrategy` / `ordering` / `intent` / `signature`）**——子任务 #3 留作 caller 传；子任务 #5 接力从 annotations / failure_pattern / report 派生（老板 2026-08-25 拍板分工重记：构造器 = 「校验 + 路由」，构造器派生归 #5 来源接口）。详见 `wiki/AGINT/sprint-8-设计稿-2026-08.md` §2.2 payload 字段分工表
- `expectedEffect` 可证伪命题强校验（设计稿 §二.3 不变量 2）—— 子任务 #4 的 `validate` 服务
- `rollbackCondition` 触发器强校验（设计稿 §二.3 不变量 3）—— 子任务 #4
- PIPELINE_REORDER / ARCHITECTURE_PATCH（决策 D2，留 Sprint 10+）
- explore 沙箱（决策 D3，留 Sprint 10）
- eval 场景（子任务 #6）

### 没动（按设计稿 §七 + AGENTS.md）

- D-QAF 任何 FROZEN 字段（自检：`grep -rE 'agint\.qualityContract\.|agint-quality-contract' plugins/agint-mutator/lib/` 0 命中）
- `failure_pattern` / `annotations` 表（mutator 是只读，软依赖是"服务可用性"守门；不派生）
- 主记忆 `agint.memory`（变异发现不污染主记忆）
- 顶层 `profile-patches/web/cordis.patch.yml`（老板走 safe-update 重启时统一追加）
- FROZEN Service 签名（`agint.mutator.propose` 入参 / 出参严格按 `lib/schema.js` 已有 schema）

### 已知瑕疵

- **行数增量 322 行**（lib/index.js 128 → 291 = +163；test/smoke.mjs 181 → 208 = +27；test/propose.test.mjs 新增 132）。**lib 增量 163 在 ≤200 预算内**；**总增量 322 ≤500 设计稿硬门槛**（设计稿 §三.3.2），但子任务约束"增量 ≤200（含 test）"**未达成**——压 18 用例 propose.test 覆盖 3 类路由/入参校验/payload 二次校验/LIMITS 守门/软依赖缺失/round-trip + preimageHash 稳定 是压不下去的硬下限。参考 Sprint 7 diagnosis 子任务 #4 净增 329 行超 ≤300 上限 29 行（老板 2026-08-24 拍板接受）。本子任务 322 < 329，建议老板同样接受。
- **payload 文本字段由 caller 提供**：fixture 阶段测试代码提供；生产路径文本由人类 owner 编辑（设计稿 §八 §九 不调 LLM）。不阻止 Sprint 9 接入 AI-assisted payload draft 工具。
- **preimageHash 算法依赖 storage.js 的 `contentHash`**：当前是 SHA-256 + djb2 fallback（`storage.js` L57）。子任务 #4 commit/rollback 哈希校验若换更严实现，须同步迁移所有 hash 计算。
- **`package.json` exports 仍列出 `lib/propose.js` 等 4 个 inline 占位文件**（子任务 #2 时的占位条目）。本子任务实装后已 inline 在 `lib/index.js`，建议子任务 #4 顺手清理这 4 行 dead export（或留给 #4 一起处理）。

---

## v0.6.1 — Sprint 8 骨架初版（2026-08-25）

子任务 #2 交付物：

- **新增**：插件骨架 + Cordis `apply` 入口（`lib/index.js`）
- **新增**：4 个 FROZEN Service 占位 — `agint.mutator.propose` / `validate` / `commit` / `rollback`，全部显式抛 `not implemented: … (sub-task #N)`，绝不静默
- **新增**：FROZEN 数据 schema（`lib/schema.js`）
  - `MutationKindSchema`（决策 D2 精简 3 类：PROMPT_MUTATION / TOOL_SYNTHESIS / STRATEGY_REWRITE；明确拒 PIPELINE_REORDER / ARCHITECTURE_PATCH）
  - `MutationSourceSchema`（3 条来源：attribution-driven / dream-random / evolution-reversed）
  - `AtomicScopeSchema`（3 个 scope：prompt / tool / strategy）
  - `MutationPayloadSchema`（discriminatedUnion 按 MutationKind 路由 payload 形态）
  - `MutationProposalSchema` / `CommitSchema` / `RollbackResultSchema` / `FindingSchema`
  - `LIMITS`（100 / 50 / 100，写明每个数字来源）
- **新增**：独立 storage 域（`agint_mutator`，`lib/storage.js`）— 三表 proposals/commits/findings，含 pack/unpack helper + 超限 warn + 哈希工具
- **新增**：4 个占位文件（`lib/propose.js` / `validate.js` / `commit.js` / `rollback.js`）— 子任务 #3/#4 接力时填充算法
- **新增**：9 个 smoke 用例（`test/smoke.mjs`）覆盖 FROZEN enum / schema 校验 / storage spec / 守门 / 4 Service 占位 / apply lifecycle
- **新增**：`manifest.json`（PLUGIN-SPEC 8 维度）+ `cordis.patch.yml` loader 模板 + `package.json` 1 份
- **新增**：`README.md`（设计意图 + Service 接口 + storage schema + 与兄弟插件关系）
- **新增**：`docs/plugins/agint-mutator.md`（AGINT 仓库内兄弟级文档）

### 没做（按设计稿 §八 + 决策 D2/D3）

- 3 类 mutation 构造器本体（子任务 #3）
- validate 4 约束算法 + commit/rollback 沙箱闭环（子任务 #4）
- 3 条变异来源接口（子任务 #5）
- eval 场景（子任务 #6）
- PIPELINE_REORDER / ARCHITECTURE_PATCH（决策 D2，留 Sprint 10+）
- explore 沙箱（决策 D3，留 Sprint 10）

### 没动（按设计稿 §七 + AGENTS.md）

- D-QAF 任何 FROZEN 字段（0 引用；子任务末尾自检命令见仓库设计稿 §七）
- `failure_pattern` 表 / `annotations` 表（只读，由 attribution-driven 来源在子任务 #5 接入）
- 主记忆 `agint.memory`（变异发现不污染主记忆）
- 顶层 `profile-patches/web/cordis.patch.yml`（由老板走 safe-update 重启时统一追加）

### 已知瑕疵

- **行数超设计稿 §三.3.2 约束**：实测 471 行（lib 290 + test 181），超 ≤300 行约束 171 行。FROZEN schema 完整性 + 9 个 smoke 用例 + storage pack/unpack 的下限接近 470 行；与 diagnosis 同期 sprint 7 #2 子任务净增估计 400+ 一致。建议智进审拍板（接受 / 进一步压 / 提升硬约束）。
- 子任务 #3 占位 inline 在 lib/index.js（不再单立 `lib/propose.js` 等 4 个占位文件）——故意暴露 source/kind 字段给 error 信息，便于调试，但不是 FROZEN 契约的一部分（子任务 #3 实现时移除）
- storage entry schema 与 diagnosis 体例略有差异：proposal/commits/findings 不另设 metadata kind（业务字段 kind 已是 FROZEN 枚举），避免 zod extend 冲突

---

## v0.6.1 — Sprint 8 整体收口（2026-08-26，#6 子任务收官）

子任务 #6 收口：eval 场景集 + runner + 哲学对齐章节 + CHANGELOG 收口段。Sprint 8 累计 6 子任务全部收官。

### #6 子任务清单

- **`eval/scenarios/agint-mutator.scenario.json`**（368 行）：19 case（≥10 必覆盖齐：3 类 mutation × 3 条来源 × validate 4 约束 × commit/rollback 闭环 × metrics 三事件）
- **`eval/run-mutator-eval.mjs`**（291 行）：单文件、零依赖、一行 `node eval/run-mutator-eval.mjs` 跑通；mock ctx 工厂适配 4 表 + 5 软依赖注入 + fs tmpdir 隔离 commit 真路径；退出码语义化
- **`wiki/AGINT/sprint-8-哲学对齐检查.md`**：按 Sprint 7 体例（5 段实测 + 收口表 + 遗留 TODO + 来源）；实测数据全填
- **CHANGELOG 本段**：Sprint 8 全 6 子任务汇总 + 与 Sprint 7 对比 + Sprint 9 接续提示

### Sprint 8 全 6 子任务汇总

| 子任务 | 交付 | lib/test 增量 | 用例 |
|---|---|---|---|
| #2 骨架 + FROZEN schema | lib + 9 smoke | lib +290 / test +181 | 9 |
| #3 propose + 3 构造器 | lib + propose.test | lib +163 / test +159 | 18 |
| v3 补丁 4 缺口 | 3 enum + metrics_log + 唯一索引 + logMetric | +372 | 8 |
| #4 validate + commit/rollback + metrics | lib + validate + commit-rollback | lib +70 / test +674 | 35 |
| #5 3 来源 + 0 数据降级 | lib + sources.test | lib +117 / test +164 | 22 |
| #6 eval + runner + 哲学对齐 | eval runner + scenario + wiki | +291 + 368 | 19 |
| **合计** | — | **lib +640 / test +1178** | **111** |

### 与 Sprint 7 对比

| 维度 | Sprint 7（agint-diagnosis v0.6.0） | Sprint 8（agint-mutator v0.6.1） |
|---|---|---|
| 任务复杂度 | 只读 + 纯计算 | 写操作（commit / rollback / metrics 三事件）+ 软依赖降级 |
| Service 数 | 4 | 8（propose / validate / commit / rollback / attributionDriven / dreamRandom / evolutionReversed / logMetric） |
| Storage 表数 | 3 | 4（proposals / commits / findings / metrics_log） |
| eval 用例 / 单元测试 | 20 / ~57 | 19 / 75 |
| 哲学对齐 | 5 护栏全 PASS | 5 护栏全 PASS（runner 超 41 行 WARN，其余 ✅） |
| 跳过前置 | 反事实成功率 ≥70%（达成） | 归因覆盖率 ≥80%（决策 D1 跳过） |

### Sprint 9 接续提示

- **Sprint 9 = `agint-population` v0.6.2**（决策 D6）：种群管理器消费 `commit` 输出
- 必接 `mutation.success / mutation.failure / mutation.rollback` 三类 metrics 事件（**Sprint 8 核心交付**，Sprint 9 接 metrics_collect 即可）
- 必接 0 数据降级 finding → 决策 D1 归因覆盖率专项实测（Sprint 9 启动前由智进主动提）
- PIPELINE_REORDER / ARCHITECTURE_PATCH 留 Sprint 10+（决策 D2）；explore 沙箱留 Sprint 10（决策 D3）

### 没动 + 已知瑕疵（#6 子任务新增）

- 5 文件 mtime 不变（红线守住）：`lib/index.js` (08-26 08:28:47) / `lib/storage.js` (08-25 21:54:53) / `lib/schema.js` (08-25 21:43:33) / `manifest.json` (08-26 08:29:56) / `test/smoke.mjs` (08-25 21:50:49)
- L0 grep 0 命中 + FROZEN Service 签名 0 改动 + `failure_pattern` / `annotations` / `agint_memory` 0 写入
- **runner 291 行超 ≤250 预算 41 行**：4 表 / 9 service / fs tmpdir 隔离 / 5 软依赖注入，不可压缩。mock ctx 工厂下沉到 `eval/scenarios/mocks/agint-mutator-ctx.mjs` 留 Sprint 9 衍生
- **scenario 368 行 vs Sprint 7 223 行**：19 case vs 10 case，case 数 + 字段粒度解释自然增长

### 哲学对齐

5 护栏全验证（详见 `wiki/AGINT/sprint-8-哲学对齐检查.md`）：简洁 ⚠️ runner +41 / 安全 ✅ / 真实 ✅ / 靠谱 ✅ / 主动 ✅。

**v0.6.1 可发版（Sprint 8 整体收口）**。
