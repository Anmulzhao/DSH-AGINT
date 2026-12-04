# CHANGELOG — agint-ov-strategy

## 0.2.0（2026-12-04）— BREAKING：适配 OV 1.0.1 MCP 工具面

OV 官方插件 0.5.x→1.0.1 的断点在**接口契约**：不再 `ctx.provide('openvikingMemory')`，
改为挂载 MCP 工具面（`index.mjs` 的 `inject=["agents","sessions","tools"]`、`mcp.mjs:17-19`）。
生产实证：12-03 18:16 升级，19:03 起每条投影都是 `bundle-unavailable`。设计见
`proposals/agint-ov-strategy-mcp-1.0.md` v1.1。

### 破坏性变更（读这一节就够）

- `remember()` 返回 `{ok, uri, attempts}`；**不再有 `ovSessionId`、不再有伪会话**
  `dsh-agint-<scope>-<trace>`、不再有 `enqueueWrite/enqueuePending/dispose`。
- 失败枚举重写：`tools-unavailable` / `tool-missing:<name>` / `tool-call-failed:<code>` /
  `search-failed:<code>`。**`bundle-unavailable` / `ov-unreachable` / `ov-not-ready` /
  `add-message-failed:*` 全部消失**（它们的前提在 1.0.1 已不存在）。
- `status()`：删 `runtimeAvailable`、删 `observe*` 计数、删 `observer.wraps`；
  增 `api:'mcp-1.0'`、`toolsAvailable:{write,search}`、`projectionRoot`、`observer.hook`。
- `recall()` 返回 `{ok, entries, digest}`，其中 `entries` 是
  `{uri, type, score, detail, title?}`（由返回文本里的 `<memory …>` 标签解析），
  **不再是 OV REST 的原始 `entries`**（没有 `id`/`source`）。

### 写入链

- `mcp__openviking__write`，`mode:'replace'`、`wait:true`，投影到
  `viking://~/resources/dsh-agint/projection/<scope>/agint-<scope>-<key>-<YYYY-MM-DD>.md`。
- 幂等键 `scope + (traceId | sha256(text)[0:12])`：同日内 replace 幂等；跨天重投影会落第二份
  （边界已写进 README）。
- 落点依据 2026-11-30 存储规约 §2/§6；不选账户级 `viking://resources/agint`，因为那里已有
  `dsh-agint/`，会造出第三个 AGINT 根目录（实测）。
- `wait:true` 实测 6.6s（resources，semantic+vector 全完成）。`maxRetries` 默认 1（共 2 次尝试）。

### 失败分类换了判据

MCP 工具失败是 **抛 Error**（bridge 对 `isError` 结果 throw），没有 HTTP status 可判。
改为按文本：`^[A-Z][A-Z_]{2,}:` 前缀或 `validation error` ⇒ 确定性失败不重试；其余重试。
`isRetryableFailure`（HTTP status 版）已删除。

### 观测

- 下线 `ov.recall.checked` / `ov.profile.delivered` / `ov.session.flushed`：它们是旧 runtime
  方法包装的产物，1.0.1 下继续发就是冒充官方流量。口径上这是笔大账——`ov.session.flushed`
  生产 33,475 条，是本仓总线存量的绝对大头。
- 保留 `tools/post-execute → ov.tool.called`（1.0.1 下唯一能看见官方工具流量的窗口）。
- **不新增** `ov.strategy.recall.checked`：无订阅者、需另登记 topic 清单、且 C3 的 `hitUris`
  口径（分母＝官方 pre-step 召回）已不可比。召回统计只进 `status().counters.recalled`。

### 与宿主契约的偏离

直调 `definition.execute(args, {signal})`，不走 `ctx.tools.execute({calls})`：后者会过
`tools/pre-execute`（`agint-rules` 的 ask/deny 命中即静默丢写）并触发本插件自己的
`tools/post-execute`。代价与降级面见 README「与宿主契约的偏离」。

### 测试

`test/smoke.mjs` 重写（13 条）；删 `a6-recall-sessionid.test.mjs`（整个文件测的是已下线的
`ov.recall.checked` 载荷）；`bus-late-attach.test.mjs` 保留语义、桩换 `tools`。
合计 16/16 绿。

## 0.1.1（2026-10-19）

C3（路线图 2.1 检索质量半侧）：`ov.recall.checked` 载荷补 `hitUris`。

- 为什么：此前载荷只有 `{injected, querySize, blockSize, error, sessionId}` ——
  知道"注入了"，不知道"注入了哪几条记忆"，结果无法回填到具体记忆条目（outcome 半侧）。
- 形状：从召回结果文本提取 `viking://…` URI（上游 `recall-core.mjs:396` 每条 hit
  渲染 `- [kind score%] ${item.uri}` ⇒ 身份就在文本里，不另找通道）。去重 + 上限 8。
- 红线照旧：只提 URI 路径，正文一字符不带（与 `argKeys` 同纪律）；错误路径 `[]`；
  纯加法，既有字段一字不动。
- 测试：`a6-recall-sessionid.test.mjs` +5 条 C3 用例（命中/未命中/出错/去重截断/正文不外泄），
  全插件 18/18 绿；红绿自证：hitUris 恒空 ⇒ 红、去重截断撤掉 ⇒ 红。

## 0.1.0（2026-09-27）

首个版本。设计稿：`proposals/agint-ov-strategy.md`（架构定性 2026-09-27 老板拍板：
对 DSH 深度融合、对 OV 薄缝解耦）。

### Service

- `ctx.provide('agint.ovStrategy')`：`remember(input)` / `recall(query)` / `status()`。
- `remember`：伪会话（`dsh-agint-<scope>-<trace>`）→ `runtime.ensureState` →
  `runtime.enqueueWrite(client.addMessage)` → retryable 失败 `runtime.enqueuePending`
  → `runtime.dispose`（官方 teardown commit + 清 states Map）。守卫链：
  disposed / enabled / bundle 存在 / scope 白名单 / 文本长度。
- `recall`：`client.fetchJSON POST /api/v1/search/search {query, mode:'context'}`，
  返回原始 entries，软失败契约（R3）。
- `status`：enabled / runtimeAvailable / counters（attempted/succeeded/failed/recalled）。

### 总线

- 订阅 `dream.completed`（countPromoted>0 才记）与 `diagnosis.completed`（恒记），
  async 模式，软依赖降级。
- 发布 `ov.strategy.remembered` / `ov.strategy.write-failed`（观测出口，软失败）。

### 硬约束

- 全软依赖（`inject=[]`）：bundle 缺席 / 总线缺席 / OV 宕机均不阻断 apply 与主服务。
- 不持有 storageDomain（R2）；不直连 OV REST、不自建队列（R4）。
- kill-switch：config `enabled:false` 或 env `AGINT_OV_STRATEGY=off`，出厂即开。
- 红线：不调 `runtime.capture()`、不用 `mcp__openviking__remember`、不接 ExternalProvider。
