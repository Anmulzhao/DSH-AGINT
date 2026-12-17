/**
 * agint-metrics: host service plugin (provides `agint.metrics`).
 *
 * HOST plane, single instance: opens the `agint_metrics` storage domain once
 * (unique name — `agint` / `agint_rules` are taken, K12) and serves every
 * session. Metrics are a kv time series: each collect() writes one record per
 * computable metric key with a timestamp; summary() returns the latest record
 * per key plus the delta vs the previous record (trend).
 *
 * Sources are read lazily with ctx.get at call time (agint.cron / agint.rules
 * / agint.wiki / agint.memory); a missing or unhealthy source skips its
 * metrics instead of failing the run. The daily collect is wired as the
 * `metrics-collect` cron job (see packages/agint-cron/lib/jobs.js).
 *
 * Sprint 12 / A5: also subscribes to policy.deployed / policy.rolledback (T1
 * shadow period) and writes 1 counter record per envelope into the same
 * `agint_metrics` table (key: policy.deployedCount / policy.rolledbackCount).
 *
 * Row (profile cordis.patch.yml):
 *   - insert:
 *       - id: agint-metrics
 *         name: ./plugins/agint-metrics/lib/index.js
 */

import { defineDomain } from '@deepseek-ai/dsh-storage-domain';
import { z } from 'zod';
import { computeMetrics, describeMetric } from './metrics.js';
import { attachPolicyCounterSubscription } from './policyCounters.js';
import { attachDreamCounterSubscription } from './dreamCounters.js';
import { attachEventCounterSubscription } from './eventCounters.js';
import { metricSchema, defaultRandomId, buildMetricsService } from './service.js';
import { pruneMetricTable } from './prune.js';

const name = 'agint-metrics';
const inject = ['storageDomain'];
const Config = z.object({});

const spec = defineDomain({
  name: 'agint_metrics',
  version: 1,
  tables: { metric: { valueSchema: metricSchema } },
});

function apply(ctx) {
  let domain = null;
  let domainError = null;
  let disposed = false;
  let _policyBusUnsubscribe = null;
  let _dreamBusUnsubscribe = null;
  let _eventBusCounterUnsubscribe = null;

  // ctx.effect semantics: callback runs IMMEDIATELY; its RETURN value is the
  // disposer that runs when this fiber is disposed (K4/K8 double-sentinel).
  // fix-20260920：原实现 `if (domain) return domain.close();` 会**跳过**订阅注销
  // （domain 一旦打开就早退），改成先注销所有订阅再关 domain。
  ctx.effect(() => () => {
    disposed = true;
    try { if (typeof _policyBusUnsubscribe === 'function') _policyBusUnsubscribe(); }
    catch { /* ignore */ }
    try { if (typeof _dreamBusUnsubscribe === 'function') _dreamBusUnsubscribe(); }
    catch { /* ignore */ }
    try { if (typeof _eventBusCounterUnsubscribe === 'function') _eventBusCounterUnsubscribe(); }
    catch { /* ignore */ }
    if (domain) return domain.close();
  });

  const randomId = defaultRandomId;

  const table = async () => {
    if (disposed) throw new Error('agint-metrics: disposed');
    if (domainError) throw domainError;
    const d = await ready;
    if (!d) throw new Error('agint-metrics: domain unavailable');
    return d.table('metric');
  };

  // Sprint 12 / A5 修订：storageDomain.open 真生产返 Promise，但 mock ctx / 测试 fixture
  // 常返 sync plain object。用 Promise.resolve() 兼容两种形态 —— metrics apply 不抛，
  // policy.* 订阅才能在 domain open 后挂上。
  const ready = Promise.resolve(ctx.storageDomain.open(spec)).then(
    (d) => {
      if (disposed) { void d.close().catch(() => {}); return null; }
      domain = d;
      // Sprint 12 / A5: domain open 后挂 policy.* 订阅（shadow T1）
      const _subscribeBus = typeof ctx.get === 'function' ? ctx.get('agint.eventBus.subscribe') : null;
      _policyBusUnsubscribe = attachPolicyCounterSubscription({
        subscribeFn: _subscribeBus,
        tableFn: table,
        randomIdFn: randomId,
      });
      // 2026-09-24：dream.rejected 有发布方、零订阅方 —— dream 拒了多少完全不可观测。
      // dream 当前真实卡点是去重（K68），拒绝率是最直接的诊断信号。
      _dreamBusUnsubscribe = attachDreamCounterSubscription({
        subscribeFn: _subscribeBus,
        tableFn: table,
        randomIdFn: randomId,
      });
      // 2026-10-26：4 处接线补齐后的统一订阅侧。
      // rules.changed 自 10-09 起就在发（生产 2 条）却 deliveredTo 恒 0 —— 发了没人收；
      // 另三条（wiki.updated / quality.contract.violated / abtest.*）是本轮新补的发布方，
      // 必须与发布同时落地，否则缺口只是从 UNWIRED 换成 NO_SUBSCRIBER。
      _eventBusCounterUnsubscribe = attachEventCounterSubscription({
        subscribeFn: _subscribeBus,
        tableFn: table,
        randomIdFn: randomId,
      });
      return d;
    },
    (error) => { domainError = error; return null; },
  );

  ctx.provide('agint.metrics', buildMetricsService({ ctx, table, computeMetrics, describeMetric, randomId }));

  // ── 回收能力（2026-12-16 接线）──────────────────────────────────────────
  // 病：pruneMetricTable 早就写好了（90 天 + 周粒度降采样），但**全仓零调用点** ——
  //   metric 表实测 4624 行 / 1.59MB 只增不减，而服务上没有任何删除口。
  //
  // 契约：`agint.metrics.prune(opts)` → { removed, kept, aggregated, expired, dryRun, maxAgeDays }
  //   opts.dryRun 默认 **true**：删数据的能力默认不执行，由调用方显式传 false
  //   （storage-prune job 有自己的 dry-run 纪律，会把 dryRun 透传进来）。
  ctx.provide('agint.metrics.prune', async (opts = {}) => {
    const t = await table();
    const publishFn = typeof ctx.get === 'function' ? ctx.get('agint.eventBus.publish') : null;
    return pruneMetricTable({ table: t, randomId, publishFn, opts });
  });
}

export { Config, apply, inject, name };