# agint-ov-strategy 适配 OpenViking 插件 1.0.1（设计提案 v1.2）

- 状态：待确认（本文件只写设计，尚未改插件代码）
- 日期：2026-12-04（v1.0 初稿）／2026-12-04 晚 v1.1 修订／2026-12-05 v1.2 增补工具面实测
- 范围：`plugins/agint-ov-strategy/**`、`cordis.patch.yml` 中的插件注释、相关文档；不改 AGINT bundle 边界，不引入 OV 官方包作为 AGINT 依赖
- 前置决策：OV 官方插件与 AGINT **保持相互独立安装**；本提案只改 AGINT 侧单缝插件

> v1.1 的每一处改动都来自**对真实服务的实测**，不是读 README 推的。
> 取证命令与原始返回见文末 §7。凡是 v1.0 写错的地方，§0 逐条列明。
>
> v1.2 只增补、不改写 v1.1 的结论。新增内容见 §8：**另一条 MCP 连接器**上的工具面实测，
> 以及它对 §4.2「版本范围只作代理指标」这条警告的升级。**未改动任何插件代码。**

## 0. v1.0 → v1.1 的修改清单（先看这里）

| # | v1.0 的说法 | 实测事实 | v1.1 处置 |
|---|---|---|---|
| C1 | 投影写 `viking://resources/agint/<scope>/<date>/<trace>.md` | `viking://resources` 是**账户级共享区**（已有 `dsh-agint/`、`Anmulzhao/DSH-AGINT/`）；用户私有区已有 `~/resources/agint` 与 `~/resources/dsh-agint` 两个 AGINT 目录。照原稿会造第三个 AGINT 根 | 改默认 `viking://~/resources/dsh-agint/projection`；两级目录；文件名 `agint-<scope>-<key>-<YYYY-MM-DD>.md` |
| C2 | recall "取 `value` 里的 `entries`，否则解析 `content[0].text` 里的 JSON" | `search` 的 outputSchema 是 `{result:string}`；实际 `value = {content:[…], structuredContent:{result:"<memory …>…</memory>"}}`。**不是 JSON，是 XML 风格标签**，且 `detail="uri"` 时是自闭合标签 | 解析 `structuredContent.result` 的 `<memory>` 标签，兼容自闭合与成对两种形态 |
| C3 | 沿用 `isRetryableFailure(response)`（按 HTTP status 判 0/408/429/5xx） | MCP 工具失败=**抛 Error**（bridge 对 `isError` 结果 throw）；业务错误文本带 `CODE:` 前缀（`INVALID_URI:`、`NOT_FOUND:`），参数校验失败是 `Error executing tool write: 1 validation error …` | 换成按错误文本前缀分类，删掉 `isRetryableFailure`（全仓仅本插件与自带测试引用） |
| C4 | `ctx.get('tools')` → `tools.get(name)`（没说怎么执行） | `ToolDefinition.execute(args, exec)` 才是执行面；`ctx.tools.execute({calls,…})` 是"模拟模型调用"的正式入口，会走审批/规则/hook 全管线 | 走 `definition.execute(args, {signal})`（dsh 自身 `fillHistorySession` 同款），理由见 §4.1 |
| C5 | 新增 topic `ov.strategy.recall.checked` | 需手工登记 `docs/event-topics.json`（否则 `verify-event-topics` exit 1）；无订阅者 ⇒ `check-wiring` 判 `NOT_YET_FIRED`；全仓无插件消费 `ov.*` | **不新增 topic**，召回统计只进 `status().counters` |
| C6 | "旧观测 topic 下线"只列为风险 4 | `ov.session.flushed` 生产 **33,475 条**，是本仓总线存量的绝对大头（2026-11-30 口径 75.2%） | 升级为**收益**写进 §5，并给出文档交接清单 |
| C7 | `maxRetries: 2`、`wait:true` | `wait:true` 实测：resources 6.6s（semantic+vector 全完成）／events 1.6s；MCP 单次超时默认 60s ⇒ 最坏 ≈180s | `maxRetries` 默认 **1**（两次尝试）；超时交给 OV 的 `mcpToolCallTimeoutMs`，不自造 |
| C8 | URI 含日期（`<date>/<trace>.md`） | 跨天重投影 ⇒ 第二份文件，违反存储规约 §0.3「写之前先查同名，同名改既有」 | 身份键 = `scope + (traceId \| sha256(text)[0:12])`；日期只进文件名，**同日内幂等**，边界写进 README；`dateInUri:false` 可换永久幂等 |
| C9 | "保留 remember 禁令（README:122 说它不 session-scoped）" | 禁令仍成立，但**理由已过时**：1.0.1 的 `remember` 是后台抽取（119ms 返回 `Submitted 1 message(s) … session mcp-store-8d3b5447784c`），5 分钟后按唯一 token 检索**零命中** | 保留禁令，理由改成「无 URI、无幂等、抽取结果不可判定」 |
| C10 | 风险暗含"resources 删不掉"（循规约 §9） | `forget({uri:'viking://resources/…'})` 实测**成功**，随后 `read` 返回 `NOT_FOUND` | 回滚手段成立；顺手更正规约 §9 那条（另案，非本次必做） |
| C11 | `<scope>/<YYYY-MM-DD>/` 每天一个目录 | 目录按天膨胀，且与既有 `~/resources/dsh-agint/` 的平铺习惯不一致 | 两级：`projection/<scope>/`，日期进文件名 |
| C12 | 未提消费方 | `agint-input-gateway/lib/channels/cross-agent.js` 用 `e.source` 分组，新 entries 无 `source` ⇒ 全变 `(unknown)` | 同批改 1 行：`e?.source ?? e?.type ?? '(unknown)'` |

