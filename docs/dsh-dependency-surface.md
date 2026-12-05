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
| 事件总线 | `ctx.on/emit/waterfall`，16 个事件名 | 事件改名 / 语义从 emit 改 waterfall | 未触发（`working-directory/change`→`workspace-root/change` 未订阅） |

### 2.2 工具面（最活跃、变更最频繁）

| 依赖 | 入口 | 失效条件 | 状态 |
|---|---|---|---|
| 工具注册 | `ctx.tools.register(defineTool({...}))`（**153 处**） | 注册签名改 / `defineTool` 选项改 | 未触发 |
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
