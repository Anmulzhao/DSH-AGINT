# dsh 0.3.0-rc.2 能力面承接

宿主 0.2.1-rc.3 → 0.3.0-rc.2。hostProtocolVersion 4 → 5。记录日期 2026-12-14。

## 结论

AGINT 现有 35 个插件对 rc.2 能力面零断点。插件代码不需要改。

## 能力面变化

| 面 | 基线 0.2.1-rc.3 | 当前 0.3.0-rc.2 |
|---|---|---|
| 服务键 | 98 | 138 |
| 事件名 | 82 | 113 |
| 类型名 | 1054 | 1711 |
| 继承 ctx | 9 | 9 |
| 包 | 305 | 389 |

## 被移除项与仓内引用核对

| 项 | 类别 | 仓内引用 |
|---|---|---|
| officeToPdf | 服务 | 0 |
| sessionFileReferences | 服务 | 0 |
| agent-loop/config-start-failed | 事件 | 0 |
| feedback/committed | 事件 | 0 |
| agent/request | 事件 | 仅注释（agint-budget-prior、cordis.patch.yml），注释内容为「不改写」 |
| AccountBonusBatch / AccountBonusNotification / AccountBonusOrderId / ConnectionAdmission / ConnectionIndexRequest | 类型 | 0 |

## 新增能力中与 AGINT 相关的四组

| 组 | 服务 / 事件 | 仓内引用 |
|---|---|---|
| Computer Use | cuaAccess、cuaPrograms、cuaCompanionLauncher；cua/operation-prepare、cua/operation-submit | 0 |
| 连接器与插件管理 | connectors、mcpManager、mcpClientHost、pluginRecommendations；plugin-manager/operation、mcp-manager/status | 0 |
| IM 接入 | im、imConnector、imConnectorController；im/button、im/check、im/message、im/reaction、im/select 等 9 条 | 0 |
| forge | forge、forgePanel、forgeSession；forge/providers-changed、forge/review-changed | 0 |

四组当前零引用。接入需单独立项。

## 门禁与基线变更

| 文件 | 变更 |
|---|---|
| bin/dsh-surface.mjs | CATALOG_PATH 改为探测两个位置。rc.2 把 api-catalog 从 @deepseek-ai/dsh-tool-cordis 改到 @deepseek-ai/dsh-cordis-host-runner |
| docs/dsh-surface-baseline.json | `--record` 重新生成，基线宿主改为 0.3.0-rc.2 |

修复前该门禁 EXIT 1（读不到能力面真值），修复后 EXIT 0（宿主与基线一致）。

## 不需要动作的 rc.2 变更

| 变更 | 判据 |
|---|---|
| 旧版 profile 弃用 agents 配置兼容 | 本机 4 个 preset 全无 `agents:` 键 |
| 会话面板展开行为修复 | 纯 UI 层 |
| cua-mcp 官方模板 | 独立 profile，AGINT 只在 desktop |
| NPM 版辅助程序签名 | 只影响启用 CUA 后的辅助进程 |