## 1. 为什么要改

| 证据 | 出处 |
|---|---|
| OV 0.5.29 通过 `ctx.provide("openvikingMemory", runtime)` 暴露 JS runtime | npm tarball `index.mjs:23`（历史事实） |
| OV 1.0.1 全树无 `ctx.provide`，改为挂载 MCP 工具面 | `node_modules/@openviking/dsh-memory-plugin/index.mjs`、`mcp.mjs:17-19`；`inject=["agents","sessions","tools"]` |
| AGINT 单缝仍按 `ctx.get('openvikingMemory')` 取 runtime | `plugins/agint-ov-strategy/lib/index.js:135-136` |
| manifest 版本上界缺失，`>=0.5.8` 误把 1.0.1 判为兼容 | `plugins/agint-ov-strategy/manifest.json:40` |
| 生产实测：12-02 19:03 仍有成功投影；12-03 18:16 升 1.0.1，19:03 起两条 `bundle-unavailable` | 事件总线双存储合并读数 |

结论：断点在**接口契约**，不在安装位置。合进 bundle 不会恢复 `provide`。

## 2. 设计原则（红线继承）

1. **R1 单缝不变**：全仓只有 `agint-ov-strategy` 访问 OV 的工具面，其他插件继续只消费 `agint.ovStrategy`。
2. **R2 正本与投影不变**：正本仍在 `agint.memory`；OV 侧只放**投影**，不反向写回 AGINT。
3. **R3 软失败不变**：OV 缺席、工具缺失、调用失败都返回 `{ok:false, reason}`，不抛、不阻塞总线订阅。
4. **R4 不重建传输**：直接调用 OV 官方 MCP 工具，不自建 HTTP 客户端、不自建 drainer。策略层只做**有界重试**（同一工具调用）。
5. **保留 MCP `remember` 禁令**：理由更新为「无 URI、无幂等、抽取结果不可判定」（见 C9），不是「会污染会话」。
6. **不发版边界**：本轮不改 VERSION / package.json 版本 / CHANGELOG / wiki，不 push；用户明确说「发版」才做。

## 3. 新旧契约映射（v1.1 修订后）

| 环节 | 0.5.x（现状） | 1.0.1（目标） |
|---|---|---|
| 能力发现 | `ctx.get('openvikingMemory')` | `ctx.get('tools')` → `tools.get(name)` |
| 写入工具 | `stateFor → ensureState → enqueueWrite(client.addMessage)` | `mcp__openviking__write(uri, content, mode:'replace', wait:true)` |
| 投影身份 | 伪会话 `dsh-agint-<scope>-<trace>` | 稳定资源 `viking://~/resources/dsh-agint/projection/<scope>/agint-<scope>-<key>-<YYYY-MM-DD>.md` |
| 幂等键 | 无（每次都新会话） | `scope + (traceId \| sha256(text)[0:12])`，同日 replace |
| 重试/排队 | 官方 `enqueuePending` + drainer | 有界重试（默认 1 次），确定性错误不重试 |
| 召回 | `client.fetchJSON('/api/v1/search/search')` | `mcp__openviking__search({query, mode:'context'})` |
| 召回返回 | REST `result.entries` | 从 `structuredContent.result` 解析 `<memory uri type score detail>` |
| 观测镜像 | 包装 runtime 的 `recallMessage/profileMessage/flush` | 移除（B/C 通路）；**保留** `tools/post-execute → ov.tool.called`（A 通路） |
| 状态 | `runtimeAvailable` | `api:'mcp-1.0'`、`toolsAvailable:{write,search}`、`projectionRoot` |
| 失败原因 | `bundle-unavailable` | `tools-unavailable` / `tool-missing:<name>` / `tool-call-failed:<code>` / `search-failed:<code>` / `bad-uri` |

