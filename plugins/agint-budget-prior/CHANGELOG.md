# CHANGELOG · agint-budget-prior

## 0.1.1 — 2026-12-02

**入族收口（AGINT 家族治理面）**。三条都是为了「别再自己算自己的」：

### 修

- **子代理被无差别纳管**：宿主 `agentEvents` 会把 `agent` 融进 payload
  （`dsh-agent/lib/index.js:358-362`），本插件对 8 个起子代理的插件
  （dream / evolution-driver / curriculum / abtest / aesthetic-oracle / cron /
  skill-autocreate / upstream-watch）的子会话同样会决策。现在默认 `scope.includeSubagents=false`：
  子代理**既不读也不写**，命中时计 `counters.skippedSubagent{Decisions,Samples}`。
  理由：它们的任务书是插件生成的通用提示，最容易被 L0 泛指纹命中 —— 让省钱逻辑
  改自我进化的思考深度，是最不该自动化的一件事。
- **`blocked` 被当成模型失败**：宿主 `blocked` 只从 pre-step 返回 `reject` 产出
  （`dsh-agent-loop/lib/index.js:755-761`），而 AGINT 的 input-gateway / rules 就挂在这条
  准入链上。旧口径下「规则收得越紧 → successRate 越低 → 越推荐升级 → 越贵」，
  且归因写成「模型不行」。现在 blocked 只更新 `quality.blockedRate`，**不进 successRate**；
  `quality.blockedCountsAsFailure: true` 可回退旧口径。

### 加

- **跨子系统否决**：降级前查 `agint.selfModel.snapshot()` 的 `capability_map`，
  域被判定 `vetoStatuses`（默认 `CANNOT`）且 `confidence >= minConfidence`（默认 0.4）即否决，
  原因单列 `self_model_veto`。域映射只走 `selfModel.domainHints` 显式声明（键 = 技能名 /
  文件后缀 / 工作区目录名）；无映射 **fail-open** 并计 `counters.selfModelUnmapped`
  —— 生产 capability_map 只有 3 条粗域，自动推断就是假精度。
- `service.selfModelProbe({fp})`：手工探一次跨子系统检查，验收不必等真请求。
- `status()` 增加 `scope` 与 `selfModel` 生效状态；`detail.selfModel` 进审计。
- family-panel 归入 `governance`（调度与治理）组，与 metrics / tool-stats 同列。

### 验证

- 插件测试 71 → **76 条全绿**（新增 blocked 语义、子代理隔离 ×2、self-model 否决 / fail-open 各一条）。
- `bin/plugin-check.sh` 插件自身全过；`check-wiring` / `check-dsh-compat` / `check-preset-parity` exit 0。

## 0.1.0 — 2026-12-02

**首个可运行版本（P0 观察档）**，对应《DSH 预算先验插件设计方案 v1.0》。

### 新增

- 任务指纹（技能 / 工具前缀 / 文件类型 / 输入形态 / 模型 / 宿主版本 / 工作区），
  稳定摘要键，同输入必同键。
- 分层回退：L3/L2/L1 写侧全写，读侧查 L1，L0 兜底并记 `matchedLevel`。
- 先验存储：`$DSH_HOME/budget-prior/{priors,audit,archive}`，原子写（tmp+rename）、
  schema 版本不匹配读空、损坏文件挪走重建、指纹键形状校验（挡 `../`）。
- 更新算法：EWMA + 时间衰减（半衰期 30 天）、`alpha = min(0.3, 2/(n+2)) * decay`、
  推荐档位推导、三重安全阀（模型换代隔离 / 置信度门控 / 单向棘轮 + 禁止降级白名单）。
- 质量代理信号：截断（max-tokens）、错误/阻塞、同 turn 重试（同名工具+相似参数）、
  下一轮纠正、下一轮显式要求升级。
- 读取路径：`agent/inbox/inserted` + `agent/pre-step` → `agent.model.select()`；
  审计 `detail.effectiveFrom` 标注实际生效 step。
- 写入路径：`ctx.on('session/event')` 过滤 `turn/start` / `tool/call` /
  `assistant/message(usage)` / `turn/end`，按 turn 聚合样本；无 usage 的 turn **丢弃样本**不记 0。
- 决策审计：按天 JSONL、仅追加、六种设计原因 + 七种落地原因，`detail` 带
  `triedLevels` / `direction` / `blockedBy` / `confidence` / `override`。
- 人工覆盖 `overrides.json`：优先级高于自动学习（`user_override` 语义一致）。
- Service `agint.budgetPrior`（10 个方法）+ model-visible 工具 `budget_prior_report`。
- 启动期维护：清 `.tmp-*` 残留、按 24h 间隔归档稀疏条目（归档不删除，审计要能追溯）。

### 与设计稿的偏离（均为本机 host 实测后的必要调整）

- `agent/request` 已 deprecated 且改 model/effort 会 throw ⇒ 改用 `agent.model.select()`
  （见 README §2.1）。
- 首个样本直接初始化，不从 0 起 EWMA（避免系统性低估成本 → 误判可降级）。
- `tiers.*.model` 默认 `null`（只调档位），不使用设计稿里的占位模型名。
- 无模型配置时用档位反推当前等级（`EFFORT_RANK`），否则方向判据缺失。

### 未做（P1/P2 范畴）

- 界面（决策面板 / 先验浏览器）：当前以 `stats()` + `budget_prior_report` 工具承载。
- 真实分位数（保留原始样本）、延迟约束建模、跨工作区先验迁移。
