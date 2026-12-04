# agint-ov-strategy

AGINT × OpenViking **策略层**（MCP 1.0 契约）。设计稿：
`proposals/agint-ov-strategy.md`（0.5.x 设计史）、`proposals/agint-ov-strategy-mcp-1.0.md`（1.0.1 适配，v1.1）。

## 一句话

OV 官方插件 1.0.1 不再暴露 JS runtime，改为挂载 **MCP 工具面**。本插件是 AGINT 侧**唯一**
调用这套工具的缝：**经验沉淀写入 + 按域过滤 + 策略侧召回**。

## 四条硬规则

| 规则 | 含义 |
|---|---|
| R1 单缝原则 | 全仓只许本插件 `ctx.get('tools')` 调 OV 工具；其他插件只消费 `agint.ovStrategy` |
| R2 正本与投影 | 不持有 storageDomain；数据先落生产者自己的域，本插件只 write-through |
| R3 召回是增益不是依赖 | 所有接口软失败（返回 `{ok:false, reason}`），绝不抛；OV 挂了 AGINT 照常跑 |
| R4 不重建传输 | 不自建 HTTP 客户端、不自建队列；只用官方 MCP 工具 + 同一工具上的有界重试 |

红线（绝不触碰）：`mcp__openviking__remember`（1.0.1 自述「提交后台抽取」：无 URI、
无幂等、抽取结果不可判定 —— 2026-12-04 实测 119ms 返回、5 分钟后按唯一 token 检索零命中）、
`runtime.capture()`（双写）、ExternalProvider 插槽（§10.7 已拍板不接）。

## Service：`ctx.get('agint.ovStrategy')`

```js
const ov = ctx.get('agint.ovStrategy');

// 经验沉淀：投影一条记忆进 OV（scope 白名单：dream/diagnosis/evolution/manual）
await ov.remember({ scope: 'evolution', text: '跨域迁移结论：……', traceId: 'evo-123' });
// → { ok: true, uri: 'viking://~/resources/dsh-agint/projection/evolution/agint-evolution-evo-123-2026-12-04.md', attempts: 1 }
//   软失败时 { ok:false, reason, attempts }

// 策略侧召回：不经过 pre-step 的显式查询
await ov.recall('上次 mount 失败的根因是什么');
// → { ok:true, entries:[{uri,type,score,detail,title?}], digest } 或 { ok:false, reason }

// 健康
ov.status(); // { enabled, api:'mcp-1.0', toolsAvailable:{write,search}, projectionRoot, scopes, autoTopics, observer, counters, disposed }
```

`entries` 是从 `search` 返回的 `<memory uri="…" type="…" score="…" detail="…">` 标签解析出来的；
`detail="uri"` 时是自闭合、无正文，目录 URI 也会作为条目出现。`digest` 保留原文（0 命中时为空串）。

## 投影落点与命名

默认 `viking://~/resources/dsh-agint/projection/<scope>/agint-<scope>-<key>-<YYYY-MM-DD>.md`。

| 决策 | 依据 |
|---|---|
| 为什么在 `resources/` 而不是 `memories/` | 2026-11-30 存储规约 §2 把 resources 指派给「文档、方案、索引、归档」；且 `~/resources/dsh-agint/` 已是 AGINT 文档落点。账户级 `viking://resources/agint` 会造出第三个 AGINT 根目录（实测那里已有 `dsh-agint/`） |
| 为什么用 `viking://~` | 用户 home 别名；写死 `viking://user/<uid>` 会随账号漂移（OV README 也明说 uid-less 简写被新版服务端拒绝） |
| 为什么日期放进文件名 | 存储规约 §6「主题在前、日期在后」。**代价：幂等范围是「同一天内」** —— 跨天重投影同一 traceId 会落第二份文件 |
| 幂等键 | `scope + (traceId \| sha256(text)[0:12])`；同日 `mode:'replace'` ⇒ 重放不产生第二份 |

改落点只需改 `projectionRoot`（例如切到记忆流水区
`viking://~/memories/events/<YYYY>/<MM>/<DD>`）。⚠️ 该区服务端会跳过 semantic 索引
（实测 `Indexing: semantic=skipped, vector=complete, overview=queued`），且归 MemoryUpdater 维护。

## 自动沉淀（总线订阅，零侵入 dream/diagnosis）

订阅 `dream.completed`（仅 `countPromoted > 0` 时记）与 `diagnosis.completed`（恒记），
payload → 摘要文本 → `remember()`。async 模式订阅，不占全系统 sync ≤3 配额。
总线不可用 → 静默降级，手动 remember 不受影响。

晚挂纪律不变：bus 与 tools 都不保证先于本插件 apply，`status()` 与每次
`tools/post-execute` 都是补挂机会（`test/bus-late-attach.test.mjs` 锁这条）。

## 配置与开关