## 4. 具体改动

### 4.1 `lib/index.js`

**删除**：`openvikingMemory` 解析、伪会话、`enqueueWrite/enqueuePending/dispose` 调用链、`ensureObserver()` 的 runtime 方法包装（`wrapMethod` / `wrappedRuntimes` / `wrapState`）、`isRetryableFailure`。

**保留**：`wireBusSubscriptions()` + `ensureLateAttach()` 的晚挂幂等结构（`bus-late-attach.test.mjs` 锁的就是它）；`wireToolObserver()`（通路 A）。

**新增 `tool(name)`**：调用时 `ctx.get('tools')`，再 `tools.get(name)`；两级缺失分别得 `tools-unavailable` 与 `tool-missing:<name>`。不缓存工具对象（工具表会随服务端变化重同步）。

**调用约定（C4）**：`definition.execute(args, { signal })`，不走 `ctx.tools.execute({calls})`。

- 为什么不用 `tools.execute`：它会走 `tools/pre-execute` → `agint-rules.check()`。背景投影被规则 ask/deny 掉就是**静默丢写**，而且没有任何人看得见那条 ask；同时会触发本插件自己的 `tools/post-execute`，让 `ov.tool.called` 把自己算成"OV 流量"。
- 为什么可以直接 `.execute()`：dsh 自身的 OV 适配（`mcp.mjs` 的 `fillHistorySession`）就是这么调的。MCP 工具的正文结果只读 `exec.signal`，只有图片结果才读 `exec.agent`；本插件不产生图片。
- 代价照实记：跳过策略管线（无审批、无 `tools/execute` 超时包装）。写进 README「与宿主契约的偏离」。

**`remember(input)`**：

- 守卫链不变：`disposed / enabled / input / scope 白名单 / 文本长度`。
- `key = sanitize(traceId || sha256(scope+'\0'+text)[0:12])`；`date = YYYY-MM-DD`（本地时区）。
- `uri = ${projectionRoot}/${scope}/agint-${scope}-${key}-${date}.md`。
- 正文：固定头（来源 `agint-ov-strategy`、scope、key、traceId、正本位置提示、生成时间）+ `[<scope>] <text>`；Markdown。
- 调 `write`，`mode:'replace'`、`wait:cfg.waitForIndex`。
- 失败分类（C3）：错误消息匹配 `^[A-Z][A-Z_]{2,}:` ⇒ 确定性失败，不重试；否则按 `maxRetries` 重试。
- 成功返回 `{ok:true, uri, attempts}`，发 `ov.strategy.remembered`（`{scope, uri, key, traceId, bytes, attempts, api:'mcp-1.0'}`）。
- 失败返回 `{ok:false, reason}`，发 `ov.strategy.write-failed`（`{scope, traceId, reason, attempts}`）。`reason` 里不再出现 `bundle-unavailable`。

**`recall(query)`**（C2）：

- 调 `search`：`{query, mode:'context', max_tokens: cfg.recallMaxTokens}`。
- 取文本：`value.structuredContent?.result ?? value.content?.filter(text).join('')`。
- 解析 `<memory uri="…" type="…" score="…" detail="…">`，兼容自闭合（`detail="uri"` 时无正文）与成对；成对时 `title` 取正文首个 `# ` 标题。
- 返回 `{ok:true, entries:[{uri, type, score, detail, title?}], digest: text}`；`entries` 为空时 `digest` 仍返回原文（"查了但 0 命中"是事实，不是错误）。
- 任何异常 `{ok:false, reason:'search-failed:<CODE>'}`。
- ⛔ 不新增 `ov.strategy.recall.checked`（C5）；`hitUris` 这条 C3 口径随之下线 —— 分母从"官方 pre-step 召回"变成"策略侧召回"，不可比，别硬接。

