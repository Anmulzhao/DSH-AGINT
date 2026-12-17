/**
 * agint-metrics: metric 表保留机制（pruneMetricTable）回归
 *
 * 背景（2026-12-16）：`pruneMetricTable` 早就写好（90 天 + 周粒度降采样），
 * 但**全仓零调用点** —— 表现在只增不减。接线时必须先钉住两件事：
 *
 *   1. 默认 dry-run：删数据的能力默认不执行（存量回收不允许「默认生效」）；
 *   2. 只有显式 `dryRun:false` 才真删，且**先落归档行再删明细**（不丢信息趋势）；
 *   3. 幂等：已经归档过的周行不再二次归档（否则行数不降反增）。
 *
 * 运行：node --test plugins/agint-metrics/test/prune.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pruneMetricTable, DEFAULT_MAX_AGE_DAYS, isoWeekKey, isAggregatedRow } from '../lib/prune.js';

const DAY = 86_400_000;

function fakeTable(rows) {
  const store = new Map(rows.map((r) => [r.id, { ...r }]));
  return {
    store,
    entries: () => store.entries(),
    put: async (id, rec) => { store.set(id, rec); return rec; },
    deleteMany: async (ids) => {
      let n = 0;
      for (const id of ids) if (store.delete(id)) n += 1;
      return n;
    },
  };
}

const row = (id, key, ts, value = 1) => ({
  id, key, label: key, value, unit: 'count', meta: '', ts: new Date(ts).toISOString(),
});

let seq = 0;
const randomId = () => `agg-${++seq}`;

test('默认 dry-run：不写归档行、不删明细', async () => {
  const old = Date.now() - (DEFAULT_MAX_AGE_DAYS + 10) * DAY;
  const table = fakeTable([row('a', 'k', old, 1), row('b', 'k', old + 60_000, 2), row('c', 'k', Date.now(), 3)]);
  const before = table.store.size;

  const r = await pruneMetricTable({ table, randomId, opts: {} });

  assert.equal(r.dryRun, true, '未传 dryRun 时必须演练');
  assert.equal(r.expired, 2, '两条超期明细应被识别');
  assert.equal(table.store.size, before, 'dry-run 不许改表');
});

test('显式 dryRun=false：落周归档行 + 删超期明细，未超期不动', async () => {
  const old = Date.now() - (DEFAULT_MAX_AGE_DAYS + 10) * DAY;
  const fresh = Date.now() - DAY;
  const table = fakeTable([row('a', 'k', old, 1), row('b', 'k', old + 60_000, 2), row('c', 'k', fresh, 3)]);

  const r = await pruneMetricTable({ table, randomId, opts: { dryRun: false } });

  assert.equal(r.removed, 2);
  assert.equal(r.aggregated, 1, '同 key 同周的两条明细合成一条归档行');
  assert.ok(table.store.has('c'), '未超期明细必须还在');
  const agg = [...table.store.values()].find((x) => isAggregatedRow(x));
  assert.ok(agg, '归档行必须带 aggregated=weekly 标记（prune 靠它做幂等）');
  assert.equal(agg.value, 2, '代表值 = 该周最后一条');
  assert.equal(isoWeekKey(Date.parse(agg.ts)), JSON.parse(agg.meta).week);
});

test('幂等：对同一批数据再跑一次，归档行不会被二次归档', async () => {
  const old = Date.now() - (DEFAULT_MAX_AGE_DAYS + 10) * DAY;
  const table = fakeTable([row('a', 'k', old, 1), row('b', 'k', old + 60_000, 2)]);

  await pruneMetricTable({ table, randomId, opts: { dryRun: false } });
  const afterFirst = table.store.size;
  const r2 = await pruneMetricTable({ table, randomId, opts: { dryRun: false } });

  assert.equal(r2.expired, 0, '归档行不再被当明细');
  assert.equal(table.store.size, afterFirst, '行数不许因二次归档增加');
});

test('ts 解析不出来的行：不猜、不删、不归档', async () => {
  const table = fakeTable([{ id: 'bad', key: 'k', label: 'k', value: 1, unit: '', meta: '', ts: 'not-a-date' }]);
  const r = await pruneMetricTable({ table, randomId, opts: { dryRun: false } });
  assert.equal(r.expired, 0);
  assert.ok(table.store.has('bad'), '坏 ts 行必须原样保留');
});
