# dsh 依赖面契约

> 2026-12-05 建立。**这份文件是「AGINT 依赖 dsh 什么」的单一事实源**；
> `docs/dsh-integration.md` 已降级为「挂载与排障手册」，其中的数字属 v0.9 时代，不再作为判据。
>
> 为什么要有这份文件：分工的稳定性不取决于 AGINT 多聪明，而取决于**它依赖的是不是
> "会被上游单方面改写的东西"**。所以契约的形态不是架构图，是**一张"上游一改就瞎"的清单**。

## 0. 判据（三问）

| # | 问题 | 归谁 |
|---|---|---|
| 1 | **它是机制还是策略？**（机制 = 不依赖"什么才是对的"的实现，宿主任意改写都不损失语义） | 机制 ⇒ 宿主；策略 ⇒ AGINT |
| 2 | **宿主改一次会不会让它瞎？** | 会 ⇒ 宿主 |
| 3 | **不做这件事，进化闭环会不会更假？** | 会 ⇒ AGINT |

争议时按 1 → 2 → 3 顺序问。第 1 问是 2026-12-05 新增：它能在**写代码之前**判掉
"我要不要自己实现一个 x"。

## 1. 越界四型

| 型 | 定义 | 判据 | 现成实例 |
|---|---|---|---|
| **重复实现** | 宿主已有等价能力，AGINT 又写一套 | 宿主存在同名同义能力 ⇒ 只能做保护层/适配层 | `agint-voice-hotkey`（宿主有 voice-input）；`agint-cron` 自写 5 字段表达式 |
| **旁路读写** | 不重复实现，但绕过宿主服务直接读写它的数据文件 | 宿主换实现后你是否**静默变空/变错** | **152 处** `storages/` 直读写；`sessions/**/session*.jsonl.zstd` 解析 |
| **抢占执行权** | 绕过宿主派发链自己执行 | 执行是否只经 `ctx.tools.execute()` | `agint-ov-strategy` 用 `definition.execute()` 直调 OV 工具 |
| **冒充判定** | 自己评估自己 / 自己宣布生效 | 判据是否来自宿主读数或第三方证据 | 已由 `agint-quality-eval` 的 self-evaluation forbidden 兜住 |

「旁路读写」是 2026-12-05 补的第 4 类，也是当前**存量最大**的一类——原契约只写
"不得重复实现宿主层能力"，没覆盖"不得直接碰宿主的持久层文件"。

## 2. 依赖面清单（每条都带失效条件）

图例：**状态** = 已触发（上游已经改过）/ 未触发 / 已消解。

### 2.1 Cordis 运行时（最稳定的一层）

| 依赖 | 入口 | 失效条件 | 状态 |
|---|---|---|---|
| 插件生命周期 | `apply(ctx)` + `ctx.effect()` disposer | 宿主改插件模型（如改成分阶段 hooks） | 未触发 |
| 服务注入 | `inject: []` + `ctx.get(name)` | 服务键改名 / 改成异步解析 | 未触发（`ctx.get('tools')` 3 处） |
| 事件总线 | `ctx.on/emit/waterfall`，16 个事件名 | 事件改名 / 语义从 emit 改 waterfall | **已触发**（0.3.0-rc.1：同步 emit 改为聚合抛 `AggregateError`。AGINT 侧 `ctx.emit` **0 处**，风险在监听器侧；22 个接线点已全部本地兜底，见 §2.6） |

### 2.2 工具面（最活跃、变更最频繁）