**`status()`**：`{name, enabled, api:'mcp-1.0', toolsAvailable:{write,search}, projectionRoot, scopes, autoTopics, observer:{enabled, hook}, counters:{attempted, succeeded, failed, recalled, retried}, disposed}`。去掉因 runtime 包装而失效的 `observe*` 计数。

### 4.2 配置与清单

新增 config 默认值：

| 项 | 默认 | 说明 |
|---|---|---|
| `projectionRoot` | `viking://~/resources/dsh-agint/projection` | 见 C1；`~` 是用户 home 别名，别写死 `viking://user/<uid>` |
| `writeTool` | `mcp__openviking__write` | 工具表随服务端变化，可覆盖 |
| `searchTool` | `mcp__openviking__search` | 同上 |
| `waitForIndex` | `true` | 实测 6.6s 换"写完即可搜"；嫌慢可关 |
| `maxRetries` | `1` | 共 2 次尝试（C7） |
| `recallMaxTokens` | `1600` | 与 OV `search.max_tokens` 默认一致 |
| `excludeOwnProjection` | `false` | 为真时 recall 传 `exclude_uris:[projectionRoot]`，避免 AGINT 召回自己写的投影（反馈回路） |

`manifest.json`：

- `spec.consumes`：`openvikingMemory` → `tools`（`agint.eventBus.*` 不变；`inject` 仍为 `[]`，因为工具服务缺席时插件必须照常 apply）。
- `spec.softDependencies`：`@openviking/dsh-memory-plugin` → `">=1.0.0 <2.0.0"`。⚠️ 这只是**代理指标**：真正决定工具面的是 OV **服务端**（本机 `serverInfo.version=1.27.0`，`/health` 报 `v0.5.7`，插件包 1.0.1 —— 三个数各不相同）。README 要写清"耦合的是工具名与入参，不是包版本"。
- `spec.events`：不新增（C5），仍是 `ov.strategy.remembered` / `ov.strategy.write-failed`。
- `description`：改成「消费 OV 1.0.1 MCP 工具面」，不再宣称消费 `openvikingMemory`。

`cordis.patch.yml` 中该插件的配置保持 `{}`（默认值在插件内），只更新注释里的契约描述。

### 4.3 测试

| 文件 | 处置 |
|---|---|
| `test/smoke.mjs` | 重写，桩改为 `tools.get(name) → {execute}` |
| `test/a6-recall-sessionid.test.mjs` | **删除**：整个文件测的是已下线的 `ov.recall.checked` 载荷 |
| `test/bus-late-attach.test.mjs` | 保留（锁的是订阅晚挂），桩换 tools |
| `test/known-red.json` | 无本插件条目，不动基线 |

`smoke.mjs` 用例（10 条 + 契约 1 条）：

1. 工具服务缺失 → `tools-unavailable`，不抛。
2. 工具名缺失 → `tool-missing:write` / `tool-missing:search`。
3. kill-switch `AGINT_OV_STRATEGY=off` → `disabled`，零工具调用。
4. 正常写入 → URI 落在 `projectionRoot/<scope>/`，参数 `mode:'replace'`、`wait:true`、正文含 `[scope]` 与 key；事件带 `api:'mcp-1.0'`。
5. 确定性错误（`INVALID_URI:` 前缀）→ 不重试，`attempts=1`；非确定性错误 → 重试到 `maxRetries`，`attempts=2`；仍失败发 `write-failed`。
6. scope 白名单、短/长文本守卫不变。
7. recall 两种返回形态：`structuredContent.result` 的 XML（含自闭合 + 成对 + 目录 URI）；`value.content[].text` 兜底。
8. 总线订阅：`dream.completed` 仅 `countPromoted>0` 记，`diagnosis.completed` 恒记。
9. `status()` 暴露 `api/toolsAvailable/projectionRoot`，计数正确。
10. 卸载后 `disposed` 软失败；不再有 runtime 包装钩子（`status().observer.hook === false`）。

### 4.4 文档

