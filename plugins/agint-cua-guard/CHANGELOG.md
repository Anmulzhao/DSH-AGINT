# CHANGELOG

## 0.1.0 — 2026-12-14

- 立项并落地 Computer Use 观测层 L2。见 `docs/CUA接入立项-20261214.md`。
- 订阅 `cua/operation-prepare`、`cua/operation-submit`，落 `agint_cua_audit.jsonl`。
- 脱敏：`text` 分支只记长度；pointer 不记坐标。negative control 用假凭据。
- 提供 `agint.cuaAudit` 服务（`stats()` / `resetCounters()`），写盘失败计数可见。
- 不做拦截：宿主 `prepare` 事件的 listener rejection 不阻止操作，实测契约已记录。