| 依赖 | 入口 | 失效条件 | 状态 |
|---|---|---|---|
| 工具注册 | `ctx.tools.register(defineTool({...}))`（**119 处生效** + 25 条已注释摘除） | 注册签名改 / `defineTool` 选项改 | 未触发（0.3.0-rc.1 改的是执行器注册表，不是签名） |
| 工具定义读取 | `ctx.tools.get(name)`（**4 处**，生产 1 处 `agint-ov-strategy/lib/index.js:280`） | 语义变"根注册表条目"；PTC 根下只剩 `run_code`；被 `restrict` 掉后读到"不存在" | **已触发**（0.2.3-alpha.2） |
| 执行准入 | `tools/pre-execute` waterfall（`agint-rules/lib/index.js:1083`） | 未声明的工具在到它之前就 `UNKNOWN_TOOL` | **已触发**（0.2.3-alpha.2 语义） |
| 条件注册 | —（AGINT 未用 `register(tool,{when})`） | **该 API 已于 0.2.3-alpha.2 移除**，替代为 `AgentToolRegistry.set(agent,names)` | 已消解（未使用即无债） |
| 模型可见工具表 | 请求头 `tools[]`（**229 个 / 158 KB**） | 宿主把可见性收回归属层（0.2.3 已把 `system-prompt/assemble` 的 tools 移出） | **已触发**（对"在 assemble 上做减法"的第三方方案是致命的） |

### 2.3 持久层

| 依赖 | 入口 | 失效条件 | 状态 |
|---|---|---|---|
| storage 域 | `ctx.storageDomain` 读表 | 域模型改（多表/事务） | 未触发 |
| storage 文件 | **152 处** `storages/*.json` 直读写 | 上游把 storage 也做成 provider（SQLite 之类） | 未触发 |
| 会话文件 | `sessions/**/session*.jsonl.zstd` 解析（`agint-session-*`、`tool-prompt-budget`、`trajectory`） | 启用 `dsh-session-persistence-sqlite`；会话格式升版（v4 已有 `deferLoading` 字段） | 未触发（**默认仍是 JSONL**） |

### 2.4 部署与挂载

| 依赖 | 入口 | 失效条件 | 状态 |
|---|---|---|---|
| bundle 层 | 根 `package.json` 的 `dsh.bundle.patch` + `dsh.profile.bundles` 双写 | 只写一处 ⇒ 装完像没装 | 已知（`install.sh` 3.5 步兜住） |
| preset 宿主包名 | `presets/agint/agent.cordis.yml`（**32 条宿主行**） | 包改名/合并（`tool-office`→`tool-document`、`create_worktree`→`enter/exit_worktree`） | **已触发**（AGINT 未引用，暂无伤） |
| bundle 行"加载哪份包" | 三副本：仓库 / profile 位 / `.agint-bundle` | 0.2.3-alpha.2：bundle 行改加载 **bundle 自己的包**，profile `node_modules` 副本不再覆盖 | **已触发**（需重跑 `check-preset-parity` + `--dump-config` 对拍） |
| patch 语法 | `cordis.patch.yml` 的 `!!js` 标量限制 | 上游换 YAML schema | 未触发（`bin/check-patch-yaml.mjs` 兜住） |

### 2.5 模型面

| 依赖 | 入口 | 失效条件 | 状态 |
|---|---|---|---|
| 模型目录 | `agentDefaultModel.currentSelection()` | 目录结构改 | 未触发 |
| 工具更新协议 | `toolUpdate: 'in-history' \| 'addition-only'`（`deepseek-flash` 默认 addition-only） | 默认值改 / 新增第三种模式 | 未触发 |
| 延迟加载标志 | `DefineToolOptions.deferLoading` | 字段移除或语义改 | 未触发（0.2.3 仍在） |

### 2.6 dsh 0.3.0-rc.1 破坏项核查（2026-12-13 逐条实测）

上游 rc.1 正文列了九条破坏项。下表每条都是**本机实测**，不是引用 release 正文。

