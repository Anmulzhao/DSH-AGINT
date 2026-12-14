# agint-cua-guard

Computer Use 观测层（L2）。监听 `cua/operation-prepare` 与 `cua/operation-submit`，
把每次原生操作落成一行 `agint_cua_audit.jsonl`。

## 它做什么

| 项 | 内容 |
|---|---|
| 订阅 | `cua/operation-prepare`、`cua/operation-submit` |
| 落盘 | `$DSH_HOME/storages/agint_cua_audit.jsonl` |
| 记录 | 时间、阶段、序号、会话、方法、窗口、输入类型、文本长度、键名、目标应用 |
| 不记录 | `typeText` / `paste` 的文本内容、指针坐标 |
| 服务 | `agint.cuaAudit`：`stats()`、`resetCounters()` |
| 行为影响 | 零。不抛错、不 await、不延迟操作 |

## 它不做什么

**不做拦截。** 宿主契约写死 `cua/operation-prepare` 的 listener rejection
「does not prevent the operation」，只有 pointer 输入会等 listener 落定。
按事件拒绝做不到。唯一硬闸是 `cuaAccess.setSystemInputBlocked(true)`，粒度是
全局关闭系统输入，代价太大。理由见 `docs/CUA接入立项-20261214.md`。

## 为什么只记长度

`CuaOperationInput` 的 `text` 分支带明文，宿主明示「can contain secrets」。
`typeText` 与 `paste` 都走它。往 jsonl 写一次明文，等于把密钥永久留在磁盘上。
所以只记 `textLength`。测试用真实形态的假凭据做 negative control。

## 配置

```yaml
- id: agint-cua-guard
  name: ./plugins/agint-cua-guard/lib/index.js
  config:
    enabled: true
    jsonlPath: D:/DSH/AGINT-date/storages/agint_cua_audit.jsonl
```

`enabled: false` 是 kill-switch：不订阅、不落盘。

## 验收

```bash
node --test test/smoke.mjs
```

10 条用例。脱敏、键白名单、kill-switch、落盘往返各有用例。