- `plugins/agint-ov-strategy/README.md`：契约、失败枚举、观测口径、**"与宿主契约的偏离"**（直调 `definition.execute` 的理由与代价）、幂等边界（同日内 replace）、投影落点与规约依据。
- `proposals/agint-ov-strategy.md`：追加「1.0.1 适配附录」，不改写原 0.5.x 设计史。
- `docs/capability-boundary.md:306`：那行把 `agint-ov-strategy/lib/index.js:135` 举为"懒取正确范式"，键名与行号都要跟着改（模式本身不变）。
- `docs/known-limitations/event-bus-single-file-full-rewrite.md`：成因表里三条 `ov.*` 注明"已随 1.0.1 适配下线"，避免后人按旧表估算容量。
- `docs/event-topics.json`：不新增、不删除（历史 `productionCount` 是事实，留着）。
- 可选（1 行）：`agint-input-gateway/lib/channels/cross-agent.js` 的 `e?.source` → `e?.source ?? e?.type`（C12）。

## 5. 验收口径

- 单元：`node plugins/agint-ov-strategy/test/smoke.mjs` exit 0；`node --test plugins/agint-ov-strategy/test/` 全绿。
- 门禁：`bin/plugin-check.sh plugins/agint-ov-strategy` 无 FAIL；`node bin/check-wiring.mjs` **不新增** FAIL（基线自带 `curator.run-failed` 一条 NO_SUBSCRIBER，是存量）；`node bin/verify-event-topics.mjs` exit 0；`DSH_ROOT=<dsh根> node bin/check-dsh-compat.mjs` exit 0；`node bin/run-tests.mjs` 新增红为 0。
- 运行时（需用户在自己终端重启后）：`status().toolsAvailable.write/search` 均 true；手动 `remember` 后 `viking://~/resources/dsh-agint/projection/…` 出现对应 Markdown；`search` 能搜到该 URI（实测 score 0.98、`type="resources"`）；`ov.strategy.write-failed` 不再出现 `bundle-unavailable`。
- 连续 7 天：`ov.strategy.write-failed` 为 0 或全部可重试成功；`ov.strategy.remembered > 0`；`cross-agent.diff` 每周 > 0；总线 `ov.*` 日增量从 3 万级降到 0（C6 收益的可验证形态）。

## 6. 风险与未决项

1. **投影性质变化**：旧链路写进 OV 会话流、由服务端抽成 experiences；新链路写 `resources/…`，是可检索资源但不是抽取出来的记忆条目。实测召回里 `type="resources"`、score 0.98 ⇒ **召回得到，但内容形态从 experiences 偏向 resources**。上线后看 7 天，必要时调 `search.context_type` 或 `quotas`。
2. **工具名耦合**：工具表随服务端升级重同步（README 明写）。用 config 暴露可覆盖名；缺工具时软失败并给明确 reason。
3. **写入可见性**：`wait:true` 实测 6.6s，OV 变慢会拖长 `remember`；超时由 MCP 工具自身 `mcpToolCallTimeoutMs`（默认 60s）管。
4. **旧观测 topic 下线 = 收益也是交接成本**：`ov.session.flushed` 33,475 条是本仓总线存量的绝对大头（2026-11-30 口径 75.2%），下线后 AGINT 侧再看不到官方 pre-step 召回/画像注入/会话提交。这是**预期行为**，不是回归；看板若要这三条，得从 OV 侧另取。
5. **直调 `definition.execute` 依赖宿主内部约定**：`exec` 只传 `{signal}`。宿主若哪天把 `exec.agent` 变成正文结果的必需字段，本插件会退化成 `tool-call-failed`（软失败，不抛）。这是可接受的降级面，但要在 README 写明。
6. **本提案不改版本**：实现后再由用户决定是否发版；发版时再同步 VERSION / manifest / CHANGELOG / wiki。⚠️ 现存不一致：`lib/index.js` 头注释写 v0.2.0，`manifest.json`/`package.json` 是 0.1.1 —— 发版时一并裁决。

## 7. 取证记录（2026-12-04，可复现）

环境：`~/.openviking/ovcli.conf` → `http://192.168.1.88:1933`；MCP `POST /mcp`（JSON-RPC）。