| 项 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | kill-switch；env `AGINT_OV_STRATEGY=off` 总闸（**出厂即开**，K51） |
| `scopes` | `['dream','diagnosis','evolution','manual']` | scope 白名单 |
| `autoTopics` | `['dream.completed','diagnosis.completed']` | 自动沉淀订阅 |
| `minTextLength` / `maxTextLength` | 20 / 4000 | 噪声过滤 |
| `projectionRoot` | `viking://~/resources/dsh-agint/projection` | 投影根 |
| `writeTool` / `searchTool` | `mcp__openviking__write` / `mcp__openviking__search` | 工具表随服务端升级重同步，名字可覆盖 |
| `waitForIndex` | `true` | 写到索引可见才返回（实测 6.6s；关掉则异步索引、立刻返回） |
| `maxRetries` | `1` | 同一工具上的重试次数（共 2 次尝试）；单次上限由 OV `mcpToolCallTimeoutMs`（60s）管 |
| `recallMaxTokens` | `1600` | 对齐 OV `search.max_tokens` 默认 |
| `excludeOwnProjection` | `false` | 为真时 recall 传 `exclude_uris:[projectionRoot]`，避免召回自己写的投影 |

## 失败枚举

| reason | 含义 |
|---|---|
| `disposed` / `disabled` / `bad-input` / `bad-scope` / `scope-not-allowed` / `too-short` / `too-long` / `bad-query` | 守卫链，零外部调用 |
| `tools-unavailable` | 宿主没有 `tools` 服务（OV bundle 未装/未重启） |
| `tool-missing:<name>` | 服务在、但该工具名不存在（服务端工具表变了） |
| `tool-call-failed:<code>` | 调用失败；`<code>` 取自业务错误码前缀（`invalid-uri` / `not-found` / `permission-denied` / `invalid-args` / `unknown` …） |
| `search-failed:<code>` | recall 专用，同上（工具缺失/服务缺失仍原样透出） |

**不再出现 `bundle-unavailable`** —— `openvikingMemory` runtime 在 1.0.1 已不存在。

失败分类（按错误文本，不按 HTTP status）：`^[A-Z][A-Z_]{2,}:` 前缀或 `validation error`
⇒ 确定性失败，不重试；其余（超时/网络/进程异常）⇒ 按 `maxRetries` 重试。

## 与宿主契约的偏离（必须知道）

本插件用 `definition.execute(args, { signal })` 直接调工具，**不走** `ctx.tools.execute({calls})`。

- 为什么不走管线：会过 `tools/pre-execute`（`agint-rules` 的 ask/deny 一旦命中就是**静默丢写**，
  而 ask 在后台投影路径上没人会点确认），也会触发本插件自己的 `tools/post-execute`，
  让 `ov.tool.called` 把自己算成「OV 流量」。
- 为什么可以直接调：dsh 自身的 OV 适配（`mcp__openviking__session_history` 的 `fillHistorySession`）
  就是 `tool.execute(args, exec)`。MCP 工具的正文结果只读 `exec.signal`，只有图片结果才读 `exec.agent`。
- 代价：跳过审批与 `tools/execute` 的超时包装（超时靠 OV 侧 `mcpToolCallTimeoutMs`）。
  宿主若哪天把 `exec.agent` 变成正文结果的必需字段，本插件会退化成 `tool-call-failed:*` 软失败，不抛。

## 观测口径

- 保留 `tools/post-execute → ov.tool.called`（通路 A）：1.0.1 下这是 AGINT 侧唯一能看见
  「模型真的在调 OV 工具」的窗口。载荷只有 `tool` / `argKeys` / `ok` / `error`，**不带正文**。
- 已下线 `ov.recall.checked` / `ov.profile.delivered` / `ov.session.flushed`：它们来自旧 runtime 方法包装，
  1.0.1 下继续发就是冒充官方流量。口径上这是笔大账 —— `ov.session.flushed` 生产 33,475 条
  （2026-11-30 口径占总线 75.2%），下线后 AGINT 侧再看不到官方 pre-step 召回/画像注入/会话提交。
- 不新增 `ov.strategy.recall.checked`：无订阅者、需另登记 topic 清单、且 C3 的 `hitUris` 口径
  （分母＝官方 pre-step 召回）已不可比。召回统计只进 `status().counters.recalled`。

## 已知限制

- 投影性质变化：旧链路写进 OV 会话流、由服务端抽成 experiences；新链路写 `resources/`，
  是可检索资源但不是抽取出来的记忆条目。实测召回里 `type="resources"`、score 0.98。
- 幂等只在同一天内成立（见上表）。
- 工具名与入参由 **OV 服务端**决定（本机 `serverInfo.version=1.27.0`，`/health` 报 `v0.5.7`，
  插件包 1.0.1 —— 三个数各不相同）。`manifest.softDependencies` 里的包版本只是代理指标。
- `forget` 实测可直接删 `viking://resources/…`（推翻 2026-11-30 规约 §9 的说法），回滚手段存在。

## 测试

```bash
node test/smoke.mjs                 # 13 条：工具面 / 守卫 / 写链 / 失败分类 / 召回解析 / 订阅 / 卸载
node --test test/smoke.mjs test/bus-late-attach.test.mjs   # + 晚挂与工具面晚到
```