| # | 上游变更 | AGINT 命中面（实测） | 结论 |
|---|---|---|---|
| 1 | `ctx.emit()` 跑完监听器后聚合抛 `AggregateError` | `ctx.emit(` **0 处**；事件接线点 **22 处**（20 个 `ctx.on` + 2 个 `ctx.emitEvent`） | **已触发**。5 处原先无本地兜底，已补。门禁：`plugins/agint-tool-stats/test/err-scope.test.mjs` |
| 2 | 移除 `agent-loop` 工厂与声明式 `agents` 配置 | 12 处，全在注释与字符串里，无 import | 不命中 |
| 3 | Session 拆生命周期/数据/前端投影，弃用 `Session.create` | `Session.create` 0 处；152 处 `storages/*.json` 直读写仍在 | 接口不命中；持久层是存量风险 |
| 4 | 工具执行器改 Native/PTC 可组合注册表 | `ctx.tools.register` 144 处（25 条已注释摘除，生效 119），签名未变 | 不命中 |
| 5 | 文件编辑切 `apply_patch`；Office 工具改名 `document_*` | `apply_patch` 1 处（名单字符串）；`tool-office` 1 处（preset 行，已改 `tool-document`） | 不命中 |
| 6 | 模型/搜索/抓取统一走 `ctx.deepseekAuth` | 0 引用 | 不命中 |
| 7 | Node 要求 `^24.22.3` 或 `>=26.13.1` | 根包 `engines.node` 已对齐宿主；本机工具链 22.23.4 不满足（npm 只 warn） | 需处理：门禁能跑，engines 不满足 |
| 8 | 会话状态迁 `dsh-client-ui-session-status`，读状态须在 `inject` 声明 | 0 引用 | 不命中 |
| 9 | 工作树改 `enter_worktree` / `exit_worktree`，移除 `working_directory` 与委派 cwd 参数 | 2 处，均为 `gate.js` 的工具名名单字符串，无 API 调用 | 不命中 |

**⚠️ 修正一条二手数字**：`docs/三仓库对比分析报告-20261213.md` 写「`ctx.emit(` 55 处」。
实测为 **0 处**。AGINT 不调 `ctx.emit` —— 它用自建 `agint-event-bus`（`bus.publish`）发布，
用 `ctx.on` 订阅。**风险面在监听器侧，不在发布侧**。方向搞反会导致审错对象。

**错误归属的三档写法**（代码里用 `err-scope:` 标记，grep 即可审计）：

| 标记 | 含义 | 谁兜 |
|---|---|---|
| `err-scope: host-aggregate` | 宿主同步 emit 的监听器，抛错会聚合抛回宿主调用方 | 本地 catch，只留日志 |
| `err-scope: waterfall-next` | 宿主 waterfall 监听器，抛错即断链（工具结果/步骤回不到调用方） | 本地 catch，且必须 `return next()` |
| 自建总线（`bus.publish`） | 不经 cordis emit | AGINT 内闭环 |

门禁覆盖边界（诚实写明）：静态审计只保证「接线点有本地 try」+「waterfall 有能交回控制流的出口」。
它**不能**保证 try 覆盖了回调里的每一行 —— 例如 `agint-rules` 的 `bump()` 仍在 try 之外。

## 3. 判据怎么用（三个场景）

1. **写新插件前**：先查 §2 有没有现成入口。有 ⇒ 消费，不实现；没有 ⇒ 记录成**新的一行**（含失效条件）。
2. **上游发新版**：按 §2 逐行核"失效条件"是否命中。命中即改；没命中也要在 CHANGELOG 写"已核，未命中"。
3. **评审"要不要自建 x"**：过 §1 四型 + §0 三问。四型里任一命中 ⇒ 不改；只命中第 3 问 ⇒ 才归 AGINT。

## 4. 维护约定

- **谁更新**：`agint-upstream-watch` 产出线索（release body + `.d.ts` 面 + **包内 `docs/upgrade-guide/**`**），
  人复核后改本文件。插件**不自动改契约**（自动改守则 = 被约束者改约束）。
- **什么时候更新**：每次 dsh 升级后（不论升没升成功）；每个新插件准入时；每次发现新的"上游改名/语义变"。
- **不许写的**：机器私有值（绝对路径、host 版本、cron tick）—— 那些进 `AGENTS.local.md`。

## 5. 与其它文档的分工

| 文档 | 管什么 |
|---|---|
| **本文件** | 依赖面清单 + 失效条件（"会不会瞎"） |
| `docs/capability-boundary.md` | 插件归属三层 + 越界四型（"该放哪"） |
| `docs/dsh-integration.md` | 挂载顺序、安装/排障陷阱（"怎么装、怎么修"） |
| `docs/security-boundary.md` | D-QAF 硬约束（"什么不能做"） |