| 动作 | 结果 |
|---|---|
| `initialize` | `serverInfo {name:"openviking", version:"1.27.0"}`，`GET /health` → `v0.5.7` |
| `tools/list` | 28 个工具；`write` 入参 `{uri,content,mode∈replace/append/create,wait,acl,defer_processing…}`；`search` 入参 `{query,mode∈list/context,target_uri,context_type,…}`；`write`/`search` 的 outputSchema 均为 `{result:string}` |
| `write` → `viking://resources/agint/_probe/agint-probe-20261204.md`，`wait:true` | 6,641ms，`Wrote 240 bytes … Indexing: semantic=complete, vector=complete.` |
| `search`（token 与语义两种 query） | 均命中该 URI，`type="resources"`、score 0.98 / 0.87，`detail="uri"`（自闭合） |
| `write` → `viking://~/memories/events/2026/12/04/…`，`wait:true` | 1,652ms，展开为 `viking://user/dayu/…`，`Indexing: semantic=skipped, vector=complete, overview=queued.`；语义 query 命中，`type="events"`、`detail="full"` |
| `forget` 上述两条 | 均 `Deleted: …`（**推翻规约 §9「只能删 memory URI」**），随后 `read` 得 `NOT_FOUND` |
| `remember({messages:[…]})` | 119ms 返回 `Submitted 1 message(s) for memory extraction (session mcp-store-8d3b5447784c, task_id=…)`；5 分钟后按唯一 token 检索**零命中** |
| `write` 缺 `content` | `isError:true`，`Error executing tool write: 1 validation error …`（bridge 会 throw） |
| `write` 非法 scope `viking://nope/x.md` | `isError:true`，文本 `INVALID_URI: Invalid URI: …`，`structuredContent.error.{code,message,details}` 齐全 |
| `list viking://` / `viking://~` / `viking://resources` | 命名空间：`agent / resources / system / user`；`~` = `user/dayu`；账户级 `resources/` 已有 `dsh-agint`、`Anmulzhao/DSH-AGINT`、`arranger` … |
| `list viking://~/resources` | 既有 AGINT 目录两个：`agint/`、`dsh-agint/` |

存储规约依据：`viking://~/resources/openviking-存储结构与使用规约-20261130.md` v2.1（2026-11-30）§0/§2/§3/§6/§9。

## 8. v1.2 增补：工具面二次实测（2026-12-05，豆包侧 MCP 连接器）

### 8.0 先说两件影响读法的事

1. **取证环境已经变了**。§7 记的是 `http://192.168.1.88:1933`。2026-12-05 读 `~/.openviking/ovcli.conf`，`url` 已是 `https://3420mr6102gr.vicp.fun`（内网穿透）。§7 的数字仍是当时的真实读数，但**不能再当"当前服务"描述**。
2. **§7 的 28 个工具与本节的可调用数，是两个不同服务端的数，不能相减**。§7 是 `tools/list` 全量；本节是"按名探测、逐个确认可调用"。两者都远多于适配层消费的 2 个 —— 这个结论两边一致。

### 8.1 实测可调用工具（21 个）

| 组 | 工具 | 与适配层关系 |
|---|---|---|
| 检索 | `find`、`search`、`rule_search` | `search` 已消费；`find` 未用；`rule_search` 未用 |
| 读取 | `read`、`list`、`tree`、`glob`、`grep`、`download` | 未用 |
| 写入 | `write`、`edit` | `write` 已消费；`edit` 未用 |
| 入库 | `add_resource`、`add_skill` | 未用 |
| 记忆 | `remember`、`forget` | 明确禁写（§2 第 5 条） |
| 权限 | `set_acl`、`privacy_tree`、`privacy_resolve` | 未用 |
| 订阅 | `list_watches`、`cancel_watch` | 未用 |
| 运维 | `health` | 未用 |

计数口径：按名逐个探测，只能确认**至少 21 个**，不是服务端全量清单。
`write` 正文提到的 `reindex`、`privacy_tree` 正文提到的 `ov privacy run`，都**不是**本连接器暴露的工具。

### 8.2 直接影响 §4 的四处接口细节

1. `write.timeout` 已标 **deprecated（接受并忽略）**。§4.1 的调用没传它 ⇒ 无风险，但实现时**不要新增**。
2. `write` 新增 `resolve_conflicts`、`defer_processing`、`use_snapshot`、`acl`。
   - `resolve_conflicts` 与「同日 replace 幂等」相容，可选。
   - ⛔ **不要用 `defer_processing`**：它要求之后跑 `reindex`，而 `reindex` 不在工具面上 ⇒ 写完即搜不到，正好打掉 §4.2 的 `waitForIndex`。
3. `search` 的 `exclude_uris` 与 §4.2 的 `excludeOwnProjection` **参数名一致**，落地不用改设计；另有 `quotas` / `purpose` / `dedup_turns` / `peer_scope` / `rewrite` 留作调优口。
4. `find`（快、无会话上下文）与 `search`（可组装上下文）是两条独立通道。§4.1 的 `recall` 用 `search` 是对的，**不必换**。

### 8.3 建议纳入范围的三项

| 工具 | 现状 | 建议 | 理由 |
|---|---|---|---|
| `rule_search` | 未消费 | 纳入 | 12-05 拉到的 `bin/agents-rule-audit.mjs`（6 类判定）目前只读本地文件；OV 侧已有「按任务上下文取适用规则」的正式通道，可把静态体检升级为服务端口径。⚠️ 返回的是**约束不是证据**，必须逐条判 `applies_when` / `exception` |
| `add_skill` | 未消费 | 纳入 | 这是 OV 上创建/替换技能包的**唯一**入口；用 `write` 写进 `skills/` 会让 abstract/overview 元数据失真。`agint-skill-autocreate` / `agint-skill-graph` 若要把技能推去 OV，只能走这条 |
| `privacy_tree` | 未消费 | 纳入 | 凭据不再落配置文件：目录侧只给引用名与分类，返回的是「有什么」，不是内容 |
| `privacy_resolve` | 未消费 | 纳入但**默认关**（`allowPrivacyResolve: false`） | 解一次就是一次明文分发。原表写「纳入（只读侧）」只约束了「不回显」，没约束「谁能解」——服务面默认能解，缝隙就从「一处使用」变成「谁拿到服务谁能解」。⇒ 工具在、开关关 |

**裁决（2026-12-05，用户定）**：`privacy_resolve` 取「纳入 + 默认拒绝」，比本表原写法更紧，属刻意偏离。落地形态：`agint.ovStrategy.privacyResolve(ref)` 在 `allowPrivacyResolve:false` 时**一次工具都不调**，直接返回 `privacy-resolve-disabled`；`status().toolsAvailable` 给它单列一格，表示「工具在 ≠ 允许用」。要用的业务侧显式打开，按调用点一次性解、不缓存、不落日志。

### 8.4 明确不纳入

- `remember`：禁令维持。本次无新证据推翻 C9，§7 的「5 分钟后零命中」反而支持它。
- `add_resource` + `watch_interval`：每次刷新全量重嵌，成本高；AGINT 目前没有需要持续同步的外部源。
- `forget`：§7 已证能删 `viking://resources/…`，但 AGINT 侧不做删除，保持只写不改删。

### 8.5 对 §4.2「版本范围」的升级

§4.2 把 `softDependencies: ">=1.0.0 <2.0.0"` 标为"代理指标"。v1.2 **升级为结论：版本范围不能作为判据**。两条新证据：

- 本机 `D:\DSH\AGINT-date\profiles\desktop\node_modules\@openviking\dsh-memory-plugin` 装的包版本是 **0.5.44**，其 `skills/` 目录里已有 `openviking-rule-search` ⇒ 该能力早于 1.0.x 就存在，"1.0.1 才有新工具面"这个假设不成立。
- 同一台机器上，MCP 工具面已带 `add_skill` / `set_acl` / `privacy_*`，这三个在 AGINT 全仓文档里从未出现过。

⇒ 判据只能是运行时探测：`tools.get(name)` 存在即用，缺失即 `tool-missing:<name>`（§4.1 已实现）。版本范围写进 README 当提示即可，**不得写进任何门禁判定**。

⚠️ 待确认：`dsh-memory-plugin` 的 `0.5.44` 与 AGINT 文档里的 `1.0.1` 是什么对应关系，本次**未核实**，不要在这两个数之间做换算。

### 8.6 验收口径追加

- 启动后 `status().toolsAvailable.{write,search}` 均为 true（已有）。
- 若纳入 §8.3，追加 `toolsAvailable.ruleSearch`；缺失时**软失败不阻断**（沿用 R3）。

### 8.7 取证记录（2026-12-05，可复现）

| 动作 | 结果 |
|---|---|
| `health` | `OpenViking is healthy (service initialized, storage: VikingFS)` |
| `list viking://` | `agent` / `resources` / `system` / `user` |
| `find("AGINT 插件开发", limit=5)` | 4 条命中，最高 97%；含 `viking://user/dayu/peers/…/memories/events/2026/10/27/插件升级.md`（memory 95%） |
| `rule_search(task_context=…)` | `Matched 0 active Rule(s)` —— 当前无已编译规则过阈值，**不表示接口不可用** |
| 工具名逐个探测 | 见 §8.1 |
